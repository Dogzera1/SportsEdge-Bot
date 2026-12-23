/**
 * Settle name-match com as tabelas reais de alias (lib/esports-aliases, lib/football-poisson-trained).
 *
 * Football: row-find e win/loss usam a mesma tabela (_TEAM_ALIASES) e o mesmo _norm
 * (strip de/da/do); win/loss via footballNameMatch.
 */

const { nameMatches } = require('../lib/name-match');
const { LOL_ALIASES } = require('../lib/esports-aliases');
const { _norm, _TEAM_ALIASES, footballNameMatch, findFootballFixtureRow } = require('../lib/football-poisson-trained');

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

// Pinnacle name -> ESPN name of the same club, both seen in the 2026-27 season.
const ESPN_NAMES = [
  ['Avellino', 'US Avellino'], ['PSV', 'PSV Eindhoven'], ['Ajax', 'Ajax Amsterdam'],
  ['Cambuur Leeuwaarden', 'SC Cambuur'], ['Olympiakos', 'Olympiacos'], ['Hearts', 'Heart of Midlothian'],
  ['Salzburg', 'RB Salzburg'], ['Sturm Graz', 'SK Sturm Graz'], ['SCR Altach', 'SC Rheindorf Altach'],
  ['Rennes', 'Stade Rennais'], ['Reims', 'Stade de Reims'], ['Nancy', 'AS Nancy Lorraine'],
  ['FC Koln', 'FC Cologne'], ['Paderborn', 'SC Paderborn 07'], ['Wolfsburg', 'VfL Wolfsburg'],
  ['Hertha BSC', 'Hertha Berlin'], ['Greuther Furth', 'SpVgg Greuther Fürth'], ['Darmstadt', 'SV Darmstadt 98'],
  ['Gent', 'KAA Gent'], ['Genk', 'Racing Genk'], ['Mechelen', 'KV Mechelen'], ['Charleroi', 'Royal Charleroi SC'],
  ['Royal Antwerp', 'Antwerp'], ['Oud-Heverlee Leuven', 'OH Leuven'], ['Corum Belediyespor', 'Çorum FK'],
  ['Ham-Kam', 'Hamarkameratene'], ['Sarpsborg 08', 'Sarpsborg FK'], ['MK Dons', 'Milton Keynes Dons'],
  ['Crvena Zvezda', 'Red Star Belgrade'], ['FC Copenhagen', 'F.C. København'], ['Al-Qadisiyah', 'Al Qadsiah'],
  ['Athletic Bilbao', 'Athletic Club'], ['Estrela da Amadora', 'Estrela'], ['Roda JC', 'Roda JC Kerkrade'],
];

module.exports = function runTests(t) {
  t.test('football: a Pinnacle club finds its ESPN result and its win', () => {
    const db = new (require('better-sqlite3'))(':memory:');
    db.exec('CREATE TABLE match_results (game TEXT, team1 TEXT, team2 TEXT, winner TEXT, resolved_at TEXT)');
    const ins = db.prepare("INSERT INTO match_results VALUES ('football', ?, 'Rival United', ?, '2026-12-20 15:00')");
    for (const [, espn] of ESPN_NAMES) ins.run(espn, espn);
    for (const [pin, espn] of ESPN_NAMES) {
      const row = findFootballFixtureRow(db, pin, 'Rival United', '2026-12-20 15:00');
      t.assert(row?.team1 === espn, `${pin} found ${row?.team1}, not ${espn}`);
      const win = footballNameMatch(pin, espn);
      t.assert(win.match && win.method !== 'substring_weak', `${pin} vs ${espn}: ${win.method}`);
    }
    db.close();
  });

  t.test('football win/loss: "Inter" sozinho nunca vira win (quarantine)', () => {
    for (const winner of ['Internacional', 'Internazionale', 'FC Internazionale Milano']) {
      const r = footballNameMatch('Inter', winner);
      t.assert(r.match === false, `"Inter" vs "${winner}" não pode casar (got ${r.method})`);
      t.assert(r.method === 'substring_weak', `"Inter" vs "${winner}" deve ir pra quarantine (got ${r.method})`);
    }
  });

  t.test('football win/loss: formas inequívocas casam o time certo', () => {
    const ok = (a, b) => footballNameMatch(a, b).match;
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
