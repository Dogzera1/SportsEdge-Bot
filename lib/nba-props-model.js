'use strict';

/**
 * nba-props-model.js — over/under probability of an NBA player's points and rebounds.
 *
 * Expected value = projected minutes × rate per minute × what the opponent allows. Minutes and rate weigh recent
 * games more; the rate is pulled to the league's when the player has few minutes. The count around that value is
 * negative binomial.
 * Constants fitted on 2025-26 and checked on 2026-27 (node scripts/nba-props-eval.js): it beats the season average by
 * a little in both seasons. Known limits: above 8 rebounds, P(over) comes out 2 to 4 points too low,
 * and with a rotation team-mate out the others beat the forecast, which is why lib/nba-props skips those games.
 */

const STATS = {
  pts: { minuteHalfLife: 3, rateHalfLife: 30, ratePrior: 30, oppGames: 10, a: 2.5, b: 0.07 },
  reb: { minuteHalfLife: 3, rateHalfLife: 30, ratePrior: 60, oppGames: 10, a: 1.3, b: 0.02 },
};
const MIN_GAMES = 8;
const HISTORY_GAMES = 60;

/** games: the player's games with minutes > 0, oldest first. Null when there are too few. */
function expectedValue(games, stat, { leagueRate, oppFactor }, c = STATS[stat]) {
  if (games.length < MIN_GAMES) return null;
  const last = games.slice(-HISTORY_GAMES);
  let wm = 0, minutes = 0, rateStat = 0, rateMin = 0;
  for (let i = 0; i < last.length; i++) {
    const ago = last.length - 1 - i;
    const w = 0.5 ** (ago / c.minuteHalfLife), v = 0.5 ** (ago / c.rateHalfLife);
    wm += w; minutes += w * last[i].minutes;
    rateStat += v * last[i][stat]; rateMin += v * last[i].minutes;
  }
  const rate = (rateStat + c.ratePrior * leagueRate) / (rateMin + c.ratePrior);
  return { minutes: minutes / wm, mean: (minutes / wm) * rate * oppFactor };
}

/** P(count > line) for a half line; variance = a·mean + b·mean². */
function probOver(mean, line, { a, b }) {
  const variance = Math.max(a * mean + b * mean * mean, mean * 1.0001);
  const p = mean / variance, r = (mean * p) / (1 - p);
  let pmf = p ** r, cdf = 0;
  for (let k = 0; k < line; k++) {
    cdf += pmf;
    pmf *= ((k + r) / (k + 1)) * (1 - p);
  }
  return 1 - cdf;
}

/** Running league and per-opponent totals; add games in date order and only ask about later ones. */
function createLeague() {
  const total = { minutes: 0, teamGames: 0, pts: 0, reb: 0 }, allowed = new Map();
  return {
    add(rows) {
      for (const team of new Set(rows.map((r) => r.team))) {
        const mine = rows.filter((r) => r.team === team);
        const opp = allowed.get(mine[0].opp) || { games: 0, pts: 0, reb: 0 };
        for (const r of mine) {
          total.minutes += r.minutes; total.pts += r.pts; total.reb += r.reb; opp.pts += r.pts; opp.reb += r.reb;
        }
        total.teamGames++; opp.games++;
        allowed.set(mine[0].opp, opp);
      }
    },
    context(oppTeam, stat, c = STATS[stat]) {
      const avg = total[stat] / total.teamGames, o = allowed.get(oppTeam) || { games: 0, [stat]: 0 };
      return { leagueRate: total[stat] / total.minutes,
        oppFactor: (o[stat] + c.oppGames * avg) / ((o.games + c.oppGames) * avg) };
    },
  };
}

module.exports = { STATS, MIN_GAMES, expectedValue, probOver, createLeague };
