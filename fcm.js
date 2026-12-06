// MS10 Live - FCM match-event notifier (zero-dep).
//
// Polls ESPN scoreboards, diffs goals, cards and full time, and sends every
// event twice:
//   * data-only to <topic>__<type>, which 1.4.7 and later turn into a clip plus
//     a notification card of their own;
//   * the old notification payload to <topic>, which is all 1.4.5 and earlier
//     know how to show.
// Sending both means the server never has to know which app version is
// installed: an old build ignores the typed topics it never subscribed to, and
// a new build ignores the plain notification it no longer displays.
const crypto = require('crypto');

const PROJECT_ID = 'ms10-live';
const POLL_MS = 60 * 1000;
const SUMMARY_MS = 5 * 60 * 1000; // card/offside/VAR pass for live matches
const SLUGS = (process.env.FCM_LEAGUES ||
  'eng.1,esp.1,ita.1,ger.1,fra.1,uefa.champions,uefa.europa,caf.champions')
  .split(',').map((s) => s.trim()).filter(Boolean);
const CARD_EVENTS = process.env.FCM_CARD_EVENTS !== '0';

let _sa = null;
let _token = null;
let _tokenExp = 0;
const _state = new Map(); // eventId -> {hs, as, reds, status, seen, sumAt}
const _stats = { goal: 0, goalNoPlayer: 0, goalNoTotal: 0, goalNoPhoto: 0,
  yellow: 0, red: 0, offside: 0, penalty: 0, var: 0, fulltime: 0 };
let _helpers = {}; // filled by start(): rosterStats, squadFor, self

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

