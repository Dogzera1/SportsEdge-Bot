'use strict';

/**
 * auge-pinnacle-cross.js — compares auge (betby_odds) prices with Pinnacle de-vigged fair
 * prices (pinnacle_odds) on the same outcome: research only (OLAP, scripts/auge-vs-pinnacle).
 *
 *  - crossNow(db): latest auge price vs latest Pinnacle fair, upcoming events.
 *  - crossClose(db): events already started; auge closing and best price vs Pinnacle close.
 * edgePct = (augeOdd × pFair − 1) × 100.
 */

const { nameMatches, tokenize } = require('./name-match');
const { describe } = require('./betby-markets');
const { DERIVATIVE } = require('./pinnacle-snapshot-store');

// Tennis start times are order-of-play estimates ("followed by") and drift by hours between books;
// both player names must still match, so the wider window cannot pair the wrong match.
const _kickoffTolerance = (sport) => (/t[eé]nis/i.test(String(sport || '')) ? 3 * 3600 * 1000 : 15 * 60 * 1000);
const SIDE_HDA = { 1: 'home', 2: 'draw', 3: 'away' };
const SIDE_12 = { 4: 'home', 5: 'away' };
const SIDE_OU = { 12: 'over', 13: 'under' };
const SIDE_HCP = { 1714: 'home', 1715: 'away' };
const SIDE_DC = { 9: ['home', 'draw'], 10: ['home', 'away'], 11: ['draw', 'away'] };
// Betby market → Pinnacle market, full match (period 0) unless `period` names the specifier key
// (set N / map N = Pinnacle period N). 'total' lines are game/point/map totals in both books for
// these ids; lines must match exactly or the outcome is skipped. Double chance and draw-no-bet
// are priced from Pinnacle's 3-way line.
const MAP = {
  10: { type: 'moneyline', sides: SIDE_DC, threeWay: true, derived: 'dc' },
  11: { type: 'moneyline', sides: SIDE_12, threeWay: true, derived: 'dnb' },
  202: { type: 'moneyline', sides: SIDE_12, period: 'setnr' },
  330: { type: 'moneyline', sides: SIDE_12, period: 'mapnr' },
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
  331: { type: 'spread', sides: SIDE_HCP, period: 'mapnr' },
  332: { type: 'total', sides: SIDE_OU, period: 'mapnr' },
};
const SWAP = { home: 'away', away: 'home', draw: 'draw', over: 'over', under: 'under' };
// Same shape, different bet on Pinnacle's side (backtest 2026-12-21: these read as +7–21% "edges" held to the close):
// tennis games handicap (187) vs Pinnacle's main tennis spread, which is in sets; ice hockey handicap/total (16, 18)
// are regulation time, Pinnacle's period 0 includes overtime. mapOutcome keeps them: lib/auge-quote matches them
// against our own selections, not against Pinnacle.
const NOT_PINNACLE_COMPARABLE = [
  { sport: /t[eé]nis/i, markets: new Set(['187']) },
  { sport: /h[oó]quei no gelo/i, markets: new Set(['16', '18']) },
];
const _pinnacleComparable = (sport, marketId) => !NOT_PINNACLE_COMPARABLE
  .some((x) => x.sport.test(String(sport || '')) && x.markets.has(String(marketId)));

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
  const period = m.period ? spec[m.period] : 0;
  if (!(Number.isInteger(period) && period >= 0)) return null;
  const swap = (s) => (orient === 'reversed' ? SWAP[s] : s);
  if (m.derived === 'dc') return { type: 'moneyline', period, derived: 'dc', legs: side.map(swap), threeWay: true };
  let line = null;
  if (m.type === 'total') line = spec.total;
  if (m.type === 'spread') line = side === 'home' ? spec.hcp : -spec.hcp;
  if (m.type !== 'moneyline' && !Number.isFinite(line)) return null;
  return { type: m.type, period, side: swap(side), line: line === null ? null : line + 0,
    threeWay: !!m.threeWay, derived: m.derived || null };
}

function fairProbs(prices) {
  const sides = Object.keys(prices);
  const complete = sides.length === 3 ? ['home', 'draw', 'away'].every((s) => prices[s] > 1)
    : sides.length === 2 && sides.every((s) => prices[s] > 1);
  if (!complete) return null;
  const inv = sides.reduce((s, k) => s + 1 / prices[k], 0);
  return Object.fromEntries(sides.map((k) => [k, 1 / prices[k] / inv]));
}

