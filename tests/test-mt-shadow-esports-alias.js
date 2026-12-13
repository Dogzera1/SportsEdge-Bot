'use strict';

// Esports MT settle when the result source spells a team differently from Pinnacle
// ("V Team" vs "V", "NAVI" vs "Natus Vincere"): row-find and orientation both use nameMatches.
const Database = require('better-sqlite3');
const { settleShadowTips } = require('../lib/market-tips-shadow');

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
const ts = h => new Date(Date.now() + h * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
const iso = h => new Date(Date.now() + h * 3600 * 1000).toISOString();

function addTip(db, o) {
  return db.prepare(`INSERT INTO market_tips_shadow
    (sport, team1, team2, best_of, market, line, side, odd, stake_units, created_at, match_start_at)
    VALUES (@sport, @team1, @team2, @best_of, @market, @line, @side, 1.9, 1, @created_at, @match_start_at)`)
    .run({ best_of: 3, line: null, side: null, created_at: ts(-6), match_start_at: iso(-4), ...o }).lastInsertRowid;
}
function addResult(db, o) {
  db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, resolved_at)
    VALUES (@match_id, @game, @team1, @team2, @winner, @final_score, @resolved_at)`)
    .run({ resolved_at: ts(-1), ...o });
}
const result = (db, id) => db.prepare('SELECT result FROM market_tips_shadow WHERE id = ?').get(id).result;

module.exports = function (t) {
  t.test('dota total settles when the source drops the "Team" suffix', () => {
    const db = seedDb();
    addResult(db, { match_id: 'dota2_odseries_1', game: 'dota2', team1: 'V', team2: 'Kalmychata',
      winner: 'Kalmychata', final_score: 'Bo3 0-2' });
    const id = addTip(db, { sport: 'dota2', team1: 'Kalmychata', team2: 'V Team', market: 'total',
      line: 2.5, side: 'under' });
    settleShadowTips(db);
    t.assert(result(db, id) === 'win', `expected win, got ${result(db, id)}`);
  });

  t.test('short name inside the other team name does not invert the winner', () => {
    const db = seedDb();
    addResult(db, { match_id: 'dota2_odseries_2', game: 'dota2', team1: 'V', team2: 'Virtus.pro',
      winner: 'V', final_score: 'Bo3 2-0' });
    const id = addTip(db, { sport: 'dota2', team1: 'Virtus.pro', team2: 'V Team', market: 'ML', side: 'team2' });
    settleShadowTips(db);
    t.assert(result(db, id) === 'win', `expected win, got ${result(db, id)}`);
  });

  t.test('cs alias table maps NAVI to Natus Vincere', () => {
    const db = seedDb();
    addResult(db, { match_id: 'cs2_ps_1', game: 'cs2', team1: 'Natus Vincere', team2: 'FaZe',
      winner: 'Natus Vincere', final_score: 'Bo3 2-0' });
    const id = addTip(db, { sport: 'cs', team1: 'FaZe Clan', team2: 'NAVI', market: 'total', line: 2.5, side: 'under' });
    settleShadowTips(db);
    t.assert(result(db, id) === 'win', `expected win, got ${result(db, id)}`);
  });

  t.test('academy roster is not matched to the main roster', () => {
    const db = seedDb();
    addResult(db, { match_id: 'cs2_ps_2', game: 'cs2', team1: 'Prestige', team2: 'NAVI',
      winner: 'NAVI', final_score: 'Bo3 0-2' });
    const id = addTip(db, { sport: 'cs', team1: 'Prestige', team2: 'NAVI Junior', market: 'total', line: 2.5, side: 'under' });
    settleShadowTips(db);
    t.assert(result(db, id) === null, `expected pending, got ${result(db, id)}`);
  });
};
