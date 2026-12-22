'use strict';
// With the live score on Dota matches, the series price already carries it: it must not be applied twice.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { mapProbFromLiveSeries, seriesWinProb } = require('../lib/cs-live-pricing');

module.exports = function (t) {
  t.test('mapProbFromLiveSeries: an even map at 1-0 in a Bo3 is a 75% series, not a stronger team', () => {
    assert.ok(Math.abs(mapProbFromLiveSeries(0.75, 3, { score1: 1, score2: 0 }) - 0.5) < 1e-6);
  });

  t.test('mapProbFromLiveSeries: inverts seriesWinProb at 1-2 in a Bo5', () => {
    const score = { score1: 1, score2: 2 };
    assert.ok(Math.abs(mapProbFromLiveSeries(seriesWinProb(0.62, 5, score), 5, score) - 0.62) < 1e-6);
  });

  t.test('analyzeDotaMapTip records the tip as shadow whatever the env', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
    const body = src.slice(src.indexOf('async function analyzeDotaMapTip('));
    const payload = body.slice(body.indexOf("serverPost('/record-tip'"));
    assert.strictEqual(/isShadow:\s*([^,]+),/.exec(payload)[1].trim(), '1');
  });
};
