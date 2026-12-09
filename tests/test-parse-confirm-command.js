'use strict';
// /confirm reply parsing: stake, the odd actually taken (@odd) and the tip id the alert DM carries (#id).
const assert = require('assert');

module.exports = function (t) {
  const { parseConfirmCommand } = require('../lib/utils');

  t.test('parseConfirmCommand: stake, @odd and #id from the replied alert', () => {
    assert.deepStrictEqual(parseConfirmCommand('/confirm 2u @1.92', 'Justa 1.79 · Pinnacle há 40s · #4821'),
      { action: 'placed', stake: 2, odd: 1.92, tipId: 4821 });
  });
  t.test('parseConfirmCommand: comma decimal odd, no stake, no id', () => {
    assert.deepStrictEqual(parseConfirmCommand('/confirm @1,90', 'x'),
      { action: 'placed', stake: null, odd: 1.9, tipId: null });
  });
  t.test('parseConfirmCommand: /skip keeps the tip id', () => {
    assert.deepStrictEqual(parseConfirmCommand('/skip', 'há 5s · #7'),
      { action: 'skipped', stake: null, odd: null, tipId: 7 });
  });
  t.test('parseConfirmCommand: a bare #n elsewhere in the DM is not a tip id', () => {
    assert.strictEqual(parseConfirmCommand('/confirm', 'T1 vs Gen.G — tip #3 do dia').tipId, null);
  });
  t.test('parseConfirmCommand: odd ≤ 1 is rejected', () => {
    assert.strictEqual(parseConfirmCommand('/confirm @0.9', '').odd, null);
  });
};
