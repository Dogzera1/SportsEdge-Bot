'use strict';

// lib/svs-lines: lines auge pays above Pinnacle's fair price; shadow only.
const Database = require('better-sqlite3');
const svs = require('../lib/svs-lines');
const { settleShadowTips } = require('../lib/market-tips-shadow');
const { pickFromMarketTip, fairClose } = require('../lib/fair-close');
const withStoredPinnacle = require('./pinnacle-stub');

const HOUR = 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const sqlTs = (ms) => iso(ms).slice(0, 19).replace('T', ' ');
const ENV = { SOFT_VS_SHARP_ENABLED: 'true', SOFT_VS_SHARP_BOOKS: 'auge' };

function seedDb() {
  global._mtStuckSkip = new Map();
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
    CREATE TABLE betby_events (brand TEXT, event_id TEXT, sport TEXT, category TEXT, tournament TEXT, type TEXT,
      scheduled_at TEXT, home TEXT, away TEXT, last_seen_at TEXT);
    CREATE TABLE betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
      captured_at TEXT);
    CREATE TABLE pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT,
      last_seen_at TEXT);
    CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
      captured_at TEXT);`);
  return db;
}

function addGame(db, now, { league = 'England - Championship', tournament = 'Championship', seenMs = now } = {}) {
  const start = iso(now + 5 * HOUR);
  db.prepare("INSERT INTO betby_events VALUES ('auge', '77', 'Futebol', 'Inglaterra', ?, 'match', ?, ?, ?, ?)")
    .run(tournament, start, 'Millwall', 'Watford', iso(now));
  db.prepare("INSERT INTO pinnacle_events VALUES (9, 'football', ?, 'Millwall', 'Watford', ?, ?)")
    .run(league, start, iso(seenMs));
}
const addAuge = (db, now, market, spec, outcome, odd) => db.prepare(
  "INSERT INTO betby_odds VALUES ('auge', '77', ?, ?, ?, ?, ?)").run(market, spec, outcome, odd, iso(now - 60e3));
const addPin = (db, now, type, side, line, odd) => db.prepare('INSERT INTO pinnacle_odds VALUES (9, 0, ?, ?, ?, ?, ?)')
  .run(type, line, side, odd, iso(now - 120e3));

async function emit(db, now, read) {
  const before = { ...process.env };
  Object.assign(process.env, ENV, { FOOTBALL_SHADOW: 'false' });
  try { return await withStoredPinnacle(db, () => svs.emitShadowTips(db, now, read)); } finally {
    for (const k of [...Object.keys(ENV), 'FOOTBALL_SHADOW']) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  }
}
const rowsOf = (db) => db.prepare('SELECT * FROM market_tips_shadow').all();

module.exports = async function runTests(t) {
  await t.test('svs-lines: a total above the fair price is recorded once, in shadow only', async () => {
    const now = Date.now(), db = seedDb();
    addGame(db, now);
    addPin(db, now, 'total', 'over', 2.5, 1.95); addPin(db, now, 'total', 'under', 2.5, 1.95); // fair 2.00
    addAuge(db, now, '18', 'total=2.5', '12', 2.12); addAuge(db, now, '18', 'total=2.5', '13', 1.7);
    const n = [await emit(db, now), await emit(db, now + 60e3)], [r] = rowsOf(db);
    t.assert(n.join() === '1,0' && rowsOf(db).length === 1, n.join());
    t.assert(db.prepare('SELECT COUNT(*) n FROM tips').get().n === 0, 'never in tips');
    t.assert(r.sport === 'football_svs' && r.market === 'totals' && r.side === 'over' && r.line === 2.5
      && Math.abs(r.ev_pct - 6) < 0.05, JSON.stringify(r));
    t.assert(svs.currentOdd(db, r) === 2.12, 'closing price is read at auge');
    db.close();
  });

  await t.test('svs-lines: away handicap keeps the home line; close and settle follow the away side', async () => {
    const now = Date.now(), db = seedDb();
    addGame(db, now);
    addPin(db, now, 'spread', 'home', -0.5, 1.95); addPin(db, now, 'spread', 'away', 0.5, 1.95);
    addAuge(db, now, '16', 'hcp=-0.5', '1714', 1.7); addAuge(db, now, '16', 'hcp=-0.5', '1715', 2.12);
    await emit(db, now);
    const [r] = rowsOf(db);
    t.assert(r.market === 'handicap' && r.side === 'away' && r.line === -0.5
      && /Watford \+0.5/.test(r.label), JSON.stringify(r));
    const close = fairClose(db, pickFromMarketTip({ ...r, match_start_at: iso(now + 5 * HOUR),
      created_at: sqlTs(now) }));
    t.assert(close.ok && Math.abs(close.pFair - 0.5) < 1e-6, JSON.stringify(close));
    db.prepare('UPDATE market_tips_shadow SET created_at = ?, match_start_at = ?')
      .run(sqlTs(now - 6 * HOUR), iso(now - 3 * HOUR));
    db.prepare("INSERT INTO match_results VALUES "
      + "('x', 'football', 'Millwall', 'Watford', 'Draw', '1-1', 'eng.2', ?, NULL)")
      .run(sqlTs(now - HOUR));
    settleShadowTips(db);
    t.assert(rowsOf(db)[0].result === 'win', `a draw covers +0.5: ${rowsOf(db)[0].result}`);
    db.close();
  });

  await t.test('svs-lines: hockey takes the overtime winner market, closes two-way, voids without a score', async () => {
    const now = Date.now(), db = seedDb(), start = iso(now + 5 * HOUR);
    db.prepare("INSERT INTO betby_events VALUES ('auge','77','Hóquei no gelo','Finlândia','Liiga','match',?,?,?,?)")
      .run(start, 'Tappara', 'Ilves', iso(now));
    db.prepare("INSERT INTO pinnacle_events VALUES (9, 'hockey', 'Finland - SM Liiga', 'Tappara', 'Ilves', ?, ?)")
      .run(start, iso(now));
    addPin(db, now, 'moneyline', 'home', null, 1.95); addPin(db, now, 'moneyline', 'away', null, 1.95);
    addAuge(db, now, '1', '', '3', 2.9); addAuge(db, now, '406', '', '5', 2.12); // '1' is regulation time
    await emit(db, now);
    const [r] = rowsOf(db);
    t.assert(rowsOf(db).length === 1 && r.sport === 'hockey_svs' && r.market === 'ML' && r.side === 'away'
      && r.odd === 2.12 && r.line === null, JSON.stringify(r));
    const close = fairClose(db, pickFromMarketTip({ ...r, match_start_at: start, created_at: sqlTs(now) }));
    t.assert(close.ok && Math.abs(close.pFair - 0.5) < 1e-6, JSON.stringify(close));
    t.assert(svs.currentOdd(db, r) === 2.12, 'closing price is read at auge');
    db.prepare('UPDATE market_tips_shadow SET created_at = ?, match_start_at = ?')
      .run(sqlTs(now - 33 * HOUR), iso(now - 31 * HOUR));
    settleShadowTips(db);
    t.assert(rowsOf(db)[0].result === 'void', String(rowsOf(db)[0].result));
    db.close();
  });

  await t.test('svs-lines: hockey handicap is priced on regulation time and goes before the winner of the same game', async () => {
    const now = Date.now(), db = seedDb(), start = iso(now + 5 * HOUR);
    db.prepare("INSERT INTO betby_events VALUES ('auge','77','Hóquei no gelo','Finlândia','Liiga','match',?,?,?,?)")
      .run(start, 'Tappara', 'Ilves', iso(now));
    db.prepare("INSERT INTO pinnacle_events VALUES (9, 'hockey', 'Finland - SM Liiga', 'Tappara', 'Ilves', ?, ?)")
      .run(start, iso(now));
    const addReg = (side, line, odd) => db.prepare("INSERT INTO pinnacle_odds VALUES (9, 6, 'spread', ?, ?, ?, ?)")
      .run(line, side, odd, iso(now - 120e3));
    addPin(db, now, 'moneyline', 'home', null, 1.95); addPin(db, now, 'moneyline', 'away', null, 1.95);
    addPin(db, now, 'spread', 'home', -1.5, 2.6); addPin(db, now, 'spread', 'away', 1.5, 1.5); // overtime counts
    addAuge(db, now, '406', '', '5', 2.12); addAuge(db, now, '16', 'hcp=-1.5', '1715', 2.12);
    addAuge(db, now, '16', 'hcp=-1.5', '1714', 1.7);
    await emit(db, now);
    t.assert(rowsOf(db).map((r) => r.sport).join() === 'hockey_svs', 'no regulation price at Pinnacle, no handicap tip');
    addReg('home', -1.5, 1.95); addReg('away', 1.5, 1.95);
    await emit(db, now + 60e3);
    t.assert(rowsOf(db).length === 1, 'the winner tip already holds the game');
    db.exec('DELETE FROM market_tips_shadow');
    await emit(db, now + 60e3);
    const r = rowsOf(db)[0];
    t.assert(rowsOf(db).length === 1 && r.sport === 'hockey_reg_svs' && r.market === 'handicap' && r.side === 'away'
      && r.line === -1.5 && /Ilves \+1.5 .*sem prorrogação/.test(r.label), JSON.stringify(r));
    const close = fairClose(db, pickFromMarketTip({ ...r, match_start_at: start, created_at: sqlTs(now) }));
    t.assert(close.ok && Math.abs(close.pFair - 0.5) < 1e-6, JSON.stringify(close));
    db.prepare('UPDATE market_tips_shadow SET created_at = ?, match_start_at = ?')
      .run(sqlTs(now - 33 * HOUR), iso(now - 31 * HOUR));
    settleShadowTips(db);
    t.assert(rowsOf(db).every((x) => x.result === 'void'), JSON.stringify(rowsOf(db).map((x) => x.result)));
    db.close();
  });

  await t.test('svs-lines: hockey total uses regulation time; handball lines are priced on the full match', async () => {
    for (const [auge, pin, period, key, scope] of [['Hóquei no gelo', 'hockey', 6, 'hockey_reg_svs', / \(sem prorrogação\)$/],
      ['Andebol', 'handball', 0, 'handball_svs', /gols$/]]) {
      const now = Date.now(), db = seedDb(), start = iso(now + 5 * HOUR);
      db.prepare("INSERT INTO betby_events VALUES ('auge','77',?,'Alemanha','Liga','match',?,'Kiel','Flensburg',?)")
        .run(auge, start, iso(now));
      db.prepare("INSERT INTO pinnacle_events VALUES (9, ?, 'Germany - Liga', 'Kiel', 'Flensburg', ?, ?)")
        .run(pin, start, iso(now));
      for (const side of ['over', 'under']) {
        db.prepare("INSERT INTO pinnacle_odds VALUES (9, ?, 'total', 5.5, ?, 1.95, ?)").run(period, side, iso(now - 120e3));
      }
      addAuge(db, now, '18', 'total=5.5', '13', 2.12);
      await emit(db, now);
      const [r] = rowsOf(db);
      t.assert(rowsOf(db).length === 1 && r.sport === key && r.market === 'totals' && r.side === 'under'
        && scope.test(r.label.replace(', odd da auge', '')), JSON.stringify(rowsOf(db)));
      const close = fairClose(db, pickFromMarketTip({ ...r, match_start_at: start, created_at: sqlTs(now) }));
      t.assert(close.ok && Math.abs(close.pFair - 0.5) < 1e-6, `${key} ${JSON.stringify(close)}`);
      db.prepare('UPDATE market_tips_shadow SET created_at = ?, match_start_at = ?')
        .run(sqlTs(now - 33 * HOUR), iso(now - 31 * HOUR));
      settleShadowTips(db);
      t.assert(rowsOf(db)[0].result === 'void', key);
      db.close();
    }
  });

  await t.test('svs-lines: volleyball takes the match winner only, since the totals count points at auge and sets at Pinnacle', async () => {
    const now = Date.now(), db = seedDb(), start = iso(now + 5 * HOUR);
    db.prepare("INSERT INTO betby_events VALUES ('auge','77','Voleibol','Itália','Serie A2, Feminino','match',?,?,?,?)")
      .run(start, 'Marsala', 'Messina', iso(now));
    db.prepare("INSERT INTO pinnacle_events VALUES (9, 'volleyball', 'Italy - Serie A2 Women', 'Marsala', 'Messina', ?, ?)")
      .run(start, iso(now));
    for (const side of ['over', 'under']) addPin(db, now, 'total', side, 3.5, 1.95);
    addAuge(db, now, '238', 'total=3.5', '12', 2.12);
    t.assert(await emit(db, now) === 0, 'points total is not compared with the sets total');
    addPin(db, now, 'moneyline', 'home', null, 1.95); addPin(db, now, 'moneyline', 'away', null, 1.95);
    addAuge(db, now, '186', '', '5', 2.12);
    await emit(db, now + 60e3);
    const [r] = rowsOf(db);
    t.assert(rowsOf(db).length === 1 && r.sport === 'volleyball_svs' && r.market === 'ML' && r.side === 'away'
      && r.odd === 2.12 && r.label === 'Messina vence, odd da auge', JSON.stringify(rowsOf(db)));
    const close = fairClose(db, pickFromMarketTip({ ...r, match_start_at: start, created_at: sqlTs(now) }));
    t.assert(close.ok && Math.abs(close.pFair - 0.5) < 1e-6, JSON.stringify(close));
    t.assert(svs.currentOdd(db, r) === 2.12, 'closing price is read at auge');
    db.prepare('UPDATE market_tips_shadow SET created_at = ?, match_start_at = ?')
      .run(sqlTs(now - 33 * HOUR), iso(now - 31 * HOUR));
    settleShadowTips(db);
    t.assert(rowsOf(db)[0].result === 'void', String(rowsOf(db)[0].result));
    db.close();
  });

  await t.test('svs-lines: pairAll accepts a Portuguese spelling, but not another squad nor an ambiguous game', async () => {
    const at = '2026-12-30T18:00:00Z';
    const auge = (home, away, tournament = 'Liga') => ({ event_id: home, category: 'X', tournament, home, away,
      scheduled_at: at });
    const pin = (id, home, away, league = 'X - League') => ({ matchup_id: id, league, home, away, start_at: at });
    const ids = (events, pins) => svs.pairAll(events, pins).map(([b, p, o]) => `${b.home}>${p.matchup_id}:${o}`).join();
    const vienna = pin(1, 'HK Olimpija', 'Vienna Capitals');
    t.assert(ids([auge('HK Olimpija', 'Viena Capitals')], [vienna]) === 'HK Olimpija>1:direct', 'spelling');
    t.assert(ids([auge('Viena Capitals', 'HK Olimpija')], [vienna]) === 'Viena Capitals>1:reversed', 'reversed');
    t.assert(ids([auge('HK Olimpija', 'Red Bull Salzburg')], [vienna]) === '', 'another rival');
    t.assert(ids([auge('HK Olimpija', 'Viena Capitals')], [{ ...vienna, league: 'X - U20' }]) === '', 'another squad');
    t.assert(ids([auge('HK Olimpija', 'Viena Capitals')], [vienna, { ...vienna, matchup_id: 2 }]) === '', 'two candidates');
    t.assert(ids([auge('HK Olimpija', 'Viena Capitals'), auge('HK Olimpija', 'Vienne Capitals')], [vienna]) === '',
      'two auge games for one matchup');
  });

  await t.test('svs-lines: pairAll knows national teams in Portuguese, the Russian junior league and "Fem."', async () => {
    const at = '2026-12-30T18:00:00Z';
    const pair = ([tournament, home, away], [league, pHome, pAway]) => svs.pairAll(
      [{ event_id: 1, category: 'X', tournament, home, away, scheduled_at: at }],
      [{ matchup_id: 1, league, home: pHome, away: pAway, start_at: at }]).map((x) => x[2]).join();
    const u20 = 'World - U20 Championships', mhl = 'Russia - Junior Hockey League (MHL)';
    t.assert(pair(['Mundo Sub20', 'Suécia', 'Finlândia'], [u20, 'Sweden', 'Finland']) === 'direct', 'both translated');
    t.assert(pair(['Mundo Sub20', 'Estados Unidos da América', 'República Checa'],
      [u20, 'Czech Republic', 'USA']) === 'reversed', 'reversed');
    t.assert(pair(['Mundo Sub20', 'Suécia', 'Suíça'], [u20, 'Sweden', 'Slovakia']) === '', 'another country');
    t.assert(pair(['Mundial', 'Suécia', 'Finlândia'], [u20, 'Sweden', 'Finland']) === '', 'senior and U20');
    t.assert(pair(['MHL', 'Spartak MAH', 'Krasnaya Armiya'], [mhl, 'MHC Spartak Max', 'Krasnaya Armiya']) === 'direct', 'MHL');
    const cup = ['Taça de Itália A1, Fem.', 'Vero Volley Milano', 'Voleibol Bergamo'];
    t.assert(pair(cup, ['Italy - Coppa Serie A1 Women', 'Vero Volley Milano', 'Volley Bergamo']) === 'direct', 'women');
    t.assert(pair(['Taça A1, Fem.', 'Milano', 'Bergamo'], ['Italy - Coppa A1', 'Milano', 'Bergamo']) === '', 'men');
  });

  await t.test('svs-lines: quarter, dropped, stale and mixed-team-kind lines are skipped', async () => {
    const cases = {
      quarter: (db, now) => { addGame(db, now); addPin(db, now, 'total', 'over', 2.25, 1.95);
        addPin(db, now, 'total', 'under', 2.25, 1.95); addAuge(db, now, '18', 'total=2.25', '12', 2.12); },
      dropped: (db, now) => { addGame(db, now); addPin(db, now, 'total', 'over', 2.5, 1.95);
        addPin(db, now, 'total', 'under', 2.5, null); addAuge(db, now, '18', 'total=2.5', '12', 2.12); },
      stale: (db, now) => { addGame(db, now, { seenMs: now - 40 * 60e3 }); addPin(db, now, 'total', 'over', 2.5, 1.95);
        addPin(db, now, 'total', 'under', 2.5, 1.95); addAuge(db, now, '18', 'total=2.5', '12', 2.12); },
      women: (db, now) => { addGame(db, now, { tournament: 'Championship, Feminino' });
        addPin(db, now, 'total', 'over', 2.5, 1.95); addPin(db, now, 'total', 'under', 2.5, 1.95);
        addAuge(db, now, '18', 'total=2.5', '12', 2.12); },
    };
    for (const [name, seed] of Object.entries(cases)) {
      const now = Date.now(), db = seedDb();
      seed(db, now);
      t.assert(await emit(db, now) === 0, name);
      db.close();
    }
  });

  await t.test('svs-lines: without a result source the tip is voided, never paid with a namesake game', async () => {
    const now = Date.now(), db = seedDb();
    const add = (startMs) => db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, league, market, side,
      line, odd, stake_units, created_at, match_start_at) VALUES ('football_svs', 'Gil Vicente', 'Benfica',
      'Portugal - U23 Championship', 'totals', 'over', 2.5, 2, 1, ?, ?)`).run(sqlTs(startMs - HOUR), iso(startMs));
    add(now - 31 * HOUR); add(now - 29 * HOUR);
    db.prepare("INSERT INTO match_results VALUES "
      + "('s', 'football', 'Gil Vicente', 'Benfica', 'Benfica', '0-4', 'por.1', ?, NULL)")
      .run(sqlTs(now - 28 * HOUR));
    settleShadowTips(db);
    t.assert(rowsOf(db).map((r) => r.result).join() === 'void,', JSON.stringify(rowsOf(db).map((r) => r.result)));
    t.assert(JSON.parse(rowsOf(db)[0].meta_json).void_reason === 'no_result_source', 'the dashboard tells it from a push');
    db.close();
  });

  await t.test('svs-lines: the tip is priced on a read made now, and is gone when that price took the value away', async () => {
    const seed = () => {
      const now = Date.now(), db = seedDb();
      addGame(db, now);
      addPin(db, now, 'total', 'over', 2.5, 1.95); addPin(db, now, 'total', 'under', 2.5, 1.95);
      addAuge(db, now, '18', 'total=2.5', '12', 2.12);
      return { db, now };
    };
    const read = (over, under, ageMin, now) => async () => ({ pricedAtMs: now - ageMin * 60e3,
      prices: new Map([['0|total|over|2.5', over], ['0|total|under|2.5', under]]) });
    const a = seed();
    t.assert(await emit(a.db, a.now, read(2.1, 1.82, 1, a.now)) === 0, 'Pinnacle had moved away');
    t.assert(await emit(a.db, a.now, read(1.95, 1.95, 16, a.now)) === 0, 'the copy itself is 16 minutes old');
    t.assert(await emit(a.db, a.now, async () => null) === 0, 'no answer, no tip');
    t.assert(await emit(a.db, a.now, read(1.9, 2, 4, a.now)) === 1, 'still pays');
    const [r] = rowsOf(a.db), meta = JSON.parse(r.meta_json);
    t.assert(r.ev_pct > 6 && meta.pin_odd === 1.9 && meta.pin_age_min === 4
      && meta.pin_changed_at === iso(a.now - 4 * 60e3) && meta.book_changed_at === iso(a.now - 60e3), r.meta_json);
    a.db.close();
  });

  await t.test('svs-lines: no tip when the game starts in less than 5 minutes', async () => {
    for (const [min, n] of [[4, 0], [6, 1]]) {
      const now = Date.now(), db = seedDb();
      addGame(db, now);
      db.prepare('UPDATE betby_events SET scheduled_at = ?').run(iso(now + min * 60e3));
      db.prepare('UPDATE pinnacle_events SET start_at = ?').run(iso(now + min * 60e3));
      addPin(db, now, 'total', 'over', 2.5, 1.95); addPin(db, now, 'total', 'under', 2.5, 1.95);
      addAuge(db, now, '18', 'total=2.5', '12', 2.12);
      t.assert(await emit(db, now) === n, `${min} minutes`);
      db.close();
    }
  });

  await t.test('svs-lines: the rule on trial is marked on prices read after the tip, and never blocks one', async () => {
    const MIN = 60e3;
    // o: minutes to start, minutes since auge changed (Pinnacle changed 2 minutes ago), and the read 6 minutes later.
    const run = async ({ start = 300, augeAgo = 9, over = 1.95, readAgo = 1, wait = 6 } = {}) => {
      const now = Date.now(), db = seedDb();
      addGame(db, now);
      db.prepare('UPDATE betby_events SET scheduled_at = ?').run(iso(now + start * MIN));
      db.prepare('UPDATE pinnacle_events SET start_at = ?').run(iso(now + start * MIN));
      addPin(db, now, 'total', 'over', 2.5, 1.95); addPin(db, now, 'total', 'under', 2.5, 1.95);
      addAuge(db, now + MIN - augeAgo * MIN, '18', 'total=2.5', '12', 2.12);
      const n = await emit(db, now);
      db.prepare('UPDATE market_tips_shadow SET created_at = ?').run(sqlTs(now));
      const later = now + wait * MIN;
      await emit(db, later, async () => ({ pricedAtMs: later - readAgo * MIN,
        prices: new Map([['0|total|over|2.5', over], ['0|total|under|2.5', 1.95]]) }));
      const [r] = rowsOf(db);
      db.close();
      t.assert(n === 1, 'the tip itself always goes out');
      return JSON.parse(r.meta_json).rule;
    };
    const ok = await run();
    t.assert(ok.ok === true && ok.v === svs.RULE.v && ok.last === 'pinnacle' && ok.odd === 2.12 && ok.ev > 5, JSON.stringify(ok));
    const book = await run({ augeAgo: 1 });
    t.assert(book.ok === false && book.last === 'book' && book.holds, JSON.stringify(book));
    const early = await run({ start: 400 });
    t.assert(early.ok === false && early.near === false, JSON.stringify(early));
    const gone = await run({ over: 2.12 });
    t.assert(gone.ok === false && gone.holds === false, JSON.stringify(gone));
    t.assert(await run({ readAgo: 7 }) === undefined, 'a copy older than the tip confirms nothing');
    t.assert(await run({ wait: 3 }) === undefined && await run({ wait: 25 }) === undefined, 'outside 5 to 20 minutes');
  });

  await t.test('svs-lines: the verdict on the rule looks only at 75 and at 150 signals over 120 games', () => {
    const signals = (n, clv, games = n) => Array.from({ length: n }, (_, i) => ({ game: i % games, clv: clv + (i % 3) - 1 }));
    const status = (...a) => svs.ruleVerdict(signals(...a)).status;
    t.assert(status(74, -5) === 'collecting' && status(75, -5) === 'stopped', 'a clear loser stops at 75');
    t.assert(status(149, 5) === 'collecting' && status(150, 5) === 'passed', 'a winner waits for 150');
    t.assert(status(150, 0) === 'failed' && status(150, 5, 100) === 'collecting', 'zero inside the margin; few games');
    const late = [...signals(150, 0), ...signals(200, 9)];
    t.assert(svs.ruleVerdict(late).status === 'failed', 'later signals do not reopen it');
  });
};
