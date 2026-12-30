'use strict';

/**
 * perf-eval.js — standard performance evaluation of recorded predictions (tips + market tips), per segment.
 *
 * The "prove it works" gate: every model/emission change is judged by the same numbers, per
 * sport × market × side × odd bucket (P1), with uncertainty, instead of a one-off backtest per session.
 * Per segment: n, hit rate vs mean predicted p, Brier, flat-stake ROI with a 95% bootstrap interval,
 * and CLV against the de-vigged Pinnacle close (lib/fair-close) with its own interval and coverage.
 *
 * Research/measurement only (P2): it reads shadow and real rows alike and never acts on them.
 */

const { _brierScore } = require('./brier-holdout-eval');
const fairCloseLib = require('./fair-close');
const augeQuoteLib = require('./auge-quote');
const { pickableSql } = require('./auge-tip-gate');

const ODD_BUCKETS = [[0, 1.4], [1.4, 1.6], [1.6, 2.0], [2.0, 2.5], [2.5, 4.0], [4.0, Infinity]];
const NO_DECISION_N = 20;  // CLAUDE.md P1: below this a segment decides nothing
const MIN_VERDICT_N = 30;
const BOOT_RESAMPLES = 2000;
const SIGNAL_LABEL_RE = /soft-vs-sharp|live-fair/;

// Tips the user could not take at auge (lib/auge-tip-gate) judge the model, not the emission: never in the same segment.
const kindOf = (label, pickable) =>
  (SIGNAL_LABEL_RE.test(label || '') ? 'signal' : 'model') + (pickable ? '' : '-study');

function oddBucket(odd) {
  const b = ODD_BUCKETS.find(([lo, hi]) => odd >= lo && odd < hi);
  return b ? (b[1] === Infinity ? `>${b[0]}` : `${b[0]}-${b[1]}`) : '?';
}

// Seeded PRNG: the same data must give the same intervals run to run, or baselines diff on noise.
function _rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mean and 95% percentile-bootstrap interval of xs. */
function bootstrapMean(xs, seed = 1) {
  if (!xs.length) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  if (xs.length < 2) return { mean, lo: null, hi: null };
  const rand = _rng(seed);
  const means = new Float64Array(BOOT_RESAMPLES);
  for (let i = 0; i < BOOT_RESAMPLES; i++) {
    let s = 0;
    for (let j = 0; j < xs.length; j++) s += xs[Math.floor(rand() * xs.length)];
    means[i] = s / xs.length;
  }
  means.sort();
  return { mean, lo: means[Math.floor(0.025 * BOOT_RESAMPLES)], hi: means[Math.floor(0.975 * BOOT_RESAMPLES) - 1] };
}

