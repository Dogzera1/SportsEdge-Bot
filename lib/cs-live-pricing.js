'use strict';

/**
 * cs-live-pricing.js — pricing live-aware pra esports map-based (handicap + total maps).
 *
 * Apesar do nome legacy (criado pra CS first), é sport-agnostic: funciona pra
 * qualquer esport com séries Bo3/Bo5 onde pricing é derivado de pMap (P de
 * vencer um mapa). Reutilizado em CS, LoL, Valorant.
 *
 * Calcula distribuição de placares FINAIS condicionada ao placar atual da
 * série. Assume independência de maps (Markov pMap constante). Permite
 * pricing reagir ao estado in-play.
 *
 * Gap fechado (audit 2026-05-12): MT live shadow emite tips mas nenhuma
 * promovida pra real porque pMap pre-game stale durante live → pModel boundary
 * fica preso ~0.55 → falha gate <SPORT>_MARKET_TIP_MIN_PMODEL=0.55.
 *
 * Math: dada série Bo(N) e current score (s1, s2):
 *   - team1 wins série em final (N, s2+k) com k ∈ [0, t2Needed-1]
 *     probPath = C(t1Needed-1+k, k) * pMap^t1Needed * (1-pMap)^k
 *   - team2 wins série em final (s1+k, N) com k ∈ [0, t1Needed-1]
 *     probPath = C(t2Needed-1+k, k) * pMap^k * (1-pMap)^t2Needed
 *
 * Validation: pre-game (0,0) Bo3 pMap=0.55 → P(2-0)=0.3025 == pMap².
 * Live (1,0) Bo3 pMap=0.55 → P(2-0)=0.55 = pMap. ✓
 *
 * Interface compatível com lol-markets pra plug-and-play em scanMarkets.
 */

const { mapProbFromSeries } = require('./lol-series-model');

function _binomial(n, k) {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  let c = 1;
  for (let i = 0; i < k; i++) c = c * (n - i) / (i + 1);
  return c;
}

function _clamp01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, n));
}

/**
 * Final scores when the map being played has its own probability: `pMapCurrent` for that map only, `pMap` for the
 * ones after it, shifted by the momentum of the previous winner (same rule as lol-series-model.priceSeriesFromLiveMap).
 */
function _fromCurrentMap(pMapCurrent, pMap, momentum, N, score1, score2) {
  const out = {};
  const play = (a, b, pWin, reach) => {
    for (const [won1, p] of [[true, pWin], [false, 1 - pWin]]) {
      const s1 = a + (won1 ? 1 : 0);
      const s2 = b + (won1 ? 0 : 1);
      if (s1 === N || s2 === N) { out[`${s1}-${s2}`] = (out[`${s1}-${s2}`] || 0) + reach * p; continue; }
      const next = Math.max(0.05, Math.min(0.95, pMap + (won1 ? momentum : -momentum)));
      play(s1, s2, next, reach * p);
    }
  };
  play(score1, score2, pMapCurrent, 1);
  return out;
}

/**
 * Distribuição de placares FINAIS condicionada ao placar atual.
 *
 * @param {number} pMap   P(team1 vence um mapa)
 * @param {number} bestOf 1, 3 ou 5
 * @param {object} opts   { score1, score2 } — placar atual (default 0,0); { pMapCurrent, momentum } — live
 *   probability of the map in play, when there is one (momentum only counts there)
 * @returns {Record<string, number>}
 */
