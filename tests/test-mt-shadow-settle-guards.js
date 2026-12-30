'use strict';

// settleShadowTips guards on an in-memory DB:
//   - force (4h shadow_settle_force cron) only bypasses the cooldown: it must not
//     void games that have not been played, nor settle against the pair's
//     previous game (forward-only guard).
const Database = require('better-sqlite3');
const { settleShadowTips, parseTennisScore } = require('../lib/market-tips-shadow');
const { computeMtResultFromScore } = require('../lib/tennis-mt-settle');

function seedDb() {
  // settle keeps a per-id cooldown map in a global; fresh DBs reuse ids.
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
    CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, match_id TEXT, participant1 TEXT, participant2 TEXT,
      market_type TEXT, tip_participant TEXT, match_start_at TEXT, sent_at TEXT, result TEXT, is_live INTEGER,
      is_shadow INTEGER, archived INTEGER, tip_context_json TEXT);
  `);
  return db;
}

// SQLite-style UTC timestamp, offset in hours from now.
function ts(hours) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}
function iso(hours) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

function addTip(db, o) {
  const r = db.prepare(`INSERT INTO market_tips_shadow
    (sport, team1, team2, league, best_of, market, line, side, odd, stake_units, created_at, match_start_at, match_id_ref, close_odd)
    VALUES (@sport, @team1, @team2, @league, @best_of, @market, @line, @side, @odd, 1, @created_at, @match_start_at, @match_id_ref, @close_odd)`)
    .run({ league: null, best_of: null, line: null, side: null, odd: 1.9, match_start_at: null,
      match_id_ref: null, close_odd: null, ...o });
  return r.lastInsertRowid;
}
function addResult(db, o) {
  db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, league, resolved_at)
    VALUES (@match_id, @game, @team1, @team2, @winner, @final_score, @league, @resolved_at)`)
    .run({ league: null, final_score: '', ...o });
}
function row(db, id) {
  return db.prepare('SELECT result, profit_units, close_odd, clv_pct FROM market_tips_shadow WHERE id = ?').get(id);
}

