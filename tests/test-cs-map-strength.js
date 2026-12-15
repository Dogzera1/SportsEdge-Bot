'use strict';

// CS rounds scanner: once HLTV has the veto, each map's pMap leans on the teams' record on that map.
const Database = require('better-sqlite3');
const { mapAdjustedPMap } = require('../lib/cs-rounds-model');
const { mapStrength } = require('../lib/cs-analysis');

const rec = (wins, played) => ({ wins, played });

function mkDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE hltv_teams (team_id INTEGER, name TEXT, slug TEXT, name_norm TEXT, collected_at TEXT, history_until TEXT);
    CREATE TABLE hltv_matches (match_id INTEGER, slug TEXT, team1_id INTEGER, team2_id INTEGER, event TEXT, start_at TEXT,
      best_of INTEGER, is_lan INTEGER, veto_sim_json TEXT, veto_json TEXT, maps_json TEXT, collected_at TEXT);
    CREATE TABLE hltv_team_map_stats (team_id INTEGER, map TEXT, window_start TEXT, window_end TEXT, played INTEGER,
      wins INTEGER, draws INTEGER, losses INTEGER, rounds_played INTEGER, rounds_won INTEGER, pistols INTEGER,
      pistols_won INTEGER, ct_round_pct REAL, t_round_pct REAL, pick_pct REAL, ban_pct REAL, fk_round_win_pct REAL,
      fd_round_win_pct REAL, collected_at TEXT);`);
  db.prepare(`INSERT INTO hltv_teams (team_id, name) VALUES (10621, '1win'), (8297, 'FURIA')`).run();
  db.prepare(`INSERT INTO hltv_matches (match_id, team1_id, team2_id, start_at, best_of, maps_json)
    VALUES (1, 10621, 8297, '2026-12-12T12:00:00.000Z', 3, '["Cache","Dust2","Mirage"]')`).run();
  const st = db.prepare(`INSERT INTO hltv_team_map_stats (team_id, map, window_end, played, wins) VALUES (?,?,?,?,?)`);
  st.run(8297, 'Cache', '2026-12-11', 14, 10); st.run(8297, 'Dust2', '2026-12-11', 6, 2);
  st.run(10621, 'Cache', '2026-12-11', 8, 4); st.run(10621, 'Dust2', '2026-12-11', 10, 7);
  return db;
}

module.exports = function (t) {
  t.test('equal map and overall records leave pMap unchanged', () => {
    const p = mapAdjustedPMap(0.6, { map: rec(6, 10), overall: rec(12, 20) }, { map: rec(5, 10), overall: rec(10, 20) });
    t.assert(Math.abs(p - 0.6) < 1e-9, `got ${p}`);
  });

  t.test('team1 stronger on this map than its average raises pMap', () => {
    const p = mapAdjustedPMap(0.5, { map: rec(9, 10), overall: rec(10, 20) }, { map: rec(5, 10), overall: rec(10, 20) });
    t.assert(p > 0.55 && p < 0.95, `got ${p}`);
  });

  t.test('a 1-map record moves pMap less than a 20-map record with the same rate', () => {
    const small = mapAdjustedPMap(0.5, { map: rec(1, 1), overall: rec(10, 20) }, { map: rec(0, 0), overall: rec(10, 20) });
    const big = mapAdjustedPMap(0.5, { map: rec(20, 20), overall: rec(10, 20) }, { map: rec(0, 0), overall: rec(10, 20) });
    t.assert(small > 0.5 && small < big, `small ${small} big ${big}`);
  });

  t.test('mapStrength aligns HLTV teams to the Pinnacle order and returns the vetoed maps', () => {
    const s = mapStrength(mkDb(), 'FURIA', '1win', '2026-12-12T12:30:00Z');
    t.assert(JSON.stringify(s?.maps) === '["Cache","Dust2","Mirage"]'
      && s.t1.byMap.Cache.wins === 10 && s.t1.overall.played === 20 && s.t2.byMap.Dust2.wins === 7,
      JSON.stringify(s));
  });

  t.test('mapStrength gives null without a collected veto', () => {
    const db = mkDb();
    db.prepare(`UPDATE hltv_matches SET maps_json = '[]'`).run();
    t.assert(mapStrength(db, 'FURIA', '1win', '2026-12-12T12:30:00Z') === null, 'expected null');
  });
};
