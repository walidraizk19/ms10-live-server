// MS10 Live - FCM match-event notifier (zero-dep).
// Polls ESPN scoreboards, diffs goals/red cards, sends Arabic push
// notifications via FCM HTTP v1 to league/team topics.
const crypto = require('crypto');

const PROJECT_ID = 'ms10-live';
const POLL_MS = 60 * 1000;
const SLUGS = (process.env.FCM_LEAGUES ||
  'eng.1,esp.1,ita.1,ger.1,fra.1,uefa.champions,uefa.europa,caf.champions')
  .split(',').map((s) => s.trim()).filter(Boolean);

let _sa = null;
let _token = null;
let _tokenExp = 0;
const _state = new Map(); // eventId -> {hs, as, reds, status, done}

function sa() {
  if (_sa) return _sa;
  const raw = process.env.FIREBASE_SA_JSON;
  if (!raw) throw new Error('FIREBASE_SA_JSON not set');
  _sa = JSON.parse(raw);
  return _sa;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function fetchJson(url, opts) {
  const r = await fetch(url, opts);
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch (_) {}
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}: ${t.slice(0, 200)}`);
  return j;
}

async function accessToken() {
  if (_token && Date.now() < _tokenExp - 60000) return _token;
  const c = sa();
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: c.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: c.token_uri,
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claims}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), c.private_key);
  const jwt = `${unsigned}.${b64url(sig)}`;
  const j = await fetchJson(c.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });
  _token = j.access_token;
  _tokenExp = Date.now() + (j.expires_in || 3600) * 1000;
  return _token;
}

async function sendToTopic(topic, title, body) {
  const tok = await accessToken();
  await fetchJson(
    `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          topic,
          notification: { title, body },
          android: { priority: 'HIGH' },
        },
      }),
    }
  );
}

function topicLeague(slug) {
  return 'league_' + slug.replace(/\./g, '_');
}

async function notifyEvent(m, title) {
  const body = `${m.home} ${m.hs} - ${m.as} ${m.away}` +
    (m.minute ? ` (${m.minute})` : '');
  const topics = [topicLeague(m.slug)];
  if (m.homeId) topics.push(`team_${m.homeId}`);
  if (m.awayId) topics.push(`team_${m.awayId}`);
  for (const t of topics) {
    try {
      await sendToTopic(t, title, body);
      console.log(`fcm sent [${t}] ${title} ${body}`);
    } catch (e) {
      console.error(`fcm send failed [${t}]:`, e.message);
    }
  }
}

function parseEvents(slug, data) {
  const out = [];
  for (const ev of (data && data.events) || []) {
    try {
      const comp = ev.competitions && ev.competitions[0];
      if (!comp) continue;
      const home = (comp.competitors || []).find((c) => c.homeAway === 'home');
      const away = (comp.competitors || []).find((c) => c.homeAway === 'away');
      if (!home || !away) continue;
      const reds = (comp.competitors || []).reduce((n, c) =>
        n + (((c.statistics || []).find((s) => s.name === 'redCards') || {})
          .displayValue | 0), 0);
      out.push({
        id: ev.id,
        slug,
        home: home.team.shortDisplayName || home.team.displayName,
        away: away.team.shortDisplayName || away.team.displayName,
        homeId: home.team.id,
        awayId: away.team.id,
        hs: parseInt(home.score || '0', 10) || 0,
        as: parseInt(away.score || '0', 10) || 0,
        reds,
        status: (ev.status && ev.status.type && ev.status.type.state) || 'pre',
        minute: ev.status && ev.status.displayClock || '',
      });
    } catch (_) {}
  }
  return out;
}

async function pollOnce() {
  for (const slug of SLUGS) {
    let data;
    try {
      data = await fetchJson(
        `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?limit=200`);
    } catch (e) {
      console.error(`scoreboard ${slug} failed:`, e.message);
      continue;
    }
    for (const m of parseEvents(slug, data)) {
      const prev = _state.get(m.id);
      _state.set(m.id, { hs: m.hs, as: m.as, reds: m.reds, status: m.status });
      if (!prev) continue; // first sighting: baseline only
      if (m.status === 'in' || prev.status === 'in') {
        if (m.hs + m.as > prev.hs + prev.as) {
          await notifyEvent(m, 'جوووول! ⚽');
        } else if (m.reds > prev.reds) {
          await notifyEvent(m, 'كارت أحمر 🟥');
        } else if (m.status === 'post' && prev.status !== 'post') {
          await notifyEvent(m, 'نهاية الماتش 🏁');
        }
      }
    }
  }
}

function start() {
  try {
    sa();
  } catch (e) {
    console.log('fcm: disabled (' + e.message + ')');
    return;
  }
  console.log(`fcm: polling ${SLUGS.length} leagues every ${POLL_MS / 1000}s`);
  pollOnce().catch((e) => console.error('fcm poll:', e.message));
  setInterval(() => pollOnce().catch((e) => console.error('fcm poll:', e.message)), POLL_MS)
    .unref();
}

module.exports = { start, sendToTopic };
