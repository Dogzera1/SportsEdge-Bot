'use strict';

/**
 * basket-ratings.js — NBA margin/total model with opponent-adjusted ratings (MODEL_VERSION): prices the
 * basket market tips via GET /basket-trained-markets, and is what the replay (lib/model-replay replayBasket)
 * scores against the legacy rolling model.
 *
 * Points scored by a team in a game = mu + hca·home + off[team] − def[opp] + b2bOwn·(team on a back-to-back)
 * + b2bOpp·(opponent on a back-to-back). Weighted ridge: weight halves every halfLifeDays before the fit date;
 * off/def are pulled toward 0 by lambda, mu/hca/b2b are free. The legacy model averaged raw points for and
 * against, so a team that just played weak defenses looked strong; fitting both sides at once removes that.
 * Margin = home pts − away pts; total = their sum + the league's recent total error (recentBias). σ comes from
 * the model's own past out-of-sample residuals.
 */

const { walkForward } = require('./walk-forward');
const { log } = require('./utils');
const { _norm } = require('./basket-elo');

const DAY_MS = 86400e3;
const Z50 = 0.6744897501960817; // |N(0,1)| quantiles: half / 80% of outcomes fall inside ±z·σ
const Z80 = 1.2815515655446004;
const FREE = 4; // mu, hca, b2bOwn, b2bOpp; then off/def per team
// On the b2b columns only: keeps the system solvable when no back-to-back is in the sample. mu/hca stay
// unpenalised so the off/def penalty cannot trade them off against a shift of every rating.
const B2B_RIDGE = 1e-6;

/*
 * Back-to-back: the team's previous game started 0-36h before this one. basket_match_history stores only the UTC
 * date of the tip-off (ESPN event date sliced), not the time, so both the fit and the live prediction compare
 * UTC-date midnights, where the rule reads "played the previous UTC day". US-Eastern dates would need the
 * tip-off time; with UTC dates an evening game followed by a next-day matinee (same UTC date) is missed.
 */
const B2B_MAX_GAP_MS = 36 * 3600e3;
const _isB2b = (prevTs, ts) => prevTs != null && ts - prevTs > 0 && ts - prevTs <= B2B_MAX_GAP_MS;

/**
 * Normalised games ({ ts, home, away, hs, as }, sorted by ts) with b2bH / b2bA. Only the schedule is read,
 * which is known before the game.
 */
function annotateRest(games) {
  const last = new Map();
  return games.map((g) => {
    const out = { ...g, b2bH: _isB2b(last.get(g.home), g.ts), b2bA: _isB2b(last.get(g.away), g.ts) };
    last.set(g.home, g.ts);
    last.set(g.away, g.ts);
    return out;
  });
}

