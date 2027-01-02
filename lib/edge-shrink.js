'use strict';

/**
 * edge-shrink.js — anchor a model probability toward the devigged FAIR (market)
 * probability to counter ADVERSE SELECTION.
 *
 * Problem (audit 2026-05-29): the MT scanner computes EV = pModel × RAW_odd − 1
 * and the gate promotes the highest EV. When the model is overconfident in a
 * sub-segment, EV inflates BECAUSE of the overconfidence (not edge), so the gate
 * systematically selects the model's worst calls. Confirmed corr(EV,ROI) tennis
 * −0.48 / totalGames −0.82.
 *
 * Fix: shrink the model toward the market's fair line before computing EV.
 *   p_used = pFair + shrink·(pModel − pFair)
 *     shrink = 1 → trust model fully (current behavior, NO-OP)
 *     shrink = 0 → pure market follower (no edge over the book → no bets fire)
 *     shrink ∈ (0,1) → overconfident high-EV picks shrink the MOST.
 *
 * Used by lib/tennis-market-scanner.js (emission) and the read-only
 * /admin/edge-shrink-fit endpoint (backtest on market_tips_shadow).
 */

const { devigEnsemble } = require('./devig');

/**
 * @param {number} pModel — calibrated model probability for the side
 * @param {number} pFair  — devigged fair probability for the SAME side
 * @param {number} shrink — ∈ [0,1]; ≥1 or non-finite → no-op (trust model)
 * @returns {number} p_used
 */
function applyEdgeShrink(pModel, pFair, shrink) {
  const pm = Number(pModel);
  if (!Number.isFinite(pm)) return pModel; // bad model prob → pass through untouched
  if (pFair == null) return pm;            // null/undefined fair → no-op (Number(null)===0 footgun)
  const pf = Number(pFair);
  let s = Number(shrink);
  if (!Number.isFinite(pf) || !Number.isFinite(s)) return pm; // no fair or bad shrink → trust model
  if (s >= 1) return pm;      // no-op (default)
  if (s < 0) s = 0;           // clamp → pure market
  return pf + s * (pm - pf);
}

// Football's Poisson, basket's Elo, tennis's Elo/Markov and the esports MT models (maps, kills, rounds) sit ~10-20pp off
// Pinnacle (2026-12-14 audit), so their tips keep only 30% of the model's gap to the fair line unless an env says otherwise.
// mma/darts/snooker/tabletennis ML can be priced off a non-Pinnacle book; the anchor is still the devigged price shown.
const SPORT_DEFAULT_SHRINK = {
  football: 0.3, basket: 0.3, tennis: 0.3, lol: 0.3, cs: 0.3, dota2: 0.3, valorant: 0.3,
  mma: 0.3, darts: 0.3, snooker: 0.3, tabletennis: 0.3,
};

/**
 * Devigged fair probability of side A in a two-way market, or null if a price is missing. Same method as
 * lib/fair-close: a proportional split hands underdogs ~1pp more, which at odds of 4 read as +4% EV and filled
 * basket with dogs the closing line then priced below cost (2027-01-02).
 */
function devigTwoWay(oddA, oddB) {
  return devigEnsemble([oddA, oddB])?.probs?.[0] ?? null;
}

/** p_implied to store: the devigged price when both sides are priced, else 1/odd. */
function fairImplied(odd, oddOther) {
  const fair = devigTwoWay(odd, oddOther);
  if (fair != null) return +fair.toFixed(4);
  return Number(odd) > 1 ? +(1 / Number(odd)).toFixed(4) : null;
}

/**
 * Model probability anchored toward the devigged price of the same two-way market, with the shrink
 * resolved for (sport, market). Missing price or bad model prob → the model prob unchanged.
 */
function anchorTwoWay(sport, market, pModel, odd, oddOther, env = process.env) {
  if (!Number.isFinite(pModel)) return pModel;
  return applyEdgeShrink(pModel, devigTwoWay(odd, oddOther), resolveShrink(market, env, sport));
}

/**
 * Three-way version (football 1X2): each outcome anchored toward its devigged price.
 * Any missing price → the model probs unchanged.
 */
function anchorThreeWay(sport, market, probs, odds, env = process.env) {
  const fair = devigEnsemble(odds)?.probs;
  if (!fair) return probs;
  const s = resolveShrink(market, env, sport);
  return probs.map((p, i) => applyEdgeShrink(p, fair[i], s));
}

// Market → env tag, matching the existing KELLY_TENNIS_HG/TG naming convention.
const _MARKET_TAG = { handicapgames: 'HG', totalgames: 'TG', aces: 'ACES', tiebreakyn: 'TB' };

/**
 * Resolve shrink for a market from env hierarchy (most specific wins):
 *   <SPORT>_<TAG>_EDGE_SHRINK  >  <SPORT>_MT_EDGE_SHRINK  >  sport default (1.0 = no-op)
 * Out-of-range / non-finite values are ignored (fall through).
 * @param {string} market
 * @param {object} env — defaults to process.env (injectable for tests)
 * @param {string} sport — env prefix; tennis keeps its historical tags
 * @returns {number} shrink ∈ [0,1]
 */
function resolveShrink(market, env = process.env, sport = 'tennis') {
  const mkLower = String(market || '').toLowerCase();
  const tag = (sport === 'tennis' && _MARKET_TAG[mkLower]) || mkLower.toUpperCase();
  const SP = String(sport).toUpperCase();
  const cands = [env[`${SP}_${tag}_EDGE_SHRINK`], env[`${SP}_MT_EDGE_SHRINK`]];
  for (const c of cands) {
    if (c == null || c === '') continue;
    const v = Number(c);
    if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
  }
  return SPORT_DEFAULT_SHRINK[sport] ?? 1.0;
}

