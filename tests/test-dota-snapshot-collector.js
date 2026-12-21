'use strict';
// lib/dota-snapshot-collector: Dota live state paired with Pinnacle's live map line, and map winners.
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { collectSnapshot, fillMapWinners, datasetSummary } = require('../lib/dota-snapshot-collector');

function freshDb() {
  const db = new Database(':memory:');
  for (const id of ['020_dota_live_snapshots', '147_dota_live_snapshots_map']) migrations.find((m) => m.id === id).up(db);
  return db;
}

const live = [{ id: 'pin_77', team1: 'Lynx', team2: 'HULIGANI', status: 'live' }];
// Map 1 closed (finished), map 2 open = in play.
const lines = { 0: { oddsHome: 1.8, oddsAway: 2.0, period: 0 }, 2: { oddsHome: 2.2, oddsAway: 1.65, period: 2 } };
const fakePinnacle = { getLiveSeriesAndMapLines: async () => ({ series: lines[0], mapPeriod: 2, map: lines[2],
  fetchedAtMs: Date.parse('2026-12-21T15:00:00Z') }) };
const fakeGetJson = (stats) => async (base, path) => (path === '/dota-matches' ? live : stats);
const stats = { hasLiveStats: true, matchId: 8123, gameTime: 1500, team1IsRadiant: false, _source: 'steam-rt',
  blueTeam: { totalGold: 30000, totalKills: 12 }, redTeam: { totalGold: 27000, totalKills: 9 } };

module.exports = async function (t) {
  await t.test('dota-snap: stores the map in play with its fresh line and the raw state', async () => {
    const db = freshDb();
    const r = await collectSnapshot('http://x', db, { pinnacle: fakePinnacle, getJson: fakeGetJson(stats) });
    const row = db.prepare('SELECT * FROM dota_live_snapshots').get();
    t.assert(r.captured === 1 && row.map_period === 2 && row.pin_map_odds_t1 === 2.2 && row.pinnacle_odds_t1 === 1.8,
      JSON.stringify(row));
    t.assert(row.gold_diff === 3000 && row.model_p1 === null && row.od_match_id === '8123' && row.team1_radiant === 0,
      JSON.stringify(row));
    // team1 plays dire here: blueTeam (team1) kills are the dire kills.
    t.assert(row.dire_kills === 12 && row.radiant_kills === 9, JSON.stringify(row));
  });

  await t.test('dota-snap: no OpenDota game → nothing stored', async () => {
    const db = freshDb();
    const r = await collectSnapshot('http://x', db, { pinnacle: fakePinnacle,
      getJson: fakeGetJson({ hasLiveStats: false }) });
    t.assert(r.captured === 0, JSON.stringify(r));
  });

  const seed = (db, odId, team1Radiant, capturedAt) => db.prepare(`INSERT INTO dota_live_snapshots
    (captured_at, match_id, team1, team2, od_match_id, team1_radiant) VALUES (?, 'pin_77', 'A', 'B', ?, ?)`)
    .run(capturedAt, odId, team1Radiant);
  const NOW = Date.parse('2026-12-21T18:00:00Z');

  await t.test('dota-snap: map winner follows the side team1 played', async () => {
    const db = freshDb();
    seed(db, '1', 0, '2026-12-21 15:00:00'); // team1 dire, radiant won → team2
    seed(db, '2', 1, '2026-12-21 15:30:00'); // team1 radiant, radiant won → team1
    const r = await fillMapWinners(db, { nowMs: NOW, fetchJson: async () => ({ radiant_win: true }) });
    const w = Object.fromEntries(db.prepare('SELECT od_match_id, map_winner FROM dota_live_snapshots').all()
      .map((x) => [x.od_match_id, x.map_winner]));
    t.assert(r.filled === 2 && w['1'] === 2 && w['2'] === 1, JSON.stringify({ r, w }));
  });

  await t.test('dota-snap: a map still in play (last snapshot < 1h) is not looked up', async () => {
    const db = freshDb();
    seed(db, '1', 1, '2026-12-21 17:30:00');
    const r = await fillMapWinners(db, { nowMs: NOW, fetchJson: async () => ({ radiant_win: true }) });
    t.assert(r.checked === 0, JSON.stringify(r));
  });

  await t.test('dota-snap: a result missing for 3 days is marked 0 and left alone', async () => {
    const db = freshDb();
    seed(db, '1', 1, '2026-12-17 10:00:00');
    seed(db, '2', 1, '2026-12-21 15:00:00');
    const r = await fillMapWinners(db, { nowMs: NOW, fetchJson: async () => null });
    const w = db.prepare('SELECT od_match_id, map_winner FROM dota_live_snapshots ORDER BY od_match_id').all();
    t.assert(r.gaveUp === 1 && w[0].map_winner === 0 && w[1].map_winner === null, JSON.stringify(w));
  });

  await t.test('dota-snap: summary counts testable snapshots (map line + known winner)', () => {
    const db = freshDb();
    db.prepare(`INSERT INTO dota_live_snapshots (captured_at, match_id, team1, team2, od_match_id, pin_map_odds_t1,
      map_winner) VALUES (datetime('now'), 'pin_77', 'A', 'B', '1', 2.1, 1)`).run();
    const s = datasetSummary(db);
    t.assert(s.maps_with_winner === 1 && s.testable_snapshots === 1, JSON.stringify(s));
  });

  await t.test('dota-snap: a finished game (clock stopped, or next map priced) is not stored again', async () => {
    const db = freshDb();
    const at = (period) => ({ getLiveSeriesAndMapLines: async () => ({ series: lines[0], mapPeriod: period, map: lines[2],
      fetchedAtMs: NOW }) });
    const run = (period, gameTime) => collectSnapshot('http://x', db, { pinnacle: at(period),
      getJson: fakeGetJson({ ...stats, gameTime }) });
    const got = [await run(1, 1500), await run(1, 1500), await run(2, 1560), await run(1, 1560)].map((r) => r.captured);
    t.assert(got.join() === '1,0,0,1', got.join());
  });
};
