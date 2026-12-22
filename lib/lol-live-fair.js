'use strict';

/**
 * lol-live-fair.js — fair / minimum odd from the Pinnacle live line (LoL and CS2), and the move tracker
 * that decides when the admin gets a DM (designs: docs/superpowers/specs/2026-12-09-lol-live-fair-odds-design.md,
 * 2026-12-09-cs-live-fair-odds-design.md). File name kept from the LoL-only version.
 *
 * Differs from lib/soft-vs-sharp.js: there is no soft-book price here. The user bets manually on a BR
 * book and compares its price against the minimum odd we send; soft-vs-sharp needs scraped soft odds.
 * The margin uses the same env convention (SOFT_VS_SHARP_MIN_EV_<SPORT> → SOFT_VS_SHARP_MIN_EV → 3%).
 *
 * Pure and synchronous (no I/O) → unit-testable.
 */

const { devigEnsemble } = require('./devig');

const MIN_ODD = 1.20;
const MAX_ODD = 5.00;
const MOVE_THRESHOLD_PP = 5;
// A bigger jump between two reads (2-3 min apart) is a round/map already decided: by the alert the BR
// books have repriced or suspended, so it is not bettable (fnatic x PCIFIC map 1: +60pp, 2026-12-14).
const MAX_MOVE_PP = 25;
// At the decider the series line is the map line (same bet); alerting both doubled the exposure.
const DECIDER_GAP_PP = 3;
const MAX_FUTURE_SKEW_MS = 2 * 60000;
// isFresh accepts 2 × this: Pinnacle's CDN copy (15 min) + the CS list cache (3 min), rounded up.
const LIST_REFRESH_MIN = 10;
// A match missing from the live list (feed error → [], moneyline briefly suspended) keeps its state
// this long; dropping it at once would let an already-alerted market alert again mid-match.
const RETAIN_GRACE_MS = 30 * 60000;

// PandaScore match-id prefix per sport, as the settle endpoints expect it (/ps-result, /cs-result).
const PS_ID_PREFIX = { lol: 'ps_', cs: 'cs_ps_' };

function _minEvPct(env, sport) {
  const n = parseFloat(env[`SOFT_VS_SHARP_MIN_EV_${sport.toUpperCase()}`] ?? env.SOFT_VS_SHARP_MIN_EV);
  return Number.isFinite(n) ? n : 3;
}

function _minOdd(fairP, minEv) {
  const odd = (1 + minEv / 100) / fairP;
  return odd >= MIN_ODD && odd <= MAX_ODD ? odd : null;
}

function quoteLegs(odds1, odds2, env = process.env, sport = 'lol') {
  const o1 = Number(odds1), o2 = Number(odds2);
  if (!Number.isFinite(o1) || !Number.isFinite(o2) || o1 <= 1 || o2 <= 1) return null;
  const probs = devigEnsemble([o1, o2])?.probs;
  if (!probs || !(probs[0] > 0 && probs[0] < 1)) return null;
  const [fairP1, fairP2] = probs;
  const minEv = _minEvPct(env, sport);
  return {
    fairP1, fairP2,
    fairOdd1: 1 / fairP1, fairOdd2: 1 / fairP2,
    minOdd1: _minOdd(fairP1, minEv), minOdd2: _minOdd(fairP2, minEv),
  };
}

function isFresh(fetchedAtMs, nowMs, refreshMin) {
  const age = nowMs - fetchedAtMs;
  return Number.isFinite(age) && age >= -MAX_FUTURE_SKEW_MS && age <= 2 * refreshMin * 60000;
}

