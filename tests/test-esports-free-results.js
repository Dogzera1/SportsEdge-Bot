'use strict';
// Quota-free esports results (lib/esports-free-results): LoL from the lolesports API, Valorant
// from VLR.gg's results page, written in the PandaScore "Bo3 2-1" shape the settle path parses.
const assert = require('assert');

const item = (id, t1, s1, t2, s2, winner, eta, event) => `
 <a href="/${id}/slug" class="wf-module-item match-item mod-color mod-bg-after-blue mod-first">
 <div class="match-item-time"> 8:25 AM </div>
 <div class="match-item-vs">
 <div class="match-item-vs-team ${winner === 1 ? 'mod-winner' : ''}">
 <div class="match-item-vs-team-name"> <div class="text-of"> <span class="flag mod-id"></span> ${t1} </div> </div>
 <div class="match-item-vs-team-score sp-mask mod-dash"> ${s1} </div> </div>
 <div class="match-item-vs-team ${winner === 2 ? 'mod-winner' : ''}">
 <div class="match-item-vs-team-name"> <i class="sp-hide fa fa-caret-right"></i>
 <div class="text-of"> <span class="flag mod-th"></span> ${t2} </div> </div>
 <div class="match-item-vs-team-score sp-mask mod-dash"> ${s2} </div> </div> </div>
 <div class="match-item-eta"> <div class="ml mod-completed"> <div class="ml-status">Completed</div>
 <div class="ml-eta mod-completed">${eta}</div> </div> </div>
 <div class="match-item-event text-of"> <div class="match-item-event-series text-of"> Main Event&ndash;Lower Round 1 </div>
 ${event} </div>
 </a>`;
const NOW = Date.parse('2026-12-09T19:00:00Z');

module.exports = function (t) {
  const F = require('../lib/esports-free-results');

  t.test('parseVlrResults: series score, winner, entities decoded, league from the event line', () => {
    const rows = F.parseVlrResults(item(798092, 'M&amp;M', 1, 'Sharper Esports', 2, 2, '5h 34m', 'VCT 2027: Pacific Kickoff'), NOW);
    assert.strictEqual(rows.length, 1);
    const r = rows[0];
    assert.deepStrictEqual([r.matchId, r.game, r.team1, r.team2, r.winner, r.score, r.league],
      ['valorant_vlr_798092', 'valorant', 'M&M', 'Sharper Esports', 'Sharper Esports', 'Bo3 1-2', 'VCT 2027: Pacific Kickoff']);
  });

  t.test('parseVlrResults: resolved_at is the start (now - eta) plus the maps played', () => {
    const [r] = F.parseVlrResults(item(1, 'A', 2, 'B', 0, 1, '1d 2h', 'X'), NOW);
    const startMs = NOW - (26 * 3600e3);
    assert.strictEqual(r.resolvedAt, new Date(startMs + 2 * F.MAP_MINUTES * 60e3).toISOString().replace('T', ' ').slice(0, 19));
  });

  t.test('parseVlrResults: a Bo1 shows round scores (13-5) → Bo1 1-0', () => {
    const [r] = F.parseVlrResults(item(3, 'Team Vitality', 13, 'JD Gaming', 5, 1, '15h', 'Showmatch'), NOW);
    assert.strictEqual(r.score, 'Bo1 1-0');
    assert.strictEqual(r.winner, 'Team Vitality');
  });

  t.test('parseVlrResults: a row without a decided winner is skipped', () => {
    assert.strictEqual(F.parseVlrResults(item(2, 'A', 1, 'B', 1, 0, '1h', 'X'), NOW).length, 0);
  });

  const g = (id, series, type, start, rad, dire, radWin) => ({ match_id: id, series_id: series, series_type: type,
    start_time: start, duration: 2400, radiant_name: rad, dire_name: dire, radiant_win: radWin, league_name: 'DreamLeague' });

  t.test('openDotaSeriesToRows: Bo3 decided 2-1 across side swaps, winner by maps won', () => {
    const rows = F.openDotaSeriesToRows([
      g(3, 77, 1, 3e6 + 6000, 'Xtreme Gaming', '1win', true),
      g(2, 77, 1, 3e6 + 3000, '1win', 'Xtreme Gaming', true),
      g(1, 77, 1, 3e6, 'Xtreme Gaming', '1win', true),
    ]);
    assert.strictEqual(rows.length, 1);
    const r = rows[0];
    assert.deepStrictEqual([r.matchId, r.game, r.team1, r.team2, r.winner, r.score],
      ['dota2_odseries_77', 'dota2', 'Xtreme Gaming', '1win', 'Xtreme Gaming', 'Bo3 2-1']);
    assert.strictEqual(r.resolvedAt, new Date((3e6 + 6000 + 2400) * 1000).toISOString().replace('T', ' ').slice(0, 19));
  });

  t.test('openDotaSeriesToRows: a Bo3 still at 1-1 is not finished → no row', () => {
    assert.strictEqual(F.openDotaSeriesToRows([
      g(1, 78, 1, 1e6, 'A', 'B', true), g(2, 78, 1, 1e6 + 3000, 'A', 'B', false),
    ]).length, 0);
  });

  const ev = (o) => ({
    startTime: '2026-11-14T19:00:00Z', state: 'completed', league: { name: 'Worlds' },
    match: { id: '115660540726095133', strategy: { type: 'bestOf', count: 5 },
      teams: [{ name: 'Gen.G Esports', result: { outcome: 'loss', gameWins: 1 } },
        { name: 'BILIBILI GAMING', result: { outcome: 'win', gameWins: 3 } }] }, ...o,
  });

  t.test('riotEventsToRows: completed bestOf series → Bo5 1-3 with the Riot winner', () => {
    const [r] = F.riotEventsToRows([ev()]);
    assert.deepStrictEqual([r.matchId, r.game, r.team1, r.team2, r.winner, r.score, r.league],
      ['lol_riot_115660540726095133', 'lol', 'Gen.G Esports', 'BILIBILI GAMING', 'BILIBILI GAMING', 'Bo5 1-3', 'Worlds']);
  });

  t.test('riotEventsToRows: unfinished or result-less events are skipped', () => {
    assert.strictEqual(F.riotEventsToRows([ev({ state: 'inProgress' })]).length, 0);
    const noRes = ev(); noRes.match.teams[0].result = null;
    assert.strictEqual(F.riotEventsToRows([noRes]).length, 0);
  });

  t.test('openDotaSeriesToRows: a series that may have lost its first map to the list end is skipped', () => {
    const maps = [g(2, 77, 1, 3000, '1win', 'Xtreme Gaming', false), g(3, 77, 1, 6000, 'Xtreme Gaming', '1win', true)];
    assert.strictEqual(F.openDotaSeriesToRows(maps, { completeFromSec: 3001 }).length, 0);
    assert.strictEqual(F.openDotaSeriesToRows(maps, { completeFromSec: 3000 }).length, 1);
  });
};
