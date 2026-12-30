'use strict';

const pinnacle = require('../lib/pinnacle');

/** Runs fn with Pinnacle answering, in its own format, the latest prices of the test DB; the network is never used. */
module.exports = async function withStoredPinnacle(db, fn) {
  const real = pinnacle.getMatchupMarkets;
  pinnacle.getMatchupMarkets = async (matchupId) => db.prepare(`SELECT * FROM pinnacle_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM pinnacle_odds WHERE matchup_id = ? GROUP BY period, type, line, side) AND odd > 1`)
    .all(matchupId).map((r) => ({ matchupId, period: r.period, type: r.type, status: 'open', prices: [{
      designation: r.side, points: r.line ?? undefined,
      price: r.odd >= 2 ? (r.odd - 1) * 100 : -100 / (r.odd - 1) }] }));
  try { return await fn(); } finally { pinnacle.getMatchupMarkets = real; }
};
