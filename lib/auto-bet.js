'use strict';

/**
 * lib/auto-bet.js — queues real tips for the auge bettor process (docs/superpowers/specs/
 * 2026-12-17-auge-auto-bet-design.md). The bot only enqueues into `auto_bets`; a separate process places the
 * bet, so a browser crash or a slow bet slip never blocks the tip flow. Every cap here only cuts the stake.
 */

const { log } = require('./utils');
const { stripSignalSuffix } = require('./match-id-resolver');

const BRT_OFFSET_MS = 3 * 60 * 60 * 1000; // Brazil dropped DST in 2019: BRT is a fixed UTC−3.
const DAY_MS = 24 * 60 * 60 * 1000;
const EPS = 1e-9;
const MIN_STAKE_BRL = 1; // one minimum after every cut: smaller stakes are not placed
// Rows that hold or may still hold money at the book; rejected/failed/unknown free the cap.
const OPEN_STATUSES = `('queued','placing','placed')`;

const isTrue = (v) => /^(1|true|yes)$/i.test(String(v ?? ''));
const roundCents = (x) => Math.round(x * 100) / 100;

function numEnv(env, name, def) {
  const v = parseFloat(env[name]);
  return Number.isFinite(v) ? v : def;
}

const isLiveFair = (matchId) => String(matchId || '').includes('::livefair::');

// Live-fair tips are priced at the live fair odd already: any slippage below it is negative EV.
function minOddFor({ odds, matchId, sport }, env = process.env) {
  if (isLiveFair(matchId)) return roundCents(odds);
  const sportKey = `${String(sport || '').toUpperCase()}_AUGE_AUTO_BET_MAX_SLIPPAGE_PCT`;
  const pct = numEnv(env, sportKey, numEnv(env, 'AUGE_AUTO_BET_MAX_SLIPPAGE_PCT', 5));
  return roundCents(odds * (1 - pct / 100));
}

// Series, per-map and signal tips of one match share the match cap.
function matchKeyOf(matchId) {
  return stripSignalSuffix(matchId).replace(/_MAP\d+$/, '');
}

const WINNER_MARKET_RE = /^(ML|1X2(_[A-Z])?|MAP\d+_WINNER)$/i;

// Signal tips are tagged in match_id. recordMarketTipAsRegular (bot.js) writes factors [{label:'MT'}] into
// tip_context_json, which is the MT marker; only when the context is missing or unparseable does a
// non-winner market_type count as MT (model football totals carry factors without the MT label).
function sourceOf(tipRow) {
  const matchId = String(tipRow.match_id || '');
  if (matchId.includes('::softvssharp::')) return 'svs';
  if (isLiveFair(matchId)) return 'livefair';
  let ctx = null;
  try { ctx = tipRow.tip_context_json ? JSON.parse(tipRow.tip_context_json) : null; } catch (_) { ctx = null; }
  if (ctx && typeof ctx === 'object') {
    const factors = Array.isArray(ctx.factors) ? ctx.factors : [];
    return factors.some(f => f && f.label === 'MT') ? 'mt' : 'model';
  }
  const mt = String(tipRow.market_type || '');
  return mt && !WINNER_MARKET_RE.test(mt) ? 'mt' : 'model';
}

function brtDayBoundsIso(nowMs) {
  const start = Math.floor((nowMs - BRT_OFFSET_MS) / DAY_MS) * DAY_MS + BRT_OFFSET_MS;
  return [new Date(start).toISOString(), new Date(start + DAY_MS).toISOString()];
}

function parseUnits(stake) {
  const m = String(stake || '').match(/^\s*(\d+(?:[.,]\d+)?)\s*u\s*$/i);
  return m ? parseFloat(m[1].replace(',', '.')) : NaN;
}

