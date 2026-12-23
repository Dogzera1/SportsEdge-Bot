'use strict';
// LoL live: whose side the pre-match probability belongs to, and which maps the live one applies to.
const assert = require('assert');
const { predictLolMapWinner } = require('../lib/lol-map-model');
const live = require('../lib/cs-live-pricing');
const { priceSeriesFromLiveMap } = require('../lib/lol-series-model');
const { scanMarkets } = require('../lib/odds-markets-scanner');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const evenGame = (blue, red) => ({ hasLiveStats: true, gameTime: 600,
  blueTeam: { name: blue, totalGold: 15000 }, redTeam: { name: red, totalGold: 15000 } });

module.exports = function (t) {
  t.test('in a level game the favourite stays favourite on either side of the map', () => {
    const args = { baselineP: 0.65, pickTeam: 'T1', team1Name: 'T1' };
    const onBlue = predictLolMapWinner({ ...args, liveStats: evenGame('T1', 'Gen.G') }).p;
    const onRed = predictLolMapWinner({ ...args, liveStats: evenGame('Gen.G', 'T1') }).p;
    near(onBlue, 0.575);
    near(onRed, onBlue);
  });

  t.test('both teams of a live map add up to 1', () => {
    const liveStats = evenGame('Gen.G', 'T1');
    const t1 = predictLolMapWinner({ liveStats, baselineP: 0.65, pickTeam: 'T1', team1Name: 'T1' }).p;
    const gen = predictLolMapWinner({ liveStats, baselineP: 0.35, pickTeam: 'Gen.G', team1Name: 'T1' }).p;
    near(t1 + gen, 1);
  });

  t.test('a big lead on the current map says nothing about the next ones', () => {
    // 90% on map 1, even afterwards: 2-0 is 0.9 x 0.5, 0-2 is 0.1 x 0.5, a third map half of the time.
    const dist = live.mapScoreDistribution(0.5, 3, { pMapCurrent: 0.9 });
    near(dist['2-0'], 0.45); near(dist['2-1'], 0.25); near(dist['1-2'], 0.25); near(dist['0-2'], 0.05);
    near(live.totalMapsProb(0.5, 3, 2.5, { pMapCurrent: 0.9 }).over, 0.5);
  });

  t.test('at 1-0 the live map decides the sweep, the third map is priced at the base', () => {
    const dist = live.mapScoreDistribution(0.6, 3, { pMapCurrent: 0.2, score1: 1, score2: 0 });
    near(dist['2-0'], 0.2); near(dist['2-1'], 0.8 * 0.6); near(dist['1-2'], 0.8 * 0.4);
  });

  t.test('without a live map probability the distribution is the same as before', () => {
    const score = { score1: 1, score2: 0 };
    const same = live.mapScoreDistribution(0.6, 5, { ...score, pMapCurrent: 0.6 });
    for (const [k, p] of Object.entries(live.mapScoreDistribution(0.6, 5, score))) near(same[k], p);
  });

  t.test('map markets and the live series winner agree, momentum included', () => {
    const args = { pMapCurrent: 0.7, momentum: 0.1, score1: 0, score2: 1 };
    const exact = live.seriesWinProb(0.55, 5, args);
    const simulated = priceSeriesFromLiveMap({ pMapCurrent: 0.7, pMapBase: 0.55, bestOf: 5, setsA: 0, setsB: 1,
      momentum: 0.1, iters: 200000 });
    near(exact, simulated, 0.01);
  });

  t.test('scanMarkets passes the live map probability to the pricing', () => {
    const tips = scanMarkets({ markets: { totals: [{ line: 2.5, oddsOver: 1.9, oddsUnder: 1.9 }] }, pMap: 0.6,
      pMapCurrent: 0.9, bestOf: 3, pricingLib: live, minEv: -99 });
    near(tips.find((x) => x.side === 'under').pModelRaw, 0.9 * 0.6 + 0.1 * 0.4);
  });
};
