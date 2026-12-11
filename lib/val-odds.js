'use strict';

/**
 * val-odds.js — Pinnacle series/map markets for the Valorant Lab header (display-only).
 * Never feeds tips, EV gates or stakes.
 */

const { nameMatches } = require('./name-match');
const { expandAlias } = require('./valorant-team-aliases');
const { devigEnsemble } = require('./devig');

// Aliases are applied before matching so 'FNC' meets 'Fnatic' while token-prefix still pairs 'G2' with 'G2 Esports'.
const valSame = (a, b) => nameMatches(expandAlias(a), expandAlias(b)).match;

const fairOf = (oddsA, oddsB) => devigEnsemble([oddsA, oddsB])?.probs?.[0] ?? null;

// Pinnacle handicap lines are from the home side; swap puts team1 on the away side, so its line flips too.
function orientHandicap(h, swap) {
  const oddsT1 = swap ? h.oddsAway : h.oddsHome;
  const oddsT2 = swap ? h.oddsHome : h.oddsAway;
  return { line: swap ? -h.line : h.line, oddsT1, oddsT2, fairT1: fairOf(oddsT1, oddsT2) };
}

const orientTotal = (r) => ({
  line: r.line, over: r.oddsOver, under: r.oddsUnder, fairOver: fairOf(r.oddsOver, r.oddsUnder),
});

// Pinnacle lists alternates in API order; the main line is the one priced closest to a coin flip (R24). It goes
// first and is flagged, so the UI and the AI prompt never present an alternate as the market line.
function mainFirst(lines, fairKey) {
  const dist = (l) => (l[fairKey] == null ? Infinity : Math.abs(l[fairKey] - 0.5));
  const main = lines.reduce((best, l) => (best == null || dist(l) < dist(best) ? l : best), null);
  if (!main || dist(main) === Infinity) return lines.map(l => ({ ...l, main: false }));
  return [{ ...main, main: true }, ...lines.filter(l => l !== main).map(l => ({ ...l, main: false }))];
}

// A rejected period leaves that period out instead of failing the whole block.
async function periodMarkets(matchupId, period, swap, getHandicaps, getTotals) {
  const [hs, ts] = await Promise.allSettled([getHandicaps(matchupId, period), getTotals(matchupId, period)]);
  const handicaps = hs.status === 'fulfilled'
    ? mainFirst((hs.value || []).map((h) => orientHandicap(h, swap)), 'fairT1') : null;
  const totals = ts.status === 'fulfilled' ? mainFirst((ts.value || []).map(orientTotal), 'fairOver') : null;
  if (!handicaps && !totals) return null;
  return { handicaps: handicaps || [], totals: totals || [] };
}

async function valMarkets({ matchupId, swap = false, bestOf = 3, getHandicaps, getTotals }) {
  const out = { series: { handicaps: [], totals: [] }, maps: {} };
  const series = await periodMarkets(matchupId, 0, swap, getHandicaps, getTotals);
  if (series) out.series = series;
  const positions = Array.from({ length: bestOf }, (_, i) => i + 1);
  const maps = await Promise.all(positions.map((p) => periodMarkets(matchupId, p, swap, getHandicaps, getTotals)));
  positions.forEach((p, i) => { if (maps[i]) out.maps[p] = maps[i]; });
  return out;
}

module.exports = { valSame, valMarkets };
