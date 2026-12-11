'use strict';

// HLTV match ↔ Pinnacle (/cs-matches) and auge.bet odds for the CS Lab header (display-only).
const { findPinnacle, oddsBlock, isBettable } = require('../lib/cs-odds-pairing');

const START = '2026-12-11T09:00:00.000Z';
const pin = (team1, team2, t1, t2, time = '2026-12-11T09:00:00Z') => ({
  id: 'pin_cs_1', team1, team2, time, odds: { t1: String(t1), t2: String(t2), bookmaker: 'Pinnacle', _fetchedAt: 1 },
});

module.exports = function (t) {
  t.test("findPinnacle: HLTV '1win' pairs with Pinnacle '1W'", () => {
    const r = findPinnacle([pin('Vitality', '1W', 1.131, 6.68)], { team1: 'Vitality', team2: '1win', startAt: START });
    t.assert(r && r.t1 === 1.131 && r.t2 === 6.68, JSON.stringify(r));
  });

  t.test('findPinnacle: reversed names swap t1/t2', () => {
    const r = findPinnacle([pin('1W', 'Vitality', 6.68, 1.131)], { team1: 'Vitality', team2: '1win', startAt: START });
    t.assert(r && r.t1 === 1.131 && r.t2 === 6.68, JSON.stringify(r));
  });

  t.test('findPinnacle: kickoff 7h apart is not the same match', () => {
    const r = findPinnacle([pin('Vitality', '1W', 1.131, 6.68, '2026-12-11T16:00:00Z')],
      { team1: 'Vitality', team2: '1win', startAt: START });
    t.assert(r === null, JSON.stringify(r));
  });

  t.test('oddsBlock: auge only → no fair price, still bettable', async () => {
    const b = await oddsBlock({ pinMatches: [], team1: 'Vitality', team2: '1win', startAt: START,
      augeLookup: async () => ({ bookmaker: 'auge', t1: 1.2, t2: 4.5 }) });
    t.assert(b.pinnacle === null && b.fair === null, JSON.stringify(b));
    t.assert(b.auge.t1 === 1.2 && b.auge.vsFairPct1 === null && isBettable(b), JSON.stringify(b));
  });

  t.test('oddsBlock: auge % vs Pinnacle fair price', async () => {
    const b = await oddsBlock({ pinMatches: [pin('Vitality', '1W', 1.5, 2.6)], team1: 'Vitality', team2: '1win',
      startAt: START, augeLookup: async () => ({ bookmaker: 'auge', t1: 1.6, t2: 2.5 }) });
    const want1 = Math.round((1.6 * b.fair.p1 - 1) * 1000) / 10;
    t.assert(b.fair.p1 > 0.6 && b.fair.p1 < 0.65 && Math.abs(b.fair.p1 + b.fair.p2 - 1) < 1e-9, JSON.stringify(b.fair));
    t.assert(b.auge.vsFairPct1 === want1, `${b.auge.vsFairPct1} vs ${want1}`);
  });

  t.test('oddsBlock: Pinnacle block carries when the odds were fetched', async () => {
    const b = await oddsBlock({ pinMatches: [pin('Vitality', '1W', 1.131, 6.68)], team1: 'Vitality', team2: '1win',
      startAt: START, augeLookup: async () => null });
    t.assert(b.pinnacle.fetchedAt === 1, JSON.stringify(b.pinnacle));
  });

  t.test('oddsBlock: auge lookup failure → auge null', async () => {
    const b = await oddsBlock({ pinMatches: [pin('Vitality', '1W', 1.131, 6.68)], team1: 'Vitality', team2: '1win',
      startAt: START, augeLookup: async () => { throw new Error('HTTP 403'); } });
    t.assert(b.auge === null && b.pinnacle.t1 === 1.131 && isBettable(b), JSON.stringify(b));
  });
};
