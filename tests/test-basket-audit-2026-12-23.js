'use strict';
// Basket audit 2026-12-23: quarter lines, season label, odds row per game date and side, ESPN start in UTC.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanBasketQuartersMarkets, QUARTER_PERIODS } = require('../lib/basket-mt-scanner');
const { parseUpcoming, findBasketOdds } = require('../lib/espn-basket');
const { recordFinishedGames } = require('../lib/basket-ratings');
const trained = require('../lib/basket-trained');

const MARKETS = { totalMu: 228, totalSigma: 18, marginMu: 0, marginSigma: 14 };
const OPEN = { minEv: -100, maxEv: 999, minPmodel: 0, minOdd: 1.01, maxOdd: 99, maxPerMatch: 0 };
const row = (team1, team2, time, t1, t2) => ({ team1, team2, time, odds: { t1, t2, bookmaker: 'Pinnacle' } });

module.exports = function (t) {
  t.test('basket quarters: Pinnacle period 1 is the first half, Q1 and Q2 are periods 3 and 4', () => {
    assert.deepStrictEqual(QUARTER_PERIODS, { 1: 3, 2: 4 });
  });

  t.test('basket quarters: a quarter total is priced, a first-half total is not', () => {
    const totals = [{ line: 56.5, oddsOver: 1.95, oddsUnder: 1.9 }, { line: 112.5, oddsOver: 1.95, oddsUnder: 1.9 }];
    const tips = scanBasketQuartersMarkets({ quarter: 1, pinMarkets: { totals }, trainedMarkets: MARKETS, ...OPEN });
    assert.deepStrictEqual(tips.map((x) => `${x.market}/${x.side}/${x.line}`).sort(),
      ['total_q1/over/56.5', 'total_q1/under/56.5']);
  });

  t.test('basket trained: the win rate read is the one of the current season (ESPN labels it by its end year)', () => {
    const file = path.join(os.tmpdir(), `sportsedge-basket-season-${Date.now()}.db`);
    const { db } = require('../lib/database')(file);
    try {
      const game = (id, day, season, homeScore, awayScore) => ({ eventId: id, leagueSlug: 'nba', season,
        seasonType: 'regular-season', startIso: `${day} 01:00:00`, home: 'Utah Jazz', away: 'Miami Heat',
        homeScore, awayScore });
      recordFinishedGames(db, [
        ...[1, 2, 3, 4].map((i) => game(`old${i}`, `2026-03-0${i}`, 2026, 90, 100)),
        ...[1, 2, 3, 4].map((i) => game(`new${i}`, `2026-11-0${i}`, 2027, 100, 90)),
      ]);
      for (const day of ['2026-12-23', '2027-02-10']) {
        const { debug } = trained._computeFeatures(db, 'Utah Jazz', 'Miami Heat', day, {});
        assert.deepStrictEqual([debug.seasonWrH, debug.seasonWrA], [1, 0], day);
      }
    } finally {
      db.close();
      for (const x of ['', '-wal', '-shm']) fs.rmSync(file + x, { force: true });
    }
  });

  t.test('ESPN upcoming: the start keeps its UTC mark', () => {
    const ev = { id: '1', date: '2026-12-20T21:00Z', competitions: [{ status: { type: { state: 'pre' } }, competitors: [
      { homeAway: 'home', team: { displayName: 'Utah Jazz' } }, { homeAway: 'away', team: { displayName: 'Miami Heat' } }] }] };
    assert.strictEqual(parseUpcoming(ev, 'nba').startIso, '2026-12-20T21:00:00.000Z');
  });

  t.test('basket odds: a home-and-home pair gets the row of its own date', () => {
    const rows = [row('Orlando Magic', 'Utah Jazz', '2026-12-20T00:10:00Z', '1.50', '2.70'),
      row('Utah Jazz', 'Orlando Magic', '2026-12-22T00:10:00Z', '2.10', '1.80')];
    const hit = findBasketOdds(rows, 'Utah Jazz', 'Orlando Magic', '2026-12-22T00:00:00.000Z');
    assert.strictEqual(hit.row, rows[1]);
    assert.strictEqual(hit.odds.t1, '2.10');
    assert.strictEqual(findBasketOdds(rows.slice(0, 1), 'Utah Jazz', 'Orlando Magic', '2026-12-22T00:00:00.000Z'), null);
  });

  t.test('basket odds: a row listed the other way round gives each team its own price', () => {
    const rows = [row('Orlando Magic', 'Utah Jazz', '2026-12-20T00:10:00Z', '1.50', '2.70')];
    const hit = findBasketOdds(rows, 'Utah Jazz', 'Orlando Magic', '2026-12-20T00:00:00.000Z');
    assert.deepStrictEqual([hit.swapped, hit.odds.t1, hit.odds.t2, hit.odds.bookmaker], [true, '2.70', '1.50', 'Pinnacle']);
  });

  t.test('basket odds: ESPN "LA Clippers" finds Pinnacle "Los Angeles Clippers", never the Lakers', () => {
    const rows = [row('Los Angeles Lakers', 'Utah Jazz', '2026-12-20T03:10:00Z', '1.30', '3.60'),
      row('Los Angeles Clippers', 'Utah Jazz', '2026-12-20T03:40:00Z', '1.90', '1.95')];
    assert.strictEqual(findBasketOdds(rows, 'LA Clippers', 'Utah Jazz', '2026-12-20T03:30:00.000Z').row, rows[1]);
    assert.strictEqual(findBasketOdds(rows, 'LA Clippers', 'Utah Jazz').row, rows[1]);
  });
};
