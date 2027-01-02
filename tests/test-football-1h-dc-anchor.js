'use strict';
const assert = require('assert');
const { scanFootball1HMarkets, compute1HProbs } = require('../lib/football-1h-model');
const { scanFootballMarkets } = require('../lib/football-mt-scanner');
const { scanBasketMarkets } = require('../lib/basket-mt-scanner');

const near = (a, b, eps = 1e-3) => Math.abs(a - b) < eps;

module.exports = function (t) {
  t.test('1H ML tip is pulled toward the devigged 1H price, like every other football market', () => {
    const lamH = 2.2, lamA = 0.5; // model loves the home side
    const raw = compute1HProbs(lamH, lamA).pH;
    const odds = { oddsHome: 2.6, oddsDraw: 2.2, oddsAway: 4.5 };
    const tips = scanFootball1HMarkets({
      pinMarkets1H: { ml: odds }, lamH, lamA, minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99,
    });
    const home = tips.find(x => x.market === '1h_ml' && x.side === 'home');
    const inv = [1 / 2.6, 1 / 2.2, 1 / 4.5];
    const fair = inv[0] / (inv[0] + inv[1] + inv[2]);
    assert.ok(home, 'home tip emitted');
    assert.ok(near(home.pModel, fair + 0.3 * (raw - fair)), `pModel ${home.pModel}`);
    assert.ok(near(home.pImplied, fair), `pImplied ${home.pImplied} should be the devigged ${fair}`);
  });

  t.test('double chance tip is anchored to the devigged DC prices', () => {
    const dc = { h_d: { odd: 1.25 }, d_a: { odd: 1.9 }, h_a: { odd: 1.3 } };
    const tips = scanFootballMarkets({
      pinMarkets: { dc }, trainedMarkets: { dc: { h_d: 0.95, d_a: 0.4, h_a: 0.7 } },
      minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99,
    });
    const hd = tips.find(x => x.market === 'doubleChance' && x.side === 'h_d');
    const sum = 1 / 1.25 + 1 / 1.9 + 1 / 1.3;
    const fair = 2 * (1 / 1.25) / sum; // each outcome sits in two of the three DC bets
    assert.ok(near(hd.pImplied, fair), `pImplied ${hd.pImplied} vs ${fair}`);
    assert.ok(near(hd.pModel, fair + 0.3 * (0.95 - fair)), `pModel ${hd.pModel}`);
  });

  t.test('football MT p_implied is the devigged price, not 1/odd', () => {
    const tips = scanFootballMarkets({
      pinMarkets: { totals: [{ line: 2.5, oddsOver: 1.9, oddsUnder: 1.95 }] },
      trainedMarkets: { ou: { '2.5': { over: 0.6, under: 0.4 } } },
      minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99,
    });
    const over = tips.find(x => x.side === 'over');
    assert.ok(near(over.pImplied, require('../lib/edge-shrink').devigTwoWay(1.9, 1.95)), `pImplied ${over.pImplied}`);
  });

  t.test('basket MT p_implied is the devigged price, not 1/odd', () => {
    const tips = scanBasketMarkets({
      pinMarkets: { totals: [{ line: 220.5, oddsOver: 1.80, oddsUnder: 2.02 }] },
      trainedMarkets: { totalMu: 230, totalSigma: 18, marginMu: 0, marginSigma: 12 },
      minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99, maxPerMatch: 0,
    });
    const over = tips.find(x => x.side === 'over');
    assert.ok(over, 'over tip emitted');
    assert.ok(near(over.pImplied, require('../lib/edge-shrink').devigTwoWay(1.8, 2.02)), `pImplied ${over.pImplied}`);
  });

  t.test('away AH tip shows the away line, not the stored home line', () => {
    const tips = scanFootballMarkets({
      pinMarkets: { handicaps: [{ line: 0.5, oddsHome: 1.6, oddsAway: 2.4 }] },
      trainedMarkets: { ah: { '0.5': { home: 0.5, away: 0.5 } } },
      minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99,
    });
    const away = tips.find(x => x.side === 'away');
    assert.strictEqual(away.line, 0.5); // settle reads the home line
    assert.strictEqual(away.displayLine, -0.5);
    assert.strictEqual(away.label, 'AH -0.5 away');
  });
};
