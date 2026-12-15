'use strict';
// One LoL map-momentum resolver: env tier > env global > refitted default 0.10, tier from lib/league-tier.
const { lolMapMomentum } = require('../lib/lol-series-model');

module.exports = function (t) {
  t.test('lolMapMomentum: tier env beats global, default is the May-2026 refit', () => {
    t.assert(lolMapMomentum('LCK', {}) === 0.10);
    t.assert(lolMapMomentum('LCK', { LOL_MOMENTUM: '0.05' }) === 0.05);
    t.assert(lolMapMomentum('LCK', { LOL_MOMENTUM: '0.05', LOL_MOMENTUM_TIER1: '0.2' }) === 0.2);
    t.assert(lolMapMomentum('LCK Challengers League', { LOL_MOMENTUM_TIER1: '0.2' }) === 0.10,
      'Challengers is not tier1');
  });
};
