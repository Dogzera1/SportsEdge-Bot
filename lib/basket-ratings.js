'use strict';

/**
 * basket-ratings.js — NBA margin/total model with opponent-adjusted ratings (basket_ratings_v1): prices the
 * basket market tips via GET /basket-trained-markets, and is what the replay (lib/model-replay replayBasket)
 * scores against the legacy rolling model.
 *
 * Points scored by a team in a game = mu + hca·home + off[team] − def[opp] + b2bOwn·(team on a back-to-back)
 * + b2bOpp·(opponent on a back-to-back). Weighted ridge: weight halves every halfLifeDays before the fit date;
 * off/def are pulled toward 0 by lambda, mu/hca/b2b are free. The legacy model averaged raw points for and
 * against, so a team that just played weak defenses looked strong; fitting both sides at once removes that.
 * Margin = home pts − away pts; total = their sum. σ comes from the model's own past out-of-sample residuals.
 */

const { walkForward } = require('./walk-forward');
const { norm } = require('./utils');

const DAY_MS = 86400e3;
const Z50 = 0.6744897501960817; // |N(0,1)| quantiles: half / 80% of outcomes fall inside ±z·σ
const Z80 = 1.2815515655446004;
const FREE = 4; // mu, hca, b2bOwn, b2bOpp; then off/def per team
// On the b2b columns only: keeps the system solvable when no back-to-back is in the sample. mu/hca stay
// unpenalised so the off/def penalty cannot trade them off against a shift of every rating.
const B2B_RIDGE = 1e-6;

/**
 * Normalised games ({ ts, home, away, hs, as }, sorted by ts) with b2bH / b2bA: the team also played the day
 * before. Only the schedule is read, which is known before the game.
 */
