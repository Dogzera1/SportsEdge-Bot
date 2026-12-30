'use strict';

// Pinnacle's /related endpoint returns the match's own markets plus those of its derivative
// matchups ("Team (Corners)"). Football goals totals/handicaps must come from the match itself.
const PARENT = 100;
const CORNERS = 101;

const price = (designation, points, american) => ({ designation, points, price: american });
const market = (matchupId, type, prices) => ({ matchupId, type, period: 0, status: 'open', prices });
const MARKETS = [
  market(PARENT, 'total', [price('over', 2.5, -110), price('under', 2.5, -110)]),
  market(PARENT, 'spread', [price('home', -0.5, 120), price('away', 0.5, -140)]),
  market(CORNERS, 'total', [price('over', 8.5, -150), price('under', 8.5, 120)]),
  market(CORNERS, 'total', [price('over', 9.5, -110), price('under', 9.5, -110)]),
  market(CORNERS, 'total', [price('over', 10.5, 130), price('under', 10.5, -160)]),
  market(CORNERS, 'spread', [price('home', -2.5, -105), price('away', 2.5, -115)]),
  market(CORNERS, 'spread', [price('home', -3.5, 140), price('away', 3.5, -170)]),
];

function loadPinnacleWith(markets) {
  const utils = require('../lib/utils');
  const real = utils.cachedHttpGet;
  utils.cachedHttpGet = async () => ({ status: 200, body: JSON.stringify(markets) });
  const id = require.resolve('../lib/pinnacle'), shared = require.cache[id];
  delete require.cache[id];
  try {
    return require('../lib/pinnacle');
  } finally {
    utils.cachedHttpGet = real;
    // Modules loaded before hold the first copy; the tests that stub lib/pinnacle must get that one.
    if (shared) require.cache[id] = shared;
  }
}

module.exports = function (t) {
  t.test('football goals totals ignore the corners matchup\'s lines', async () => {
    const p = loadPinnacleWith(MARKETS);
    const totals = await p.getMatchupTotals(PARENT, 0, { onlyMatchupId: PARENT });
    t.assert(totals.length === 1 && totals[0].line === 2.5, JSON.stringify(totals));
  });

  t.test('football moneyline skips the corners matchup\'s "most corners" moneyline listed first', async () => {
    const ml = (id, home) => ({ matchupId: id, type: 'moneyline', period: 0, status: 'open',
      prices: [price('home', null, home), price('away', null, 150)] });
    const p = loadPinnacleWith([ml(CORNERS, 210), ml(PARENT, -200)]);
    const r = await p.getMatchupMoneylineByPeriod(PARENT, 0, { onlyMatchupId: PARENT });
    t.assert(r && r.oddsHome === 1.5, JSON.stringify(r));
  });

  t.test('football goals handicaps ignore the corners matchup\'s lines', async () => {
    const p = loadPinnacleWith(MARKETS);
    const hcp = await p.getMatchupHandicaps(PARENT, 0, { onlyMatchupId: PARENT });
    t.assert(hcp.length === 1 && hcp[0].line === -0.5, JSON.stringify(hcp));
  });
};
