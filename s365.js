// 365Scores squads: player photos (and, when they expose it, the field
// position) for a match, keyed by the athlete id their own feed uses.
//
// We never resolve a player by name search - that returns several people with
// the same name. The ids come from the match the two teams actually play.
//
// Two ways to find that match:
//   1. 365's current feed, which only lists fixtures around kickoff and drops
//      them once the match ends.
//   2. 365's allscores feed for a date, which still returns finished matches
//      months later, with their lineups and athlete ids. This is the path for
//      every match that has left the current feed.
const IMG = 'https://imagecache.365scores.com/image/upload/f_png,w_300/v1/Athletes/';
// Club crests live under a different path on the same image host.
const IMG_COMP = 'https://imagecache.365scores.com/image/upload/f_png,w_100/v1/Competitors/';
const API = 'https://webws.365scores.com/web';
const UA = 'Mozilla/5.0 (compatible; MS10Live/1.0)';
const recent = require('./recent_fixtures.js');

const _cache = new Map(); // key -> {at, ttl, value}
// Bounded: photo bytes, day lists and fixture ids only. Nothing grows forever.
const MAX_PHOTOS = 300;
const MAX_CRESTS = 400;
const MAX_DAYS = 24;
const MAX_FIXTURES = 400;
const CAP = MAX_PHOTOS + MAX_CRESTS + MAX_DAYS + MAX_FIXTURES;

function cGet(key) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  return undefined;
}

function cap() {
  if (_cache.size <= CAP) return;
  const now = Date.now();
  for (const [k, v] of [..._cache.entries()]) {
    if (now - v.at >= v.ttl) _cache.delete(k);
  }
  if (_cache.size <= CAP) return;
  // Oldest photos go first; they are the biggest entries.
  for (const prefix of ['photo:', 'crest:']) {
    const imgs = [..._cache.entries()].filter(([k]) => k.startsWith(prefix)).sort((a, b) => a[1].at - b[1].at);
    for (let i = 0; i < imgs.length && _cache.size > CAP; i++) _cache.delete(imgs[i][0]);
  }
}

function cSet(key, value, ttl) {
  _cache.set(key, { at: Date.now(), ttl, value });
  cap();
  return value;
}

async function getJson(url) {
  const opts = { headers: { 'User-Agent': UA } };
  try { opts.signal = AbortSignal.timeout(9000); } catch (_) {}
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u0600-\u06FF ]+/g, ' ')
    .replace(/\b(fc|sc|cf|club|football|de|the|ac|of)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(s) {
  return norm(s).split(' ').filter((w) => w.length > 2);
}

function tokenish(a, b) {
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.length >= 3 && l.startsWith(s);
}

/** Do these two names mean the same club? Tolerates "FC Barcelona"/"Barcelona"
 *  and ESPN's "Athletic Club" against 365's "Athletic Bilbao". */
function sameTeam(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.includes(y) || y.includes(x)) return true;
  const wx = words(a), wy = words(b);
  if (!wx.length || !wy.length) return false;
  const [small, big] = wx.length <= wy.length ? [wx, wy] : [wy, wx];
  return small.every((t) => big.some((u) => tokenish(t, u)));
}

