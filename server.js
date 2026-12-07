// MS10 Live server: Arabic football news proxy (Google News RSS) +
// Egyptian league data via TheSportsDB free tier + app update manifest.
// No npm dependencies; plain Node http server.
// Egypt data moved to TheSportsDB after API-Football suspended the free
// account (shared-IP policy on Render). TheSportsDB's free key needs no
// signup and has no IP policy.
// Env: PORT (Render sets it), APP_VERSION_CODE, APP_VERSION_NAME, APP_NOTES.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;

const APP_VERSION_CODE = parseInt(process.env.APP_VERSION_CODE || '1', 10);
const APP_VERSION_NAME = process.env.APP_VERSION_NAME || '1.0.0';
const APP_NOTES = process.env.APP_NOTES || 'أول نسخة من MS10 Live';
const APK_URL =
  process.env.APK_URL ||
  'https://github.com/walidraizk19/ms10-live/releases/latest/download/ms10-live.apk';

// ---------- club crests from 365 ----------
// The app takes a team's crest from whatever URL the JSON carries, so the
// scoreboard and summary we proxy point crests at our own route. That route
// answers with 365's crest for the club, and only falls back to the ESPN crest
// (then to nothing, which the app draws as a monogram) when 365 has none.
const SELF = process.env.PUBLIC_BASE || 'https://ms10-live-server.onrender.com';

// Competition slugs that are friendlies or one-off tournaments. A club whose
// ESPN record points at one of these is shown without a league: opening it
// would put the club in the wrong competition.
const FRIENDLY_SLUG = /joan_gamper|friendly|friendlies|club_friendly|trophy|cup_of|supercup/i;

// Egyptian clubs, by the names people actually search for. ESPN's record for
// these is unreliable (Al Ahly is filed under the Joan Gamper Trophy), so they
// are answered from the Egyptian league's own team list instead.
const EGYPT_CLUBS = [
  ['3114', 'الأهلي', ['al ahly', 'ahly', 'alahly', 'al-ahly', 'الأهلي']],
  ['3178', 'الزمالك', ['zamalek', 'zamelk', 'الزمالك']],
  ['3145', 'بيراميدز', ['pyramids', 'pyramids fc', 'بيراميدز']],
  ['3323', 'الإسماعيلي', ['ismaily', 'ismaili', 'el ismaily', 'الإسماعيلي']],
  ['3198', 'المصري', ['al masry', 'el masry', 'masry', 'المصري']],
  ['3289', 'الشرقية إنبي', ['enppi', 'enppi sc', 'إنبي']],
  ['3291', 'سيراميكا كليوباترا', ['ceramica cleopatra', 'ceramica', 'سيراميكا كليوباترا']],
  ['3311', 'سموحة', ['smouha', 'smouha sc', 'سموحة']],
  ['3328', 'الجونة', ['el gouna', 'gouna', 'الجونة']],
  ['3321', 'البنك الأهلي', ['national bank', 'national bank of egypt', 'البنك الأهلي']],
  ['3333', 'مودرن سبورت', ['modern sport', 'modern future', 'future fc', 'مودرن سبورت']],
  ['3306', 'زد إف سي', ['zed', 'zed fc', 'زد إف سي']],
  ['3308', 'الاتحاد السكندري', ['ittihad alexandria', 'el ittihad', 'الاتحاد السكندري']],
  ['3284', 'طلائع الجيش', ['tala ea el gaish', 'tala\'ea el gaish', 'el gaish', 'طلائع الجيش']],
  ['3312', 'غزل المحلة', ['ghazl el mahalla', 'mahalla', 'غزل المحلة']],
  ['3320', 'فاركو', ['pharco', 'pharco fc', 'فاركو']],
  ['3326', 'بلدية المحلة', ['baladiyat el mahalla', 'baladiya', 'بلدية المحلة']],
  ['3305', 'وادي دجلة', ['wadi degla', 'وادي دجلة']],
  ['3335', 'المقاولون العرب', ['al mokawloon', 'mokawloon', 'المقاولون العرب']],
  ['3307', 'مصر للتأمين', ['misr lel ta meen', 'masr insurance', 'مصر للتأمين']],
];

// ---- one club, however the app names it ------------------------------------
// The same Egyptian club can arrive as three different ids: the koraplus id a
// search row carries (3114), the Egyptian feed's own id (kp3114), and ESPN's
// (10207). They all resolve to one record before anything is fetched, so no
// entry point can be handed a club record that is missing its own league.
const EGY_CLUB_BY_ID = new Map(EGYPT_CLUBS.map((c) => [String(c[0]), c]));

function koraByAnyId(raw) {
  const id = String(raw || '').trim().replace(/^kp/i, '');
  return EGY_CLUB_BY_ID.get(id) || null;
}

