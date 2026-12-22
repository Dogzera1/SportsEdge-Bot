'use strict';
// A Dota series at 1-0 was priced as 0-0: /dota-matches never copied the PandaScore score to the Pinnacle match.
const assert = require('assert');
const { teamOrder, mergePandaMatch } = require('../lib/panda-score-merge');

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const panda = (team1, team2, score1, score2) => ({ team1, team2, score1, score2, format: 'Bo3', _psId: '77' });

module.exports = function (t) {
  t.test('mergePandaMatch: copies the score when both feeds list the teams in the same order', () => {
    const om = { team1: 'Team Spirit', team2: 'Tundra' };
    mergePandaMatch(om, [panda('Spirit', 'Tundra Esports', 1, 0)], norm);
    assert.deepStrictEqual([om.score1, om.score2, om.format, om._psId], [1, 0, 'Bo3', '77']);
  });

  t.test('mergePandaMatch: keeps score1 on Pinnacle team1 when PandaScore lists the teams reversed', () => {
    const om = { team1: 'Team Spirit', team2: 'Tundra' };
    mergePandaMatch(om, [panda('Tundra Esports', 'Spirit', 1, 0)], norm);
    assert.deepStrictEqual([om.score1, om.score2], [0, 1]);
  });

  t.test('mergePandaMatch: leaves the score unknown when PandaScore has another match', () => {
    const om = { team1: 'Team Spirit', team2: 'Tundra' };
    mergePandaMatch(om, [panda('Spirit', 'Liquid', 1, 0)], norm);
    assert.strictEqual(om.score1, undefined);
  });

  t.test('teamOrder: a name that normalizes to nothing does not match every team', () => {
    assert.strictEqual(teamOrder({ team1: 'Spirit', team2: 'Tundra' }, { team1: '???', team2: 'Tundra' }, norm), null);
  });

  t.test('teamOrder: a non-Latin name still matches itself', () => {
    const a = { team1: '雨のち晴れ', team2: 'MIIL AXELIA' };
    assert.strictEqual(teamOrder(a, { team1: 'AXELIA', team2: '雨のち晴れ' }, norm), 'swapped');
  });
};
