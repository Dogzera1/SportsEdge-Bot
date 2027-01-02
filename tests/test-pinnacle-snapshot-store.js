'use strict';
// lib/pinnacle-snapshot-store: Pinnacle pre-match markets stored as a change log.
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');

const NOW = Date.parse('2026-12-13T12:00:00Z');
const START = '2026-12-13T18:00:00Z';

function freshDb() {
  const db = new Database(':memory:');
  const ids = ['141_pinnacle_snapshot', '150_pinnacle_odds_max_stake', '152_nba_player_props'];
  for (const id of ids) migrations.find((m) => m.id === id).up(db);
  return db;
}
function freshStore() {
  delete require.cache[require.resolve('../lib/pinnacle-snapshot-store')];
  return require('../lib/pinnacle-snapshot-store');
}
const matchup = (id, extra = {}) => ({ id, type: 'matchup', startTime: START, league: { name: 'NBA' },
  participants: [{ alignment: 'home', name: 'Lakers' }, { alignment: 'away', name: 'Celtics' }], ...extra });
const market = (o = {}) => ({ matchupId: 1, period: 0, type: 'spread', status: 'open', cutoffAt: START,
  prices: [{ designation: 'home', points: -4.5, price: -110 }, { designation: 'away', points: 4.5, price: -110 }], ...o });

// fake Pinnacle: basketball only, other sports empty
function fakeFetch({ markets = [market()], matchups = [matchup(1)], byId = {} } = {}) {
  const calls = [];
  const fn = async (path) => {
    calls.push(path);
    if (path.startsWith('/0.1/sports/4/markets')) return markets;
    if (path.startsWith('/0.1/sports/4/matchups')) return matchups;
    const m = path.match(/^\/0\.1\/matchups\/(\d+)$/);
    if (m) return byId[m[1]] || null;
    return [];
  };
  fn.calls = calls;
  return fn;
}
const count = (db) => db.prepare('SELECT COUNT(*) n FROM pinnacle_odds').get().n;

