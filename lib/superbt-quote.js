'use strict';

/**
 * superbt-quote.js — the SuperBT prices of a game, in the shape of the Betby rows auge is read from, so that the same
 * mapping (lib/auge-pinnacle-cross) and the same gates price both books of the user (decision 2026-12-30).
 *
 * SuperBT and Betby share the market ids (1, 16, 18, 186, 219...) and both write the home team's handicap line. Only
 * bookmaker_odds_current is read: rows are never removed there, so a quote missing from the last read of its event was
 * taken down.
 */

const { toAugeSelection } = require('./auge-market-map');
const { findOrientation, wantedOutcome, sameOutcome, sideOfTip } = require('./auge-quote');
const { mapOutcome } = require('./auge-pinnacle-cross');
const { toIsoTimestamp, tipsSportKey } = require('./utils');

const BOOK = 'SuperBT';
// Ours -> SuperBT's and Betby's names. The sports the user asked for: the rest still goes by auge alone.
const SPORTS = {
  football: { superbt: 'Futebol', betby: 'Futebol' },
  basket: { superbt: 'Basquete', betby: 'Basquetebol' },
  hockey: { superbt: 'Hóquei no Gelo', betby: 'Hóquei no gelo' },
  volleyball: { superbt: 'Vôlei', betby: 'Voleibol' },
};
// First word of the outcome -> Betby outcome id, by market id.
const TWO_WAY = { 1: 4, 2: 5 }, OVER_UNDER = { Mais: 12, Menos: 13 }, HANDICAP = { 1: 1714, 2: 1715 };
const OUTCOMES = { 1: { 1: 1, Empate: 2, 2: 3 }, 186: TWO_WAY, 219: TWO_WAY, 406: TWO_WAY, 18: OVER_UNDER,
  225: OVER_UNDER, 16: HANDICAP, 223: HANDICAP };
const KICKOFF_TOL_MS = 15 * 60e3;
const MAX_FEED_AGE_MS = 15 * 60e3; // the capture reads every ~10 min; same limit as the auge price

const _iso = (ms) => new Date(ms).toISOString();

/** Pre-match events starting inside the range, shaped like betby_events rows. Empty before the first capture. */
function superbtEvents(db, sport, fromMs, toMs) {
  const names = SPORTS[sport];
  if (!names || !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'bookmaker_odds_current'").get()) return [];
  // ~25 ms. An event has hundreds of quotes: the CTE jumps from event to event in the index and reads only the newest
  // quote of each, where a GROUP BY read every row of the book (~200 ms and growing). A moved game keeps its new time.
  return db.prepare(`WITH RECURSIVE ev(id) AS (
        SELECT MIN(event_id) FROM bookmaker_odds_current WHERE bookmaker = @book
        UNION ALL
        SELECT (SELECT MIN(event_id) FROM bookmaker_odds_current WHERE bookmaker = @book AND event_id > ev.id)
        FROM ev WHERE ev.id IS NOT NULL)
      SELECT o.event_id, o.event_name, o.league, o.start_at, o.last_seen_at AS seen
      FROM ev JOIN bookmaker_odds_current o ON o.rowid = (SELECT rowid FROM bookmaker_odds_current
        WHERE bookmaker = @book AND event_id = ev.id ORDER BY last_seen_at DESC LIMIT 1)
      WHERE o.sport = @sport AND o.is_live = 0 AND o.start_at > @from AND o.start_at <= @to`)
    .all({ book: BOOK, sport: names.superbt, from: _iso(fromMs), to: _iso(toMs) })
    .map((e) => {
      const [home, away, more] = e.event_name.split(' vs. ');
      // "NCAAB (F)" is the women's league.
      return away && !more ? { brand: BOOK, event_id: e.event_id, sport: names.betby, category: '',
        tournament: e.league.replace('(F)', 'Women'), type: 'match', scheduled_at: e.start_at, home, away,
        last_seen_at: e.seen } : null;
    }).filter(Boolean);
}

/** Open prices of an event as betby_odds rows. */
function superbtRows(db, event, marketIds = Object.keys(OUTCOMES)) {
  return db.prepare(`SELECT market_type_id, outcome, line, price, (SELECT MAX(captured_at) FROM bookmaker_odds_changes h
        WHERE h.bookmaker = o.bookmaker AND h.event_id = o.event_id AND h.market_id = o.market_id
          AND h.odd_id = o.odd_id) AS changed_at
      FROM bookmaker_odds_current o WHERE bookmaker = ?
      AND event_id = ? AND last_seen_at = ? AND odd_status = 0 AND is_live = 0
      AND market_type_id IN (${marketIds.map(() => '?').join(',')})`)
    .all(BOOK, event.event_id, event.last_seen_at, ...marketIds.map(String))
    .map((r) => {
      const outcomes = OUTCOMES[r.market_type_id];
      const outcome = outcomes?.[r.outcome.split(' ')[0]];
      const key = outcomes === OVER_UNDER ? 'total' : outcomes === HANDICAP ? 'hcp' : null;
      return outcome ? { market_id: String(r.market_type_id), specifier: key ? `${key}=${Number(r.line)}` : '',
        outcome_id: String(outcome), odd: r.price, captured_at: r.changed_at } : null;
    }).filter(Boolean);
}

/** Same contract as auge-quote.priceTipAtAuge, at SuperBT. */
function priceTipAtSuperbt(db, tip, { minEvPct = 0, nowMs = Date.now() } = {}) {
  const odd = Number(tip.odds), ev = Number(tip.ev);
  const sport = tipsSportKey(tip.sport);
  const startMs = Date.parse(toIsoTimestamp(tip.matchStartAt));
  if (!(odd > 1) || !Number.isFinite(ev) || !(startMs > nowMs)) return { reason: 'no_price_input' };
  const side = tip.mtSourceMarket ? tip.mtSourceSide : sideOfTip({ sport, market_type: tip.marketType,
    tip_participant: tip.tipParticipant, participant1: tip.p1, participant2: tip.p2 });
  const marketId = tip.mtSourceMarket || String(tip.marketType || 'ML').toUpperCase();
  const sel = tip.selection || (side && toAugeSelection({ sport, marketId, marketType: tip.mtSourceMarket ? undefined
    : marketId, side, line: tip.mtSourceLine }));
  if (!sel) return { reason: 'no_superbt_market' };
  const want = wantedOutcome(sport, sel);
  for (const event of superbtEvents(db, sport, startMs - KICKOFF_TOL_MS, startMs + KICKOFF_TOL_MS)) {
    const orient = findOrientation(sport, event, tip.p1, tip.p2);
    if (!orient) continue;
    if (!(nowMs - Date.parse(event.last_seen_at) <= MAX_FEED_AGE_MS)) return { reason: 'superbt_price_stale' };
    const row = superbtRows(db, event)
      .find((r) => sameOutcome(mapOutcome(Number(r.market_id), r.specifier, Number(r.outcome_id), orient), want));
    if (!row) return { reason: 'no_superbt_price', eventId: event.event_id };
    const p = (1 + ev / 100) / odd;
    return { odd: row.odd, ev: (p * row.odd - 1) * 100, minOdd: (1 + minEvPct / 100) / p,
      capturedAt: event.last_seen_at, eventId: event.event_id };
  }
  return { reason: 'no_superbt_event' };
}

module.exports = { superbtEvents, superbtRows, priceTipAtSuperbt, BOOK };
