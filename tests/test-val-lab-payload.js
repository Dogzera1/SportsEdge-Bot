'use strict';

// Valorant Lab payload assembly over an in-memory DB with a fake fetcher (no VLR, no Pinnacle network).
const assert = require('assert');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const S = require('../lib/vlr-lab-store');
const { buildValMatchPayload, buildValWeek } = require('../lib/val-lab-payload');

const NOW = new Date('2026-12-11T12:00:00Z');
const FRESH = '2026-12-11T11:00:00Z';

function freshDb() {
  const db = new Database(':memory:');
  migrations.find(m => m.id === '139_vlr_lab_tables').up(db);
  return db;
}

function fakeFetcher(pending = ['stats'], week = [], failed = []) {
  const calls = [];
  return {
    calls,
    ensureMatch: (id, opts) => { calls.push([id, opts]); return Promise.resolve(); },
    pending: () => pending,
    failed: () => failed,
    progress: () => ({ queued: 0, done: 0, failed: 0, breakerOpen: false }),
    listWeek: async () => week,
  };
}

const elo = (games = 10) => () => ({ modelP1: 0.6, eloMatches1: games, eloMatches2: games,
  eloWeight: games > 3 ? 0.4 : 0 });

function seed(db, { veto = [], statsAt = FRESH } = {}) {
  S.upsertTeam(db, { teamId: 1, name: 'Sentinels', statsAt, rosterAt: statsAt });
  S.upsertTeam(db, { teamId: 2, name: 'Gen.G', statsAt, rosterAt: statsAt });
  const game = (map, opp) => ({ map, playedOn: '2026-12-01', oppName: opp, roundsFor: 13, roundsAgainst: 9, atkW: 7,
    atkL: 5, defW: 6, defL: 4, otW: 0, otL: 0, startSide: 'atk', event: 'E', stage: 'S' });
  S.replaceTeamStats(db, 1, { maps: [], comps: [], games: [game('Haven', 'X'), game('Bind', 'Y')] }, statsAt);
  S.replaceTeamStats(db, 2, { maps: [], comps: [], games: [game('Haven', 'Z')] }, statsAt);
  S.upsertMatch(db, { matchId: 500, team1: { id: 1, tag: 'SEN' }, team2: { id: 2, tag: 'GEN' },
    startAt: '2026-12-12T18:00:00Z', bestOf: 3, status: 'upcoming', veto, fetchedAt: FRESH, maps: [], players: [] });
}

const REAL_VETO = [
  { teamSlugOrName: 'SEN', action: 'ban', map: 'Lotus' }, { teamSlugOrName: 'GEN', action: 'ban', map: 'Pearl' },
  { teamSlugOrName: 'SEN', action: 'pick', map: 'Haven' }, { teamSlugOrName: 'GEN', action: 'pick', map: 'Bind' },
  { teamSlugOrName: 'SEN', action: 'ban', map: 'Abyss' }, { teamSlugOrName: 'GEN', action: 'ban', map: 'Corrode' },
  { teamSlugOrName: null, action: 'remains', map: 'Sunset' },
];

const pin = (team1, team2, time) => ({ id: 'pin_valorant_77', team1, team2, time,
  odds: { t1: '1.80', t2: '2.02', bookmaker: 'Pinnacle', _fetchedAt: 1 } });