// One alert per market (the series, each map) per match: a second alert is a second bet on a market
// the user already holds, and after a swing it is the opposite side of it.
// canAlertSide(side): false when that side has no bettable minimum odd — the move is then not an
// alert, so it neither moves the baseline nor spends the market's alert.
function createMoveTracker() {
  const last = new Map();   // key → { matchKey, p: fairP1 baseline, alerted }
  const seen = new Map();   // matchKey → last time it was in the live list
  return {
    observe(key, matchKey, fairP1, canAlertSide = () => true) {
      const prev = last.get(key);
      if (!prev) { last.set(key, { matchKey, p: fairP1 }); return null; }
      if (prev.alerted) return null;
      const deltaPp = (fairP1 - prev.p) * 100;
      if (Math.abs(deltaPp) < MOVE_THRESHOLD_PP) return null;
      if (Math.abs(deltaPp) > MAX_MOVE_PP) { last.set(key, { ...prev, p: fairP1 }); return null; }
      const side = deltaPp > 0 ? 1 : 2;
      if (!canAlertSide(side)) return null;
      last.set(key, { matchKey, p: fairP1, alerted: true });
      return { side, deltaPp: Math.abs(deltaPp) };
    },
    // New baseline without an alert (move not actionable). Keeps `alerted`: the series is rebased
    // at every map change, and that must not reopen it.
    rebase(key, matchKey, fairP1) { last.set(key, { ...last.get(key), matchKey, p: fairP1 }); },
    // Drop state of matches gone from the live list past the grace window, so the maps don't grow
    // for the life of the process.
    retain(liveMatchKeys, nowMs = Date.now()) {
      for (const mk of liveMatchKeys) seen.set(mk, nowMs);
      for (const v of last.values()) if (!seen.has(v.matchKey)) seen.set(v.matchKey, nowMs);
      const gone = mk => nowMs - seen.get(mk) > RETAIN_GRACE_MS;
      for (const [key, v] of last) if (gone(v.matchKey)) last.delete(key);
      for (const mk of seen.keys()) if (gone(mk)) seen.delete(mk);
    },
  };
}

// Normalized Pinnacle entries: every live matchup (for tracker retention) and the fresh ones
// (for quoting). A stale entry is still live — dropping its state would reopen alerted markets.
function selectLiveEntries(entries, nowMs, refreshMin) {
  const liveMatchupIds = new Set();
  const fresh = [];
  for (const e of entries || []) {
    if (!e.isLive) continue;
    liveMatchupIds.add(e.matchupId);
    if (isFresh(e.fetchedAt, nowMs, refreshMin)) fresh.push(e);
  }
  return { liveMatchupIds, fresh };
}

// Source adapters → normalized entries {matchupId, team1, team2, league, odds1, odds2, fetchedAt, isLive}.
// Pinnacle team1 = home in both (lib/pinnacle extractMoneyline), matching the per-period oddsHome.
function lolEntriesFromOddsCache(oddsCache) {
  return Object.values(oddsCache || {}).filter(e => e?.source === 'pinnacle').map(e => ({
    matchupId: String(e.fixtureId || '').replace(/^pin_/, ''), team1: e.t1Name, team2: e.t2Name, league: e.league,
    odds1: e.t1, odds2: e.t2, fetchedAt: e._fetchedAt, isLive: !!e.isLive,
  }));
}

function csEntriesFromPinnacle(list) {
  return (list || []).map(m => ({
    matchupId: String(m.id || '').replace(/^pin_cs_/, ''), team1: m.team1, team2: m.team2, league: m.league,
    odds1: m.odds?.t1, odds2: m.odds?.t2, fetchedAt: m.odds?._fetchedAt, isLive: m.status === 'live',
  }));
}

// A series-line move is actionable only while the same map stays in play. When the map line closes
// (map ending) or the map in play changes, the move is the map result itself: the BR books have
// already repriced or suspended, and the DM would arrive after the map is over.
function seriesAlertAllowed(prevMapPeriod, mapPeriod) {
  return mapPeriod != null && prevMapPeriod === mapPeriod;
}

// Map 3+ in play and the series priced like that map → the map decides the series.
function isDeciderSeries(mapPeriod, seriesFairP1, mapFairP1) {
  return mapPeriod >= 3 && Math.abs(seriesFairP1 - mapFairP1) * 100 < DECIDER_GAP_PP;
}

