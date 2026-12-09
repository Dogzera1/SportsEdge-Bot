'use strict';

/**
 * lol-live-fair.js — fair / minimum odd from the Pinnacle LoL live line, and the move tracker that
 * decides when the admin gets a DM (design: docs/superpowers/specs/2026-12-09-lol-live-fair-odds-design.md).
 *
 * Differs from lib/soft-vs-sharp.js: there is no soft-book price here. The user bets manually on a BR
 * book and compares its price against the minimum odd we send; soft-vs-sharp needs scraped soft odds.
 * The margin uses the same env convention (SOFT_VS_SHARP_MIN_EV_<SPORT> → SOFT_VS_SHARP_MIN_EV → 3%).
 *
 * Pure and synchronous (no I/O) → unit-testable.
 */

const { devigEnsemble } = require('./devig');

const MIN_ODD = 1.20;
const MAX_ODD = 5.00;
const MOVE_THRESHOLD_PP = 5;
// An oscillating line would otherwise DM on every swing; the user stops reading spam.
const MAX_ALERTS_PER_MATCH = 6;
const MAX_FUTURE_SKEW_MS = 2 * 60000;

function _minEvPct(env) {
  const n = parseFloat(env.SOFT_VS_SHARP_MIN_EV_LOL ?? env.SOFT_VS_SHARP_MIN_EV);
  return Number.isFinite(n) ? n : 3;
}

function _minOdd(fairP, minEv) {
  const odd = (1 + minEv / 100) / fairP;
  return odd >= MIN_ODD && odd <= MAX_ODD ? odd : null;
}

function quoteLegs(odds1, odds2, env = process.env) {
  const o1 = Number(odds1), o2 = Number(odds2);
  if (!Number.isFinite(o1) || !Number.isFinite(o2) || o1 <= 1 || o2 <= 1) return null;
  const probs = devigEnsemble([o1, o2])?.probs;
  if (!probs || !(probs[0] > 0 && probs[0] < 1)) return null;
  const [fairP1, fairP2] = probs;
  const minEv = _minEvPct(env);
  return {
    fairP1, fairP2,
    fairOdd1: 1 / fairP1, fairOdd2: 1 / fairP2,
    minOdd1: _minOdd(fairP1, minEv), minOdd2: _minOdd(fairP2, minEv),
  };
}

function isFresh(fetchedAtMs, nowMs, refreshMin) {
  const age = nowMs - fetchedAtMs;
  return Number.isFinite(age) && age >= -MAX_FUTURE_SKEW_MS && age <= 2 * refreshMin * 60000;
}

function createMoveTracker() {
  const last = new Map();   // key → fairP1 at the last alert (or baseline)
  const alerts = new Map(); // matchKey → alerts sent
  return {
    observe(key, matchKey, fairP1) {
      if (!last.has(key)) { last.set(key, fairP1); return null; }
      const deltaPp = (fairP1 - last.get(key)) * 100;
      if (Math.abs(deltaPp) < MOVE_THRESHOLD_PP) return null;
      last.set(key, fairP1);
      const sent = alerts.get(matchKey) || 0;
      if (sent >= MAX_ALERTS_PER_MATCH) return null;
      alerts.set(matchKey, sent + 1);
      return { side: deltaPp > 0 ? 1 : 2, deltaPp: Math.abs(deltaPp) };
    },
  };
}

module.exports = { quoteLegs, isFresh, createMoveTracker, MOVE_THRESHOLD_PP, MAX_ALERTS_PER_MATCH };
