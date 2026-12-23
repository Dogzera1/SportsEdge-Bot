'use strict';
const assert = require('assert');
const lm = require('../lib/lol-model');
const { withRealDb } = require('./real-db');

module.exports = (t) => withRealDb(t, (db) => {
  t.test('_formSubModel: no asOfDate is the same as null', () => {
    const a = lm._formSubModel(db, 'T1', 'Gen.G', null);
    const b = lm._formSubModel(db, 'T1', 'Gen.G', null, null);
    assert.deepStrictEqual({ pA: a.pA, conf: a.confidence }, { pA: b.pA, conf: b.confidence });
  });

  t.test('_formSubModel: a date in the past never has more form than today', () => {
    const now = lm._formSubModel(db, 'T1', 'Gen.G', null);
    const past = lm._formSubModel(db, 'T1', 'Gen.G', null, '2022-02-01 00:00:00');
    assert.ok(past.confidence <= now.confidence + 1e-9, `${past.confidence} > ${now.confidence}`);
  });
});
