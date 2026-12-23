#!/usr/bin/env node
'use strict';

/**
 * Trains the NBA winner model (lib/basket-train) on basket_match_history and writes basket-trained-params.json next
 * to the DB. Run scripts/seed-basket-history.js first. Same as POST /admin/basket-train.
 *
 * Run: node scripts/train-basket-model.js
 */

const path = require('path');
const Database = require('better-sqlite3');
const { trainBasketModel, saveBasketParams } = require('../lib/basket-train');

const db = new Database(path.resolve(process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
const r = trainBasketModel(db);
db.close();
if (!r.ok) {
  console.error(`[TRAIN] ${r.error} (${r.n} games): run seed-basket-history.js first`);
  process.exit(1);
}
const { n_train: nTrain, n_val: nVal, metrics: m, features, weights, intercept } = r.params;
console.log(`[TRAIN] train=${nTrain} val=${nVal} brier=${m.val_brier.toFixed(4)} ll=${m.val_ll.toFixed(4)}`
  + ` acc=${(m.val_acc * 100).toFixed(1)}% ece=${m.val_ece.toFixed(4)} lift=${m.lift_pct.toFixed(1)}%`);
console.log(`[TRAIN] intercept ${intercept.toFixed(4)}  `
  + `${features.map((f, k) => `${f} ${weights[k].toFixed(4)}`).join('  ')}`);
console.log(`[TRAIN] saved: ${saveBasketParams(r.params)}`);
