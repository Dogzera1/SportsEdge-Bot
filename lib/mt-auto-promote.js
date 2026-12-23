'use strict';

/**
 * mt-auto-promote.js — auto-promote MT shadow → real per (sport, market) +
 * blocklist por liga problemática.
 *
 * Fluxo (cron 12h):
 *   1. Avalia (sport, market) granular nos últimos N dias (default 30).
 *   2. Se n_settled ≥ 30 AND ROI ≥ +2% → seta `<SPORT>_MARKET_TIPS_ENABLED=true`
 *      (env runtime + settings table). Tips reais MT desse sport passam a ser
 *      criadas, aparecem em "tips recentes" e contam na banca.
 *   3. Reverso: se ROI cair ≤ -5% nos últimos 14d com n_settled ≥ 30 → revert.
 *   4. Per liga (sport, market, league): se n_settled ≥ 10 AND ROI ≤ -10% →
 *      adiciona em mt_market_league_blocklist. Helper `isMtLeagueBlockedForMarket`
 *      consulta cache em memória (loaded no boot + atualizado pós-cycle).
 *   5. Audit log de cada decisão em mt_auto_promote_log.
 *
 * 2026-05-07 (P2 fix shadow=causa, real=sintoma):
 *   - PROMOTE (shadow→real) lê SHADOW (pre-promote eval permitido P2).
 *   - REVERT (real→shadow) e LEAGUE_BLOCK/UNBLOCK leem REAL (sintoma).
 *   - Pattern unificado com runMarketTipsLeakGuard etc: INNER JOIN tips
 *     is_shadow=0 + market_type + janela 14d + team norm.
 *   - Opt-out: MT_AUTO_PROMOTE_REAL_ONLY=false (legacy, mistura).
 *
 * Envs:
 *   MT_AUTO_PROMOTE                 (default true) — master switch
 *   MT_AUTO_PROMOTE_REAL_ONLY       (default true) — REVERT/LEAGUE usam real
 *   MT_AUTO_PROMOTE_MIN_SETTLED     (default 150)
 *   MT_AUTO_PROMOTE_MIN_ROI         (default 2)    — ROI floor pra promover
 *   MT_AUTO_PROMOTE_REQUIRE_CI      (default true) — IC95% gate no promote
 *   MT_AUTO_PROMOTE_CI_LOWER_THRESHOLD (default 0)
 *   MT_AUTO_PROMOTE_REVERT_ROI      (default -3)   — ROI ceiling pra reverter
 *   MT_AUTO_PROMOTE_REVERT_DAYS     (default 14)
 *   MT_AUTO_PROMOTE_LEAGUE_MIN_N    (default 10)
 *   MT_AUTO_PROMOTE_LEAGUE_ROI      (default -10)  — ROI cutoff pra blockar liga
 *   MT_AUTO_PROMOTE_LEAGUE_RESTORE  (default -3)   — ROI pra desbloquear liga
 *   MT_AUTO_PROMOTE_WINDOW_DAYS     (default 30)
 *   MT_AUTO_PROMOTE_DM_ADMIN        (default true) — DM admin a cada decisão
 *
 * Per-sport overrides (2026-05-17 — tips antigas não refletem comportamento atual):
 *   MT_AUTO_PROMOTE_WINDOW_DAYS_<SPORT>  — narrows PROMOTE window pra sport (ex:
 *     LOL=7 vs default 30). Aplica só em PROMOTE eval.
 *     REVERT/LEAGUE usam janelas próprias (revertDays/days) sem A.
 *   MT_AUTO_PROMOTE_EVAL_SINCE_<SPORT>   — ISO date (ex: '2026-05-14') que corta
 *     todas tips anteriores pra esse sport em TODAS as paths. Cross-cutting.
 *     Mais restritivo ganha vs WINDOW_DAYS.
 *     ADICIONALMENTE: sport com EVAL_SINCE setado BYPASSA FROZEN_HOLDOUT
 *     (user explicitou walk-forward; senão interseção vazia). Outros sports
 *     mantêm holdout normalmente.
 *   MT_AUTO_PROMOTE_MIN_SETTLED_<SPORT>  — override MIN_SETTLED pra sport
 *     (ex: LOL=50 / SNOOKER=20). Default global 150. REVERT usa Math.min(N, 20).
 *   MT_AUTO_PROMOTE_MIN_SETTLED_<SPORT>_<MARKET>  — override mais granular ainda
 *     pra par (sport, market) específico (ex: LOL_HANDICAP_GAMES=30). Hierarchy:
 *     pair > sport > global. Útil pra mercados com volume diferente do sport agregado.
 *   Default zero-change: sem nada setado, comportamento legacy preservado.
 */

const { log, sportEnvAlias } = require('./utils');

const SPORTS = ['lol', 'dota2', 'cs', 'cs2', 'valorant', 'tennis', 'football', 'mma', 'tabletennis', 'darts', 'snooker'];

