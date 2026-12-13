'use strict';

/**
 * betby-markets.js — readable labels for the Betby market/outcome ids stored in betby_odds.
 * Betby uses Sportradar UOF ids; only ids seen in the auge pre-match snapshot (2026-12-13)
 * whose meaning is certain are listed. Anything else is returned raw with known=false.
 */

// outcome sets shared by many markets
const HDA = { 1: 'casa', 2: 'empate', 3: 'fora' };
const T12 = { 4: 'time 1', 5: 'time 2' };
const OU = { 12: 'over', 13: 'under' };
const HCP = { 1714: 'casa', 1715: 'fora' };
const HCP_T = { 1714: 'time 1', 1715: 'time 2' };
const DC = { 9: 'casa/empate', 10: 'casa/fora', 11: 'empate/fora' };
const YN = { 74: 'sim', 76: 'não' };

const MARKETS = {
  1: { name: '1X2', outcomes: HDA },
  10: { name: 'Dupla chance', outcomes: DC },
  11: { name: 'Empate anula', outcomes: { 4: 'casa', 5: 'fora' } },
  16: { name: 'Handicap', outcomes: HCP },
  18: { name: 'Total', outcomes: OU },
  60: { name: '1º tempo — 1X2', outcomes: HDA },
  64: { name: '1º tempo — empate anula', outcomes: { 4: 'casa', 5: 'fora' } },
  186: { name: 'Vencedor', outcomes: T12 },
  187: { name: 'Handicap de games', outcomes: HCP_T },
  188: { name: 'Handicap de sets', outcomes: HCP_T },
  189: { name: 'Total de games', outcomes: OU },
  202: { name: 'Set {setnr} — vencedor', outcomes: T12 },
  219: { name: 'Vencedor (com prorrogação)', outcomes: T12 },
  223: { name: 'Handicap (com prorrogação)', outcomes: HCP },
  225: { name: 'Total (com prorrogação)', outcomes: OU },
  237: { name: 'Handicap de pontos', outcomes: HCP_T },
  238: { name: 'Total de pontos', outcomes: OU },
  245: { name: 'Game {gamenr} — vencedor', outcomes: T12 },
  310: { name: 'Set {setnr} — total de pontos', outcomes: OU },
  314: { name: 'Total de sets', outcomes: OU },
  327: { name: 'Handicap de mapas', outcomes: HCP_T },
  328: { name: 'Total de mapas', outcomes: OU },
  330: { name: 'Mapa {mapnr} — vencedor', outcomes: T12 },
  331: { name: 'Mapa {mapnr} — handicap de rounds', outcomes: HCP_T },
  332: { name: 'Mapa {mapnr} — total de rounds', outcomes: OU },
  340: { name: 'Vencedor (com super over)', outcomes: T12 },
  406: { name: 'Vencedor (com prorrogação e pênaltis)', outcomes: T12 },
  911: { name: 'Luta vai à decisão', outcomes: YN },
};

function parseSpec(spec) {
  const out = {};
  for (const part of String(spec || '').split('|')) {
    const [k, v] = part.split('=');
    if (k && v != null) out[k] = v;
  }
  return out;
}

function describe(marketId, specifier, outcomeId) {
  const spec = parseSpec(specifier);
  const line = spec.total ?? spec.hcp ?? null;
  const m = MARKETS[marketId];
  if (!m) return { market: `mercado ${marketId}`, line, outcome: String(outcomeId), known: false };
  const name = m.name.replace(/\{(\w+)\}/g, (_, k) => spec[k] ?? '?');
  return { market: name, line, outcome: m.outcomes[outcomeId] || String(outcomeId), known: true };
}

module.exports = { describe, MARKETS };
