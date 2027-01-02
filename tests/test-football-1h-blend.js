/**
 * football-1h-model: 1H totals/BTTS model probabilities are anchored to the devigged Pinnacle line.
 */
const { scanFootball1HMarkets, compute1HProbs } = require('../lib/football-1h-model');

module.exports = function runTests(t) {
  t.test('1H totals pModel is blended 30/70 with the devigged line', () => {
    const prev = process.env.FOOTBALL_MT_EDGE_SHRINK;
    delete process.env.FOOTBALL_MT_EDGE_SHRINK;
    const tips = scanFootball1HMarkets({
      pinMarkets1H: { totals: [{ line: 0.5, oddsOver: 1.40, oddsUnder: 2.90 }] },
      lamH: 1.8, lamA: 1.4, minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99, maxPerMatch: 9,
    });
    if (prev !== undefined) process.env.FOOTBALL_MT_EDGE_SHRINK = prev;
    const raw = compute1HProbs(1.8, 1.4).totals['0.5'].over;
    const fair = require('../lib/edge-shrink').devigTwoWay(1.40, 2.90);
    const over = tips.find((x) => x.market === '1h_totals' && x.side === 'over');
    t.assert(over && Math.abs(over.pModel - (fair + 0.3 * (raw - fair))) < 1e-4, JSON.stringify(over));
  });
};
