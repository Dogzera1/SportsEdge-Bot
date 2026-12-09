'use strict';
// Signal tips (lol-live-fair, soft-vs-sharp) append "::<tag>::<n>" to the matchId so several alerts
// on one match stay distinct rows; settle endpoints must look the result up by the base id.
const assert = require('assert');

module.exports = function (t) {
  const { stripSignalSuffix } = require('../lib/match-id-resolver');

  t.test('stripSignalSuffix: map livefair id keeps the _MAP<N> part', () => {
    assert.strictEqual(stripSignalSuffix('ps_9_MAP2::livefair::3'), 'ps_9_MAP2');
  });
  t.test('stripSignalSuffix: softvssharp series id → base id', () => {
    assert.strictEqual(stripSignalSuffix('ps_9::softvssharp::t1'), 'ps_9');
  });
  t.test('parsePandaResultId: suffix stripped, map number and base id split', () => {
    const { parsePandaResultId } = require('../lib/match-id-resolver');
    assert.deepStrictEqual(parsePandaResultId('ps_9_MAP2::livefair::3'),
      { rawId: 'ps_9_MAP2', mapN: 2, baseId: 'ps_9' });
    assert.deepStrictEqual(parsePandaResultId('dota2_ps_5'), { rawId: 'dota2_ps_5', mapN: null, baseId: 'dota2_ps_5' });
    assert.deepStrictEqual(parsePandaResultId(undefined), { rawId: '', mapN: null, baseId: '' });
  });
  t.test('stripSignalSuffix: plain and empty ids unchanged', () => {
    assert.strictEqual(stripSignalSuffix('ps_9'), 'ps_9');
    assert.strictEqual(stripSignalSuffix(''), '');
  });
};
