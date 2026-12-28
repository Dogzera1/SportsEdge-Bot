'use strict';

/**
 * football-live-fair.js — estimated fair chances of a football game in play, for the side panel (lib/auge-assist).
 * Start: Pinnacle's closing 1X2 (or handicap, where it opens no 1X2) and main total without the margin, turned into
 * expected goals per side. Then the minute and the score, through lib/football-live-model. An estimate for paper bets, never a signal: it has been
 * tested against results, not against live prices.
 *
 * Test (2026-12-28, 512 games of 13-27/12 the curve never saw): goals still to come at 85' 0.38 predicted x 0.35 real,
 * where time left / 90 gives 0.17; chances of 44% and 85% came true 43% and 82% of the time.
 */

const { predictFootballLive } = require('./football-live-model');
const { resolveMatchup, pinnacleLegs, closingOdds } = require('./fair-close');
const { devigEnsemble } = require('./devig');

// Share of a game's goals scored after each minute (20,205 goals, Aug-Nov 2026, ESPN), added time included.
const GOALS_LEFT = [[0, 1], [5, 0.962], [10, 0.913], [15, 0.870], [20, 0.825], [25, 0.777], [30, 0.734], [35, 0.689],
  [40, 0.641], [45, 0.591], [46, 0.550], [50, 0.512], [55, 0.453], [60, 0.398], [65, 0.344], [70, 0.289], [75, 0.234],
  [80, 0.179], [85, 0.125], [90, 0.067]];
const HALF_TIME_LEFT = 0.559;
// Outside this range a small error in the estimate is a large one in the odd.
const MIN_P = 0.03;
const MAX_TOTAL_LINE = 5.5; // the live model's last one
const MAX_HANDICAP = 1.25; // its handicaps stop at 1.5
const WOMEN = /\bwom[ae]n|\bfem[ie]n|\bnwsl\b|\bwsl\b/i;

function goalsLeft({ minute, halfTime }) {
  if (halfTime) return HALF_TIME_LEFT;
  const at = Math.max(0, minute - 0.5); // "67'" is the 67th minute being played
  const i = Math.max(1, GOALS_LEFT.findIndex(([m]) => m >= at));
  const [[m0, f0], [m1, f1]] = [GOALS_LEFT[i - 1], GOALS_LEFT[i]];
  return f0 + ((f1 - f0) * (at - m0)) / (m1 - m0);
}

/**
 * Two-way chance at any Asian line from the chances at half lines: a whole line refunds, a quarter line is half on each
 * side. harder: which way the line moves against the bet (+1 for an over, -1 for a handicap).
 */
function _asianChance(at, line, harder) {
  const parts = (Number.isInteger(line * 2) ? [line] : [line - 0.25, line + 0.25])
    .map((l) => (Number.isInteger(l) ? [at(l + harder / 2), 1 - at(l - harder / 2)] : [at(l), 1 - at(l)]));
  const [win, lose] = [0, 1].map((k) => parts.reduce((s, x) => s + x[k], 0));
  return win / (win + lose);
}
const _overChance = (ou, line) => _asianChance((l) => (l < 0 ? 1 : ou[l.toFixed(1)].over), line, 1);
const _homeCovers = (ah, line) => _asianChance((l) => ah[l.toFixed(1)].home, line, -1);

/**
 * Expected goals of each side that reproduce the closing prices: a grid search that narrows seven times.
 * close: { total: { line, p } } with { result: [home, draw, away] } or { handicap: { line, p } }, home's line.
 */
function expectedGoals({ result, handicap, total: main }) {
  const winnerErr = result ? (m) => (m.pH - result[0]) ** 2 + (m.pD - result[1]) ** 2 + (m.pA - result[2]) ** 2
    : (m) => (_homeCovers(m.markets.ah, handicap.line) - handicap.p) ** 2;
  let best = { err: Infinity, total: 2.7, share: 0.5 };
  let [dTotal, dShare] = [1.6, 0.4];
  for (let round = 0; round < 7; round++) {
    const from = best;
    for (let i = -3; i <= 3; i++) {
      for (let j = -3; j <= 3; j++) {
        const total = from.total + (dTotal * i) / 3, share = from.share + (dShare * j) / 3;
        if (total < 0.4 || total > 7 || share < 0.03 || share > 0.97) continue;
        const m = predictFootballLive({ lamH: total * share, lamA: total * (1 - share), elapsed: 0 });
        const err = winnerErr(m) + (_overChance(m.markets.ou, main.line) - main.p) ** 2;
        if (err < best.err) best = { err, total, share };
      }
    }
    dTotal /= 2.2;
    dShare /= 2.2;
  }
  return { home: best.total * best.share, away: best.total * (1 - best.share) };
}

