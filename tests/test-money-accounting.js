'use strict';
// A real tip, its bet attempt and the bankroll must tell the same story whatever happens in between.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimNextAutoBet, enqueueAutoBet, rejectOrphanTips, resolveAutoBet } = require('../lib/auto-bet');
const { setTipArchived } = require('../lib/bankroll-reconciliation');
const { propagateMtResultToTips, MT_REAL_MATCH_SQL } = require('../lib/mt-result-propagator');
const { runDbRetentionCycle } = require('../lib/db-retention');

const NOW = Date.parse('2026-12-17T15:00:00Z');

function withDb(fn) {
  const file = path.join(os.tmpdir(), `sportsedge-money-${process.pid}-${Math.random().toString(36).slice(2, 8)}.db`);
  const { db } = require('../lib/database')(file);
  db.prepare("INSERT OR REPLACE INTO bankroll (sport, initial_banca, current_banca) VALUES ('cs', 100, 100)").run();
  try { fn(db); } finally {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  }
}

function insertTip(db, o = {}) {
  const row = {
    sport: 'cs', match_id: 'cs_ps_1', market_type: 'ML', stake: '1u', odds: 2, is_shadow: 0, result: null,
    stake_reais: 5, profit_reais: null, sent_at: '2026-12-17 14:55:00', ...o,
  };
  const id = db.prepare(`INSERT INTO tips (sport, match_id, market_type, stake, odds, is_shadow, archived, result,
      stake_reais, profit_reais, sent_at, participant1, participant2, tip_participant, event_name)
    VALUES (@sport, @match_id, @market_type, @stake, @odds, @is_shadow, 0, @result, @stake_reais, @profit_reais,
      @sent_at, 'A', 'B', 'A', 'League')`).run(row).lastInsertRowid;
  return db.prepare('SELECT * FROM tips WHERE id = ?').get(id);
}

const bank = (db) => db.prepare("SELECT current_banca b FROM bankroll WHERE sport = 'cs'").get().b;
const near = (a, b) => Math.abs(a - b) < 1e-6;

/** A tip whose bet is still open when the match ends: settled as a win at the issued odd (+5.00). */
function settledBeforeResolve(db) {
  const tip = insertTip(db);
  enqueueAutoBet(db, tip, { marketId: 'ML', side: 't1' }, { AUTO_BET_ENABLED: 'true' }, NOW);
  const bet = claimNextAutoBet(db, NOW);
  db.prepare("UPDATE tips SET result = 'win', profit_reais = 5 WHERE id = ?").run(tip.id);
  db.prepare("UPDATE bankroll SET current_banca = 105 WHERE sport = 'cs'").run();
  return { tip, bet };
}

