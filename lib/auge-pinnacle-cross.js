'use strict';

/**
 * auge-pinnacle-cross.js — compares auge (betby_odds) prices with Pinnacle de-vigged fair
 * prices (pinnacle_odds) on the same outcome: research only (OLAP, scripts/auge-vs-pinnacle).
 *
 *  - crossNow(db): latest auge price vs latest Pinnacle fair, upcoming events.
 *  - crossClose(db): events already started; auge closing and best price vs Pinnacle close.
 * edgePct = (augeOdd × pFair − 1) × 100.
 */

const { nameMatches } = require('./name-match');
const { describe } = require('./betby-markets');
const { DERIVATIVE } = require('./pinnacle-snapshot-store');

const KICKOFF_TOLERANCE_MS = 15 * 60 * 1000;
const SIDE_HDA = { 1: 'home', 2: 'draw', 3: 'away' };
const SIDE_12 = { 4: 'home', 5: 'away' };
const SIDE_OU = { 12: 'over', 13: 'under' };
const SIDE_HCP = { 1714: 'home', 1715: 'away' };
// Betby market → Pinnacle full-match (period 0) market. 'total' lines are game/point/map
// totals in both books for these ids; lines must match exactly or the outcome is skipped.
const MAP = {
  1: { type: 'moneyline', sides: SIDE_HDA, threeWay: true },
  186: { type: 'moneyline', sides: SIDE_12 },
  219: { type: 'moneyline', sides: SIDE_12 },
  406: { type: 'moneyline', sides: SIDE_12 },
  18: { type: 'total', sides: SIDE_OU },
  189: { type: 'total', sides: SIDE_OU },
  225: { type: 'total', sides: SIDE_OU },
  328: { type: 'total', sides: SIDE_OU },
  16: { type: 'spread', sides: SIDE_HCP },
  187: { type: 'spread', sides: SIDE_HCP },
  223: { type: 'spread', sides: SIDE_HCP },
  327: { type: 'spread', sides: SIDE_HCP },
};
const SWAP = { home: 'away', away: 'home', draw: 'draw', over: 'over', under: 'under' };

function _spec(spec) {
  const out = {};
  for (const part of String(spec || '').split('|')) {
    const [k, v] = part.split('=');
    if (k && v != null) out[k] = Number(v);
  }
  return out;
}

// Pinnacle stores each spread price with its own team's points; Betby's hcp is the home line.
function mapOutcome(marketId, specifier, outcomeId, orient) {
  const m = MAP[marketId];
  const side = m && m.sides[outcomeId];
  if (!side) return null;
  const spec = _spec(specifier);
  let line = null;
  if (m.type === 'total') line = spec.total;
  if (m.type === 'spread') line = side === 'home' ? spec.hcp : -spec.hcp;
  if (m.type !== 'moneyline' && !Number.isFinite(line)) return null;
  return { type: m.type, side: orient === 'reversed' ? SWAP[side] : side, line: line === null ? null : line + 0,
    threeWay: !!m.threeWay };
}

function fairProbs(prices) {
  const sides = Object.keys(prices);
  const complete = sides.length === 3 ? ['home', 'draw', 'away'].every((s) => prices[s] > 1)
    : sides.length === 2 && sides.every((s) => prices[s] > 1);
  if (!complete) return null;
  const inv = sides.reduce((s, k) => s + 1 / prices[k], 0);
  return Object.fromEntries(sides.map((k) => [k, 1 / prices[k] / inv]));
}

function pairEvent(b, p) {
  if (DERIVATIVE.test(String(p.home || '')) || DERIVATIVE.test(String(p.away || ''))) return null;
  const tb = Date.parse(b.scheduled_at), tp = Date.parse(p.start_at);
  if (!(Math.abs(tb - tp) <= KICKOFF_TOLERANCE_MS)) return null;
  const m = (x, y) => nameMatches(x, y).match;
  if (m(b.home, p.home) && m(b.away, p.away)) return 'direct';
  if (m(b.home, p.away) && m(b.away, p.home)) return 'reversed';
  return null;
}

// Pinnacle group key: spread prices pair home line x with away line -x.
const groupKey = (type, side, line) => (type === 'spread' ? `spread|${side === 'home' ? line : -line}`
  : type === 'total' ? `total|${line}` : 'moneyline');

