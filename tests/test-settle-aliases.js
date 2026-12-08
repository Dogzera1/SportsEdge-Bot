/**
 * Settle name-match: tabelas REAIS de alias (server.js não é require-able —
 * sobe o servidor —, então o literal é extraído do fonte).
 *
 * Football tem 2 name-matches distintos no settle:
 *   - row-find: _TEAM_ALIASES + _norm (strip de/da/do), exige os 2 times
 *   - win/loss: FOOTBALL_ALIASES + norm via nameMatches (NÃO strip "do")
 */

const fs = require('fs');
const path = require('path');
const { nameMatches } = require('../lib/name-match');
const { _norm, _TEAM_ALIASES } = require('../lib/football-poisson-trained');

function loadAliasTable(name) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = src.indexOf(`const ${name} = {`);
  if (start < 0) throw new Error(`${name} não encontrado em server.js`);
  const open = src.indexOf('{', start);
  const close = src.indexOf('\n};', open);
  return new Function(`return (${src.slice(open, close + 2)});`)();
}

// Espelha o row-find inline do settle (server.js, Tentativa 3 football).
function rowFindMatches(tipT1, tipT2, rowT1, rowT2) {
  const variants = (n) => {
    const v = _norm(n);
    const alias = _TEAM_ALIASES[v];
    return alias ? [v, alias] : [v];
  };
  const t1v = variants(tipT1), t2v = variants(tipT2);
  const c1 = _norm(rowT1), c2 = _norm(rowT2);
  const hit = (vs, c) => vs.some(v => v === c || _TEAM_ALIASES[v] === c);
  return (hit(t1v, c1) && hit(t2v, c2)) || (hit(t1v, c2) && hit(t2v, c1));
}

module.exports = function runTests(t) {
  const FOOTBALL_ALIASES = loadAliasTable('FOOTBALL_ALIASES');
  const LOL_ALIASES = loadAliasTable('LOL_ALIASES');

  t.test('football win/loss: "Inter" sozinho nunca vira win (quarantine)', () => {
    for (const winner of ['Internacional', 'Internazionale', 'FC Internazionale Milano']) {
      const r = nameMatches('Inter', winner, { aliases: FOOTBALL_ALIASES });
      t.assert(r.match === false, `"Inter" vs "${winner}" não pode casar (got ${r.method})`);
      t.assert(r.method === 'substring_weak', `"Inter" vs "${winner}" deve ir pra quarantine (got ${r.method})`);
    }
  });

  t.test('football win/loss: formas inequívocas casam o time certo', () => {
    const ok = (a, b) => nameMatches(a, b, { aliases: FOOTBALL_ALIASES }).match;
    t.assert(ok('Inter Milan', 'FC Internazionale Milano'), 'Inter Milan × FC Internazionale Milano');
    t.assert(ok('Inter de Milão', 'Internazionale'), 'Inter de Milão × Internazionale');
    t.assert(ok('SC Internacional', 'Internacional'), 'SC Internacional × Internacional');
    t.assert(!ok('Inter Milan', 'Internacional'), 'Inter Milan ≠ Internacional');
    t.assert(!ok('SC Internacional', 'Internazionale'), 'SC Internacional ≠ Internazionale');
  });

  t.test('football row-find: "Inter" só acha linha quando o adversário desambigua', () => {
    t.assert(rowFindMatches('Inter', 'Genoa', 'Internazionale', 'Genoa'), 'Inter×Genoa acha Internazionale×Genoa');
    t.assert(!rowFindMatches('Inter', 'Grêmio', 'Internazionale', 'Genoa'), 'adversário errado não casa');
    t.assert(rowFindMatches('Inter de Milão', 'Genoa', 'Internazionale', 'Genoa'), 'Inter de Milão (strip de)');
    t.assert(!rowFindMatches('Inter Milan', 'Cruzeiro', 'Cruzeiro', 'Internacional'), 'Inter Milan ≠ Internacional');
  });

  t.test('lol: main roster não casa com Challengers', () => {
    const m = (a, b) => nameMatches(a, b, { aliases: LOL_ALIASES }).match;
    t.assert(!m('BRO', 'BRO Challengers'), 'BRO ≠ BRO Challengers');
    t.assert(!m('Hanwha Jin Brion', 'BRO Challengers'), 'HJB ≠ BRO Challengers');
    t.assert(!m('DNS', 'DNS Challengers'), 'DNS ≠ DNS Challengers');
    t.assert(!m('DN Soopers', 'DNS Challengers'), 'DN Soopers ≠ DNS Challengers');
    t.assert(m('BRO', 'Hanwha Jin Brion'), 'BRO = HJB main');
    t.assert(m('DNS', 'DN Soopers'), 'DNS = DN Soopers main');
    t.assert(m('BRO CL', 'BRO Challengers'), 'BRO CL = BRO Challengers');
    t.assert(m('DNS CL', 'DNS Challengers'), 'DNS CL = DNS Challengers');
    t.assert(m('HANJIN BRION Challengers', 'BRO Challengers'), 'HJB Challengers = BRO Challengers');
  });

  t.test('name-match: main ⊂ Challengers por substring vai pra quarantine', () => {
    const r = nameMatches('HANJIN BRION', 'HANJIN BRION Challengers', { aliases: LOL_ALIASES });
    t.assert(!r.match && r.method === 'substring_weak', `got ${JSON.stringify(r)}`);
    const r2 = nameMatches('Hanwha Life Esports', 'Hanwha Life Esports Challengers');
    t.assert(!r2.match && r2.method === 'substring_weak', `got ${JSON.stringify(r2)}`);
  });

  t.test('lol: Dignitas não casa Disguised (sigla dig)', () => {
    const r = nameMatches('Dignitas', 'Disguised', { aliases: LOL_ALIASES });
    t.assert(!r.match, `got ${JSON.stringify(r)}`);
    t.assert(nameMatches('DIG', 'Dignitas', { aliases: LOL_ALIASES }).match, 'DIG = Dignitas');
    t.assert(nameMatches('DSG', 'Disguised', { aliases: LOL_ALIASES }).match, 'DSG = Disguised');
  });

  t.test('lol: siglas rng/blg/bilibili pertencem a uma entrada só', () => {
    for (const alias of ['rng', 'blg', 'bilibili']) {
      const owners = Object.entries(LOL_ALIASES).filter(([, list]) => list.includes(alias)).map(([k]) => k);
      t.assert(owners.length === 1, `${alias} em ${owners.join(', ')}`);
    }
  });

  t.test('lol: RNG/BLG casam o main, nunca a academy', () => {
    const m = (a, b) => nameMatches(a, b, { aliases: LOL_ALIASES }).match;
    t.assert(m('RNG', 'Royal Never Give Up'), 'RNG = Royal Never Give Up');
    t.assert(!m('RNG', 'Royal Never Give Up High School'), 'RNG ≠ RNG High School');
    t.assert(m('BLG', 'Bilibili Gaming'), 'BLG = Bilibili Gaming');
    t.assert(!m('BLG', 'Bilibili Gaming Junior'), 'BLG ≠ BLG Junior');
    const r = nameMatches('Bilibili Gaming', 'Bilibili Gaming Junior', { aliases: LOL_ALIASES });
    t.assert(!r.match && r.method === 'substring_weak', `main ⊂ Junior → quarantine, got ${JSON.stringify(r)}`);
  });
};
