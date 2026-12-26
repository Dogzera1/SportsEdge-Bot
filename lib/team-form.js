'use strict';
/**
 * team-form.js — recent form and head to head from match_results, behind /team-form, /h2h and the LoL analysis.
 * A team with no result under the name asked is looked up under its other name, and the wins are then counted for
 * the name found: counted for the name asked, every win reads as a loss.
 */
const { knownSpelling, isEsportsGame } = require('./esports-team-name');
const { nameMatches } = require('./name-match');
const { dedupMatchResults } = require('./match-results-dedup');
const { lookupPlayer, SPELLINGS } = require('./tennis-player-names');
const { norm } = require('./utils');

const EMPTY_FORM = { wins: 0, draws: 0, losses: 0, winRate: 0, streak: '—', recent: [] };
const IN_WINDOW = "game = ? AND resolved_at >= datetime('now', '-' || ? || ' days')";

/**
 * Latest matches. In tennis and esports one match is stored once per source, so the limit applies after the copies are
 * dropped.
 */
function _latest(db, where, names, game, days, limit) {
  const rows = db.prepare(`SELECT * FROM match_results WHERE (${where}) AND ${IN_WINDOW} ORDER BY resolved_at DESC`)
    .all(...names, game, days);
  return (game === 'tennis' || isEsportsGame(game) ? dedupMatchResults(rows, game) : rows).slice(0, limit);
}

function _formRows(db, name, game, days, limit) {
  return _latest(db, 'lower(team1) = lower(?) OR lower(team2) = lower(?)', [name, name], game, days, limit);
}

function _h2hRows(db, op, a, b, game, days, limit) {
  const pair = `(lower(team1) ${op} lower(?) AND lower(team2) ${op} lower(?))`;
  return _latest(db, `${pair} OR ${pair}`, [a, b, b, a], game, days, limit);
}

/** Rows of one tennis player, who can have several spellings in the same window. */
function _playerRows(db, me, days, limit) {
  return _latest(db, `team1 IN ${SPELLINGS} OR team2 IN ${SPELLINGS}`, [me.names, me.names], 'tennis', days, limit);
}

/** The other name this team has results under in the window, or null (unknown, or more than one candidate). */
function _otherName(db, team, game, days) {
  if (isEsportsGame(game)) return knownSpelling(db, game, team);
  if (_formRows(db, team, game, days, 1).length) return null;
  const like = `%${team}%`;
  const found = new Map();
  for (const { name } of db.prepare(`
    SELECT team1 name FROM match_results WHERE lower(team1) LIKE lower(?) AND ${IN_WINDOW}
    UNION
    SELECT team2 FROM match_results WHERE lower(team2) LIKE lower(?) AND ${IN_WINDOW}`)
    .all(like, game, days, like, game, days)) {
    if (nameMatches(team, name).match) found.set(norm(name), name);
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

const _isDraw = (r) => !!r.winner && norm(r.winner) === 'draw';

/** The team's latest matches: { name: the spelling its rows use, rows, won: (row) => boolean }. */
function teamSeries(db, { team, game, days = 45, limit = 10 }) {
  const player = game === 'tennis' ? lookupPlayer(db, 'match_results', team) : null;
  let name = team;
  let rows = player ? _playerRows(db, player, days, limit) : _formRows(db, team, game, days, limit);
  if (!rows.length && !player) {
    name = _otherName(db, team, game, days);
    rows = name ? _formRows(db, name, game, days, limit) : [];
  }
  return { name, rows, won: (r) => (player ? player.is(r.winner) : norm(r.winner) === norm(name)) };
}

function teamForm(db, { team, game, days = 45, limit = 10 }) {
  const { rows, won } = team ? teamSeries(db, { team, game, days, limit }) : { rows: [] };
  if (!rows.length) return { ...EMPTY_FORM, recent: [] };
  const recent = rows.map((r) => (_isDraw(r) ? 'D' : won(r) ? 'W' : 'L'));
  const count = (c) => recent.filter((x) => x === c).length;
  const run = recent.findIndex((c) => c !== recent[0]);
  return {
    wins: count('W'), draws: count('D'), losses: count('L'),
    winRate: Math.round((count('W') / rows.length) * 100),
    streak: `${run < 0 ? recent.length : run}${recent[0]}`, recent,
  };
}

/** Matches between the two teams, each with the name team1 has in that row. */
function _h2h(db, team1, team2, game, days, limit) {
  if (game === 'tennis') {
    const [p1, p2] = [team1, team2].map((p) => lookupPlayer(db, 'match_results', p));
    const pair = `(team1 IN ${SPELLINGS} AND team2 IN ${SPELLINGS})`;
    return _latest(db, `${pair} OR ${pair}`, [p1.names, p2.names, p2.names, p1.names], game, days, limit)
      .map((row) => ({ row, name1: p1.is(row.team1) ? row.team1 : row.team2 }));
  }
  const exact = (a, b) => _h2hRows(db, '=', a, b, game, days, limit).map((row) => ({ row, name1: a }));
  const direct = exact(team1, team2);
  if (direct.length) return direct;
  if (isEsportsGame(game)) {
    // Either side may be the one spelled differently.
    const other1 = knownSpelling(db, game, team1);
    const other2 = knownSpelling(db, game, team2);
    for (const [a, b] of [[other1, team2], [team1, other2], [other1, other2]]) {
      const found = a && b ? exact(a, b) : [];
      if (found.length) return found;
    }
    return [];
  }
  // One team can have both spellings in the window ("Lazio", "SS Lazio"), so the pair is matched row by row.
  const same = (x, y) => nameMatches(x, y).match;
  return _h2hRows(db, 'LIKE', `%${team1}%`, `%${team2}%`, game, days, limit).flatMap((row) => {
    if (same(team1, row.team1) && same(team2, row.team2)) return [{ row, name1: row.team1 }];
    if (same(team1, row.team2) && same(team2, row.team1)) return [{ row, name1: row.team2 }];
    return [];
  });
}

function headToHead(db, { team1, team2, game, days = 45, limit = 10 }) {
  const found = _h2h(db, team1, team2, game, days, limit);
  const rows = found.map((f) => f.row);
  const t1Wins = found.filter((f) => norm(f.row.winner) === norm(f.name1)).length;
  const draws = rows.filter(_isDraw).length;
  return { rows, totalMatches: rows.length, t1Wins, t2Wins: rows.length - t1Wins - draws };
}

module.exports = { teamForm, teamSeries, headToHead };
