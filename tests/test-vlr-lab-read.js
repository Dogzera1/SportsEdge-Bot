'use strict';

const assert = require('assert');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const S = require('../lib/vlr-lab-store');
const R = require('../lib/vlr-lab-read');

const NOW = new Date('2026-12-11T12:00:00Z');
const MAPS7 = ['Abyss', 'Bind', 'Corrode', 'Haven', 'Lotus', 'Pearl', 'Sunset'];

function freshDb() {
  const db = new Database(':memory:');
  migrations.find(m => m.id === '139_vlr_lab_tables').up(db);
  return db;
}

function game(map, playedOn, opp, o = {}) {
  return { map, playedOn, oppName: opp, roundsFor: 13, roundsAgainst: 9, atkW: 7, atkL: 5, defW: 6, defL: 4,
    otW: 0, otL: 0, startSide: 'atk', event: 'E', stage: 'S', ...o };
}

function seedStats(db, teamId, games, maps = []) {
  S.upsertTeam(db, { teamId, name: `Team ${teamId}`, statsAt: '2026-12-10T00:00:00Z' });
  S.replaceTeamStats(db, teamId, { maps, comps: [], games }, '2026-12-10T00:00:00Z');
}

// Bo3 veto text: SP = team 1 tag, GX = team 2 tag; t1 bans t1Ban first.
function veto(t1Ban, t2Ban = 'Bind', rest = ['Haven', 'Sunset', 'Pearl', 'Abyss', 'Corrode']) {
  return [
    { teamSlugOrName: 'SP', action: 'ban', map: t1Ban },
    { teamSlugOrName: 'GX', action: 'ban', map: t2Ban },
    { teamSlugOrName: 'sp', action: 'pick', map: rest[0] },
    { teamSlugOrName: 'GX', action: 'pick', map: rest[1] },
    { teamSlugOrName: 'SP', action: 'ban', map: rest[2] },
    { teamSlugOrName: 'GX', action: 'ban', map: rest[3] },
    { teamSlugOrName: null, action: 'remains', map: rest[4] },
  ];
}

function seedMatch(db, id, startAt, v, o = {}) {
  S.upsertMatch(db, {
    matchId: id, team1: { id: 1, tag: 'SP' }, team2: { id: 2, tag: 'GX' }, startAt, bestOf: 3, patch: '11.10',
    status: 'finished', veto: v, winnerId: 1, score: '2-1', fetchedAt: '2026-12-10T00:00:00Z',
    maps: [{ pos: 1, map: 'Haven', pickedBy: '1', t1Rounds: 13, t2Rounds: 9 },
      { pos: 2, map: 'Sunset', pickedBy: '2', t1Rounds: 8, t2Rounds: 13 }],
    players: [], ...o,
  });
}