function _pairs(db, whereEvents, params) {
  const bev = db.prepare(`SELECT * FROM betby_events WHERE type = 'match' AND ${whereEvents}`).all(...params);
  const out = [];
  const pinStmt = db.prepare(`SELECT * FROM pinnacle_events WHERE start_at BETWEEN ? AND ?`);
  for (const b of bev) {
    const t = Date.parse(b.scheduled_at);
    const cands = pinStmt.all(new Date(t - KICKOFF_TOLERANCE_MS).toISOString(),
      new Date(t + KICKOFF_TOLERANCE_MS).toISOString());
    for (const p of cands) {
      const orient = pairEvent(b, p);
      if (orient) { out.push({ b, p, orient }); break; }
    }
  }
  return out;
}

// Pinnacle prices at or before `untilIso` (latest per outcome), grouped for de-vig.
function _pinGroups(db, matchupId, untilIso) {
  const rows = db.prepare(`
    SELECT type, line, side, odd FROM pinnacle_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM pinnacle_odds WHERE matchup_id = ? AND period = 0 AND captured_at <= ?
      GROUP BY type, line, side)`).all(matchupId, untilIso);
  const groups = new Map();
  for (const r of rows) {
    const k = groupKey(r.type, r.side, r.line);
    if (!groups.has(k)) groups.set(k, {});
    groups.get(k)[r.side] = r.odd;
  }
  return groups;
}

function _row(pair, o, map, groups, augeOdd, extra = {}) {
  const prices = groups.get(groupKey(map.type, map.side, map.line));
  if (!prices || !(prices[map.side] > 1)) return null;
  // 1X2 only against Pinnacle's 3-way line; 2-way winners only against a 2-way line.
  if (map.type === 'moneyline' && ('draw' in prices) !== map.threeWay) return null;
  const fair = fairProbs(prices);
  if (!fair) return null;
  const d = describe(o.market_id, o.specifier, o.outcome_id);
  return {
    sport: pair.b.sport, league: pair.b.tournament, event: `${pair.b.home} x ${pair.b.away}`,
    kickoff: pair.b.scheduled_at, market: d.market, line: d.line, outcome: d.outcome,
    augeOdd, pinOdd: prices[map.side], pFair: fair[map.side], edgePct: (augeOdd * fair[map.side] - 1) * 100, ...extra,
  };
}

function crossNow(db, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const out = [];
  for (const pair of _pairs(db, 'scheduled_at > ?', [nowIso])) {
    const groups = _pinGroups(db, pair.p.matchup_id, nowIso);
    const latest = db.prepare(`SELECT * FROM betby_odds WHERE rowid IN (SELECT MAX(rowid) FROM betby_odds
      WHERE brand = ? AND event_id = ? GROUP BY market_id, specifier, outcome_id)`).all(pair.b.brand, pair.b.event_id);
    for (const o of latest) {
      const map = mapOutcome(o.market_id, o.specifier, o.outcome_id, pair.orient);
      const r = map && _row(pair, o, map, groups, o.odd);
      if (r) out.push(r);
    }
  }
  return out;
}

function crossClose(db, nowMs = Date.now(), days = 30) {
  const nowIso = new Date(nowMs).toISOString();
  const fromIso = new Date(nowMs - days * 86400000).toISOString();
  const out = [];
  for (const pair of _pairs(db, 'scheduled_at <= ? AND scheduled_at > ?', [nowIso, fromIso])) {
    const groups = _pinGroups(db, pair.p.matchup_id, pair.p.start_at);
    const rows = db.prepare(`SELECT market_id, specifier, outcome_id, odd, captured_at FROM betby_odds
      WHERE brand = ? AND event_id = ? AND captured_at <= ? ORDER BY rowid`).all(pair.b.brand, pair.b.event_id,
      pair.b.scheduled_at);
    const byOutcome = new Map();
    for (const o of rows) {
      const k = `${o.market_id}|${o.specifier}|${o.outcome_id}`;
      const a = byOutcome.get(k) || { o, close: o.odd, best: o.odd };
      a.o = o; a.close = o.odd; a.best = Math.max(a.best, o.odd);
      byOutcome.set(k, a);
    }
    for (const { o, close, best } of byOutcome.values()) {
      const map = mapOutcome(o.market_id, o.specifier, o.outcome_id, pair.orient);
      const r = map && _row(pair, o, map, groups, close, { augeBest: best });
      if (r) out.push({ ...r, bestEdgePct: (best * r.pFair - 1) * 100 });
    }
  }
  return out;
}

module.exports = { crossNow, crossClose, mapOutcome, fairProbs, pairEvent };
