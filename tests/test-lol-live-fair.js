'use strict';
// LoL live fair-odds core (lib/lol-live-fair): Pinnacle de-vig → fair / minimum odd, freshness,
// and the move tracker that decides when the admin gets an alert.
const assert = require('assert');
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

module.exports = function (t) {
  const L = require('../lib/lol-live-fair');

  t.test('quoteLegs: fair probs sum to 1 and minOdd = 1.03 / fairP by default', () => {
    const q = L.quoteLegs(1.80, 2.10, {});
    near(q.fairP1 + q.fairP2, 1, 'sum');
    near(q.minOdd1, 1.03 / q.fairP1, 'minOdd1');
  });

  t.test('quoteLegs: SOFT_VS_SHARP_MIN_EV_LOL overrides the margin', () => {
    const q = L.quoteLegs(1.80, 2.10, { SOFT_VS_SHARP_MIN_EV_LOL: '5' });
    near(q.minOdd1, 1.05 / q.fairP1, 'minOdd1');
  });

  t.test('quoteLegs: invalid odd → null', () => {
    assert.strictEqual(L.quoteLegs(1.0, 2.1, {}), null);
  });

  t.test('quoteLegs: minOdd outside [1.20, 5.00] → null for that side', () => {
    const q = L.quoteLegs(1.01, 30, {});
    assert.strictEqual(q.minOdd1, null);
    assert.strictEqual(q.minOdd2, null);
  });

  t.test('isFresh: within 2 × refresh, stale and far-future rejected', () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    assert.strictEqual(L.isFresh(now - 3 * 60000, now, 2), true);
    assert.strictEqual(L.isFresh(now - 5 * 60000, now, 2), false);
    assert.strictEqual(L.isFresh(now + 5 * 60000, now, 2), false);
  });

  t.test('tracker: first sighting is baseline, ≥5pp move alerts toward the side that gained', () => {
    const tr = L.createMoveTracker();
    assert.strictEqual(tr.observe('m|series', 'm', 0.50), null);
    assert.strictEqual(tr.observe('m|series', 'm', 0.54), null);
    const up = tr.observe('m|series', 'm', 0.56);
    assert.strictEqual(up.side, 1);
    near(up.deltaPp, 6, 'deltaPp');
    assert.strictEqual(tr.observe('m|series', 'm', 0.50).side, 2);
  });

  t.test('tracker: at most 6 alerts per match on an oscillating line', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.50);
    let alerts = 0;
    for (let i = 0; i < 10; i++) if (tr.observe('m|series', 'm', i % 2 ? 0.50 : 0.60)) alerts++;
    assert.strictEqual(alerts, L.MAX_ALERTS_PER_MATCH);
    assert.strictEqual(L.MAX_ALERTS_PER_MATCH, 6);
  });
};
