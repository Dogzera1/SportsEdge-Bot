'use strict';

// ESPN soccer parseEvent: settle is on the 90' score. PEN/AET scores include extra time (and the
// shootout), so the regulation halves from linescores replace them; non-final statuses are dropped.
const { parseEvent } = require('../lib/espn-soccer');

const side = (homeAway, name, score, halves = []) => ({
  homeAway, score: String(score), team: { displayName: name },
  linescores: halves.map(value => ({ value })) });
const event = (statusName, home, away, completed = true) => ({ id: '7', date: '2026-12-14T20:00Z',
  competitions: [{ status: { type: { completed, name: statusName } }, competitors: [home, away] }] });

module.exports = function (t) {
  t.test('PEN: 1-1 then 4-3 on penalties → regulation 1-1, Draw', () => {
    const m = parseEvent(event('STATUS_FINAL_PEN', side('home', 'A', 5, [0, 1, 0, 0, 4]),
      side('away', 'B', 4, [0, 1, 0, 0, 3])));
    t.assert(m && m.score === '1-1' && m.winner === 'Draw' && m.pen, JSON.stringify(m));
  });

  t.test('AET: 1-1 then 1-0 in extra time → regulation 1-1, Draw', () => {
    const m = parseEvent(event('STATUS_FINAL_AET', side('home', 'A', 2, [0, 1, 1, 0]),
      side('away', 'B', 1, [1, 0, 0, 0])));
    t.assert(m && m.score === '1-1' && m.winner === 'Draw' && m.aet, JSON.stringify(m));
  });

  t.test('full time: the score stands and the winner is the team', () => {
    const m = parseEvent(event('STATUS_FULL_TIME', side('home', 'A', 2, [1, 1]), side('away', 'B', 0, [0, 0])));
    t.assert(m && m.score === '2-0' && m.winner === 'A', JSON.stringify(m));
  });

  t.test('postponed and second-leg aggregate are not results', () => {
    const postponed = parseEvent(event('STATUS_POSTPONED', side('home', 'A', 0), side('away', 'B', 0), false));
    const aggregate = parseEvent(event('STATUS_AGGREGATE', side('home', 'A', 1), side('away', 'B', 0)));
    t.assert(postponed === null && aggregate === null, JSON.stringify({ postponed, aggregate }));
  });
};
