'use strict';

/**
 * cs-odds-pairing.js — pairs an HLTV match with Pinnacle (/cs-matches cache) and auge.bet odds
 * for the CS Lab header. Display-only: never feeds tips, EV gates or stakes.
 * "Same match" = both teams match (CS_ALIASES) and kickoff within ±6h.
 */

const { nameMatches } = require('./name-match');
const { CS_ALIASES } = require('./esports-aliases');
const { devigEnsemble } = require('./devig');
const { findMatchOdds } = require('./betby-odds');

const KICKOFF_TOLERANCE_MS = 6 * 3600 * 1000;

const same = (a, b) => nameMatches(a, b, { aliases: CS_ALIASES }).match;

function findPinnacle(pinMatches, { team1, team2, startAt }) {
  const start = Date.parse(startAt);
  if (!Number.isFinite(start)) return null;
  for (const m of pinMatches || []) {
    if (!/pinnacle/i.test(m?.odds?.bookmaker || '')) continue;
    if (!(Math.abs(Date.parse(m.time) - start) <= KICKOFF_TOLERANCE_MS)) continue;
    const o1 = parseFloat(m.odds.t1);
    const o2 = parseFloat(m.odds.t2);
    if (!(o1 > 1 && o2 > 1)) continue;
    if (same(m.team1, team1) && same(m.team2, team2)) return { t1: o1, t2: o2, fetchedAt: m.odds._fetchedAt };
    if (same(m.team1, team2) && same(m.team2, team1)) return { t1: o2, t2: o1, fetchedAt: m.odds._fetchedAt };
  }
  return null;
}

const vsFair = (odd, p) => (p == null ? null : Math.round((odd * p - 1) * 1000) / 10);

async function oddsBlock({ pinMatches, team1, team2, startAt,
  augeLookup = (a, b, s) => findMatchOdds('auge', 'cs', a, b, s) }) {
  const pinnacle = findPinnacle(pinMatches, { team1, team2, startAt });
  const dv = pinnacle ? devigEnsemble([pinnacle.t1, pinnacle.t2]) : null;
  const fair = dv?.probs ? { p1: dv.probs[0], p2: dv.probs[1] } : null;
  let hit = null;
  try {
    hit = await augeLookup(team1, team2, startAt);
  } catch (_) {
    hit = null; // auge down/blocked: header shows Pinnacle only
  }
  const auge = hit && hit.t1 > 1 && hit.t2 > 1
    ? { t1: hit.t1, t2: hit.t2, vsFairPct1: vsFair(hit.t1, fair?.p1), vsFairPct2: vsFair(hit.t2, fair?.p2) }
    : null;
  return { pinnacle: pinnacle && { t1: pinnacle.t1, t2: pinnacle.t2 }, fair, auge };
}

const isBettable = (block) => !!(block?.pinnacle || block?.auge);

module.exports = { findPinnacle, oddsBlock, isBettable };
