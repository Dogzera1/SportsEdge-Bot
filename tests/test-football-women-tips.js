'use strict';

// lib/football-women: women's 1X2 shadow tips, priced at auge and settled from the women's results only.
const Database = require('better-sqlite3');
const women = require('../lib/football-women');
const { settleShadowTips } = require('../lib/market-tips-shadow');
const { captureMarketTipsClv } = require('../lib/clv-capture');
const { pickFromMarketTip, fairClose } = require('../lib/fair-close');
const { mtShadowText } = require('../lib/shadow-dm');

const HOUR = 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const sqlTs = (ms) => iso(ms).slice(0, 19).replace('T', ' ');

function seedDb() {
  global._mtStuckSkip = new Map(); // per-id settle cooldown; fresh DBs reuse ids
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE market_tips_shadow (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sport TEXT, match_key TEXT, team1 TEXT, team2 TEXT,
      league TEXT, best_of INTEGER, market TEXT, line REAL, side TEXT, label TEXT, p_model REAL,
      p_implied REAL, odd REAL, ev_pct REAL, stake_units REAL, created_at TEXT DEFAULT (datetime('now')),
      settled_at TEXT, result TEXT, profit_units REAL, meta_json TEXT, admin_dm_sent_at TEXT, close_odd REAL,
      clv_pct REAL, close_captured_at TEXT, is_live INTEGER, model_version TEXT, regime_tag TEXT,
      would_be_rejected_by TEXT, match_id_ref TEXT, archived INTEGER, gate_state TEXT,
      match_start_at TEXT, model_p_raw REAL, clv_history TEXT);
    CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT, final_score TEXT,
      league TEXT, resolved_at TEXT, result_meta_json TEXT);
    CREATE TABLE oracleselixir_games (date TEXT, teamname TEXT);
    CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, match_id TEXT, participant1 TEXT, participant2 TEXT,
      market_type TEXT, tip_participant TEXT, match_start_at TEXT, sent_at TEXT, result TEXT, is_live INTEGER,
      is_shadow INTEGER, archived INTEGER, tip_context_json TEXT);
    CREATE TABLE betby_events (brand TEXT, event_id TEXT, sport_id TEXT, sport TEXT, category TEXT, tournament TEXT,
      type TEXT, scheduled_at TEXT, home TEXT, away TEXT, first_seen_at TEXT, last_seen_at TEXT);
    CREATE TABLE betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
      captured_at TEXT);
    CREATE TABLE pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT);
    CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
      captured_at TEXT);`);
  return db;
}

function addResult(db, game, home, away, score, ms) {
  const [h, a] = score.split('-').map(Number);
  db.prepare('INSERT INTO match_results VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)').run(`${game}_${home}_${ms}`, game, home,
    away, h > a ? home : h < a ? away : 'Draw', score, 'fra.w.1', sqlTs(ms).slice(0, 16)); // ESPN sync stores minutes
}

// Paris FC is a moderate favourite over Lens: its win is worth an odd above the 1.4 floor.
function seedSeason(db, now) {
  for (let i = 1; i <= 8; i++) {
    addResult(db, 'football_women', 'Paris FC', 'Nantes', i % 2 ? '2-1' : '1-1', now - (i * 14 + 1) * 24 * HOUR);
    addResult(db, 'football_women', 'Nantes', 'Lens', '1-1', now - (i * 14 + 5) * 24 * HOUR);
    addResult(db, 'football_women', 'Lens', 'Paris FC', i % 2 ? '1-2' : '1-1', now - (i * 14 + 9) * 24 * HOUR);
  }
}

function addAugeEvent(db, now, odds, { startMs = now + 5 * HOUR, tournament = 'Division 1, Women' } = {}) {
  db.prepare("INSERT INTO betby_events VALUES ('auge', '77', '1', 'Futebol', 'França', ?, 'match', ?, ?, ?, ?, ?)")
    .run(tournament, iso(startMs), 'Paris FC', 'RC Lens Feminino', iso(now), iso(now));
  odds.forEach((odd, i) => db.prepare("INSERT INTO betby_odds VALUES ('auge', '77', '1', '', ?, ?, ?)")
    .run(String(i + 1), odd, iso(now - 60e3)));
}

const tipsOf = (db) => db.prepare('SELECT * FROM market_tips_shadow').all();
const oddForEv = (db, now, ev) => {
  const p = women.predict(women.fitModel(women.loadGames(db, now), now), 'Paris FC', 'Lens', 'fra.w.1').home;
  return +((1 + ev) / p).toFixed(2);
};

function addTip(db, o) {
  db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, side, odd, stake_units, created_at,
      match_start_at, match_id_ref) VALUES ('football_women', @team1, @team2, @market, @side, @odd, 1, @created_at,
      @match_start_at, @match_id_ref)`).run({ odd: 2, match_id_ref: 'betby_77', ...o });
}

