'use strict';
const assert = require('assert');
const { decidePickResult } = require('../lib/settle-pick');

module.exports = function (t) {
  t.test('a winning pick spelled differently by the results feed is a win, not a loss', () => {
    const r = decidePickResult('cs', 'NAVI', 'Natus Vincere', 'NAVI', 'FaZe');
    assert.strictEqual(r.result, 'win');
  });

  t.test('a pick that the feed spells in a way no table knows is quarantined, never a loss', () => {
    const r = decidePickResult('basket', 'Phoenix Suns', 'PHX Sunz', 'Phoenix Suns', 'Denver Nuggets');
    assert.strictEqual(r.result, null);
  });

  t.test('a loss needs the winner to be recognised as the other team', () => {
    const r = decidePickResult('basket', 'Phoenix Suns', 'Denver Nuggets', 'Phoenix Suns', 'Denver Nuggets');
    assert.strictEqual(r.result, 'loss');
  });

  t.test('football 1X2: a draw loses a team pick (tip #162 Midtjylland, quarantined before)', () => {
    const r = decidePickResult('football', 'Midtjylland', 'Draw', 'Midtjylland', 'Hajduk Split');
    assert.strictEqual(r.result, 'loss');
  });

  t.test('football 1X2: an Empate pick wins on Draw and loses on a team win', () => {
    assert.strictEqual(decidePickResult('football', 'Empate', 'Draw', 'Braga', 'Porto').result, 'win');
    assert.strictEqual(decidePickResult('football', 'Empate', 'Porto', 'Braga', 'Porto').result, 'loss');
  });

  t.test('a draw outside football stays in quarantine (an MMA draw usually refunds)', () => {
    assert.strictEqual(decidePickResult('mma', 'Jon Jones', 'Draw', 'Jon Jones', 'Stipe Miocic').result, null);
  });

  t.test('LA and Los Angeles are the same NBA team', () => {
    const r = decidePickResult('basket', 'Los Angeles Clippers', 'LA Clippers', 'Los Angeles Clippers', 'Utah Jazz');
    assert.strictEqual(r.result, 'win');
  });

  t.test('accents do not turn a football win into a loss', () => {
    const r = decidePickResult('football', 'Leganes', 'Leganés', 'Leganes', 'Eibar');
    assert.strictEqual(r.result, 'win');
  });

  t.test('an academy roster winning is not a win for the main team', () => {
    const r = decidePickResult('lol', 'T1', 'T1 Academy', 'T1', 'Gen.G');
    assert.notStrictEqual(r.result, 'win');
  });
};
