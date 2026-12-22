'use strict';
const assert = require('assert');
const Database = require('better-sqlite3');
const { computeRiskBrake, getBankrollState } = require('../lib/stake-adjuster');
const { mtMinOdd } = require('../lib/market-tip-processor');

// profits: [reais, settled days ago, is_shadow]
function dbWith(profits) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE bankroll (sport TEXT, initial_banca REAL, current_banca REAL, updated_at TEXT);
    CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, result TEXT, profit_reais REAL, stake_reais REAL,
      settled_at TEXT, sent_at TEXT, archived INTEGER DEFAULT 0, is_shadow INTEGER DEFAULT 0);
    INSERT INTO bankroll VALUES ('cs', 100, 100, NULL)`);
  const ins = db.prepare(`INSERT INTO tips (sport, result, profit_reais, stake_reais, settled_at, sent_at, is_shadow)
    VALUES ('cs', ?, ?, 1, datetime('now', ?), datetime('now', ?), ?)`);
  for (const [p, days, shadow = 0] of profits) {
    ins.run(p > 0 ? 'win' : 'loss', p, `-${days} days`, `-${days} days`, shadow);
  }
  return db;
}
const brake = (profits) => { const b = computeRiskBrake(dbWith(profits), 'cs', {}); return [b.mult, b.blocked]; };

module.exports = function (t) {
  t.test('bank peak is the highest running balance, not the initial bank', () => {
    const st = getBankrollState(dbWith([[20, 9], [-10, 8]]), 'cs');
    assert.deepStrictEqual([st.initial, st.current, st.peak], [100, 110, 120]);
  });

  t.test('drawdown from the peak: 15% halves, 20% goes to 0.35, 25% blocks', () => {
    assert.deepStrictEqual(brake([[-14, 5]]), [1, null]);
    assert.deepStrictEqual(brake([[-15, 5]]), [0.5, null]);
    assert.deepStrictEqual(brake([[-20, 5]]), [0.35, null]);
    assert.deepStrictEqual(brake([[-25, 5]]), [0, 'drawdown']);
    // Up 100 then down 30: still 70% above the initial bank, but 15% under the peak.
    assert.deepStrictEqual(brake([[100, 9], [-30, 5]]), [0.5, null]);
  });

  t.test('daily stop-loss: 10% of the bank lost today cuts, 15% stops', () => {
    assert.deepStrictEqual(brake([[-10, 0]]), [0.75, null]);
    // 100 → 200 → 165: 17.5% under the peak and 21% of the bank lost today.
    assert.deepStrictEqual(brake([[100, 9], [-35, 0]]), [0, 'daily_stop_loss']);
  });

  t.test('shadow results do not move the bank', () => {
    assert.deepStrictEqual(brake([[-50, 1, 1]]), [1, null]);
  });

  t.test('a missing bank or an unreadable table throws, so the caller cannot bet', () => {
    const db = dbWith([]);
    assert.throws(() => computeRiskBrake(db, 'golf', {}), /no bankroll/);
    db.exec('DROP TABLE tips');
    assert.throws(() => computeRiskBrake(db, 'cs', {}));
  });

  t.test('mtMinOdd: market env > sport env > global > 1.40', () => {
    const env = { MT_MIN_ODD: '1.5', MT_MIN_ODD_CS: '1.6', MT_MIN_ODD_CS_TOTAL: '1.7' };
    assert.deepStrictEqual([mtMinOdd('cs', 'total', env), mtMinOdd('cs', 'handicap', env), mtMinOdd('lol', 'x', env),
      mtMinOdd('lol', 'x', {})], [1.7, 1.6, 1.5, 1.4]);
  });
};
