'use strict';

/**
 * market-tips-shadow.js — logging estruturado de market tips detectadas (sem DM).
 *
 * Uso:
 *   const { logShadowTip, settleShadowTips, getShadowStats } = require('./market-tips-shadow');
 *
 *   logShadowTip(db, { sport, match, bestOf, tip, stake });
 *   settleShadowTips(db);  // cron: cruza com match_results
 *   getShadowStats(db, { sport, days }); // agregação pra report
 *
 * Dedup: mesmo (match_key, market, line, side) não é re-logado em <12h.
 * Settlement: pra match_winner/handicap, cruza winner de match_results.
 *   Totais/TB/Aces precisam de metadata adicional (final_score parsing).
 */

const { log, toIsoTimestamp, kellyProductCap } = require('./utils');
const { isLivePriceFresh, priceAgeLabel } = require('./market-price-age');
const { findOpenMatchTip, noteRefused, areRelated } = require('./match-tip-lock');
const { judgeMarketTip, pickableSql } = require('./auge-tip-gate');
const { startsTooSoon } = require('./soft-vs-sharp');

function _norm(s) { return String(s || '').toLowerCase().trim().replace(/\s+/g, ' '); }

const ESPORTS_SPORTS = ['lol', 'dota', 'dota2', 'cs', 'cs2', 'valorant'];
// Same team across sources (Pinnacle vs PandaScore/OpenDota/VLR): per-sport alias tables plus
// nameMatches (token prefix "V" ↔ "V Team", strict substring, academy-roster guard).
function _esportsSameTeam(sport, a, b) {
  const { nameMatches } = require('./name-match');
  if (sport === 'dota' || sport === 'dota2' || sport === 'valorant') {
    const { expandAlias } = require(sport === 'valorant' ? './valorant-team-aliases' : './dota-team-aliases');
    return nameMatches(expandAlias(a), expandAlias(b)).match;
  }
  const { LOL_ALIASES, CS_ALIASES } = require('./esports-aliases');
  const aliases = sport === 'lol' ? LOL_ALIASES : CS_ALIASES;
  return nameMatches(a, b, { aliases }).match;
}
// 'direct' | 'swapped' | null (no match, or ambiguous both ways).
function _esportsPairOrientation(sport, s1, s2, r1, r2) {
  const direct = _esportsSameTeam(sport, s1, r1) && _esportsSameTeam(sport, s2, r2);
  const swapped = _esportsSameTeam(sport, s1, r2) && _esportsSameTeam(sport, s2, r1);
  if (direct === swapped) return null;
  return direct ? 'direct' : 'swapped';
}
// SQLite datetime('now') is UTC without a zone marker ('YYYY-MM-DD HH:MM:SS');
// `new Date()` would read it as local time. ISO strings with Z/offset pass through.
function _parseDbTs(s) {
  if (!s) return NaN;
  const str = String(s).trim();
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(str)) return Date.parse(str);
  return Date.parse(str.replace(' ', 'T') + 'Z');
}
// _normStrict: agressivo pra dedup. Tira espaço/hífen/dot/apóstrofo (chars que
// scanner pode ou não emitir per-cycle). NÃO tira acentos — SQLite não tem NFD,
// então strip JS-only causa mismatch JS↔DB. Acento variations são raros e tratados
// por _lastName em paths tennis-specific. Antes só removia espaço+hífen, faltava
// dot/apóstrofo → "N. Basilashvili" ≠ "NBasilashvili" gerando dupes.
function _normStrict(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-.']/g, '');
}
// Normaliza nome tennis tirando acentos + extraindo último token (apelido).
// Pinnacle usa "N. Basilashvili", Sackmann/ESPN usam "Nikoloz Basilashvili" —
// last-name é a única parte comum e suficiente pra disambiguate em 99% dos matches.
function _lastName(s) {
  const clean = String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // remove acentos
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, ' ')                     // mantém letras/espaço/apóstrofos/hífen
    .replace(/\s+/g, ' ')
    .trim();
  const toks = clean.split(' ').filter(w => w.length >= 2); // descarta iniciais ("n.", "a")
  return toks.length ? toks[toks.length - 1] : clean;
}
// 2026-04-28: extrai inicial do firstName pra disambiguar Cerundolo F. vs J.M.,
// Auger-Aliassime vs Aliassime, Ferreira R. vs T. Quando lastName collide e
// ambos os nomes têm primeiro token ≥2 chars, comparamos inicial.
function _firstInitial(s) {
  const clean = String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // "N. Basilashvili" → "n"; "Nikoloz Basilashvili" → "n"
  const first = clean.split(' ')[0] || '';
  return first.charAt(0) || '';
}
// Normaliza league: remove tier keywords + pontuação pra comparar "ATP Madrid" vs "Mutua Madrid Open"
function _normLeague(s) {
  return String(s || '').toLowerCase()
    .replace(/\b(atp|wta|itf|challenger|masters|1000|500|250|grand slam|main draw|qualifying|qualif|open|cup|trophy|international)\b/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
// League overlap: true se ≥1 token significativo (≥4 chars) é comum entre os dois.
// "madrid" ↔ "madrid open" ✅; "madrid" ↔ "rome" ❌; "" ↔ x → false (força tiebreak normal).
function _leagueOverlap(a, b) {
  if (!a || !b) return false;
  const tA = a.split(' ').filter(w => w.length >= 4);
  const tB = new Set(b.split(' ').filter(w => w.length >= 4));
  return tA.some(w => tB.has(w));
}

function _matchKey(match) {
  const a = _norm(match.team1), b = _norm(match.team2);
  const t = match.time || match.start_time || '';
  return `${a}|${b}|${(t || '').slice(0, 10)}`;
}

// Period a market settles on: football 1H markets → 1 (first half), basket
// handicap_qN/total_qN → N. null for every other market.
function periodMarketNumber(sport, market) {
  const m = String(market || '');
  if (sport === 'football' && /^1h_(ml|totals|btts)$/.test(m)) return 1;
  const q = sport === 'basket' && m.match(/^(?:handicap|total)_q([1-4])$/);
  return q ? parseInt(q[1], 10) : null;
}

// Score of period n from match_results.result_meta_json.periods (ESPN sync:
// home = row team1, away = row team2), re-oriented to the shadow tip's
// team1/team2. null when the row has no such period.
function periodScore(mr, n, mrT1IsShadowT1) {
  let meta = null;
  try { meta = JSON.parse(mr?.result_meta_json || 'null'); } catch (_) { return null; }
  const p = Array.isArray(meta?.periods) ? meta.periods.find(x => x && x.p === n) : null;
  if (!p || !Number.isInteger(p.home) || !Number.isInteger(p.away)) return null;
  return mrT1IsShadowT1 ? { t1: p.home, t2: p.away } : { t1: p.away, t2: p.home };
}

/**
 * Settle a period market from the period score in shadow orientation.
 * Sides as the scanners write them: 1h_ml home/draw/away (home = shadow team1),
 * 1h_totals/total_qN over/under, 1h_btts yes/no, handicap_qN team1/team2 with the
 * line from the picked side's perspective. Whole-number line landing exactly = push.
 * @returns {'win'|'loss'|'void'|null} null = unknown side/line
 */
function settlePeriodMarket(t, ps) {
  const side = String(t.side || '').toLowerCase();
  const line = Number(t.line);
  if (t.market === '1h_ml') {
    if (side === 'home') return ps.t1 > ps.t2 ? 'win' : 'loss';
    if (side === 'away') return ps.t2 > ps.t1 ? 'win' : 'loss';
    if (side === 'draw') return ps.t1 === ps.t2 ? 'win' : 'loss';
    return null;
  }
  if (t.market === '1h_btts') {
    if (side !== 'yes' && side !== 'no') return null;
    return (side === 'yes') === (ps.t1 > 0 && ps.t2 > 0) ? 'win' : 'loss';
  }
  if (!Number.isFinite(line)) return null;
  if (t.market === '1h_totals' || /^total_q[1-4]$/.test(t.market)) {
    if (side !== 'over' && side !== 'under') return null;
    const total = ps.t1 + ps.t2;
    if (total === line) return 'void';
    return (side === 'over') === (total > line) ? 'win' : 'loss';
  }
  if (/^handicap_q[1-4]$/.test(t.market)) {
    const diff = ps.t1 - ps.t2;
    let adj;
    if (side === 'team1' || side === 'home') adj = diff + line;
    else if (side === 'team2' || side === 'away') adj = -diff + line;
    else return null;
    return adj === 0 ? 'void' : (adj > 0 ? 'win' : 'loss');
  }
  return null;
}

/**
 * Parse esports final_score (formato "Bo3 2-1") com validação anti-kills.
 *
 * Sources como OpenDota populam final_score com RADIANT_SCORE-DIRE_SCORE (kills)
 * em vez de maps, causando rows tipo "Bo3 40-27". Essa função rejeita scores
 * que violam maxMaps = ceil(bestOf/2) por side, total ≤ bestOf.
 *
 * @returns {{ winnerMaps, loserMaps, bestOf } | null}
 */
function _parseEsportsMapScore(finalScore) {
  const s = String(finalScore || '');
  if (!s) return null;
  const boMatch = s.match(/\bBo(\d+)/i);
  const bestOf = boMatch ? parseInt(boMatch[1], 10) : null;
  const scoreMatch = s.match(/(\d+)\s*[-x]\s*(\d+)/);
  if (!scoreMatch) return null;
  const a = parseInt(scoreMatch[1], 10);
  const b = parseInt(scoreMatch[2], 10);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;

  // Validação: se bestOf conhecido, scores devem caber no range de maps.
  // Bo-odd (Bo1/Bo3/Bo5): first-to-ceil(N/2), max=ceil(N/2).
  // Bo-even (Bo2): all games played, max=N (ex: Bo2 2-0 é válido).
  if (bestOf != null && bestOf > 0) {
    const maxPerSide = (bestOf % 2 === 0) ? bestOf : Math.ceil(bestOf / 2);
    const total = a + b;
    if (Math.max(a, b) > maxPerSide || total > bestOf || total < 1) return null;
  } else {
    // Sem Bo prefix, aceita apenas se ambos ≤ 3 (cobre Bo1-Bo5)
    if (a > 3 || b > 3) return null;
  }

  // Winner determinado por quem tem mais — bate com match_results.winner por convenção.
  const winnerMaps = Math.max(a, b);
  const loserMaps = Math.min(a, b);
  return { winnerMaps, loserMaps, bestOf };
}

/**
 * MAP{N}_WINNER settler via sweep detection.
 *
 * Para mercados MAP1_WINNER / MAP2_WINNER / etc, precisa-se do vencedor do mapa
 * específico. final_score só dá o placar agregado da série (ex: "Bo3 2-0").
 * Quando a série é sweep (loser=0 maps), o vencedor da série venceu TODOS os
 * mapas → MAP_N_winner = series winner para qualquer N ≤ winnerMaps.
 * Para não-sweeps (ex: Bo3 2-1), MAP_N_winner é indeterminável só pelo placar.
 *
 * @param {number} mapN — número do mapa (1, 2, 3, ...)
 * @param {string} finalScore — ex: "Bo3 2-0"
 * @param {boolean} pickIsSeriesWinner — true se a tip é no vencedor da série
 * @returns {{ result: 'win'|'loss', reason: string } | { result: null, reason: string }}
 *   result=null = não settable (precisa per-map data); chamador deve skip ou void após N dias.
 */
function settleMapWinnerFromSweep(mapN, finalScore, pickIsSeriesWinner) {
  const parsed = _parseEsportsMapScore(finalScore);
  if (!parsed) return { result: null, reason: 'unparseable_score' };
  const n = parseInt(mapN, 10);
  if (!Number.isFinite(n) || n < 1) return { result: null, reason: 'invalid_map_n' };
  // Sweep: vencedor levou todos os mapas. MAP{N} winner = series winner pra
  // qualquer N ≤ winnerMaps. Mapas após o sweep não foram disputados (void).
  if (parsed.loserMaps === 0) {
    if (n > parsed.winnerMaps) return { result: 'void', reason: 'map_not_played' };
    return { result: pickIsSeriesWinner ? 'win' : 'loss', reason: 'sweep' };
  }
  return { result: null, reason: 'non_sweep_needs_per_map_data' };
}

// /settle eligibility for a per-map esports tip. perMapN = map whose winner the result endpoint
// resolved from per-map data (PandaScore games / HLTV / VLR); then `winner` IS the map winner and
// finalScore is the map's own score, which the sweep rule would misread as a series score.
function classifyMapTipSettle(mapN, finalScore, perMapN) {
  if (perMapN != null && perMapN === mapN) return { eligible: true, voidReason: null };
  const probe = settleMapWinnerFromSweep(mapN, finalScore, true);
  if (probe.result === 'void') return { eligible: true, voidReason: probe.reason };
  return { eligible: probe.result === 'win' || probe.result === 'loss', voidReason: null };
}

// Tennis match not completed (retirement / walkover / abandoned / DQ). Alternatives
// longest-first so "retired" matches before "ret". Canonical copy — re-exported by
// lib/tennis-mt-settle as _MT_WALKOVER_RE.
const TENNIS_NOT_COMPLETED_RE = /\b(retired|retirement|retire|retir|ret|w\.?o\.?|walkover|wo|abandoned|cancell?ed|no\s*contest|w\/o|wd\b|withdrew|disqualif|\bdq\b|\bnc\b|overturned|forfeit|forfeited)\b/i;

/**
 * Tennis settle rule for a match that was not completed (explicit token or
 * structurally incomplete score): VOID for every market, ML included. Same rule
 * the RET-token paths (/settle, /admin/run-settle, MTS) already applied to ML.
 * Books differ on ML after a retirement (Pinnacle: ML stands once the 1st set is
 * done), but the feed does not say who retired nor when, so the uniform rule is void.
 */
function tennisMatchNotCompleted(finalScore) {
  if (!finalScore) return false;
  if (TENNIS_NOT_COMPLETED_RE.test(String(finalScore))) return true;
  const p = parseTennisScore(finalScore);
  return !!(p && p.incomplete);
}

/**
 * Parse score string completo de tennis. Ex: "6-4 7-6(5) 4-6 6-3 RET"
 * Retorna estrutura com sets + totais.
 *
 * `retired` = explicit RET/W.O./abandoned token; `incomplete` = structural: the
 * last set is unfinished (not first-to-6 by 2, not 7-6/7-5; first-to-4 for Fast4
 * scores such as "4-3(5) 4-2") or the winner has < 2 completed sets. Feeds often
 * drop the RET token ("6-2 3-1"); settling games/sets on that partial score is wrong.
 *
 * @param {string} finalScore
 * @returns {{ sets: [{t1, t2, tb}], totalGames: number, setCount: number,
 *             hasTiebreak: boolean, t1Sets: number, t2Sets: number,
 *             retired: boolean, incomplete: boolean } | null}
 */
function parseTennisScore(finalScore) {
  const s = String(finalScore || '');
  if (!s) return null;
  // One set per match: "6-4", "7-6(5)", and "7-6(7-5)" — the parenthesised
  // tiebreak score is consumed with its set, otherwise "7-5" became an extra set.
  const setRegex = /\b(\d+)-(\d+)(?:\s*\((\d+)(?:-\d+)?\))?/g;
  const rawSets = [];
  let m;
  while ((m = setRegex.exec(s)) !== null) {
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    // Filter: scoreline válido só tem números até 7. Scores tipo "27-25" não existem em tênis moderno.
    if (a > 20 || b > 20) continue;
    // Exclui o caso de "Bo3 2-1" onde 2-1 é série, não set
    if (a <= 3 && b <= 3 && rawSets.length === 0 && /^\s*bo\d/i.test(s)) continue;
    // A 7-6 set is always a tiebreak; feeds often drop the "(5)" points.
    const tb = m[3] != null || (Math.max(a, b) === 7 && Math.min(a, b) === 6);
    rawSets.push({ t1: a, t2: b, tb });
  }
  if (!rawSets.length) return null;
  // 2026-05-06 FIX: rejeitar "2-0" sem prefix Bo (esports score sem rótulo
  // ou source mal formatado). Tennis MT que casar com esse mr (cross-sport
  // contamination via match_id colidindo) settla winner errado. Heurística:
  // se único set com max<=3 e nenhum Bo prefix, NÃO é tennis legitimate.
  if (rawSets.length === 1) {
    const only = rawSets[0];
    if (Math.max(only.t1, only.t2) <= 3 && !/^\s*bo\d/i.test(s)) {
      return null;
    }
  }

  // 2026-05-06: detectar 3rd-set match-tiebreak (10-pt super-TB substitui 3º set).
  // Doubles + Slam mixed: "6-3 6-7 10-7" → set 3 é TB decisivo, conta como 1 game
  // pra totalGames (não 17). Heurística: último set após 1-1 onde max>=10 e diff<=2.
  const sets = [];
  for (let i = 0; i < rawSets.length; i++) {
    const st = rawSets[i];
    const isLast = (i === rawSets.length - 1);
    const max = Math.max(st.t1, st.t2);
    const min = Math.min(st.t1, st.t2);
    const isSuperTB = isLast && max >= 10 && (max - min) >= 2 && i >= 2;
    if (isSuperTB) {
      // Conta como super-TB: 1 game vencido pelo winner do set
      sets.push({ t1: st.t1 > st.t2 ? 1 : 0, t2: st.t2 > st.t1 ? 1 : 0, tb: true, _superTb: true });
    } else {
      sets.push(st);
    }
  }

  const totalGames = sets.reduce((sum, st) => sum + st.t1 + st.t2, 0);
  const hasTiebreak = sets.some(st => st.tb);

  // Conta sets: cada set tem winner (quem chegou a 6+ primeiro, ou 7-6 via TB).
  // Aqui orientação é T1 = primeiro número do score (convenção).
  let t1Sets = 0, t2Sets = 0;
  for (const st of sets) {
    if (st.t1 > st.t2) t1Sets++;
    else if (st.t2 > st.t1) t2Sets++;
  }

  // Set target: 6 normally; 4 for Fast4 (no set reaches 6 and some set is 4-x).
  const fast4 = sets.every(st => Math.max(st.t1, st.t2) <= 4)
    && sets.some(st => Math.max(st.t1, st.t2) === 4);
  const isCompleteSet = (st, i) => {
    const max = Math.max(st.t1, st.t2), min = Math.min(st.t1, st.t2);
    if (st._superTb) return true;
    // Match tiebreak recorded as "1-0" after a 1-1 split (doubles).
    if (i === 2 && max === 1 && min === 0) {
      const [a, b] = sets;
      return (a.t1 > a.t2) !== (b.t1 > b.t2);
    }
    if (fast4) return max === 4 && min <= 3;
    return max >= 6 && ((max - min) >= 2 || (max === 7 && min === 6));
  };
  let winT1 = 0, winT2 = 0;
  sets.forEach((st, i) => {
    if (!isCompleteSet(st, i)) return;
    if (st.t1 > st.t2) winT1++; else winT2++;
  });
  const lastIncomplete = !isCompleteSet(sets[sets.length - 1], sets.length - 1);
  const incomplete = lastIncomplete || Math.max(winT1, winT2) < 2;
  const retired = TENNIS_NOT_COMPLETED_RE.test(s);

  return {
    sets, totalGames, setCount: sets.length, hasTiebreak,
    t1Sets, t2Sets, retired, incomplete,
  };
}

/**
 * @param {object} db
 * @param {object} args
 * @param {string} args.sport — 'lol' | 'dota2' | 'cs2' | 'valorant' | 'tennis'
 * @param {object} args.match — { team1, team2, league, time?, ... }
 * @param {number} args.bestOf
 * @param {object} args.tip   — { market, line, side, pModel, pImplied, odd, ev, label }
 * @param {number} [args.stakeUnits] — opcional
 * @param {object} [args.meta] — qualquer extra JSON-serializable
 */
// Cache se a coluna is_live existe (legacy DB sem migration 054).
let _hasWouldBeRejectedByCol = null;
let _hasIsLiveCol = null;
// Cache se a coluna model_version existe (legacy DB sem migration 055).
let _hasModelVersionCol = null;
// Cache se a coluna regime_tag existe (mig 088 — shadow puro filosofia).
let _hasRegimeTagCol = null;
// Cache se a coluna match_id_ref existe (mig 101 — deterministic settle pra playoff series).
let _hasMatchIdRefCol = null;
// Cache se gate_state column existe (mig 113 — gates_evaluated forensics shadow).
let _hasGateStateCol = null;
// Cache se match_start_at column existe (mig 115 — multi-window CLV pendency).
let _hasMatchStartAtCol = null;
// Cache se model_p_raw column existe (mig 117 — P3 true-holdout step 1).
let _hasModelPRawCol = null;

// Fractional Kelly default pra shadow quando caller não passa stakeUnits.
// Mesma fórmula de lib/market-tip-processor.js (kellyStakeForMarket) com params
// equivalentes — bankroll=100u, frac=0.10, cap 2u. Motivo de inline: evitar dep
// circular e manter logShadowTip self-contained. Override via env MARKET_TIP_*.
function _defaultKellyStake(tip) {
  const p = tip?.pModel;
  const o = tip?.odd;
  if (!Number.isFinite(p) || !Number.isFinite(o) || p <= 0 || o <= 1) return null;
  const b = o - 1;
  const fullKelly = (p * b - (1 - p)) / b;
  if (fullKelly <= 0) return null;
  const fracEnv = parseFloat(process.env.MARKET_TIP_KELLY_FRAC);
  const frac = Number.isFinite(fracEnv) && fracEnv > 0 && fracEnv <= 1 ? fracEnv : 0.10;
  // 2026-05-16 audit defense-in-depth: cap product mirror lib/utils.js _applyKelly.
  // Sem isso, env override MARKET_TIP_KELLY_FRAC=0.20 bypassava KELLY_PRODUCT_CAP_FRAC
  // (default 0.15). MT shadow não compõe multipliers como ML path, mas env-driven
  // override era leak. SAGRADO base 0.10 default + cap defensivo 0.15.
  const productCap = kellyProductCap();
  const cappedFrac = frac > productCap ? productCap : frac;
  const capEnv = parseFloat(process.env.MARKET_TIP_MAX_STAKE_UNITS);
  const cap = Number.isFinite(capEnv) && capEnv > 0 ? capEnv : 2;
  let units = fullKelly * cappedFrac * 100;
  if (units > cap) units = cap;
  // Arredondamento granular: 0.25u (passos comuns em betting display).
  // Min 0.5u — abaixo não vale apostar (var alta vs ganho marginal).
  const STEP = 0.25, MIN = 0.5;
  units = Math.round(units / STEP) * STEP;
  if (units < MIN) units = MIN;
  return +units.toFixed(2);
}

// bot.js registers a callback that mirrors each new shadow row to Telegram (lib/shadow-dm).
let _shadowTipNotifier = null;
function setShadowTipNotifier(fn) { _shadowTipNotifier = fn; }

function logShadowTip(db, args) {
  try {
    // modelVersion: the pricing model's own version (basket: lib/basket-ratings MODEL_VERSION) so the eval
    // can split rows before/after a model change; other sports keep the shared stamp below.
    const { sport, match, bestOf, isLive = false, modelVersion: callerModelVersion } = args;
    let { tip, stakeUnits = null, meta = null } = args;
    let studyOnly = false; // auge does not pay it: recorded, never sent
    if (!db || !match || !tip) return false;

    // The entry freezes at the first signal: a live row priced from an old line would stay as a phantom edge.
    if (isLive && !isLivePriceFresh(tip.pricedAtMs)) {
      log('INFO', 'MT-LIVE-AGE', `skip ${sport} ${match.team1} vs ${match.team2} ${tip.market}/${tip.side ?? '?'}: `
        + priceAgeLabel(tip.pricedAtMs));
      return false;
    }
    if (Number.isFinite(tip.pricedAtMs)) {
      meta = { ...meta, price_age_s: Math.max(0, Math.round((Date.now() - tip.pricedAtMs) / 1000)) };
    }

    if (!isLive && startsTooSoon(match.time || match.startsAt || match.start_time)) {
      log('INFO', 'MT-TOO-LATE', `skip ${sport} ${match.team1} vs ${match.team2} ${tip.market}: starts at ${match.time}`);
      return false;
    }

    // Odd floor gate (default 1.4). Tips de odd baixa têm edge matemático
    // mas var alta + stake alta Kelly — leak em caso de regression.
    // Override via MT_MIN_ODD env.
    const minOdd = parseFloat(process.env.MT_MIN_ODD || '1.4');
    if (tip.odd != null && Number(tip.odd) > 0 && Number(tip.odd) < minOdd) {
      log('INFO', 'MT-ODD-GATE', `skip ${sport} ${match.team1} vs ${match.team2} ${tip.market}/${tip.side ?? '?'}: odd ${tip.odd} < ${minOdd}`);
      return false;
    }

    // EV ceiling gate — espelha "Gate EV sanity" do ML pricer (bot.js Tennis/LoL/CS/Val).
    // MT não tinha cap → EVs absurdos (>50%) entravam shadow e venciam dedup match-level
    // como tip-zumbi bloqueando candidatas legítimas. Caso real 2026-05-09:
    // tennis Heide vs Holmgren (ATP Challenger) totalGames/under EV=92.5% ficou
    // zumbi por horas, skipou 5+ tips com EV 9-91%. Calib v1 não-tier-aware em
    // Challenger overshoot pStrSets em 7-17pp (memory project_tennis_leak_cause_fix).
    //
    // P1 (granularidade): hierarquia env MT_EV_CAP_<SPORT>_<MARKET> > MT_EV_CAP_<SPORT>
    // > MT_EV_CAP_PCT > per-(sport,market) default > global default 50.
    // Sports/markets com edge legítimo extremo (futuro) podem override per-granularidade.
    // Disable via MT_EV_CAP_PCT=999.
    //
    // 2026-05-18 (P1.A audit log 12:24-12:37): per-(sport, market) defaults pra
    // markets com calib leak conhecido em odds extremas. Audit registrou 3 MT-EV-CAP
    // tennis em 13min (handicapGames @ 10.7 EV 282%, totalGames @ 3.62/4.45 EV 60-97%).
    // Tennis Markov tier-aware refit (memory project_tennis_calib_refit_2026_05_17)
    // não cobriu odd-bucket calib — handicap/total em odds altas continuam overshoot.
    // Default 30% pra esses markets até refit odd-bucket aware (P3-like work futuro).
    const _MT_EV_CAP_BY_SPORT_MARKET_DEFAULTS = {
      tennis: {
        HANDICAPGAMES: 30,
        TOTALGAMES: 30,
      },
      // 2026-05-22 (audit envs Railway): Cruzeiro vs Chapecoense Brasileirão Série B
      // totals/under @ 2.02 EV 42.4% recurring (calib gap +115pp severo).
      // Env Railway MT_EV_CAP_FOOTBALL_TOTALS=30 (com texto sujo). Default code-side
      // 30 garante cap mesmo se env removida/limpa. Memory: project_csa_session_2026_05_22.
      football: {
        TOTALS: 30,
        TOTAL: 30,
      },
      // 2026-05-24 (audit P1-2 financial — cross-sport calib gap -20pp sistêmico):
      // 7/9 sports overshoot. MMA bucket 2.50-4.00 LEAK n=32 -19% IC95 [-32.5,-5.0]
      // confirmed (memory project_cross_sport_audit_session_2026_05_24).
      // Defaults conservadores até calib refit per-bucket per-tier landing.
      // Override via MT_EV_CAP_<SPORT>_<MARKET> env quando edge confirmado.
      mma: {
        ML: 30,
      },
      lol: {
        ML: 35,
        TOTAL: 30,
        HANDICAP: 35,
      },
      cs: {
        ML: 35,
      },
      dota2: {
        ML: 35,
      },
    };
    const _evCap = (() => {
      const sportKey = String(sport || '').toUpperCase();
      const sportLower = String(sport || '').toLowerCase();
      const marketKey = String(tip.market || '').toUpperCase().replace(/[^A-Z0-9]/g, '_');
      const candidates = [
        `MT_EV_CAP_${sportKey}_${marketKey}`,
        `MT_EV_CAP_${sportKey}`,
        'MT_EV_CAP_PCT',
      ];
      for (const k of candidates) {
        const v = parseFloat(process.env[k]);
        if (Number.isFinite(v) && v > 0) return v;
      }
      // Per-(sport, market) default override antes do global 50.
      const sportDefaults = _MT_EV_CAP_BY_SPORT_MARKET_DEFAULTS[sportLower];
      if (sportDefaults && Number.isFinite(sportDefaults[marketKey])) {
        return sportDefaults[marketKey];
      }
      return 50;
    })();
    const evNum = Number(tip.ev);
    if (Number.isFinite(evNum) && evNum > _evCap) {
      log('WARN', 'MT-EV-CAP', `skip ${sport} ${match.team1} vs ${match.team2} ${tip.market}/${tip.side ?? '?'} @ ${tip.odd}: EV ${evNum.toFixed(1)}% > ${_evCap}% (provável mispricing/calib leak — research-only, não bloqueia tips legítimas)`);
      return false;
    }

    const isLiveFlag = isLive ? 1 : 0;
    const matchKey = _matchKey(match);

    // Match-level dedup: 1 tip ativa por (sport, team1, team2) — todos mercados juntos.
    // Over/under maps + handicap + totais no mesmo jogo são CORRELACIONADAS; apostar em
    // múltiplas quebra a premise de Kelly independence e infla exposure (exceção medida: areRelated). A 1ª tip do
    // jogo fica (entrada congelada); as seguintes são skip.
    //
    // BUG FIX 2026-04-26: query order-invariant ((t1=A AND t2=B) OR (t1=B AND t2=A))
    // cobria scanner cycles que emitiam mesmo match com team1/team2 swapped (live vs
    // pre, fonte alternativa). Sem isso row "A vs B" não dedupava com row "B vs A".
    // Match expression do SQL replicada em todas queries de dedup pra consistência.
    const t1n = _normStrict(match.team1), t2n = _normStrict(match.team2);
    // SQL chain espelhando _normStrict: strip space + hyphen + dot + apóstrofo.
    const T1 = "lower(REPLACE(REPLACE(REPLACE(REPLACE(team1,' ',''),'-',''),'.',''),'''',''))";
    const T2 = "lower(REPLACE(REPLACE(REPLACE(REPLACE(team2,' ',''),'-',''),'.',''),'''',''))";
    const existingMatch = db.prepare(`
      SELECT id, market, side, line, odd, p_model, ev_pct, ${pickableSql('meta_json')} AS pickable
      FROM market_tips_shadow
      WHERE sport = ?
        AND ((${T1} = ? AND ${T2} = ?)
          OR (${T1} = ? AND ${T2} = ?))
        -- 24h alone let a match recorded days ahead be recorded again each day
        -- (8 duplicate rows by 2026-12-10); the entry stays frozen until kickoff + live.
        AND (created_at >= datetime('now', '-24 hours')
          OR julianday(match_start_at) >= julianday('now', '-6 hours')
          -- same source match id: a rescheduled match (start moved a day) left the window above and was
          -- recorded twice (Prestige vs NAVI Junior, 2026-12-13/14).
          OR (match_id_ref IS NOT NULL AND match_id_ref = ?))
        AND result IS NULL
      ORDER BY pickable DESC, ev_pct DESC
    `).all(sport, t1n, t2n, t2n, t1n, match && match.id != null ? String(match.id).slice(0, 80) : null)
      .find((r) => areRelated(sport, r.market, tip.market));
    if (existingMatch?.pickable) {
      // Entry is frozen at the first signal (2026-12-08). Upgrading to a later, higher-EV
      // market/line/odd picked the best price seen over 24h → look-ahead selection bias
      // that inflated measured ROI/CLV. The closing price is tracked by clv-capture.
      log('INFO', 'MT-MATCH-SKIP', `${sport} ${match.team1} vs ${match.team2}: entrada congelada ${existingMatch.market}/${existingMatch.side} EV=${(Number(existingMatch.ev_pct) || 0).toFixed(1)}% (nova ${tip.market}/${tip.side ?? '?'} EV=${(Number(tip.ev) || 0).toFixed(1)}% ignorada)`);
      return false;
    }
    if (!isLive) {
      const cand = { sport, market: tip.market, matchId: match.id, team1: match.team1, team2: match.team2,
        startAt: match.time || match.startsAt || match.start_time };
      const open = findOpenMatchTip(db, cand);
      if (open) {
        noteRefused(db, cand, open, tip);
        return false;
      }
      const auge = judgeMarketTip(db, { sport, match, tip, minOdd, maxEvPct: _evCap });
      if (auge) {
        if (!auge.pickable && existingMatch) return false; // the study keeps one tip per match too
        studyOnly = !auge.pickable;
        meta = { ...meta, auge: { pickable: auge.pickable, book: auge.book, reason: auge.reason, odd: auge.odd, ev: auge.ev,
          min_odd: auge.minOdd, ref_odd: tip.odd, ref_ev: tip.ev, captured_at: auge.capturedAt, event_id: auge.eventId } };
        if (auge.pickable) {
          tip = { ...tip, book: auge.book, odd: auge.odd, ev: +auge.ev.toFixed(2), augeMinOdd: auge.minOdd };
        }
      }
    }
    // Backfill Kelly stake quando caller não passou — sem isso o ROI fica flat 1u
    // e perdemos visibilidade de stake-weighted performance.
    if (stakeUnits == null) stakeUnits = _defaultKellyStake(tip);

    // Detecta colunas opcionais (is_live da migration 054, model_version da 055,
    // regime_tag da 088). Cache no module pra não pagar PRAGMA por chamada.
    if (_hasMatchIdRefCol === null) {
      try {
        const cols = db.prepare(`PRAGMA table_info(market_tips_shadow)`).all();
        _hasMatchIdRefCol = cols.some(c => c.name === 'match_id_ref');
      } catch (_) { _hasMatchIdRefCol = false; }
    }
    if (_hasIsLiveCol === null) {
      try {
        const cols = db.prepare("PRAGMA table_info(market_tips_shadow)").all();
        const names = new Set(cols.map(c => c.name));
        _hasIsLiveCol = names.has('is_live');
        _hasModelVersionCol = names.has('model_version');
        _hasRegimeTagCol = names.has('regime_tag');
        _hasWouldBeRejectedByCol = names.has('would_be_rejected_by');
        _hasGateStateCol = names.has('gate_state'); // mig 113
        _hasMatchStartAtCol = names.has('match_start_at'); // mig 115
        _hasModelPRawCol = names.has('model_p_raw'); // mig 117
      } catch (_) { _hasIsLiveCol = false; _hasModelVersionCol = false; _hasRegimeTagCol = false; _hasWouldBeRejectedByCol = false; _hasGateStateCol = false; _hasMatchStartAtCol = false; _hasModelPRawCol = false; }
    }
    // model_version — stamp default pós-fix 2026-04-23 (games vs sets handicap).
    // Override via env MARKET_TIP_MODEL_VERSION pra marcar fixes futuros.
    const modelVersion = callerModelVersion || process.env.MARKET_TIP_MODEL_VERSION || 'v2_virtual_matchup_fix';
    // 2026-05-04: regime_tag marca shadow puro (post mig 088). Tips antigas:
    // null. Tips novas: 'shadow_pure_v1' (default) ou override por env.
    // Disable: MT_SHADOW_REGIME_TAG_DISABLED=true.
    const regimeTag = /^(1|true|yes)$/i.test(String(process.env.MT_SHADOW_REGIME_TAG_DISABLED || ''))
      ? null
      : (process.env.MT_SHADOW_REGIME_TAG || 'shadow_pure_v1');

    // 2026-05-08: would_be_rejected_by per-tip — passo 5 framework user.
    // Calcula virtualmente quais gates atuais rejeitariam essa tip se ela
    // fosse pra real. Não aborta — registra reasons como JSON pra audit.
    let wouldBeRejectedBy = null;
    if (_hasWouldBeRejectedByCol) {
      try {
        const { evaluateGatesForShadow } = require('./gate-attribution');
        wouldBeRejectedBy = evaluateGatesForShadow({
          sport,
          league: match.league,
          odd: Number(tip.odd) || null,
          ev_pct: Number(tip.ev) || null,
          p_model: Number(tip.pModel) || null,
          confidence: tip.confidence || null,
        });
      } catch (_) { /* gate-attribution opcional, falha silenciosa */ }
    }

    // match_id_ref: extrai match.id (ESPN/Pinnacle/PandaScore native id). Permite
    // settle determinístico em séries playoff (NBA, ATP back-to-back, esports tier-2).
    // Vazio = fallback team+date proximity (compat rows pré-mig 101).
    const matchIdRef = (match && match.id != null) ? String(match.id).slice(0, 80) : null;

    if (_hasMatchIdRefCol && _hasWouldBeRejectedByCol && _hasRegimeTagCol && _hasIsLiveCol && _hasModelVersionCol) {
      db.prepare(`
        INSERT INTO market_tips_shadow
          (sport, match_key, match_id_ref, team1, team2, league, best_of,
           market, line, side, label, p_model, p_implied, odd, ev_pct, stake_units,
           meta_json, is_live, model_version, regime_tag, would_be_rejected_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sport, matchKey, matchIdRef,
        match.team1 || null, match.team2 || null, match.league || null, bestOf || null,
        tip.market, tip.line ?? null, tip.side ?? null, tip.label || null,
        tip.pModel ?? null, tip.pImplied ?? null, tip.odd, tip.ev, stakeUnits,
        meta ? JSON.stringify(meta) : null, isLiveFlag, modelVersion, regimeTag, wouldBeRejectedBy,
      );
    } else if (_hasWouldBeRejectedByCol && _hasRegimeTagCol && _hasIsLiveCol && _hasModelVersionCol) {
      db.prepare(`
        INSERT INTO market_tips_shadow
          (sport, match_key, team1, team2, league, best_of,
           market, line, side, label, p_model, p_implied, odd, ev_pct, stake_units,
           meta_json, is_live, model_version, regime_tag, would_be_rejected_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sport, matchKey,
        match.team1 || null, match.team2 || null, match.league || null, bestOf || null,
        tip.market, tip.line ?? null, tip.side ?? null, tip.label || null,
        tip.pModel ?? null, tip.pImplied ?? null, tip.odd, tip.ev, stakeUnits,
        meta ? JSON.stringify(meta) : null, isLiveFlag, modelVersion, regimeTag, wouldBeRejectedBy,
      );
    } else if (_hasRegimeTagCol && _hasIsLiveCol && _hasModelVersionCol) {
      db.prepare(`
        INSERT INTO market_tips_shadow
          (sport, match_key, team1, team2, league, best_of,
           market, line, side, label, p_model, p_implied, odd, ev_pct, stake_units,
           meta_json, is_live, model_version, regime_tag)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sport, matchKey,
        match.team1 || null, match.team2 || null, match.league || null, bestOf || null,
        tip.market, tip.line ?? null, tip.side ?? null, tip.label || null,
        tip.pModel ?? null, tip.pImplied ?? null, tip.odd, tip.ev, stakeUnits,
        meta ? JSON.stringify(meta) : null, isLiveFlag, modelVersion, regimeTag,
      );
    } else if (_hasIsLiveCol && _hasModelVersionCol) {
      db.prepare(`
        INSERT INTO market_tips_shadow
          (sport, match_key, team1, team2, league, best_of,
           market, line, side, label, p_model, p_implied, odd, ev_pct, stake_units,
           meta_json, is_live, model_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sport, matchKey,
        match.team1 || null, match.team2 || null, match.league || null, bestOf || null,
        tip.market, tip.line ?? null, tip.side ?? null, tip.label || null,
        tip.pModel ?? null, tip.pImplied ?? null, tip.odd, tip.ev, stakeUnits,
        meta ? JSON.stringify(meta) : null, isLiveFlag, modelVersion,
      );
    } else if (_hasIsLiveCol) {
      db.prepare(`
        INSERT INTO market_tips_shadow
          (sport, match_key, team1, team2, league, best_of,
           market, line, side, label, p_model, p_implied, odd, ev_pct, stake_units,
           meta_json, is_live)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sport, matchKey,
        match.team1 || null, match.team2 || null, match.league || null, bestOf || null,
        tip.market, tip.line ?? null, tip.side ?? null, tip.label || null,
        tip.pModel ?? null, tip.pImplied ?? null, tip.odd, tip.ev, stakeUnits,
        meta ? JSON.stringify(meta) : null, isLiveFlag,
      );
    } else {
      db.prepare(`
        INSERT INTO market_tips_shadow
          (sport, match_key, team1, team2, league, best_of,
           market, line, side, label, p_model, p_implied, odd, ev_pct, stake_units,
           meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sport, matchKey,
        match.team1 || null, match.team2 || null, match.league || null, bestOf || null,
        tip.market, tip.line ?? null, tip.side ?? null, tip.label || null,
        tip.pModel ?? null, tip.pImplied ?? null, tip.odd, tip.ev, stakeUnits,
        meta ? JSON.stringify(meta) : null,
      );
    }
    // 2026-05-17 (mig 113): grava gate_state JSON pra forensics shadow-only.
    // Post-INSERT UPDATE evita re-escrever as 6 variants do INSERT. Best-effort —
    // failure não pode invalidar shadow row registration.
    if (_hasGateStateCol && Array.isArray(tip.gates_evaluated) && tip.gates_evaluated.length > 0) {
      try {
        const { captureGateState } = require('./epoch');
        const gateStateJson = captureGateState({ gates_evaluated: tip.gates_evaluated });
        if (gateStateJson) {
          db.prepare(`UPDATE market_tips_shadow SET gate_state = ? WHERE id = last_insert_rowid()`).run(gateStateJson);
        }
      } catch (_) { /* defensive — gate_state é metadata, não pode quebrar shadow log */ }
    }
    // 2026-05-18 (mig 115): grava match_start_at pra multi-window CLV capture.
    // Source: match.time (ISO string) ou match.startsAt — primeiro non-null.
    // Habilita captureMarketTipsClv priorizar tips com kickoff próximo (T-30/-15/-5min)
    // — closing line mais relevante. Sem isso, capture é random.
    // Best-effort UPDATE — failure não invalida row registration.
    if (_hasMatchStartAtCol) {
      const iso = toIsoTimestamp(match && (match.time || match.startsAt || match.start_time));
      if (iso) {
        db.prepare(`UPDATE market_tips_shadow SET match_start_at = ? WHERE id = last_insert_rowid()`).run(iso);
      }
    }
    // 2026-05-18 (mig 117): grava prob pre-isotonic pra P3 true-holdout eval.
    // Hoje p_model em shadow é POST-isotonic (lib/lol-model:_applyIsotonic etc).
    // model_p_raw capturado caller-side ANTES da apply isotonic — habilita
    // brier-holdout-eval medir overfit do isotonic FIT cycle (não combined model).
    // 2026-05-19 audit P3-redesign: field name normalization. Scanners hoje usam
    // 3 conventions inconsistentes:
    //   - tennis-market-scanner: tip.pModelRaw
    //   - lol-model/ml: mlResult.modelP1Raw (caller pode propagar como tip.modelP1Raw)
    //   - mig 117 doc: tip.modelPRaw (typo original)
    // Aceita TODAS variantes via nullish chain — backward-compatible + plumbing
    // gradual sem quebrar callers.
    if (_hasModelPRawCol) {
      const pRaw = Number(tip.modelPRaw ?? tip.pModelRaw ?? tip.modelP1Raw);
      if (Number.isFinite(pRaw) && pRaw > 0 && pRaw < 1) {
        try {
          db.prepare(`UPDATE market_tips_shadow SET model_p_raw = ? WHERE id = last_insert_rowid()`).run(pRaw);
        } catch (_) { /* defensive — model_p_raw é metadata pre-isotonic */ }
      }
    }
    // auge opened the line: the pickable tip takes over from the study row of the same match.
    if (!isLive && !studyOnly && existingMatch) {
      db.prepare('UPDATE market_tips_shadow SET archived = 1 WHERE id = ?').run(existingMatch.id);
    }
    if (_shadowTipNotifier && !studyOnly) {
      // The row is already recorded: a notification failure must not turn it into a "not logged".
      try { _shadowTipNotifier({ sport, match, tip, stakeUnits, isLive: !!isLiveFlag }); } catch (e) {
        log('WARN', 'MT-SHADOW', `notifier err (${sport}/${tip.market}): ${e.message}`);
      }
    }
    return true;
  } catch (e) {
    log('WARN', 'MT-SHADOW', `log err (${args?.sport}/${args?.tip?.market}): ${e.message}`);
    return false;
  }
}

/**
 * Settle shadow tips pendentes. Cruza com match_results por (team1, team2, data).
 * Só trata market_winner/handicap de sets/maps (requer só winner). Totals, aces, TB ficam
 * como unsettled (requer parsing adicional do final_score).
 *
 * @returns {{ settled: number, skipped: number }}
 */
// 2026-05-06: prepared statement cache pra hot path do settleShadowTips.
// Antes db.prepare(`UPDATE ...`).run(t.id) era chamado em loop por tip,
// pagando custo de parse SQL (~100μs) cada vez. Com cache, parse é uma vez.
let _shadowStmts = null;
function _getShadowStmts(db) {
  if (_shadowStmts && _shadowStmts._db === db) return _shadowStmts;
  _shadowStmts = {
    _db: db,
    voidById: db.prepare(`
      UPDATE market_tips_shadow
      SET result = 'void', settled_at = datetime('now'), profit_units = 0,
        meta_json = json_set(COALESCE(meta_json, '{}'), '$.void_reason', ?)
      WHERE id = ? AND result IS NULL
    `),
    settleById: db.prepare(`
      UPDATE market_tips_shadow
      SET result = ?, settled_at = datetime('now'), profit_units = ?
      WHERE id = ? AND result IS NULL
    `),
  };
  return _shadowStmts;
}

function settleShadowTips(db, opts = {}) {
  const _t0 = Date.now();
  let settled = 0, skipped = 0;
  // 2026-05-26 (audit log "shadow_mt 0/100" closure): breakdown counters pra
  // distinguir motivos de skip. Útil pra diagnostic — antes só total skipped
  // misturava 3 razões distintas:
  //   • skippedCooldown: tip em cooldown 30min (guard activated recently)
  //   • skippedNoCandidate: match_results não disponível AND não zombie ainda
  //   • skippedUnhandled: market sem settle handler (totalAces/correctScore/etc)
  // Restante (skipped - sum dos 3) são score-parse failures em paths profundos.
  let skippedCooldown = 0, skippedNoCandidate = 0, skippedUnhandled = 0;
  const _stmts = _getShadowStmts(db);
  // 2026-05-02: opts.force=true bypassa o cooldown 30min in-memory pra
  // tips "evento anterior do par". Útil em /admin/settle-market-tips-shadow
  // pós-deploy ou quando match_results foi sync'd recente.
  const _bypassCooldown = !!opts.force;

  // Cleanup batch atômica via db.transaction — reduz fsync overhead (4
  // UPDATEs separados → 1 commit) e impede que múltiplas chamadas
  // concorrentes (settle cron + admin trigger) executem cleanup em sequência
  // entrelaçada. better-sqlite3 transaction serializa writes locais; +
  // busy_timeout WAL gerencia race entre processos. Fail-soft: erro
  // dentro da transaction faz rollback dos 4, mas log é capturado.
  try {
    const cleanupTx = db.transaction(() => {
      // Cleanup #1: markets sem settlement handler — viram void após 3d.
      // 2026-05-01: 14d→3d. Tips destes mercados nunca settlam (sem data ingerida)
      // e ficam logando MT-SHADOW-MATCH todo ciclo (1500+ logs em 7d) porque match
      // é encontrado mas routing cai em else skip. Void mais cedo limpa backlog.
      // mapWinner permanece em handler dedicado (sweep settle), removido daqui.
      const v1 = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND (market IN ('totalAces', 'totalKills', 'duration', 'firstBlood', 'totalDoubleFaults')
            OR (market IN ('correctScore', 'doubleChance', 'btts') AND sport != 'football'))
          AND created_at <= datetime('now', '-3 days')
      `).run();
      if (v1.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v1.changes} ghost rows (unhandled markets >3d)`);

      // Cleanup #1c: mapWinner não-sweep — handler resolve sweeps via final_score
      // mas non-sweeps precisam per-map data (não disponível). Void após 7d.
      const v1c = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND market = 'mapWinner'
          AND created_at <= datetime('now', '-7 days')
      `).run();
      if (v1c.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v1c.changes} mapWinner rows (non-sweep precisa per-map data >7d)`);

      // Cleanup #1b: total_kills_mapN — scanner LoL kills (bot.js:6194) salva como
      // 'total_kills_map1/2/3' (snake_case + suffix). Existe handler dedicado em
      // /admin/settle-mt-shadow-kills (server.js) que cruza com oracleselixir_games
      // (lag 24-48h, às vezes até 5-6d em ligas tier-2). 2026-05-05: 3d → 7d +
      // NOT EXISTS OE guard. Diag identificou ~24/65 settles legítimos voidados
      // prematuramente (Prime League, LCS, LEC) porque OE ainda não tinha o jogo
      // quando 3d expirou. Só voida se OE realmente não tem games dos teams.
      const v1b = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND market LIKE 'total_kills_%'
          AND created_at <= datetime('now', '-7 days')
          AND NOT EXISTS (
            SELECT 1 FROM oracleselixir_games og
            WHERE og.date >= date(market_tips_shadow.created_at, '-1 day')
              AND og.date <= date(market_tips_shadow.created_at, '+10 days')
              AND instr(lower(replace(replace(replace(og.teamname,' ',''),'-',''),'.','')),
                        lower(replace(replace(replace(market_tips_shadow.team1,' ',''),'-',''),'.',''))) > 0
          )
      `).run();
      if (v1b.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v1b.changes} total_kills_mapN rows (>7d sem OE matching)`);

      // Cleanup #1d: per-map rounds markets (handicap_rounds_mapN + total_rounds_mapN) whose
      // per-map round data never arrived in match_results.result_meta_json.
      const v1d = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND (market LIKE 'handicap_rounds_map%' OR market LIKE 'total_rounds_map%')
          -- CS waits for the weekly HLTV collection (settle voids at 10d); 11d is the backstop.
          AND created_at <= datetime('now', CASE WHEN sport IN ('cs', 'cs2') THEN '-11 days' ELSE '-7 days' END)
      `).run();
      if (v1d.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v1d.changes} per-map rounds rows (>7d, per-map round data ainda não ingerida)`);

      // Cleanup #1e: per-quarter basket markets (handicap_q1..4 + total_q1..4).
      // Settled from result_meta_json.periods (/sync-basket-espn linescores);
      // safety net for games whose quarters never arrived: void after 7d.
      const v1e = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND (market LIKE 'handicap_q%' OR market LIKE 'total_q%')
          AND sport = 'basket'
          AND created_at <= datetime('now', '-7 days')
      `).run();
      if (v1e.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v1e.changes} per-quarter basket rows (>7d, sem quarter score)`);

      // Cleanup #1f: football 1H markets (1h_ml, 1h_totals, 1h_btts).
      // Settled from result_meta_json.periods (halves fetched by /sync-football-espn);
      // safety net for games whose halves never arrived: void after 7d.
      const v1f = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND (market = '1h_ml' OR market = '1h_totals' OR market = '1h_btts')
          AND sport = 'football'
          AND created_at <= datetime('now', '-7 days')
      `).run();
      if (v1f.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v1f.changes} football 1H rows (>7d, sem 1H score)`);

      // Cleanup #2: handicap/total esports onde match_result foi achado MAS
      // final_score está vazio. Sync (gol.gg/OE/HLTV/OpenDota) populou winner sem
      // score → impossível liquidar, pendência eterna. Void após 7d (mais agressivo
      // que #1 porque sample já provou que sync não vai re-popular).
      const v2 = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND market IN ('handicap', 'total')
          AND sport IN ('lol', 'dota2', 'cs', 'cs2', 'valorant')
          AND created_at <= datetime('now', '-7 days')
          AND EXISTS (
            SELECT 1 FROM match_results mr
            -- 2026-05-18: aceita mr.game = sport OU alias cs↔cs2 (match_results vem
            -- como cs OU cs2 dependendo de fonte, vide gameMap em L924).
            WHERE (mr.game = market_tips_shadow.sport
                OR (mr.game = 'cs2' AND market_tips_shadow.sport = 'cs')
                OR (mr.game = 'cs' AND market_tips_shadow.sport = 'cs2'))
              AND ((lower(mr.team1) = lower(market_tips_shadow.team1) AND lower(mr.team2) = lower(market_tips_shadow.team2))
                OR (lower(mr.team1) = lower(market_tips_shadow.team2) AND lower(mr.team2) = lower(market_tips_shadow.team1)))
              AND mr.winner IS NOT NULL AND mr.winner != ''
              AND (mr.final_score IS NULL OR mr.final_score = '')
              AND mr.resolved_at >= datetime(market_tips_shadow.created_at, '-24 hours')
              AND mr.resolved_at <= datetime(market_tips_shadow.created_at, '+7 days')
          )
      `).run();
      if (v2.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v2.changes} esports rows (match found but final_score empty >7d — sync gap)`);

      // Cleanup #3: handled markets sem match_result correspondente após 14d.
      // Sync já teve chance — se não puxou em 14d, não vai puxar mais. Void pra
      // limpar backlog e não contaminar shadow stats com pending eterno.
      //
      // BUG FIX 2026-05-09: sports com settle handler robusto EXCLUÍDOS do cleanup #3.
      // SQL usa strict eq (`lower(team1)=lower(team1)`) sem fallback fuzzy. Quando
      // fontes têm name variation entre si:
      //   - Tennis: Sackmann "Lajal M" vs Pinnacle "Mark Lajal"
      //   - Esports: Pinnacle "NONGSHIM RED FORCE" vs PandaScore "Nongshim RedForce"
      //   - Football: Pinnacle "Córdoba" vs Sofascore "CF Córdoba"
      // strict eq fail → NOT EXISTS=true → cleanup voida tip ANTES do settle path
      // (que tem fallback _lastName/fuzzy LIKE) ter chance.
      //
      // Evidência /admin/mt-shadow-audit days=30:
      //   tennis    122/500 (24.4%)  ← antes do fix
      //   lol        36/218 (16.5%)  ← Bo3 0-2 total/under voidado deveria ser win
      //   football    3/125 (2.4%)
      //   cs2/dota2   1/each (1-2%)
      //
      // Tips órfãs reais já são cobertas pelo zombie void no settle path
      // (ZOMBIE_THRESHOLDS_H: tennis=36h, esports=12h, football=24h) que tem
      // fallback fuzzy embedded. Cleanup #3 era duplicação prejudicial.
      const v3 = db.prepare(`
        UPDATE market_tips_shadow
        SET result = 'void', settled_at = datetime('now'), profit_units = 0
        WHERE result IS NULL
          AND sport NOT IN ('tennis', 'lol', 'cs', 'cs2', 'dota', 'dota2', 'valorant', 'football')
          AND market IN ('matchWinner', 'handicap', 'total', 'handicapSets', 'handicapGames', 'totalGames', 'tiebreakMatch', 'draw', 'totals')
          AND created_at <= datetime('now', '-14 days')
          AND NOT EXISTS (
            SELECT 1 FROM match_results mr
            WHERE mr.game = market_tips_shadow.sport
              AND ((lower(mr.team1) = lower(market_tips_shadow.team1) AND lower(mr.team2) = lower(market_tips_shadow.team2))
                OR (lower(mr.team1) = lower(market_tips_shadow.team2) AND lower(mr.team2) = lower(market_tips_shadow.team1)))
              AND mr.winner IS NOT NULL AND mr.winner != ''
              AND mr.resolved_at >= datetime(market_tips_shadow.created_at, '-24 hours')
              AND mr.resolved_at <= datetime(market_tips_shadow.created_at, '+10 days')
          )
      `).run();
      if (v3.changes > 0) log('INFO', 'MT-SHADOW', `voided ${v3.changes} rows (basket/mma/darts/etc without settle handler, >14d)`);
    });
    cleanupTx();
  } catch (e) {
    log('WARN', 'MT-SHADOW', `cleanup transaction rollback: ${e.message}`);
  }

  // BUG FIX 2026-04-23: LIMIT 200 era engolido pelas 778+ tips com final_score=''
  // (sync gap legacy) → settled:0/skipped:200, tips resolvíveis recentes nunca
  // chegavam. Bump pra 1000 elimina starvation. Subquery exclui tips conhecidamente
  // irrecuperáveis (final_score IS NULL/'' OR sem match_result válido) pra que o
  // cron foque nas que têm chance real de liquidar.
  // SELECT * (not an explicit list): the settle loop reads match_id_ref (mig 101),
  // best_of and match_start_at (mig 115); an explicit list silently dropped them
  // and turned the deterministic-id and Bo-mismatch branches into dead code.
  const pending = db.prepare(`
    SELECT *
    FROM market_tips_shadow
    WHERE result IS NULL
      AND COALESCE(archived, 0) = 0
      AND created_at >= datetime('now', '-30 days')
      AND created_at <= datetime('now', '-2 hours')
    ORDER BY created_at ASC
    LIMIT 1000
  `).all();

  // Threshold inline pra zombie void (tip pending sem chance real de settle).
  // Mesmos defaults do auto-void cron diário (bot.js runAutoVoidStuck).
  // 2026-05-11 fix void rate 64% football: subido football 24h→192h (8d) +
  // window settle +72h→+10d. Tips MT football são emitidas até 7d antes do
  // match (Premier/La Liga schedules Seg/Ter pra Fri/Sat/Sun). Threshold 24h
  // voidava 64% das tips antes do match acontecer. Override via env.
  // 2026-05-18: 'cs' alias adicionado. Convenção projeto (memory project_cs_cs2_convention):
  // tips/shadow rows usam sport='cs' (bucket), match_results/models usam 'cs2' (game id).
  // ZOMBIE_THRESHOLDS_H tinha só 'cs2' → tips CS shadow nunca zombie-voidavam → 11 tips
  // MT CS pending visíveis em dashboard tip-list (audit 2026-05-18 screenshot user).
  // Esports 36h like the real-tip VOID_STUCK_H_* (12h voided rescheduled games that were
  // played the next day, e.g. Prestige v NAVI Junior 12-13 → 12-14).
  const _csZombieH = parseInt(process.env.MT_SHADOW_ZOMBIE_H_CS2 || '36', 10);
  const ZOMBIE_THRESHOLDS_H = {
    hockey_svs: 30, hockey_reg_svs: 30, handball_svs: 30, volleyball_svs: 30, basket_svs: 6,
    lol: parseInt(process.env.MT_SHADOW_ZOMBIE_H_LOL || '36', 10),
    cs: _csZombieH,
    cs2: _csZombieH,
    valorant: parseInt(process.env.MT_SHADOW_ZOMBIE_H_VALORANT || '36', 10),
    dota2: parseInt(process.env.MT_SHADOW_ZOMBIE_H_DOTA2 || '36', 10),
    tennis: parseInt(process.env.MT_SHADOW_ZOMBIE_H_TENNIS || '36', 10),
    football: parseInt(process.env.MT_SHADOW_ZOMBIE_H_FOOTBALL || '192', 10),
    football_women: 192,
  };
  const _now = Date.now();
  // Zombie = the game provably happened long enough ago that a missing result
  // will not arrive. Anchored on match_start_at (mig 115) when present; rows
  // without it (pre-mig) fall back to created_at, whose thresholds already absorb
  // the emission lead time (football 192h covers tips up to 7d ahead).
  // opts.force does NOT make a tip zombie: it used to, and the 4h
  // shadow_settle_force cron then voided every >2h-old tip whose game had not
  // been played yet and settled others against the pair's PREVIOUS game.
  const _isZombie = (t) => {
    const h = ZOMBIE_THRESHOLDS_H[t.sport];
    if (!h) return false;
    const startMs = _parseDbTs(t.match_start_at);
    const anchorMs = Number.isFinite(startMs) ? startMs : _parseDbTs(t.created_at);
    if (!Number.isFinite(anchorMs)) return false;
    return (_now - anchorMs) / 3600000 >= h;
  };
  const _zombieVoid = (t, reason) => {
    try {
      _stmts.voidById.run(reason, t.id);
      log('INFO', 'MT-SHADOW', `tip#${t.id} ${t.team1} vs ${t.team2}: void (zombie ${reason}, age >${ZOMBIE_THRESHOLDS_H[t.sport]}h)`);
      settled++;
      return true;
    } catch (_) { skipped++; return false; }
  };

  // 2026-05-02: skip-cache para tips que repetidamente caem em "all candidates
  // resolved before tip created_at" — sem isso, cada cycle re-querya 10+ tips
  // tennis e loga a mesma DEBUG line. Cooldown 30min: bem abaixo do threshold
  // zombie (36h tennis) e re-tenta caso novo match_result apareça via sync.
  global._mtStuckSkip = global._mtStuckSkip || new Map();
  const _stuckSkipMs = 30 * 60 * 1000;
  // 2026-05-03 FIX: sweep TTL no início de cada cycle. Antes entries vazavam
  // pra tips que liquidaram via outro path (force-settle) ou que ficaram stuck
  // por dias — Map crescia 1 entry por tip pendente sem cleanup proativo.
  for (const [k, ts] of global._mtStuckSkip.entries()) {
    if (ts < _now) global._mtStuckSkip.delete(k);
  }

  for (const row of pending) {
    // football_svs settles as football, basket_svs as basket; the row keeps its own sport for the log and the propagator
    // below. The svs rows keep the home line on both sides, the basketball settle reads the picked side's.
    const t = row.sport === 'football_svs' ? { ...row, sport: 'football' }
      : row.sport === 'basket_svs' ? { ...row, sport: 'basket',
        line: row.market === 'handicap' && row.side === 'away' ? 0 - row.line : row.line } : row;
    try {
      // Hockey, handball and volleyball settle in lib/apisports-results; what it did not find by then never comes.
      // Basketball but the NBA and most football_svs leagues have no source; by name, a U23 game could get the senior
      // score.
      const scoredApart = /^(hockey|handball|volleyball)/.test(row.sport);
      if (scoredApart || (row.sport === 'basket_svs' && t.league !== 'NBA')
        || (row.sport === 'football_svs' && !require('./espn-soccer').hasResultSource(t.league))) {
        if (_now - _parseDbTs(t.match_start_at) > (scoredApart ? 30 : 6) * 3600e3) _zombieVoid(t, 'no_result_source');
        else skipped++;
        continue;
      }
      const _stuckUntil = global._mtStuckSkip.get(t.id);
      if (_stuckUntil && _stuckUntil > _now && !_bypassCooldown) {
        // Cooldown ativo — skip silencioso. Reprocessa quando expirar OU quando
        // outro caller (ex: forceSettle) limpar a entrada.
        skipped++; skippedCooldown++;
        continue;
      }
      if (_bypassCooldown && _stuckUntil) {
        // Bypass: limpa entrada também pra próximo cycle re-avaliar a partir do zero.
        global._mtStuckSkip.delete(t.id);
      }
      // Busca match_results por (team1, team2) na janela do created_at.
      // Tennis usa janela ampla (±10 dias) porque Sackmann armazena tourney_date
      // (início da semana do torneio), não match date — matches Sex/Sáb ficam 3-5
      // dias após tourney_date. Esports usam ±48h.
      // 2026-04-28: CS2 match_results.game vem como 'cs' (PandaScore upsert) OU
      // 'cs2' (HLTV sync) — settle CS2 só achava HLTV rows, ignorando PS. Agora
      // aceita ambos via array. Demais sports usam single value.
      // 2026-05-18 CRITICAL BUG FIX: bot.js logShadowTip passa sport='cs' (vide
      // bot.js:21592 + 21748). gameMap antes só tinha chave 'cs2' →
      // games=undefined → skipped++ ANTES do match_results lookup. ROOT CAUSE
      // dos 11 CS MT tips stuck pending (screenshot user 2026-05-18). Adicionado
      // alias 'cs' → ['cs','cs2']. 'dota' legacy idem dota2.
      const gameMap = {
        lol: ['lol'],
        dota: ['dota2'], dota2: ['dota2'],
        cs: ['cs','cs2'], cs2: ['cs','cs2'],
        valorant: ['valorant'],
        tennis: ['tennis'],
        football: ['football'],
        football_women: ['football_women'],
        basket: ['basket'],
      };
      const games = gameMap[t.sport];
      if (!games) { skipped++; continue; }
      const gamePlaceholders = games.map(() => '?').join(',');
      const n1 = _norm(t.team1), n2 = _norm(t.team2);

      // 2026-05-12 (mig 101): se shadow row tem match_id_ref, lookup direto
      // em match_results — deterministic, sem ambiguidade de série playoff.
      // Fallback ao team+date proximity quando match_id_ref ausente (rows
      // antigas pré-mig) OU lookup direto não retorna candidate (mr ainda
      // não sincronizado, ou id diferente entre scanner e match_results).
      let candidates = [];
      let fromExactId = false;
      // ESPN basket ids are per-game (best-of-7 series): a missed id lookup means the
      // game is not final yet, so the name+window fallback must not run (it would pick
      // the previous game of the series). Mirrors _isAuthoritativeEspnId in /basket-result.
      const _refId = t.match_id_ref ? String(t.match_id_ref) : '';
      const _authBasketId = t.sport === 'basket' && /^(basket_espn_|espn_basket_)/.test(_refId);
      if (_refId) {
        const ids = [_refId];
        if (_authBasketId) {
          ids.push(_refId.startsWith('basket_espn_')
            ? _refId.replace(/^basket_espn_/, 'espn_basket_')
            : _refId.replace(/^espn_basket_/, 'basket_espn_'));
        }
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game IN (${gamePlaceholders})
            AND match_id IN (${ids.map(() => '?').join(',')})
            AND winner IS NOT NULL AND winner != ''
          LIMIT 1
        `).all(...games, ...ids);
        fromExactId = candidates.length > 0;
      }
      if (!candidates.length && _authBasketId) {
        if (_isZombie(t)) { _zombieVoid(t, 'espn_id_not_final'); continue; }
        skipped++; skippedNoCandidate++; continue;
      }
      // Janela temporal por sport. Esports ampliada pra -24h/+5d porque scanner
      // de mercado loga tips pré-jogo e match pode ocorrer vários dias depois
      // (torneios corridos, tiers 2-3 com agendamento irregular).
      // 2026-05-03 FIX: esports antes era +7d — em torneios back-to-back tier-2
      // (mesmo par jogando 2 séries em 1 semana), risco de pegar match wrong.
      // Reduzido pra +5d (cobre Sex→Qua) + league filter prefer (já existente).
      // Override via env MT_SETTLE_WINDOW_AFTER_<sport>.
      // basket: NBA agenda diária densa (jogos toda noite). Janela apertada
      // -24h/+72h evita match cruzado em série back-to-back contra adversário diferente.
      const windowBefore = t.sport === 'tennis' ? '-10 days'
                         : t.sport === 'football' ? '-48 hours'
                         : t.sport === 'basket' ? '-24 hours'
                         : '-24 hours';
      // 2026-05-11 fix: football +72h→+10d default (matches agendados até 7d antes).
      // Sem isso, match_results busca não cobre janela real entre tip emit e
      // resolve_at → 64% void rate observado. Override via env.
      const windowAfter = t.sport === 'tennis' ? (process.env.MT_SETTLE_WINDOW_AFTER_TENNIS || '+10 days')
                        : t.sport === 'football' ? (process.env.MT_SETTLE_WINDOW_AFTER_FOOTBALL || '+10 days')
                        : t.sport === 'basket' ? (process.env.MT_SETTLE_WINDOW_AFTER_BASKET || '+72 hours')
                        : (process.env[`MT_SETTLE_WINDOW_AFTER_${(t.sport || '').toUpperCase()}`] || '+5 days');
      // Retorna múltiplas candidates pra pegar a row com score parseável.
      // Rationale: temos rows OpenDota (kills-based) + PandaScore (map-based) pro
      // mesmo match; preferimos a que tem final_score válido pra handicap/total.
      // 2026-05-12 (mig 101): só roda este path quando match_id_ref lookup acima
      // não retornou candidate determinístico — preserva compat row pré-mig.
      if (!candidates.length && t.sport === 'football_women') {
        // lib/football-women stores the ESPN names (trimmed), so the pair must be identical: the men's alias search takes
        // Paris FC for Paris Saint-Germain, and SQLite lower() leaves accented capitals alone.
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game = 'football_women'
            AND ((trim(team1) = ? AND trim(team2) = ?) OR (trim(team1) = ? AND trim(team2) = ?))
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY resolved_at ASC
        `).all(t.team1, t.team2, t.team2, t.team1, t.created_at, windowBefore, t.created_at, windowAfter);
      } else if (!candidates.length) {
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game IN (${gamePlaceholders})
            AND ((lower(team1) = ? AND lower(team2) = ?) OR (lower(team1) = ? AND lower(team2) = ?))
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
          LIMIT 10
        `).all(...games, n1, n2, n2, n1, t.created_at, windowBefore, t.created_at, windowAfter, t.created_at);
      }

      // Fallback fuzzy LIKE pra football: nomes Pinnacle ("Córdoba") ≠ Sofascore
      // ("CF Córdoba"). Sem este fallback settle silenciosamente falha em 100%.
      if (!candidates.length && t.sport === 'football') {
        const l1 = `%${n1}%`, l2 = `%${n2}%`;
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game IN (${gamePlaceholders})
            AND ((lower(team1) LIKE ? AND lower(team2) LIKE ?) OR (lower(team1) LIKE ? AND lower(team2) LIKE ?))
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
          LIMIT 10
        `).all(...games, l1, l2, l2, l1, t.created_at, windowBefore, t.created_at, windowAfter, t.created_at)
          // A LIKE hit is only a candidate: "%benfica%" also finds "Benfica B vs Porto B".
          .filter(c => require('./football-poisson-trained').pairOrientation(t.team1, t.team2, c.team1, c.team2) != null);
      }
      // Football alias row-find ("Wolves" vs "Wolverhampton Wanderers": no LIKE hit).
      if (!candidates.length && t.sport === 'football') {
        const { pairOrientation } = require('./football-poisson-trained');
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game IN (${gamePlaceholders})
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
        `).all(...games, t.created_at, windowBefore, t.created_at, windowAfter, t.created_at)
          .filter(c => pairOrientation(t.team1, t.team2, c.team1, c.team2) != null)
          .slice(0, 10);
      }

      // Basket names differ by feed ("Los Angeles Clippers" vs ESPN "LA Clippers"): same matcher as the ML settle.
      if (!candidates.length && t.sport === 'basket') {
        const { isSamePair } = require('./settle-pick');
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game = 'basket'
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
        `).all(t.created_at, windowBefore, t.created_at, windowAfter, t.match_start_at || t.created_at)
          .filter(c => isSamePair('basket', t.team1, t.team2, c.team1, c.team2));
      }

      // Fallback last-name pra tennis: Pinnacle ("N. Basilashvili") ≠
      // Sackmann/ESPN ("Nikoloz Basilashvili"). Match pelo sobrenome do tip_team
      // garante cobertura. Ordena por proximidade temporal pra desambiguar quando
      // dois jogadores diferentes compartilham sobrenome.
      if (!candidates.length && t.sport === 'tennis') {
        const ln1 = _lastName(t.team1), ln2 = _lastName(t.team2);
        if (ln1 && ln2 && ln1.length >= 3 && ln2.length >= 3) {
          const l1 = `%${ln1}%`, l2 = `%${ln2}%`;
          candidates = db.prepare(`
            SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
            FROM match_results
            WHERE game IN (${gamePlaceholders})
              AND ((lower(team1) LIKE ? AND lower(team2) LIKE ?) OR (lower(team1) LIKE ? AND lower(team2) LIKE ?))
              AND resolved_at >= datetime(?, ?)
              AND resolved_at <= datetime(?, ?)
              AND winner IS NOT NULL AND winner != ''
            ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
            LIMIT 10
          `).all(...games, l1, l2, l2, l1, t.created_at, windowBefore, t.created_at, windowAfter, t.created_at);
          // 2026-04-28: filtro extra com inicial do firstName quando ambos têm.
          // Cerundolo F. vs Cerundolo J.M. — last-name colidia, agora exigem
          // inicial de prenome (quando disponível) match também.
          const fi1 = _firstInitial(t.team1), fi2 = _firstInitial(t.team2);
          if (candidates.length > 1 && fi1 && fi2) {
            const _matchInitial = (cTeam, tTeam, cInit, tInit) => {
              const cFi = _firstInitial(cTeam);
              return !cFi || cFi === tInit; // se candidate sem inicial, aceita
            };
            const filtered = candidates.filter(c => {
              const okA = _matchInitial(c.team1, t.team1, '', fi1) && _matchInitial(c.team2, t.team2, '', fi2);
              const okB = _matchInitial(c.team1, t.team2, '', fi2) && _matchInitial(c.team2, t.team1, '', fi1);
              return okA || okB;
            });
            if (filtered.length) candidates = filtered;
          }
        }
      }

      // Fallback final: esports também usa fuzzy LIKE (pode ter sufixos "Gaming",
      // "Esports", "Academy" diferindo entre Pinnacle e gol.gg/PandaScore).
      // 2026-05-18: 'cs' + 'dota' aliases — bot.js shadow rows usam sport='cs'.
      if (!candidates.length && ESPORTS_SPORTS.includes(t.sport)) {
        const l1 = `%${n1}%`, l2 = `%${n2}%`;
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game IN (${gamePlaceholders})
            AND ((lower(team1) LIKE ? AND lower(team2) LIKE ?) OR (lower(team1) LIKE ? AND lower(team2) LIKE ?))
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
          LIMIT 10
        `).all(...games, l1, l2, l2, l1, t.created_at, windowBefore, t.created_at, windowAfter, t.created_at)
          // "%t1%" also finds "T1 Academy vs KT Rolster Challengers" (LoL #4607 class).
          .filter(c => _esportsPairOrientation(t.sport, t.team1, t.team2, c.team1, c.team2) != null);
      }
      // Esports alias row-find ("V Team" vs "V", "NAVI" vs "Natus Vincere": no LIKE hit).
      if (!candidates.length && ESPORTS_SPORTS.includes(t.sport)) {
        candidates = db.prepare(`
          SELECT winner, final_score, resolved_at, match_id, team1, team2, league, result_meta_json
          FROM match_results
          WHERE game IN (${gamePlaceholders})
            AND resolved_at >= datetime(?, ?)
            AND resolved_at <= datetime(?, ?)
            AND winner IS NOT NULL AND winner != ''
          ORDER BY ABS(julianday(resolved_at) - julianday(?)) ASC
        `).all(...games, t.created_at, windowBefore, t.created_at, windowAfter, t.created_at)
          .filter(c => _esportsPairOrientation(t.sport, t.team1, t.team2, c.team1, c.team2) != null)
          .slice(0, 10);
      }

      if (!candidates.length) {
        if (_isZombie(t)) { _zombieVoid(t, 'no_match_results'); continue; }
        skipped++; skippedNoCandidate++; continue;
      }

      // Forward-only guard: never settle against a game of the pair that ended
      // before this tip's game (back-to-back tennis rounds, esports rematches,
      // basket series). Earlier versions let zombie / "pre-zombie" tips through
      // against the previous game; that path is gone — no forward candidate means
      // pending (or void once zombie). Anchor = match_start_at - 6h when known
      // (ESPN football/basket stamp resolved_at with the kickoff, and live tips are
      // created after it), else created_at minus clock-drift buffer (tennis 5min,
      // others 30min). An exact match_id hit is the game itself and skips this.
      if (!fromExactId) {
        const createdMs = _parseDbTs(t.created_at);
        const startMs = _parseDbTs(t.match_start_at);
        const driftMs = (t.sport === 'tennis' ? 5 : 30) * 60 * 1000;
        const minMs = Number.isFinite(startMs) ? startMs - 6 * 3600 * 1000 : createdMs - driftMs;
        const forward = candidates.filter(c => {
          const cMs = _parseDbTs(c.resolved_at);
          return Number.isFinite(cMs) && cMs >= minMs;
        });
        if (!forward.length) {
          if (_isZombie(t)) { _zombieVoid(t, 'all_resolved_before_tip'); continue; }
          global._mtStuckSkip.set(t.id, _now + _stuckSkipMs);
          log('DEBUG', 'MT-SHADOW',
            `${t.sport} ${t.team1} vs ${t.team2}: all candidates resolved before the tip's game — skip (cooldown 30min)`);
          skipped++; skippedCooldown++;
          continue;
        }
        candidates = forward;
      }

      // Tiebreak por league: mesmos 2 jogadores podem se enfrentar em torneios
      // consecutivos (Djokovic/Alcaraz Madrid→Rome). Quando múltiplos candidates,
      // prefere o que tem league overlap com a tip — evita settlement no torneio errado.
      // BUG FIX 2026-04-26 (Cerundolo×Darderi R3 Madrid liquidado com Estoril W16):
      // mesmo com 1 candidate, se tip tem league explícita E nenhum candidate dá
      // overlap → skip. Senão Sackmann tourney_date semana anterior (mesmo par
      // jogou outra final) liquida tip futura.
      // 2026-05-03 FIX: estender strict-league-overlap pra esports tier-2 (lol/dota2/
      // cs2/valorant) com tournaments back-to-back. Antes só tennis exigia. Agora
      // todos sports com league explícita preferem overlap, mas só tennis FAZ skip
      // (esports continua aceitando candidates sem overlap pra não regredir).
      const tipLeagueN = _normLeague(t.league || '');
      let filtered = candidates;
      if (tipLeagueN) {
        const leagueMatches = candidates.filter(c => _leagueOverlap(tipLeagueN, _normLeague(c.league || '')));
        if (leagueMatches.length) {
          filtered = leagueMatches;
        } else if (t.sport === 'tennis') {
          // Tennis-only strict: tip tem league explícita + ZERO candidates com overlap
          // → normalmente skip. Bug histórico (Cerundolo×Darderi Madrid R3 liquidada
          // antes do match com Estoril W16 sem league) — só skipava quando every()
          // candidate tinha league populada.
          //
          // FORCE-SETTLE 2026-04-28: quando tip está zombie (≥36h) E há candidato
          // com score parseável pro mesmo par, aceita SEM exigir league overlap.
          // Sackmann frequentemente normaliza tourney name diferente do scanner
          // (ex: "ATP Madrid" vs "ATP Mutua Madrid Open"). Após threshold, melhor
          // settle com data disponível do que void / pending eterno.
          if (_isZombie(t) && candidates.some(c => parseTennisScore(c.final_score) != null)) {
            log('INFO', 'MT-SHADOW', `tip#${t.id} ${t.team1} vs ${t.team2}: zombie force-settle (sem league overlap, age >${ZOMBIE_THRESHOLDS_H[t.sport]}h)`);
            filtered = candidates; // bypass league overlap, mantém todos candidatos
          } else {
            skipped++;
            continue;
          }
        }
      }

      // Pra markets que dependem de score parseável, prefere row com score válido.
      // Esports handicap/total: needs _parseEsportsMapScore != null.
      // Tennis handicapSets/totalGames/tiebreakMatch: needs parseTennisScore != null.
      // BUG FIX 2026-04-23: se filtered (post-league) não tem parseable mas full
      // candidates set tem, usa o parseable mesmo sem league match. League filter
      // descartava o único candidate com score (ex: Bilibili vs Invictus — match
      // achado em LPL com Bo3 1-2 mas filter pegou Esports World Cup com '').
      const needsMapScore = (t.market === 'handicap' || t.market === 'handicapSets' || t.market === 'total')
        && t.sport !== 'tennis' && t.sport !== 'basket' && t.sport !== 'football';
      const needsTennisScore = t.sport === 'tennis' &&
        (t.market === 'handicapSets' || t.market === 'handicapGames' || t.market === 'totalGames' || t.market === 'tiebreakMatch' || t.market === 'handicap');
      const periodN = periodMarketNumber(t.sport, t.market);
      let mr = filtered[0];
      if (periodN != null) {
        const withPeriod = filtered.find(c => periodScore(c, periodN, true) != null);
        if (withPeriod) mr = withPeriod;
      } else if (needsMapScore) {
        const parseable = filtered.find(c => _parseEsportsMapScore(c.final_score) != null);
        if (parseable) mr = parseable;
        else {
          const fallback = candidates.find(c => _parseEsportsMapScore(c.final_score) != null);
          if (fallback) mr = fallback;
        }
      } else if (needsTennisScore) {
        const parseable = filtered.find(c => parseTennisScore(c.final_score) != null);
        if (parseable) mr = parseable;
        else {
          const fallback = candidates.find(c => parseTennisScore(c.final_score) != null);
          if (fallback) mr = fallback;
        }
      }

      // Tennis not completed (RET/W.O. token or structurally incomplete score):
      // void every market, ML included (see tennisMatchNotCompleted). Goes through
      // the common settle tail so promoted real tips are propagated too.
      const tennisVoid = t.sport === 'tennis' && tennisMatchNotCompleted(mr.final_score);

      // 2026-05-01: skip silently markets sem handler antes de logar MATCH.
      // Antes: tip#1152 dota2 totalKills/duration logava MT-SHADOW-MATCH em todo
      // ciclo (3× em 2min) porque settle handler caía em else genérico → skipped.
      // Cleanup #1 voida em 14d (ou v1b 3d pra total_kills_*); até lá, skip mudo.
      // correctScore/doubleChance/btts left this set: football handlers exist below
      // and were unreachable (skipped here, voided by cleanup #1 after 3d).
      const _UNHANDLED_MARKETS_FOR_LOG = new Set([
        'totalKills', 'duration', 'totalAces', 'firstBlood', 'totalDoubleFaults',
      ]);
      const _isFootballSideMarket = t.sport === 'football'
        && ['correctScore', 'doubleChance', 'btts'].includes(t.market);
      const _isPerMapKills = /^total_kills_(map\d+|\d+)$/i.test(String(t.market || ''));
      // Basket quarters / football 1H settle from result_meta_json.periods (ESPN
      // sync). Until the row has that period the tip stays pending; cleanups
      // #1e/#1f void it after 7d.
      const _isPeriodMarket = /^((handicap|total)_q[1-4]|1h_(ml|totals|btts))$/i.test(String(t.market || ''));
      const _periodMissing = _isPeriodMarket && (periodN == null || periodScore(mr, periodN, true) == null);
      const _nonFootballSideMarket = !_isFootballSideMarket
        && ['correctScore', 'doubleChance', 'btts'].includes(t.market);
      if (!tennisVoid && (_UNHANDLED_MARKETS_FOR_LOG.has(t.market) || _nonFootballSideMarket || _isPerMapKills || _periodMissing)) {
        // 2026-05-13: stuckSkip cooldown 30min evita re-process + spam de log
        // "pre-zombie force-settle" em tip de market unhandled (settla=skipa).
        // Cleanup #1 voida em 3d normalmente; cooldown mata o ruído até lá.
        global._mtStuckSkip.set(t.id, _now + _stuckSkipMs);
        skipped++; skippedUnhandled++; continue;
      }

      // Log diagnóstico: qual match_results row vai liquidar essa tip. Ajuda
      // detectar match-mismatch (R1 vs R3, doubles vs singles, etc).
      log('INFO', 'MT-SHADOW-MATCH',
        `${t.sport} tip#${t.id} ${t.team1} vs ${t.team2} (created ${t.created_at}) → match_results id=${mr.match_id || '?'} league='${mr.league || ''}' winner='${mr.winner}' resolved=${mr.resolved_at} score='${mr.final_score || ''}'`);

      // Evaluate result por market type
      let result = null;
      // BUG FIX 2026-04-27 #3: separar 2 conceitos antes acoplados em winnerIs1:
      //   (A) mrT1IsShadowT1 — orientation: mr.team1 é o mesmo atleta de shadow.team1?
      //       Determina se parsed.t1/.t2 (que seguem mr.team1/mr.team2) precisam
      //       ser swapped pra alinhar com shadow.team1/team2.
      //   (B) winnerIs1 — outcome: shadow.team1 venceu?
      //       Usado pra mercados ML / draw onde só importa quem ganhou.
      //
      // Bug do Atmane vs Zverev (tip 559 -3.5): sofa row tinha team1=Atmane (=shadow.team1),
      // Zverev (away) venceu por 4 games. winnerIs1=false (Atmane perdeu) FAZIA swap
      // erroneamente — invertia placar (gamesT1=13, gamesT2=9 → margem Atmane=+4 que
      // virou margem Zverev=−4 com sinal trocado), virando -3.5 cover em LOSS errado.
      const nw = _norm(mr.winner);
      let winnerIs1;
      let mrT1IsShadowT1; // orientation flag
      if (t.sport === 'tennis') {
        const winLn = _lastName(mr.winner);
        const t1Ln = _lastName(t.team1);
        const mrT1Ln = _lastName(mr.team1 || '');
        winnerIs1 = !!(winLn && t1Ln && winLn === t1Ln);
        mrT1IsShadowT1 = !!(mrT1Ln && t1Ln && mrT1Ln === t1Ln);
      } else if (['lol','dota','dota2','cs','cs2','valorant','basket'].includes(t.sport)) {
        // 2026-05-12: basket movido pra cá (era strict-eq no else). ESPN feed
        // basket frequentemente usa nome curto ("Timberwolves") enquanto bot
        // captura full name ("Minnesota Timberwolves") via Pinnacle → strict
        // _norm match falhava → mrT1IsShadowT1=false errado → team1Diff swap
        // invertia win/loss em ~10% das tips basket. Caso ID 2607 (T-Wolves vs
        // Spurs handicap T1 +5.5 score 108-115): com strict false, team1Diff=+7
        // (lib) ao invés de -7 (audit) → adjMargin=+12.5 win, devia loss.
        // Fix usa mesmo padrão fuzzy de esports (includes em qualquer direção).
        // 2026-05-18: 'cs' + 'dota' aliases adicionados — bot.js loga shadow
        // com sport='cs' (bucket convention) → strict-eq fallback (else block)
        // falhava em casos Pinnacle vs HLTV name variation (FaZe Clan vs FaZe).
        winnerIs1 = nw === n1 || (nw && n1 && (nw.includes(n1) || n1.includes(nw)));
        const mrT1n = _norm(mr.team1 || '');
        mrT1IsShadowT1 = mrT1n === n1 || (mrT1n && n1 && (mrT1n.includes(n1) || n1.includes(mrT1n)));
        // Esports: orient with nameMatches when it is unambiguous; bare includes inverts short
        // names ("virtus.pro".includes("v")). The winner is identified against the row's own teams.
        const orient = ESPORTS_SPORTS.includes(t.sport)
          ? _esportsPairOrientation(t.sport, t.team1, t.team2, mr.team1, mr.team2) : null;
        if (orient) {
          mrT1IsShadowT1 = orient === 'direct';
          const wRowT1 = _esportsSameTeam(t.sport, mr.winner, mr.team1);
          const wRowT2 = _esportsSameTeam(t.sport, mr.winner, mr.team2);
          if (wRowT1 !== wRowT2) winnerIs1 = wRowT1 === mrT1IsShadowT1;
        }
        if (t.sport === 'basket') {
          // includes() read "LA Clippers" vs "Los Angeles Clippers" as a swapped row and
          // inverted the handicap side. Orient by name match; skip when it is ambiguous.
          const { sportNameMatch } = require('./settle-pick');
          const same = (a, b) => sportNameMatch('basket', a, b).match;
          const direct = same(t.team1, mr.team1) && same(t.team2, mr.team2);
          const swapped = same(t.team1, mr.team2) && same(t.team2, mr.team1);
          if (direct === swapped) {
            log('WARN', 'MT-SHADOW', `basket tip#${t.id} ${t.team1} vs ${t.team2}: ambiguous vs row ${mr.match_id} "${mr.team1}" vs "${mr.team2}" — skip`);
            global._mtStuckSkip.set(t.id, _now + _stuckSkipMs);
            skipped++; continue;
          }
          mrT1IsShadowT1 = direct;
          const wRowT1 = same(mr.winner, mr.team1);
          const wRowT2 = same(mr.winner, mr.team2);
          if (wRowT1 !== wRowT2) winnerIs1 = wRowT1 === mrT1IsShadowT1;
        }
      } else if (t.sport === 'football') {
        // Orientation from the _norm/_TEAM_ALIASES row-find (same helper family as
        // /football-result); the winner is then identified against the row's own
        // team names (same source, so exact). Strict equality against the shadow
        // name used to invert ML/handicap/doubleChance whenever Pinnacle and ESPN
        // spelled a team differently.
        const { pairOrientation } = require('./football-poisson-trained');
        const orient = pairOrientation(t.team1, t.team2, mr.team1, mr.team2);
        const wRow = _normStrict(mr.winner);
        const isDrawRow = wRow === 'draw' || wRow === 'empate';
        const winnerIsRowT1 = wRow === _normStrict(mr.team1) ? true
          : wRow === _normStrict(mr.team2) ? false : null;
        if (!orient || (winnerIsRowT1 == null && !isDrawRow)) {
          log('WARN', 'MT-SHADOW', `football tip#${t.id} ${t.team1} vs ${t.team2}: ambiguous vs row ${mr.match_id} "${mr.team1}" vs "${mr.team2}" winner="${mr.winner}" — skip`);
          global._mtStuckSkip.set(t.id, _now + _stuckSkipMs);
          skipped++; continue;
        }
        mrT1IsShadowT1 = orient === 'direct';
        winnerIs1 = isDrawRow ? false : (winnerIsRowT1 === mrT1IsShadowT1);
      } else {
        winnerIs1 = nw === n1;
        mrT1IsShadowT1 = _norm(mr.team1 || '') === n1;
      }

      if (tennisVoid) {
        result = 'void';
        log('INFO', 'MT-SHADOW', `tip#${t.id} ${t.team1} vs ${t.team2}: void (tennis not completed) — score='${mr.final_score}'`);
      } else if (t.market === 'handicap' && t.sport === 'football') {
        // Asian handicap. football-mt-scanner stores the HOME (shadow.team1) line
        // on both sides (ah[L].away = 1 - ah[L].home), so the away side covers with
        // -line. final_score "H-A" follows mr.team1/mr.team2. Used to fall into the
        // esports maps branch (scores >3 goals skipped, away side inverted).
        const m = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        const line = Number(t.line);
        if (!m || !Number.isFinite(line)) { skipped++; continue; }
        const rowDiff = parseInt(m[1], 10) - parseInt(m[2], 10);
        const homeAdj = (mrT1IsShadowT1 ? rowDiff : -rowDiff) + line;
        const sideIsT1 = t.side === 'team1' || t.side === 'home';
        const adj = sideIsT1 ? homeAdj : -homeAdj;
        result = adj === 0 ? 'void' : (adj > 0 ? 'win' : 'loss');
      } else if (t.market === 'handicap' && t.sport === 'basket') {
        // Basket POINT spread. final_score "homePts-awayPts" (ex: "110-105").
        // mr.team1=home, mr.team2=away (espn-basket.js convention).
        // team1Diff = shadow.team1's margin (alinha por mrT1IsShadowT1).
        const m = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        if (!m) { skipped++; continue; }
        const homePts = parseInt(m[1], 10);
        const awayPts = parseInt(m[2], 10);
        if (!Number.isFinite(homePts) || !Number.isFinite(awayPts)) { skipped++; continue; }
        const team1Diff = mrT1IsShadowT1 ? (homePts - awayPts) : (awayPts - homePts);
        const sideIsT1 = t.side === 'team1' || t.side === 'home';
        // 2026-05-06 FIX: integer-line push (margin === 0) antes virava loss.
        // Basket spread 0 com placar empate-pós-OT é raro mas possível.
        const adjMargin = sideIsT1 ? (team1Diff + t.line) : (-team1Diff + t.line);
        result = adjMargin === 0 ? 'void' : (adjMargin > 0 ? 'win' : 'loss');
      } else if (t.market === 'total' && t.sport === 'basket') {
        // Basket TOTAL points. final_score "homePts-awayPts" → soma.
        const m = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        if (!m) { skipped++; continue; }
        const homePts = parseInt(m[1], 10);
        const awayPts = parseInt(m[2], 10);
        if (!Number.isFinite(homePts) || !Number.isFinite(awayPts)) { skipped++; continue; }
        const totalPts = homePts + awayPts;
        const line = Number(t.line);
        if (!Number.isFinite(line)) { skipped++; continue; }
        // Whole-number line landing exactly = push (was: under won).
        if (totalPts === line) {
          result = 'void';
        } else {
          const over = totalPts > line;
          result = (t.side === 'over') === over ? 'win' : 'loss';
        }
      } else if (periodN != null) {
        // Football 1H (period 1) / basket quarter N; the skip above guarantees the period.
        result = settlePeriodMarket(t, periodScore(mr, periodN, mrT1IsShadowT1));
        if (!result) { skipped++; continue; }
      } else if (t.market === 'handicapGames') {
        // Tennis GAMES handicap (match-level games margin).
        // Pinnacle period=0 "spread" em tennis é GAMES handicap. Conta soma de
        // games por player no final_score "6-4 6-3" → margin +5.
        const parsed = parseTennisScore(mr.final_score);
        if (!parsed) { skipped++; continue; }
        let gamesT1 = 0, gamesT2 = 0;
        for (const st of parsed.sets) { gamesT1 += st.t1; gamesT2 += st.t2; }
        // BUG FIX 2026-04-30: ESPN/Sofascore guardam final_score em **winner-first**
        // (positional t1 = winner). Antes só swap baseado em mrT1IsShadowT1 — quando
        // mr.team1 ≠ winner, margin ficava invertida. Sintoma: Cobolli vs Zverev,
        // score "6-1 6-4" (Zverev won), shadow handicapGames Zverev -2.5 settled
        // como LOSS quando devia ser WIN.
        // Fix: alinhar pelo winner. The positional winner is the one with more
        // SETS, not more games — the match winner can win fewer games
        // ("7-6 3-6 7-6", "6-0 3-6 6-7"); orienting by games inverted those.
        if (parsed.t1Sets === parsed.t2Sets) { skipped++; continue; }
        const positionalT1Won = parsed.t1Sets > parsed.t2Sets;
        if (positionalT1Won !== winnerIs1) { [gamesT1, gamesT2] = [gamesT2, gamesT1]; }
        const margin = gamesT1 - gamesT2; // shadow.team1 margin
        const sideIsT1 = t.side === 'team1' || t.side === 'home';
        // 2026-05-06 FIX: tennis games handicap line inteira (-3, -5) com margin
        // exato vira PUSH no livro, antes virava loss.
        const adjMargin = sideIsT1 ? (margin + t.line) : (-margin + t.line);
        result = adjMargin === 0 ? 'void' : (adjMargin > 0 ? 'win' : 'loss');
      } else if (t.market === 'handicap' || t.market === 'handicapSets') {
        // Handicap de SETS (esports maps OR tennis sets).
        // Esports: final_score "Bo3 2-1". Tennis: série de sets "6-4 7-6(5) ..."
        let team1Sets, team2Sets;
        let actualBoFromScore = null;
        if (t.sport === 'tennis') {
          const parsed = parseTennisScore(mr.final_score);
          if (!parsed) { skipped++; continue; }
          team1Sets = parsed.t1Sets;
          team2Sets = parsed.t2Sets;
          // Mesmo bug do handicapGames: alinhar por winner, não por mr.team1.
          const posT1Won = team1Sets > team2Sets;
          if (posT1Won !== winnerIs1) { [team1Sets, team2Sets] = [team2Sets, team1Sets]; }
        } else {
          const parsedMaps = _parseEsportsMapScore(mr.final_score);
          if (!parsedMaps) { skipped++; continue; }
          team1Sets = winnerIs1 ? parsedMaps.winnerMaps : parsedMaps.loserMaps;
          team2Sets = winnerIs1 ? parsedMaps.loserMaps : parsedMaps.winnerMaps;
          actualBoFromScore = parsedMaps.bestOf;
        }
        // BUG FIX 2026-04-26 (esports handicap): Pinnacle às vezes priça linha pra
        // Bo5 mas série real foi Bo3 → linha pode ficar fora do range possível
        // (deterministicamente cover ou fail). Livro voida nesse cenário.
        // Detect: maxMargin = ceil(bo/2) — Bo3=2, Bo5=3, Bo7=4. Line trivial se
        // |line| >= maxMargin + 0.5. Tambem: shadow.best_of != actual bestOf = void.
        const sideIsT1 = t.side === 'team1' || t.side === 'home';
        if (t.sport !== 'tennis' && Number.isFinite(t.line)) {
          const bo = actualBoFromScore || t.best_of || null;
          if (bo && bo > 0) {
            // bestOf mismatch: scanner priçou com bo=X, real foi bo=Y → void
            if (t.best_of && actualBoFromScore && t.best_of !== actualBoFromScore) {
              log('INFO', 'MT-SHADOW',
                `void ${t.market} ${t.team1} vs ${t.team2}: scanner Bo${t.best_of} ≠ real Bo${actualBoFromScore}`);
              result = 'void';
            }
            if (!result) {
              const maxMargin = Math.ceil(bo / 2);
              if (Math.abs(t.line) > maxMargin) {
                log('INFO', 'MT-SHADOW',
                  `void ${t.market} ${t.team1} vs ${t.team2}: line=${t.line} fora do range Bo${bo} (max margin ±${maxMargin})`);
                result = 'void';
              }
            }
          }
        }
        if (!result) {
          const team1Diff = team1Sets - team2Sets;
          // 2026-05-06 FIX: handicapSets/handicap com line inteira ±1 + Bo3
          // 1-1 invertido pode dar margin=0 (push). Antes virava loss.
          const adjMargin = sideIsT1 ? (team1Diff + t.line) : (-team1Diff + t.line);
          result = adjMargin === 0 ? 'void' : (adjMargin > 0 ? 'win' : 'loss');
        }
      } else if (t.market === 'total') {
        // Total de MAPS em esports (Bo3 "2-1" → total 3)
        const parsedMaps = _parseEsportsMapScore(mr.final_score);
        if (!parsedMaps) { skipped++; continue; }
        const totalMaps = parsedMaps.winnerMaps + parsedMaps.loserMaps;
        // BUG FIX 2026-04-26: Pinnacle ocasionalmente lista linha pra Bo5 mas
        // série real foi Bo3 (caso CCT Global Finals: HEROIC vs Monte tip
        // "Under 4.5 maps" liquidada como win, mas Bo3 max=3 → under trivial).
        // 2026-05-19 audit followup: removido void on bestOf mismatch (era
        // redundante + over-aggressive). Range check abaixo já cobre o caso
        // original (line=4.5 + real Bo3 → 4.5 >= maxTotal=3 → void via range).
        // O mismatch void estava causando 108 wrong-voids em 10d cross-sport
        // (LoL 88 + Dota2 10 + CS 10) quando line estava em range válido pro
        // real bestOf (ex: Under 2.5 maps em Bo3 com 3 maps jogados → loss
        // legítimo, mas mismatch void invocava por t.best_of=5 stale).
        // Solução: confiar em parsedMaps.bestOf (real) e usar range check.
        const bo = parsedMaps.bestOf || t.best_of || null;
        if (bo && bo > 0 && Number.isFinite(t.line)) {
          const minTotal = Math.ceil(bo / 2);   // Bo3=2, Bo5=3, Bo1=1
          const maxTotal = bo;                  // Bo3=3, Bo5=5, Bo1=1
          if (t.line >= maxTotal || t.line < minTotal) {
            log('INFO', 'MT-SHADOW',
              `void total ${t.team1} vs ${t.team2}: line=${t.line} fora do range Bo${bo} (totais possíveis ${minTotal}-${maxTotal})`);
            result = 'void';
          } else if (t.best_of && parsedMaps.bestOf && t.best_of !== parsedMaps.bestOf) {
            // Log warning mas NÃO void — settle baseado em parsedMaps.bestOf (real).
            log('DEBUG', 'MT-SHADOW',
              `bestOf mismatch ${t.team1} vs ${t.team2}: scanner Bo${t.best_of} ≠ real Bo${parsedMaps.bestOf}, settle via real bo=${bo} (line=${t.line} no range)`);
          }
        }
        if (!result && totalMaps === Number(t.line)) result = 'void'; // whole-number line push
        if (!result) {
          const over = totalMaps > t.line;
          result = (t.side === 'over') === over ? 'win' : 'loss';
        }
      } else if (t.market === 'totalGames') {
        // Tennis total de GAMES (soma todos os sets)
        const parsed = parseTennisScore(mr.final_score);
        if (!parsed) { skipped++; continue; }
        // 2026-05-06: push (linha exata Pinnacle inteiros 22) → void.
        // Antes ambos sides perdiam quando total === t.line.
        if (parsed.totalGames === Number(t.line)) {
          result = 'void';
        } else {
          const over = parsed.totalGames > t.line;
          result = (t.side === 'over') === over ? 'win' : 'loss';
        }
      } else if (t.market === 'tiebreakMatch') {
        // Tennis: TB yes/no baseado em se algum set foi 7-6
        const parsed = parseTennisScore(mr.final_score);
        if (!parsed) { skipped++; continue; }
        const wasTB = parsed.hasTiebreak;
        result = (t.side === 'yes') === wasTB ? 'win' : 'loss';
      } else if (t.market === 'draw' && (t.sport === 'football' || t.sport === 'football_women')) {
        // Football 1X2_D (empate). winner === 'Draw' quando não houve vencedor.
        const isDraw = /^draw$/i.test(String(mr.winner || '').trim());
        result = isDraw ? 'win' : 'loss';
      } else if (t.market === 'totals' && t.sport === 'football') {
        // Football OVER_2.5 / UNDER_2.5. final_score "H-A" (ex: "2-1").
        const m = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        if (!m) { skipped++; continue; }
        const totalGoals = parseInt(m[1], 10) + parseInt(m[2], 10);
        const line = Number(t.line) || 2.5;
        // 2026-05-06: push em linha inteira (raras casas usam 2 vs 2.5).
        if (totalGoals === line) {
          result = 'void';
        } else {
          const over = totalGoals > line;
          result = (t.side === 'over') === over ? 'win' : 'loss';
        }
      } else if ((t.market === 'home_total' || t.market === 'away_total') && t.sport === 'football') {
        // Team total (football-mt-scanner): goals of the shadow home (team1) or away
        // team vs the line. final_score follows mr.team1/mr.team2 → re-orient.
        const m = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        const line = Number(t.line);
        if (!m || !Number.isFinite(line)) { skipped++; continue; }
        const rowT1 = parseInt(m[1], 10), rowT2 = parseInt(m[2], 10);
        const homeGoals = mrT1IsShadowT1 ? rowT1 : rowT2;
        const awayGoals = mrT1IsShadowT1 ? rowT2 : rowT1;
        const goals = t.market === 'home_total' ? homeGoals : awayGoals;
        if (goals === line) result = 'void';
        else result = (t.side === 'over') === (goals > line) ? 'win' : 'loss';
      } else if (t.market === 'ML') {
        // 2026-05-18: handler ML adicionado pra evitar re-resolve loop em
        // basket/valorant/lol ML shadow rows. Antes caía em else genérico
        // L1471 → market_tips_shadow.result NULL eternamente → MT-SHADOW-MATCH
        // re-logado todo cycle (audit 22:25-22:53 mostrou 5 tips × 5 cycles).
        // Real tips.result já settla via mt-result-propagator path normal;
        // este handler popula shadow row + propagator idempotency guard skipa
        // re-fire (vide docs/superpowers/specs/2026-05-15-bankroll-integrity).
        const isDraw = /^draw$/i.test(String(mr.winner || '').trim());
        if (isDraw) {
          // Football ML pode dar draw (home/away ambos perdem). Outros sports
          // não têm draw, mas guard genérico evita pickWon=true espúrio.
          result = 'loss';
        } else {
          const sideIsT1 = t.side === 'team1' || t.side === 'home';
          const pickWon = sideIsT1 ? winnerIs1 : !winnerIs1;
          result = pickWon ? 'win' : 'loss';
        }
      } else if (
        ['lol','dota','dota2','cs','cs2','valorant'].includes(t.sport) &&
        /^map(\d+)?winner$/i.test(String(t.market || ''))
      ) {
        // MAP{N}_WINNER settler via sweep detection. shadowRow.market pode ser
        // 'mapWinner' (legacy, assume map1) ou 'map1Winner'/'map2Winner'/etc.
        // Non-sweep deixa skipped — precisa per-map data (não disponível em
        // match_results.final_score). Cleanup #2 voida após 7d se persistir.
        const mapMatch = String(t.market).match(/^map(\d+)/i);
        const mapN = mapMatch && mapMatch[1] ? parseInt(mapMatch[1], 10) : 1;
        // side='team1'/'home' → tip é no shadow.team1; precisamos saber se
        // shadow.team1 é o series winner (winnerIs1 já calculado acima).
        const sideIsT1 = t.side === 'team1' || t.side === 'home';
        const pickIsSeriesWinner = sideIsT1 ? winnerIs1 : !winnerIs1;
        const r = settleMapWinnerFromSweep(mapN, mr.final_score, pickIsSeriesWinner);
        if (r.result == null) {
          log('DEBUG', 'MT-SHADOW', `mapWinner skip ${t.team1} vs ${t.team2}: ${r.reason} (score='${mr.final_score}')`);
          skipped++; continue;
        }
        result = r.result;
      } else if (t.market === 'correctScore' && t.sport === 'football') {
        // 2026-05-21: handler correctScore football. tip.side ou tip.line armazena
        // o palpite (e.g., "2-1", "0-0"). final_score = "H-A" (e.g., "2-1").
        // Match exato → win, qualquer outro → loss.
        const pred = String(t.side || t.line || '').trim();
        const fs = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        if (!fs || !pred) { skipped++; continue; }
        // final_score follows mr.team1/mr.team2; the prediction is shadow home-away.
        const actual = mrT1IsShadowT1 ? `${fs[1]}-${fs[2]}` : `${fs[2]}-${fs[1]}`;
        const predNorm = pred.replace(/\s/g, '').replace(/–/g, '-');
        result = predNorm === actual ? 'win' : 'loss';
      } else if (t.market === 'btts' && t.sport === 'football') {
        // 2026-05-21: Both Teams To Score. side='yes'/'no'.
        const fs = String(mr.final_score || '').match(/^\s*(\d+)\s*[-–]\s*(\d+)/);
        const bttsSide = String(t.side || '').toLowerCase();
        if (!fs || (bttsSide !== 'yes' && bttsSide !== 'no')) { skipped++; continue; }
        const bothScored = parseInt(fs[1], 10) > 0 && parseInt(fs[2], 10) > 0;
        result = (bttsSide === 'yes') === bothScored ? 'win' : 'loss';
      } else if (t.market === 'doubleChance' && t.sport === 'football') {
        // Double Chance. football-mt-scanner emits side 'h_d' / 'd_a' / 'h_a'
        // (the handler only knew '1X'/'X2'/'12' and skipped every real row).
        const isDraw = /^draw$/i.test(String(mr.winner || '').trim());
        const DC_SIDES = { H_D: '1X', D_A: 'X2', H_A: '12' };
        const rawSide = String(t.side || '').toUpperCase();
        const side = DC_SIDES[rawSide] || rawSide;
        let pickWon;
        if (side === '1X') pickWon = winnerIs1 || isDraw;
        else if (side === 'X2') pickWon = !winnerIs1 || isDraw;
        else if (side === '12') pickWon = !isDraw;
        else { skipped++; continue; }
        result = pickWon ? 'win' : 'loss';
      } else if (
        ['lol','dota','dota2','cs','cs2','valorant'].includes(t.sport) &&
        /^total_kills_map(\d+)$/i.test(String(t.market || ''))
      ) {
        // 2026-05-21: total_kills_mapN settle delegate. Endpoint dedicado
        // /admin/settle-mt-shadow-kills (server.js:11003) cruza com oracleselixir_games
        // + Riot livestats fallback. Cron principal (settleShadowTips) não tem acesso
        // ao OE DB com tier-1 lag (24-48h, até 5-6d em tier-2). Cleanup #1b voida
        // após 7d só se OE realmente não tiver games dos teams.
        skipped++; continue;
      } else if (
        ['cs','cs2','valorant'].includes(t.sport) &&
        /^(handicap|total)_rounds_map(\d+)$/i.test(String(t.market || ''))
      ) {
        // handicap_rounds_mapN + total_rounds_mapN settle via result_meta_json.maps[], filled by
        // lib/cs-per-map-ingest (CS: weekly HLTV collection) / lib/valorant-per-map-ingest (VLR).
        const marketMatch = String(t.market).match(/^(handicap|total)_rounds_map(\d+)$/i);
        const isHandicap = marketMatch[1].toLowerCase() === 'handicap';
        const mapN = parseInt(marketMatch[2], 10);
        let mapMeta = null;
        try {
          if (mr.result_meta_json) {
            const meta = JSON.parse(mr.result_meta_json);
            if (Array.isArray(meta?.maps)) {
              mapMeta = meta.maps.find(m => Number(m.map) === mapN);
            }
          }
        } catch (_) { /* malformed meta — fallback void */ }
        if (mapMeta && Number.isFinite(mapMeta.rounds_t1) && Number.isFinite(mapMeta.rounds_t2)) {
          // Mapeia mr.team1/team2 ↔ shadow.team1/team2 via mrT1IsShadowT1 flag.
          // rounds_t1/t2 sempre referem mr.team1/team2 order (ingest aligned).
          const r_t1 = Number(mapMeta.rounds_t1);
          const r_t2 = Number(mapMeta.rounds_t2);
          // Shadow team1's rounds: se mr.team1 == shadow.team1, usa r_t1; senão r_t2.
          const shadowT1Rounds = mrT1IsShadowT1 ? r_t1 : r_t2;
          const shadowT2Rounds = mrT1IsShadowT1 ? r_t2 : r_t1;
          const line = Number(t.line);
          if (!Number.isFinite(line)) { skipped++; continue; }
          if (isHandicap) {
            // handicap_rounds_mapN: side='team1'/'team2' + line (e.g., +3.5, -2.5)
            // team1 +3.5 → team1Rounds + 3.5 > team2Rounds ?
            const sideIsT1 = t.side === 'team1' || t.side === 'home';
            const adjT1 = shadowT1Rounds + (sideIsT1 ? line : -line);
            const cover = sideIsT1 ? adjT1 > shadowT2Rounds : (shadowT2Rounds + line) > shadowT1Rounds;
            // Push: linha inteira + diff exato — raro em handicap_rounds (.5 standard).
            if (Math.abs(shadowT1Rounds - shadowT2Rounds) === Math.abs(line) && Number.isInteger(line)) {
              result = 'void';
            } else {
              result = cover ? 'win' : 'loss';
            }
          } else {
            // total_rounds_mapN: side='over'/'under' + line (e.g., 25.5)
            const total = shadowT1Rounds + shadowT2Rounds;
            if (total === line) {
              result = 'void';
            } else {
              const over = total > line;
              result = (t.side === 'over') === over ? 'win' : 'loss';
            }
          }
        } else if (new Date(t.created_at).getTime() < Date.now() - (t.sport === 'valorant' ? 3 : 10) * 24 * 3600 * 1000) {
          // CS rounds come from the weekly HLTV collection (hltv_map_results): wait 10d, not 3d.
          result = 'void';
          log('INFO', 'MT-SHADOW', `data_unavailable per-map rounds: ${t.market}/${t.side} ${t.team1} vs ${t.team2} (no per-map rounds ingested in time)`);
        } else { skipped++; continue; }
      } else if (
        ['totalAces', 'totalDoubleFaults', 'duration', 'firstBlood', 'totalKills'].includes(t.market)
      ) {
        // 2026-05-21: stat markets NÃO ingeridos em match_results:
        // - totalAces / totalDoubleFaults: Sofascore tennis aces/df stats
        // - duration: match duration (CS/Dota/Tennis)
        // - firstBlood: primeira morte (LoL/Dota/Val)
        // - totalKills: total série kills (≠ total_kills_mapN per-map)
        // TODO: ingestion via result_meta_json (mig 122). Voida após 2d (vs 14d).
        if (new Date(t.created_at).getTime() < Date.now() - 2 * 24 * 3600 * 1000) {
          result = 'void';
          log('INFO', 'MT-SHADOW', `data_unavailable stat market: ${t.market}/${t.side} ${t.team1} vs ${t.team2} (>2d, sem ingestion)`);
        } else { skipped++; continue; }
      } else {
        // Markets verdadeiramente desconhecidos — log uma vez por sport+market pra
        // surface novo handler necessário, cleanup voida após 14d via batch acima.
        const _wk = `${t.sport}|${t.market}`;
        if (!global._mtUnknownMarketWarned) global._mtUnknownMarketWarned = new Set();
        if (!global._mtUnknownMarketWarned.has(_wk)) {
          global._mtUnknownMarketWarned.add(_wk);
          log('WARN', 'MT-SHADOW', `unknown market — handler needed: sport=${t.sport} market=${t.market} (cleanup voida em 14d)`);
        }
        skipped++;
        continue;
      }

      const profit = result === 'win'
        ? ((t.stake_units || 1) * (t.odd - 1))
        : result === 'void' ? 0
        : -(t.stake_units || 1);

      // Forensic log unificado pra TODOS os markets — mesma camada do propagator.
      // Permite auditoria forense de qualquer settlement decision sem precisar
      // re-executar o cálculo. Inclui: market, side, line, mr_id, score, mrT1IsShadow,
      // result final, profit. Cobre handicap/total/totalGames/tiebreak/draw/totals.
      log('INFO', 'MT-SETTLE-FORENSIC',
        `shadow#${t.id} ${t.sport}/${t.market}/${t.side ?? '-'} line=${t.line ?? '-'} ` +
        `mr=${mr.match_id} score='${mr.final_score || ''}' mrT1IsShadow=${mrT1IsShadowT1} ` +
        `winner='${mr.winner}' → ${result} profit_u=${profit.toFixed(2)} odd=${t.odd}`);

      // 2026-05-03 REVERT: tentei envelopar shadow UPDATE + propagator numa única
      // tx, MAS mt-result-propagator.js:215 já tem `db.transaction(()=>{})()` interno
      // → nested tx em better-sqlite3 = throw "cannot start a transaction within a
      // transaction" → bot crash em loop. Voltando ao padrão original (shadow UPDATE
      // commit + propagator separado com try/catch que LOGA o erro). Race remanescente
      // (shadow settled mas tip real pendente em propagator throw) é mitigada pelo
      // log WARN visível e pelo metric mt_propagator_err.
      db.prepare(`
        UPDATE market_tips_shadow SET result = ?, settled_at = datetime('now'), profit_units = ?
        WHERE id = ?
      `).run(result, profit, t.id);
      // No CLV fallback here: a missing close_odd stays NULL ("unknown"). Writing
      // close_odd = odd / clv_pct = 0 fabricated a "stable market" CLV.
      settled++;
      // Propaga resultado pra tips "regular" se foi promovido. NÃO envolver em tx
      // externo aqui — propagator usa db.transaction() interno (nested = crash).
      try {
        const _propagateMtResultToTips = require('./mt-result-propagator');
        _propagateMtResultToTips(db, row, result, profit);
      } catch (e) {
        log('WARN', 'MT-SHADOW', `propagator err id=${t.id} sport=${t.sport} market=${t.market}: ${e.message}`);
        try { require('./metrics').incr('mt_propagator_err', { sport: t.sport, market: t.market }); } catch (_) {}
      }
    } catch (e) {
      log('DEBUG', 'MT-SHADOW', `settle err id=${t.id}: ${e.message}`);
      skipped++;
    }
  }
  // Metrics: timing total + counters de outcomes — visibilidade via /health/metrics.
  try {
    const m = require('./metrics');
    const dt = Date.now() - _t0;
    m.timing('settle_shadow_ms', dt);
    if (settled > 0) m.incr('settle_shadow_settled', null, settled);
    if (skipped > 0) m.incr('settle_shadow_skipped', null, skipped);
  } catch (_) {}
  return { settled, skipped, skippedCooldown, skippedNoCandidate, skippedUnhandled };
}

