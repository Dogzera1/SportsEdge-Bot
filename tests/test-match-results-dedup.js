/**
 * Read-side cross-source dedup of match_results (lib/match-results-dedup).
 * Roda via: node tests/run.js
 */
const { dedupMatchResults } = require('../lib/match-results-dedup');

const row = (match_id, team1, team2, winner, resolved_at) => ({ match_id, team1, team2, winner, resolved_at });
const ids = rows => rows.map(r => r.match_id).sort().join(',');

module.exports = function runTests(t) {
  t.test('cross-source copy of the same series collapses to the canonical source', () => {
    const out = dedupMatchResults([
      row('golgg_1', 'T1', 'Dplus KIA', 'Dplus KIA', '2026-04-17 23:00:00'),
      row('ps_9', 'Dplus KIA', 'T1 Esports', 'Dplus KIA', '2026-04-17 11:20:00'),
    ], 'lol');
    t.assert(ids(out) === 'ps_9', `got ${ids(out)}`);
  });

  t.test('per-map settle rows (<id>_MAP<N>) are not matches: dropped, series row kept', () => {
    const out = dedupMatchResults([
      row('cs_ps_9', 'NAVI', 'FaZe', 'NAVI', '2026-12-09 10:00:00'),
      row('cs_ps_9_MAP1', 'NAVI', 'FaZe', 'FaZe', '2026-12-09 09:20:00'),
      row('ps_7_MAP2', 'T1', 'Gen.G', 'T1', '2026-12-09 09:00:00'),
    ], 'cs2');
    if (ids(out) !== 'cs_ps_9') throw new Error(ids(out));
  });

  t.test('<game>_ps_<id> is the same row as ps_<id>', () => {
    const out = dedupMatchResults([
      row('ps_5', 'A', 'B', 'A', '2026-12-08 11:45:15'),
      row('valorant_ps_5', 'A', 'B', 'A', '2026-12-08 11:45:15'),
    ], 'valorant');
    t.assert(out.length === 1, `got ${ids(out)}`);
  });

  t.test('an ESPN tennis match listed under ATP and WTA is one match; another ESPN id is another match', () => {
    const out = dedupMatchResults([
      row('espn_wta_176785', 'Katarzyna Kawa', 'Nikola Bartunkova', 'Nikola Bartunkova', '2026-04-20 10:05:00'),
      row('espn_atp_176785', 'Katarzyna Kawa', 'Nikola Bartunkova', 'Nikola Bartunkova', '2026-04-20 10:05:00'),
      row('espn_atp_176750', 'Daniel Merida', 'Marco Trungelliti', 'Daniel Merida', '2026-04-21 13:30:00'),
      row('espn_wta_174071', 'Daniel Merida', 'Marco Trungelliti', 'Daniel Merida', '2026-04-22 13:10:00'),
    ], 'tennis');
    t.assert(ids(out) === 'espn_atp_176750,espn_wta_174071,espn_wta_176785', `got ${ids(out)}`);
  });

  t.test('two real series between the same teams on the same day stay two rows', () => {
    const out = dedupMatchResults([
      row('ps_1', 'A', 'B', 'A', '2026-05-03 12:00:00'),
      row('ps_2', 'A', 'B', 'A', '2026-05-03 18:00:00'),
      row('hltv_1', 'A', 'B', 'A', '2026-05-03 03:00:00'),
      row('hltv_2', 'A', 'B', 'A', '2026-05-03 03:00:00'),
    ], 'cs2');
    t.assert(ids(out) === 'ps_1,ps_2', `got ${ids(out)}`);
  });

  t.test('maps of a series without a series row are not collapsed', () => {
    const out = dedupMatchResults([
      row('od_1', 'A', 'B', 'A', '2026-12-08 10:00:00'),
      row('od_2', 'A', 'B', 'B', '2026-12-08 10:50:00'),
      row('od_3', 'A', 'B', 'A', '2026-12-08 11:40:00'),
    ], 'dota2');
    t.assert(out.length === 3, `got ${ids(out)}`);
  });

  t.test('map rows covered by the series row are dropped, whatever the map winner', () => {
    const out = dedupMatchResults([
      row('ps_7', 'Spirit Academy', 'PuckChamp', 'Spirit Academy', '2026-12-08 12:28:41'),
      row('od_1', 'Team Spirit Academy', 'PuckChamp', 'PuckChamp', '2026-12-08 10:45:37'),
      row('od_2', 'Team Spirit Academy', 'PuckChamp', 'Team Spirit Academy', '2026-12-08 12:09:19'),
    ], 'dota2');
    t.assert(ids(out) === 'ps_7', `got ${ids(out)}`);
  });

  t.test('different winner is not a duplicate', () => {
    const out = dedupMatchResults([
      row('ps_1', 'A', 'B', 'A', '2026-05-03 12:00:00'),
      row('hltv_1', 'A', 'B', 'B', '2026-05-03 03:00:00'),
    ], 'cs2');
    t.assert(out.length === 2, `got ${ids(out)}`);
  });

  t.test('academy roster is a different team from the main roster', () => {
    const out = dedupMatchResults([
      row('ps_1', 'T1', 'KT', 'T1', '2026-05-03 12:00:00'),
      row('golgg_1', 'T1 Academy', 'KT', 'T1 Academy', '2026-05-03 23:00:00'),
    ], 'lol');
    t.assert(out.length === 2, `got ${ids(out)}`);
  });

  t.test('dota2: a team the two sources name differently is one team, in its own sport only', () => {
    const rows = [
      row('ps_1872355', 'Level UP', 'ggsel', 'ggsel', '2026-12-23 14:41:35'),
      row('dota2_odseries_1181426', 'LVL UP', 'ggsel', 'ggsel', '2026-12-23 14:24:43'),
    ];
    t.assert(ids(dedupMatchResults(rows, 'dota2')) === 'ps_1872355', ids(dedupMatchResults(rows, 'dota2')));
    t.assert(dedupMatchResults(rows, 'lol').length === 2, 'lol');
    const other = dedupMatchResults([
      row('ps_1882310', 'Stray Team', 'Avice Team', 'Stray Team', '2026-12-22 15:45:45'),
      row('dota2_odseries_1181229', 'Stray228 Team', 'avice Team', 'Stray228 Team', '2026-12-22 15:29:27'),
      row('ps_1885178', 'Cooman Club', 'Rostik999 Club', 'Rostik999 Club', '2026-12-23 21:55:44'),
      row('dota2_odseries_1181549', 'Rostik Club', 'Cooman Club', 'Rostik Club', '2026-12-23 21:41:03'),
    ], 'dota2');
    t.assert(ids(other) === 'ps_1882310,ps_1885178', ids(other));
  });
};