// Every alert row of one market (series or map N) of one match starts with this; restarts lose the
// tracker, so the server checks the DB for it before alerting again.
function alertMatchIdPrefix({ sport = 'lol', psId, market, period }) {
  return `${PS_ID_PREFIX[sport]}${psId}${market === 'map' ? `_MAP${period}` : ''}::livefair::`;
}

// Moves of one cycle to record: a series and a map move toward the same team of a match are one bet twice
// over (7 CS pairs, -3.6u, 2026-12); the map line is the one that moved, so it is the one kept.
function pickCycleAlerts(candidates) {
  const mapSides = new Set(candidates.filter(c => c.q.market === 'map').map(c => `${c.q.matchupId}|${c.move.side}`));
  return candidates.filter(c => c.q.market === 'map' || !mapSides.has(`${c.q.matchupId}|${c.move.side}`));
}

// /record-tip body for one alert. Shadow unless LIVE_FAIR_REAL_<SPORT>=true (server.js), which emits it real and
// queues it for the auto-bettor.
// The "::livefair::<seq>" suffix keeps several alerts on one match distinct rows; settle strips it.
function buildAlertRecord({ sport = 'lol', psId, market, period, side, team1, team2, league, minOdd, fairP, seq,
  context = null, isReal = false, pricedAtMs = null }) {
  if (!psId) return null;
  const isMap = market === 'map';
  return {
    matchId: `${alertMatchIdPrefix({ sport, psId, market, period })}${seq}`,
    market_type: isMap ? `MAP${period}_WINNER` : 'ML',
    eventName: league, p1: team1, p2: team2,
    tipParticipant: side === 1 ? team1 : team2,
    odds: minOdd.toFixed(2),
    // EV% of taking exactly the minimum odd (≈ the margin); /record-tip rejects rows without it.
    ev: ((minOdd * fairP - 1) * 100).toFixed(1),
    modelPPick: fairP,
    isShadow: isReal ? 0 : 1,
    isLive: true,
    modelLabel: `${sport}-live-fair`,
    stake: '1u',
    liveFair: context,
    oddsFetchedAt: pricedAtMs,
  };
}

// Stored with each alert to test the favourite-longshot pattern (2026-12-17: live p≥0.7 won 17/18,
// p<0.5 won 3/16): the move that fired it, map and series score at the time (pick's perspective), and the
// pick's de-vigged pre-match Pinnacle prob. prematchOdds = [home, away]; Pinnacle team1 = home.
function alertContext({ side, deltaPp, mapInPlay, score1, score2, prematchOdds }) {
  const pre = prematchOdds ? devigEnsemble(prematchOdds)?.probs?.[side - 1] : null;
  const s1 = Number(score1), s2 = Number(score2);
  const hasScore = score1 != null && score2 != null && Number.isFinite(s1) && Number.isFinite(s2);
  return {
    delta_pp: Math.round(deltaPp * 10) / 10,
    map_in_play: mapInPlay ?? null,
    series_score: hasScore ? (side === 1 ? `${s1}-${s2}` : `${s2}-${s1}`) : null,
    prematch_p: pre > 0 && pre < 1 ? Math.round(pre * 1e4) / 1e4 : null,
  };
}

// One key per market of a matchup (the series, map N): the move tracker and the CLV watch share it.
function quoteKey(q) {
  return `${q.matchupId}|${q.market === 'map' ? `map${q.period}` : 'series'}`;
}

