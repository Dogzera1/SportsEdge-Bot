'use strict';

const { scanKills } = require('../lib/dota-extras-scanner');

// Pro Dota maps (598 on OpenDota since 2026-11-10): median 55 kills, P(over 54.5)=0.515, P(over 49.5)=0.639.
function rawTips(line) {
  const key = 'DOTA2_TOTALKILLS_EDGE_SHRINK';
  const prev = process.env[key];
  process.env[key] = '1'; // 1 = raw model, no anchoring to the line
  try {
    return scanKills({ totals: [{ line, oddsOver: 1.9, oddsUnder: 1.9 }], mapNumber: 1, minEv: 4 });
  } finally {
    if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
  }
}

module.exports = function (t) {
  t.test('a 54.5 kills line at fair odds is no edge on either side', () => {
    const tips = rawTips(54.5);
    t.assert(tips.length === 0, JSON.stringify(tips.map(x => [x.side, x.pModel, x.ev])));
  });

  t.test('a 49.5 kills line favours the Over, as real maps go over it ~64% of the time', () => {
    const tips = rawTips(49.5);
    t.assert(tips.some(x => x.side === 'over') && !tips.some(x => x.side === 'under'),
      JSON.stringify(tips.map(x => [x.side, x.pModel, x.ev])));
  });
};
