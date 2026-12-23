'use strict';
// lib/team-form + lib/esports-team-name: whose results a team name gets, and how its wins are counted.

const Database = require('better-sqlite3');
const { teamForm, headToHead } = require('../lib/team-form');
const { knownSpelling } = require('../lib/esports-team-name');
const lm = require('../lib/lol-model');
const { getRecentForm, getH2H } = require('../lib/valorant-ml');

// rows: [game, team1, team2, winner, times]
function makeDb(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare("INSERT INTO match_results VALUES (?, ?, ?, ?, ?, 'Bo3 2-1', 'L', datetime('now', ?))");
  let i = 0;
  for (const [game, a, b, w, n = 1] of rows) {
    for (let k = 0; k < n; k++) ins.run(`ps_${++i}`, game, a, b, w, `-${i} days`);
  }
  return db;
}

// rows: [match_id, team1, team2, winner, days ago]
function makeSourcesDb(game, rows) {
  const db = makeDb([]);
  const ins = db.prepare("INSERT INTO match_results VALUES (?, ?, ?, ?, ?, 'Bo3 2-0', 'L', datetime('now', ?))");
  for (const [id, a, b, w, days] of rows) ins.run(id, game, a, b, w, `-${days} days`);
  return db;
}

module.exports = function (t) {
  t.test('esports: a series stored by two sources counts once, and copies take no place in the last N', () => {
    const second = { lol: 'golgg', cs2: 'hltv', valorant: 'vlr', dota2: 'dota2_ps' };
    for (const [game, source] of Object.entries(second)) {
      const db = makeSourcesDb(game, [['B', 2], ['B', 4], ['A', 9], ['A', 15]].flatMap(([w, days], i) => [
        [`ps_${i}`, 'A', 'B', w, days], [`${source}_${i}`, 'B', 'A', w, days + 0.1]]));
      const f = teamForm(db, { team: 'A', game, limit: 3 });
      t.assert(f.recent.join('') === 'LLW', `${game} form ${f.recent.join('')}`);
      const h = headToHead(db, { team1: 'A', team2: 'B', game });
      t.assert(h.t1Wins === 2 && h.t2Wins === 2, `${game} h2h ${h.t1Wins}-${h.t2Wins}`);
    }
  });

  t.test('dota: the maps of a series are not extra matches in the form', () => {
    const db = makeSourcesDb('dota2', [['ps_1', 'A', 'B', 'A', 3], ['od_1', 'A', 'B', 'B', 3.1], ['od_2', 'A', 'B', 'A', 3.05],
      ['ps_2', 'A', 'B', 'A', 6]]);
    const f = teamForm(db, { team: 'A', game: 'dota2' });
    t.assert(f.recent.join('') === 'WW', f.recent.join(''));
  });

  t.test('LoL and Valorant models: a series stored by two sources is one match of the form', () => {
    const twice = (source, winners) => winners.flatMap((w, i) => [
      [`ps_${i}`, 'A', 'B', w, 2 + 5 * i], [`${source}_${i}`, 'A', 'B', w, 2.1 + 5 * i]]);
    const val = makeSourcesDb('valorant', twice('vlr', ['A', 'B', 'B']));
    t.assert(getRecentForm(val, 'A').games === 3, 'valorant form');
    t.assert(getH2H(val, 'A', 'B').total === 3, 'valorant h2h');
    lm.invalidateLolEloCache();
    const lol = makeSourcesDb('lol', twice('golgg', ['A', 'A', 'B']));
    const f = lm._formSubModel(lol, 'A', 'B');
    t.assert(f.streak1 === 2 && f.streak2 === -2, JSON.stringify(f));
    lm.invalidateLolEloCache();
  });

  t.test('teamForm: a team found under another spelling keeps its wins', () => {
    const db = makeDb([['cs2', 'FUT Esports', 'B8', 'FUT Esports', 3], ['cs2', 'B8', 'FUT Esports', 'B8', 1]]);
    const f = teamForm(db, { team: 'FUT', game: 'cs2' });
    t.assert(f.wins === 3 && f.losses === 1 && f.streak === '3W' && f.winRate === 75, JSON.stringify(f));
  });

  t.test('teamForm: another roster is not the team', () => {
    const db = makeDb([['lol', 'SK Gaming Avarosa', 'X', 'X', 3], ['valorant', 'Karmine Corp GC', 'Y', 'Y', 3]]);
    t.assert(teamForm(db, { team: 'SK Gaming', game: 'lol' }).recent.length === 0, 'SK Gaming Avarosa');
    t.assert(teamForm(db, { team: 'Karmine Corp', game: 'valorant' }).recent.length === 0, 'Game Changers');
  });

  t.test('teamForm: the name asked wins over another spelling, draws are counted apart', () => {
    const db = makeDb([['dota2', 'Aurora', 'X', 'Aurora', 1], ['dota2', 'Aurora', 'X', 'draw', 1],
      ['dota2', 'Aurora Gaming', 'X', 'X', 5]]);
    const f = teamForm(db, { team: 'aurora', game: 'dota2' });
    t.assert(f.wins === 1 && f.draws === 1 && f.losses === 0, JSON.stringify(f));
  });

  t.test('headToHead: either side may be spelled differently, wins stay with the right team', () => {
    const db = makeDb([['cs2', 'Fire Flux Esports', 'Nice Try', 'Fire Flux Esports', 2],
      ['cs2', 'Nice Try', 'Fire Flux Esports', 'Nice Try', 1]]);
    const a = headToHead(db, { team1: 'Fire Flux', team2: 'Nice Try', game: 'cs2' });
    const b = headToHead(db, { team1: 'Nice Try', team2: 'Fire Flux', game: 'cs2' });
    t.assert(a.t1Wins === 2 && a.t2Wins === 1, JSON.stringify(a));
    t.assert(b.t1Wins === 1 && b.t2Wins === 2, JSON.stringify(b));
  });

  t.test('football/tennis: a name found by substring keeps its wins', () => {
    const db = makeDb([['football', 'Brighton & Hove Albion', 'Leeds', 'Brighton & Hove Albion', 2],
      ['tennis', 'Jan-Lennard Struff', 'X Y', 'Jan-Lennard Struff', 2],
      ['tennis', 'X Y', 'Jan-Lennard Struff', 'X Y', 1]]);
    const f = teamForm(db, { team: 'Brighton & Hove', game: 'football' });
    t.assert(f.wins === 2 && f.losses === 0, JSON.stringify(f));
    const h = headToHead(db, { team1: 'X Y', team2: 'Lennard Struff', game: 'tennis' });
    t.assert(h.t1Wins === 1 && h.t2Wins === 2, JSON.stringify(h));
  });

  t.test('headToHead football: a derby logged under longer names is found', () => {
    const db = makeDb([['football', 'SS Lazio', 'AS Roma', 'SS Lazio', 1],
      ['football', 'AS Roma', 'SS Lazio', 'draw', 1],
      ['football', 'Lazio', 'X', 'X', 1], ['football', 'Lazio B', 'AS Roma', 'AS Roma', 1]]);
    const h = headToHead(db, { team1: 'Lazio', team2: 'Roma', game: 'football' });
    t.assert(h.totalMatches === 2 && h.t1Wins === 1 && h.t2Wins === 0, JSON.stringify({ ...h, rows: 0 }));
  });

  t.test('football: two candidates or a reserve side give no form instead of a mixed one', () => {
    const db = makeDb([['football', 'Real Sociedad B', 'X', 'X', 3], ['football', 'Athletic Club', 'X', 'X', 2],
      ['football', 'Athletico Club', 'X', 'X', 2]]);
    for (const team of ['Real Sociedad', 'Athletic', 'Real']) {
      t.assert(teamForm(db, { team, game: 'football' }).recent.length === 0, team);
    }
  });

  t.test('knownSpelling: most results wins, aliases when the name has none, null when unknown', () => {
    const db = makeDb([['lol', 'FURIA', 'X', 'X', 1], ['lol', 'FURIA Esports', 'X', 'X', 4],
      ['lol', 'Vivo Keyd Stars', 'X', 'X', 2]]);
    t.assert(knownSpelling(db, 'lol', 'FURIA') === 'FURIA Esports', 'history spelling');
    t.assert(knownSpelling(db, 'lol', 'Keyd Stars') === 'Vivo Keyd Stars', 'alias');
    t.assert(knownSpelling(db, 'lol', 'Nobody') === null, 'unknown');
  });

  t.test('LoL model: form and Elo of a team spelled differently in the live list match its history', () => {
    const db = makeDb([['lol', 'Vivo Keyd Stars', 'LOUD', 'Vivo Keyd Stars', 12]]);
    lm.invalidateLolEloCache();
    const form = lm._formSubModel(db, 'Keyd Stars', 'LOUD', null);
    t.assert(form.pA > 0.6 && form.streak1 > 0, JSON.stringify(form));
    const odds = { t1: '1.90', t2: '1.90' };
    const p = (team1) => lm.getLolProbability(db,
      { team1, team2: 'LOUD', league: 'CBLOL', format: 'Bo3' }, odds, null, null);
    const live = p('Keyd Stars'), hist = p('Vivo Keyd Stars');
    t.assert(live.modelP1 > 0.55 && Math.abs(live.modelP1 - hist.modelP1) < 1e-9, `${live.modelP1} vs ${hist.modelP1}`);
    lm.invalidateLolEloCache();
  });
};
