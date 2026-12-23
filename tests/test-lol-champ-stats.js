'use strict';
const assert = require('assert');
const Database = require('better-sqlite3');
const { refreshChampStats } = require('../lib/lol-champ-stats');
const { currentYears } = require('../scripts/sync-oracleselixir');

function newDb(games) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE oracleselixir_players (champion TEXT, position TEXT, date TEXT, result INTEGER, patch TEXT);
    CREATE TABLE pro_champ_stats (champion TEXT, role TEXT, wins INTEGER, total INTEGER, patch TEXT, updated_at TEXT);
    INSERT INTO pro_champ_stats VALUES ('Old', 'ALL', 9, 10, 'S16', '2026-04-18')`);
  const ins = db.prepare('INSERT INTO oracleselixir_players VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < games; i++) {
    for (const p of ['top', 'jng', 'mid', 'bot', 'sup']) {
      ins.run('Win', p, '2026-12-20 10:00:00', 1, '16.24');
      ins.run('Lose', p, '2026-12-20 10:00:00', 0, '16.24');
    }
  }
  ins.run('Past', 'top', '2026-09-01 10:00:00', 1, '16.17');
  return db;
}

module.exports = function (t) {
  t.test('refreshChampStats: replaces the table with the last 90 days of play, by role', () => {
    const db = newDb(200);
    assert.strictEqual(refreshChampStats(db), 10);
    const get = (c, r) => db.prepare('SELECT wins, total FROM pro_champ_stats WHERE champion = ? AND role = ?').get(c, r);
    assert.deepStrictEqual(get('Win', 'jungle'), { wins: 200, total: 200 });
    assert.deepStrictEqual(get('Lose', 'support'), { wins: 0, total: 200 });
    assert.strictEqual(get('Past', 'top'), undefined);
    assert.strictEqual(get('Old', 'ALL'), undefined);
  });

  t.test('refreshChampStats: a broken import leaves the table as it is', () => {
    const db = newDb(3);
    assert.strictEqual(refreshChampStats(db), 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM pro_champ_stats').get().n, 1);
  });

  t.test("Oracle's Elixir: the current year, and in January also the last one", () => {
    assert.deepStrictEqual(currentYears(new Date('2026-12-23')), [2026]);
    assert.deepStrictEqual(currentYears(new Date('2027-01-05')), [2027, 2026]);
  });
};
