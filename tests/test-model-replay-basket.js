'use strict';
// lib/model-replay replayBasket: point-in-time pricing with the legacy rolling market model, and its scoring.

const assert = require('assert');
const Database = require('better-sqlite3');
const { replayBasket, replayBasketWinner, scoreBasket, mainSpreadFromLog } = require('../lib/model-replay');

const TEAMS = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff'];
const PARAMS = { rolling_window: 5, home_adv_pts: 2.5 };

function makeDb(scoreFor = (day, i) => [100 + ((day * 7 + i * 3) % 17), 98 + ((day * 5 + i * 11) % 19)]) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE basket_match_history (espn_id TEXT, season INTEGER, season_type INTEGER, game_date TEXT,
      home_team TEXT, away_team TEXT, home_team_norm TEXT, away_team_norm TEXT, home_score INTEGER, away_score INTEGER,
      home_won INTEGER, league TEXT, imported_at TEXT);
    CREATE TABLE pinnacle_events (matchup_id INTEGER, sport_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
      start_at TEXT, first_seen_at TEXT, last_seen_at TEXT);
    CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
      captured_at TEXT);`);
  const ins = db.prepare(`INSERT INTO basket_match_history (season, season_type, game_date, home_team, away_team,
      home_team_norm, away_team_norm, home_score, away_score, league)
      VALUES (2026, 'regular-season', ?, ?, ?, ?, ?, ?, ?, 'nba')`);
  // 24 days: every team reaches the 20 regular-season games that mark an NBA team in the loader.
  for (let day = 0; day < 24; day++) {
    const date = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10);
    const order = TEAMS.map((_, k) => TEAMS[(k + day) % TEAMS.length]);
    for (let i = 0; i < 3; i++) {
      const [hs, as] = scoreFor(day, i);
      ins.run(date, order[2 * i], order[2 * i + 1], order[2 * i], order[2 * i + 1], hs, as);
    }
  }
  return db;
}

const run = (db) => replayBasket(db, { fromIso: '2026-01-01', toIso: '2026-02-01', params: PARAMS, model: 'current' });

module.exports = function (t) {
  t.test('a game is priced only from earlier dates: same-day and later scores do not change it', () => {
    const base = run(makeDb());
    const wild = run(makeDb((day, i) => (day >= 8 ? [200 + i, 40] : [100 + ((day * 7 + i * 3) % 17),
      98 + ((day * 5 + i * 11) % 19)])));
    const upTo8 = (r) => r.predictions.filter((p) => p.date <= '2026-01-09');
    t.assert(upTo8(base).length > 0, 'warm games on or before day 8');
    assert.deepStrictEqual(upTo8(wild), upTo8(base));
    t.assert(JSON.stringify(base.predictions) !== JSON.stringify(wild.predictions), 'later days do see the change');
  });

  t.test('legacy rolling model: μ from points for/against means + half the home edge each side, σ 13/18', () => {
    const db = makeDb(() => [0, 0]);
    db.exec('DELETE FROM basket_match_history');
    const ins = db.prepare(`INSERT INTO basket_match_history (season, season_type, game_date, home_team, away_team,
        home_team_norm, away_team_norm, home_score, away_score) VALUES (2026, 'regular-season', ?, ?, ?, ?, ?, ?, ?)`);
    for (let d = 1; d <= 20; d++) {
      const date = `2026-01-${String(d).padStart(2, '0')}`;
      ins.run(date, 'x', 'z', 'x', 'z', 110, 100);
      ins.run(date, 'y', 'w', 'y', 'w', 90, 100);
    }
    ins.run('2026-01-22', 'x', 'y', 'x', 'y', 100, 100);
    const p = run(db).predictions.find((r) => r.home === 'x' && r.away === 'y').pred;
    // home (110 + 100)/2 + 1.25 = 106.25, away (90 + 100)/2 − 1.25 = 93.75
    t.assert(p.marginMu === 12.5 && p.totalMu === 200 && p.marginSigma === 13 && p.totalSigma === 18,
      JSON.stringify(p));
  });

  t.test('scoreBasket: log-loss, margin MAE/bias/rmse and total stats on a hand-checked pair', () => {
    const s = scoreBasket([
      { pHome: 0.8, y: 1, base: 0.5, muM: 6, margin: 2, muT: 220, total: 230 },
      { pHome: 0.4, y: 0, base: 0.5, muM: -2, margin: -6, muT: 210, total: 200 },
    ]);
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    t.assert(near(s.llModel, -(Math.log(0.8) + Math.log(0.6)) / 2), `ll ${s.llModel}`);
    t.assert(near(s.llBase, Math.log(2)), `base ${s.llBase}`);
    t.assert(near(s.brModel, (0.04 + 0.16) / 2), `brier ${s.brModel}`);
    // margin errors (pred − actual) = +4, +4: biased, no spread
    t.assert(near(s.margin.mae, 4) && near(s.margin.bias, 4) && near(s.margin.rmse, 4) && near(s.margin.sd, 0),
      JSON.stringify(s.margin));
    // total errors = −10, +10: unbiased, rmse 10
    t.assert(near(s.total.bias, 0) && near(s.total.rmse, 10) && near(s.total.sd, 10), JSON.stringify(s.total));
  });

  t.test('main spread: the fresh line closest to even; a line Pinnacle stopped re-logging is ignored', () => {
    const at = (min) => new Date(Date.UTC(2026, 0, 1, 18, min)).toISOString();
    const legs = (line, oh, oa, ts) => [{ side: 'home', line, odd: oh, captured_at: ts },
      { side: 'away', line: -line, odd: oa, captured_at: ts }];
    const rows = [...legs(-8, 1.95, 1.95, at(0)), ...legs(-6.5, 1.80, 2.05, at(90)), ...legs(-5.5, 2.02, 1.83, at(95))];
    const best = mainSpreadFromLog(rows);
    t.assert(best.line === -5.5, `stale -8 at even must lose to fresh lines: ${JSON.stringify(best)}`);
    t.assert(mainSpreadFromLog([]) === null, 'no rows → null');
  });

  t.test('a game with a Pinnacle spread is scored on the cover with home-handicap lines', () => {
    const db = makeDb();
    const g = db.prepare(`SELECT * FROM basket_match_history WHERE game_date = '2026-01-12' LIMIT 1`).get();
    db.prepare(`UPDATE basket_match_history SET game_date = '2026-12-14' WHERE rowid = (SELECT rowid
        FROM basket_match_history WHERE game_date = '2026-01-12' LIMIT 1)`).run();
    db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, league, home, away, start_at)
        VALUES (1, 'basket', 'NBA', ?, ?, '2026-12-14T00:10:00Z')`).run(g.home_team, g.away_team);
    const line = -(g.home_score - g.away_score) + 0.5; // home margin + line = 0.5 > 0: home covers
    const ins = db.prepare(`INSERT INTO pinnacle_odds VALUES (1, 0, 'spread', ?, ?, 1.95, '2026-12-13T23:00:00Z')`);
    ins.run(line, 'home'); ins.run(-line, 'away');
    const mk = replayBasket(db, { fromIso: '2026-01-01', toIso: '2027-01-01', params: PARAMS, model: 'current' })
      .models.current.market;
    t.assert(mk.n === 1, JSON.stringify(mk));
    t.assert(Math.abs(mk.llMkt - Math.log(2)) < 1e-9, `even price on a cover: ${mk.llMkt}`);
    t.assert(mk.rows[0].line === line, JSON.stringify(mk.rows[0]));
  });

  const winner = (db, opts = {}) => replayBasketWinner(db, { fromIso: '2026-01-01', toIso: '2026-02-01',
    params: PARAMS, minFit: 20, ...opts });

  t.test('winner replay: features, Elo and weights of a game come from earlier dates only', () => {
    const base = winner(makeDb()).predictions;
    const wild = winner(makeDb((day, i) => (day >= 16 ? [40, 200 + i] : [100 + ((day * 7 + i * 3) % 17),
      98 + ((day * 5 + i * 11) % 19)]))).predictions;
    // y is the game's own result, not a prediction
    const upTo16 = (ps) => ps.filter((p) => p.date <= '2026-01-17').map(({ y, ...p }) => p);
    t.assert(upTo16(base).length > 0, 'scored games on or before day 16');
    assert.deepStrictEqual(upTo16(wild), upTo16(base));
    t.assert(JSON.stringify(wild) !== JSON.stringify(base), 'later days do see the change');
  });

  t.test('winner replay: production mixes 65% logistic + 35% Elo; the candidate home edge is apart', () => {
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    const plain = winner(makeDb()), cand = winner(makeDb(), { eloHomeAdv: 0 });
    for (const p of plain.predictions) {
      t.assert(near(p.production, 0.65 * p.logistic + 0.35 * p.elo), JSON.stringify(p));
    }
    t.assert(plain.models.candidate === undefined, 'no candidate without --elo-home');
    cand.predictions.forEach((p, k) => t.assert(near(p.production, plain.predictions[k].production), 'same baseline'));
    const mean = (k) => cand.predictions.reduce((x, p) => x + p[k], 0) / cand.predictions.length;
    t.assert(mean('candidate') < mean('production'), 'a smaller home edge lowers P(home win)');
  });
};
