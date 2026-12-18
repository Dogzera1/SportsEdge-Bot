'use strict';

/**
 * basket-ratings.js — candidate NBA margin/total model with opponent-adjusted ratings. Measurement only: the
 * replay (lib/model-replay replayBasket) compares it with the production model (lib/basket-trained); nothing in
 * production reads it.
 *
 * Points scored by a team in a game = mu + hca·home + off[team] − def[opp] + b2bOwn·(team on a back-to-back)
 * + b2bOpp·(opponent on a back-to-back). Weighted ridge: weight halves every halfLifeDays before the fit date;
 * off/def are pulled toward 0 by lambda, mu/hca/b2b are free. The production model averages raw points for and
 * against, so a team that just played weak defenses looks strong; fitting both sides at once removes that.
 * Margin = home pts − away pts; total = their sum. σ comes from the model's own past out-of-sample residuals.
 */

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

module.exports = { annotateRest, fitRatings, predictRatings, sigmaFromResiduals, intervalCoverage };
