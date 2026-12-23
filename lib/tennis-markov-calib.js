'use strict';

/**
 * tennis-markov-calib.js — calibration of the points model (tennis-markov-model) in games handicap and total games.
 *
 *   logit(p) = a + b * logit(pModel), for one side of the line; the other side is 1 - p.
 *
 * The model is fed with 2024 serve stats and treats points as independent, so it is overconfident (b < 1) and sees
 * about one game too many per match (a < 0 for over). Fitted on 1,063 matches of Apr-Dec 2026; fitted on one half
 * of the year it beat the previous curves on the other half, both ways (log-loss handicap 0.70 -> 0.62 and
 * 0.71 -> 0.65; totals 0.73 -> 0.65 and 0.70 -> 0.69). Those curves were fitted per side on selected tips, and over +
 * under added up to 0.71-1.00. A fit of its own for best of five did not hold from one Slam to the next.
 *
 * Disable via TENNIS_MARKOV_CALIB_DISABLED=true.
 */

const FITTED_AT = '2026-12-23';
const PARAMS = {
  handicapGames: { side: 'home', a: 0, b: 0.50, nMatches: 1063 },
  totalGames: { side: 'over', a: -0.15, b: 0.70, nMatches: 1063 },
};

/**
 * @param {number} pRaw    P do Markov (0-1)
 * @param {string} market  'handicapGames' | 'totalGames'
 * @param {object} opts
 * @param {string} opts.side 'home'|'away'|'over'|'under'
 * @returns {number} calibrated p (pRaw for a market without calibration)
 */
function applyMarkovCalib(pRaw, market, { side }) {
  const c = PARAMS[market];
  if (!c || !Number.isFinite(pRaw) || pRaw < 0 || pRaw > 1) return pRaw;
  if (/^(1|true|yes)$/i.test(String(process.env.TENNIS_MARKOV_CALIB_DISABLED || ''))) return pRaw;
  const p = Math.max(0.001, Math.min(0.999, pRaw));
  const sign = side === c.side ? 1 : -1;
  return 1 / (1 + Math.exp(-(sign * c.a + c.b * Math.log(p / (1 - p)))));
}

function getCalibMeta() {
  return { fittedAt: FITTED_AT, markets: PARAMS };
}

module.exports = { applyMarkovCalib, getCalibMeta };
