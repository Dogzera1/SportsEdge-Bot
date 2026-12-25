'use strict';

const Database = require('better-sqlite3');
const { storeFinishedMatches, WOMEN_LEAGUES, LEAGUES } = require('../lib/espn-soccer');
const { findFootballFixtureRow } = require('../lib/football-poisson-trained');

function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT, final_score TEXT,
    league TEXT, resolved_at TEXT, result_meta_json TEXT, PRIMARY KEY (match_id, game))`);
  const stmts = {
    upsertMatchResultWithDate: db.prepare('INSERT OR REPLACE INTO match_results VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)'),
    mergeMatchResultPeriods: db.prepare('SELECT ?, ?, ?'),
    mergeMatchResultCorners: db.prepare(`UPDATE match_results SET result_meta_json = json_object('corners', json(?))
      WHERE match_id = ? AND game = ?`),
    insertMatchResultSource: { run() {} },
  };
  return { db, stmts };
}

// The real pair of 2026-12-19: both sides of the clubs met on the same day, under the same names.
const derby = (eventId, score, winner, tournament, startIso) => ({ eventId, home: 'Melbourne City',
  away: 'Melbourne Victory', score, winner, tournament, startIso, corners: { home: 4, away: 6 } });

module.exports = function (t) {
  t.test('a women\'s game never settles the men\'s fixture of the same clubs on the same day', () => {
    const { db, stmts } = setup();
    storeFinishedMatches(db, stmts, [derby('w1', '0-2', 'Melbourne Victory', 'aus.w.1', '2026-12-19 05:55')],
      'football_women');
    const find = () => findFootballFixtureRow(db, 'Melbourne City', 'Melbourne Victory', '2026-12-19 05:00');
    t.assert(find() === null, JSON.stringify(find()));
    storeFinishedMatches(db, stmts, [derby('m1', '3-1', 'Melbourne City', 'aus.1', '2026-12-19 08:40')], 'football');
    t.assert(find()?.match_id === 'espn_m1', JSON.stringify(find()));
  });

  t.test('the women\'s row keeps score, league and corners', () => {
    const { db, stmts } = setup();
    const r = storeFinishedMatches(db, stmts,
      [derby('w1', '0-2', 'Melbourne Victory', 'aus.w.1', '2026-12-19 05:55')], 'football_women');
    const row = db.prepare('SELECT * FROM match_results').get();
    t.assert(r.inserted === 1 && r.skipped === 0, JSON.stringify(r));
    t.assert(row.game === 'football_women' && row.final_score === '0-2' && row.league === 'aus.w.1'
      && JSON.parse(row.result_meta_json).corners.away === 6, JSON.stringify(row));
  });

  t.test('no women\'s league is in the men\'s list', () => {
    const both = WOMEN_LEAGUES.filter((l) => LEAGUES.includes(l));
    t.assert(WOMEN_LEAGUES.length > 0 && both.length === 0, both.join(','));
  });
};