/**
 * Stats agregados pra report. Agrupa por (sport, market).
 *
 * NOTA performance: quando MT_LEAK_REAL_ONLY=true (default), o JOIN com `tips`
 * usa REPLACE recursivo nos nomes de team1/team2/participant1/participant2 +
 * julianday() pra janela ±14d. Isso impede uso de índice — query roda 200-350ms
 * em market_tips_shadow ~30k rows. Disparam DB-SLOW WARN (threshold 100ms).
 * Esperado e benigno: leak guard roda 1×/hora, MT bucket guard 1×/12h. Pra
 * silenciar set DB_SLOW_QUERY_MS=400. Otimização real exige team1_norm/
 * participant1_norm columns indexed, fora de escopo.
 */
function getShadowStats(db, opts = {}) {
  const days = opts.days ?? 30;
  const sport = opts.sport || null;
  const groupBySide = !!opts.bySide;
  const groupByLeague = !!opts.byLeague;
  // 2026-05-06: tier agregado pra detectar leak quando sample por liga
  // individual é pequeno (<10) mas tier total tem volume suficiente.
  // Tier resolver via lib/league-tier (sport-aware).
  const groupByTier = !!opts.byTier;
  // 2026-05-06 FIX v2: o JOIN anterior usava `t.match_id = mts.match_key`
  // mas mts.match_key = "team1|team2|YYYY-MM-DD" e tips.match_id =
  // "<sport>_ps_<id>::mt::market::side[::lnTAG]" → JOIN sempre vazio →
  // realOnly=true devolvia stats vazias e auto_clv_leak nunca disparava.
  // Fix: JOIN por par de teams normalizado + market_type + janela ±14d
  // (espelha mt-result-propagator.js:155). Caveat: se sport não tem MT
  // promoted, JOIN volta vazio → guard desliga (intencional).
  const realOnly = opts.realOnly ?? !/^(0|false|no)$/i.test(String(process.env.MT_LEAK_REAL_ONLY ?? 'true'));
  const filter = sport ? `AND mts.sport = '${sport.replace(/'/g, "''")}'` : '';
  const groupCols = ['mts.sport', 'mts.market'];
  if (groupBySide) groupCols.push('mts.side');
  if (groupByLeague) groupCols.push('mts.league');
  const groupClause = groupCols.join(', ');
  const extraSelect = (groupBySide ? ', mts.side AS side' : '') + (groupByLeague ? ', mts.league AS league' : '');
  // byTier sempre precisa de league no SELECT (tier deriva da league); não
  // forçamos byLeague=true porque o agregador tier consolida em JS abaixo.
  const needLeagueInSelect = groupByLeague || groupByTier;
  const leagueSelectClause = needLeagueInSelect && !groupByLeague ? ', mts.league AS league' : '';
  const leagueFilter = needLeagueInSelect ? `AND mts.league IS NOT NULL AND TRIM(mts.league) != ''` : '';
  const finalGroupClause = groupClause + (groupByTier && !groupByLeague ? ', mts.league' : '');
  // Helper SQL pra normalizar nome (lower + remover space/dash/dot/apostrofe).
  // Espelha _normTeam em mt-result-propagator.js:37.
  const _NORM = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(lower(${col}),' ',''),'-',''),'.',''),'''','')`;
  const fromClause = realOnly
    ? `market_tips_shadow mts INNER JOIN tips t ON
         t.sport = mts.sport
         AND ${require('./mt-result-propagator').MT_REAL_MATCH_SQL}
         AND COALESCE(t.is_shadow, 0) = 0
         AND (t.archived IS NULL OR t.archived = 0)
         AND t.result IN ('win','loss','void','push')
         AND ABS(julianday(COALESCE(t.sent_at, t.settled_at)) - julianday(mts.created_at)) < 14
         AND (
           (${_NORM('t.participant1')} = ${_NORM('mts.team1')} AND ${_NORM('t.participant2')} = ${_NORM('mts.team2')})
           OR
           (${_NORM('t.participant1')} = ${_NORM('mts.team2')} AND ${_NORM('t.participant2')} = ${_NORM('mts.team1')})
         )`
    : 'market_tips_shadow mts';
  const rows = db.prepare(`
    SELECT mts.sport AS sport, mts.market AS market${extraSelect}${leagueSelectClause},
      COUNT(*) AS n,
      SUM(CASE WHEN mts.result = 'win' THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN mts.result IN ('win','loss') THEN 1 ELSE 0 END) AS settled,
      AVG(mts.ev_pct) AS avg_ev,
      SUM(COALESCE(mts.profit_units, 0)) AS total_profit,
      SUM(CASE WHEN mts.result IN ('win','loss') THEN COALESCE(mts.stake_units, 1) ELSE 0 END) AS total_stake,
      SUM(CASE WHEN mts.clv_pct IS NOT NULL THEN 1 ELSE 0 END) AS clv_n,
      AVG(mts.clv_pct) AS avg_clv,
      SUM(CASE WHEN mts.clv_pct > 0 THEN 1 ELSE 0 END) AS clv_positive
    FROM ${fromClause}
    WHERE mts.created_at >= datetime('now', '-${days} days')
      ${filter}
      ${leagueFilter}
    GROUP BY ${finalGroupClause}
    ORDER BY n DESC
  `).all();
  // Resolver tier on-the-fly via helper. Quando byTier=true sem byLeague,
  // re-agregamos pondoendo (sport, market, side, tier).
  let { getLeagueTier } = (() => {
    try { return require('./league-tier'); }
    catch (_) { return { getLeagueTier: () => 3 }; }
  })();
  if (groupByTier && !groupByLeague) {
    const agg = new Map();
    for (const r of rows) {
      const tier = getLeagueTier(r.sport, r.league);
      const key = [r.sport, r.market, groupBySide ? (r.side || '') : '', tier].join('|');
      const cur = agg.get(key) || {
        sport: r.sport, market: r.market,
        side: groupBySide ? (r.side || null) : undefined,
        tier,
        n: 0, wins: 0, settled: 0,
        total_profit: 0, total_stake: 0,
        clv_n: 0, avg_clv_sum: 0, clv_positive: 0,
        ev_sum: 0, ev_n: 0,
      };
      cur.n += r.n;
      cur.wins += r.wins;
      cur.settled += r.settled;
      cur.total_profit += r.total_profit;
      cur.total_stake += r.total_stake;
      cur.clv_n += r.clv_n || 0;
      cur.avg_clv_sum += (r.avg_clv || 0) * (r.clv_n || 0);
      cur.clv_positive += r.clv_positive || 0;
      cur.ev_sum += (r.avg_ev || 0) * r.n;
      cur.ev_n += r.n;
      agg.set(key, cur);
    }
    return [...agg.values()].map(c => ({
      sport: c.sport,
      market: c.market,
      ...(groupBySide ? { side: c.side } : {}),
      tier: c.tier,
      n: c.n,
      settled: c.settled,
      hitRate: c.settled > 0 ? +(c.wins / c.settled * 100).toFixed(1) : null,
      avgEv: c.ev_n > 0 ? +(c.ev_sum / c.ev_n).toFixed(2) : 0,
      totalProfit: +c.total_profit.toFixed(2),
      roiPct: c.total_stake > 0 ? +(c.total_profit / c.total_stake * 100).toFixed(2) : null,
      clvN: c.clv_n,
      avgClv: c.clv_n > 0 ? +(c.avg_clv_sum / c.clv_n).toFixed(2) : null,
      clvPositivePct: c.clv_n > 0 ? +((c.clv_positive / c.clv_n) * 100).toFixed(1) : null,
    })).sort((a, b) => b.n - a.n);
  }
  return rows.map(r => ({
    sport: r.sport,
    market: r.market,
    ...(groupBySide ? { side: r.side } : {}),
    ...(groupByLeague ? { league: r.league } : {}),
    n: r.n,
    settled: r.settled,
    hitRate: r.settled > 0 ? +(r.wins / r.settled * 100).toFixed(1) : null,
    avgEv: +(r.avg_ev || 0).toFixed(2),
    totalProfit: +r.total_profit.toFixed(2),
    roiPct: r.total_stake > 0 ? +(r.total_profit / r.total_stake * 100).toFixed(2) : null,
    clvN: r.clv_n || 0,
    avgClv: r.clv_n > 0 ? +(r.avg_clv || 0).toFixed(2) : null,
    clvPositivePct: r.clv_n > 0 ? +((r.clv_positive / r.clv_n) * 100).toFixed(1) : null,
  }));
}

/**
 * Check se há tip shadow registrada com admin DM enviado nas últimas `hoursAgo` horas
 * pra esta combinação de (match_key, market, line, side). Backstop persistente
 * pro dedup in-memory que se perde em restart.
 *
 * @returns {boolean}
 */
function wasAdminDmSentRecently(db, { sport, match, market, line, side, hoursAgo = 24 }) {
  try {
    if (!db || !match) return false;
    if (!sport && match.sport) sport = match.sport;
    const t1n = _normStrict(match.team1), t2n = _normStrict(match.team2);
    if (!t1n || !t2n) return false;
    // 2026-04-28: opt-in pra incluir line no dedup. Default off (mantém PK existente
    // que ignora line — comentário migration 062 explica). Quando MT_DEDUP_INCLUDE_LINE=true,
    // exige match exato em (market, side, line) — útil quando markets estáveis com lines
    // múltiplas independentes (ex: tennis totalGames 22.5 vs 24.5 são tips distintas).
    const _includeLine = /^(1|true|yes)$/i.test(String(process.env.MT_DEDUP_INCLUDE_LINE || ''));
    const _lineCheck = (_includeLine && line != null && Number.isFinite(Number(line)))
      ? ` AND ABS(COALESCE(last_line, 99999) - ?) < 0.01`
      : '';
    const _lineParam = _includeLine && line != null ? [Number(line)] : [];
    // Primary: tabela dedicada market_tip_dm_sent (migration 062). Independente de
    // shadow lifecycle (UPGRADE, result settlement, void) que falhava em zerar
    // dedup. Order-invariant via OR.
    //
    // 2026-05-21: dedup side-agnostic (caso live CS2 Rune Eaters vs Bushido Wildcats —
    // Under @1.84 + Over @1.94 ambas emitidas em sides opostos do mesmo total 2.5 =
    // hedge ruim garantido). Em totals/handicaps sides são MUTUAMENTE EXCLUDENTES
    // no mesmo line — 2ª tip side-oposto sempre é conflitante, rejeita. ML (side=NULL)
    // continua dedupando como hoje porque NULL match NULL. INSERT primary mantém side
    // gravado pra audit trail; query SELECT só ignora side pra detection.
    try {
      const row = db.prepare(`
        SELECT side FROM market_tip_dm_sent
        WHERE sport = ?
          AND ((team1_norm = ? AND team2_norm = ?) OR (team1_norm = ? AND team2_norm = ?))
          AND market = ?${_lineCheck}
          AND last_dm_at >= datetime('now', ?)
        ORDER BY last_dm_at DESC
        LIMIT 1
      `).get(sport || 'lol', t1n, t2n, t2n, t1n, market, ..._lineParam, `-${hoursAgo} hours`);
      if (row) {
        if (side != null && row.side != null && String(row.side) !== String(side)) {
          log('INFO', 'MT-CROSS-SIDE-DEDUP', `${sport || 'lol'} ${match.team1} vs ${match.team2} ${market}: prev side=${row.side} now side=${side} — rejecting (sides simétricos no mesmo line)`);
        }
        return true;
      }
    } catch (eDed) {
      // Tabela não existe (migration 062 ainda não rodou) — segue pro fallback.
      if (!/no such table/i.test(eDed.message)) {
        log('DEBUG', 'MT-SHADOW', `dmCheck dedicated err: ${eDed.message}`);
      }
    }
    // Fallback legacy: lê admin_dm_sent_at do shadow. Mantido pra cobrir ambiente
    // pré-062 ou se a tabela dedicada perder rows.
    const sportFilter = sport ? `AND sport = ?` : '';
    const T1 = "lower(REPLACE(REPLACE(REPLACE(REPLACE(team1,' ',''),'-',''),'.',''),'''',''))";
    const T2 = "lower(REPLACE(REPLACE(REPLACE(REPLACE(team2,' ',''),'-',''),'.',''),'''',''))";
    const args = sport
      ? [t1n, t2n, t2n, t1n, market, sport, `-${hoursAgo} hours`]
      : [t1n, t2n, t2n, t1n, market, `-${hoursAgo} hours`];
    const row = db.prepare(`
      SELECT id FROM market_tips_shadow
      WHERE ((${T1} = ? AND ${T2} = ?) OR (${T1} = ? AND ${T2} = ?))
        AND market = ?
        ${sportFilter}
        AND admin_dm_sent_at IS NOT NULL
        AND admin_dm_sent_at >= datetime('now', ?)
      LIMIT 1
    `).get(...args);
    return !!row;
  } catch (e) {
    log('DEBUG', 'MT-SHADOW', `dmCheck err: ${e.message}`);
    return false;
  }
}

