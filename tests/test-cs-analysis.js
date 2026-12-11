'use strict';

// lib/cs-analysis: week match list + per-match map-pool view over the hltv_* tables.
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { listWeekMatches, matchView } = require('../lib/cs-analysis');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const W = ['2026-09-10', '2026-12-10'];

function seed({ collectedAt = iso(NOW), veto = [], startAt = iso(NOW + DAY) } = {}) {
  const db = new Database(':memory:');
  for (const id of ['136_hltv_cs_tables', '137_hltv_map_results']) {
    migrations.find(m => m.id === id).up(db);
  }
  db.prepare(`INSERT INTO hltv_teams (team_id, name, slug) VALUES (1, 'Vitality', 'vitality'), (2, '1win', '1win')`).run();
  db.prepare(`INSERT INTO hltv_matches (match_id, slug, team1_id, team2_id, event, start_at, best_of, is_lan,
    veto_sim_json, veto_json, maps_json, collected_at) VALUES (10, 'v-vs-1w', 1, 2, 'Major', ?, 3, 1, ?, ?, ?, ?)`)
    .run(startAt, JSON.stringify([{ step: 1, text: '1win removes Nuke', pct: 84 }]), JSON.stringify(veto),
      JSON.stringify([]), collectedAt);
  return db;
}

function teamMap(db, teamId, map, played, extra = {}) {
  db.prepare(`INSERT INTO hltv_team_map_stats (team_id, map, window_start, window_end, played, wins, losses,
    pick_pct, ban_pct, ct_round_pct, t_round_pct, pistols, pistols_won, collected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(teamId, map, W[0], W[1], played, extra.wins ?? 0, played - (extra.wins ?? 0), extra.pick ?? 10, 0, 50, 50,
      10, 5, iso(NOW));
}

module.exports = function (t) {
  t.test('matchView: map only in team1 pool → t2 null', () => {
    const db = seed();
    teamMap(db, 1, 'Dust2', 15);
    teamMap(db, 2, 'Mirage', 9);
    const v = matchView(db, 10, { now: NOW });
    const d2 = v.pool.find(p => p.map === 'Dust2');
    t.assert(v.pool.length === 2 && d2.t1 && d2.t2 === null, JSON.stringify(v.pool));
  });

  t.test('matchView: carries the HLTV slug so the screen can open the match page', () => {
    t.assert(matchView(seed(), 10, { now: NOW }).match.slug === 'v-vs-1w', 'slug');
  });

  t.test('matchView: team without HLTV rows → t2 null everywhere, no error', () => {
    const db = seed();
    teamMap(db, 1, 'Dust2', 15);
    teamMap(db, 1, 'Nuke', 6);
    const v = matchView(db, 10, { now: NOW });
    t.assert(v.pool.length === 2 && v.pool.every(p => p.t2 === null), JSON.stringify(v.pool));
  });

  t.test('matchView: played 4 is small sample, played 5 is not', () => {
    const db = seed();
    teamMap(db, 1, 'Dust2', 4);
    teamMap(db, 2, 'Dust2', 5);
    const d2 = matchView(db, 10, { now: NOW }).pool[0];
    t.assert(d2.t1.small_sample === true && d2.t2.small_sample === false, JSON.stringify(d2));
  });

  t.test('matchView: pistol % from pistols won / played', () => {
    const db = seed();
    teamMap(db, 1, 'Dust2', 15);
    t.assert(matchView(db, 10, { now: NOW }).pool[0].t1.pistolPct === 50, 'pistolPct');
  });

  t.test('matchView: collected 8 days ago is stale, 6 days ago is not', () => {
    t.assert(matchView(seed({ collectedAt: iso(NOW - 8 * DAY) }), 10, { now: NOW }).stale === true, '8d');
    t.assert(matchView(seed({ collectedAt: iso(NOW - 6 * DAY) }), 10, { now: NOW }).stale === false, '6d');
  });

  t.test('matchView: real veto hides the simulation', () => {
    const v = matchView(seed({ veto: ['1win removed Nuke'] }), 10, { now: NOW });
    t.assert(v.vetoSim === null && v.veto.length === 1, JSON.stringify(v));
    t.assert(matchView(seed(), 10, { now: NOW }).vetoSim.length === 1, 'sim before veto');
  });

  t.test('matchView: unknown match → null', () => {
    t.assert(matchView(seed(), 999, { now: NOW }) === null, 'expected null');
  });

  t.test('listWeekMatches: match 8 days ahead is left out', () => {
    const db = seed();
    db.prepare(`INSERT INTO hltv_matches (match_id, team1_id, team2_id, start_at, collected_at)
      VALUES (11, 1, 2, ?, ?)`).run(iso(NOW + 8 * DAY), iso(NOW));
    const ms = listWeekMatches(db, { now: NOW });
    t.assert(ms.length === 1 && ms[0].matchId === 10 && ms[0].team1 === 'Vitality', JSON.stringify(ms));
  });
};
