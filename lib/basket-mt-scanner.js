'use strict';

/**
 * basket-mt-scanner.js — varre Pinnacle totals + handicaps NBA contra
 * trained model (μ_total, σ_total, μ_margin, σ_margin) via Normal CDF.
 *
 * NBA totals/margins são aproximadamente normais (CLT — soma de muitas posses).
 * σ é estável entre matchups: ~18 pts (total) / ~13 pts (margin) — bem
 * documentado. Pricing fica:
 *   P(over X)   = 1 - Φ((X - μ_total) / σ_total)
 *   P(team1 cover line) = 1 - Φ((-line - μ_margin) / σ_margin)
 *   P(team2 cover -line) = 1 - P(team1 cover line)
 *
 * Convention storage (esports scanner pattern, NÃO football):
 *   side='team1' → line stored as team1's perspective
 *   side='team2' → line stored as team2's perspective (= -team1's line)
 * Settlement em market-tips-shadow usa essa convenção (team1Diff + line > 0).
 *
 * Uso:
 *   const { scanBasketMarkets } = require('./basket-mt-scanner');
 *   const tips = scanBasketMarkets({
 *     pinMarkets: { handicaps, totals, swap },
 *     trainedMarkets: { totalMu, totalSigma, marginMu, marginSigma },
 *     minEv: 5, maxEv: 25, minPmodel: 0.50,
 *     minOdd: 1.50, maxOdd: 3.50,
 *   });
 */

