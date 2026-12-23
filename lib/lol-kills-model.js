'use strict';
const { anchorTwoWay, devigTwoWay } = require('./edge-shrink');

/**
 * lol-kills-model.js — total kills per map in LoL pro.
 *
 * Kills follow a negative binomial: with the best mean available, real maps still vary by ~8-10 kills against
 * the 5.7 of a Poisson. Fitted on 6,200 maps of 2025, tested on 6,200 of 2026 (Oracle's Elixir):
 *   centre — the league's last 100 maps (oracleselixir-features.recentLeagueKills) moved by ROSTER_WEIGHT of the
 *            gap to the two rosters' own averages, which on their own overshoot (each extra kill was worth 0.5);
 *   spread — DISPERSION;
 *   live   — LIVE_CURVE, from 2026 only: maps have more kills before minute 15 every quarter, and the recent fit
 *            beat the 2025 one on the second half of 2026. Oracle's Elixir gives kills at 15 min and at the end;
 *            between them the curve assumes a constant kill rate over the real map lengths, so only minute 15 is
 *            checked against real maps.
 */

const ROSTER_WEIGHT = 0.20;
const DISPERSION = 22;

// Real / predicted kills by map of the series (2025; 2026 agrees within ±2%).
const MAP_FACTOR = { 1: 0.99, 2: 1.035, 3: 0.98, 4: 0.95, 5: 0.90 };

// [minute, share of the map's kills still to come, dispersion of those kills] in maps that get that far.
const LIVE_CURVE = [[0, 1, DISPERSION], [15, 0.692, 13], [20, 0.471, 6], [25, 0.292, 2.6], [30, 0.188, 1.6],
  [35, 0.141, 1.3], [40, 0.119, 1.3]];

// P(k) of a negative binomial with mean m and dispersion r (variance m + m²/r), for k = 0..n.
function _nbPmfUpTo(n, m, r) {
  const out = [Math.pow(r / (r + m), r)];
  for (let k = 1; k <= n; k++) out.push(out[k - 1] * ((k - 1 + r) / k) * (m / (r + m)));
  return out;
}

/** Over/under/push of the map's final total: `have` kills on the board plus the ones still to come. */
function _lineProbs(line, have, mean, r) {
  const need = line - have;
  if (need < 0) return { over: 1, under: 0, push: 0 };
  const pmf = _nbPmfUpTo(Math.floor(need), mean, r);
  const push = Number.isInteger(need) ? pmf[need] : 0;
  const upTo = pmf.reduce((s, p) => s + p, 0);
  return { over: 1 - upTo, under: upTo - push, push };
}

function _pricer(have, mean, r) {
  const p = (line, side) => +_lineProbs(line, have, mean, r)[side].toFixed(4);
  return { pOver: (line) => p(line, 'over'), pUnder: (line) => p(line, 'under'), pPush: (line) => p(line, 'push') };
}

function _liveCurveAt(minute) {
  const next = LIVE_CURVE.findIndex(([m]) => m > minute);
  if (next < 0) return LIVE_CURVE[LIVE_CURVE.length - 1].slice(1);
  const [m0, share0, r0] = LIVE_CURVE[next - 1];
  const [m1, share1, r1] = LIVE_CURVE[next];
  const f = (minute - m0) / (m1 - m0);
  return [share0 + f * (share1 - share0), r0 + f * (r1 - r0)];
}

/**
 * Soma kills médios per-player. Cada jogador tem kills (média per-game últimos 60d).
 * @param {object} rosterStats — output de getTeamRosterStats
 * @returns {number|null} soma kills média ou null se sample insuficiente
 */
function _sumRosterKills(rosterStats) {
  if (!rosterStats || !rosterStats.roster) return null;
  let sum = 0, count = 0;
  for (const pos of Object.values(rosterStats.roster)) {
    if (pos && Number.isFinite(pos.kills)) { sum += pos.kills; count++; }
  }
  if (count < 3) return null; // precisa pelo menos 3 jogadores com stats
  // Se faltam 1-2 players, extrapola pra 5 (médias do que tem)
  if (count < 5) sum = sum * (5 / count);
  return sum;
}

/**
 * Predict total kills per map.
 * @param {object} t1Stats — getTeamRosterStats(team1)
 * @param {object} t2Stats — getTeamRosterStats(team2)
 * @param {object} opts
 * @param {number} opts.leagueKills — recentLeagueKills(team1, team2); without it there is no prediction
 * @param {number} [opts.mapIndex] — map of the series (1-5)
 * @param {number} [opts.bestOf] — only picks a LOL_KILLS_MAP{N}_BO{bestOf}_FACTOR override
 * @returns {object|null} { lambda, leagueKills, pOver, pUnder, pPush, confidence } ou null
 */