function mapScoreDistribution(pMap, bestOf, opts = {}) {
  const p = _clamp01(pMap);
  const q = 1 - p;
  const bo = Number(bestOf) || 1;
  const score1 = Math.max(0, Number(opts.score1) || 0);
  const score2 = Math.max(0, Number(opts.score2) || 0);

  if (bo <= 1) {
    if (score1 >= 1) return { '1-0': 1 };
    if (score2 >= 1) return { '0-1': 1 };
    return { '1-0': p, '0-1': q };
  }

  const N = Math.ceil(bo / 2);
  const t1Needed = N - score1;
  const t2Needed = N - score2;

  // Edge cases: série já decidida ou inválida.
  if (t1Needed <= 0 && t2Needed <= 0) return {};
  if (t1Needed <= 0) return { [`${N}-${score2}`]: 1 };
  if (t2Needed <= 0) return { [`${score1}-${N}`]: 1 };
  if (Number.isFinite(opts.pMapCurrent)) {
    return _fromCurrentMap(_clamp01(opts.pMapCurrent), p, Number(opts.momentum) || 0, N, score1, score2);
  }

  const out = {};
  // team1 wins série: needs t1Needed mais; team2 gets 0..t2Needed-1 maps adicionais
  for (let k = 0; k < t2Needed; k++) {
    const finalT2 = score2 + k;
    // Path: nos próximos (t1Needed-1 + k) maps, team2 wins exatamente k;
    // último map team1 wins (locks série).
    const n = t1Needed - 1 + k;
    const probPath = _binomial(n, k) * Math.pow(p, t1Needed) * Math.pow(q, k);
    out[`${N}-${finalT2}`] = probPath;
  }
  // team2 wins série: symmetric
  for (let k = 0; k < t1Needed; k++) {
    const finalT1 = score1 + k;
    const n = t2Needed - 1 + k;
    const probPath = _binomial(n, k) * Math.pow(p, k) * Math.pow(q, t2Needed);
    out[`${finalT1}-${N}`] = probPath;
  }
  return out;
}

function handicapProb(pMap, bestOf, line, opts = {}) {
  const dist = mapScoreDistribution(pMap, bestOf, opts);
  const L = Number(line);
  if (!Number.isFinite(L)) return { team1: NaN, team2: NaN };
  let pTeam1 = 0;
  for (const [label, prob] of Object.entries(dist)) {
    const [s1, s2] = label.split('-').map(Number);
    if ((s1 - s2) + L > 0) pTeam1 += prob;
  }
  return { team1: pTeam1, team2: 1 - pTeam1 };
}

function totalMapsProb(pMap, bestOf, line, opts = {}) {
  const dist = mapScoreDistribution(pMap, bestOf, opts);
  const L = Number(line);
  if (!Number.isFinite(L)) return { over: NaN, under: NaN };
  let over = 0;
  for (const [label, prob] of Object.entries(dist)) {
    const [s1, s2] = label.split('-').map(Number);
    if ((s1 + s2) > L) over += prob;
  }
  return { over, under: 1 - over };
}

function seriesWinProb(pMap, bestOf, opts = {}) {
  const dist = mapScoreDistribution(pMap, bestOf, opts);
  const N = Math.ceil(Number(bestOf) / 2);
  let p = 0;
  for (const [label, prob] of Object.entries(dist)) {
    const [s1] = label.split('-').map(Number);
    if (s1 === N) p += prob;
  }
  return p;
}

/**
 * Map probability behind a series probability that already carries the current score (e.g. read off a live series
 * price). Going through lol-series-model.mapProbFromSeries, which assumes 0-0, would count the score twice.
 */
function mapProbFromLiveSeries(pSeries, bestOf, opts = {}) {
  const target = _clamp01(pSeries);
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (seriesWinProb(mid, bestOf, opts) < target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Map probability behind a series one: past 0-0 the live inversion, else the pre-match one with momentum. */
function mapProbForScore(pSeries, bestOf, { isLive = false, score1, score2, momentum = 0 } = {}) {
  const started = isLive && (Number(score1) || 0) + (Number(score2) || 0) > 0;
  return started
    ? mapProbFromLiveSeries(pSeries, bestOf, { score1, score2 })
    : mapProbFromSeries(pSeries, bestOf, { momentum });
}

module.exports = {
  mapScoreDistribution, handicapProb, totalMapsProb, seriesWinProb, mapProbFromLiveSeries, mapProbForScore,
};
