'use strict';

const Database = require('better-sqlite3');
const { voidCalledOff } = require('../lib/called-off');

const START = '2026-12-29T15:00:00.000Z';
const LATER = '2027-02-20T15:00:00.000Z';

function seedDb(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE market_tips_shadow (id INTEGER PRIMARY KEY, sport TEXT, team1 TEXT, team2 TEXT, league TEXT,
      match_start_at TEXT, result TEXT, profit_units REAL, settled_at TEXT, meta_json TEXT);
    CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, participant1 TEXT, participant2 TEXT, event_name TEXT,
      match_start_at TEXT, result TEXT, profit_reais REAL, settled_at TEXT, is_shadow INTEGER);`);
  const add = db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, league, match_start_at)
    VALUES (?, ?, ?, ?, ?)`);
  rows.forEach((r) => add.run(...r));
  return db;
}
const results = (db, table = 'market_tips_shadow') =>
  db.prepare(`SELECT result FROM ${table} ORDER BY id`).all().map((r) => r.result || 'open').join();

module.exports = function (t) {
  t.test("called-off: women's tip is voided once, not the pair's other fixtures or the men's game", () => {
    const pair = ['Melbourne Victory', 'Wellington Phoenix'];
    const db = seedDb([['football_women', ...pair, 'Austrália - Liga-W', START],
      ['football_women', ...pair, 'Austrália - Liga-W', LATER], ['football', ...pair, 'Australia - A League', START]]);
    const game = { home: 'Melbourne Victory ', away: 'Wellington Phoenix', startIso: '2026-12-29T15:00Z' };
    const n = [voidCalledOff(db, [game], 'football_women'), voidCalledOff(db, [game], 'football_women')].join();
    t.assert(n === '1,0' && results(db) === 'void,open,open', `${n} ${results(db)}`);
    db.close();
  });

  t.test("called-off: men's market tips pair Pinnacle names; U19, women's and other kickoffs stay open", () => {
    const pair = ['Wolves', 'Brighton'];
    const db = seedDb([['football', ...pair, 'England - Premier League', START],
      ['football_svs', ...pair, 'England - Premier League', START],
      ['football_svs', ...pair, 'England - U19 League', START],
      ['football_svs', ...pair, 'England - Women Super League', START],
      ['football', ...pair, 'England - Premier League', LATER],
      ['football', 'Wolves', 'Fulham', 'England - Premier League', START]]);
    const game = { home: 'Wolverhampton Wanderers', away: 'Brighton & Hove Albion', startIso: '2026-12-29T15:00Z' };
    voidCalledOff(db, [game], 'football');
    t.assert(results(db) === 'void,void,open,open,open,open', results(db));
    db.close();
  });

  t.test("called-off: men's winner tips are voided only in shadow", () => {
    const db = seedDb([]);
    const add = db.prepare(`INSERT INTO tips (sport, participant1, participant2, event_name, match_start_at, is_shadow)
      VALUES ('football', 'Hull City', 'Liverpool', 'England - Premier League', ?, ?)`);
    add.run(START, 1);
    add.run(START, 0);
    voidCalledOff(db, [{ home: 'Hull City', away: 'Liverpool', startIso: '2026-12-29T15:00Z' }], 'football');
    const profit = db.prepare('SELECT profit_reais p FROM tips WHERE id = 1').get().p;
    t.assert(results(db, 'tips') === 'void,open' && profit === 0, `${results(db, 'tips')} ${profit}`);
    db.close();
  });
};