/** Normalized settled rows: { source, kind, study, sport, market, side, odd, p, won, live, shadow, clvFair, fairReason }. */
// auge: also read the auge price each pick had when it was sent (lib/auge-quote), for augeReport.
function loadRows(db, { sinceIso, auge = false }) {
  const rows = [];
  // Both tables store 'YYYY-MM-DD HH:MM:SS'; compared with an ISO 'T' string the whole first day was dropped.
  const since = sinceIso.replace('T', ' ').slice(0, 19);
  const fairOf = (args) => {
    if (!args) return { clvFair: null, fairReason: 'unmapped' };
    const r = fairCloseLib.fairClose(db, args);
    return r.ok ? { pFair: r.pFair, withdrawalUnknown: r.withdrawalUnknown } : { clvFair: null, fairReason: r.reason };
  };
  for (const t of db.prepare(`SELECT *, ${pickableSql('tip_context_json')} AS pickable FROM tips
      WHERE result IN ('win','loss') AND COALESCE(archived,0) = 0
      AND sent_at >= ?`).all(since)) {
    const odd = Number(t.odds);
    if (!(odd > 1)) continue;
    const mt = String(t.market_type || 'ML').toUpperCase();
    let f = fairOf(fairCloseLib.pickFromTip(t));
    // Live alerts have no pre-match close: their reference is the next fair line, 3+ min later (lib/lol-live-fair).
    if (f.pFair == null && /-live-fair$/.test(t.model_label || '') && Number(t.clv_odds) > 1) {
      f = { pFair: 1 / Number(t.clv_odds), fairReason: 'live_fair_3min' };
    }
    const aq = auge ? augeQuoteLib.quoteTipRow(db, t) : null;
    rows.push({
      id: t.id, source: 'tip', kind: kindOf(t.model_label, t.pickable), study: !t.pickable, label: t.model_label || '',
      sport: t.sport, market: mt, side: mt === '1X2_D' ? 'draw' : 'pick', odd,
      p: Number.isFinite(t.model_p_pick) && t.model_p_pick > 0 ? t.model_p_pick : null,
      won: t.result === 'win', live: !!t.is_live, shadow: !!t.is_shadow,
      clvFair: f.pFair != null ? fairCloseLib.clvFairPct(odd, f.pFair) : null, fairReason: f.fairReason || 'ok',
      withdrawalUnknown: !!f.withdrawalUnknown,
      pFair: f.pFair ?? null, augeOdd: aq?.odd ?? null, augeReason: aq ? aq.reason || 'ok' : null,
    });
  }
  for (const m of db.prepare(`SELECT *, ${pickableSql('meta_json')} AS pickable FROM market_tips_shadow
      WHERE result IN ('win','loss') AND COALESCE(archived,0) = 0 AND created_at >= ?`).all(since)) {
    const odd = Number(m.odd);
    if (!(odd > 1)) continue;
    const f = fairOf(fairCloseLib.pickFromMarketTip(m));
    const aq = auge ? augeQuoteLib.quoteMarketTipRow(db, m) : null;
    rows.push({
      id: m.id, source: 'mt', kind: kindOf(m.model_version, m.pickable), study: !m.pickable,
      label: m.model_version || '', sport: m.sport, market: m.market, side: m.side, odd,
      p: Number.isFinite(m.p_model) && m.p_model > 0 ? m.p_model : null,
      won: m.result === 'win', live: !!m.is_live, shadow: true,
      clvFair: f.pFair != null ? fairCloseLib.clvFairPct(odd, f.pFair) : null, fairReason: f.fairReason || 'ok',
      withdrawalUnknown: !!f.withdrawalUnknown,
      pFair: f.pFair ?? null, augeOdd: aq?.odd ?? null, augeReason: aq ? aq.reason || 'ok' : null,
    });
  }
  return rows;
}

/**
 * The same picks judged at the auge price (the only book the user bets on), per source × kind × sport × pre/live.
 * Over the picks auge priced: ROI at the recorded odd vs at the auge odd, auge price vs recorded (%), EV at the auge
 * odd from the model p, and the subset whose EV at auge was positive — what an auge-priced emission would have sent.
 */
