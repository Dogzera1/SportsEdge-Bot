'use strict';
const assert = require('assert');
const Database = require('better-sqlite3');
const { applyPortfolioDiscount } = require('../lib/portfolio-kelly');

function dbWith(openTip) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, match_id TEXT, participant1 TEXT,
    participant2 TEXT, market_type TEXT, tip_participant TEXT, odds REAL, stake TEXT, model_p_pick REAL,
    sent_at TEXT DEFAULT (datetime('now')), result TEXT, archived INTEGER DEFAULT 0, is_shadow INTEGER DEFAULT 0)`);
  db.exec('CREATE TABLE auto_bets (tip_id INTEGER, reason TEXT)');
  db.prepare(`INSERT INTO tips (sport, match_id, participant1, participant2, market_type, tip_participant, odds,
    stake, model_p_pick) VALUES (@sport, @match_id, @p1, @p2, @market_type, @pick, 1.9, '1u', 0.6)`).run(openTip);
  return db;
}

module.exports = function (t) {
  t.test('an open sweep handicap on the same team discounts a new ML stake on that team', () => {
    const db = dbWith({ sport: 'lol', match_id: 'lol_1::mt::handicap::team1::lnN1.5', p1: 'T1', p2: 'Gen.G',
      market_type: 'HANDICAP', pick: 'T1 -1.5' });
    const r = applyPortfolioDiscount(db, { sport: 'lol', match: { team1: 'T1', team2: 'Gen.G' },
      newTip: { market: 'ML', side: 'team1', line: null, pModel: 0.6, kellyStake: 2 } });
    assert.ok(r.adjustedStake < 2, `expected a discount, got ${JSON.stringify(r)}`);
  });

  t.test('a dry-run tip (flipped to shadow, no money) still counts as open exposure; plain shadow does not', () => {
    const run = (reason) => {
      const db = dbWith({ sport: 'lol', match_id: 'lol_1::mt::handicap::team1::lnN1.5', p1: 'T1', p2: 'Gen.G',
        market_type: 'HANDICAP', pick: 'T1 -1.5' });
      db.prepare('UPDATE tips SET is_shadow = 1').run();
      db.prepare('INSERT INTO auto_bets VALUES (1, ?)').run(reason);
      return applyPortfolioDiscount(db, { sport: 'lol', match: { team1: 'T1', team2: 'Gen.G' },
        newTip: { market: 'ML', side: 'team1', line: null, pModel: 0.6, kellyStake: 2 } }).openCount;
    };
    assert.deepStrictEqual([run('dry_run'), run('match_cap')], [1, 0]);
  });
};
