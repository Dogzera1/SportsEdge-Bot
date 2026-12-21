'use strict';
// lib/lol-snapshot-collector: Riot live state + series score with Pinnacle's map line, and map winners.
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { collectLolSnapshots, fillLolMapWinners, lolDatasetSummary } = require('../lib/lol-snapshot-collector');

function freshDb() {
  const db = new Database(':memory:');
  migrations.find((m) => m.id === '148_lol_live_snapshots').up(db);
  return db;
}

const entries = async () => [{ matchupId: '55', team1: 'Gen.G', team2: 'T1', league: 'LCK', isLive: true }];
const pinnacle = { getLiveSeriesAndMapLines: async () => ({ series: { oddsHome: 1.6, oddsAway: 2.4 }, mapPeriod: 2,
  map: { oddsHome: 1.9, oddsAway: 1.9 }, fetchedAtMs: Date.parse('2026-12-21T15:00:00Z') }) };
// Riot lists T1 first and puts Gen.G on red: both must flip to Pinnacle's order.
const liveGame = { hasLiveStats: true, gameState: 'in_game', frameAt: 'f', firstFrameAt: 's',
  blueTeam: { name: 'T1', totalGold: 40000, totalKills: 10, towerKills: 3, dragons: 1, barons: 0, inhibitors: 0 },
  redTeam: { name: 'Gen.G', totalGold: 42000, totalKills: 12, towerKills: 5, dragons: 3, barons: 1, inhibitors: 1 } };
const games = [{ gameId: 'g1', matchId: 'r9', gameNumber: 1, hasLiveData: false },
  { gameId: 'g2', matchId: 'r9', gameNumber: 2, hasLiveData: true }, { gameId: 'g3', matchId: 'r9', gameNumber: 3, hasLiveData: true }];
const getJson = async (path) => (path.startsWith('/live-gameids') ? games : path.includes('g2') ? liveGame : null);
const riotSeries = async () => ({ state: 'inProgress', teams: [{ name: 'T1', wins: 1 }, { name: 'Gen.G', wins: 0 }] });

module.exports = async function (t) {
  await t.test('lol-snap: stores the game in play oriented to Pinnacle team1', async () => {
    const db = freshDb();
    const r = await collectLolSnapshots(db, { entries, getJson, riotSeries, pinnacle });
    const row = db.prepare('SELECT * FROM lol_live_snapshots').get();
    t.assert(r.captured === 1 && row.game_id === 'g2' && row.team1_blue === 0 && row.map_period === 2, JSON.stringify(row));
    t.assert(row.gold_t1 === 42000 && row.barons_t1 === 1 && row.towers_t2 === 3, JSON.stringify(row));
    t.assert(row.series_t1 === 0 && row.series_t2 === 1 && row.pin_map_odds_t1 === 1.9, JSON.stringify(row));
  });

  await t.test('lol-snap: teams that do not match the Riot game → nothing stored', async () => {
    const db = freshDb();
    const other = async () => [{ matchupId: '55', team1: 'Fnatic', team2: 'G2', isLive: true }];
    const r = await collectLolSnapshots(db, { entries: other, getJson, riotSeries, pinnacle });
    t.assert(r.captured === 0, JSON.stringify(r));
  });

  const seed = (db, gameId, n, s1, s2, at) => db.prepare(`INSERT INTO lol_live_snapshots (captured_at, matchup_id,
    team1, team2, riot_match_id, game_id, game_number, team1_blue, series_t1, series_t2)
    VALUES (?, '55', 'Gen.G', 'T1', 'r9', ?, ?, 1, ?, ?)`).run(at, gameId, n, s1, s2);
  const NOW = Date.parse('2026-12-21T20:00:00Z');
  const winners = (db) => Object.fromEntries(db.prepare('SELECT game_id, map_winner FROM lol_live_snapshots')
    .all().map((x) => [x.game_id, x.map_winner]));

  await t.test('lol-snap: a game\'s winner is who scored before the next game; the last game uses the final', async () => {
    const db = freshDb();
    seed(db, 'g1', 1, 0, 0, '2026-12-21 15:00:00');
    seed(db, 'g2', 2, 0, 1, '2026-12-21 16:00:00');
    const final = async () => ({ state: 'completed', teams: [{ name: 'T1', wins: 2 }, { name: 'Gen.G', wins: 0 }] });
    const r = await fillLolMapWinners(db, { riotSeries: final, nowMs: NOW });
    const w = winners(db);
    t.assert(r.filled === 2 && w.g1 === 2 && w.g2 === 2, JSON.stringify({ r, w }));
  });

  await t.test('lol-snap: an unfinished series leaves its last game open', async () => {
    const db = freshDb();
    seed(db, 'g1', 1, 0, 0, '2026-12-21 15:00:00');
    const r = await fillLolMapWinners(db, { riotSeries, nowMs: NOW });
    t.assert(r.filled === 0 && winners(db).g1 === null, JSON.stringify(r));
  });

  await t.test('lol-snap: summary counts testable snapshots', () => {
    const db = freshDb();
    db.prepare(`INSERT INTO lol_live_snapshots (captured_at, matchup_id, team1, team2, riot_match_id, game_id,
      team1_blue, pin_map_odds_t1, map_winner) VALUES (datetime('now'), '55', 'A', 'B', 'r', 'g', 1, 2.1, 2)`).run();
    const s = lolDatasetSummary(db);
    t.assert(s.maps_with_winner === 1 && s.testable_snapshots === 1, JSON.stringify(s));
  });
};
