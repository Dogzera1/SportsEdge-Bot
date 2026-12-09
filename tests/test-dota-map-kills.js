'use strict';
// Dota per-map total kills settle (lib/dota-map-kills): OpenDota proMatches → kills of map N.
const assert = require('assert');

const T0 = Date.parse('2026-12-09T10:00:00Z') / 1000;
const pm = (id, series, startOff, rad, dire, rs, ds) => ({
  match_id: id, series_id: series, start_time: T0 + startOff, radiant_name: rad, dire_name: dire,
  radiant_score: rs, dire_score: ds,
});
// Xtreme vs 1win: map 1 = 44 kills (10:55), map 2 = 32 kills (11:58); another series in between.
const PRO = [
  pm(3, 777, 7080, 'Xtreme Gaming', '1win', 20, 12),
  pm(9, 555, 5000, 'Team Spirit Academy', 'Legends Gaming', 30, 22),
  pm(2, 777, 3300, 'Xtreme Gaming', '1win', 30, 14),
];
const tip = (o) => ({ team1: '1W', team2: 'Xtreme', meta_json: '{"mapNumber":1}', match_start_at: '2026-12-09T11:00:00.000Z',
  created_at: '2026-12-09 02:36:21', ...o });

module.exports = function (t) {
  const K = require('../lib/dota-map-kills');

  t.test('mapKills: map 1 of the series, team order and short names (1W → 1win) do not matter', () => {
    const r = K.mapKills(PRO, tip());
    assert.deepStrictEqual(r, { kills: 44, matchId: 2 });
  });

  t.test('mapKills: map 2 is the second game of the series by start_time', () => {
    assert.strictEqual(K.mapKills(PRO, tip({ meta_json: '{"mapNumber":2}' })).kills, 32);
  });

  t.test('mapKills: map not played (yet) → null', () => {
    assert.strictEqual(K.mapKills(PRO, tip({ meta_json: '{"mapNumber":3}' })), null);
  });

  t.test('mapKills: the same pair in a series outside the match window is ignored', () => {
    const old = [pm(1, 111, -3 * 86400, 'Xtreme Gaming', '1win', 40, 40)];
    assert.strictEqual(K.mapKills(old, tip()), null);
  });

  t.test('mapKills: other teams never match', () => {
    assert.strictEqual(K.mapKills(PRO, tip({ team1: 'Spirit', team2: 'Liquid' })), null);
  });

  t.test('outcome: under/over against the line', () => {
    assert.strictEqual(K.outcome('under', 52.5, 44), 'win');
    assert.strictEqual(K.outcome('over', 52.5, 44), 'loss');
    assert.strictEqual(K.outcome('over', 44, 44), 'void');
  });
};
