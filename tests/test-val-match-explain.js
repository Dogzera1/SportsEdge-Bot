'use strict';

const assert = require('assert');
const { buildValExplainPrompt, VAL_EXPLAIN_SCHEMA } = require('../lib/val-match-explain');

const payload = {
  match: { matchId: 1, team1: { id: 1, name: 'Sentinels' }, team2: { id: 2, name: 'Gen.G' }, event: 'Masters',
    bestOf: 3, startAt: '2026-12-12T18:00:00Z', patch: '11.10' },
  odds: { pinnacle: null, fair: null }, markets: null,
  elo: { pTeam1: 0.6, games1: 12, games2: 9, eloWeight: 0.35, available: true },
  probs: { available: true, a: 0.57, b: { Haven: { p: 0.6, weight: 0.3 } }, label: 'experimental · não validado' },
  pool: { window: { from: '2026-09-12', to: '2026-12-11' }, rows: [] },
  veto: { real: [] , predicted: [] }, maps: [], agents: { t1: {}, t2: {} },
  economy: { t1: null, t2: null }, players: { t1: null, t2: null }, form: { t1: null, t2: null }, h2h: [],
  mapHistory: {}, freshness: { stale: false }, pending: [],
};

module.exports = function (t) {
  t.test('buildValExplainPrompt flags (b) as experimental and lists the chosen maps', () => {
    const p = buildValExplainPrompt(payload, { selectedMaps: ['Haven', 'Lotus'] });
    assert.ok(/experimental/.test(p));
    assert.ok(p.includes('Haven') && p.includes('Lotus'));
    assert.ok(/NÃO sugira valor de aposta/.test(p));
    assert.ok(p.includes('peso Elo 0.35'));
  });

  t.test('VAL_EXPLAIN_SCHEMA requires the reading fields', () => {
    assert.deepStrictEqual(VAL_EXPLAIN_SCHEMA.required, ['overview', 'series', 'maps', 'market', 'gaps', 'verdict']);
  });
};
