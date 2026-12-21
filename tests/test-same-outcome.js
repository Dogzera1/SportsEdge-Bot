'use strict';
const assert = require('assert');
const Database = require('better-sqlite3');
const { findSameOutcomePending } = require('../lib/same-outcome');

function dbWith(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, match_id TEXT, market_type TEXT,
    tip_participant TEXT, is_shadow INTEGER, archived INTEGER, result TEXT)`);
  db.exec('CREATE TABLE auto_bets (tip_id INTEGER, reason TEXT)');
  const ins = db.prepare(`INSERT INTO tips (sport, match_id, market_type, tip_participant, is_shadow, archived, result)
    VALUES (@sport, @match_id, @market_type, @tip_participant, @is_shadow, 0, @result)`);
  for (const r of rows) ins.run({ sport: 'football', is_shadow: 0, result: null, ...r });
  return db;
}
const teams = { team1: 'Torino', team2: 'Cagliari' };

module.exports = function (t) {
  t.test('home AH -0.5 is blocked when the home ML win is already pending', () => {
    const db = dbWith([{ match_id: 'pin_fb_1', market_type: 'ML', tip_participant: 'Torino' }]);
    const hit = findSameOutcomePending(db, {
      sport: 'football', matchId: 'pin_fb_1::mt::handicap::home::lnN0.5', marketType: 'HANDICAP', ...teams,
    });
    assert.ok(hit && hit.match_id === 'pin_fb_1');
  });

  t.test('away ML is blocked when away AH -0.5 (stored as home line +0.5) is pending', () => {
    const db = dbWith([{ match_id: 'pin_fb_1::mt::handicap::away::lnP0.5', market_type: 'HANDICAP', tip_participant: 'Cagliari +0.5' }]);
    const hit = findSameOutcomePending(db, {
      sport: 'football', matchId: 'pin_fb_1', marketType: 'ML', participant: 'Cagliari', ...teams,
    });
    assert.ok(hit);
  });

  t.test('away +0.5 (away or draw) is a different bet and is not blocked by the away ML', () => {
    const db = dbWith([{ match_id: 'pin_fb_1', market_type: 'ML', tip_participant: 'Cagliari' }]);
    const hit = findSameOutcomePending(db, {
      sport: 'football', matchId: 'pin_fb_1::mt::handicap::away::lnN0.5', marketType: 'HANDICAP', ...teams,
    });
    assert.strictEqual(hit, null);
  });

  t.test('shadow and settled tips never block a real tip', () => {
    const db = dbWith([
      { match_id: 'pin_fb_1', market_type: 'ML', tip_participant: 'Torino', is_shadow: 1 },
      { match_id: 'pin_fb_1', market_type: 'ML', tip_participant: 'Torino', result: 'win' },
    ]);
    const hit = findSameOutcomePending(db, {
      sport: 'football', matchId: 'pin_fb_1::mt::handicap::home::lnN0.5', marketType: 'HANDICAP', ...teams,
    });
    assert.strictEqual(hit, null);
  });

  t.test('a pick already offered as real and flipped to shadow by the auto-bet still blocks its twin', () => {
    const db = dbWith([{ match_id: 'pin_fb_1', market_type: 'ML', tip_participant: 'Torino', is_shadow: 1 }]);
    const find = () => findSameOutcomePending(db, { sport: 'football',
      matchId: 'pin_fb_1::mt::handicap::home::lnN0.5', marketType: 'HANDICAP', ...teams });
    assert.strictEqual(find(), null);
    db.prepare("INSERT INTO auto_bets VALUES (1, 'dry_run')").run();
    assert.ok(find());
  });
};
