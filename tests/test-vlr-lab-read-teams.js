'use strict';

const assert = require('assert');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const S = require('../lib/vlr-lab-store');
const V = require('../lib/vlr-lab-read-teams');

const NOW = new Date('2026-12-11T12:00:00Z');

function freshDb() {
  const db = new Database(':memory:');
  migrations.find(m => m.id === '139_vlr_lab_tables').up(db);
  return db;
}

function day(n) {
  return new Date(NOW.getTime() - n * 86400e3).toISOString();
}

// Team 1 is always the team under test; opponent is team 2.
function seedMatch(db, id, daysAgo, o = {}) {
  S.upsertMatch(db, {
    matchId: id, team1: { id: 1 }, team2: { id: 2 }, startAt: day(daysAgo), status: 'finished', patch: '11.09',
    winnerId: 1, score: '2-0', event: 'Ev', maps: [{ pos: 1, map: 'Bind', t1Rounds: 13, t2Rounds: 9 }],
    players: [], fetchedAt: day(0), ...o,
  });
}

function agentRows(agents) {
  return agents.map((agent, i) => ({ mapPos: 1, playerId: 100 + i, playerName: `p${i}`, teamId: 1, agent, rating: 1 }));
}

module.exports = function (t) {
  t.test('agentsView flags a recent agent swap against the top comp', () => {
    const db = freshDb();
    S.upsertTeam(db, { teamId: 1, name: 'Alpha' });
    S.replaceTeamStats(db, 1, { maps: [], games: [], comps: [
      { map: 'Bind', agents: ['Viper', 'Jett', 'Sova', 'Omen', 'Sage'], times: 6 },
      { map: 'Bind', agents: ['Viper', 'Jett', 'Sova', 'Omen', 'Cypher'], times: 2 },
    ] }, day(0));
    seedMatch(db, 1, 5, { players: agentRows(['Harbor', 'Jett', 'Sova', 'Omen', 'Sage']) });
    seedMatch(db, 2, 4, { players: agentRows(['Harbor', 'Jett', 'Sova', 'Omen', 'Sage']) });
    seedMatch(db, 3, 3, { players: agentRows(['Viper', 'Jett', 'Sova', 'Omen', 'Sage']) });
    const r = V.agentsView(db, 1);
    assert.strictEqual(r.Bind.topComp.times, 6);
    assert.deepStrictEqual(r.Bind.changes, [{ in: 'harbor', out: 'viper', inLast3: 2 }]);
  });

  t.test('agentsView reports no change when the last 3 match the top comp', () => {
    const db = freshDb();
    S.upsertTeam(db, { teamId: 1, name: 'Alpha' });
    S.replaceTeamStats(db, 1, { maps: [], games: [], comps: [
      { map: 'Bind', agents: ['Viper', 'Jett'], times: 3 }] }, day(0));
    seedMatch(db, 1, 3, { players: agentRows(['Viper', 'Jett']) });
    assert.deepStrictEqual(V.agentsView(db, 1).Bind.changes, []);
  });

  t.test('playersView alerts a non-roster regular and a roster player with no recent games', () => {
    const db = freshDb();
    S.upsertTeam(db, { teamId: 1, name: 'Alpha', roster: { players: [
      { playerId: 100, alias: 'a' }, { playerId: 101, alias: 'b' }, { playerId: 102, alias: 'bench' }] } });
    for (const [id, d] of [[1, 5], [2, 4], [3, 3]]) {
      seedMatch(db, id, d, { players: [
        { mapPos: 0, playerId: 100, playerName: 'a', teamId: 1, rating: 1.2, acs: 200, kast: 70, adr: 140,
          hsPct: 25, fk: 10, fd: 4 },
        { mapPos: 0, playerId: 101, playerName: 'b', teamId: 1, rating: 1.0, acs: 180, kast: 72, adr: 130,
          hsPct: 20, fk: 3, fd: 5 },
        { mapPos: 0, playerId: 200, playerName: 'sub', teamId: 1, rating: 0.9, acs: 150, kast: 60, adr: 100,
          hsPct: 15, fk: 1, fd: 1 },
        { mapPos: 1, playerId: 100, playerName: 'a', teamId: 1, agent: 'Jett' }] });
    }
    const r = V.playersView(db, 1);
    assert.deepStrictEqual(r.rosterAlert.sort((x, y) => x.playerId - y.playerId), [
      { playerId: 102, name: 'bench', kind: 'roster_no_recent' },
      { playerId: 200, name: 'sub', kind: 'not_in_roster' }]);
    const a = r.players.find(p => p.playerId === 100);
    assert.strictEqual(a.n, 3);
    assert.strictEqual(a.rating, 1.2);
    assert.strictEqual(a.fkfd, 6);
    assert.deepStrictEqual(a.agents, [{ agent: 'Jett', n: 3 }]);
  });

  t.test('economyView does not divide by zero when no pistols were recorded', () => {
    const db = freshDb();
    seedMatch(db, 1, 2);
    S.upsertEconomy(db, 1, [{ mapPos: 1, teamId: 1, pistolW: 0, pistolP: 0, convW: 0, convP: 0, ecoW: 1, ecoP: 4,
      halfW: 2, halfP: 4, fullW: 8, fullP: 10 }], day(0));
    const r = V.economyView(db, 1);
    assert.strictEqual(r.all.pistolPct, null);
    assert.strictEqual(r.all.convPct, null);
    assert.strictEqual(r.all.ecoPct, 25);
    assert.strictEqual(r.byMap.Bind.fullPct, 80);
    assert.strictEqual(r.all.n, 1);
  });

  t.test('economyView computes pistol conversion from conv_w/conv_p', () => {
    const db = freshDb();
    seedMatch(db, 1, 2);
    S.upsertEconomy(db, 1, [{ mapPos: 1, teamId: 1, pistolW: 1, pistolP: 2, convW: 1, convP: 2, ecoW: 0, ecoP: 0,
      halfW: 0, halfP: 0, fullW: 0, fullP: 0 }], day(0));
    const r = V.economyView(db, 1);
    assert.strictEqual(r.all.pistolPct, 50);
    assert.strictEqual(r.all.convPct, 0.5);
  });

  t.test('formView keeps the last 10 of 12 series and a signed average margin', () => {
    const db = freshDb();
    S.upsertTeam(db, { teamId: 2, name: 'Bravo' });
    for (let i = 1; i <= 12; i++) {
      // Oldest two are won big; the newest 10 lose 9-13 on one map, so the margin must be -4.
      const recent = i > 2;
      seedMatch(db, i, 30 - i, {
        winnerId: recent ? 2 : 1, score: recent ? '0-1' : '1-0',
        maps: [{ pos: 1, map: 'Bind', t1Rounds: recent ? 9 : 13, t2Rounds: recent ? 13 : 0 }],
      });
    }
    const r = V.formView(db, 1);
    assert.strictEqual(r.series.length, 10);
    assert.deepStrictEqual(r.wl, { w: 0, l: 10 });
    assert.strictEqual(r.avgMargin, -4);
    assert.strictEqual(r.series[0].opp, 'Bravo');
    assert.strictEqual(r.series[0].score, '0-1');
  });

  t.test('formView flips the score when the team is team2', () => {
    const db = freshDb();
    seedMatch(db, 1, 2, { team1: { id: 2 }, team2: { id: 1 }, winnerId: 1, score: '1-2',
      maps: [{ pos: 1, map: 'Bind', t1Rounds: 10, t2Rounds: 13 }] });
    const r = V.formView(db, 1);
    assert.strictEqual(r.series[0].won, true);
    assert.strictEqual(r.series[0].score, '2-1');
    assert.strictEqual(r.avgMargin, 3);
  });

  t.test('h2hView parses the stored list and tolerates a missing one', () => {
    const rows = [{ date: '2026-11-01', winner: 'Alpha', score: '2-1', event: 'Ev' }];
    assert.deepStrictEqual(V.h2hView({ h2h_json: JSON.stringify(rows) }), rows);
    assert.deepStrictEqual(V.h2hView({ h2h_json: null }), []);
  });

  t.test('mapHistoryView lists one map inside the window and flags old-patch rows', () => {
    const db = freshDb();
    S.upsertTeam(db, { teamId: 1, name: 'Alpha' });
    const g = (map, playedOn, o = {}) => ({ map, playedOn, oppName: 'Z', roundsFor: 13, roundsAgainst: 11, atkW: 7,
      atkL: 5, defW: 6, defL: 6, otW: 0, otL: 0, startSide: 'atk', event: 'E', stage: 'S', ...o });
    S.replaceTeamStats(db, 1, { maps: [], comps: [], games: [
      g('Bind', '2026-12-05'), g('Bind', '2026-10-01'), g('Bind', '2026-06-01'), g('Haven', '2026-12-05'),
    ] }, day(0));
    seedMatch(db, 1, 8, { patch: '11.09' });
    seedMatch(db, 2, 70, { patch: '11.08' });
    const r = V.mapHistoryView(db, 1, 'Bind', { windowDays: 90, now: NOW });
    assert.deepStrictEqual(r.map(x => x.playedOn), ['2026-12-05', '2026-10-01']);
    assert.strictEqual(r[0].score, '13-11');
    assert.strictEqual(r[0].atk, '7-5');
    assert.strictEqual(r[0].ot, null);
    assert.strictEqual(r[0].oldPatch, false);
    assert.strictEqual(r[1].oldPatch, true);
  });
};