/** 365 competitor candidates for a name (football first, exact names first). */
async function searchCompetitors(name) {
  const key = 'search:' + norm(name);
  const hit = cGet(key);
  if (hit !== undefined) return hit;
  try {
    const d = await getJson(`${API}/search/?appTypeId=5&langId=1&query=${encodeURIComponent(name)}`);
    const want = norm(name);
    const list = (d.competitors || [])
      .filter((c) => !c.sportId || Number(c.sportId) === 1)
      .map((c) => ({ id: c.id, name: c.name || '' }))
      .filter((c) => sameTeam(c.name, name) || norm(c.name).includes(want) || want.includes(norm(c.name)) || words(c.name).some((t) => words(name).some((u) => tokenish(t, u))))
      .slice(0, 8);
    return cSet(key, list, 12 * 60 * 60 * 1000);
  } catch (_) {
    return cSet(key, [], 5 * 60 * 1000);
  }
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function ddmmyyyy(d) {
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** Every football match 365 lists for one calendar day (Cairo time), compact. */
async function dayGames(day) {
  const key = 'day:' + ddmmyyyy(day);
  const hit = cGet(key);
  if (hit !== undefined) return hit;
  const ds = ddmmyyyy(day);
  const today = ddmmyyyy(new Date());
  try {
    const d = await getJson(
      `${API}/games/allscores/?appTypeId=5&langId=1&timezoneName=Africa%2FCairo&userCountryId=63&sports=1&startDate=${ds}&endDate=${ds}`
    );
    const games = (d.games || []).map((g) => ({
      id: g.id,
      h: (g.homeCompetitor || {}).id,
      a: (g.awayCompetitor || {}).id,
      hn: (g.homeCompetitor || {}).name || '',
      an: (g.awayCompetitor || {}).name || '',
      start: g.startTime || '',
      status: g.statusText || '',
      comp: g.competitionDisplayName || '',
    }));
    return cSet(key, games, ds === today ? 5 * 60 * 1000 : 12 * 60 * 60 * 1000);
  } catch (_) {
    return cSet(key, [], 2 * 60 * 1000);
  }
}

function parseHint(hint) {
  if (!hint) return null;
  const s = String(hint).trim();
  let t = NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) t = new Date(`${s}T12:00:00Z`).getTime();
  else t = new Date(s).getTime();
  return Number.isFinite(t) ? new Date(t) : null;
}

/** 365 game id for these two clubs around a date, or null. */
async function resolveByDate(home, away, when) {
  const base = when instanceof Date && !isNaN(when.getTime()) ? when : null;
  if (!base) return null;
  const [ch, ca] = await Promise.all([searchCompetitors(home), searchCompetitors(away)]);
  const hIds = new Set(ch.map((c) => c.id));
  const aIds = new Set(ca.map((c) => c.id));
  const scan = (games) => {
    // Id matches win: the club is then identified by 365's own id, not by name.
    let best = null, bestGap = Infinity;
    for (const g of games) {
      const idHit = (hIds.has(g.h) && aIds.has(g.a)) || (hIds.has(g.a) && aIds.has(g.h));
      if (!idHit) continue;
      const gap = Math.abs(new Date(g.start).getTime() - base.getTime());
      if (gap < bestGap) { bestGap = gap; best = g; }
    }
    if (best && bestGap <= 36 * 3600 * 1000) return best.id;
    // No usable id: fall back to the names, still anchored to the same day.
    best = null; bestGap = Infinity;
    for (const g of games) {
      const hit = (sameTeam(g.hn, home) && sameTeam(g.an, away)) || (sameTeam(g.hn, away) && sameTeam(g.an, home));
      if (!hit) continue;
      const gap = Math.abs(new Date(g.start).getTime() - base.getTime());
      if (gap < bestGap) { bestGap = gap; best = g; }
    }
    return best && bestGap <= 36 * 3600 * 1000 ? best.id : null;
  };

  // The day itself first: one fetch covers the usual case. The neighbours only
  // matter for a kickoff that 365 files on the other side of midnight.
  const hit = scan(await dayGames(base));
  if (hit) return hit;
  const neighbours = await Promise.all(
    [-1, 1].map((k) => dayGames(new Date(base.getTime() + k * 86400000)))
  );
  for (const games of neighbours) {
    const id = scan(games);
    if (id) return id;
  }
  return null;
}

/** Fixture key so a resolved game id is reused across calls. */
function fixtureKey(home, away) {
  const a = norm(home), b = norm(away);
  return 'fx:' + (a <= b ? a + '|' + b : b + '|' + a);
}

function rememberFixture(home, away, gameId, ttl) {
  if (!home || !away || !gameId) return;
  cSet(fixtureKey(home, away), gameId, ttl || 6 * 60 * 60 * 1000);
}

/** A game id from 365's current feed (fixtures around kickoff). */
async function findGame(home, away) {
  const key = 'games:' + norm(home) + '|' + norm(away);
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < 120000) return hit.value;
  let found = null;
  try {
    const data = await getJson(`${API}/games/current/?appTypeId=5&langId=1&sports=1`);
    for (const g of data.games || []) {
      const h = g.homeCompetitor && g.homeCompetitor.name;
      const a = g.awayCompetitor && g.awayCompetitor.name;
      if ((sameTeam(h, home) && sameTeam(a, away)) || (sameTeam(h, away) && sameTeam(a, home))) {
        found = g;
        break;
      }
    }
  } catch (_) {}
  _cache.set(key, { at: Date.now(), ttl: 120000, value: found });
  return found;
}

