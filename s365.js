// 365Scores squads: player photos (and, when they expose it, the field
// position) for a match, keyed by the athlete id their own feed uses.
//
// We never resolve a player by name search - that returns several people with
// the same name. The ids come from the match the two teams actually play.
const IMG = 'https://imagecache.365scores.com/image/upload/f_png,w_300/v1/Athletes/';
const API = 'https://webws.365scores.com/web';

const _cache = new Map(); // key -> {at, value}
// Bounded: this holds image bytes, so it is a short-lived cache, not a store.
// Oldest entries go first once we pass the cap.
const MAX_PHOTOS = 300;

function capPhotos() {
  if (_cache.size <= MAX_PHOTOS) return;
  const photos = [..._cache.entries()]
    .filter(([k]) => k.startsWith('photo:'))
    .sort((a, b) => a[1].at - b[1].at);
  for (let i = 0; i < photos.length && _cache.size > MAX_PHOTOS; i++) {
    _cache.delete(photos[i][0]);
  }
}

async function getJson(url) {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)' },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[^a-z0-9\u0600-\u06FF ]+/g, ' ')
    .replace(/\b(fc|sc|cf|club|football|de|the|ac)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sameTeam(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // "Manchester City" vs "Man City", "Barcelona" vs "FC Barcelona"
  return x.includes(y) || y.includes(x);
}

async function findGame(home, away) {
  const key = 'games:' + norm(home) + '|' + norm(away);
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < 120000) return hit.value;
  const data = await getJson(`${API}/games/current/?appTypeId=5&langId=1&sports=1`);
  const games = data.games || [];
  let found = null;
  for (const g of games) {
    const h = g.homeCompetitor && g.homeCompetitor.name;
    const a = g.awayCompetitor && g.awayCompetitor.name;
    if ((sameTeam(h, home) && sameTeam(a, away)) ||
        (sameTeam(h, away) && sameTeam(a, home))) {
      found = g;
      break;
    }
  }
  _cache.set(key, { at: Date.now(), value: found });
  return found;
}

/** Squad for a match: [{id, athleteId, name, number, photo, side}] */
async function squadFor(home, away) {
  const game = await findGame(home, away);
  if (!game) return { ok: false, reason: 'no 365 match for these teams' };
  const key = 'game:' + game.id;
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < 300000) return hit.value;
  const d = await getJson(
    `${API}/game/?gameId=${game.id}&appTypeId=5&langId=1&withStats=true&timezoneName=Africa%2FCairo`);
  const g = d.game || {};
  const homeId = g.homeCompetitor && g.homeCompetitor.id;
  const players = (g.members || []).map((m) => ({
    athleteId: m.athleteId,
    name: m.name,
    number: m.jerseyNumber == null ? '' : String(m.jerseyNumber),
    photo: m.athleteId ? IMG + m.athleteId : '',
    side: m.competitorId === homeId ? 'home' : 'away',
    starter: null,
  }));
  const value = {
    ok: true,
    gameId: game.id,
    status: g.statusText || '',
    clock: g.gameTimeDisplay || '',
    home: g.homeCompetitor && g.homeCompetitor.name,
    away: g.awayCompetitor && g.awayCompetitor.name,
    homeScore: g.homeCompetitor && g.homeCompetitor.score,
    awayScore: g.awayCompetitor && g.awayCompetitor.score,
    players,
  };
  _cache.set(key, { at: Date.now(), value });
  return value;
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
  const r = await fetch(IMG + id, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)' },
  });
  if (!r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  const value = { type: r.headers.get('content-type') || 'image/png', buf };
  _cache.set(key, { at: Date.now(), value });
  capPhotos();
  return value;
}

module.exports = { squadFor, photo, findGame };
