'use strict';

/**
 * betby-snapshot-store.js — stores the full auge.bet (Betby) pre-match snapshot that
 * lib/betby-odds already downloads for soft-vs-sharp: every market and outcome of events not yet
 * started, in the sports Pinnacle also prices (STORED_SPORT_IDS). betby_odds is a change log (a row only when an outcome's odd
 * differs from the last stored one, or a NULL odd when it left the board), so a 5-min snapshot
 * of ~50k outcomes costs only the moves. Read by the market research and by lib/auge-quote,
 * which prices real tips at auge.
 *
 * OLAP-side writes from the stale-line cron: one transaction per snapshot.
 */

// Betby sport ids Pinnacle also lists. The rest (simulated football, cricket, rodeo...) has no fair price to compare
// with and was 28% of the rows. Football, basket, NFL, ice hockey, tennis, CS, volleyball, MMA, Dota 2, rugby union,
// handball, darts, Valorant, cricket, boxing, snooker, LoL, table tennis.
const STORED_SPORT_IDS = new Set(['1', '2', '16', '4', '5', '109', '23', '117', '111', '12', '6', '22', '194', '21',
  '10', '19', '110', '20']);

// db → { last: Map(brand|event → Map(key → odd)), live: Map(brand|event → Map(key → outcome spec)),
//        startMs: Map(brand|event → start) }. A started event leaves all three, or they grow for the process's life.
const _lastByDb = new WeakMap();

const keyOf = (brand, eventId, marketId, spec, outcomeId) => `${brand}|${eventId}|${marketId}|${spec}|${outcomeId}`;

const _mapOf = (byEvent, ek) => byEvent.get(ek) || byEvent.set(ek, new Map()).get(ek);

// After a restart, seed from the last stored odd of every upcoming event so an unchanged
// snapshot does not re-store ~50k rows.
function _lastOdds(db, brand, nowIso) {
  let st = _lastByDb.get(db);
  if (st) return st;
  st = { last: new Map(), live: new Map(), startMs: new Map() };
  for (const e of db.prepare('SELECT event_id, scheduled_at FROM betby_events WHERE brand = ? AND scheduled_at > ?')
    .all(brand, nowIso)) st.startMs.set(`${brand}|${e.event_id}`, Date.parse(e.scheduled_at));
  const rows = db.prepare(`
    SELECT o.event_id, o.market_id, o.specifier, o.outcome_id, o.odd
    FROM betby_odds o
    WHERE o.rowid IN (
      SELECT MAX(rowid) FROM betby_odds
      WHERE brand = ? AND event_id IN (SELECT event_id FROM betby_events WHERE brand = ? AND scheduled_at > ?)
      GROUP BY event_id, market_id, specifier, outcome_id)
  `).all(brand, brand, nowIso);
  for (const r of rows) {
    const k = keyOf(brand, r.event_id, r.market_id, r.specifier, r.outcome_id);
    const ek = `${brand}|${r.event_id}`;
    _mapOf(st.last, ek).set(k, r.odd);
    if (r.odd != null) _mapOf(st.live, ek).set(k, r);
  }
  _lastByDb.set(db, st);
  return st;
}