/** Which 365 game is the app looking at? */
async function resolveGame(home, away, opts) {
  const o = opts || {};
  const remembered = cGet(fixtureKey(home, away));
  if (remembered) return remembered;

  // 1. A date the app (or the page URL) already told us about.
  let when = parseHint(o.start || o.date);
  // 2. The match the app is showing, from the ESPN summary it just fetched.
  if (!when) when = parseHint(await recent.waitFor(home, away, o.waitMs == null ? 1200 : o.waitMs));
  if (when) {
    const id = await resolveByDate(home, away, when);
    if (id) {
      rememberFixture(home, away, id, 24 * 60 * 60 * 1000);
      return id;
    }
  }

  // 3. Still on 365's current feed (kickoff near, or match just ended).
  const g = await findGame(home, away);
  if (g) {
    rememberFixture(home, away, g.id, 3 * 60 * 60 * 1000);
    return g.id;
  }

  // 4. No date at all: only accept a match from the last three days, which is
  //    the "finished yesterday, photos went missing" case. Anything older
  //    needs the date, and guessing one would risk showing the wrong match.
  for (let k = 0; k < 3; k++) {
    const day = new Date(Date.now() - k * 86400000);
    const id = await resolveByDate(home, away, day);
    if (id) {
      rememberFixture(home, away, id, 6 * 60 * 60 * 1000);
      return id;
    }
  }
  return null;
}

/** Squad for a match: [{id, athleteId, name, number, photo, side}] */
async function squadFor(home, away, opts) {
  if (!home || !away) return { ok: false, reason: 'bad fixture' };
  const gameId = await resolveGame(home, away, opts);
  if (!gameId) return { ok: false, reason: 'no 365 match for these teams' };

  const key = 'game:' + gameId;
  const hit = cGet(key);
  if (hit !== undefined) return hit;

  const d = await getJson(
    `${API}/game/?gameId=${gameId}&appTypeId=5&langId=1&withStats=true&timezoneName=Africa%2FCairo`
  );
  const g = d.game || {};
  const homeId = g.homeCompetitor && g.homeCompetitor.id;

  // Lineup entries carry the member id, so they join straight onto members.
  const lineup = new Map();
  for (const comp of [g.homeCompetitor, g.awayCompetitor]) {
    const lin = (comp && comp.lineups) || null;
    for (const m of (lin && lin.members) || []) {
      lineup.set(m.id, {
        starter: m.status === 1,
        position: (m.position && m.position.name) || '',
        role: (m.formation && m.formation.name) || '',
        line: m.yardFormation ? m.yardFormation.line : null,
        fieldPosition: m.yardFormation ? m.yardFormation.fieldPosition : null,
      });
    }
  }

  const players = (g.members || []).map((m) => {
    const l = lineup.get(m.id) || null;
    return {
      athleteId: m.athleteId,
      name: m.name,
      number: m.jerseyNumber == null ? '' : String(m.jerseyNumber),
      photo: m.athleteId ? IMG + m.athleteId : '',
      side: m.competitorId === homeId ? 'home' : 'away',
      starter: l ? l.starter : null,
      position: l ? l.position : '',
      role: l ? l.role : '',
      line: l ? l.line : null,
      fieldPosition: l ? l.fieldPosition : null,
    };
  });

  // ESPN and 365 do not always write a name the same way: 365 has
  // "Rodri Hernandez", ESPN has "Rodri". The app builds its photo map from the
  // names in this list, so a player whose ESPN name is just the first word
  // finds no photo and shows a silhouette. Add that first name as an extra
  // entry, but only when it is unique across both squads, so an alias can
  // never put one player's face on another player.
  const firstWord = (n) => String(n || '').trim().split(/\s+/)[0] || '';
  const seen = new Map();
  for (const p of players) {
    const f = norm(firstWord(p.name));
    if (f) seen.set(f, (seen.get(f) || 0) + 1);
  }
  const named = new Set(players.map((p) => norm(p.name)));
  const aliases = [];
  for (const p of players) {
    const first = firstWord(p.name);
    const f = norm(first);
    if (!f || f.length < 3) continue;
    if (String(p.name || '').trim().split(/\s+/).length < 2) continue;
    if ((seen.get(f) || 0) !== 1) continue;
    if (named.has(f)) continue;
    named.add(f);
    aliases.push({
      athleteId: p.athleteId,
      name: first,
      number: p.number,
      photo: p.photo,
      side: p.side,
      starter: null,
      position: '',
      role: '',
      line: null,
      fieldPosition: null,
      alias: true,
    });
  }
  const roster = aliases.length ? players.concat(aliases) : players;

  const value = {
    ok: true,
    gameId,
    status: g.statusText || '',
    clock: g.gameTimeDisplay || '',
    home: g.homeCompetitor && g.homeCompetitor.name,
    away: g.awayCompetitor && g.awayCompetitor.name,
    homeScore: g.homeCompetitor && g.homeCompetitor.score,
    awayScore: g.awayCompetitor && g.awayCompetitor.score,
    formation: {
      home: (g.homeCompetitor && g.homeCompetitor.lineups && g.homeCompetitor.lineups.formation) || '',
      away: (g.awayCompetitor && g.awayCompetitor.lineups && g.awayCompetitor.lineups.formation) || '',
    },
    players: roster,
  };
  const live = /inprogress|live/i.test(String(g.statusGroup || ''));
  return cSet(key, value, live ? 60 * 1000 : 30 * 60 * 1000);
}