module.exports = function (t) {
  t.test('force does not void a football tip whose game is days ahead', () => {
    const db = seedDb();
    const id = addTip(db, { sport: 'football', team1: 'Santos', team2: 'Coritiba', market: 'totals',
      line: 2.5, side: 'over', created_at: ts(-3), match_start_at: iso(72) });
    settleShadowTips(db, { force: true });
    t.assert(row(db, id).result === null, `expected pending, got ${row(db, id).result}`);
  });

  t.test('force does not void a pre-game esports tip (no result yet, created 3h ago)', () => {
    const db = seedDb();
    const id = addTip(db, { sport: 'lol', team1: 'T1', team2: 'Gen.G', market: 'ML', side: 'team1',
      created_at: ts(-3), match_start_at: iso(5) });
    settleShadowTips(db, { force: true });
    t.assert(row(db, id).result === null, `expected pending, got ${row(db, id).result}`);
  });

  t.test('force never settles a tip against the pair\'s previous game', () => {
    const db = seedDb();
    // Previous meeting resolved 2 days before the tip; tip's game starts in 4h.
    addResult(db, { match_id: 'espn_tennis_1', game: 'tennis', team1: 'Jannik Sinner',
      team2: 'Carlos Alcaraz', winner: 'Jannik Sinner', final_score: '6-4 6-4', resolved_at: ts(-50) });
    const id = addTip(db, { sport: 'tennis', team1: 'Jannik Sinner', team2: 'Carlos Alcaraz',
      market: 'ML', side: 'team2', created_at: ts(-3), match_start_at: iso(4) });
    settleShadowTips(db, { force: true });
    t.assert(row(db, id).result === null, `expected pending, got ${row(db, id).result}`);
  });

  t.test('zombie with only a previous-game candidate is voided, never settled', () => {
    const db = seedDb();
    addResult(db, { match_id: 'ps_1', game: 'lol', team1: 'T1', team2: 'Gen.G', winner: 'T1',
      final_score: 'Bo3 2-0', resolved_at: ts(-80) });
    const id = addTip(db, { sport: 'lol', team1: 'T1', team2: 'Gen.G', market: 'ML', side: 'team2',
      created_at: ts(-60), match_start_at: iso(-50) });
    settleShadowTips(db);
    t.assert(row(db, id).result === 'void', `expected void, got ${row(db, id).result}`);
  });

  t.test('forward candidate still settles normally', () => {
    const db = seedDb();
    addResult(db, { match_id: 'ps_2', game: 'lol', team1: 'T1', team2: 'Gen.G', winner: 'Gen.G',
      final_score: 'Bo3 1-2', resolved_at: ts(-1) });
    const id = addTip(db, { sport: 'lol', team1: 'T1', team2: 'Gen.G', market: 'ML', side: 'team2',
      created_at: ts(-6), match_start_at: iso(-3) });
    settleShadowTips(db, { force: true });
    t.assert(row(db, id).result === 'win', `expected win, got ${row(db, id).result}`);
  });

  // Football: shadow home "Wolves" (Pinnacle) vs ESPN row reversed + long name.
  function footballCase(market, side, line) {
    const db = seedDb();
    addResult(db, { match_id: 'espn_1', game: 'football', team1: 'Chelsea',
      team2: 'Wolverhampton Wanderers', winner: 'Wolverhampton Wanderers', final_score: '1-3',
      resolved_at: ts(-2) });
    const id = addTip(db, { sport: 'football', team1: 'Wolves', team2: 'Chelsea', market, side, line,
      created_at: ts(-30), match_start_at: iso(-3) });
    settleShadowTips(db);
    return row(db, id).result;
  }
  t.test('football ML: alias row-find + reversed row → home pick wins', () => {
    const r = footballCase('ML', 'home', null);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football ML: away pick loses', () => {
    const r = footballCase('ML', 'away', null);
    t.assert(r === 'loss', `expected loss, got ${r}`);
  });
  t.test('football AH home -1.5 covers a 2-goal win (row reversed, 3-1)', () => {
    const r = footballCase('handicap', 'home', -1.5);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football AH away side uses -line (home line -1.5 → away +1.5 loses)', () => {
    const r = footballCase('handicap', 'away', -1.5);
    t.assert(r === 'loss', `expected loss, got ${r}`);
  });

  // ── Football BTTS / doubleChance / correctScore reachable (row reversed: Wolves won 3-1) ──
  t.test('football btts yes wins on 1-3', () => {
    const r = footballCase('btts', 'yes', null);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football doubleChance scanner side h_d (Wolves or draw) wins', () => {
    const r = footballCase('doubleChance', 'h_d', null);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football doubleChance d_a (draw or Chelsea) loses', () => {
    const r = footballCase('doubleChance', 'd_a', null);
    t.assert(r === 'loss', `expected loss, got ${r}`);
  });
  t.test('football correctScore oriented to shadow home-away (3-1 wins, row says 1-3)', () => {
    const r = footballCase('correctScore', '3-1', null);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football btts is not voided by cleanup #1 after 3 days', () => {
    const db = seedDb();
    const id = addTip(db, { sport: 'football', team1: 'Wolves', team2: 'Chelsea', market: 'btts',
      side: 'yes', created_at: ts(-100), match_start_at: iso(-4) });
    settleShadowTips(db);
    t.assert(row(db, id).result === null, `expected pending, got ${row(db, id).result}`);
  });

  // ── Whole-number total lines push ──
  for (const side of ['over', 'under']) {
    t.test(`basket total 220 landing on 220 is a push (${side})`, () => {
      const db = seedDb();
      addResult(db, { match_id: 'basket_pin_1', game: 'basket', team1: 'Boston Celtics',
        team2: 'New York Knicks', winner: 'Boston Celtics', final_score: '115-105', resolved_at: ts(-1) });
      const id = addTip(db, { sport: 'basket', team1: 'Boston Celtics', team2: 'New York Knicks',
        market: 'total', side, line: 220, created_at: ts(-6), match_start_at: iso(-3) });
      settleShadowTips(db);
      t.assert(row(db, id).result === 'void', `expected void, got ${row(db, id).result}`);
    });
  }
  t.test('esports total maps line 2 on a 2-0 is a push', () => {
    const db = seedDb();
    addResult(db, { match_id: 'ps_3', game: 'lol', team1: 'T1', team2: 'Gen.G', winner: 'T1',
      final_score: 'Bo3 2-0', resolved_at: ts(-1) });
    const id = addTip(db, { sport: 'lol', team1: 'T1', team2: 'Gen.G', market: 'total', side: 'under',
      line: 2, created_at: ts(-6), match_start_at: iso(-3) });
    settleShadowTips(db);
    t.assert(row(db, id).result === 'void', `expected void, got ${row(db, id).result}`);
  });

  // ── Tennis: retirement without RET token + HG orientation by sets ──
  t.test('parseTennisScore: "7-6(7-5) 6-4" tiebreak is not an extra set', () => {
    const p = parseTennisScore('7-6(7-5) 6-4');
    t.assert(p.setCount === 2 && p.totalGames === 23 && p.hasTiebreak && !p.incomplete,
      JSON.stringify(p));
  });
  t.test('parseTennisScore: incomplete last set / winner < 2 sets / Fast4 complete', () => {
    t.assert(parseTennisScore('6-2 3-1').incomplete === true, '6-2 3-1');
    t.assert(parseTennisScore('6-4').incomplete === true, '6-4 single set');
    t.assert(parseTennisScore('6-4 3-6 7-6(5)').incomplete === false, 'full 3 sets');
    t.assert(parseTennisScore('6-3 3-6 10-7').incomplete === false, 'super-TB');
    t.assert(parseTennisScore('4-3(5) 4-2 4-1').incomplete === false, 'Fast4');
    t.assert(parseTennisScore('6-2 3-1 RET').retired === true, 'RET token');
  });

  function tennisCase(market, side, line, score, winner) {
    const db = seedDb();
    addResult(db, { match_id: 'espn_tennis_9', game: 'tennis', team1: 'Jannik Sinner',
      team2: 'Carlos Alcaraz', winner, final_score: score, resolved_at: ts(-1) });
    const id = addTip(db, { sport: 'tennis', team1: 'Jannik Sinner', team2: 'Carlos Alcaraz',
      market, side, line, created_at: ts(-5), match_start_at: iso(-3) });
    settleShadowTips(db);
    return row(db, id).result;
  }
  t.test('tennis retirement without token: totalGames is void', () => {
    const r = tennisCase('totalGames', 'over', 10.5, '6-2 3-1', 'Jannik Sinner');
    t.assert(r === 'void', `expected void, got ${r}`);
  });
  t.test('tennis retirement without token: ML is void (house rule documented)', () => {
    const r = tennisCase('ML', 'team2', null, '6-2 3-1', 'Jannik Sinner');
    t.assert(r === 'void', `expected void, got ${r}`);
  });
  t.test('tennis HG oriented by sets: winner with fewer games, -0.5 loses', () => {
    // Sinner wins 2-1 in sets but 17-18 in games.
    const r = tennisCase('handicapGames', 'team1', -0.5, '7-6 3-6 7-6', 'Jannik Sinner');
    t.assert(r === 'loss', `expected loss, got ${r}`);
  });
  t.test('tennis-mt-settle HG oriented by sets (same case)', () => {
    const r = computeMtResultFromScore({ market: 'handicapGames', side: 'home', line: -0.5,
      finalScore: '7-6 3-6 7-6', winnerIs1: true });
    t.assert(r === 'loss', `expected loss, got ${r}`);
  });
  t.test('tennis-mt-settle: "6-2 3-1" without token is void', () => {
    const r = computeMtResultFromScore({ market: 'totalGames', side: 'under', line: 12.5,
      finalScore: '6-2 3-1', winnerIs1: true });
    t.assert(r === 'void', `expected void, got ${r}`);
  });

  t.test('parseTennisScore: plain "7-6" (no tiebreak points) is a tiebreak set', () => {
    t.assert(parseTennisScore('7-6 6-4').hasTiebreak === true, '7-6 6-4');
    t.assert(parseTennisScore('6-7 6-4 6-3').hasTiebreak === true, '6-7 6-4 6-3');
    t.assert(parseTennisScore('7-5 6-4').hasTiebreak === false, '7-5 6-4');
  });
  t.test('tennis tiebreakMatch yes wins on a plain "7-6 6-4"', () => {
    const r = tennisCase('tiebreakMatch', 'yes', null, '7-6 6-4', 'Jannik Sinner');
    t.assert(r === 'win', `expected win, got ${r}`);
  });

  // ── Football team totals (row reversed: Chelsea 1 - 3 Wolves; shadow home = Wolves) ──
  t.test('football home_total over 2.5: home (Wolves) scored 3 → win', () => {
    const r = footballCase('home_total', 'over', 2.5);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football away_total over 1.5: away (Chelsea) scored 1 → loss', () => {
    const r = footballCase('away_total', 'over', 1.5);
    t.assert(r === 'loss', `expected loss, got ${r}`);
  });
  t.test('football away_total under 1.5: away scored 1 → win', () => {
    const r = footballCase('away_total', 'under', 1.5);
    t.assert(r === 'win', `expected win, got ${r}`);
  });
  t.test('football home_total whole line 3 on 3 goals is a push', () => {
    const r = footballCase('home_total', 'under', 3);
    t.assert(r === 'void', `expected void, got ${r}`);
  });

  t.test('esports MT never settles against the academy match of the same orgs', () => {
    const db = seedDb();
    addResult(db, { match_id: 'ps_9', game: 'lol', team1: 'T1 Academy', team2: 'KT Rolster Challengers',
      winner: 'KT Rolster Challengers', final_score: 'Bo3 0-2', league: 'LCK Challengers League', resolved_at: ts(-1) });
    const id = addTip(db, { sport: 'lol', team1: 'T1', team2: 'KT Rolster', market: 'ML', side: 'team1',
      league: 'LCK', created_at: ts(-6), match_start_at: iso(-3) });
    settleShadowTips(db, { force: true });
    t.assert(row(db, id).result !== 'loss' && row(db, id).result !== 'win', `settled: ${row(db, id).result}`);
  });

  t.test('football MT never settles against the B teams of the same clubs', () => {
    const db = seedDb();
    addResult(db, { match_id: 'espn_9', game: 'football', team1: 'Benfica B', team2: 'Porto B',
      winner: 'Porto B', final_score: '0-3', resolved_at: ts(-2) });
    const id = addTip(db, { sport: 'football', team1: 'Benfica', team2: 'Porto', market: 'totals', line: 2.5,
      side: 'over', created_at: ts(-6), match_start_at: iso(-3) });
    settleShadowTips(db, { force: true });
    t.assert(row(db, id).result !== 'win' && row(db, id).result !== 'loss', `settled: ${row(db, id).result}`);
  });
};

module.exports.helpers = { seedDb, ts, iso, addTip, addResult, row };
