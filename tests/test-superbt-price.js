'use strict';

// SuperBT next to auge: the tip takes the book that pays more, says which one, and never uses a price that left the site.
const { logShadowTip, settleShadowTips } = require('../lib/market-tips-shadow');
const { mtShadowText } = require('../lib/shadow-dm');
const { enqueueAutoBet } = require('../lib/auto-bet');
const { priceTipAtBooks } = require('../lib/auge-tip-gate');
const { pickFromMarketTip } = require('../lib/fair-close');
const svs = require('../lib/svs-lines');
const withStoredPinnacle = require('./pinnacle-stub');
const { seedDb, ts, iso } = require('./test-mt-shadow-settle-guards').helpers;

const KICK = iso(5), BASE = Date.now();
const seen = (h) => new Date(BASE + h * 3600e3).toISOString(); // one read stamps all its quotes alike
const match = { id: 'basket_espn_1', team1: 'Utah Jazz', team2: 'Miami Heat', league: 'NBA', time: KICK };
const total = { market: 'total', line: 226.5, side: 'over', odd: 2, pModel: 0.55, ev: 10, label: 'Over 226.5' };

function booksDb() {
  const db = seedDb();
  db.exec(`CREATE TABLE IF NOT EXISTS betby_events (brand TEXT, event_id TEXT, sport TEXT, category TEXT,
      tournament TEXT, type TEXT, scheduled_at TEXT, home TEXT, away TEXT, last_seen_at TEXT);
    CREATE TABLE IF NOT EXISTS betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT,
      odd REAL, captured_at TEXT);
    CREATE TABLE IF NOT EXISTS pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
      start_at TEXT, last_seen_at TEXT);
    CREATE TABLE IF NOT EXISTS pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT,
      odd REAL, captured_at TEXT);
    CREATE TABLE bookmaker_odds_current (bookmaker TEXT, event_id TEXT, event_name TEXT, sport TEXT, league TEXT,
      start_at TEXT, is_live INTEGER, market_type_id TEXT, outcome TEXT, line TEXT, price REAL, odd_status INTEGER,
      last_seen_at TEXT, market_id TEXT, odd_id TEXT);
    CREATE TABLE bookmaker_odds_changes (bookmaker TEXT, event_id TEXT, market_id TEXT, odd_id TEXT, price REAL,
      captured_at TEXT);`);
  db.prepare("INSERT INTO betby_events VALUES ('auge','9','Basquetebol','EUA','NBA','match',?,'Utah Jazz','Miami Heat',?)")
    .run(KICK, iso(-0.01));
  db.prepare("INSERT INTO pinnacle_events VALUES (7, 'basket', 'NBA', 'Utah Jazz', 'Miami Heat', ?, ?)").run(KICK, iso(-0.01));
  return db;
}
const auge = (db, odd) => db.prepare("INSERT INTO betby_odds VALUES ('auge','9','225','total=226.5','12',?,?)")
  .run(odd, iso(-0.01));
function superbt(db, type, outcome, line, price, { seenH = -0.02, status = 0, live = 0 } = {}) {
  db.prepare(`INSERT INTO bookmaker_odds_current
      VALUES ('SuperBT','e1','Utah Jazz vs. Miami Heat','Basquete','NBA',?,?,?,?,?,?,?,?,?,?)`)
    .run(KICK, live, type, outcome, line, price, status, seen(seenH), `m${type}`, outcome + line);
  db.prepare("INSERT INTO bookmaker_odds_changes VALUES ('SuperBT','e1',?,?,?,?)")
    .run(`m${type}`, outcome + line, price, seen(seenH - 1));
}
const pinnacle = (db, type, line, side, odd) => db.prepare('INSERT INTO pinnacle_odds VALUES (7, 0, ?, ?, ?, ?, ?)')
  .run(type, line, side, odd, iso(-0.02));
