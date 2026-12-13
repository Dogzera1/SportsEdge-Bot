'use strict';

/**
 * lib/constants.js — constantes compartilhadas entre server.js / bot.js / libs.
 *
 * Antes: vários Set/Array inline com mesma lista (ML_MARKETS) duplicados em
 * 3+ lugares. Risco: adicionar novo market type em um e esquecer outro =
 * tip routed wrong.
 */

// Markets que entram em settlement direto via name match (winner detection).
// Outros markets (handicap/totals/btts/aces/...) são roteados pra
// market_tips_shadow + propagator.
const ML_MARKETS_LIST = ['ML', '1X2_H', '1X2_A', '1X2_D', 'OVER_2.5', 'UNDER_2.5'];
const ML_MARKETS = new Set(ML_MARKETS_LIST);

function isMlMarket(marketType) {
  return ML_MARKETS.has(String(marketType || 'ML').toUpperCase());
}

// match_results.resolved_at is the KICKOFF for these games (ESPN/Sofascore start time;
// ESPN tennis = start + 2h), not the end. A live tip (sent after kickoff) belongs to a
// row whose kickoff is before sent_at and whose end is after it, i.e. kickoff at most
// one match length (hours below) before sent_at. Other games (esports, darts, snooker)
// store the insertion/end time: a row ending before sent_at is an earlier match → 0.
const KICKOFF_LIVE_LOOKBACK_H = { football: 3, basket: 3, tennis: 4, mma: 6, tabletennis: 1 };

function liveLookbackHours(game) {
  return KICKOFF_LIVE_LOOKBACK_H[String(game || '').toLowerCase()] || 0;
}

// Lower bound (minutes before sent_at) of the forward-only settle window: the live
// lookback, never less than the 30min clock/commit slack the settle paths already use.
function settleLookbackMinutes(game) {
  return Math.max(30, Math.round(liveLookbackHours(game) * 60));
}

// Tips priced off the Pinnacle line (fair + margin), not off a model: their ROI is +margin by
// construction, so model-evaluation queries (promote/revert) must exclude them.
const SIGNAL_MODEL_LABELS = ['lol-live-fair', 'cs-live-fair', 'soft-vs-sharp', 'pinnacle-follower'];
const NOT_SIGNAL_TIP_SQL = `COALESCE(model_label, '') NOT IN (${SIGNAL_MODEL_LABELS.map(l => `'${l}'`).join(', ')})`;

// Pre-match winner tips (ML / 1X2) are off for every sport, shadow included (user decision
// 2026-12-09: model-vs-Pinnacle ML is breakeven by construction). Re-enable one sport with
// <SPORT>_ML_PREMATCH_ENABLED=true. Live ML, MT markets and signal tips priced off the sharp
// line are not affected.
const WINNER_MARKETS = new Set(['ML', '1X2_H', '1X2_A', '1X2_D']);

function prematchMlBlocked(sport, tip, env = process.env) {
  if (tip.isLive || SIGNAL_MODEL_LABELS.includes(tip.modelLabel)) return false;
  if (!WINNER_MARKETS.has(String(tip.market_type || 'ML').toUpperCase())) return false;
  return !/^(1|true|yes)$/i.test(String(env[`${String(sport).toUpperCase()}_ML_PREMATCH_ENABLED`] || ''));
}

// Idle cycle (minutes) of each bot.js poller, i.e. the longest gap between heartbeats with nothing
// live: tennis TENNIS_POLL_IDLE_MS, football FOOTBALL_POLL_IDLE_MS, basket scheduleBasket, dota
// dotaNextMs, cs/valorant *_POLL_IDLE_MS, darts/snooker schedulers, tt TT_INTERVAL, mma loop.
// lol runs on runAutoAnalysis, whose adaptive idle cap is AUTO_MAX_IDLE_MIN.
const POLL_IDLE_MIN = {
  dota: 15, cs: 5, valorant: 5, tennis: 30, football: 60, basket: 30,
  mma: 30, darts: 15, snooker: 15, tt: 30,
};

// Minutes without a heartbeat after which a poller counts as stopped (/cron-status and POLL-STALL).
function pollStaleLimitMin(sport, env = process.env) {
  const idle = sport === 'lol'
    ? (parseInt(env.AUTO_MAX_IDLE_MIN || '24', 10) || 24)
    : (POLL_IDLE_MIN[sport] || 30);
  return Math.max(30, 2 * idle);
}

module.exports = {
  pollStaleLimitMin,
  SIGNAL_MODEL_LABELS,
  NOT_SIGNAL_TIP_SQL,
  prematchMlBlocked,
  ML_MARKETS,        // Set para .has() lookup
  ML_MARKETS_LIST,   // Array para SQL IN(?,?,...) ou listagem
  isMlMarket,
  liveLookbackHours,
  settleLookbackMinutes,
};
