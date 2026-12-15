'use strict';
// lib/football-poisson-fit: team ratings adjusted for the strength of the opponents faced.
const { fitTeamRatings } = require('../lib/football-poisson-fit');

module.exports = async function (t) {
  await t.test('poisson fit: goals against a weak defense count for less than the raw ratio', () => {
    // A scored 3 at home, but only ever against Leaky, who concedes 3 to everyone.
    // B scored 1.5 at home against Solid-ish opponents. Raw ratios would rate A at 2x B.
    const m = (home, away, hg, ag) => ({ home, away, hg, ag, league: 'L' });
    const matches = [];
    for (let i = 0; i < 6; i++) {
      matches.push(m('A', 'Leaky', 3, 1));
      matches.push(m('B', 'Mid', 2, 1));
      matches.push(m('C', 'Leaky', 3, 1));
      matches.push(m('D', 'Mid', 1, 1));
      matches.push(m('Mid', 'A', 1, 1), m('Mid', 'B', 1, 1), m('Leaky', 'C', 1, 1), m('Leaky', 'D', 1, 1));
    }
    const leagues = { L: { avg_home_goals: 1.75, avg_away_goals: 1.0 } };
    const r = fitTeamRatings(matches, leagues);
    const rawA = 3 / 1.75;
    t.assert(r.A.attack_home < rawA, `fitted ${r.A.attack_home} vs raw ${rawA}`);
    t.assert(r.Leaky.defense_away > r.Mid.defense_away, JSON.stringify([r.Leaky, r.Mid]));
    // Product of the two sides reproduces the league's home goals on average.
    const ah = Object.values(r).map((x) => x.attack_home);
    t.assert(Math.abs(ah.reduce((a, b) => a + b, 0) / ah.length - 1) < 1e-6, `mean attack_home ${ah}`);
  });
};
