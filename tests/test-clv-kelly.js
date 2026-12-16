'use strict';
// lib/clv-kelly: stake multiplier from real-tip CLV, fair CLV once it has the sample, raw until then.

const { clvKellyMultiplier } = require('../lib/clv-kelly');

const rows = (n, odds, close) => Array.from({ length: n }, () => ({ odds, clv_odds: close }));

module.exports = function (t) {
  t.test('below minN fair closes, the raw CLV decides as before', () => {
    // raw CLV = 2.0/2.1 - 1 = -4.8% → severe; fair known for only 5 rows
    const r = clvKellyMultiplier(rows(25, 2.0, 2.1), { minN: 20, fairPctOf: (_, i) => (i < 5 ? 1 : null) });
    t.assert(r.clv_source === 'raw' && r.multiplier === 0 && r.n === 25, JSON.stringify(r));
  });

  t.test('with minN fair closes, the fair CLV decides: closing-price bets are negative, not neutral', () => {
    // bets exactly at the closing odd: raw 0% (neutral) but fair -2% (half a 4% margin) → 0.5x
    const r = clvKellyMultiplier(rows(25, 2.0, 2.0), { minN: 20, fairPctOf: () => -2 });
    t.assert(r.clv_source === 'fair' && r.multiplier === 0.5 && r.reason === 'negative_clv'
      && Math.abs(r.avg_clv_raw) < 1e-9 && r.n === 25, JSON.stringify(r));
  });

  t.test('too few settled tips stays neutral', () => {
    const r = clvKellyMultiplier(rows(10, 2.5, 2.0), { minN: 20, fairPctOf: () => 5 });
    t.assert(r.multiplier === 1 && r.reason === 'insufficient_sample', JSON.stringify(r));
  });

  t.test('positive fair CLV raises the stake to 1.2x', () => {
    const r = clvKellyMultiplier(rows(30, 2.2, 2.0), { minN: 20, fairPctOf: () => 3 });
    t.assert(r.multiplier === 1.2 && r.clv_source === 'fair', JSON.stringify(r));
  });
};
