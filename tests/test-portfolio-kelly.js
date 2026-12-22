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

  const newTip = (o) => ({ market: 'ML', side: 'team1', line: null, pModel: 0.6, kellyStake: 1, ...o });
  const cut = (open, sport, teams, tip) => applyPortfolioDiscount(dbWith(open),
    { sport, match: { team1: teams[0], team2: teams[1] }, newTip: newTip(tip) }).adjustedStake;
  const csMl = { sport: 'cs', match_id: 'cs_ps_1::livefair::1', p1: 'DENDELE', p2: 'BARCA', market_type: 'ML',
    pick: 'BARCA' };

  t.test('series ML open + map winner of the same team → 0.65 correlation, 1u becomes 0.68u', () => {
    const s = cut(csMl, 'cs', ['DENDELE', 'BARCA'], { market: 'MAP2_WINNER', side: 'team2' });
    assert.ok(Math.abs(s - 0.68) < 0.006, `got ${s}`);
  });

  t.test('the teams listed the other way round are the same match, with the side flipped', () => {
    const r = cut({ sport: 'lol', match_id: 'lol_1::mt::handicap::team1::lnN1.5', p1: 'T1', p2: 'Gen.G',
      market_type: 'HANDICAP', pick: 'T1 -1.5' }, 'lol', ['Gen.G', 'T1'], { market: 'HANDICAP', side: 'team2', line: -1.5 });
    assert.strictEqual(r, 0.5); // the very same bet: correlation 1
  });

  t.test('tennis ML and handicap games of one player are read as correlated', () => {
    const s = cut({ sport: 'tennis', match_id: 'tn_1', p1: 'A', p2: 'B', market_type: 'ML', pick: 'A' }, 'tennis',
      ['A', 'B'], { market: 'HANDICAP_GAMES', side: 'home', line: -3.5 });
    assert.ok(Math.abs(s - 0.575) < 0.01, `got ${s}`);
  });

  t.test('basket: a second market of the same game is cut 30%, another game is not', () => {
    const open = { sport: 'basket', match_id: 'nba_1', p1: 'LAL', p2: 'BOS', market_type: 'ML', pick: 'LAL' };
    const tip = { market: 'HANDICAP', side: 'home', line: -3.5 };
    assert.deepStrictEqual([cut(open, 'basket', ['LAL', 'BOS'], tip), cut(open, 'basket', ['NYK', 'MIA'], tip)], [0.7, 1]);
  });

  t.test('a database error throws instead of returning the full stake', () => {
    const db = dbWith(csMl);
    db.exec('DROP TABLE auto_bets');
    assert.throws(() => applyPortfolioDiscount(db, { sport: 'cs', match: { team1: 'A', team2: 'B' }, newTip: newTip() }));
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
