'use strict';
// Two tips in different markets can be the same bet. Football is the case the system
// emits: a home win (ML / 1X2_H) and home AH -0.5 win and lose together, and so do an
// away win and away AH -0.5. The football MT scanner stores the HOME line on both
// sides, so away -0.5 is saved as side=away, line +0.5 (match_id suffix ::lnP0.5).
// OU 2.5 from the ML path already goes through the MT path (totals, line 2.5) and is
// caught by the existing same-match/side dedup.

const { OFFERED_AS_REAL_SQL } = require('./auto-bet');

const _norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The pending real tip that would be the same bet as the one being recorded, if any.
 * @returns {{id:number, match_id:string, market_type:string, tip_participant:string}|null}
 */
function findSameOutcomePending(db, { sport, matchId, marketType, participant, team1, team2 }) {
  if (sport !== 'football') return null;
  const id = String(matchId || '');
  const base = id.split('::')[0];
  if (!base) return null;
  const market = String(marketType || 'ML').toUpperCase();

  const mt = id.match(/::mt::handicap::(home|away)::ln(N0\.5|P0\.5)$/);
  if (mt) {
    const side = mt[1] === 'home' && mt[2] === 'N0.5' ? 'home'
      : mt[1] === 'away' && mt[2] === 'P0.5' ? 'away' : null;
    if (!side) return null;
    const team = side === 'home' ? team1 : team2;
    return db.prepare(`
      SELECT id, match_id, market_type, tip_participant FROM tips
       WHERE sport = 'football' AND ${OFFERED_AS_REAL_SQL} AND COALESCE(archived, 0) = 0
         AND result IS NULL
         AND (match_id = ? OR match_id LIKE ?) AND match_id NOT LIKE '%::mt::%'
         AND upper(COALESCE(market_type, 'ML')) IN ('ML', ?)
       ORDER BY id DESC`
    ).all(base, `${base}::%`, side === 'home' ? '1X2_H' : '1X2_A')
      .find(r => _norm(r.tip_participant) === _norm(team)) || null;
  }

  if (id.includes('::mt::')) return null;
  const isHome = market === '1X2_H' || (market === 'ML' && _norm(participant) === _norm(team1));
  const isAway = market === '1X2_A' || (market === 'ML' && _norm(participant) === _norm(team2));
  if (!isHome && !isAway) return null;
  const twin = isHome ? `${base}::mt::handicap::home::lnN0.5` : `${base}::mt::handicap::away::lnP0.5`;
  return db.prepare(`
    SELECT id, match_id, market_type, tip_participant FROM tips
     WHERE sport = 'football' AND ${OFFERED_AS_REAL_SQL} AND COALESCE(archived, 0) = 0
       AND result IS NULL AND match_id = ?
     ORDER BY id DESC LIMIT 1`
  ).get(twin) || null;
}

module.exports = { findSameOutcomePending };
