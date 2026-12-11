'use strict';

// VLR match ↔ Pinnacle pairing (names only) and Pinnacle series/map markets for the Valorant Lab header.
const { findPinnacle, oddsBlock } = require('../lib/cs-odds-pairing');
const { valSame, valMarkets } = require('../lib/val-odds');

const pin = (team1, team2, t1, t2) => ({
  id: 'pin_valorant_1642008704', team1, team2, time: '2026-12-11T09:00:00Z',
  odds: { t1: String(t1), t2: String(t2), bookmaker: 'Pinnacle', _fetchedAt: 1 },
});

module.exports = function (t) {
  t.test('findPinnacle valorant: reversed teams swap odds, matchupId parsed, no startAt needed', () => {
    const r = findPinnacle([pin('G2 Esports', 'Fnatic', 1.5, 2.6)], { team1: 'Fnatic', team2: 'G2', startAt: null },
      { same: valSame });
    t.assert(r && r.t1 === 2.6 && r.t2 === 1.5 && r.matchupId === 1642008704, JSON.stringify(r));
  });

  t.test('valSame: expandAlias pairs FNC with Fnatic but not different teams', () => {
    t.assert(valSame('FNC', 'Fnatic') === true);
    t.assert(valSame('G2 Esports', 'Fnatic') === false);
  });

  t.test('oddsBlock: augeLookup null yields auge null', async () => {
    const b = await oddsBlock({ pinMatches: [pin('G2 Esports', 'Fnatic', 1.5, 2.6)], team1: 'G2', team2: 'Fnatic',
      startAt: null, same: valSame, augeLookup: null });
    t.assert(b.auge === null && b.pinnacle && b.fair, JSON.stringify(b));
  });

  t.test('valMarkets: swap reorients odds and a rejecting map period is absent', async () => {
    const getHandicaps = async (id, period) => {
      if (period === 2) throw new Error('boom');
      return [{ line: -1.5, oddsHome: 2.2, oddsAway: 1.7 }];
    };
    const getTotals = async (id, period) => {
      if (period === 2) throw new Error('boom');
      return [{ line: 2.5, oddsOver: 1.9, oddsUnder: 1.9 }];
    };
    const r = await valMarkets({ matchupId: 1, swap: true, bestOf: 3, getHandicaps, getTotals });
    t.assert(r.series.handicaps[0].oddsT1 === 1.7 && r.series.handicaps[0].line === 1.5, JSON.stringify(r.series));
    t.assert(r.series.totals[0].fairOver > 0.49 && r.series.totals[0].fairOver < 0.51);
    t.assert(r.maps[1] && r.maps[3] && !('2' in r.maps), Object.keys(r.maps).join());
  });

  t.test('valMarkets: the main line (fair closest to 50%) comes first and is flagged (R24)', async () => {
    const getTotals = async () => [
      { line: 20.5, oddsOver: 1.55, oddsUnder: 2.5 },
      { line: 22.5, oddsOver: 2.4, oddsUnder: 1.58 },
      { line: 21.5, oddsOver: 1.94, oddsUnder: 1.9 },
    ];
    const r = await valMarkets({ matchupId: 1, bestOf: 1, getHandicaps: async () => [], getTotals });
    const tot = r.series.totals;
    t.assert(tot[0].line === 21.5 && tot[0].main === true, JSON.stringify(tot));
    t.assert(tot.length === 3 && tot.slice(1).every(x => x.main === false), JSON.stringify(tot));
  });
};
