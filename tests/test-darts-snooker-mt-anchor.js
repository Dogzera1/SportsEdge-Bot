'use strict';
// Darts/snooker MT priced a raw model straight into EV; the Pinnacle anchor keeps 30% of the gap.
const { scanDartsMarkets } = require('../lib/darts-mt-scanner');
const { scanSnookerMarkets } = require('../lib/snooker-mt-scanner');

module.exports = function (t) {
  const pin = { handicaps: [{ line: -1.5, oddsHome: 2.6, oddsAway: 1.5 }], totals: [] };
  for (const [name, scan] of [['darts', scanDartsMarkets], ['snooker', scanSnookerMarkets]]) {
    t.test(`${name} MT handicap is anchored to the devigged line, raw kept apart`, () => {
      const tips = scan({ pinMarkets: pin, pModelT1: 0.9, bestOf: 7, minEv: 0, maxEv: 999, minPmodel: 0 });
      const t1 = tips.find((x) => x.side === 'team1');
      t.assert(t1, 'team1 tip expected');
      const fair = require('../lib/edge-shrink').devigTwoWay(2.6, 1.5);
      t.assert(Math.abs(t1.pModel - (fair + 0.3 * (t1.pModelRaw - fair))) < 0.002, JSON.stringify(t1));
      t.assert(t1.pModelRaw > t1.pModel, 'raw model probability kept in pModelRaw');
    });
  }
};
