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

// ---------- tiny cache ----------
const cache = new Map(); // key -> {t, ttl, data}
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < hit.ttl) return hit.data;
  const data = await fn();
  cache.set(key, { t: Date.now(), ttl: ttlMs, data });
  return data;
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
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
      'Cache-Control': fp.endsWith('index.html') ? 'no-cache' : 'public, max-age=86400',
    });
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

async function topScorer(sport, slug, teamId) {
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
  valid.sort(
    (x, y) => y.goals - x.goals || y.assists - x.assists || y.apps - x.apps
  );
  const best = valid[0];
  // Headshot CDN path differs per league (soccer / nba / wnba / ...).
  const photoSport = sport === 'soccer' ? 'soccer' : slug;
  best.photo = `https://a.espncdn.com/i/headshots/${photoSport}/players/full/${best.id}.png`;
  if (sport === 'soccer') {
    // ESPN soccer headshots are mostly 404; prefer a TheSportsDB cutout.
    const teamName = (roster.team && roster.team.displayName) || '';
    const tsdb = await tsdbPhoto(best.name, teamName);
    if (tsdb) best.photo = tsdb;
  }
  return best;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const p = u.pathname;
  try {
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
      ];
      if (targetUrl.protocol !== 'https:' || !okHosts.includes(targetUrl.host)) {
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
            if (buf.length > 3 * 1024 * 1024) throw new Error('too big');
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
          'Cache-Control': 'public, max-age=86400',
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
          ? /^[a-z]{2,5}\.[0-9a-z]+$/.test(slug)
          : /^[a-z0-9-]{2,30}$/.test(slug)) && slug.length <= 30;
      if (!okSport || !okSlug) {
        return sendJson(res, 400, { error: 'bad slug or sport' });
      }
      const espnSite = `https://site.web.api.espn.com/apis/site/v2/sports/${sport}/${slug}`;
      let target = null;
      let ttl = 30 * 1000;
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
      } else if (kind === 'playerPhotos') {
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
        return r.text();
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(text);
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
  require('./fcm').start();
});
