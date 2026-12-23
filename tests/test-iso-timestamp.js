'use strict';
const assert = require('assert');
const { toIsoTimestamp, hasStarted } = require('../lib/utils');

module.exports = function (t) {
  t.test('epoch seconds (PandaScore/Pinnacle style) become the same instant as epoch ms', () => {
    assert.strictEqual(toIsoTimestamp(1797350799), toIsoTimestamp(1797350799000));
    assert.strictEqual(toIsoTimestamp(1797350799000), '2026-12-15T16:06:39.000Z');
  });

  t.test('an ISO string with an offset is stored in UTC', () => {
    assert.strictEqual(toIsoTimestamp('2026-12-15T18:00:00-03:00'), '2026-12-15T21:00:00.000Z');
  });

  t.test('a zoneless SQLite-style time (ESPN basket/soccer startIso) is read as UTC', () => {
    assert.strictEqual(toIsoTimestamp('2026-12-16 01:00'), '2026-12-16T01:00:00.000Z');
  });

  t.test('hasStarted: past start yes, future, missing or unreadable start no', () => {
    const now = Date.parse('2026-12-15T19:16:00Z');
    assert.strictEqual(hasStarted('2026-12-15T18:04:14Z', now), true);
    assert.strictEqual(hasStarted('2026-12-15 18:04:14', now), true);
    assert.strictEqual(hasStarted('2026-12-15T19:30:00Z', now), false);
    assert.strictEqual(hasStarted(null, now), false);
    assert.strictEqual(hasStarted('TBD', now), false);
  });

  t.test('a missing or unparseable time is null', () => {
    assert.strictEqual(toIsoTimestamp(undefined), null);
    assert.strictEqual(toIsoTimestamp(''), null);
    assert.strictEqual(toIsoTimestamp('TBD'), null);
    assert.strictEqual(toIsoTimestamp(0), null);
  });
};
