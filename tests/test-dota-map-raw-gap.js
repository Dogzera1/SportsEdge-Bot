'use strict';
// The divergence guard reads the model before the Pinnacle blend: after it, a 48pp gap looks like 14pp.
const assert = require('assert');
const { mapRawGapPp, MAP_MAX_RAW_GAP_PP } = require('../lib/dota-map-model');
const { anchorTwoWay } = require('../lib/edge-shrink');

module.exports = function (t) {
  t.test('mapRawGapPp: tip #286 (5% vs 53% on team1) is over the limit, its blended gap is not', () => {
    const raw = mapRawGapPp(0.05, 1.82, 2.04);
    assert.ok(raw > 47 && raw < 49, `raw ${raw}`);
    assert.ok(raw > MAP_MAX_RAW_GAP_PP);
    const blended = mapRawGapPp(anchorTwoWay('dota2', 'ml', 0.05, 1.82, 2.04, {}), 1.82, 2.04);
    assert.ok(blended < 20, `blended ${blended}`);
  });

  t.test('mapRawGapPp: a 22pp disagreement stays under the limit, on either side', () => {
    assert.ok(mapRawGapPp(0.72, 1.9, 1.9) < MAP_MAX_RAW_GAP_PP);
    assert.ok(mapRawGapPp(0.28, 1.9, 1.9) < MAP_MAX_RAW_GAP_PP);
  });
};
