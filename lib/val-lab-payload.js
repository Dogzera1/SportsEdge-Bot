'use strict';

/**
 * val-lab-payload.js — assembles the Valorant Lab screen (week list + one match) from the vlr_* cache, Pinnacle
 * odds and the Valorant Elo. Display-only: never writes tips, EV, Kelly or stake.
 * The match payload never waits for VLR: it fires the fetch and returns what the DB has, plus `pending`.
 */

const S = require('./vlr-lab-store');
const R = require('./vlr-lab-read');
const T = require('./vlr-lab-read-teams');
const { oddsBlock } = require('./cs-odds-pairing');
const { valSame } = require('./val-odds');
const { getValorantElo } = require('./valorant-ml');
const { log } = require('./utils');

const DAY_MS = 86400e3;
const WEEK_MS = 7 * DAY_MS;
const STALE_MS = 7 * DAY_MS;
// Elo near 0/1 makes mapProbFromSeries degenerate; the Lab is a reading aid, not a pricing edge.
const P_MIN = 0.02;
const P_MAX = 0.98;
const UNITS = { pct: '0-100 (*Pct, exceto convPct)', wr: '0-1 (wr, *Wr)', convPct: '0-1', p: '0-1' };
// Read models aggregate at most this many finished matches per team; the cache usually holds fewer (R25).
const DEPTH = 15;

const parseJson = (s) => (s ? JSON.parse(s) : null);
const idOf = (v) => (v == null ? null : Number(v));
const clamp = (p) => Math.min(P_MAX, Math.max(P_MIN, p));

function teamsOf(db, row) {
  return [1, 2].map(n => {
    const id = idOf(row[`team${n}_id`]);
    const team = id == null ? null : S.getTeam(db, id);
    return { id, name: team ? team.name : null, tag: row[`team${n}_tag`] || null, team };
  });
}

/** Real veto from the match page; the acting team is resolved by tag or name (R2), "remains" has team null (R16). */
function realVeto(row, teams) {
  const actorOf = (s) => {
    const a = String(s.teamSlugOrName || '').trim().toLowerCase();
    if (!a) return null;
    const hit = teams.findIndex(t => [t.tag, t.name].some(v => v && String(v).trim().toLowerCase() === a));
    return hit < 0 ? null : hit + 1;
  };
  return (parseJson(row.veto_json) || []).map(s => ({ team: actorOf(s), action: s.action, map: s.map }));
}

/** R16: a team with no resolved veto history has no pick/ban % — its predicted steps say "sem histórico". */
function predictedVeto(db, ids, bestOf, pool) {
  const noHist = { 1: !pool.rows.length || pool.rows[0].t1.banPct == null,
    2: !pool.rows.length || pool.rows[0].t2.banPct == null };
  return R.vetoPrediction(db, ids[0], ids[1], bestOf)
    .map(s => (s.team && noHist[s.team] ? { ...s, pct: null, noHistory: true } : s));
}

/** Played maps win; else the real veto (picks in order, then the decider); else the maps the user clicked. */
function mapSlots(row, ids, veto, bestOf, selectedMaps) {
  if (row.maps.length) {
    return row.maps.map(m => ({ pos: m.map_pos, map: m.map, t1StartSide: m.t1_start_side || null,
      pickedBy: m.picked_by == null ? null : ids.findIndex(id => String(id) === String(m.picked_by)) + 1 || null }));
  }
  if (veto.length) {
    const picks = veto.filter(s => s.action === 'pick').map(s => ({ map: s.map, pickedBy: s.team }));
    const decider = veto.filter(s => s.action === 'remains').map(s => ({ map: s.map, pickedBy: null }));
    return [...picks, ...decider].slice(0, bestOf).map((s, i) => ({ pos: i + 1, ...s, t1StartSide: null }));
  }
  return selectedMaps.slice(0, bestOf).map((map, i) => ({ pos: i + 1, map, pickedBy: null, t1StartSide: null }));
}

function lineSet(p, extra = {}) {
  return { pMap: p, ...extra, ...R.roundLines(p) };
}

