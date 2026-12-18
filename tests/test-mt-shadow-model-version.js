'use strict';

// logShadowTip stamps the caller's model version (basket: basket_ratings_v1), else the shared default.
const { logShadowTip } = require('../lib/market-tips-shadow');
const { seedDb } = require('./test-mt-shadow-settle-guards').helpers;

const tip = { market: 'handicap', line: 6.5, side: 'team2', odd: 2.33, pModel: 0.5, ev: 8 };
const version = (db) => db.prepare('SELECT model_version FROM market_tips_shadow').get().model_version;

module.exports = function (t) {
  t.test('a basket row carries the pricing model version passed by the caller', () => {
    const db = seedDb();
    logShadowTip(db, { sport: 'basket', match: { team1: 'Philadelphia 76ers', team2: 'Dallas Mavericks' }, tip,
      modelVersion: 'basket_ratings_v1' });
    t.assert(version(db) === 'basket_ratings_v1', `got ${version(db)}`);
  });

  t.test('without a caller version the shared stamp is kept', () => {
    const db = seedDb();
    const prev = process.env.MARKET_TIP_MODEL_VERSION;
    delete process.env.MARKET_TIP_MODEL_VERSION;
    try {
      logShadowTip(db, { sport: 'football', match: { team1: 'Atalanta', team2: 'Genoa' }, tip });
      t.assert(version(db) === 'v2_virtual_matchup_fix', `got ${version(db)}`);
    } finally {
      if (prev != null) process.env.MARKET_TIP_MODEL_VERSION = prev;
    }
  });
};
