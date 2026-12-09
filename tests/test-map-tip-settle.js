'use strict';
// /settle eligibility of per-map esports tips (MAP<N>_WINNER). When the result endpoint resolved the
// map winner from per-map data (PandaScore games, HLTV, VLR) the series-sweep heuristic must not run:
// it read the map's own score ('1-0', '13-7') as a series score and voided map 2+ / stalled CS-Val.
const assert = require('assert');

module.exports = function (t) {
  const { classifyMapTipSettle } = require('../lib/market-tips-shadow');

  t.test('classifyMapTipSettle: per-map winner for map 2 settles by name, never voided', () => {
    assert.deepStrictEqual(classifyMapTipSettle(2, '1-0', 2), { eligible: true, voidReason: null });
  });
  t.test('classifyMapTipSettle: per-map round score (13-7) still eligible', () => {
    assert.deepStrictEqual(classifyMapTipSettle(1, '13-7', 1), { eligible: true, voidReason: null });
  });
  t.test('classifyMapTipSettle: series 2-0 sweep without per-map data voids map 3', () => {
    assert.deepStrictEqual(classifyMapTipSettle(3, '2-0', null), { eligible: true, voidReason: 'map_not_played' });
  });
  t.test('classifyMapTipSettle: non-sweep series score without per-map data is not settleable', () => {
    assert.deepStrictEqual(classifyMapTipSettle(2, '2-1', null), { eligible: false, voidReason: null });
  });
  t.test('classifyMapTipSettle: per-map result for another map falls back to the sweep rule', () => {
    assert.deepStrictEqual(classifyMapTipSettle(2, '2-1', 1), { eligible: false, voidReason: null });
  });
};
