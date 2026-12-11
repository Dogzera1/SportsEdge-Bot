'use strict';

const assert = require('assert');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const S = require('../lib/vlr-lab-store');

function freshDb() {
  const db = new Database(':memory:');
  migrations.find(m => m.id === '139_vlr_lab_tables').up(db);
  return db;
}

function game(playedOn, opp) {
  return { map: 'Bind', playedOn, oppName: opp, roundsFor: 13, roundsAgainst: 9, atkW: 7, atkL: 5, defW: 6,
    defL: 4, otW: 0, otL: 0, startSide: 'atk', event: 'Masters', stage: 'Group' };
}

function match(id, startAt) {
  return {
    matchId: id, slug: `m${id}`, team1: { id: 1, tag: 'FNC' }, team2: { id: 2, tag: 'G2' }, event: 'Masters',
    stage: 'Group', startAt, bestOf: 3, patch: '9.10', status: 'finished', winnerId: 1, score: '2-1',
    fetchedAt: '2026-12-01T00:00:00Z',
    maps: [{ pos: 1, map: 'Bind', pickedBy: 'FNC', t1Rounds: 13, t2Rounds: 9, t1AtkRw: 7, t1DefRw: 6,
      t2AtkRw: 5, t2DefRw: 4, t1StartSide: 'atk' }],
    players: [{ mapPos: 0, playerId: 10, playerName: 'Boaster', teamId: 1, agent: 'Omen', rating: 1.1, acs: 200,
      k: 15, d: 12, a: 4, kast: 70, adr: 140, hsPct: 25, fk: 2, fd: 1 }],
  };
}

module.exports = function (t) {
  t.test('139 creates the vlr_* tables', () => {
    const db = freshDb();
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    for (const n of ['vlr_teams', 'vlr_team_map_stats', 'vlr_team_map_comps', 'vlr_team_map_games', 'vlr_matches',
      'vlr_match_maps', 'vlr_match_players', 'vlr_match_economy']) assert.ok(names.includes(n), n);
  });

  t.test('replaceTeamStats replaces, never accumulates', () => {
    const db = freshDb();
    S.upsertTeam(db, { teamId: 1, name: 'Fnatic', slug: 'fnatic' });
    const stats = (games) => ({ maps: [], comps: [], games });
    S.replaceTeamStats(db, 1, stats([game('2026-11-01', 'G2'), game('2026-11-02', 'NRG')]), 'a');
    assert.strictEqual(S.teamMapGames(db, 1, '2026-01-01').length, 2);
    S.replaceTeamStats(db, 1, stats([game('2026-11-03', 'LOUD')]), 'b');
    assert.strictEqual(S.teamMapGames(db, 1, '2026-01-01').length, 1);
  });

  t.test('upsertMatch twice keeps one row per map and player', () => {
    const db = freshDb();
    S.upsertMatch(db, match(5, '2026-11-01T10:00:00Z'));
    S.upsertMatch(db, match(5, '2026-11-01T10:00:00Z'));
    const m = S.getMatch(db, 5);
    assert.strictEqual(m.maps.length, 1);
    assert.strictEqual(m.players.length, 1);
    assert.strictEqual(m.team1_tag, 'FNC');
  });

  t.test('upsertEconomy stores conv columns', () => {
    const db = freshDb();
    S.upsertMatch(db, match(5, '2026-11-01T10:00:00Z'));
    S.upsertEconomy(db, 5, [{ mapPos: 0, teamId: 1, pistolW: 1, pistolP: 2, convW: 3, convP: 4, ecoW: 0, ecoP: 1,
      halfW: 1, halfP: 2, fullW: 5, fullP: 6 }], 'at');
    const e = S.getMatch(db, 5).economy;
    assert.strictEqual(e.length, 1);
    assert.strictEqual(e[0].conv_w, 3);
  });

  t.test('teamFinishedMatches orders by start_at desc and caps at limit', () => {
    const db = freshDb();
    for (let i = 1; i <= 17; i++) S.upsertMatch(db, match(i, `2026-11-${String(i).padStart(2, '0')}T10:00:00Z`));
    const rows = S.teamFinishedMatches(db, 1);
    assert.strictEqual(rows.length, 15);
    assert.strictEqual(rows[0].match_id, 17);
  });
};
