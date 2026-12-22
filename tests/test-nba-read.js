'use strict';
// lib/nba-read: what Claude is shown before an NBA game, and the report on its forecasts.
const Database = require('better-sqlite3');
const nba = require('../lib/nba-read');

const STATS = { categories: [
  { name: 'general', names: ['gamesPlayed', 'avgMinutes', 'avgRebounds'] },
  { name: 'offensive', names: ['avgPoints', 'avgAssists'] }],
athletes: [{ athlete: { id: '10', displayName: 'Star Guard', teamShortName: 'LAC' }, categories: [
  { name: 'general', values: [27, 32.22, 2.1] }, { name: 'offensive', values: [19.52, 6.96] }] }] };
const INJURIES = { injuries: [{ displayName: 'LA Clippers', injuries: [{ status: 'Out', date: '2026-12-21T20:33Z',
  shortComment: 'Ruled out.', athlete: { displayName: 'Star Guard',
    links: [{ href: 'https://www.espn.com/nba/player/_/id/10/star-guard' }] } }] }] };
const START = '2026-12-22T03:30:00.000Z';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE basket_match_history (espn_id TEXT, game_date TEXT, home_team TEXT, away_team TEXT,
      home_team_norm TEXT, away_team_norm TEXT, home_score INT, away_score INT, home_won INT);
    CREATE TABLE pinnacle_events (matchup_id INT, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT);
    CREATE TABLE pinnacle_odds (matchup_id INT, period INT, type TEXT, side TEXT, line REAL, odd REAL, captured_at TEXT);
    INSERT INTO basket_match_history VALUES ('1','2026-12-19','Miami Heat','LA Clippers','miamiheat','laclippers',110,99,1);
    INSERT INTO basket_match_history VALUES ('2','2026-12-22','LA Clippers','Denver Nuggets','laclippers','denvernuggets',90,120,0);
    INSERT INTO pinnacle_events VALUES (7,'basket','NBA','Los Angeles Clippers','Denver Nuggets','2026-12-22T03:40:00Z');
    INSERT INTO pinnacle_odds VALUES (7,0,'moneyline','home',NULL,4.0,'2026-12-22T02:00:00.000Z');
    INSERT INTO pinnacle_odds VALUES (7,0,'moneyline','away',NULL,1.25,'2026-12-22T02:00:00.000Z');
    INSERT INTO pinnacle_odds VALUES (7,0,'moneyline','home',NULL,5.0,'2026-12-22T03:20:00.000Z');`);
  return db;
}

module.exports = function (t) {
  t.test('nba-read: an absent player carries the minutes and points he takes away', () => {
    const c = nba.teamContext(makeDb(), 'LA Clippers', 'LAC', START, nba.parsePlayerStats(STATS), nba.parseInjuries(INJURIES));
    t.assert(c.absent.length === 1 && c.absent[0].stats.min === 32.2 && c.absent[0].stats.pts === 19.5,
      JSON.stringify(c.absent));
  });

  t.test('nba-read: the team context never contains the game being forecast', () => {
    const c = nba.teamContext(makeDb(), 'LA Clippers', 'LAC', START, nba.parsePlayerStats(STATS), nba.parseInjuries(INJURIES));
    t.assert(c.recent.length === 1 && c.recent[0] === '2026-12-19 @ Miami Heat -11' && c.restDays === 3, JSON.stringify(c));
  });

  t.test('nba-read: the market price is the one standing at that moment, matched through the Clippers alias', () => {
    const g = { home: 'LA Clippers', away: 'Denver Nuggets', startIso: START };
    const early = nba.marketAt(makeDb(), g, '2026-12-22T02:30:00.000Z');
    const close = nba.marketAt(makeDb(), g, START);
    t.assert(early.oddHome === 4 && close.oddHome === 5, JSON.stringify({ early, close }));
  });

  t.test('nba-read: a finished game is joined to its result and closing price', () => {
    const rows = nba.joinResults(makeDb(), [{ espnId: '2', home: 'LA Clippers', away: 'Denver Nuggets', startIso: START,
      market: { pHome: 0.24 }, read: { pHome: 0.2 } }, { espnId: 'pending', home: 'LA Clippers', away: 'Denver Nuggets',
      startIso: START, market: { pHome: 0.24 }, read: { pHome: 0.2 } }]);
    t.assert(rows.length === 1 && rows[0].won === false && rows[0].close.oddHome === 5, JSON.stringify(rows));
  });

  t.test('nba-read: the filter splits the model bets by whether Claude leans the same way', () => {
    const row = (claude, won) => ({ startIso: START, won, pModel: 0.6, read: { pHome: claude },
      market: { pHome: 0.5, oddHome: 1.9, oddAway: 1.9 }, close: { pHome: 0.5 } });
    const f = nba.report([row(0.6, true), row(0.4, false)]).filter;
    t.assert(f.agrees.n === 1 && Math.abs(f.agrees.roi - 0.9) < 1e-9 && f.disagrees.n === 1 && f.disagrees.roi === -1,
      JSON.stringify(f));
  });

  t.test('nba-read: margin to probability matches the normal distribution', () => {
    t.assert(Math.abs(nba.normCdf(1) - 0.841345) < 1e-5 && Math.abs(nba.normCdf(-1) - 0.158655) < 1e-5
      && Math.abs(nba.normCdf(0) - 0.5) < 1e-6, `${nba.normCdf(1)}`);
  });
};
