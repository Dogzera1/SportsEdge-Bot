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
};