function mapCard(slot, pool, probs, markets) {
  const row = pool ? pool.rows.find(r => r.map === slot.map) : null;
  const card = {
    pos: slot.pos, map: slot.map, pickedBy: slot.pickedBy,
    // the team that did not pick the map chooses the starting side; nobody "picks" the decider
    sideChooser: slot.pickedBy ? 3 - slot.pickedBy : null,
    t1StartSide: slot.t1StartSide,
    lines: null,
    pinnacle: (markets && markets.maps[slot.pos]) || null,
  };
  if (probs.available) {
    const b = probs.b[slot.map] || { p: probs.a, weight: 0 };
    card.lines = { a: lineSet(probs.a), b: lineSet(b.p, { weight: b.weight, label: probs.label }) };
  }
  if (!slot.t1StartSide) {
    const t1 = row ? row.t1 : {};
    const t2 = row ? row.t2 : {};
    card.sideScenarios = [
      { t1Start: 'atk', t1AtkPct: t1.atkPct ?? null, t2DefPct: t2.defPct ?? null },
      { t1Start: 'def', t1DefPct: t1.defPct ?? null, t2AtkPct: t2.atkPct ?? null },
    ];
  }
  return card;
}

// getValorantElo blends Elo with the implied price it is given (weight 1 - eloWeight). Feeding 0.5/0.5 keeps (a)
// independent of Pinnacle, so comparing it with the fair price is not circular: thin samples shrink to a coin flip.
// eloWeight 0 (a team below VAL_MIN_ELO_GAMES) means no Elo reading at all, so map probabilities are unavailable.
function eloBlock(db, teams, eloFn) {
  if (!teams[0].name || !teams[1].name) {
    return { pTeam1: null, games1: 0, games2: 0, eloWeight: 0, available: false };
  }
  const r = eloFn(db, teams[0].name, teams[1].name, 0.5, 0.5);
  const eloWeight = r.eloWeight || 0;
  return { pTeam1: r.modelP1, games1: r.eloMatches1 || 0, games2: r.eloMatches2 || 0, eloWeight,
    available: eloWeight > 0 };
}

function freshness(row, teams, nowMs) {
  const t1StatsAt = teams[0].team ? teams[0].team.stats_at : null;
  const t2StatsAt = teams[1].team ? teams[1].team.stats_at : null;
  // a finished match page never changes, so its own age is not staleness; missing data shows up in `pending`
  const ages = [t1StatsAt, t2StatsAt, row.status === 'finished' ? null : row.fetched_at].filter(Boolean);
  return { matchAt: row.fetched_at, t1StatsAt, t2StatsAt,
    stale: ages.some(at => nowMs - Date.parse(at) > STALE_MS) };
}

// R25: aggregates are labelled with the finished matches actually in cache (≤15), not the nominal depth.
function metaOf(db, ids) {
  const n = ids.map(id => (id == null ? 0 : S.teamFinishedMatches(db, id, DEPTH).length));
  const label = n[0] === n[1] ? `últimas ${n[0]} partidas em cache`
    : `últimas ${n[0]}/${n[1]} partidas em cache (time1/time2)`;
  return { units: UNITS, depth: { matches: { t1: n[0], t2: n[1] }, label, pickBan: label, pistol: label,
    economy: label, players: label, form: 'últimas 10 séries' } };
}

function perTeam(ids, fn) {
  return { t1: ids[0] == null ? null : fn(ids[0]), t2: ids[1] == null ? null : fn(ids[1]) };
}

function mapHistoryOf(db, ids, pool, opts) {
  const out = {};
  for (const r of pool ? pool.rows : []) out[r.map] = perTeam(ids, id => T.mapHistoryView(db, id, r.map, opts));
  return out;
}

