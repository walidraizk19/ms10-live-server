// MS10 Live server: Arabic football news proxy (Google News RSS) +
// Egyptian league data via API-Football free tier + app update manifest.
// No npm dependencies; plain Node http server.
// Env: APIFOOTBALL_KEY (required for Egypt endpoints),
//      EGYPT_LEAGUE_ID (default 233), EGYPT_SEASON (default 2026),
//      PORT (Render sets it), APP_VERSION_CODE, APP_VERSION_NAME, APP_NOTES.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const AF_KEY = process.env.APIFOOTBALL_KEY || '';
// RapidAPI route: same API-FOOTBALL v3 data through RapidAPI's infra, so
// requests no longer leave from Render's shared IP (the suspension cause).
const RAPID_KEY = process.env.RAPIDAPI_KEY || '';
const EGY_LEAGUE = process.env.EGYPT_LEAGUE_ID || '233';
const EGY_SEASON = process.env.EGYPT_SEASON || '2026';
const AF_BASE = RAPID_KEY
  ? 'https://api-football-v3.p.rapidapi.com'
  : 'https://v3.football.api-sports.io';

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

// ---------- quota guard for API-Football free tier (100 req/day) ----------
let quotaDay = new Date().toISOString().slice(0, 10);
let quotaUsed = 0;
function quotaNote() {
  const today = new Date().toISOString().slice(0, 10);
  if (quotaDay !== today) {
    quotaDay = today;
    quotaUsed = 0;
  }
  quotaUsed += 1;
  return quotaUsed;
}

async function afFetch(endpoint) {
  if (!AF_KEY && !RAPID_KEY) throw new Error('APIFOOTBALL_KEY not set');
  const headers = RAPID_KEY
    ? {
        'x-rapidapi-key': RAPID_KEY,
        'x-rapidapi-host': 'api-football-v3.p.rapidapi.com',
      }
    : { 'x-apisports-key': AF_KEY };
  const res = await fetch(`${AF_BASE}${endpoint}`, { headers });
  quotaNote();
  if (!res.ok) throw new Error(`api-football HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors && Object.keys(json.errors).length) {
    throw new Error('api-football error: ' + JSON.stringify(json.errors));
  }
  return json.response || [];
}

// ---------- normalize API-Football fixtures ----------
function mapState(short) {
  if (['NS', 'TBD', 'PST', 'CANC', 'ABD', 'AWD', 'WO'].includes(short)) return 'pre';
  if (['FT', 'AET', 'PEN'].includes(short)) return 'post';
  return 'in'; // 1H HT 2H ET BT P LIVE INT
}

function normFixture(f) {
  const st = f.fixture.status || {};
  const minute =
    st.short === 'HT' ? 'استراحة' : st.elapsed ? `${st.elapsed}'` : '';
  return {
    id: f.fixture.id,
    date: f.fixture.date,
    home: f.teams.home.name,
    away: f.teams.away.name,
    homeLogo: f.teams.home.logo,
    awayLogo: f.teams.away.logo,
    homeScore: f.goals.home == null ? '' : String(f.goals.home),
    awayScore: f.goals.away == null ? '' : String(f.goals.away),
    state: mapState(st.short || 'NS'),
    minute,
    detail: st.long || '',
  };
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

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const p = u.pathname;
  try {
    if (p === '/health') {
      return sendJson(res, 200, {
        ok: true,
        quotaUsedToday: quotaUsed,
        keyConfigured: !!(AF_KEY || RAPID_KEY),
        viaRapidApi: !!RAPID_KEY,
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
      const data = await cached('egy:live', 3 * 60 * 1000, async () => {
        const r = await afFetch(`/fixtures?league=${EGY_LEAGUE}&live=all`);
        return { matches: r.map(normFixture) };
      });
      return sendJson(res, 200, data);
    }
    // ESPN proxy: browsers get CORS-blocked on some ESPN responses (cached
    // variants without Access-Control-Allow-Origin), so all app data flows
    // through here. Whitelisted paths and league slugs only.
    if (p.startsWith('/api/espn/')) {
      const kind = p.slice('/api/espn/'.length);
      const slug = u.searchParams.get('slug') || '';
      const okSlug = /^[a-z]{2,5}\.[0-9a-z]+$/.test(slug) && slug.length <= 20;
      if (!okSlug) return sendJson(res, 400, { error: 'bad slug' });
      const espnSite = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${slug}`;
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
        target = `https://cdn.espn.com/core/soccer/standings?xhr=1&league=${slug}`;
        ttl = 5 * 60 * 1000;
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