module.exports = async function (t) {
  await t.test('payload: match absent from DB → null, fetch fired with priority', async () => {
    const f = fakeFetcher();
    const d = await buildValMatchPayload({ db: freshDb(), matchId: 9, pinMatches: [], fetcher: f, eloFn: elo() });
    assert.strictEqual(d, null);
    assert.deepStrictEqual(f.calls, [[9, { priority: true }]]);
  });

  await t.test('payload: no Pinnacle odds → pinnacle null, other sections present, pending passed', async () => {
    const db = freshDb();
    seed(db);
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher(['roster']),
      eloFn: elo(), now: NOW });
    assert.strictEqual(d.odds.pinnacle, null);
    assert.strictEqual(d.markets, null);
    for (const k of ['pool', 'agents', 'economy', 'players', 'form', 'mapHistory', 'veto', 'freshness']) {
      assert.ok(d[k], k);
    }
    assert.strictEqual(d.match.team1.name, 'Sentinels');
    assert.deepStrictEqual(d.pending, ['roster']);
    assert.strictEqual(d.progress.breakerOpen, false);
  });

  await t.test('payload: real veto → veto.predicted absent and maps follow picks with decider last', async () => {
    const db = freshDb();
    seed(db, { veto: REAL_VETO });
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher(), eloFn: elo(),
      now: NOW });
    assert.strictEqual(d.veto.real.length, 7);
    assert.ok(!('predicted' in d.veto));
    assert.deepStrictEqual(d.maps.map(m => [m.pos, m.map, m.sideChooser]), [[1, 'Haven', 2], [2, 'Bind', 1],
      [3, 'Sunset', null]]);
    assert.ok(d.maps[0].sideScenarios.length === 2 && d.maps[0].lines.a.pMap > 0.5);
  });

  await t.test('payload: no veto → predicted present; team without veto history shows pct null', async () => {
    const db = freshDb();
    seed(db);
    // only team 2 has a resolved veto in cache (vs team 3), so team 1 has no pick/ban history
    S.upsertMatch(db, { matchId: 600, team1: { id: 3, tag: 'ABC' }, team2: { id: 2, tag: 'GEN' },
      startAt: '2026-12-01T18:00:00Z', bestOf: 3, status: 'finished', fetchedAt: FRESH, maps: [], players: [],
      veto: REAL_VETO.map(s => ({ ...s, teamSlugOrName: s.teamSlugOrName === 'SEN' ? 'ABC' : s.teamSlugOrName })) });
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher(), eloFn: elo(),
      now: NOW });
    assert.ok(Array.isArray(d.veto.predicted) && d.veto.predicted.length > 0);
    assert.ok(d.veto.predicted.find(s => s.team === 2).pct > 0);
    const step = d.veto.predicted.find(s => s.team === 1);
    assert.strictEqual(step.pct, null);
    assert.strictEqual(step.noHistory, true);
  });

  await t.test('payload: depth labels carry the cached match count and pick/ban rows their veto n (R25)', async () => {
    const { buildValExplainPrompt } = require('../lib/val-match-explain');
    const db = freshDb();
    seed(db);
    S.upsertMatch(db, { matchId: 600, team1: { id: 3, tag: 'ABC' }, team2: { id: 2, tag: 'GEN' },
      startAt: '2026-12-01T18:00:00Z', bestOf: 3, status: 'finished', fetchedAt: FRESH, maps: [], players: [],
      veto: REAL_VETO.map(s => ({ ...s, teamSlugOrName: s.teamSlugOrName === 'SEN' ? 'ABC' : s.teamSlugOrName })) });
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher([], [], ['past']),
      eloFn: elo(), now: NOW });
    assert.deepStrictEqual(d.meta.depth.matches, { t1: 0, t2: 1 });
    assert.strictEqual(d.meta.depth.pickBan, 'últimas 0/1 partidas em cache (time1/time2)');
    const haven = d.pool.rows.find(r => r.map === 'Haven');
    assert.deepStrictEqual([haven.t2.vetoN, haven.t2.vetoSmall, haven.t1.vetoN], [1, true, 0]);
    assert.deepStrictEqual(d.failed, ['past']);
    const p = buildValExplainPrompt(d);
    assert.ok(p.includes('pick/ban/pistol = últimas 0/1 partidas em cache') && p.includes('de 1 vetos, amostra pequena'),
      p);
    assert.ok(!p.includes('últimas 15'));
  });

  await t.test('payload: Pinnacle price without its own stamp takes the snapshot time as its age', async () => {
    const db = freshDb();
    seed(db);
    const raw = pin('Sentinels', 'Gen.G', '2026-12-12T18:00:00Z');
    delete raw.odds._fetchedAt;
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [raw], oddsTs: 1765454400000,
      fetcher: fakeFetcher(), eloFn: elo(), now: NOW });
    assert.strictEqual(d.odds.pinnacle.fetchedAt, 1765454400000);
  });

  await t.test('payload: stats 8 days old → freshness.stale', async () => {
    const db = freshDb();
    seed(db, { statsAt: '2026-12-03T11:00:00Z' });
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher(), eloFn: elo(),
      now: NOW });
    assert.strictEqual(d.freshness.stale, true);
  });

  await t.test('payload: team with too few Elo games → map probabilities unavailable, no lines', async () => {
    const db = freshDb();
    seed(db, { veto: REAL_VETO });
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher(), eloFn: elo(2),
      now: NOW });
    assert.strictEqual(d.probs.available, false);
    assert.strictEqual(d.maps[0].lines, null);
  });

  await t.test('payload: Pinnacle pair (reversed) → odds oriented and markets asked with swap', async () => {
    const db = freshDb();
    seed(db);
    let asked = null;
    const marketsFn = async (q) => { asked = q; return { series: { handicaps: [], totals: [] }, maps: {} }; };
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [pin('Gen.G', 'Sentinels',
      '2026-12-12T18:00:00Z')], fetcher: fakeFetcher(), eloFn: elo(), marketsFn, now: NOW });
    assert.strictEqual(d.odds.pinnacle.t1, 2.02);
    assert.deepStrictEqual(asked, { matchupId: 77, swap: true, bestOf: 3 });
  });

  await t.test('payload: Elo pTeam1 does not move when the Pinnacle fair price changes (R22)', async () => {
    const db = freshDb();
    seed(db);
    // same blend as getValorantElo: Elo 0.7 weighted by eloWeight, the rest from the implied price it is given
    const blend = (_db, _a, _b, imp1) => ({ modelP1: 0.7 * 0.4 + (imp1 || 0.5) * 0.6, eloMatches1: 10,
      eloMatches2: 10, eloWeight: 0.4 });
    const run = (o1, o2) => buildValMatchPayload({ db, matchId: 500, fetcher: fakeFetcher(), eloFn: blend, now: NOW,
      pinMatches: [{ ...pin('Sentinels', 'Gen.G', '2026-12-12T18:00:00Z'), odds: { t1: o1, t2: o2,
        bookmaker: 'Pinnacle' } }] });
    const [a, b] = [await run('1.30', '3.60'), await run('3.60', '1.30')];
    assert.ok(a.odds.fair.p1 > 0.6 && b.odds.fair.p1 < 0.4);
    assert.ok(Math.abs(a.elo.pTeam1 - b.elo.pTeam1) < 1e-12 && Math.abs(a.elo.pTeam1 - 0.58) < 1e-9);
    assert.strictEqual(a.elo.eloWeight, 0.4);
  });

  await t.test('payload with real veto renders into the AI prompt with the map cards', async () => {
    const { buildValExplainPrompt } = require('../lib/val-match-explain');
    const db = freshDb();
    seed(db, { veto: REAL_VETO });
    const d = await buildValMatchPayload({ db, matchId: 500, pinMatches: [], fetcher: fakeFetcher(), eloFn: elo(),
      now: NOW });
    const p = buildValExplainPrompt(d);
    assert.ok(p.includes('Mapa 3 Sunset') && p.includes('Sentinels ban Lotus'), p);
  });

  await t.test('buildValWeek: drops matches without Pinnacle and beyond 7 days', async () => {
    const week = [
      { matchId: 1, team1: 'Sentinels', team2: 'Gen.G', startAt: null, event: 'Masters' },
      { matchId: 2, team1: 'Fnatic', team2: 'Team Heretics', startAt: null, event: 'EMEA' },
      { matchId: 3, team1: 'Paper Rex', team2: 'DRX', startAt: null, event: 'Pacific' },
    ];
    const pins = [pin('Sentinels', 'Gen.G', '2026-12-12T18:00:00Z'), pin('Paper Rex', 'DRX', '2026-12-25T18:00:00Z')];
    const out = await buildValWeek({ fetcher: fakeFetcher([], week), pinMatches: pins, now: NOW });
    assert.deepStrictEqual(out.map(m => m.matchId), [1]);
    assert.strictEqual(out[0].startAt, '2026-12-12T18:00:00Z');
    assert.strictEqual(out[0].odds.t1, 1.8);
  });

  await t.test('buildValWeek: a match already live (Pinnacle line pulled) stays listed, without odds', async () => {
    const week = [{ matchId: 9, team1: 'LOUD', team2: 'Shopify Rebellion Black', startAt: null, event: 'RBHG' }];
    const pins = [{ team1: 'Shopify Rebellion Black', team2: 'LOUD', status: 'live', time: '2026-12-11T11:30:00Z' }];
    const out = await buildValWeek({ fetcher: fakeFetcher([], week), pinMatches: pins, now: NOW });
    assert.deepStrictEqual(out.map(m => [m.matchId, m.live, m.odds]), [[9, true, null]]);
  });
};