function augeReport(rows, seed = 1) {
  const groups = new Map();
  for (const r of rows) {
    const k = [r.source, r.kind, r.sport, r.live ? 'live' : 'pre'].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const roiAt = (rs, oddOf) => bootstrapMean(rs.map((r) => (r.won ? oddOf(r) - 1 : -1) * 100), seed);
  const out = {};
  for (const [k, g] of [...groups.entries()].sort()) {
    const priced = g.filter((r) => r.augeOdd > 1);
    const evs = priced.filter((r) => r.p != null).map((r) => ({ r, ev: (r.p * r.augeOdd - 1) * 100 }));
    const pass = evs.filter((x) => x.ev > 0).map((x) => x.r);
    const clvAuge = priced.filter((r) => r.pFair != null).map((r) => fairCloseLib.clvFairPct(r.augeOdd, r.pFair));
    const reasons = {};
    for (const r of g) if (!(r.augeOdd > 1)) reasons[r.augeReason] = (reasons[r.augeReason] || 0) + 1;
    out[k] = {
      n: g.length, priced: priced.length, reasons,
      priceVsRecordedPct: priced.length ? priced.reduce((s, r) => s + (r.augeOdd / r.odd - 1) * 100, 0) / priced.length
        : null,
      roiRecorded: priced.length ? roiAt(priced, (r) => r.odd) : null,
      roiAuge: priced.length ? roiAt(priced, (r) => r.augeOdd) : null,
      clvAuge: clvAuge.length ? bootstrapMean(clvAuge, seed + 1) : null,
      evAugeMean: evs.length ? evs.reduce((s, x) => s + x.ev, 0) / evs.length : null,
      pass: pass.length, roiAugePass: pass.length ? roiAt(pass, (r) => r.augeOdd) : null,
    };
  }
  return out;
}

// Declared EV = model p × odd − 1. 2026-12-20: realized ROI fell as declared EV rose (EV 10-20% −26%, n=27), the
// sign of a model wrong exactly where it disagrees with the market; kept as its own cut so every eval shows it.
const EV_BUCKETS = [[-Infinity, 3], [3, 6], [6, 10], [10, 20], [20, Infinity]];
function evBucket(r) {
  if (r.p == null) return null;
  const ev = Math.round((r.p * r.odd - 1) * 1e6) / 1e4; // rounded: 0.6 × 2 − 1 must be 20, not 19.999…
  const b = EV_BUCKETS.find(([lo, hi]) => ev >= lo && ev < hi);
  // Zero-padded so the keys sort in EV order; "00-03" also holds the negative EVs.
  const pad = (x) => String(x).padStart(2, '0');
  return b[1] === Infinity ? `${b[0]}+` : `${pad(Math.max(b[0], 0))}-${pad(b[1])}`;
}

function segmentKey(r) {
  return [r.source, r.kind, r.sport, r.live ? 'live' : 'pre', r.market, r.side, oddBucket(r.odd)].join('|');
}

/** Metrics of one group of rows. */
function summarize(rows, seed = 1) {
  const n = rows.length;
  const hits = rows.filter((r) => r.won).length;
  const withP = rows.filter((r) => r.p != null);
  const roi = bootstrapMean(rows.map((r) => (r.won ? r.odd - 1 : -1) * 100), seed);
  const clvRows = rows.filter((r) => r.clvFair != null);
  const clv = bootstrapMean(clvRows.map((r) => r.clvFair), seed + 1);
  let verdict;
  if (n < NO_DECISION_N) verdict = 'no_decision';
  else if (n < MIN_VERDICT_N) verdict = 'insufficient';
  else if (roi.lo > 0 && (!clv || clv.mean > 0)) verdict = 'edge_candidate';
  else if (roi.hi < 0) verdict = 'leak';
  else verdict = 'unclear';
  return {
    n, hits, hitRate: n ? hits / n : null,
    meanP: withP.length ? withP.reduce((s, r) => s + r.p, 0) / withP.length : null,
    brier: withP.length ? withP.reduce((s, r) => s + _brierScore(r.p, r.won ? 1 : 0), 0) / withP.length : null,
    roi, clv, clvCoverage: n ? clvRows.length / n : 0, verdict,
  };
}

/** Segments (P1 granularity) plus per-sport totals for orientation. */
function evaluate(rows) {
  const groups = new Map();
  const add = (k, r) => { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); };
  for (const r of rows) {
    add(segmentKey(r), r);
    add(['TOTAL', r.source, r.kind, r.sport].join('|'), r);
    const evb = evBucket(r);
    if (evb) add(['EV', r.kind, evb].join('|'), r);
  }
  const out = {};
  // Seed per key: a segment's interval must not move because another segment appeared.
  const seedOf = (k) => [...k].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
  for (const [k, g] of [...groups.entries()].sort()) out[k] = summarize(g, seedOf(k));
  return out;
}

/** Changes vs a saved baseline for segments in both. */
function diffBaseline(current, baseline) {
  const out = [];
  for (const [k, cur] of Object.entries(current)) {
    const old = baseline[k];
    if (!old) continue;
    const d = (a, b) => (a != null && b != null ? a - b : null);
    out.push({ key: k, n: [old.n, cur.n], roi: d(cur.roi?.mean, old.roi?.mean), clv: d(cur.clv?.mean, old.clv?.mean),
      brier: d(cur.brier, old.brier), verdict: [old.verdict, cur.verdict] });
  }
  return out;
}

module.exports = { loadRows, evaluate, augeReport, summarize, diffBaseline, bootstrapMean, oddBucket, segmentKey };
