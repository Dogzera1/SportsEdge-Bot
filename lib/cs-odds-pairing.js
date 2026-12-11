'use strict';

/**
 * cs-odds-pairing.js — pairs a Lab match with Pinnacle and auge.bet odds for the CS and Valorant Lab headers.
 * Display-only: never feeds tips, EV gates or stakes.
 * "Same match" = both teams match and kickoff within ±6h. The CS defaults are CS_ALIASES name matching and the
 * auge lookup; Valorant passes its own `same` and no auge, and pairs by names alone when there is no kickoff.
 */

const { nameMatches } = require('./name-match');
const { CS_ALIASES } = require('./esports-aliases');
const { devigEnsemble } = require('./devig');
const { findMatchOdds } = require('./betby-odds');

const KICKOFF_TOLERANCE_MS = 6 * 3600 * 1000;

const csSame = (a, b) => nameMatches(a, b, { aliases: CS_ALIASES }).match;

const pinnacleMatchupId = (id) => {
  const hit = /^pin_valorant_(\d+)$/.exec(String(id || '')) || /^(\d+)$/.exec(String(id || ''));
  return hit ? Number(hit[1]) : null;
};

// Without a kickoff (VLR's upcoming list has none) pairing falls back to team names only.
function findPinnacle(pinMatches, { team1, team2, startAt }, { same = csSame } = {}) {
  const start = startAt == null ? NaN : Date.parse(startAt);
  const useTime = Number.isFinite(start);
  for (const m of pinMatches || []) {
    if (!/pinnacle/i.test(m?.odds?.bookmaker || '')) continue;
    if (useTime && !(Math.abs(Date.parse(m.time) - start) <= KICKOFF_TOLERANCE_MS)) continue;
    const o1 = parseFloat(m.odds.t1);
    const o2 = parseFloat(m.odds.t2);
    if (!(o1 > 1 && o2 > 1)) continue;
    const matchupId = pinnacleMatchupId(m.id);
    // swap: our team1 is Pinnacle's away side, so handicap lines must be flipped by the caller.
    if (same(m.team1, team1) && same(m.team2, team2)) {
      return { t1: o1, t2: o2, fetchedAt: m.odds._fetchedAt, matchupId, swap: false, time: m.time };
    }
    if (same(m.team1, team2) && same(m.team2, team1)) {
      return { t1: o2, t2: o1, fetchedAt: m.odds._fetchedAt, matchupId, swap: true, time: m.time };
    }
  }
  return null;
}

const vsFair = (odd, p) => (p == null ? null : Math.round((odd * p - 1) * 1000) / 10);

// augeLookup: null skips auge entirely (Valorant has no betby coverage); undefined keeps the CS default.
async function oddsBlock({ pinMatches, team1, team2, startAt, same = csSame,
  augeLookup = (a, b, s) => findMatchOdds('auge', 'cs', a, b, s) }) {
  const pinnacle = findPinnacle(pinMatches, { team1, team2, startAt }, { same });
  const dv = pinnacle ? devigEnsemble([pinnacle.t1, pinnacle.t2]) : null;
  const fair = dv?.probs ? { p1: dv.probs[0], p2: dv.probs[1] } : null;
  let hit = null;
  if (augeLookup) {
    try {
      hit = await augeLookup(team1, team2, startAt);
    } catch (_) {
      hit = null; // auge down/blocked: header shows Pinnacle only
    }
  }
  const auge = hit && hit.t1 > 1 && hit.t2 > 1
    ? { t1: hit.t1, t2: hit.t2, vsFairPct1: vsFair(hit.t1, fair?.p1), vsFairPct2: vsFair(hit.t2, fair?.p2) }
    : null;
  return { pinnacle, fair, auge };
}

const isBettable = (block) => !!(block?.pinnacle || block?.auge);

module.exports = { findPinnacle, oddsBlock, isBettable };
