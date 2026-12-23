'use strict';
// lib/elo-rating.findTeamEntry: which rating a cs/valorant/dota team name gets.

const { findTeamEntry } = require('../lib/elo-rating');
const Database = require('better-sqlite3');

const table = (names) => new Map(names.map(([name, games]) => [name, { name, games, elo: 1500 }]));

module.exports = function (t) {
  t.test('findTeamEntry: an unknown team has no entry, even next to a name without latin letters', () => {
    const teams = table([['???', 8], ['你好', 30], ['AM', 8], ['Knights', 34]]);
    for (const name of ['DENDELE', 'V Team', 'Kaufland Hangry Knights', '再见', '', null]) {
      t.assert(findTeamEntry(teams, name) === null, `${name} -> ${findTeamEntry(teams, name)?.name}`);
    }
  });

  t.test('findTeamEntry: org words do not matter, academy rosters do, more games wins a tie', () => {
    const teams = table([['Team Spectre', 2], ['Spectre Esports', 14], ['Fnatic', 50]]);
    t.assert(findTeamEntry(teams, 'Spectre')?.name === 'Spectre Esports', 'org word');
    t.assert(findTeamEntry(teams, 'Team Spectre').name === 'Spectre Esports', 'an abandoned spelling does not win');
    t.assert(findTeamEntry(teams, 'Fnatic Academy') === null, 'academy is another team');
    t.assert(findTeamEntry(teams, 'Fnatic GC') === null, 'game changers is another team');
  });

  t.test('findTeamEntry: on equal games the exact name wins', () => {
    const teams = table([['Heroic', 40], ['HEROIC', 40]]);
    t.assert(findTeamEntry(teams, 'HEROIC').name === 'HEROIC', 'exact name');
    t.assert(findTeamEntry(teams, 'Heroic').name === 'Heroic', 'exact name');
  });

  t.test('findTeamEntry: of the own name and the aliases, the one with more games', () => {
    const teams = table([['1win', 45], ['NAVI', 60], ['PCIFIC', 22], ['WRAITH PCIFIC', 94]]);
    const aliasesOf = (n) => ({ '1W': ['1win'], NAVI: ['1win'], PCIFIC: ['wraithpcific'] }[n] || []);
    t.assert(findTeamEntry(teams, '1W', aliasesOf).name === '1win', 'alias');
    t.assert(findTeamEntry(teams, 'NAVI', aliasesOf).name === 'NAVI', 'own name has more games');
    t.assert(findTeamEntry(teams, 'PCIFIC', aliasesOf).name === 'WRAITH PCIFIC', 'renamed team');
  });

  for (const [game, lib, fn, short, full] of [
    ['cs2', 'cs-ml', 'getCsElo', '1W', '1win'],
    ['cs2', 'cs-ml', 'getCsElo', 'DENDELE', 'DENDELE CS'],
    ['valorant', 'valorant-ml', 'getValorantElo', 'NAVI', 'Natus Vincere'],
  ]) {
    t.test(`${lib}: "${short}" finds ${full}; an unknown team leaves the model at the price`, () => {
      const ml = require(`../lib/${lib}`);
      const db = new Database(':memory:');
      db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
        final_score TEXT, league TEXT, resolved_at TEXT)`);
      const ins = db.prepare("INSERT INTO match_results VALUES (?, ?, ?, ?, ?, 'Bo3 2-0', 'L', ?)");
      const day = (i) => new Date(Date.UTC(2026, 0, 1) + i * 3 * 86400e3).toISOString().slice(0, 19).replace('T', ' ');
      for (let i = 0; i < 25; i++) ins.run(`ps_${i}`, game, full, '???', full, day(i));
      ml.invalidateEloCache();
      t.assert(ml[fn](db, short, '???', 0.5, 0.5).modelP1 > 0.7, 'alias found');
      const unknown = ml[fn](db, full, 'No Such Team', 0.6, 0.4);
      t.assert(unknown.found2 === false && Math.abs(unknown.modelP1 - 0.6) < 1e-9, JSON.stringify(unknown));
      ml.invalidateEloCache();
      db.close();
    });
  }
};
