'use strict';

/**
 * auge-quote.js — the auge (Betby) price of one of our selections at a given moment, read from the betby_odds change
 * log. The user bets only on auge, so a tip's value is judged at this price; Pinnacle stays the reference for the fair
 * probability and the CLV. The feed is pre-match only: a tip sent after kickoff has no auge price here.
 *
 * Selections go through the bettor's own mapping (auge-market-map), so a market the bettor cannot place has no quote
 * either; auge outcomes are read through auge-pinnacle-cross.mapOutcome (team orientation, own-side handicap lines).
 */

const { toAugeSelection } = require('./auge-market-map');
const { mapOutcome, firstLast } = require('./auge-pinnacle-cross');
const { _sameName } = require('./betby-odds');

const BETBY_SPORT = {
  football: 'Futebol', basket: 'Basquetebol', tennis: 'Ténis', cs: 'Counter-Strike', lol: 'League of Legends',
  dota2: 'Dota 2', valorant: 'Valorant', mma: 'Artes Marciais Mistas', darts: 'Dardos', snooker: 'Snooker',
};
// Both team names must match, so the kickoff window only has to tell apart two meetings of the same teams. Esports
// start times drift between sources by over an hour (2026-12-18 CGN x Liquid: 14:50 auge, 16:00 ours); tennis
// starts are order-of-play estimates.
const KICKOFF_TOL_MS = { tennis: 3 * 3600e3, cs: 2 * 3600e3, valorant: 2 * 3600e3, lol: 2 * 3600e3, dota2: 2 * 3600e3 };
const DEFAULT_TOL_MS = 15 * 60e3;
// A tip with no recorded start: the next meeting of the two teams after the tip was sent.
const NO_START_AHEAD_MS = 48 * 3600e3;
const EPS = 1e-9;
// The snapshot runs every ~5 min and stamps last_seen_at on every listed event. betby_odds only logs changes, so an
// event auge delisted (or a feed that stopped) would keep its last odd forever: three missed snapshots = no price.
const MAX_FEED_AGE_MS = 15 * 60e3;

const _iso = (ms) => new Date(ms).toISOString();
// SQLite datetime('now') strings carry no zone and are UTC.
const _ms = (s) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? s : `${String(s).replace(' ', 'T')}Z`);

// Same matcher as the live auge odds lookup (CS aliases, tennis player names); Betby writes players "Surname, First".
function _orient(sport, b, team1, team2) {
  const same = (x, y) => _sameName(sport, firstLast(x), firstLast(y));
  if (same(b.home, team1) && same(b.away, team2)) return 'direct';
  if (same(b.home, team2) && same(b.away, team1)) return 'reversed';
  return null;
}

// startMs known: the meeting closest to it within the sport's tolerance. Unknown: the first one in
// [asOf - tolerance, asOf + 48h].
function findAugeEvent(db, sport, team1, team2, startMs, asOfMs) {
  const name = BETBY_SPORT[sport];
  if (!name) return null;
  const tol = KICKOFF_TOL_MS[sport] || DEFAULT_TOL_MS;
  const known = Number.isFinite(startMs);
  if (!known && !Number.isFinite(asOfMs)) return null;
  const [from, to] = known ? [startMs - tol, startMs + tol] : [asOfMs - tol, asOfMs + NO_START_AHEAD_MS];
  const cands = db.prepare(`SELECT * FROM betby_events WHERE sport = ? AND type = 'match'
    AND scheduled_at BETWEEN ? AND ? ORDER BY scheduled_at`).all(name, _iso(from), _iso(to));
  let best = null;
  for (const b of cands) {
    const orient = _orient(sport, b, team1, team2);
    if (!orient) continue;
    const gap = known ? Math.abs(_ms(b.scheduled_at) - startMs) : 0;
    if (!best || gap < best.gap) best = { event: b, orient, gap };
    if (!known) break;
  }
  return best && { event: best.event, orient: best.orient };
}

// What the selection looks like through mapOutcome: moneyline / total / spread, period (0 = match, N = map/set N).
function _wanted(sport, sel) {
  const type = sel.line == null ? 'moneyline' : (sel.selection === 'over' || sel.selection === 'under') ? 'total'
    : 'spread';
  return { type, period: sel.period ?? 0, side: sel.selection, line: sel.line, threeWay: sport === 'football' };
}

function _sameOutcome(m, w) {
  if (!m || m.derived || m.type !== w.type || m.period !== w.period || m.side !== w.side) return false;
  if (w.type === 'moneyline') return m.threeWay === w.threeWay;
  return Math.abs(m.line - w.line) < EPS;
}

/**
 * @param {object} q — { sport, team1, team2, startAt, marketId, marketType?, side, line? } in the bettor's request
 *   terms (side t1/t2/home/away/draw/over/under; line from the selection's own side, football MT home line as stored)
 *   selection: { market, selection, line } already in auge terms, for a market the bettor's map leaves out
 * @returns {{ odd, capturedAt, eventId } | { reason, eventId? }} reason: no_auge_market | no_auge_event |
 *   after_kickoff | no_auge_price
 */