// Standard normal CDF via Abramowitz & Stegun 7.1.26 erf approx (~7e-8 precision).
function _normalCdf(z) {
  if (!Number.isFinite(z)) return 0.5;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

const { anchorTwoWay } = require('./edge-shrink');

function _ev(pModel, odd) {
  if (!Number.isFinite(pModel) || !Number.isFinite(odd) || odd <= 1) return null;
  return (pModel * odd - 1) * 100;
}

function scanBasketMarkets({
  pinMarkets,
  trainedMarkets,
  minEv = 5, maxEv = 25,
  minPmodel = 0.50,
  minOdd = 1.50, maxOdd = 3.50,
  // 2026-05-06 FIX: cap por match. Antes basket era único MT scanner sem
  // limite — slate NBA com 10 totals + 5 spreads × 2 sides = até 30 tips
  // num único jogo, gerava correlação cruzada e overstaking.
  // Default 3 (top-K por EV). 0 = unlimited.
  maxPerMatch = parseInt(process.env.BASKET_MT_MAX_PER_MATCH || '3', 10),
} = {}) {
  if (!pinMarkets || !trainedMarkets) return [];
  const { totalMu, totalSigma, marginMu, marginSigma } = trainedMarkets;
  if (!Number.isFinite(totalMu) || !Number.isFinite(totalSigma) || totalSigma <= 0) return [];
  if (!Number.isFinite(marginMu) || !Number.isFinite(marginSigma) || marginSigma <= 0) return [];
  const swap = !!pinMarkets.swap;
  const tips = [];
  const oddOk = (o) => Number.isFinite(o) && o >= minOdd && o <= maxOdd;

  // ── TOTALS (Over/Under N.5 pontos) ──
  // Totals são simétricos — swap não afeta.
  const totals = Array.isArray(pinMarkets.totals) ? pinMarkets.totals : [];
  for (const t of totals) {
    const line = Number(t.line);
    if (!Number.isFinite(line)) continue;
    // NBA lines tipo 200-260; filtra ruído (ex: spreads vazando).
    if (line < 150 || line > 320) continue;
    const oddOver = Number(t.oddsOver);
    const oddUnder = Number(t.oddsUnder);
    const z = (line - totalMu) / totalSigma;
    const pUnderRaw = _normalCdf(z);
    const pOverRaw = 1 - pUnderRaw;
    const pOver = anchorTwoWay('basket', 'total', pOverRaw, oddOver, oddUnder);
    const pUnder = anchorTwoWay('basket', 'total', pUnderRaw, oddUnder, oddOver);
    const overEv = _ev(pOver, oddOver);
    const underEv = _ev(pUnder, oddUnder);
    // 2026-05-22: pModelRaw = pModel (basket sem isotonic — mig 117 audit cross-sport).
    if (Number.isFinite(overEv) && overEv >= minEv && overEv <= maxEv && pOver >= minPmodel && oddOk(oddOver)) {
      tips.push({
        market: 'total', line, side: 'over',
        pModel: +pOver.toFixed(4),
        pModelRaw: +pOverRaw.toFixed(4),
        pImplied: oddOver > 1 ? +(1 / oddOver).toFixed(4) : null,
        odd: +oddOver.toFixed(3), ev: +overEv.toFixed(2),
        label: `Over ${line} pts`,
      });
    }
    if (Number.isFinite(underEv) && underEv >= minEv && underEv <= maxEv && pUnder >= minPmodel && oddOk(oddUnder)) {
      tips.push({
        market: 'total', line, side: 'under',
        pModel: +pUnder.toFixed(4),
        pModelRaw: +pUnderRaw.toFixed(4),
        pImplied: oddUnder > 1 ? +(1 / oddUnder).toFixed(4) : null,
        odd: +oddUnder.toFixed(3), ev: +underEv.toFixed(2),
        label: `Under ${line} pts`,
      });
    }
  }

  // ── HANDICAPS (Point Spread) ──
  // Pinnacle row: line é HOME handicap (negativo = home favorito). swap=true
  // reorienta home/away pra team1/team2 do caller.
  // Convention storage: cada side guarda line da SUA perspectiva.
  //   team1 com line=L → covers se team1 - team2 > -L
  //   team2 com line=-L → covers se team2 - team1 > L (= team1 - team2 < -L)
  const handicaps = Array.isArray(pinMarkets.handicaps) ? pinMarkets.handicaps : [];
  for (const h of handicaps) {
    const lineRaw = Number(h.line);
    if (!Number.isFinite(lineRaw)) continue;
    // NBA spreads tipicamente -1.5 a -15.5; filtra outliers.
    if (Math.abs(lineRaw) > 25) continue;
    const lineT1 = swap ? -lineRaw : lineRaw;
    const oddT1 = Number(swap ? h.oddsAway : h.oddsHome);
    const oddT2 = Number(swap ? h.oddsHome : h.oddsAway);

    // P(team1 covers lineT1) = P(margin > -lineT1) = 1 - Φ((-lineT1 - μ) / σ)
    const zT1 = (-lineT1 - marginMu) / marginSigma;
    const pT1Raw = 1 - _normalCdf(zT1);
    const pT2Raw = 1 - pT1Raw;
    const pT1 = anchorTwoWay('basket', 'handicap', pT1Raw, oddT1, oddT2);
    const pT2 = anchorTwoWay('basket', 'handicap', pT2Raw, oddT2, oddT1);

    const evT1 = _ev(pT1, oddT1);
    const evT2 = _ev(pT2, oddT2);

    if (Number.isFinite(evT1) && evT1 >= minEv && evT1 <= maxEv && pT1 >= minPmodel && oddOk(oddT1)) {
      tips.push({
        market: 'handicap', line: lineT1, side: 'team1',
        pModel: +pT1.toFixed(4),
        pModelRaw: +pT1Raw.toFixed(4),
        pImplied: oddT1 > 1 ? +(1 / oddT1).toFixed(4) : null,
        odd: +oddT1.toFixed(3), ev: +evT1.toFixed(2),
        label: `Handicap ${lineT1 >= 0 ? '+' : ''}${lineT1} team1`,
      });
    }
    if (Number.isFinite(evT2) && evT2 >= minEv && evT2 <= maxEv && pT2 >= minPmodel && oddOk(oddT2)) {
      const lineT2 = -lineT1;
      tips.push({
        market: 'handicap', line: lineT2, side: 'team2',
        pModel: +pT2.toFixed(4),
        pModelRaw: +pT2Raw.toFixed(4),
        pImplied: oddT2 > 1 ? +(1 / oddT2).toFixed(4) : null,
        odd: +oddT2.toFixed(3), ev: +evT2.toFixed(2),
        label: `Handicap ${lineT2 >= 0 ? '+' : ''}${lineT2} team2`,
      });
    }
  }

  // Dedup por (market, side, line) — Pinnacle pode listar mesma linha múltiplas vezes.
  const byKey = new Map();
  for (const t of tips) {
    const k = `${t.market}|${t.side}|${t.line}`;
    const prev = byKey.get(k);
    if (!prev || (t.ev || 0) > (prev.ev || 0)) byKey.set(k, t);
  }
  const sorted = [...byKey.values()].sort((a, b) => (b.ev || 0) - (a.ev || 0));
  // 2026-05-06 FIX: maxPerMatch slice top-K por EV.
  if (Number.isFinite(maxPerMatch) && maxPerMatch > 0 && sorted.length > maxPerMatch) {
    return sorted.slice(0, maxPerMatch);
  }
  return sorted;
}

/**
 * Per-quarter scanner: extrai handicap + total NBA period 1..4 (Q1..Q4).
 * Pinnacle expõe quarter markets com mesma estrutura (spread + total).
 *
 * Math:
 *   μ_quarter ≈ μ_full / 4 (scoring evenly distributed assumption)
 *   σ_quarter ≈ σ_full / 2 (CLT — quarter variance ≈ full × 1/4 → σ × sqrt(1/4))
 *
 * Pra Q1 especificamente, μ é tipicamente +1-2% acima da média per quarter
 * (teams start higher pace), mas first-order approximation suficiente em
 * shadow eval. Refinar pós-30d com bias detection per quarter.
 *
 * @param {object} args                    igual scanBasketMarkets +
 * @param {number} args.quarter            1, 2, 3, 4 (NBA standard)
 * @returns {Array} tips com market='total_q<N>' / 'handicap_q<N>'
 */
function scanBasketQuartersMarkets(args = {}) {
  const { quarter, trainedMarkets, ...rest } = args;
  if (!Number.isFinite(quarter) || quarter < 1 || quarter > 4) return [];
  if (!trainedMarkets) return [];
  const { totalMu, totalSigma, marginMu, marginSigma } = trainedMarkets;
  // Scale μ/σ pra escopo do quarter.
  const scaledTrained = {
    totalMu: totalMu / 4,
    totalSigma: totalSigma / 2,
    marginMu: marginMu / 4,
    marginSigma: marginSigma / 2,
  };
  // Filter line ranges typical Q1 totals 50-70 (vs full 200-260).
  // Override do scanner default em rest via line range não trivial — vamos
  // post-filter ao invés de mexer em scanBasketMarkets.
  const baseTips = scanBasketMarkets({ ...rest, trainedMarkets: scaledTrained });
  // Re-label markets pra Q-specific + filtra ranges NBA quarter.
  const out = [];
  for (const t of baseTips) {
    if (t.market === 'total') {
      // Quarter totals 35-75 typical.
      if (t.line < 35 || t.line > 75) continue;
      out.push({ ...t, market: `total_q${quarter}`, label: t.label.replace('pts', `pts Q${quarter}`) });
    } else if (t.market === 'handicap') {
      // Quarter spreads ±0.5..±10.5 typical.
      if (Math.abs(t.line) > 10.5) continue;
      out.push({ ...t, market: `handicap_q${quarter}`, label: t.label + ` Q${quarter}` });
    }
  }
  return out;
}

module.exports = { scanBasketMarkets, scanBasketQuartersMarkets, _normalCdf };