/**
 * Marca que admin DM foi enviado pra este tip. Atualiza a row mais recente
 * (última 12h) com timestamp atual. Mesma chave que logShadowTip/wasAdminDmSentRecently.
 */
function markAdminDmSent(db, { sport, match, market, line, side, odd, ev }) {
  try {
    if (!db || !match) return false;
    if (!sport && match.sport) sport = match.sport;
    const t1n = _normStrict(match.team1), t2n = _normStrict(match.team2);
    if (!t1n || !t2n) return false;
    // Primary: upsert na tabela dedicada (migration 062 + 093). Source-of-truth pro dedup.
    // 2026-05-07 (audit #12): normaliza pair canonical (t1<t2) ANTES de gravar — antes,
    // se mesmo match chegasse com team1↔team2 swapped em cycles distintos, INSERT criava
    // 2 rows distintas (PK incluía ambos ordenamentos como diferentes) → admin DM duplicado.
    // ON CONFLICT targeta o novo idx_mt_dm_sent_unique_canonical (UNIQUE com COALESCE
    // pra side=NULL) criado em mig 093 — ML (side=NULL) agora dedupa corretamente.
    const [t1Sorted, t2Sorted] = t1n < t2n ? [t1n, t2n] : [t2n, t1n];
    try {
      db.prepare(`
        INSERT INTO market_tip_dm_sent
          (sport, team1_norm, team2_norm, market, side, last_dm_at, last_line, last_odd, last_ev_pct)
        VALUES (?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
        ON CONFLICT (sport, team1_norm, team2_norm, market, COALESCE(side, '_NULL_')) DO UPDATE SET
          last_dm_at = excluded.last_dm_at,
          last_line = excluded.last_line,
          last_odd = excluded.last_odd,
          last_ev_pct = excluded.last_ev_pct
      `).run(
        sport || 'lol', t1Sorted, t2Sorted, market, side ?? null,
        line ?? null, odd ?? null, ev ?? null,
      );
    } catch (eDed) {
      // Fallback pra ambiente pré-mig 093 (índice ainda não existe): tenta old PK.
      if (/no such index|column.*COALESCE/i.test(eDed.message)) {
        try {
          db.prepare(`
            INSERT INTO market_tip_dm_sent
              (sport, team1_norm, team2_norm, market, side, last_dm_at, last_line, last_odd, last_ev_pct)
            VALUES (?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
            ON CONFLICT (sport, team1_norm, team2_norm, market, side) DO UPDATE SET
              last_dm_at = excluded.last_dm_at,
              last_line = excluded.last_line,
              last_odd = excluded.last_odd,
              last_ev_pct = excluded.last_ev_pct
          `).run(
            sport || 'lol', t1Sorted, t2Sorted, market, side ?? null,
            line ?? null, odd ?? null, ev ?? null,
          );
        } catch (eOld) {
          if (!/no such table/i.test(eOld.message)) {
            log('DEBUG', 'MT-SHADOW', `markDm dedicated old-PK err: ${eOld.message}`);
          }
        }
      } else if (!/no such table/i.test(eDed.message)) {
        log('DEBUG', 'MT-SHADOW', `markDm dedicated err: ${eDed.message}`);
      }
    }
    // Mantém escrita no shadow row pra UI/audit/visibility (admin_dm_sent_at
    // continua sendo consultado em /admin/mt-recompute-stakes, etc).
    // 2026-05-21: UPDATE secundário targeta a row mais recente do mesmo
    // (sport, team1, team2, market) — alinhado com dedup side-agnostic. O shadow
    // row preserva side no schema; só não filtra pra mark.
    const sportFilter = sport ? `AND sport = ?` : '';
    const T1 = "lower(REPLACE(REPLACE(REPLACE(REPLACE(team1,' ',''),'-',''),'.',''),'''',''))";
    const T2 = "lower(REPLACE(REPLACE(REPLACE(REPLACE(team2,' ',''),'-',''),'.',''),'''',''))";
    const args = sport
      ? [t1n, t2n, t2n, t1n, market, sport]
      : [t1n, t2n, t2n, t1n, market];
    const res = db.prepare(`
      UPDATE market_tips_shadow
      SET admin_dm_sent_at = datetime('now')
      WHERE id = (
        SELECT id FROM market_tips_shadow
        WHERE ((${T1} = ? AND ${T2} = ?) OR (${T1} = ? AND ${T2} = ?))
          AND market = ?
          ${sportFilter}
          AND created_at >= datetime('now', '-12 hours')
        ORDER BY created_at DESC
        LIMIT 1
      )
    `).run(...args);
    return res.changes > 0;
  } catch (e) {
    log('DEBUG', 'MT-SHADOW', `markDm err: ${e.message}`);
    return false;
  }
}

module.exports = {
  logShadowTip, setShadowTipNotifier, settleShadowTips, getShadowStats, parseTennisScore, tennisMatchNotCompleted,
  TENNIS_NOT_COMPLETED_RE, settleMapWinnerFromSweep, classifyMapTipSettle, wasAdminDmSentRecently, markAdminDmSent,
  periodMarketNumber, periodScore, settlePeriodMarket,
};
