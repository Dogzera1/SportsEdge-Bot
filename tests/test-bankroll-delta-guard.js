'use strict';

// Settle/revert só move o bankroll quando o UPDATE da tip (com guarda de estado)
// realmente mudou a linha — dois settles do mesmo tip não contam 2×.

const Database = require('better-sqlite3');
const { applyBankrollDeltaIfChanged } = require('../lib/bankroll-reconciliation');

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE bankroll (sport TEXT PRIMARY KEY, current_banca REAL, initial_banca REAL, updated_at TEXT);
    CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, result TEXT, profit_reais REAL, is_shadow INTEGER);
    INSERT INTO bankroll (sport, current_banca, initial_banca) VALUES ('tennis', 100, 100);
    INSERT INTO tips (id, sport, result, profit_reais, is_shadow) VALUES (1, 'tennis', NULL, NULL, 0), (2, 'tennis', NULL, NULL, 1);
  `);
  return db;
}

function settle(db, id, isShadow, profit) {
  return db.transaction(() => {
    const upd = db.prepare(`UPDATE tips SET result = 'win', profit_reais = ? WHERE id = ? AND result IS NULL`).run(profit, id);
    return applyBankrollDeltaIfChanged(db, upd, { sport: 'tennis', delta: profit, isShadow });
  })();
}

const banca = db => db.prepare(`SELECT current_banca AS b FROM bankroll WHERE sport = 'tennis'`).get().b;

module.exports = function (t) {
  t.test('mesmo tip liquidado 2× credita o bankroll uma vez só', () => {
    const db = freshDb();
    t.assert(settle(db, 1, 0, 5.5) === true, '1º settle deveria creditar');
    t.assert(settle(db, 1, 0, 5.5) === false, '2º settle não pode creditar');
    t.assert(banca(db) === 105.5, `banca ${banca(db)}`);
  });

  t.test('tip shadow liquida mas não mexe no bankroll', () => {
    const db = freshDb();
    t.assert(settle(db, 2, 1, 5.5) === false, 'shadow não credita');
    t.assert(banca(db) === 100, `banca ${banca(db)}`);
  });

  t.test('revert duplo (result IS NOT NULL) estorna uma vez só', () => {
    const db = freshDb();
    settle(db, 1, 0, 5.5);
    const revert = () => db.transaction(() => {
      const upd = db.prepare(`UPDATE tips SET result = NULL, profit_reais = NULL WHERE id = 1 AND result IS NOT NULL`).run();
      return applyBankrollDeltaIfChanged(db, upd, { sport: 'tennis', delta: -5.5, isShadow: 0 });
    })();
    t.assert(revert() === true && revert() === false, 'só o 1º revert estorna');
    t.assert(banca(db) === 100, `banca ${banca(db)}`);
  });
};
