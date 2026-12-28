'use strict';
// extension/auge-assist/reader: which card on the auge page is the followed game, and which odd is the chosen bet.
const assert = require('assert');
const R = require('../extension/auge-assist/reader');

const card = (team1, team2, league = 'Índia U21 RFDL', outcomes = []) => ({ team1, team2, league, status: '', score: [0, 0], outcomes });
const wanted = { team1: 'United SC', team2: 'Punjab FC', league: 'India - Development League U21' };
const under = (market, odds) => Object.entries(odds).map(([name, odd]) => ({ market, name, odd }));
const india = card('United Sports Club', 'Punjab FC', undefined, [...under('1x2', { 1: 25, empate: 12, 2: 1.02 }),
  ...under('Hipótese dupla', { '1 ou empate': 8.5, 'empate ou 2': null }), ...under('Total', { 'mais de 4.5': 1.95 }),
  ...under('Handicap', { '1 (2.5)': 2.25, '2 (-2.5)': 1.55 })]);
const series = { ...card('Lynn Vision', 'Wept', 'Counter-Strike 2 VOID Masters', [...under('Vencedor', { 1: 1.08, 2: 6.4 }),
  ...under('Mapa 1 - vencedor', { 1: 1.25, 2: 3.4 }), ...under('Mapa 2 - vencedor', { 1: 1.16, 2: 4.4 }),
  ...under('Mapa 2 - ronda handicap', { '1 (-3.5)': 1.9, '2 (3.5)': 1.8 }), ...under('Mapa 2 - total de rondas', { 'mais de 21.5': 1.7 })]),
status: '2º mapa', score: [3, 1, 0, 1] };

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
  t.test('auge-reader: the same "1" and "2" are told apart by the title over them', () => {
    const odd = (key, swapped = false) => R.oddOf({ card: series, swapped }, key, 'cs').odd;
    assert.deepStrictEqual(['live|moneyline||team1', 'live1|moneyline||team1', '2|moneyline||team2', 'live2|spread|-3.5|team1',
      'live2|total|21.5|over'].map((k) => odd(k)), [1.08, 1.25, 4.4, 1.9, 1.7]);
    assert.strictEqual(odd('live2|spread|3.5|team1', true), 1.8);
    assert.strictEqual(odd('live3|moneyline||team1'), undefined);
    const repeated = { ...series, outcomes: [...series.outcomes, ...under('Vencedor', { 1: 2 })] };
    assert.strictEqual(R.oddOf({ card: repeated, swapped: false }, '0|moneyline||team1', 'cs').problem, 'not_shown');
  });
  t.test('auge-reader: maps and rounds of a CS card, and none when the page is between two states', () => {
    assert.deepStrictEqual(R.mapScore({ card: series, swapped: false }), { m1: 0, m2: 1, r1: 3, r2: 1 });
    assert.deepStrictEqual(R.mapScore({ card: series, swapped: true }), { m1: 1, m2: 0, r1: 1, r2: 3 });
    assert.strictEqual(R.mapScore({ card: { ...series, status: '1º mapa' }, swapped: false }), null);
    assert.strictEqual(R.mapScore({ card: { ...series, score: [] }, swapped: false }), null);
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
