'use strict';
// Dota map tips compare live game state with the Pinnacle map line: an old line is a phantom edge.
const assert = require('assert');
const { isMapLineFresh } = require('../lib/dota-map-model');

module.exports = function (t) {
  const now = Date.now();

  t.test('isMapLineFresh: accepts a line up to 3 min old', () => {
    assert.strictEqual(isMapLineFresh({ _fetchedAt: now - 2.9 * 60e3 }, now), true);
  });

  t.test('isMapLineFresh: rejects an older CDN copy', () => {
    assert.strictEqual(isMapLineFresh({ _fetchedAt: now - 12 * 60e3 }, now), false);
  });

  t.test('isMapLineFresh: rejects a line without a price time', () => {
    assert.strictEqual(isMapLineFresh({ t1: '2.11' }, now), false);
  });
};
