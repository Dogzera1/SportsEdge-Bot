'use strict';
// Calibration of the points model: both sides of a line are one question, so they must add up to 1.
const assert = require('assert');
const { applyMarkovCalib } = require('../lib/tennis-markov-calib');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const GRID = [0.02, 0.15, 0.3, 0.5, 0.62, 0.85, 0.98];

module.exports = function (t) {
  t.test('over + under and home + away add up to 1', () => {
    for (const p of GRID) {
      near(applyMarkovCalib(p, 'totalGames', { side: 'over' }) + applyMarkovCalib(1 - p, 'totalGames', { side: 'under' }), 1);
      near(applyMarkovCalib(p, 'handicapGames', { side: 'home' })
        + applyMarkovCalib(1 - p, 'handicapGames', { side: 'away' }), 1);
    }
  });

  t.test('a stronger opinion of the model stays stronger, and gets closer to 50%', () => {
    for (const [market, side] of [['totalGames', 'over'], ['handicapGames', 'home']]) {
      const out = GRID.map((p) => applyMarkovCalib(p, market, { side }));
      for (let i = 1; i < out.length; i++) assert.ok(out[i] > out[i - 1], `${market} ${out.join(' ')}`);
      assert.ok(out[GRID.length - 1] < 0.95 && out[0] > 0.05);
    }
  });

  t.test('measured levels: 85% handicaps are ~70%, a 50/50 total leans under', () => {
    near(applyMarkovCalib(0.85, 'handicapGames', { side: 'home' }), 0.70, 0.02);
    near(applyMarkovCalib(0.5, 'handicapGames', { side: 'away' }), 0.5);
    near(applyMarkovCalib(0.5, 'totalGames', { side: 'over' }), 0.46, 0.01);
  });

  t.test('markets without a measured calibration and the kill switch leave the probability alone', () => {
    assert.strictEqual(applyMarkovCalib(0.8, 'aces', { side: 'over' }), 0.8);
    const prev = process.env.TENNIS_MARKOV_CALIB_DISABLED;
    process.env.TENNIS_MARKOV_CALIB_DISABLED = 'true';
    try {
      assert.strictEqual(applyMarkovCalib(0.8, 'totalGames', { side: 'over' }), 0.8);
    } finally {
      if (prev === undefined) delete process.env.TENNIS_MARKOV_CALIB_DISABLED;
      else process.env.TENNIS_MARKOV_CALIB_DISABLED = prev;
    }
  });
};
