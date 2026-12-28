'use strict';
// lib/cs-live-estimate: a CS series in play priced from Pinnacle's close, the maps won and the rounds of the current map.
const assert = require('assert');
const Database = require('better-sqlite3');
const C = require('../lib/cs-live-estimate');
const A = require('../lib/auge-assist');

const START = '2026-12-28T12:00:00.000Z';
function makeDb({ total = 2.5 } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER PRIMARY KEY, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT,
    last_seen_at TEXT);
    CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL, captured_at TEXT, max_stake REAL)`);
  db.prepare("INSERT INTO pinnacle_events VALUES (1, 'esports', 'CS2 - Cup', 'Alfa', 'Beta', ?, ?)").run(START, START);
  const add = (period, type, line, sides) => Object.entries(sides).forEach(([side, odd]) => db.prepare(
    "INSERT INTO pinnacle_odds VALUES (1, ?, ?, ?, ?, ?, '2026-12-28T11:50:00.000Z', NULL)").run(period, type, line, side, odd));
  add(0, 'moneyline', null, { home: 1.5, away: 2.6 });
  add(1, 'moneyline', null, { home: 1.5, away: 2.5 });
  add(2, 'moneyline', null, { home: 1.9, away: 1.9 });
  if (total) add(0, 'total', total, { over: 2, under: 1.8 });
  return db;
}
const game = (maps, rounds) => ({ sport: 'cs', matchupId: 1, startAt: START, team1: 'Alfa', team2: 'Beta', state: { maps, rounds } });
const chance = (d, key) => d.selections.find((s) => s.key === key)?.pFair;
const near = (a, b, eps) => assert.ok(Math.abs(a - b) < eps, `${a} x ${b}`);

module.exports = async function (t) {
  t.test('cs-live: at 0 x 0 the maps give back the series price, each map with its own', () => {
    const { maps, need } = C.closingMaps(makeDb(), game());
    near(C.seriesChance(maps, 0, 0, need), 0.63, 0.02);
    assert.ok(maps[0] > maps[1] + 0.05, maps.join());
  });
  t.test('cs-live: a map won and rounds won raise the chance; the maps to come stay as they were', () => {
    const db = makeDb();
    const at = (m, r) => C.liveSelections(db, game(m, r));
    const start = at([0, 0], [0, 0]);
    const up = at([0, 0], [9, 3]);
    const lead = at([1, 0], [0, 0]);
    for (const d of [up, lead]) assert.ok(chance(d, 'live|moneyline||team1') > chance(start, 'live|moneyline||team1') + 0.1);
    near(chance(up, 'live2|moneyline||team1'), chance(start, 'live2|moneyline||team1'), 1e-9);
    assert.strictEqual(chance(lead, 'live1|moneyline||team1'), undefined);
    near(chance(up, 'live1|total|20.5|over') + chance(up, 'live1|total|20.5|under'), 1, 1e-9);
  });
  t.test('cs-live: no price without the series length, after the series or while a map is ending', () => {
    assert.strictEqual(C.liveSelections(makeDb({ total: null }), game([0, 0], [0, 0])).reason, 'no_price');
    assert.strictEqual(C.liveSelections(makeDb(), game([2, 0], [0, 0])).reason, 'over');
    assert.strictEqual(C.liveSelections(makeDb(), game([0, 0], [13, 7])).reason, 'map_over');
  });
  t.test('cs-live: a running game takes its score from the panel, and mid-map prices are marked rough', () => {
    const db = makeDb();
    const now = Date.parse(START) + 40 * 60e3;
    assert.deepStrictEqual(A.runningGames(db, now).map((g) => [g.matchupId, g.sport]), [[1, 'cs']]);
    const judged = (score, key) => A.judgeLive(db, { game: A.typedGame(db, { matchup: '1', ...score }, now), key, odd: 1.9 });
    assert.strictEqual(judged({ m1: 0, m2: 0, r1: 0, r2: 0 }, 'live|moneyline||team1').rough, false);
    assert.strictEqual(judged({ m1: 0, m2: 0, r1: 5, r2: 2 }, 'live|moneyline||team1').rough, true);
    assert.strictEqual(judged({ m1: 0, m2: 0, r1: 5, r2: 2 }, 'live2|moneyline||team1').rough, false);
    assert.throws(() => A.typedGame(db, { matchup: '1', m1: 0, m2: 0 }, now), (e) => e.badInput);
  });
};
