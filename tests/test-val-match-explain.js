'use strict';

const assert = require('assert');
const { buildValExplainPrompt, VAL_EXPLAIN_SCHEMA } = require('../lib/val-match-explain');

const payload = {
  match: { matchId: 1, team1: { id: 1, name: 'Sentinels' }, team2: { id: 2, name: 'Gen.G' }, event: 'Masters',
    bestOf: 3, startAt: '2026-12-12T18:00:00Z', patch: '11.10' },
  odds: { pinnacle: null, fair: null }, markets: null,
  elo: { pTeam1: 0.6, games1: 12, games2: 9, eloWeight: 0.35, available: true },
  probs: { available: true, a: 0.57, b: { Haven: { p: 0.6, weight: 0.3 } }, label: 'experimental · não validado' },
  pool: { window: { from: '2026-09-12', to: '2026-12-11' }, rows: [{ map: 'Haven', t2: { n: 0 },
    t1: { n: 3, wins: 2, wr: 0.67, atkPct: 50, defPct: 50, atkFirstN: 1, pickPct: 40, banPct: 0, pistolPct: 50,
      small: true, vetoN: 5, vetoSmall: false } }] },
  veto: { real: [] , predicted: [] }, maps: [], agents: { t1: {}, t2: {} },
  economy: { t1: null, t2: null }, players: { t1: null, t2: null }, form: { t1: null, t2: null }, h2h: [],
  mapHistory: {}, freshness: { stale: false }, pending: [],
  meta: { depth: { label: 'últimas 4 partidas em cache' } },
};

module.exports = function (t) {
  t.test('buildValExplainPrompt flags (b) as experimental and lists the chosen maps', () => {
    const p = buildValExplainPrompt(payload, { selectedMaps: ['Haven', 'Lotus'] });
    assert.ok(/experimental/.test(p));
    assert.ok(p.includes('Haven') && p.includes('Lotus'));
    assert.ok(/NÃO sugira valor de aposta/.test(p));
    assert.ok(p.includes('peso Elo 0.35'));
    assert.ok(p.includes('pick/ban/pistol = últimas 4 partidas em cache'));
    assert.ok(p.includes('pick 40% ban 0% (de 5 vetos) pistol 50%'), p);
  });

  t.test('VAL_EXPLAIN_SCHEMA requires the reading fields', () => {
    assert.deepStrictEqual(VAL_EXPLAIN_SCHEMA.required, ['overview', 'series', 'maps', 'market', 'gaps', 'verdict']);
  });
};
