'use strict';
const { anchorTwoWay, devigTwoWay } = require('./edge-shrink');

/**
 * cs-rounds-model.js — pricing round-level pra CS2 per-map (handicap rounds,
 * total rounds). Complementa cs-live-pricing.js (que opera map-level).
 *
 * The map is played round by round (first to 13, then overtime) with the round-win chance that yields pMap, so every
 * final margin (handicap) and total has its exact probability. A live score is the starting point of the same walk.
 *
 * Convention storage (mesma esports MT):
 *   side='team1' / 'team2' (handicap), 'over' / 'under' (total)
 *   line stored as Pinnacle (team1 perspective ou ou/under literal)
 *
 * Uso:
 *   const { scanCsRoundsMarkets } = require('./cs-rounds-model');
 *   const tips = scanCsRoundsMarkets({
 *     pinMarkets, pMap, period,
 *     score, isLive,
 *     minEv: 4, maxEv: 30, minPmodel: 0.50,
 *     minOdd: 1.50, maxOdd: 3.50,
 *   });
 */

function _ev(pModel, odd) {
  if (!Number.isFinite(pModel) || !Number.isFinite(odd) || odd <= 1) return null;
  return (pModel * odd - 1) * 100;
}

function _clamp01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0.05, Math.min(0.95, n));
}

// How much a team's round-win chance (log-odds) varies from one map to another with the same pMap. Chosen on
// 2026-12-23 against Pinnacle's closing round handicaps given its own map price (98 matches, 1,037 lines): the plus
// side is off by 0.3pp at most in either half of the sample, CS and Valorant alike. Same value for totals: over 21.5 is
// 47.6% against 47.9% in 1,527 real CS maps, 49.6% against 48.9% in 749 Valorant maps. The Normals used before gave the
// plus side +4 to +5.5pp (mass on margins of 0 and 1, which no map can end with) and the over -6 to -10pp.
const ROUND_SKILL_SPREAD = 0.35;
// 7-point Gauss-Hermite rule for a standard normal: [value, weight].
const SKILL_NODES = [[0, 0.4571428571], [1.1544053948, 0.2401231786], [2.3667594107, 0.0307571240],
  [3.7504397177, 0.0005482689]].flatMap(([x, w]) => (x ? [[-x, w], [x, w]] : [[x, w]]));
const MAX_ROUNDS = 60; // longer maps are too rare to matter

// CS overtime is played in blocks of 6 (first to 4), Valorant's until someone leads by 2.
function _mapOver(a, b, sport) {
  const hi = Math.max(a, b);
  const lead = Math.abs(a - b);
  if (hi < 13 || lead < 2) return false;
  if (hi === 13 || sport === 'valorant') return true;
  return hi >= 16 && (hi - 13) % 3 === 0;
}

function _normalise(dist) {
  let sum = 0;
  for (const p of dist.values()) sum += p;
  for (const [k, p] of dist) dist.set(k, p / sum);
  return dist;
}

/** Final margin of team1 and total rounds (value -> probability) from the given score, for a mean round log-odds. */
function _finalScoreDist(logOdds, score1, score2, sport) {
  const margins = new Map();
  const totals = new Map();
  for (const [x, w] of SKILL_NODES) {
    const r = 1 / (1 + Math.exp(-(logOdds + ROUND_SKILL_SPREAD * x)));
    // The rounds already played say which kind of map this is.
    let layer = new Map([[score1, w * r ** score1 * (1 - r) ** score2]]);
    for (let total = score1 + score2; layer.size && total <= MAX_ROUNDS; total++) {
      const next = new Map();
      for (const [a, p] of layer) {
        const b = total - a;
        if (_mapOver(a, b, sport)) {
          margins.set(a - b, (margins.get(a - b) || 0) + p);
          totals.set(total, (totals.get(total) || 0) + p);
          continue;
        }
        next.set(a + 1, (next.get(a + 1) || 0) + p * r);
        next.set(a, (next.get(a) || 0) + p * (1 - r));
      }
      layer = next;
    }
  }
  return { margins: _normalise(margins), totals: _normalise(totals) };
}

/** P(team1 covers `line`), bets returned on a whole line left out. */
function coverProb(margins, line) {
  let win = 0;
  let lose = 0;
  for (const [d, p] of margins) {
    if (d + line > 0) win += p;
    else if (d + line < 0) lose += p;
  }
  return win + lose > 0 ? win / (win + lose) : 0.5;
}

/** P(total rounds over `line`), bets returned on a whole line left out. */
const overProb = (totals, line) => coverProb(totals, -line);

