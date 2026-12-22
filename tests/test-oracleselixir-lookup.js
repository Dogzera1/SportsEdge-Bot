'use strict';
// Whose per-game stats a LoL team name gets (lib/oracleselixir-*), and the aliases behind it.

const Database = require('better-sqlite3');
const { getTeamOEStats, invalidateOECache } = require('../lib/oracleselixir-features');
const { getTeamRosterStats, getExpectedRoster, invalidateCache } = require('../lib/oracleselixir-player-features');
const { nameMatches } = require('../lib/name-match');
const { LOL_ALIASES } = require('../lib/esports-aliases');

const POS = ['top', 'jng', 'mid', 'bot', 'sup'];

// teams: { name: { games, wins, players?, kills? } }
function makeDb(teams) {
  invalidateOECache();
  invalidateCache();
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE oracleselixir_games (teamname TEXT, date TEXT, side TEXT, result INTEGER);
    CREATE TABLE oracleselixir_players (playername TEXT, teamname TEXT, position TEXT, date TEXT,
      kills INTEGER, deaths INTEGER, assists INTEGER, damageshare REAL, earnedgoldshare REAL,
      dpm REAL, vspm REAL, golddiffat15 REAL)`);
  const game = db.prepare("INSERT INTO oracleselixir_games VALUES (?, datetime('now', ?), 'Blue', ?)");
  const player = db.prepare(`INSERT INTO oracleselixir_players
    VALUES (?, ?, ?, datetime('now', ?), ?, 1, 0, 0.2, 0.2, 500, 1, 0)`);
  for (const [name, { games, wins, players = [], kills = 2 }] of Object.entries(teams)) {
    for (let i = 0; i < games; i++) {
      game.run(name, `-${i + 1} days`, i < wins ? 1 : 0);
      players.forEach((p, k) => player.run(p, name, POS[k], `-${i + 1} days`, kills));
    }
  }
  return db;
}

module.exports = function (t) {
  t.test('team stats: LOS is LØS, never Colossal Gaming or Los Ratones', () => {
    const others = { 'Colossal Gaming': { games: 18, wins: 18 }, 'Los Ratones': { games: 5, wins: 5 } };
    t.assert(getTeamOEStats(makeDb(others), 'LOS') === null, 'another team');
    const s = getTeamOEStats(makeDb({ ...others, 'LØS': { games: 8, wins: 2 } }), 'LOS');
    t.assert(s.games === 8 && s.winRate === 0.25, JSON.stringify(s));
  });

  t.test('team stats: the academy side is not mixed in, few games give none', () => {
    const db = makeDb({ 'Dplus Kia': { games: 6, wins: 6 }, 'Dplus Kia Challengers': { games: 9, wins: 0 },
      'Weibo Gaming': { games: 3, wins: 3 }, 'Weibo Gaming Youth Team': { games: 9, wins: 0 } });
    t.assert(getTeamOEStats(db, 'Dplus KIA').winRate === 1, 'challengers mixed in');
    t.assert(getTeamOEStats(db, 'Weibo Gaming') === null, 'youth team filled the sample');
  });

  t.test('roster: a short nick or a namesake on another team does not enter the player stats', () => {
    const db = makeDb({ 'T1': { games: 10, wins: 5, players: ['Doran', 'Oner', 'Faker', 'En', 'Keria'], kills: 2 },
      'Other': { games: 30, wins: 5, players: ['Zoner', 'Oner', 'Fakerino', 'Enzo', 'Keria'], kills: 20 } });
    const r = getTeamRosterStats(db, 'T1');
    t.assert(r.nPlayers === 5 && r.maxKda === 2, JSON.stringify(r));
    t.assert(Object.values(r.roster).every(p => p.games === 10 && p.teamname === 'T1'), JSON.stringify(r.roster));
  });

  t.test('expected roster: found under another spelling, null for an unknown team', () => {
    const db = makeDb({ 'FURIA': { games: 5, wins: 3, players: ['a', 'b', 'c', 'd', 'e'] } });
    t.assert(getExpectedRoster(db, 'FURIA Esports').expected.mid === 'c', 'FURIA Esports');
    t.assert(getExpectedRoster(db, 'RIA') === null, 'substring');
  });

  t.test('aliases: LOS is not Leviatan; the schedule names of KaBuM and RED Canids are known', () => {
    const same = (a, b) => nameMatches(a, b, { aliases: LOL_ALIASES }).match;
    for (const other of ['Leviatan', 'Leviatan Esports', 'Los Ratones', 'Los Heretics', 'Colossal Gaming']) {
      t.assert(!same('LOS', other), other);
    }
    t.assert(same('LOS', 'Los Grandes') && same('Leviatan', 'Leviatan Esports'), 'own spellings');
    t.assert(same('KaBuM! Eports', 'KaBuM! Ilha das Lendas') && same('RED Kalunga', 'RED Canids'), 'schedule names');
    t.assert(!same('RED Kalunga', 'RED Academy'), 'academy side');
  });
};
