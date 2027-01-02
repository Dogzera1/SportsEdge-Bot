/**
 * basket-mt-scanner: total/spread model probabilities are anchored to the devigged Pinnacle line.
 */
const { scanBasketMarkets, _normalCdf } = require('../lib/basket-mt-scanner');

module.exports = function runTests(t) {
  t.test('basket total over pModel is blended 30/70 with the devigged line, raw kept', () => {
    const prev = process.env.BASKET_MT_EDGE_SHRINK;
    delete process.env.BASKET_MT_EDGE_SHRINK;
    const tips = scanBasketMarkets({
      pinMarkets: { totals: [{ line: 220.5, oddsOver: 1.95, oddsUnder: 1.87 }] },
      trainedMarkets: { totalMu: 228, totalSigma: 12, marginMu: 0, marginSigma: 12 },
      minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99, maxPerMatch: 0,
    });
    if (prev !== undefined) process.env.BASKET_MT_EDGE_SHRINK = prev;
    const raw = 1 - _normalCdf((220.5 - 228) / 12);
    const fair = require('../lib/edge-shrink').devigTwoWay(1.95, 1.87);
    const over = tips.find((x) => x.market === 'total' && x.side === 'over');
    t.assert(over && Math.abs(over.pModel - (fair + 0.3 * (raw - fair))) < 1e-4, JSON.stringify(over));
    t.assert(Math.abs(over.pModelRaw - raw) < 1e-4, 'raw kept');
  });
};
