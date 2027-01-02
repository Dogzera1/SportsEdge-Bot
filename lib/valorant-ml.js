/**
 * valorant-ml.js — Elo model para Valorant.
 *
 * Fork de cs-ml.js. Estrutura idêntica (time-vs-time, sem superfície).
 * Reutiliza match_results WHERE game='valorant'.
 *
 * Bootstrap via /seed-valorant-history (PandaScore /valorant/matches/past).
 *
 * 2026-05-27 (ATTACK 4): tier-aware shrink via classifyTier (mt-tier-classifier).
 * Shadow stats memory cross_sport_audit mostraram leak severo em Challengers
 * (Spain -100%, EMEA -34%, Pacific -38%). Elo flat sem tier-awareness ficava
 * cego a esta heterogeneidade. Shrink applied AFTER elo blend, shrinks modelP
 * toward 0.5 by tier-specific α. Symmetric — sum P1+P2 preservado em 1.
 */

const { classifyTier } = require('./mt-tier-classifier');
const { dedupMatchResults } = require('./match-results-dedup');

const VALORANT_TIER_SHRINK = {
  tier1_intl: 0.40,        // VCT Masters/Champions — toward the market (see below)
  tier2_franchised: 0.40,  // VCT Americas/EMEA/Pacific — toward the market (see below)
  // The cuts toward 0.5 also made up for the overconfidence calibrateEloP now removes (were 0.50 and 0.15).
  tier3_challengers: 0.25, // Challengers/VCL/Ascension
  tier4_game_changers: 0.25,
  tier_unknown: 0,
};
// VCT tiers shrink toward the market price, not 0.5: there Elo barely beats a coin (replay 2026-12-16, VCT
// log-loss 0.687 vs 0.694 over 6 months). Walk-forward on VCT results, the best share of the Elo deviation
// to drop was 0.15-0.25 since 2025-07 and 0.40 over the last 6 months (out of sample LL 0.6660 -> 0.6604).
// Pulling toward the price instead of 0.5 cuts the Elo weight by that share and gives it to the market.
const SHRINK_TOWARD_MARKET = new Set(['tier1_intl', 'tier2_franchised']);

// K tuned 2026-12 on deduped match_results (walk-forward, select 2026-01..06, validate 07..12):
// the old 32/10 only worked because duplicate rows double-updated ratings. Brier 0.2363 -> 0.2338.
const K_BASE    = 64;
const K_MIN     = 32;
const K_SCALE   = 40;
const ELO_INIT  = 1500;
const CACHE_TTL = 60 * 60 * 1000;

let _cache = null;

const { eloExpected, rateResultsElo, findTeamEntry } = require('./elo-rating');
const { ALIASES_OF } = require('./esports-team-name');

function _norm(s) {
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, '').trim();
}

// Same rows (query + dedup) as the live Elo, so the replay rates exactly what production rates.
function loadEloRows(db) {
  return dedupMatchResults(db.prepare(`
    SELECT match_id, team1, team2, winner, resolved_at, league
    FROM match_results
    WHERE game = 'valorant' AND winner IS NOT NULL AND winner != ''
      AND team1 IS NOT NULL AND team1 != '' AND team2 IS NOT NULL AND team2 != ''
    ORDER BY resolved_at ASC
  `).all(), 'valorant');
}

/**
 * Elo probability corrected for how many games the less experienced team has: ratings of new teams have not spread
 * apart yet, those of old teams carry noise. Logit weight fitted on 2,725 series (2026): 1.20 under 10 games, 0.94 to
 * 20, ~0.55 after. Against the previous shrink, out of sample: log-loss -0.0056 [-0.0102, -0.0010], n=1635, better in
 * all 5 periods. cs and dota2 were tested the same way and gain nothing.
 */
function calibrateEloP(p, minGames) {
  const weight = 0.5 + 0.8 * Math.exp(-minGames / 20);
  return 1 / (1 + ((1 - p) / p) ** weight);
}

const ELO_CONFIG = { kBase: K_BASE, kMin: K_MIN, kScale: K_SCALE, init: ELO_INIT };

function computeEloFromDB(db) {
  return rateResultsElo(loadEloRows(db), ELO_CONFIG);
}