// Auge writes national teams in Portuguese; only the ones the shared name rules miss. Keys: tokenize() of the full name,
// so a club that contains a country's name is left alone.
const COUNTRY_EN = { alemanha: 'Germany', argelia: 'Algeria', 'arabia saudita': 'Saudi Arabia', belgica: 'Belgium',
  bielorrussia: 'Belarus', brasil: 'Brazil', cazaquistao: 'Kazakhstan', 'coreia do sul': 'South Korea',
  'republica da coreia': 'South Korea', croacia: 'Croatia', dinamarca: 'Denmark', egito: 'Egypt',
  eslovaquia: 'Slovakia', eslovenia: 'Slovenia', espanha: 'Spain', 'estados unidos': 'USA',
  'estados unidos da america': 'USA', finlandia: 'Finland', franca: 'France', grecia: 'Greece', hungria: 'Hungary',
  inglaterra: 'England', irao: 'Iran', iraque: 'Iraq', islandia: 'Iceland', italia: 'Italy', japao: 'Japan',
  jordania: 'Jordan', letonia: 'Latvia', libano: 'Lebanon', lituania: 'Lithuania', marrocos: 'Morocco',
  noruega: 'Norway', 'paises baixos': 'Netherlands', polonia: 'Poland', 'republica checa': 'Czech Republic',
  romenia: 'Romania', servia: 'Serbia', suecia: 'Sweden', suica: 'Switzerland', turquia: 'Turkey', ucrania: 'Ukraine' };
const _english = (name) => COUNTRY_EN[tokenize(name).join(' ')] || name;

// Betby writes most tennis players "Surname, First"; Pinnacle writes "First Surname".
const _firstLast = (name) => String(name || '').replace(/^([^,]+),\s*([^,]+)$/, '$2 $1');

function pairEvent(b, p) {
  if (DERIVATIVE.test(String(p.home || '')) || DERIVATIVE.test(String(p.away || ''))) return null;
  const tb = Date.parse(b.scheduled_at), tp = Date.parse(p.start_at);
  if (!(Math.abs(tb - tp) <= _kickoffTolerance(b.sport))) return null;
  const m = (x, y) => nameMatches(_firstLast(_english(x)), _firstLast(y)).match;
  if (m(b.home, p.home) && m(b.away, p.away)) return 'direct';
  if (m(b.home, p.away) && m(b.away, p.home)) return 'reversed';
  return null;
}

// Words that name the kind of club, not the club: "Aalborg Andebol" / "Aalborg Haandbold".
const CLUB_WORDS = new Set(('fc sc cf cd ac as ec hc hk bk sk fk if bc kh ehc esv afc ssc club clube de do da del la le '
  + 'the team handball handbold haandbold andebol handboll hb hbc bm cb ik jhc khl').split(' '));
// Two squads of one club can play at the same time, so the squad has to agree in both books. Auge names the Russian
// junior league only "MHL".
const SQUADS = [/\b(u|sub[- ]?)\d{2}\b|junior|juniores|youth|\bmhl\b/i, /women|femin|\bfem\b|senhoras|liga-w\b|\bwk?\b/i,
  /reserve|premier league 2|development|olympic|fortuna|\b(ii|b|2)\s*(\||$)/i];
const _squad = (...names) => SQUADS.map((re) => re.test(names.join('|'))).join();
const _coreName = (name) => tokenize(name).filter((w) => !CLUB_WORDS.has(w)).join('');

// 0..1: shared letter pairs (Dice) of auge's and Pinnacle's names without club words; 0.8 at least when one contains
// the other.
function _similarity(augeName, pinName) {
  const a = _english(augeName);
  if (nameMatches(a, pinName).match) return 1;
  const [short, long] = [_coreName(a), _coreName(pinName)].sort((x, y) => x.length - y.length);
  if (short.length < 3) return 0;
  const pairs = (s) => Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2));
  const left = pairs(long);
  const shared = pairs(short).filter((g) => left.includes(g) && left.splice(left.indexOf(g), 1)).length;
  const dice = (2 * shared) / (short.length + long.length - 2);
  const contained = (short.length >= 4 && long.startsWith(short)) || (short.length >= 5 && long.includes(short));
  return contained ? Math.max(dice, 0.8) : dice;
}

/**
 * pairEvent for spellings it misses (auge writes city names in Portuguese): one team matches, the other looks alike,
 * same kickoff and squad. Only for games pairEvent left without a pair, and only when the candidate is unique.
 * Replay 2026-12-21..29: 202 football and hockey pairs, none with the two books over 8pp apart on the winner.
 */
