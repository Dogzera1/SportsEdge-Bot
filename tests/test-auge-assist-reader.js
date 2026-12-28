'use strict';
// extension/auge-assist/reader: which card on the auge page is the followed game, and which odd is the chosen bet.
const assert = require('assert');
const R = require('../extension/auge-assist/reader');

const card = (team1, team2, league = 'Índia U21 RFDL', outcomes = []) => ({ team1, team2, league, status: '', score: [0, 0], outcomes });
const wanted = { team1: 'United SC', team2: 'Punjab FC', league: 'India - Development League U21' };
const india = card('United Sports Club', 'Punjab FC', undefined, [{ name: '1', odd: 25 }, { name: 'empate', odd: 12 },
  { name: '2', odd: 1.02 }, { name: '1 ou empate', odd: 8.5 }, { name: 'empate ou 2', odd: null }, { name: 'mais de 4.5', odd: 1.95 },
  { name: '1 (2.5)', odd: 2.25 }, { name: '2 (-2.5)', odd: 1.55 }]);

module.exports = function (t) {
  t.test('auge-reader: finds the game under another spelling and tells swapped sides', () => {
    assert.strictEqual(R.pick([card('Uniao Do Nzinga', 'Alto Zambeze'), india], wanted).card, india);
    assert.strictEqual(R.pick([card('Punjab FC', 'United Sports Club')], wanted).swapped, true);
    assert.ok(R.sameTeam('A. Fils', 'Arthur Fils') && !R.sameTeam('Newcastle United', 'Manchester United'));
  });
  t.test('auge-reader: a video game, women or youth side is never taken for the club', () => {
    const w = { team1: 'Arsenal', team2: 'Chelsea', league: 'England - Premier League' };
    for (const c of [card('Arsenal FC (E)', 'Chelsea FC (E)', 'eFutebol England FA Cup (12 min play)'),
      card('Arsenal', 'Chelsea', 'Inglaterra WSL Women'), card('Arsenal U21', 'Chelsea U21', 'Inglaterra PL2')]) {
      assert.strictEqual(R.pick([c], w).problem, 'not_found', c.league);
    }
  });
  t.test('auge-reader: two cards that fit give none', () => {
    assert.strictEqual(R.pick([india, { ...india }], wanted).problem, 'ambiguous');
    assert.strictEqual(R.pick([], wanted).problem, 'no_cards');
  });
  t.test('auge-reader: each bet reads its own odd, with the sides and the handicap sign of the page', () => {
    const odd = (key, swapped = false, sport = 'football') => R.oddOf({ card: india, swapped }, key, sport);
    assert.deepStrictEqual([odd('live|moneyline||team1').odd, odd('live|moneyline||draw').odd, odd('live|total|4.5|over').odd,
      odd('live|double_chance||team1_draw').odd], [25, 12, 1.95, 8.5]);
    assert.deepStrictEqual([odd('0|spread|2.5|team1').odd, odd('0|spread|2.5|team2').odd], [2.25, 1.55]);
    assert.deepStrictEqual([odd('0|moneyline||team1', true).odd, odd('0|spread|-2.5|team1', true).odd,
      odd('0|double_chance||team2_draw', true).odd], [1.02, 1.55, 8.5]);
  });
  t.test('auge-reader: a handicap label keeps its side and sign, whichever comes first on the page', () => {
    assert.deepStrictEqual(['(-1) 1', '2(1)', '(0) 1', '(2.5)2', '1 ou empate', 'mais de 4.5'].map(R.labelName),
      ['1 (-1)', '2 (1)', '1 (0)', '2 (2.5)', '1 ou empate', 'mais de 4.5']);
  });
  t.test('auge-reader: a repeated label, or a draw outside football, gives no odd', () => {
    const moneyline = (names, sport) => R.oddOf({ swapped: false, card: card('A B', 'C D', '', names.map((name) => ({ name, odd: 2 }))) },
      '0|moneyline||team1', sport);
    assert.strictEqual(moneyline(['1', '2'], 'basket').odd, 2);
    assert.strictEqual(moneyline(['1', 'empate', '2'], 'basket').problem, 'not_shown');
    assert.strictEqual(moneyline(['1', '2', '1', '2'], 'tennis').problem, 'not_shown');
  });
  t.test('auge-reader: closed, missing, first-half and unit-less lines give no odd', () => {
    const problem = (key, sport = 'football') => R.oddOf({ card: india, swapped: false }, key, sport).problem;
    assert.deepStrictEqual([problem('live|double_chance||team2_draw'), problem('live|total|3.5|over'), problem('1|moneyline||team1'),
      problem('live|btts||yes'), problem('0|total|4.5|over', 'tennis')], ['closed', 'not_shown', 'not_shown', 'not_shown', 'not_shown']);
  });
  t.test('auge-reader: minute from the status, added time held at the end of the half', () => {
    assert.deepStrictEqual(['39′ 1ª parte', '47′ 1ª parte', 'Intervalo', '45+2′ 1ª parte', '93′ 2ª parte', '1ª parte'].map(R.minuteOf),
      [39, 45, 45, 45, 90, null]);
  });
};
