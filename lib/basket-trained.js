'use strict';

/**
 * basket-trained.js
 *
 * Inference do modelo treinado NBA. Lê basket-trained-params.json, ao lado do DB
 * (gerado por lib/basket-train), computa features point-in-time
 * via DB query (basket_match_history), aplica weights logistic.
 *
 * Public API:
 *   hasTrainedBasketModel()        → bool
 *   predictTrainedBasket(db, home, away, gameDate?) → { pHome, pAway, confidence, features, isCold }
 *   getParams()                    → params JSON ou null
 *   invalidateCache()
 */

const fs = require('fs');
const path = require('path');

let _cached = null;
let _cachedAt = 0;
const TTL_MS = 30 * 60 * 1000;

const { _norm } = require('./basket-elo');

function paramsPath() {
  const dbPath = (process.env.DB_PATH || 'sportsedge.db').trim();
  return path.join(path.dirname(path.resolve(dbPath)), 'basket-trained-params.json');
}

function _load() {
  try {
    const p = paramsPath();
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}

function getParams() {
  const now = Date.now();
  if (_cached && (now - _cachedAt) < TTL_MS) return _cached;
  _cached = _load();
  _cachedAt = now;
  return _cached;
}

function invalidateCache() {
  _cached = null;
  _cachedAt = 0;
}

function hasTrainedBasketModel() {
  const p = getParams();
  return !!(p && Array.isArray(p.weights) && Number.isFinite(p.intercept));
}

function _sigmoid(z) { return 1 / (1 + Math.exp(-z)); }

function _expected(rA, rB) { return 1 / (1 + Math.pow(10, (rB - rA) / 400)); }

/**
 * Rolling state behind the model's features (Elo, last-10 form, season record, rest, h2h). push(game) after the
 * game, features(...) before it: shared by the live prediction and the walk-forward replay (lib/model-replay).
 */
function createFeatureState(params) {
  const ELO_INIT = params.elo_init || 1500;
  const ELO_K = params.elo_k || 20;
  const HOME_ADV = params.home_adv || 85;
  const ROLLING = params.rolling_window || 10;
  const eloMap = new Map();
  const formMap = new Map();
  const seasonMap = new Map();
  const lastDate = new Map();
  const h2hMap = new Map();
  const getEloT = (n) => eloMap.get(n) ?? ELO_INIT;
  const getRest = (n, d) => {
    const last = lastDate.get(n);
    if (!last) return 3;
    const diff = (new Date(d) - new Date(last)) / (1000 * 60 * 60 * 24);
    return Math.max(0, Math.min(7, diff));
  };
  const getRollingForm = (n) => {
    const arr = formMap.get(n) || [];
    if (!arr.length) return { wr: 0.5, margin: 0 };
    const wins = arr.filter(g => g.won).length;
    return { wr: wins / arr.length, margin: arr.reduce((s, g) => s + g.margin, 0) / arr.length };
  };
  const getSeasonWr = (n, season) => {
    const v = seasonMap.get(`${n}__${season}`);
    if (!v || (v.wins + v.losses) < 3) return 0.5;
    return v.wins / (v.wins + v.losses);
  };
  const h2hKey = (h, a) => (h < a ? `${h}__${a}` : `${a}__${h}`);
  const getH2hHome = (h, a) => {
    const v = h2hMap.get(h2hKey(h, a));
    if (!v || (v.home_wins + v.away_wins) < 2) return 0.5;
    return v.home_wins / (v.home_wins + v.away_wins);
  };
  const pushTeam = (n, season, won, margin, date) => {
    const form = formMap.get(n) || [];
    form.push({ won, margin });
    if (form.length > ROLLING) form.shift();
    formMap.set(n, form);
    const rec = seasonMap.get(`${n}__${season}`) || { wins: 0, losses: 0 };
    won ? rec.wins++ : rec.losses++;
    seasonMap.set(`${n}__${season}`, rec);
    lastDate.set(n, date);
  };

  return {
    push(g) {
      const h = g.home_team_norm, a = g.away_team_norm;
      if (!h || !a) return;
      const margin = g.home_score - g.away_score;
      const homeWon = margin > 0;
      const eloH = getEloT(h), eloA = getEloT(a);
      const delta = ELO_K * ((homeWon ? 1 : 0) - _expected(eloH + HOME_ADV, eloA));
      eloMap.set(h, eloH + delta);
      eloMap.set(a, eloA - delta);
      pushTeam(h, g.season, homeWon, margin, g.game_date);
      pushTeam(a, g.season, !homeWon, -margin, g.game_date);
      const h2h = h2hMap.get(h2hKey(h, a)) || { home_wins: 0, away_wins: 0 };
      homeWon ? h2h.home_wins++ : h2h.away_wins++;
      h2hMap.set(h2hKey(h, a), h2h);
    },
    features(h, a, date, season) {
      const eloH = getEloT(h), eloA = getEloT(a);
      const formH = getRollingForm(h), formA = getRollingForm(a);
      const restH = getRest(h, date), restA = getRest(a, date);
      const seasonWrH = getSeasonWr(h, season), seasonWrA = getSeasonWr(a, season);
      const h2hHomeWr = getH2hHome(h, a);
      const isPlayoffs = 0; // sem signal pre-game; se precisar wired via SPORTS metadata
      const hGames = (formMap.get(h) || []).length;
      const aGames = (formMap.get(a) || []).length;
      return {
        features: [
          ((eloH + HOME_ADV) - eloA) / 400,
          (formH.wr - formA.wr),
          (formH.margin - formA.margin) / 10,
          (Math.min(restH, 4) - Math.min(restA, 4)) / 4,
          (seasonWrH - seasonWrA),
          isPlayoffs,
          (h2hHomeWr - 0.5) * 2,
        ],
        isCold: hGames < 5 || aGames < 5,
        hGames,
        aGames,
        debug: { eloH, eloA, formH, formA, restH, restA, seasonWrH, seasonWrA, h2hHomeWr },
      };
    },
  };
}

// basket_match_history.season is ESPN's label: the year the season ENDS (2026-27 = 2027). Reading it as the
// start year priced every game off last season's win rate (2026-12-23).
function _seasonFromDate(date) {
  const dt = new Date(date);
  return dt.getUTCMonth() + 1 >= 8 ? dt.getUTCFullYear() + 1 : dt.getUTCFullYear();
}

/** Features of (home, away) as of gameDate (default today), from basket_match_history games before it. */
function _computeFeatures(db, home, away, gameDate, params) {
  const hN = _norm(home), aN = _norm(away);
  if (!hN || !aN) return null;
  // The Elo needs every team's history: ~3k rows per call.
  const games = db.prepare(`
    SELECT * FROM basket_match_history
    WHERE home_score IS NOT NULL ${gameDate ? 'AND game_date < ?' : ''}
    ORDER BY game_date ASC
  `).all(...(gameDate ? [gameDate] : []));
  const state = createFeatureState(params);
  for (const g of games) state.push(g);
  const date = gameDate || new Date().toISOString().slice(0, 10);
  return state.features(hN, aN, date, _seasonFromDate(date));
}

/**
 * Predição main. Aceita gameDate opcional pra prediction histórica/backtest.
 * Sem gameDate = usa estado AGORA (replay até hoje).
 */
function predictTrainedBasket(db, home, away, gameDate = null) {
  const params = getParams();
  if (!params) return null;
  const fe = _computeFeatures(db, home, away, gameDate, params);
  if (!fe) return null;
  const { features, isCold, hGames, aGames } = fe;
  let z = params.intercept;
  for (let k = 0; k < params.weights.length; k++) z += params.weights[k] * features[k];
  // No isotonic layer: fitted on ~500 games it lost to the plain logistic out of sample (2026-12-21, 1412 games:
  // log-loss 1.044 vs 0.623), handing out 0% and 100%. A params file that still carries one is ignored.
  const pHome = _sigmoid(z);
  // Confidence proxy: distance from 0.5 + games warmup
  const confidence = Math.min(1.0, Math.abs(pHome - 0.5) * 2 * (isCold ? 0.5 : 1.0));
  return {
    pHome, pAway: 1 - pHome,
    confidence,
    isCold, hGames, aGames,
    features,
    debug: fe.debug,
  };
}

module.exports = {
  hasTrainedBasketModel,
  predictTrainedBasket,
  getParams,
  invalidateCache,
  paramsPath,
  createFeatureState,
  _computeFeatures, // exposed pra testing
};
