// African competitions from 365Scores. Everything here is keyed on 365's own
// ids, taken from the same payload as the fixture or standings row, so a
// crest or a squad can never belong to a different club: there is no name
// matching in this file. Read-only and additive.
const API = 'https://webws.365scores.com/web';
const UA = 'Mozilla/5.0 (compatible; MS10Live/1.0)';
const IMG_COMP = 'https://imagecache.365scores.com/image/upload/f_png,w_100/v1/Competitions/';

// The competitions we list, with their 365 ids. What each one carries was
// measured live; a competition 365 has nothing for answers an honest empty
// state instead of an invented page.
const COMPS = [
  { id: 624, nameAr: 'دوري أبطال إفريقيا', nameEn: 'CAF Champions League' },
  { id: 627, nameAr: 'كأس الكونفيدرالية الإفريقية', nameEn: 'CAF Confederation Cup' },
  { id: 588, nameAr: 'تصفيات كأس أمم إفريقيا', nameEn: 'Africa Cup of Nations Qualification' },
  { id: 6265, nameAr: 'بطولة الأمم الإفريقية (الشان)', nameEn: 'African Nations Championship' },
  { id: 5581, nameAr: 'السوبر الإفريقي', nameEn: 'CAF Super Cup' },
  { id: 7984, nameAr: 'الدوري الإفريقي لكرة القدم', nameEn: 'African Football League' },
];

const _cache = new Map();
async function cached(key, ttl, fn) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.v;
  const v = await fn();
  _cache.set(key, { at: Date.now(), ttl, v });
  return v;
}
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

function crestUrl(self, id) {
  return id ? `${self}/api/crest365id?id=${id}` : '';
}

function stateOf(g) {
  // 365 statusGroup: 2 scheduled, 3 in progress, 4 ended.
  if (g.statusGroup === 3) return 'in';
  if (g.statusGroup === 4) return 'post';
  return 'pre';
}

function side(self, c) {
  const sc = Number(c && c.score);
  return {
    id: c ? c.id : 0,
    name: (c && c.name) || '',
    crest: crestUrl(self, c && c.id),
    score: Number.isFinite(sc) && sc >= 0 ? sc : null,
  };
}

async function comp(self, id) {
  const meta = COMPS.find((c) => c.id === id);
  if (!meta) return null;
  return cached(`caf:comp:${id}`, 60 * 1000, async () => {
    const q = `appTypeId=5&langId=1&competitions=${id}&showOdds=false`;
    const [res, fix, st] = await Promise.all([
      getJson(`${API}/games/results/?${q}`).catch(() => ({ games: [] })),
      getJson(`${API}/games/fixtures/?${q}`).catch(() => ({ games: [] })),
      getJson(`${API}/standings/?appTypeId=5&langId=1&competitions=${id}&live=false&isPreview=true`)
        .catch(() => ({ standings: [] })),
    ]);
    const seen = new Set();
    const fixtures = [];
    for (const g of [...(fix.games || []), ...(res.games || [])]) {
      if (!g || seen.has(g.id)) continue;
      seen.add(g.id);
      fixtures.push({
        id: g.id,
        start: g.startTime,
        state: stateOf(g),
        status: g.statusText || '',
        minute: g.gameTimeDisplay || '',
        stage: g.stageName || '',
        group: g.groupNum || 0,
        home: side(self, g.homeCompetitor),
        away: side(self, g.awayCompetitor),
      });
    }
    fixtures.sort((a, b) => new Date(a.start) - new Date(b.start));

    const table = [];
    const s0 = (st.standings || [])[0];
    if (s0 && Array.isArray(s0.rows) && s0.rows.length) {
      const hasGroups = s0.rows.some((r) => r.groupNum);
      const rows = hasGroups ? s0.rows.filter((r) => r.groupNum) : s0.rows;
      const names = new Map((s0.groups || []).map((g) => [g.num, g.name]));
      const byGroup = new Map();
      for (const r of rows) {
        const k = r.groupNum || 0;
        if (!byGroup.has(k)) byGroup.set(k, []);
        byGroup.get(k).push({
          pos: r.position,
          id: r.competitor.id,
          name: r.competitor.name,
          crest: crestUrl(self, r.competitor.id),
          p: r.gamePlayed, w: r.gamesWon, d: r.gamesEven, l: r.gamesLost,
          gf: r.for, ga: r.against, pts: Math.round(Number(r.points) || 0),
        });
      }
      for (const [k, list] of [...byGroup.entries()].sort((a, b) => a[0] - b[0])) {
        list.sort((a, b) => a.pos - b.pos);
        table.push({ group: names.get(k) || '', rows: list });
      }
    }
    return {
      id,
      nameAr: meta.nameAr,
      nameEn: meta.nameEn,
      logo: `${self}/api/img?u=${encodeURIComponent(IMG_COMP + id)}`,
      stage: (s0 && s0.displayName) || '',
      fixtures,
      standings: table,
      source: '365',
    };
  });
}

