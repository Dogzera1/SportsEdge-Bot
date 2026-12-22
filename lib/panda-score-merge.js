'use strict';
// Copies PandaScore series data onto a Pinnacle match. The two feeds can list the teams in opposite order.

const _sameTeam = (a, b) => a.includes(b) || b.includes(a);

/** 'same' | 'swapped' | null: how match b's teams line up with match a's. */
function teamOrder(a, b, normTeam) {
  const a1 = normTeam(a.team1), a2 = normTeam(a.team2);
  const b1 = normTeam(b.team1), b2 = normTeam(b.team2);
  // An empty name is a substring of every team.
  if (!a1 || !a2 || !b1 || !b2) return null;
  if (_sameTeam(a1, b1) && _sameTeam(a2, b2)) return 'same';
  if (_sameTeam(a1, b2) && _sameTeam(a2, b1)) return 'swapped';
  return null;
}

/** Fills format, league slug, PandaScore id and score on oddsMatch; score1 stays oddsMatch.team1's. */
function mergePandaMatch(oddsMatch, pandaMatches, normTeam) {
  for (const ps of pandaMatches) {
    const order = teamOrder(oddsMatch, ps, normTeam);
    if (!order) continue;
    oddsMatch.format = ps.format || oddsMatch.format;
    oddsMatch.leagueSlug = ps.leagueSlug || '';
    oddsMatch._psId = ps._psId || null;
    oddsMatch.score1 = order === 'same' ? ps.score1 : ps.score2;
    oddsMatch.score2 = order === 'same' ? ps.score2 : ps.score1;
    return;
  }
}

module.exports = { teamOrder, mergePandaMatch };
