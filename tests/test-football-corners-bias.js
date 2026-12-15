'use strict';

const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { cornersBiasRows } = require('../scripts/football-corners-bias');

const START = '2026-12-14T20:00:00Z';
const NOW = Date.parse('2026-12-15T12:00:00Z');

function seed({ corners = { home: 4, away: 7 }, espnHomeFirst = false } = {}) {
  const db = new Database(':memory:');
  migrations.find(m => m.id === '141_pinnacle_snapshot').up(db);
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT, result_meta_json TEXT)`);
  db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport_id, sport, league, home, away, start_at, first_seen_at,
    last_seen_at) VALUES (5, 29, 'football', 'Spain - La Liga Corners', 'Espanyol (Corners)', 'Celta Vigo (Corners)',
    ?, ?, ?)`)
    .run(START, START, START);
  const odd = db.prepare(`INSERT INTO pinnacle_odds (matchup_id, period, type, line, side, odd, captured_at)
    VALUES (5, 0, ?, ?, ?, ?, ?)`);
  odd.run('total', 9.5, 'over', 1.8, '2026-12-14T18:00:00Z');
  odd.run('total', 9.5, 'under', 2.1, '2026-12-14T18:00:00Z');
  odd.run('total', 9.5, 'over', 2.0, '2026-12-14T19:59:00Z'); // closing move
  odd.run('total', 9.5, 'under', 1.9, '2026-12-14T19:59:00Z');
  odd.run('total', 9.5, 'over', 1.5, '2026-12-14T20:30:00Z'); // live, after kickoff: ignored
  odd.run('spread', -1.5, 'home', 2.0, '2026-12-14T19:00:00Z');
  odd.run('spread', 1.5, 'away', 1.9, '2026-12-14T19:00:00Z');
  if (corners) {
    // ESPN may list the match the other way round; corners are stored per its home/away.
    const [t1, t2, c] = espnHomeFirst ? ['Espanyol', 'Celta Vigo', corners]
      : ['Celta Vigo', 'Espanyol', { home: corners.away, away: corners.home }];
    db.prepare(`INSERT INTO match_results VALUES ('espn_1', 'football', ?, ?, 'Draw', '1-1', 'LaLiga',
      '2026-12-14 20:00:00', ?)`).run(t1, t2, JSON.stringify({ corners: c }));
  }
  return db;
}

const find = (rows, kind, side) => rows.find(r => r.kind === kind && r.side === side);

module.exports = function (t) {
  t.test('total: the closing (pre-kickoff) price de-vigged against corners won by both sides', () => {
    const { rows } = cornersBiasRows(seed({ corners: { home: 4, away: 7 } }), { nowMs: NOW });
    const over = find(rows, 'total', 'over');
    t.assert(over && over.odd === 2.0 && Math.abs(over.fair - 0.4872) < 0.001 && over.won === true && over.isMain,
      JSON.stringify(over));
  });

  t.test('spread: home -1.5 lost when Pinnacle\'s home won 4 corners to 7, whichever way ESPN lists the match', () => {
    for (const espnHomeFirst of [true, false]) {
      const { rows } = cornersBiasRows(seed({ espnHomeFirst }), { nowMs: NOW });
      const home = find(rows, 'spread', 'home');
      t.assert(home && home.line === -1.5 && home.won === false && find(rows, 'spread', 'away').won === true,
        JSON.stringify({ espnHomeFirst, home }));
    }
  });

  t.test('an event with no corners result is counted as unmatched, not as a row', () => {
    const r = cornersBiasRows(seed({ corners: null }), { nowMs: NOW });
    t.assert(r.rows.length === 0 && r.unmatched === 1 && r.events === 1, JSON.stringify(r));
  });
};
