'use strict';
// lib/auge-assist-lab: the few facts of the /edge labs that the side panel shows for one game.
const assert = require('assert');
const Database = require('better-sqlite3');
const { brief, mapGaps } = require('../lib/auge-assist-lab');

const START = new Date(Date.now() + 3600e3).toISOString();
function makeDb(home, away, league, sport, odds) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT);
    CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL, captured_at TEXT);
    CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT, final_score TEXT, league TEXT,
      resolved_at TEXT);`);
  db.prepare('INSERT INTO pinnacle_events VALUES (1, ?, ?, ?, ?, ?)').run(sport, league, home, away, START);
  for (const [side, odd] of Object.entries(odds)) {
    db.prepare("INSERT INTO pinnacle_odds VALUES (1, 0, 'moneyline', NULL, ?, ?, '2026-01-01T00:00:00Z')").run(side, odd);
  }
  const won = db.prepare("INSERT INTO match_results VALUES (?, ?, ?, ?, ?, '2-0', 'L', datetime('now', ?))");
  for (let i = 1; i <= 4; i++) {
    won.run(`m${i}`, 'football', home, `Rival ${i}`, home, `-${i} days`);
    won.run(`w${i}`, 'football_women', home, `Rival ${i}`, `Rival ${i}`, `-${i} days`);
  }
  return db;
}
const maps = (o) => new Map(Object.entries(o).map(([map, [wins, played]]) => [map, { wins, played }]));

module.exports = async function (t) {
  await t.test('assist-lab: the chance is Pinnacle\'s without the margin, in the order the game was asked', async () => {
    const db = makeDb('Casa FC', 'Fora FC', 'Liga', 'football', { home: 1.8, draw: 3.8, away: 4.6 });
    const { chance } = await brief(db, { sport: 'football', team1: 'Fora FC', team2: 'Casa FC', league: 'Liga', startAt: START });
    assert.ok(Math.abs(chance.team1 + chance.draw + chance.team2 - 1) < 1e-6);
    assert.ok(chance.team2 > 0.5 && chance.team1 < 0.25 && /Pinnacle/.test(chance.source));
  });
  await t.test('assist-lab: women get the women\'s form, men the men\'s', async () => {
    const form = async (league) => {
      const db = makeDb('Casa FC', 'Fora FC', league, 'football', { home: 1.8, draw: 3.8, away: 4.6 });
      const r = await brief(db, { sport: 'football', team1: 'Casa FC', team2: 'Fora FC', league, startAt: START });
      return r.points.find((p) => p.label === 'Últimos jogos').value;
    };
    assert.strictEqual(await form('Liga'), 'Casa FC 4V 0E 0D');
    assert.strictEqual(await form('Liga Women'), 'Casa FC 0V 0E 4D');
  });
  await t.test('assist-lab: a basketball league without a model shows the price and nothing invented', async () => {
    const db = makeDb('A Team', 'B Team', 'Korean - KBL', 'basket', { home: 1.9, away: 1.9 });
    const r = await brief(db, { sport: 'basket', team1: 'A Team', team2: 'B Team', league: 'Korean - KBL', startAt: START });
    assert.ok(Math.abs(r.chance.team1 - 0.5) < 1e-6);
    assert.deepStrictEqual(r.points, []);
  });
  t.test('assist-lab: only maps both teams play and where they clearly differ', () => {
    assert.strictEqual(mapGaps(maps({ Nuke: [8, 10], Mirage: [5, 10], Inferno: [3, 3] }),
      maps({ Nuke: [2, 10], Mirage: [6, 10], Inferno: [0, 9] }), 'X', 'Y'), 'Nuke é de X (8/10 x 2/10)');
    assert.strictEqual(mapGaps(maps({}), maps({}), 'X', 'Y'), null);
  });
};
