'use strict';
// Unit tests for lib/edge-shrink (money-affecting: anchors model→fair before EV).
// Runner convention: module.exports = function(t) { t.test(name, fn); t.assert(cond,msg) }

const { applyEdgeShrink, resolveShrink, modelHasNoWeight, backtestShrink, backtestShrinkHoldout } = require('../lib/edge-shrink');

module.exports = function (t) {
  t.test('modelHasNoWeight: only when every market is fully anchored', () => {
    const off = { FOOTBALL_ML_EDGE_SHRINK: '0', FOOTBALL_MT_EDGE_SHRINK: '0' };
    t.assert(modelHasNoWeight('football', ['ml', 'totals', 'handicap'], off));
    t.assert(!modelHasNoWeight('football', ['ml', 'totals'], { ...off, FOOTBALL_MT_EDGE_SHRINK: '0.2' }));
    t.assert(!modelHasNoWeight('football', ['ml', 'totals'], {}));
  });

  // ── applyEdgeShrink ──────────────────────────────────────────────
  t.test('applyEdgeShrink shrink=1 → trust model (no-op)', () => {
    t.assert(applyEdgeShrink(0.70, 0.55, 1) === 0.70);
  });
  t.test('applyEdgeShrink shrink=0 → fully market', () => {
    t.assert(applyEdgeShrink(0.70, 0.55, 0) === 0.55);
  });
  t.test('applyEdgeShrink shrink=0.5 → midpoint', () => {
    t.assert(Math.abs(applyEdgeShrink(0.70, 0.55, 0.5) - 0.625) < 1e-9);
  });
  t.test('applyEdgeShrink pFair null → no-op', () => {
    t.assert(applyEdgeShrink(0.70, null, 0.5) === 0.70);
  });
  t.test('applyEdgeShrink shrink>1 clamps to no-op', () => {
    t.assert(applyEdgeShrink(0.70, 0.55, 1.5) === 0.70);
  });
  t.test('applyEdgeShrink shrink<0 clamps to fair', () => {
    t.assert(applyEdgeShrink(0.70, 0.55, -0.3) === 0.55);
  });
  t.test('applyEdgeShrink bad pModel → returned as-is', () => {
    t.assert(applyEdgeShrink(undefined, 0.55, 0.5) === undefined);
  });

  // ── resolveShrink ────────────────────────────────────────────────
  t.test('devigTwoWay removes the margin from a two-way price', () => {
    const { devigTwoWay } = require('../lib/edge-shrink');
    t.assert(Math.abs(devigTwoWay(1.95, 1.95) - 0.5) < 1e-9, 'even prices');
    t.assert(Math.abs(devigTwoWay(2.0, 1.9) + devigTwoWay(1.9, 2.0) - 1) < 1e-9, 'both sides sum to 1');
    t.assert(devigTwoWay(2.0, null) === null && devigTwoWay(1, 2) === null, 'invalid → null');
  });
  t.test('the fair price is the one CLV is measured against: no extra value on underdogs', () => {
    const { devigTwoWay, anchorThreeWay } = require('../lib/edge-shrink');
    const { devigEnsemble } = require('../lib/devig');
    t.assert(Math.abs(devigTwoWay(4.28, 1.25) - devigEnsemble([4.28, 1.25]).probs[0]) < 1e-9, 'two-way');
    t.assert(devigTwoWay(4.28, 1.25) < (1 / 4.28) / (1 / 4.28 + 1 / 1.25) - 0.005, 'below the proportional split');
    const fair = devigEnsemble([1.3, 5.5, 11]).probs;
    const got = anchorThreeWay('football', 'ml', [0.5, 0.3, 0.2], [1.3, 5.5, 11], { FOOTBALL_ML_EDGE_SHRINK: '0' });
    got.forEach((p, i) => t.assert(Math.abs(p - fair[i]) < 1e-9, `1X2 leg ${i}: ${p}`));
  });
  t.test('resolveShrink football defaults to 0.3', () => {
    t.assert(resolveShrink('handicap', {}, 'football') === 0.3);
  });
  t.test('resolveShrink football env hierarchy', () => {
    t.assert(resolveShrink('handicap', { FOOTBALL_MT_EDGE_SHRINK: '0.5' }, 'football') === 0.5);
    t.assert(resolveShrink('totals', { FOOTBALL_MT_EDGE_SHRINK: '0.5', FOOTBALL_TOTALS_EDGE_SHRINK: '0.2' }, 'football') === 0.2);
  });
  t.test('anchorTwoWay keeps 30% of the basket model gap to the devigged line', () => {
    const { anchorTwoWay } = require('../lib/edge-shrink');
    const fair = require('../lib/devig').devigEnsemble([3.71, 1.33]).probs[0];
    const got = anchorTwoWay('basket', 'ml', 0.422, 3.71, 1.33, {});
    t.assert(Math.abs(got - (fair + 0.3 * (0.422 - fair))) < 1e-9, String(got));
    t.assert(anchorTwoWay('basket', 'ml', 0.422, 3.71, null, {}) === 0.422, 'no other price → model');
  });
  t.test('resolveShrink ML defaults to 0.3 for every model-priced sport', () => {
    for (const sp of ['lol', 'cs', 'dota2', 'valorant', 'mma', 'darts', 'snooker', 'tabletennis']) {
      t.assert(resolveShrink('ml', {}, sp) === 0.3, sp);
    }
  });
  t.test('anchorThreeWay keeps 30% of the football 1X2 gap to the devigged line and sums to 1', () => {
    const { anchorThreeWay } = require('../lib/edge-shrink');
    const odds = [2.0, 3.5, 4.0];
    const fair = require('../lib/devig').devigEnsemble(odds).probs;
    const got = anchorThreeWay('football', 'ml', [0.7, 0.2, 0.1], odds, {});
    got.forEach((p, i) => t.assert(Math.abs(p - (fair[i] + 0.3 * ([0.7, 0.2, 0.1][i] - fair[i]))) < 1e-9, String(got)));
    t.assert(Math.abs(got.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    t.assert(anchorThreeWay('football', 'ml', [0.7, 0.2, 0.1], [2.0, null, 4.0], {})[0] === 0.7, 'missing price is a no-op');
  });
  t.test('resolveShrink tennis default 0.3 (no env)', () => {
    t.assert(resolveShrink('handicapGames', {}) === 0.3);
    t.assert(resolveShrink('ml', {}, 'tennis') === 0.3);
  });
  t.test('resolveShrink blanket TENNIS_MT_EDGE_SHRINK', () => {
    t.assert(resolveShrink('handicapGames', { TENNIS_MT_EDGE_SHRINK: '0.6' }) === 0.6);
  });
  t.test('resolveShrink per-market (HG) beats blanket', () => {
    t.assert(resolveShrink('handicapGames', { TENNIS_MT_EDGE_SHRINK: '0.6', TENNIS_HG_EDGE_SHRINK: '0.4' }) === 0.4);
  });
  t.test('resolveShrink out-of-range ignored → default', () => {
    t.assert(resolveShrink('handicapGames', { TENNIS_HG_EDGE_SHRINK: '9' }) === 0.3);
  });
  t.test('resolveShrink totalGames maps to TG tag', () => {
    t.assert(resolveShrink('totalGames', { TENNIS_TG_EDGE_SHRINK: '0.7' }) === 0.7);
  });

  // ── backtestShrink (re-gate mechanics + ROI math) ────────────────
  t.test('backtestShrink ROI math: single winner odd 2.0 → +100', () => {
    const r = backtestShrink([{ p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'win' }], { grid: [1], minEv: 8 });
    t.assert(r[0].n === 1 && r[0].roi === 100, JSON.stringify(r[0]));
  });
  t.test('backtestShrink re-gates overconfident loser out at low shrink', () => {
    // p_model 0.80 vs fair 0.50: shrink=1 → EV 60% (in); shrink=0.1 → p_used 0.53, EV 6% (filtered)
    const tips = [{ p_model: 0.80, p_implied: 0.50, odd: 2.0, result: 'loss' }];
    const r = backtestShrink(tips, { grid: [1, 0.1], minEv: 8 });
    const at1 = r.find(x => x.shrink === 1);
    const at01 = r.find(x => x.shrink === 0.1);
    t.assert(at1.n === 1 && at1.roi === -100, `at1 ${JSON.stringify(at1)}`);
    t.assert(at01.n === 0 && at01.roi === null, `at01 ${JSON.stringify(at01)}`);
  });
  t.test('backtestShrink excludes void from settled n', () => {
    const r = backtestShrink([
      { p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'void' },
      { p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'win' },
    ], { grid: [1], minEv: 8 });
    t.assert(r[0].n === 1 && r[0].roi === 100, JSON.stringify(r[0]));
  });
  t.test('backtestShrink mean CLV averaged over captured only', () => {
    const r = backtestShrink([
      { p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'win', clv_pct: 4 },
      { p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'loss', clv_pct: 2 },
    ], { grid: [1], minEv: 8 });
    t.assert(r[0].meanClv === 3, JSON.stringify(r[0]));
  });

  // ── backtestShrinkHoldout (out-of-sample validation) ─────────────
  t.test('backtestShrinkHoldout count-based time split (newest held out)', () => {
    const tips = Array.from({ length: 10 }, (_, i) => ({
      created_at: `2026-01-${String(i + 1).padStart(2, '0')}`,
      p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'win',
    }));
    const r = backtestShrinkHoldout(tips, { holdout: 0.3, minFitN: 1, minTestN: 1 });
    t.assert(r.nTotal === 10 && r.nTrain === 7 && r.nTest === 3, JSON.stringify(r));
  });

  // TRAIN: shrink=0 drops overconfident losers (EV→0) keeping the genuine winners
  // (ROI +100 > s=1 ROI 0). Input passed newest-first to prove internal time-sort.
  const _hoTrain = [
    { created_at: '2026-01-01', p_model: 0.80, p_implied: 0.50, odd: 2.0, result: 'loss' },
    { created_at: '2026-01-02', p_model: 0.60, p_implied: 0.55, odd: 2.0, result: 'win' },
    { created_at: '2026-01-03', p_model: 0.80, p_implied: 0.50, odd: 2.0, result: 'loss' },
    { created_at: '2026-01-04', p_model: 0.60, p_implied: 0.55, odd: 2.0, result: 'win' },
  ];
  t.test('backtestShrinkHoldout OOS: train-best shrink validated on held-out test', () => {
    const test = [ // at s=0 the loser is filtered, the winner kept → +100 vs baseline 0
      { created_at: '2026-02-01', p_model: 0.80, p_implied: 0.50, odd: 2.0, result: 'loss' },
      { created_at: '2026-02-02', p_model: 0.60, p_implied: 0.55, odd: 2.0, result: 'win' },
    ];
    const r = backtestShrinkHoldout([...test, ..._hoTrain], { holdout: 1 / 3, minEv: 8, minFitN: 1, minTestN: 1 });
    t.assert(r.train.bestShrink === 0, `train ${JSON.stringify(r.train)}`);
    t.assert(r.test.atBest.roi === 100 && r.test.baseline.roi === 0, JSON.stringify(r.test));
    t.assert(r.deltaOos === 100 && r.holds === true, JSON.stringify(r));
  });
  t.test('backtestShrinkHoldout catches overfit: train-best fails OOS → holds=false', () => {
    const test = [ // at s=0 the survivor (EV 10%) LOSES; the filtered one would have won
      { created_at: '2026-02-01', p_model: 0.60, p_implied: 0.55, odd: 2.0, result: 'loss' },
      { created_at: '2026-02-02', p_model: 0.80, p_implied: 0.50, odd: 2.0, result: 'win' },
    ];
    const r = backtestShrinkHoldout([...test, ..._hoTrain], { holdout: 1 / 3, minEv: 8, minFitN: 1, minTestN: 1 });
    t.assert(r.train.bestShrink === 0, JSON.stringify(r.train));
    t.assert(r.test.atBest.roi === -100 && r.test.baseline.roi === 0, JSON.stringify(r.test));
    t.assert(r.deltaOos === -100 && r.holds === false, JSON.stringify(r));
  });
  t.test('backtestShrinkHoldout insufficient test sample → holds=false, reason set', () => {
    const r = backtestShrinkHoldout([
      { created_at: '2026-01-01', p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'win' },
      { created_at: '2026-01-02', p_model: 0.6, p_implied: 0.5, odd: 2.0, result: 'win' },
    ], { holdout: 0.3, minFitN: 1, minTestN: 1 });
    t.assert(r.holds === false && r.reason === 'insufficient_data', JSON.stringify(r));
  });
};
