'use strict';
const assert = require('assert');
const { replaceDmStake } = require('../lib/tip-message-builder');

const fmt = (u) => `${String(u).replace(/u$/i, '')}u (R$${(parseFloat(u) * 2).toFixed(2)})`;

module.exports = function (t) {
  t.test('the DM shows the stake the server recorded after a portfolio cut', () => {
    const msg = `TIP\n💵 Stake: *${fmt('2u')}*\nEV +5%`;
    const out = replaceDmStake(msg, { stake: '1u', stakeAdjustedFrom: '2u' }, fmt);
    assert.ok(out.includes(fmt('1u')) && !out.includes(fmt('2u')), out);
  });

  t.test('an unchanged stake leaves the DM as it was', () => {
    const msg = `💵 Stake: *${fmt('2u')}*`;
    assert.strictEqual(replaceDmStake(msg, { stake: '2u' }, fmt), msg);
  });
};
