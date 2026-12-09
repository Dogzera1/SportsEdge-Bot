'use strict';

// Pre-match ML is off for every sport unless <SPORT>_ML_PREMATCH_ENABLED=true (user decision
// 2026-12-09): live ML, MT markets and line-priced signal tips are untouched.
const assert = require('assert');
const { prematchMlBlocked } = require('../lib/constants');

module.exports = function runTests(t) {
  t.test('prematchMlBlocked: pre-match ML is blocked by default, shadow included', () => {
    assert.strictEqual(prematchMlBlocked('football', { market_type: 'ML', isShadow: 1 }, {}), true);
    assert.strictEqual(prematchMlBlocked('lol', {}, {}), true);
  });

  t.test('prematchMlBlocked: live ML, MT markets and signal tips pass', () => {
    assert.strictEqual(prematchMlBlocked('tennis', { market_type: 'ML', isLive: 1 }, {}), false);
    assert.strictEqual(prematchMlBlocked('tennis', { market_type: 'handicapGames' }, {}), false);
    assert.strictEqual(prematchMlBlocked('football', { market_type: 'ML', modelLabel: 'soft-vs-sharp' }, {}), false);
  });

  t.test('prematchMlBlocked: <SPORT>_ML_PREMATCH_ENABLED=true re-enables that sport only', () => {
    const env = { TABLETENNIS_ML_PREMATCH_ENABLED: 'true' };
    assert.strictEqual(prematchMlBlocked('tabletennis', { market_type: 'ML' }, env), false);
    assert.strictEqual(prematchMlBlocked('football', { market_type: 'ML' }, env), true);
  });
};
