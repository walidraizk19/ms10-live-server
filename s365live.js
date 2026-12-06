// 365Scores live feed: match resolution + a normalised live state.
//
// Why a resolver: our app knows a match by its ESPN event id, 365 knows it by
// its own gameId, so we have to join the two once per match. Their
// per-competitor games endpoint does NOT filter (asking for one team returns
// hundreds of unrelated fixtures), so we resolve both competitors by search
// and then filter the games ourselves by both ids and the kickoff window.
const API = 'https://webws.365scores.com/web';
const UA = 'Mozilla/5.0 (compatible; MS10Live/1.0)';

const _cache = new Map(); // key -> {at, ttl, value}

function cacheGet(key) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  return undefined;
}

function cacheSet(key, value, ttl) {
  _cache.set(key, { at: Date.now(), ttl, value });
  return value;
}

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 365 competitor id for a team name, '' when it cannot be found. */
async function competitorId(name) {
  const key = 'comp:' + norm(name);
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;
  try {
    const d = await getJson(
      `${API}/search/?appTypeId=5&langId=1&query=${encodeURIComponent(name)}`);
    const want = norm(name);
    const list = d.competitors || [];
    // Prefer an exact name match, then a containment match.
    let best = list.find((c) => norm(c.name) === want);
    if (!best) {
      best = list.find((c) => {
        const n = norm(c.name);
        return n.includes(want) || want.includes(n);
      });
    }
    if (!best) {
      // ESPN and 365 do not always agree on a club's name: ESPN says
      // "Athletic Club", 365 says "Athletic Bilbao". Take the first football
      // club that shares a word with what we were given.
      const wantWords = want.split(' ').filter((w) => w.length > 2);
      best = list.find((c) => {
        if (c.sportId && Number(c.sportId) !== 1) return false;
        const cw = norm(c.name).split(' ').filter((w) => w.length > 2);
        return cw.some((t) => wantWords.some((u) => t === u || t.startsWith(u) || u.startsWith(t)));
      });
    }
    return cacheSet(key, best ? best.id : 0, 12 * 60 * 60 * 1000);
  } catch (_) {
    return cacheSet(key, 0, 5 * 60 * 1000);
  }
}

/**
 * Find the 365 game id for a fixture.
 * @param {string} home away team names
 * @param {string|number} startUtc ISO string or epoch ms of kickoff
 */
async function resolve(home, away, startUtc) {
  const start = startUtc ? new Date(startUtc).getTime() : 0;
  const key = `resolve:${norm(home)}|${norm(away)}|${Math.round(start / 3600000)}`;
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;

  const [hid, aid] = await Promise.all([competitorId(home), competitorId(away)]);
  if (!hid || !aid) return cacheSet(key, null, 30 * 60 * 1000);

  let games = [];
  try {
    const d = await getJson(
      `${API}/games/?competitorId=${hid}&appTypeId=5&langId=1&sports=1`);
    games = d.games || [];
  } catch (_) {
    return cacheSet(key, null, 5 * 60 * 1000);
  }

  // The per-competitor list is thin for upcoming fixtures, so also look at
  // the current-games feed (that is where a match sits around kickoff).
  if (!games.length) {
    try {
      const cur = await getJson(
        `${API}/games/current/?appTypeId=5&langId=1&sports=1`);
      games = cur.games || [];
    } catch (_) {}
  }

  let pairs = games.filter((g) => {
    const h = g.homeCompetitor && g.homeCompetitor.id;
    const a = g.awayCompetitor && g.awayCompetitor.id;
    return (h === hid && a === aid) || (h === aid && a === hid);
  });
  if (!pairs.length) {
    // Last resort: the current feed keyed by team names, which is how the
    // squad lookup has always found an upcoming match.
    try {
      const cur = await getJson(
        `${API}/games/current/?appTypeId=5&langId=1&sports=1`);
      // Match on ids first, then on names: the competitor search can land on
      // a different club with a similar name (a B team, a women's side).
      const wantH = norm(home);
      const wantA = norm(away);
      const nameHit = (x, want) => {
        const n = norm(x);
        return n === want || n.includes(want) || want.includes(n);
      };
      pairs = (cur.games || []).filter((g) => {
        const h = g.homeCompetitor && g.homeCompetitor.id;
        const a = g.awayCompetitor && g.awayCompetitor.id;
        if ((h === hid && a === aid) || (h === aid && a === hid)) return true;
        const hn = g.homeCompetitor && g.homeCompetitor.name;
        const an = g.awayCompetitor && g.awayCompetitor.name;
        return (nameHit(hn, wantH) && nameHit(an, wantA)) ||
          (nameHit(hn, wantA) && nameHit(an, wantH));
      });
    } catch (_) {}
  }
  if (!pairs.length && start) {
    // 365's per-competitor list does not filter, and its current feed only
    // carries fixtures around kickoff. When we know the date, ask the
    // allscores feed for that day: it still lists finished matches.
    try {
      const s365 = require('./s365.js');
      const id = await s365.resolveByDate(home, away, new Date(start));
      if (id) {
        s365.rememberFixture(home, away, id, 6 * 60 * 60 * 1000);
        return cacheSet(key, id, 6 * 60 * 60 * 1000);
      }
    } catch (_) {}
  }
  if (!pairs.length) return cacheSet(key, null, 30 * 60 * 1000);

  // Closest kickoff to the one we already know wins.
  let best = pairs[0];
  if (start) {
    let bestGap = Infinity;
    for (const g of pairs) {
      const t = new Date(g.startTime).getTime();
      const gap = Math.abs(t - start);
      if (gap < bestGap) {
        bestGap = gap;
        best = g;
      }
    }
    // A generous window: kickoff times drift between providers and a match
    // that has run long can sit hours from the scheduled time.
    if (bestGap > 12 * 3600 * 1000) {
      return cacheSet(key, null, 30 * 60 * 1000);
    }
  }
  // Cache for the match: short while it is live, long once it has ended.
  const live = /inprogress|live/i.test(String(best.statusGroup || ''));
  // Share the resolved fixture with the squad lookup so both agree on it.
  try { require('./s365.js').rememberFixture(home, away, best.id, live ? 60 * 1000 : 6 * 3600 * 1000); } catch (_) {}
  return cacheSet(key, best.id, live ? 60 * 1000 : 6 * 3600 * 1000);
}

