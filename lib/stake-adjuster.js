/**
 * stake-adjuster.js — Multiplicador dinâmico de stake baseado em performance histórica.
 *
 * Três fatores independentes (multiplicados entre si):
 *   1. League ROI       — performance por campeonato (exige ≥20 tips settled)
 *   2. Recent streak    — últimos 15 settled por esporte (damping em drawdown)
 *   3. Daily stop-loss  — pausa o esporte se perda diária > 15% banca
 *
 * Retorna {multiplier:number, reasons:string[]}.
 * multiplier=0 → bloqueia a tip completamente.
 */

'use strict';

const { rollupLeague } = require('./league-rollup');

function _num(v) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * ROI por bucket de circuito (UFC, PFL, ATP, WTA…), e não por evento cru:
 * agrega todas as tips cujo `event_name` cai no mesmo bucket rollup do `league` passado.
 */
function getLeagueStats(db, sport, league) {
  if (!sport || !league) return null;
  const targetBucket = rollupLeague(sport, league);
  if (!targetBucket || targetBucket === '(sem liga)') return null;

  // 2026-05-06 FIX: shadow tips antes contaminavam league multiplier
  // (research-only não devia influenciar stake real). Mesmo bug do
  // auto_leak_guard_shadow_bug — filtrar is_shadow=0.
  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(TRIM(event_name), ''), '(sem liga)') AS league,
      COUNT(*) AS total,
      SUM(CASE WHEN result='win'  THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN result='loss' THEN 1 ELSE 0 END) AS losses,
      SUM(COALESCE(stake_reais, 0))  AS total_staked,
      SUM(COALESCE(profit_reais, 0)) AS total_profit
    FROM tips
    WHERE sport = ? AND result IN ('win', 'loss')
      AND COALESCE(is_shadow, 0) = 0
      AND (archived IS NULL OR archived = 0)
    GROUP BY league
  `).all(sport);

  let total = 0, wins = 0, losses = 0, totalStaked = 0, totalProfit = 0;
  for (const r of rows) {
    if (rollupLeague(sport, r.league) !== targetBucket) continue;
    total       += r.total        || 0;
    wins        += r.wins         || 0;
    losses      += r.losses       || 0;
    totalStaked += r.total_staked || 0;
    totalProfit += r.total_profit || 0;
  }
  if (!total) return null;
  const roi = totalStaked > 0 ? (totalProfit / totalStaked) * 100 : 0;
  return {
    total,
    wins,
    losses,
    totalStaked: +totalStaked.toFixed(2),
    totalProfit: +totalProfit.toFixed(2),
    roi: +roi.toFixed(2),
  };
}

/** Win/loss nos últimos N tips settled do esporte. */
function getRecentStreak(db, sport, lookback = 15) {
  // 2026-05-06 FIX: filtrar shadow — streak damping deve refletir tips reais
  // dispatched, não research-only.
  const rows = db.prepare(`
    SELECT result FROM tips
    WHERE sport = ? AND result IN ('win', 'loss')
      AND COALESCE(is_shadow, 0) = 0
      AND (archived IS NULL OR archived = 0)
    ORDER BY settled_at DESC, id DESC
    LIMIT ?
  `).all(sport, lookback);
  if (!rows.length) return { total: 0, wins: 0, losses: 0 };
  let wins = 0, losses = 0;
  for (const r of rows) {
    if (r.result === 'win') wins++;
    else if (r.result === 'loss') losses++;
  }
  return { total: rows.length, wins, losses };
}

/** P&L do dia atual (BRT por default). Positivo = lucro.
 * 2026-05-03 FIX: antes DATE('now') usava UTC; stop-loss reseta 21h BRT em vez
 * de meia-noite local. Aplica DAILY_TZ_OFFSET_H (default -3) consistente com
 * _getDailyTipCount em bot.js. */
function getDailyPnL(db, sport) {
  const tzH = parseFloat(process.env.DAILY_TZ_OFFSET_H ?? '-3');
  const offsetMod = `${tzH >= 0 ? '+' : '-'}${Math.abs(tzH)} hours`;
  // 2026-05-06 FIX: filtrar shadow — daily stop-loss deve disparar só por
  // perda REAL, não por shadow research. Antes shadow loss inflava lossPct.
  const row = db.prepare(`
    SELECT
      ROUND(SUM(COALESCE(profit_reais, 0)), 2) AS profit,
      ROUND(SUM(COALESCE(stake_reais, 0)), 2) AS staked,
      COUNT(*) AS n
    FROM tips
    WHERE sport = ? AND result IN ('win', 'loss')
      AND COALESCE(is_shadow, 0) = 0
      AND DATE(datetime(settled_at, ?)) = DATE(datetime('now', ?))
      AND (archived IS NULL OR archived = 0)
  `).get(sport, offsetMod, offsetMod);
  return {
    profit: row?.profit || 0,
    staked: row?.staked || 0,
    settledToday: row?.n || 0,
  };
}

// Daily stop-loss: 15% of the sport's bank lost today stops it, 10% cuts the stake.
function dailyStopLoss(db, sport, currentBanca) {
  const daily = getDailyPnL(db, sport);
  const lossPct = daily.profit < 0 ? Math.abs(daily.profit) / currentBanca : 0;
  if (lossPct >= 0.15) {
    return { mult: 0, blocked: 'daily_stop_loss', reason: `daily_loss=${(lossPct * 100).toFixed(1)}% banca → STOP` };
  }
  if (lossPct >= 0.10) {
    return { mult: 0.75, blocked: null, reason: `daily_loss=${(lossPct * 100).toFixed(1)}% banca → 0.75x` };
  }
  return { mult: 1, blocked: null, reason: null };
}

/** Sport bank from its settled real tips; peak = highest running balance, never below the initial bank. */
function getBankrollState(db, sport) {
  const bk = db.prepare('SELECT initial_banca, updated_at FROM bankroll WHERE sport = ?').get(sport);
  if (!bk) return null;
  const settledReal = `sport = ? AND result IS NOT NULL AND result != 'void' AND profit_reais IS NOT NULL
    AND COALESCE(archived, 0) = 0 AND COALESCE(is_shadow, 0) = 0`;
  const profit = db.prepare(`SELECT COALESCE(SUM(profit_reais), 0) AS s FROM tips WHERE ${settledReal}`).get(sport).s;
  const maxRunning = db.prepare(`SELECT MAX(running) AS m FROM (
    SELECT SUM(profit_reais) OVER (ORDER BY COALESCE(settled_at, sent_at), id) AS running
    FROM tips WHERE ${settledReal})`).get(sport).m || 0;
  const initial = bk.initial_banca;
  return { initial, current: initial + profit, peak: initial + Math.max(0, maxRunning, profit), profit,
    updatedAt: bk.updated_at };
}

/**
 * Loss brake /record-tip applies to the flat unit: drawdown from the bank's peak × daily stop-loss. Same limits as
 * bot.js applyGlobalRisk, whose cut the flat unit overwrites and which live-fair never calls.
 * Throws when the bank cannot be read: the caller must not bet.
 */
function computeRiskBrake(db, sport, env = process.env) {
  const st = getBankrollState(db, sport);
  if (!st || !(st.initial > 0)) throw new Error(`no bankroll for ${sport}`);
  const limit = (name, def) => {
    const v = parseFloat(env[`${name}_${String(sport).toUpperCase()}`] || env[name]);
    return Number.isFinite(v) ? v : def;
  };
  const drawdown = (st.peak - st.current) / st.peak;
  if (st.current <= 0 || drawdown >= limit('DRAWDOWN_HARD_LIMIT', 0.25)) {
    return { mult: 0, blocked: 'drawdown', drawdown, reasons: [`drawdown=${(drawdown * 100).toFixed(1)}%`] };
  }
  const ddMult = drawdown >= limit('DRAWDOWN_TAPER_LIMIT', 0.20) ? 0.35
    : drawdown >= limit('DRAWDOWN_SOFT_LIMIT', 0.15) ? 0.5 : 1;
  const reasons = ddMult < 1 ? [`drawdown=${(drawdown * 100).toFixed(1)}% → ${ddMult}x`] : [];
  const daily = dailyStopLoss(db, sport, st.current);
  if (daily.reason) reasons.push(daily.reason);
  return { mult: ddMult * daily.mult, blocked: daily.blocked, drawdown, reasons };
}

/**
 * Calcula multiplicador final (produto dos 3 fatores).
 * @param {object} opts
 *   opts.currentBanca — banca atual do esporte (reais) p/ daily stop-loss
 */
function computeStakeMultiplier(db, sport, league, opts = {}) {
  const reasons = [];
  let mult = 1.0;

  // Fator 1: League ROI
  const lg = getLeagueStats(db, sport, league);
  if (lg && lg.total >= 20) {
    const roi = lg.roi;
    let lgMult = 1.0;
    if (roi >= 15) lgMult = 1.20;
    else if (roi >= 5) lgMult = 1.10;
    else if (roi >= -5) lgMult = 1.00;
    else if (roi >= -15) lgMult = 0.75;
    else if (roi >= -25) lgMult = 0.50;
    else lgMult = 0.0;
    if (lgMult !== 1.0) {
      reasons.push(`${rollupLeague(sport, league)} roi=${roi}% (${lg.total} tips) → ${lgMult}x`);
    }
    mult *= lgMult;
    if (lgMult === 0) return { multiplier: 0, reasons, blocked: 'league_roi_too_low' };
  } else if (lg) {
    reasons.push(`league_sample=${lg.total}/20 (insuficiente)`);
  }

  // Fator 2: Streak
  const st = getRecentStreak(db, sport, 15);
  if (st.total >= 10) {
    let streakMult = 1.0;
    if (st.losses >= 10) streakMult = 0.50;
    else if (st.losses >= 8) streakMult = 0.75;
    else if (st.wins >= 10) streakMult = 1.10;
    if (streakMult !== 1.0) {
      reasons.push(`streak=${st.wins}W-${st.losses}L → ${streakMult}x`);
    }
    mult *= streakMult;
  }

  // Fator 3: Daily stop-loss
  const currentBanca = _num(opts.currentBanca);
  if (currentBanca && currentBanca > 0) {
    const daily = dailyStopLoss(db, sport, currentBanca);
    if (daily.reason) reasons.push(daily.reason);
    if (daily.blocked) return { multiplier: 0, reasons, blocked: daily.blocked };
    mult *= daily.mult;
  }

  // Cap [0, 1.5]
  mult = Math.max(0, Math.min(1.5, mult));
  return { multiplier: +mult.toFixed(2), reasons, blocked: null };
}

module.exports = {
  getLeagueStats,
  getRecentStreak,
  getDailyPnL,
  computeStakeMultiplier,
  getBankrollState,
  computeRiskBrake,
};