function annotateRest(games) {
  const last = new Map();
  return games.map((g) => {
    const out = { ...g, b2bH: last.get(g.home) === g.ts - DAY_MS, b2bA: last.get(g.away) === g.ts - DAY_MS };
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

/** Share of outcomes inside the forecast's central 50% / 80% intervals (0.5 / 0.8 when σ is right). */
function intervalCoverage(rows) {
  if (!rows.length) return { in50: null, in80: null };
  const share = (z) => rows.filter((r) => Math.abs(r.actual - r.mu) <= z * r.sigma).length / rows.length;
  return { in50: share(Z50), in80: share(Z80) };
}

const FALLBACK_SIGMA = { margin: 13, total: 18 }; // the old fixed σ, until enough residuals exist

/** basket_match_history rows with scores, normalised for the fit and annotated with back-to-backs. */
function loadBasketGames(db) {
  return annotateRest(db.prepare(`SELECT game_date, season, home_team, away_team, home_team_norm, away_team_norm,
        home_score, away_score FROM basket_match_history
      WHERE home_score IS NOT NULL AND away_score IS NOT NULL ORDER BY game_date ASC`).all()
    .filter((g) => g.home_team_norm && g.away_team_norm)
    .map((g) => ({ ...g, ts: Date.parse(g.game_date), home: g.home_team_norm, away: g.away_team_norm,
      hs: g.home_score, as: g.away_score, key: `${g.game_date}|${g.home_team_norm}|${g.away_team_norm}` })));
}

/**
 * Walk-forward: refit per fold on all games before the fold start; σ from the model's own residuals on games of
 * earlier folds. Returns the out-of-sample predictions, the last fit's global terms and σ including every
 * residual up to toMs (what the next game would be priced with).
 */
function ratingsWalkForward(games, { fromMs, toMs, foldDays = 7, halfLifeDays, lambda, minGames = 5 }) {
  const resM = [], resT = [];
  let pending = [];
  let lastFit = null;
  const flush = () => {
    for (const { g, p } of pending) { resM.push(g.hs - g.as - p.marginMu); resT.push(g.hs + g.as - p.totalMu); }
    pending = [];
  };
  const sigmas = () => ({ margin: sigmaFromResiduals(resM, { fallback: FALLBACK_SIGMA.margin }),
    total: sigmaFromResiduals(resT, { fallback: FALLBACK_SIGMA.total }) });
  const preds = walkForward(games, {
    fromMs, toMs, foldDays,
    train: (history, start) => {
      flush();
      lastFit = history.length ? fitRatings(history, { asOfMs: start, halfLifeDays, lambda }) : null;
      return { fit: lastFit, sigma: sigmas() };
    },
    predict: (m, g) => {
      const p = m.fit && predictRatings(m.fit, g, { minGames });
      if (!p) return null;
      pending.push({ g, p });
      return { muM: p.marginMu, sM: m.sigma.margin, muT: p.totalMu, sT: m.sigma.total };
    },
  });
  flush();
  const fit = lastFit && { mu: lastFit.mu, hca: lastFit.hca, b2bOwn: lastFit.b2bOwn, b2bOpp: lastFit.b2bOpp };
  return { preds: new Map(preds.map(({ match, pred }) => [match.key, pred])), lastFit: fit, sigma: sigmas() };
}

// Production (GET /basket-trained-markets → basket MT scanner). Half-life and λ chosen by the walk-forward
// replay (npm run replay -- basket), tuned on the 2024-25 season only.
const MODEL_VERSION = 'basket_ratings_v1';
const PROD_CONFIG = { halfLifeDays: 120, lambda: 5, minGames: 5 };
const REFIT_MAX_AGE_MS = 6 * 3600e3; // the decay is relative to the fit date; new results refit at once
let _cache = null;

/*
 * OLTP-cached: the fit (ridge over ~2.8k games + the walk-forward that measures σ) runs only when
 * basket_match_history gets new results or the fit is older than REFIT_MAX_AGE_MS. Per call the route pays one
 * COUNT/MAX over that table (a few thousand rows, ~1ms) plus the lookup.
 */
function _historySignature(db) {
  const r = db.prepare(`SELECT COUNT(*) AS n, MAX(game_date) AS last FROM basket_match_history
    WHERE home_score IS NOT NULL AND away_score IS NOT NULL`).get();
  return `${r.n}|${r.last}`;
}

function _build(db, nowMs, signature) {
  const games = loadBasketGames(db);
  const fromMs = games.length ? games[0].ts : nowMs;
  const { sigma } = ratingsWalkForward(games, { fromMs, toMs: nowMs, ...PROD_CONFIG });
  const fit = fitRatings(games, { asOfMs: nowMs, ...PROD_CONFIG });
  const lastTs = new Map();
  for (const g of games) { lastTs.set(g.home, g.ts); lastTs.set(g.away, g.ts); }
  return { signature, builtAt: nowMs, nGames: games.length, fit, sigma, lastTs };
}

/**
 * μ/σ of margin (home − away) and total for an NBA game, same contract as the old rolling model plus `model`.
 * startIso (the game's start) sets the back-to-back flags; without it the game is taken as today (UTC), the
 * date basket_match_history uses. Cold (a team with < 5 games) → { isCold: true }.
 */
function predictBasketRatingsMarkets(db, home, away, { startIso, nowMs = Date.now() } = {}) {
  const hN = norm(home || ''), aN = norm(away || '');
  if (!hN || !aN) return null;
  const signature = _historySignature(db);
  if (!_cache || _cache.signature !== signature || nowMs - _cache.builtAt > REFIT_MAX_AGE_MS) {
    _cache = _build(db, nowMs, signature);
  }
  const { fit, sigma, lastTs } = _cache;
  const startMs = Date.parse(startIso || '');
  const gameTs = Date.parse(new Date(Number.isFinite(startMs) ? startMs : nowMs).toISOString().slice(0, 10));
  const g = { home: hN, away: aN, b2bH: lastTs.get(hN) === gameTs - DAY_MS, b2bA: lastTs.get(aN) === gameTs - DAY_MS };
  const hGames = fit.ratings.get(hN)?.games || 0, aGames = fit.ratings.get(aN)?.games || 0;
  const p = predictRatings(fit, g, { minGames: PROD_CONFIG.minGames });
  if (!p) return { isCold: true, hGames, aGames, model: MODEL_VERSION };
  return {
    isCold: false, hGames, aGames, model: MODEL_VERSION,
    totalMu: +p.totalMu.toFixed(2), totalSigma: +sigma.total.toFixed(2),
    marginMu: +p.marginMu.toFixed(2), marginSigma: +sigma.margin.toFixed(2),
    debug: { homePts: +p.homePts.toFixed(1), awayPts: +p.awayPts.toFixed(1), homeEdge: +fit.hca.toFixed(2),
      b2bH: g.b2bH, b2bA: g.b2bA, fitAt: new Date(_cache.builtAt).toISOString(), nGames: _cache.nGames },
  };
}

function invalidateRatingsCache() { _cache = null; }

module.exports = { annotateRest, fitRatings, predictRatings, sigmaFromResiduals, intervalCoverage, loadBasketGames,
  ratingsWalkForward, predictBasketRatingsMarkets, invalidateRatingsCache, MODEL_VERSION };
