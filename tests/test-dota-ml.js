'use strict';
// lib/dota-ml: the pre-match Dota winner probability, and how lib/ml mixes it with the price.

const Database = require('better-sqlite3');
const { getDotaElo } = require('../lib/dota-ml');
const { predictMatch } = require('../lib/dota-match-predict');
const { esportsPreFilter } = require('../lib/ml');

function makeDb(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare("INSERT INTO match_results VALUES (?, 'dota2', ?, ?, ?, 'Bo3 2-0', 'L', ?)");
  rows.forEach(([a, b], i) => ins.run(`ps_${i}`, a, b, a,
    new Date(Date.UTC(2026, 0, 1) + i * 3 * 86400e3).toISOString().slice(0, 19).replace('T', ' ')));
  return db;
}
const times = (n, pair) => Array.from({ length: n }, () => pair);
const near = (a, b) => Math.abs(a - b) < 1e-9;
const EVEN = { t1: '1.95', t2: '1.95' };
const FORM = { form1: { wins: 9, losses: 1, winRate: 90 }, form2: { wins: 1, losses: 9, winRate: 10 },
  h2h: { t1Wins: 5, t2Wins: 0 }, streak1: 5, streak2: -5 };

module.exports = function (t) {
  t.test('getDotaElo: the team that keeps winning is the favourite, weight grows with the games', () => {
    const e20 = getDotaElo(makeDb(times(20, ['Alpha', 'Beta'])), 'Alpha', 'Beta');
    t.assert(e20.p1 > 0.7 && e20.weight === 1, JSON.stringify(e20));
    t.assert(near(getDotaElo(makeDb(times(8, ['Alpha', 'Beta'])), 'Alpha', 'Beta').weight, 0.2), '8 games: 3/15');
  });

  t.test('getDotaElo: a short name finds its own team, an unknown team gets no rating', () => {
    const db = makeDb([...times(20, ['Team Liquid', 'Beta']), ...times(20, ['你好', '???'])]);
    t.assert(getDotaElo(db, 'Liquid', 'Beta').weight === 1, 'org word dropped');
    for (const name of ['Vitality', 'Liquid Academy', 'Bet', '再见', null]) {
      t.assert(getDotaElo(db, name, 'Beta').weight === 0, `${name} must stay unknown`);
    }
  });

  t.test('esportsPreFilter: opts.elo mixes the Elo with the price, form and h2h do not count', () => {
    const r = esportsPreFilter({}, EVEN, FORM, false, '', null, null, { elo: { p1: 0.6, weight: 0.5 } });
    t.assert(near(r.modelP1, 0.55), `modelP1 ${r.modelP1}`);
    t.assert(r.factorActive.join() === 'elo', r.factorActive.join());
  });

  t.test('esportsPreFilter: Elo at weight 0 follows the price even when form disagrees', () => {
    const r = esportsPreFilter({}, EVEN, FORM, false, '', null, null, { elo: { p1: null, weight: 0 } });
    t.assert(near(r.modelP1, 0.5) && r.factorCount === 0, JSON.stringify(r));
  });

  t.test('esportsPreFilter: Elo keeps the divergence cap and the minimum edge', () => {
    const run = (p1) => esportsPreFilter({}, EVEN, null, false, '', null, null,
      { elo: { p1, weight: 1 }, maxDivergence: 0.15 });
    t.assert(near(run(0.9).modelP1, 0.65), 'capped at price + 15pp');
    t.assert(run(0.53).pass === false && run(0.57).pass === true, '3pp is below the 4pp minimum');
  });

  t.test('esportsPreFilter: head-to-head does not count in LoL', () => {
    const only = { h2h: { t1Wins: 5, t2Wins: 0 } };
    const run = (sport) => esportsPreFilter({}, EVEN, only, false, '', null, null, { sport });
    t.assert(near(run('lol').modelP1, 0.5), 'lol follows the price');
    t.assert(run('dota2').modelP1 > 0.5, 'dota2 keeps it');
  });

  t.test('esportsPreFilter: without opts.elo the form and h2h nudge still works (Dota live)', () => {
    const r = esportsPreFilter({}, EVEN, FORM, true, '', null, null, { elo: null });
    t.assert(r.modelP1 > 0.6 && r.factorActive.includes('forma'), JSON.stringify(r));
  });

  t.test('Dota Lab shows the same number as the tip Elo', () => {
    const db = makeDb(times(20, ['Alpha', 'Beta']));
    t.assert(Math.abs(predictMatch(db, { team1: 'Beta', team2: 'Alpha' }).prob - getDotaElo(db, 'Beta', 'Alpha').p1) < 1e-4, 'lab');
  });
};
