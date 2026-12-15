'use strict';

const { parseEvent } = require('../lib/espn-soccer');

const team = (homeAway, name, score, stats) => ({ homeAway, score: String(score), team: { displayName: name },
  statistics: Object.entries(stats).map(([n, v]) => ({ name: n, displayValue: String(v) })) });
const event = (home, away) => ({ id: '1', date: '2026-12-14T20:00Z',
  competitions: [{ status: { type: { completed: true, name: 'STATUS_FULL_TIME' } }, competitors: [home, away] }] });

module.exports = function (t) {
  t.test('a finished match carries each side\'s corners from the scoreboard', () => {
    const home = team('home', 'Espanyol', 1, { wonCorners: 11 });
    const m = parseEvent(event(home, team('away', 'Celta Vigo', 1, { wonCorners: 7 })), 'esp.1');
    t.assert(m && m.corners && m.corners.home === 11 && m.corners.away === 7, JSON.stringify(m && m.corners));
  });

  t.test('no corners stat on either side → corners null (not 0-0)', () => {
    const m = parseEvent(event(team('home', 'A', 0, {}), team('away', 'B', 2, { wonCorners: 3 })), 'esp.1');
    t.assert(m && m.corners === null, JSON.stringify(m && m.corners));
  });

  t.test('extra time: corners null, as the scoreboard count includes extra-time corners', () => {
    const ev = event(team('home', 'A', 2, { wonCorners: 9 }), team('away', 'B', 1, { wonCorners: 6 }));
    ev.competitions[0].status.type.name = 'STATUS_FINAL_AET';
    const m = parseEvent(ev, 'esp.1');
    t.assert(m && m.corners === null, JSON.stringify(m && m.corners));
  });
};
