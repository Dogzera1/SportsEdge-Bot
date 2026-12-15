'use strict';
// velocity-tracker.shouldDm: the DB backstop must see the event persistEvent wrote, so a restart
// (empty in-memory cooldown) does not re-send the same SHARP MOVE DM.
const Database = require('better-sqlite3');

module.exports = function (t) {
  t.test('velocity DM is not re-sent after a restart within the cooldown', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE velocity_events (id INTEGER PRIMARY KEY, sport TEXT, match_label TEXT, pick_side TEXT,
      old_odd REAL, new_odd REAL, velocity_pct REAL, window_min INTEGER, direction TEXT,
      detected_at TEXT DEFAULT (datetime('now')))`);
    const vel = require('../lib/velocity-tracker');
    vel.persistEvent(db, { sport: 'football', matchLabel: 'A vs B', side: 'h', oldOdd: 2, newOdd: 1.8,
      velocityPct: -10, windowMin: 5, direction: 'down' });
    t.assert(vel.shouldDm('football', 'k-restart-1', 'h', undefined, db, 'A vs B') === false);
  });
};
