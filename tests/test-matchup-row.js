'use strict';
const assert = require('assert');
const { findMatchupRow } = require('../lib/matchup-row');

const row = (id, team1, team2, time) => ({ id, team1, team2, time });
const DAY1 = '2027-01-16T16:00:00Z';
const DAY5 = '2027-01-20T16:00:00Z';

module.exports = function (t) {
  t.test('the full name wins over a name that only contains it', () => {
    const rows = [row(1, 'Torino (Corners)', 'Milan (Corners)', DAY1), row(2, 'Torino', 'Milan', DAY1)];
    assert.strictEqual(findMatchupRow(rows, 'Torino', 'Milan', DAY1).row.id, 2);
  });

  t.test('an academy or a market listing is never the main team', () => {
    const rows = [row(1, 'Spirit Academy', 'NAVI Junior', DAY1), row(2, 'Torino (Corners)', 'Milan (Corners)', DAY1)];
    assert.strictEqual(findMatchupRow(rows, 'Spirit', 'NAVI', DAY1), null);
    assert.strictEqual(findMatchupRow(rows, 'Torino', 'Milan', DAY1), null);
  });

  t.test('a pair listed twice: the row of this start; days away is another match', () => {
    const rows = [row(1, 'G2', 'Fnatic', DAY1), row(2, 'Fnatic', 'G2', DAY5)];
    assert.deepStrictEqual(findMatchupRow(rows, 'G2', 'Fnatic', DAY5), { row: rows[1], swapped: true });
    assert.strictEqual(findMatchupRow(rows, 'G2', 'Fnatic', '2027-02-10T16:00:00Z'), null);
    assert.strictEqual(findMatchupRow(rows, 'G2', 'Fnatic').row.id, 1);
  });

  t.test('org words and accents still match, names without latin letters do not match everything', () => {
    const rows = [row(1, '???', '你好', DAY1), row(2, 'Team Liquid', 'Leviatán', DAY1)];
    assert.deepStrictEqual(findMatchupRow(rows, 'Leviatan', 'Liquid', DAY1), { row: rows[1], swapped: true });
  });
};
