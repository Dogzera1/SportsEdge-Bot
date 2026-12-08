'use strict';

// Football halves / basket quarters: ESPN linescore parse, merge into
// match_results.result_meta_json, and settle of 1h_* / *_qN shadow markets.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { parseEvent } = require('../lib/espn-soccer');
const { parseFinished } = require('../lib/espn-basket');
const { settleShadowTips, settlePeriodMarket } = require('../lib/market-tips-shadow');

const ls = (...v) => v.map((x, i) => ({ value: x, displayValue: String(x), period: i + 1 }));
function espnEvent(status, home, away) {
  return {
    id: '777', date: '2026-12-06T15:00Z',
    competitions: [{
      status: { type: { name: status, completed: true } },
      competitors: [
        { homeAway: 'home', team: { displayName: home.name }, score: String(home.score), linescores: home.ls },
        { homeAway: 'away', team: { displayName: away.name }, score: String(away.score), linescores: away.ls },
      ],
    }],
  };
}

function seedDb() {
  global._mtStuckSkip = new Map();
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE market_tips_shadow (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sport TEXT, match_key TEXT, team1 TEXT, team2 TEXT,
      league TEXT, best_of INTEGER, market TEXT, line REAL, side TEXT, label TEXT, p_model REAL,
      p_implied REAL, odd REAL, ev_pct REAL, stake_units REAL, created_at TEXT, settled_at TEXT,
      result TEXT, profit_units REAL, meta_json TEXT, admin_dm_sent_at TEXT, close_odd REAL,
      clv_pct REAL, close_captured_at TEXT, is_live INTEGER, model_version TEXT, regime_tag TEXT,
      would_be_rejected_by TEXT, match_id_ref TEXT, archived INTEGER, gate_state TEXT,
      match_start_at TEXT, model_p_raw REAL, clv_history TEXT);
    CREATE TABLE match_results (
      match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT, final_score TEXT,
      league TEXT, resolved_at TEXT, result_meta_json TEXT);
    CREATE TABLE oracleselixir_games (date TEXT, teamname TEXT);
  `);
  return db;
}
const ts = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
function addTip(db, o) {
  return db.prepare(`INSERT INTO market_tips_shadow
    (sport, team1, team2, market, line, side, odd, stake_units, created_at, match_start_at)
    VALUES (@sport, @team1, @team2, @market, @line, @side, 2, 1, @created_at, @match_start_at)`)
    .run({ line: 0, created_at: ts(-4), match_start_at: ts(-3).replace(' ', 'T') + 'Z', ...o }).lastInsertRowid;
}
function addResult(db, o) {
  db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, resolved_at, result_meta_json)
    VALUES (@match_id, @game, @team1, @team2, @winner, @final_score, @resolved_at, @meta)`)
    .run({ resolved_at: ts(-3), meta: null, ...o });
}
const resultOf = (db, id) => db.prepare('SELECT result FROM market_tips_shadow WHERE id = ?').get(id).result;
const meta = (periods) => JSON.stringify({ periods, period_source: 'espn' });

