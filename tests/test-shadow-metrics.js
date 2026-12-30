'use strict';
// Shadow dashboard metrics (public/shadow-metrics.js): ROI/CLV/EV exclusions.
const M = require('../public/shadow-metrics');

const row = (o) => ({
  result: null, odds: 2, closeOdds: null, clvPct: null, pModel: null,
  isLive: false, source: 'x', matchKey: 'm' + Math.random(), ...o,
});
const near = (a, b) => a != null && Math.abs(a - b) < 1e-6;

module.exports = function (t) {
  t.test('shadow-metrics: roi over W+L only', () => {
    const s = M.summarize([row({ result: 'win', odds: 2 }), row({ result: 'loss', odds: 1.8 }),
      row({ result: 'void', odds: 1.5 })]);
    t.assert(near(s.roiPct, 0), `roi ${s.roiPct}`);
    t.assert(s.voids === 1 && s.settled === 2, `voids ${s.voids} settled ${s.settled}`);
  });
  t.test('shadow-metrics: clv excludes pending and live', () => {
    const s = M.summarize([
      row({ result: 'win', odds: 2, closeOdds: 1.9 }),
      row({ result: null, odds: 2, closeOdds: 2 }),
      row({ result: 'loss', odds: 1.5, closeOdds: 1.4, isLive: true }),
    ].map(M.withClv));
    t.assert(s.clvN === 1 && near(s.clvPct, (2 / 1.9 - 1) * 100), `clvN ${s.clvN} clv ${s.clvPct}`);
  });
  t.test('shadow-metrics: clv excludes source by option', () => {
    const s = M.summarize([M.withClv(row({ result: 'win', odds: 2, closeOdds: 1.9, source: 'cs-live-fair' }))],
      { clvExcludeSource: (src) => /live-fair|dota-map/.test(src) });
    t.assert(s.clvN === 0 && s.clvPct === null, `clvN ${s.clvN}`);
  });
  t.test('shadow-metrics: null close odds stays out of clv', () => {
    const s = M.summarize([M.withClv(row({ result: 'win', closeOdds: null }))]);
    t.assert(s.settled === 1 && s.clvN === 0, `settled ${s.settled} clvN ${s.clvN}`);
  });
  t.test('shadow-metrics: declared EV skips invalid p', () => {
    const s = M.summarize([row({ result: 'win', pModel: null }), row({ result: 'loss', pModel: 0 }),
      row({ result: 'loss', pModel: 1 }), row({ result: 'win', odds: 2, pModel: 0.6 })]);
    t.assert(near(s.evDeclPct, 20), `ev ${s.evDeclPct}`);
  });
  t.test('shadow-metrics: empty input', () => {
    const s = M.summarize([]);
    t.assert(s.n === 0 && s.roiPct === null && s.clvPct === null && s.evDeclPct === null, JSON.stringify(s));
  });
  t.test('shadow-metrics: matches counts distinct matchKey', () => {
    const s = M.summarize([row({ matchKey: 'a' }), row({ matchKey: 'a' }), row({ matchKey: 'b' })]);
    t.assert(s.matches === 2, `matches ${s.matches}`);
  });
  t.test('shadow-metrics: odds bucket boundaries', () => {
    t.assert(M.oddsBucket(1.59) === '<1.6' && M.oddsBucket(1.6) === '1.6-2' && M.oddsBucket(2) === '2-2.5'
      && M.oddsBucket(3.99) === '2.5-4' && M.oddsBucket(4) === '>4', 'buckets');
  });
  t.test('shadow-metrics: normTip strips map suffix and computes clv', () => {
    const r = M.normTip({ result: 'win', odds: 2, clv_odds: 1.9, model_p_pick: 0.55, is_live: 0,
      model_label: 'cs-live-fair', match_id: 'cs_ps_1::map2', sport: 'cs2' });
    t.assert(r.matchKey === 'cs_ps_1' && near(r.clvPct, (2 / 1.9 - 1) * 100) && r.sport === 'cs', JSON.stringify(r));
  });
  t.test('shadow-metrics: close captured at emission is not a close', () => {
    const base = { result: 'win', odds: 2.5, clv_odds: 2.5, sent_at: '2026-12-10 10:00:00', match_id: 'x' };
    const stale = M.normTip({ ...base, clv_captured_at: '2026-12-10 10:03:00' });
    const real = M.normTip({ ...base, clv_odds: 2.4, clv_captured_at: '2026-12-10 18:00:00' });
    t.assert(stale.closeOdds === null && stale.clvPct === null, JSON.stringify(stale));
    t.assert(real.closeOdds === 2.4, JSON.stringify(real));
  });
  t.test('shadow-metrics: normMt maps market tip fields', () => {
    const r = M.normMt({ result: 'loss', odd: 2.19, clv_pct: 5.8, p_model: 0.51, is_live: 0,
      model_version: 'v2', sport: 'football', team1: 'A', team2: 'B' });
    t.assert(r.odds === 2.19 && r.clvPct === 5.8 && r.pModel === 0.51 && r.source === 'v2', JSON.stringify(r));
  });
  t.test('shadow-metrics: winner and draw recorded as market tips are winner bets, lines are not', () => {
    const winner = (market) => M.isWinnerBet(M.normMt({ market, odd: 2 }));
    t.assert(winner('ML') && winner('draw'), 'ML and draw');
    t.assert(!winner('handicap') && !winner('totals') && !winner('player_points'), 'lines');
  });
  t.test('shadow-metrics: both kinds of tip carry game, league and pick for the list', () => {
    const tip = M.normTip({ participant1: 'A', participant2: 'B', event_name: 'L', tip_participant: 'A' });
    const mt = M.normMt({ team1: 'A', team2: 'B', league: 'L', label: 'A vence' });
    t.assert(tip.game === 'A x B' && tip.league === 'L' && tip.pick === 'A', JSON.stringify(tip));
    t.assert(mt.game === 'A x B' && mt.league === 'L' && mt.pick === 'A vence', JSON.stringify(mt));
  });
  t.test('shadow-metrics: normTip reads stake in units with or without "u" suffix', () => {
    t.assert(M.normTip({ stake: '1.5u', odds: 2 }).stake === 1.5, 'stake 1.5u');
    t.assert(M.normTip({ stake: '2', odds: 2 }).stake === 2, 'stake 2');
    t.assert(M.normTip({ stake: null, odds: 2 }).stake === null, 'stake null');
  });
  t.test('shadow-metrics: normMt reads stake_units', () => {
    t.assert(M.normMt({ stake_units: 0.5, odd: 2 }).stake === 0.5, 'stake_units');
  });
  t.test('shadow-metrics: unit profit weighs each tip by its stake', () => {
    const s = M.summarize([row({ result: 'win', odds: 2.5, stake: 2 }), row({ result: 'loss', odds: 1.8, stake: 1 }),
      row({ result: 'void', odds: 1.5, stake: 3 }), row({ result: null, odds: 2, stake: 4 })]);
    t.assert(near(s.profitU, 2), `profitU ${s.profitU}`);
    t.assert(near(s.stakedU, 3), `stakedU ${s.stakedU}`);
  });
  t.test('shadow-metrics: tip without stake stays out of unit profit', () => {
    const s = M.summarize([row({ result: 'win', odds: 2, stake: null })]);
    t.assert(s.profitU === null && s.stakedU === 0, `profitU ${s.profitU} stakedU ${s.stakedU}`);
  });
  t.test('shadow-metrics: unitProfit per tip', () => {
    t.assert(near(M.unitProfit({ result: 'win', odds: 1.9, stake: 2 }), 1.8), 'win');
    t.assert(near(M.unitProfit({ result: 'loss', odds: 1.9, stake: 2 }), -2), 'loss');
    t.assert(M.unitProfit({ result: 'void', odds: 1.9, stake: 2 }) === 0, 'void');
    t.assert(M.unitProfit({ result: null, odds: 1.9, stake: 2 }) === null, 'pending');
  });
  t.test('shadow-metrics: evPct per tip from model p and odd, pending included', () => {
    t.assert(near(M.evPct({ pModel: 0.6829, odds: 2, result: null }), 36.58), 'pending EV');
    t.assert(M.evPct({ pModel: null, odds: 2 }) === null, 'no p');
    t.assert(M.evPct({ pModel: 0.6, odds: 1 }) === null, 'bad odd');
  });
  t.test('shadow-metrics: groupBy sorts by n desc', () => {
    const g = M.groupBy([row({ source: 'a' }), row({ source: 'b' }), row({ source: 'b' })], (r) => r.source);
    t.assert(g[0].key === 'b' && g[0].n === 2 && g[1].key === 'a', JSON.stringify(g.map((x) => x.key)));
  });
};
