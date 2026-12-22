'use strict';
/**
 * team-form.js — recent form and head to head from match_results, behind /team-form, /h2h and the LoL analysis.
 * A team with no result under the name asked is looked up by its known spelling (esports) or by substring (other
 * sports); for esports the wins are counted for the name found: counted for the name asked, every win was a loss.
 */
const { knownSpelling, isEsportsGame } = require('./esports-team-name');
const { norm } = require('./utils');

const EMPTY_FORM = { wins: 0, draws: 0, losses: 0, winRate: 0, streak: '—', recent: [] };
const RECENT = "game = ? AND resolved_at >= datetime('now', '-' || ? || ' days') ORDER BY resolved_at DESC LIMIT ?";

function _formRows(db, op, name, game, days, limit) {
  return db.prepare(`SELECT * FROM match_results
    WHERE (lower(team1) ${op} lower(?) OR lower(team2) ${op} lower(?)) AND ${RECENT}`)
    .all(name, name, game, days, limit);
}

function _h2hRows(db, op, a, b, game, days, limit) {
  return db.prepare(`SELECT * FROM match_results
    WHERE ((lower(team1) ${op} lower(?) AND lower(team2) ${op} lower(?))
      OR (lower(team1) ${op} lower(?) AND lower(team2) ${op} lower(?))) AND ${RECENT}`)
    .all(a, b, b, a, game, days, limit);
}

const _isDraw = (r) => !!r.winner && norm(r.winner) === 'draw';

function teamForm(db, { team, game, days = 45, limit = 10 }) {
  if (!team) return { ...EMPTY_FORM, recent: [] };
  let name = team;
  let rows = _formRows(db, '=', team, game, days, limit);
  if (!rows.length) {
    if (isEsportsGame(game)) {
      name = knownSpelling(db, game, team);
      rows = name ? _formRows(db, '=', name, game, days, limit) : [];
    } else {
      rows = _formRows(db, 'LIKE', `%${team}%`, game, days, limit);
    }
  }
  if (!rows.length) return { ...EMPTY_FORM, recent: [] };
  const recent = rows.map((r) => (_isDraw(r) ? 'D' : norm(r.winner) === norm(name) ? 'W' : 'L'));
  const count = (c) => recent.filter((x) => x === c).length;
  const run = recent.findIndex((c) => c !== recent[0]);
  return {
    wins: count('W'), draws: count('D'), losses: count('L'),
    winRate: Math.round((count('W') / rows.length) * 100),
    streak: `${run < 0 ? recent.length : run}${recent[0]}`, recent,
  };
}

function headToHead(db, { team1, team2, game, days = 45, limit = 10 }) {
  let name1 = team1;
  let rows = _h2hRows(db, '=', team1, team2, game, days, limit);
  if (!rows.length) {
    if (isEsportsGame(game)) {
      // Either side may be the one spelled differently.
      const other1 = knownSpelling(db, game, team1);
      const other2 = knownSpelling(db, game, team2);
      for (const [a, b] of [[other1, team2], [team1, other2], [other1, other2]]) {
        if (rows.length || !a || !b) continue;
        rows = _h2hRows(db, '=', a, b, game, days, limit);
        name1 = a;
      }
    } else {
      rows = _h2hRows(db, 'LIKE', `%${team1}%`, `%${team2}%`, game, days, limit);
    }
  }
  const t1Wins = rows.filter((r) => norm(r.winner) === norm(name1)).length;
  const draws = rows.filter(_isDraw).length;
  return { rows, totalMatches: rows.length, t1Wins, t2Wins: rows.length - t1Wins - draws };
}

module.exports = { teamForm, headToHead };
