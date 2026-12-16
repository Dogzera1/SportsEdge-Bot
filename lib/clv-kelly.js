'use strict';

/**
 * clv-kelly.js — stake multiplier from the rolling CLV of settled REAL tips (/clv-kelly-multiplier, P2).
 *
 * Hybrid source (2026-12-16, user-approved): the decision uses the fair CLV (odd vs the de-vigged Pinnacle close,
 * lib/fair-close) once at least minN tips have one; until then the raw CLV (odd vs the closing odd with margin)
 * as before, so the guard does not go blind while the Pinnacle log builds coverage. The raw CLV reads a bet at
 * exactly the closing price as 0; the fair CLV reads it as -margin/2, which is what it is worth.
 */

const _mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;

/**
 * @param {Array<{odds:number, clv_odds:number}>} rows settled real tips with a closing odd
 * @param {object} o
 * @param {number} o.minN sample a decision needs
 * @param {(row) => number|null} o.fairPctOf fair CLV in % of a row, or null when no fair close exists
 */
function clvKellyMultiplier(rows, { minN, fairPctOf }) {
  const raw = rows.map((r) => (Number(r.odds) / Number(r.clv_odds) - 1) * 100);
  const fair = rows.map(fairPctOf).filter(Number.isFinite);
  const clvSource = fair.length >= minN ? 'fair' : 'raw';
  const vals = clvSource === 'fair' ? fair : raw;
  const n = vals.length;
  const avg = n ? _mean(vals) : null;
  let multiplier = 1.0, reason = 'neutral';
  if (n < minN) reason = 'insufficient_sample';
  else if (avg <= -3) { multiplier = 0.0; reason = 'severe_negative_clv'; }
  else if (avg <= -1) { multiplier = 0.5; reason = 'negative_clv'; }
  else if (avg >= 2) { multiplier = 1.2; reason = 'positive_clv'; }
  const r3 = (x) => (x == null ? null : +x.toFixed(3));
  return {
    n, avg_clv_pct: r3(avg), positive_rate: n ? +(vals.filter((x) => x > 0).length / n * 100).toFixed(1) : null,
    multiplier, reason, clv_source: clvSource,
    avg_clv_raw: r3(raw.length ? _mean(raw) : null), avg_clv_fair: r3(fair.length ? _mean(fair) : null),
    n_raw: raw.length, n_fair: fair.length,
  };
}

module.exports = { clvKellyMultiplier };