function getEloMap(db) {
  if (_cache && Date.now() < _cache.exp) return _cache.data;
  _cache = { data: computeEloFromDB(db), exp: Date.now() + CACHE_TTL };
  return _cache.data;
}

function invalidateEloCache() { _cache = null; }

function getValorantElo(db, team1, team2, impliedP1, impliedP2) {
  const teams = getEloMap(db);
  const t1Entry = findTeamEntry(teams, team1, ALIASES_OF.valorant);
  const t2Entry = findTeamEntry(teams, team2, ALIASES_OF.valorant);
  const found1 = !!t1Entry;
  const found2 = !!t2Entry;

  const elo1 = found1 ? t1Entry.elo : ELO_INIT;
  const elo2 = found2 ? t2Entry.elo : ELO_INIT;
  const eloMatches1 = t1Entry?.games || 0;
  const eloMatches2 = t2Entry?.games || 0;
  const minGames = Math.min(eloMatches1, eloMatches2);
  const eloP1 = calibrateEloP(eloExpected(elo1, elo2), minGames);
  const eloP2 = 1 - eloP1;

  // 2026-05-03 FIX: hardcoded floor=5 desonra VAL_MIN_ELO_GAMES gate (default 3).
  // Quando bot.js gate aceitava VCL/Challengers com 3-4 jogos, eloWeight=0 →
  // modelP colapsava em impliedP, direction virava ruído. Honra env e escala
  // smoothly desde o piso até maturidade (15 jogos).
  const minGamesFloor = parseInt(process.env.VAL_MIN_ELO_GAMES || '3', 10);
  const eloWeight = minGames < minGamesFloor
    ? 0
    : Math.min(1.0, (minGames - minGamesFloor) / Math.max(1, 20 - minGamesFloor));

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
    eloMatches1, eloMatches2, eloWeight,
    edge1, edge2,
    factorCount,
    score: maxEdge,
    direction,
    found1, found2,
  };
}

// ── Helpers para in-series score adjustment e form ──

function binomial(n, k) {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  let c = 1;
  for (let i = 0; i < k; i++) c = c * (n - i) / (i + 1);
  return c;
}

/**
 * P(time A vence série BoX dado placar atual).
 * Usa p = P(A vence um mapa) como aproximação do eloP1 inicial.
 *
 * @param {number} p   — P(A vence um mapa), 0..1
 * @param {number} bo  — 1, 3, 5
 * @param {number} sA  — mapas ganhos por A
 * @param {number} sB  — mapas ganhos por B
 */
function seriesWinProb(p, bo, sA, sB) {
  const need = Math.ceil(bo / 2);
  const A = need - sA;
  const B = need - sB;
  if (A <= 0) return 1;
  if (B <= 0) return 0;
  if (bo === 1) return p;
  let prob = 0;
  for (let k = 0; k < B; k++) {
    prob += binomial(A + k - 1, k) * Math.pow(p, A) * Math.pow(1 - p, k);
  }
  return Math.max(0, Math.min(1, prob));
}

/** Newest rows without the copies of a series stored by more than one source. */
function _latestResults(db, limit) {
  return dedupMatchResults(db.prepare(`
    SELECT match_id, team1, team2, winner, resolved_at FROM match_results
    WHERE game = 'valorant'
      AND winner IS NOT NULL AND winner != ''
    ORDER BY resolved_at DESC
    LIMIT ?
  `).all(limit), 'valorant');
}

/**
 * Win rate nas últimas N partidas do time (fonte: match_results).
 * Retorna null se amostra < 3.
 */
function getRecentForm(db, teamName, windowN = 10) {
  const targetNorm = _norm(teamName);
  if (!targetNorm) return null;
  const rows = _latestResults(db, 500);
  const relevant = [];
  for (const r of rows) {
    if (_norm(r.team1) === targetNorm || _norm(r.team2) === targetNorm) {
      relevant.push(r);
      if (relevant.length >= windowN) break;
    }
  }
  if (relevant.length < 3) return null;
  let wins = 0;
  for (const r of relevant) {
    const winnerNorm = _norm(r.winner);
    if (winnerNorm === targetNorm) wins++;
  }
  return { winRate: wins / relevant.length, games: relevant.length };
}

/**
 * Win rate de um time em um mapa específico.
 * Retorna null se <4 jogos (ruído demais).
 */
