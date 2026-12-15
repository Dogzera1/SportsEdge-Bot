'use strict';
/**
 * Opponent-adjusted football team ratings (multiplicative Poisson, Maher-style), split by venue.
 *
 *   λ_home = avgHome(league) × attack_home(home) × defense_away(away)
 *   λ_away = avgAway(league) × attack_away(away) × defense_home(home)
 *
 * Solved by fixed-point iteration: each rating is the team's goals over the goals the league
 * average would give it against the opponents it actually faced. Raw goals/league-avg ratios
 * (the previous trainer) credit a team for a soft schedule; this does not.
 */

const ITERATIONS = 30;

/**
 * @param {Array<{home, away, hg, ag, league}>} matches
 * @param {Object<string, {avg_home_goals, avg_away_goals}>} leagues
 * @returns {Object<string, {attack_home, defense_home, attack_away, defense_away}>}
 */
function fitTeamRatings(matches, leagues) {
  const games = matches.filter((m) => leagues[m.league] && Number.isFinite(m.hg) && Number.isFinite(m.ag));
  const r = {};
  const team = (t) => r[t] || (r[t] = { attack_home: 1, defense_home: 1, attack_away: 1, defense_away: 1 });
  for (const m of games) { team(m.home); team(m.away); }

  // Attacks and defenses are updated in alternating half-steps: updating both from the same old values
  // oscillates with period 2 instead of converging.
  const halfStep = (side) => {
    const acc = {};
    const a = (t) => acc[t] || (acc[t] = { hN: 0, hD: 0, wN: 0, wD: 0 });
    for (const m of games) {
      const L = leagues[m.league];
      const h = r[m.home];
      const w = r[m.away];
      const ah = a(m.home);
      const aw = a(m.away);
      if (side === 'attack') {
        ah.hN += m.hg; ah.hD += L.avg_home_goals * w.defense_away;
        aw.wN += m.ag; aw.wD += L.avg_away_goals * h.defense_home;
      } else {
        ah.hN += m.ag; ah.hD += L.avg_away_goals * w.attack_away;
        aw.wN += m.hg; aw.wD += L.avg_home_goals * h.attack_home;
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

  for (let it = 0; it < ITERATIONS; it++) {
    halfStep('attack');
    halfStep('defense');
    // Ratings are only defined up to a scale shared by each attack/defense pair: pin mean attack to 1.
    const ts = Object.keys(r);
    const mAH = ts.reduce((s, t) => s + r[t].attack_home, 0) / ts.length;
    const mAA = ts.reduce((s, t) => s + r[t].attack_away, 0) / ts.length;
    for (const t of ts) {
      r[t].attack_home /= mAH; r[t].defense_away *= mAH;
      r[t].attack_away /= mAA; r[t].defense_home *= mAA;
    }
  }
  return r;
}

module.exports = { fitTeamRatings };