// 365 sends eventType as an object {id, name, subTypeId}. Ids confirmed
// against live payloads: 1 Goal, 2 Yellow Card, 1000 Substitution, 12 Woodwork.
const EVENT_KIND = {
  1: 'goal',
  2: 'yellow',
  3: 'red',
  4: 'penalty',
  5: 'owngoal',
  6: 'penmiss',
  7: 'var',
  8: 'yellowred',
  1000: 'sub',
  12: 'woodwork',
};

function eventKind(e) {
  const t = e && e.eventType;
  if (!t) return '';
  const id = typeof t === 'object' ? t.id : t;
  const name = typeof t === 'object' ? String(t.name || '') : '';
  if (EVENT_KIND[id]) return EVENT_KIND[id];
  const n = name.toLowerCase();
  if (n.includes('own goal')) return 'owngoal';
  if (n.includes('penalty') && n.includes('miss')) return 'penmiss';
  if (n.includes('penalty')) return 'penalty';
  if (n.includes('goal')) return 'goal';
  if (n.includes('red')) return 'red';
  if (n.includes('yellow')) return 'yellow';
  if (n.includes('substitution')) return 'sub';
  if (n.includes('var')) return 'var';
  return '';
}

function scoreOf(comp) {
  if (!comp) return null;
  const n = Number(comp.score);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Normalised live state for a 365 game id. */
async function liveGame(gameId) {
  const id = String(gameId || '').replace(/\D/g, '');
  if (!id) return null;
  const key = 'game:' + id;
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;

  const d = await getJson(
    `${API}/game/?gameId=${id}&appTypeId=5&langId=1&withStats=true`);
  const g = d.game || {};
  const homeId = g.homeCompetitor && g.homeCompetitor.id;
  // Events reference the member id, not the athlete id, so index both.
  const names = new Map();
  for (const m of g.members || []) {
    if (m.athleteId) names.set(m.athleteId, m.name);
    if (m.id) names.set(m.id, m.name);
  }

  const events = [];
  for (const e of g.events || []) {
    const kind = eventKind(e);
    if (!kind) continue;
    events.push({
      minute: e.gameTimeDisplay || (e.gameTime != null ? `${e.gameTime}'` : ''),
      minuteNum: e.gameTime == null ? null : e.gameTime,
      kind,
      side: e.competitorId === homeId ? 'home' : 'away',
      player: names.get(e.playerId) || '',
      playerId: e.playerId || null,
      subOn: kind === 'sub' && e.extraPlayers && e.extraPlayers.length
        ? names.get(e.extraPlayers[0]) || ''
        : '',
    });
  }

  const stages = g.stages || [];
  const statusText = String(g.statusText || '').trim();
  // 365 says "Halftime" (one word), so match the word, not just "HT"/"Half Time".
  const halfWord = /^(ht|half|halftime|half time|نصف|منتصف)/i.test(statusText);
  const atHalf = halfWord || (stages.some(
    (s) => /halftime|HT/i.test(String(s.shortName || s.name || '')) &&
      s.isEnded !== false) && /half|ht|نصف/i.test(statusText));

  const value = {
    gameId: Number(id),
    status: g.statusText || '',
    statusGroup: g.statusGroup || '',
    minute: g.gameTimeDisplay || '',
    clock: g.preciseGameTime || g.gameTime || null,
    halftime: atHalf,
    home: g.homeCompetitor && g.homeCompetitor.name,
    away: g.awayCompetitor && g.awayCompetitor.name,
    homeId,
    awayId: g.awayCompetitor && g.awayCompetitor.id,
    // 365 uses -1 for "no score yet" before kickoff.
    hs: scoreOf(g.homeCompetitor),
    as: scoreOf(g.awayCompetitor),
    hasLineups: !!g.hasLineups,
    events,
    updatedAt: new Date().toISOString(),
  };
  // 365 publishes a ttl for this payload; keep our copy inside it.
  const ttl = Math.max(3, Math.min(15, Number(d.ttl) || 5)) * 1000;
  return cacheSet(key, value, ttl);
}

/** Resolve a fixture and return its live state in one call. */
async function stateFor(home, away, startUtc) {
  const gameId = await resolve(home, away, startUtc);
  if (!gameId) return { ok: false, reason: 'no 365 match for this fixture' };
  const g = await liveGame(gameId);
  if (!g) return { ok: false, reason: 'no 365 game payload' };
  return Object.assign({ ok: true }, g);
}

module.exports = { resolve, liveGame, stateFor, competitorId };