function augeQuote(db, q, asOfMs) {
  const sel = q.selection || toAugeSelection({ sport: q.sport, marketId: q.marketId, marketType: q.marketType, side: q.side,
    line: q.line });
  if (!sel) return { reason: 'no_auge_market' };
  const found = findAugeEvent(db, q.sport, q.team1, q.team2, q.startAt ? _ms(q.startAt) : NaN, asOfMs);
  if (!found) return { reason: 'no_auge_event' };
  if (asOfMs >= _ms(found.event.scheduled_at)) {
    return { reason: 'after_kickoff', eventId: found.event.event_id };
  }
  const want = _wanted(q.sport, sel);
  const rows = db.prepare(`SELECT market_id, specifier, outcome_id, odd, captured_at FROM betby_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM betby_odds WHERE brand = ? AND event_id = ? AND captured_at <= ?
      GROUP BY market_id, specifier, outcome_id)`).all(found.event.brand, found.event.event_id, _iso(asOfMs));
  for (const r of rows) {
    if (_sameOutcome(mapOutcome(Number(r.market_id), r.specifier, Number(r.outcome_id), found.orient), want)) {
      // NULL odd: auge had taken the line down (lib/betby-snapshot-store).
      if (!(r.odd > 1)) return { reason: 'auge_line_withdrawn', eventId: found.event.event_id };
      return { odd: r.odd, capturedAt: r.captured_at, eventId: found.event.event_id, seenAt: found.event.last_seen_at };
    }
  }
  return { reason: 'no_auge_price', eventId: found.event.event_id };
}

const _sideOfPick = (sport, pick, p1, p2) => (_sameName(sport, pick, p1) ? 't1' : _sameName(sport, pick, p2) ? 't2'
  : null);

// 1X2 tips carry the side in market_type; the rest name the picked team.
function _sideOfTip(t) {
  const mt = String(t.market_type || 'ML').toUpperCase();
  return mt === '1X2_D' ? 'draw' : mt === '1X2_H' ? 't1' : mt === '1X2_A' ? 't2'
    : _sideOfPick(t.sport, t.tip_participant, t.participant1, t.participant2);
}

function quoteTipRow(db, t) {
  const mt = String(t.market_type || 'ML').toUpperCase();
  const side = _sideOfTip(t);
  if (!side) return { reason: 'no_side' };
  return augeQuote(db, { sport: t.sport, team1: t.participant1, team2: t.participant2,
    startAt: t.match_start_at, marketId: mt, marketType: mt, side }, _ms(t.sent_at));
}

function quoteMarketTipRow(db, m) {
  return augeQuote(db, { sport: m.sport, team1: m.team1, team2: m.team2, startAt: m.match_start_at,
    marketId: m.market, side: m.side, line: m.line }, _ms(m.created_at));
}

// A tip about to be recorded (/record-tip payload) re-priced at auge, the book the user bets on. The win probability
// is the one the sender priced in (p = (1 + ev) / odd), so model, signal and MT tips all keep their own p; only the
// price changes. minOdd = lowest auge odd still worth minEvPct, the bettor's floor. MT payloads carry their scanner
// market/side/line; the rest are winner markets named by the picked team or by the 1X2 market_type.
function priceTipAtAuge(db, tip, { minEvPct = 0, nowMs = Date.now() } = {}) {
  const odd = Number(tip.odds);
  const ev = Number(tip.ev);
  if (!(odd > 1) || !Number.isFinite(ev)) return { reason: 'no_price_input' };
  const sport = require('./utils').tipsSportKey(tip.sport);
  const q = tip.mtSourceMarket
    ? augeQuote(db, { sport, team1: tip.p1, team2: tip.p2, startAt: tip.matchStartAt, marketId: tip.mtSourceMarket,
      side: tip.mtSourceSide, line: tip.mtSourceLine, selection: tip.selection }, nowMs)
    : quoteTipRow(db, { sport, market_type: tip.marketType, tip_participant: tip.tipParticipant,
      participant1: tip.p1, participant2: tip.p2, match_start_at: tip.matchStartAt, sent_at: _iso(nowMs) });
  if (!(q.odd > 1)) return { reason: q.reason || 'no_auge_price' };
  // Fails closed: an unknown sighting time is not a fresh price.
  if (!(nowMs - _ms(q.seenAt) <= MAX_FEED_AGE_MS)) return { reason: 'auge_price_stale' };
  const p = (1 + ev / 100) / odd;
  return {
    odd: q.odd,
    ev: (p * q.odd - 1) * 100,
    minOdd: (1 + minEvPct / 100) / p,
    capturedAt: q.capturedAt,
    eventId: q.eventId,
  };
}

module.exports = { augeQuote, quoteTipRow, quoteMarketTipRow, priceTipAtAuge,
  findOrientation: _orient, wantedOutcome: _wanted, sameOutcome: _sameOutcome, sideOfTip: _sideOfTip };