async function sendMessage(message) {
  const tok = await accessToken();
  await fetchJson(
    `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message }),
    }
  );
}

/** The shape 1.4.5 and earlier show. */
async function sendToTopic(topic, title, body) {
  await sendMessage({ topic, notification: { title, body }, android: { priority: 'HIGH' } });
}

/** The shape 1.4.7 and later build their own notification and clip from. */
async function sendDataToTopic(topic, data) {
  await sendMessage({ topic, data, android: { priority: 'HIGH' } });
}

function topicLeague(slug) {
  return 'league_' + slug.replace(/\./g, '_');
}

function topicsFor(m) {
  const topics = [topicLeague(m.slug)];
  if (m.homeId) topics.push(`team_${m.homeId}`);
  if (m.awayId) topics.push(`team_${m.awayId}`);
  return topics;
}

function scoreLine(m) {
  return `${m.home} ${m.hs} - ${m.as} ${m.away}`;
}

/**
 * One event, sent twice: the data-only push to the typed topic and the legacy
 * notification to the plain one. Every field the payload does not have is
 * simply left out, so the card shows what is real and nothing else.
 */
async function notifyEvent(m, type, opts) {
  const o = opts || {};
  const title = o.title || titleFor(type, m);
  const body = o.body || (scoreLine(m) + (m.minute ? ` (${m.minute})` : ''));
  const data = { type, title, body, match: String(m.id), slug: m.slug };
  if (m.minute) data.minute = String(m.minute);
  data.score = `${m.hs} - ${m.as}`;
  if (o.player) data.player = o.player;
  if (o.seasonTotal) data.season_total = String(o.seasonTotal);
  if (o.photo) data.photo = o.photo;

  // Legacy builds get exactly the events they get today (goal, red card, full
  // time) and nothing more: the new types go only to the typed topics, so
  // installing 1.4.7 does not quietly change what a 1.4.5 phone shows.
  const legacy = o.legacy !== false;
  for (const t of topicsFor(m)) {
    try {
      await sendDataToTopic(`${t}__${type}`, data);
    } catch (e) {
      console.error(`fcm data send failed [${t}__${type}]:`, e.message);
    }
    if (legacy) {
      try {
        await sendToTopic(t, title, body);
      } catch (e) {
        console.error(`fcm legacy send failed [${t}]:`, e.message);
      }
    }
  }
  _stats[type] = (_stats[type] || 0) + 1;
  console.log(`fcm sent ${type} [${data.score}] ${o.player || ''} ${title}`);
}

function titleFor(type, m) {
  const minute = m.minute ? ` ${m.minute}` : '';
  switch (type) {
    case 'goal': return `هدف! ⚽${minute}`;
    case 'yellow': return `كارت أصفر 🟨${minute}`;
    case 'red': return `كارت أحمر 🟥${minute}`;
    case 'offside': return `تسلل 🚩${minute}`;
    case 'penalty': return `ضربة جزاء 🥅${minute}`;
    case 'var': return `مراجعة VAR 📺${minute}`;
    case 'fulltime': return 'نهاية الماتش 🏁';
    default: return 'MS10 Live';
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

// ---------- the pieces the card needs, from ESPN's own match page ----------

async function summaryOf(slug, eventId) {
  const j = await fetchJson(
    `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary?event=${eventId}`);
  return j || {};
}

function keyEventsOf(sum) {
  const out = [];
  for (const k of sum.keyEvents || []) {
    out.push({
      id: String(k.id || ''),
      text: `${(k.type && k.type.text) || ''} ${k.text || ''}`.trim(),
      clock: (k.clock && k.clock.displayValue) || '',
      teamId: k.team && k.team.id,
      scoring: !!k.scoringPlay,
      athlete: ((k.participants || [])[0] || {}).athlete || null,
    });
  }
  for (const s of sum.scoringPlays || []) {
    const id = String(s.id || '');
    if (out.some((x) => x.id === id)) continue;
    out.push({
      id,
      text: `${(s.type && s.type.text) || ''} ${s.text || ''}`.trim(),
      clock: (s.clock && s.clock.displayValue) || '',
      teamId: s.team && s.team.id,
      scoring: true,
      athlete: ((s.participants || [])[0] || {}).athlete || null,
    });
  }
  return out;
}

/** The scoring play that made the score what it now is, for the side that scored. */
function lastGoalFor(events, teamId) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.scoring && (!teamId || !e.teamId || String(e.teamId) === String(teamId))) return e;
  }
  return null;
}

/**
 * Season goals for one athlete, from the same roster statistics the app's top
 * scorer card uses. Cached inside server.js's rosterStats path by the caller.
 */
async function seasonGoals(slug, teamId, athlete) {
  if (!_helpers.rosterStats || !teamId || !athlete) return null;
  try {
    const res = await _helpers.rosterStats('soccer', slug, String(teamId));
    const rows = (res && res.rows) || [];
    const byId = rows.find((r) => String(r.id) === String(athlete.id));
    if (byId) return byId.goals;
    const name = (athlete.displayName || '').toLowerCase();
    const byName = rows.find((r) => (r.name || '').toLowerCase() === name);
    return byName ? byName.goals : null;
  } catch (_) {
    return null;
  }
}

/** A 365 photo for the scorer, through the same squad lookup the app uses. */
async function photoFor(m, playerName) {
  if (!_helpers.squadFor || !_helpers.self || !playerName) return null;
  try {
    const sq = await _helpers.squadFor(m.home, m.away);
    const players = (sq && sq.players) || [];
    const norm = (s) => (s || '').toLowerCase().replace(/[^a-z\u0600-\u06FF ]/g, '').trim();
    const want = norm(playerName);
    if (!want) return null;
    const exact = players.find((p) => norm(p.name) === want);
    const last = want.split(' ').filter(Boolean).pop();
    const byLast = exact || players.filter((p) => norm(p.name).split(' ').filter(Boolean).pop() === last);
    const pick = exact || (byLast.length === 1 ? byLast[0] : null);
    if (!pick || !pick.athleteId) return null;
    return `${_helpers.self}/api/photo365?id=${pick.athleteId}`;
  } catch (_) {
    return null;
  }
}

async function goalPayload(m, prev) {
  const scoredHome = m.hs > prev.hs;
  const teamId = scoredHome ? m.homeId : m.awayId;
  let player = null;
  let minute = m.minute;
  let total = null;
  let photo = null;
  try {
    const sum = await summaryOf(m.slug, m.id);
    const events = keyEventsOf(sum);
    const goal = lastGoalFor(events, teamId);
    if (goal) {
      if (goal.athlete && goal.athlete.displayName) player = goal.athlete.displayName;
      if (goal.clock) minute = goal.clock;
      total = await seasonGoals(m.slug, teamId, goal.athlete);
    }
    if (player) photo = await photoFor(m, player);
  } catch (e) {
    console.error(`goal detail failed [${m.id}]:`, e.message);
  }
  if (!player) _stats.goalNoPlayer += 1;
  if (!total) _stats.goalNoTotal += 1;
  if (!photo) _stats.goalNoPhoto += 1;
  return { player, seasonTotal: total, photo, minute, title: titleFor('goal', { ...m, minute }) };
}

// ---------- the card / offside / penalty / VAR pass ----------

function classify(text) {
  const t = (text || '').toLowerCase();
  if (/\bvar\b|video review/.test(t)) return 'var';
  if (/penalty/.test(t) && !/scored/.test(t)) return 'penalty';
  if (/offside/.test(t)) return 'offside';
  if (/yellow|second yellow/.test(t)) return 'yellow';
  if (/red card|sent off/.test(t)) return 'red';
  return null;
}

/**
 * Yellow cards, offsides, penalties and VAR reviews only exist on the match
 * page, not the scoreboard, so live matches get their page read every few
 * minutes and each new key event is classified. A goal is skipped here: the
 * scoreboard already caught it, with the scorer and his season total.
 */
async function scanMatchPage(m, st) {
  if (!CARD_EVENTS) return;
  if (st.status !== 'in') return;
  const now = Date.now();
  if (st.sumAt && now - st.sumAt < SUMMARY_MS) return;
  st.sumAt = now;
  let sum;
  try {
    sum = await summaryOf(m.slug, m.id);
  } catch (e) {
    console.error(`summary scan failed [${m.id}]:`, e.message);
    return;
  }
  const seen = st.seen || (st.seen = new Set());
  for (const e of keyEventsOf(sum)) {
    if (!e.id || seen.has(e.id)) continue;
    seen.add(e.id);
    if (e.scoring) continue;
    const type = classify(e.text);
    if (!type) continue;
    const player = e.athlete && e.athlete.displayName ? e.athlete.displayName : null;
    await notifyEvent({ ...m, minute: e.clock || m.minute }, type, {
      player,
      legacy: false, // new event types: 1.4.7 and later only
      title: titleFor(type, { ...m, minute: e.clock || m.minute }),
      body: scoreLine(m) + (e.clock ? ` (${e.clock})` : '') + (player ? ` — ${player}` : ''),
    });
  }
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
      const st = _state.get(m.id) || { seen: new Set() };
      st.hs = m.hs; st.as = m.as; st.reds = m.reds; st.status = m.status;
      _state.set(m.id, st);
      if (!prev) continue; // first sighting: baseline only
      if (m.status === 'in' || prev.status === 'in') {
        if (m.hs + m.as > prev.hs + prev.as) {
          const g = await goalPayload(m, prev);
          await notifyEvent({ ...m, minute: g.minute }, 'goal', {
            player: g.player, seasonTotal: g.seasonTotal, photo: g.photo, title: g.title,
          });
        } else if (m.reds > prev.reds) {
          await notifyEvent(m, 'red', { title: titleFor('red', m) });
        } else if (m.status === 'post' && prev.status !== 'post') {
          await notifyEvent(m, 'fulltime', { title: titleFor('fulltime', m) });
        }
      }
      await scanMatchPage(m, st);
    }
  }
}

function start(helpers) {
  _helpers = helpers || {};
  try {
    sa();
  } catch (e) {
    console.log('fcm: disabled (' + e.message + ')');
    return;
  }
  console.log(`fcm: polling ${SLUGS.length} leagues every ${POLL_MS / 1000}s` +
    (CARD_EVENTS ? `, match pages every ${SUMMARY_MS / 1000}s for cards/offside/VAR` : ''));
  pollOnce().catch((e) => console.error('fcm poll:', e.message));
  setInterval(() => pollOnce().catch((e) => console.error('fcm poll:', e.message)), POLL_MS)
    .unref();
}

module.exports = {
  start,
  sendToTopic,
  sendDataToTopic,
  stats: () => ({ ..._stats }),
  // Exposed for the offline probe that measures how often the card's fields
  // are actually available on real matches.
  _internals: { goalPayload, classify, keyEventsOf, lastGoalFor, seasonGoals, photoFor, setHelpers: (h) => { _helpers = h || {}; } },
};
