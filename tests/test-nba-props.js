'use strict';
// lib/nba-props: player points/rebounds shadow tips, from Pinnacle's stored lines and ESPN box scores.
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const props = require('../lib/nba-props');
const { parseBoxScore } = require('../lib/nba-player-stats');
const { probOver, STATS } = require('../lib/nba-props-model');
const { fairClose, pickFromMarketTip } = require('../lib/fair-close');
const { settleShadowTips, setShadowTipNotifier } = require('../lib/market-tips-shadow');
const { mtShadowText } = require('../lib/shadow-dm');
const { collectPinnacleSnapshot } = require('../lib/pinnacle-snapshot-store');
const { captureMarketTipsClv } = require('../lib/clv-capture');
const pinnacle = require('../lib/pinnacle');

const NOW = Date.now();
const HOUR = 3600e3;
const iso = (ms) => new Date(ms).toISOString();
const START = iso(NOW + 2 * HOUR);
const none = new Map();

function freshDb() {
  global._mtStuckSkip = new Map();
  const db = new Database(':memory:');
  for (const id of ['141_pinnacle_snapshot', '150_pinnacle_odds_max_stake', '152_nba_player_props']) {
    migrations.find((m) => m.id === id).up(db);
  }
  db.exec(`CREATE TABLE market_tips_shadow (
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
    CREATE TABLE bookmaker_odds_current (bookmaker TEXT, event_id TEXT, event_name TEXT, sport TEXT, league TEXT, start_at TEXT,
      is_live INTEGER, market_type_id TEXT, odd_id TEXT, outcome TEXT, line TEXT, price REAL, odd_status INTEGER,
      last_seen_at TEXT);`);
  return db;
}

function addGame(db, id, startMs, rows) {
  const ins = db.prepare(`INSERT INTO nba_player_games VALUES (?, ?, ?, ?, ?, ?, ?, 2027, 1, ?, ?, ?, 3, 1)`);
  for (const [player, team, opp, minutes, pts, reb] of rows) {
    ins.run(id, player, player, team, opp, team === 'Denver Nuggets' ? 1 : 0, iso(startMs), minutes, pts, reb);
  }
}

// Twelve equal games: Jokić is worth 28 points and 12 rebounds in 35 minutes, Murray plays 34 and Edwards 36.
function seedSeason(db) {
  for (let i = 1; i <= 12; i++) {
    addGame(db, `g${i}`, NOW - i * 48 * HOUR, [['Nikola Jokić', 'Denver Nuggets', 'LA Clippers', 35, 28, 12],
      ['Jamal Murray', 'Denver Nuggets', 'LA Clippers', 34, 20, 4],
      ['Kawhi Leonard', 'LA Clippers', 'Denver Nuggets', 36, 26, 6]]);
  }
}

const prop = (id, player, units, over = `${id}1`, under = `${id}2`) => ({ id, type: 'special', parentId: 1, units,
  startTime: START, league: { name: 'NBA' },
  special: { category: 'Player Props', description: `${player} Total ${units}` },
  participants: [{ id: Number(over), name: 'Over' }, { id: Number(under), name: 'Under' }] });
const priced = (id, points, over = -110, under = -110) => ({ matchupId: id, period: 0, type: 'total', cutoffAt: START,
  limits: [{ type: 'maxRiskStake', amount: 250 }], prices: [{ participantId: Number(`${id}1`), points, price: over },
    { participantId: Number(`${id}2`), points, price: under }] });
const game = { id: 1, type: 'matchup', startTime: START, league: { name: 'NBA' },
  participants: [{ alignment: 'home', name: 'Denver Nuggets' }, { alignment: 'away', name: 'Los Angeles Clippers' }] };

