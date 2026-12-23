'use strict';
const assert = require('assert');
const { currentSeason } = require('../scripts/sync-football-data');

module.exports = function (t) {
  t.test('football-data season: starts in July', () => {
    assert.strictEqual(currentSeason(new Date('2026-12-23')), '2627');
    assert.strictEqual(currentSeason(new Date('2027-06-30')), '2627');
    assert.strictEqual(currentSeason(new Date('2027-07-01')), '2728');
  });
};
