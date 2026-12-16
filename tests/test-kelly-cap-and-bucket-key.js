'use strict';

// KELLY_PRODUCT_CAP_FRAC can only tighten the 0.15 product cap; bucket-skip keys are spelling-insensitive.
const { kellyProductCap } = require('../lib/utils');
const { bucketSkipKey } = require('../lib/gates-runtime-state');

function withCapEnv(value, fn) {
  const prev = process.env.KELLY_PRODUCT_CAP_FRAC;
  if (value == null) delete process.env.KELLY_PRODUCT_CAP_FRAC; else process.env.KELLY_PRODUCT_CAP_FRAC = value;
  try { return fn(); } finally {
    if (prev == null) delete process.env.KELLY_PRODUCT_CAP_FRAC; else process.env.KELLY_PRODUCT_CAP_FRAC = prev;
  }
}

module.exports = function (t) {
  t.test('kelly product cap: env above 0.15 is ignored', () => {
    t.assert(withCapEnv('0.40', kellyProductCap) === 0.15);
  });
  t.test('kelly product cap: env below 0.15 tightens it', () => {
    t.assert(withCapEnv('0.08', kellyProductCap) === 0.08);
  });
  t.test('kelly product cap: unset or invalid env falls back to 0.15', () => {
    t.assert(withCapEnv(null, kellyProductCap) === 0.15);
    t.assert(withCapEnv('abc', kellyProductCap) === 0.15);
  });
  t.test('bucket-skip key: camelCase, snake and stripped spellings match', () => {
    const k = bucketSkipKey('handicapGames');
    t.assert(k === bucketSkipKey('HANDICAP_GAMES') && k === bucketSkipKey('HANDICAPGAMES'), k);
  });
};