module.exports = function (t) {
  t.test('bet rejected after the tip was settled: the profit leaves the bankroll', () => withDb((db) => {
    const { bet } = settledBeforeResolve(db);
    resolveAutoBet(db, bet.id, { status: 'rejected', reason: 'x' }, NOW);
    t.assert(near(bank(db), 100), `banca ${bank(db)}`);
  }));

  t.test('bet placed at another odd after the tip was settled: profit follows the placed odd', () => withDb((db) => {
    const { tip, bet } = settledBeforeResolve(db);
    resolveAutoBet(db, bet.id, { status: 'placed', placedOdd: 1.9 }, NOW);
    const row = db.prepare('SELECT profit_reais, odds FROM tips WHERE id = ?').get(tip.id);
    t.assert(near(row.profit_reais, 4.5) && near(bank(db), 104.5), `${JSON.stringify(row)} banca ${bank(db)}`);
  }));

  t.test('a real tip that never reached the bet queue goes to shadow after 10 min', () => withDb((db) => {
    const old = insertTip(db, { sent_at: '2026-12-17 14:45:00' });
    const recent = insertTip(db, { match_id: 'cs_ps_2' });
    const ids = rejectOrphanTips(db, {}, NOW);
    t.assert(ids.length === 1 && ids[0] === old.id, `got ${ids}`);
    const shadow = (id) => db.prepare('SELECT is_shadow s FROM tips WHERE id = ?').get(id).s;
    t.assert(shadow(old.id) === 1 && shadow(recent.id) === 0, 'only the old one');
  }));

  t.test('archiving a settled real tip takes its profit out of the bankroll, restoring puts it back', () => withDb((db) => {
    const tip = insertTip(db, { result: 'loss', profit_reais: -5 });
    db.prepare("UPDATE bankroll SET current_banca = 95 WHERE sport = 'cs'").run();
    t.assert(setTipArchived(db, tip.id, true) && near(bank(db), 100), `archived: ${bank(db)}`);
    t.assert(!setTipArchived(db, tip.id, true) && near(bank(db), 100), 'twice changes nothing');
    t.assert(setTipArchived(db, tip.id, false) && near(bank(db), 95), `restored: ${bank(db)}`);
    const shadow = insertTip(db, { match_id: 'cs_ps_3', result: 'win', profit_reais: 5, is_shadow: 1 });
    t.assert(setTipArchived(db, shadow.id, true) && near(bank(db), 95), 'a shadow tip never touched it');
  }));

  const MT = { market_type: 'TOTAL', match_id: 'cs_ps_9::mt::total::over::lnP2.5' };
  const SHADOW = { id: 1, sport: 'cs', market: 'total', side: 'over', line: 2.5, team1: 'A', team2: 'B', odd: 2 };

  t.test('unsettled market tip gets the same result credited again', () => withDb((db) => {
    const tip = insertTip(db, { ...MT, sent_at: new Date().toISOString() });
    propagateMtResultToTips(db, SHADOW, 'win', 1);
    t.assert(near(bank(db), 105), `first settle: ${bank(db)}`);
    db.prepare('UPDATE tips SET result = NULL, profit_reais = NULL WHERE id = ?').run(tip.id);
    db.prepare("UPDATE bankroll SET current_banca = 100 WHERE sport = 'cs'").run();
    db.prepare(`INSERT INTO tip_settlement_audit (tip_id, sport, prev_result, new_result, source)
      VALUES (?, 'cs', 'win', NULL, '/reopen-tip')`).run(tip.id);
    propagateMtResultToTips(db, SHADOW, 'win', 1);
    t.assert(near(bank(db), 105), `second settle: ${bank(db)}`);
  }));

  t.test('market tip sent back to shadow gets its result without touching the bankroll', () => withDb((db) => {
    const tip = insertTip(db, { ...MT, is_shadow: 1, sent_at: new Date().toISOString() });
    propagateMtResultToTips(db, SHADOW, 'loss', -1);
    const row = db.prepare('SELECT result, profit_reais p FROM tips WHERE id = ?').get(tip.id);
    t.assert(row.result === 'loss' && near(row.p, -5) && near(bank(db), 100), `${JSON.stringify(row)} ${bank(db)}`);
  }));

  t.test('MT_REAL_MATCH_SQL: pairs the same market, side and line only', () => withDb((db) => {
    const same = db.prepare(`SELECT ${MT_REAL_MATCH_SQL} ok FROM (SELECT ? match_id, ? market_type) t,
      (SELECT ? market, ? side, ? line) mts`);
    const ok = (...a) => !!same.get(...a).ok;
    const id = 'x::mt::handicapGames::home::lnN3.5';
    t.assert(ok(id, 'HANDICAP_GAMES', 'handicapGames', 'home', -3.5), 'same tip');
    t.assert(!ok(id, 'HANDICAP_GAMES', 'handicapGames', 'away', 3.5), 'other side');
    t.assert(!ok(id, 'HANDICAP_GAMES', 'handicapGames', 'home', -4.5), 'other line');
    t.assert(ok('x::mt::totals::over::lnP3', 'TOTAL', 'totals', 'over', 3), 'whole line');
    t.assert(ok('x::mt::draw::d', 'DRAW', 'draw', 'd', null), 'no line');
    t.assert(ok('x', 'TOTAL', 'total', 'over', 2.5), 'old tip without the ::mt:: id');
  }));

  t.test('permanent disable list: a read error does not unblock the markets', () => {
    const { loadSet, invalidateCache } = require('../lib/mt-permanent-disable');
    const good = { prepare: () => ({ all: () => [{ sport: 'cs', market: 'total', side: 'over', tier: null }] }) };
    const bad = { prepare: () => { throw new Error('database is locked'); } };
    invalidateCache();
    let threw = false;
    try { loadSet(bad); } catch (_) { threw = true; }
    t.assert(threw, 'nothing read yet: refuses');
    const size = loadSet(good).size;
    t.assert(size === 1 && loadSet(bad, { skipCache: true }).size === 1, 'keeps the last good list');
    invalidateCache();
  });

  t.test('db retention deletes old promotion logs', () => withDb((db) => {
    db.prepare(`INSERT INTO mt_auto_promote_log (ts, sport, market, action) VALUES ('2020-01-01 00:00:00', 'cs', 'total', 'x')`)
      .run();
    const r = runDbRetentionCycle(db);
    t.assert(r.total_deleted === 1 && r.results.every((x) => !x.skipped && !x.error), JSON.stringify(r.results));
  }));
};
