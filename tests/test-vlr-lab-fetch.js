'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const S = require('../lib/vlr-lab-store');
const P = require('../lib/vlr-lab-parse');
const vlr = require('../lib/vlr');
const http = require('http');
const { createLabFetcher, defaultGet } = require('../lib/vlr-lab-fetch');

const fx = name => fs.readFileSync(path.join(__dirname, 'fixtures', 'vlr-lab', name), 'utf8');
const MIN = 60 * 1000;

function freshDb() {
  const db = new Database(':memory:');
  migrations.find(m => m.id === '139_vlr_lab_tables').up(db);
  return db;
}

// Routes every VLR path to a fixture; `pages` overrides by exact path. Unknown match ids serve a finished match.
function harness({ pages = {}, sharedOpen = () => false, onCall = () => {} } = {}) {
  const clock = { t: Date.parse('2026-12-11T12:00:00Z') };
  const calls = [];
  const sleeps = [];
  const httpGet = async (p) => {
    calls.push({ path: p, at: clock.t });
    onCall(p);
    if (p in pages) return { status: 200, body: pages[p] };
    if (p.includes('tab=economy')) return { status: 200, body: fx('economy.html') };
    if (p.startsWith('/team/stats/')) return { status: 200, body: fx('team-stats.html') };
    if (p.startsWith('/team/')) return { status: 200, body: fx('team.html') };
    if (p === '/matches') return { status: 200, body: fx('matches-list.html') };
    return { status: 200, body: fx('match-finished.html') };
  };
  const db = freshDb();
  const f = createLabFetcher({
    db, httpGet, now: () => clock.t, sharedOpen,
    sleep: async (ms) => { sleeps.push(ms); clock.t += ms; },
  });
  const count = p => calls.filter(c => c.path === p).length;
  return { db, f, clock, calls, sleeps, count };
}