// ESPN's id for an Egyptian club, found by the club's own English spelling.
async function espnIdForKora(koraId) {
  const entry = EGY_CLUB_BY_ID.get(String(koraId));
  if (!entry) return '';
  const latin = (entry[2] || []).find((x) => /[a-z]/i.test(x)) || entry[1];
  try {
    const r = await fetch(
      `https://site.web.api.espn.com/apis/common/v3/search?query=${encodeURIComponent(latin)}&limit=25&type=team`,
      { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
    const j = r.ok ? await r.json() : null;
    const hit = ((j || {}).items || []).find(
      (x) => x.sport === 'soccer' && x.type === 'team' && x.id);
    return hit ? String(hit.id) : '';
  } catch (_) { return ''; }
}

const latinKey = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function koraForEspnName(nm) {
  const n = latinKey(nm);
  if (!n) return null;
  for (const c of EGYPT_CLUBS) {
    for (const alias of c[2] || []) {
      if (latinKey(alias) === n) return c;
    }
  }
  return null;
}

// Which Egyptian club is this ESPN team? One request: ESPN answers with the
// club's own name, and that name is matched against the Egyptian record.
async function koraForEspnId(espnId, slugs) {
  const sl = (slugs && slugs[0]) || 'eng.1';
  try {
    const r = await fetch(
      `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${sl}/teams/${espnId}`,
      { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
    const j = r.ok ? await r.json() : null;
    return koraForEspnName(((j || {}).team || {}).displayName || '');
  } catch (_) { return null; }
}

// The crest the Egyptian feed carries for its own club - never 365, whose
// "Al Ittihad" is a different club entirely.
async function egyCrestFor(koraId) {
  try {
    const data = await cached('egy:teams1', 6 * 60 * 60 * 1000, egyTeams);
    const t = (data.teams || []).find((x) => String(x.id) === `kp${koraId}`);
    return t && t.logo ? t.logo : '';
  } catch (_) { return ''; }
}

function egyptClub(q) {
  const n = arNorm(q);
  if (!n) return null;
  for (const [id, nameAr, names] of EGYPT_CLUBS) {
    const forms = names.map(arNorm).concat([arNorm(nameAr)]);
    if (forms.some((x) => x && (x === n || (x.length > 3 && n.includes(x))))) {
      return JSON.stringify({
        items: [{
          id,
          name: nameAr,
          slug: 'egy.1',
          egypt: true,
          logo: `${SELF}/api/crest365?team=${encodeURIComponent(nameAr)}`,
        }],
      });
    }
  }
  return null;
}
// Arabic is typed a dozen ways: "الأهلي", "الاهلي", "الأهلى", "اهلي". Compare
// the letters that actually matter, not the spelling.
function arNorm(t) {
  return String(t || '')
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/\u0624/g, '\u0648')
    .replace(/\u0626/g, '\u064A')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// A competition a club page can honestly open on: no friendlies, no women's
// sides, no youth or reserve leagues.
function usableLeague(lg) {
  if (!lg || !/^[a-z]{2,6}\.[0-9a-z_.]+$/.test(lg)) return false;
  if (FRIENDLY_SLUG.test(lg)) return false;
  if (/\.w(\.|$)/.test(lg)) return false;
  if (/(youth|reserve|academy|u1[5-9]|u2[0-3])/.test(lg)) return false;
  return true;
}

// ESPN files a club under whichever competition it last touched, which for a
// lot of African and South American clubs is a friendly (Al Ahly comes back as
// esp.joan_gamper). The club's own league list is the honest answer.
async function espnTeamLeagues(id) {
  if (!/^\d+$/.test(String(id || ''))) return [];
  try {
    return await cached(`teamleagues:${id}`, 24 * 60 * 60 * 1000, async () => {
      const r = await fetch(
        `https://sports.core.api.espn.com/v2/sports/soccer/teams/${id}/leagues`,
        { headers: { 'User-Agent': 'ms10-live-server/1.5' } }
      );
      if (!r.ok) return [];
      const j = await r.json();
      return (j.items || [])
        .map((i) => String((i && i.$ref) || '').split('/leagues/')[1] || '')
        .map((x) => x.split('?')[0])
        .filter(usableLeague);
    });
  } catch (_) {
    return [];
  }
}

// The league a club page should open on: its top division if it has one, else
// the first competition ESPN lists it in.
async function bestLeagueFor(id, current) {
  if (usableLeague(current)) return current;
  const all = await espnTeamLeagues(id);
  if (!all.length) return '';
  const top = all.find((x) => /^[a-z]{2,6}\.1$/.test(x));
  return top || all[0];
}

// ESPN's own name for a team id. The one safe test that an id really is the
// club the app asked for: an id from another provider (365's team ids look
// exactly like ESPN's) can land on an ESPN team that is a different club.
async function espnTeamName(id, slug) {
  if (!/^\d+$/.test(String(id || ''))) return '';
  try {
    const r = await fetch(
      `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${slug || 'eng.1'}/teams/${id}`,
      { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
    if (!r.ok) return '';
    const j = await r.json().catch(() => null);
    return ((j || {}).team || {}).displayName || '';
  } catch (_) { return ''; }
}

// The club the app named, in Latin: an exact Arabic alias or a Latin name we
// can compare. No fuzzy step here on purpose.
function latinNameFor(q) {
  const s = String(q || '').trim();
  if (!s) return '';
  if (/[a-z]/i.test(s)) return s;
  const hit = ALIAS_INDEX.find((a) => a.n === arNorm(s));
  return hit ? hit.en : '';
}

// A club id from another provider, or a name the app carries, resolved to
// ESPN's team only on an exact name match. An unmapped club is an honest gap:
// nothing here opens the nearest club instead.
async function espnIdByNameStrict(q) {
  const latin = latinNameFor(q);
  if (!latin) return '';
  try {
    const r = await fetch(
      `https://site.web.api.espn.com/apis/common/v3/search?query=${encodeURIComponent(latin)}&limit=25&type=team`,
      { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
    if (!r.ok) return '';
    const j = await r.json().catch(() => null);
    const want = latinKey(latin);
    const exact = ((j || {}).items || []).filter((x) =>
      x.sport === 'soccer' && x.type === 'team' && x.id &&
      !/\.w\./.test(x.defaultLeagueSlug || x.league || '') &&
      latinKey(x.displayName) === want);
    return exact.length === 1 ? String(exact[0].id) : '';
  } catch (_) { return ''; }
}

const ESPN_TEAMLOGO = 'https://a.espncdn.com/i/teamlogos/';

// 365 names clubs its own way: "SSC Napoli", "Galatasaray SK", "Los Angeles
// FC". Asking with ESPN's spelling alone loses crests that 365 actually has.
// Every variant keeps the whole club name - a shortened name could match a
// different club, and a wrong badge is worse than no badge.
const CREST_NOISE = /\b(fc|cf|sc|sk|ssc|ac|afc|cd|ca|sv|tsg|as|us|ss|srl|club|de|futebol|calcio|futbol)\b/gi;

// Names where the two providers are not spelling variants but different words
// for the same club. Every line here was checked one by one against 365: the
// alias returns their crest. Anything ambiguous is left out on purpose - a
// wrong badge is worse than none.
const CREST_ALIAS = {
  'paris saint-germain': 'PSG',
  'paris saint germain': 'PSG',
  'stade rennais': 'Rennes',
  'fc cologne': '1. FC Köln',
  'al fayha': 'Al Feiha',
  'lafc': 'Los Angeles FC',
  'feyenoord rotterdam': 'Feyenoord',
  'red bull new york': 'New York Red Bulls',
  'aj auxerre': 'Auxerre',
  'lille': 'Lille OSC',
  'ittihad alexandria': 'Al Ittihad',
  'al ittihad alexandria': 'Al Ittihad',
  'etoile sahel': 'Etoile du Sahel',
  'etoile du sahel': 'Etoile du Sahel',
};
function crestVariants(team) {
  const out = [];
  const add = (x) => {
    const v = String(x || '').replace(/\s+/g, ' ').trim();
    if (v.length >= 3 && !out.includes(v)) out.push(v);
  };
  const alias = CREST_ALIAS[String(team || '').toLowerCase().replace(/\s+/g, ' ').trim()];
  if (alias) add(alias);
  add(team);
  const noParen = String(team || '').replace(/\([^)]*\)/g, ' ');
  add(noParen);
  add(String(noParen).replace(/-/g, ' '));
  const plain = String(noParen).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  add(plain);
  add(plain.replace(/-/g, ' '));
  const bare = noParen.replace(CREST_NOISE, ' ').replace(/\s+/g, ' ').trim();
  add(bare);
  add(bare.replace(/-/g, ' '));
  for (const p of ['FC', 'CF', 'SSC', 'SK', 'SC', 'AC', 'CD']) add(p + ' ' + bare);
  for (const p of ['FC', 'CF', 'SK', 'SC']) add(bare + ' ' + p);
  return out;
}

function crestUrl(name, dateHint) {
  let out = `${SELF}/api/crest365?team=${encodeURIComponent(name || '')}`;
  if (dateHint) out += `&date=${encodeURIComponent(dateHint)}`;
  return out;
}

/** Point every ESPN team crest in a payload at our 365-backed route. */
function rewriteCrests(node, team, date, depth) {
  if (node == null || depth > 10) return node;
  if (typeof node === 'string') {
    if (node.startsWith(ESPN_TEAMLOGO)) return crestUrl(team, date, node);
    return node;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = rewriteCrests(node[i], team, date, depth + 1);
    return node;
  }
  if (typeof node !== 'object') return node;
  let name = team;
  let when = date;
  if (typeof node.displayName === 'string' && node.displayName) name = node.displayName;
  else if (!name && typeof node.name === 'string' && node.name) name = node.name;
  if (typeof node.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(node.date)) when = node.date;
  for (const k of Object.keys(node)) {
    node[k] = rewriteCrests(node[k], name, when, depth + 1);
  }
  return node;
}

function rewriteCrestsInJson(text) {
  if (!text || text.indexOf('/teamlogos/') < 0) return text;
  try {
    const j = JSON.parse(text);
    return JSON.stringify(rewriteCrests(j, '', '', 0));
  } catch (_) {
    return text;
  }
}

// ---------- which match is the app showing? ----------
// The app asks for a match's ESPN summary and, separately, for 365 squad
// photos with only the two club names. Remembering the summary's kickoff lets
// the 365 lookup find the same match after it has left 365's live feed.
const _summarySeen = new Set();
function rememberSummaryFixture(text, event) {
  const key = `${event}:${String(text).length}`;
  if (_summarySeen.has(key)) return;
  if (_summarySeen.size > 40) _summarySeen.clear();
  _summarySeen.add(key);
  try {
    const j = JSON.parse(text);
    const comp = ((j.header || {}).competitions || [])[0] || {};
    const cs = comp.competitors || [];
    const nameOf = (c) => (c && ((((c.team || {}).displayName) || ((c.team || {}).name) || ((c.team || {}).shortDisplayName)))) || '';
    const home = cs.find((c) => c && c.homeAway === 'home');
    const away = cs.find((c) => c && c.homeAway === 'away');
    if (home && away && comp.date) {
      require('./recent_fixtures.js').remember(nameOf(home), nameOf(away), comp.date, event || null);
    }
  } catch (_) {}
}

// ---------- tiny cache ----------
const cache = new Map(); // key -> {t, ttl, data}
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < hit.ttl) return hit.data;
  const data = await fn();
  cache.set(key, { t: Date.now(), ttl: ttlMs, data });
  return data;
}


// ---------- 365 league tables ----------
// Two leagues only: Brasileirao Serie A (113) and the Argentine Primera (72).
// 365 answers in Arabic with langId=27, so the club names come from 365 itself
// and the app's own name map is only the fallback. Cached ten minutes: the free
// tier and 365's request budget are shared, and a table does not change between
// app opens.
// 552 is the Egyptian Premier League on 365: the club page asks for the table
// of the competition a fixture belongs to, and دوري أورا is that competition.
const LEAGUE365 = { 113: 'bra.1', 72: 'arg.1', 552: 'egy.1' };

// 365 answers comp 72 partly in Latin. These are the Arabic names our own
// table already shows, keyed on 365's spelling, so the response is Arabic
// whatever client reads it.
const NAME365_AR = {
  'gimnasia mendoza': 'خيمناسيا (ميندوزا)',
  'union santa fe': 'أويون (سانتا في)',
  'riestra': 'ديبورتيفو ريسترا',
  'gimnasia la plata': 'خيمناسيا دي لا بلاتا',
  'barracas central': 'باراكاس سنترال',
  'sarmiento junin': 'سارميينتو (خونين)',
  'aldosivi': 'ألدوسيفي',
  // 365 answers these two in Arabic but with the wrong name: "Estudiantes" is
  // Estudiantes de Rio Cuarto, a different club from Estudiantes de La Plata in
  // the other zone, and "Tigre Athletic" is not the club's name.
  'تيجري الرياضي': 'تيجر',
  'اتلتيكو توكومان': 'أتلتيكو توكومان',
  'خيمناسيا دي لا بلتا': 'خيمناسيا دي لا بلاتا',
};

// 365 competitor id -> the club it actually is. 365 puts the bare
// "Estudiantes" label on the La Plata side and leaves the Rio Cuarto side in
// Latin, so identity is settled by id, not by the label.
const NAME365_BY_ID = {
  '867': 'إستوديانتس دي لا بلاتا',
  '17405': 'إستوديانتس (ريو كوارتو)',
};

function name365Ar(raw, id) {
  const byId = NAME365_BY_ID[String(id || '')];
  if (byId) return byId;
  const name = String(raw || '');
  return NAME365_AR[name.trim().toLowerCase()] || name;
}


// ---- 365 scoreboards for the two leagues whose tables are 365's ----
// Same competitions as the standings route, same caching rule: one fetch per
// competition per two minutes, never one per app open. The provider's own
// status fields are passed through, never invented.
const CAIRO_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
});

function scoreboard365(self, comp) {
  return cached(`sb365:${comp}`, 2 * 60 * 1000, async () => {
    const q = `appTypeId=5&langId=27&timezoneName=Africa%2FCairo&competitions=${comp}&showOdds=false`;
    const [fix, res] = await Promise.all([
      fetch(`https://webws.365scores.com/web/games/fixtures/?${q}`, { headers: { 'User-Agent': 'ms10-live-server/1.6' } })
        .then((r) => (r.ok ? r.json() : { games: [] })).catch(() => ({ games: [] })),
      fetch(`https://webws.365scores.com/web/games/results/?${q}`, { headers: { 'User-Agent': 'ms10-live-server/1.6' } })
        .then((r) => (r.ok ? r.json() : { games: [] })).catch(() => ({ games: [] })),
    ]);
    const seen = new Set();
    const out = [];
    for (const g of [...(fix.games || []), ...(res.games || [])]) {
      if (!g || seen.has(g.id) || !g.startTime) continue;
      seen.add(g.id);
      const side = (c) => {
        const sc = Number(c && c.score);
        return {
          id: String((c && c.id) || ''),
          name: name365Ar(c && c.name, c && c.id),
          crest: c && c.id ? `${self}/api/crest365id?id=${c.id}` : '',
          score: Number.isFinite(sc) && sc >= 0 ? String(Math.round(sc)) : '',
        };
      };
      out.push({
        id: String(g.id),
        start: g.startTime,
        date: CAIRO_DATE.format(new Date(g.startTime)),
        state: g.statusGroup === 3 ? 'in' : g.statusGroup === 4 ? 'post' : 'pre',
        status: g.statusText || '',
        minute: g.gameTimeDisplay || '',
        round: g.roundName || '',
        home: side(g.homeCompetitor),
        away: side(g.awayCompetitor),
      });
    }
    out.sort((a, b) => new Date(a.start) - new Date(b.start));
    return out;
  });
}

async function standings365(SELF, comp) {
  if (!LEAGUE365[comp]) return null;
  return cached(`st365:${comp}`, 10 * 60 * 1000, async () => {
    const url = 'https://webws.365scores.com/web/standings/?appTypeId=5&langId=27'
      + '&timezoneName=Africa%2FCairo&competitions=' + comp;
    const r = await fetch(url, { headers: { 'User-Agent': 'ms10-live-server/1.6' } });
    if (!r.ok) throw new Error(`365 standings HTTP ${r.status}`);
    const j = await r.json();
    const block = (j.standings || [])[0] || {};
    const rows = block.rows || [];
    const num = (v) => (v == null ? '' : String(Math.round(v)));
    // 365 flattens a zoned competition into one list and lets the rank run
    // 1..15, 1..15 again. A rank that does not increase starts a new zone, so
    // the zones come from 365 itself rather than from another provider.
    const groups = [];
    let cur = null;
    let lastRank = 0;
    for (const x of rows) {
      const rank = Math.round(x.position || 0) || lastRank + 1;
      if (!cur || rank <= lastRank) {
        cur = [];
        groups.push(cur);
      }
      cur.push(x);
      lastRank = rank;
    }
    const entries = rows.map((x, i) => {
      const c = x.competitor || {};
      return {
        team: {
          id: String(c.id || ''),
          displayName: name365Ar(c.name, c.id),
          logos: c.id ? [{ href: `${SELF}/api/crest365id?id=${c.id}` }] : [],
        },
        stats: [
          { name: 'rank', displayValue: num(x.position || i + 1) },
          { name: 'gamesPlayed', displayValue: num(x.gamePlayed) },
          { name: 'wins', displayValue: num(x.gamesWon) },
          { name: 'ties', displayValue: num(x.gamesEven) },
          { name: 'losses', displayValue: num(x.gamesLost) },
          { name: 'pointsFor', displayValue: num(x.for) },
          { name: 'pointsAgainst', displayValue: num(x.against) },
          { name: 'pointDifferential', displayValue: num(x.ratio) },
          { name: 'points', displayValue: num(x.points) },
        ],
      };
    });
    return {
      source: '365',
      competitionId: comp,
      leagueSlug: LEAGUE365[comp],
      displayName: block.displayName || '',
      content: {
        standings: {
          groups: (groups.length > 1 ? groups : [rows]).map((g, gi) => ({
            name: groups.length > 1 ? `المجموعة ${String.fromCharCode(65 + gi)}` : '',
            standings: {
              entries: entries.filter((_, i) => g.includes(rows[i])),
            },
          })),
        },
      },
    };
  });
}

// ---------- TheSportsDB (free key) for Egyptian football ----------
const TSDB = 'https://www.thesportsdb.com/api/v1/json/123';
// Egyptian Premier League + Egypt League Cup
const TSDB_EGY = ['4829', '5185'];

async function tsdbFetch(pathname) {
  const res = await fetch(`${TSDB}${pathname}`, {
    headers: { 'User-Agent': 'ms10-live-server/1.3' },
  });
  if (!res.ok) throw new Error(`thesportsdb HTTP ${res.status}`);
  return res.json();
}

function tsdbState(e) {
  const s = (e.strStatus || '').toUpperCase();
  if (['1H', 'HT', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT'].includes(s)) return 'in';
  if (['FT', 'AET', 'PEN', 'MATCH FINISHED'].includes(s)) return 'post';
  return 'pre';
}

// Player photos: ESPN soccer headshot coverage is sparse (most ids 404),
// TheSportsDB free tier has proper cutouts. Resolved per player name and
// cached 24h; '' means no photo found anywhere (monogram fallback in app).
async function tsdbPhoto(name, team) {
  const key = `photo:${(team || '').toLowerCase()}:${name.toLowerCase()}`;
  return cached(key, 24 * 60 * 60 * 1000, async () => {
    try {
      const r = await tsdbFetch(
        `/searchplayers.php?p=${encodeURIComponent(name)}`
      );
      const list = (r && r.player) || [];
      if (!list.length) return '';
      const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '');
      const n = norm(name);
      const t = norm(team);
      const exact = list.filter((p) => norm(p.strPlayer) === n);
      const pool = exact.length ? exact : list;
      let pick =
        pool.find(
          (p) =>
            t &&
            (norm(p.strTeam).includes(t) || t.includes(norm(p.strTeam)))
        ) || null;
      if (!pick && pool.length === 1) pick = pool[0];
      if (!pick && exact.length) pick = exact[0];
      if (!pick) return '';
      return pick.strCutout || pick.strThumb || '';
    } catch (_) {
      return '';
    }
  });
}

function tsdbNorm(e) {
  const state = tsdbState(e);
  const s = (e.strStatus || '').toUpperCase();
  const minute =
    state !== 'in'
      ? ''
      : s === 'HT'
        ? 'استراحة'
        : e.strProgress
          ? `${e.strProgress}'`
          : '';
  let date = null;
  if (e.strTimestamp) {
    date = /Z|[+-]\d{2}:?\d{2}$/.test(e.strTimestamp)
      ? e.strTimestamp
      : `${e.strTimestamp}Z`;
  }
  return {
    id: e.idEvent,
    date,
    home: e.strHomeTeam,
    away: e.strAwayTeam,
    homeLogo: e.strHomeTeamBadge || '',
    awayLogo: e.strAwayTeamBadge || '',
    homeScore: e.intHomeScore == null ? '' : String(e.intHomeScore),
    awayScore: e.intAwayScore == null ? '' : String(e.intAwayScore),
    state,
    minute,
    detail: e.strStatus || '',
  };
}

async function egyptMatches() {
  const out = new Map();
  // live right now (all soccer, filtered to Egyptian leagues)
  try {
    const live = await tsdbFetch('/livescore.php?s=Soccer');
    for (const e of live.livescore || []) {
      if (TSDB_EGY.includes(String(e.idLeague))) {
        out.set(String(e.idEvent), tsdbNorm(e));
      }
    }
  } catch (err) {
    console.error('egy livescore:', err.message);
  }
  // upcoming + recent results per Egyptian league (free tier: a few events)
  for (const lg of TSDB_EGY) {
    try {
      const next = await tsdbFetch(`/eventsnextleague.php?id=${lg}`);
      for (const e of next.events || []) {
        out.set(String(e.idEvent), tsdbNorm(e));
      }
    } catch (err) {
      console.error('egy next', lg, err.message);
    }
    try {
      const past = await tsdbFetch(`/eventspastleague.php?id=${lg}`);
      for (const e of past.events || []) {
        out.set(String(e.idEvent), tsdbNorm(e));
      }
    } catch (err) {
      console.error('egy past', lg, err.message);
    }
  }
  const live = [];
  const pre = [];
  const post = [];
  for (const m of out.values()) {
    if (m.state === 'in') live.push(m);
    else if (m.state === 'pre') pre.push(m);
    else post.push(m);
  }
  const byDateAsc = (a, b) => (a.date || '').localeCompare(b.date || '');
  const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '');
  live.sort(byDateAsc);
  pre.sort(byDateAsc);
  post.sort(byDateDesc);
  return { matches: [...live, ...pre, ...post], source: 'thesportsdb' };
}


// ---------- Club bio (Wikipedia + Wikidata, free) ----------

// Curated Arabic bios for the clubs we cover, shipped as club_bios.json. They
// answer instantly and cover the Egyptian clubs whose Wikipedia intros are too
// short to pass the live path's length check.
const STATIC_BIOS = (() => {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'club_bios.json'), 'utf8'));
    for (const [key, val] of Object.entries(raw)) {
      if (!val || !val.text) continue;
      map.set(bioKeyFor(key), val);
      if (val.name) map.set(bioKeyFor(val.name), val);
    }
  } catch (e) {
    console.log('[bio] club_bios.json unavailable', String(e.message).slice(0, 120));
  }
  return map;
})();

