'use strict';
/**
 * dota-match-predict.js — Display-only Dota match predictor.
 * prob = Elo of lib/dota-ml, the one behind the pre-match tip. Draft is a SEPARATE read (WR), not in the number.
 * DISPLAY-ONLY: must not feed stake/EV/Kelly.
 */
const { getDotaElo } = require('./dota-ml');
const { getDraftMatchupFactor } = require('./dota-hero-features');

function predictMatch(db, { team1, team2, side = 'blue', draft = null } = {}) {
  const blueTeam = (side === 'blue') ? team1 : team2;
  const redTeam  = (side === 'blue') ? team2 : team1;

  let pEloBlue = null, eloConf = 0, ratingBlue = null, ratingRed = null;
  if (blueTeam && redTeam) {
    const e = getDotaElo(db, blueTeam, redTeam);
    if (e.weight > 0) { pEloBlue = e.p1; eloConf = e.weight; ratingBlue = e.elo1; ratingRed = e.elo2; }
  }

  const probBlue = pEloBlue ?? 0.5;
  const probTeam1 = (side === 'blue') ? probBlue : (1 - probBlue);

  // Draft READ (separate from the prob).
  let draftRead = null;
  if (draft && Array.isArray(draft.blue) && draft.blue.length > 0) {
    const f = getDraftMatchupFactor(db, draft.blue, draft.red || []);
    if (f) draftRead = { blueWR: f.blueWR, redWR: f.redWR, factor: f.factor };
  }

  let confidence, label;
  if (pEloBlue !== null) { confidence = eloConf; label = eloConf > 0.6 ? 'forte' : 'lean'; }
  else { confidence = 0.2; label = 'lean fraco'; }

  return {
    prob: +probTeam1.toFixed(4), probBlue: +probBlue.toFixed(4),
    components: {
      elo: pEloBlue !== null ? { pBlue: +pEloBlue.toFixed(4), confidence: +eloConf.toFixed(2), ratingBlue, ratingRed } : null,
      draft: draftRead,
    },
    confidence: +confidence.toFixed(2), label,
  };
}
module.exports = { predictMatch };
