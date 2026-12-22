'use strict';
const assert = require('assert');
const Database = require('better-sqlite3');
const { compactOldEvents: compactPinnacle, purgeOldEvents: purgePinnacle } = require('../lib/pinnacle-snapshot-store');
const { compactOldEvents: compactBetby, purgeOldEvents: purgeBetby } = require('../lib/betby-snapshot-store');

const OLD = '2026-01-01T20:00:00Z';
const NOW = Date.parse('2026-02-01T00:00:00Z');

module.exports = function (t) {
  t.test('an old Pinnacle event keeps only its closing price per line', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER PRIMARY KEY, start_at TEXT);
      CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
        captured_at TEXT)`);
    db.prepare('INSERT INTO pinnacle_events VALUES (1, ?)').run(OLD);
    const ins = db.prepare('INSERT INTO pinnacle_odds VALUES (1, 0, ?, NULL, ?, ?, ?)');
    ins.run('moneyline', 'home', 1.9, '2026-01-01T10:00:00Z');
    ins.run('moneyline', 'home', 1.8, '2026-01-01T19:00:00Z'); // close
    ins.run('moneyline', 'home', 1.5, '2026-01-01T21:00:00Z'); // live, after start
    compactPinnacle(db, 14, NOW);
    assert.deepStrictEqual(db.prepare('SELECT odd FROM pinnacle_odds').all().map(r => r.odd), [1.8]);
  });

  t.test('events past the purge age lose their prices, except the ones a tip was recorded on', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER PRIMARY KEY, start_at TEXT);
      CREATE TABLE pinnacle_odds (matchup_id INTEGER, odd REAL);
      CREATE TABLE betby_events (brand TEXT, event_id TEXT, scheduled_at TEXT);
      CREATE TABLE betby_odds (brand TEXT, event_id TEXT, odd REAL)`);
    const starts = { 1: OLD, 2: OLD, 3: '2026-01-30T20:00:00Z' };
    for (const [id, start] of Object.entries(starts)) {
      db.prepare('INSERT INTO pinnacle_events VALUES (?, ?)').run(id, start);
      db.prepare('INSERT INTO pinnacle_odds VALUES (?, 1.9)').run(id);
      db.prepare("INSERT INTO betby_events VALUES ('auge', ?, ?)").run(id, start);
      db.prepare("INSERT INTO betby_odds VALUES ('auge', ?, 1.9)").run(id);
    }
    purgePinnacle(db, 20, NOW, [2]);
    purgeBetby(db, 20, NOW, ['2']);
    const left = (sql) => db.prepare(sql).all().map((r) => Number(r.id));
    assert.deepStrictEqual(left('SELECT matchup_id id FROM pinnacle_odds'), [2, 3]);
    assert.deepStrictEqual(left('SELECT event_id id FROM betby_odds'), [2, 3]);
  });

  t.test('a recent Pinnacle event keeps every move', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER PRIMARY KEY, start_at TEXT);
      CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
        captured_at TEXT)`);
    db.prepare('INSERT INTO pinnacle_events VALUES (1, ?)').run('2026-01-30T20:00:00Z');
    const ins = db.prepare('INSERT INTO pinnacle_odds VALUES (1, 0, ?, NULL, ?, ?, ?)');
    ins.run('moneyline', 'home', 1.9, '2026-01-30T10:00:00Z');
    ins.run('moneyline', 'home', 1.8, '2026-01-30T19:00:00Z');
    compactPinnacle(db, 14, NOW);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM pinnacle_odds').get().n, 2);
  });

  t.test('an old Betby event keeps only its closing price per outcome', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE betby_events (brand TEXT, event_id TEXT, scheduled_at TEXT);
      CREATE TABLE betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
        captured_at TEXT)`);
    db.prepare("INSERT INTO betby_events VALUES ('auge', 'e1', ?)").run(OLD);
    const ins = db.prepare("INSERT INTO betby_odds VALUES ('auge', 'e1', '1', '', '1', ?, ?)");
    ins.run(2.1, '2026-01-01T10:00:00Z');
    ins.run(2.0, '2026-01-01T19:00:00Z');
    compactBetby(db, 14, NOW);
    assert.deepStrictEqual(db.prepare('SELECT odd FROM betby_odds').all().map(r => r.odd), [2.0]);
  });
};
