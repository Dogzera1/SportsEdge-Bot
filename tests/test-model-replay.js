'use strict';
// lib/model-replay: walk-forward has no look-ahead; 3-way scoring vs market and value-bet selection.

const { walkForward, scoreThreeWay, summarizeScores } = require('../lib/model-replay');

const DAY = 86400e3;
const T0 = Date.parse('2026-01-01T00:00:00Z');

module.exports = function (t) {
  t.test('each fold trains only on matches before its start, inside the training window', () => {
    const matches = [...Array(30)].map((_, i) => ({ id: i, ts: T0 + i * DAY }));
    const seen = [];
    walkForward(matches, {
      fromMs: T0 + 10 * DAY, toMs: T0 + 30 * DAY, foldDays: 7, trainDays: 5,
      train: (h) => h.map((m) => m.ts),
      predict: (hist, m) => { seen.push({ m, hist }); return {}; },
    });
    t.assert(seen.length === 20, `predicted ${seen.length}`);
    t.assert(seen.every(({ m, hist }) => hist.every((ts) => ts < m.ts)), 'look-ahead');
    const first = seen[0];
    t.assert(first.hist.length === 5 && Math.min(...first.hist) === T0 + 5 * DAY, JSON.stringify(first.hist));
  });
  t.test('a fold shares one trained model: day 6 of a fold does not see days 0-5 of the same fold', () => {
    const matches = [...Array(14)].map((_, i) => ({ ts: T0 + i * DAY }));
    const sizes = [];
    walkForward(matches, { fromMs: T0 + 7 * DAY, toMs: T0 + 14 * DAY, foldDays: 7,
      train: (h) => h.length, predict: (n) => { sizes.push(n); return {}; } });
    t.assert(sizes.length === 7 && sizes.every((n) => n === 7), JSON.stringify(sizes));
  });
  t.test('a model sharper than the market on the realised side has positive skill', () => {
    const match = { league: 'L', oddH: 2.0, oddD: 3.6, oddA: 4.0, hg: 1, ag: 0 };
    const sharp = scoreThreeWay([{ match, pred: { pH: 0.7, pD: 0.2, pA: 0.1 } }]).scored[0];
    t.assert(sharp.llModel < sharp.llMkt, 'sharper on the realised side');
    t.assert(summarizeScores([sharp]).llSkill > 0, 'positive skill');
  });
  t.test('value bets: only sides with 5% <= EV <= 50% vs the market odd', () => {
    const match = { league: 'L', oddH: 2.0, oddD: 3.6, oddA: 4.0, hg: 0, ag: 2 };
    // EV home = 0.6*2-1 = 20%; draw = 0.1*3.6-1 < 0; away = 0.3*4-1 = 20%
    const { bets } = scoreThreeWay([{ match, pred: { pH: 0.6, pD: 0.1, pA: 0.3 } }]);
    t.assert(bets.map((b) => b.side).join() === 'home,away', JSON.stringify(bets));
    t.assert(bets.find((b) => b.side === 'away').won === true, 'away won 0-2');
    const wild = scoreThreeWay([{ match, pred: { pH: 0.9, pD: 0.05, pA: 0.05 } }]).bets;
    t.assert(!wild.some((b) => b.side === 'home'), 'EV 80% is above the cap');
  });
};
