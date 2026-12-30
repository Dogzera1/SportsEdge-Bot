'use strict';

// Shadow tips settled from API-Sports, with the format it answered on 2026-12-30.
const { tick, scoreFor, gradeTip, settleRows, fromFixture, settlesHere } = require('../lib/apisports-results');
const { seedDb, iso } = require('./test-mt-shadow-settle-guards').helpers;

const game = (o = {}) => ({ id: 1, date: iso(-4), status: { short: 'AP' },
  country: { name: 'Canada' }, league: { name: 'WHL' },
  teams: { home: { name: 'Spokane Chiefs' }, away: { name: 'Wenatchee Wild' } }, scores: { home: 3, away: 2 },
  periods: { first: '1-1', second: '0-0', third: '1-1', overtime: '0-0', penalties: '2-1' }, ...o });

function dbWith(tips) {
  const home = 'Spokane Chiefs', away = 'Wenatchee Wild', db = seedDb();
  db.exec(`CREATE TABLE IF NOT EXISTS pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
    start_at TEXT, last_seen_at TEXT)`);
  db.prepare("INSERT INTO pinnacle_events VALUES (7, 'hockey', 'Canada - WHL', ?, ?, ?, ?)")
    .run(home, away, iso(-4), iso(-4));
  for (const [key, prefix, market, side, line] of tips) {
    db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, side, line, odd, stake_units, match_id_ref,
      match_start_at, meta_json) VALUES (?, ?, ?, ?, ?, ?, 2, 0.5, ?, ?, '{}')`)
      .run(key, home, away, market, side, line, `${prefix}7`, iso(-4));
  }
  return db;
}
const rows = (db) => db.prepare('SELECT * FROM market_tips_shadow ORDER BY id').all();
const { SOURCES } = require('../lib/svs-lines');
const prefix = (key) => SOURCES.find((s) => s.key === key).idPrefix;

module.exports = async function (t) {
  await t.test('apisports: a shootout game pays regulation lines on 60 minutes and the winner on the final score', () => {
    const db = dbWith([['hockey_reg_svs', prefix('hockey_reg_svs'), 'totals', 'under', 4.5],
      ['hockey_svs', prefix('hockey_svs'), 'ML', 'home', null]]);
    t.assert(settleRows(db, 'hockey', rows(db), [game()]) === 2, 'both');
    const [total, winner] = rows(db);
    db.close();
    t.assert(total.result === 'win' && total.profit_units === 0.5, `2-2 in 60 minutes: ${total.result}`);
    t.assert(winner.result === 'win' && JSON.parse(winner.meta_json).score.home === 3, winner.meta_json);
  });

  await t.test('apisports: a score that is not final or does not add up settles nothing', () => {
    t.assert(scoreFor('hockey_reg_svs', game()).join() === '2,2', 'control');
    t.assert(scoreFor('hockey_reg_svs', game({ status: { short: 'P3' } })) === null, 'still playing');
    t.assert(scoreFor('hockey_reg_svs', game({ status: { short: 'FT' } })) === null, 'periods say 2-2, result 3-2');
    t.assert(scoreFor('hockey_reg_svs', game({ periods: { first: '1-1', second: null, third: null } })) === null, 'gaps');
    t.assert(scoreFor('handball_svs', game({ status: { short: 'AOT' } })) === null, 'handball after extra time');
    t.assert(scoreFor('volleyball_svs', game({ status: { short: 'FT' } })).join() === '3,2', 'sets');
    t.assert(scoreFor('hockey_svs', game({ scores: { home: null, away: null } })) === null, 'cancelled');
  });

  await t.test('apisports: handicaps keep the home line on both sides, and a tie with the line is void', () => {
    const grade = (side, line, score) => gradeTip({ market: 'handicap', side, line }, score);
    t.assert(grade('home', -2.5, [4, 1]) === 'win' && grade('away', -2.5, [4, 1]) === 'loss', 'by three');
    t.assert(grade('home', -2.5, [3, 1]) === 'loss' && grade('away', -2.5, [3, 1]) === 'win', 'by two');
    t.assert(grade('home', -2, [3, 1]) === 'void', 'tie');
    t.assert(gradeTip({ market: 'totals', side: 'under', line: 6 }, [3, 3]) === 'void'
      && gradeTip({ market: 'totals', side: 'over', line: 57.5 }, [30, 28]) === 'win', 'totals');
    t.assert(gradeTip({ market: 'ML', side: 'away', line: null }, [1, 3]) === 'win', 'winner');
  });

  await t.test('apisports: teams listed the other way round are swapped; a game of another day is not used', () => {
    const tip = [['hockey_reg_svs', prefix('hockey_reg_svs'), 'handicap', 'home', -1.5]];
    const swapped = game({ status: { short: 'FT' }, scores: { home: 1, away: 4 },
      periods: { first: '0-2', second: '1-1', third: '0-1' },
      teams: { home: { name: 'Wenatchee Wild' }, away: { name: 'Spokane Chiefs' } } });
    const a = dbWith(tip);
    settleRows(a, 'hockey', rows(a), [swapped]);
    t.assert(rows(a)[0].result === 'win', 'Spokane won 4-1');
    a.close();
    const b = dbWith(tip);
    settleRows(b, 'hockey', rows(b), [game({ date: iso(-28) })]);
    t.assert(rows(b)[0].result === null, 'the game of the day before');
    b.close();
  });

  await t.test('apisports: basketball counts overtime and is refused when the quarters do not add up', () => {
    const pts = ([a, b, c, d], ot, total) => ({ quarter_1: a, quarter_2: b, quarter_3: c, quarter_4: d, over_time: ot,
      total });
    const bk = (short, home, away) => scoreFor('basket_svs', { status: { short }, scores: { home, away } });
    const home = pts([20, 20, 20, 20], 10, 90), away = pts([20, 25, 15, 20], 8, 88);
    t.assert(bk('AOT', home, away).join() === '90,88', 'overtime');
    t.assert(bk('Q4', home, away) === null, 'still playing');
    t.assert(bk('FT', pts([15, 18, 24, 28], null, 87), away) === null, 'quarters say 85');
    t.assert(bk('FT', pts([null, null, null, null], null, 86), away) === null, 'no quarters');
    t.assert(gradeTip({ market: 'total', side: 'under', line: 178.5 }, [90, 88]) === 'win', 'total');
  });

  await t.test('apisports: football pays on the 90 minutes, though Pinnacle listed the game again at kickoff', () => {
    const db = seedDb(), start = iso(-4);
    const home = 'Wydad Temara', away = 'Raja Casablanca', league = 'Morocco - Cup';
    db.exec(`CREATE TABLE IF NOT EXISTS pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT,
      away TEXT, start_at TEXT, last_seen_at TEXT)`);
    // The loose name 'Widad Témara' only pairs when the game is there once.
    for (const id of [5, 7, 9]) {
      db.prepare("INSERT INTO pinnacle_events VALUES (?, 'football', ?, ?, ?, ?, ?)")
        .run(id, league, home, away, start, start);
    }
    db.prepare(`INSERT INTO market_tips_shadow (sport, league, team1, team2, market, side, line, odd, stake_units,
      match_id_ref, match_start_at, meta_json) VALUES ('football_svs', ?, ?, ?, 'totals', 'under', 2, 1.98, 0.5,
      'pin_fb_7', ?, '{}')`).run(league, home, away, start);
    const fx = (short) => fromFixture({ fixture: { id: 3, date: start, status: { short } },
      league: { name: 'Cup', country: 'Morocco' }, teams: { home: { name: 'Widad Témara' }, away: { name: away } },
      goals: { home: 2, away: 1 }, score: { fulltime: { home: 1, away: 1 }, extratime: { home: 1, away: 0 } } });
    t.assert(settleRows(db, 'football', rows(db), [fx('2H')]) === 0, 'still playing');
    t.assert(settleRows(db, 'football', rows(db), [fx('AET')]) === 1, 'found once');
    const [tip] = rows(db);
    db.close();
    t.assert(tip.result === 'void' && JSON.parse(tip.meta_json).score.home === 1, tip.meta_json);
  });

  await t.test('apisports: leaves to match_results what ESPN has', () => {
    const here = (sport, league) => settlesHere({ sport, league });
    t.assert(!here('basket_svs', 'NBA') && here('basket_svs', 'NCAA'), 'basketball');
    t.assert(!here('football_svs', 'England - Premier League'), 'ESPN has it');
    t.assert(here('football_svs', 'England - League 1'), 'ESPN does not');
    t.assert(here('hockey_reg_svs', 'NHL') && !here('football', 'England - League 1'), 'others');
  });

  await t.test('apisports: a tip whose game is not there is marked, before it starts too, until the game shows up', async () => {
    const tip = ['hockey_svs', prefix('hockey_svs'), 'ML', 'home', null], db = dbWith([tip, tip]);
    const start = '2026-12-30T10:00:00.000Z', nowMs = Date.parse('2026-12-30T12:00:00Z');
    db.prepare('UPDATE pinnacle_events SET start_at = ?').run(start);
    db.prepare("UPDATE market_tips_shadow SET match_start_at = CASE id WHEN 1 THEN ? ELSE '2026-12-30T18:00:00.000Z' END")
      .run(start);
    const marks = () => rows(db).map((r) => JSON.parse(r.meta_json).no_score_source).join();
    await tick(db, { nowMs, fetchGames: async () => [] });
    t.assert(marks() === '1,1', marks());
    await tick(db, { nowMs, fetchGames: async () => { throw new Error('fetch failed'); } });
    t.assert(marks() === '1,1', 'a failed read changes nothing');
    await tick(db, { nowMs, fetchGames: async () => [game({ date: start, status: { short: 'P2' } })] });
    t.assert(marks() === '0,0' && rows(db)[0].result === null, marks());
    db.close();
  });

  await t.test('apisports: a women\'s team is found by its name without the W, and never as the men\'s team', () => {
    const settle = (league) => {
      const db = seedDb(), start = iso(-4), home = 'HSV Solingen-Grafrath 76', away = 'TSV Bayer 04 Leverkusen';
      db.exec(`CREATE TABLE IF NOT EXISTS pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT,
        away TEXT, start_at TEXT, last_seen_at TEXT)`);
      db.prepare("INSERT INTO pinnacle_events VALUES (7, 'handball', ?, ?, ?, ?, ?)").run(league, home, away, start, start);
      db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, side, line, odd, stake_units, match_id_ref,
        match_start_at) VALUES ('handball_svs', ?, ?, 'totals', 'over', 58.5, 1.84, 0.5, 'pin_hb_7', ?)`)
        .run(home, away, start);
      const n = settleRows(db, 'handball', rows(db), [game({ date: start, status: { short: 'FT' },
        country: { name: 'Germany' }, league: { name: '2. Bundesliga' }, scores: { home: 30, away: 31 },
        teams: { home: { name: 'Solingen W' }, away: { name: 'Leverkusen W' } } })]);
      db.close();
      return n;
    };
    t.assert(settle('Germany - Bundesliga 2 Women') === 1, 'found');
    t.assert(settle('Germany - Bundesliga 2') === 0, 'the men');
  });

  await t.test('apisports: asks only for days with an open tip, and reports a refused account', async () => {
    const asked = [], alerts = [];
    const db = dbWith([['hockey_svs', prefix('hockey_svs'), 'ML', 'home', null]]);
    const opts = { alert: (m) => alerts.push(m) };
    await tick(db, { ...opts, fetchGames: async () => { throw new Error('Your account is suspended'); } });
    t.assert(alerts.length === 1 && rows(db)[0].result === null, JSON.stringify(alerts));
    await tick(db, { ...opts, fetchGames: async () => { throw new Error('fetch failed'); } });
    t.assert(alerts.length === 1, 'a network failure is not the account');
    const fetchGames = async (host, day) => { asked.push(host); return day === iso(-4).slice(0, 10) ? [game()] : []; };
    const n = await tick(db, { ...opts, fetchGames });
    await tick(db, { ...opts, fetchGames });
    db.close();
    t.assert(n === 1 && asked.join() === 'v1.hockey.api-sports.io', `asked ${asked.join()}`);
  });
};
