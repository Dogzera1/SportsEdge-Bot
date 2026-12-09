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

// Pinnacle opens one map market at a time: the lowest open period is the map in play (or the next
// map between maps).
function pickCurrentMapPeriod(periodResults) {
  const open = (periodResults || []).filter(r => r && r.status === 'open').map(r => r.period);
  return open.length ? Math.min(...open) : null;
}

// /record-tip body for one alert. Shadow by design (P2): research + manual action, never a real tip.
// The "::livefair::<seq>" suffix keeps several alerts on one match distinct rows; settle strips it.
function buildAlertRecord({ psId, market, period, side, team1, team2, league, minOdd, fairP, seq }) {
  if (!psId) return null;
  const isMap = market === 'map';
  return {
    matchId: `ps_${psId}${isMap ? `_MAP${period}` : ''}::livefair::${seq}`,
    market_type: isMap ? `MAP${period}_WINNER` : 'ML',
    eventName: league, p1: team1, p2: team2,
    tipParticipant: side === 1 ? team1 : team2,
    odds: minOdd.toFixed(2),
    // EV% of taking exactly the minimum odd (≈ the margin); /record-tip rejects rows without it.
    ev: ((minOdd * fairP - 1) * 100).toFixed(1),
    modelPPick: fairP,
    isShadow: 1,
    isLive: true,
    modelLabel: 'lol-live-fair',
    stake: '1u',
  };
}

function formatAlert({ team1, team2, league, marketLabel, pick, minOdd, fairOdd, fairP, pinAgeSec, deltaPp,
  tipId, seriesLine }) {
  const lines = [
    `⚡ *LoL LIVE* — linha mexeu (+${deltaPp.toFixed(0)}pp)`,
    `${team1} vs ${team2} · ${league || '?'} · ${marketLabel}`,
    `Aposte em *${pick}* se a casa pagar ≥ *${minOdd.toFixed(2)}*`,
    `Justa ${fairOdd.toFixed(2)} (${(fairP * 100).toFixed(1)}%) · Pinnacle há ${Math.round(pinAgeSec)}s` +
      (tipId ? ` · #${tipId}` : ''),
  ];
  if (seriesLine) lines.push(seriesLine);
  if (tipId) lines.push('Responda `/confirm 1u @<odd>` se apostar');
  return lines.join('\n');
}

// Quotes for /lol-live-fair: the cycle may have stalled since it computed them, so freshness and
// age are judged now, not at cycle time — a stale "minimum odd" is a phantom edge.
function servableQuotes(quotes, nowMs, refreshMin) {
  return (quotes || []).filter(q => isFresh(q.pinFetchedAt, nowMs, refreshMin)).map(q => ({
    team1: q.team1, team2: q.team2, league: q.league, market: q.market, period: q.period,
    fairOdd1: q.fairOdd1, fairOdd2: q.fairOdd2, minOdd1: q.minOdd1, minOdd2: q.minOdd2,
    pinAgeSec: Math.round((nowMs - q.pinFetchedAt) / 1000),
  }));
}

module.exports = {
  quoteLegs, isFresh, createMoveTracker, pickCurrentMapPeriod, buildAlertRecord, formatAlert, servableQuotes,
  MOVE_THRESHOLD_PP, MAX_ALERTS_PER_MATCH,
};
