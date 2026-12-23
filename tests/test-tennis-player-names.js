'use strict';
// One player, several spellings: Pinnacle, ESPN and the 2024 history write the same name in different ways.
const assert = require('assert');
const Database = require('better-sqlite3');
const { playerKey, spellingsOf } = require('../lib/tennis-player-names');
const { getTennisElo, invalidateEloCache } = require('../lib/tennis-ml');
const { getTennisRecentMomentum, getPriorEventLoad } = require('../lib/tennis-model-trained');
const { getPlayerServeProfile, invalidateCache } = require('../lib/tennis-player-stats');
const { getPlayerTiebreakStats } = require('../lib/tennis-tiebreak-stats');
const { headToHead, teamForm } = require('../lib/team-form');
const { h2hSubModel } = require('../lib/tennis-model');

const DAY = 864e5;
const at = (days) => new Date(Date.now() - days * DAY).toISOString().slice(0, 19).replace('T', ' ');

// results: [team1, team2, winner, daysAgo, score?]
function makeDb(results) {
  invalidateEloCache();
  invalidateCache();
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare("INSERT INTO match_results VALUES (?, 'tennis', ?, ?, ?, ?, 'WTA Test', ?)");
  results.forEach(([a, b, w, days, score = '7-6 6-4'], i) => ins.run(`espn_tennis_${i}`, a, b, w, score, at(days)));
  return db;
}
const repeat = (n, f) => Array.from({ length: n }, (_, i) => f(i));

module.exports = function (t) {
  t.test('same player: word order, hyphens, accents and case; relatives are not', () => {
    for (const [a, b] of [['Zheng Qinwen', 'Qinwen Zheng'], ['Felix Auger-Aliassime', 'Félix Auger Aliassime'],
      ['Alex de Minaur', 'Alex De Minaur'], ['Lu Jia-Jing', 'Jia Jing Lu']])
      assert.strictEqual(playerKey(a), playerKey(b), `${a} / ${b}`);
    assert.notStrictEqual(playerKey('Bruno Fernandez'), playerKey('Leylah Fernandez'));
  });

  t.test('Elo: both spellings feed one rating', () => {
    const db = makeDb([...repeat(6, (i) => ['Shuai Zhang', `Rival ${i}`, 'Shuai Zhang', 700 - i]),
      ...repeat(4, (i) => ['Zhang Shuai', `Rival ${i}`, 'Zhang Shuai', 20 - i])]);
    const elo = getTennisElo(db, 'Shuai Zhang', 'Rival 0', 'dura', 0.5, 0.5);
    assert.strictEqual(elo.eloMatches1, 10);
  });

  t.test('Elo: an unknown player never gets the rating of someone with the same surname', () => {
    const db = makeDb(repeat(8, (i) => ['Leylah Fernandez', `Rival ${i}`, 'Leylah Fernandez', 30 - i]));
    const elo = getTennisElo(db, 'Bruno Fernandez', 'Rival 0', 'dura', 0.4, 0.6);
    assert.strictEqual(elo.found1, false);
    assert.strictEqual(elo.modelP1, 0.4);
  });

  t.test('a second surname left out is the same player, unless two players fit', () => {
    const db = makeDb([['Maria Herazo Gonzalez', 'Ana Lopez', 'Ana Lopez', 5]]);
    assert.deepStrictEqual(spellingsOf(db, 'match_results', 'Maria Herazo'), ['Maria Herazo Gonzalez']);
    const two = makeDb([['Maria Herazo Gonzalez', 'Maria Herazo Diaz', 'Maria Herazo Diaz', 5]]);
    assert.deepStrictEqual(spellingsOf(two, 'match_results', 'Maria Herazo'), ['Maria Herazo']);
  });

  t.test('form, rest, tiebreaks and head-to-head see every spelling', () => {
    const db = makeDb([...repeat(6, (i) => ['Yue Yuan', 'Ana Lopez', 'Yue Yuan', 100 + i]),
      ...repeat(5, (i) => ['Ana Lopez', 'Yuan Yue', 'Yuan Yue', 30 + i, '6-7 4-6'])]);
    assert.deepStrictEqual(getTennisRecentMomentum(db, 'Yue Yuan'), { streak: 11, wrLast10: 1 });
    assert.ok(getPriorEventLoad(db, 'Yue Yuan').daysSince < 35);
    const tb = getPlayerTiebreakStats(db, 'Yue Yuan', { lookbackDays: 365 });
    assert.strictEqual(tb.games, 11);
    assert.strictEqual(tb.wr, 1);
    const h2h = headToHead(db, { team1: 'Yue Yuan', team2: 'Ana Lopez', game: 'tennis', days: 365, limit: 20 });
    assert.strictEqual(`${h2h.t1Wins}-${h2h.t2Wins}`, '11-0');
  });

  t.test('form and head-to-head count a match stored twice once, and copies take no place in the last N', () => {
    const db = makeDb([]);
    const ins = db.prepare("INSERT INTO match_results VALUES (?, 'tennis', ?, ?, ?, '6-4 6-4', ?, ?)");
    // Newest first: Ana loses the last two, wins the two before.
    [[20, 'Eva Roe'], [21, 'Eva Roe'], [40, 'Ana Lopez'], [60, 'Ana Lopez']].forEach(([days, winner], i) => {
      for (const tour of ['atp', 'wta'])
        ins.run(`espn_${tour}_${i}`, 'Ana Lopez', 'Eva Roe', winner, `${tour} Madrid Open`, at(days));
    });
    const form = teamForm(db, { team: 'Ana Lopez', game: 'tennis', days: 365, limit: 3 });
    assert.deepStrictEqual(form.recent, ['L', 'L', 'W']);
    const h2h = headToHead(db, { team1: 'Ana Lopez', team2: 'Eva Roe', game: 'tennis', days: 365, limit: 3 });
    assert.strictEqual(`${h2h.t1Wins}-${h2h.t2Wins}`, '1-2');
    assert.strictEqual(getTennisRecentMomentum(db, 'Ana Lopez').streak, -2);
    const model = h2hSubModel(db, 'Ana Lopez', 'Eva Roe', 'saibro');
    assert.strictEqual(`${model.allWins1}-${model.allWins2}`, '2-2');
  });

  t.test('serve stats: a hyphen does not lose the history', () => {
    const db = makeDb([]);
    db.exec(`CREATE TABLE tennis_match_stats (player1 TEXT, player2 TEXT, date TEXT, surface TEXT,
      ${['p1', 'p2'].map((p) => ['ace', 'df', 'svpt', '1st_in', '1st_won', '2nd_won', 'sv_gms']
    .map((c) => `${p}_${c} INT`).join(', ')).join(', ')})`);
    const ins = db.prepare(`INSERT INTO tennis_match_stats VALUES
      (?, ?, ?, 'hard', 5, 2, 80, 50, 40, 15, 10, 1, 1, 80, 40, 20, 10, 10)`);
    for (let i = 0; i < 3; i++) ins.run('Felix Auger Aliassime', 'Ana Lopez', at(10 + i));
    for (let i = 0; i < 3; i++) ins.run('Ana Lopez', 'Felix Auger Aliassime', at(20 + i));
    const p = getPlayerServeProfile(db, 'Felix Auger-Aliassime', { minMatches: 5 });
    assert.strictEqual(p.matches, 6);
    assert.strictEqual(p.firstInPct, 0.5625); // (3 x 50 + 3 x 40) / (6 x 80)
  });
};
