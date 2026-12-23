'use strict';

/**
 * basket-train.js — trains the NBA winner logistic served by lib/basket-trained. Used by
 * POST /admin/basket-train and scripts/train-basket-model.js.
 *
 * Every game of basket_match_history is described with what was known before it (createFeatureState, the same
 * code the live prediction runs); the last 20% of games are the validation set.
 */

const fs = require('fs');
const { createFeatureState, invalidateCache, paramsPath } = require('./basket-trained');

const FEATURE_NAMES = ['elo_diff_home', 'recent_winrate_diff', 'recent_margin_diff', 'rest_days_diff',
  'season_winrate_diff', 'is_playoffs', 'h2h_winrate_home'];
const IS_PLAYOFFS = FEATURE_NAMES.indexOf('is_playoffs');
const STATE = { rolling_window: 10, elo_init: 1500, elo_k: 20, home_adv: 85 };
const SGD = { lr: 0.05, l2: 0.001, epochs: 200, batchSize: 64 };
const VAL_FRACTION = 0.2;
const MIN_SAMPLES = 200;

const _sigmoid = (z) => 1 / (1 + Math.exp(-z));
const _predict = (m, x) => _sigmoid(m.weights.reduce((z, w, k) => z + w * x[k], m.intercept));

function _samples(db) {
  const games = db.prepare(`SELECT * FROM basket_match_history WHERE home_score IS NOT NULL
      AND away_score IS NOT NULL ORDER BY game_date ASC, espn_id ASC`).all()
    .filter((g) => g.home_team_norm && g.away_team_norm);
  const state = createFeatureState(STATE);
  return games.map((g) => {
    const { features } = state.features(g.home_team_norm, g.away_team_norm, g.game_date, g.season);
    // The live state always answers 0 (no pre-game signal); the history knows.
    features[IS_PLAYOFFS] = g.season_type === 'post-season' ? 1 : 0;
    state.push(g);
    return { features, label: g.home_won, gameDate: g.game_date };
  });
}

function _sgd(samples, { lr, l2, epochs, batchSize }) {
  const train = samples.slice();
  const weights = new Array(FEATURE_NAMES.length).fill(0);
  const model = { weights, intercept: 0 };
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = train.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [train[i], train[j]] = [train[j], train[i]];
    }
    for (let i = 0; i < train.length; i += batchSize) {
      const batch = train.slice(i, i + batchSize);
      const grad = new Array(weights.length).fill(0);
      let gradB = 0;
      for (const s of batch) {
        const err = _predict(model, s.features) - s.label;
        gradB += err;
        for (let k = 0; k < weights.length; k++) grad[k] += err * s.features[k];
      }
      model.intercept -= lr * (gradB / batch.length);
      for (let k = 0; k < weights.length; k++) weights[k] -= lr * (grad[k] / batch.length + l2 * weights[k]);
    }
  }
  return model;
}

function _evaluate(model, samples) {
  const n = samples.length;
  const bins = Array.from({ length: 10 }, () => ({ p: 0, y: 0 }));
  let brier = 0, ll = 0, correct = 0;
  for (const s of samples) {
    const p = _predict(model, s.features);
    brier += (p - s.label) ** 2;
    ll -= Math.log(Math.max(1e-9, s.label === 1 ? p : 1 - p));
    if ((p >= 0.5 ? 1 : 0) === s.label) correct++;
    const bin = bins[Math.min(9, Math.floor(p * 10))];
    bin.p += p;
    bin.y += s.label;
  }
  return { brier: brier / n, ll: ll / n, acc: correct / n,
    ece: bins.reduce((sum, b) => sum + Math.abs(b.p - b.y), 0) / n };
}

/** @returns {{ok: true, nTotal: number, params: object}|{ok: false, error: string, n: number}} */
function trainBasketModel(db) {
  const samples = _samples(db);
  if (samples.length < MIN_SAMPLES) return { ok: false, error: 'insufficient_data', n: samples.length };
  const split = Math.floor(samples.length * (1 - VAL_FRACTION));
  const train = samples.slice(0, split), val = samples.slice(split);
  const model = _sgd(train, SGD);
  const trainM = _evaluate(model, train), valM = _evaluate(model, val);
  // Baseline: always 60% for the home side.
  const baseline = val.reduce((s, x) => s + (0.6 - x.label) ** 2, 0) / val.length;
  return { ok: true, nTotal: samples.length, params: {
    version: '1', trained_at: new Date().toISOString(), n_train: train.length, n_val: val.length,
    val_period: { from: val[0].gameDate, to: val[val.length - 1].gameDate },
    metrics: { train_brier: trainM.brier, train_acc: trainM.acc, val_brier: valM.brier, val_ll: valM.ll,
      val_acc: valM.acc, val_ece: valM.ece, baseline_brier: baseline,
      lift_pct: ((baseline - valM.brier) / baseline) * 100 },
    features: FEATURE_NAMES, ...model, ...STATE,
  } };
}

/** Writes the params the live model reads and drops its cache; returns the path. */
function saveBasketParams(params) {
  const file = paramsPath();
  fs.writeFileSync(file, JSON.stringify(params, null, 2));
  invalidateCache();
  return file;
}

module.exports = { trainBasketModel, saveBasketParams };