// The mean round log-odds whose map-win chance from 0-0 is pMap.
function _roundLogOdds(pMap, sport) {
  let lo = -3;
  let hi = 3;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (coverProb(_finalScoreDist(mid, 0, 0, sport).margins, 0) < pMap) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

function _distForMap(pMap, opts) {
  const sport = opts.sport === 'valorant' ? 'valorant' : 'cs';
  const score1 = Math.max(0, Math.floor(Number(opts.score1) || 0));
  const score2 = Math.max(0, Math.floor(Number(opts.score2) || 0));
  const p = _clamp01(pMap);
  return _finalScoreDist(p === 0.5 ? 0 : _roundLogOdds(p, sport), score1, score2, sport);
}

function _meanSd(dist) {
  let mu = 0;
  let sq = 0;
  for (const [v, p] of dist) { mu += v * p; sq += v * v * p; }
  if (Math.abs(mu) < 1e-9) mu = 0; // rounding residue of an even map
  return { mu, sigma: Math.sqrt(Math.max(0, sq - mu * mu)) };
}

/**
 * Final round margin (team1 − team2) of a map given pMap + score atual.
 * @param {number} pMap   P(team1 ganha o mapa), from 0-0
 * @param {object} opts   { score1, score2, sport } rounds atuais (default 0,0)
 * @returns {{margins: Map<number, number>, mu: number, sigma: number}}
 */
function roundDiffParams(pMap, opts = {}) {
  const { margins } = _distForMap(pMap, opts);
  return { margins, ..._meanSd(margins) };
}

/**
 * Total rounds of a map given pMap + score atual (same args as roundDiffParams).
 * @returns {{totals: Map<number, number>, mu: number, sigma: number}}
 */
function roundTotalParams(pMap, opts = {}) {
  const { totals } = _distForMap(pMap, opts);
  return { totals, ..._meanSd(totals) };
}

/**
 * Scanner principal — varre handicap/total rounds (CS2 per-map).
 *
 * @param {object} args
 * @param {object} args.pinMarkets      { handicaps: [...], totals: [...], swap }
 *                                       handicaps[i].line é HOME perspective; swap=true reverte.
 * @param {number} args.pMap            P(team1 ganha o mapa)
 * @param {object} [args.score]         { score1, score2 } live rounds (default 0,0)
 * @param {number} [args.minEv=4]
 * @param {number} [args.maxEv=30]
 * @param {number} [args.minPmodel=0.50]
 * @param {number} [args.minOdd=1.50]
 * @param {number} [args.maxOdd=3.50]
 * @param {number} [args.maxPerMatch=3] cap top-K por EV
 * @param {boolean} [args.isLive=false]
 * @returns {Array} tips
 */
function scanCsRoundsMarkets({
  pinMarkets,
  pMap,
  score = {},
  minEv = 4, maxEv = 30,
  minPmodel = 0.50,
  minOdd = 1.50, maxOdd = 3.50,
  maxPerMatch = parseInt(process.env.CS_ROUNDS_MAX_PER_MATCH || '3', 10),
  isLive = false,
  sport = 'cs',
} = {}) {
  if (!pinMarkets || !Number.isFinite(pMap)) return [];
  const swap = !!pinMarkets.swap;
  const tips = [];
  const oddOk = (o) => Number.isFinite(o) && o >= minOdd && o <= maxOdd;

  const diffParams = roundDiffParams(pMap, { score1: score.score1, score2: score.score2, sport });
  const totalParams = roundTotalParams(pMap, { score1: score.score1, score2: score.score2, sport });

  // ── HANDICAP ROUNDS ──
  const handicaps = Array.isArray(pinMarkets.handicaps) ? pinMarkets.handicaps : [];
  for (const h of handicaps) {
    const lineRaw = Number(h.line);
    if (!Number.isFinite(lineRaw)) continue;
    // CS round handicaps típicas ±1.5..±13.5. Filtra ruído.
    if (Math.abs(lineRaw) > 18) continue;
    const lineT1 = swap ? -lineRaw : lineRaw;
    const oddT1 = Number(swap ? h.oddsAway : h.oddsHome);
    const oddT2 = Number(swap ? h.oddsHome : h.oddsAway);
    const pT1Raw = coverProb(diffParams.margins, lineT1);
    // Anchor toward the devigged line (<SPORT>_HANDICAP_ROUNDS_EDGE_SHRINK, default 0.3).
    const pT1 = anchorTwoWay(sport, 'handicap_rounds', pT1Raw, oddT1, oddT2);
    const pT2 = 1 - pT1;
    const fairT1 = devigTwoWay(oddT1, oddT2);
    const evT1 = _ev(pT1, oddT1);
    const evT2 = _ev(pT2, oddT2);
    if (Number.isFinite(evT1) && evT1 >= minEv && evT1 <= maxEv && pT1 >= minPmodel && oddOk(oddT1)) {
      tips.push({
        market: 'handicap_rounds', line: lineT1, side: 'team1',
        pModel: +pT1.toFixed(4), pModelRaw: +pT1Raw.toFixed(4),
        pImplied: fairT1 != null ? +fairT1.toFixed(4) : null,
        odd: +oddT1.toFixed(3), ev: +evT1.toFixed(2),
        label: `Handicap ${lineT1 >= 0 ? '+' : ''}${lineT1} rounds team1`,
        meta: { mu_diff: +diffParams.mu.toFixed(2), sigma_diff: +diffParams.sigma.toFixed(2) },
      });
    }
    if (Number.isFinite(evT2) && evT2 >= minEv && evT2 <= maxEv && pT2 >= minPmodel && oddOk(oddT2)) {
      const lineT2 = -lineT1;
      tips.push({
        market: 'handicap_rounds', line: lineT2, side: 'team2',
        pModel: +pT2.toFixed(4), pModelRaw: +(1 - pT1Raw).toFixed(4),
        pImplied: fairT1 != null ? +(1 - fairT1).toFixed(4) : null,
        odd: +oddT2.toFixed(3), ev: +evT2.toFixed(2),
        label: `Handicap ${lineT2 >= 0 ? '+' : ''}${lineT2} rounds team2`,
        meta: { mu_diff: +diffParams.mu.toFixed(2), sigma_diff: +diffParams.sigma.toFixed(2) },
      });
    }
  }

  // ── TOTAL ROUNDS ──
  const totals = Array.isArray(pinMarkets.totals) ? pinMarkets.totals : [];
  for (const t of totals) {
    const line = Number(t.line);
    if (!Number.isFinite(line)) continue;
    // CS round totals típicas 20.5..30.5. Filtra ruído.
    if (line < 12 || line > 36) continue;
    const oddOver = Number(t.oddsOver);
    const oddUnder = Number(t.oddsUnder);
    const pUnderRaw = 1 - overProb(totalParams.totals, line);
    const pUnder = anchorTwoWay(sport, 'total_rounds', pUnderRaw, oddUnder, oddOver);
    const pOver = 1 - pUnder;
    const fairUnder = devigTwoWay(oddUnder, oddOver);
    const overEv = _ev(pOver, oddOver);
    const underEv = _ev(pUnder, oddUnder);
    if (Number.isFinite(overEv) && overEv >= minEv && overEv <= maxEv && pOver >= minPmodel && oddOk(oddOver)) {
      tips.push({
        market: 'total_rounds', line, side: 'over',
        pModel: +pOver.toFixed(4), pModelRaw: +(1 - pUnderRaw).toFixed(4),
        pImplied: fairUnder != null ? +(1 - fairUnder).toFixed(4) : null,
        odd: +oddOver.toFixed(3), ev: +overEv.toFixed(2),
        label: `Over ${line} rounds`,
        meta: { mu_total: +totalParams.mu.toFixed(2), sigma_total: +totalParams.sigma.toFixed(2) },
      });
    }
    if (Number.isFinite(underEv) && underEv >= minEv && underEv <= maxEv && pUnder >= minPmodel && oddOk(oddUnder)) {
      tips.push({
        market: 'total_rounds', line, side: 'under',
        pModel: +pUnder.toFixed(4), pModelRaw: +pUnderRaw.toFixed(4),
        pImplied: fairUnder != null ? +fairUnder.toFixed(4) : null,
        odd: +oddUnder.toFixed(3), ev: +underEv.toFixed(2),
        label: `Under ${line} rounds`,
        meta: { mu_total: +totalParams.mu.toFixed(2), sigma_total: +totalParams.sigma.toFixed(2) },
      });
    }
  }

  // Dedup por (market, side, line) — Pinnacle pode listar mesma line múltiplas vezes.
  const byKey = new Map();
  for (const t of tips) {
    const k = `${t.market}|${t.side}|${t.line}`;
    const prev = byKey.get(k);
    if (!prev || (t.ev || 0) > (prev.ev || 0)) byKey.set(k, t);
  }
  const sorted = [...byKey.values()].sort((a, b) => (b.ev || 0) - (a.ev || 0));
  if (Number.isFinite(maxPerMatch) && maxPerMatch > 0 && sorted.length > maxPerMatch) {
    return sorted.slice(0, maxPerMatch);
  }
  return sorted;
}

// Prior weight (in maps) pulling a team's record on one map toward its record on all maps.
const MAP_PRIOR_MAPS = 10;
const _logit = p => Math.log(p / (1 - p));

/**
 * pMap for a known map: the series-derived pMap shifted by how much better (in log-odds) each team does on
 * this map than on its average map. Records shrink toward the team's overall rate, so a few maps barely move it.
 * Same idea as vlr-lab-read mapProbabilities (Val Lab), which also has round differentials; HLTV's
 * hltv_team_map_stats only gives win records, hence this win-rate-only form.
 * @param {number} pMap   P(team1 wins a map) from the series model
 * @param {{map:{wins,played}, overall:{wins,played}}} s1  team1 (s2: team2)
 */
function mapAdjustedPMap(pMap, s1, s2) {
  const tilt = (s) => {
    const ov = s?.overall?.played > 0 ? s.overall.wins / s.overall.played : 0.5;
    const ovC = Math.max(0.05, Math.min(0.95, ov));
    const m = s?.map || {};
    const onMap = ((m.wins || 0) + MAP_PRIOR_MAPS * ovC) / ((m.played || 0) + MAP_PRIOR_MAPS);
    return _logit(Math.max(0.05, Math.min(0.95, onMap))) - _logit(ovC);
  };
  const p = _clamp01(pMap);
  return _clamp01(1 / (1 + Math.exp(-(_logit(p) + tilt(s1) - tilt(s2)))));
}

module.exports = { scanCsRoundsMarkets, roundDiffParams, coverProb, roundTotalParams, overProb, mapAdjustedPMap };
