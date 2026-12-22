/**
 * cs-ml.js — Elo model para Counter-Strike 2.
 *
 * Fork direto do tabletennis-ml.js (sem superfície, time-vs-time).
 * Reutiliza match_results WHERE game IN ('cs','cs2') — settle/sync gravam 'cs2'
 * (28k rows); filtro antigo game='cs' casava 0 rows → Elo sempre found=false
 * e tips CS reais caíam em prob genérica (bug C4, audit causal 2026-06-09).
 *
 * Sem sample inicial → ML não passa; conforme DB acumula via settlement
 * (ou seed via /seed-cs-history), Elo ganha confiança.
 */

const { dedupMatchResults } = require('./match-results-dedup');

// K tuned 2026-12 on deduped match_results (walk-forward, select 2026-01..06, validate 07..12):
// the old 32/10 only worked because duplicate rows double-updated ratings. Brier 0.2310 -> 0.2255.
const K_BASE    = 64;
const K_MIN     = 32;
const K_SCALE   = 40;
const ELO_INIT  = 1500;
const CACHE_TTL = 60 * 60 * 1000;

let _cache = null;

const { eloExpected, rateResultsElo, findTeamEntry } = require('./elo-rating');
const { expandAliases } = require('./name-match');
const { CS_ALIASES } = require('./esports-aliases');
const { norm } = require('./utils');

const aliasesOf = (name) => [...expandAliases(norm(name), CS_ALIASES)];

// Same rows (query + dedup) as the live Elo, so the replay rates exactly what production rates.
function loadEloRows(db) {
  return dedupMatchResults(db.prepare(`
    SELECT match_id, team1, team2, winner, final_score, resolved_at, league
    FROM match_results
    WHERE game IN ('cs', 'cs2') AND winner IS NOT NULL AND winner != ''
      AND team1 IS NOT NULL AND team1 != '' AND team2 IS NOT NULL AND team2 != ''
    ORDER BY resolved_at ASC
  `).all(), 'cs2');
}

// Map margin, 2026-12-22 (walk-forward, select 2025, validate 2026): log-loss 0.6374 -> 0.6352 on 12,966 matches,
// CI [-0.0031, -0.0013]. The same change did not hold up for Valorant, which keeps the plain update.
const ELO_CONFIG = { kBase: K_BASE, kMin: K_MIN, kScale: K_SCALE, init: ELO_INIT,
  marginK: { sweep: 1.25, dropped: 0.8 } };

function computeEloFromDB(db) {
  return rateResultsElo(loadEloRows(db), ELO_CONFIG);
}

function getEloMap(db) {
  if (_cache && Date.now() < _cache.exp) return _cache.data;
  _cache = { data: computeEloFromDB(db), exp: Date.now() + CACHE_TTL };
  return _cache.data;
}

function invalidateEloCache() { _cache = null; }

function getCsElo(db, team1, team2, impliedP1, impliedP2) {
  const teams = getEloMap(db);
  const t1Entry = findTeamEntry(teams, team1, aliasesOf);
  const t2Entry = findTeamEntry(teams, team2, aliasesOf);
  const found1 = !!t1Entry;
  const found2 = !!t2Entry;

  const elo1 = found1 ? t1Entry.elo : ELO_INIT;
  const elo2 = found2 ? t2Entry.elo : ELO_INIT;
  const eloP1 = eloExpected(elo1, elo2);
  const eloP2 = 1 - eloP1;
  const eloMatches1 = t1Entry?.games || 0;
  const eloMatches2 = t2Entry?.games || 0;

  // Mesma curva: piso 5 jogos, full weight em 20+
  const minGames = Math.min(eloMatches1, eloMatches2);
  const eloWeight = minGames < 5 ? 0 : Math.min(1.0, (minGames - 5) / 15);

  const imp1 = (impliedP1 || 0.5);
  const imp2 = (impliedP2 || 0.5);
  const modelP1 = eloP1 * eloWeight + imp1 * (1 - eloWeight);
  const modelP2 = eloP2 * eloWeight + imp2 * (1 - eloWeight);
  const edge1 = (modelP1 - imp1) * 100;
  const edge2 = (modelP2 - imp2) * 100;
  const maxEdge = Math.max(edge1, edge2);
  const direction = edge1 > edge2 && edge1 > 0.5 ? 'p1'
                  : edge2 > edge1 && edge2 > 0.5 ? 'p2' : 'none';
  const factorCount = (found1 ? 1 : 0) + (found2 ? 1 : 0);
  const pass = (found1 && found2) && maxEdge >= 1.0;

  return {
    pass,
    modelP1, modelP2,
    elo1: Math.round(elo1), elo2: Math.round(elo2),
    eloMatches1, eloMatches2,
    edge1, edge2,
    factorCount,
    score: maxEdge,
    direction,
    found1, found2,
  };
}

module.exports = { getCsElo, invalidateEloCache, computeEloFromDB, loadEloRows, ELO_CONFIG };
