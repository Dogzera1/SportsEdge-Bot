'use strict';
// lib/dota-lab — the Dota Lab's week list, collected results and match data.

const Database = require('better-sqlite3');
const { weekMatches, recentResults, matchData, liveDraft, seriesScore } = require('../lib/dota-lab');

const at = (h) => new Date(Date.parse('2026-12-27T12:00:00Z') + h * 3600e3).toISOString();
const ps = (id, team1, team2, h, extra = {}) => ({ id, team1, team2, time: at(h), status: 'upcoming', format: 'Bo3',
  league: 'L', score1: 0, score2: 0, ...extra });
const pin = (id, team1, team2, h, t1, t2, status = 'upcoming') => ({ id, team1, team2, time: at(h), status, league: 'L',
  odds: { t1, t2, bookmaker: 'Pinnacle', _fetchedAt: 1 } });

// rows: [match_id, team1, team2, winner, final_score, hours ago]
function makeDb(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare("INSERT INTO match_results VALUES (?, 'dota2', ?, ?, ?, ?, 'L', datetime('now', ?))");
  for (const [id, a, b, w, score, h] of rows) ins.run(id, a, b, w, score, `-${h} hours`);
  return db;
}

module.exports = async function (t) {
  await t.test('weekMatches: the price follows the teams when Pinnacle lists them the other way round', async () => {
    const [m] = await weekMatches([ps('a', 'Kalmychata', 'Yellow Submarine', 0)],
      [pin('p', 'Yellow Submarine', 'Kalmychata', 0.2, '1.55', '2.41')]);
    t.assert(m.odds.pinnacle.t1 === 2.41 && m.odds.pinnacle.t2 === 1.55, JSON.stringify(m.odds));
    t.assert(m.odds.fair.p1 < 0.5 && Math.abs(m.odds.fair.p1 + m.odds.fair.p2 - 1) < 1e-6, 'fair in the same order');
  });

  await t.test('weekMatches: live and pre-match lines of one series make one row, with the live price', async () => {
    const out = await weekMatches([], [pin('pre', 'A Team', 'Bravo', 0, '1.5', '2.6'),
      pin('live', 'A Team', 'Bravo', 0.1, '3.0', '1.4', 'live')]);
    t.assert(out.length === 1 && out[0].live && out[0].odds.pinnacle.t1 === 3, JSON.stringify(out));
  });

  await t.test('weekMatches: a rematch days later does not get the first series price', async () => {
    const out = await weekMatches([ps('a', 'RISE', 'LEGION', 0), ps('b', 'RISE', 'LEGION', 48)],
      [pin('p', 'RISE', 'LEGION', 0, '1.8', '2.0')]);
    t.assert(out.length === 2 && out[0].odds.pinnacle && !out[1].odds.pinnacle, JSON.stringify(out));
  });

  await t.test('weekMatches: a one-letter team name does not take another match price', async () => {
    const out = await weekMatches([ps('a', 'V', 'Yellow Submarine', 0)],
      [pin('p', 'Vici Gaming', 'Yellow Submarine', 0, '1.8', '2.0')]);
    t.assert(out.length === 2 && !out.find(m => m.id === 'a').odds.pinnacle, JSON.stringify(out));
  });

  await t.test('weekMatches: a match without both teams known is left out', async () => {
    t.assert((await weekMatches([ps('a', 'RISE', 'TBD', 0)], [])).length === 0, 'TBD');
  });

  t.test('recentResults: a series stored by two sources is shown once, and old ones are left out', () => {
    const out = recentResults(makeDb([['ps_1', 'A', 'B', 'A', 'Bo3 2-1', 5],
      ['dota2_odseries_9', 'A', 'B', 'A', 'Bo3 2-1', 5],
      ['ps_2', 'C', 'D', 'D', 'Bo3 0-2', 100]]));
    t.assert(out.length === 1 && out[0].score.join() === '2,1', JSON.stringify(out));
  });

  t.test('matchData: the form score is from the team\'s side whatever the row order', () => {
    const d = matchData(makeDb([['ps_1', 'X', 'Alpha', 'Alpha', 'Bo3 1-2', 5],
      ['ps_2', 'Alpha', 'Beta', 'Beta', 'Bo3 0-2', 30]]),
      'Alpha', 'Beta');
    t.assert(d.form.t1.w === 1 && d.form.t1.l === 1, JSON.stringify(d.form.t1));
    t.assert(d.form.t1.series.map(s => s.score.join('-')).join() === '2-1,0-2', JSON.stringify(d.form.t1.series));
    t.assert(d.h2h.t1Wins === 0 && d.h2h.t2Wins === 1 && d.elo === null, 'h2h, and no Elo under 5 games');
  });

  t.test('liveDraft: latest game of the pair, in team1/team2 order', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE dota_hero_stats (hero_id INTEGER, localized_name TEXT);
      CREATE TABLE dota_pro_players (account_id INTEGER, name TEXT);
      INSERT INTO dota_hero_stats VALUES (1, 'Anti-Mage'), (2, 'Axe'); INSERT INTO dota_pro_players VALUES (7, 'Nine')`);
    const game = (id, start, extra) => ({ match_id: id, activate_time: start, last_update_time: start + 600,
      team_name_radiant: 'Team Spirit Academy', team_name_dire: 'V', radiant_score: 9, dire_score: 4, radiant_lead: 500,
      game_time: 300, players: [], ...extra });
    const games = [game(11, 1000), game(12, 5000, { players: [
      { team: 1, team_slot: 2, hero_id: 0, account_id: 5 }, { team: 1, team_slot: 1, hero_id: 1, account_id: 7 },
      { team: 0, team_slot: 1, hero_id: 2, name: 'Ax ' }] }),
    game(13, 9000, { team_name_dire: 'Vici Gaming' })];
    const d = liveDraft(db, games, 'V', 'Spirit Academy', 5660e3);
    t.assert(d.matchId === '12' && !d.t1Radiant && !d.stale, JSON.stringify(d));
    t.assert(JSON.stringify(d.picks.t1) === JSON.stringify([{ player: 'Nine', hero: 'Anti-Mage' },
      { player: null, hero: null }]), JSON.stringify(d.picks.t1));
    t.assert(d.picks.t2[0].player === 'Ax' && d.kills.t1 === 4 && d.goldLeadT1 === -500, 'team2, kills and gold');
    t.assert(liveDraft(db, games, 'V', 'Spirit Academy', 6000e3).stale, 'a game that stopped updating');
    t.assert(liveDraft(db, games, 'V', 'Falcons') === null, 'another pair');
  });

  t.test('seriesScore: reads the score, not the best-of', () => {
    t.assert(seriesScore('Bo3 2-1').join() === '2,1' && seriesScore('Bo3') === null
      && seriesScore(null) === null, 'score');
  });
};
