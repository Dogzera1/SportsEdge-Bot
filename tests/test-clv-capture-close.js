'use strict';
// Closing-odds capture (lib/clv-capture): the close must be a pre-start price of the same
// side/line the tip took — never an in-play odd, never the opposite side.
const assert = require('assert');

module.exports = function (t) {
  const C = require('../lib/clv-capture');
  const H = (line, oddsHome, oddsAway) => ({ line, oddsHome, oddsAway });

  t.test('marketOddForTip: esports team2 handicap reads the away price of the home-line row', () => {
    const odd = C.marketOddForTip({ sport: 'cs', market: 'handicap', side: 'team2', line: 1.5 },
      { handicaps: [H(-1.5, 2.10, 1.75)] });
    assert.strictEqual(odd, 1.75);
  });

  t.test('marketOddForTip: esports handicap honours swap (Pinnacle home = our team2)', () => {
    const odd = C.marketOddForTip({ sport: 'cs', market: 'handicap', side: 'team1', line: -1.5 },
      { swap: true, handicaps: [H(1.5, 1.60, 2.30)] });
    assert.strictEqual(odd, 2.30);
  });

  t.test('marketOddForTip: football handicap line is home-perspective for both sides', () => {
    const odd = C.marketOddForTip({ sport: 'football', market: 'handicap', side: 'away', line: 1.5 },
      { handicaps: [H(1.5, 1.60, 2.20)] });
    assert.strictEqual(odd, 2.20);
  });

  t.test('marketOddForTip: tennis away games handicap keeps Pinnacle orientation', () => {
    const odd = C.marketOddForTip({ sport: 'tennis', market: 'handicapGames', side: 'away', line: 3.5 },
      { handicaps: [H(-3.5, 1.90, 1.95)] });
    assert.strictEqual(odd, 1.95);
  });

  t.test('marketOddForTip: football 1H totals and Dota per-map kills read the totals row', () => {
    const totals = [{ line: 1.5, oddsOver: 2.4, oddsUnder: 1.55 }, { line: 57.5, oddsOver: 1.9, oddsUnder: 1.92 }];
    assert.strictEqual(C.marketOddForTip({ sport: 'football', market: '1h_totals', side: 'under', line: 1.5 }, { totals }), 1.55);
    assert.strictEqual(C.marketOddForTip({ sport: 'dota2', market: 'totalKills', side: 'under', line: 57.5 }, { totals }), 1.92);
  });

  t.test('marketsQuery: 1H football asks period 1, Dota kills ask the map period', () => {
    assert.deepStrictEqual(C.marketsQuery({ sport: 'football', market: '1h_totals' }), { game: 'football', period: 1 });
    assert.deepStrictEqual(C.marketsQuery({ sport: 'dota2', market: 'totalKills', meta_json: '{"mapNumber":2}' }),
      { game: 'dota2', period: 2 });
    assert.deepStrictEqual(C.marketsQuery({ sport: 'football', market: 'handicap' }), { game: 'football', period: 0 });
  });

  t.test('clvRegime: no re-capture once the match has started (in-play odds are not a close)', () => {
    assert.strictEqual(C.clvRegime(-10 * 60 * 1000, false), 'out');
    assert.strictEqual(C.clvRegime(30 * 60 * 1000, false), 'near');
    assert.strictEqual(C.clvRegime(5 * 3600 * 1000, false), 'far');
  });

  const mapTip = { market_type: 'MAP1_WINNER', odds_fetched_at: '2026-12-22T13:35:00.000Z' };
  const at = (min) => Date.parse(mapTip.odds_fetched_at) + min * 60e3;

  t.test('isUsableClvOdds: a map tip rejects the series line', () => {
    assert.strictEqual(C.isUsableClvOdds(mapTip, { t1: '2.29', seriesOnly: true, _fetchedAt: at(15) }), false);
  });

  t.test('isUsableClvOdds: a map tip rejects the same CDN copy it was priced from', () => {
    assert.strictEqual(C.isUsableClvOdds(mapTip, { t1: '2.11', mapMarket: true, _fetchedAt: at(0) }), false);
  });

  t.test('isUsableClvOdds: a map tip takes a later line of its map', () => {
    assert.strictEqual(C.isUsableClvOdds(mapTip, { t1: '1.25', mapMarket: true, _fetchedAt: at(15) }), true);
  });

  t.test('isUsableClvOdds: a series tip takes the series line, not the dropped-match cache', () => {
    assert.strictEqual(C.isUsableClvOdds({ market_type: 'ML' }, { t1: '1.9' }), true);
    assert.strictEqual(C.isUsableClvOdds({ market_type: 'ML' }, { t1: '1.9', fallback: 'pinnacle-cache' }), false);
  });

  const mkDb = () => {
    const db = require('better-sqlite3')(':memory:');
    db.exec(`CREATE TABLE market_tips_shadow (id INTEGER PRIMARY KEY, sport TEXT, team1 TEXT, team2 TEXT, league TEXT,
      market TEXT, line REAL, side TEXT, odd REAL, created_at TEXT, match_start_at TEXT, meta_json TEXT, result TEXT,
      close_odd REAL, clv_pct REAL, close_captured_at TEXT, clv_history TEXT, match_id_ref TEXT)`);
    return db;
  };
  const ins = (db, o) => db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, line, side, odd,
    created_at, match_start_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(o.sport, 'A', 'B', o.market, o.line, o.side, o.odd, o.created_at, o.match_start_at).lastInsertRowid;
  const iso = (ms) => new Date(Date.now() + ms).toISOString();
  const sql = (ms) => iso(ms).replace('T', ' ').slice(0, 19);

  t.test('captureMarketTipsClv: football MT days ahead is captured from Pinnacle /odds-markets', async () => {
    const db = mkDb();
    const id = ins(db, { sport: 'football', market: 'handicap', line: 1.5, side: 'away', odd: 2.0,
      created_at: sql(-3 * 86400e3), match_start_at: iso(3600e3) });
    const urls = [];
    await C.captureMarketTipsClv(db, async (u) => { urls.push(u); return { handicaps: [H(1.5, 1.7, 1.9)] }; });
    assert.ok(urls[0].startsWith('/odds-markets') && urls[0].includes('game=football'), urls[0]);
    assert.strictEqual(db.prepare('SELECT close_odd FROM market_tips_shadow WHERE id=?').get(id).close_odd, 1.9);
  });

  t.test('captureMarketTipsClv: a started match is never captured', async () => {
    const db = mkDb();
    ins(db, { sport: 'dota2', market: 'totalKills', line: 57.5, side: 'under', odd: 1.87,
      created_at: sql(-3600e3), match_start_at: iso(-10 * 60e3) });
    let called = 0;
    await C.captureMarketTipsClv(db, async () => { called++; return { totals: [{ line: 57.5, oddsOver: 3, oddsUnder: 1.3 }] }; });
    assert.strictEqual(called, 0);
  });
  const mkTipsDb = () => {
    const db = require('better-sqlite3')(':memory:');
    db.exec(`CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, match_id TEXT, participant1 TEXT, participant2 TEXT,
      tip_participant TEXT, odds REAL, open_odds REAL, sent_at TEXT, market_type TEXT, result TEXT, archived INTEGER,
      clv_odds REAL, clv_pct REAL, clv_captured_at TEXT, match_start_at TEXT)`);
    return db;
  };
  const insTip = (db, o) => db.prepare(`INSERT INTO tips (sport, match_id, participant1, participant2, odds, sent_at,
    match_start_at, clv_odds) VALUES ('football', 'pin_fb_1::mt::handicap::away::lnP1.5', 'A', 'B', 1.8, ?, ?, ?)`)
    .run(o.sent_at, o.match_start_at, o.clv_odds == null ? null : o.clv_odds).lastInsertRowid;
  const promoted = (db, oddsAway) => C.capturePromotedMtTipsClv(db, async () => ({ handicaps: [H(1.5, 1.7, oddsAway)] }));

  t.test('capturePromotedMtTipsClv: a known future kickoff keeps re-capturing so the last pre-start odd is the close', async () => {
    const db = mkTipsDb();
    const id = insTip(db, { sent_at: sql(-3 * 86400e3), match_start_at: iso(2 * 3600e3), clv_odds: 1.9 });
    await promoted(db, 1.7);
    const r = db.prepare('SELECT clv_odds, clv_captured_at FROM tips WHERE id=?').get(id);
    assert.strictEqual(r.clv_odds, 1.7);
    assert.ok(r.clv_captured_at, 'clv_captured_at must be stamped');
  });

  t.test('capturePromotedMtTipsClv: a started match is never re-captured', async () => {
    const db = mkTipsDb();
    const id = insTip(db, { sent_at: sql(-3600e3), match_start_at: iso(-10 * 60e3), clv_odds: 1.9 });
    await promoted(db, 1.5);
    assert.strictEqual(db.prepare('SELECT clv_odds FROM tips WHERE id=?').get(id).clv_odds, 1.9);
  });

  t.test('capturePromotedMtTipsClv: without a kickoff the first capture still locks', async () => {
    const db = mkTipsDb();
    const id = insTip(db, { sent_at: sql(-3600e3), match_start_at: null, clv_odds: 1.9 });
    await promoted(db, 1.5);
    assert.strictEqual(db.prepare('SELECT clv_odds FROM tips WHERE id=?').get(id).clv_odds, 1.9);
  });

  const shadowSameOdd = async (o) => {
    const db = mkDb();
    const id = ins(db, { sport: 'football', market: 'handicap', line: 1.5, side: 'away', odd: 1.9, ...o });
    await C.captureMarketTipsClv(db, async () => ({ handicaps: [H(1.5, 1.7, 1.9)] }));
    return db.prepare('SELECT close_odd, clv_pct FROM market_tips_shadow WHERE id=?').get(id);
  };

  t.test('captureMarketTipsClv: an unmoved odd minutes before a known kickoff is a zero CLV', async () => {
    assert.deepStrictEqual(await shadowSameOdd({ created_at: sql(-20 * 60e3), match_start_at: iso(15 * 60e3) }),
      { close_odd: 1.9, clv_pct: 0 });
  });

  t.test('captureMarketTipsClv: without a kickoff an unmoved odd waits for the 2 h of age', async () => {
    assert.strictEqual((await shadowSameOdd({ created_at: sql(-20 * 60e3), match_start_at: null })).close_odd, null);
  });

  t.test('captureMarketTipsClv: created_at is UTC when the age is measured', async () => {
    assert.strictEqual((await shadowSameOdd({ created_at: sql(-2.5 * 3600e3), match_start_at: null })).clv_pct, 0);
  });

  t.test('capturePromotedMtTipsClv: an unmoved odd minutes before a known kickoff is a zero CLV', async () => {
    const db = mkTipsDb();
    const id = insTip(db, { sent_at: sql(-20 * 60e3), match_start_at: iso(15 * 60e3) });
    await promoted(db, 1.8);
    assert.deepStrictEqual(db.prepare('SELECT clv_odds, clv_pct FROM tips WHERE id=?').get(id),
      { clv_odds: 1.8, clv_pct: 0 });
  });
};
