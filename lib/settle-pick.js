'use strict';
// Win/loss of a moneyline pick against a result row's winner, shared by every settle path.
// Before, each path called "win if the pick matches the winner, otherwise LOSS", so any
// team spelled differently by the results feed (NAVI / Natus Vincere, LA / Los Angeles,
// Leganes / Leganés) was settled as a loss even when it won. Now a loss requires the
// winner to be recognised as the OTHER team of the tip; anything else is quarantined.

const { nameMatches } = require('./name-match');

const DRAW_RE = /^(draw|empate|x)$/i;

// Results feeds abbreviate "Los Angeles" (ESPN "LA Clippers") while Pinnacle spells it out.
const _BASKET_PREFIXES = [[/^la\s+/i, 'los angeles '], [/^ny\s+/i, 'new york ']];

function _basketCanon(s) {
  let out = String(s || '').trim();
  for (const [re, rep] of _BASKET_PREFIXES) out = out.replace(re, rep);
  return out;
}

/** Same team for this sport, using that sport's alias tables. Returns nameMatches' shape. */
function sportNameMatch(sport, a, b) {
  const sp = String(sport || '').toLowerCase();
  if (sp === 'football') return require('./football-poisson-trained').footballNameMatch(a, b);
  if (sp === 'tennis') {
    const ok = require('./tennis-match').tennisSinglePlayerNameMatch(a, b);
    return { match: ok, score: ok ? 1 : 0, method: ok ? 'tennis' : 'none' };
  }
  if (sp === 'dota' || sp === 'dota2' || sp === 'valorant') {
    const { expandAlias } = require(sp === 'valorant' ? './valorant-team-aliases' : './dota-team-aliases');
    return nameMatches(expandAlias(a), expandAlias(b));
  }
  if (sp === 'lol' || sp === 'esports' || sp === 'cs' || sp === 'cs2') {
    const { LOL_ALIASES, CS_ALIASES } = require('./esports-aliases');
    return nameMatches(a, b, { aliases: sp === 'cs' || sp === 'cs2' ? CS_ALIASES : LOL_ALIASES });
  }
  if (sp === 'basket') return nameMatches(_basketCanon(a), _basketCanon(b));
  return nameMatches(a, b);
}

const _isTeam = (sport, a, b) => {
  const r = sportNameMatch(sport, a, b);
  return r.match && r.method !== 'substring_weak';
};

/** Is result row (r1, r2) the game of (t1, t2)? Either order; both teams must match. */
function isSamePair(sport, t1, t2, r1, r2) {
  return (_isTeam(sport, t1, r1) && _isTeam(sport, t2, r2)) || (_isTeam(sport, t1, r2) && _isTeam(sport, t2, r1));
}

/**
 * @returns {{result: 'win'|'loss'|null, method: string, score: number}}
 *   result null = quarantine (pick or winner not recognised, or a weak substring hit).
 */
function decidePickResult(sport, pick, winner, team1, team2) {
  const w = sportNameMatch(sport, pick, winner);
  if (w.match) return { result: 'win', method: w.method, score: w.score };
  if (w.method === 'substring_weak') return { result: null, method: w.method, score: w.score };

  const same = (a, b) => sportNameMatch(sport, a, b).match;
  const pickIs1 = same(pick, team1);
  const pickIs2 = same(pick, team2);
  const winIs1 = same(winner, team1);
  const winIs2 = same(winner, team2);
  const lost = (pickIs1 && !pickIs2 && winIs2 && !winIs1) || (pickIs2 && !pickIs1 && winIs1 && !winIs2);
  if (lost) return { result: 'loss', method: 'other_team', score: 1 };
  // Football ML is 1X2: a draw loses a team pick, and a team win loses a draw pick. Football only: elsewhere a
  // draw usually refunds a moneyline (MMA), so it stays in quarantine for a manual call.
  if (String(sport || '').toLowerCase() === 'football') {
    const isDraw = (s) => DRAW_RE.test(String(s || '').trim());
    if (isDraw(winner) && isDraw(pick)) return { result: 'win', method: 'draw', score: 1 };
    if (isDraw(winner) && (pickIs1 !== pickIs2)) return { result: 'loss', method: 'draw', score: 1 };
    if (isDraw(pick) && (winIs1 !== winIs2)) return { result: 'loss', method: 'draw', score: 1 };
  }
  return { result: null, method: 'unmatched', score: 0 };
}