function getMapWinRate(db, teamName, mapName, windowN = 30) {
  const tNorm = _norm(teamName);
  const mNorm = String(mapName || '').toLowerCase().trim();
  if (!tNorm || !mNorm) return null;
  const rows = db.prepare(`
    SELECT team1, team2, winner FROM valorant_map_results
    WHERE LOWER(map_name) = ?
      AND (LOWER(team1) LIKE ? OR LOWER(team2) LIKE ?)
    ORDER BY resolved_at DESC
    LIMIT ?
  `).all(mNorm, `%${tNorm}%`, `%${tNorm}%`, windowN);
  const relevant = rows.filter(r =>
    _norm(r.team1) === tNorm || _norm(r.team2) === tNorm
  );
  if (relevant.length < 4) return null;
  let wins = 0;
  for (const r of relevant) {
    if (_norm(r.winner) === tNorm) wins++;
  }
  return { winRate: wins / relevant.length, games: relevant.length };
}

/**
 * H2H direto: últimos N encontros entre os dois times específicos.
 * Retorna null se <3 encontros (ruído).
 */
function getH2H(db, team1, team2, windowN = 10) {
  const n1 = _norm(team1), n2 = _norm(team2);
  if (!n1 || !n2) return null;
  const rows = _latestResults(db, 1000);
  const h2hRows = [];
  for (const r of rows) {
    const a = _norm(r.team1), b = _norm(r.team2);
    const pairMatch = (a === n1 && b === n2) || (a === n2 && b === n1);
    if (pairMatch) {
      h2hRows.push(r);
      if (h2hRows.length >= windowN) break;
    }
  }
  if (h2hRows.length < 3) return null;
  let t1Wins = 0, t2Wins = 0;
  for (const r of h2hRows) {
    const winnerNorm = _norm(r.winner);
    if (winnerNorm === n1) t1Wins++;
    else if (winnerNorm === n2) t2Wins++;
  }
  const total = t1Wins + t2Wins;
  if (total === 0) return null;
  return { t1Wins, t2Wins, total, t1Rate: t1Wins / total };
}

/**
 * Modelo completo Valorant: Elo + form recente + H2H + in-series adjustment.
 *
 * ctx: { bo, score1, score2 } — opcional. Se presente, aplica ajuste in-series.
 */