/** Pinnacle's close of a game from another feed → { home, away } expected goals as that feed orders them, or a reason. */
function closingStrength(db, { matchId, team1, team2, league, startAt }) {
  const women = WOMEN.test(league || '');
  const mu = resolveMatchup(db, { sport: women ? 'football_women' : 'football', matchId, team1, team2, startAt });
  const event = mu && db.prepare('SELECT league, start_at FROM pinnacle_events WHERE matchup_id = ?').get(mu.matchupId);
  // A club's men and women share the name.
  if (!event || WOMEN.test(event.league || '') !== women) return { reason: 'not_on_pinnacle' };
  const probs = (kind, side, line) => {
    const { type, legs } = pinnacleLegs({ kind, side, line, threeWay: true, swapped: false });
    const close = closingOdds(db, mu.matchupId, 0, type, legs, event.start_at);
    return close && devigEnsemble(close.odds)?.probs;
  };
  // The most balanced line is the main one: the others carry more margin.
  const mainLine = (type, side, pick, [min, max]) => db.prepare(`SELECT DISTINCT line FROM pinnacle_odds
    WHERE matchup_id = ? AND period = 0 AND type = ? AND side = ? AND line BETWEEN ? AND ?`)
    .all(mu.matchupId, type, side, min, max)
    .map(({ line }) => ({ line, p: probs(type, pick, line)?.[0] })).filter((t) => t.p)
    .sort((a, b) => Math.abs(a.p - 0.5) - Math.abs(b.p - 0.5))[0];
  const total = mainLine('total', 'over', 'over', [1, 5]);
  const result = probs('moneyline', 'team1', null);
  const handicap = result ? null : mainLine('spread', 'home', 'team1', [-MAX_HANDICAP, MAX_HANDICAP]);
  if (!total || !(result || handicap)) return { reason: 'no_price' };
  const goals = expectedGoals({ result, handicap, total });
  return mu.swapped ? { home: goals.away, away: goals.home } : goals;
}

/** Why a game's state cannot be estimated, or null. state: lib/live-games football `state`. */
function _blocked(state) {
  if (!state || state.interrupted) return 'interrupted';
  if (state.redCards > 0) return 'red_card'; // the side a man down scored 30 where 73 were expected
  if (state.goalsListed !== state.goals[0] + state.goals[1]) return 'score_unsure';
  if (!state.halfTime && !(state.minute >= 1)) return 'no_clock';
  if (state.minute >= 90) return 'added_time'; // nobody knows how much is left
  return null;
}

/** → { selections: [{ key, market, side, line, group, pick, pFair }] } or { reason, selections: [] }. */
function liveSelections(db, game) {
  const blocked = _blocked(game.state);
  if (blocked) return { reason: blocked, selections: [] };
  const strength = closingStrength(db, game);
  if (strength.reason) return { reason: strength.reason, selections: [] };
  const [scoreH, scoreA] = game.state.goals;
  const m = predictFootballLive({ lamH: strength.home, lamA: strength.away, scoreH, scoreA,
    elapsed: 90 * (1 - goalsLeft(game.state)) });
  const { team1, team2 } = game;
  const all = [
    ['moneyline', 'team1', null, 'Vencedor', team1, m.pH], ['moneyline', 'draw', null, 'Vencedor', 'Empate', m.pD],
    ['moneyline', 'team2', null, 'Vencedor', team2, m.pA],
    ['double_chance', 'team1_draw', null, 'Dupla chance', `${team1} ou empate`, m.pH + m.pD],
    ['double_chance', 'team2_draw', null, 'Dupla chance', `${team2} ou empate`, m.pA + m.pD],
    ['double_chance', 'team1_team2', null, 'Dupla chance', `${team1} ou ${team2}`, m.pH + m.pA],
  ];
  for (let line = scoreH + scoreA + 0.5; line <= MAX_TOTAL_LINE; line++) {
    const { over, under } = m.markets.ou[line.toFixed(1)];
    all.push(['total', 'over', line, 'Total de gols', `Mais de ${line}`, over],
      ['total', 'under', line, 'Total de gols', `Menos de ${line}`, under]);
  }
  if (!(scoreH && scoreA)) {
    all.push(['btts', 'yes', null, 'Ambos marcam', 'Sim', m.markets.btts.yes],
      ['btts', 'no', null, 'Ambos marcam', 'Não', m.markets.btts.no]);
  }
  return { selections: all.filter(([, , , , , p]) => p >= MIN_P && p <= 1 - MIN_P)
    .map(([market, side, line, group, pick, pFair]) => ({ key: `live|${market}|${line ?? ''}|${side}`, market, side, line,
      group, pick, pFair })) };
}

module.exports = { liveSelections, closingStrength, expectedGoals, goalsLeft, WOMEN };