/// Normalises a club name so "Al Ahly", "AL AHLY SC" and "الأهلي" match one key.
function bioKeyFor(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[\u0623\u0625\u0622]/g, '\u0627')
    .replace(/\u0649/g, '\u064a')
    .replace(/\u0629/g, '\u0647')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[^a-z0-9\u0600-\u06FF ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/// Tries the exact key, then the name with a trailing club word dropped.
function staticBioFor(name) {
  const key = bioKeyFor(name);
  if (!key) return null;
  const hit = STATIC_BIOS.get(key);
  if (hit) return hit;
  const trimmed = key.replace(/\s+(fc|sc|cf|ac|afc|club|football|sporting|sport|team)$/, '').trim();
  return (trimmed && STATIC_BIOS.get(trimmed)) || null;
}

const WIKI_UA = { 'User-Agent': 'ms10-live-server/1.5 (club bio; github.com/walidraizk19/ms10-live)' };
async function wikiJson(url) {
  const r = await fetch(url, { headers: WIKI_UA });
  if (!r.ok) throw new Error(`wiki HTTP ${r.status}`);
  return r.json();
}
function stripTags(h) {
  return h.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<sup[\s\S]*?<\/sup>/g, '').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#160;/g, ' ').replace(/&#91;|&#93;/g, '').replace(/\s+/g, ' ').trim();
}
async function clubHonours(title) {
  try {
    const secs = await wikiJson(`https://en.wikipedia.org/w/api.php?action=parse&prop=sections&format=json&page=${encodeURIComponent(title)}`);
    const sec = (secs.parse.sections || []).find((x) => /^(Honou?rs|Trophies)$/i.test(x.line));
    if (!sec) return [];
    const j = await wikiJson(`https://en.wikipedia.org/w/api.php?action=parse&prop=text&format=json&section=${sec.index}&page=${encodeURIComponent(title)}`);
    const html = j.parse.text['*'];
    const out = [];
    for (const row of html.match(/<tr[\s\S]*?<\/tr>/g) || []) {
      const cells = (row.match(/<t[hd][\s\S]*?<\/t[hd]>/g) || []).map(stripTags);
      if (cells.length < 2) continue;
      const n = parseInt(cells[1], 10);
      if (!cells[0] || !/^\d{1,3}$/.test(cells[1]) || !(n > 0)) continue;
      if (/^(competition|total)/i.test(cells[0])) continue;
      out.push({ name: cells[0].slice(0, 60), count: n });
      if (out.length >= 14) break;
    }
    return out;
  } catch (_) {
    return [];
  }
}
// Does the Wikipedia paragraph itself already give a founding date? If so the
// card shows only that paragraph: two dates (paragraph vs Wikidata) on one card
// read as a contradiction, so the separate founding line is suppressed.
function foundingInText(text) {
  if (!text) return false;
  const t = text.replace(/[\u0640]/g, '').replace(/[\u064B-\u065F\u0670]/g, '');
  const KW = /(تأسس|تأسست|تاسس|تأسيس|تأسيسه|تأسيسها|أسس|أسست|أُسس|أنشئ|أنشأ|أنشئت)/g;
  const YR = /\b(1[89]\d\d|20[0-2]\d)\b/g;
  for (const s of t.split(/[.\n!؟?]+/)) {
    const kw = [], yr = [];
    let m;
    KW.lastIndex = 0;
    while ((m = KW.exec(s))) kw.push(m.index);
    if (!kw.length) continue;
    YR.lastIndex = 0;
    while ((m = YR.exec(s))) yr.push(m.index);
    for (const a of kw) for (const b of yr) if (Math.abs(a - b) <= 70) return true;
  }
  return false;
}
function bioOut(b) {
  if (!b) return b;
  return Object.assign({}, b, { foundedInText: foundingInText(b.text || '') });
}
async function clubBio(name) {
  const miss = { bio: null };
  const toks = name.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f ]/g, ' ').split(' ').filter((t) => t.length > 2 && !['club', 'the', 'football'].includes(t));
  const sr = await wikiJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(name + ' football club')}&srlimit=4&format=json`);
  let title = null;
  for (const hit of sr.query.search || []) {
    const tl = hit.title.toLowerCase();
    // Some clubs' titles carry no club word at all (Borussia Dortmund, Bayer 04
    // Leverkusen), so accept the top hit when it is not obviously the wrong page.
    const looksClub = /football|soccer|f\.c\.|\bfc\b|\bsc\b|club|a\.f\.c/i.test(hit.title + ' ' + hit.snippet);
    const topHitOk = hit === sr.query.search[0] && !/season|\bin\b|women|\bII\b|\d{4}/i.test(hit.title);
    if (toks.length && toks.every((t) => tl.includes(t)) && (looksClub || topHitOk)) { title = hit.title; break; }
  }
  if (!title) return miss;
  const p = await wikiJson(`https://en.wikipedia.org/w/api.php?action=query&prop=pageprops|extracts|langlinks&ppprop=wikibase_item&exintro=1&explaintext=1&lllang=ar&lllimit=1&redirects=1&titles=${encodeURIComponent(title)}&format=json`);
  const pg = Object.values(p.query.pages)[0];
  const wid = pg.pageprops && pg.pageprops.wikibase_item;
  const arTitle = pg.langlinks && pg.langlinks[0] && pg.langlinks[0]['*'];
  if (!wid || !arTitle) return miss;
  if (!/football|soccer/i.test(pg.extract || '')) return miss;
  const ent = await wikiJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${wid}&props=claims&format=json`);
  const cl = ent.entities[wid].claims || {};
  const inc = (((cl.P571 || [])[0] || {}).mainsnak || {}).datavalue;
  const m = inc && /^\+(\d{4})-(\d\d)-(\d\d)/.exec(inc.value.time);
  if (!m) return miss;
  const prec = inc.value.precision;
  const founded = { year: +m[1], month: prec >= 10 ? +m[2] : 0, day: prec >= 11 ? +m[3] : 0 };
  const fids = (cl.P112 || []).map((c) => c.mainsnak.datavalue && c.mainsnak.datavalue.value.id).filter(Boolean);
  let founders = [];
  if (fids.length && fids.length <= 3) {
    const lab = await wikiJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${fids.join('|')}&props=labels&languages=ar|en&format=json`);
    founders = fids.map((id) => { const l = (lab.entities[id] || {}).labels || {}; return (l.ar || l.en || {}).value; }).filter(Boolean);
  }
  const ar = await wikiJson(`https://ar.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&titles=${encodeURIComponent(arTitle)}&format=json`);
  const apg = Object.values(ar.query.pages)[0];
  let text = ((apg && apg.extract) || '').replace(/\n+/g, '\n').trim();
  if (text.length < 200) return miss;
  if (text.length > 1400) {
    const cut = text.slice(0, 1400);
    text = cut.slice(0, Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('\n'))) || cut;
  }
  const honours = []; // Wikipedia honours tables parse incompletely (rowspans): not shown
  return { bio: bioOut({ text, founded, founders, honours, nameAr: arTitle, source: 'Wikipedia / Wikidata' }) };
}


// ---------- Club coach (Wikidata P286 "head coach", current = no end date) ----------
async function clubCoach(name) {
  const toks = name.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f ]/g, ' ').split(' ').filter((t) => t.length > 2 && !['club', 'the', 'football'].includes(t));
  const sr = await wikiJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(name + ' football club')}&srlimit=4&format=json`);
  let title = null;
  for (const hit of sr.query.search || []) {
    const tl = hit.title.toLowerCase();
    if (toks.length && toks.every((t) => tl.includes(t)) && !/season|\bin\b|women|\bII\b|\d{4}/i.test(hit.title)) { title = hit.title; break; }
  }
  if (!title) return { coach: null };
  const p = await wikiJson(`https://en.wikipedia.org/w/api.php?action=query&prop=pageprops&ppprop=wikibase_item&redirects=1&titles=${encodeURIComponent(title)}&format=json`);
  const wid = (Object.values(p.query.pages)[0].pageprops || {}).wikibase_item;
  if (!wid) return { coach: null };
  const ent = await wikiJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${wid}&props=claims&format=json`);
  const cl = ((ent.entities[wid] || {}).claims || {}).P286 || [];
  const cur = cl.filter((c) => c.rank !== 'deprecated' && !(c.qualifiers && c.qualifiers.P582) && c.mainsnak && c.mainsnak.datavalue);
  const pref = cur.filter((c) => c.rank === 'preferred');
  const pick = (pref.length ? pref : cur).slice(0, 1);
  if (!pick.length) return { coach: null };
  const id = pick[0].mainsnak.datavalue.value.id;
  const lab = await wikiJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${id}&props=labels&languages=ar|en&format=json`);
  const l = ((lab.entities[id] || {}).labels) || {};
  const nameEn = (l.en || {}).value, nameAr = (l.ar || {}).value;
  if (!nameEn && !nameAr) return { coach: null };
  return { coach: { name: nameEn || nameAr, nameAr: nameAr || null, source: 'Wikidata' } };
}

// ---------- Club squad (ESPN roster + Wikipedia photos + Wikidata coach) and club news ----------
const POS_AR = { Goalkeeper: 'حراس المرمى', Defender: 'المدافعون', Midfielder: 'لاعبو الوسط', Forward: 'المهاجمون', Other: 'لاعبون' };
// 365 names positions differently per competition ("Attacker" in the Egyptian
// squads, "Forward" elsewhere). Nothing is dropped: an unknown name lands in
// "Other" rather than vanishing from the squad.
// 365's Arabic squad payload names positions in Arabic and carries the position
// as an id: 1 keeper, 2 defence, 3 midfield, 4 attack.
// The continental competitions carry no name from ESPN, and an empty label on
// the club page reads as a broken row. These are the app's own Arabic names for
// the two it knows; a slug we cannot name is left out rather than shown blank.
const CAF_AR = {
  'caf.champions': 'دوري أبطال إفريقيا',
  'caf.confed': 'كأس الكونفيدرالية الإفريقية',
};

const POS_ID = { 1: 'Goalkeeper', 2: 'Defender', 3: 'Midfielder', 4: 'Forward' };

const POS_BUCKET = {
  Goalkeeper: 'Goalkeeper', Defender: 'Defender', Midfielder: 'Midfielder', Forward: 'Forward',
  Attacker: 'Forward', Winger: 'Forward', Striker: 'Forward',
  'Centre-Back': 'Defender', 'Center-Back': 'Defender', 'Full-Back': 'Defender', 'Left Back': 'Defender', 'Right Back': 'Defender',
  'Defensive Midfielder': 'Midfielder', 'Attacking Midfielder': 'Midfielder', 'Central Midfielder': 'Midfielder',
};
async function playerPhotos(players) {
  // Wikipedia page image, accepted only when the page description says footballer
  // and the birth year matches ESPN's date of birth (no wrong-person photos).
  const out = {};
  for (let i = 0; i < players.length; i += 40) {
    const chunk = players.slice(i, i + 40).filter((p) => p.name);
    if (!chunk.length) continue;
    try {
      const url = 'https://en.wikipedia.org/w/api.php?action=query&prop=pageimages|description&piprop=thumbnail&pithumbsize=240&redirects=1&format=json&titles=' +
        encodeURIComponent(chunk.map((p) => p.name).join('|'));
      const j = await wikiJson(url);
      const q = j.query || {};
      const alias = {};
      for (const k of ['normalized', 'redirects']) for (const r of q[k] || []) alias[r.from] = r.to;
      const byTitle = {};
      for (const pg of Object.values(q.pages || {})) byTitle[pg.title] = pg;
      for (const p of chunk) {
        let t = p.name;
        for (let n = 0; n < 3 && alias[t]; n++) t = alias[t];
        const pg = byTitle[t];
        if (!pg || !pg.thumbnail || !/footballer|soccer/i.test(pg.description || '')) continue;
        const by = /born (\d{4})/.exec(pg.description || '');
        if (p.birthYear && by && Math.abs(+by[1] - p.birthYear) > 0) continue;
        if (p.birthYear && !by) continue;
        out[p.id] = pg.thumbnail.source;
      }
    } catch (_) { /* no photos this round */ }
  }
  return out;
}
// ESPN and 365 write names differently ("Rodri" vs "Rodri Hernandez", accents,
// apostrophes). A face is attached only on an exact normalized name, or on a
// last name that is unique on both sides - never on a guess, because a wrong
// face is worse than none.
function pnorm(t) {
  return String(t || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u0600-\u06FF ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function lastWord(t) {
  const p = pnorm(t).split(' ').filter(Boolean);
  return p.length > 1 ? p[p.length - 1] : '';
}

// The club's squad photos, from the same 365 lineups the match screen uses: the
// most recent finished match gives 365 a fixture to resolve, and its lineup
// carries the athlete ids the photo route is keyed on.
async function clubSquadPhotos(name, slug, id, players) {
  try {
    const r = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams/${id}/schedule`,
      { headers: { 'User-Agent': 'ms10-live-server/1.5' } }
    );
    if (!r.ok) return {};
    const j = await r.json();
    const evs = (j.events || [])
      .map((e) => {
        const c = (e.competitions || [])[0] || {};
        const st = ((c.status || e.status || {}).type || {}).state || 'pre';
        const comps = c.competitors || [];
        const them = comps.find((x) => String((x.team || {}).id) !== String(id));
        return { date: e.date, state: st, opp: them && ((them.team || {}).displayName || '') };
      })
      .filter((e) => e.state === 'post' && e.opp && e.date)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const s365 = require('./s365.js');
    for (const e of evs.slice(0, 3)) {
      let out = null;
      try {
        out = await s365.squadFor(name, e.opp, { start: e.date });
      } catch (_) {
        continue;
      }
      if (!out || !out.ok || !out.players || !out.players.length) continue;
      // Only the club's own half of that lineup. Both squads are in the list,
      // and a name shared with an opponent would otherwise put his face on our
      // player.
      const clubSide = s365.sameTeam(out.home, name) ? 'home' : 'away';
      const side = out.players.filter((p) => p.side === clubSide);
      if (!side.length) continue;
      const byFull = new Map();
      const lastCount = new Map();
      const lastId = new Map();
      for (const p of side) {
        if (!p.athleteId) continue;
        const f = pnorm(p.name);
        if (f && !byFull.has(f)) byFull.set(f, p.athleteId);
        const l = lastWord(p.name);
        if (!l) continue;
        lastCount.set(l, (lastCount.get(l) || 0) + 1);
        if (!lastId.has(l)) lastId.set(l, p.athleteId);
      }
      const rosterLast = new Map();
      for (const pl of players) {
        const l = lastWord(pl.name);
        if (l) rosterLast.set(l, (rosterLast.get(l) || 0) + 1);
      }
      const outMap = {};
      for (const pl of players) {
        const l = lastWord(pl.name);
        let aid = byFull.get(pnorm(pl.name)) || '';
        if (!aid && l && lastCount.get(l) === 1 && rosterLast.get(l) === 1) {
          aid = lastId.get(l) || '';
        }
        if (aid) outMap[pl.id] = `${SELF}/api/photo365?id=${aid}`;
      }
      if (Object.keys(outMap).length) return outMap;
    }
  } catch (_) { /* no photos this time */ }
  return {};
}

async function clubSquad(id, slugs, name, newsItems) {
  const base = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer';
  let ath = [];
  for (const sl of slugs) {
    try {
      const r = await fetch(`${base}/${sl}/teams/${id}/roster`, { headers: { 'User-Agent': 'ms10-live-server/1.4' } });
      if (!r.ok) continue;
      const j = await r.json();
      if (Array.isArray(j.athletes) && j.athletes.length && typeof j.athletes[0] === 'object' && j.athletes[0].displayName) { ath = j.athletes; break; }
    } catch (_) { /* next slug */ }
  }
  const players = ath.map((a) => ({
    id: String(a.id), name: a.displayName || a.fullName || '', jersey: a.jersey || '',
    pos: (a.position || {}).displayName || '', age: a.age || null, nat: a.citizenship || '',
    birthYear: a.dateOfBirth ? +String(a.dateOfBirth).slice(0, 4) : null,
  }));
  // Photos are deliberately off. The Wikipedia lookup below (playerPhotos) only
  // accepts a page whose description says footballer and whose birth year
  // matches, and it still attached an unrelated picture to a goalkeeper. Walid's
  // rule is no wrong-player photos ever, so the squad carries no photo at all and
  // the apps draw a letter circle. Real faces need the 365 photo route with
  // strict name matching, which is separate work.
  const groups = [];
  for (const [en, ar] of Object.entries(POS_AR)) {
    const list = players.filter((p) => p.pos === en).sort((a, b) => (+a.jersey || 99) - (+b.jersey || 99))
      .map((p) => ({ id: p.id, name: p.name, jersey: p.jersey, age: p.age, nat: p.nat, photo: '' }));
    if (list.length) groups.push({ pos: en, title: ar, players: list });
  }
  // Faces come from 365's own lineups, by athlete id. A player 365 has no photo
  // for keeps an empty photo and the app draws its neutral monogram.
  let photos = {};
  try {
    photos = await clubSquadPhotos(name, slugs[0] || 'esp.1', id, players);
  } catch (_) { photos = {}; }
  let photoCount = 0;
  for (const g of groups) {
    for (const pl of g.players) {
      const ph = photos[pl.id] || '';
      pl.photo = ph;
      if (ph) photoCount++;
    }
  }
  let coach = null;
  try { coach = (await clubCoach(name)).coach; } catch (_) { coach = null; }
  if (coach) {
    // Wikidata can lag: show the coach only when recent headlines name him
    // at least twice and none of those headlines talks about replacing him.
    const last = (t) => (t || '').trim().split(/\s+/).pop().toLowerCase();
    const ks = [last(coach.name), last(coach.nameAr)].filter((k) => k.length >= 3);
    const hits = (newsItems || []).filter((n) => ks.some((k) => (n.title + ' ' + (n.desc || '')).toLowerCase().includes(k)));
    const bad = /الجديد|إقالة|اقالة|رحيل|يرحل|مرشح|بديل|خليفة|sacked|replace|successor|fired|sack/i;
    coach = hits.length >= 2 && !hits.some((n) => bad.test(n.title)) ? coach : null;
  }
  return { groups, coach, photoCount, total: players.length };
}
const NEWS_IMG = new Set();
function guessLang(text) {
  if (!text) return 'other';
  if (/[\u0600-\u06FF]/.test(text)) return 'ar';
  const t = ' ' + text.toLowerCase() + ' ';
  const en = (t.match(/\b(the|and|of|to|in|for|is|with|on|at|as|by|from|his|her|its|this|that|will|has|have|after|before|new|says|over|into|out|up|not)\b/g) || []).length;
  const es = (t.match(/\b(el|la|los|las|de|que|y|en|para|por|con|del|una|un|se|su|al|pero|como|más|tras|sobre)\b/g) || []).length;
  if (es > en) return 'other';
  if (/[ăâđêôơư]/i.test(text)) return 'other';
  return en >= 1 ? 'en' : 'other';
}
async function articleImage(link) {
  // The publisher's own og:image for this exact article (never Bing/MSN thumbnails),
  // plus the page language so non-Arabic/non-English sources can be dropped.
  try {
    const u = new URL(link);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (/(^|\.)msn\.com$/i.test(u.hostname)) return null;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(u.toString(), { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)', 'Accept-Language': 'ar,en;q=0.8' } });
    const txt = (await r.text()).slice(0, 200000);
    clearTimeout(t);
    if (!r.ok) return null;
    const fu = new URL(r.url);
    if (/(^|\.)msn\.com$/i.test(fu.hostname)) return null;
    let lang = null;
    const lm = txt.match(/<html[^>]+lang=["']([a-zA-Z-]{2,8})["']/i)
      || txt.match(/content=["']([a-zA-Z-]{2,8})["'][^>]*http-equiv=["']content-language["']/i);
    if (lm) lang = lm[1].slice(0, 2).toLowerCase();
    const m = txt.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*content=["']([^"']+)["']/i)
      || txt.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/i);
    if (!m) return null;
    const img = new URL(m[1].replace(/&amp;/g, '&'), fu);
    if (img.protocol !== 'https:' || /^[\d.]+$/.test(img.hostname) || img.hostname === 'localhost' || /logo|favicon|placeholder|default/i.test(img.pathname)) return null;
    if (!lang) {
      const tm = txt.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i);
      lang = guessLang(tm ? tm[1] : '');
    }
    if (lang !== 'ar' && lang !== 'en') return null;
    const ctl2 = new AbortController();
    const t2 = setTimeout(() => ctl2.abort(), 5000);
    const ir = await fetch(img.toString(), { signal: ctl2.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)' } });
    const ib = ir.ok && /^image\//i.test(ir.headers.get('content-type') || '') ? (await ir.arrayBuffer()).byteLength : 0;
    clearTimeout(t2);
    if (ib < 8000 || ib > 6 * 1024 * 1024) return null;
    if (NEWS_IMG.size > 3000) NEWS_IMG.clear();
    NEWS_IMG.add(img.toString());
    return { img: img.toString(), lang };
  } catch (_) { return null; }
}

async function clubNews(q, keys, id, slugs, ex) {
  const items = [];
  try {
    const url = 'https://www.bing.com/news/search?q=' + encodeURIComponent(q) + '&format=rss&mkt=ar-EG';
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)' } });
    if (r.ok) {
      const xml = await r.text();
      const re = /<item>([\s\S]*?)<\/item>/g;
      let m;
      while ((m = re.exec(xml)) && items.length < 30) {
        const it = m[1];
        const title = tag(it, 'title');
        const desc = tag(it, 'description');
        const img = tag(it, 'News:Image');
        const rawLink = tag(it, 'link');
        let link = rawLink;
        try { const uu = new URL(rawLink).searchParams.get('url'); if (uu) link = uu; } catch (_) { /* keep */ }
        if (!title || !img || !/^https?:\/\//.test(link)) continue;
        const hay = (title + ' ' + desc).toLowerCase();
        if (!keys.some((k) => hay.includes(k))) continue;
        if (ex.length && ex.some((x) => hay.includes(x))) continue;
        // Language decided from the feed text first: the publisher page is not
        // reachable from every host, and a failed fetch must not drop an Arabic
        // story. A successful fetch can still override this below.
        const guess = guessLang(title + ' ' + (desc || ''));
        if (guess !== 'ar' && guess !== 'en') continue;
        items.push({
          title, desc: desc.slice(0, 180), link, source: tag(it, 'News:Source'),
          published: tag(it, 'pubDate') ? new Date(tag(it, 'pubDate')).toISOString() : null,
          image: img.replace(/^http:/, 'https:') + '&w=700&h=394&c=14', lang: guess,
        });
      }
    }
  } catch (_) { /* fall through to ESPN */ }
  if (items.length) {
    const queue = items.splice(0, items.length).slice(0, 24);
    const kept = [];
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (queue.length) {
        const it = queue.shift();
        if (/msn/i.test(it.source || '')) continue;
        const got = await articleImage(it.link);
        if (got) {
          it.image = got.img;
          it.lang = got.lang;
        }
        kept.push(it);
      }
    }));
    items.push(...kept);
  }
  const espn = [];
  if (id) {
    for (const sl of slugs.slice(0, 3)) {
      try {
        const r = await fetch(`https://site.web.api.espn.com/apis/site/v2/sports/soccer/${sl}/news?team=${id}&limit=12`, { headers: { 'User-Agent': 'ms10-live-server/1.4' } });
        if (!r.ok) continue;
        const j = await r.json();
        for (const a of j.articles || []) {
          const img = ((a.images || [])[0] || {}).url;
          const link = ((a.links || {}).web || {}).href;
          if (!a.headline || !img || !link) continue;
          if (!keys.some((k) => (a.headline + ' ' + (a.description || '')).toLowerCase().includes(k))) continue;
          espn.push({ title: a.headline, desc: (a.description || '').slice(0, 180), link, source: 'ESPN', published: a.published || null, image: img, lang: 'en' });
        }
        if (espn.length >= 6) break;
      } catch (_) { /* next */ }
    }
  }
  const verify = [...items, ...espn];
  if (items.length < 6) items.push(...espn);
  items.sort((a, b) => String(b.published || '').localeCompare(String(a.published || '')));
  // Arabic or English only, and one card per image / per headline. Image keys
  // ignore the query string: the same photo is served with different crop and
  // resize params, and those are still the same picture on screen.
  const imgKey = (u) => {
    try {
      const x = new URL(String(u));
      // Resize/crop params change the URL, not the picture; identity params
      // (Bing's th?id=...) do change it and stay in the key.
      const drop = new Set(['w', 'h', 'c', 'q', 'quality', 'width', 'height', 'resize', 'fit', 'crop', 'dpr', 'auto', 'pid']);
      const ps = [...x.searchParams.entries()]
        .filter(([k]) => !drop.has(k.toLowerCase()))
        .sort((a, b) => a[0].localeCompare(b[0]));
      return (x.host + x.pathname + (ps.length ? '?' + ps.map(([k, v]) => k + '=' + v).join('&') : '')).toLowerCase();
    } catch (_) { return String(u || '').toLowerCase(); }
  };
  const seenImg = new Set();
  const seenTitle = new Set();
  const out = [];
  for (const it of items) {
    const lg = it.lang || guessLang(it.title + ' ' + (it.desc || ''));
    if (lg !== 'ar' && lg !== 'en') continue;
    const key = it.image ? imgKey(it.image) : '';
    const tkey = String(it.title || '').toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim();
    if (key && seenImg.has(key)) continue;
    if (tkey && seenTitle.has(tkey)) continue;
    if (key) seenImg.add(key);
    if (tkey) seenTitle.add(tkey);
    out.push(it);
  }
  return { items: out.slice(0, 20), verify };
}