// What Pinnacle answers to the read made at emission: the last snapshot, unless a test changes it.
let board = { list: [], markets: [] };
const calls = [];
function snapshot(db, list, markets, nowMs = NOW) {
  board = { list, markets };
  return collectPinnacleSnapshot(db, { nowMs, fetchJson: async (p) => {
    calls.push(p);
    if (p.startsWith('/0.1/sports/4/markets')) return markets;
    if (p.startsWith('/0.1/sports/4/matchups')) return list;
    // An unpriced soccer special: must not cost a metadata request.
    if (p.startsWith('/0.1/sports/29/markets')) return [priced(77, 1.5)];
    return [];
  } });
}
// SuperBT (lib/altenar-odds): one row per side, "Name (TEAM) mais 27,5".
function superbt(db, over, under, { line = 27.5, seenMs = NOW - 60e3, status = 0, live = 0, name = 'Nikola Jokic' } = {}) {
  const ins = db.prepare(`INSERT INTO bookmaker_odds_current VALUES ('SuperBT', 'e1', 'Denver Nuggets vs. LA Clippers',
    'Basquete', 'NBA', ?, ?, '768', ?, ?, ?, ?, ?, ?)`);
  for (const [word, price] of [['mais', over], ['menos', under]]) {
    ins.run(START, live, word + line + name, `${name} (DEN) ${word} ${String(line).replace('.', ',')}`, String(line),
      price, status, iso(seenMs));
  }
}
/** Emits with the auge rule on (the runner turns it off) and returns the tips sent to Telegram. */
async function emitting(db, nowMs = NOW) {
  const before = process.env.AUGE_PRICED_TIPS, sent = [];
  process.env.AUGE_PRICED_TIPS = 'true';
  setShadowTipNotifier((e) => sent.push(e));
  try { await props.emitShadowTips(db, none, nowMs); } finally {
    setShadowTipNotifier(null);
    process.env.AUGE_PRICED_TIPS = before;
  }
  return sent;
}
const tipsOf = (db) => db.prepare('SELECT * FROM market_tips_shadow ORDER BY id').all();
// Even odds without margin: at Pinnacle's usual margin nothing under the raw cap reaches the minimum EV.
async function withLine(points, list = [game, prop(5, 'Nikola Jokic', 'Points')], over = 100, under = 100) {
  const db = freshDb();
  seedSeason(db);
  await snapshot(db, list, [priced(5, points, over, under)]);
  return db;
}

