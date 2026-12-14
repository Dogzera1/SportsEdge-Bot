'use strict';
// Esports MT scanners anchor the model probability toward the devigged Pinnacle line (shrink 0.3 by default).
const { scanMarkets } = require('../lib/odds-markets-scanner');
const { scanKills } = require('../lib/dota-extras-scanner');
const { scanCsRoundsMarkets } = require('../lib/cs-rounds-model');
const { scanValorantRoundsMarkets } = require('../lib/valorant-rounds-model');
const { scanKillsMarkets } = require('../lib/lol-kills-model');
const { devigTwoWay } = require('../lib/edge-shrink');

const close = (a, b) => Math.abs(a - b) < 0.002;
const blended = (raw, fair) => fair + 0.3 * (raw - fair);

module.exports = async function (t) {
  await t.test('esports MT: map totals pModel is anchored to the devigged line for cs', () => {
    const r = scanMarkets({
      markets: { totals: [{ line: 2.5, oddsOver: 2.2, oddsUnder: 1.7 }] },
      pMap: 0.5, bestOf: 3, minEv: -99, sport: 'cs',
      pricingLib: { totalMapsProb: () => ({ over: 0.25, under: 0.75 }) },
    });
    const u = r.find((x) => x.side === 'under');
    t.assert(u && close(u.pModel, blended(0.75, u.pImplied)), JSON.stringify(u));
    t.assert(u.pModelRaw === 0.75, `raw=${u && u.pModelRaw}`);
  });

  await t.test('esports MT: dota totalKills pModel is anchored to the devigged line', () => {
    const tips = scanKills({ totals: [{ line: 56.5, oddsOver: 1.95, oddsUnder: 1.86 }], mapNumber: 1,
      tuning: { killsMean: 50, killsStd: 8 }, minEv: -99 });
    const u = tips.find((x) => x.side === 'under');
    const raw = u && u.pModelRaw;
    t.assert(u && raw > 0.75 && close(u.pModel, blended(raw, u.pImplied)), JSON.stringify(u));
  });

  await t.test('esports MT: cs and valorant round markets are anchored to the devigged line', () => {
    const args = { pinMarkets: { totals: [{ line: 24.5, oddsOver: 1.9, oddsUnder: 1.9 }] }, pMap: 0.5,
      minEv: -99, maxEv: 999, minPmodel: 0 };
    for (const tips of [scanCsRoundsMarkets(args), scanValorantRoundsMarkets(args)]) {
      const o = tips.find((x) => x.side === 'over');
      t.assert(o && close(o.pImplied, 0.5) && close(o.pModel, blended(o.pModelRaw, 0.5)), JSON.stringify(o));
    }
  });

  await t.test('esports MT: lol kills pModel is anchored to the devigged line', () => {
    const tips = scanKillsMarkets({ pinTotals: [{ line: 27.5, oddsOver: 1.9, oddsUnder: 1.9 }], minEv: -99,
      maxEv: 999, minPModel: 0, maxPModel: 1, predict: { pOver: () => 0.8, pUnder: () => 0.2 } });
    const o = tips.find((x) => x.side === 'over');
    const fair = devigTwoWay(1.9, 1.9);
    t.assert(o && close(o.pModel, blended(0.8, fair)) && o.pModelRaw === 0.8, JSON.stringify(o));
  });
};
