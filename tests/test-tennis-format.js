'use strict';
const assert = require('assert');
const { tennisBestOf } = require('../lib/tennis-format');
const { tennisSegmentGate, tournamentTier } = require('../lib/tennis-model');
const { extractSurface } = require('../lib/tennis-ml');

module.exports = function (t) {
  t.test('only the men\'s main draw of a Slam is best of five', () => {
    for (const l of ['ATP Australian Open - R1', 'ATP French Open - QF', 'ATP Roland Garros', 'ATP Wimbledon - R32',
      'ATP US Open - Final']) assert.strictEqual(tennisBestOf(l), 5, l);
    for (const l of ['WTA Australian Open - R1', 'WTA French Open - QF', 'WTA Wimbledon', 'ATP Wimbledon Qualifying',
      'ATP Rolex Paris Masters', 'ATP Challenger Blumenau', '']) assert.strictEqual(tennisBestOf(l), 3, l);
  });

  t.test('the best-of-five confidence bonus never reaches a women\'s Slam, and Paris is a Slam', () => {
    const women = 'WTA Australian Open - R1';
    assert.strictEqual(tennisSegmentGate(women, tennisBestOf(women)).confidenceMultiplier, 1);
    assert.strictEqual(tennisSegmentGate('ATP French Open - R1', 5).confidenceMultiplier, 1.15);
    assert.strictEqual(tournamentTier('ATP French Open - R1'), 'grandslam');
  });

  t.test('2026 clay events under their sponsor names are clay', () => {
    for (const l of ["ATP Internazionali BNL d'Italia", 'ATP BMW Open by Bitpanda', 'WTA Porsche Tennis Grand Prix',
      'WTA Upper Austria Ladies Linz', 'WTA Open Capfinances Rouen Métropole', "WTA L'Open 35 de Saint Malo",
      'WTA Oeiras Jamor Ladies Open', 'WTA Huzhou Open', 'WTA Istanbul Open', 'WTA Reto Win Tennis Cali Open',
      'WTA Quito Open', 'WTA Queretaro Open', 'WTA Lisboa Belem Open', 'WTA IEB+ Argentina Open',
      'WTA Catalonia Open Solgironès', "WTA Vanda Pharmaceuticals Mallorca Women's Championships",
      'ATP Barcelona Open Banc Sabadell']) assert.strictEqual(extractSurface(l), 'saibro', l);
    for (const l of ['WTA Samsun Open', 'WTA Jiangxi Open', 'ATP Challenger Stockholm', 'WTA China Open'])
      assert.strictEqual(extractSurface(l), 'dura', l);
    for (const l of ['ATP Stuttgart', 'ATP Mallorca Championships', 'WTA Wimbledon'])
      assert.strictEqual(extractSurface(l), 'grama', l);
  });
};
