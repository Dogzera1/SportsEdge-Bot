'use strict';
// lib/basket-train: the one trainer behind POST /admin/basket-train and scripts/train-basket-model.js.
const Database = require('better-sqlite3');
const { trainBasketModel } = require('../lib/basket-train');

const TEAMS = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff'];

/** One round of 3 games a day; the team earlier in TEAMS wins, by 5 points per place. */
function makeDb(days) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE basket_match_history (espn_id TEXT, season INTEGER, season_type TEXT, game_date TEXT,
    home_team_norm TEXT, away_team_norm TEXT, home_score INTEGER, away_score INTEGER, home_won INTEGER)`);
  const ins = db.prepare(`INSERT INTO basket_match_history VALUES (?, 2026, 'regular-season', ?, ?, ?, ?, ?, ?)`);
  for (let day = 0; day < days; day++) {
    const date = new Date(Date.UTC(2025, 9, 20 + day)).toISOString().slice(0, 10);
    const order = TEAMS.map((_, k) => TEAMS[(k * (day % 2 ? 5 : 1) + day) % TEAMS.length]);
    for (let i = 0; i < 3; i++) {
      const [h, a] = [order[2 * i], order[2 * i + 1]];
      const margin = 5 * (TEAMS.indexOf(a) - TEAMS.indexOf(h));
      ins.run(`${day}-${i}`, date, h, a, 100 + margin, 100, margin > 0 ? 1 : 0);
    }
  }
  return db;
}

module.exports = function (t) {
  t.test('too few games: an error, no params', () => {
    const r = trainBasketModel(makeDb(50));
    t.assert(!r.ok && r.error === 'insufficient_data' && r.n === 150 && !r.params, JSON.stringify(r));
  });

  t.test('a predictable league: beats the 60%-home baseline out of sample, on the newest 20% of games', () => {
    const { ok, nTotal, params } = trainBasketModel(makeDb(120));
    t.assert(ok && nTotal === 360 && params.n_train === 288 && params.n_val === 72, `${nTotal} ${params.n_val}`);
    t.assert(params.metrics.val_acc > 0.9 && params.metrics.lift_pct > 50, JSON.stringify(params.metrics));
    t.assert(params.val_period.from === '2026-01-24', params.val_period.from);
    t.assert(params.weights.length === params.features.length && Number.isFinite(params.intercept), 'servable params');
  });
};