/**
 * Football markets decided by the score, not by who won (draw, over/under, both teams to score).
 * Same shape as decidePickResult; null when the market is another one or the score is unreadable.
 */
function footballScoreResult(marketType, score) {
  const s = String(score || '').match(/^\s*(\d+)\s*-\s*(\d+)\s*$/);
  if (!s) return null;
  const g1 = Number(s[1]), g2 = Number(s[2]);
  const mkt = String(marketType || '').toUpperCase();
  const as = (result) => ({ result, method: 'score', score: 1 });
  if (mkt === '1X2_D' || mkt === 'DRAW') return as(g1 === g2 ? 'win' : 'loss');
  if (mkt === 'BTTS_YES' || mkt === 'BTTS_NO') return as((g1 > 0 && g2 > 0) === (mkt === 'BTTS_YES') ? 'win' : 'loss');
  const ou = mkt.match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
  if (!ou) return null;
  const diff = g1 + g2 - Number(ou[2]);
  if (diff === 0) return as('void');
  return as((diff > 0) === (ou[1] === 'OVER') ? 'win' : 'loss');
}

const _MAP_SPORTS = new Set(['esports', 'lol', 'dota2', 'cs', 'cs2', 'valorant']);

/** Map a tip is about: MAPn_WINNER, or an ML tip on a "..._MAPn" match id. Null for a series/match tip. */
function _tipMap(sport, tip) {
  if (!_MAP_SPORTS.has(sport)) return null;
  const m = /^MAP(\d+)_WINNER$/i.exec(tip.market_type || '') || /_MAP(\d+)(?:$|_|::)/.exec(tip.match_id || '');
  return m ? Number(m[1]) : null;
}

/**
 * Outcome of a winner-type tip (ML, 1X2, MAPn_WINNER, football score markets) against a result row: the one rule set
 * of /settle, the sweep cron and /admin/run-settle, which had drifted (only some voided a tennis retirement or kept a
 * map tip away from the series winner).
 * @param {number|null} perMapN — map whose winner `winner` is; null when it is the series/match winner
 * @returns {{result: 'win'|'loss'|'void'|null, method: string, score: number}} null = leave pending
 */
function settleOutcome({ sport, tip, winner, score, perMapN = null }) {
  const { TENNIS_NOT_COMPLETED_RE, tennisMatchNotCompleted, classifyMapTipSettle } = require('./market-tips-shadow');
  const scoreStr = String(score || '').trim();
  if (TENNIS_NOT_COMPLETED_RE.test(scoreStr) || (sport === 'tennis' && tennisMatchNotCompleted(scoreStr))) {
    return { result: 'void', method: 'walkover_void', score: 1 };
  }
  const mapN = _tipMap(sport, tip);
  if (mapN) {
    const map = classifyMapTipSettle(mapN, scoreStr, perMapN);
    if (map.voidReason) return { result: 'void', method: map.voidReason, score: 1 };
    if (!map.eligible) return { result: null, method: 'needs_per_map_result', score: 0 };
  }
  return (sport === 'football' && footballScoreResult(tip.market_type, scoreStr))
    || decidePickResult(sport, tip.tip_participant, winner, tip.participant1, tip.participant2);
}

/** tip_settlement_audit row of one settled tip. */
function auditSettlement(db, { tipId, sport, result, profit, reason, source }) {
  db.prepare(`INSERT INTO tip_settlement_audit
    (tip_id, sport, prev_result, new_result, prev_profit_reais, new_profit_reais, actor, reason, source)
    VALUES (?, ?, NULL, ?, NULL, ?, 'system', ?, ?)`).run(tipId, sport, result, profit, reason, source);
}

module.exports = {
  decidePickResult, footballScoreResult, sportNameMatch, isSamePair, settleOutcome, auditSettlement,
};
