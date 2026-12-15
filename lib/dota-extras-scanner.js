'use strict';

/**
 * dota-extras-scanner.js — total kills por mapa (over/under) no Dota2, além de ML/handicap.
 *
 * Pricing: Normal sobre a distribuição real de kills por mapa pro (DEFAULTS abaixo).
 *
 * Essas médias são defaults conservadores. Idealmente cada pricing é ajustado
 * pela intensidade prevista da série (draft aggressive vs late-scale). Por ora,
 * usamos defaults globais — logShadow captura CLV pra calibrar depois.
 *
 * Integra com /odds-markets?period=N (1..5 = map N) pra buscar linhas Pinnacle.
 */

// 2026-05-06 FIX: usar devigEnsemble (auto power/Shin) — Dota extras
// (kills) tem variância alta entre lados; multiplicativo enviesava
// EV em underdog longshot.
const { devigEnsemble } = require('./devig');
const { applyEdgeShrink, resolveShrink } = require('./edge-shrink');

// Fitted 2026-12-15 to 598 pro maps on OpenDota (since 2026-11-10): median 55 kills, P(over 49.5)=0.639,
// P(over 54.5)=0.515, P(over 58.5)=0.423. The old mean of 50 put every Pinnacle line (49.5-58.5) on the Under.
const DEFAULTS = {
  KILLS_MEAN: 55,
  KILLS_STD: 16,
};

// Approx Φ(z) = (1 + erf(z/√2))/2. erf aprox Abramowitz-Stegun 7.1.26.
function _erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741,
        a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}
function _normCdf(x, mu, sigma) {
  const z = (x - mu) / (sigma || 1);
  return 0.5 * (1 + _erf(z / Math.SQRT2));
}

function _ev(pModel, odd) {
  if (!Number.isFinite(pModel) || !Number.isFinite(odd) || odd <= 1) return null;
  return (pModel * odd - 1) * 100;
}

function _dejuice2way(a, b) {
  const r = devigEnsemble(a, b);
  return r ? { pA: r.p1, pB: r.p2 } : null;
}

/**
 * Classifica o tipo de total pelo valor da linha (heurística):
 *   - ≤ 5.5  → total de mapas da série (já tratado por scanMarkets genérico)
 *   - 15-99  → total de kills por mapa
 * Pinnacle Dota separa por period: period=1..5 é MAP N (só kills; não há mercado de duração).
 */
function _classifyLine(line) {
  const L = Number(line);
  if (!Number.isFinite(L)) return null;
  if (L <= 5.5) return 'maps';
  if (L >= 15 && L <= 99) return 'kills';
  return null;
}

/**
 * Varre totals de mapa N (period=1..5) pra achar tips de kills over/under.
 *
 * @param {object} args
 * @param {Array}  args.totals  — [{ line, oddsOver, oddsUnder, period }]
 * @param {number} args.mapNumber — map N (1..5)
 * @param {object} [args.tuning] — { killsMean, killsStd }
 * @param {number} [args.minEv=4]
 * @returns {Array<{market, line, side, pModel, pImplied, odd, ev, label, mapNumber}>}
 */
function scanKills({ totals, mapNumber, tuning = {}, minEv = 4 }) {
  const mu  = Number(tuning.killsMean) || DEFAULTS.KILLS_MEAN;
  const sig = Number(tuning.killsStd)  || DEFAULTS.KILLS_STD;
  const tips = [];
  for (const t of (totals || [])) {
    if (_classifyLine(t.line) !== 'kills') continue;
    const pUnderRaw = _normCdf(Number(t.line), mu, sig);
    const dj = _dejuice2way(t.oddsOver, t.oddsUnder);
    // Static kills mean ignores the matchup, so anchor toward the devigged line (DOTA2_TOTALKILLS_EDGE_SHRINK).
    const pUnder = applyEdgeShrink(pUnderRaw, dj?.pB, resolveShrink('totalKills', process.env, 'dota2'));
    const pOver  = 1 - pUnder;
    const evO = _ev(pOver,  t.oddsOver);
    const evU = _ev(pUnder, t.oddsUnder);
    if (evO != null && evO >= minEv) {
      tips.push({
        market: 'totalKills', line: t.line, side: 'over', mapNumber,
        pModel: +pOver.toFixed(4), pModelRaw: +(1 - pUnderRaw).toFixed(4),
        pImplied: dj ? +dj.pA.toFixed(4) : null,
        odd: t.oddsOver, ev: +evO.toFixed(2),
        label: `Over ${t.line} kills (map ${mapNumber})`,
      });
    }
    if (evU != null && evU >= minEv) {
      tips.push({
        market: 'totalKills', line: t.line, side: 'under', mapNumber,
        pModel: +pUnder.toFixed(4), pModelRaw: +pUnderRaw.toFixed(4),
        pImplied: dj ? +dj.pB.toFixed(4) : null,
        odd: t.oddsUnder, ev: +evU.toFixed(2),
        label: `Under ${t.line} kills (map ${mapNumber})`,
      });
    }
  }
  return tips;
}

module.exports = { scanKills, DEFAULTS };