module.exports = async function runTests(t) {
  await t.test('football-women: shadow tip at the auge price, never in tips, even with FOOTBALL_SHADOW=false', () => {
    const before = process.env.FOOTBALL_SHADOW;
    process.env.FOOTBALL_SHADOW = 'false';
    const now = Date.now(), db = seedDb();
    seedSeason(db, now);
    const p = women.predict(women.fitModel(women.loadGames(db, now), now), 'Paris FC', 'Lens', 'fra.w.1').home;
    const odd = oddForEv(db, now, 0.15);
    addAugeEvent(db, now, [odd, 3, 3]);
    const first = women.emitShadowTips(db, now), again = women.emitShadowTips(db, now + 60e3);
    const rows = tipsOf(db), real = db.prepare('SELECT COUNT(*) n FROM tips').get().n;
    db.close();
    if (before === undefined) delete process.env.FOOTBALL_SHADOW; else process.env.FOOTBALL_SHADOW = before;
    t.assert(first === 1 && again === 0 && rows.length === 1 && real === 0, JSON.stringify({ first, again, real }));
    t.assert(rows[0].sport === 'football_women' && rows[0].team2 === 'Lens' && rows[0].odd === odd,
      JSON.stringify(rows[0]));
    t.assert(Math.abs(rows[0].ev_pct - (p * odd - 1) * 100) < 0.5, `ev ${rows[0].ev_pct}`);
  });

  await t.test('football-women: no tip for an uncovered league, a stale feed or a withdrawn price', () => {
    const now = Date.now();
    const run = (setup, at = now) => {
      const db = seedDb();
      seedSeason(db, now);
      setup(db, oddForEv(db, now, 0.15));
      const n = women.emitShadowTips(db, at);
      db.close();
      return n;
    };
    t.assert(run((db, o) => addAugeEvent(db, now, [o, 3, 3])) === 1, 'control: same event, all in order');
    t.assert(run((db, o) => addAugeEvent(db, now, [o, 3, 3], { tournament: 'Ligue 1' })) === 0, "men's league");
    t.assert(run((db, o) => addAugeEvent(db, now, [o, 3, 3]), now + HOUR) === 0, 'stale feed');
    t.assert(run((db, o) => addAugeEvent(db, now, [o, null, 3])) === 0, 'withdrawn draw price');
  });

  await t.test('football-women: a team name that fits two clubs is refused', () => {
    t.assert(women.resolveTeam(['Leeds United', 'Lens'], 'Fluminense') === null, 'unknown');
    t.assert(women.resolveTeam(['Manchester City', 'Manchester United'], 'Manchester') === null, 'ambiguous');
    const paris = ['Paris FC', 'Paris Saint-Germain'];
    t.assert(women.resolveTeam(paris, 'Paris St. Germain') === paris[1], 'PSG');
    t.assert(women.resolveTeam(paris, 'Paris FC') === paris[0], 'Paris FC');
    t.assert(women.resolveTeam(['Alavés', 'Eibar'], 'SD Eidar') === 'Eibar', 'alias');
  });

  await t.test("football-women: settles 1X2 from the women's game, not the men's or a similar club", () => {
    const now = Date.now(), db = seedDb(), start = now - 5 * HOUR;
    const base = { created_at: sqlTs(now - 20 * HOUR), match_start_at: iso(start) };
    addResult(db, 'football', 'América', 'Alavés', '3-0', start);
    addResult(db, 'football_women', 'América', 'Alavés', '1-1', start);
    addResult(db, 'football_women', 'Paris Saint-Germain', 'Lens', '4-0', start);
    addTip(db, { ...base, team1: 'América', team2: 'Alavés', market: 'draw', side: 'draw', odd: 3.4 });
    addTip(db, { ...base, team1: 'América', team2: 'Alavés', market: 'ML', side: 'home' });
    addTip(db, { ...base, team1: 'Paris FC', team2: 'Lens', market: 'ML', side: 'home' });
    settleShadowTips(db);
    const res = tipsOf(db).map((r) => r.result);
    db.close();
    t.assert(JSON.stringify(res) === JSON.stringify(['win', 'loss', null]), JSON.stringify(res));
  });

  await t.test('football-women: ESPN names with a trailing space are cleaned in the tip and still settle', () => {
    const now = Date.now(), db = seedDb(), start = now - 5 * HOUR;
    addResult(db, 'football_women', 'Western Sydney ', 'Canberra United ', '2-0', start);
    const [game] = women.loadGames(db, now);
    addTip(db, { created_at: sqlTs(now - 20 * HOUR), match_start_at: iso(start), team1: game.home, team2: game.away,
      market: 'ML', side: 'home' });
    settleShadowTips(db);
    const [row] = tipsOf(db);
    db.close();
    t.assert(row.team1 === 'Western Sydney' && row.team2 === 'Canberra United' && row.result === 'win',
      JSON.stringify(row));
  });

  await t.test("football-women: CLV is measured against auge's own price, without asking Pinnacle", async () => {
    const now = Date.now(), db = seedDb();
    addAugeEvent(db, now, [2.0, 3.5, 4]);
    addTip(db, { team1: 'Paris FC', team2: 'Lens', market: 'ML', side: 'home', odd: 2.2,
      created_at: sqlTs(now - HOUR), match_start_at: iso(now + 5 * HOUR) });
    const asked = [];
    await captureMarketTipsClv(db, async (p) => { asked.push(p); return null; });
    const [row] = tipsOf(db);
    db.close();
    t.assert(row.close_odd === 2 && Math.abs(row.clv_pct - 10) < 0.01 && !asked.length, JSON.stringify([row, asked]));
  });

  await t.test("football-women: the fair close comes from the women's matchup of the same fixture", () => {
    const db = seedDb(), start = '2026-12-28T15:00:00.000Z';
    const ev = db.prepare("INSERT INTO pinnacle_events VALUES (?, 'football', ?, 'Arsenal', 'Chelsea', ?)");
    ev.run(1, 'England - Premier League', start);
    ev.run(2, "England - Women Super League", start);
    const odd = db.prepare(`INSERT INTO pinnacle_odds
      VALUES (?, 0, 'moneyline', NULL, ?, ?, '2026-12-28T14:00:00.000Z')`);
    for (const [id, h, d, a] of [[1, 5, 4, 1.7], [2, 1.6, 4.2, 5.5]]) {
      odd.run(id, 'home', h); odd.run(id, 'draw', d); odd.run(id, 'away', a);
    }
    const r = fairClose(db, pickFromMarketTip({ sport: 'football_women', market: 'ML', side: 'home', team1: 'Arsenal',
      team2: 'Chelsea', match_start_at: start, created_at: '2026-12-28T01:00:00Z', match_id_ref: 'betby_9' }));
    db.close();
    t.assert(r.ok && r.matchupId === 2 && r.closeOdds.length === 3 && r.pFair > 0.5, JSON.stringify(r));
  });

  await t.test('football-women: a postponed game voids its own tip, not the pair\'s other fixtures or the men\'s', () => {
    const db = seedDb(), start = '2026-12-29T05:15:00.000Z';
    const add = db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, side, odd, stake_units,
      match_start_at) VALUES (?, 'Melbourne Victory', 'Wellington Phoenix', 'draw', 'draw', 3.35, 0.5, ?)`);
    add.run('football_women', start);
    add.run('football_women', '2027-02-20T05:15:00.000Z');
    add.run('football_svs', start);
    const game = { home: 'Melbourne Victory ', away: 'Wellington Phoenix', startIso: '2026-12-29T05:15Z' };
    const n = women.voidCalledOff(db, [game]), again = women.voidCalledOff(db, [game]);
    const rows = db.prepare('SELECT result, profit_units p FROM market_tips_shadow ORDER BY id').all();
    db.close();
    t.assert(n === 1 && again === 0 && rows[0].result === 'void' && rows[0].p === 0, JSON.stringify(rows));
    t.assert(rows[1].result === null && rows[2].result === null, JSON.stringify(rows));
  });

  await t.test('football-women: the Telegram text names the sport and the auge price', () => {
    const tip = women.pickTip({ home: 0.6, draw: 0.2, away: 0.2 }, { home: 1.9, draw: 3.5, away: 4 },
      { home: 'Paris FC', away: 'Lens' });
    const text = mtShadowText({ sport: 'football_women', match: { team1: 'Paris FC', team2: 'Lens' }, tip,
      stakeUnits: 1 });
    t.assert(text.includes('📊 *ML FUTEBOL FEMININO*') && text.includes('Paris FC vence (1X2, odd da auge) @ 1.9'), text);
  });
};
