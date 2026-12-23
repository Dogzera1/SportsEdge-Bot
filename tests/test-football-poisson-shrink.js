'use strict';
// lib/football-poisson-trained: per-team ratings from few games must not produce absurd lambdas.
const fs = require('fs');
const os = require('os');
const path = require('path');

module.exports = async function (t) {
  await t.test('football poisson: extreme small-sample ratings are pulled toward the league mean', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbshrink-'));
    const team = (o) => ({ primary_league: 'Portugal Primeira Liga', form_ppg: 1.5, last_match_ts: 0, ...o });
    fs.writeFileSync(path.join(dir, 'football-poisson-params.json'), JSON.stringify({
      leagues: { 'Portugal Primeira Liga': { n: 300, avg_home_goals: 1.45, avg_away_goals: 1.15 } },
      teams: {
        Weak: team({ home_games: 17, away_games: 16, attack_home: 0.71, defense_home: 1.69, attack_away: 0.57,
          defense_away: 1.10 }),
        Strong: team({ home_games: 16, away_games: 18, attack_home: 1.69, defense_home: 0.57, attack_away: 2.10,
          defense_away: 0.60 }),
      },
    }));
    const prevDb = process.env.DB_PATH;
    process.env.DB_PATH = path.join(dir, 'x.db');
    const fpt = require('../lib/football-poisson-trained');
    fpt.invalidateCache();
    try {
      const r = fpt.predictFootball({ teamHome: 'Weak', teamAway: 'Strong', league: 'Portugal Primeira Liga' });
      // Unshrunk: 1.15 × 2.10 × 1.69 = 4.08 away goals.
      t.assert(r && r.lamA < 3.0, `lamA=${r && r.lamA}`);
    } finally {
      if (prevDb === undefined) delete process.env.DB_PATH; else process.env.DB_PATH = prevDb;
      fpt.invalidateCache();
    }
  });

  await t.test('football poisson: "Germany - Bundesliga" resolves to the top flight, not 2.Bundesliga', () => {
    const { _findLeague } = require('../lib/football-poisson-trained');
    const leagues = { 'Germany 2.Bundesliga': {}, Bundesliga: {} };
    t.assert(_findLeague(leagues, 'Germany - Bundesliga')?.key === 'Bundesliga');
    t.assert(_findLeague(leagues, 'Germany - 2. Bundesliga')?.key === 'Germany 2.Bundesliga');
  });

  await t.test('football poisson: reserve/women/youth teams never borrow the senior club ratings', () => {
    const { _findTeam } = require('../lib/football-poisson-trained');
    const teams = { Benfica: {}, Sociedad: {}, 'Sociedad B': {}, Ajax: {}, Chelsea: {}, Juventus: {} };
    for (const n of ['Benfica B', 'Jong Ajax', 'Chelsea Women', 'Juventus U23', 'Benfica II'])
      t.assert(_findTeam(teams, n) === null, `${n} → ${_findTeam(teams, n)?.key}`);
    t.assert(_findTeam(teams, 'Real Sociedad B')?.key === 'Sociedad B');
    t.assert(_findTeam(teams, 'Real Sociedad')?.key === 'Sociedad');
  });

  await t.test('football poisson: a bare "Athletic Club" (also a Brazilian side) never gets Bilbao ratings', () => {
    const { _findTeam } = require('../lib/football-poisson-trained');
    const teams = { 'Ath Bilbao': {} };
    t.assert(_findTeam(teams, 'Athletic Club') === null);
    t.assert(_findTeam(teams, 'Athletic Bilbao')?.key === 'Ath Bilbao');
  });

  await t.test('football poisson: Queens Park Rangers is QPR, not the "Angers" inside its name', () => {
    const { _findTeam } = require('../lib/football-poisson-trained');
    const teams = { Angers: {}, QPR: {}, Rangers: {} };
    t.assert(_findTeam(teams, 'Queens Park Rangers')?.key === 'QPR');
    t.assert(_findTeam(teams, 'Angers')?.key === 'Angers' && _findTeam(teams, 'Rangers')?.key === 'Rangers');
  });

  await t.test('football poisson: another country, women or a lower division never resolves to a top league', () => {
    const { _findLeague } = require('../lib/football-poisson-trained');
    const leagues = { 'Serie A': {}, 'Premier League': {}, Bundesliga: {}, 'Greece Super League': {},
      'Belgium Pro League': {}, 'Ligue 1': {} };
    for (const q of ['Brazil - Serie A', 'Ecuador - Serie A', 'Italy - Serie A Women', 'Austria - Bundesliga',
      'England - Premier League 2', 'Russia - Premier League', 'France - Ligue 1 Women', 'Turkey - 1. Lig',
      'Greece - Super League 2', 'Belgium - Challenger Pro League', 'England - Premier League U21'])
      t.assert(_findLeague(leagues, q) === null, `${q} → ${_findLeague(leagues, q)?.key}`);
    t.assert(_findLeague(leagues, 'Italy - Serie A')?.key === 'Serie A');
    t.assert(_findLeague(leagues, 'England - Premier League')?.key === 'Premier League');
    t.assert(_findLeague(leagues, 'France - Ligue 1')?.key === 'Ligue 1');
    t.assert(_findLeague(leagues, 'Belgium - Jupiler Pro League')?.key === 'Belgium Pro League');
    t.assert(_findLeague(leagues, 'Premier League')?.key === 'Premier League', 'bare name still resolves');
    t.assert(_findLeague(leagues, 'Serie A')?.key === 'Serie A');
  });
};
