'use strict';
// Which row of a Pinnacle cache is this match. The caches are searched by team names coming from other feeds, so a name
// can also be part of another team's ("Spirit" / "Spirit Academy") and the same pair can be listed twice.

const { nameMatches } = require('./name-match');

const START_WINDOW_MS = 36 * 3600e3; // feeds disagree on delayed starts by hours, not by days
const OTHER_LISTING = /\bgc\b|\(/i; // women's esports squads and special listings: "Torino (Corners)"

function nameScore(a, b) {
  if (OTHER_LISTING.test(a) !== OTHER_LISTING.test(b)) return 0;
  const m = nameMatches(a, b, { minSubstrScore: 0.3 });
  return m.match ? m.score : 0;
}

/**
 * Best row of the pair: full names over partial ones, then the closest start.
 * @param {Array<{team1: string, team2: string, time?: string}>} rows
 * @param {string} [start] ISO start of the match; rows more than 36h away are another match
 * @returns {{row: object, swapped: boolean}|null} swapped: the row lists the teams the other way round
 */
function findMatchupRow(rows, team1, team2, start) {
  const startMs = Date.parse(start || '');
  let best = null;
  for (const row of rows) {
    const direct = nameScore(row.team1, team1) * nameScore(row.team2, team2);
    const crossed = nameScore(row.team1, team2) * nameScore(row.team2, team1);
    const score = Math.max(direct, crossed);
    if (!score) continue;
    const gap = Math.abs(Date.parse(row.time || '') - startMs);
    if (gap > START_WINDOW_MS) continue;
    const distance = Number.isFinite(gap) ? gap : START_WINDOW_MS;
    if (best && (score < best.score || (score === best.score && distance >= best.distance))) continue;
    best = { row, swapped: crossed > direct, score, distance };
  }
  return best && { row: best.row, swapped: best.swapped };
}

module.exports = { findMatchupRow };
