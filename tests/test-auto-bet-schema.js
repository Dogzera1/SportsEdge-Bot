'use strict';
// Migration 146: auge auto-bet audit tables.
const fs = require('fs');
const path = require('path');
const os = require('os');

function freshDb() {
  const tempPath = path.join(os.tmpdir(), `sportsedge-autobet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const { db } = require('../lib/database')(tempPath);
  const cleanup = () => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tempPath + suffix); } catch (_) { /* temp file may not exist */ }
    }
  };
  return { db, cleanup };
}

function insertBet(db, o = {}) {
  const r = {
    tip_id: 1, book: 'auge', match_key: 'm1', sport: 'cs', source: 'svs', status: 'queued',
    requested_odd: 2, min_odd: 1.9, stake_units: 1, stake_brl: 5, request_json: '{}', ...o,
  };
  return db.prepare(`INSERT INTO auto_bets (tip_id, book, match_key, sport, source, status, requested_odd, min_odd,
    stake_units, stake_brl, request_json, created_at, updated_at)
    VALUES (@tip_id, @book, @match_key, @sport, @source, @status, @requested_odd, @min_odd, @stake_units, @stake_brl,
    @request_json, datetime('now'), datetime('now'))`).run(r);
}

module.exports = function (t) {
  const { db, cleanup } = freshDb();

  t.test('auto_bets and auto_bet_halts tables exist', () => {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    t.assert(names.includes('auto_bets'), 'auto_bets missing');
    t.assert(names.includes('auto_bet_halts'), 'auto_bet_halts missing');
  });

  t.test('auto_bets rejects a second row for the same tip_id', () => {
    insertBet(db, { tip_id: 10 });
    let err = null;
    try { insertBet(db, { tip_id: 10 }); } catch (e) { err = e; }
    t.assert(err && /UNIQUE/.test(err.message), `expected UNIQUE error, got ${err && err.message}`);
  });

  t.test('auto_bets rejects an unknown status', () => {
    let err = null;
    try { insertBet(db, { tip_id: 11, status: 'bogus' }); } catch (e) { err = e; }
    t.assert(err && /CHECK/.test(err.message), `expected CHECK error, got ${err && err.message}`);
  });

  cleanup();
};
