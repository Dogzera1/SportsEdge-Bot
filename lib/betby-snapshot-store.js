'use strict';

/**
 * betby-snapshot-store.js — stores the full auge.bet (Betby) pre-match snapshot that
 * lib/betby-odds already downloads for soft-vs-sharp: every sport, market and outcome of
 * events not yet started. betby_odds is a change log (a row only when an outcome's odd
 * differs from the last stored one), so a 5-min snapshot of ~50k outcomes costs only
 * the moves. Research data for market exploration; nothing reads it to emit tips.
 *
 * OLAP-side writes from the stale-line cron: one transaction per snapshot.
 */

const _lastByDb = new WeakMap(); // db → Map(brand|event|market|spec|outcome → odd)

const keyOf = (brand, eventId, marketId, spec, outcomeId) => `${brand}|${eventId}|${marketId}|${spec}|${outcomeId}`;

// After a restart, seed from the last stored odd of every upcoming event so an unchanged
// snapshot does not re-store ~50k rows.
function _lastOdds(db, brand, nowIso) {
  let last = _lastByDb.get(db);
  if (last) return last;
  last = new Map();
  const rows = db.prepare(`
    SELECT o.event_id, o.market_id, o.specifier, o.outcome_id, o.odd
    FROM betby_odds o
    WHERE o.rowid IN (
      SELECT MAX(rowid) FROM betby_odds
      WHERE brand = ? AND event_id IN (SELECT event_id FROM betby_events WHERE brand = ? AND scheduled_at > ?)
      GROUP BY event_id, market_id, specifier, outcome_id)
  `).all(brand, brand, nowIso);
  for (const r of rows) last.set(keyOf(brand, r.event_id, r.market_id, r.specifier, r.outcome_id), r.odd);
  _lastByDb.set(db, last);
  return last;
}

function recordSnapshot(db, brand, chunks, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const nowSec = nowMs / 1000;
  const last = _lastOdds(db, brand, nowIso);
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
  db.transaction(() => {
    for (const c of chunks) {
      for (const [eventId, e] of Object.entries(c.events || {})) {
        const d = e && e.desc;
        if (!d || !(d.scheduled > nowSec)) continue;
        const comps = d.competitors || [];
        upEvent.run(brand, eventId, d.sport, names.sports[d.sport]?.name || null,
          names.categories[d.category]?.name || null, names.tournaments[d.tournament]?.name || null, d.type,
          new Date(d.scheduled * 1000).toISOString(), comps[0]?.name || null, comps[1]?.name || null, nowIso, nowIso);
        events++;
        for (const [marketId, specs] of Object.entries(e.markets || {})) {
          for (const [spec, outcomes] of Object.entries(specs || {})) {
            for (const [outcomeId, o] of Object.entries(outcomes || {})) {
              const odd = Number(o && o.k);
              if (!(odd > 1)) continue;
              const k = keyOf(brand, eventId, marketId, spec, outcomeId);
              if (last.get(k) === odd) continue;
              insOdd.run(brand, eventId, marketId, spec, outcomeId, odd, nowIso);
              last.set(k, odd);
              inserted++;
            }
          }
        }
      }
    }
  })();
  return { events, inserted };
}

module.exports = { recordSnapshot };