module.exports = function (t) {
  t.test('teamEconomyRows joins map name, latest finished matches first, limited by match', () => {
    const db = freshDb();
    seedMatch(db, 1, '2026-11-01T00:00:00Z', []);
    seedMatch(db, 2, '2026-11-20T00:00:00Z', []);
    for (const id of [1, 2]) {
      S.upsertEconomy(db, id, [{ mapPos: 1, teamId: 1, pistolW: id, pistolP: 2, convW: 0, convP: 0, ecoW: 0,
        ecoP: 0, halfW: 0, halfP: 0, fullW: 0, fullP: 0 }], 'x');
    }
    const rows = S.teamEconomyRows(db, 1);
    assert.deepStrictEqual(rows.map(r => [r.match_id, r.map]), [[2, 'Haven'], [1, 'Haven']]);
    assert.deepStrictEqual(S.teamEconomyRows(db, 1, 1).map(r => r.match_id), [2]);
  });

  t.test('poolView: games outside the window do not count in n', () => {
    const db = freshDb();
    seedStats(db, 1, [game('Bind', '2026-12-01', 'A'), game('Bind', '2026-11-01', 'B'),
      game('Bind', '2026-08-01', 'C')]);
    seedStats(db, 2, []);
    const v = R.poolView(db, 1, 2, { now: NOW });
    const bind = v.rows.find(r => r.map === 'Bind');
    assert.strictEqual(bind.t1.n, 2);
    assert.strictEqual(R.poolView(db, 1, 2, { now: NOW, windowDays: 30 }).rows[0].t1.n, 1);
    assert.strictEqual(v.window.to, '2026-12-11');
  });

  t.test('poolView: atkPct sums regulation rounds only (OT excluded)', () => {
    const db = freshDb();
    seedStats(db, 1, [game('Bind', '2026-12-01', 'A', { atkW: 8, atkL: 4, otW: 3, otL: 1 }),
      game('Bind', '2026-12-02', 'B', { atkW: 2, atkL: 6, otW: 0, otL: 2 })]);
    seedStats(db, 2, []);
    const bind = R.poolView(db, 1, 2, { now: NOW }).rows.find(r => r.map === 'Bind');
    assert.ok(Math.abs(bind.t1.atkPct - 50) < 1e-9);
  });

  t.test('poolView: map played 3 times is small', () => {
    const db = freshDb();
    seedStats(db, 1, ['2026-12-01', '2026-12-02', '2026-12-03'].map(d => game('Bind', d, 'A')));
    seedStats(db, 2, []);
    const bind = R.poolView(db, 1, 2, { now: NOW }).rows.find(r => r.map === 'Bind');
    assert.strictEqual(bind.t1.small, true);
  });

  t.test('poolView: n=0 for team 2 gives null wr and no NaN anywhere', () => {
    const db = freshDb();
    seedStats(db, 1, [game('Bind', '2026-12-01', 'A')]);
    seedStats(db, 2, []);
    const v = R.poolView(db, 1, 2, { now: NOW });
    const bind = v.rows.find(r => r.map === 'Bind');
    assert.strictEqual(bind.t2.n, 0);
    assert.strictEqual(bind.t2.wr, null);
    const walk = (o) => Object.values(o).forEach(x => {
      if (typeof x === 'number') assert.ok(!Number.isNaN(x));
      else if (x && typeof x === 'object') walk(x);
    });
    walk(v);
  });

  t.test('poolView: pick/ban from vetos resolved by tag case-insensitively', () => {
    const db = freshDb();
    seedStats(db, 1, [game('Lotus', '2026-12-01', 'A'), game('Haven', '2026-12-01', 'A')]);
    seedStats(db, 2, []);
    seedMatch(db, 1, '2026-12-01T00:00:00Z', veto('Lotus'));
    seedMatch(db, 2, '2026-12-02T00:00:00Z', veto('Abyss', 'Bind', ['Lotus', 'Sunset', 'Pearl', 'Haven',
      'Corrode']));
    const v = R.poolView(db, 1, 2, { now: NOW });
    const lotus = v.rows.find(r => r.map === 'Lotus');
    assert.strictEqual(lotus.t1.banPct, 50);
    assert.strictEqual(lotus.t1.pickPct, 50);
    assert.strictEqual(v.currentPatch, '11.10');
    assert.deepStrictEqual(v.rows.map(r => r.map).sort(), MAPS7);
  });

  t.test('poolView: games before the current patch start are counted in oldPatchShare', () => {
    const db = freshDb();
    seedStats(db, 1, [game('Bind', '2026-12-05', 'A'), game('Bind', '2026-11-01', 'B')]);
    seedStats(db, 2, []);
    seedMatch(db, 1, '2026-10-20T00:00:00Z', [], { patch: '11.9' });
    seedMatch(db, 2, '2026-11-20T00:00:00Z', [], { patch: '11.10' });
    const bind = R.poolView(db, 1, 2, { now: NOW }).rows.find(r => r.map === 'Bind');
    assert.strictEqual(bind.t1.oldPatchShare, 0.5);
  });

  t.test('vetoPrediction Bo3: team banning Lotus in 4/5 vetos bans Lotus first at 80%', () => {
    const db = freshDb();
    seedStats(db, 1, []);
    seedStats(db, 2, []);
    // Second ban of team 1 rotates so only Lotus reaches 80%.
    const rests = [['Haven', 'Sunset', 'Pearl', 'Abyss', 'Corrode'], ['Pearl', 'Sunset', 'Abyss', 'Haven', 'Corrode'],
      ['Pearl', 'Sunset', 'Corrode', 'Abyss', 'Haven'], ['Pearl', 'Abyss', 'Haven', 'Sunset', 'Corrode'],
      ['Haven', 'Sunset', 'Pearl', 'Abyss', 'Lotus']];
    ['Lotus', 'Lotus', 'Lotus', 'Lotus', 'Corrode'].forEach((m, i) => {
      seedMatch(db, i + 1, `2026-12-0${i + 1}T00:00:00Z`, veto(m, 'Bind', rests[i]));
    });
    const steps = R.vetoPrediction(db, 1, 2, 3);
    assert.strictEqual(steps.length, 7);
    assert.deepStrictEqual(steps[0], { team: 1, action: 'ban', map: 'Lotus', pct: 80, permanent: true });
    assert.deepStrictEqual(steps.map(s => s.action),
      ['ban', 'ban', 'pick', 'pick', 'ban', 'ban', 'remains']);
    assert.strictEqual(new Set(steps.map(s => s.map)).size, 7);
  });

  t.test('vetoPrediction Bo1: 7 steps, no pick', () => {
    const db = freshDb();
    seedStats(db, 1, []);
    seedStats(db, 2, []);
    seedMatch(db, 1, '2026-12-01T00:00:00Z', veto('Lotus'));
    const steps = R.vetoPrediction(db, 1, 2, 1);
    assert.strictEqual(steps.length, 7);
    assert.ok(steps.every(s => s.action !== 'pick'));
    assert.strictEqual(steps[6].action, 'remains');
  });

  t.test('mapProbabilities: (a) is the series-to-map conversion', () => {
    assert.strictEqual(R.mapProbabilities({ pSeries: 0.6, bestOf: 1, pool: { rows: [] } }).a, 0.6);
    const a = R.mapProbabilities({ pSeries: 0.6, bestOf: 3, pool: { rows: [] } }).a;
    assert.ok(a < 0.6 && a > 0.5);
  });

  t.test('mapProbabilities: (b) equals (a) at n=0 and moves toward the map edge at n=40', () => {
    const side = (n, wr, rdAvg) => ({ n, wr, rdAvg });
    const pool = {
      overall: { t1: side(80, 0.5, 0), t2: side(80, 0.5, 0) },
      rows: [
        { map: 'Bind', t1: side(0, null, null), t2: side(10, 0.5, 0) },
        { map: 'Haven', t1: side(40, 0.7, 3), t2: side(40, 0.5, 0) },
      ],
    };
    const r = R.mapProbabilities({ pSeries: 0.6, bestOf: 3, pool });
    assert.strictEqual(r.b.Bind.p, r.a);
    assert.strictEqual(r.b.Bind.weight, 0);
    assert.ok(r.b.Haven.p > r.a);
    assert.ok(Math.abs(r.b.Haven.weight - 0.8) < 1e-9);
    assert.strictEqual(r.label, 'experimental · não validado');
  });

  t.test('roundLines(0.5) has zero handicap mean', () => {
    const l = R.roundLines(0.5);
    assert.strictEqual(l.handicap.mu, 0);
    assert.ok(l.total.mu > 0 && l.total.sigma > 0 && l.handicap.sigma > 0);
  });
t.test('mapStrength: an upcoming match with a veto gives the map order and each team\'s record on those maps', () => {
    const db = freshDb();
    seedStats(db, 1, [game('Haven', '2026-12-01', 'A'), game('Haven', '2026-11-25', 'B'),
      game('Bind', '2026-11-20', 'C', { roundsFor: 5, roundsAgainst: 13 })]);
    seedStats(db, 2, [game('Haven', '2026-12-02', 'D', { roundsFor: 4, roundsAgainst: 13 })]);
    seedMatch(db, 9, '2026-12-11T18:00:00Z', veto('Lotus'), { status: 'upcoming', maps: [] });
    // the scanner passes the series' names in the opposite order
    const s = R.mapStrength(db, 'Team 2', 'Team 1', '2026-12-11T19:00:00Z', { now: NOW });
    assert.deepStrictEqual(s.maps, ['Haven', 'Sunset', 'Corrode']);
    assert.deepStrictEqual(s.t2.byMap.Haven, { wins: 2, played: 2 });
    assert.deepStrictEqual(s.t1.byMap.Haven, { wins: 0, played: 1 });
    assert.deepStrictEqual(s.t2.overall, { wins: 2, played: 3 });
  });

  t.test('mapStrength: no veto yet → null', () => {
    const db = freshDb();
    seedStats(db, 1, []);
    seedStats(db, 2, []);
    seedMatch(db, 9, '2026-12-11T18:00:00Z', [], { status: 'upcoming', maps: [] });
    assert.strictEqual(R.mapStrength(db, 'Team 1', 'Team 2', '2026-12-11T18:00:00Z', { now: NOW }), null);
  });
};
