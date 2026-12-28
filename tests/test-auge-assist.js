'use strict';
// lib/auge-assist: price check of an odd typed in the side panel, and the journal of manual bets.
const assert = require('assert');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const A = require('../lib/auge-assist');

const NOW = Date.parse('2026-12-28T12:00:00Z');
const iso = (min) => new Date(NOW + min * 60000).toISOString();

function makeDb({ seenMin = -5 } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER, sport_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
             start_at TEXT, first_seen_at TEXT, last_seen_at TEXT);
           CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
             captured_at TEXT, max_stake REAL);`);
  migrations.find((m) => m.id === '151_manual_bets').up(db);
  const ev = db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, league, home, away, start_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  ev.run(1, 'esports', 'CS2 - Cup', 'Alpha', 'Beta', iso(120), iso(seenMin));
  ev.run(2, 'football', 'Liga', 'Casa', 'Fora', iso(180), iso(seenMin));
  ev.run(3, 'football', 'Liga Corners', 'Casa (Corners)', 'Fora (Corners)', iso(180), iso(seenMin));
  ev.run(4, 'hockey', 'NHL', 'H1', 'H2', iso(180), iso(seenMin));
  const odd = db.prepare('INSERT INTO pinnacle_odds (matchup_id, period, type, line, side, odd, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const pair = (id, period, type, legs, min = -60) => legs.forEach(([side, o, line = null]) => odd.run(id, period, type, line, side, o, iso(min)));
  pair(1, 0, 'moneyline', [['home', 1.95], ['away', 1.95]]);
  pair(1, 1, 'spread', [['home', 1.80, -3.5], ['away', 2.10, 3.5]]);
  pair(1, 0, 'total', [['over', 1.95, 2.5], ['under', 1.95, 2.5]]);
  pair(2, 0, 'moneyline', [['home', 2.9], ['draw', 2.9], ['away', 2.9]]);
  return db;
}
const key = (db, id, pick) => A.listSelections(db, id, NOW).selections.find((s) => s.pick === pick).key;

module.exports = async function (t) {
  t.test('auge-assist: lists sports the panel covers, never corners as goals', () => {
    assert.deepStrictEqual(A.listGames(makeDb(), NOW).map((g) => [g.matchupId, g.sport]), [[1, 'cs'], [2, 'football']]);
  });
  t.test('auge-assist: the odd is judged against the price without the margin', () => {
    const db = makeDb();
    const k = key(db, 1, 'Alpha');
    const below = A.judge(db, { matchupId: 1, key: k, odd: 1.9 }, NOW);
    assert.strictEqual(below.verdict, 'below_fair');
    assert.ok(Math.abs(below.pFair - 0.5) < 1e-6 && Math.abs(below.edgePct + 5) < 1e-6);
    assert.strictEqual(A.judge(db, { matchupId: 1, key: k, odd: 2.05 }, NOW).verdict, 'paper_only');
    assert.strictEqual(A.judge(db, { matchupId: 1, key: k, odd: 2.6 }, NOW).suspicious, true);
  });
  t.test('auge-assist: football uses the three outcomes', () => {
    const db = makeDb();
    assert.ok(Math.abs(A.judge(db, { matchupId: 2, key: key(db, 2, 'Empate'), odd: 3 }, NOW).pFair - 1 / 3) < 1e-6);
  });
  t.test('auge-assist: each side of a handicap shows its own line and the unit it counts', () => {
    const s = A.listSelections(makeDb(), 1, NOW).selections.filter((x) => x.market === 'spread');
    assert.deepStrictEqual(s.map((x) => x.pick).sort(), ['Alpha -3.5', 'Beta +3.5']);
    assert.strictEqual(s[0].group, 'Mapa 1 · Handicap de rounds');
  });
  t.test('auge-assist: old, withdrawn, started or unknown price gives no verdict', () => {
    const old = makeDb({ seenMin: -A.MAX_REFERENCE_AGE_MIN - 1 });
    assert.strictEqual(A.judge(old, { matchupId: 1, key: '0|moneyline||team1', odd: 3 }, NOW).reason, 'old_price');
    const db = makeDb();
    const k = key(db, 1, 'Alpha');
    assert.strictEqual(A.judge(db, { matchupId: 1, key: k, odd: 3 }, NOW + 121 * 60000).reason, 'started');
    assert.strictEqual(A.judge(db, { matchupId: null, key: null, odd: 3 }, NOW).reason, 'not_on_pinnacle');
    db.prepare("INSERT INTO pinnacle_odds (matchup_id, period, type, line, side, odd, captured_at) VALUES (1, 0, 'moneyline', NULL, 'home', NULL, ?)")
      .run(iso(-1));
    assert.strictEqual(A.judge(db, { matchupId: 1, key: k, odd: 3 }, NOW).reason, 'no_price');
  });
  t.test('auge-assist: an entry keeps the fair price of its moment and later gets the closing one', () => {
    const db = makeDb();
    const { id } = A.addEntry(db, { mode: 'paper', matchupId: 1, key: key(db, 1, 'Alpha'), odd: '2,10', stake: 5 }, NOW);
    const ins = db.prepare("INSERT INTO pinnacle_odds (matchup_id, period, type, line, side, odd, captured_at) VALUES (1, 0, 'moneyline', NULL, ?, ?, ?)");
    ins.run('home', 1.50, iso(100)); ins.run('away', 3.0, iso(100));
    assert.strictEqual(A.journal(db, NOW).entries[0].clv_pct, null);
    const e = A.journal(db, NOW + 130 * 60000).entries.find((x) => x.id === id);
    assert.ok(Math.abs(e.p_fair - 0.5) < 1e-6 && e.odd === 2.1);
    assert.ok(e.clv_pct > 35 && e.clv_pct < 45, `clv ${e.clv_pct}`);
  });
  t.test('auge-assist: settling pays odd and stake, void pays zero, reopening clears it', () => {
    const db = makeDb();
    const add = () => A.addEntry(db, { mode: 'real', sport: 'cs', team1: 'KOMANDA', team2: 'EAC', pick: 'Mapa 1: KOMANDA',
      odd: 1.69, stake: 5 }, NOW).id;
    const [a, b, c] = [add(), add(), add()];
    assert.ok(Math.abs(A.settleEntry(db, { id: a, result: 'win' }, NOW).profit - 3.45) < 1e-9);
    assert.strictEqual(A.settleEntry(db, { id: b, result: 'loss' }, NOW).profit, -5);
    assert.strictEqual(A.settleEntry(db, { id: c, result: 'void' }, NOW).profit, 0);
    assert.strictEqual(A.settleEntry(db, { id: a, result: null }, NOW).profit, null);
    assert.strictEqual(A.journal(db, NOW).totals.real.all.n, 2);
  });
  t.test('auge-assist: the daily limit counts real losses of the Brazilian day, not paper or yesterday', () => {
    const db = makeDb();
    const lose = (mode, at) => A.settleEntry(db, { id: A.addEntry(db, { mode, sport: 'cs', team1: 'A', team2: 'B', pick: 'A',
      odd: 2, stake: 100 }, at).id, result: 'loss' }, at);
    lose('paper', NOW);
    lose('real', Date.parse('2026-12-28T02:59:00Z')); // 23:59 of the 27th in Brazil
    assert.strictEqual(A.journal(db, NOW).limitHit, false);
    lose('real', Date.parse('2026-12-28T03:01:00Z'));
    assert.strictEqual(A.journal(db, NOW).limitHit, true);
  });
  t.test('auge-assist: an entry of a live game keeps the league and the start', () => {
    const db = makeDb();
    A.addEntry(db, { mode: 'paper', sport: 'cs', league: 'Cup', startAt: '2026-12-28T11:00Z', team1: 'A', team2: 'B',
      pick: 'A (ao vivo 1 x 0)', odd: 2, stake: 5 }, NOW);
    const e = db.prepare('SELECT league, start_at, created_at FROM manual_bets').get();
    assert.ok(e.league === 'Cup' && e.start_at === '2026-12-28T11:00:00.000Z' && e.created_at > e.start_at);
  });
  await t.test('auge-assist: bad input answers 400 and records nothing', async () => {
    const db = makeDb();
    const base = { mode: 'paper', sport: 'cs', team1: 'A', team2: 'B', pick: 'A', odd: 2, stake: 5 };
    for (const bad of [{ odd: 1 }, { odd: 'x' }, { stake: -1 }, { mode: 'x' }, { team1: '' }, { sport: 'xadrez' },
      { matchupId: 1, key: '0|foo||bar' }]) {
      assert.strictEqual((await A.handle(db, 'POST', 'entry', {}, { ...base, ...bad })).status, 400, JSON.stringify(bad));
    }
    assert.strictEqual((await A.handle(db, 'POST', 'settle', {}, { id: 9, result: 'win' })).status, 400);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM manual_bets').get().n, 0);
  });
};
