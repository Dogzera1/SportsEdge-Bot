'use strict';

/**
 * pinnacle-snapshot-store.js — Pinnacle pre-match prices (moneyline / spread / total, every
 * period) for the sports auge.bet also offers, stored as a change log next to betby_odds:
 * the sharp reference (and closing line) for the auge market research.
 *
 * Requests per run: one bulk markets call per sport, one matchups list per sport except
 * soccer (its list is ~30MB of specials), where metadata is fetched once per new matchup.
 * Soccer markets use primaryOnly=true (main lines, ~7.6MB vs ~20MB with alternates).
 * max_stake is Pinnacle's limit when the odd was logged; a limit change alone adds no row.
 * NBA player props come in the same two basketball calls and are stored as sport 'nba_props' (home = player,
 * away = stat, parent_id = the game), so nothing that looks up a game by sport or team names sees them.
 * Plain fetch, not lib/pinnacle _get: its response cache would keep multi-MB bodies in heap.
 */

const { deleteFound } = require('./batched-delete');
const { API_BASE, HEADERS, americanToDecimal } = require('./pinnacle');

const _asOf = new WeakMap(); // parsed response → when Pinnacle's CDN stored it (ms); see lib/pinnacle pricedAtMs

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
  if (!r.ok) throw Object.assign(new Error(`pinnacle HTTP ${r.status} ${path}`), { status: r.status });
  const data = await r.json();
  const ageS = parseInt(r.headers.get('age'), 10);
  if (data && typeof data === 'object') _asOf.set(data, Date.now() - (ageS > 0 ? ageS * 1000 : 0));
  return data;
}

// db → { known: Map(matchupId → start ms), last: Map(matchupId → Map(key → odd)), live: Map(matchupId → Map(key →
//        line spec)) }. A started matchup leaves all three, or they grow for the process's life.
const _stateByDb = new WeakMap();

function _state(db, nowIso) {
  let s = _stateByDb.get(db);
  if (s) return s;
  // skipped: soccer matchups whose metadata was rejected; not re-fetched on later runs.
  s = { known: new Map(), skipped: new Set(), last: new Map(), live: new Map() };
  for (const r of db.prepare('SELECT matchup_id, start_at FROM pinnacle_events WHERE start_at > ?').all(nowIso)) {
    s.known.set(r.matchup_id, Date.parse(r.start_at));
  }
  const rows = db.prepare(`
    SELECT matchup_id, period, type, line, side, odd FROM pinnacle_odds
    WHERE rowid IN (SELECT MAX(rowid) FROM pinnacle_odds
      WHERE matchup_id IN (SELECT matchup_id FROM pinnacle_events WHERE start_at > ?)
      GROUP BY matchup_id, period, type, line, side)
  `).all(nowIso);
  for (const r of rows) {
    const k = keyOf(r.matchup_id, r.period, r.type, r.line, r.side);
    _mapOf(s.last, r.matchup_id).set(k, r.odd);
    if (r.odd != null) _mapOf(s.live, r.matchup_id).set(k, r);
  }
  _stateByDb.set(db, s);
  return s;
}

const _mapOf = (byId, id) => byId.get(id) || byId.set(id, new Map()).get(id);

const keyOf = (id, period, type, line, side) => `${id}|${period}|${type}|${line == null ? '' : line}|${side}`;

// Pinnacle lists derivative markets as their own matchups: "Team (Corners)", "Team (Kills)".
const DERIVATIVE = /\(.+\)\s*$/;
// Soccer corners/bookings are kept for the research on how well Pinnacle prices them
// (scripts/football-corners-bias). Readers that pair events by name skip DERIVATIVE names.
const KEPT_SOCCER_DERIVATIVE = /\((Corners|Bookings)\)\s*$/;

// Tennis game handicaps and totals only exist in "Player (Games)", a child of the match (whose own lines are sets).
// Tennis market tips take their closing price there (lib/fair-close).
const TENNIS = 33;
const KEPT_DERIVATIVE = { [SOCCER]: KEPT_SOCCER_DERIVATIVE, [TENNIS]: /\(Games\)\s*$/ };

const PROP_SPORT = 'nba_props';
const isPlayerProp = (m) => m?.type === 'special' && m.special?.category === 'Player Props' && m.league?.name === 'NBA'
  && !!m.parentId;

