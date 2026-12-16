'use strict';
// lib/football-poisson-fit: team ratings adjusted for the strength of the opponents faced.
const { fitTeamRatings } = require('../lib/football-poisson-fit');

module.exports = async function (t) {
  await t.test('poisson fit: goals against a weak defense count for less than the raw ratio', () => {
    // A and B score 3 against Leaky and 1 against Mid; A just meets Leaky more often.
    // Raw goals/game rate A at 14/8 = 1.75x B; adjusted for the opponents, they are equal.
    const m = (home, away, hg, ag) => ({ home, away, hg, ag, league: 'L' });
    const matches = [];
    for (let i = 0; i < 3; i++) {
      for (let k = 0; k < 4; k++) matches.push(m('A', 'Leaky', 3, 1));
      for (let k = 0; k < 2; k++) matches.push(m('A', 'Mid', 1, 1));
      matches.push(m('B', 'Leaky', 3, 1));
      for (let k = 0; k < 5; k++) matches.push(m('B', 'Mid', 1, 1));
      matches.push(m('Leaky', 'A', 1, 1), m('Mid', 'A', 1, 1), m('Leaky', 'B', 1, 1), m('Mid', 'B', 1, 1));
    }
    const r = fitTeamRatings(matches, { L: { avg_home_goals: 1.75, avg_away_goals: 1.0 } });
    t.assert(r.A.attack_home / r.B.attack_home < 1.1, `A/B ${r.A.attack_home / r.B.attack_home}`);
    t.assert(r.Leaky.defense_away > r.Mid.defense_away, JSON.stringify([r.Leaky, r.Mid]));
    // Ratings are relative to the league's teams: their geometric mean is 1.
    const ah = Object.values(r).map((x) => x.attack_home);
    const gmean = Math.exp(ah.reduce((acc, x) => acc + Math.log(x), 0) / ah.length);
    t.assert(Math.abs(gmean - 1) < 1e-6, `geometric mean attack_home ${gmean}`);
  });

  await t.test('poisson fit: a promoted side is rated against its new division, not its old one', () => {
    // Up (3 teams) is the stronger division: Down's teams score less against the same opponents.
    // P won Down easily last season and is now an average side in Up.
    const m = (home, away, hg, ag, league) => ({ home, away, hg, ag, league });
    const matches = [];
    for (let i = 0; i < 8; i++) {
      matches.push(m('D1', 'Rel', 0, 1, 'Down'), m('Rel', 'D2', 1, 0, 'Up'));
      matches.push(m('P', 'D1', 3, 0, 'Down'), m('P', 'D2', 3, 0, 'Down'), m('D1', 'D2', 1, 1, 'Down'));
      matches.push(m('U1', 'U2', 1, 1, 'Up'), m('U2', 'Rel', 2, 0, 'Up'), m('Rel', 'U1', 0, 2, 'Up'));
    }
    for (let i = 0; i < 8; i++) matches.push(m('P', 'U1', 1, 1, 'Up'), m('U2', 'P', 1, 1, 'Up'));
    for (let i = 0; i < 4; i++) matches.push(m('Rel', 'D2', 2, 0, 'Down'));
    const leagues = { Up: { avg_home_goals: 1.2, avg_away_goals: 1.0 }, Down: { avg_home_goals: 1.4, avg_away_goals: 0.6 } };
    const r = fitTeamRatings(matches, leagues);
    // Raw ratio over its home games is ~2.1 (3 goals in Down, 1 in Up); in Up it scores like U1/U2.
    t.assert(r.P.attack_home < 1.5, `P attack_home ${r.P.attack_home}`);
  });
};
