'use strict';

// CS per-map rounds from the weekly HLTV collection (hltv_map_results), the only
// round-level source left for settling handicap_rounds_mapN / total_rounds_mapN.
const Database = require('better-sqlite3');
const { mapsFromHltvResults, ingestForMatch, isRoundScore } = require('../lib/cs-per-map-ingest');

function mkDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE match_results (match_id TEXT PRIMARY KEY, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
      final_score TEXT, league TEXT, resolved_at TEXT, result_meta_json TEXT);
    CREATE TABLE hltv_map_results (mapstats_id INTEGER PRIMARY KEY, played_on TEXT, team_a_id INTEGER,
      team_a_name TEXT, team_b_id INTEGER, team_b_name TEXT, map TEXT, rounds_a INTEGER, rounds_b INTEGER,
      event TEXT, collected_at TEXT);`);
  return db;
}

function addMap(db, id, playedOn, a, b, map, ra, rb) {
  db.prepare(`INSERT INTO hltv_map_results (mapstats_id, played_on, team_a_name, team_b_name, map, rounds_a, rounds_b)
    VALUES (?,?,?,?,?,?,?)`).run(id, playedOn, a, b, map, ra, rb);
}

// Nemesis beat Inner Circle Academy 2-1; HLTV lists the pair the other way round.
const mr = { match_id: 'cs_ps_1', game: 'cs', team1: 'Nemesis', team2: 'Inner Circle Academy', winner: 'Nemesis',
  final_score: 'Bo3 2-1', resolved_at: '2026-12-08 17:40:00' };

function seedSeries(db) {
  addMap(db, 300, '2026-12-08', 'Inner Circle Academy', 'Nemesis', 'Mirage', 13, 9);
  addMap(db, 301, '2026-12-08', 'Inner Circle Academy', 'Nemesis', 'Nuke', 7, 13);
  addMap(db, 302, '2026-12-08', 'Inner Circle Academy', 'Nemesis', 'Inferno', 11, 13);
}

const { settleShadowTips } = require('../lib/market-tips-shadow');
const { seedDb, ts, addTip, addResult } = require('./test-mt-shadow-settle-guards').helpers;

function settleRoundsTip({ ageH, meta }) {
  const db = seedDb();
  addResult(db, { match_id: 'cs_ps_9', game: 'cs', team1: 'Nemesis', team2: 'Inner Circle Academy',
    winner: 'Nemesis', final_score: 'Bo3 2-1', resolved_at: ts(ageH + 2) });
  if (meta) db.prepare('UPDATE match_results SET result_meta_json = ?').run(JSON.stringify(meta));
  const id = addTip(db, { sport: 'cs', team1: 'Nemesis', team2: 'Inner Circle Academy',
    market: 'handicap_rounds_map3', line: 3.5, side: 'team2', created_at: ts(ageH) });
  settleShadowTips(db, { force: true });
  return db.prepare('SELECT result FROM market_tips_shadow WHERE id = ?').get(id).result;
}

module.exports = function (t) {
  t.test('a CS rounds tip waits for the weekly collection past 3 days (5 days old stays pending)', () => {
    const got = settleRoundsTip({ ageH: -120 });
    t.assert(got === null, `expected pending, got ${got}`);
  });

  t.test('a CS rounds tip settles from the collected map 3 (13-11, +3.5 covers)', () => {
    const got = settleRoundsTip({ ageH: -30, meta: { maps: [
      { map: 1, rounds_t1: 9, rounds_t2: 13 }, { map: 2, rounds_t1: 13, rounds_t2: 7 },
      { map: 3, rounds_t1: 13, rounds_t2: 11 }] } });
    t.assert(got === 'win', `expected win, got ${got}`);
  });

  t.test('maps come out in play order with rounds aligned to the result row\'s team1', () => {
    const db = mkDb(); seedSeries(db);
    const maps = mapsFromHltvResults(db, mr);
    const got = (maps || []).map(m => `${m.map}:${m.mapName}:${m.rounds_t1}-${m.rounds_t2}`).join(' ');
    t.assert(got === '1:Mirage:9-13 2:Nuke:13-7 3:Inferno:13-11', `got ${got}`);
  });

  t.test('a rematch in the same window is ambiguous and gives nothing', () => {
    const db = mkDb(); seedSeries(db);
    addMap(db, 310, '2026-12-09', 'Inner Circle Academy', 'Nemesis', 'Ancient', 13, 4);
    addMap(db, 311, '2026-12-09', 'Inner Circle Academy', 'Nemesis', 'Anubis', 13, 6);
    t.assert(mapsFromHltvResults(db, mr) === null, 'expected null for 5 maps in a 3-map series');
  });

  t.test('a last map not won by the series winner gives nothing', () => {
    const db = mkDb();
    addMap(db, 300, '2026-12-08', 'Inner Circle Academy', 'Nemesis', 'Mirage', 9, 13);
    addMap(db, 301, '2026-12-08', 'Inner Circle Academy', 'Nemesis', 'Nuke', 7, 13);
    addMap(db, 302, '2026-12-08', 'Inner Circle Academy', 'Nemesis', 'Inferno', 13, 11);
    t.assert(mapsFromHltvResults(db, mr) === null, 'expected null when the order cannot be trusted');
  });

  t.test('a map-winner-only score (1-0) is not a round score', () => {
    t.assert(isRoundScore(13, 9) && isRoundScore(16, 14) && !isRoundScore(1, 0) && !isRoundScore(12, 10),
      'expected 13-9 and 16-14 valid, 1-0 and 12-10 not');
  });

  t.test('ingestForMatch writes the collected maps into result_meta_json without the network', async () => {
    const db = mkDb(); seedSeries(db);
    db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, resolved_at)
      VALUES (@match_id,@game,@team1,@team2,@winner,@final_score,@resolved_at)`).run(mr);
    const r = await ingestForMatch(db, mr);
    const meta = JSON.parse(db.prepare('SELECT result_meta_json j FROM match_results').get().j || '{}');
    t.assert(r.ok && r.source === 'hltv_collect' && meta.maps?.length === 3 && meta.maps[2].rounds_t1 === 13,
      `got ${JSON.stringify(r)} ${JSON.stringify(meta)}`);
  });
};