// ---------- Koraplus (Egyptian league + cups for Egyptian clubs) ----------
const KORA_TEAMS = (() => {
  try { return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'kora_teams.json'), 'utf8')); } catch (_) { return {}; }
})();
const KORA_UA = { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)', 'Accept-Language': 'ar,en;q=0.8', 'X-Requested-With': 'XMLHttpRequest' };
async function koraGet(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch(url, { headers: KORA_UA, signal: ctl.signal });
    if (!r.ok) throw new Error(`koraplus HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}
const AR_MONTHS = { 'يناير': 1, 'فبراير': 2, 'مارس': 3, 'أبريل': 4, 'ابريل': 4, 'مايو': 5, 'يونيو': 6, 'يوليو': 7, 'أغسطس': 8, 'اغسطس': 8, 'سبتمبر': 9, 'أكتوبر': 10, 'اكتوبر': 10, 'نوفمبر': 11, 'ديسمبر': 12 };
function cairoToIso(dateLine, timeLine) {
  const dm = /(\d{1,2})\s+(\S+)\s+(\d{4})/.exec(dateLine || '');
  if (!dm || !AR_MONTHS[dm[2]]) return null;
  let hh = 0, mm = 0;
  const tm = /(\d{1,2}):(\d{2})\s*([صم])?/.exec(timeLine || '');
  if (tm) { hh = +tm[1]; mm = +tm[2]; if (tm[3] === 'م' && hh < 12) hh += 12; if (tm[3] === 'ص' && hh === 12) hh = 0; }
  const y = +dm[3], mo = AR_MONTHS[dm[2]], d = +dm[1];
  // Cairo offset for that wall-clock time (handles Egypt DST), then convert to UTC.
  const guess = Date.UTC(y, mo - 1, d, hh, mm);
  const off = (() => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', timeZoneName: 'shortOffset' }).formatToParts(new Date(guess)).find((x) => x.type === 'timeZoneName');
    const m = /GMT([+-]\d+)/.exec(p ? p.value : '');
    return m ? +m[1] : 2;
  })();
  return new Date(guess - off * 3600 * 1000).toISOString();
}
const { parseMatch: koraParseMatch } = require('./kora_match.js');
const KORA_SKIP_COMP = /أبطال أفريقيا|أبطال إفريقيا|الكونفدرالية|الاتحاد الأفريقي|السوبر الأفريقي|جامبر/;
async function koraChampLogo(cid) {
  // koraplus' competition page carries the competition's own crest under
  // sports/Competitions/. The old champion-hero__logo element is gone from
  // their markup, which is why every competition came back with no logo and
  // the app drew a letter circle. og/championships/<id>.jpg is the last resort.
  try {
    const h = await koraGet(`https://koraplus.com/championships/${cid}/x`);
    let m = /https:\/\/media\.koraplus\.com\/sports\/Competitions\/[^"'\s)]+/.exec(h);
    if (m) return m[0];
    m = /class="champion-hero__logo"\s+src="([^"]+)"/.exec(h);
    if (m) return m[1];
    m = /https:\/\/media\.koraplus\.com\/og\/championships\/[^"'\s)]+/.exec(h);
    return m ? m[0] : null;
  } catch (_) { return null; }
}
async function koraTeamMatches(kid) {
  const now = new Date();
  const cairoNow = new Date(now.getTime() + 2 * 3600 * 1000);
  const seasonStartYear = cairoNow.getUTCMonth() + 1 >= 7 ? cairoNow.getUTCFullYear() : cairoNow.getUTCFullYear() - 1;
  const seasonStart = Date.UTC(seasonStartYear, 6, 1);
  const comps = new Map();
  for (const status of ['finished', 'upcoming']) {
    const html = await koraGet(`https://koraplus.com/Team/TeamMatchesList?teamId=${kid}&status=${status}&page=1&pageSize=100`);
    const parts = html.split('<span class="league-name">');
    for (let i = 1; i < parts.length; i++) {
      const name = parts[i].split('<')[0].trim();
      const cm = [...parts[i - 1].matchAll(/\/championships\/(\d+)\//g)].pop();
      const cid = cm ? cm[1] : name;
      if (KORA_SKIP_COMP.test(name)) continue;
      const arts = parts[i].match(/<article class="match"[\s\S]*?<\/article>/g) || [];
      for (const a of arts) {
        const names = [...a.matchAll(/class="team-name">([^<]+)</g)].map((x) => xmlDecode(x[1]).trim());
        const ids = [...a.matchAll(/href="\/team\/(\d+)\//g)].map((x) => x[1]);
        const logos = [...a.matchAll(/<img src="([^"]+)" title=/g)].map((x) => x[1]);
        const sc = [...a.matchAll(/<span class="score">\s*([^<]*?)\s*<\/span>/g)].map((x) => x[1].trim());
        const dl = (/match-date-line">([^<]+)</.exec(a) || [])[1];
        const tl = (/class="time">([^<]+)</.exec(a) || [])[1];
        const mid = (/\/matchdetails\/(\d+)\//.exec(a) || [])[1];
        const live = /data-is-live="1"/.test(a);
        const ended = /status-ended/.test(a);
        const iso = cairoToIso(dl, tl);
        if (names.length < 2 || !iso || !mid || Date.parse(iso) < seasonStart) continue;
        const state = ended ? 'post' : live ? 'in' : 'pre';
        const ev = {
          id: 'kp' + mid, date: iso, state, detail: ended ? 'انتهت' : (tl || '').trim(), venue: '',
          home: { id: 'kp' + (ids[0] || ''), name: names[0], logo: logos[0] || '', score: state === 'pre' ? '' : (sc[0] || '') },
          away: { id: 'kp' + (ids[1] || ''), name: names[1], logo: logos[1] || '', score: state === 'pre' ? '' : (sc[1] || '') },
        };
        if (!comps.has(cid)) comps.set(cid, { slug: 'kp.' + cid, name, cid, events: [] });
        const c = comps.get(cid);
        if (!c.events.some((x) => x.id === ev.id)) c.events.push(ev);
      }
    }
  }
  const out = [...comps.values()].filter((c) => c.events.length);
  await Promise.all(out.map(async (c) => { c.logo = /^\d+$/.test(c.cid) ? await koraChampLogo(c.cid) : null; }));
  out.sort((a, b) => (/^دوري/.test(b.name) ? 1 : 0) - (/^دوري/.test(a.name) ? 1 : 0) || Math.max(...b.events.map((e) => Date.parse(e.date))) - Math.max(...a.events.map((e) => Date.parse(e.date))));
  return { competitions: out };
}
// Kickoff instant for a day list row: the day comes from the query, the time
// from the row, and the offset from Cairo's rules for that date.
function dayIso(day, timeLine) {
  const [y, mo, d] = String(day).split('-').map(Number);
  let hh = 0, mm = 0;
  const tm = /(\d{1,2}):(\d{2})\s*([صم])?/.exec(timeLine || '');
  if (tm) { hh = +tm[1]; mm = +tm[2]; if (tm[3] === 'م' && hh < 12) hh += 12; if (tm[3] === 'ص' && hh === 12) hh = 0; }
  const guess = Date.UTC(y, mo - 1, d, hh, mm);
  const off = (() => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', timeZoneName: 'shortOffset' }).formatToParts(new Date(guess)).find((x) => x.type === 'timeZoneName');
    const m = /GMT([+-]\d+)/.exec(p ? p.value : '');
    return m ? +m[1] : 2;
  })();
  return new Date(guess - off * 3600 * 1000).toISOString();
}

// One day of koraplus's match list, split into the competitions it shows.
// The list page is the only place koraplus exposes fixtures per competition:
// a competition's own page is a landing page with a logo and no fixture list.
async function koraDayCompetitions(day) {
  const html = await koraGet(`https://koraplus.com/matches/allmatches?date=${day}`);
  const parts = html.split('<span class="league-name">');
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    const name = parts[i].split('<')[0].trim();
    const cm = [...parts[i - 1].matchAll(/\/championships\/(\d+)\//g)].pop();
    const cid = cm ? cm[1] : '';
    const arts = parts[i].match(/<article class="match"[\s\S]*?<\/article>/g) || [];
    const events = [];
    for (const a of arts) {
      const names = [...a.matchAll(/class="team-name">([^<]+)</g)].map((x) => xmlDecode(x[1]).trim());
      const ids = [...a.matchAll(/href="\/team\/(\d+)\//g)].map((x) => x[1]);
      const logos = [...a.matchAll(/<img src="([^"]+)" title=/g)].map((x) => x[1]);
      const sc = [...a.matchAll(/<span class="score">\s*([^<]*?)\s*<\/span>/g)].map((x) => x[1].trim());
      // The day list carries no date of its own: the day is the query, and the
      // article only gives the kickoff time.
      const tl = (/class="time">([^<]+)</.exec(a) || [])[1];
      const mid = (/\/matchdetails\/(\d+)\//.exec(a) || [])[1];
      const iso = dayIso(day, tl);
      if (names.length < 2 || !iso || !mid) continue;
      const ended = /status-ended/.test(a);
      const live = /data-is-live="1"/.test(a);
      events.push({
        id: 'kp' + mid, date: iso, state: ended ? 'post' : live ? 'in' : 'pre',
        detail: ended ? 'انتهت' : (tl || '').trim(),
        home: { id: 'kp' + (ids[0] || ''), name: names[0], logo: logos[0] || '', score: ended || live ? (sc[0] || '') : '' },
        away: { id: 'kp' + (ids[1] || ''), name: names[1], logo: logos[1] || '', score: ended || live ? (sc[1] || '') : '' },
      });
    }
    if (events.length) out.push({ cid, name, events });
  }
  return out;
}

// The Egyptian competitions koraplus actually carries. African club competitions
// are deliberately left out: they are not Egyptian domestic competitions.
const EGY_COMP = /دوري المحترفين|الدوري المصري|كأس مصر|كأس عاصمة مصر|دوري أورا|دوري القسم الثاني|السوبر المصري/;

function ddmmyyyyDash(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// Every Egyptian competition koraplus lists around today, each with its own logo
// and the fixtures it shows. Bounded: a fixed 21-day window, a cap per
// competition, one logo per competition, and the whole answer cached.
const EGY_WINDOW_BACK = 21;   // days behind today
const EGY_WINDOW_FORWARD = 45; // days ahead: wide enough for a cup round to show

async function egyCompetitions() {
  const days = [];
  const now = new Date();
  for (let d = -EGY_WINDOW_BACK; d <= EGY_WINDOW_FORWARD; d++) days.push(ddmmyyyyDash(new Date(now.getTime() + d * 86400000)));
  const merged = new Map();
  // Fetch the days a few at a time: one request per day, and a cold call has to
  // walk the whole window before it can answer.
  const lists = [];
  const POOL = 6;
  for (let i = 0; i < days.length; i += POOL) {
    const batch = days.slice(i, i + POOL);
    const got = await Promise.all(batch.map((day) => koraDayCompetitions(day).catch(() => [])));
    lists.push(...got);
  }
  for (const list of lists) {
    for (const c of list) {
      if (!c.cid || !EGY_COMP.test(c.name) || KORA_SKIP_COMP.test(c.name)) continue;
      if (!merged.has(c.cid)) merged.set(c.cid, { cid: c.cid, name: c.name, events: [] });
      const box = merged.get(c.cid);
      for (const e of c.events) if (!box.events.some((x) => x.id === e.id)) box.events.push(e);
    }
  }
  const comps = [...merged.values()];
  // What the app shows. koraplus calls the top flight "دوري أورا" (its sponsor
  // name); the heading stays the league's real name and koraplus's own label
  // sits underneath, so nothing is hidden.
  const LABELS = {
    '215': { title: 'الدوري المصري', subtitle: 'دوري أورا', tier: 'الدوري الممتاز' },
    '216': { title: 'دوري المحترفين', subtitle: '', tier: 'القسم الثاني' },
    '213': { title: 'كأس مصر', subtitle: '', tier: 'بطولة كأس' },
    '214': { title: 'كأس عاصمة مصر', subtitle: '', tier: 'بطولة كأس' },
  };
  for (const c of comps) {
    const lab = LABELS[c.cid] || {};
    c.title = lab.title || c.name;
    c.subtitle = lab.subtitle || '';
    c.tier = lab.tier || '';
    c.events.sort((a, b) => a.date.localeCompare(b.date));
    c.events = c.events.slice(0, 40);
    // Proxied through our own image route, never hotlinked by the apps.
    const raw = await koraChampLogo(c.cid);
    // Two Egyptian competitions ship a square rendition in public/comp: the
    // provider's own mark is a wide lockup (دوري أورا) or a tall trophy (كأس
    // عاصمة مصر), which draws as a sliver in a crest slot. Cropping a tall
    // mark cuts the trophy, so those are scaled whole into the square.
    const SQUARE_COMP = { '215': '/comp/egy-c215.png', '214': '/comp/egy-c214.png' };
    c.logo = SQUARE_COMP[c.cid]
      ? `${SELF}${SQUARE_COMP[c.cid]}`
      : (raw ? `${SELF}/api/img?u=${encodeURIComponent(raw)}` : '');
    c.logoSource = raw || '';
    c.count = c.events.length;
    c.next = c.events.find((e) => e.state === 'pre') || null;
    c.last = [...c.events].reverse().find((e) => e.state === 'post') || null;
    c.live = c.events.filter((e) => e.state === 'in').length;
  }
  comps.sort((a, b) => (b.live - a.live) || ((a.next ? 0 : 1) - (b.next ? 0 : 1)) || a.name.localeCompare(b.name, 'ar'));
  return {
    competitions: comps, days: days.length, source: 'koraplus',
    window: { back: EGY_WINDOW_BACK, forward: EGY_WINDOW_FORWARD },
  };
}

// ---- Egyptian squad with 365 photos ----
// 365 competitor id for an Egyptian club: matched by name against the Egyptian
// Premier League table 365 publishes, so the ids stay 365's own.
async function egy365Teams() {
  return cached('egy:365teams1', 12 * 60 * 60 * 1000, async () => {
    const r = await fetch('https://webws.365scores.com/web/standings/?appTypeId=5&langId=1&timezoneName=Africa%2FCairo&competitions=552', { headers: { 'User-Agent': 'ms10-live-server/1.4' } });
    if (!r.ok) throw new Error(`365 standings HTTP ${r.status}`);
    const j = await r.json();
    const rows = ((j.standings || [])[0] || {}).rows || [];
    return rows.map((x) => ({ id: x.competitor.id, name: String(x.competitor.name || '').toLowerCase() }));
  });
}

// Squad for an Egyptian club, with 365's own athlete photos. 365 serves one
// image per athlete id; a missing one 404s and the app draws a letter circle.
// No other photo source is ever consulted here.
async function egySquad(nameAr) {
  const want = String(nameAr || '').trim();
  const club = EGYPT_CLUBS.find(([, ar]) => ar === want) ||
    EGYPT_CLUBS.find(([, ar]) => ar && want && (ar.includes(want) || want.includes(ar)));
  if (!club) return { club: want, groups: [], total: 0, source: '365' };
  let teams = [];
  try { teams = await egy365Teams(); } catch (_) { teams = []; }
  const aliases = club[2];
  const hit = teams.find((t) => aliases.some((a) => t.name === a || (a.length > 4 && t.name.includes(a))));
  if (!hit) return { club: club[1], groups: [], total: 0, source: '365' };
  // The same squad is asked for twice: Arabic for the names, English for the
  // positions of any player the Arabic side leaves without one. Both are the
  // same route and the same cache entry.
  const squad = (lang) => fetch(
    `https://webws.365scores.com/web/squads/?appTypeId=5&langId=${lang}&timezoneName=Africa%2FCairo&competitors=${hit.id}`,
    { headers: { 'User-Agent': 'ms10-live-server/1.4' } })
    .then((r) => (r.ok ? r.json() : { squads: [] }))
    .then((j) => ((j.squads || [])[0] || {}).athletes || [])
    .catch(() => []);
  const [ar, en] = await Promise.all([squad(27), squad(1)]);
  const posById = new Map(en.map((a) => [String(a.id), (a.position || {}).name || '']));
  const players = ar.map((a) => ({
    id: String(a.id),
    name: a.name || '',
    // 365 hands out -1 for a shirt it does not know; a bare dash on the page is
    // worse than no number at all.
    jersey: a.jerseyNum == null || +a.jerseyNum < 0 ? '' : String(a.jerseyNum),
    pos: POS_ID[(a.position || {}).id] || POS_BUCKET[posById.get(String(a.id))] || '',
    age: a.age || null,
    photo: `${SELF}/api/photo365?id=${a.id}`,
  }));
  const groups = [];
  for (const [en, ar] of Object.entries(POS_AR)) {
    const list = players.filter((p) => (POS_BUCKET[p.pos] || 'Other') === en).sort((a, b) => (+a.jersey || 99) - (+b.jersey || 99));
    if (list.length) groups.push({ pos: en, title: ar, players: list });
  }
  return { club: club[1], competitorId: hit.id, groups, total: players.length, source: '365' };
}

// Egyptian clubs for the picker. Crests come from koraplus, the same source as
// the competitions page, and every club we know by name is listed even when it
// has no fixture inside the window, so the picker can never come back empty.
async function egyTeams() {
  const byId = new Map();
  try {
    const comps =
      (await cached('egy:comps4', 45 * 60 * 1000, egyCompetitions)).competitions || [];
    for (const c of comps) {
      for (const e of c.events || []) {
        for (const side of [e.home, e.away]) {
          if (!side || !side.id) continue;
          const cur = byId.get(side.id);
          if (!cur) {
            byId.set(side.id, { id: side.id, name: side.name, logo: side.logo || '', top: c.cid === '215' });
          } else {
            if (side.logo && !cur.logo) cur.logo = side.logo;
            if (c.cid === '215') cur.top = true;
          }
        }
      }
    }
  } catch (_) {}
  for (const [koraId, nameAr] of EGYPT_CLUBS) {
    const id = `kp${koraId}`;
    if (!byId.has(id)) byId.set(id, { id, name: nameAr, logo: '', top: false });
  }
  const teams = [...byId.values()].map((t) => ({
    id: t.id,
    name: t.name,
    nameAr: t.name,
    logo: t.logo,
    leagueSlug: 'egy.1',
    top: !!t.top,
  }));
  teams.sort((a, b) => (b.top - a.top) || a.name.localeCompare(b.name, 'ar'));
  return { teams, count: teams.length, source: 'koraplus' };
}

function koraFindTeam(nameAr) {
  const n = arNorm(nameAr || '');
  if (!n) return null;
  for (const [id, nm] of Object.entries(KORA_TEAMS)) if (arNorm(nm) === n) return { id, name: nm };
  return null;
}

// ---------- Arabic club alias lookup (local list + fuzzy) ----------
const CLUB_ALIASES = (() => {
  try { return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'club_aliases.json'), 'utf8')); } catch (_) { return {}; }
})();
function arNorm(t) {
  return t
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .toLowerCase().replace(/[^\u0600-\u06FFa-z0-9 ]/g, ' ')
    .split(/\s+/).filter(Boolean)
    .filter((w) => w !== 'نادي' && w !== 'فريق' && w !== 'club')
    .map((w) => (w.length > 3 && w.startsWith('ال') ? w.slice(2) : w))
    .join(' ');
}
const ALIAS_INDEX = Object.entries(CLUB_ALIASES).map(([ar, en]) => ({ n: arNorm(ar), en }));
function lev(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
function aliasLookup(q) {
  const n = arNorm(q);
  if (!n) return null;
  const ns = n.replace(/ /g, '');
  let hit = ALIAS_INDEX.find((x) => x.n === n || x.n.replace(/ /g, '') === ns);
  if (hit) return hit.en;
  // fuzzy: small edit distance, relative to length
  let best = null, bestD = 99;
  for (const x of ALIAS_INDEX) {
    const xs = x.n.replace(/ /g, '');
    const d = lev(ns, xs);
    const lim = xs.length <= 5 ? 1 : xs.length <= 9 ? 2 : 3;
    if (d <= lim && d < bestD) { best = x; bestD = d; }
  }
  if (best) return best.en;
  // containment (typed part of a longer name, or a longer phrase around a known club): shortest alias wins
  if (ns.length >= 4) {
    const c = ALIAS_INDEX.filter((x) => { const xs = x.n.replace(/ /g, ''); return xs.startsWith(ns) || (xs.length >= 5 && ns.includes(xs)) || (ns.length >= 5 && xs.includes(ns)); })
      .sort((a, b) => a.n.length - b.n.length)[0];
    if (c) return c.en;
  }
  return null;
}

// ---------- Google News RSS ----------
const NEWS_QUERIES = {
  all: 'كرة القدم',
  transfers: 'انتقالات كرة القدم',
  clubs: 'أخبار الأندية كرة القدم',
  managers: 'مدرب كرة القدم',
  tournaments: 'بطولات كرة القدم',
  egypt: 'الدوري المصري',
};

function xmlDecode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function tag(item, name) {
  const m = item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? xmlDecode(m[1]).trim() : '';
}

async function fetchNews(cat, override) {
  const q = override || NEWS_QUERIES[cat] || NEWS_QUERIES.all;
  const url =
    'https://news.google.com/rss/search?q=' +
    encodeURIComponent(q) +
    '&hl=ar&gl=EG&ceid=EG:ar';
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MS10Live/1.0)' },
  });
  if (!res.ok) throw new Error(`google news HTTP ${res.status}`);
  const xml = await res.text();
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) && items.length < 40) {
    const it = m[1];
    items.push({
      title: tag(it, 'title'),
      link: tag(it, 'link'),
      source: tag(it, 'source'),
      published: tag(it, 'pubDate')
        ? new Date(tag(it, 'pubDate')).toISOString()
        : null,
    });
  }
  return { items };
}

// ---------- static web app (Flutter web build copied into ./public) ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, res, pathname) {
  const pub = path.join(__dirname, 'public');
  let fp = path.join(pub, pathname === '/' ? 'index.html' : pathname);
  if (!fp.startsWith(pub)) {
    res.writeHead(403);
    return res.end();
  }
  if (!fs.existsSync(fp) && !path.extname(fp)) {
    fp = path.join(pub, 'index.html'); // SPA fallback
  }
  fs.readFile(fp, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('not found');
    }
    // Entry points keep the same file name across deploys, so a day-long cache
    // served stale app code after a release. Those revalidate (304 when
    // unchanged); hashed assets stay cached.
    let st = null;
    try { st = fs.statSync(fp); } catch (_) {}
    const etag = st ? `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"` : null;
    const base = path.basename(fp);
    const revalidate =
      base === 'index.html' || base === 'flutter_bootstrap.js' || base === 'main.dart.js' ||
      base === 'flutter_service_worker.js' || base === 'version.json';
    const inm = String(req.headers['if-none-match'] || '').replace(/^W\//, '');
    const etStrong = String(etag || '').replace(/^W\//, '');
    if (etStrong && revalidate && inm === etStrong) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    const headers = {
      'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
      'Cache-Control': revalidate ? 'no-cache' : 'public, max-age=86400',
      // The app is served from a different origin in a QA build, and the web
      // renderer fetches images over XHR: without this a crest served from
      // public/ draws as an empty chip even though the file is fine.
      'Access-Control-Allow-Origin': '*',
    };
    if (etag) headers.ETag = etag;
    res.writeHead(200, headers);
    res.end(data);
  });
}

// ---------- routes ----------
function sendJson(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

// Season top scorer for one team: roster (site API) -> per-athlete season
// statistics (core API). Stat names and season-type differ per sport:
// soccer ranks by goals, basketball by points.
const SCORER_STATS = {
  soccer: {
    types: 1,
    main: 'totalGoals',
    second: 'goalAssists',
    games: 'appearances',
  },
  basketball: {
    types: 2,
    main: 'points',
    second: 'assists',
    games: 'gamesPlayed',
  },
};

/** Season totals for every athlete on a team's roster (cached by caller). */
async function rosterStats(sport, slug, teamId) {
  const conf = SCORER_STATS[sport] || SCORER_STATS.soccer;
  const ua = { 'User-Agent': 'ms10-live-server/1.2' };
  const r = await fetch(
    `https://site.web.api.espn.com/apis/site/v2/sports/${sport}/${slug}/teams/${teamId}/roster`,
    { headers: ua }
  );
  if (!r.ok) throw new Error(`roster HTTP ${r.status}`);
  const roster = await r.json();
  const season = (roster.season && roster.season.year) || new Date().getFullYear();
  const athletes = roster.athletes || [];
  const rows = await Promise.all(
    athletes.map(async (a) => {
      try {
        const sr = await fetch(
          `https://sports.core.api.espn.com/v2/sports/${sport}/leagues/${slug}/seasons/${season}/types/${conf.types}/athletes/${a.id}/statistics?lang=en&region=us`,
          { headers: ua }
        );
        if (!sr.ok) return null;
        const st = await sr.json();
        let goals = 0, assists = 0, apps = 0;
        for (const c of (st.splits && st.splits.categories) || []) {
          for (const s of c.stats || []) {
            if (s.name === conf.main) goals = s.value || 0;
            if (s.name === conf.second) assists = s.value || 0;
            if (s.name === conf.games) apps = s.value || 0;
          }
        }
        return { id: String(a.id), name: a.displayName || '', goals, assists, apps };
      } catch (_) {
        return null;
      }
    })
  );
  const valid = rows.filter((x) => x && x.name);
  if (!valid.length) return null;
  return {
    rows: valid,
    teamName: (roster.team && roster.team.displayName) || '',
  };
}

async function topScorer(sport, slug, teamId) {
  const res = await rosterStats(sport, slug, teamId);
  if (!res || !res.rows.length) return null;
  const valid = res.rows;
  valid.sort(
    (x, y) => y.goals - x.goals || y.assists - x.assists || y.apps - x.apps
  );
  const best = valid[0];
  // Headshot CDN path differs per league (soccer / nba / wnba / ...).
  const photoSport = sport === 'soccer' ? 'soccer' : slug;
  best.photo = `https://a.espncdn.com/i/headshots/${photoSport}/players/full/${best.id}.png`;
  if (sport === 'soccer') {
    // ESPN soccer headshots are mostly 404; prefer a TheSportsDB cutout.
    const tsdb = await tsdbPhoto(best.name, res.teamName);
    if (tsdb) best.photo = tsdb;
  }
  return best;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const p = u.pathname;
  try {
    if (p.startsWith('/api/auth/')) {
      return require('./auth.js').handle(req, res, u, p);
    }
    if (p === '/alahly.png') {
      // The club's own current crest (alahlyegypt.com/logo.png) replaces ESPN's
      // pre-2023 badge, which the app used everywhere Al Ahly shows up.
      return fs.readFile(path.join(__dirname, 'pages', 'alahly.png'), (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=604800',
        });
        res.end(data);
      });
    }
    if (p === '/delete-account' || p === '/delete-account.html') {
      return fs.readFile(require('path').join(__dirname, 'pages', 'delete-account.html'), (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(data);
      });
    }
    if (p === '/health') {
      return sendJson(res, 200, {
        ok: true,
        egyptProvider: 'thesportsdb',
      });
    }
    if (p === '/api/manifest') {
      return sendJson(res, 200, {
        version_code: APP_VERSION_CODE,
        version_name: APP_VERSION_NAME,
        notes: APP_NOTES,
        apk_url: APK_URL,
      });
    }
    if (p === '/api/img') {
      // Image proxy: some image hosts (TheSportsDB) send no CORS headers,
      // which breaks Flutter-web image fetches. Whitelisted hosts only.
      const raw = u.searchParams.get('u') || '';
      let targetUrl;
      try {
        targetUrl = new URL(raw);
      } catch (_) {
        return sendJson(res, 400, { error: 'bad url' });
      }
      const okHosts = [
        'r2.thesportsdb.com',
        'www.thesportsdb.com',
        'a.espncdn.com',
        'upload.wikimedia.org',
        'thumb.wikimedia.org',
        'www.bing.com',
        'media.koraplus.com',
        'imagecache.365scores.com',
        'espnmedia-cdn.akamaized.net',
      ];
      if (targetUrl.protocol !== 'https:' || !(okHosts.includes(targetUrl.host) || NEWS_IMG.has(targetUrl.toString()))) {
        return sendJson(res, 400, { error: 'host not allowed' });
      }
      try {
        const cachedImg = await cached(
          `img:${raw}`,
          24 * 60 * 60 * 1000,
          async () => {
            const r = await fetch(targetUrl.toString(), {
              headers: { 'User-Agent': 'ms10-live-server/1.2' },
            });
            if (!r.ok) throw new Error(`img HTTP ${r.status}`);
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length > 6 * 1024 * 1024) throw new Error('too big');
            return JSON.stringify({
              ct: r.headers.get('content-type') || 'image/png',
              b64: buf.toString('base64'),
            });
          }
        );
        const { ct, b64 } = JSON.parse(cachedImg);
        res.writeHead(200, {
          'Content-Type': ct,
          'Access-Control-Allow-Origin': '*',
          // Private: 365's image stays between us and the phone, not in shared caches.
          'Cache-Control': 'private, max-age=86400',
        });
        return res.end(Buffer.from(b64, 'base64'));
      } catch (_) {
        return sendJson(res, 404, { error: 'image unavailable' });
      }
    }
    if (p === '/api/news') {
      const cat = u.searchParams.get('cat') || 'all';
      let q = (u.searchParams.get('q') || '').slice(0, 100).replace(/[<>&"]/g, '');
      const key = q ? `news:q:${q}` : `news:${cat}`;
      const data = await cached(key, 10 * 60 * 1000, () =>
        fetchNews(cat, q || null)
      );
      return sendJson(res, 200, data);
    }
    if (p === '/api/egypt/live') {
      const data = await cached('egy:live', 3 * 60 * 1000, egyptMatches);
      return sendJson(res, 200, data);
    }
    if (p === '/api/club/bio') {
      if (process.env.CLUB_BIO === '0') return sendJson(res, 404, { error: 'disabled' });
      let name = (u.searchParams.get('name') || '').trim().slice(0, 60);
      if (name.length < 2) return sendJson(res, 400, { error: 'bad name' });
      // A bio is looked up by its English title, so an Arabic club name is
      // translated first: "الأهلي" on its own finds nothing, "Al Ahly" finds the
      // full article.
      if (/[\u0600-\u06FF]/.test(name)) {
        const hit = EGYPT_CLUBS.find((c) => c[1] === name || c[2].includes(name));
        const alias = hit ? hit[2][0] : aliasLookup(name);
        if (alias) name = alias;
      }
      // Cache policy: a real bio is stable for a week, but a miss is often just
      // a Wikipedia rate-limit blip on our shared egress IP, so retry misses soon.
      const staticBio = staticBioFor(name);
      if (staticBio) return sendJson(res, 200, { bio: bioOut(staticBio) });
      const bioKey = `bio:${name.toLowerCase()}`;
      const bioHit = cache.get(bioKey);
      if (bioHit && Date.now() - bioHit.t < bioHit.ttl) return sendJson(res, 200, bioHit.data);
      const data = await clubBio(name);
      const bioOk = !!(data && data.bio);
      cache.set(bioKey, { t: Date.now(), ttl: bioOk ? 7 * 24 * 60 * 60 * 1000 : 10 * 60 * 1000, data });
      return sendJson(res, 200, data);
    }
    if (p === '/api/club/squad' || p === '/api/club/news') {
      const id = u.searchParams.get('id') || '';
      const name = (u.searchParams.get('name') || '').slice(0, 60);
      const q = (u.searchParams.get('q') || '').slice(0, 80).replace(/[<>&"]/g, '');
      const lowers = (v) => (v || '').split('|').map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 3).slice(0, 5);
      const keys = lowers(u.searchParams.get('keys') || q).slice(0, 4);
      const ex = lowers(u.searchParams.get('ex'));
      const slugs = (u.searchParams.get('slugs') || '').split(',').filter((x) => /^[a-z]{2,5}\.[0-9a-z_.]+$/.test(x) && x.length <= 30).slice(0, 8);
      if (!/^\d+$/.test(id) || !slugs.length || q.length < 2 || !keys.length) return sendJson(res, 400, { error: 'bad club' });
      const getNews = () => cached(`clubnews6:${q}:${id}:${keys.join(',')}:${ex.join(',')}`, 10 * 60 * 1000, () => clubNews(q, keys, id, slugs, ex));
      if (p === '/api/club/news') return sendJson(res, 200, { items: (await getNews()).items });
      // The name is part of the answer (photos and the coach lookup key on it),
      // so it has to be part of the key: a request without a name must not
      // cache a photo-less squad over the one the app asks for.
      const data = await cached(`squad4:${id}:${slugs.join(',')}:${ex.join(',')}:${name.toLowerCase()}:${q.toLowerCase()}`, 6 * 60 * 60 * 1000, async () => clubSquad(id, slugs, name, (await getNews()).verify));
      return sendJson(res, 200, data);
    }
    if (p === '/api/egy/squad') {
      const nm = (u.searchParams.get('name') || '').trim().slice(0, 40);
      if (nm.length < 2) return sendJson(res, 400, { error: 'bad name' });
      const data = await cached(`egy:squad:${nm}`, 6 * 60 * 60 * 1000, () => egySquad(nm));
      return sendJson(res, 200, data);
    }
    if (p === '/api/egy/comps') {
      // Just the competitions and their crests, for the البطولات tab. Built
      // from the same cached payload the Egyptian page uses, so it costs one
      // cache read once that page has been opened.
      const data = await cached('egy:comps4', 45 * 60 * 1000, egyCompetitions);
      const comps = (data.competitions || []).map((c) => ({
        cid: c.cid,
        title: c.title,
        subtitle: c.subtitle,
        tier: c.tier,
        logo: c.logo,
        count: c.count,
      }));
      return sendJson(res, 200, { comps, source: data.source });
    }
    if (p === '/api/egy/teams') {
      // Egyptian clubs for the first-run picker. Cached for six hours: it is
      // built from the competitions cache and koraplus' own crests.
      const data = await cached('egy:teams1', 6 * 60 * 60 * 1000, egyTeams);
      return sendJson(res, 200, data);
    }
    if (p === '/api/egy/match') {
      // One Egyptian fixture from koraplus' own match page: score, status,
      // events, both lineups with the players' photos, venue and head to head.
      // Cached three minutes, the same cadence as the Egyptian live feed, so a
      // running match stays current without hammering koraplus.
      const kmid = (u.searchParams.get('id') || '').replace(/[^0-9]/g, '').slice(0, 14);
      if (!kmid) return sendJson(res, 400, { ok: false, error: 'bad id' });
      try {
        const m = await cached(`egymatch1:${kmid}`, 3 * 60 * 1000, async () => {
          const html = await koraGet(`https://koraplus.com/MatchDetails/${kmid}/m`);
          const parsed = koraParseMatch(html);
          if (!parsed.home.id || !parsed.away.id) throw new Error('match page not recognised');
          return parsed;
        });
        return sendJson(res, 200, { ok: true, id: kmid, ...m });
      } catch (e) {
        return sendJson(res, 200, { ok: false, id: kmid, error: String(e.message || e) });
      }
    }
    if (p === '/api/egy/competitions') {
      // Egyptian competitions from koraplus, with their own logos. Cached for
      // half an hour: the underlying pages are one request per day in the window.
      const data = await cached('egy:comps4', 45 * 60 * 1000, egyCompetitions);
      return sendJson(res, 200, data);
    }
    if (p === '/api/club/kora') {
      if (u.searchParams.get('probe') === '1') {
        try { const h = await koraGet('https://koraplus.com/Team/TeamMatchesList?teamId=3114&status=upcoming&page=1&pageSize=5'); return sendJson(res, 200, { ok: true, bytes: h.length, matches: (h.match(/<article class="match"/g) || []).length }); }
        catch (e) { return sendJson(res, 200, { ok: false, error: String(e.message || e) }); }
      }
      const kmid = (u.searchParams.get('match') || '').replace(/[^0-9]/g, '').slice(0, 12);
      if (kmid) {
        try {
          const cur = await cached(`koramatch1:${kmid}`, 60 * 1000, async () => {
            const html = await koraGet(`https://koraplus.com/MatchDetails/${kmid}/m`);
            const m = koraParseMatch(html);
            if (!m.home.id) throw new Error('match page not recognised');
            return m;
          });
          return sendJson(res, 200, cur);
        } catch (e) { return sendJson(res, 200, { error: String(e.message || e) }); }
      }
      const nameAr = (u.searchParams.get('nameAr') || '').slice(0, 60);
      const t = koraFindTeam(nameAr);
      if (!t) return sendJson(res, 200, { competitions: [] });
      try {
        const data = await cached(`kora1:${t.id}`, 10 * 60 * 1000, () => koraTeamMatches(t.id));
        return sendJson(res, 200, data);
      } catch (e) {
        return sendJson(res, 200, { competitions: [], error: String(e.message || e) });
      }
    }
    // ---- ESPN club data: table, squad, previous meetings -------------------
    // The Egyptian and CAF feeds answer these for their own clubs. A European
    // or South American club has no such feed here, so these three routes read
    // ESPN directly and hand the app the same shapes it already draws.
    if (p === '/api/espn/standings') {
      const slug = (u.searchParams.get('slug') || '').trim();
      if (!usableLeague(slug)) return sendJson(res, 400, { error: 'bad slug' });
      const data = await cached(`espnstand:${slug}`, 30 * 60 * 1000, async () => {
        const r = await fetch(
          `https://site.web.api.espn.com/apis/v2/sports/soccer/${slug}/standings`,
          { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
        if (!r.ok) throw new Error(`standings HTTP ${r.status}`);
        const j = await r.json().catch(() => null);
        const groups = [];
        const walk = (node) => {
          for (const ch of (node && node.children) || []) {
            const st = ch && ch.standings;
            const entries = (st && st.entries) || [];
            if (entries.length) {
              groups.push({
                name: ch.name || '',
                rows: entries.map((e) => {
                  const t = (e && e.team) || {};
                  const stat = (k) => {
                    const x = ((e && e.stats) || []).find((y) => y.name === k);
                    return x ? String(x.displayValue ?? '') : '';
                  };
                  const logos = t.logos || [];
                  return {
                    id: String(t.id || ''),
                    name: t.displayName || t.name || '',
                    logo: (logos[0] && logos[0].href) ||
                      `https://a.espncdn.com/i/teamlogos/soccer/500/${t.id}.png`,
                    rank: stat('rank'),
                    played: stat('gamesPlayed'),
                    points: stat('points'),
                  };
                }),
              });
            } else if (ch) {
              walk(ch);
            }
          }
        };
        walk(j);
        return JSON.stringify({ slug, groups });
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(data);
    }
    if (p === '/api/espn/squad') {
      const slug = (u.searchParams.get('slug') || '').trim();
      const id = (u.searchParams.get('id') || '').trim();
      if (!usableLeague(slug) || !/^\d+$/.test(id)) {
        return sendJson(res, 400, { error: 'bad slug or id' });
      }
      const data = await cached(`espnsquad:${slug}:${id}`, 6 * 60 * 60 * 1000, async () => {
        const r = await fetch(
          `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams/${id}/roster`,
          { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
        if (!r.ok) throw new Error(`roster HTTP ${r.status}`);
        const j = await r.json().catch(() => null);
        // One group per line of the pitch, the same order the Egyptian squad
        // page draws. Names stay as ESPN spells them: they are Latin names and
        // inventing Arabic ones would be inventing data.
        // The same titles the 365 route gives the Egyptian squads, so one app
        // does not speak two ways about the same four lines of a team.
        const GROUPS = [
          ['G', POS_AR.Goalkeeper],
          ['D', POS_AR.Defender],
          ['M', POS_AR.Midfielder],
          ['F', POS_AR.Forward],
        ];
        const players = ((j || {}).athletes || []).map((a) => {
          const pos = (a.position || {}).abbreviation || '';
          return {
            name: a.displayName || a.fullName || '',
            jersey: String(a.jersey || ''),
            pos,
            photo: a.headshot && a.headshot.href ? a.headshot.href : '',
          };
        });
        const groups = GROUPS.map(([code, nameAr]) => ({
          name: nameAr,
          players: players
            .filter((x) => x.pos === code)
            .sort((a, b) => (Number(a.jersey) || 999) - (Number(b.jersey) || 999)),
        })).filter((g) => g.players.length);
        return JSON.stringify({ slug, id, groups });
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(data);
    }
    if (p === '/api/espn/h2h') {
      const slug = (u.searchParams.get('slug') || '').trim();
      const a = (u.searchParams.get('a') || '').trim();
      const b = (u.searchParams.get('b') || '').trim();
      if (!usableLeague(slug) || !/^\d+$/.test(a) || !/^\d+$/.test(b) || a === b) {
        return sendJson(res, 400, { error: 'bad slug or ids' });
      }
      const data = await cached(`espnh2h:${slug}:${a}:${b}`, 6 * 60 * 60 * 1000, async () => {
        // One club's own schedules, season by season, filtered to the other
        // club. Five seasons is enough to find five meetings for a real rivalry
        // and cheap enough to stay inside one cached request per pair.
        const nowY = new Date().getFullYear();
        // Twelve seasons: a pair can be years apart in the same competition
        // (Barcelona and Manchester City last met in it in 2016), so five
        // recent seasons would honestly answer "none" for a real rivalry.
        const seasons = Array.from({ length: 16 }, (_, k) => nowY - k);
        const games = [];
        for (const season of seasons) {
          let j = null;
          try {
            const r = await fetch(
              `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams/${a}/schedule?season=${season}`,
              { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
            j = r.ok ? await r.json().catch(() => null) : null;
          } catch (_) { j = null; }
          for (const e of ((j || {}).events || [])) {
            const c = (e.competitions || [])[0];
            if (!c) continue;
            const sides = (c.competitors || []).map((x) => ({
              id: String((x.team || {}).id || ''),
              name: (x.team || {}).displayName || '',
              logo: (x.team || {}).logo ||
                ((((x.team || {}).logos || [])[0] || {}).href) ||
                `https://a.espncdn.com/i/teamlogos/soccer/500/${(x.team || {}).id}.png`,
              score: x.score && typeof x.score === 'object'
                ? String(x.score.displayValue ?? '')
                : String(x.score ?? ''),
              home: x.homeAway === 'home',
            }));
            if (sides.length !== 2) continue;
            if (!sides.some((x) => x.id === b)) continue;
            const home = sides.find((x) => x.home), away = sides.find((x) => !x.home);
            if (!home || !away) continue;
            const st = ((c.status || e.status || {}).type) || {};
            games.push({
              id: String(e.id), date: e.date, state: st.state || '',
              detail: st.shortDetail || '',
              home, away,
            });
          }
          if (games.length >= 5) break;
        }
        games.sort((x, y) => String(y.date).localeCompare(String(x.date)));
        return JSON.stringify({ slug, a, b, games: games.slice(0, 5) });
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(data);
    }
    if (p === '/api/club/leagues') {
      let id = (u.searchParams.get('id') || '').trim();
      if (!/^\d+$/.test(id)) return sendJson(res, 400, { error: 'bad id' });
      const nameL = (u.searchParams.get('name') || '').trim().slice(0, 60);
      if (nameL && !EGY_CLUB_BY_ID.has(id)) {
        const wantL = latinNameFor(nameL);
        if (wantL) {
          const gotL = await espnTeamName(id, 'eng.1');
          if (latinKey(gotL) !== latinKey(wantL)) {
            const mappedL = await espnIdByNameStrict(nameL);
            if (!mappedL) return sendJson(res, 200, { leagues: [], slug: '', unavailable: true });
            id = mappedL;
          }
        }
      }
      const data = await cached(`clubleagues:${id}`, 24 * 60 * 60 * 1000, async () => {
        // An Egyptian club's own id is a koraplus id. ESPN has a team under the
        // same number that belongs to a different club - 3114 answers "English
        // FA Cup" - so the id is resolved to the club before ESPN is asked.
        const kora = EGYPT_CLUBS.find((c) => c[0] === id);
        if (kora) {
          const latin = (kora[2] || []).find((x) => /[a-z]/i.test(x)) || kora[1];
          let espnId = '';
          try {
            const r = await fetch(
              `https://site.web.api.espn.com/apis/common/v3/search?query=${encodeURIComponent(latin)}&limit=25&type=team`,
              { headers: { 'User-Agent': 'ms10-live-server/1.5' } });
            const j = r.ok ? await r.json() : null;
            const hit = ((j || {}).items || []).find(
              (x) => x.sport === 'soccer' && x.type === 'team' && x.id);
            espnId = hit ? String(hit.id) : '';
          } catch (_) { espnId = ''; }
          const all = espnId ? await espnTeamLeagues(espnId).catch(() => []) : [];
          const leagues = ['egy.1', ...all.filter((x) => x !== 'egy.1')];
          return JSON.stringify({ leagues, slug: 'egy.1', espnId });
        }
        const all = await espnTeamLeagues(id);
        if (!all.length) return JSON.stringify({ leagues: [], slug: '' });
        const best = all.find((x) => /^[a-z]{2,6}\.1$/.test(x)) || all[0] || '';
        return JSON.stringify({ leagues: all, slug: best });
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(data);
    }
    if (p === '/api/club/search') {
      const q0 = (u.searchParams.get('q') || '').trim().slice(0, 60).replace(/[<>&"%]/g, '');
      if (q0.length < 2) return sendJson(res, 200, { items: [] });
      const data = await cached(`clubsearch5:${q0.toLowerCase()}`, 60 * 60 * 1000, async () => {
        const espnBest = async (q) => {
          const r = await fetch(
            `https://site.web.api.espn.com/apis/common/v3/search?query=${encodeURIComponent(q)}&limit=25&type=team`,
            { headers: { 'User-Agent': 'ms10-live-server/1.5' } }
          );
          if (!r.ok) throw new Error(`search HTTP ${r.status}`);
          const j = await r.json();
          const cands = [];
          for (const it of j.items || []) {
            if (it.sport !== 'soccer' || it.type !== 'team') continue;
            const lg = it.defaultLeagueSlug || it.league || '';
            const nm = it.displayName || '';
            if (/\.w\./.test(lg) || /women|\bfem|\bladies\b/i.test(nm)) continue;
            if (/\b(U\d{2}|B|II|III|Reserves?|Youth|Academy)\b\s*$/i.test(nm)) continue;
            cands.push({ it, lg, nm });
          }
          // ESPN relevance order, exact name first, then clubs from a top division
          const top = (c) => (/^[a-z]{2,5}\.1$/.test(c.lg) ? 0 : 1);
          const exactish = (c) => (c.nm.toLowerCase() === q.toLowerCase() ? 0 : 1);
          const best = cands
            .map((c, i) => ({ c, i }))
            .sort((x, y) => exactish(x.c) - exactish(y.c) || top(x.c) - top(y.c) || x.i - y.i)[0];
          return best ? best.c : null;
        };
        const norm = (t) => t.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f ]/g, ' ').split(' ').filter((x) => x.length > 2 && !['club', 'the', 'football'].includes(x));
        // Crests come from 365 like everywhere else, and a club whose ESPN record
        // points at a friendly or a mis-mapped competition gets no league at all
        // rather than a link that would open the wrong one.
        const out = async (c) => {
          if (!c) return JSON.stringify({ items: [] });
          const lg = await bestLeagueFor(c.it.id, c.lg);
          return JSON.stringify({
            items: [{
              id: String(c.it.id),
              name: c.nm,
              slug: lg,
              logo: `${SELF}/api/crest365?team=${encodeURIComponent(c.nm)}`,
              comps: await compsFor(c.it.id, lg),
            }],
          });
        };
        // One club is one entry, however many competitions it plays in: the
        // search answers with the club, and every competition it is in travels
        // with it so the club page can show them all inside.
        const compsFor = async (id, first) => {
          const all = await espnTeamLeagues(String(id));
          const comps = [];
          const add = (s) => {
            if (!usableLeague(s)) return;
            if (comps.some((x) => x.slug === s)) return;
            comps.push({ slug: s });
          };
          add(first);
          all.forEach(add);
          return comps;
        };
        const eg = egyptClub(q0);
        if (eg) {
          // The Egyptian league's own record answers the name, but ESPN holds
          // the same club under a different id (Al Ahly is 10207 there) and
          // that is where its continental fixtures live. Same club, so it is
          // merged into the one entry rather than listed again.
          const o = JSON.parse(eg);
          const it = o.items[0];

          try {
            // The club's own English spelling travels with the Egyptian
            // record, so ESPN can be asked even when the query was typed in
            // Latin ("ahly"): asking with the Arabic name finds nothing and
            // left the row without an espnId, which starves the club page of
            // every continental competition.
            const latin = ((EGYPT_CLUBS.find((c) => c[0] === it.id) || [])[2] || [])
              .find((x) => /[a-z]/i.test(x)) || '';
            const en = aliasLookup(q0) || aliasLookup(latin) || latin || it.name;
            const c = await espnBest(en);
            if (c) {
              it.espnId = String(c.it.id);
              // 365 answers a crest for the name it uses in English, not the
              // Arabic one (team=الأهلي is a 404, team=Al Ahly is the crest),
              // so the logo is asked for with the name ESPN gives.
              it.logo = `${SELF}/api/crest365?team=${encodeURIComponent(en || c.nm)}`;
              const comps = await compsFor(c.it.id, '');
              it.comps = [{ slug: 'egy.1' }, ...comps];
            }
          } catch (_) { /* the club still opens on the league */ }
          if (!it.comps || !it.comps.length) it.comps = [{ slug: 'egy.1' }];
          return JSON.stringify(o);
        }
        if (!/[\u0600-\u06FF]/.test(q0)) return await out(await espnBest(q0));
        // Arabic query: local alias list (+ fuzzy) first, then Arabic Wikipedia as a fallback
        const aliasEn = aliasLookup(q0);
        if (aliasEn) {
          const c = await espnBest(aliasEn);
          if (c) return await out(c);
        }
        // Arabic query: Arabic Wikipedia search -> English title (follows redirects) -> ESPN
        let w;
        try { w = await wikiJson(
          `https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q0)}&srlimit=4&format=json`
        ); } catch (_) { return out(null); }
        for (const hit of (w.query && w.query.search) || []) {
          const l = await wikiJson(
            `https://ar.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(hit.title)}&redirects=1&prop=langlinks&lllang=en&lllimit=1&format=json`
          );
          const pg = Object.values((l.query && l.query.pages) || {})[0];
          const en = pg && pg.langlinks && pg.langlinks[0] && pg.langlinks[0]['*'];
          if (!en) continue;
          const q = en.replace(/\s*\(.*?\)\s*/g, ' ').replace(/\b(F\.?C\.?|A\.?F\.?C\.?|S\.?C\.?|C\.?F\.?)\b/gi, ' ').replace(/\s+/g, ' ').trim();
          const c = await espnBest(q);
          if (c) {
            const a = norm(q), bt = norm(c.nm);
            if (a.some((t) => bt.includes(t))) return await out(c);
          }
        }
        return await out(null);
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(data);
    }
    if (p === '/api/club') {
      // One club across competitions: profile + this season's matches in
      // every requested competition where the club has matches.
      const idRaw = (u.searchParams.get('id') || '').trim();
      const nameQ = (u.searchParams.get('name') || '').trim().slice(0, 60);
      let slugs = (u.searchParams.get('slugs') || '')
        .split(',').filter((x) => /^[a-z]{2,5}\.[0-9a-z_.]+$/.test(x) && x.length <= 30).slice(0, 45);
      // Resolve first, fetch second: an id we do not recognise is refused, and
      // an id that belongs to another club is never answered with its data.
      let kora = koraByAnyId(idRaw);
      let espnId = /^\d+$/.test(idRaw) && !kora ? idRaw : '';
      if (!kora && espnId) kora = await koraForEspnId(espnId, slugs);
      if (!kora && !espnId) return sendJson(res, 400, { error: 'bad club' });
      // The id can come from another provider's id space. It is trusted only
      // when ESPN answers with the club the app named; otherwise it is
      // translated by exact name, and refused when there is no exact match.
      // Answering with the nearest club would be worse than an empty page.
      if (!kora && espnId && nameQ) {
        const want = latinNameFor(nameQ);
        if (want) {
          const got = await espnTeamName(espnId, slugs[0]);
          if (latinKey(got) !== latinKey(want)) {
            const mapped = await espnIdByNameStrict(nameQ);
            if (!mapped) {
              return sendJson(res, 200, {
                team: null, nameAr: '', egypt: false, espnId: '',
                competitions: [], unavailable: true,
              });
            }
            espnId = mapped;
          }
        }
      }
      if (kora) {
        espnId = espnId || (await espnIdForKora(kora[0]));
        if (!slugs.length && espnId) {
          const all = await espnTeamLeagues(espnId).catch(() => []);
          slugs = ['egy.1', ...all.filter(usableLeague)].slice(0, 45);
        }
        if (!slugs.length) slugs = ['egy.1'];
      }
      const id = espnId;
      const canonicalId = kora ? `kp${kora[0]}` : idRaw;
      const data = await cached(`club:${canonicalId}:${slugs.join(',')}`, 5 * 60 * 1000, async () => {
        const base = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer';
        const get = async (url) => {
          const r = await fetch(url, { headers: { 'User-Agent': 'ms10-live-server/1.4' } });
          if (!r.ok) return null;
          return r.json().catch(() => null);
        };
        const comps = [];
        let profile = null;
        const mkEvent = (e) => {
          const c = (e.competitions || [])[0];
          if (!c) return null;
          const st = (c.status || e.status || {}).type || {};
          const side = (ha) => {
            const t = (c.competitors || []).find((x) => x.homeAway === ha);
            if (!t) return null;
            const sc = t.score;
            return {
              id: String((t.team || {}).id || ''),
              name: (t.team || {}).displayName || '',
              logo: (t.team || {}).logo || (((t.team || {}).logos || [])[0] || {}).href || '',
              score: sc && typeof sc === 'object' ? String(sc.displayValue ?? '') : String(sc ?? ''),
            };
          };
          const h = side('home'), a = side('away');
          if (!h || !a) return null;
          return {
            id: String(e.id), date: e.date, state: st.state || 'pre',
            detail: st.shortDetail || '', home: h, away: a,
            venue: ((c.venue || {}).fullName) || '',
          };
        };
        // ESPN's team schedule only carries played matches, so the fixtures
        // still to come are read from the league scoreboard for the current
        // and the next two months (one request per month, per competition).
        // One season, not a career. ESPN answers a competition that is not
        // being played now with its last edition - Al Ahly's Club World Cup
        // matches come back from June 2025 - so a competition only counts when
        // the season it answers with is the one running now. The boundary is
        // July, which is the start of a European season and still inside every
        // calendar-year league.
        const nowD = new Date();
        const curSeason = nowD.getMonth() >= 6 ? nowD.getFullYear() : nowD.getFullYear() - 1;
        const months = [0, 1, 2].map((k) => {
          const d = new Date(nowD.getFullYear(), nowD.getMonth() + k, 1);
          return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
        });
        const queue = id ? [...slugs] : [];
        const workers = Array.from({ length: 8 }, async () => {
          while (queue.length) {
            const sl = queue.shift();
            const first = sl === slugs[0];
            const j = await get(`${base}/${sl}/teams/${id}/schedule`);
            const sched = j && Array.isArray(j.events) ? j.events : [];
            const schedSeason = Number((j && j.season && j.season.year) || 0);
            if (schedSeason && schedSeason < curSeason) continue;
            if (!sched.length && !first) continue;
            if (!profile && j && j.team) {
              profile = {
                id,
                name: j.team.displayName || '',
                logo: j.team.logo || `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`,
                color: j.team.color || '',
                location: j.team.location || '',
                standingSummary: j.team.standingSummary || '',
              };
            }
            const events = [];
            const seen = new Set();
            for (const e of sched) {
              const evSeason = Number((e.season && e.season.year) || 0);
              if (evSeason && evSeason < curSeason) continue;
              const ev = mkEvent(e);
              if (!ev || seen.has(ev.id)) continue;
              seen.add(ev.id);
              events.push(ev);
            }
            for (const mo of months) {
              const sb = await get(`${base}/${sl}/scoreboard?dates=${mo}`);
              for (const e of ((sb && sb.events) || [])) {
                const c = (e.competitions || [])[0];
                if (!c) continue;
                if (!(c.competitors || []).some((x) => String((x.team || {}).id || '') === id)) continue;
                const st = (c.status || e.status || {}).type || {};
                if (st.state === 'post') continue;
                const ev = mkEvent(e);
                if (!ev || seen.has(ev.id)) continue;
                seen.add(ev.id);
                events.push(ev);
              }
            }
            // A competition the club is actually in is kept even when this
            // month has no match in it. Dropping it here is what made every
            // non-Egyptian club open with no competition: the name only came
            // from CAF_AR, which covers CAF and Egyptian slugs, so every other
            // competition was thrown away. The app names an unnamed slug from
            // its own league table, and says so on the page when the source
            // has no fixtures for it.
            const nm = CAF_AR[sl] || '';
            if (events.length || nm || first) comps.push({ slug: sl, name: nm, events });
          }
        });
        await Promise.all(workers);
        const order = new Map(slugs.map((x, i) => [x, i]));
        comps.sort((x, y) => order.get(x.slug) - order.get(y.slug));
        if (!profile && id && slugs.length) {
          const t = await get(`${base}/${slugs[0]}/teams/${id}`);
          if (t && t.team) profile = { id, name: t.team.displayName || '', logo: `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`, color: t.team.color || '', location: t.team.location || '', standingSummary: t.team.standingSummary || '' };
        }
        // Domestic competitions come from the feed that owns them, and they
        // are what the club page was missing: ESPN has no record of them for
        // an Egyptian club at all.
        if (kora) {
          const feed = await cached('egy:comps4', 45 * 60 * 1000, egyCompetitions);
          const kid = `kp${kora[0]}`;
          const dom = [];
          for (const c of (feed.competitions || [])) {
            const evs = (c.events || []).filter(
              (e) => (e.home && e.home.id === kid) || (e.away && e.away.id === kid));
            if (!evs.length) continue;
            dom.push({
              slug: `egy.c${c.cid}`,
              name: c.name || '',
              logo: c.logo || '',
              events: evs.map((e) => ({
                id: e.id, date: e.date, state: e.state || 'pre',
                detail: e.detail || '', home: e.home, away: e.away, venue: '',
              })),
            });
          }
          comps.unshift(...dom);
        }
        const crest = kora ? await egyCrestFor(kora[0]) : '';
        const team = kora
          ? {
              ...(profile || {}),
              id: String(kora[0]),
              espnId,
              name: kora[1],
              logo: crest || ((profile || {}).logo || ''),
            }
          : profile;
        return JSON.stringify({
          team,
          nameAr: kora ? kora[1] : '',
          egypt: !!kora,
          espnId,
          competitions: comps,
        });
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(data);
    }
    // ESPN proxy: browsers get CORS-blocked on some ESPN responses (cached
    // variants without Access-Control-Allow-Origin), so all app data flows
    // through here. Whitelisted paths and league slugs only.
    if (p.startsWith('/api/espn/')) {
      const kind = p.slice('/api/espn/'.length);
      const slug = u.searchParams.get('slug') || '';
      // Multi-sport: sport param (soccer default) + slug validated per sport.
      const sport = u.searchParams.get('sport') || 'soccer';
      const okSport = ['soccer', 'basketball', 'tennis'].includes(sport);
      const okSlug =
        (sport === 'soccer'
          ? /^[a-z]{2,5}\.[0-9a-z_.]+$/.test(slug)
          : /^[a-z0-9-]{2,30}$/.test(slug)) && slug.length <= 30;
      if (!okSport || !okSlug) {
        return sendJson(res, 400, { error: 'bad slug or sport' });
      }
      const espnSite = `https://site.web.api.espn.com/apis/site/v2/sports/${sport}/${slug}`;
      let target = null;
      // Live scores were being served up to 30s stale on top of the app's own
      // refresh. Live payloads now cache 3s; the slow-moving kinds below
      // override this with their own longer TTL.
      let ttl = 3 * 1000;
      if (kind === 'scoreboard') {
        const dates = u.searchParams.get('dates') || '';
        target = `${espnSite}/scoreboard?limit=200`;
        if (/^\d{8}$/.test(dates)) target += `&dates=${dates}`;
      } else if (kind === 'summary') {
        const event = u.searchParams.get('event') || '';
        if (!/^\d+$/.test(event)) return sendJson(res, 400, { error: 'bad event' });
        target = `${espnSite}/summary?event=${event}`;
      } else if (kind === 'teams') {
        target = `${espnSite}/teams`;
        ttl = 5 * 60 * 1000;
      } else if (kind === 'standings') {
        if (sport === 'basketball') {
          target = `https://site.web.api.espn.com/apis/v2/sports/basketball/${slug}/standings`;
        } else {
          target = `https://cdn.espn.com/core/soccer/standings?xhr=1&league=${slug}`;
        }
        ttl = 5 * 60 * 1000;
      } else if (kind === 'seasonStats') {
        // Season totals for both squads, keyed by athlete id. Reuses the same
        // roster+core-statistics pass as the top scorer, cached 12h per team.
        const teams = (u.searchParams.get('teams') || '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^[0-9]{1,12}$/.test(s))
          .slice(0, 4);
        if (!teams.length) return sendJson(res, 400, { error: 'bad teams' });
        const byId = {};
        await Promise.all(
          teams.map(async (t) => {
            const res = await cached(
              `season3:${sport}:${slug}:${t}`,
              12 * 60 * 60 * 1000,
              () => rosterStats(sport, slug, t)
            ).catch(() => null);
            for (const row of (res && res.rows) || []) {
              byId[row.id] = { goals: row.goals, assists: row.assists, apps: row.apps };
            }
          })
        );
        return sendJson(res, 200, { stats: byId });
      } else if (kind === 'playerPhotos') {
        // Football photos come from 365 only (see /api/s365/squad and
        // /api/photo365). Walid's rule is "exactly like 365", so no other
        // photo service is consulted here: a player 365 has no photo for gets
        // the app's neutral monogram, never someone else's face. Other sports
        // keep their own source.
        if (sport === 'soccer') return sendJson(res, 200, { photos: {} });
        // Batch player photos (lineup, H2H cards): one app call, server
        // fans out to TheSportsDB with a 24h per-player cache.
        const team = (u.searchParams.get('team') || '').slice(0, 80);
        const names = (u.searchParams.get('names') || '')
          .split('|')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 40);
        if (!names.length) {
          return sendJson(res, 400, { error: 'bad names' });
        }
        const photos = {};
        const queue = [...names];
        const workers = Array.from({ length: 6 }, async () => {
          while (queue.length) {
            const n = queue.shift();
            photos[n] = await tsdbPhoto(n, team);
          }
        });
        await Promise.all(workers);
        return sendJson(res, 200, { photos });
      } else if (kind === 'teamSchedule') {
        // A team's season matches within this competition (league vs cup,
        // whichever slug is passed). Cached 5 minutes like standings.
        const team = u.searchParams.get('team') || '';
        if (!/^\d+$/.test(team)) {
          return sendJson(res, 400, { error: 'bad team id' });
        }
        target = `${espnSite}/teams/${team}/schedule`;
        ttl = 5 * 60 * 1000;
      } else if (kind === 'scorers') {
        // Season top scorer per team: ESPN roster + per-athlete core
        // statistics, aggregated server-side and cached 12h per team.
        const home = u.searchParams.get('home') || '';
        const away = u.searchParams.get('away') || '';
        if (!/^\d+$/.test(home) || !/^\d+$/.test(away)) {
          return sendJson(res, 400, { error: 'bad team ids' });
        }
        const [h, a] = await Promise.all([
          cached(`scorer2:${sport}:${slug}:${home}`, 12 * 60 * 60 * 1000, () =>
            topScorer(sport, slug, home)
          ).catch(() => null),
          cached(`scorer2:${sport}:${slug}:${away}`, 12 * 60 * 60 * 1000, () =>
            topScorer(sport, slug, away)
          ).catch(() => null),
        ]);
        return sendJson(res, 200, { home: h, away: a });
      } else {
        return sendJson(res, 404, { error: 'unknown endpoint' });
      }
      const text = await cached(`espn:${target}`, ttl, async () => {
        const r = await fetch(target, {
          headers: { 'User-Agent': 'ms10-live-server/1.2' },
        });
        if (!r.ok) throw new Error(`espn HTTP ${r.status}`);
        // Crests come from 365, not ESPN's CDN.
        return rewriteCrestsInJson(await r.text());
      });
      if (kind === 'summary') {
        rememberSummaryFixture(text, u.searchParams.get('event') || '');
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(text);
    }
    if (p === '/api/live365') {
      // 365Scores live state for a fixture, resolved from the team names and
      // kickoff we already know. Read-only; ESPN stays the fallback.
      const home = u.searchParams.get('home') || '';
      const away = u.searchParams.get('away') || '';
      const start = u.searchParams.get('start') || '';
      if (!home || !away) {
        return sendJson(res, 400, { ok: false, error: 'bad fixture' });
      }
      try {
        const s365live = require('./s365live.js');
        const out = await s365live.stateFor(home, away, start);
        return sendJson(res, out.ok ? 200 : 404, out);
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String(e.message || e) });
      }
    }
    if (p === '/api/s365/squad') {
      const home = u.searchParams.get('home') || '';
      const away = u.searchParams.get('away') || '';
      // The app sends the two club names only. Take a date when one is offered
      // (query string, or the page URL that made the request) so older matches
      // resolve to the game actually on screen.
      let start = u.searchParams.get('start') || u.searchParams.get('date') || '';
      if (!start) {
        try {
          const ref = new URL(req.headers.referer || '');
          start = ref.searchParams.get('date') || ref.searchParams.get('start') || '';
        } catch (_) {}
      }
      const s365 = require('./s365.js');
      try {
        const out = await s365.squadFor(home, away, { start });
        return sendJson(res, 200, out);
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String(e.message || e) });
      }
    }
    if (p === '/api/scoreboard365') {
      const comp = parseInt(u.searchParams.get('comp') || '', 10);
      if (!LEAGUE365[comp]) return sendJson(res, 404, { error: 'unknown competition' });
      const raw = u.searchParams.get('date') || '';
      const want = raw.replace(/-/g, '');
      try {
        const games = await scoreboard365(SELF, comp);
        const events = want ? games.filter((g) => g.date.replace(/-/g, '') === want) : games;
        return sendJson(res, 200, { source: '365', leagueSlug: LEAGUE365[comp], competitionId: comp, events });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String(e.message || e) });
      }
    }
    if (p === '/api/standings365') {
      const comp = parseInt(u.searchParams.get('comp') || '', 10);
      try {
        const out = await standings365(SELF, comp);
        return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: 'unknown competition' });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: String(e.message || e) });
      }
    }
    if (p === '/api/caf/competitions' || p === '/api/caf/comp' || p === '/api/caf/squad' || p === '/api/crest365id') {
      // African competitions from 365, keyed on 365 ids end to end.
      const caf = require('./caf365.js');
      try {
        if (p === '/api/caf/competitions') {
          return sendJson(res, 200, await caf.list(SELF));
        }
        if (p === '/api/caf/comp') {
          const out = await caf.comp(SELF, parseInt(u.searchParams.get('id') || '', 10));
          return out ? sendJson(res, 200, out) : sendJson(res, 404, { error: 'unknown competition' });
        }
        if (p === '/api/caf/squad') {
          const out = await caf.squad(SELF, u.searchParams.get('competitor'));
          return out ? sendJson(res, 200, out) : sendJson(res, 400, { error: 'bad competitor' });
        }
        // Crest by 365 competitor id: their own image, or nothing at all.
        const s365 = require('./s365.js');
        const img = await s365.crest(u.searchParams.get('id'));
        if (!img) return sendJson(res, 404, { error: 'no crest' });
        res.writeHead(200, {
          'Content-Type': img.type,
          'Cache-Control': 'private, max-age=86400',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(img.buf);
      } catch (e) {
        return sendJson(res, 502, { error: String(e.message || e) });
      }
    }
    if (p === '/api/crest365') {
      // A club crest, exactly like 365: their own image when they have one for
      // the club, otherwise nothing at all, and the app draws its neutral
      // monogram. No second source is consulted - a wrong badge is worse than
      // no badge. (The old `u=` fallback parameter is accepted and ignored.)
      const team = (u.searchParams.get('team') || '').slice(0, 80);
      const dateHint = (u.searchParams.get('date') || '').slice(0, 30);
      let out = null;
      const s365 = require('./s365.js');
      for (const variant of crestVariants(team)) {
        try {
          out = await s365.crestForTeam(variant, dateHint);
        } catch (_) {
          out = null;
        }
        if (out) break;
      }
      // African clubs are in our own 365-backed index even when 365's global
      // search cannot find them by name.
      if (!out) {
        try {
          const caf = require('./caf365.js');
          const idx = await caf.clubIndex(SELF);
          const clean = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
          const want = clean(team);
          // Exact name first.
          let hit = idx.find((c) => clean(c.name) === want) || null;
          // Then the one case 365's short names allow without guessing: a
          // single distinctive word on their side ("Esperance ST", "Pyramids",
          // "Colombe") that appears as a whole word in our name and is unique
          // in the index. Two clubs sharing that word stay unresolved.
          if (!hit) {
            const words = want.split(' ').filter(Boolean);
            const cands = idx.filter((c) => {
              const theirs = clean(c.name).split(' ').filter((t) => t.length >= 5);
              return theirs.length === 1 && words.includes(theirs[0]);
            });
            const byWord = new Map();
            for (const c of cands) {
              const w = clean(c.name).split(' ').filter((t) => t.length >= 5)[0];
              byWord.set(w, (byWord.get(w) || 0) + 1);
            }
            hit = cands.find((c) => {
              const w = clean(c.name).split(' ').filter((t) => t.length >= 5)[0];
              return byWord.get(w) === 1;
            }) || null;
          }
          if (hit) out = await s365.crest(hit.id);
        } catch (_) { /* no index this time */ }
      }
      if (!out) return sendJson(res, 404, { error: 'no crest' });
      res.writeHead(200, {
        'Content-Type': out.type,
        'Cache-Control': 'private, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(out.buf);
    }
    if (p === '/api/photo365') {
      const s365 = require('./s365.js');
      try {
        const img = await s365.photo(u.searchParams.get('id'));
        if (!img) return sendJson(res, 404, { error: 'no photo' });
        res.writeHead(200, {
          'Content-Type': img.type,
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(img.buf);
      } catch (e) {
        return sendJson(res, 502, { error: String(e.message || e) });
      }
    }
    if (p.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'unknown endpoint' });
    }
    serveStatic(req, res, p);
  } catch (e) {
    sendJson(res, 502, { error: String(e && e.message ? e.message : e) });
  }
});

server.listen(PORT, () => {
  console.log(`ms10-live-server listening on :${PORT}`);
  // The notifier needs three things that live in this file: the roster
  // statistics the app's top-scorer card uses, the 365 squad lookup the app
  // uses for photos, and our own public base for the photo URL.
  require('./fcm').start({
    rosterStats,
    squadFor: (home, away) => require('./s365.js').squadFor(home, away),
    self: SELF,
  });
});

// Exposed for the offline probe that measures the goal card fields on real matches.
module.exports = { rosterStats };
