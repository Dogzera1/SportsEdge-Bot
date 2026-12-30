// Tennis tiers with no result source (tips would end auto-void): Challenger, ITF and doubles; WTA 125 singles
// settle through ESPN.
const { tennisResultSourceMissing } = require('../lib/tennis-model');

module.exports = function (t) {
  t.test('WTA 125 singles has a source (ESPN)', () => {
    t.assert(!tennisResultSourceMissing('WTA 125k Limoges', 'Greet Minnen', 'Maria Timofeeva'), 'WTA 125k');
  });
  t.test('main tour singles has a source', () => {
    t.assert(!tennisResultSourceMissing('ATP Brisbane', 'A Player', 'B Player'), 'ATP 250');
  });
  t.test('Challenger, ITF and doubles leagues have none', () => {
    for (const lg of ['ATP Challenger La Paz', 'ITF Women Lima', 'WTA Doubles Adelaide']) {
      t.assert(tennisResultSourceMissing(lg, 'A', 'B'), lg);
    }
  });
  t.test('exhibitions and team ties have none; United Cup singles do', () => {
    for (const lg of ['Exhibition Six Kings Slam', 'United Cup - Tie Winner']) {
      t.assert(tennisResultSourceMissing(lg, 'A', 'B'), lg);
    }
    t.assert(!tennisResultSourceMissing('United Cup Women Singles - Round Robin', 'A', 'B'), 'United Cup singles');
  });
  t.test('doubles listed under a singles league name have none', () => {
    t.assert(tennisResultSourceMissing('WTA 125k Limoges', 'Jenny Lim / Amandine Monnot', 'Madeleine Brooks / Lara Salden'),
      'doubles by team name');
  });
};
