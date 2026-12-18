'use strict';
// lib/basket-ratings: opponent-adjusted ridge fit, point-in-time walk-forward, σ from residuals.

const assert = require('assert');
const { annotateRest, fitRatings, predictRatings, sigmaFromResiduals, intervalCoverage } =
  require('../lib/basket-ratings');
const { ratingsWalkForward } = require('../lib/model-replay');

const DAY = 86400e3;
const T0 = Date.parse('2026-01-01');
const OFF = { a: 6, b: 2, c: -1, d: -7 }; // zero-mean, so the min-norm ridge solution is the truth itself
const DEF = { a: -3, b: 4, c: 1, d: -2 };

/** Every ordered pair plays `rounds` times, one game per team every other day (no back-to-backs). */
function league(rounds, pts = (h, a) => [100 + 3 + OFF[h] - DEF[a], 100 + OFF[a] - DEF[h]]) {
  const teams = Object.keys(OFF);
  const games = [];
  let day = 0;
  for (let r = 0; r < rounds; r++) {
    for (const h of teams) {
      for (const a of teams) {
        if (h === a) continue;
        const [hs, as] = pts(h, a, r);
        games.push({ ts: T0 + day * 2 * DAY, game_date: new Date(T0 + day * 2 * DAY).toISOString().slice(0, 10),
          home: h, away: a, hs, as, key: `${day}|${h}|${a}` });
        day++;
      }
    }
  }
  return annotateRest(games);
}

const near = (a, b, eps = 1e-3) => Math.abs(a - b) < eps;

module.exports = function (t) {
  t.test('ridge fit recovers known ratings and home edge on a noiseless league', () => {
    const games = league(3);
    const fit = fitRatings(games, { asOfMs: games[games.length - 1].ts + DAY, halfLifeDays: 1e6, lambda: 1e-6 });
    t.assert(near(fit.hca, 3) && near(fit.mu, 100), `mu ${fit.mu} hca ${fit.hca}`);
    for (const k of Object.keys(OFF)) {
      const r = fit.ratings.get(k);
      t.assert(near(r.off, OFF[k]) && near(r.def, DEF[k]), `${k}: ${JSON.stringify(r)}`);
    }
    const p = predictRatings(fit, { home: 'a', away: 'd', b2bH: false, b2bA: false });
    t.assert(near(p.marginMu, 3 + OFF.a - DEF.d - (OFF.d - DEF.a)), JSON.stringify(p));
  });

  t.test('the L2 penalty pulls ratings toward 0', () => {
    const games = league(1);
    const asOfMs = games[games.length - 1].ts + DAY;
    const loose = fitRatings(games, { asOfMs, halfLifeDays: 1e6, lambda: 1e-6 }).ratings.get('a').off;
    const tight = fitRatings(games, { asOfMs, halfLifeDays: 1e6, lambda: 100 }).ratings.get('a').off;
    t.assert(tight > 0 && tight < loose / 2, `loose ${loose} tight ${tight}`);
  });

  t.test('back-to-back is read from the schedule: played the previous calendar day', () => {
    const g = (d, home, away) => ({ ts: T0 + d * DAY, home, away });
    const out = annotateRest([g(0, 'a', 'b'), g(1, 'c', 'a'), g(3, 'b', 'c')]);
    t.assert(out[1].b2bA === true && out[1].b2bH === false, JSON.stringify(out[1]));
    t.assert(!out[2].b2bH && !out[2].b2bA, JSON.stringify(out[2]));
  });

  t.test('walk-forward: a fold never sees its own or later results (ratings and σ)', () => {
    const fromMs = T0 + 20 * DAY, toMs = T0 + 80 * DAY;
    const base = league(3);
    const noisy = (r) => (h, a) => [100 + OFF[h] + (r % 2 ? 9 : -9), 100 + OFF[a]];
    const later = league(3, (h, a, r) => noisy(r)(h, a));
    // Same results before day 40, different from day 40 on (fold start = fromMs + 3 weeks = day 41).
    const mixed = base.map((g, i) => (g.ts >= T0 + 40 * DAY ? later[i] : g));
    const opts = { fromMs, toMs, foldDays: 7, halfLifeDays: 60, lambda: 5, minGames: 3 };
    const a = ratingsWalkForward(base, opts).preds, b = ratingsWalkForward(mixed, opts).preds;
    const upTo = (m) => [...m].filter(([k]) => Number(k.split('|')[0]) * 2 < 41);
    t.assert(upTo(a).length > 5, `n ${upTo(a).length}`);
    assert.deepStrictEqual(upTo(b), upTo(a));
    t.assert(JSON.stringify([...a]) !== JSON.stringify([...b]), 'later folds do see the change');
  });

  t.test('σ = RMS of the last `window` residuals; fallback below minN', () => {
    const res = [...Array(300)].map((_, i) => (i % 2 ? 12 : -12));
    t.assert(near(sigmaFromResiduals(res, { fallback: 13 }), 12), 'rms of ±12');
    t.assert(sigmaFromResiduals(res.slice(0, 50), { fallback: 13 }) === 13, 'fallback');
    const drift = [...Array(100).fill(30), ...Array(200).fill(5)];
    t.assert(near(sigmaFromResiduals(drift, { window: 200, minN: 100, fallback: 13 }), 5), 'only the last window');
  });

  t.test('interval coverage counts results inside ±0.674σ and ±1.282σ', () => {
    const rows = [0, 0.5, 1, 2].map((x) => ({ actual: x, mu: 0, sigma: 1 }));
    const c = intervalCoverage(rows);
    t.assert(c.in50 === 0.5 && c.in80 === 0.75, JSON.stringify(c));
  });
};
