'use strict';
// lib/football-live-fair: estimated chances of a football game in play, from Pinnacle's close, the minute and the score.
const assert = require('assert');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const F = require('../lib/football-live-fair');
const A = require('../lib/auge-assist');

const START = '2026-12-28T15:00:00Z';
function makeDb({ league = 'Liga', home = 'Casa FC', away = 'Fora FC' } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT,
             last_seen_at TEXT);
           CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
             captured_at TEXT, max_stake REAL);`);
  migrations.find((m) => m.id === '151_manual_bets').up(db);
  const ev = db.prepare("INSERT INTO pinnacle_events VALUES (?, 'football', ?, ?, ?, ?, ?)");
  ev.run(1, `${league} Corners`, `${home} (Corners)`, `${away} (Corners)`, START, START);
  ev.run(2, league, home, away, START, START);
  const odd = db.prepare("INSERT INTO pinnacle_odds VALUES (?, 0, ?, ?, ?, ?, '2026-12-28T14:00:00Z', NULL)");
  for (const [id, line, prices] of [[1, 10.5, [1.5, 5, 6]], [2, 2.5, [1.8, 3.8, 4.6]]]) {
    ['home', 'draw', 'away'].forEach((s, i) => odd.run(id, 'moneyline', null, s, prices[i]));
    odd.run(id, 'total', line, 'over', 1.9); odd.run(id, 'total', line, 'under', 1.98);
  }
  return db;
}
const game = (goals, minute, state = {}, over = {}) => ({ id: '9', sport: 'football', league: 'Liga', team1: 'Casa FC',
  team2: 'Fora FC', startAt: START, score: goals.join(' x '), clock: `${minute}'`, state: { goals,
    goalsListed: goals[0] + goals[1], redCards: 0, minute, halfTime: false, interrupted: false, ...state }, ...over });
const chance = (r, group, pick) => r.selections.find((s) => s.group === group && s.pick === pick)?.pFair;