function enqueueAutoBet(db, tipRow, opts = {}, env = process.env, nowMs = Date.now()) {
  if (!isTrue(env.AUTO_BET_ENABLED)) return { queued: false, reason: 'disabled' };
  if (db.prepare('SELECT 1 FROM auto_bet_halts WHERE cleared_at IS NULL LIMIT 1').get()) {
    return { queued: false, reason: 'halted' };
  }
  // Fail closed: only an explicit 0 is real money (NULL from a legacy or broken insert is not).
  if (tipRow.is_shadow !== 0) return { queued: false, reason: 'shadow' };
  if (tipRow.archived !== 0) return { queued: false, reason: 'archived' };
  const source = sourceOf(tipRow);
  if (tipRow.is_live === 1 && source !== 'livefair') return { queued: false, reason: 'live_not_supported' };

  const unitBrl = numEnv(env, 'AUTO_BET_UNIT_BRL', 5);
  const units = parseUnits(tipRow.stake);
  if (!(units > 0) || !(unitBrl > 0)) return { queued: false, reason: 'invalid_stake' };
  let stakeBrl = roundCents(Math.min(units * unitBrl, numEnv(env, 'AUTO_BET_MAX_STAKE_BRL', 10)));
  const matchKey = matchKeyOf(tipRow.match_id);
  const [dayStart, dayEnd] = brtDayBoundsIso(nowMs);
  const nowIso = new Date(nowMs).toISOString();

  // One transaction so the cap reads and the insert see the same state as the bettor's status updates.
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM auto_bets WHERE tip_id = ?').get(tipRow.id)) {
      return { queued: false, reason: 'duplicate' };
    }
    // Match cut first, so the daily cap judges the stake that would actually be queued.
    const matchUsed = db.prepare(`SELECT COALESCE(SUM(stake_brl), 0) AS s FROM auto_bets
      WHERE status IN ${OPEN_STATUSES} AND match_key = ?`).get(matchKey).s;
    const matchLeft = roundCents(numEnv(env, 'AUTO_BET_MATCH_CAP_BRL', 10) - matchUsed);
    if (matchLeft < EPS) return { queued: false, reason: 'match_cap' };
    stakeBrl = Math.min(stakeBrl, matchLeft);
    const dailyUsed = db.prepare(`SELECT COALESCE(SUM(stake_brl), 0) AS s FROM auto_bets
      WHERE status IN ${OPEN_STATUSES} AND created_at >= ? AND created_at < ?`).get(dayStart, dayEnd).s;
    if (dailyUsed + stakeBrl > numEnv(env, 'AUTO_BET_DAILY_CAP_BRL', 50) + EPS) {
      return { queued: false, reason: 'daily_cap' };
    }
    if (stakeBrl < MIN_STAKE_BRL - EPS) return { queued: false, reason: 'below_min' };

    const request = {
      marketId: opts.marketId ?? null, side: opts.side ?? null, line: opts.line ?? null,
      team1: tipRow.participant1, team2: tipRow.participant2, league: tipRow.event_name,
      tipParticipant: tipRow.tip_participant, matchStartAt: tipRow.match_start_at, marketType: tipRow.market_type,
    };
    const odds = Number(tipRow.odds);
    const info = db.prepare(`INSERT INTO auto_bets (tip_id, book, match_key, sport, source, status, requested_odd,
      min_odd, stake_units, stake_brl, is_live, request_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      tipRow.id, env.AUTO_BET_BOOK || 'auge', matchKey, tipRow.sport, source, odds,
      minOddFor({ odds, matchId: tipRow.match_id, sport: tipRow.sport }, env),
      stakeBrl / unitBrl, stakeBrl, tipRow.is_live === 1 ? 1 : 0, JSON.stringify(request), nowIso, nowIso);
    return { queued: true, id: Number(info.lastInsertRowid) };
  })();
}

// Called inline from every real-tip dispatch path: it must never break the tip flow, so errors are logged.
function fireAutoBetHook(db, opts = {}) {
  if (!opts.tipId) return;
  try {
    const tipRow = db.prepare(`SELECT id, sport, match_id, market_type, stake, odds, is_shadow, is_live, archived,
      participant1, participant2, event_name, tip_participant, match_start_at, tip_context_json
      FROM tips WHERE id = ?`).get(opts.tipId);
    if (!tipRow) {
      log('WARN', 'AUTO-BET', `tip#${opts.tipId} not found`);
      return;
    }
    const r = enqueueAutoBet(db, tipRow, { marketId: opts.marketId, side: opts.side, line: opts.line ?? null });
    log('INFO', 'AUTO-BET', r.queued ? `tip#${opts.tipId} queued as auto_bets#${r.id}`
      : `tip#${opts.tipId} not queued: ${r.reason}`);
  } catch (e) {
    log('WARN', 'AUTO-BET', `tip#${opts.tipId} enqueue failed: ${e.message}`);
  }
}

module.exports = {
  minOddFor,
  matchKeyOf,
  sourceOf,
  enqueueAutoBet,
  fireAutoBetHook,
};
