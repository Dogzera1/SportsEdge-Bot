'use strict';
// lib/betby-markets: Betby (Sportradar UOF) market/outcome ids → readable labels.
const { describe } = require('../lib/betby-markets');

module.exports = function (t) {
  t.test('betby-markets: 1X2 home', () => {
    const d = describe('1', '', '1');
    t.assert(d.market === '1X2' && d.outcome === 'casa' && d.line === null && d.known, JSON.stringify(d));
  });
  t.test('betby-markets: total with line', () => {
    const d = describe('18', 'total=2.5', '13');
    t.assert(d.market === 'Total' && d.line === '2.5' && d.outcome === 'under', JSON.stringify(d));
  });
  t.test('betby-markets: asian handicap line', () => {
    const d = describe('16', 'hcp=-0.75', '1714');
    t.assert(d.market === 'Handicap' && d.line === '-0.75' && d.outcome === 'casa', JSON.stringify(d));
  });
  t.test('betby-markets: map winner carries the map number', () => {
    const d = describe('330', 'mapnr=2', '5');
    t.assert(d.market === 'Mapa 2 — vencedor' && d.outcome === 'time 2', JSON.stringify(d));
  });
  t.test('betby-markets: unknown id stays raw and flagged', () => {
    const d = describe('900001', '', '1');
    t.assert(d.market === 'mercado 900001' && d.known === false && d.outcome === '1', JSON.stringify(d));
  });
};
