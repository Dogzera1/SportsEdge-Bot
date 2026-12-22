'use strict';
// Live handicap/total tips need a recent Pinnacle price; pre-match tips only record how old it was.
const assert = require('assert');
const { isLivePriceFresh, stampPricedAt } = require('../lib/market-price-age');
const { logShadowTip } = require('../lib/market-tips-shadow');
const { seedDb } = require('./test-mt-shadow-settle-guards').helpers;

const MIN = 60e3;
const match = { team1: 'Atalanta', team2: 'Genoa' };
const tip = (ageMin) => ({ market: 'totals', line: 2.5, side: 'over', odd: 2.1, pModel: 0.5, ev: 5,
  ...(ageMin == null ? {} : { pricedAtMs: Date.now() - ageMin * MIN }) });
const record = (ageMin, isLive, meta) => {
  const db = seedDb();
  const written = logShadowTip(db, { sport: 'football', match, tip: tip(ageMin), isLive, meta });
  return { written, meta: JSON.parse(db.prepare('SELECT meta_json FROM market_tips_shadow').get()?.meta_json || 'null') };
};

module.exports = function (t) {
  t.test('isLivePriceFresh: up to 3 min passes; older or unknown does not', () => {
    const now = Date.now();
    assert.deepStrictEqual([now - 2.9 * MIN, now - 3.1 * MIN, null, undefined].map(ts => isLivePriceFresh(ts, now)),
      [true, false, false, false]);
  });

  t.test('stampPricedAt: marks both the promotable and the shadow tips', () => {
    const scan = stampPricedAt({ promotable: [{}], shadow: [{}] }, { pricedAtMs: 5 });
    assert.deepStrictEqual(scan, { promotable: [{ pricedAtMs: 5 }], shadow: [{ pricedAtMs: 5 }] });
  });

  t.test('stampPricedAt: markets without a price time leave the tip without age', () => {
    assert.strictEqual(isLivePriceFresh(stampPricedAt([{}], {})[0].pricedAtMs), false);
  });

  t.test('logShadowTip: records a live tip with a recent price', () => {
    assert.ok(record(1, true).written);
  });

  t.test('logShadowTip: refuses a live tip with an old price', () => {
    assert.strictEqual(record(12, true).written, false);
  });

  t.test('logShadowTip: refuses a live tip without a price time', () => {
    assert.strictEqual(record(null, true).written, false);
  });

  t.test('logShadowTip: pre-match, records an old price with its age and keeps the caller meta', () => {
    const r = record(12, false, { mapNumber: 1 });
    assert.ok(r.written);
    assert.strictEqual(r.meta.mapNumber, 1);
    assert.ok(Math.abs(r.meta.price_age_s - 720) <= 2, `got ${r.meta.price_age_s}`);
  });

  t.test('logShadowTip: pre-match without a price time is still recorded', () => {
    assert.ok(record(null, false).written);
  });
};
