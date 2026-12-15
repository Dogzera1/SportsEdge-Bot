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

const { scanCsRoundsMarkets } = require('../lib/cs-rounds-model');

// Even map, pre-match, Over/Under 21.5 at a fair 1.95/1.95: real CS maps go over 21.5 47.9% of the time
// (1280 HLTV maps), Valorant 44.5% — no side should clear a 4% EV bar.
function overUnderTips(sport) {
  const key = `${sport.toUpperCase()}_TOTAL_ROUNDS_EDGE_SHRINK`;
  const prev = process.env[key];
  process.env[key] = '1'; // 1 = raw model, no anchoring to the line
  try {
    return scanCsRoundsMarkets({ sport, pMap: 0.5, minEv: 4, maxEv: 1000, maxPerMatch: 10,
      pinMarkets: { handicaps: [], totals: [{ line: 21.5, oddsOver: 1.95, oddsUnder: 1.95 }] } });
  } finally {
    if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
  }
}

module.exports = function (t) {
  t.test('live at 12-3 the expected total is close to the 15 already played, not the pre-match average', () => {
    const { roundTotalParams } = require('../lib/cs-rounds-model');
    const p = roundTotalParams(0.5, { score1: 12, score2: 3, sport: 'cs' });
    t.assert(p.mu >= 16 && p.mu < 18, `mu ${p.mu}`);
  });

  t.test('live at 12-10 the map is not treated as over: Under 23.5 is far from certain', () => {
    const { roundTotalParams, _normalCdf } = require('../lib/cs-rounds-model');
    const p = roundTotalParams(0.5, { score1: 12, score2: 10, sport: 'cs' });
    const pUnder = _normalCdf((23.5 - p.mu) / p.sigma);
    t.assert(p.mu >= 23 && pUnder < 0.9, `mu ${p.mu} sigma ${p.sigma} pUnder ${pUnder}`);
  });

  t.test('an even CS map does not make Over 21.5 rounds look +EV', () => {
    const tips = overUnderTips('cs');
    t.assert(!tips.some(x => x.side === 'over'), JSON.stringify(tips.map(x => [x.side, x.pModel, x.ev])));
  });

  t.test('an even Valorant map does not make Over 21.5 rounds look +EV', () => {
    const tips = overUnderTips('valorant');
    t.assert(!tips.some(x => x.side === 'over'), JSON.stringify(tips.map(x => [x.side, x.pModel, x.ev])));
  });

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