/** Stores one player prop; its Over/Under prices come by participant id, so `sides` learns which is which. */
function _upsertProp(db, m, nowIso, sides) {
  const stat = String(m.units || '');
  const player = String(m.special.description || '').replace(` Total ${stat}`, '').trim();
  if (!stat || !player) return false;
  for (const p of m.participants || []) {
    if (p.name === 'Over' || p.name === 'Under') sides.set(p.id, p.name.toLowerCase());
  }
  db.prepare(`
    INSERT INTO pinnacle_events (matchup_id, sport_id, sport, league, home, away, start_at, first_seen_at, last_seen_at,
      parent_id) VALUES (?, 4, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(matchup_id) DO UPDATE SET start_at = excluded.start_at, last_seen_at = excluded.last_seen_at
  `).run(m.id, PROP_SPORT, m.league.name, player, stat, m.startTime, nowIso, nowIso, m.parentId);
  return true;
}

function _upsertEvent(db, sportId, m, nowIso) {
  if (!m || m.type !== 'matchup' || !m.id) return false;
  const parts = m.participants || [];
  const derivative = parts.filter((p) => DERIVATIVE.test(String(p?.name || '')));
  const kept = KEPT_DERIVATIVE[sportId];
  if (derivative.length && !(kept && derivative.every((p) => kept.test(String(p?.name || ''))))) return false;
  const parentId = derivative.length && Number(sportId) === TENNIS ? m.parentId ?? null : null;
  const home = parts.find((p) => p.alignment === 'home') || parts[0];
  const away = parts.find((p) => p.alignment === 'away') || parts[1];
  db.prepare(`
    INSERT INTO pinnacle_events (matchup_id, sport_id, sport, league, home, away, start_at, first_seen_at, last_seen_at,
      parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(matchup_id) DO UPDATE SET start_at = excluded.start_at, last_seen_at = excluded.last_seen_at
  `).run(m.id, sportId, SPORTS[sportId], m.league?.name || null, home?.name || null, away?.name || null,
    m.startTime || null, nowIso, nowIso, parentId);
  return true;
}