const rows = (db) => db.prepare('SELECT * FROM market_tips_shadow ORDER BY id').all()
  .map((r) => ({ ...r, meta: JSON.parse(r.meta_json || '{}') }));

function withEnv(env, fn) {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
const judged = (db, tip = total) => withEnv({ AUGE_PRICED_TIPS: 'true' }, () => {
  logShadowTip(db, { sport: 'basket', match, tip });
  return rows(db)[0];
});
async function emitLines(db, books = 'auge,superbt') {
  const { SOFT_VS_SHARP_ENABLED = '', SOFT_VS_SHARP_BOOKS = '' } = process.env;
  Object.assign(process.env, { SOFT_VS_SHARP_ENABLED: 'true', SOFT_VS_SHARP_BOOKS: books });
  try { return await withStoredPinnacle(db, () => svs.emitShadowTips(db)); } finally {
    Object.assign(process.env, { SOFT_VS_SHARP_ENABLED, SOFT_VS_SHARP_BOOKS });
  }
}

module.exports = async function (t) {
  t.test('superbt: the tip takes the book that pays more', () => {
    const higher = booksDb(); auge(higher, 1.9); superbt(higher, '225', 'Mais de 226,5', '226.5', 1.95);
    const a = judged(higher);
    t.assert(a.odd === 1.95 && a.meta.auge.book === 'SuperBT' && a.meta.auge.pickable === true, JSON.stringify(a));
    const lower = booksDb(); auge(lower, 1.95); superbt(lower, '225', 'Mais de 226,5', '226.5', 1.9);
    const b = judged(lower);
    t.assert(b.odd === 1.95 && b.meta.auge.book === 'auge', JSON.stringify(b));
  });

  t.test('superbt: a tip auge does not have is taken there; other line, side or an old price is not', () => {
    const run = (...args) => { const db = booksDb(); superbt(db, ...args); return judged(db).meta.auge.pickable; };
    t.assert(run('225', 'Mais de 226,5', '226.5', 1.95) === true, 'same bet');
    t.assert(run('225', 'Menos de 226,5', '226.5', 1.95) === false, 'other side');
    t.assert(run('225', 'Mais de 227,5', '227.5', 1.95) === false, 'other line');
    t.assert(run('225', 'Mais de 226,5', '226.5', 1.95, { seenH: -0.3 }) === false, 'read 18 minutes ago');
    t.assert(run('225', 'Mais de 226,5', '226.5', 1.95, { status: 7 }) === false, 'suspended');
    const db = booksDb();
    superbt(db, '225', 'Mais de 226,5', '226.5', 1.95, { seenH: -0.1 }); superbt(db, '219', '1', null, 1.5);
    t.assert(judged(db).meta.auge.pickable === false, 'missing from the last read of the event');
  });

  t.test('a pre-match tip is not recorded less than 5 minutes before the start; a live one is not affected', () => {
    const log = (hours, isLive) => logShadowTip(seedDb(), { sport: 'basket', isLive,
      match: { ...match, time: iso(hours) }, tip: { ...total, pricedAtMs: Date.now() } });
    t.assert(!log(4 / 60, false) && !log(-1, false), 'too late');
    t.assert(log(6 / 60, false) && log(-1, true), 'in time, and live');
  });

  t.test('superbt: the handicap is read from the picked side, and the winner by team', () => {
    const db = booksDb(); superbt(db, '223', '2 (+4,5)', '-4.5', 1.95); superbt(db, '219', '2', null, 2.2);
    const away = judged(db, { market: 'handicap', line: 4.5, side: 'team2', odd: 2, pModel: 0.55, ev: 10 });
    t.assert(away.odd === 1.95 && away.meta.auge.pickable, JSON.stringify(away));
    const ml = priceTipAtBooks(db, { sport: 'basket', p1: 'Utah Jazz', p2: 'Miami Heat', tipParticipant: 'Miami Heat',
      marketType: 'ML', odds: 2, ev: 5, matchStartAt: KICK }, { minEvPct: 3 });
    t.assert(ml.book === 'SuperBT' && ml.odd === 2.2 && Math.abs(ml.ev - 15.5) < 1e-6, JSON.stringify(ml));
  });

  await t.test('superbt lines: basketball above the fair price is one tip that names SuperBT, closes and settles', async () => {
    const db = booksDb();
    pinnacle(db, 'spread', -4.5, 'home', 1.95); pinnacle(db, 'spread', 4.5, 'away', 1.95); // fair 2.00
    superbt(db, '223', '2 (+4,5)', '-4.5', 2.12);
    t.assert(await emitLines(db, 'auge') === 0, 'off while the book is not listed');
    t.assert(await emitLines(db) === 1 && await emitLines(db) === 0, 'once');
    const [r] = rows(db);
    t.assert(r.sport === 'basket_svs' && r.market === 'handicap' && r.side === 'away' && r.line === -4.5 && r.odd === 2.12,
      JSON.stringify(r));
    t.assert(svs.currentOdd(db, r) === 2.12, 'close at SuperBT');
    t.assert(r.meta.book_changed_at === seen(-1.02) && r.meta.pin_changed_at > r.meta.book_changed_at,
      'when SuperBT last changed the price');
    const pick = pickFromMarketTip(r);
    t.assert(pick.kind === 'spread' && pick.side === 'team2' && pick.line === -4.5, JSON.stringify(pick));
    const text = mtShadowText({ sport: r.sport, match, tip: { ...r, book: r.meta.book }, stakeUnits: 1 });
    t.assert(/🏦 Casa: \*SuperBT\*/.test(text) && !/auge/.test(text), text);
    // Heat lose by 3: +4.5 covers.
    db.prepare("UPDATE market_tips_shadow SET created_at = ?, match_start_at = ?").run(ts(-8), iso(-4));
    db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, league, resolved_at)
      VALUES ('x', 'basket', 'Utah Jazz', 'Miami Heat', 'Utah Jazz', '103-100', 'NBA', ?)`).run(ts(-1));
    settleShadowTips(db);
    t.assert(rows(db)[0].result === 'win', JSON.stringify(rows(db)[0]));
  });

  await t.test('superbt lines: with the line at both books the tip goes to the one that pays more', async () => {
    const db = booksDb();
    db.prepare("UPDATE betby_events SET sport = 'Hóquei no gelo'").run();
    db.prepare("UPDATE pinnacle_events SET sport = 'hockey', league = 'Finland - SM Liiga'").run();
    db.prepare("INSERT INTO betby_odds VALUES ('auge','9','406','','4',2.1,?)").run(iso(-0.01));
    superbt(db, '406', '1', null, 2.16);
    db.prepare("UPDATE bookmaker_odds_current SET sport = 'Hóquei no Gelo'").run();
    pinnacle(db, 'moneyline', null, 'home', 1.95); pinnacle(db, 'moneyline', null, 'away', 1.95);
    t.assert(await emitLines(db) === 1, 'one tip');
    const [r] = rows(db);
    t.assert(r.sport === 'hockey_svs' && r.odd === 2.16 && r.meta.book === 'SuperBT', JSON.stringify(r));
  });

  t.test('auto-bet: a tip priced at SuperBT is never queued for the auge bettor', () => {
    const tip = (book) => ({ id: 1, is_shadow: 0, archived: 0, is_live: 1, match_id: 'x',
      tip_context_json: JSON.stringify({ auge: { book, min_odd: 1.8 } }) });
    const db = seedDb();
    db.exec('CREATE TABLE auto_bet_halts (reason TEXT, created_at TEXT, cleared_at TEXT)');
    const env = { AUTO_BET_ENABLED: 'true' };
    t.assert(enqueueAutoBet(db, tip('SuperBT'), {}, env).reason === 'other_book', 'SuperBT');
    t.assert(enqueueAutoBet(db, tip('auge'), {}, env).reason === 'live_not_supported', 'auge goes on to the next check');
  });
};
