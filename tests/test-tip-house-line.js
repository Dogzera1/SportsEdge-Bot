'use strict';
// Every tip message says which of the user's books the odd is from (user request 2026-12-30).
const { replaceDmPrice } = require('../lib/tip-message-builder');
const { mtShadowText, liveFairShadowText } = require('../lib/shadow-dm');

const match = { team1: 'A', team2: 'B', league: 'L', time: '2026-12-31T00:00:00Z' };
const tip = { market: 'total', side: 'over', line: 2.5, odd: 1.9, ev: 4, label: 'Over 2.5' };
const market = (sport, extra = {}, isLive = false) => mtShadowText({ sport, match, tip: { ...tip, ...extra },
  stakeUnits: 1, isLive });

module.exports = function (t) {
  t.test('house line: names auge or SuperBT on every pre-match tip', () => {
    for (const text of [market('basket', { augeMinOdd: 1.88 }), market('hockey_reg_svs'), market('football_women'),
      replaceDmPrice('Tip @ 2\nEV: +10%', { augeFromOdd: 2, odds: 1.9, ev: 4.5, augePinnacleOdd: 2 })]) {
      t.assert(/🏦 Casa: \*auge\*/.test(text), text);
    }
    const nba = market('nba_props', { book: 'SuperBT', minOdd: 1.83, note: 'n' });
    t.assert(/🏦 Casa: \*SuperBT\*/.test(nba) && !/Pinnacle/.test(nba), nba);
  });

  t.test('house line: without a price from the user books it says so, and never names one as confirmed', () => {
    const live = liveFairShadowText({ sport: 'cs', team1: 'A', team2: 'B', marketLabel: 'Série', pick: 'A', minOdd: 1.9,
      fairP: 0.55, stake: '1u' });
    for (const text of [live, market('cs', {}, true), replaceDmPrice('Tip @ 2', { odds: 2 })]) {
      t.assert(/🏦 Casa: \*a conferir\*/.test(text) && text.split('🏦').length === 2, text);
    }
  });
};