module.exports = async function (t) {
  await t.test('two requests are spaced ≥2500 ms', async () => {
    const h = harness({ pages: { '/1': fx('match-tbd.html') } });
    await h.f.ensureMatch(1);
    assert.ok(h.calls.length >= 2);
    for (let i = 1; i < h.calls.length; i++) assert.ok(h.calls[i].at - h.calls[i - 1].at >= 2500);
    assert.ok(h.sleeps.every(ms => ms <= 2500));
  });

  await t.test('finished match in cache is never refetched', async () => {
    const h = harness();
    await h.f.ensureMatch(798095);
    h.clock.t += 30 * 24 * 60 * MIN;
    await h.f.ensureMatch(798095);
    await h.f.refreshMatch(798095);
    assert.strictEqual(h.count('/798095'), 1);
    assert.strictEqual(h.count('/798095/?game=all&tab=economy'), 1);
  });

  await t.test('upcoming match page older than 30 min is refetched; younger is not', async () => {
    const h = harness({ pages: { '/5': fx('match-upcoming.html') } });
    await h.f.ensureMatch(5);
    h.clock.t += 29 * MIN;
    await h.f.ensureMatch(5);
    assert.strictEqual(h.count('/5'), 1);
    h.clock.t += 2 * MIN;
    await h.f.ensureMatch(5);
    assert.strictEqual(h.count('/5'), 2);
    assert.strictEqual(h.count('/team/stats/2593/'), 1);
  });

  await t.test('ensureMatch fills teams, stats, roster, past matches and economy', async () => {
    const h = harness({ pages: { '/5': fx('match-upcoming.html') } });
    await h.f.ensureMatch(5);
    const team = S.getTeam(h.db, 11058);
    assert.deepStrictEqual([team.name, team.slug, !!team.stats_at, !!team.roster_at], ['G2 Esports', 'g2-esports',
      true, true]);
    const past = S.getMatch(h.db, 799001);
    assert.strictEqual(past.status, 'finished');
    assert.deepStrictEqual(past.economy.map(r => r.team_id).sort((a, b) => a - b), [623, 24631]);
    assert.deepStrictEqual(h.f.pending(5), []);
  });

  await t.test('progress counts every request of one ensureMatch across its stages', async () => {
    const h = harness({ pages: { '/5': fx('match-upcoming.html') } });
    await h.f.ensureMatch(5);
    assert.deepStrictEqual(h.f.progress(), { queued: 0, done: h.calls.length, failed: 0, breakerOpen: false });
  });

  await t.test('priority ensureMatch jumps the prefetch queue', async () => {
    const tbd = fx('match-tbd.html');
    const h = harness({ pages: { '/1': tbd, '/2': tbd, '/3': tbd, '/9': tbd } });
    h.f.prefetchWeek([1, 2, 3]);
    await h.f.ensureMatch(9, { priority: true });
    const order = h.calls.map(c => c.path);
    assert.strictEqual(order[1], '/9');
    assert.ok(!order.includes('/2') || order.indexOf('/2') > order.indexOf('/9'));
  });

  await t.test('4 empty parses open the Lab breaker and do not touch lib/vlr breaker', async () => {
    const empty = '<html></html>';
    const h = harness({ pages: { '/1': empty, '/2': empty, '/3': empty, '/4': empty, '/5': empty } });
    const before = vlr.vlrBreakerStatus();
    for (const id of [1, 2, 3, 4]) await h.f.ensureMatch(id);
    assert.strictEqual(h.f.progress().breakerOpen, true);
    await h.f.ensureMatch(5);
    assert.strictEqual(h.count('/5'), 0);
    assert.deepStrictEqual(vlr.vlrBreakerStatus(), before);
    h.clock.t += 16 * MIN;
    assert.strictEqual(h.f.progress().breakerOpen, false);
  });

  await t.test('shared breaker open → no request, pending lists the sections', async () => {
    const h = harness({ sharedOpen: () => true });
    S.upsertMatch(h.db, { ...P.parseMatchPage(fx('match-upcoming.html')), matchId: 5,
      fetchedAt: '2026-12-01T00:00:00Z' });
    await h.f.ensureMatch(5);
    assert.strictEqual(h.calls.length, 0);
    assert.deepStrictEqual(h.f.pending(5), ['match', 'stats', 'roster', 'past']);
    assert.deepStrictEqual(h.f.pending(77), ['match']);
    assert.strictEqual(h.f.progress().breakerOpen, true);
  });

  await t.test('TBD team → no team fetch', async () => {
    const h = harness({ pages: { '/1': fx('match-tbd.html') } });
    await h.f.ensureMatch(1);
    assert.deepStrictEqual(h.calls.map(c => c.path), ['/1', '/team/stats/17167/', '/team/17167']);
  });

  await t.test('HTTP failure does not reject and lists the section as failed', async () => {
    const h = harness();
    const f = createLabFetcher({ db: h.db, httpGet: async () => ({ status: 503, body: '' }), now: () => h.clock.t,
      sleep: async (ms) => { h.clock.t += ms; }, sharedOpen: () => false });
    await f.ensureMatch(5);
    assert.deepStrictEqual(f.pending(5), []);
    assert.deepStrictEqual(f.failed(5), ['match']);
    assert.deepStrictEqual(f.progress(), { queued: 0, done: 0, failed: 1, breakerOpen: false });
  });

  await t.test('a failed page is not re-requested for 10 min and the breaker stays closed', async () => {
    const h = harness({ pages: { '/5': fx('match-upcoming.html'), '/799001/?game=all&tab=economy': '<html></html>' } });
    await h.f.ensureMatch(5, { priority: true });
    for (let i = 0; i < 6; i++) {
      h.clock.t += 3000;
      await h.f.ensureMatch(5, { priority: true });
    }
    assert.strictEqual(h.count('/799001/?game=all&tab=economy'), 1);
    assert.strictEqual(h.f.progress().breakerOpen, false);
    assert.deepStrictEqual(h.f.pending(5), []);
    assert.deepStrictEqual(h.f.failed(5), ['economy']);
    h.clock.t += 10 * MIN;
    await h.f.ensureMatch(5, { priority: true });
    assert.strictEqual(h.count('/799001/?game=all&tab=economy'), 2);
  });

  await t.test('economy tab with map blocks but no economy tables is stored as done', async () => {
    const empty = '<div class="vm-stats-game " data-game-id="all"></div>'
      + '<div class="vm-stats-game " data-game-id="300470"><p>no data</p></div>';
    const h = harness({ pages: { '/798095/?game=all&tab=economy': empty } });
    await h.f.ensureMatch(798095);
    const m = S.getMatch(h.db, 798095);
    assert.ok(m.economy_at);
    assert.strictEqual(m.economy.length, 0);
    assert.deepStrictEqual([h.f.pending(798095), h.f.failed(798095), h.f.progress().failed], [[], [], 0]);
    await h.f.ensureMatch(798095);
    assert.strictEqual(h.count('/798095/?game=all&tab=economy'), 1);
  });

  await t.test("a newly opened match's first request precedes the older match's backlog", async () => {
    let b = null;
    const h = harness({
      pages: { '/5': fx('match-upcoming.html'), '/9': fx('match-tbd.html') },
      onCall: (p) => { if (!b && p.startsWith('/team/stats/')) b = h.f.ensureMatch(9, { priority: true }); },
    });
    await h.f.ensureMatch(5, { priority: true });
    await b;
    const order = h.calls.map(c => c.path);
    const firstStats = order.findIndex(p => p.startsWith('/team/stats/'));
    assert.strictEqual(order[firstStats + 1], '/9');
  });

  await t.test('defaultGet rejects when the server closes the connection mid-body', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('partial');
      setTimeout(() => res.socket.destroy(), 20);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const outcome = await Promise.race([
      defaultGet('/1', { mod: http, host: '127.0.0.1', port }).then(() => 'resolved', () => 'rejected'),
      new Promise(r => setTimeout(() => r('pending'), 2000)),
    ]);
    server.close();
    assert.strictEqual(outcome, 'rejected');
  });

  await t.test('listWeek caches the /matches list for 30 min', async () => {
    const h = harness();
    const a = await h.f.listWeek();
    h.clock.t += 29 * MIN;
    await h.f.listWeek();
    assert.strictEqual(h.count('/matches'), 1);
    assert.strictEqual(a[0].matchId, 799364);
    h.clock.t += 2 * MIN;
    await h.f.listWeek();
    assert.strictEqual(h.count('/matches'), 2);
  });
};