module.exports = function (t) {
  // ── Parse ──
  t.test('football parse: halves stored when they add up to the full-time score', () => {
    const m = parseEvent(espnEvent('STATUS_FULL_TIME',
      { name: 'Chelsea', score: 3, ls: ls(1, 2) }, { name: 'Wolves', score: 1, ls: ls(0, 1) }), 'eng.1');
    t.assert(JSON.stringify(m.periods) === JSON.stringify([{ p: 1, home: 1, away: 0 }, { p: 2, home: 2, away: 1 }]),
      JSON.stringify(m.periods));
  });

  t.test('football parse: AET/PEN keep only the two halves', () => {
    const m = parseEvent(espnEvent('STATUS_FINAL_PEN',
      { name: 'A', score: 6, ls: ls(1, 0, 0, 0, 5) }, { name: 'B', score: 5, ls: ls(0, 1, 0, 0, 4) }), 'uefa.champions');
    t.assert(m.periods.length === 2 && m.periods[0].home === 1 && m.periods[1].away === 1, JSON.stringify(m.periods));
    t.assert(m.score === '1-1', `regulation score expected, got ${m.score}`);
  });

  t.test('football parse: no linescores (current scoreboard) or a missing half → no periods', () => {
    const none = parseEvent(espnEvent('STATUS_FULL_TIME', { name: 'A', score: 1 }, { name: 'B', score: 0 }), 'eng.1');
    const half = parseEvent(espnEvent('STATUS_FULL_TIME',
      { name: 'A', score: 1, ls: ls(1) }, { name: 'B', score: 0, ls: ls(0) }), 'eng.1');
    t.assert(none.periods === null && half.periods === null, 'expected null periods');
  });

  t.test('basket parse: four quarters plus OT, summing to the final score', () => {
    const m = parseFinished(espnEvent('STATUS_FINAL',
      { name: 'Houston Rockets', score: 121, ls: ls(31, 41, 22, 17, 10) },
      { name: 'Phoenix Suns', score: 118, ls: ls(25, 26, 26, 33, 8) }), 'nba');
    t.assert(m.periods.length === 5 && m.periods[4].p === 5 && m.periods[4].home === 10, JSON.stringify(m.periods));
  });

  t.test('basket parse: three quarters or a sum mismatch → no periods', () => {
    const three = parseFinished(espnEvent('STATUS_FINAL',
      { name: 'A', score: 80, ls: ls(30, 30, 20) }, { name: 'B', score: 70, ls: ls(20, 20, 30) }), 'nba');
    const bad = parseFinished(espnEvent('STATUS_FINAL',
      { name: 'A', score: 99, ls: ls(30, 30, 20, 10) }, { name: 'B', score: 70, ls: ls(20, 20, 20, 10) }), 'nba');
    t.assert(three.periods === null && bad.periods === null, 'expected null periods');
  });

  // ── Merge into result_meta_json (real statement from lib/database.js) ──
  t.test('mergeMatchResultPeriods keeps other meta keys and re-sync updates the row', () => {
    const tempPath = path.join(os.tmpdir(), `sportsedge-periods-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
    const { db, stmts } = require('../lib/database')(tempPath);
    try {
      stmts.upsertMatchResultWithDate.run('espn_1', 'football', 'A', 'B', 'A', '2-1', 'L', '2026-12-06 15:00:00');
      db.prepare(`UPDATE match_results SET result_meta_json = '{"maps":[{"n":1}]}' WHERE match_id = 'espn_1'`).run();
      stmts.upsertMatchResultWithDate.run('espn_1', 'football', 'A', 'B', 'A', '2-1', 'L', '2026-12-06 15:00:00');
      stmts.mergeMatchResultPeriods.run(JSON.stringify([{ p: 1, home: 1, away: 0 }, { p: 2, home: 1, away: 1 }]), 'espn_1', 'football');
      const j = JSON.parse(db.prepare(`SELECT result_meta_json j FROM match_results WHERE match_id = 'espn_1'`).get().j);
      t.assert(j.maps.length === 1 && j.periods.length === 2 && j.period_source === 'espn', JSON.stringify(j));
    } finally {
      db.close();
      for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tempPath + s); } catch (_) {} }
    }
  });

  // ── Settle (pure) ──
  const ps = { t1: 1, t2: 1 };
  t.test('1h_totals: over, under and push on a whole line', () => {
    t.assert(settlePeriodMarket({ market: '1h_totals', side: 'over', line: 1.5 }, ps) === 'win', 'over');
    t.assert(settlePeriodMarket({ market: '1h_totals', side: 'under', line: 1.5 }, ps) === 'loss', 'under');
    t.assert(settlePeriodMarket({ market: '1h_totals', side: 'under', line: 2 }, ps) === 'void', 'push');
  });

  t.test('1h_ml: home/draw/away', () => {
    t.assert(settlePeriodMarket({ market: '1h_ml', side: 'draw' }, ps) === 'win', 'draw');
    t.assert(settlePeriodMarket({ market: '1h_ml', side: 'home' }, { t1: 2, t2: 0 }) === 'win', 'home');
    t.assert(settlePeriodMarket({ market: '1h_ml', side: 'away' }, { t1: 2, t2: 0 }) === 'loss', 'away');
  });

  t.test('1h_btts: yes only when both scored in the half', () => {
    t.assert(settlePeriodMarket({ market: '1h_btts', side: 'yes' }, ps) === 'win', 'yes');
    t.assert(settlePeriodMarket({ market: '1h_btts', side: 'no' }, { t1: 2, t2: 0 }) === 'win', 'no');
  });

  t.test('handicap_qN / total_qN: cover, push and total', () => {
    const q = { t1: 30, t2: 25 };
    t.assert(settlePeriodMarket({ market: 'handicap_q2', side: 'team1', line: -4.5 }, q) === 'win', 't1 -4.5');
    t.assert(settlePeriodMarket({ market: 'handicap_q2', side: 'team2', line: 5 }, q) === 'void', 't2 +5 push');
    t.assert(settlePeriodMarket({ market: 'total_q2', side: 'under', line: 54.5 }, q) === 'loss', 'under 54.5');
  });

  // ── Settle end-to-end (orientation + pending without periods) ──
  t.test('football 1H settles from the row halves with home/away inverted', () => {
    const db = seedDb();
    // ESPN row home = Wolverhampton (shadow away); first half 2-0 to Wolves.
    addResult(db, { match_id: 'espn_9', game: 'football', team1: 'Wolverhampton Wanderers', team2: 'Chelsea',
      winner: 'Wolverhampton Wanderers', final_score: '2-1',
      meta: meta([{ p: 1, home: 2, away: 0 }, { p: 2, home: 0, away: 1 }]) });
    const ml = addTip(db, { sport: 'football', team1: 'Chelsea', team2: 'Wolves', market: '1h_ml', side: 'away' });
    const tot = addTip(db, { sport: 'football', team1: 'Chelsea', team2: 'Wolves', market: '1h_totals', line: 1.5, side: 'over' });
    settleShadowTips(db);
    t.assert(resultOf(db, ml) === 'win', `1h_ml away expected win, got ${resultOf(db, ml)}`);
    t.assert(resultOf(db, tot) === 'win', `1h_totals over 1.5 expected win, got ${resultOf(db, tot)}`);
  });

  t.test('basket quarter handicap follows the inverted row', () => {
    const db = seedDb();
    // Row home = Spurs (shadow team2). Q3: Spurs 20, Wolves 30 → shadow team1 +10.
    addResult(db, { match_id: 'espn_basket_5', game: 'basket', team1: 'San Antonio Spurs', team2: 'Minnesota Timberwolves',
      winner: 'Minnesota Timberwolves', final_score: '100-110',
      meta: meta([1, 2, 3, 4].map(p => ({ p, home: p === 3 ? 20 : 27, away: p === 3 ? 30 : 27 }))) });
    const id = addTip(db, { sport: 'basket', team1: 'Minnesota Timberwolves', team2: 'San Antonio Spurs',
      market: 'handicap_q3', line: -9.5, side: 'team1' });
    settleShadowTips(db);
    t.assert(resultOf(db, id) === 'win', `expected win, got ${resultOf(db, id)}`);
  });

  t.test('period market without the period stays pending', () => {
    const db = seedDb();
    addResult(db, { match_id: 'espn_basket_6', game: 'basket', team1: 'Utah Jazz', team2: 'Milwaukee Bucks',
      winner: 'Utah Jazz', final_score: '136-109' });
    const id = addTip(db, { sport: 'basket', team1: 'Utah Jazz', team2: 'Milwaukee Bucks',
      market: 'total_q1', line: 55.5, side: 'over' });
    settleShadowTips(db);
    t.assert(resultOf(db, id) === null, `expected pending, got ${resultOf(db, id)}`);
  });
};
