// Which match the app is looking at right now.
//
// The app asks /api/s365/squad with two team names and nothing else, so the
// server has no idea which of a club's many fixtures the page is showing. The
// match page always pulls ESPN's summary for the event it displays, and that
// summary carries the kickoff date. Remembering the last few summaries lets
// the squad lookup resolve the right 365 game - including matches that ended
// months ago, which 365's live feed no longer lists.
//
// Bounded ring: a handful of entries, a few minutes each. Nothing personal is
// stored, only the two club names and the kickoff.
const MAX = 12;
const TTL = 15 * 60 * 1000;
const _ring = [];

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function remember(home, away, start, event) {
  if (!home || !away || !start) return;
  const t = new Date(start).getTime();
  if (!Number.isFinite(t)) return;
  const entry = { home: String(home), away: String(away), start: new Date(t).toISOString(), event: event || null, at: Date.now() };
  // One entry per fixture: refresh instead of piling up duplicates.
  const key = norm(home) + '|' + norm(away);
  for (let i = _ring.length - 1; i >= 0; i--) {
    const e = _ring[i];
    if (norm(e.home) + '|' + norm(e.away) === key || norm(e.away) + '|' + norm(e.home) === key) _ring.splice(i, 1);
  }
  _ring.push(entry);
  while (_ring.length > MAX) _ring.shift();
}

function lookup(home, away) {
  const now = Date.now();
  for (let i = _ring.length - 1; i >= 0; i--) {
    const e = _ring[i];
    if (now - e.at > TTL) continue;
    const same = (norm(e.home) === norm(home) && norm(e.away) === norm(away)) ||
      (norm(e.home) === norm(away) && norm(e.away) === norm(home));
    if (same) return e.start;
  }
  return null;
}

/** Wait briefly for a summary for this fixture to land (they are requested in parallel). */
async function waitFor(home, away, ms) {
  const deadline = Date.now() + Math.max(0, ms || 0);
  for (;;) {
    const hit = lookup(home, away);
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 120));
  }
}

module.exports = { remember, lookup, waitFor };
