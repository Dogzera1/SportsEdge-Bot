'use strict';
// Signal tips (lol-live-fair / soft-vs-sharp / pinnacle-follower) are priced off Pinnacle, not the ML
// model: their ROI is +margin by construction. They must not decide promote/revert of the model.
const assert = require('assert');

module.exports = function (t) {
  const Database = require('better-sqlite3');
  const P = require('../lib/ml-auto-promote');

  function seed(rows) {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, stake TEXT, odds REAL, result TEXT,
      event_name TEXT, clv_pct REAL, sent_at TEXT, is_shadow INTEGER, archived INTEGER, market_type TEXT,
      model_label TEXT)`);
    const ins = db.prepare(`INSERT INTO tips (sport, stake, odds, result, sent_at, is_shadow, archived,
      market_type, model_label) VALUES ('lol', '1u', 1.9, 'win', datetime('now','-1 day'), ?, 0, 'ML', ?)`);
    for (const [isShadow, label, n] of rows) for (let i = 0; i < n; i++) ins.run(isShadow, label);
    return db;
  }

  t.test('ml-auto-promote: signal shadow rows do not make a real sport look shadow', () => {
    delete process.env.LOL_SHADOW; delete process.env.LOL_ML_DISABLED;
    const db = seed([[0, 'lol-ml', 2], [1, 'lol-live-fair', 10]]);
    assert.strictEqual(P._isCurrentlyShadow('lol', db), false);
  });

  t.test('ml-auto-promote: signal rows excluded from the evaluated tips', () => {
    const db = seed([[1, 'lol-ml', 3], [1, 'lol-live-fair', 4], [1, 'soft-vs-sharp', 2], [1, null, 1]]);
    assert.strictEqual(P._fetchTipsNoHoldout(db, 30, true).length, 4);
  });
};
