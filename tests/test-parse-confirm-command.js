'use strict';
// /confirm reply parsing: stake, the odd actually taken (@odd) and the tip id the alert DM carries (#id).
const assert = require('assert');

module.exports = function (t) {
  const { parseConfirmCommand } = require('../lib/utils');

  t.test('parseConfirmCommand: stake, @odd and #id from the replied alert', () => {
    assert.deepStrictEqual(parseConfirmCommand('/confirm 2u @1.92', 'T1 vs Gen.G … #4821 …'),
      { action: 'placed', stake: 2, odd: 1.92, tipId: 4821 });
  });
  t.test('parseConfirmCommand: comma decimal odd, no stake, no id', () => {
    assert.deepStrictEqual(parseConfirmCommand('/confirm @1,90', 'x'),
      { action: 'placed', stake: null, odd: 1.9, tipId: null });
  });
  t.test('parseConfirmCommand: /skip keeps the tip id', () => {
    assert.deepStrictEqual(parseConfirmCommand('/skip', '#7'),
      { action: 'skipped', stake: null, odd: null, tipId: 7 });
  });
  t.test('parseConfirmCommand: odd ≤ 1 is rejected', () => {
    assert.strictEqual(parseConfirmCommand('/confirm @0.9', '').odd, null);
  });
};
