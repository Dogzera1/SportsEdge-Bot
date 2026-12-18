'use strict';

const DAY_MS = 86400e3;

/**
 * Generic walk-forward: folds of foldDays over [fromMs, toMs). train(history, foldStart) gets only matches with
 * ts < fold start and inside the training window; predict(model, match) runs per test match. Shared by the
 * replay (lib/model-replay) and by production models refit the same way (lib/basket-ratings).
 */
function walkForward(matches, { fromMs, toMs, foldDays = 7, trainDays, train, predict }) {
  const out = [];
  for (let start = fromMs; start < toMs; start += foldDays * DAY_MS) {
    const end = Math.min(toMs, start + foldDays * DAY_MS);
    const test = matches.filter((m) => m.ts >= start && m.ts < end);
    if (!test.length) continue;
    const history = matches.filter((m) => m.ts < start && (!trainDays || m.ts >= start - trainDays * DAY_MS));
    const model = train(history, start);
    for (const m of test) {
      const pred = predict(model, m);
      if (pred) out.push({ match: m, pred, foldStart: start });
    }
  }
  return out;
}

module.exports = { walkForward };