function pairLoose(b, p) {
  if (DERIVATIVE.test(String(p.home || '')) || DERIVATIVE.test(String(p.away || ''))) return null;
  if (!(Math.abs(Date.parse(b.scheduled_at) - Date.parse(p.start_at)) <= 15 * 60 * 1000)) return null;
  if (_squad(b.category, b.tournament, b.home, b.away) !== _squad(p.league, p.home, p.away)) return null;
  const ok = (x, y) => Math.max(x, y) >= 0.8 && Math.min(x, y) >= 0.35;
  if (ok(_similarity(b.home, p.home), _similarity(b.away, p.away))) return 'direct';
  return ok(_similarity(b.home, p.away), _similarity(b.away, p.home)) ? 'reversed' : null;
}

// Pinnacle group key: spread prices pair home line x with away line -x.
const groupKey = (period, type, side, line) => `${period}|${type === 'spread' ? `spread|${side === 'home' ? line : -line}`
  : type === 'total' ? `total|${line}` : 'moneyline'}`;

function _pairs(db, whereEvents, params) {
  const bev = db.prepare(`SELECT * FROM betby_events WHERE type = 'match' AND ${whereEvents}`).all(...params);
  const out = [];
  const pinStmt = db.prepare(`SELECT * FROM pinnacle_events WHERE start_at BETWEEN ? AND ?`);
  for (const b of bev) {
    const t = Date.parse(b.scheduled_at);
    const tol = _kickoffTolerance(b.sport);
    const cands = pinStmt.all(new Date(t - tol).toISOString(), new Date(t + tol).toISOString());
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
    SELECT period, type, line, side, odd FROM pinnacle_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM pinnacle_odds WHERE matchup_id = ? AND captured_at <= ?
      GROUP BY period, type, line, side)`).all(matchupId, untilIso);
  const groups = new Map();
  for (const r of rows) {
    // NULL odd: Pinnacle had taken the line down (lib/pinnacle-snapshot-store); the line stays incomplete.
    if (!(r.odd > 1)) continue;
    const k = groupKey(r.period, r.type, r.side, r.line);
    if (!groups.has(k)) groups.set(k, {});
    groups.get(k)[r.side] = r.odd;
  }
  return groups;
}

// Fair win/push probabilities of one auge outcome, plus Pinnacle's own price when it quotes the
// same outcome (null for double chance / draw-no-bet, which Pinnacle does not list).
function _fairOutcome(map, prices) {
  const fair = fairProbs(prices);
  if (!fair) return null;
  if (map.derived === 'dc') return { pWin: fair[map.legs[0]] + fair[map.legs[1]], pPush: 0, pinOdd: null };
  if (map.derived === 'dnb') return map.side === 'draw' ? null : { pWin: fair[map.side], pPush: fair.draw, pinOdd: null };
  return { pWin: fair[map.side], pPush: 0, pinOdd: prices[map.side] };
}

// edgePct = expected return per unit staked: win pays odd, push (draw-no-bet on a draw) refunds.
function _row(pair, o, map, groups, augeOdd, augeBest) {
  if (!(augeOdd > 1) || !_pinnacleComparable(pair.b.sport, o.market_id)) return null;
  const prices = groups.get(groupKey(map.period, map.type, map.side, map.line));
  if (!prices) return null;
  // 1X2-based markets only against Pinnacle's 3-way line; 2-way winners only against a 2-way line.
  if (map.type === 'moneyline' && ('draw' in prices) !== map.threeWay) return null;
  const f = _fairOutcome(map, prices);
  if (!f) return null;
  const edge = (odd) => (odd * f.pWin + f.pPush - 1) * 100;
  const d = describe(o.market_id, o.specifier, o.outcome_id);
  return {
    sport: pair.b.sport, league: pair.b.tournament, event: `${pair.b.home} x ${pair.b.away}`,
    kickoff: pair.b.scheduled_at, market: d.market, line: d.line, outcome: d.outcome,
    augeOdd, pinOdd: f.pinOdd, pFair: f.pWin, fairOdd: (1 - f.pPush) / f.pWin, edgePct: edge(augeOdd),
    ...(augeBest == null ? {} : { augeBest, bestEdgePct: edge(augeBest) }),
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
      // NULL odd = auge took the line down: no closing price, but an earlier price still counts as best.
      const a = byOutcome.get(k) || { o, close: null, best: null };
      a.o = o;
      a.close = o.odd > 1 ? o.odd : null;
      if (o.odd > 1) a.best = Math.max(a.best || 0, o.odd);
      byOutcome.set(k, a);
    }
    for (const { o, close, best } of byOutcome.values()) {
      const map = mapOutcome(o.market_id, o.specifier, o.outcome_id, pair.orient);
      const r = map && _row(pair, o, map, groups, close, best);
      if (r) out.push(r);
    }
  }
  return out;
}

module.exports = { crossNow, crossClose, mapOutcome, fairProbs, pairEvent, pairLoose, firstLast: _firstLast };