function predictMapKills(t1Stats, t2Stats, { leagueKills, mapIndex, bestOf } = {}) {
  const k1 = _sumRosterKills(t1Stats);
  const k2 = _sumRosterKills(t2Stats);
  if (k1 == null || k2 == null || !Number.isFinite(leagueKills)) return null;
  const rosters = k1 + k2;
  if (rosters < 10 || rosters > 60) return null; // out-of-distribution = unreliable

  const envFactor = [`LOL_KILLS_MAP${mapIndex}_BO${bestOf}_FACTOR`, `LOL_KILLS_MAP${mapIndex}_FACTOR`]
    .map((key) => parseFloat(process.env[key])).find(Number.isFinite);
  const mean = (leagueKills + ROSTER_WEIGHT * (rosters - leagueKills)) * (envFactor ?? MAP_FACTOR[mapIndex] ?? 1);

  // Confidence baseado em variance dos KDAs (rosters mais consistentes = previsão mais firme)
  const v1 = t1Stats.kdaVar ?? 1;
  const v2 = t2Stats.kdaVar ?? 1;
  const conf = Math.max(0.3, Math.min(0.9, 1 - (v1 + v2) / 8));

  return { lambda: +mean.toFixed(2), leagueKills, ..._pricer(0, mean, DISPERSION), confidence: +conf.toFixed(2) };
}

/**
 * Same, with the map running: kills on the board plus the ones still to come at this minute.
 * @param {object} liveState — { gameTimeSeconds, currentKillsTotal }
 * @returns {object|null} { lambda (still to come), lambdaFull, pOver, pUnder, ... }
 */
function predictMapKillsLive(t1Stats, t2Stats, opts = {}, liveState = {}) {
  const baseline = predictMapKills(t1Stats, t2Stats, opts);
  if (!baseline) return null;

  const { gameTimeSeconds, currentKillsTotal } = liveState;
  if (!Number.isFinite(gameTimeSeconds) || gameTimeSeconds < 0) return null;
  if (!Number.isFinite(currentKillsTotal) || currentKillsTotal < 0) return null;

  const [share, dispersion] = _liveCurveAt(gameTimeSeconds / 60);
  const toCome = baseline.lambda * share;
  return {
    lambda: +toCome.toFixed(2),
    lambdaFull: baseline.lambda,
    currentKills: currentKillsTotal,
    gameTimeSeconds,
    isLive: true,
    leagueKills: baseline.leagueKills,
    ..._pricer(currentKillsTotal, toCome, dispersion),
    confidence: baseline.confidence,
  };
}

/**
 * Scan pinnacle totals e retorna tips de kills com EV positivo.
 * @param {object} args { pinTotals, predict, minEv = 5, minPModel = 0.55 }
 * @returns {Array} tips
 */
function scanKillsMarkets({ pinTotals, predict, minEv = 5, maxEv = 30, minPModel = 0.55, maxPModel = 0.90, minOdd = 1.50, maxOdd = 3.50 } = {}) {
  // BUG FIX (audit 2026-04-25): o modelo
  // pode discordar fortemente de Pinnacle line quando matchup é atypical (rosters
  // atualizados não capturados em OE, meta shift, etc). EV >30% ou pModel >90% =
  // modelo discordando demais de Pinnacle = red-flag de overconfidence.
  // Cap default: maxEv=30, maxPModel=0.90.
  if (!Array.isArray(pinTotals) || !predict) return [];
  const tips = [];
  for (const t of pinTotals) {
    const line = parseFloat(t.line ?? t.points);
    const oddOver = parseFloat(t.oddsOver ?? t.over);
    const oddUnder = parseFloat(t.oddsUnder ?? t.under);
    if (!Number.isFinite(line)) continue;

    if (Number.isFinite(oddOver) && oddOver >= minOdd && oddOver <= maxOdd) {
      const pRaw = predict.pOver(line);
      // Anchor toward the devigged line (LOL_TOTAL_KILLS_EDGE_SHRINK, default 0.3) before every gate.
      const p = anchorTwoWay('lol', 'total_kills', pRaw, oddOver, oddUnder);
      if (p >= minPModel && p <= maxPModel) {
        const ev = (p * oddOver - 1) * 100;
        if (ev >= minEv && ev <= maxEv) {
          tips.push({
            market: 'total_kills', side: 'over', line, odd: oddOver,
            pModel: p, pModelRaw: pRaw, pImplied: devigTwoWay(oddOver, oddUnder) ?? 1 / oddOver, ev: +ev.toFixed(2),
            label: `Over ${line} kills`,
          });
        }
      }
    }
    if (Number.isFinite(oddUnder) && oddUnder >= minOdd && oddUnder <= maxOdd) {
      const pRaw = predict.pUnder(line);
      const p = anchorTwoWay('lol', 'total_kills', pRaw, oddUnder, oddOver);
      if (p >= minPModel && p <= maxPModel) {
        const ev = (p * oddUnder - 1) * 100;
        if (ev >= minEv && ev <= maxEv) {
          tips.push({
            market: 'total_kills', side: 'under', line, odd: oddUnder,
            pModel: p, pModelRaw: pRaw, pImplied: devigTwoWay(oddUnder, oddOver) ?? 1 / oddUnder, ev: +ev.toFixed(2),
            label: `Under ${line} kills`,
          });
        }
      }
    }
  }
  return tips.sort((a, b) => b.ev - a.ev);
}

module.exports = { predictMapKills, predictMapKillsLive, scanKillsMarkets };
