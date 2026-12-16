'use strict';
/**
 * Opponent-adjusted football team ratings (multiplicative Poisson, Maher-style), split by venue,
 * fitted jointly across divisions.
 *
 *   λ_home = μHome(league) × attack_home(home) × defense_away(away)
 *   λ_away = μAway(league) × attack_away(away) × defense_home(home)
 *
 * Solved by fixed-point iteration: each rating is the team's goals over the goals the league baseline
 * would give it against the opponents it actually faced, so a soft schedule earns no credit.
 *
 * The league baselines μ are fitted too, not fixed at each league's average goals. With fixed averages
 * every division's average team came out at 1.0, so a side promoted from the Championship carried its
 * Championship dominance into Premier League games. Teams that played in two divisions inside the
 * window (promoted/relegated) put the divisions of a country on one scale. The returned ratings are
 * relative to the geometric mean of the teams currently in the same league (league of the team's last
 * game), which keeps predictFootball's λ = league average goals × rating × rating unchanged.
 * Backtest 2026-12-16 (4 cutoffs, Aug-Nov 2026): 1X2 log-loss better at every cutoff.
 */

const ITERATIONS = 60;
const KEYS = ['attack_home', 'defense_home', 'attack_away', 'defense_away'];

/**
 * @param {Array<{home, away, hg, ag, league}>} matches — chronological (the last game sets a team's league)
 * @param {Object<string, {avg_home_goals, avg_away_goals}>} leagues
 * @returns {Object<string, {attack_home, defense_home, attack_away, defense_away}>}
 */
function fitTeamRatings(matches, leagues) {
  const games = matches.filter((m) => leagues[m.league] && Number.isFinite(m.hg) && Number.isFinite(m.ag));
  const r = {};
  const currentLeague = {};
  const team = (t) => r[t] || (r[t] = { attack_home: 1, defense_home: 1, attack_away: 1, defense_away: 1 });
  for (const m of games) {
    team(m.home); team(m.away);
    currentLeague[m.home] = m.league; currentLeague[m.away] = m.league;
  }
  const mu = {};
  for (const k in leagues) mu[k] = { home: leagues[k].avg_home_goals, away: leagues[k].avg_away_goals };

  // Attacks and defenses are updated in alternating half-steps: updating both from the same old values
  // oscillates with period 2 instead of converging.
  const halfStep = (side) => {
    const acc = {};
    const a = (t) => acc[t] || (acc[t] = { hN: 0, hD: 0, wN: 0, wD: 0 });
    for (const m of games) {
      const M = mu[m.league];
      const h = r[m.home];
      const w = r[m.away];
      const ah = a(m.home);
      const aw = a(m.away);
      if (side === 'attack') {
        ah.hN += m.hg; ah.hD += M.home * w.defense_away;
        aw.wN += m.ag; aw.wD += M.away * h.defense_home;
      } else {
        ah.hN += m.ag; ah.hD += M.away * w.attack_away;
        aw.wN += m.hg; aw.wD += M.home * h.attack_home;
      }
    }
    for (const t in acc) {
      const x = acc[t];
      if (side === 'attack') {
        if (x.hD > 0) r[t].attack_home = x.hN / x.hD;
        if (x.wD > 0) r[t].attack_away = x.wN / x.wD;
      } else {
        if (x.hD > 0) r[t].defense_home = x.hN / x.hD;
        if (x.wD > 0) r[t].defense_away = x.wN / x.wD;
      }
    }
  };
  const baselineStep = () => {
    const acc = {};
    for (const m of games) {
      const a = acc[m.league] || (acc[m.league] = { hN: 0, hD: 0, aN: 0, aD: 0 });
      a.hN += m.hg; a.hD += r[m.home].attack_home * r[m.away].defense_away;
      a.aN += m.ag; a.aD += r[m.away].attack_away * r[m.home].defense_home;
    }
    for (const k in acc) {
      if (acc[k].hD > 0) mu[k].home = acc[k].hN / acc[k].hD;
      if (acc[k].aD > 0) mu[k].away = acc[k].aN / acc[k].aD;
    }
  };

  for (let it = 0; it < ITERATIONS; it++) {
    halfStep('attack');
    halfStep('defense');
    baselineStep();
  }

  // Relative to the teams now in the same league; the floor keeps a scoreless team from zeroing the mean.
  const logSum = {};
  for (const t in r) {
    const g = logSum[currentLeague[t]] || (logSum[currentLeague[t]] = { n: 0, s: Object.fromEntries(KEYS.map((k) => [k, 0])) });
    g.n++;
    for (const k of KEYS) g.s[k] += Math.log(Math.max(0.05, r[t][k]));
  }
  const out = {};
  for (const t in r) {
    const g = logSum[currentLeague[t]];
    out[t] = Object.fromEntries(KEYS.map((k) => [k, r[t][k] / Math.exp(g.s[k] / g.n)]));
  }
  return out;
}

module.exports = { fitTeamRatings };