async function _collectSport(db, sportId, fetchJson, nowMs, st) {
  const nowIso = new Date(nowMs).toISOString();
  const soccer = Number(sportId) === SOCCER;
  const markets = await fetchJson(`/0.1/sports/${sportId}/markets/straight?primaryOnly=${soccer}`);
  const pricedIso = new Date(Math.min(nowMs, _asOf.get(markets) ?? nowMs)).toISOString();
  // Specials carry no status: let them in for the player props (only matchups stored below are priced). Not in soccer,
  // where every unknown matchup costs a metadata request.
  const open = (Array.isArray(markets) ? markets : []).filter((mk) => TYPES.has(mk.type)
    && (mk.status === 'open' || (!soccer && mk.status === undefined)) && Date.parse(mk.cutoffAt) > nowMs);
  const sides = new Map(); // participant id → 'over' | 'under' (player props)
  let newMatchups = 0;
  if (soccer) {
    const missing = [...new Set(open.map((mk) => mk.matchupId))]
      .filter((id) => !st.known.has(id) && !st.skipped.has(id))
      .slice(0, MAX_NEW_SOCCER_PER_RUN);
    for (const id of missing) {
      let meta;
      try {
        meta = await fetchJson(`/0.1/matchups/${id}`);
      } catch (e) {
        // The cached markets list can still carry a matchup Pinnacle already removed: only that one is lost.
        if (e.status === 404) continue;
        throw e;
      }
      if (_upsertEvent(db, sportId, meta, nowIso)) {
        st.known.set(id, Date.parse(meta.startTime));
        newMatchups++;
      } else if (meta) st.skipped.add(id);
    }
  } else {
    const list = await fetchJson(`/0.1/sports/${sportId}/matchups?brandId=0`);
    for (const m of Array.isArray(list) ? list : []) {
      const prop = isPlayerProp(m);
      if (!m || !(prop || m.type === 'matchup') || !(Date.parse(m.startTime) > nowMs)) continue;
      if (!st.known.has(m.id)) newMatchups++;
      const stored = prop ? _upsertProp(db, m, nowIso, sides) : _upsertEvent(db, sportId, m, nowIso);
      if (stored) st.known.set(m.id, Date.parse(m.startTime));
    }
  }
  const ins = db.prepare(`INSERT INTO pinnacle_odds (matchup_id, period, type, line, side, odd, captured_at, max_stake)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  // Soccer reads the metadata of a matchup only once, so its last_seen_at is kept here.
  const touch = soccer ? db.prepare('UPDATE pinnacle_events SET last_seen_at = ? WHERE matchup_id = ?') : null;
  let inserted = 0;
  db.transaction(() => {
    const seen = new Map(); // matchupId → Set(key) priced in this run
    for (const mk of open) {
      if (!st.known.has(mk.matchupId)) continue;
      const seenHere = seen.get(mk.matchupId) || seen.set(mk.matchupId, new Set()).get(mk.matchupId);
      const last = _mapOf(st.last, mk.matchupId);
      const live = _mapOf(st.live, mk.matchupId);
      const maxStake = mk.limits?.find((l) => l.type === 'maxRiskStake')?.amount ?? null;
      for (const p of mk.prices || []) {
        const odd = americanToDecimal(p.price);
        const side = p.designation || sides.get(p.participantId);
        if (!(odd > 1) || !side) continue;
        const line = p.points == null ? null : Number(p.points);
        const k = keyOf(mk.matchupId, mk.period, mk.type, line, side);
        seenHere.add(k);
        // Before the unchanged check: a matchup that left and came back at the same odd is tracked again.
        if (!live.has(k)) live.set(k, { period: mk.period, type: mk.type, line, side });
        if (last.get(k) === odd) continue;
        ins.run(mk.matchupId, mk.period, mk.type, line, side, odd, pricedIso, maxStake);
        last.set(k, odd);
        inserted++;
      }
    }
    // A change log never says a line left the board: an alternate line Pinnacle took down (soccer keeps only the
    // main line) would read as its last price forever. A NULL odd marks it gone, for every matchup still listed.
    for (const [id, seenHere] of seen) {
      if (touch) touch.run(nowIso, id);
      const live = _mapOf(st.live, id);
      for (const [k, r] of live) {
        if (seenHere.has(k)) continue;
        ins.run(id, r.period, r.type, r.line, r.side, null, pricedIso, null);
        _mapOf(st.last, id).set(k, null);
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
  for (const [id, ms] of st.known) {
    if (ms > nowMs || listed.has(id)) continue;
    for (const m of [st.last, st.live, st.known]) m.delete(id);
  }
  // Delisted matchups: stop tracking their lines. Only on a full run, or a failed sport would lose its own.
  if (!out.failed.length) for (const id of st.live.keys()) if (!listed.has(id)) st.live.delete(id);
  return out;
}

// Events that started more than `days` ago keep only their closing price (last row captured
// at or before start) per line; the intermediate moves of a finished event are not read by
// the research scripts after the close is known. ISO timestamps compare as text.
// keepIds: matchups that keep their whole history (lib/odds-history-keep: the ones a recorded tip is measured on).
function compactOldEvents(db, days, nowMs = Date.now(), keepIds = []) {
  const cut = new Date(nowMs - days * 86400000).toISOString();
  return deleteFound(db, 'pinnacle_odds', `
    SELECT rowid FROM pinnacle_odds
    WHERE matchup_id IN (SELECT matchup_id FROM pinnacle_events WHERE start_at < @cut)
      AND matchup_id NOT IN (SELECT value FROM json_each(@keep))
      AND rowid NOT IN (
        SELECT MAX(o.rowid) FROM pinnacle_odds o JOIN pinnacle_events e ON e.matchup_id = o.matchup_id
        WHERE e.start_at < @cut AND o.captured_at <= e.start_at
        GROUP BY o.matchup_id, o.period, o.type, o.line, o.side)
  `, { cut, keep: JSON.stringify(keepIds) });
}

// The closing prices compaction left behind, once the event is older than `days`; keepIds matchups stay whole.
function purgeOldEvents(db, days, nowMs = Date.now(), keepIds = []) {
  const cut = new Date(nowMs - days * 86400000).toISOString();
  return deleteFound(db, 'pinnacle_odds', `
    SELECT rowid FROM pinnacle_odds
    WHERE matchup_id IN (SELECT matchup_id FROM pinnacle_events WHERE start_at < @cut)
      AND matchup_id NOT IN (SELECT value FROM json_each(@keep))
  `, { cut, keep: JSON.stringify(keepIds) });
}

module.exports = { collectPinnacleSnapshot, compactOldEvents, purgeOldEvents, SPORTS, DERIVATIVE, PROP_SPORT };