async function list(self) {
  const out = [];
  for (const c of COMPS) {
    let has = { fixtures: 0, standings: false };
    try {
      const d = await comp(self, c.id);
      has = { fixtures: d.fixtures.length, standings: d.standings.length > 0 };
    } catch (_) {}
    out.push({
      id: c.id,
      nameAr: c.nameAr,
      nameEn: c.nameEn,
      logo: `${self}/api/img?u=${encodeURIComponent(IMG_COMP + c.id)}`,
      fixtures: has.fixtures,
      standings: has.standings,
    });
  }
  return { competitions: out, source: '365' };
}

const POS_AR = { Goalkeeper: 'حراس المرمى', Defender: 'المدافعون', Midfielder: 'لاعبو الوسط', Forward: 'المهاجمون', Other: 'لاعبون' };
const POS_BUCKET = {
  Goalkeeper: 'Goalkeeper', Defender: 'Defender', Midfielder: 'Midfielder', Forward: 'Forward',
  Attacker: 'Forward', Winger: 'Forward', Striker: 'Forward',
  'Centre-Back': 'Defender', 'Center-Back': 'Defender', 'Full-Back': 'Defender',
  'Left Back': 'Defender', 'Right Back': 'Defender',
  'Defensive Midfielder': 'Midfielder', 'Attacking Midfielder': 'Midfielder',
  'Central Midfielder': 'Midfielder',
};

/** A club's squad by 365 competitor id. Photos go through /api/photo365. */
async function squad(self, competitorId) {
  const id = String(competitorId || '').replace(/\D/g, '');
  if (!id) return null;
  return cached(`caf:squad:${id}`, 30 * 60 * 1000, async () => {
    const j = await getJson(`${API}/squads/?appTypeId=5&langId=1&competitors=${id}`);
    const ath = ((j.squads || [])[0] || {}).athletes || [];
    const players = ath.map((a) => ({
      id: String(a.id),
      name: a.name || '',
      jersey: a.jerseyNum == null ? '' : String(a.jerseyNum),
      pos: (a.position || {}).name || '',
      age: a.age || null,
      photo: `${self}/api/photo365?id=${a.id}`,
    }));
    const groups = [];
    for (const [en, ar] of Object.entries(POS_AR)) {
      const l = players
        .filter((p) => (POS_BUCKET[p.pos] || 'Other') === en)
        .sort((a, b) => (+a.jersey || 99) - (+b.jersey || 99));
      if (l.length) groups.push({ pos: en, title: ar, players: l });
    }
    return { competitorId: Number(id), groups, total: players.length, source: '365' };
  });
}

/** Every club 365 lists in the African competitions we carry, by name. This is
 * our own name -> 365 id map, so a crest lookup does not depend on 365's global
 * search, which does not know most of these clubs. */
async function clubIndex(self) {
  return cached('caf:index', 6 * 60 * 60 * 1000, async () => {
    const out = [];
    for (const meta of COMPS) {
      try {
        const c = await comp(self, meta.id);
        for (const group of (c && c.standings) || []) {
          for (const r of group.rows || []) {
            if (r.id && r.name) out.push({ id: r.id, name: r.name });
          }
        }
      } catch (_) { /* next competition */ }
    }
    return out;
  });
}

module.exports = { COMPS, comp, list, squad, clubIndex };
