'use strict';
// Total kills per map: centre between the league's recent mean and the rosters, spread of real maps (wider than
// Poisson), and what is still to come once the map is running.
const assert = require('assert');
const Database = require('better-sqlite3');
const { predictMapKills, predictMapKillsLive } = require('../lib/lol-kills-model');
const { recentLeagueKills, invalidateOECache } = require('../lib/oracleselixir-features');

const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const roster = (teamKills) => ({ kdaVar: 1,
  roster: Object.fromEntries(['top', 'jng', 'mid', 'bot', 'sup'].map((p) => [p, { kills: teamKills / 5 }])) });
const predict = (k1, k2, opts) => predictMapKills(roster(k1), roster(k2), { leagueKills: 30, ...opts });
const at = (minute, kills) => predictMapKillsLive(roster(15), roster(15), { leagueKills: 30 },
  { gameTimeSeconds: minute * 60, currentKillsTotal: kills });

module.exports = function (t) {
  t.test('the centre stays near the league: rosters move it by a fifth of their gap', () => {
    near(predict(20, 20).lambda, 32);
    near(predict(10, 10).lambda, 28);
  });

  t.test('without a recent league mean there is no prediction', () => {
    assert.strictEqual(predictMapKills(roster(15), roster(15), {}), null);
  });

  t.test('the spread is the one of real maps, wider than Poisson', () => {
    const p = predict(15, 15);
    // mean 30, sd sqrt(30 + 30^2/22) = 8.4: Poisson gives 4% above 39.5, real maps about 13%.
    assert.ok(p.pOver(39.5) > 0.11 && p.pOver(39.5) < 0.15, String(p.pOver(39.5)));
    assert.ok(p.pUnder(20.5) > 0.10 && p.pUnder(20.5) < 0.15, String(p.pUnder(20.5)));
  });

  t.test('over, under and push add up to 1, before and during the map', () => {
    for (const p of [predict(15, 15), at(20, 12)]) {
      for (const line of [27, 27.5]) near(p.pOver(line) + p.pUnder(line) + p.pPush(line), 1);
      assert.strictEqual(p.pPush(27.5), 0);
      assert.ok(p.pPush(27) > 0);
    }
  });

  t.test('a map past the average length still has kills to come', () => {
    const p = at(33, 24);
    assert.ok(p.lambda > 4 && p.lambda < 7, String(p.lambda));
    assert.ok(p.pUnder(24.5) < 0.35, String(p.pUnder(24.5)));
  });

  t.test('the live prediction starts at the pre-match one and only shrinks', () => {
    near(at(0, 0).pOver(30.5), predict(15, 15).pOver(30.5));
    near(at(15, 9).lambda, 30 * 0.692, 0.01);
    const left = [0, 5, 15, 17, 25, 33, 40, 55].map((m) => at(m, 0).lambda);
    for (let i = 1; i < left.length; i++) assert.ok(left[i] <= left[i - 1], left.join(' '));
  });

  t.test('kills already on the board settle the line', () => {
    const p = at(20, 28);
    assert.strictEqual(p.pOver(27.5), 1);
    assert.strictEqual(p.pUnder(27.5), 0);
    assert.strictEqual(p.pOver(27), 1);
    assert.strictEqual(p.pPush(27), 0);
  });

  t.test('league mean: last league of each team, both kills of the map, averaged between two leagues', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE oracleselixir_games (gameid TEXT, side TEXT, date TEXT, league TEXT, teamname TEXT,
      kills INT)`);
    const ins = db.prepare("INSERT INTO oracleselixir_games VALUES (?, ?, datetime('now', ?), ?, ?, ?)");
    const play = (league, a, b, kills, daysAgo, n) => {
      for (let i = 0; i < n; i++) {
        const id = `${league}${daysAgo}_${i}`;
        ins.run(id, 'Blue', `-${daysAgo} days`, league, a, kills - 10);
        ins.run(id, 'Red', `-${daysAgo} days`, league, b, 10);
      }
    };
    play('LCK', 'T1', 'Gen.G', 28, 5, 25);
    play('LPL', 'BLG', 'JDG', 32, 5, 25);
    play('OLD', 'T1', 'BLG', 60, 40, 25);
    play('NEW', 'Rookies', 'Others', 40, 3, 5);
    invalidateOECache();
    near(recentLeagueKills(db, 'T1', 'Gen.G'), 28);
    near(recentLeagueKills(db, 'T1', 'BLG'), 30);
    near(recentLeagueKills(db, 'T1', 'Rookies'), 28);
    assert.strictEqual(recentLeagueKills(db, 'Rookies', 'Others'), null);
    db.close();
    invalidateOECache();
  });
};