// Live alerts have no pre-match close, so their CLV reference is the first de-vigged Pinnacle line priced at
// least CLV_DELAY_MS after the alert's own line. Pinnacle's CDN repeats one copy for ~15 min, so waiting by the
// clock read the alert's line back (6 CS tips, all CLV ≈ the 3% margin, 2026-12-21). Read only while the same map
// is in play: once the map changes, the line holds that map's result. Did the move keep going or revert? (series alerts on
// map 1 won 2/6, 2026-12-20).
const CLV_DELAY_MS = 3 * 60000;
const CLV_GIVE_UP_MS = 25 * 60000;
function createClvWatch() {
  const pending = [];
  return {
    add({ tipId, key, side, mapInPlay, atMs }) {
      pending.push({ tipId, key, side, mapInPlay, dueAt: atMs + CLV_DELAY_MS });
    },
    // [{ tipId, fairOdd }] for entries whose market now has a later line on the same map. An entry leaves the
    // watch when read, when the map changed, or after CLV_GIVE_UP_MS without a later line.
    take(quotes, nowMs) {
      const byKey = new Map((quotes || []).map(q => [quoteKey(q), q]));
      const out = [];
      for (let i = pending.length - 1; i >= 0; i--) {
        const w = pending[i];
        const q = byKey.get(w.key);
        const sameMap = q && (q.market === 'map' ? q.period : q.mapInPlay) === w.mapInPlay;
        const later = q && q.pinFetchedAt >= w.dueAt;
        if (!later && nowMs < w.dueAt - CLV_DELAY_MS + CLV_GIVE_UP_MS) continue;
        pending.splice(i, 1);
        if (!later || !sameMap) continue;
        const fairP = w.side === 1 ? q.fairP1 : q.fairP2;
        if (fairP > 0 && fairP < 1) out.push({ tipId: w.tipId, fairOdd: 1 / fairP });
      }
      return out;
    },
  };
}

// Alerts still waiting for their CLV read when the process stopped, rebuilt from the recorded tips (the watch is in
// memory). Tips without the matchup id or the price time (before 2026-12-22) cannot be watched.
function pendingClvAlerts(db, sport, nowMs) {
  const rows = db.prepare(`SELECT id, market_type, tip_participant, participant1, odds_fetched_at, tip_context_json
    FROM tips WHERE model_label = ? AND clv_odds IS NULL AND odds_fetched_at > ?`)
    .all(`${sport}-live-fair`, new Date(nowMs - CLV_GIVE_UP_MS).toISOString());
  const out = [];
  for (const t of rows) {
    const ctx = JSON.parse(t.tip_context_json || '{}').live_fair;
    if (!ctx?.matchup_id) continue;
    const map = /^MAP(\d)_WINNER$/.exec(t.market_type || '');
    out.push({ tipId: t.id, side: t.tip_participant === t.participant1 ? 1 : 2, mapInPlay: ctx.map_in_play,
      key: quoteKey({ matchupId: ctx.matchup_id, market: map ? 'map' : 'series', period: map ? Number(map[1]) : null }),
      atMs: Date.parse(t.odds_fetched_at) });
  }
  return out;
}

// Quotes for /lol-live-fair: the cycle may have stalled since it computed them, so freshness and
// age are judged now, not at cycle time — a stale "minimum odd" is a phantom edge.
function servableQuotes(quotes, nowMs, refreshMin) {
  return (quotes || []).filter(q => isFresh(q.pinFetchedAt, nowMs, refreshMin)).map(q => ({
    team1: q.team1, team2: q.team2, league: q.league, market: q.market, period: q.period,
    fairOdd1: q.fairOdd1, fairOdd2: q.fairOdd2, minOdd1: q.minOdd1, minOdd2: q.minOdd2,
    pinAgeSec: Math.round((nowMs - q.pinFetchedAt) / 1000),
  }));
}

module.exports = {
  quoteLegs, isFresh, createMoveTracker, selectLiveEntries, lolEntriesFromOddsCache, csEntriesFromPinnacle,
  buildAlertRecord, alertContext,
  servableQuotes, quoteKey, createClvWatch, pendingClvAlerts, CLV_DELAY_MS, CLV_GIVE_UP_MS, LIST_REFRESH_MIN,
  seriesAlertAllowed, isDeciderSeries, alertMatchIdPrefix, pickCycleAlerts, MOVE_THRESHOLD_PP,
};
