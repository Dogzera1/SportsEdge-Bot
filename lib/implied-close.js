'use strict';

/**
 * implied-close.js — fair closing probability of a line Pinnacle had taken down before the start, worked out from the
 * lines it still offered.
 *
 * Pinnacle mostly drops a line because the market moved, so a CLV counted only on the lines that survived is biased
 * (football totals, 22/12 to 02/01: +3.8% on the survivors, -4.1% with the rest; handball goes the other way).
 *
 * Checked on 4,193 lines dropped while another stayed up, against their last real price: bias under 0.6pp (handball
 * handicap -1.2pp, n=22), mean error 3-4pp, which includes the move that made Pinnacle drop the line.
 *
 * Football and hockey: two Poisson scores fitted to the 1X2, handicap and total still up. Basketball and handball:
 * a normal around the nearest line of the same market. Anything else returns null.
 */

const { devigEnsemble } = require('./devig');

const MAX_GOALS = 13;
const MAX_FIT_ERROR = 0.02;
// Standard deviation of the final total and margin, in points or goals.
const SPREAD_OF = { basket: { total: 18, spread: 12.5 }, handball: { total: 7.5, spread: 6 } };
// A normal is only trusted near the line it was read from.
const MAX_SD_AWAY = 0.5;

const _poisson = (mean) => {
  const p = [Math.exp(-mean)];
  for (let i = 1; i <= MAX_GOALS; i++) p[i] = p[i - 1] * mean / i;
  return p;
};

/** Chance to win and to lose a bet on a whole or half line; the rest is a push. Handicaps are the home side's. */
function _winLose([home, away], { type, side, line }) {
  const h = _poisson(home), a = _poisson(away);
  let win = 0, lose = 0;
  for (let i = 0; i <= MAX_GOALS; i++) {
    for (let j = 0; j <= MAX_GOALS; j++) {
      const diff = type === 'total' ? i + j - line : type === 'spread' ? i - j + line : 0;
      let by = side === 'over' || side === 'home' ? diff : -diff;
      if (type === 'moneyline') by = side === 'draw' ? (i === j ? 1 : -1) : (side === 'home' ? i - j : j - i) || -1;
      if (by > 0) win += h[i] * a[j]; else if (by < 0) lose += h[i] * a[j];
    }
  }
  return [win, lose];
}

/** Fair probability in the sense of a fair odd: 1/p breaks even, with pushes and half-stakes of quarter lines. */
function _goalsProb(means, bet) {
  const quarter = bet.line != null && !Number.isInteger(bet.line * 2);
  const parts = (quarter ? [-0.25, 0.25] : [0]).map((d) => _winLose(means, { ...bet, line: bet.line + d }));
  const win = parts.reduce((s, p) => s + p[0], 0), lose = parts.reduce((s, p) => s + p[1], 0);
  return win / (win + lose);
}

function _fitGoals(quotes, start) {
  const error = (means) => quotes.reduce((s, q) => s + (_goalsProb(means, q) - q.p) ** 2, 0);
  let best = start, bestError = error(start);
  for (let step = 0.4; step > 0.008; step /= 2) {
    for (let moved = true; moved;) {
      moved = false;
      for (const [dh, da] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
        const means = [best[0] + dh, best[1] + da];
        if (Math.min(...means) < 0.1) continue;
        const e = error(means);
        if (e < bestError - 1e-12) { best = means; bestError = e; moved = true; }
      }
    }
  }
  return Math.sqrt(bestError / quotes.length) <= MAX_FIT_ERROR ? best : null;
}

const _cdf = (z) => {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const e = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const tail = e * Math.exp(-z * z / 2) / 2;
  return z > 0 ? 1 - tail : tail;
};

/** Fair probability of over / home on `line` when the same bet at `quote.line` is worth `quote.p`. */
function _normalProb(quote, line, sd) {
  // Over wins above the line, the home side above minus the handicap.
  const sign = quote.type === 'total' ? -1 : 1;
  const prob = (mean, at) => {
    const edge = mean + sign * at, half = Number.isInteger(at) ? 0.5 : 0;
    const win = _cdf((edge - half) / sd), lose = _cdf((-edge - half) / sd);
    return win / (win + lose);
  };
  let lo = -sign * quote.line - 4 * sd, hi = -sign * quote.line + 4 * sd;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (prob(mid, quote.line) < quote.p) lo = mid; else hi = mid;
  }
  return prob((lo + hi) / 2, line);
}

/** Complete markets at `atIso` as { type, line, side, p }; handicap lines are the home side's. */
function openQuotes(db, matchupId, period, atIso) {
  const rows = db.prepare(`SELECT type, side, line, odd FROM pinnacle_odds WHERE matchup_id = ? AND period = ?
    AND type IN ('moneyline', 'spread', 'total') AND captured_at <= ? ORDER BY captured_at, rowid`)
    .all(matchupId, period, atIso);
  const markets = new Map();
  for (const r of rows) {
    const line = r.type === 'moneyline' ? null : r.type === 'spread' && r.side === 'away' ? 0 - r.line : r.line;
    const key = `${r.type}|${line}`;
    if (!markets.has(key)) markets.set(key, { type: r.type, line, odds: {} });
    markets.get(key).odds[r.side] = r.odd;
  }
  const quotes = [];
  for (const { type, line, odds } of markets.values()) {
    const sides = type === 'total' ? ['over', 'under'] : type === 'spread' ? ['home', 'away']
      : 'draw' in odds ? ['home', 'draw', 'away'] : ['home', 'away'];
    const probs = devigEnsemble(sides.map((s) => odds[s]))?.probs;
    // One side is enough for a two-way market: the other is its complement.
    const kept = probs ? (sides.length === 3 ? sides : sides.slice(0, 1)) : [];
    kept.forEach((side, i) => quotes.push({ type, line, side, p: probs[i] }));
  }
  return quotes;
}

/**
 * Fair probability of a spread or total pick from the other open quotes, or null when they do not pin it down.
 * bet: { type: 'spread'|'total', side: 'home'|'away'|'over'|'under', line } with the home side's handicap.
 */
function impliedProb(sport, quotes, bet) {
  const others = quotes.filter((q) => !(q.type === bet.type && q.line === bet.line));
  const second = bet.side === 'away' || bet.side === 'under';
  let p = null;
  if (sport === 'football' || sport === 'hockey') {
    const threeWay = others.some((q) => q.side === 'draw') || others.some((q) => q.type === 'spread');
    const usable = others.filter((q) => q.type !== 'moneyline' || others.some((x) => x.side === 'draw'));
    if (!threeWay || !usable.some((q) => q.type === 'total')) return null;
    const means = _fitGoals(usable, sport === 'hockey' ? [3, 2.8] : [1.5, 1.2]);
    p = means && _goalsProb(means, { type: bet.type, line: bet.line, side: bet.type === 'total' ? 'over' : 'home' });
  } else if (SPREAD_OF[sport]) {
    const sd = SPREAD_OF[sport][bet.type];
    const near = others.filter((q) => q.type === bet.type && Math.abs(q.line - bet.line) <= MAX_SD_AWAY * sd)
      .sort((a, b) => Math.abs(a.line - bet.line) - Math.abs(b.line - bet.line))[0];
    p = near ? _normalProb(near, bet.line, sd) : null;
  }
  return p == null ? null : second ? 1 - p : p;
}

module.exports = { openQuotes, impliedProb };
