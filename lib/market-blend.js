'use strict';

/**
 * market-blend.js — Benter-style blend of a model with the market price.
 *
 *   p_i ∝ pModel_i^a · pMarket_i^b      (conditional logit on log-probabilities, any number of outcomes)
 *
 * Fitted by maximum likelihood on settled matches. `a` is the model's weight once the market is known:
 * a ≈ 0 (its interval containing 0) means the model adds nothing the market price does not already carry,
 * however good its own log-loss looks. This is the test of whether a model has an edge to contribute;
 * production's fixed weights (valorant tier shrink, football 30% of the gap) are guesses at it.
 *
 * blendReport is honest out of sample: each match is priced by a blend fitted only on earlier matches.
 */

const EPS = 1e-9;
const _log = (p) => Math.log(Math.max(EPS, p));

function blendProbs(pMod, pMkt, { a, b }) {
  const w = pMod.map((p, i) => Math.exp(a * _log(p) + b * _log(pMkt[i])));
  const s = w.reduce((x, y) => x + y, 0);
  return w.map((x) => x / s);
}

function _logLik(rows, a, b) {
  let ll = 0;
  for (const r of rows) ll += _log(blendProbs(r.pMod, r.pMkt, { a, b })[r.y]);
  return ll;
}

/**
 * Newton's method on the (concave) log-likelihood, with step halving.
 * @param {Array<{pMod:number[], pMkt:number[], y:number}>} rows — y = index of the outcome that happened
 */
function fitBlend(rows, { iters = 60 } = {}) {
  let a = 0, b = 1;
  let cur = _logLik(rows, a, b);
  for (let it = 0; it < iters; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (const r of rows) {
      const p = blendProbs(r.pMod, r.pMkt, { a, b });
      const x0 = r.pMod.map(_log), x1 = r.pMkt.map(_log);
      let e0 = 0, e1 = 0, e00 = 0, e01 = 0, e11 = 0;
      for (let i = 0; i < p.length; i++) {
        e0 += p[i] * x0[i]; e1 += p[i] * x1[i];
        e00 += p[i] * x0[i] * x0[i]; e01 += p[i] * x0[i] * x1[i]; e11 += p[i] * x1[i] * x1[i];
      }
      g0 += x0[r.y] - e0; g1 += x1[r.y] - e1;
      h00 += e00 - e0 * e0; h01 += e01 - e0 * e1; h11 += e11 - e1 * e1; // = -Hessian (covariance)
    }
    const det = h00 * h11 - h01 * h01;
    if (!(det > 1e-12)) break; // model and market log-probs collinear: weights not identifiable
    const d0 = (h11 * g0 - h01 * g1) / det, d1 = (h00 * g1 - h01 * g0) / det;
    let step = 1, next;
    while (step > 1e-4 && (next = _logLik(rows, a + step * d0, b + step * d1)) < cur) step /= 2;
    if (step <= 1e-4) break;
    a += step * d0; b += step * d1; cur = next;
    if (Math.abs(step * d0) + Math.abs(step * d1) < 1e-7) break;
  }
  return { a, b, n: rows.length };
}

function _rng(seed) { // mulberry32: same resamples on every run, so reports are comparable
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function _pct(xs, q) {
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))];
}

/** Full-sample weights with a bootstrap 95% interval for the model weight `a`. */
function fitWithInterval(rows, { boot = 200, seed = 7 } = {}) {
  const fit = fitBlend(rows);
  const rnd = _rng(seed);
  const as = [];
  for (let k = 0; k < boot; k++) {
    const sample = rows.map(() => rows[Math.floor(rnd() * rows.length)]);
    as.push(fitBlend(sample, { iters: 25 }).a);
  }
  return { ...fit, aLo: _pct(as, 0.025), aHi: _pct(as, 0.975) };
}

/**
 * Out-of-sample test, rows in time order: from minFit on, each row is priced by a blend fitted on all earlier
 * rows (refitted every refitEvery). skill = mean(LL market − LL blend) per match: > 0 = the blend beats the
 * market price alone, i.e. the model adds information.
 */
function blendReport(rows, { minFit = 200, refitEvery = 50, boot = 200, seed = 7 } = {}) {
  const sorted = [...rows].sort((x, y) => x.ts - y.ts);
  const full = sorted.length >= 30 ? fitWithInterval(sorted, { boot, seed }) : null;
  const diffs = [];
  let w = null;
  for (let i = minFit; i < sorted.length; i++) {
    if (w == null || (i - minFit) % refitEvery === 0) w = fitBlend(sorted.slice(0, i), { iters: 25 });
    const r = sorted[i];
    diffs.push(_log(blendProbs(r.pMod, r.pMkt, w)[r.y]) - _log(r.pMkt[r.y])); // LL market − LL blend
  }
  let oos = null;
  if (diffs.length) {
    const rnd = _rng(seed + 1);
    const means = [];
    for (let k = 0; k < boot; k++) {
      let s = 0;
      for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(rnd() * diffs.length)];
      means.push(s / diffs.length);
    }
    oos = { n: diffs.length, skill: diffs.reduce((s, x) => s + x, 0) / diffs.length,
      skillLo: _pct(means, 0.025), skillHi: _pct(means, 0.975) };
  }
  return { n: sorted.length, full, oos, verdict: blendVerdict(full, oos, minFit) };
}

/**
 * adds_information: model weight > 0 with confidence and the out-of-sample blend beats the market.
 * no_information: the weight's interval contains 0. insufficient: < minFit + 100 rows.
 */
function blendVerdict(full, oos, minFit) {
  if (!full || !oos || oos.n < 100 || full.n < minFit + 100) return 'insufficient';
  if (full.aLo > 0 && oos.skillLo > 0) return 'adds_information';
  if (full.aLo <= 0 && full.aHi >= 0) return 'no_information';
  if (full.aHi < 0) return 'contrarian'; // the model's lean is reliably wrong: the market prices it in reverse
  return 'unclear';
}

module.exports = { blendProbs, fitBlend, fitWithInterval, blendReport };