/** True when every listed market is anchored fully to the book's price: the model cannot find an edge there. */
function modelHasNoWeight(sport, markets, env = process.env) {
  return markets.every((m) => resolveShrink(m, env, sport) === 0);
}

/**
 * Backtest: for each shrink in the grid, recompute EV on a set of historical
 * shadow tips, re-apply the EV gate, and measure realized ROI/CLV of the
 * SURVIVING tips. Flat 1u stake — this measures SELECTION quality, not the
 * historical Kelly sizing. P2: this runs on SHADOW (research) data only.
 *
 * @param {Array<{p_model,p_implied,odd,result,clv_pct?}>} tips
 * @param {object} opts — { grid?: number[], minEv?: number }
 * @returns {Array<{shrink,n,roi,meanClv}>}
 */
function backtestShrink(tips, opts = {}) {
  const grid = opts.grid || [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  const minEv = Number.isFinite(opts.minEv) ? opts.minEv : 8;
  const out = [];
  for (const shrink of grid) {
    let n = 0, profit = 0, clvSum = 0, clvN = 0;
    for (const t of (tips || [])) {
      const odd = Number(t.odd);
      if (!Number.isFinite(odd) || odd <= 1) continue;
      const pUsed = applyEdgeShrink(t.p_model, t.p_implied, shrink);
      if (!Number.isFinite(pUsed)) continue;
      const ev = (pUsed * odd - 1) * 100;
      if (ev < minEv) continue; // re-gate
      const res = String(t.result || '').toLowerCase();
      if (res !== 'win' && res !== 'loss') continue; // void/pending excluded from settled
      n++;
      profit += res === 'win' ? (odd - 1) : -1;
      const clv = Number(t.clv_pct);
      if (Number.isFinite(clv)) { clvSum += clv; clvN++; }
    }
    out.push({
      shrink,
      n,
      roi: n ? +(100 * profit / n).toFixed(2) : null,
      meanClv: clvN ? +(clvSum / clvN).toFixed(2) : null,
    });
  }
  return out;
}

/**
 * Out-of-sample validation of the edge-shrink. Time-orders `tips` by created_at,
 * holds out the NEWEST `holdout` fraction as TEST, fits the ROI-max shrink on the
 * older TRAIN slice (via backtestShrink), then measures THAT train-chosen shrink on
 * the held-out TEST slice against the no-shrink baseline (s=1). Answers what the
 * in-sample fit cannot: does the picked shrink generalize, or was it overfit?
 * P2: SHADOW research data only → verdict, never auto-acts.
 *
 * @param {Array<{created_at,p_model,p_implied,odd,result,clv_pct?}>} tips
 * @param {object} opts — { grid?, minEv?, holdout?=0.3, minFitN?=10, minTestN?=12 }
 * @returns {{holdout,nTotal,nTrain,nTest,train,test,deltaOos,holds,reason}}
 */
function backtestShrinkHoldout(tips, opts = {}) {
  const grid = opts.grid || [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  const minEv = Number.isFinite(opts.minEv) ? opts.minEv : 8;
  const holdout = Number.isFinite(opts.holdout) ? opts.holdout : 0.3;
  const minFitN = Number.isFinite(opts.minFitN) ? opts.minFitN : 10;
  const minTestN = Number.isFinite(opts.minTestN) ? opts.minTestN : 12;

  const all = (tips || []).slice().sort((a, b) =>
    String(a.created_at || '') < String(b.created_at || '') ? -1 : 1);
  const nTotal = all.length;
  const nTest = Math.floor(nTotal * holdout);
  const nTrain = nTotal - nTest;
  const base = { holdout, nTotal, nTrain, nTest, train: null, test: null, deltaOos: null, holds: false };
  if (holdout <= 0 || holdout >= 1 || nTest < 1 || nTrain < 1) {
    return { ...base, reason: 'insufficient_data' };
  }

  const trainCurve = backtestShrink(all.slice(0, nTrain), { grid, minEv });
  const trainBest = trainCurve
    .filter(x => x.n >= minFitN && x.roi != null)
    .sort((a, b) => b.roi - a.roi)[0] || null;
  if (!trainBest) return { ...base, reason: 'train_thin' };

  const testCurve = backtestShrink(all.slice(nTrain), { grid, minEv });
  const atBest = testCurve.find(x => x.shrink === trainBest.shrink) || null;
  const baseline = testCurve.find(x => x.shrink === 1) || null;
  const deltaOos = (atBest && baseline && atBest.roi != null && baseline.roi != null)
    ? +(atBest.roi - baseline.roi).toFixed(2) : null;
  const holds = !!(deltaOos != null && deltaOos > 0 && atBest.n >= minTestN);

  return {
    holdout, nTotal, nTrain, nTest,
    train: { bestShrink: trainBest.shrink, bestRoi: trainBest.roi, bestN: trainBest.n },
    test: { atBest, baseline },
    deltaOos, holds, reason: null,
  };
}

module.exports = { applyEdgeShrink, resolveShrink, modelHasNoWeight, devigTwoWay, fairImplied, anchorTwoWay, anchorThreeWay,
  backtestShrink, backtestShrinkHoldout };
