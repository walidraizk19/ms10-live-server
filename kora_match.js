// Koraplus match page -> compact JSON for the app's match detail screen.
// Pure HTML parsing, no network. Sections with no data are returned empty
// so the app can hide them.
const ENT = { '&#39;': "'", '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#160;': ' ' };
const dec = (s) => String(s || '').replace(/&#39;|&quot;|&amp;|&lt;|&gt;|&#160;/g, (m) => ENT[m]).replace(/\s+/g, ' ').trim();
const strip = (s) => dec(String(s || '').replace(/<[^>]+>/g, ' '));
const clean = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, '');
const abs = (u) => (!u ? '' : u.startsWith('http') ? u : 'https://koraplus.com' + (u.startsWith('/') ? '' : '/') + u);

function posOf(label) {
  if (/حارس/.test(label)) return 'G';
  if (/مدافع/.test(label)) return 'D';
  if (/وسط هجومي/.test(label)) return 'AM';
  if (/وسط/.test(label)) return 'M';
  if (/مهاجم|جناح/.test(label)) return 'F';
  return '';
}

function parseLineupList(block, teamId) {
  const out = [];
  for (const r of block.split('class="player-row').slice(1)) {
    const pid = (/data-player-id="(\d+)"/.exec(r) || [])[1] || '';
    const name = dec((/data-player-name="([^"]*)"/.exec(r) || [])[1] || strip((/<span class="player-name">([\s\S]*?)<\/span>\s*(?:<span|<\/span)/.exec(r) || [])[1]));
    const number = (/class="player-number">\s*([^<]*?)\s*</.exec(r) || [])[1] || '';
    const badge = strip((/captain-badge">([^<]*)</.exec(r) || [])[1]);
    const photo = (/<img src="([^"]+)"/.exec(r) || [])[1] || '';
    if (name) out.push({ id: pid, name, number: dec(number), role: badge, photo: abs(photo) });
  }
  return out;
}

function parseMatch(html0) {
  const h = clean(html0);
  const out = { events: [], stats: [], homeLineup: [], awayLineup: [], homeFormation: '', awayFormation: '', venue: '', h2hSummary: '', h2hGames: [], status: '', home: {}, away: {} };

  // header: teams + status
  const card = h.slice(h.indexOf('class="match-card"'), h.indexOf('class="match-extra-meta"') > 0 ? h.indexOf('class="match-extra-meta"') : undefined);
  const teams = [...card.matchAll(/<a href="\/team\/(\d+)\/[^"]*">\s*<img src="([^"]+)"[^>]*>\s*<p class="name">([^<]+)</g)];
  if (teams.length >= 2) {
    out.home = { id: teams[0][1], logo: teams[0][2], name: dec(teams[0][3]) };
    out.away = { id: teams[1][1], logo: teams[1][2], name: dec(teams[1][3]) };
  }
  out.status = strip((/status-badge[^>]*>([^<]*)</.exec(card) || [])[1]);

  const venue = /class="match-venue"><span>[^<]*<\/span>([^<]*)</.exec(h);
  if (venue) {
    // "ستاد القاهرة الدولي - al-Qāhirah (Cairo) - Egypt": keep the Arabic stadium name only
    out.venue = dec(venue[1]).split(' - ')[0].trim();
  }

  // events (timeline rows; side is decided by the team id, not by left/right)
  const tl = h.split('class="event-row').slice(1);
  for (const r0 of tl) {
    const r = r0.split('class="timeline-period-marker')[0].split('class="timeline-legend')[0];
    const teamId = (/data-team-id="(\d+)"/.exec(r) || [])[1];
    const side = teamId && teamId === out.away.id ? 'away' : teamId && teamId === out.home.id ? 'home' : '';
    if (!side) continue;
    const minute = dec((/class="minute">([^<]*)</.exec(r) || [])[1]);
    let type = '', player = '', player2 = '', score = '';
    if (r.includes('sub-players')) {
      type = 'sub';
      player = strip((/class="in"[^>]*>([^<]*)</.exec(r) || [])[1]);
      player2 = strip((/class="out"[^>]*>([^<]*)</.exec(r) || [])[1]);
    } else {
      player = strip((/class="player-name"[^>]*>([^<]*)</.exec(r) || [])[1]);
      if (r.includes('event-score-wrapper')) {
        type = 'goal';
        if (r.includes('goal-icon--own')) type = 'owngoal';
        else if (/PenaltyIcon/.test(r)) type = 'penalty';
        player2 = strip((/class="assist-name"[^>]*>([^<]*)</.exec(r) || [])[1]);
        const ns = [...r.matchAll(/event-running-score__n">(\d+)</g)].map((x) => x[1]);
        if (ns.length === 2) score = ns[0] + ' - ' + ns[1];
      } else if (/PenaltyMissed|PenaltySave/.test(r)) type = 'penmiss';
      else if (/red-card/.test(r)) type = 'red';
      else if (/yellow-card/.test(r)) type = 'yellow';
      else if (/varIcon/.test(r)) type = 'var';
    }
    if (!type || !player) continue;
    out.events.push({ type, minute, player, player2, side, score });
  }
  const mnum = (m) => { const x = /(\d+)(?:\+(\d+))?/.exec(m || ''); return x ? +x[1] + (x[2] ? +x[2] / 100 : 0) : 0; };
  out.events.sort((a, b) => mnum(a.minute) - mnum(b.minute));

  // stats (the overview block plus passes), home = left value
  const wanted = /^الاستحواذ على|الكرات على المرمى|^التسديدات$|كروت|ضربات ركنية|تصديات الحارس|تسلل|التمريرات الصحيحة|الأخطاء|الاخطاء/;
  const seen = new Set();
  for (const m of h.matchAll(/class="stat-row[^"]*"[^>]*>[\s\S]*?stat-row__val--left">([^<]*)<[\s\S]*?stat-row__label">([^<]*)<[\s\S]*?stat-row__val--right">([^<]*)</g)) {
    const label = dec(m[2]);
    if (!wanted.test(label) || seen.has(label)) continue;
    seen.add(label);
    out.stats.push({ label, home: dec(m[1]), away: dec(m[3]) });
  }

  // lineups: lists are [home starters, away starters, home subs, away subs]
  const forms = [...h.matchAll(/class="formation">[^<(]*\(([\d-]+)\)/g)].map((x) => x[1]);
  out.homeFormation = forms[0] || '';
  out.awayFormation = forms[1] || '';
  const lists = h.split('class="player-list"').slice(1).map((s) => s.split('<h3 class="card-title')[0]);
  if (lists.length >= 2) {
    const mk = (blk, starter) => {
      const rows = blk.split('class="player-row').slice(1);
      return rows.map((r) => ({ r, starter }));
    };
    const parse = (blk, starter) => parseLineupList(blk, '').map((p) => ({ ...p, starter }));
    const hs = parse(lists[0], true), as = parse(lists[1], true);
    // pitch coordinates (per team), used to order players left to right
    const pitch = {};
    for (const m of h.matchAll(/class="playerCirNum[^"]*"\s+style="[^"]*--px:([\d.]+)%;--py:([\d.]+)%[^"]*"[^>]*data-player-id="(\d+)"/g)) pitch[m[3]] = { px: +m[1], py: +m[2] };
    const place = (arr) => {
      const gk = arr.find((p) => p.role && /حارس/.test(p.role));
      const gpx = gk && pitch[gk.id] ? pitch[gk.id].px : 50;
      // facing left (GK on the right side of Koraplus's pitch) => right hand is up (small py)
      const rightIsSmall = gpx > 50;
      const groups = { G: [], D: [], M: [], AM: [], F: [] };
      for (const p of arr) { const k = posOf(p.role); if (groups[k]) groups[k].push(p); }
      const slots = { 1: [2], 2: [1, 3], 3: [1, 2, 3], 4: [0, 1, 3, 4], 5: [0, 1, 2, 3, 4] };
      const label = { D: ['LB', 'D-L', 'D', 'D-R', 'RB'], M: ['LM', 'M-L', 'M', 'M-R', 'RM'], AM: ['AM', 'AM-L', 'AM', 'AM-R', 'AM'], F: ['LW', 'F-L', 'F', 'F-R', 'RW'] };
      for (const k of Object.keys(groups)) {
        const g = groups[k];
        if (k === 'G') { g.forEach((p) => { p.position = 'G'; }); continue; }
        g.sort((a, b) => ((pitch[a.id] || {}).py || 50) - ((pitch[b.id] || {}).py || 50));
        if (rightIsSmall) g.reverse(); // left -> right on screen
        const sl = slots[Math.min(g.length, 5)] || [2];
        g.forEach((p, i) => { p.position = (label[k] || ['', '', '', '', ''])[sl[Math.min(i, sl.length - 1)]] || k; });
      }
      arr.forEach((p) => { if (!p.position) p.position = ''; });
    };
    place(hs); place(as);
    const subs = (blk) => parse(blk, false).map((p) => ({ ...p, position: '' }));
    out.homeLineup = hs.concat(lists[2] ? subs(lists[2]) : []);
    out.awayLineup = as.concat(lists[3] ? subs(lists[3]) : []);
  }

  // head to head
  const sv = [...h.matchAll(/match-h2h-summary__value[^"]*">(\d+)</g)].map((x) => +x[1]);
  if (sv.length === 3 && out.home.name) {
    const [hw, dr, aw] = sv;
    out.h2hSummary = `إجمالي كل المواجهات: ${out.home.name} ${hw} فوز، ${dr} تعادل، ${out.away.name} ${aw} فوز`;
  }
  for (const m of h.matchAll(/<a class="match-h2h-card" href="\/matchdetails\/(\d+)\/[^"]*">([\s\S]*?)<\/a>/g)) {
    const b = m[2];
    const league = dec((/match-h2h-card__league"[^>]*>([^<]*)</.exec(b) || [])[1]);
    const date = (/match-h2h-card__date">(\d+)\/(\d+)\/(\d+)</.exec(b) || []);
    const tn = [...b.matchAll(/match-h2h-card__team[^"]*">[\s\S]*?<span>([^<]*)<\/span>/g)].map((x) => dec(x[1]));
    const sc = [...b.matchAll(/match-h2h-card__num[^"]*">(\d+)</g)].map((x) => x[1]);
    if (tn.length === 2 && sc.length === 2 && date.length === 4) {
      out.h2hGames.push({ id: 'kp' + m[1], date: `${date[3]}-${date[2]}-${date[1]}`, home: tn[0], away: tn[1], homeScore: sc[0], awayScore: sc[1], league });
    }
  }
  out.h2hGames = out.h2hGames.slice(0, 10);
  return out;
}
module.exports = { parseMatch };
