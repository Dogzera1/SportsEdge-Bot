'use strict';
// lib/implied-close: fair close of a line Pinnacle took down, from the lines still up.

const Database = require('better-sqlite3');
const { impliedProb } = require('../lib/implied-close');
const { fairClose, impliedClose } = require('../lib/fair-close');

const near = (a, b, eps) => Math.abs(a - b) <= eps;

// 1.35 expected goals each side.
const poisson = Array.from({ length: 14 }, (_, k) => {
  let p = Math.exp(-1.35);
  for (let i = 1; i <= k; i++) p *= 1.35 / i;
  return p;
});
const DRAW = poisson.reduce((s, p) => s + p * p, 0);
const OVER_25 = 1 - Math.exp(-2.7) * (1 + 2.7 + 2.7 ** 2 / 2);
const OVER_35 = OVER_25 - Math.exp(-2.7) * 2.7 ** 3 / 6;
const RESULT = [['home', (1 - DRAW) / 2], ['draw', DRAW], ['away', (1 - DRAW) / 2]];

module.exports = function (t) {
  t.test('football: a dropped total comes back from the 1X2 and the total still up', () => {
    const quotes = [...RESULT.map(([side, p]) => ({ type: 'moneyline', line: null, side, p })),
      { type: 'total', line: 3.5, side: 'over', p: OVER_35 }];
    const total = { type: 'total', line: 2.5 };
    const over = impliedProb('football', quotes, { ...total, side: 'over' });
    t.assert(near(over, OVER_25, 0.006), `${over} vs ${OVER_25}`);
    t.assert(near(impliedProb('football', quotes, { ...total, side: 'under' }), 1 - over, 1e-9), 'under');
    const away = impliedProb('football', quotes, { type: 'spread', side: 'away', line: 0 });
    t.assert(near(away, 0.5, 0.01), `level handicap of equal teams: ${away}`);
  });

  t.test('basket: a total five points higher, normal with sd 18', () => {
    const quotes = [{ type: 'total', line: 220.5, side: 'over', p: 0.5 }];
    const over = impliedProb('basket', quotes, { type: 'total', side: 'over', line: 225.5 });
    t.assert(near(over, 0.3906, 0.002), `${over}`);
    const far = impliedProb('basket', quotes, { type: 'total', side: 'over', line: 240.5 });
    t.assert(far === null, 'too far to trust');
  });

  t.test('nothing to estimate from: null', () => {
    const total = [{ type: 'total', line: 3.5, side: 'over', p: 0.3 }];
    const bet = { type: 'total', side: 'over', line: 2.5 };
    t.assert(impliedProb('football', total, bet) === null, 'total alone');
    t.assert(impliedProb('volleyball', total, bet) === null, 'sport without model');
  });

  t.test('impliedClose: only for the line Pinnacle dropped, on the prices up to the start', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
        start_at TEXT, parent_id INTEGER);
      CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, side TEXT, line REAL, odd REAL,
        captured_at TEXT)`);
    db.prepare("INSERT INTO pinnacle_events VALUES (7,'football','L','Alpha','Bravo','2027-01-03T12:00:00Z',NULL)").run();
    const add = (type, side, line, odd, at) => db.prepare('INSERT INTO pinnacle_odds VALUES (7,0,?,?,?,?,?)')
      .run(type, side, line, odd, `2027-01-03T${at}:00.000Z`);
    for (const [side, p] of RESULT) add('moneyline', side, null, 1 / p, '09:00');
    for (const side of ['over', 'under']) { add('total', side, 2.5, 2, '09:00'); add('total', side, 2.5, null, '10:00'); }
    add('total', 'over', 3.5, 1 / OVER_35, '10:00');
    add('total', 'under', 3.5, 1 / (1 - OVER_35), '10:00');
    add('total', 'over', 3.5, 1.2, '12:30');
    const pick = { matchId: 'x', sport: 'football_svs', team1: 'Alpha', team2: 'Bravo', startAt: '2027-01-03T12:00:00Z',
      kind: 'total', side: 'over', line: 2.5 };
    t.assert(fairClose(db, pick).reason === 'no_close', 'dropped line has no close');
    t.assert(near(impliedClose(db, pick), OVER_25, 0.006), `${impliedClose(db, pick)}`);
    t.assert(impliedClose(db, { ...pick, line: 3.5 }) === null, 'a line with a close is not estimated');
    db.close();
  });
};
