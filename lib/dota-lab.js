'use strict';
/**
 * dota-lab.js — week list, recent results and one match's data (Elo, form, head to head) for the Dota Lab.
 * Display-only: must not feed stake/EV/Kelly.
 */
const { getDotaElo } = require('./dota-ml');
const { expandAlias } = require('./dota-team-aliases');
const { findPinnacle, oddsBlock } = require('./cs-odds-pairing');
const { nameMatches } = require('./name-match');
const { dedupMatchResults } = require('./match-results-dedup');
const { teamSeries, headToHead } = require('./team-form');
const { norm } = require('./utils');

const FORM_DAYS = 90;
const H2H_DAYS = 365;
const RESULTS_DAYS = 3;
const RESULTS_LIMIT = 40;

const _same = (a, b) => nameMatches(expandAlias(a), expandAlias(b)).match;
const _bestOf = (format) => Number(String(format || '').match(/\d+/)?.[0]) || null;

/** "Bo3 2-1" → [2, 1], in the row's team1-team2 order; null when the row has no score. */
function seriesScore(finalScore) {
  const m = String(finalScore || '').match(/(\d+)-(\d+)\s*$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** PandaScore's schedule with Pinnacle's prices on it, plus the matches only Pinnacle lists. Live first. */
async function weekMatches(pandaMatches, pinMatches) {
  // Pinnacle keeps the pre-match line listed beside the live one: the live line comes first, so it is the one found.
  const pins = [...pinMatches].sort((a, b) => (b.status === 'live') - (a.status === 'live'));
  const listed = pandaMatches.filter(m => m.team1 !== 'TBD' && m.team2 !== 'TBD');
  for (const p of pins) {
    // findPinnacle only reads name, time and price, so it also tells whether a listed match is this one.
    if (!listed.some(m => findPinnacle([p], { ...m, startAt: m.time }, { same: _same }))) listed.push(p);
  }
  const out = await Promise.all(listed.map(async (m) => ({
    id: m.id, team1: m.team1, team2: m.team2, league: m.league, startAt: m.time, live: m.status === 'live',
    bestOf: _bestOf(m.format), score: m.status === 'live' && m.score1 != null ? [m.score1, m.score2] : null,
    odds: await oddsBlock({ pinMatches: pins, team1: m.team1, team2: m.team2, startAt: m.time, same: _same,
      augeLookup: null }),
  })));
  return out.sort((a, b) => (b.live - a.live) || (Date.parse(a.startAt) - Date.parse(b.startAt)));
}

const _resultView = (r) => ({ date: r.resolved_at, team1: r.team1, team2: r.team2, winner: r.winner,
  score: seriesScore(r.final_score), league: r.league });

/** The series that ended in the last days, newest first, each once. */
function recentResults(db) {
  const rows = db.prepare(`SELECT match_id, team1, team2, winner, final_score, league, resolved_at FROM match_results
    WHERE game = 'dota2' AND resolved_at >= datetime('now', ?) ORDER BY resolved_at DESC`).all(`-${RESULTS_DAYS} days`);
  return dedupMatchResults(rows, 'dota2').slice(0, RESULTS_LIMIT).map(_resultView);
}

function _form(db, team) {
  const { name, rows, won } = teamSeries(db, { team, game: 'dota2', days: FORM_DAYS });
  const series = rows.map((r) => {
    const first = norm(r.team1) === norm(name);
    const score = seriesScore(r.final_score);
    return { date: r.resolved_at, won: won(r), opp: first ? r.team2 : r.team1,
      score: score && (first ? score : [score[1], score[0]]), league: r.league };
  });
  const w = series.filter(s => s.won).length;
  return { w, l: series.length - w, series };
}

/** Elo, form and head to head of the two teams, in team1/team2 order. */
function matchData(db, team1, team2) {
  const elo = getDotaElo(db, team1, team2);
  const h2h = headToHead(db, { team1, team2, game: 'dota2', days: H2H_DAYS });
  return {
    elo: elo.weight > 0 ? elo : null,
    form: { t1: _form(db, team1), t2: _form(db, team2) },
    h2h: { t1Wins: h2h.t1Wins, t2Wins: h2h.t2Wins, series: h2h.rows.map(_resultView) },
  };
}

module.exports = { weekMatches, recentResults, matchData, seriesScore };