function recordSnapshot(db, brand, chunks, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const nowSec = nowMs / 1000;
  const st = _lastOdds(db, brand, nowIso);
  const upEvent = db.prepare(`
    INSERT INTO betby_events (brand, event_id, sport_id, sport, category, tournament, type, scheduled_at,
      home, away, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brand, event_id) DO UPDATE SET scheduled_at = excluded.scheduled_at,
      last_seen_at = excluded.last_seen_at, sport = COALESCE(excluded.sport, sport),
      category = COALESCE(excluded.category, category), tournament = COALESCE(excluded.tournament, tournament)`);
  // Name dictionaries are split across chunks: an event's sport/league may sit in another chunk.
  const names = { sports: {}, categories: {}, tournaments: {} };
  for (const c of chunks) for (const k of Object.keys(names)) Object.assign(names[k], c[k] || {});
  const insOdd = db.prepare(`INSERT INTO betby_odds (brand, event_id, market_id, specifier, outcome_id, odd,
    captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  let events = 0, inserted = 0;
  // One event can be split across chunks: judge what left the board on its whole market set.
  const byEvent = new Map();
  for (const c of chunks) {
    for (const [eventId, e] of Object.entries(c.events || {})) {
      if (!e) continue;
      (byEvent.get(eventId) || byEvent.set(eventId, []).get(eventId)).push(e);
    }
  }
  db.transaction(() => {
    for (const [eventId, parts] of byEvent) {
      const d = parts.map((e) => e.desc).find(Boolean);
      if (!d || !(d.scheduled > nowSec) || !STORED_SPORT_IDS.has(String(d.sport))) continue;
      const comps = d.competitors || [];
      upEvent.run(brand, eventId, d.sport, names.sports[d.sport]?.name || null,
        names.categories[d.category]?.name || null, names.tournaments[d.tournament]?.name || null, d.type,
        new Date(d.scheduled * 1000).toISOString(), comps[0]?.name || null, comps[1]?.name || null, nowIso, nowIso);
      events++;
      const ek = `${brand}|${eventId}`;
      st.startMs.set(ek, d.scheduled * 1000);
      const last = _mapOf(st.last, ek);
      const live = _mapOf(st.live, ek);
      const seen = new Set();
      for (const e of parts) {
        for (const [marketId, specs] of Object.entries(e.markets || {})) {
          for (const [spec, outcomes] of Object.entries(specs || {})) {
            for (const [outcomeId, o] of Object.entries(outcomes || {})) {
              const odd = Number(o && o.k);
              if (!(odd > 1)) continue;
              const k = keyOf(brand, eventId, marketId, spec, outcomeId);
              seen.add(k);
              // Before the unchanged check: an event that left and came back at the same odd is tracked again.
              if (!live.has(k)) live.set(k, { market_id: marketId, specifier: spec, outcome_id: outcomeId });
              if (last.get(k) === odd) continue;
              insOdd.run(brand, eventId, marketId, spec, outcomeId, odd, nowIso);
              last.set(k, odd);
              inserted++;
            }
          }
        }
      }
      // A change log never says a price left the board: a line auge took down would read as its last odd
      // forever. A NULL odd marks it gone.
      for (const [k, r] of live) {
        if (seen.has(k)) continue;
        insOdd.run(brand, eventId, r.market_id, r.specifier, r.outcome_id, null, nowIso);
        last.set(k, null);
        live.delete(k);
        inserted++;
      }
    }
  })();
  for (const [ek, ms] of st.startMs) {
    if (ms > nowMs) continue;
    for (const m of [st.last, st.live, st.startMs]) m.delete(ek);
  }
  // Delisted events leave the snapshot: stop tracking their lines (nothing to mark without evidence).
  for (const ek of st.live.keys()) {
    const [b, eventId] = ek.split('|');
    if (b === brand && !byEvent.has(eventId)) st.live.delete(ek);
  }
  return { events, inserted };
}

// Same rule as pinnacle-snapshot-store.compactOldEvents: a finished event older than `days`
// keeps only its closing price per outcome, except the events in keepIds.
function compactOldEvents(db, days, nowMs = Date.now(), keepIds = []) {
  const cut = new Date(nowMs - days * 86400000).toISOString();
  return deleteFound(db, 'betby_odds', `
    SELECT rowid FROM betby_odds
    WHERE (brand, event_id) IN (SELECT brand, event_id FROM betby_events WHERE scheduled_at < @cut)
      AND event_id NOT IN (SELECT value FROM json_each(@keep))
      AND rowid NOT IN (
        SELECT MAX(o.rowid) FROM betby_odds o
        JOIN betby_events e ON e.brand = o.brand AND e.event_id = o.event_id
        WHERE e.scheduled_at < @cut AND o.captured_at <= e.scheduled_at
        GROUP BY o.brand, o.event_id, o.market_id, o.specifier, o.outcome_id)
  `, { cut, keep: JSON.stringify(keepIds) });
}

// The closing prices compaction left behind, once the event is older than `days`; keepIds events stay whole.
function purgeOldEvents(db, days, nowMs = Date.now(), keepIds = []) {
  const cut = new Date(nowMs - days * 86400000).toISOString();
  return deleteFound(db, 'betby_odds', `
    SELECT rowid FROM betby_odds
    WHERE (brand, event_id) IN (SELECT brand, event_id FROM betby_events WHERE scheduled_at < @cut)
      AND event_id NOT IN (SELECT value FROM json_each(@keep))
  `, { cut, keep: JSON.stringify(keepIds) });
}

module.exports = { recordSnapshot, compactOldEvents, purgeOldEvents };
const { deleteFound } = require('./batched-delete');
