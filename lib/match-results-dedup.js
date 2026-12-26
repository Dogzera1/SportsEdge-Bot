'use strict';
/**
 * match-results-dedup.js — read-side dedup of match_results for MODEL consumers
 * (Elo builders, feature extractors).
 *
 * The same real match is stored once per source that reported it:
 *   ps_<id> (PandaScore series) · <game>_ps_<id> (same PandaScore id, written by
 *   /sync-pandascore-results) · golgg_ (LoL series, date-only 23:00Z) ·
 *   hltv_ (CS series, date-only 03:00Z) · od_ (OpenDota, ONE ROW PER MAP) ·
 *   sackmann_/ta_/tw_ (tennis 2024, same matches, date-only).
 * Counting every copy inflates the effective K of Elo and leaks test rows into
 * train in the walk-forward extractors.
 *
 * NOT for settle: settle must find a result from any source, so it keeps
 * reading match_results raw.
 *
 * Rules (only ever drop a row in favour of a row from a DIFFERENT source):
 *   1. same source id under a <game>_ prefix (cs2_ps_1 ≡ ps_1), or under both ESPN tours (espn_atp_1 ≡ espn_wta_1:
 *      until June 2026 a combined event was stored once per tour) → keep one;
 *   2. series vs series: same order-invariant team pair, same winner, |Δt| ≤ 30h
 *      (date-only sources are up to −18h/+24h off the real end time). 1:1 —
 *      a kept row absorbs at most one row per other source, so two real series
 *      between the same teams on the same day stay two rows;
 *   3. map-level source (od_) vs series: a map row of the same pair ending in
 *      [series − 8h, series + 3h] is part of that series → dropped. Map rows
 *      without a covering series are kept (they are the only record).
 * Rows from the same source are never collapsed (Bo1 double round-robins, Tour
 * Finals RR + final between the same players are real distinct matches).
 */
const { tokenize, ORG_SUFFIX_TOKENS } = require('./name-match');

const HOUR_MS = 3600e3;
const SERIES_WINDOW_MS = 30 * HOUR_MS;
const MAP_BEFORE_MS = 8 * HOUR_MS;
const MAP_AFTER_MS = 3 * HOUR_MS;

// Canonical first: the source that is still ingesting and carries series score + league.
const SOURCE_PRIORITY = {
  lol: ['ps', 'golgg'],
  cs2: ['ps', 'hltv'],
  dota2: ['ps', 'od'],
  valorant: ['ps', 'vlr'],
  tennis: ['sackmann', 'ta', 'tw', 'espn'],
};
const MAP_LEVEL_SOURCES = { dota2: new Set(['od']) };

// One team under two names, teamKey -> teamKey. Only pairs checked series by series (same opponents, scores and end
// times in both sources). Not the sport's alias table: used here it made the Dota Elo worse (log-loss +0.0024
// ±0.0014, n=2,252, 2026-12-26).
const SAME_TEAM = {
  // OpenDota -> PandaScore: "LVL UP" / "Level UP", "Stray228 Team" / "Stray Team", "Rostik Club" / "Rostik999 Club"
  dota2: { lvlup: 'levelup', stray228: 'stray', rostik: 'rostik999' },
};

const GAME_ID_PREFIX = /^(?:lol|cs|cs2|dota2|valorant)_(?=[a-z]+_)/;
const ESPN_TOUR = /^espn_(?:atp|wta|tennis)_/;

function sourceOf(matchId) {
  const canonicalId = String(matchId || '').replace(GAME_ID_PREFIX, '').replace(ESPN_TOUR, 'espn_');
  const m = canonicalId.match(/^([a-z]+)_/);
  return { family: m ? m[1] : 'raw', canonicalId };
}

// Order-invariant identity: generic org suffixes ("Team", "Esports") dropped,
// roster markers ("Academy") kept — those are different teams.
function teamKey(name) {
  return tokenize(name).filter(t => !ORG_SUFFIX_TOKENS.has(t)).join('');
}

function parseResolvedAt(s) {
  let x = String(s || '').trim().replace(' ', 'T');
  if (x && !/[zZ]$|[+-]\d\d:?\d\d$/.test(x)) x += 'Z';
  return Date.parse(x);
}

/**
 * Returns an array parallel to `rows`: -1 for a kept row, else the index of the
 * kept row it duplicates. Rows need match_id, team1, team2, winner, resolved_at.
 */
function annotateDuplicates(rows, game) {
  const prio = SOURCE_PRIORITY[game] || [];
  const mapLevel = MAP_LEVEL_SOURCES[game] || new Set();
  const sameTeam = SAME_TEAM[game] || {};
  const keyOf = (name) => { const k = teamKey(name); return sameTeam[k] || k; };
  const dupOf = new Array(rows.length).fill(-1);
  const byCanonical = new Map();
  const byPair = new Map();

  rows.forEach((r, i) => {
    const { family, canonicalId } = sourceOf(r.match_id);
    if (byCanonical.has(canonicalId)) { dupOf[i] = byCanonical.get(canonicalId); return; }
    byCanonical.set(canonicalId, i);
    const t = parseResolvedAt(r.resolved_at);
    if (!Number.isFinite(t)) return;
    const pair = [keyOf(r.team1), keyOf(r.team2)].sort().join('|');
    const rank = prio.indexOf(family);
    const e = { i, family, t, rank: rank < 0 ? prio.length : rank, isMap: mapLevel.has(family),
      winner: keyOf(r.winner), absorbed: new Set() };
    if (!byPair.has(pair)) byPair.set(pair, []);
    byPair.get(pair).push(e);
  });

  for (const list of byPair.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.rank - b.rank) || (a.t - b.t));
    const kept = [];
    for (const e of list) {
      let host = null;
      for (const k of kept) {
        if (k.isMap || k.family === e.family) continue;
        if (e.isMap) {
          if (e.t >= k.t - MAP_BEFORE_MS && e.t <= k.t + MAP_AFTER_MS
              && (!host || Math.abs(k.t - e.t) < Math.abs(host.t - e.t))) host = k;
        } else if (k.winner === e.winner && !k.absorbed.has(e.family)
            && Math.abs(k.t - e.t) <= SERIES_WINDOW_MS
            && (!host || Math.abs(k.t - e.t) < Math.abs(host.t - e.t))) {
          host = k;
        }
      }
      if (!host) { kept.push(e); continue; }
      if (!e.isMap) host.absorbed.add(e.family);
      dupOf[e.i] = host.i;
    }
  }
  return dupOf;
}

/** Drops cross-source duplicates; preserves the input order of kept rows. */
// "<id>_MAP<N>" rows are per-map settle results (/ps-result, /cs-result) written for map tips:
// one map is not a match, so they never feed Elo/ML (would count one series 2-4 times).
const MAP_SETTLE_ID = /_MAP\d+$/;

function dedupMatchResults(rows, game) {
  const series = rows.filter(r => !MAP_SETTLE_ID.test(String(r.match_id || '')));
  const dupOf = annotateDuplicates(series, game);
  return series.filter((_, i) => dupOf[i] === -1);
}

module.exports = { dedupMatchResults, annotateDuplicates, sourceOf, teamKey, SOURCE_PRIORITY };
