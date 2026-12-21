'use strict';

/**
 * pinnacle-snapshot-store.js — Pinnacle pre-match prices (moneyline / spread / total, every
 * period) for the sports auge.bet also offers, stored as a change log next to betby_odds:
 * the sharp reference (and closing line) for the auge market research.
 *
 * Requests per run: one bulk markets call per sport, one matchups list per sport except
 * soccer (its list is ~30MB of specials), where metadata is fetched once per new matchup.
 * Soccer markets use primaryOnly=true (main lines, ~7.6MB vs ~20MB with alternates).
 * Plain fetch, not lib/pinnacle _get: its response cache would keep multi-MB bodies in heap.
 */

const { API_BASE, HEADERS, americanToDecimal } = require('./pinnacle');

const SOCCER = 29;
const SPORTS = {
  4: 'basket', 6: 'boxing', 8: 'cricket', 10: 'darts', 12: 'esports', 15: 'american_football',
  18: 'handball', 19: 'hockey', 22: 'mma', 27: 'rugby', 29: 'football', 33: 'tennis', 34: 'volleyball',
};
const TYPES = new Set(['moneyline', 'spread', 'total']);
const MAX_NEW_SOCCER_PER_RUN = 300; // first run sees ~850 soccer matchups; the rest come next runs
const HTTP_TIMEOUT_MS = 60000;

