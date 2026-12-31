'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const settleNow = require('../lib/settle-now');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-now-'));
  const db = new Database(path.join(dir, 'x.db'));
  db.exec(`CREATE TABLE market_tips_shadow (result TEXT, settled_at TEXT, archived INTEGER, sport TEXT, market TEXT,
      meta_json TEXT);
    CREATE TABLE tips (result TEXT, settled_at TEXT, archived INTEGER, sport TEXT, tip_context_json TEXT);`);
  try { fn(db); } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const NOW = Date.parse('2026-12-31T02:00:00Z');

module.exports = function (t) {
  t.test('settle-now: a request waits for the bot, a second click joins it, the end is reported', () => withDb((db) => {
    t.assert(settleNow.pending(db, NOW) === null && !settleNow.status(db, NOW).running, 'nothing asked yet');
    settleNow.request(db, NOW);
    settleNow.request(db, NOW + 5000);
    const req = settleNow.pending(db, NOW + 6000);
    t.assert(req.requestedAt === NOW && settleNow.status(db, NOW + 6000).running, JSON.stringify(req));
    settleNow.finish(db, req, NOW + 9000);
    const s = settleNow.status(db, NOW + 9000);
    t.assert(!s.running && s.done && settleNow.pending(db, NOW + 9000) === null, JSON.stringify(s));
  }));

  t.test('settle-now: a request the bot never saw expires instead of firing at its next boot', () => withDb((db) => {
    settleNow.request(db, NOW);
    const s = settleNow.status(db, NOW + 5 * 60e3);
    t.assert(settleNow.pending(db, NOW + 5 * 60e3) === null && !s.running && !s.done, JSON.stringify(s));
  }));

  t.test('settle-now: counts the tips closed since the click, not older or archived ones', () => withDb((db) => {
    const add = db.prepare('INSERT INTO market_tips_shadow (result, settled_at, archived, sport) VALUES (?, ?, ?, ?)');
    add.run('win', '2026-12-31 02:00:10', 0, 'nba_props');
    add.run('win', '2026-12-31 01:59:59', 0, 'nba_props');
    add.run('loss', '2026-12-31 02:00:10', 1, 'nba_props');
    db.prepare("INSERT INTO tips (result, settled_at, sport) VALUES ('loss', '2026-12-31 02:00:12', 'basket')").run();
    settleNow.request(db, NOW);
    const { closed } = settleNow.status(db, NOW + 20e3);
    t.assert(closed.win === 1 && closed.loss === 1 && closed.void === 0, JSON.stringify(closed));
  }));
};
