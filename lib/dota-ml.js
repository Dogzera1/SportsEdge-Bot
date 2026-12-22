'use strict';
/**
 * dota-ml.js — Dota 2 match Elo behind the pre-match winner tip and the Dota Lab.
 *
 * Same table as cs-ml/valorant-ml (elo-rating.rateResultsElo). Pre-match only: it knows nothing about the score or
 * the gold of a live series, which the live price already carries.
 */
const { dedupMatchResults, teamKey } = require('./match-results-dedup');
const { rateResultsElo, eloExpected } = require('./elo-rating');
const { expandAlias } = require('./dota-team-aliases');

const CACHE_TTL = 60 * 60 * 1000;
const MIN_GAMES = 5;
const FULL_WEIGHT_GAMES = 20;

// Map margin, 2026-12-22 (walk-forward, select 2025, validate 2026): log-loss 0.6101 -> 0.6018 on 2,274 series,
// CI of the change [-0.0117, -0.0049]. Recent form + head to head, the signals this replaced, score 0.6664.
const ELO_CONFIG = { kBase: 64, kMin: 32, kScale: 40, init: 1500, marginK: { sweep: 1.5, dropped: 0.8 } };

let _cache = null;

function loadEloRows(db) {
  return dedupMatchResults(db.prepare(`
    SELECT match_id, team1, team2, winner, final_score, resolved_at, league
    FROM match_results
    WHERE game = 'dota2' AND winner IS NOT NULL AND winner != ''
      AND team1 IS NOT NULL AND team1 != '' AND team2 IS NOT NULL AND team2 != ''
    ORDER BY resolved_at ASC
  `).all(), 'dota2');
}

function computeEloFromDB(db) {
  return rateResultsElo(loadEloRows(db), ELO_CONFIG);
}

function _eloTable(db) {
  if (_cache && _cache.db === db && Date.now() < _cache.exp) return _cache;
  const teams = computeEloFromDB(db);
  const byKey = new Map();
  for (const [name, entry] of teams) {
    const key = teamKey(name);
    if (key && (byKey.get(key)?.games || 0) < entry.games) byKey.set(key, entry);
  }
  _cache = { db, teams, byKey, exp: Date.now() + CACHE_TTL };
  return _cache;
}

// No substring match: an unknown team must come back empty (the tip then follows the price), not with the
// rating of another team whose name happens to contain it.
function _findTeam({ teams, byKey }, name) {
  if (!name) return null;
  return teams.get(name) || byKey.get(teamKey(name)) || byKey.get(teamKey(expandAlias(name))) || null;
}

/**
 * P(team1 wins the series) by Elo. weight = trust in it, from 0 (a team unknown or under 5 games) to 1 (both with
 * 20+), the same curve as CS; the caller fills the rest with the market price.
 */
function getDotaElo(db, team1, team2) {
  const table = _eloTable(db);
  const a = _findTeam(table, team1);
  const b = _findTeam(table, team2);
  if (!a || !b || a === b) return { p1: null, weight: 0, elo1: null, elo2: null };
  const games = Math.min(a.games, b.games);
  return {
    p1: eloExpected(a.elo, b.elo),
    weight: Math.max(0, Math.min(1, (games - MIN_GAMES) / (FULL_WEIGHT_GAMES - MIN_GAMES))),
    elo1: Math.round(a.elo), elo2: Math.round(b.elo),
  };
}

module.exports = { getDotaElo, computeEloFromDB, loadEloRows, ELO_CONFIG };