function getValorantModel(db, team1, team2, impliedP1, impliedP2, ctx = {}) {
  const elo = getValorantElo(db, team1, team2, impliedP1, impliedP2);
  if (!elo.found1 || !elo.found2) {
    return { ...elo, form1: null, form2: null, h2h: null, inSeriesAdjusted: false };
  }

  // Tier-aware shrink (ATTACK 4 2026-05-27). Symmetric shrink toward 0.5 — sum preserved.
  // ctx.league required (passed from bot.js caller match.league). No-op if missing.
  let tierShrink = null;
  if (ctx.league && !process.env.VALORANT_TIER_SHRINK_DISABLED) {
    const tier = classifyTier('valorant', ctx.league);
    const alpha = VALORANT_TIER_SHRINK[tier] ?? 0.15;
    if (alpha > 0) {
      const toMarket = SHRINK_TOWARD_MARKET.has(tier);
      // Only P1 matters downstream: the series/map probability and its edges are rebuilt from it below.
      elo.modelP1 = elo.modelP1 * (1 - alpha) + (toMarket ? (impliedP1 || 0.5) : 0.5) * alpha;
    }
    tierShrink = { tier, alpha, target: SHRINK_TOWARD_MARKET.has(tier) ? 'market' : 'coin' };
  }
  elo.tierShrink = tierShrink;

  // Form: diferencial de win rate recente vs Elo-implied.
  // VALORANT_FORM_WINDOW opt-in: widen p/ liberar form em teams regionais
  // (Spain/Challengers) que ficam null com default 10. Validar shadow 14d antes de subir.
  const formWindow = parseInt(process.env.VALORANT_FORM_WINDOW || '10', 10);
  const form1 = getRecentForm(db, team1, formWindow);
  const form2 = getRecentForm(db, team2, formWindow);
  const eloOnlyP1 = elo.modelP1;
  let formAdjust = 0;
  let formFactor = false;
  if (form1 && form2) {
    const wrDiff = form1.winRate - form2.winRate;
    const minGames = Math.min(form1.games, form2.games);
    const formConf = Math.min(1.0, minGames / 8);
    formAdjust = Math.max(-0.04, Math.min(0.04, wrDiff * 0.10 * formConf));
    formFactor = true;
  }

  // H2H: bias direto dos encontros entre esses dois times
  const h2h = getH2H(db, team1, team2);
  let h2hAdjust = 0;
  let h2hFactor = false;
  if (h2h) {
    // t1Rate 0.5 = neutro; cada ponto de desvio × 0.12, cap ±4pp
    // Confiança: satura em 8 H2H. 3 jogos = 0.375 confiança.
    const bias = h2h.t1Rate - 0.5;
    const h2hConf = Math.min(1.0, h2h.total / 8);
    h2hAdjust = Math.max(-0.04, Math.min(0.04, bias * 0.12 * h2hConf));
    h2hFactor = true;
  }

  // Map-level bias: quando currentMap conhecido, bias pelo win rate por mapa.
  let mapAdjust = 0;
  let mapFactor = false;
  let mapRate1 = null, mapRate2 = null;
  if (ctx.currentMap) {
    mapRate1 = getMapWinRate(db, team1, ctx.currentMap);
    mapRate2 = getMapWinRate(db, team2, ctx.currentMap);
    if (mapRate1 && mapRate2) {
      const wrDiff = mapRate1.winRate - mapRate2.winRate;
      const minG = Math.min(mapRate1.games, mapRate2.games);
      const mapConf = Math.min(1.0, minG / 10);
      // 0.08 × diff, cap ±3pp — peso conservador (amostras pequenas por mapa)
      mapAdjust = Math.max(-0.03, Math.min(0.03, wrDiff * 0.08 * mapConf));
      mapFactor = true;
    }
  }

  // BoX variance: Bo1 reduz peso Elo
  const bo = Number(ctx.bo) || 3;
  const boWeight = bo === 1 ? 0.80 : 1.0;

  let mapP1 = eloOnlyP1 * boWeight + impliedP1 * (1 - boWeight) + formAdjust + h2hAdjust + mapAdjust;
  mapP1 = Math.max(0.05, Math.min(0.95, mapP1));

  // In-series adjustment: se placar > 0 em série Bo3/Bo5
  const s1 = Number(ctx.score1) || 0;
  const s2 = Number(ctx.score2) || 0;
  let modelP1 = mapP1;
  let inSeriesAdjusted = false;
  if (bo > 1 && (s1 > 0 || s2 > 0)) {
    modelP1 = seriesWinProb(mapP1, bo, s1, s2);
    inSeriesAdjusted = true;
  }
  modelP1 = Math.max(0.02, Math.min(0.98, modelP1));
  const modelP2 = 1 - modelP1;

  const edge1 = (modelP1 - impliedP1) * 100;
  const edge2 = (modelP2 - impliedP2) * 100;
  const maxEdge = Math.max(edge1, edge2);
  const direction = edge1 > edge2 && edge1 > 0.5 ? 'p1'
                  : edge2 > edge1 && edge2 > 0.5 ? 'p2' : 'none';
  const factorCount = (elo.found1 ? 1 : 0) + (elo.found2 ? 1 : 0) + (formFactor ? 1 : 0) + (h2hFactor ? 1 : 0) + (mapFactor ? 1 : 0);
  const pass = elo.found1 && elo.found2 && maxEdge >= 1.0;

  return {
    pass,
    modelP1, modelP2,
    elo1: elo.elo1, elo2: elo.elo2,
    eloMatches1: elo.eloMatches1, eloMatches2: elo.eloMatches2,
    form1, form2,
    formAdjust,
    h2h,
    h2hAdjust,
    mapRate1, mapRate2,
    mapAdjust,
    currentMap: ctx.currentMap || null,
    inSeriesAdjusted,
    mapP1,
    edge1, edge2,
    factorCount,
    score: maxEdge,
    direction,
    found1: elo.found1, found2: elo.found2,
    tierShrink: elo.tierShrink,  // { tier, alpha, target: market|coin } or null
  };
}

module.exports = { getValorantElo, getValorantModel, seriesWinProb, getRecentForm, getH2H, getMapWinRate,
  invalidateEloCache, computeEloFromDB, loadEloRows, ELO_CONFIG, calibrateEloP };
