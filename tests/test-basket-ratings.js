'use strict';
// lib/basket-ratings: opponent-adjusted ridge fit, point-in-time walk-forward, σ from residuals, and the
// cached production entry point behind GET /basket-trained-markets.

const assert = require('assert');
const Database = require('better-sqlite3');
const { annotateRest, fitRatings, predictRatings, sigmaFromResiduals, recentBias, intervalCoverage, ratingsWalkForward,
  predictBasketRatingsMarkets, invalidateRatingsCache, MODEL_VERSION, loadBasketGames } =
  require('../lib/basket-ratings');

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

function toDb(games) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE basket_match_history (season INTEGER, season_type TEXT, game_date TEXT, home_team TEXT,
    away_team TEXT, home_team_norm TEXT, away_team_norm TEXT, home_score INTEGER, away_score INTEGER)`);
  const ins = db.prepare(`INSERT INTO basket_match_history VALUES (2026, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const g of games) {
    ins.run(g.season_type || 'regular-season', g.game_date, g.home, g.away, g.home, g.away, g.hs, g.as);
  }
  return db;
}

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

  t.test('recent bias: mean of the last 200 residuals, shrunk by 50 games', () => {
    t.assert(recentBias([]) === 0, 'no residual, no correction');
    t.assert(near(recentBias(Array(50).fill(-6)), -3), '50 games: half');
    t.assert(near(recentBias([...Array(500).fill(9), ...Array(200).fill(-5)]), -4), 'only the last 200');
  });

  t.test('totals follow a league-wide scoring drop; margins do not move with it', () => {
    // Every game from round 6 on has 10 points less than the ratings of a 2-year half-life expect.
    const drop = league(12, (h, a, r) => [103 + OFF[h] - DEF[a], 100 + OFF[a] - DEF[h]]
      .map((p) => p - (r >= 6 ? 5 : 0)));
    const opts = { fromMs: drop[0].ts + 30 * DAY, toMs: drop[drop.length - 1].ts + DAY, halfLifeDays: 730, lambda: 5 };
    const { preds } = ratingsWalkForward(drop, opts);
    const last = drop.slice(-10);
    const mean = (fn) => last.reduce((x, g) => x + fn(g, preds.get(g.key)), 0) / last.length;
    const rawBias = mean((g) => {
      const fit = fitRatings(drop.filter((o) => o.ts < g.ts), { asOfMs: g.ts, halfLifeDays: 730, lambda: 5 });
      return predictRatings(fit, g).totalMu - g.hs - g.as;
    });
    const bias = mean((g, p) => p.muT - g.hs - g.as);
    t.assert(rawBias > 3, `the plain fit over-predicts: ${rawBias}`);
    t.assert(Math.abs(bias) < rawBias / 2, `corrected ${bias} vs plain ${rawBias}`);
    t.assert(Math.abs(mean((g, p) => p.muM - (g.hs - g.as))) < 1, 'margin untouched');
  });

  t.test('interval coverage counts results inside ±0.674σ and ±1.282σ', () => {
    const rows = [0, 0.5, 1, 2].map((x) => ({ actual: x, mu: 0, sigma: 1 }));
    const c = intervalCoverage(rows);
    t.assert(c.in50 === 0.5 && c.in80 === 0.75, JSON.stringify(c));
  });

  const games = league(4);
  const NOW = games[games.length - 1].ts + DAY;

  t.test('route contract: μ/σ for margin and total plus the model tag; unknown team is cold', () => {
    invalidateRatingsCache();
    const db = toDb(games);
    const r = predictBasketRatingsMarkets(db, 'A', 'd', { nowMs: NOW });
    t.assert(r.isCold === false && r.model === MODEL_VERSION && r.model === 'basket_ratings_v2', JSON.stringify(r));
    for (const k of ['totalMu', 'totalSigma', 'marginMu', 'marginSigma']) t.assert(Number.isFinite(r[k]), k);
    t.assert(r.marginMu > 0 && r.marginSigma > 0, 'a is the stronger side at home');
    const cold = predictBasketRatingsMarkets(db, 'a', 'zz', { nowMs: NOW });
    t.assert(cold.isCold === true && cold.aGames === 0 && cold.model === MODEL_VERSION, JSON.stringify(cold));
  });

  t.test('back-to-back is set from the game start: the team played the day before', () => {
    invalidateRatingsCache();
    const db = toDb(games);
    const lastA = Math.max(...games.filter((g) => g.home === 'a' || g.away === 'a').map((g) => g.ts));
    const r = predictBasketRatingsMarkets(db, 'a', 'b', { nowMs: NOW, startIso: new Date(lastA + DAY).toISOString() });
    t.assert(r.debug.b2bH === true, JSON.stringify(r.debug));
  });

  t.test('the fit is cached; new or corrected results, or a fit older than 6h, trigger a refit', () => {
    invalidateRatingsCache();
    const db = toDb(games);
    const fitAt = (nowMs) => predictBasketRatingsMarkets(db, 'a', 'b', { nowMs }).debug.fitAt;
    const first = fitAt(NOW);
    t.assert(fitAt(NOW + 3600e3) === first, 'same history, 1h later: cached');
    db.prepare(`INSERT INTO basket_match_history VALUES (2026, 'regular-season', ?, 'c', 'd', 'c', 'd', 101, 99)`)
      .run(new Date(NOW).toISOString().slice(0, 10));
    const second = fitAt(NOW + 2 * 3600e3);
    t.assert(second !== first, 'a new result refits');
    db.prepare(`UPDATE basket_match_history SET home_score = 120 WHERE home_team = 'c' AND home_score = 101`).run();
    const third = fitAt(NOW + 3 * 3600e3);
    t.assert(third !== second, 'a score correction refits');
    t.assert(fitAt(NOW + 10 * 3600e3) !== third, 'older than 6h refits');
  });

  t.test('preseason games and All-Star "teams" stay out of the fit', () => {
    const extra = [
      { game_date: '2026-01-02', home: 'a', away: 'hapoeljerusalem', hs: 150, as: 60, season_type: 'preseason' },
      { game_date: '2026-01-03', home: 'teamstars', away: 'world', hs: 40, as: 38 },
    ];
    const loaded = loadBasketGames(toDb([...games, ...extra]));
    t.assert(loaded.length === games.length, `loaded ${loaded.length} of ${games.length} + 2 excluded`);
    t.assert(!loaded.some((g) => ['hapoeljerusalem', 'teamstars'].includes(g.home) || g.away === 'hapoeljerusalem'),
      'non-NBA rows dropped');
  });

  t.test('a refit that throws: no μ/σ without an earlier fit; with one, the last fit is served', () => {
    invalidateRatingsCache();
    const broken = toDb(games);
    broken.exec('ALTER TABLE basket_match_history RENAME COLUMN season_type TO st');
    const r = predictBasketRatingsMarkets(broken, 'a', 'b', { nowMs: NOW });
    t.assert(r.isCold === true && r.error === 'fit_unavailable' && r.marginMu === undefined, JSON.stringify(r));

    invalidateRatingsCache();
    const db = toDb(games);
    const good = predictBasketRatingsMarkets(db, 'a', 'b', { nowMs: NOW });
    db.exec('ALTER TABLE basket_match_history RENAME COLUMN season_type TO st');
    db.prepare(`INSERT INTO basket_match_history VALUES (2026, 'regular-season', ?, 'c', 'd', 'c', 'd', 101, 99)`)
      .run(new Date(NOW).toISOString().slice(0, 10));
    const after = predictBasketRatingsMarkets(db, 'a', 'b', { nowMs: NOW + 60e3 });
    t.assert(after.isCold === false && after.marginMu === good.marginMu && after.debug.fitAt === good.debug.fitAt,
      JSON.stringify(after));
  });
};