module.exports = async function (t) {
  t.test('live-fair: at kick-off it gives back the closing prices', () => {
    const r = F.liveSelections(makeDb(), game([0, 0], 1));
    assert.ok(Math.abs(chance(r, 'Vencedor', 'Casa FC') - 0.54) < 0.02, String(chance(r, 'Vencedor', 'Casa FC')));
    assert.ok(Math.abs(chance(r, 'Total de gols', 'Mais de 2.5') - 0.51) < 0.02);
  });
  t.test('live-fair: the feed may list the sides the other way round', () => {
    const r = F.liveSelections(makeDb(), game([0, 0], 1, {}, { team1: 'Fora FC', team2: 'Casa FC' }));
    assert.ok(Math.abs(chance(r, 'Vencedor', 'Casa FC') - 0.54) < 0.02);
  });
  t.test('live-fair: a lead late in the game is worth more, and decided bets leave the list', () => {
    const db = makeDb();
    const at = (min) => F.liveSelections(db, game([1, 0], min));
    assert.ok(chance(at(80), 'Vencedor', 'Casa FC') > chance(at(20), 'Vencedor', 'Casa FC') + 0.05);
    const r = F.liveSelections(db, game([1, 1], 60));
    assert.strictEqual(chance(r, 'Total de gols', 'Mais de 1.5'), undefined);
    assert.ok(!r.selections.some((s) => s.group === 'Ambos marcam'));
  });
  t.test('live-fair: goals left never rise with the clock, and added time still counts at 89', () => {
    const left = Array.from({ length: 89 }, (_, i) => F.goalsLeft({ minute: i + 1 }));
    assert.ok(left.every((v, i) => i === 0 || v <= left[i - 1]));
    assert.ok(left[88] > 0.05);
  });
  t.test('live-fair: no estimate with a red card, in added time, when interrupted or when the goals do not add up', () => {
    const db = makeDb();
    const reason = (min, state) => F.liveSelections(db, game([1, 0], min, state)).reason;
    assert.deepStrictEqual([reason(60, { redCards: 1 }), reason(90), reason(60, { interrupted: true }),
      reason(60, { goalsListed: 0 }), reason(0)], ['red_card', 'added_time', 'interrupted', 'score_unsure', 'no_clock']);
  });
  t.test('live-fair: women never get the men\'s price', () => {
    assert.strictEqual(F.liveSelections(makeDb(), game([0, 0], 20, {}, { league: 'Liga Women' })).reason, 'not_on_pinnacle');
    assert.strictEqual(F.liveSelections(makeDb({ league: 'Liga Women' }), game([0, 0], 20)).reason, 'not_on_pinnacle');
  });
  t.test('live-fair: a game without a 1X2 price starts from its handicap', () => {
    const db = makeDb();
    const withResult = F.closingStrength(db, game([0, 0], 1));
    db.exec("DELETE FROM pinnacle_odds WHERE type = 'moneyline'");
    assert.strictEqual(F.closingStrength(db, game([0, 0], 1)).reason, 'no_price');
    const add = db.prepare("INSERT INTO pinnacle_odds VALUES (2, 0, 'spread', ?, ?, ?, '2026-12-28T14:00:00Z', NULL)");
    add.run(-0.5, 'home', 1.86); add.run(0.5, 'away', 2.04);
    const s = F.closingStrength(db, game([0, 0], 1));
    assert.ok(s.home > s.away && Math.abs(s.home - withResult.home) < 0.15, JSON.stringify([s, withResult]));
  });
  await t.test('live-fair: a typed score prices a running game, and only one Pinnacle priced before the start', async () => {
    const db = makeDb();
    db.prepare("INSERT INTO pinnacle_events VALUES (3, 'football', 'Liga', 'Casa FC', 'Fora FC', ?, ?)").run(START, START);
    const now = Date.parse(START) + 40 * 60e3;
    assert.deepStrictEqual(A.runningGames(db, now).map((g) => g.matchupId), [2]);
    assert.deepStrictEqual(A.runningGames(db, now + 3 * 3600e3), []);
    const typed = { matchup: '2', g1: '0', g2: '2', minute: '34' };
    const g = A.typedGame(db, typed, now);
    assert.ok(chance(F.liveSelections(db, g), 'Vencedor', 'Fora FC') > 0.7);
    assert.strictEqual(F.liveSelections(db, A.typedGame(db, { ...typed, red: '1' }, now)).reason, 'red_card');
    const key = 'live|moneyline||team2';
    A.addEntry(db, { mode: 'paper', typed, key, odd: 1.04, stake: 5 }, now, g);
    const e = db.prepare('SELECT pick, verdict, matchup_id FROM manual_bets').get();
    assert.deepStrictEqual(e, { pick: "Vencedor: Fora FC (0 x 2, 34')", verdict: 'below_fair', matchup_id: null });
    for (const bad of [{ g1: '' }, { g2: '-1' }, { minute: 'x' }]) {
      assert.throws(() => A.typedGame(db, { ...typed, ...bad }, now), (e) => e.badInput);
    }
  });
  await t.test('live-fair: the board judges every odd of the page at once', async () => {
    const feed = { footballGame: async () => game([1, 0], 60) };
    const odds = [{ key: 'live|moneyline||team1', odd: 1.01 }, { key: 'live|moneyline||team2', odd: 500 }, { key: 'live|total|9.5|over', odd: 2 }];
    const { body } = await A.handle(makeDb(), 'POST', 'board', {}, { id: 'x', odds }, { feed });
    assert.deepStrictEqual(body.rows.map((r) => r.verdict), ['below_fair', 'paper_only', 'no_reference']);
  });
  await t.test('live-fair: an entry keeps the estimate and the score, and never gets the pre-match close', async () => {
    const db = makeDb();
    const feed = { footballGame: async () => game([1, 0], 60) };
    const key = F.liveSelections(db, game([1, 0], 60)).selections[0].key;
    const body = { mode: 'paper', liveId: '9', key, odd: '1,10', stake: 5 };
    const r = await A.handle(db, 'POST', 'entry', {}, body, { feed });
    assert.strictEqual(r.body.verdict, 'below_fair');
    A.journal(db, Date.parse('2026-12-28T20:00:00Z'));
    const e = db.prepare('SELECT * FROM manual_bets').get();
    assert.strictEqual(e.pick, "Vencedor: Casa FC (1 x 0, 60')");
    assert.ok(e.p_fair > 0.7 && e.p_close === null && e.clv_pct === null);
    const over = await A.handle(db, 'POST', 'entry', {}, body, { feed: { footballGame: async () => null } });
    assert.strictEqual(over.status, 400);
  });
};
