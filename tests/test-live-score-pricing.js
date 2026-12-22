'use strict';
// Dota and Valorant live: P(series) already carries the score, so it must not be applied twice.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { mapProbFromLiveSeries, mapProbForScore, seriesWinProb } = require('../lib/cs-live-pricing');

module.exports = function (t) {
  t.test('mapProbFromLiveSeries: an even map at 1-0 in a Bo3 is a 75% series, not a stronger team', () => {
    assert.ok(Math.abs(mapProbFromLiveSeries(0.75, 3, { score1: 1, score2: 0 }) - 0.5) < 1e-6);
  });

  t.test('mapProbFromLiveSeries: inverts seriesWinProb at 1-2 in a Bo5', () => {
    const score = { score1: 1, score2: 2 };
    assert.ok(Math.abs(mapProbFromLiveSeries(seriesWinProb(0.62, 5, score), 5, score) - 0.62) < 1e-6);
  });

  t.test('mapProbForScore: live past 0-0 reads the series as conditioned on the score', () => {
    const p = mapProbForScore(0.75, 3, { isLive: true, score1: 1, score2: 0, momentum: 0.04 });
    assert.ok(Math.abs(p - 0.5) < 1e-6, `got ${p}`);
  });

  t.test('mapProbForScore: live at 0-0 keeps the pre-match inversion', () => {
    const p = mapProbForScore(0.648, 3, { isLive: true, score1: 0, score2: 0 });
    assert.ok(Math.abs(p - 0.6) < 1e-3, `got ${p}`);
  });

  t.test('mapProbForScore: pre-match ignores a leftover score', () => {
    const p = mapProbForScore(0.648, 3, { isLive: false, score1: 1, score2: 0 });
    assert.ok(Math.abs(p - 0.6) < 1e-3, `got ${p}`);
  });

  t.test('analyzeDotaMapTip records the tip as shadow whatever the env', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
    const body = src.slice(src.indexOf('async function analyzeDotaMapTip('));
    const payload = body.slice(body.indexOf("serverPost('/record-tip'"));
    assert.strictEqual(/isShadow:\s*([^,]+),/.exec(payload)[1].trim(), '1');
  });
};