module.exports = async function (t) {
  const real = { ...pinnacle };
  Object.assign(pinnacle, { getMatchupMarkets: async () => board.markets, getRelatedMatchups: async () => board.list });
  const found = async (db, injuries, at) => props.findTips(db, injuries, new Map([[1, await props.readGame(1)]]), at);

  await t.test('nba-props: the snapshot stores a prop with sides and its game, and asks nothing extra', async () => {
    const db = await withLine(23.5);
    const ev = db.prepare("SELECT * FROM pinnacle_events WHERE sport = 'nba_props'").get();
    const odds = db.prepare('SELECT side, line, odd FROM pinnacle_odds WHERE matchup_id = 5 ORDER BY side').all();
    db.close();
    t.assert(ev.home === 'Nikola Jokic' && ev.away === 'Points' && ev.parent_id === 1, JSON.stringify(ev));
    t.assert(odds.length === 2 && odds[0].side === 'over' && odds[1].side === 'under' && odds[0].line === 23.5,
      JSON.stringify(odds));
    t.assert(!calls.includes('/0.1/matchups/77'), 'soccer special fetched');
  });

  await t.test('nba-props: a low line gives one over tip, 1u, shadow table only, and never twice', async () => {
    const db = await withLine(27.5);
    const first = await props.emitShadowTips(db, none, NOW), again = await props.emitShadowTips(db, none, NOW + 60e3);
    const [r] = tipsOf(db), real = db.prepare('SELECT COUNT(*) n FROM tips').get().n;
    db.close();
    t.assert(first === 1 && again === 0 && real === 0, JSON.stringify({ first, again, real }));
    t.assert(r.sport === 'nba_props' && r.team1 === 'Nikola Jokić' && r.market === 'player_points' && r.side === 'over'
      && r.stake_units === 1 && r.match_id_ref === 'pin_prop_5', JSON.stringify(r));
  });

  await t.test('nba-props: no tip with the player listed, a team-mate out, a stale line or another team', async () => {
    const run = async (injuries, at = NOW, list = undefined) => {
      const db = await withLine(27.5, list);
      const n = (await found(db, injuries, at)).length;
      db.close();
      return n;
    };
    t.assert(await run(none) === 1, 'control');
    t.assert(await run(new Map([['Nikola Jokić', 'Day-To-Day']])) === 0, 'player listed');
    t.assert(await run(new Map([['Jamal Murray', 'Out']])) === 0, 'team-mate out');
    t.assert(await run(new Map([['Kawhi Leonard', 'Out']])) === 1, 'an opponent out does not block');
    t.assert(await run(none, NOW + HOUR) === 0, 'stale line');
    const db = await withLine(24.5);
    const absurd = (await found(db, none, NOW)).length;
    db.close();
    t.assert(absurd === 0, 'an edge above the cap is a model error, not a tip');
    const traded = { ...game, participants: [{ alignment: 'home', name: 'Utah Jazz' }, game.participants[1]] };
    t.assert(await run(none, NOW, [traded, prop(5, 'Nikola Jokic', 'Points')]) === 0, 'plays for another team');
  });

  await t.test('nba-props: the EV mixes 30% model with 70% Pinnacle, and the raw model is kept', async () => {
    const db = await withLine(27.5);
    await props.emitShadowTips(db, none, NOW);
    const [r] = tipsOf(db);
    db.close();
    t.assert(Math.abs(r.p_model - (0.3 * r.model_p_raw + 0.7 * r.p_implied)) < 2e-4 && r.model_p_raw > r.p_model,
      JSON.stringify(r));
    t.assert(Math.abs(r.ev_pct - (r.p_model * r.odd - 1) * 100) < 0.05, `ev ${r.ev_pct}`);
  });

  await t.test("nba-props: a model edge alone is no tip at Pinnacle's usual margin", async () => {
    const db = await withLine(27.5, undefined, -110, -110);
    const n = (await found(db, none, NOW)).length;
    db.close();
    t.assert(n === 0, `${n} tip(s)`);
  });

  await t.test('nba-props: the CLV capture stores the close of a player tip', async () => {
    const db = await withLine(27.5);
    await props.emitShadowTips(db, none, NOW);
    db.exec("UPDATE market_tips_shadow SET created_at = datetime('now', '-10 minutes')");
    await snapshot(db, [game, prop(5, 'Nikola Jokic', 'Points')], [priced(5, 27.5, -130, 110)], NOW + 60e3);
    // currentOdd reads the odds up to now: put the move in the past.
    db.prepare('UPDATE pinnacle_odds SET captured_at = ?').run(iso(NOW - 1000));
    await captureMarketTipsClv(db, async () => null);
    const [r] = tipsOf(db);
    db.close();
    t.assert(r.close_odd < 1.9 && r.clv_pct > 5, JSON.stringify({ close: r.close_odd, clv: r.clv_pct }));
  });

  await t.test('nba-props: settles from the box score; not playing is void; other games do not count', () => {
    const db = freshDb();
    const start = NOW - 5 * HOUR;
    addGame(db, 'tonight', start, [['A', 'X', 'Y', 30, 25, 9], ['B', 'X', 'Y', 0, 0, 0]]);
    addGame(db, 'before', start - 48 * HOUR, [['C', 'X', 'Y', 30, 25, 9]]);
    const add = db.prepare(`INSERT INTO market_tips_shadow (sport, team1, market, side, line, odd, stake_units,
      created_at, match_start_at) VALUES ('nba_props', ?, ?, ?, ?, 1.9, 1, ?, ?)`);
    const created = iso(start - HOUR).slice(0, 19).replace('T', ' ');
    for (const [p, m, s, l] of [['A', 'player_points', 'over', 24.5], ['A', 'player_points', 'under', 24.5],
      ['A', 'player_rebounds', 'under', 9.5], ['B', 'player_points', 'under', 9.5],
      ['C', 'player_points', 'over', 9.5]]) {
      add.run(p, m, s, l, created, iso(start));
    }
    settleShadowTips(db, { force: true }); // the general settle must leave them alone
    const untouched = tipsOf(db).every((r) => r.result === null);
    props.settleTips(db, NOW);
    const got = tipsOf(db).map((r) => `${r.result}:${r.profit_units}`);
    props.settleTips(db, NOW + 80 * HOUR);
    const late = tipsOf(db).at(-1).result;
    db.close();
    t.assert(untouched, 'settled by the general path');
    t.assert(got.join() === 'win:0.9,loss:-1,win:0.9,void:0,null:null', got.join());
    t.assert(late === 'void', 'no box score after 72h');
  });

  await t.test("nba-props: the close is read at the tip's own line after Pinnacle moves it", async () => {
    const db = await withLine(27.5);
    await props.emitShadowTips(db, none, NOW);
    const before = props.currentOdd(db, tipsOf(db)[0], iso(NOW));
    await snapshot(db, [game, prop(5, 'Nikola Jokic', 'Points')], [priced(5, 30.5)], NOW + HOUR);
    const [r] = tipsOf(db), after = props.currentOdd(db, r, START);
    const f = fairClose(db, { ...pickFromMarketTip(r) });
    db.close();
    t.assert(Math.abs(before - 2) < 0.01, `unmoved ${before}`);
    t.assert(after < 1.7 && f.ok && f.pFair > 0.6 && f.pFair < 0.72, JSON.stringify({ after, f }));
  });

  await t.test('nba-props: at SuperBT the tip carries its odd and line, and Pinnacle only gives the reference', async () => {
    const db = await withLine(28.5, undefined, -110, -110); // Pinnacle a point higher: 27.5 is cheap at SuperBT
    superbt(db, 1.9, 1.8);
    const sent = await emitting(db), again = await emitting(db, NOW + 60e3);
    const [r, extra] = tipsOf(db);
    db.close();
    t.assert(sent.length === 1 && again.length === 0 && !extra, JSON.stringify({ n: sent.length, extra }));
    t.assert(r.odd === 1.9 && r.line === 27.5 && r.side === 'over' && r.ev_pct >= 3 && r.p_implied > 0.5
      && JSON.parse(r.meta_json).book === 'SuperBT' && !JSON.parse(r.meta_json).auge && r.match_id_ref === 'pin_prop_5',
    JSON.stringify(r));
    const text = mtShadowText(sent[0]);
    t.assert(/Mais de 27\.5 pontos @ 1\.9\n/.test(text) && /Casa: \*SuperBT\*/.test(text) && /Odd mínima: \*1\.\d\d\*/.test(text), text);
  });

  await t.test('nba-props: a player Pinnacle does not list can still be a tip at SuperBT', async () => {
    const db = freshDb();
    seedSeason(db);
    superbt(db, 2, 2);
    const sent = await emitting(db);
    const [r] = tipsOf(db);
    db.close();
    t.assert(sent.length === 1 && r.odd === 2 && r.team2 === 'Denver Nuggets x LA Clippers', JSON.stringify(r));
  });

  await t.test('nba-props: no SuperBT tip below 3%, or on a price that is old, suspended, live or taken down', async () => {
    const run = async (over, o, extra) => {
      const db = freshDb();
      seedSeason(db);
      superbt(db, over, 2, o);
      if (extra) extra(db);
      const n = (await emitting(db)).length;
      db.close();
      return n;
    };
    t.assert(await run(2) === 1, 'control');
    t.assert(await run(1.8) === 0, 'below 3%');
    t.assert(await run(2, { seenMs: NOW - 40 * 60e3 }) === 0, 'old');
    t.assert(await run(2, { status: 7 }) === 0, 'suspended');
    t.assert(await run(2, { live: 1 }) === 0, 'live');
    // The event was read again a minute ago without this line.
    t.assert(await run(2, { seenMs: NOW - 16 * 60e3 }, (db) => superbt(db, 1.2, 4, { line: 20.5 })) === 0, 'taken down');
  });

  await t.test('nba-props: SuperBT given names match the ones ESPN uses', async () => {
    const db = freshDb();
    for (let i = 1; i <= 12; i++) {
      addGame(db, `g${i}`, NOW - i * 48 * HOUR, [['Nic Claxton', 'Denver Nuggets', 'LA Clippers', 35, 28, 12],
        ['Jamal Murray', 'Denver Nuggets', 'LA Clippers', 34, 20, 4],
        ['Kawhi Leonard', 'LA Clippers', 'Denver Nuggets', 36, 26, 6]]);
    }
    superbt(db, 2, 2, { name: 'Nicolas Claxton' });
    await emitting(db);
    const [r] = tipsOf(db);
    db.close();
    t.assert(r?.team1 === 'Nic Claxton', JSON.stringify(r));
  });

  await t.test('nba-props: a line only Pinnacle has is study only, and leaves when SuperBT opens it', async () => {
    const db = await withLine(27.5);
    const first = await emitting(db);
    superbt(db, 2, 2);
    const then = await emitting(db, NOW + 60e3);
    const rows = tipsOf(db);
    db.close();
    t.assert(first.length === 0 && then.length === 1 && rows.length === 2 && rows[0].archived === 1
      && JSON.parse(rows[0].meta_json).auge.pickable === false && !rows[1].archived, JSON.stringify(rows));
  });

  await t.test('nba-props: probabilities fall with the line and add up around the mean', () => {
    const p = [10.5, 15.5, 20.5, 30.5].map((l) => probOver(18, l, STATS.pts));
    t.assert(p.every((v, i) => v > 0 && v < 1 && (i === 0 || v < p[i - 1])), p.join());
    let mean = 0;
    for (let l = 0.5; l < 150; l++) mean += probOver(18, l, STATS.pts);
    t.assert(Math.abs(mean - 18) < 0.05, `mean ${mean}`);
  });

  await t.test('nba-player-stats: reads the box score, with zero minutes for who did not play', () => {
    const team = (name, athletes) => ({ team: { displayName: name }, statistics: [{
      labels: ['MIN', 'PTS', '3PT', 'REB', 'AST'], athletes }] });
    const players = [
      team('LA Clippers', [{ athlete: { id: 1, displayName: 'A' }, starter: true,
        stats: ['31', '22', '3-8', '7', '4'] }]),
      team('Denver Nuggets', [{ athlete: { id: 2, displayName: 'B' }, didNotPlay: true, stats: [] }])];
    const rows = parseBoxScore({ id: '9', startIso: START, season: 2027, home: 'Denver Nuggets' },
      { boxscore: { players } });
    const [a, b] = rows;
    t.assert(a.pts === 22 && a.tpm === 3 && a.reb === 7 && a.opp === 'Denver Nuggets' && a.is_home === 0,
      JSON.stringify(a));
    t.assert(b.minutes === 0 && b.is_home === 1, JSON.stringify(b));
    t.assert(parseBoxScore({ id: '9' }, {}).length === 0, 'no box score yet');
  });

  await t.test('nba-props: the DM names the player, the odd and the minimum odd', async () => {
    const db = await withLine(27.5);
    const [f] = (await found(db, none, NOW));
    db.close();
    const text = mtShadowText({ sport: 'nba_props', match: f.match, tip: f.tip, stakeUnits: 1 });
    t.assert(/JOGADOR NBA/.test(text) && /Mais de 27\.5 pontos @ 2\n/.test(text)
      && text.includes(`Odd mínima: *${f.tip.minOdd.toFixed(2)}*`), text);
  });

  await t.test("nba-props: Pinnacle is read when the tip is made; old, moved away or silent, it never blocks", async () => {
    const run = async (o) => {
      const db = await withLine(28.5, undefined, -110, -110);
      superbt(db, 2, 2);
      board = { list: board.list, markets: o.markets === undefined ? board.markets : o.markets };
      pinnacle.pricedAtMs = () => NOW - (o.ageMin || 0) * 60e3;
      try { await emitting(db); } finally { pinnacle.pricedAtMs = real.pricedAtMs; }
      const [r] = tipsOf(db);
      db.close();
      return r && { ...r, ...JSON.parse(r.meta_json) };
    };
    const now = await run({ ageMin: 6 });
    t.assert(now.reference === 'pinnacle' && now.pin_age_min === 6, JSON.stringify(now));
    // The stored snapshot still says 28.5; Pinnacle has gone up to 30.5, so 27.5 is worth more.
    const moved = await run({ markets: [priced(5, 30.5)] });
    t.assert(moved.ev_pct > now.ev_pct + 3 && moved.reference === 'pinnacle', JSON.stringify(moved));
    for (const o of [{ ageMin: 16 }, { markets: null }, { markets: [] }]) {
      const r = await run(o);
      t.assert(r?.odd === 2 && r.reference === 'own' && r.pin_age_min === null, JSON.stringify(r));
    }
  });
  Object.assign(pinnacle, real);
};
