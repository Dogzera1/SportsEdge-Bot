'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const P = require('../lib/vlr-lab-parse');

const fx = name => fs.readFileSync(path.join(__dirname, 'fixtures', 'vlr-lab', name), 'utf8');
const VETO = 'SP ban Lotus; GODX ban Bind; SP pick Haven; GODX pick Summit; SP ban Corrode; GODX ban Abyss; '
  + 'Sunset remains';

module.exports = function (t) {
  t.test('parseVeto Bo3 text → 7 steps with picks and decider', () => {
    const v = P.parseVeto(VETO);
    assert.strictEqual(v.length, 7);
    assert.deepStrictEqual(v[2], { teamSlugOrName: 'SP', action: 'pick', map: 'Haven' });
    assert.strictEqual(v[6].action, 'remains');
    assert.strictEqual(v[6].map, 'Sunset');
  });

  t.test('parseVeto Bo1 (6 bans + remains) → 7 steps, 0 picks', () => {
    const v = P.parseVeto('A ban Lotus; B ban Bind; A ban Haven; B ban Summit; A ban Corrode; B ban Abyss; '
      + 'Sunset remains');
    assert.strictEqual(v.length, 7);
    assert.strictEqual(v.filter(s => s.action === 'pick').length, 0);
  });

  t.test('parseMatchPage finished → header, maps with sides, per-map and total players', () => {
    const m = P.parseMatchPage(fx('match-finished.html'));
    assert.strictEqual(m.status, 'finished');
    assert.strictEqual(m.slug, 'godx-vs-sharper-esports-lr3');
    assert.strictEqual(m.bestOf, 3);
    assert.strictEqual(m.patch, '13.11');
    assert.deepStrictEqual(m.team1, { id: 24631, name: 'GODX', slug: 'godx', tag: 'GODX' });
    assert.deepStrictEqual(m.team2, { id: 623, name: 'Sharper Esports', slug: 'sharper-esports', tag: 'SP' });
    assert.strictEqual(m.event, 'VCT 2027: Pacific Kickoff - SEA Qualifier Playoffs');
    assert.strictEqual(m.stage, 'Main Event: Lower Round 3');
    assert.strictEqual(m.startAt, '2026-12-11T10:40:00.000Z');
    assert.strictEqual(m.score, '1-2');
    assert.strictEqual(m.winnerId, 623);
    assert.strictEqual(m.veto.length, 7);
    assert.strictEqual(m.maps.length, 3);
    assert.deepStrictEqual(m.maps[0], { pos: 1, map: 'Haven', pickedBy: '623', t1Rounds: 2, t2Rounds: 13,
      t1AtkRw: 2, t1DefRw: 0, t2AtkRw: 3, t2DefRw: 10, t1StartSide: 'atk' });
    assert.strictEqual(m.maps[1].pickedBy, '24631');
    assert.strictEqual(m.maps[1].t1StartSide, 'def');
    assert.strictEqual(m.maps[2].map, 'Sunset');
    assert.strictEqual(m.maps[2].pickedBy, null);
    assert.deepStrictEqual([...new Set(m.players.map(p => p.mapPos))].sort(), [0, 1, 2, 3]);
    assert.strictEqual(new Set(m.players.map(p => p.playerId)).size, 10);
    assert.strictEqual(m.players.filter(p => p.mapPos === 0).length, 10);
  });

  t.test('parseMatchPage finished → player row reads the both-sides value and the team from table order', () => {
    const m = P.parseMatchPage(fx('match-finished.html'));
    const krx = m.players.find(p => p.mapPos === 1 && p.playerId === 15891);
    assert.deepStrictEqual(krx, { mapPos: 1, playerId: 15891, playerName: 'KRX', teamId: 24631, agent: 'Cypher',
      rating: 0.69, acs: 153, k: 8, d: 13, a: 1, kast: 60, adr: 113, hsPct: 29, fk: 0, fd: 1 });
    assert.strictEqual(m.players.find(p => p.mapPos === 0 && p.playerId === 15891).agent, 'Cypher,Killjoy');
    assert.strictEqual(m.players.find(p => p.mapPos === 0 && p.playerId === 204).teamId, 623);
  });

  t.test('parseMatchPage finished → h2h and past matches', () => {
    const m = P.parseMatchPage(fx('match-finished.html'));
    assert.deepStrictEqual(m.h2h, [{ date: '2026-11-10', winner: 'Sharper Esports', score: '0-2',
      event: 'PL 2027: Thailand' }]);
    assert.deepStrictEqual(m.past.t1, [{ matchId: 798093, date: '2026-12-10', opp: 'Jade Lions', score: '2-1' }]);
    assert.strictEqual(m.past.t2[0].opp, 'M&M');
  });

  t.test('parseMatchPage output is accepted by upsertMatch as-is (Task 1 contract)', () => {
    const Database = require('better-sqlite3');
    const { migrations } = require('../migrations');
    const S = require('../lib/vlr-lab-store');
    const db = new Database(':memory:');
    migrations.find(x => x.id === '139_vlr_lab_tables').up(db);
    S.upsertMatch(db, { ...P.parseMatchPage(fx('match-finished.html')), matchId: 798095, fetchedAt: 'now' });
    const g = S.getMatch(db, 798095);
    assert.deepStrictEqual([g.score, g.winner_id, g.team2_tag, g.maps[0].picked_by], ['1-2', 623, 'SP', '623']);
  });

  t.test('parseMatchPage upcoming → no maps, no veto, past present, EDT start converted', () => {
    const m = P.parseMatchPage(fx('match-upcoming.html'));
    assert.strictEqual(m.status, 'upcoming');
    assert.deepStrictEqual(m.maps, []);
    assert.deepStrictEqual(m.players, []);
    assert.deepStrictEqual(m.veto, []);
    assert.ok(m.past.t1.length > 0);
    assert.strictEqual(m.score, null);
    assert.strictEqual(m.winnerId, null);
    assert.strictEqual(m.patch, null);
    assert.strictEqual(m.startAt, '2026-07-11T17:00:00.000Z');
    assert.strictEqual(m.team1.tag, 'FNC');
  });

  t.test('parseMatchPage TBD opponent → team2 null', () => {
    const m = P.parseMatchPage(fx('match-tbd.html'));
    assert.strictEqual(m.team2, null);
    assert.strictEqual(m.team1.id, 17167);
    assert.strictEqual(m.bestOf, 5);
  });

  t.test('parseMatchPage empty html → null/empty fields, no throw', () => {
    const m = P.parseMatchPage('<html></html>');
    assert.strictEqual(m.team1, null);
    assert.strictEqual(m.team2, null);
    assert.strictEqual(m.status, null);
    assert.strictEqual(m.startAt, null);
    assert.deepStrictEqual(m.maps, []);
    assert.deepStrictEqual(m.players, []);
    assert.deepStrictEqual(m.veto, []);
    assert.deepStrictEqual(m.h2h, []);
    assert.deepStrictEqual(m.past, { t1: [], t2: [] });
  });

  t.test('parseEconomy → per-map team rows; dash cells count as 0/0', () => {
    const rows = P.parseEconomy(fx('economy.html'));
    assert.strictEqual(rows.length, 2);
    const sp = rows.find(r => r.teamName === 'SP');
    assert.deepStrictEqual(sp, { mapPos: 1, teamName: 'SP', teamIdx: 2, pistolW: 2, pistolP: 2, convW: 2, convP: 2,
      ecoW: 0, ecoP: 0, halfW: 0, halfP: 0, fullW: 8, fullP: 9 });
    const godx = rows.find(r => r.teamName === 'GODX');
    assert.strictEqual(godx.teamIdx, 1);
    assert.deepStrictEqual([godx.convW, godx.convP], [0, 0]);
    assert.deepStrictEqual([godx.ecoW, godx.ecoP, godx.halfW, godx.halfP, godx.fullW, godx.fullP], [0, 1, 0, 3, 1, 5]);
  });

  t.test('parseUpcomingList → only numeric match ids, TBD team null', () => {
    const list = P.parseUpcomingList(fx('matches-list.html'));
    assert.strictEqual(list.length, 2);
    assert.deepStrictEqual(list[0], { matchId: 799364, slug: 'fnatic-vs-g2-esports-red-bull-home-ground-2026-d2',
      team1: 'FNATIC', team2: 'G2 Esports', startAt: null, event: 'Red Bull Home Ground 2026' });
    assert.strictEqual(list[1].team2, null);
  });

  t.test('parseTeamStats → map aggregate row', () => {
    const { maps } = P.parseTeamStats(fx('team-stats.html'));
    assert.strictEqual(maps.length, 2);
    assert.deepStrictEqual(maps[0], { map: 'Bind', played: 88, wins: 63, losses: 25, atkFirst: 56, defFirst: 32,
      atkRw: 586, atkRl: 396, defRw: 473, defRl: 413 });
    assert.strictEqual(maps[1].map, 'Ascent');
  });

  t.test('parseTeamStats → comps with 5 lowercase agents and numeric times', () => {
    const { comps } = P.parseTeamStats(fx('team-stats.html'));
    assert.strictEqual(comps.length, 3);
    for (const c of comps) {
      assert.strictEqual(c.agents.length, 5);
      assert.strictEqual(typeof c.times, 'number');
    }
    assert.deepStrictEqual(comps[1], { map: 'Bind', agents: ['brimstone', 'neon', 'skye', 'viper', 'kay-o'],
      times: 4 });
    assert.strictEqual(comps[2].map, 'Ascent');
  });

  t.test('parseTeamStats → game row without OT, atk first', () => {
    const g = P.parseTeamStats(fx('team-stats.html')).games[0];
    assert.deepStrictEqual(g, { map: 'Bind', playedOn: '2026-12-10', oppName: 'YFP', roundsFor: 13, roundsAgainst: 9,
      atkW: 5, atkL: 7, defW: 8, defL: 2, otW: 0, otL: 0, startSide: 'atk', event: 'Main Event', stage: 'Day 1' });
  });

  t.test('parseTeamStats → OT row: halves + OT add up to the score, date zero-padded', () => {
    const g = P.parseTeamStats(fx('team-stats.html')).games[1];
    assert.strictEqual(g.playedOn, '2026-04-01');
    assert.deepStrictEqual([g.roundsFor, g.roundsAgainst, g.otW, g.otL], [15, 17, 3, 5]);
    assert.strictEqual(g.atkW + g.defW + g.otW, 15);
    assert.strictEqual(g.atkL + g.defL + g.otL, 17);
  });

  t.test('parseTeamStats → def listed first means startSide def', () => {
    const g = P.parseTeamStats(fx('team-stats.html')).games[2];
    assert.deepStrictEqual([g.map, g.startSide, g.defW, g.defL, g.atkW, g.atkL], ['Ascent', 'def', 5, 7, 7, 5]);
  });

  t.test('parseTeamStats → row without halves (forfeit-like) is dropped', () => {
    const { games } = P.parseTeamStats(fx('team-stats.html'));
    assert.strictEqual(games.length, 3);
    assert.ok(!games.some(g => g.oppName === 'Forfeit Team'));
  });

  t.test('parseTeamStats → row without opponent name is dropped', () => {
    const html = fx('team-stats.html').replace('class="game-vs"', 'class="game-vs-missing"');
    assert.strictEqual(P.parseTeamStats(html).games.length, 2);
  });

  t.test('parseTeamStats output is accepted by replaceTeamStats (Task 1 contract)', () => {
    const Database = require('better-sqlite3');
    const { migrations } = require('../migrations');
    const S = require('../lib/vlr-lab-store');
    const db = new Database(':memory:');
    migrations.find(x => x.id === '139_vlr_lab_tables').up(db);
    S.replaceTeamStats(db, 2593, P.parseTeamStats(fx('team-stats.html')), 'now');
    const count = tbl => db.prepare(`SELECT COUNT(*) n FROM ${tbl} WHERE team_id = 2593`).get().n;
    assert.deepStrictEqual([count('vlr_team_map_stats'), count('vlr_team_map_comps'), count('vlr_team_map_games')],
      [2, 3, 3]);
  });

  t.test('parseTeamStats empty html → empty arrays', () => {
    assert.deepStrictEqual(P.parseTeamStats('<html></html>'), { maps: [], comps: [], games: [] });
  });

  t.test('parseRoster → 5 players and staff kept apart', () => {
    const r = P.parseRoster(fx('team.html'));
    assert.strictEqual(r.players.length, 5);
    assert.deepStrictEqual(r.players[0], { playerId: 3885, alias: 'valyn', name: 'Jacob Batio' });
    assert.strictEqual(r.players[4].name, null);
    assert.deepStrictEqual(r.staff, [{ alias: 'CoJo', role: 'manager' }, { alias: 'ANGE1', role: 'head coach' }]);
  });

  t.test('decode handles hex entities (&#x27;)', () => {
    assert.strictEqual(P.parseRoster(fx('team.html')).players[1].name, "Martin Pátek O'Neil");
  });

  t.test('parseRoster empty html → empty lists', () => {
    assert.deepStrictEqual(P.parseRoster('<html></html>'), { players: [], staff: [] });
  });
};
