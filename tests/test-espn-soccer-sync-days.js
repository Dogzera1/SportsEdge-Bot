'use strict';

const { getFinishedMatches } = require('../lib/espn-soccer');

const ymd = (daysAgo) => new Date(Date.now() - daysAgo * 86400e3).toISOString().slice(0, 10).replace(/-/g, '');
const game = (id, name = 'STATUS_FULL_TIME', state = 'post') => ({ id, date: '2026-12-10T20:00Z',
  competitions: [{ status: { type: { completed: state === 'post', name, state } },
    competitors: [{ homeAway: 'home', score: '1', team: { displayName: `H${id}` } },
      { homeAway: 'away', score: '0', team: { displayName: `A${id}` } }] }] });

// Fake ESPN: 3 days ago a finished day, 4 days ago a day with a game still scheduled, others empty.
function fakeGet(calls) {
  return async (path) => {
    const d = path.match(/dates=(\d+)/)[1];
    calls.push(d);
    if (d === ymd(3)) return { status: 200, body: { events: [game('1')] } };
    if (d === ymd(4)) return { status: 200, body: { events: [game('2'), game('3', 'STATUS_SCHEDULED', 'pre')] } };
    return { status: 200, body: { events: [] } };
  };
}

module.exports = function (t) {
  t.test('sync: a past day whose games are all over is not fetched again; recent days and open days are', async () => {
    const opts = { daysBack: 5, leagues: ['xx.sync1'], skipSettledDays: true };
    const c1 = [], c2 = [];
    const first = await getFinishedMatches({ ...opts, get: fakeGet(c1) });
    await getFinishedMatches({ ...opts, get: fakeGet(c2) });
    t.assert(first.length === 2 && c1.length === 6, `${first.length} ${c1}`);
    const fetched = (d) => c2.includes(ymd(d));
    t.assert(!fetched(3) && !fetched(5) && fetched(4) && fetched(0) && fetched(1), c2.join(','));
  });

  t.test('postponed and canceled games go to onCalledOff, never to the results', async () => {
    const off = [];
    const events = [game('1'), game('2', 'STATUS_POSTPONED'), game('3', 'STATUS_CANCELED'),
      game('4', 'STATUS_DELAYED', 'in')];
    const rows = await getFinishedMatches({ daysBack: 1, leagues: ['xx.sync3'], onCalledOff: (g) => off.push(g),
      get: async (path) => ({ status: 200, body: { events: path.includes(ymd(0)) ? events : [] } }) });
    t.assert(rows.length === 1 && rows[0].home === 'H1', JSON.stringify(rows));
    t.assert(off.map((g) => g.home).join() === 'H2,H3' && off[0].startIso === '2026-12-10T20:00Z', JSON.stringify(off));
  });

  t.test('without skipSettledDays every day is fetched every time', async () => {
    const opts = { daysBack: 5, leagues: ['xx.sync2'] };
    const c2 = [];
    await getFinishedMatches({ ...opts, get: fakeGet([]) });
    await getFinishedMatches({ ...opts, get: fakeGet(c2) });
    t.assert(c2.length === 6, c2.join(','));
  });
};