async function defaultFetchJson(path) {
  const r = await fetch(API_BASE + path, { headers: HEADERS, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`pinnacle HTTP ${r.status} ${path}`);
  return r.json();
}

// db → { known: Set(matchupId), last: Map(key → odd), live: Map(matchupId → Map(key → line spec)) }
const _stateByDb = new WeakMap();

function _state(db, nowIso) {
  let s = _stateByDb.get(db);
  if (s) return s;
  // skipped: soccer matchups whose metadata was rejected; not re-fetched on later runs.
  s = { known: new Set(), skipped: new Set(), last: new Map(), live: new Map() };
  for (const r of db.prepare('SELECT matchup_id FROM pinnacle_events WHERE start_at > ?').all(nowIso)) {
    s.known.add(r.matchup_id);
  }
  const rows = db.prepare(`
    SELECT matchup_id, period, type, line, side, odd FROM pinnacle_odds
    WHERE rowid IN (SELECT MAX(rowid) FROM pinnacle_odds
      WHERE matchup_id IN (SELECT matchup_id FROM pinnacle_events WHERE start_at > ?)
      GROUP BY matchup_id, period, type, line, side)
  `).all(nowIso);
  for (const r of rows) {
    const k = keyOf(r.matchup_id, r.period, r.type, r.line, r.side);
    s.last.set(k, r.odd);
    if (r.odd != null) _liveOf(s, r.matchup_id).set(k, r);
  }
  _stateByDb.set(db, s);
  return s;
}

const _liveOf = (s, id) => s.live.get(id) || s.live.set(id, new Map()).get(id);

const keyOf = (id, period, type, line, side) => `${id}|${period}|${type}|${line == null ? '' : line}|${side}`;

// Pinnacle lists derivative markets as their own matchups: "Team (Corners)", "Team (Kills)".
const DERIVATIVE = /\(.+\)\s*$/;
// Soccer corners/bookings are kept for the research on how well Pinnacle prices them
// (scripts/football-corners-bias). Readers that pair events by name skip DERIVATIVE names.
const KEPT_SOCCER_DERIVATIVE = /\((Corners|Bookings)\)\s*$/;

function _upsertEvent(db, sportId, m, nowIso) {
  if (!m || m.type !== 'matchup' || !m.id) return false;
  const parts = m.participants || [];
  const derivative = parts.filter((p) => DERIVATIVE.test(String(p?.name || '')));
  if (derivative.length && !(Number(sportId) === SOCCER
    && derivative.every((p) => KEPT_SOCCER_DERIVATIVE.test(String(p?.name || ''))))) return false;
  const home = parts.find((p) => p.alignment === 'home') || parts[0];
  const away = parts.find((p) => p.alignment === 'away') || parts[1];
  db.prepare(`
    INSERT INTO pinnacle_events (matchup_id, sport_id, sport, league, home, away, start_at, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(matchup_id) DO UPDATE SET start_at = excluded.start_at, last_seen_at = excluded.last_seen_at
  `).run(m.id, sportId, SPORTS[sportId], m.league?.name || null, home?.name || null, away?.name || null,
    m.startTime || null, nowIso, nowIso);
  return true;
}

async function _collectSport(db, sportId, fetchJson, nowMs, st) {
  const nowIso = new Date(nowMs).toISOString();
  const soccer = Number(sportId) === SOCCER;
  const markets = await fetchJson(`/0.1/sports/${sportId}/markets/straight?primaryOnly=${soccer}`);
  const open = (Array.isArray(markets) ? markets : []).filter((mk) => TYPES.has(mk.type) && mk.status === 'open'
    && Date.parse(mk.cutoffAt) > nowMs);
  let newMatchups = 0;
  if (soccer) {
    const missing = [...new Set(open.map((mk) => mk.matchupId))]
      .filter((id) => !st.known.has(id) && !st.skipped.has(id))
      .slice(0, MAX_NEW_SOCCER_PER_RUN);
    for (const id of missing) {
      const meta = await fetchJson(`/0.1/matchups/${id}`);
      if (_upsertEvent(db, sportId, meta, nowIso)) {
        st.known.add(id);
        newMatchups++;
      } else if (meta) st.skipped.add(id);
    }
  } else {
    const list = await fetchJson(`/0.1/sports/${sportId}/matchups?brandId=0`);
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || m.type !== 'matchup' || !(Date.parse(m.startTime) > nowMs)) continue;
      if (!st.known.has(m.id)) newMatchups++;
      if (_upsertEvent(db, sportId, m, nowIso)) st.known.add(m.id);
    }
  }
  const ins = db.prepare(`INSERT INTO pinnacle_odds (matchup_id, period, type, line, side, odd, captured_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  let inserted = 0;
  db.transaction(() => {
    const seen = new Map(); // matchupId → Set(key) priced in this run
    for (const mk of open) {
      if (!st.known.has(mk.matchupId)) continue;
      const seenHere = seen.get(mk.matchupId) || seen.set(mk.matchupId, new Set()).get(mk.matchupId);
      for (const p of mk.prices || []) {
        const odd = americanToDecimal(p.price);
        if (!(odd > 1) || !p.designation) continue;
        const line = p.points == null ? null : Number(p.points);
        const k = keyOf(mk.matchupId, mk.period, mk.type, line, p.designation);
        seenHere.add(k);
        if (st.last.get(k) === odd) continue;
        ins.run(mk.matchupId, mk.period, mk.type, line, p.designation, odd, nowIso);
        st.last.set(k, odd);
        _liveOf(st, mk.matchupId).set(k, { period: mk.period, type: mk.type, line, side: p.designation });
        inserted++;
      }
    }
    // A change log never says a line left the board: an alternate line Pinnacle took down (soccer keeps only the
    // main line) would read as its last price forever. A NULL odd marks it gone, for every matchup still listed.
    for (const [id, seenHere] of seen) {
      const live = _liveOf(st, id);
      for (const [k, r] of live) {
        if (seenHere.has(k)) continue;
        ins.run(id, r.period, r.type, r.line, r.side, null, nowIso);
        st.last.set(k, null);
        live.delete(k);
        inserted++;
      }
    }
  })();
  return { newMatchups, inserted, listed: [...new Set(open.map((mk) => mk.matchupId))] };
}

async function collectPinnacleSnapshot(db, { fetchJson = defaultFetchJson, nowMs = Date.now() } = {}) {
  const st = _state(db, new Date(nowMs).toISOString());
  const out = { sports: 0, newMatchups: 0, inserted: 0, failed: [] };
  const listed = new Set();
  for (const sportId of Object.keys(SPORTS)) {
    try {
      const r = await _collectSport(db, sportId, fetchJson, nowMs, st);
      out.sports++;
      out.newMatchups += r.newMatchups;
      out.inserted += r.inserted;
      for (const id of r.listed) listed.add(id);
    } catch (e) {
      out.failed.push(`${SPORTS[sportId]}: ${e.message}`);
    }
  }
  // Started or delisted matchups: stop tracking their lines. Only on a full run, or a failed sport would lose its own.
  if (!out.failed.length) for (const id of st.live.keys()) if (!listed.has(id)) st.live.delete(id);
  return out;
}

// Events that started more than `days` ago keep only their closing price (last row captured
// at or before start) per line; the intermediate moves of a finished event are not read by
// the research scripts after the close is known. ISO timestamps compare as text.
function compactOldEvents(db, days, nowMs = Date.now()) {
  const cut = new Date(nowMs - days * 86400000).toISOString();
  return db.prepare(`
    DELETE FROM pinnacle_odds
    WHERE matchup_id IN (SELECT matchup_id FROM pinnacle_events WHERE start_at < @cut)
      AND rowid NOT IN (
        SELECT MAX(o.rowid) FROM pinnacle_odds o JOIN pinnacle_events e ON e.matchup_id = o.matchup_id
        WHERE e.start_at < @cut AND o.captured_at <= e.start_at
        GROUP BY o.matchup_id, o.period, o.type, o.line, o.side)
  `).run({ cut }).changes;
}

module.exports = { collectPinnacleSnapshot, compactOldEvents, SPORTS, DERIVATIVE };