function _normLeague(s) {
  return String(s || '').toLowerCase().trim().replace(/\s+/g, ' ');
}

function _envFloat(name, def) {
  const v = parseFloat(process.env[name]);
  return Number.isFinite(v) ? v : def;
}

function _envInt(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

// Cache em memória — populated por loadMtMarketLeagueBlocklist + refreshed pós cycle.
const _leagueBlockCache = new Set();

function loadMtMarketLeagueBlocklist(db) {
  try {
    const prevSize = _leagueBlockCache.size;
    _leagueBlockCache.clear();
    const rows = db.prepare(`SELECT sport, market, league_norm FROM mt_market_league_blocklist`).all();
    for (const r of rows) {
      _leagueBlockCache.add(`${r.sport}|${r.market}|${r.league_norm}`);
    }
    if (_leagueBlockCache.size && _leagueBlockCache.size !== prevSize) {
      log('INFO', 'MT-AUTO-PROMOTE', `Loaded ${_leagueBlockCache.size} league blocks`);
    }
  } catch (e) {
    log('DEBUG', 'MT-AUTO-PROMOTE', `loadMtMarketLeagueBlocklist err: ${e.message}`);
  }
}

function isMtLeagueBlockedForMarket(sport, market, league) {
  if (!sport || !market || !league) return false;
  return _leagueBlockCache.has(`${sport}|${market}|${_normLeague(league)}`);
}

function _logDecision(db, args) {
  try {
    db.prepare(`
      INSERT INTO mt_auto_promote_log (sport, market, league, action, reason, n, roi_pct, clv_pct)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      args.sport, args.market || null, args.league || null,
      args.action, args.reason || null,
      args.n != null ? args.n : null,
      args.roi != null ? args.roi : null,
      args.clv != null ? args.clv : null,
    );
  } catch (e) {
    log('DEBUG', 'MT-AUTO-PROMOTE', `log decision err: ${e.message}`);
  }
}

function _setMtPromoteEnv(db, sport, enabled) {
  const up = String(sport).toUpperCase();
  const envKey = `${up}_MARKET_TIPS_ENABLED`;
  const settingKey = `mt_promote_${sport}`;
  if (enabled) {
    process.env[envKey] = 'true';
  } else {
    delete process.env[envKey];
  }
  try {
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(settingKey, enabled ? 'true' : 'false');
  } catch (e) {
    // Não-fatal: env já foi setado em memória (process.env). Persistir em settings
    // table é só pra recuperação pós-restart. Log WARN porque indica DB lock/disk
    // issue que pode afetar outras escritas.
    log('WARN', 'MT-AUTO-PROMOTE', `_setMtPromoteEnv settings persist failed sport=${sport} enabled=${enabled}: ${e.message}`);
  }
}

function _isCurrentlyPromoted(sport) {
  const up = String(sport).toUpperCase();
  const aliasEnv = sportEnvAlias(up);
  return process.env[`${up}_MARKET_TIPS_ENABLED`] === 'true'
    || (aliasEnv && process.env[`${aliasEnv}_MARKET_TIPS_ENABLED`] === 'true');
}

// _NORM SQL helper — espelha _normTeam em mt-result-propagator.js:37
// (lower + remove space/dash/dot/apostrofe). JOIN com tips real exige same norm.
const _NORM_SQL = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(lower(${col}),' ',''),'-',''),'.',''),'''','')`;

// JOIN canônico market_tips_shadow ↔ tips real (is_shadow=0). Pattern unificado
// com runMarketTipsLeakGuard / runMarketTipsRoiGuardSided / runMtBucketGuardCycle.
// Garante que decisões de SINTOMA (revert, league_block) só vejam settles que
// efetivamente foram dispatched como tip real.
const _JOIN_REAL_SQL = `
  INNER JOIN tips t ON
    t.sport = mts.sport
    AND ${require('./mt-result-propagator').MT_REAL_MATCH_SQL}
    AND COALESCE(t.is_shadow, 0) = 0
    AND (t.archived IS NULL OR t.archived = 0)
    AND t.result IN ('win','loss','void','push')
    AND ABS(julianday(COALESCE(t.sent_at, t.settled_at)) - julianday(mts.created_at)) < 14
    AND (
      (${_NORM_SQL('t.participant1')} = ${_NORM_SQL('mts.team1')} AND ${_NORM_SQL('t.participant2')} = ${_NORM_SQL('mts.team2')})
      OR
      (${_NORM_SQL('t.participant1')} = ${_NORM_SQL('mts.team2')} AND ${_NORM_SQL('t.participant2')} = ${_NORM_SQL('mts.team1')})
    )
`;

// 2026-05-17 — per-sport cutoff helper (motivo: tips antigas emitidas sob
// model state diferente não refletem comportamento atual; cortar influência
// delas em auto-promote per-sport sem mexer na janela global).
//
// applyWindowOverride=true → MT_AUTO_PROMOTE_WINDOW_DAYS_<SPORT> narrows defaultDays
// applyWindowOverride=false → só MT_AUTO_PROMOTE_EVAL_SINCE_<SPORT> aplica
// Mais restritivo (cutoff mais recente) sempre ganha. Retorna formato SQLite
// 'YYYY-MM-DD HH:MM:SS' (UTC).
function _hasSinceForSport(sport) {
  const sinceStr = process.env[`MT_AUTO_PROMOTE_EVAL_SINCE_${String(sport || '').toUpperCase()}`];
  if (!sinceStr) return false;
  return !Number.isNaN(new Date(sinceStr).getTime());
}

function _effectiveCutoffISO(sport, defaultDays, opts = {}) {
  const { applyWindowOverride = true } = opts;
  const upper = String(sport || '').toUpperCase();
  const effDays = applyWindowOverride
    ? _envInt(`MT_AUTO_PROMOTE_WINDOW_DAYS_${upper}`, defaultDays)
    : defaultDays;
  let cutoffMs = Date.now() - effDays * 86400000;
  const sinceStr = process.env[`MT_AUTO_PROMOTE_EVAL_SINCE_${upper}`];
  if (sinceStr) {
    const d = new Date(sinceStr);
    if (!Number.isNaN(d.getTime()) && d.getTime() > cutoffMs) {
      cutoffMs = d.getTime();
    }
  }
  return new Date(cutoffMs).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

// Stats por (sport) — agrega TODOS os mercados. Usado pra decisão sport-level.
// 2026-05-06: adicionado profit_sq (sum of profit²) pra computar variance e
// IC 95% sem segunda query. SQLite math: variance = (sum_sq - n × mean²) / (n - 1).
//
// 2026-05-17: refactored pra per-sport loop com cutoff específico (envs
// MT_AUTO_PROMOTE_WINDOW_DAYS_<SPORT> + EVAL_SINCE_<SPORT>). Overhead
// ~11 queries × <0.5ms = <6ms total (better-sqlite3 sync).
//
// Shadow-only path. Usado para PROMOTE (pre-promote evaluation — P2 explicit
// allow). Sport ainda não tem real volume, shadow é único universo disponível.
function _statsBySport(db, defaultDays, opts = {}) {
  // Frozen holdout: exclui últimos N dias se FROZEN_HOLDOUT_DAYS setado
  // (override FROZEN_HOLDOUT_MT_AUTO_PROMOTE_DAYS). Default OFF.
  // 2026-05-17: sports com EVAL_SINCE_<SPORT> setado bypassam holdout
  // (user explicitou walk-forward; senão interseção vazia).
  const holdoutClause = require('./frozen-holdout').getHoldoutSql('mt_auto_promote', 'created_at');
  const BODY = `
    SELECT sport,
      COUNT(CASE WHEN result IN ('win','loss') THEN 1 END) AS settled,
      SUM(CASE WHEN result IN ('win','loss') THEN COALESCE(stake_units, 1) ELSE 0 END) AS stake_u,
      SUM(COALESCE(profit_units, 0)) AS profit_u,
      SUM(COALESCE(profit_units, 0) * COALESCE(profit_units, 0)) AS profit_sq,
      AVG(clv_pct) AS avg_clv,
      SUM(CASE WHEN clv_pct IS NOT NULL THEN 1 ELSE 0 END) AS clv_n
    FROM market_tips_shadow
    WHERE sport = ? AND created_at >= ?
      __HOLDOUT__
    GROUP BY sport
  `;
  const stmtWithHoldout = db.prepare(BODY.replace('__HOLDOUT__', holdoutClause));
  const stmtNoHoldout = holdoutClause ? db.prepare(BODY.replace('__HOLDOUT__', '')) : stmtWithHoldout;
  const out = [];
  for (const sport of SPORTS) {
    const cutoff = _effectiveCutoffISO(sport, defaultDays, opts);
    const stmt = _hasSinceForSport(sport) ? stmtNoHoldout : stmtWithHoldout;
    const rows = stmt.all(sport, cutoff);
    if (rows[0]) out.push(rows[0]);
  }
  return out;
}

// Real path. Usado para REVERT (sintoma — sport JÁ promovido, decisão deveria
// usar tips real). Shadow rows são filtradas pelo INNER JOIN tips is_shadow=0.
// Sport sem volume real → JOIN volta vazio → revert nunca dispara (intencional).
// 2026-05-17: per-sport cutoff. REVERT usa applyWindowOverride=false default
// (callsite passa). Apenas EVAL_SINCE_<SPORT> aplica aqui.
function _statsBySportReal(db, defaultDays, opts = {}) {
  const holdoutClause = require('./frozen-holdout').getHoldoutSql('mt_auto_promote', 'mts.created_at');
  const BODY = `
    SELECT mts.sport AS sport,
      COUNT(CASE WHEN mts.result IN ('win','loss') THEN 1 END) AS settled,
      SUM(CASE WHEN mts.result IN ('win','loss') THEN COALESCE(mts.stake_units, 1) ELSE 0 END) AS stake_u,
      SUM(COALESCE(mts.profit_units, 0)) AS profit_u,
      SUM(COALESCE(mts.profit_units, 0) * COALESCE(mts.profit_units, 0)) AS profit_sq,
      AVG(mts.clv_pct) AS avg_clv,
      SUM(CASE WHEN mts.clv_pct IS NOT NULL THEN 1 ELSE 0 END) AS clv_n
    FROM market_tips_shadow mts
    ${_JOIN_REAL_SQL}
    WHERE mts.sport = ? AND mts.created_at >= ?
      __HOLDOUT__
    GROUP BY mts.sport
  `;
  const stmtWithHoldout = db.prepare(BODY.replace('__HOLDOUT__', holdoutClause));
  const stmtNoHoldout = holdoutClause ? db.prepare(BODY.replace('__HOLDOUT__', '')) : stmtWithHoldout;
  const out = [];
  for (const sport of SPORTS) {
    const cutoff = _effectiveCutoffISO(sport, defaultDays, opts);
    const stmt = _hasSinceForSport(sport) ? stmtNoHoldout : stmtWithHoldout;
    const rows = stmt.all(sport, cutoff);
    if (rows[0]) out.push(rows[0]);
  }
  return out;
}

/**
 * Computa IC 95% do ROI baseado em SE clássico.
 * Assume stake unitário (stake_units ≈ 1) — válido pra MT shadow onde
 * stake_units default = 1. Profit_units já é signed (positivo win, negativo loss).
 *
 * @param {number} n - amostra
 * @param {number} sumProfit - sum profit_units
 * @param {number} sumProfitSq - sum profit_units²
 * @returns {{lower_pp, upper_pp, se_pp, mean_pp} | null}
 */
function _computeRoiCi(n, sumProfit, sumProfitSq) {
  if (!Number.isFinite(n) || n < 2) return null;
  const mean = sumProfit / n;
  const variance = (sumProfitSq - n * mean * mean) / (n - 1);
  if (!Number.isFinite(variance) || variance < 0) return null;
  const se = Math.sqrt(variance / n);
  return {
    mean_pp: +(mean * 100).toFixed(2),
    se_pp: +(se * 100).toFixed(2),
    lower_pp: +((mean - 1.96 * se) * 100).toFixed(2),
    upper_pp: +((mean + 1.96 * se) * 100).toFixed(2),
  };
}

// Stats por (sport, league) — usado pra decisão de league block.
// Agregamos por league SEM market porque a maioria dos sports MT só tem 1-2
// mercados ativos; granularidade extra (sport,market,league) gera samples
// minúsculos. Liga ruim em totals geralmente é ruim em handicap também
// (ineficiência da liga, não do mercado).
//
// Shadow-only path. Mantido pra opt-out legacy (MT_AUTO_PROMOTE_REAL_ONLY=false).
// Default usa _statsBySportLeagueReal — league_block é SINTOMA.
// 2026-05-17: per-sport cutoff (B only — LEAGUE precisa janela longa pra sample).
function _statsBySportLeague(db, defaultDays, opts = {}) {
  const holdoutClause = require('./frozen-holdout').getHoldoutSql('mt_auto_promote', 'created_at');
  const BODY = `
    SELECT sport, market, league,
      COUNT(CASE WHEN result IN ('win','loss') THEN 1 END) AS settled,
      SUM(CASE WHEN result IN ('win','loss') THEN COALESCE(stake_units, 1) ELSE 0 END) AS stake_u,
      SUM(COALESCE(profit_units, 0)) AS profit_u
    FROM market_tips_shadow
    WHERE sport = ? AND created_at >= ?
      __HOLDOUT__
      AND league IS NOT NULL AND TRIM(league) != ''
      AND market IS NOT NULL AND TRIM(market) != ''
    GROUP BY sport, market, league
  `;
  const stmtWithHoldout = db.prepare(BODY.replace('__HOLDOUT__', holdoutClause));
  const stmtNoHoldout = holdoutClause ? db.prepare(BODY.replace('__HOLDOUT__', '')) : stmtWithHoldout;
  const out = [];
  for (const sport of SPORTS) {
    const cutoff = _effectiveCutoffISO(sport, defaultDays, opts);
    const stmt = _hasSinceForSport(sport) ? stmtNoHoldout : stmtWithHoldout;
    const rows = stmt.all(sport, cutoff);
    for (const row of rows) out.push(row);
  }
  return out;
}

// Real path para league_block / league_unblock. Pattern unificado: INNER JOIN
// tips is_shadow=0 + market_type + janela 14d + team norm. Liga sem volume real
// → JOIN volta vazio → block nunca dispara (intencional pré-promote).
// 2026-05-17: per-sport cutoff (B only — LEAGUE precisa janela longa).
function _statsBySportLeagueReal(db, defaultDays, opts = {}) {
  const holdoutClause = require('./frozen-holdout').getHoldoutSql('mt_auto_promote', 'mts.created_at');
  const BODY = `
    SELECT mts.sport AS sport, mts.market AS market, mts.league AS league,
      COUNT(CASE WHEN mts.result IN ('win','loss') THEN 1 END) AS settled,
      SUM(CASE WHEN mts.result IN ('win','loss') THEN COALESCE(mts.stake_units, 1) ELSE 0 END) AS stake_u,
      SUM(COALESCE(mts.profit_units, 0)) AS profit_u
    FROM market_tips_shadow mts
    ${_JOIN_REAL_SQL}
    WHERE mts.sport = ? AND mts.created_at >= ?
      __HOLDOUT__
      AND mts.league IS NOT NULL AND TRIM(mts.league) != ''
      AND mts.market IS NOT NULL AND TRIM(mts.market) != ''
    GROUP BY mts.sport, mts.market, mts.league
  `;
  const stmtWithHoldout = db.prepare(BODY.replace('__HOLDOUT__', holdoutClause));
  const stmtNoHoldout = holdoutClause ? db.prepare(BODY.replace('__HOLDOUT__', '')) : stmtWithHoldout;
  const out = [];
  for (const sport of SPORTS) {
    const cutoff = _effectiveCutoffISO(sport, defaultDays, opts);
    const stmt = _hasSinceForSport(sport) ? stmtNoHoldout : stmtWithHoldout;
    const rows = stmt.all(sport, cutoff);
    for (const row of rows) out.push(row);
  }
  return out;
}

// 2026-05-17 Phase 1.3 — Aggrega shadow per (sport, market) pra PROMOTE granular
// (handicap_games separado de handicap_sets etc). Shadow path — research universe.
function _statsBySportMarket(db, defaultDays, opts = {}) {
  const holdoutClause = require('./frozen-holdout').getHoldoutSql('mt_auto_promote', 'created_at');
  const BODY = `
    SELECT sport, market,
      COUNT(CASE WHEN result IN ('win','loss') THEN 1 END) AS settled,
      SUM(CASE WHEN result IN ('win','loss') THEN COALESCE(stake_units, 1) ELSE 0 END) AS stake_u,
      SUM(COALESCE(profit_units, 0)) AS profit_u,
      SUM(COALESCE(profit_units, 0) * COALESCE(profit_units, 0)) AS profit_sq,
      AVG(clv_pct) AS avg_clv,
      SUM(CASE WHEN clv_pct IS NOT NULL THEN 1 ELSE 0 END) AS clv_n
    FROM market_tips_shadow
    WHERE sport = ? AND created_at >= ?
      __HOLDOUT__
      AND market IS NOT NULL AND TRIM(market) != ''
    GROUP BY sport, market
  `;
  const stmtWithHoldout = db.prepare(BODY.replace('__HOLDOUT__', holdoutClause));
  const stmtNoHoldout = holdoutClause ? db.prepare(BODY.replace('__HOLDOUT__', '')) : stmtWithHoldout;
  const out = [];
  for (const sport of SPORTS) {
    const cutoff = _effectiveCutoffISO(sport, defaultDays, opts);
    const stmt = _hasSinceForSport(sport) ? stmtNoHoldout : stmtWithHoldout;
    const rows = stmt.all(sport, cutoff);
    for (const row of rows) out.push(row);
  }
  return out;
}

// 2026-05-17 Phase 1.4 — Real path com JOIN tips (real, is_shadow=0).
// REVERT/LEAGUE decision usa esta path (sintoma — sport JÁ promovido).
function _statsBySportMarketReal(db, defaultDays, opts = {}) {
  const holdoutClause = require('./frozen-holdout').getHoldoutSql('mt_auto_promote', 'mts.created_at');
  const BODY = `
    SELECT mts.sport AS sport, mts.market AS market,
      COUNT(CASE WHEN mts.result IN ('win','loss') THEN 1 END) AS settled,
      SUM(CASE WHEN mts.result IN ('win','loss') THEN COALESCE(mts.stake_units, 1) ELSE 0 END) AS stake_u,
      SUM(COALESCE(mts.profit_units, 0)) AS profit_u,
      SUM(COALESCE(mts.profit_units, 0) * COALESCE(mts.profit_units, 0)) AS profit_sq,
      AVG(mts.clv_pct) AS avg_clv,
      SUM(CASE WHEN mts.clv_pct IS NOT NULL THEN 1 ELSE 0 END) AS clv_n
    FROM market_tips_shadow mts
    ${_JOIN_REAL_SQL}
    WHERE mts.sport = ? AND mts.created_at >= ?
      __HOLDOUT__
      AND mts.market IS NOT NULL AND TRIM(mts.market) != ''
    GROUP BY mts.sport, mts.market
  `;
  const stmtWithHoldout = db.prepare(BODY.replace('__HOLDOUT__', holdoutClause));
  const stmtNoHoldout = holdoutClause ? db.prepare(BODY.replace('__HOLDOUT__', '')) : stmtWithHoldout;
  const out = [];
  for (const sport of SPORTS) {
    const cutoff = _effectiveCutoffISO(sport, defaultDays, opts);
    const stmt = _hasSinceForSport(sport) ? stmtNoHoldout : stmtWithHoldout;
    const rows = stmt.all(sport, cutoff);
    for (const row of rows) out.push(row);
  }
  return out;
}

async function runMtAutoPromoteCycle(db, opts = {}) {
  if (/^(0|false|no)$/i.test(String(process.env.MT_AUTO_PROMOTE ?? 'true'))) {
    return { ok: true, skipped: 'disabled' };
  }
  const days = _envInt('MT_AUTO_PROMOTE_WINDOW_DAYS', 30);
  // 2026-05-06: minSettled 30 → 150 (default). Audit response apontou que com
  // 11 sports × 7+ markets × tiers × regimes rodando "n≥30" simultaneamente,
  // multiple comparisons sem correção fazem ~5-10% dos promotes serem ruído
  // estatístico. n=150 reduz P(false positive) drasticamente.
  const minSettled = _envInt('MT_AUTO_PROMOTE_MIN_SETTLED', 150);
  const minRoi = _envFloat('MT_AUTO_PROMOTE_MIN_ROI', 2);
  // 2026-05-06: novo gate IC 95% lower bound. Default true. Promove só se
  // ROI lower bound > MT_AUTO_PROMOTE_CI_LOWER_THRESHOLD (default 0).
  // Opt-out via MT_AUTO_PROMOTE_REQUIRE_CI=false (mantém legacy: só média).
  const requireCi = !/^(0|false|no)$/i.test(String(process.env.MT_AUTO_PROMOTE_REQUIRE_CI ?? 'true'));
  const ciLowerThreshold = _envFloat('MT_AUTO_PROMOTE_CI_LOWER_THRESHOLD', 0);
  const revertDays = _envInt('MT_AUTO_PROMOTE_REVERT_DAYS', 14);
  // 2026-05-06: -5 → -3. Walk-forward tennis mostrou ROI walk-forward -4,8% sem
  // disparar revert. Tighter threshold reverte mais cedo quando edge não persiste.
  const revertRoi = _envFloat('MT_AUTO_PROMOTE_REVERT_ROI', -3);
  const leagueMinN = _envInt('MT_AUTO_PROMOTE_LEAGUE_MIN_N', 10);
  const leagueRoiCut = _envFloat('MT_AUTO_PROMOTE_LEAGUE_ROI', -10);
  const leagueRoiRestore = _envFloat('MT_AUTO_PROMOTE_LEAGUE_RESTORE', -3);
  // 2026-05-07 (P2 fix shadow=causa, real=sintoma): REVERT (real→shadow) e
  // LEAGUE_BLOCK/UNBLOCK são SINTOMA — decisões devem usar tips real.
  // PROMOTE (shadow→real) é pre-promote eval — explicitly allowed em P2,
  // continua usando shadow puro. Default true espelha pattern dos 5 violators
  // já consertados (runMarketTipsLeakGuard etc).
  // Opt-out: MT_AUTO_PROMOTE_REAL_ONLY=false (legacy).
  const realOnly = !/^(0|false|no)$/i.test(String(process.env.MT_AUTO_PROMOTE_REAL_ONLY ?? 'true'));

  const decisions = { promoted: [], reverted: [], league_blocked: [], league_unblocked: [], rejected_by_ci: [] };

  // ── (Sport, Market)-level promote / revert (Phase 1 — 2026-05-17) ──
  // Decide per (sport, market) ao invés de sport agregado. Permite promover
  // lol/HANDICAP_GAMES sem promover lol/HANDICAP_SETS se um tem edge e outro não.
  // State persistido em mt_market_promote_state via setMtMarketPromote.
  // Consumer (bot.js) lê via isMtMarketPromoted(sport, market).
  try {
    const sportMarketRows = _statsBySportMarket(db, days, { applyWindowOverride: true });
    const revertSrcRows = realOnly
      ? _statsBySportMarketReal(db, revertDays, { applyWindowOverride: false })
      : _statsBySportMarket(db, revertDays, { applyWindowOverride: false });
    const revertBy = new Map(revertSrcRows.map(r => [`${r.sport}|${r.market}`, r]));
    const { isMtMarketPromoted, setMtMarketPromote } = require('./mt-market-promote');

    for (const r of sportMarketRows) {
      const sport = String(r.sport || '').toLowerCase();
      const market = String(r.market || '').toUpperCase();
      if (!sport || !market || !SPORTS.includes(sport)) continue;
      const settled = Number(r.settled) || 0;
      const roi = (r.stake_u > 0) ? (Number(r.profit_u) / Number(r.stake_u) * 100) : null;
      const clv = (r.clv_n > 0) ? (Number(r.avg_clv) || 0) : null;
      const promoted = isMtMarketPromoted(sport, market);
      const ci = _computeRoiCi(settled, Number(r.profit_u) || 0, Number(r.profit_sq) || 0);
      const ciPasses = !requireCi || (ci && ci.lower_pp > ciLowerThreshold);
      // 2026-05-17 Phase 1.7: hierarchy MT_AUTO_PROMOTE_MIN_SETTLED_<SPORT>_<MARKET>
      // > MT_AUTO_PROMOTE_MIN_SETTLED_<SPORT> > global default 150. Permite tunar
      // threshold por pair específico (ex: LOL_HANDICAP_GAMES=30, LOL_HANDICAP_SETS=80).
      const sportUp = sport.toUpperCase();
      const marketKey = String(market).toUpperCase().replace(/[^A-Z0-9]/g, '_');
      const minSettledForSport = _envInt(
        `MT_AUTO_PROMOTE_MIN_SETTLED_${sportUp}_${marketKey}`,
        _envInt(`MT_AUTO_PROMOTE_MIN_SETTLED_${sportUp}`, minSettled)
      );

      if (!promoted && settled >= minSettledForSport && roi != null && roi >= minRoi && ciPasses) {
        setMtMarketPromote(db, sport, market, true, { source: 'auto', reason: `auto: ROI ${roi.toFixed(1)}% n=${settled}` });
        const ciStr = ci ? ` IC95%[${ci.lower_pp},${ci.upper_pp}]pp` : '';
        _logDecision(db, { sport, market, action: 'promote', reason: `auto: ROI ${roi.toFixed(1)}%${ciStr} n=${settled}`, n: settled, roi, clv });
        decisions.promoted.push({ sport, market, roi: +roi.toFixed(1), n: settled, clv: clv != null ? +clv.toFixed(1) : null, ci });
        log('INFO', 'MT-AUTO-PROMOTE', `${sport}/${market}: PROMOVIDO ROI=${roi.toFixed(1)}%${ciStr} n=${settled}`);
      } else if (!promoted && settled >= minSettledForSport && roi != null && roi >= minRoi && !ciPasses) {
        const ciStr = ci ? ` IC95%[${ci.lower_pp},${ci.upper_pp}]pp` : ' IC=null';
        _logDecision(db, { sport, market, action: 'reject_ci', reason: `IC lower ≤ ${ciLowerThreshold}: mean ROI ${roi.toFixed(1)}%${ciStr}`, n: settled, roi });
        decisions.rejected_by_ci.push({ sport, market, roi: +roi.toFixed(1), n: settled, ci, reason: 'ic_lower_zero_or_negative' });
        log('INFO', 'MT-AUTO-PROMOTE', `${sport}/${market}: SKIP (IC inclui zero) ROI=${roi.toFixed(1)}%${ciStr} n=${settled}`);
      } else if (promoted) {
        const rv = revertBy.get(`${sport}|${market}`);
        const rvSettled = rv ? (Number(rv.settled) || 0) : 0;
        const rvRoi = (rv && rv.stake_u > 0) ? (Number(rv.profit_u) / Number(rv.stake_u) * 100) : null;
        if (rvSettled >= Math.min(minSettledForSport, 20) && rvRoi != null && rvRoi <= revertRoi) {
          setMtMarketPromote(db, sport, market, false, { source: 'auto', reason: `auto revert: ROI ${rvRoi.toFixed(1)}% n=${rvSettled}` });
          _logDecision(db, { sport, market, action: 'revert', reason: `auto: ROI ${rvRoi.toFixed(1)}% n=${rvSettled} (${revertDays}d)`, n: rvSettled, roi: rvRoi });
          decisions.reverted.push({ sport, market, roi: +rvRoi.toFixed(1), n: rvSettled });
          log('WARN', 'MT-AUTO-PROMOTE', `${sport}/${market}: REVERTIDO ROI=${rvRoi.toFixed(1)}% n=${rvSettled} (${revertDays}d)`);
        }
      }
    }
  } catch (e) {
    log('WARN', 'MT-AUTO-PROMOTE', `sport-market-level err: ${e.message}`);
  }

  // ── League-level block / unblock per (sport, market, league) ──
  // Real path (default) — block decisions só agem em ligas com volume real.
  try {
    // applyWindowOverride=false → LEAGUE precisa janela longa pra ter sample
    // por liga; A narrows demais. Só EVAL_SINCE_<SPORT> aplica.
    const leagueRows = realOnly
      ? _statsBySportLeagueReal(db, days, { applyWindowOverride: false })
      : _statsBySportLeague(db, days, { applyWindowOverride: false });
    const seenKeys = new Set();
    const upsertBlock = db.prepare(`
      INSERT INTO mt_market_league_blocklist (sport, market, league_norm, league_raw, source, reason, n, roi_pct, since)
      VALUES (?, ?, ?, ?, 'auto', ?, ?, ?, datetime('now'))
      ON CONFLICT(sport, market, league_norm) DO UPDATE SET
        reason = excluded.reason, n = excluded.n, roi_pct = excluded.roi_pct
    `);
    const deleteBlock = db.prepare(`DELETE FROM mt_market_league_blocklist WHERE sport=? AND market=? AND league_norm=?`);
    const existingBlocks = db.prepare(`SELECT sport, market, league_norm, league_raw FROM mt_market_league_blocklist WHERE source='auto'`).all();
    const existingMap = new Map(existingBlocks.map(b => [`${b.sport}|${b.market}|${b.league_norm}`, b]));

    for (const r of leagueRows) {
      const sport = String(r.sport || '').toLowerCase();
      const market = String(r.market || '').trim();
      const leagueRaw = String(r.league || '').trim();
      const leagueNorm = _normLeague(leagueRaw);
      if (!sport || !market || !leagueNorm) continue;
      const key = `${sport}|${market}|${leagueNorm}`;
      seenKeys.add(key);
      const settled = Number(r.settled) || 0;
      const roi = (r.stake_u > 0) ? (Number(r.profit_u) / Number(r.stake_u) * 100) : null;
      const isBlocked = existingMap.has(key);

      if (!isBlocked && settled >= leagueMinN && roi != null && roi <= leagueRoiCut) {
        const reason = `ROI ${roi.toFixed(1)}% n=${settled}`;
        upsertBlock.run(sport, market, leagueNorm, leagueRaw, reason, settled, +roi.toFixed(2));
        _leagueBlockCache.add(key);
        _logDecision(db, { sport, market, league: leagueRaw, action: 'league_block', reason: `auto: ${reason}`, n: settled, roi });
        decisions.league_blocked.push({ sport, market, league: leagueRaw, roi: +roi.toFixed(1), n: settled });
        log('WARN', 'MT-AUTO-PROMOTE', `${sport}/${market} ${leagueRaw}: BLOCKED ${reason}`);
      } else if (isBlocked && roi != null && settled >= leagueMinN && roi >= leagueRoiRestore) {
        deleteBlock.run(sport, market, leagueNorm);
        _leagueBlockCache.delete(key);
        const reason = `ROI ${roi.toFixed(1)}% n=${settled}`;
        _logDecision(db, { sport, market, league: leagueRaw, action: 'league_unblock', reason: `auto restore: ${reason}`, n: settled, roi });
        decisions.league_unblocked.push({ sport, market, league: leagueRaw, roi: +roi.toFixed(1), n: settled });
        log('INFO', 'MT-AUTO-PROMOTE', `${sport}/${market} ${leagueRaw}: UNBLOCKED ${reason}`);
      }
    }
  } catch (e) {
    log('WARN', 'MT-AUTO-PROMOTE', `league-level err: ${e.message}`);
  }

  // Refresh in-memory cache from DB (covers manual edits + race conditions).
  loadMtMarketLeagueBlocklist(db);
  require('./mt-market-promote').loadMtMarketPromoteCache(db);

  const total = decisions.promoted.length + decisions.reverted.length
              + decisions.league_blocked.length + decisions.league_unblocked.length;
  if (total) {
    log('INFO', 'MT-AUTO-PROMOTE', `Ciclo: promoted=${decisions.promoted.length} reverted=${decisions.reverted.length} league_blocked=${decisions.league_blocked.length} league_unblocked=${decisions.league_unblocked.length}`);
  }
  // Per-sport overrides (2026-05-17): mostra envs setadas + cutoff efetivo.
  const perSportOverrides = {};
  for (const sp of SPORTS) {
    const up = sp.toUpperCase();
    const winDaysOverride = process.env[`MT_AUTO_PROMOTE_WINDOW_DAYS_${up}`] || null;
    const sinceOverride = process.env[`MT_AUTO_PROMOTE_EVAL_SINCE_${up}`] || null;
    const minSettledOverride = process.env[`MT_AUTO_PROMOTE_MIN_SETTLED_${up}`] || null;
    if (winDaysOverride || sinceOverride || minSettledOverride) {
      const cutoffIso = _effectiveCutoffISO(sp, days, { applyWindowOverride: true });
      perSportOverrides[sp] = {
        window_days: winDaysOverride,
        eval_since: sinceOverride,
        min_settled: minSettledOverride,
        effective_cutoff_iso: cutoffIso,
      };
    }
  }
  return {
    ok: true,
    decisions,
    totals: { ...Object.fromEntries(Object.entries(decisions).map(([k, v]) => [k, v.length])) },
    config: {
      window_days: days,
      revert_days: revertDays,
      min_settled: minSettled,
      min_roi: minRoi,
      revert_roi: revertRoi,
      require_ci: requireCi,
      ci_lower_threshold: ciLowerThreshold,
      real_only: realOnly,
      per_sport_overrides: perSportOverrides,
    },
  };
}

module.exports = {
  runMtAutoPromoteCycle,
  isMtLeagueBlockedForMarket,
  loadMtMarketLeagueBlocklist,
  _statsBySportMarket,
  _statsBySportMarketReal,
};
