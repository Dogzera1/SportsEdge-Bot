// Surface from league name: whole-word keywords (no 'halle'⊂'challenger'), explicit tag wins,
// South American Challenger venues read as clay.
const { extractSurface } = require('../lib/tennis-ml');

module.exports = function (t) {
  t.test("Challenger sem keyword = dura (não grama via 'halle')", () => {
    t.assert(extractSurface('ATP Challenger Monastir - R1') === 'dura', 'Monastir');
  });
  t.test('Challengers sul-americanos = saibro', () => {
    for (const lg of ['ATP Challenger Rio de Janeiro - R1', 'ATP Challenger La Paz - R1', 'ITF Women Lima']) {
      t.assert(extractSurface(lg) === 'saibro', lg);
    }
  });
  t.test('tag explícita vence keyword', () => {
    t.assert(extractSurface('Rio de Janeiro [Hard]') === 'dura', 'tag');
  });
};
