'use strict';
// lib/tennis-match: siblings share a surname; a different first name is a different player.
const { tennisSinglePlayerNameMatch: same } = require('../lib/tennis-match');

module.exports = function (t) {
  t.test('siblings with different first names never match', () => {
    for (const [a, b] of [['Alexander Zverev', 'Mischa Zverev'], ['Venus Williams', 'Serena Williams'],
      ['Karolina Pliskova', 'Kristyna Pliskova'], ['Francisco Cerundolo', 'Juan Manuel Cerundolo'],
      ['Ka. Pliskova', 'Kr. Pliskova']])
      t.assert(!same(a, b), `${a} ~ ${b}`);
  });

  t.test('initials, "Last, First" and reversed names still match', () => {
    for (const [a, b] of [['A. Zverev', 'Alexander Zverev'], ['Zverev, Alexander', 'Alexander Zverev'],
      ['Qinwen Zheng', 'Zheng Qinwen'], ['J. Sinner', 'Jannik Sinner'], ['Sinner', 'Jannik Sinner']])
      t.assert(same(a, b), `${a} !~ ${b}`);
  });
};