module.exports = async function (t) {
  await t.test('pinnacle-store: stores event and decimal prices with line', async () => {
    const db = freshDb();
    const r = await freshStore().collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW });
    t.assert(r.inserted === 2, JSON.stringify(r));
    const ev = db.prepare('SELECT * FROM pinnacle_events').get();
    t.assert(ev.league === 'NBA' && ev.home === 'Lakers' && ev.away === 'Celtics' && ev.sport === 'basket', JSON.stringify(ev));
    const o = db.prepare(`SELECT * FROM pinnacle_odds WHERE side = 'home'`).get();
    t.assert(o.type === 'spread' && o.line === -4.5 && Math.abs(o.odd - 1.909) < 0.001, JSON.stringify(o));
  });
  await t.test('pinnacle-store: unchanged prices insert nothing; a move inserts one row', async () => {
    const db = freshDb();
    const s = freshStore();
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW });
    const same = await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW + 900000 });
    const moved = market({ prices: [{ designation: 'home', points: -4.5, price: -120 },
      { designation: 'away', points: 4.5, price: -110 }] });
    const mv = await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [moved] }), nowMs: NOW + 1800000 });
    t.assert(same.inserted === 0 && mv.inserted === 1 && count(db) === 3, `${same.inserted} ${mv.inserted} ${count(db)}`);
  });
  await t.test('pinnacle-store: each price keeps the max stake Pinnacle took at it', async () => {
    const db = freshDb();
    const s = freshStore();
    const at = (amount, price) => market({ limits: [{ amount, type: 'maxRiskStake' }],
      prices: [{ designation: 'home', points: -4.5, price }] });
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [at(500, -110)] }), nowMs: NOW });
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [at(3000, -120)] }), nowMs: NOW + 900000 });
    const got = db.prepare('SELECT max_stake FROM pinnacle_odds ORDER BY rowid').all().map((r) => r.max_stake);
    t.assert(JSON.stringify(got) === '[500,3000]', JSON.stringify(got));
  });
  await t.test('pinnacle-store: a market without a limit stores NULL', async () => {
    const db = freshDb();
    await freshStore().collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW });
    const n = db.prepare('SELECT COUNT(*) n FROM pinnacle_odds WHERE max_stake IS NULL').get().n;
    t.assert(n === 2, `null rows ${n}`);
  });
  await t.test('pinnacle-store: closed or started markets are skipped', async () => {
    const db = freshDb();
    const r = await freshStore().collectPinnacleSnapshot(db, { nowMs: NOW,
      fetchJson: fakeFetch({ markets: [market({ status: 'closed' }), market({ cutoffAt: '2026-12-13T11:00:00Z' })] }) });
    t.assert(r.inserted === 0, JSON.stringify(r));
  });
  await t.test('pinnacle-store: odds of matchups without metadata are not stored', async () => {
    const db = freshDb();
    const r = await freshStore().collectPinnacleSnapshot(db, { nowMs: NOW, fetchJson: fakeFetch({ matchups: [] }) });
    t.assert(r.inserted === 0, JSON.stringify(r));
  });
  await t.test('pinnacle-store: derivative matchups (corners) are not stored', async () => {
    const db = freshDb();
    const corners = matchup(1, { participants: [{ alignment: 'home', name: 'Lakers (Corners)' },
      { alignment: 'away', name: 'Celtics (Corners)' }] });
    const r = await freshStore().collectPinnacleSnapshot(db, { nowMs: NOW, fetchJson: fakeFetch({ matchups: [corners] }) });
    t.assert(r.inserted === 0 && db.prepare('SELECT COUNT(*) n FROM pinnacle_events').get().n === 0, JSON.stringify(r));
  });
  // Soccer fake: one total market on matchup `id`, whose metadata has the given participant names.
  const soccerWith = (id, names, calls) => async (path) => {
    calls.push(path);
    if (path.startsWith('/0.1/sports/29/markets')) return [market({ matchupId: id, type: 'total',
      prices: [{ designation: 'over', points: 9.5, price: -110 }, { designation: 'under', points: 9.5, price: -110 }] })];
    if (path === `/0.1/matchups/${id}`) return matchup(id, { league: { name: 'Spain - La Liga Corners' },
      participants: [{ alignment: 'home', name: names[0] }, { alignment: 'away', name: names[1] }] });
    return [];
  };
  await t.test('pinnacle-store: the tennis games listing is stored with its match as parent', async () => {
    const db = freshDb();
    const names = (a, b) => [{ alignment: 'home', name: a }, { alignment: 'away', name: b }];
    const list = [matchup(1, { participants: names('Ann', 'Bea') }),
      matchup(2, { parentId: 1, participants: names('Ann (Games)', 'Bea (Games)') }),
      matchup(3, { parentId: 1, participants: names('Ann (Aces)', 'Bea (Aces)') })];
    const fetchJson = async (path) => (path.startsWith('/0.1/sports/33/markets') ? [market({ matchupId: 2 })]
      : path.startsWith('/0.1/sports/33/matchups') ? list : []);
    const r = await freshStore().collectPinnacleSnapshot(db, { nowMs: NOW, fetchJson });
    const got = db.prepare('SELECT matchup_id id, parent_id p FROM pinnacle_events ORDER BY 1').all();
    t.assert(r.inserted === 2 && JSON.stringify(got) === '[{"id":1,"p":null},{"id":2,"p":1}]', JSON.stringify({ r, got }));
  });
  await t.test('pinnacle-store: soccer corners matchups are stored with their lines (corners research)', async () => {
    const db = freshDb();
    const r = await freshStore().collectPinnacleSnapshot(db, { nowMs: NOW,
      fetchJson: soccerWith(8, ['Getafe (Corners)', 'Levante (Corners)'], []) });
    const ev = db.prepare('SELECT home, sport FROM pinnacle_events WHERE matchup_id = 8').get();
    t.assert(r.inserted === 2 && ev && ev.home === 'Getafe (Corners)' && ev.sport === 'football', JSON.stringify({ r, ev }));
  });
  await t.test('pinnacle-store: a soccer derivative we do not keep is not re-fetched every run', async () => {
    const db = freshDb();
    const s = freshStore();
    const c1 = [], c2 = [];
    await s.collectPinnacleSnapshot(db, { fetchJson: soccerWith(9, ['Getafe (0:0 Excluded)', 'Levante (0:0 Excluded)'], c1),
      nowMs: NOW });
    await s.collectPinnacleSnapshot(db, { fetchJson: soccerWith(9, ['Getafe (0:0 Excluded)', 'Levante (0:0 Excluded)'], c2),
      nowMs: NOW + 900000 });
    t.assert(c1.includes('/0.1/matchups/9') && !c2.includes('/0.1/matchups/9') && count(db) === 0,
      `${c1.join(',')} | ${c2.join(',')} | ${count(db)}`);
  });
  const soccerFetch = (status) => async (path) => {
    if (path.startsWith('/0.1/sports/29/markets')) return [market({ matchupId: 6 }), market({ matchupId: 7 })];
    if (path === '/0.1/matchups/6') throw Object.assign(new Error(`pinnacle HTTP ${status}`), { status });
    return path === '/0.1/matchups/7' ? matchup(7) : [];
  };
  await t.test('pinnacle-store: a soccer matchup gone (404) does not cost the others their odds', async () => {
    const db = freshDb();
    const r = await freshStore().collectPinnacleSnapshot(db, { fetchJson: soccerFetch(404), nowMs: NOW });
    const ids = db.prepare('SELECT DISTINCT matchup_id id FROM pinnacle_odds').all().map((x) => x.id);
    t.assert(!r.failed.length && JSON.stringify(ids) === '[7]', JSON.stringify({ r, ids }));
  });
  await t.test('pinnacle-store: any other metadata error still fails the sport for the run', async () => {
    const r = await freshStore().collectPinnacleSnapshot(freshDb(), { fetchJson: soccerFetch(503), nowMs: NOW });
    t.assert(r.failed.length === 1 && /football.*503/.test(r.failed[0]), JSON.stringify(r));
  });
  await t.test('pinnacle-store: soccer metadata fetched per new matchup only once', async () => {
    const db = freshDb();
    const s = freshStore();
    const soccer = (calls) => async (path) => {
      calls.push(path);
      if (path.startsWith('/0.1/sports/29/markets')) return [market({ matchupId: 7, type: 'moneyline',
        prices: [{ designation: 'home', price: 150 }, { designation: 'draw', price: 220 }, { designation: 'away', price: 180 }] })];
      if (path === '/0.1/matchups/7') return matchup(7, { league: { name: 'Camboja - Liga' } });
      return [];
    };
    const c1 = [], c2 = [];
    const r1 = await s.collectPinnacleSnapshot(db, { fetchJson: soccer(c1), nowMs: NOW });
    await s.collectPinnacleSnapshot(db, { fetchJson: soccer(c2), nowMs: NOW + 900000 });
    // The metadata is not read again, but the matchup was seen again.
    const seen = db.prepare('SELECT last_seen_at FROM pinnacle_events WHERE matchup_id = 7').get().last_seen_at;
    t.assert(seen === new Date(NOW + 900000).toISOString(), `last_seen_at ${seen}`);
    t.assert(r1.inserted === 3 && c1.includes('/0.1/matchups/7') && !c2.includes('/0.1/matchups/7'),
      `${r1.inserted} ${c1.join(',')} | ${c2.join(',')}`);
    t.assert(db.prepare('SELECT sport FROM pinnacle_events WHERE matchup_id = 7').get().sport === 'football', 'sport');
  });
  await t.test('pinnacle-store: a line taken down gets a NULL odd while the matchup is still listed', async () => {
    const db = freshDb();
    const s = freshStore();
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW });
    const ml = market({ type: 'moneyline', prices: [{ designation: 'home', price: -150 }, { designation: 'away', price: 130 }] });
    const r = await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [ml] }), nowMs: NOW + 900e3 });
    const nulls = db.prepare(`SELECT COUNT(*) n FROM pinnacle_odds WHERE type = 'spread' AND odd IS NULL`).get().n;
    t.assert(r.inserted === 4 && nulls === 2, `${r.inserted} ${nulls}`);
    const again = await freshStore().collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [ml] }), nowMs: NOW + 1800e3 });
    t.assert(again.inserted === 0, JSON.stringify(again));
  });

  await t.test('pinnacle-store: a matchup absent from the run keeps its lines (no evidence they left)', async () => {
    const db = freshDb();
    const s = freshStore();
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW });
    const r = await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [] }), nowMs: NOW + 900e3 });
    t.assert(r.inserted === 0, JSON.stringify(r));
  });

  await t.test('pinnacle-store: a matchup that leaves and returns at the same price is tracked again', async () => {
    const db = freshDb();
    const s = freshStore();
    const run = (markets, i) => s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets }), nowMs: NOW + i * 900e3 });
    await run([market()], 0);
    await run([], 1);
    const back = await run([market()], 2);
    const ml = market({ type: 'moneyline', prices: [{ designation: 'home', price: -150 }] });
    const gone = await run([ml], 3);
    t.assert(back.inserted === 0 && gone.inserted === 3, `${back.inserted} ${gone.inserted}`);
  });

  await t.test('pinnacle-store: a started matchup is forgotten', async () => {
    const db = freshDb();
    const s = freshStore();
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch(), nowMs: NOW });
    await s.collectPinnacleSnapshot(db, { fetchJson: fakeFetch({ markets: [] }), nowMs: Date.parse(START) + 1 });
    const later = '2026-12-14T18:00:00Z';
    const r = await s.collectPinnacleSnapshot(db, { nowMs: Date.parse(START) + 900e3,
      fetchJson: fakeFetch({ markets: [market({ cutoffAt: later })], matchups: [matchup(1, { startTime: later })] }) });
    t.assert(r.inserted === 2, JSON.stringify(r));
  });
};
