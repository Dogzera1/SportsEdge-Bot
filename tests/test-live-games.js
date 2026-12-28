'use strict';
// lib/live-games: games being played now, for the side panel.
const assert = require('assert');
const L = require('../lib/live-games');

const game = (state, over = {}) => ({ id: 7, date: '2026-12-28T04:00Z', competitions: [{ altGameNote: over.league,
  status: { period: over.period, displayClock: over.clock, type: { state, name: over.name || 'STATUS_IN_PROGRESS' } },
  competitors: [{ homeAway: 'away', score: '1', team: { displayName: 'Fora' } },
    { homeAway: 'home', score: '2', team: { displayName: 'Casa ' } }] }] });

module.exports = async function (t) {
  t.test('live-games: only games in progress, home first, with the clock', () => {
    const rows = L.parseTeamGames({ events: [game('pre'), game('post'), game('in', { clock: "67'", league: 'Liga' })] }, 'football');
    assert.deepStrictEqual(rows, [{ id: '7', sport: 'football', league: 'Liga', team1: 'Casa', team2: 'Fora', score: '2 x 1',
      clock: "67'", startAt: '2026-12-28T04:00Z', state: { goals: [2, 1], goalsListed: 0, redCards: 0, minute: 67,
        halfTime: false, interrupted: false } }]);
  });
  t.test('live-games: half time, quarters, college halves and overtime', () => {
    const clock = (over, opts) => L.parseTeamGames({ events: [game('in', over)] }, 'basket', opts)[0].clock;
    assert.strictEqual(clock({ name: 'STATUS_HALFTIME', period: 2, clock: '0.0' }), 'Intervalo');
    assert.strictEqual(clock({ period: 3, clock: '5:12' }), '3º quarto 5:12');
    assert.strictEqual(clock({ period: 2, clock: '5:12' }, { college: true }), '2º tempo 5:12');
    assert.strictEqual(clock({ period: 5, clock: '1:00' }), 'Prorrogação 1:00');
  });
  t.test('live-games: tennis shows the sets and leaves doubles out', () => {
    const c = (a, b) => ({ status: { type: { state: 'in' } }, competitors: [a, b] });
    const p = (n, ...v) => ({ athlete: { displayName: n }, linescores: v.map((value) => ({ value })) });
    const rows = L.parseTennis({ events: [{ name: 'Open', groupings: [{ competitions: [c(p('A', 6, 2), p('B', 4, 3)),
      c({ roster: {} }, { roster: {} })] }] }] });
    assert.deepStrictEqual(rows.map((r) => [r.team1, r.score, r.clock]), [['A', '6-4 2-3', '2º set']]);
  });
  t.test('live-games: just after midnight in New York the day before is read too', () => {
    assert.deepStrictEqual(L.espnDays(Date.parse('2026-12-28T06:00:00Z')), ['20261227', '20261228']);
    assert.deepStrictEqual(L.espnDays(Date.parse('2026-12-28T20:00:00Z')), ['20261228']);
  });
  await t.test('live-games: a source that fails is named and the others still answer', async () => {
    const fetchJson = async (url) => {
      if (url.includes('soccer')) throw new Error('HTTP 500');
      if (url.includes('/live-snapshot')) return { sports: { cs: [{ team1: 'X', team2: 'Y', score: '1-0', format: 'Bo3' }] } };
      return { events: [] };
    };
    const r = await L.liveGames({ serverBase: 'http://local', fetchJson });
    assert.deepStrictEqual(r.failed, ['Futebol']);
    assert.deepStrictEqual(r.games.map((g) => [g.sport, g.score, g.clock]), [['cs', '1 x 0', 'mapas, Bo3']]);
  });
};
