'use strict';

/**
 * odds-history-keep.js — events whose whole odds history must survive the 14-day compaction
 * and the 60-day purge (compactOldEvents / purgeOldEvents in lib/pinnacle-snapshot-store and lib/betby-snapshot-store).
 *
 * npm run eval reads, for each recorded tip, the last Pinnacle price before the tip's own start (lib/fair-close) and
 * the auge price at the moment it was sent (lib/auge-quote). Compaction keeps neither: only the last row before the
 * event's start as the feed last reported it.
 */

const { pickFromTip, pickFromMarketTip, resolveMatchup } = require('./fair-close');
const { quoteTipRow, quoteMarketTipRow } = require('./auge-quote');

const _rows = (db, table) => db.prepare(`SELECT * FROM ${table} WHERE COALESCE(archived, 0) = 0`).all();

/** Pinnacle matchup ids of every non-archived tip and market tip. OLAP: one lookup per tip. */
function pinnacleEventsOfTips(db) {
  const picks = [..._rows(db, 'tips').map(pickFromTip), ..._rows(db, 'market_tips_shadow').map(pickFromMarketTip)];
  return [...new Set(picks.map((p) => p && resolveMatchup(db, p)?.matchupId).filter(Boolean))];
}

/** auge event ids of non-archived tips and market tips in a market auge offers, sent before or after kickoff. */
function augeEventsOfTips(db) {
  const quotes = [..._rows(db, 'tips').map((t) => quoteTipRow(db, t)),
    ..._rows(db, 'market_tips_shadow').map((m) => quoteMarketTipRow(db, m))];
  return [...new Set(quotes.map((q) => q?.eventId).filter(Boolean))];
}

module.exports = { pinnacleEventsOfTips, augeEventsOfTips };
