// MS10 Live - social sign-in (Google, Facebook), zero-dependency.
// Server-side authorization-code flow: the app sends the person to /api/auth/<p>/start,
// the provider returns to /api/auth/<p>/callback, we swap the code for a token, read the
// verified email, link or create the account, and hand the app a one-time code it trades
// for a normal session token. Nothing secret ever reaches the app.
const crypto = require('crypto');

const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const FB_ID = process.env.FACEBOOK_APP_ID || '';
const FB_SECRET = process.env.FACEBOOK_APP_SECRET || '';
const FB_VERSION = 'v19.0';

const b64 = (b) => Buffer.from(b).toString('base64url');

// ---------- short-lived state ----------

const pending = new Map(); // state -> {provider, return_to, exp}
const codes = new Map(); // one-time code -> {token, exp}
const tickets = new Map(); // delete ticket -> {user_id, exp}
const STATE_MS = 10 * 60 * 1000;
const CODE_MS = 2 * 60 * 1000;

function sweep() {
  const now = Date.now();
  for (const [k, v] of pending) if (v.exp <= now) pending.delete(k);
  for (const [k, v] of codes) if (v.exp <= now) codes.delete(k);
  for (const [k, v] of tickets) if (v.exp <= now) tickets.delete(k);
}
setInterval(sweep, 60 * 1000).unref();

function safeReturn(v) {
  const s = String(v || '/');
  if (!s.startsWith('/') || s.startsWith('//')) return '/';
  return s.slice(0, 300);
}

function baseUrl(req) {
  const host = String(req.headers.host || '');
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${local ? 'http' : 'https'}://${host}`;
}

function html(res, code, title, body) {
  const page = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{margin:0;background:#0b0b0c;color:#f2ead6;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;
display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px;text-align:center}
.card{max-width:420px}h1{font-size:20px;color:#e3c16f;margin:0 0 12px}p{line-height:1.7;color:#cfc7b6;margin:0 0 20px}
a{display:inline-block;background:#8f6b20;color:#fff;text-decoration:none;padding:12px 22px;border-radius:12px}</style></head>
<body><div class="card"><h1>${title}</h1><p>${body}</p><a href="/">رجوع للتطبيق</a></div></body></html>`;
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(page);
}

// ---------- provider definitions ----------

const PROVIDERS = {
  google: {
    // The button stays hidden until the whole round trip is verified live.
    configured: () =>
      Boolean(GOOGLE_ID && GOOGLE_SECRET) && process.env.GOOGLE_SIGNIN_ENABLED === 'true',
    authUrl: (redirect, state) =>
      'https://accounts.google.com/o/oauth2/v2/auth?' +
      new URLSearchParams({
        client_id: GOOGLE_ID,
        redirect_uri: redirect,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        access_type: 'online',
        prompt: 'select_account',
      }),
    async profile(code, redirect) {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: GOOGLE_ID,
          client_secret: GOOGLE_SECRET,
          redirect_uri: redirect,
          grant_type: 'authorization_code',
        }),
      });
      const tok = await r.json().catch(() => ({}));
      if (!r.ok || !tok.access_token) throw new Error('google_token');
      const u = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tok.access_token}` },
      });
      const p = await u.json().catch(() => ({}));
      if (!u.ok || !p.email) throw new Error('google_profile');
      if (p.email_verified === false) throw new Error('email_unverified');
      return { sub: String(p.sub || ''), email: p.email, name: p.name || '' };
    },
  },
  facebook: {
    configured: () => Boolean(FB_ID && FB_SECRET),
    authUrl: (redirect, state) =>
      `https://www.facebook.com/${FB_VERSION}/dialog/oauth?` +
      new URLSearchParams({
        client_id: FB_ID,
        redirect_uri: redirect,
        response_type: 'code',
        scope: 'email,public_profile',
        state,
      }),
    async profile(code, redirect) {
      const t = await fetch(
        `https://graph.facebook.com/${FB_VERSION}/oauth/access_token?` +
          new URLSearchParams({
            client_id: FB_ID,
            client_secret: FB_SECRET,
            redirect_uri: redirect,
            code,
          }),
      );
      const tok = await t.json().catch(() => ({}));
      if (!t.ok || !tok.access_token) throw new Error('facebook_token');
      const u = await fetch(
        `https://graph.facebook.com/${FB_VERSION}/me?` +
          new URLSearchParams({ fields: 'id,name,email', access_token: tok.access_token }),
      );
      const p = await u.json().catch(() => ({}));
      if (!u.ok || !p.id) throw new Error('facebook_profile');
      if (!p.email) throw new Error('email_missing');
      return { sub: String(p.id), email: p.email, name: p.name || '' };
    },
  },
};

// ---------- handlers ----------

