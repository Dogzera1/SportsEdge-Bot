'use strict';
// Measurement, settlement and operation fixes of the 2026-12-22 audit (lots 1, 2 and 4).
const assert = require('assert');
const net = require('net');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const OLD = '2026-01-01T20:00:00Z';
const NOW = Date.parse('2026-02-01T00:00:00Z');

module.exports = async function (t) {
  t.test('compaction: an event in keepIds keeps every price, the others only the close', () => {
    const { compactOldEvents } = require('../lib/pinnacle-snapshot-store');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER PRIMARY KEY, start_at TEXT);
      CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
        captured_at TEXT)`);
    const ins = db.prepare("INSERT INTO pinnacle_odds VALUES (?, 0, 'moneyline', NULL, 'home', ?, ?)");
    for (const id of [1, 2]) {
      db.prepare('INSERT INTO pinnacle_events VALUES (?, ?)').run(id, OLD);
      ins.run(id, 1.9, '2026-01-01T10:00:00Z');
      ins.run(id, 1.8, '2026-01-01T19:00:00Z');
    }
    compactOldEvents(db, 14, NOW, [2]);
    const n = (id) => db.prepare('SELECT COUNT(*) n FROM pinnacle_odds WHERE matchup_id = ?').get(id).n;
    assert.deepStrictEqual([n(1), n(2)], [1, 2]);
  });

  t.test('compaction: a kept auge event keeps its price at send', () => {
    const { compactOldEvents } = require('../lib/betby-snapshot-store');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE betby_events (brand TEXT, event_id TEXT, scheduled_at TEXT);
      CREATE TABLE betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
        captured_at TEXT)`);
    db.prepare("INSERT INTO betby_events VALUES ('auge', '2700', ?)").run(OLD);
    const ins = db.prepare("INSERT INTO betby_odds VALUES ('auge', '2700', '1', '', '1', ?, ?)");
    ins.run(2.1, '2026-01-01T10:00:00Z');
    ins.run(2.0, '2026-01-01T19:00:00Z');
    compactOldEvents(db, 14, NOW, ['2700']);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM betby_odds').get().n, 2);
  });

  t.test('clv-capture: quarter and map-rounds markets ask their period and read its line', () => {
    const C = require('../lib/clv-capture');
    const q1 = { sport: 'basket', market: 'handicap_q1', side: 'team2', line: 5.5 };
    assert.deepStrictEqual(C.marketsQuery(q1), { game: 'basket', period: 1 });
    assert.strictEqual(C.marketOddForTip(q1, { handicaps: [{ line: -5.5, oddsHome: 1.8, oddsAway: 2.06 }] }), 2.06);
    // Pinnacle home = our team2: the scanner stored the line from team2's own view.
    assert.strictEqual(C.marketOddForTip(q1, { swap: true, handicaps: [{ line: 5.5, oddsHome: 2.1, oddsAway: 1.7 }] }), 2.1);
    const rounds = { sport: 'cs', market: 'total_rounds_map2', side: 'under', line: 21.5 };
    assert.deepStrictEqual(C.marketsQuery(rounds), { game: 'cs2', period: 2 });
    assert.strictEqual(C.marketOddForTip(rounds, { totals: [{ line: 21.5, oddsOver: 1.9, oddsUnder: 1.86 }] }), 1.86);
  });

  t.test('live-fair: alerts waiting for a CLV read are rebuilt from the tips after a restart', () => {
    const L = require('../lib/lol-live-fair');
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE tips (id INTEGER, model_label TEXT, clv_odds REAL, market_type TEXT, tip_participant TEXT,
      participant1 TEXT, odds_fetched_at TEXT, tip_context_json TEXT)`);
    const at = Date.parse('2026-12-22T12:00:00Z');
    const ins = db.prepare("INSERT INTO tips VALUES (?, 'cs-live-fair', ?, 'MAP2_WINNER', 'B', 'A', ?, ?)");
    const ctx = JSON.stringify({ live_fair: { matchup_id: '77', map_in_play: 2 } });
    ins.run(1, null, new Date(at).toISOString(), ctx);
    ins.run(2, 1.5, new Date(at).toISOString(), ctx); // already read
    ins.run(3, null, new Date(at - L.CLV_GIVE_UP_MS).toISOString(), ctx); // too old
    ins.run(4, null, new Date(at).toISOString(), '{"live_fair":{"map_in_play":2}}'); // recorded before the id was kept
    const got = L.pendingClvAlerts(db, 'cs', at + 60e3);
    assert.deepStrictEqual(got, [{ tipId: 1, side: 2, mapInPlay: 2, key: '77|map2', atMs: at }]);
  });

  const { settleOutcome, isSamePair } = require('../lib/settle-pick');
  const tip = (o) => ({ market_type: 'ML', participant1: 'NAVI', participant2: 'FaZe', tip_participant: 'NAVI', ...o });

  t.test('settleOutcome: a tennis retirement is void for either player', () => {
    const p = { participant1: 'Jannik Sinner', participant2: 'Casper Ruud' };
    for (const pick of ['Jannik Sinner', 'Casper Ruud']) {
      const r = settleOutcome({ sport: 'tennis', tip: tip({ ...p, tip_participant: pick }), winner: 'Casper Ruud',
        score: '6-2 3-1' });
      assert.strictEqual(r.result, 'void');
    }
  });

  t.test('settleOutcome: a map tip never settles on a split series winner', () => {
    const r = settleOutcome({ sport: 'cs2', tip: tip({ match_id: 'cs_ps_1_MAP1' }), winner: 'Natus Vincere', score: '2-1' });
    assert.strictEqual(r.result, null);
    assert.strictEqual(r.method, 'needs_per_map_result');
  });

  t.test('settleOutcome: a map tip settles on that map\'s own winner, and a map not played is void', () => {
    const map = tip({ match_id: 'cs_ps_1_MAP1', market_type: 'MAP1_WINNER' });
    assert.strictEqual(settleOutcome({ sport: 'cs2', tip: map, winner: 'FaZe', score: '2-1', perMapN: 1 }).result, 'loss');
    const map3 = tip({ match_id: 'cs_ps_1_MAP3', market_type: 'MAP3_WINNER' });
    assert.strictEqual(settleOutcome({ sport: 'cs2', tip: map3, winner: 'Natus Vincere', score: '2-0' }).result, 'void');
  });

  t.test('isSamePair: ESPN "LA Clippers" is Pinnacle "Los Angeles Clippers", not the Lakers', () => {
    assert.ok(isSamePair('basket', 'Los Angeles Clippers', 'Denver Nuggets', 'Denver Nuggets', 'LA Clippers'));
    assert.ok(!isSamePair('basket', 'Los Angeles Clippers', 'Denver Nuggets', 'Los Angeles Lakers', 'Denver Nuggets'));
  });

  t.test('hltv namesMatch: "NT" is Nice Try and no longer sits inside other names', () => {
    const { namesMatch } = require('../lib/hltv');
    assert.ok(namesMatch('NT', 'Nice Try'));
    assert.ok(!namesMatch('NT', 'Entropiq'));
    assert.ok(namesMatch('Natus Vincere', 'NAVI'));
  });

  await t.test('launcher: a second lock on the same database is refused (Windows)', async () => {
    const { acquireInstanceLock } = require('../lib/single-instance');
    const db = path.join(os.tmpdir(), `lock-test-${process.pid}.db`);
    assert.strictEqual(await acquireInstanceLock(db), true);
    if (process.platform === 'win32') assert.strictEqual(await acquireInstanceLock(db), false);
  });

  await t.test('launcher: a busy port is reported, a free one accepted', async () => {
    const { waitForFreePort } = require('../lib/single-instance');
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    assert.strictEqual(await waitForFreePort(port, '127.0.0.1', 1), false);
    await new Promise((r) => srv.close(r));
    assert.strictEqual(await waitForFreePort(port, '127.0.0.1', 1), true);
  });

  await t.test('quickCheck: a healthy file is ok, a missing one rejects', async () => {
    const { quickCheck } = require('../lib/db-quick-check');
    const file = path.join(os.tmpdir(), `qc-test-${process.pid}.db`);
    const db = new Database(file);
    db.exec('CREATE TABLE a (x)');
    db.close();
    try {
      assert.strictEqual((await quickCheck(file)).ok, true);
      await assert.rejects(quickCheck(`${file}.missing`));
    } finally {
      require('fs').unlinkSync(file);
    }
  });
};
