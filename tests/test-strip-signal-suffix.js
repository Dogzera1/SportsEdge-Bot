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
  t.test('pandaMapWinner: finished map → winner name by opponent id; other states unresolved', () => {
    const { pandaMapWinner } = require('../lib/match-id-resolver');
    const m = {
      opponents: [{ opponent: { id: 1, name: 'NAVI' } }, { opponent: { id: 2, name: 'FaZe' } }],
      games: [{ position: 1, status: 'finished', winner: { id: 2 } }, { position: 2, status: 'running', winner: null }],
    };
    assert.strictEqual(pandaMapWinner(m, 1).state, 'finished');
    assert.strictEqual(pandaMapWinner(m, 1).winner, 'FaZe');
    assert.strictEqual(pandaMapWinner(m, 2).state, 'in_progress');
    assert.strictEqual(pandaMapWinner(m, 3).state, 'not_found');
    assert.strictEqual(pandaMapWinner(m, 3).winner, null);
  });
  t.test('pandaMapWinner: forfeited map is not settled (books void it)', () => {
    const { pandaMapWinner } = require('../lib/match-id-resolver');
    const m = { status: 'finished', opponents: [{ opponent: { id: 1, name: 'A' } }, { opponent: { id: 2, name: 'B' } }],
      games: [{ position: 1, status: 'finished', forfeit: true, winner: { id: 2 } }] };
    assert.strictEqual(pandaMapWinner(m, 1).state, 'forfeit');
    assert.strictEqual(pandaMapWinner(m, 1).winner, null);
  });
  t.test('pandaMapWinner: map absent from a finished series → not_played; winner not an opponent → unmatched', () => {
    const { pandaMapWinner } = require('../lib/match-id-resolver');
    const m = { status: 'finished', opponents: [{ opponent: { id: 1, name: 'A' } }, { opponent: { id: 2, name: 'B' } }],
      games: [{ position: 1, status: 'finished', winner: { id: 9 } }] };
    assert.strictEqual(pandaMapWinner(m, 3).state, 'not_played');
    assert.strictEqual(pandaMapWinner(m, 1).state, 'unmatched');
  });
  t.test('stripSignalSuffix: plain and empty ids unchanged', () => {
    assert.strictEqual(stripSignalSuffix('ps_9'), 'ps_9');
    assert.strictEqual(stripSignalSuffix(''), '');
  });
};
