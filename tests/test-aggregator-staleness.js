'use strict';
const assert = require('assert');
const { freshJogos } = require('../lib/odds-aggregator-client');

const NOW = Date.parse('2026-12-15T12:00:00Z');
const jogo = (odds) => ({ id: 1, mandante: 'A', visitante: 'B', odds });

module.exports = function (t) {
  t.test('a bookmaker whose odds were last scraped an hour ago is dropped', () => {
    const out = freshJogos([jogo([
      { casa: 'betano', atualizado_em: '2026-12-15T11:55:00Z' },
      { casa: 'kto', atualizado_em: '2026-12-15T11:00:00Z' },
    ])], 30, NOW);
    assert.deepStrictEqual(out[0].odds.map(o => o.casa), ['betano']);
  });

  t.test('a game with only stale bookmakers is dropped', () => {
    const out = freshJogos([jogo([{ casa: 'kto', atualizado_em: '2026-12-15T10:00:00Z' }])], 30, NOW);
    assert.strictEqual(out.length, 0);
  });
};
