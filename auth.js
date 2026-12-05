// MS10 Live - accounts (zero-dependency).
// Passwords: node's scrypt with a per-user salt. Sessions: random 32-byte
// tokens stored only as SHA-256 hashes. Storage: Turso (libSQL) over HTTPS.
const crypto = require('crypto');

const RAW_URL = process.env.TURSO_DATABASE_URL || '';
const DB_URL = RAW_URL.replace(/^libsql:\/\//, 'https://').replace(/\/$/, '');
const DB_TOKEN = process.env.TURSO_AUTH_TOKEN || '';

const SESSION_DAYS = 90;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

// ---------- Turso HTTP ----------

function enc(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number') return { type: 'integer', value: String(Math.trunc(v)) };
  return { type: 'text', value: String(v) };
}

function cell(c) {
  if (!c || c.type === 'null') return null;
  return c.value;
}

// One statement -> {cols, rows: [[...]]}
async function q(sql, args = []) {
  if (!DB_URL || !DB_TOKEN) throw new Error('storage not configured');
  const r = await fetch(`${DB_URL}/v2/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DB_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args: args.map(enc) } },
        { type: 'close' },
      ],
    }),
  });
  const j = await r.json().catch(() => null);
  const first = j && Array.isArray(j.results) ? j.results[0] : null;
  if (!r.ok || !first || first.type !== 'ok') {
    const msg =
      (first && first.error && first.error.message) ||
      (j && j.error && j.error.message) ||
      `storage HTTP ${r.status}`;
    throw new Error(msg);
  }
  const res = first.response && first.response.result;
  if (!res) return { cols: [], rows: [] };
  return {
    cols: (res.cols || []).map((c) => c.name),
    rows: (res.rows || []).map((row) => row.map(cell)),
  };
}

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await q(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        pw TEXT NOT NULL,
        fav TEXT NOT NULL DEFAULT '[]',
        rc TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      await q(`CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`);
      await q(`CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`);
      await q(`CREATE TABLE IF NOT EXISTS user_photos (
        user_id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        b64 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      await q(`CREATE TABLE IF NOT EXISTS oauth_links (
        provider TEXT NOT NULL,
        sub TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (provider, sub)
      )`);
      await q(`CREATE TABLE IF NOT EXISTS attempts (
        k TEXT PRIMARY KEY,
        n INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      )`);
    })().catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

// ---------- crypto helpers ----------

const b64 = (b) => Buffer.from(b).toString('base64url');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${b64(salt)}$${b64(key)}`;
}

function verifyPassword(pw, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64url');
    const want = Buffer.from(parts[5], 'base64url');
    const got = crypto.scryptSync(pw, salt, want.length, {
      N,
      r,
      p,
      maxmem: 64 * 1024 * 1024,
    });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch (_) {
    return false;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => b64(crypto.randomBytes(32));
const newId = () => 'u_' + b64(crypto.randomBytes(12));

const RC_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function newRecoveryCode() {
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += RC_ALPHABET[bytes[i] % RC_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// ---------- validation ----------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();

function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'weak_password';
  if (pw.length > 200) return 'weak_password';
  return null;
}

// ---------- rate limiting (per process; resets on restart) ----------

const attempts = new Map();

function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const cur = attempts.get(key);
  if (!cur || cur.reset_at <= now) {
    attempts.set(key, { n: 1, reset_at: now + windowMs });
    return true;
  }
  cur.n += 1;
  return cur.n <= limit;
}

function clearRate(key) {
  attempts.delete(key);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.reset_at <= now) attempts.delete(k);
}, 60 * 1000).unref();

// ---------- sessions ----------

async function createSession(userId) {
  const token = newToken();
  const now = Date.now();
  await q(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    [sha256(token), userId, now, now + SESSION_DAYS * 86400 * 1000],
  );
  return token;
}

function bearer(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,})$/.exec(h);
  return m ? m[1] : null;
}

async function userForToken(token) {
  if (!token) return null;
  const r = await q(
    'SELECT u.id, u.email, u.name, u.fav, u.created_at, u.pw FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
    [sha256(token), Date.now()],
  );
  if (!r.rows.length) return null;
  const [id, email, name, fav, created, pw] = r.rows[0];
  let favorites = [];
  try {
    favorites = JSON.parse(fav || '[]');
  } catch (_) {
    favorites = [];
  }
  return { id, email, name, favorites, created_at: created, pw };
}

function publicUser(u) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    favorites: u.favorites,
    has_password: !String(u.pw || '').startsWith('oauth$'),
  };
}

// ---------- request plumbing ----------

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('bad_json'));
      }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || 'unknown';
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cache-Control': 'no-store',
};

function reply(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(body);
}

// ---------- handlers ----------

async function signup(req, res, u) {
  const ip = clientIp(req);
  if (!rateLimit(`signup:${ip}`, 8, 60 * 60 * 1000)) {
    return reply(res, 429, { error: 'rate_limited' });
  }
  const body = await readBody(req);
  const email = normEmail(body.email);
  const password = body.password;
  const name = String(body.name || '').trim().slice(0, 40);
  if (!EMAIL_RE.test(email) || email.length > 160) {
    return reply(res, 400, { error: 'bad_email' });
  }
  const pwErr = checkPassword(password);
  if (pwErr) return reply(res, 400, { error: pwErr });

  const exists = await q('SELECT id FROM users WHERE email = ?', [email]);
  if (exists.rows.length) return reply(res, 409, { error: 'email_taken' });

  const now = Date.now();
  const id = newId();
  const rc = newRecoveryCode();
  try {
    await q(
      'INSERT INTO users (id, email, name, pw, fav, rc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, email, name, hashPassword(password), '[]', sha256(normCode(rc)), now, now],
    );
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) {
      return reply(res, 409, { error: 'email_taken' });
    }
    throw e;
  }
  const token = await createSession(id);
  clearRate(`login:${ip}:${email}`);
  return reply(res, 201, {
    token,
    recovery_code: rc,
    user: { id, email, name, favorites: [] },
  });
}

async function login(req, res) {
  const ip = clientIp(req);
  const body = await readBody(req);
  const email = normEmail(body.email);
  const password = body.password;
  if (!EMAIL_RE.test(email) || typeof password !== 'string') {
    return reply(res, 400, { error: 'bad_credentials' });
  }
  const kIp = `login:${ip}`;
  const kPair = `login:${ip}:${email}`;
  if (!rateLimit(kIp, 40, 15 * 60 * 1000) || !rateLimit(kPair, 10, 15 * 60 * 1000)) {
    return reply(res, 429, { error: 'rate_limited' });
  }
  const r = await q('SELECT id, email, name, pw, fav FROM users WHERE email = ?', [email]);
  if (!r.rows.length) {
    // Same work as a real check so timing does not reveal which emails exist.
    verifyPassword(password, 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    return reply(res, 401, { error: 'bad_credentials' });
  }
  const [id, mail, name, pw, fav] = r.rows[0];
  if (!verifyPassword(password, pw)) {
    return reply(res, 401, { error: 'bad_credentials' });
  }
  clearRate(kPair);
  let favorites = [];
  try {
    favorites = JSON.parse(fav || '[]');
  } catch (_) {
    favorites = [];
  }
  const token = await createSession(id);
  return reply(res, 200, {
    token,
    user: { id, email: mail, name, favorites },
  });
}

async function logout(req, res) {
  const token = bearer(req);
  if (token) await q('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
  return reply(res, 200, { ok: true });
}

async function me(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  return reply(res, 200, { user: publicUser(user) });
}

async function updateMe(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  const body = await readBody(req);
  const name =
    body.name === undefined ? user.name : String(body.name).trim().slice(0, 40);
  let favorites = user.favorites;
  if (Array.isArray(body.favorites)) {
    favorites = body.favorites
      .filter((f) => f && typeof f === 'object')
      .slice(0, 60)
      .map((f) => ({
        id: String(f.id || '').slice(0, 20),
        name: String(f.name || '').slice(0, 60),
        slug: String(f.slug || '').slice(0, 30),
        logo: String(f.logo || '').slice(0, 300),
      }));
  }
  await q('UPDATE users SET name = ?, fav = ?, updated_at = ? WHERE id = ?', [
    name,
    JSON.stringify(favorites),
    Date.now(),
    user.id,
  ]);
  return reply(res, 200, {
    user: { id: user.id, email: user.email, name, favorites },
  });
}

async function changePassword(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  const ip = clientIp(req);
  if (!rateLimit(`pw:${ip}:${user.id}`, 10, 60 * 60 * 1000)) {
    return reply(res, 429, { error: 'rate_limited' });
  }
  const body = await readBody(req);
  const pwErr = checkPassword(body.new_password);
  if (pwErr) return reply(res, 400, { error: pwErr });
  const r = await q('SELECT pw FROM users WHERE id = ?', [user.id]);
  if (!r.rows.length || !verifyPassword(body.old_password, r.rows[0][0])) {
    return reply(res, 401, { error: 'bad_credentials' });
  }
  await q('UPDATE users SET pw = ?, updated_at = ? WHERE id = ?', [
    hashPassword(body.new_password),
    Date.now(),
    user.id,
  ]);
  // Every other session ends; this one gets a fresh token.
  await q('DELETE FROM sessions WHERE user_id = ?', [user.id]);
  const token = await createSession(user.id);
  return reply(res, 200, { ok: true, token });
}

async function recover(req, res) {
  const ip = clientIp(req);
  if (!rateLimit(`rec:${ip}`, 6, 60 * 60 * 1000)) {
    return reply(res, 429, { error: 'rate_limited' });
  }
  const body = await readBody(req);
  const email = normEmail(body.email);
  const pwErr = checkPassword(body.new_password);
  if (pwErr) return reply(res, 400, { error: pwErr });
  const r = await q('SELECT id, rc FROM users WHERE email = ?', [email]);
  if (!r.rows.length) return reply(res, 401, { error: 'bad_recovery' });
  const [id, rc] = r.rows[0];
  const given = normCode(body.recovery_code);
  if (!rc || !given || sha256(given) !== rc) {
    return reply(res, 401, { error: 'bad_recovery' });
  }
  const fresh = newRecoveryCode();
  await q('UPDATE users SET pw = ?, rc = ?, updated_at = ? WHERE id = ?', [
    hashPassword(body.new_password),
    sha256(normCode(fresh)),
    Date.now(),
    id,
  ]);
  await q('DELETE FROM sessions WHERE user_id = ?', [id]);
  const token = await createSession(id);
  return reply(res, 200, { ok: true, token, recovery_code: fresh });
}


// ---------- social sign-in ----------

// A social-only account gets an unusable password so password login never matches.
const UNUSABLE = 'oauth$' + b64(crypto.randomBytes(24));

async function linkOrCreate(provider, prof) {
  const email = normEmail(prof.email);
  if (!EMAIL_RE.test(email)) throw new Error('bad_email');
  const sub = String(prof.sub || '').slice(0, 100);
  if (!sub) throw new Error('bad_sub');

  const link = await q('SELECT user_id FROM oauth_links WHERE provider = ? AND sub = ?', [
    provider,
    sub,
  ]);
  let userId = link.rows.length ? link.rows[0][0] : null;

  if (!userId) {
    const byMail = await q('SELECT id FROM users WHERE email = ?', [email]);
    const now = Date.now();
    if (byMail.rows.length) {
      userId = byMail.rows[0][0];
      // Fill a missing display name from the provider, never overwrite one set here.
      const cur = await q('SELECT name FROM users WHERE id = ?', [userId]);
      if (cur.rows.length && !String(cur.rows[0][0] || '').trim()) {
        await q('UPDATE users SET name = ?, updated_at = ? WHERE id = ?', [
          String(prof.name || '').trim().slice(0, 40),
          now,
          userId,
        ]);
      }
    } else {
      userId = newId();
      try {
        await q(
          'INSERT INTO users (id, email, name, pw, fav, rc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [userId, email, String(prof.name || '').trim().slice(0, 40), UNUSABLE, '[]', null, now, now],
        );
      } catch (e) {
        if (!/UNIQUE/i.test(String(e.message))) throw e;
        const again = await q('SELECT id FROM users WHERE email = ?', [email]);
        if (!again.rows.length) throw e;
        userId = again.rows[0][0];
      }
    }
    try {
      await q(
        'INSERT INTO oauth_links (provider, sub, user_id, created_at) VALUES (?, ?, ?, ?)',
        [provider, sub, userId, Date.now()],
      );
    } catch (e) {
      if (!/UNIQUE|PRIMARY/i.test(String(e.message))) throw e;
    }
  }
  const token = await createSession(userId);
  return { token, user_id: userId };
}

const store = {
  linkOrCreate,
  userForToken,
  publicUser,
  userForProfile,
};

// ---------- profile photo ----------

const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PHOTO_MAX_BYTES = 300 * 1024;

async function getPhoto(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  const r = await q('SELECT mime, b64, updated_at FROM user_photos WHERE user_id = ?', [user.id]);
  if (!r.rows.length) return reply(res, 200, { photo: null });
  const [mime, b64, updated] = r.rows[0];
  return reply(res, 200, { photo: `data:${mime};base64,${b64}`, updated_at: updated });
}

async function putPhoto(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  const ip = clientIp(req);
  if (!rateLimit(`photo:${ip}`, 30, 60 * 60 * 1000)) {
    return reply(res, 429, { error: 'rate_limited' });
  }
  const body = await readBody(req, 700 * 1024);
  const mime = String((body && body.mime) || '').toLowerCase();
  let raw = String((body && body.data) || '');
  // Accept a bare base64 payload or a data: URL.
  const comma = raw.indexOf(',');
  if (raw.startsWith('data:') && comma > 0) raw = raw.slice(comma + 1);
  if (!PHOTO_MIMES.has(mime)) return reply(res, 400, { error: 'bad_type' });
  if (!raw) return reply(res, 400, { error: 'bad_photo' });
  let buf;
  try {
    buf = Buffer.from(raw, 'base64');
  } catch (_) {
    return reply(res, 400, { error: 'bad_photo' });
  }
  if (!buf.length || buf.length > PHOTO_MAX_BYTES) {
    return reply(res, 413, { error: 'too_large' });
  }
  const now = Date.now();
  await q(
    'INSERT INTO user_photos (user_id, mime, b64, bytes, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, b64 = excluded.b64, bytes = excluded.bytes, updated_at = excluded.updated_at',
    [user.id, mime, raw, buf.length, now],
  );
  return reply(res, 200, { ok: true, updated_at: now, bytes: buf.length });
}

async function deletePhoto(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  await q('DELETE FROM user_photos WHERE user_id = ?', [user.id]);
  return reply(res, 200, { ok: true });
}

// ---------- account deletion ----------

async function deleteAccount(req, res) {
  const user = await userForToken(bearer(req));
  if (!user) return reply(res, 401, { error: 'unauthorized' });
  const ip = clientIp(req);
  if (!rateLimit(`del:${ip}`, 10, 60 * 60 * 1000)) {
    return reply(res, 429, { error: 'rate_limited' });
  }
  const body = await readBody(req);
  const oauth = require('./oauth.js');
  let ok = false;
  if (body && body.ticket) {
    // Social account: the ticket proves a fresh sign-in with that provider.
    const owner = oauth.takeTicket(body.ticket);
    ok = Boolean(owner) && owner === user.id;
  } else {
    const r = await q('SELECT pw FROM users WHERE id = ?', [user.id]);
    ok = r.rows.length > 0 && verifyPassword(String((body && body.password) || ''), r.rows[0][0]);
  }
  if (!ok) return reply(res, 401, { error: 'bad_credentials' });
  await q('DELETE FROM sessions WHERE user_id = ?', [user.id]);
  await q('DELETE FROM oauth_links WHERE user_id = ?', [user.id]);
  await q('DELETE FROM user_photos WHERE user_id = ?', [user.id]);
  await q('DELETE FROM users WHERE id = ?', [user.id]);
  return reply(res, 200, { ok: true });
}

async function userForProfile(provider, prof) {
  const sub = String(prof.sub || '').slice(0, 100);
  if (!sub) return null;
  const r = await q('SELECT user_id FROM oauth_links WHERE provider = ? AND sub = ?', [
    provider,
    sub,
  ]);
  return r.rows.length ? r.rows[0][0] : null;
}

async function handle(req, res, u, p) {
  // HTTPS only: Render terminates TLS and sets x-forwarded-proto.
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const host = String(req.headers.host || '');
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  if (!local && proto && proto !== 'https') {
    return reply(res, 403, { error: 'https_required' });
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  await ensureSchema();
  const route = p.slice('/api/auth/'.length).replace(/\/+$/, '');
  if (route === 'signup' && req.method === 'POST') return signup(req, res, u);
  if (route === 'login' && req.method === 'POST') return login(req, res);
  if (route === 'logout' && req.method === 'POST') return logout(req, res);
  if (route === 'recover' && req.method === 'POST') return recover(req, res);
  if (route === 'password' && req.method === 'POST') return changePassword(req, res);
  if (route === 'me' && req.method === 'GET') return me(req, res);
  if (route === 'me' && (req.method === 'PUT' || req.method === 'POST')) {
    return updateMe(req, res);
  }
  const oauth = require('./oauth.js');
  const url = new URL(req.url, 'http://local');
  if (route === 'photo' && req.method === 'GET') return getPhoto(req, res);
  if (route === 'photo' && (req.method === 'PUT' || req.method === 'POST')) {
    return putPhoto(req, res);
  }
  if (route === 'photo' && req.method === 'DELETE') return deletePhoto(req, res);
  if (route === 'account/delete' && req.method === 'POST') {
    return deleteAccount(req, res);
  }
  if (route === 'providers' && req.method === 'GET') {
    return reply(res, 200, { providers: oauth.providers() });
  }
  if (route === 'oauth/exchange' && req.method === 'POST') {
    const body = await readBody(req);
    const out = await oauth.exchange(req, res, body, store);
    if (out.error) return reply(res, 400, { error: out.error });
    return reply(res, 200, out);
  }
  const m = /^(google|facebook)\/(start|callback)$/.exec(route);
  if (m && req.method === 'GET') {
    const ip = clientIp(req);
    if (!rateLimit(`oauth:${ip}`, 40, 15 * 60 * 1000)) {
      return reply(res, 429, { error: 'rate_limited' });
    }
    if (m[2] === 'start') return oauth.start(req, res, m[1], url.searchParams);
    return oauth.callback(req, res, m[1], url.searchParams, store);
  }
  return reply(res, 404, { error: 'unknown endpoint' });
}

module.exports = { handle };