function start(req, res, name, query) {
  const p = PROVIDERS[name];
  if (!p || !p.configured()) {
    return html(res, 503, 'التسجيل غير متاح', 'تسجيل الدخول هذا غير مفعّل حالياً. استخدم البريد وكلمة السر.');
  }
  const state = b64(crypto.randomBytes(24));
  pending.set(state, {
    provider: name,
    action: query.get('action') === 'delete' ? 'delete' : 'signin',
    return_to: safeReturn(query.get('return')),
    exp: Date.now() + STATE_MS,
  });
  const redirect = `${baseUrl(req)}/api/auth/${name}/callback`;
  res.writeHead(302, { Location: p.authUrl(redirect, state), 'Cache-Control': 'no-store' });
  res.end();
}

async function callback(req, res, name, query, store) {
  const p = PROVIDERS[name];
  if (!p || !p.configured()) {
    return html(res, 503, 'التسجيل غير متاح', 'تسجيل الدخول هذا غير مفعّل حالياً.');
  }
  const state = String(query.get('state') || '');
  const entry = pending.get(state);
  pending.delete(state);
  if (!entry || entry.provider !== name || entry.exp <= Date.now()) {
    return html(res, 400, 'انتهت المحاولة', 'الرابط انتهت صلاحيته. ارجع للتطبيق وجرّب تاني.');
  }
  if (query.get('error')) {
    return html(res, 400, 'تم الإلغاء', 'ما تم إكمال تسجيل الدخول. ارجع للتطبيق وجرّب تاني.');
  }
  const code = String(query.get('code') || '');
  if (!code) return html(res, 400, 'خطأ', 'ما وصل كود تسجيل الدخول. جرّب تاني.');

  let prof;
  try {
    prof = await p.profile(code, `${baseUrl(req)}/api/auth/${name}/callback`);
  } catch (e) {
    const msg = String(e.message || '');
    if (msg === 'email_missing') {
      return html(res, 400, 'الإيميل مطلوب', 'فيسبوك ما رجّعش الإيميل. لازم توافق على مشاركة الإيميل عشان نكمّل.');
    }
    if (msg === 'email_unverified') {
      return html(res, 400, 'الإيميل غير موثّق', 'إيميل حساب جوجل ده مش موثّق. استخدم إيميل تاني.');
    }
    return html(res, 502, 'تعذّر الاتصال', 'ما قدرناش نكمّل تسجيل الدخول مع المزوّد. جرّب تاني.');
  }

  if (entry.action === 'delete') {
    // Prove the person still controls this social account, then hand the app a
    // short-lived ticket it redeems while signed in. Nothing is deleted here.
    try {
      const owner = await store.userForProfile(name, prof);
      if (!owner) return html(res, 404, 'مفيش حساب', 'مفيش حساب مربوط بالحساب ده.');
      const ticket = b64(crypto.randomBytes(24));
      tickets.set(ticket, { user_id: owner, exp: Date.now() + CODE_MS });
      const to = `/?delete_ticket=${encodeURIComponent(ticket)}`;
      res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
      return res.end();
    } catch (e) {
      return html(res, 500, 'خطأ', 'حصلت مشكلة. جرّب تاني.');
    }
  }

  try {
    const out = await store.linkOrCreate(name, prof);
    const once = b64(crypto.randomBytes(24));
    codes.set(once, { token: out.token, exp: Date.now() + CODE_MS });
    console.log('[oauth] callback stored code', once.slice(0, 8), 'map', codes.size, 'pid', process.pid);
    const to = entry.return_to === '/' ? `/?auth_code=${encodeURIComponent(once)}` : `${entry.return_to}${entry.return_to.includes('?') ? '&' : '?'}auth_code=${encodeURIComponent(once)}`;
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
    res.end();
  } catch (e) {
    return html(res, 500, 'خطأ', 'حصلت مشكلة وإحنا بنجهّز حسابك. جرّب تاني.');
  }
}

async function exchange(req, res, body, store) {
  const once = String((body && body.code) || '');
  const hit = codes.get(once);
  console.log('[oauth] exchange code', once.slice(0, 8), 'hit', Boolean(hit), 'map', codes.size, 'pid', process.pid);
  codes.delete(once);
  if (!hit || hit.exp <= Date.now()) return { error: 'bad_code' };
  const user = await store.userForToken(hit.token);
  if (!user) return { error: 'bad_code' };
  return { token: hit.token, user: store.publicUser(user) };
}

function providers() {
  return {
    google: PROVIDERS.google.configured(),
    facebook: PROVIDERS.facebook.configured(),
  };
}

function takeTicket(t) {
  const key = String(t || '');
  const hit = tickets.get(key);
  tickets.delete(key);
  if (!hit || hit.exp <= Date.now()) return null;
  return hit.user_id;
}

module.exports = { start, callback, exchange, providers, PROVIDERS, takeTicket };