/** Solves A·x = b in place (Gaussian elimination, partial pivoting). */
function _solve(A, b) {
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      if (!f) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

/** Ratings fitted on history (all games before asOfMs) with weight 2^(−age / halfLifeDays). */
function fitRatings(history, { asOfMs, halfLifeDays, lambda }) {
  const teams = new Map();
  for (const g of history) {
    for (const t of [g.home, g.away]) {
      if (!teams.has(t)) teams.set(t, { idx: teams.size, games: 0 });
      teams.get(t).games++;
    }
  }
  const P = FREE + 2 * teams.size;
  const A = [...Array(P)].map(() => new Float64Array(P));
  const b = new Float64Array(P);
  const off = (t) => FREE + 2 * teams.get(t).idx;
  const add = (cols, vals, y, w) => {
    for (let i = 0; i < cols.length; i++) {
      if (!vals[i]) continue;
      b[cols[i]] += w * vals[i] * y;
      for (let j = 0; j < cols.length; j++) A[cols[i]][cols[j]] += w * vals[i] * vals[j];
    }
  };
  for (const g of history) {
    const w = 2 ** (-(asOfMs - g.ts) / (halfLifeDays * DAY_MS));
    add([0, 1, 2, 3, off(g.home), off(g.away) + 1], [1, 1, +g.b2bH, +g.b2bA, 1, -1], g.hs, w);
    add([0, 1, 2, 3, off(g.away), off(g.home) + 1], [1, 0, +g.b2bA, +g.b2bH, 1, -1], g.as, w);
  }
  for (let k = 2; k < P; k++) A[k][k] += k < FREE ? B2B_RIDGE : lambda;
  const x = _solve(A, b);
  const ratings = new Map();
  for (const [t, v] of teams) {
    ratings.set(t, { off: x[FREE + 2 * v.idx], def: x[FREE + 2 * v.idx + 1], games: v.games });
  }
  return { mu: x[0], hca: x[1], b2bOwn: x[2], b2bOpp: x[3], ratings };
}

/** μ of home/away points, margin and total; null when a team has fewer than minGames in the fit. */
function predictRatings(model, g, { minGames = 5 } = {}) {
  const h = model.ratings.get(g.home), a = model.ratings.get(g.away);
  if (!h || !a || h.games < minGames || a.games < minGames) return null;
  const homePts = model.mu + model.hca + model.b2bOwn * g.b2bH + model.b2bOpp * g.b2bA + h.off - a.def;
  const awayPts = model.mu + model.b2bOwn * g.b2bA + model.b2bOpp * g.b2bH + a.off - h.def;
  return { homePts, awayPts, marginMu: homePts - awayPts, totalMu: homePts + awayPts };
}

/** σ of a Normal forecast from past residuals (actual − μ): RMS of the last `window`, fallback below minN. */
function sigmaFromResiduals(residuals, { window = 1000, minN = 200, fallback }) {
  if (residuals.length < minN) return fallback;
  const xs = residuals.slice(-window);
  return Math.sqrt(xs.reduce((s, r) => s + r * r, 0) / xs.length);
}

/**
 * League scoring moves faster than the ratings forget (120-day half-life): 2026-27 started 3 points under the fit and
 * every total tip was an over, while 2025-26 was even. Mean residual (actual − μ) of the last `window` games, pulled
 * to 0 by k games.
 */
function recentBias(residuals, { window = 200, k = 50 } = {}) {
  const xs = residuals.slice(-window);
  return xs.reduce((s, r) => s + r, 0) / (xs.length + k);
}

/** Share of outcomes inside the forecast's central 50% / 80% intervals (0.5 / 0.8 when σ is right). */
function intervalCoverage(rows) {
  if (!rows.length) return { in50: null, in80: null };
  const share = (z) => rows.filter((r) => Math.abs(r.actual - r.mu) <= z * r.sigma).length / rows.length;
  return { in50: share(Z50), in80: share(Z80) };
}

const FALLBACK_SIGMA = { margin: 13, total: 18 }; // the old fixed σ, until enough residuals exist

// Competitive NBA games only: preseason has club opponents (Hapoel Jerusalem, Melbourne United...) and rested
// starters. All-Star mini-games are tagged regular-season, so teams are also gated: an NBA team has dozens of
// regular-season games in the table, the All-Star "teams" (Team Stars, World, Team Shaq...) at most 3.
const COMPETITIVE_SEASON_TYPES = ['regular-season', 'post-season', 'play-in-season'];
const NBA_TEAM_MIN_REGULAR_GAMES = 20;

/** basket_match_history NBA games with scores, normalised for the fit and annotated with back-to-backs. */
function loadBasketGames(db) {
  const rows = db.prepare(`SELECT game_date, season, season_type, home_team, away_team, home_team_norm,
        away_team_norm, home_score, away_score FROM basket_match_history
      WHERE home_score IS NOT NULL AND away_score IS NOT NULL
        AND season_type IN (${COMPETITIVE_SEASON_TYPES.map(() => '?').join(', ')})
      ORDER BY game_date ASC`).all(...COMPETITIVE_SEASON_TYPES)
    .filter((g) => g.home_team_norm && g.away_team_norm);
  const regular = new Map();
  for (const g of rows) {
    if (g.season_type !== 'regular-season') continue;
    for (const t of [g.home_team_norm, g.away_team_norm]) regular.set(t, (regular.get(t) || 0) + 1);
  }
  const isNba = (t) => (regular.get(t) || 0) >= NBA_TEAM_MIN_REGULAR_GAMES;
  return annotateRest(rows.filter((g) => isNba(g.home_team_norm) && isNba(g.away_team_norm))
    .map((g) => ({ ...g, ts: Date.parse(g.game_date), home: g.home_team_norm, away: g.away_team_norm,
      hs: g.home_score, as: g.away_score, key: `${g.game_date}|${g.home_team_norm}|${g.away_team_norm}` })));
}

/**
 * Walk-forward: refit per fold on all games before the fold start; σ from the model's own residuals on games of
 * earlier folds, and so does the correction of the total (recentBias). Returns the out-of-sample predictions, the
 * last fit's global terms, and σ and totalBias including every residual up to toMs (what the next game is priced with).
 */
function ratingsWalkForward(games, opts) {
  const { fromMs, toMs, foldDays = 7, trainDays, halfLifeDays, lambda, minGames = 5 } = opts;
  const resM = [], resT = [], rawT = []; // rawT: before the correction, which is estimated from it
  let pending = [];
  let lastFit = null;
  const flush = () => {
    for (const { g, p, bias } of pending) {
      const raw = g.hs + g.as - p.totalMu;
      resM.push(g.hs - g.as - p.marginMu);
      rawT.push(raw);
      resT.push(raw - bias);
    }
    pending = [];
  };
  const sigmas = () => ({ margin: sigmaFromResiduals(resM, { fallback: FALLBACK_SIGMA.margin }),
    total: sigmaFromResiduals(resT, { fallback: FALLBACK_SIGMA.total }) });
  const preds = walkForward(games, {
    fromMs, toMs, foldDays, trainDays,
    train: (history, start) => {
      flush();
      lastFit = history.length ? fitRatings(history, { asOfMs: start, halfLifeDays, lambda }) : null;
      return { fit: lastFit, sigma: sigmas(), bias: recentBias(rawT) };
    },
    predict: (m, g) => {
      const p = m.fit && predictRatings(m.fit, g, { minGames });
      if (!p) return null;
      pending.push({ g, p, bias: m.bias });
      return { muM: p.marginMu, sM: m.sigma.margin, muT: p.totalMu + m.bias, sT: m.sigma.total };
    },
  });
  flush();
  const fit = lastFit && { mu: lastFit.mu, hca: lastFit.hca, b2bOwn: lastFit.b2bOwn, b2bOpp: lastFit.b2bOpp };
  return { preds: new Map(preds.map(({ match, pred }) => [match.key, pred])), lastFit: fit, sigma: sigmas(),
    totalBias: recentBias(rawT) };
}

// Production (GET /basket-trained-markets → basket MT scanner). Half-life and λ chosen by the walk-forward
// replay (npm run replay -- basket), tuned on the 2024-25 season only.
const MODEL_VERSION = 'basket_ratings_v2'; // v1: no recentBias on the total (until 2026-12-23)
// trainDays bounds the fit (at a 120-day half-life a 2-year-old game weighs ~1.5%); the σ walk-forward only
// needs its last 1000 residuals, so it starts SIGMA_LOOKBACK_DAYS back. Together they keep the refit cost
// flat as history grows.
const PROD_CONFIG = { halfLifeDays: 120, lambda: 5, minGames: 5, trainDays: 730 };
const SIGMA_LOOKBACK_DAYS = 400;
const REFIT_MAX_AGE_MS = 6 * 3600e3; // the decay is relative to the fit date; new results refit at once
const FAILED_BUILD_BACKOFF_MS = 10 * 60e3;
let _cache = null;
let _failedAt = null;

/*
 * OLTP-cached: the fit (ridge over two seasons + the walk-forward that measures σ) runs only when
 * basket_match_history gets new or corrected results or the fit is older than REFIT_MAX_AGE_MS. Per call the
 * route pays one COUNT/MAX/SUM over that table (a few thousand rows, ~1ms) plus the lookup.
 */
function _historySignature(db) {
  const r = db.prepare(`SELECT COUNT(*) AS n, MAX(game_date) AS last, SUM(home_score + away_score) AS pts
    FROM basket_match_history WHERE home_score IS NOT NULL AND away_score IS NOT NULL`).get();
  return `${r.n}|${r.last}|${r.pts}`;
}

function _build(db, nowMs, signature) {
  const games = loadBasketGames(db);
  const { sigma, totalBias } = ratingsWalkForward(games, { fromMs: nowMs - SIGMA_LOOKBACK_DAYS * DAY_MS, toMs: nowMs,
    ...PROD_CONFIG });
  const recent = games.filter((g) => g.ts >= nowMs - PROD_CONFIG.trainDays * DAY_MS);
  const fit = fitRatings(recent, { asOfMs: nowMs, ...PROD_CONFIG });
  const lastTs = new Map();
  for (const g of games) { lastTs.set(g.home, g.ts); lastTs.set(g.away, g.ts); }
  return { signature, builtAt: nowMs, nGames: recent.length, fit, sigma, totalBias, lastTs };
}

/** The cached fit, refit when stale; a failed refit keeps the last good fit and is retried after a back-off. */
function _currentFit(db, nowMs) {
  const signature = _historySignature(db);
  const stale = !_cache || _cache.signature !== signature || nowMs - _cache.builtAt > REFIT_MAX_AGE_MS;
  if (!stale || (_failedAt != null && nowMs - _failedAt < FAILED_BUILD_BACKOFF_MS)) return _cache;
  try {
    _cache = _build(db, nowMs, signature);
    _failedAt = null;
  } catch (e) {
    _failedAt = nowMs;
    log('WARN', 'BASKET-RATINGS', `refit failed (${_cache ? 'serving the last fit' : 'no fit yet'}): ${e.message}`);
  }
  return _cache;
}

/**
 * μ/σ of margin (home − away) and total for an NBA game, same contract as the old rolling model plus `model`.
 * startIso (the game's start) sets the back-to-back flags; without it the game is taken as today (UTC), the
 * date basket_match_history uses. Cold → { isCold: true }: a team with < 5 games in the fit window, i.e. an
 * unknown or renamed team, or no fit available (refit failed with no earlier fit).
 */
function predictBasketRatingsMarkets(db, home, away, { startIso, nowMs = Date.now() } = {}) {
  const hN = _norm(home), aN = _norm(away);
  if (!hN || !aN) return null;
  const cache = _currentFit(db, nowMs);
  if (!cache) return { isCold: true, hGames: 0, aGames: 0, model: MODEL_VERSION, error: 'fit_unavailable' };
  const { fit, sigma, totalBias, lastTs } = cache;
  const startMs = Date.parse(startIso || '');
  const gameTs = Date.parse(new Date(Number.isFinite(startMs) ? startMs : nowMs).toISOString().slice(0, 10));
  const g = { home: hN, away: aN, b2bH: _isB2b(lastTs.get(hN), gameTs), b2bA: _isB2b(lastTs.get(aN), gameTs) };
  const hGames = fit.ratings.get(hN)?.games || 0, aGames = fit.ratings.get(aN)?.games || 0;
  const p = predictRatings(fit, g, { minGames: PROD_CONFIG.minGames });
  if (!p) return { isCold: true, hGames, aGames, model: MODEL_VERSION };
  return {
    isCold: false, hGames, aGames, model: MODEL_VERSION,
    totalMu: +(p.totalMu + totalBias).toFixed(2), totalSigma: +sigma.total.toFixed(2),
    marginMu: +p.marginMu.toFixed(2), marginSigma: +sigma.margin.toFixed(2),
    debug: { homePts: +p.homePts.toFixed(1), awayPts: +p.awayPts.toFixed(1), homeEdge: +fit.hca.toFixed(2),
      totalBias: +totalBias.toFixed(2),
      b2bH: g.b2bH, b2bA: g.b2bA, fitAt: new Date(cache.builtAt).toISOString(), nGames: cache.nGames },
  };
}

/**
 * Finished NBA games (lib/espn-basket getFinishedMatches) into basket_match_history, the history every basket model
 * reads. Runs with the settle's result sync: the seed script only runs with the nightly retrain, which is off locally.
 */
function recordFinishedGames(db, matches) {
  const ups = db.prepare(`INSERT INTO basket_match_history (espn_id, season, season_type, game_date, home_team, away_team,
      home_team_norm, away_team_norm, home_score, away_score, home_won, league)
    VALUES (@espn_id, @season, @season_type, @game_date, @home, @away, @homeNorm, @awayNorm, @hs, @as, @won, 'nba')
    ON CONFLICT(espn_id) DO UPDATE SET home_score = excluded.home_score, away_score = excluded.away_score,
      home_won = excluded.home_won`);
  const games = matches.filter((m) => m.leagueSlug === 'nba' && !m.forfeit);
  for (const m of games) {
    ups.run({ espn_id: m.eventId, season: m.season, season_type: m.seasonType, game_date: m.startIso.slice(0, 10),
      home: m.home, away: m.away, homeNorm: _norm(m.home), awayNorm: _norm(m.away), hs: m.homeScore, as: m.awayScore,
      won: m.homeScore > m.awayScore ? 1 : 0 });
  }
  return games.length;
}

function invalidateRatingsCache() { _cache = null; _failedAt = null; }

module.exports = { annotateRest, fitRatings, predictRatings, sigmaFromResiduals, recentBias, intervalCoverage,
  loadBasketGames, ratingsWalkForward, predictBasketRatingsMarkets, recordFinishedGames, invalidateRatingsCache,
  MODEL_VERSION, PROD_CONFIG };
