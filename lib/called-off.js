'use strict';

/**
 * Voids the open shadow tips of football games ESPN lists as postponed or canceled (lib/espn-soccer onCalledOff);
 * without it they wait for the stuck-tip limits, 8 to 14 days. Real tips are left alone: each book has its own rule on
 * how long a postponed game stays valid.
 */

const { log } = require('./utils');

const MAX_KICKOFF_GAP_DAYS = 0.25; // the same pair meets again within the season

// Women's rows carry the ESPN names; the men's carry Pinnacle's, paired as the settle does.
const SCOPES = {
  football_women: {
    sports: ['football_women'],
    samePair: (tip, game) => tip.team1 === game.home.trim() && tip.team2 === game.away.trim(),
  },
  football: {
    sports: ['football', 'football_svs'],
    // The league check keeps U19, reserve and women's games, which share the club names, out of it.
    samePair: (tip, game) => require('./espn-soccer').hasResultSource(tip.league)
      && require('./football-poisson-trained').pairOrientation(tip.team1, tip.team2, game.home, game.away) != null,
  },
};

function voidCalledOff(db, games, scope) {
  if (!games.length) return 0;
  const { sports, samePair } = SCOPES[scope];
  const slots = sports.map(() => '?').join(',');
  const near = `result IS NULL AND sport IN (${slots})
    AND ABS(julianday(match_start_at) - julianday(?)) < ${MAX_KICKOFF_GAP_DAYS}`;
  const openMt = db.prepare(`SELECT id, team1, team2, league FROM market_tips_shadow WHERE ${near}`);
  const openMl = db.prepare(`SELECT id, participant1 AS team1, participant2 AS team2, event_name AS league FROM tips
    WHERE is_shadow = 1 AND ${near}`);
  // No void_reason: the dashboard reads it as "no score source".
  const voidMt = db.prepare(`UPDATE market_tips_shadow SET result = 'void', profit_units = 0,
      settled_at = datetime('now'), meta_json = json_set(COALESCE(meta_json, '{}'), '$.called_off', 1)
    WHERE id = ? AND result IS NULL`);
  const voidMl = db.prepare(`UPDATE tips SET result = 'void', profit_reais = 0, settled_at = datetime('now')
    WHERE id = ? AND result IS NULL`);
  let voided = 0;
  for (const game of games) {
    for (const [open, upd, table] of [[openMt, voidMt, 'market_tips_shadow'], [openMl, voidMl, 'tips']]) {
      for (const tip of open.all(...sports, game.startIso).filter((r) => samePair(r, game))) {
        voided += upd.run(tip.id).changes;
        log('INFO', 'CALLED-OFF', `${table}#${tip.id} ${tip.team1} x ${tip.team2}: void, game postponed or canceled`);
      }
    }
  }
  return voided;
}

module.exports = { voidCalledOff };
