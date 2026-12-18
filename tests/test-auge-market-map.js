'use strict';
// lib/auge-market-map: our queued request → the auge market title + selection the bettor clicks.
const { toAugeSelection } = require('../lib/auge-market-map');

module.exports = function (t) {
  const eq = (got, want) => JSON.stringify(got) === JSON.stringify(want);
  const check = (req, want) => {
    const got = toAugeSelection(req);
    t.assert(eq(got, want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  };

  t.test('ML t1 → match winner home', () => {
    check({ sport: 'cs', marketId: 'ML', side: 't1', marketType: 'ML' },
      { market: 'Vencedor', selection: 'home', line: null, period: null });
  });

  t.test('basket ML t2 → winner incl. overtime away', () => {
    check({ sport: 'basket', marketId: 'ML', side: 't2', marketType: 'ML' },
      { market: 'Vencedor (incl. prolongamento)', selection: 'away', line: null, period: null });
  });

  t.test('MAP2_WINNER t2 → map 2 winner away', () => {
    check({ sport: 'cs', marketId: 'MAP2_WINNER', side: 't2', marketType: 'MAP2_WINNER' },
      { market: 'Mapa 2 - vencedor', selection: 'away', line: null, period: 2 });
  });

  t.test('dota MAP_WINNER takes the map number from the tip market_type', () => {
    check({ sport: 'dota2', marketId: 'MAP_WINNER', side: 't1', marketType: 'MAP1_WINNER' },
      { market: 'Mapa 1 - vencedor', selection: 'home', line: null, period: 1 });
  });

  t.test('MT total under 2.5 (cs) → total maps under 2.5', () => {
    check({ sport: 'cs', marketId: 'total', side: 'under', line: 2.5, marketType: 'TOTAL' },
      { market: 'Total de mapas', selection: 'under', line: 2.5, period: null });
  });

  t.test('MT football totals over 2.5 → Total over', () => {
    check({ sport: 'football', marketId: 'totals', side: 'over', line: 2.5, marketType: 'TOTAL' },
      { market: 'Total', selection: 'over', line: 2.5, period: null });
  });

  t.test('MT football handicap home -1.5 → Handicap home, home line unchanged', () => {
    check({ sport: 'football', marketId: 'handicap', side: 'home', line: -1.5, marketType: 'HANDICAP' },
      { market: 'Handicap', selection: 'home', line: -1.5, period: null });
  });

  // football-mt-scanner stores the HOME line on the away side too; auge labels the away line from away's side.
  t.test('MT football handicap away on home line -1.5 → away +1.5', () => {
    check({ sport: 'football', marketId: 'handicap', side: 'away', line: -1.5, marketType: 'HANDICAP' },
      { market: 'Handicap', selection: 'away', line: 1.5, period: null });
  });

  t.test('MT football handicap away on home line +0.5 → away -0.5', () => {
    check({ sport: 'football', marketId: 'handicap', side: 'away', line: 0.5, marketType: 'HANDICAP' },
      { market: 'Handicap', selection: 'away', line: -0.5, period: null });
  });

  t.test('MT football handicap away on level line 0 → away 0, not -0', () => {
    const got = toAugeSelection({ sport: 'football', marketId: 'handicap', side: 'away', line: 0 });
    t.assert(got && Object.is(got.line, 0), JSON.stringify(got));
  });

  // User decision 2026-12-17: basket market tips stay out of real auto-bet (rough margin model, inflated EV).
  t.test('MT basket handicap and total → null (kept out of auto-bet)', () => {
    check({ sport: 'basket', marketId: 'handicap', side: 'team2', line: 6.5, marketType: 'HANDICAP' }, null);
    check({ sport: 'basket', marketId: 'total', side: 'over', line: 220.5, marketType: 'TOTAL' }, null);
  });

  t.test('MAP_WINNER for valorant and lol → map winner', () => {
    check({ sport: 'valorant', marketId: 'MAP1_WINNER', side: 't2', marketType: 'MAP1_WINNER' },
      { market: 'Mapa 1 - vencedor', selection: 'away', line: null, period: 1 });
    check({ sport: 'lol', marketId: 'MAP3_WINNER', side: 't1', marketType: 'MAP3_WINNER' },
      { market: 'Mapa 3 - vencedor', selection: 'home', line: null, period: 3 });
  });

  t.test('MT tennis handicapSets home -1.5 → Set handicap', () => {
    check({ sport: 'tennis', marketId: 'handicapSets', side: 'home', line: -1.5, marketType: 'HANDICAP_SETS' },
      { market: 'Set handicap', selection: 'home', line: -1.5, period: null });
  });

  t.test('MT valorant handicap_rounds_map1 away +3.5 → map 1 round handicap', () => {
    check({ sport: 'valorant', marketId: 'handicap_rounds_map1', side: 'away', line: 3.5,
      marketType: 'HANDICAP_ROUNDS_MAP1' },
    { market: 'Mapa 1 - ronda handicap', selection: 'away', line: 3.5, period: 1 });
  });

  t.test('MT esports handicap team2 +1.5 → map handicap away', () => {
    check({ sport: 'valorant', marketId: 'handicap', side: 'team2', line: 1.5, marketType: 'HANDICAP' },
      { market: 'Handicap de mapa', selection: 'away', line: 1.5, period: null });
  });

  t.test('MT cs total_rounds_map2 over 21.5 → map 2 total rounds', () => {
    check({ sport: 'cs', marketId: 'total_rounds_map2', side: 'over', line: 21.5, marketType: 'TOTAL_ROUNDS_MAP2' },
      { market: 'Mapa 2 - total de rondas', selection: 'over', line: 21.5, period: 2 });
  });

  t.test('MT tennis handicapGames away -3.5 → Handicap de jogo', () => {
    check({ sport: 'tennis', marketId: 'handicapGames', side: 'away', line: -3.5, marketType: 'HANDICAP_GAMES' },
      { market: 'Handicap de jogo', selection: 'away', line: -3.5, period: null });
  });

  t.test('football 1X2 draw (model 1X2_D) → 1x2 draw', () => {
    check({ sport: 'football', marketId: '1X2_D', side: 'd', marketType: '1X2_D' },
      { market: '1x2', selection: 'draw', line: null, period: null });
  });

  t.test('football svs ML h → 1x2 home', () => {
    check({ sport: 'football', marketId: 'ML', side: 'h', marketType: 'ML' },
      { market: '1x2', selection: 'home', line: null, period: null });
  });

  t.test('football 1h_totals under 1.5 → 1st half total', () => {
    check({ sport: 'football', marketId: '1h_totals', side: 'under', line: 1.5, marketType: '1H_TOTALS' },
      { market: '1º parte - total', selection: 'under', line: 1.5, period: null });
  });

  t.test('dota totalKills → null: auge only has per-map kills and the request has no map number', () => {
    check({ sport: 'dota2', marketId: 'totalKills', side: 'under', line: 55.5, marketType: 'TOTALKILLS' }, null);
  });

  t.test('unknown market → null', () => {
    check({ sport: 'cs', marketId: 'firstBlood', side: 't1', marketType: 'FIRSTBLOOD' }, null);
  });

  t.test('draw outside football → null', () => {
    check({ sport: 'cs', marketId: 'ML', side: 'd', marketType: 'ML' }, null);
  });

  t.test('total without a finite line → null', () => {
    check({ sport: 'cs', marketId: 'total', side: 'under', line: null, marketType: 'TOTAL' }, null);
  });

  t.test('side that does not fit the market (total with t1) → null', () => {
    check({ sport: 'football', marketId: 'totals', side: 't1', line: 2.5, marketType: 'TOTAL' }, null);
  });

  t.test('ML of a sport auge does not list for us (esports legacy) → null', () => {
    check({ sport: 'esports', marketId: 'ML', side: 't1', marketType: 'ML' }, null);
  });
};