async function buildValMatchPayload({ db, matchId, windowDays = 90, pinMatches = [], oddsTs = null, fetcher,
  eloFn = getValorantElo, marketsFn = null, selectedMaps = [], now = new Date() }) {
  fetcher.ensureMatch(matchId, { priority: true })
    .catch(e => log('WARN', 'VAL-LAB', `ensure ${matchId}: ${e.message}`));
  const row = S.getMatch(db, matchId);
  if (!row) return null;
  const teams = teamsOf(db, row);
  const ids = teams.map(t => t.id);
  const both = ids[0] != null && ids[1] != null;
  const bestOf = row.best_of || 3;
  const odds = await oddsBlock({ pinMatches, team1: teams[0].name, team2: teams[1].name, startAt: row.start_at,
    same: valSame, augeLookup: null });
  const pin = odds.pinnacle;
  // The Valorant producer stamps the snapshot, not each match: its time is the age of the Pinnacle price.
  if (pin && pin.fetchedAt == null) pin.fetchedAt = oddsTs;
  const markets = pin && pin.matchupId && marketsFn
    ? await marketsFn({ matchupId: pin.matchupId, swap: pin.swap, bestOf }) : null;
  const elo = eloBlock(db, teams, eloFn);
  const pool = both ? R.poolView(db, ids[0], ids[1], { windowDays, now }) : null;
  const probs = elo.available && pool
    ? { available: true, ...R.mapProbabilities({ pSeries: clamp(elo.pTeam1), bestOf, pool }) }
    : { available: false, a: null, b: {}, label: R.MAP_ADJ_LABEL };
  const real = realVeto(row, teams);
  const veto = { real };
  if (!real.length) veto.predicted = pool ? predictedVeto(db, ids, bestOf, pool) : [];
  const opts = { windowDays, now };
  return {
    match: {
      matchId, url: `https://www.vlr.gg/${matchId}`, status: row.status, event: row.event, stage: row.stage,
      startAt: row.start_at, bestOf, patch: row.patch, score: row.score,
      team1: { id: ids[0], name: teams[0].name, tag: teams[0].tag },
      team2: { id: ids[1], name: teams[1].name, tag: teams[1].tag },
    },
    odds, markets, elo, probs, pool, veto,
    maps: mapSlots(row, ids, real, bestOf, selectedMaps).map(s => mapCard(s, pool, probs, markets)),
    agents: perTeam(ids, id => T.agentsView(db, id)),
    economy: perTeam(ids, id => T.economyView(db, id)),
    players: perTeam(ids, id => T.playersView(db, id)),
    form: perTeam(ids, id => T.formView(db, id)),
    h2h: T.h2hView(row),
    mapHistory: mapHistoryOf(db, ids, pool, opts),
    freshness: freshness(row, teams, now.getTime()),
    pending: fetcher.pending(matchId),
    progress: fetcher.progress(),
    failed: fetcher.failed(matchId),
    meta: metaOf(db, ids),
  };
}

/** Week list: VLR /matches paired with Pinnacle by both team names (R9); kickoff comes from Pinnacle. */
async function buildValWeek({ db = null, fetcher, pinMatches = [], now = new Date() }) {
  const nowMs = now.getTime();
  const out = [];
  for (const it of await fetcher.listWeek()) {
    if (!it.team1 || !it.team2) continue;
    const block = await oddsBlock({ pinMatches, team1: it.team1, team2: it.team2, startAt: null, same: valSame,
      augeLookup: null });
    const pin = block.pinnacle;
    // Pinnacle pulls the pre-match line at kickoff, so a match being played now only survives as a
    // live entry without odds; keep it in the list (the analysis still applies) instead of dropping it.
    const live = pin ? null : pinMatches.find(p => p.status === 'live'
      && ((valSame(p.team1, it.team1) && valSame(p.team2, it.team2))
        || (valSame(p.team1, it.team2) && valSame(p.team2, it.team1))));
    if (!live && (!pin || !(Date.parse(pin.time) <= nowMs + WEEK_MS))) continue;
    const row = db ? S.getMatch(db, it.matchId) : null;
    out.push({
      matchId: it.matchId, team1: it.team1, team2: it.team2, event: it.event, live: !!live,
      startAt: live ? (live.time || now.toISOString()) : pin.time,
      bestOf: row ? row.best_of : null,
      hasVeto: !!(row && (parseJson(row.veto_json) || []).length),
      odds: live ? null : { t1: pin.t1, t2: pin.t2, fair: block.fair, matchupId: pin.matchupId },
      ageMin: row && row.fetched_at ? Math.round((nowMs - Date.parse(row.fetched_at)) / 60000) : null,
    });
  }
  return out.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
}

module.exports = { buildValMatchPayload, buildValWeek };
