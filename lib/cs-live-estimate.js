'use strict';

/**
 * cs-live-estimate.js — fair chances of a CS2 series in play, for the Auge Assist panel. Not for emitting tips.
 *
 * Start: Pinnacle's closing prices without the margin, of the series and of each map. The maps are moved together until
 * they reproduce the series price. Then the score: rounds of the map being played (lib/cs-rounds-model) and maps won.
 * What it cannot see: side (CT or T), money and players alive. One round is worth more or less than it assumes.
 */

const { closingOdds, pinnacleLegs } = require('./fair-close');
const { devigEnsemble } = require('./devig');
const { mapProbFromSeries } = require('./lol-series-model');
const { roundDiffParams, roundTotalParams, coverProb, overProb } = require('./cs-rounds-model');

const MIN_P = 0.01; // beyond this an odd says more about the margin than about the game
const LINES_AROUND = 12;

const _logit = (p) => Math.log(p / (1 - p));
const _shift = (p, by) => 1 / (1 + Math.exp(-(_logit(p) + by)));

/** P(team1 wins the series): maps[i] is its chance on map i + 1. */
function seriesChance(maps, won1, won2, need) {
  if (won1 === need) return 1;
  if (won2 === need) return 0;
  const p = maps[won1 + won2];
  return p * seriesChance(maps, won1 + 1, won2, need) + (1 - p) * seriesChance(maps, won1, won2 + 1, need);
}

/** → { need, maps: [chance of team1 on each map, before the game] } or { reason }. */
function closingMaps(db, { matchupId, startAt }) {
  const winner = (period) => {
    const { type, legs } = pinnacleLegs({ kind: 'moneyline', side: 'team1', line: null, threeWay: false, swapped: false });
    const close = closingOdds(db, matchupId, period, type, legs, startAt);
    return close ? devigEnsemble(close.odds)?.probs?.[0] ?? null : null;
  };
  const series = winner(0);
  const maxLine = db.prepare(`SELECT MAX(line) AS line FROM pinnacle_odds WHERE matchup_id = ? AND period = 0
    AND type = 'total' AND captured_at <= ?`).get(matchupId, startAt)?.line;
  const bestOf = maxLine >= 3.5 ? 5 : maxLine >= 2 ? 3 : null;
  if (!(series > 0 && series < 1) || !bestOf) return { reason: 'no_price' };
  const usual = mapProbFromSeries(series, bestOf);
  const raw = Array.from({ length: bestOf }, (_, i) => winner(i + 1) ?? usual);
  const need = (bestOf + 1) / 2;
  let [lo, hi] = [-3, 3];
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (seriesChance(raw.map((p) => _shift(p, mid)), 0, 0, need) < series) lo = mid; else hi = mid;
  }
  return { need, maps: raw.map((p) => _shift(p, (lo + hi) / 2)) };
}

/** game: { matchupId, startAt, team1, team2, state: { maps: [won1, won2], rounds: [r1, r2] } }. Same shape as football's. */
function liveSelections(db, game) {
  const none = (reason) => ({ reason, selections: [] });
  const close = closingMaps(db, game);
  if (close.reason) return none(close.reason);
  const { maps: [won1, won2], rounds: [score1, score2] } = game.state;
  if (won1 >= close.need || won2 >= close.need) return none('over');
  const now = won1 + won2;
  const { margins } = roundDiffParams(close.maps[now], { score1, score2, sport: 'cs' });
  if (margins.size < 2) return none('map_over');
  const { totals } = roundTotalParams(close.maps[now], { score1, score2, sport: 'cs' });
  const chances = [...close.maps];
  chances[now] = coverProb(margins, 0);

  const all = [];
  const twoWay = (period, market, line, group, [name1, name2], p) => {
    const sides = market === 'total' ? ['over', 'under'] : ['team1', 'team2'];
    all.push({ period, market, line, group, side: sides[0], pick: name1, pFair: p },
      { period, market, line, group, side: sides[1], pick: name2, pFair: 1 - p });
  };
  const teams = [game.team1, game.team2];
  const signed = (n) => (n > 0 ? `+${n}` : String(n));
  twoWay(0, 'moneyline', null, 'Vencedor', teams, seriesChance(chances, won1, won2, close.need));
  chances.forEach((p, i) => { if (i >= now) twoWay(i + 1, 'moneyline', null, `Mapa ${i + 1} · Vencedor`, teams, p); });
  for (let line = -LINES_AROUND + 0.5; line < LINES_AROUND; line++) {
    twoWay(now + 1, 'spread', line, `Mapa ${now + 1} · Handicap de rounds`,
      [`${teams[0]} ${signed(line)}`, `${teams[1]} ${signed(-line)}`], coverProb(margins, line));
  }
  for (let line = score1 + score2 + 0.5; line < 36; line++) {
    twoWay(now + 1, 'total', line, `Mapa ${now + 1} · Total de rounds`, [`Mais de ${line}`, `Menos de ${line}`],
      overProb(totals, line));
  }
  return { selections: all.filter((s) => s.pFair >= MIN_P && s.pFair <= 1 - MIN_P)
    .map((s) => ({ key: `live${s.period || ''}|${s.market}|${s.line ?? ''}|${s.side}`, ...s })) };
}

module.exports = { liveSelections, closingMaps, seriesChance };