/** Proxy a 365 athlete photo so the app never hotlinks their CDN directly. */
async function photo(athleteId) {
  const id = String(athleteId || '').replace(/\D/g, '');
  if (!id) return null;
  const key = 'photo:' + id;
  const cachedPhoto = _cache.get(key);
  if (cachedPhoto && Date.now() - cachedPhoto.at < 24 * 3600 * 1000) {
    return cachedPhoto.value;
  }
  const r = await fetch(IMG + id, { headers: { 'User-Agent': UA } });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  const value = { type: r.headers.get('content-type') || 'image/png', buf };
  cSet(key, value, 24 * 3600 * 1000);
  return value;
}

/** A 365 club crest, or null when 365 has none for that competitor id. */
async function crest(competitorId) {
  const id = String(competitorId || '').replace(/\D/g, '');
  if (!id || id === '0') return null;
  const key = 'crest:' + id;
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return hit.value;
  const r = await fetch(IMG_COMP + id, { headers: { 'User-Agent': UA } });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  // 365 answers a missing id with an empty 404 body, not an image.
  if (buf.length < 500) return null;
  const value = { type: r.headers.get('content-type') || 'image/png', buf };
  return cSet(key, value, 24 * 3600 * 1000);
}

/** Names that are a different club, not the first team: youth, reserves, women. */
function isVariant(name) {
  const n = String(name || '');
  return /\b(u-?\d{2}|u\d{2}|u\d{1}|b|ii|iii|reserves?|academy|youth|women|womens|ladies|femenino|feminino)\b/i.test(n) ||
    /\(w\)|\bw$|\bfem\b/i.test(n);
}

/** 365 competitor id for a club name, from the day's fixtures first, then search. */
async function competitorForName(name, day) {
  const want = norm(name);
  if (!want) return 0;
  const key = 'crestname:' + want + '|' + (day ? ddmmyyyy(day) : '');
  const hit = cGet(key);
  if (hit !== undefined) return hit;

  const list = (await searchCompetitors(name)).filter((c) => !isVariant(c.name) || isVariant(name));
  if (!list.length) return cSet(key, 0, 30 * 60 * 1000);

  // Closest first-team name first: exact, then same club, then whatever 365
  // offered. A wrong club's crest is worse than no crest.
  const exact = list.filter((c) => norm(c.name) === want);
  const close = list.filter((c) => norm(c.name) !== want && sameTeam(c.name, name));
  const rest = list.filter((c) => norm(c.name) !== want && !sameTeam(c.name, name));
  const ranked = [...exact, ...close, ...rest];

  // A club playing that day is the strongest evidence, and it is what keeps
  // ESPN's "Athletic Club" on Athletic Bilbao (365 id 144) rather than on
  // some other club that happens to be called Athletic Club.
  if (day instanceof Date && !isNaN(day.getTime())) {
    const games = await dayGames(day);
    const playing = new Set();
    for (const g of games) { playing.add(g.h); playing.add(g.a); }
    for (const g of games) {
      if (norm(g.hn) === want) return cSet(key, g.h, 12 * 60 * 60 * 1000);
      if (norm(g.an) === want) return cSet(key, g.a, 12 * 60 * 60 * 1000);
    }
    for (const c of ranked) {
      if (playing.has(c.id)) return cSet(key, c.id, 12 * 60 * 60 * 1000);
    }
  }

  const best = ranked[0];
  return cSet(key, best ? best.id : 0, best ? 12 * 60 * 60 * 1000 : 30 * 60 * 1000);
}

/** Crest for a club by name (and, when known, the match date), or null. */
async function crestForTeam(name, dateHint) {
  const day = parseHint(dateHint);
  const id = await competitorForName(name, day);
  if (!id) return null;
  return crest(id);
}

module.exports = { squadFor, photo, crest, crestForTeam, competitorForName, findGame, resolveGame, resolveByDate, rememberFixture, sameTeam };
