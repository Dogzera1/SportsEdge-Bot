'use strict';

/**
 * auge-tip-gate.js — a pre-match tip only counts if the user can take it at one of their books, auge or SuperBT
 * (decision 2026-12-30: of 127 tips since 12-16, 73 had the bet at auge and 36 still had EV >= 3% at its odd).
 *
 * A pickable tip is recorded at the odd of the book that pays more. The rest is kept for the study of the models, flagged
 * `$.auge.pickable = false` in its JSON column: not sent to Telegram, hidden from the dashboard, and it never takes
 * the place of a pickable tip. Live tips are not judged here: the auge feed is pre-match only.
 */

const { priceTipAtAuge } = require('./auge-quote');
const { priceTipAtSuperbt, BOOK: SUPERBT } = require('./superbt-quote');

const DEFAULT_MIN_EV_PCT = 3;
// Already emitted from the price of the book itself (lib/svs-lines, lib/football-women).
const PRICED_AT_AUGE = /_svs$|^football_women$/;

const pricedAtAuge = (sport) => PRICED_AT_AUGE.test(sport);

const augePricingOn = () => !/^(0|false|no)$/i.test(String(process.env.AUGE_PRICED_TIPS ?? 'true'));

/** <SPORT>_AUGE_MIN_EV_PCT > AUGE_MIN_EV_PCT > 3. */
function augeMinEvPct(sport) {
  for (const key of [`${String(sport).toUpperCase()}_AUGE_MIN_EV_PCT`, 'AUGE_MIN_EV_PCT']) {
    const v = parseFloat(process.env[key]);
    if (Number.isFinite(v)) return v;
  }
  return DEFAULT_MIN_EV_PCT;
}

/** SQL condition: the row is not a study-only one. Rows from before the rule have no flag and count as pickable. */
const pickableSql = (col) => `COALESCE(CASE WHEN json_valid(${col}) THEN json_extract(${col}, '$.auge.pickable') END, 1) = 1`;

// The bettor's market map leaves the basketball lines out on purpose (user decision 2026-12-17), so that no real
// auto-bet takes them. Here they only need a price. The scanner stores the line of the picked side.
function _basketSelection(tip) {
  const side = { team1: 'home', team2: 'away' }[tip.side] || tip.side;
  if (tip.market === 'total') return { market: 'Total (incl. prolongamento)', selection: side, line: Number(tip.line) };
  if (tip.market === 'handicap') return { market: 'Handicap (incl. prolongamento)', selection: side, line: Number(tip.line) };
  return null;
}

/** The tip at the book of the user that pays more; auge's answer when neither has it. */
function priceTipAtBooks(db, tip, opts) {
  const auge = { ...priceTipAtAuge(db, tip, opts), book: 'auge' };
  const superbt = { ...priceTipAtSuperbt(db, tip, opts), book: SUPERBT };
  return !superbt.reason && (auge.reason || superbt.odd > auge.odd) ? superbt : auge;
}

/**
 * Price of a market tip at the user's books. null when the tip is not judged (rule off, or already priced there or, with
 * `tip.book`, at another book of the user).
 * @returns {{ pickable, book, reason?, odd?, ev?, minOdd?, capturedAt?, eventId? } | null}
 */
function judgeMarketTip(db, { sport, match, tip, minOdd, maxEvPct }, nowMs = Date.now()) {
  if (!augePricingOn() || pricedAtAuge(sport) || tip.book) return null;
  const minEvPct = augeMinEvPct(sport);
  const q = priceTipAtBooks(db, { sport, p1: match.team1, p2: match.team2, odds: tip.odd, ev: tip.ev,
    matchStartAt: match.time || match.startsAt || match.start_time, mtSourceMarket: tip.market, mtSourceSide: tip.side,
    mtSourceLine: tip.line, selection: sport === 'basket' ? _basketSelection(tip) : null }, { minEvPct, nowMs });
  const reason = q.reason || (q.ev < minEvPct ? 'ev_below_min' : q.odd < minOdd ? 'odd_below_floor'
    : q.ev > maxEvPct ? 'ev_above_cap' : null);
  return reason ? { ...q, pickable: false, reason } : { ...q, pickable: true };
}

module.exports = { judgeMarketTip, priceTipAtBooks, pricedAtAuge, augePricingOn, augeMinEvPct, pickableSql };
