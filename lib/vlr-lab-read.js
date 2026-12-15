'use strict';

/**
 * vlr-lab-read.js — read model of the Valorant Lab screen: map pool, veto prediction, per-map probabilities
 * and fair round lines. Pure functions over the vlr_* tables (display-only; nothing here feeds tips/EV/stake).
 * Units: *Pct fields are 0-100; wr / *Wr fields are fractions 0-1; absent sample → null (never NaN).
 */

const S = require('./vlr-lab-store');
const { mapProbFromSeries } = require('./lol-series-model');
const { roundDiffParams, roundTotalParams } = require('./valorant-rounds-model');

const DAY_MS = 86400e3;
const SMALL_N = 5;
const STALE_DAYS = 7;
const MAP_ADJ_N0 = 10;
const MAP_ADJ_ROUND_COEF = 0.02;
const MAP_ADJ_LABEL = 'experimental · não validado';
const PERMANENT_BAN = 0.6;
const VETO_SEQ = {
  1: [[1, 'ban'], [2, 'ban'], [1, 'ban'], [2, 'ban'], [1, 'ban'], [2, 'ban']],
  3: [[1, 'ban'], [2, 'ban'], [1, 'pick'], [2, 'pick'], [1, 'ban'], [2, 'ban']],
  5: [[1, 'ban'], [2, 'ban'], [1, 'pick'], [2, 'pick'], [1, 'pick'], [2, 'pick']],
};

const dayIso = (d) => d.toISOString().slice(0, 10);
const ratio = (x, y) => (y > 0 ? x / y : null);
const pct = (x, y) => (y > 0 ? Math.round((1000 * x) / y) / 10 : null);
const sum = (rows, f) => rows.reduce((acc, r) => acc + (Number(f(r)) || 0), 0);
const parseJson = (s) => (s ? JSON.parse(s) : null);

function patchCmp(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function cachedMatches(db, team1Id, team2Id) {
  const byId = new Map();
  for (const id of [team1Id, team2Id]) {
    for (const m of S.teamFinishedMatches(db, id, 15)) byId.set(m.match_id, m);
  }
  return [...byId.values()];
}

/** Current patch = newest patch among cached matches; it "starts" at its first cached match date. */
function patchInfo(matches) {
  const withPatch = matches.filter(m => m.patch);
  if (!withPatch.length) return { currentPatch: null, patchStartDay: null };
  const currentPatch = withPatch.map(m => m.patch).sort(patchCmp).pop();
  const starts = withPatch.filter(m => m.patch === currentPatch && m.start_at).map(m => m.start_at).sort();
  return { currentPatch, patchStartDay: starts.length ? starts[0].slice(0, 10) : null };
}

function vetoMaps(matches) {
  const maps = new Set();
  for (const m of matches) for (const s of parseJson(m.veto_json) || []) if (s.map) maps.add(s.map);
  return maps;
}

/** Maps in current-patch vetos; falls back to every cached veto when the current patch has none. */
function activePool(matches, currentPatch) {
  const current = vetoMaps(matches.filter(m => m.patch === currentPatch));
  return current.size ? current : vetoMaps(matches);
}

function actorIsTeam(step, match, teamId, teamName) {
  const actor = String(step.teamSlugOrName || '').trim().toLowerCase();
  if (!actor) return false;
  const tag = match.team1_id === teamId ? match.team1_tag : match.team2_id === teamId ? match.team2_tag : null;
  return [tag, teamName].some(v => v && String(v).trim().toLowerCase() === actor);
}

/** Pick/ban counts over the team's last 15 vetos; a veto counts only if one of its actions resolved to the team. */
function vetoHistory(db, teamId) {
  const team = S.getTeam(db, teamId);
  const hist = { vetos: 0, ban: {}, pick: {} };
  for (const m of S.teamFinishedMatches(db, teamId, 15)) {
    const own = (parseJson(m.veto_json) || [])
      .filter(s => (s.action === 'ban' || s.action === 'pick') && actorIsTeam(s, m, teamId, team && team.name));
    if (!own.length) continue;
    hist.vetos += 1;
    for (const s of own) hist[s.action][s.map] = (hist[s.action][s.map] || 0) + 1;
  }
  return hist;
}

const isWin = (g) => g.rounds_for > g.rounds_against;

function sideStats(games, ctx) {
  const n = games.length;
  const wins = games.filter(isWin).length;
  const atkW = sum(games, g => g.atk_w);
  const defW = sum(games, g => g.def_w);
  const atkFirst = games.filter(g => g.start_side === 'atk');
  const defFirst = games.filter(g => g.start_side === 'def');
  const old = ctx.patchStartDay ? games.filter(g => g.played_on < ctx.patchStartDay).length : null;
  const pistol = ctx.economy.filter(e => e.map === ctx.map);
  return {
    n, wins, wr: ratio(wins, n),
    atkPct: pct(atkW, atkW + sum(games, g => g.atk_l)),
    defPct: pct(defW, defW + sum(games, g => g.def_l)),
    atkFirstN: atkFirst.length, atkFirstWr: ratio(atkFirst.filter(isWin).length, atkFirst.length),
    defFirstWr: ratio(defFirst.filter(isWin).length, defFirst.length),
    pickPct: pct(ctx.veto.pick[ctx.map] || 0, ctx.veto.vetos),
    banPct: pct(ctx.veto.ban[ctx.map] || 0, ctx.veto.vetos),
    vetoN: ctx.veto.vetos, vetoSmall: ctx.veto.vetos < SMALL_N,
    pistolPct: pct(sum(pistol, e => e.pistol_w), sum(pistol, e => e.pistol_p)),
    rdAvg: ratio(sum(games, g => g.rounds_for - g.rounds_against), n),
    small: n < SMALL_N,
    oldPatchShare: old == null ? null : ratio(old, n),
  };
}

function teamContext(db, teamId, sinceDay, now) {
  const games = S.teamMapGames(db, teamId, sinceDay);
  const team = S.getTeam(db, teamId);
  const statsAt = team && team.stats_at ? Date.parse(team.stats_at) : NaN;
  return {
    games, veto: vetoHistory(db, teamId), economy: S.teamEconomyRows(db, teamId, 15),
    history: new Map(S.teamMapStats(db, teamId).map(r => [r.map, r])),
    stale: !(now - statsAt <= STALE_DAYS * DAY_MS),
    overall: { n: games.length, wr: ratio(games.filter(isWin).length, games.length),
      rdAvg: ratio(sum(games, g => g.rounds_for - g.rounds_against), games.length) },
  };
}

function historyCell(row) {
  return row ? { played: row.played, wr: ratio(row.wins, row.played) } : { played: 0, wr: null };
}

/**
 * Map pool of the pair. Numbers come from vlr_team_map_games in the window; history = all-time aggregate;
 * pick/ban/pistol from the last 15 finished matches. Active pool = maps in current-patch vetos, else maps with n>0.
 */
function poolView(db, team1Id, team2Id, { windowDays = 90, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const fromDay = dayIso(new Date(nowMs - windowDays * DAY_MS));
  const matches = cachedMatches(db, team1Id, team2Id);
  const { currentPatch, patchStartDay } = patchInfo(matches);
  const teams = [team1Id, team2Id].map(id => teamContext(db, id, fromDay, nowMs));
  let pool = activePool(matches, currentPatch);
  if (!pool.size) pool = new Set(teams.flatMap(t => t.games.map(g => g.map)));
  const rows = [...pool].map(map => {
    const [t1, t2] = teams.map(t => sideStats(t.games.filter(g => g.map === map),
      { map, patchStartDay, veto: t.veto, economy: t.economy }));
    return { map, t1, t2, history: { t1: historyCell(teams[0].history.get(map)),
      t2: historyCell(teams[1].history.get(map)) } };
  }).sort((a, b) => (b.t1.n + b.t2.n) - (a.t1.n + a.t2.n) || a.map.localeCompare(b.map));
  return {
    window: { from: fromDay, to: dayIso(now) }, currentPatch, patchStartDay, rows,
    overall: { t1: teams[0].overall, t2: teams[1].overall },
    stale: { t1: teams[0].stale, t2: teams[1].stale },
  };
}

function bestMap(free, score) {
  return free.reduce((best, m) => (score(m) > score(best) ? m : best), free[0]);
}

/**
 * Likely veto: each step takes the free map the acting team chose most often for that action. Team 1 acts first.
 * The leftover map is the one both teams ban least. "permanent" = banned in ≥60% of the team's vetos.
 */
function vetoPrediction(db, team1Id, team2Id, bestOf) {
  const matches = cachedMatches(db, team1Id, team2Id);
  const free = [...activePool(matches, patchInfo(matches).currentPatch)].sort();
  const hist = { 1: vetoHistory(db, team1Id), 2: vetoHistory(db, team2Id) };
  const freq = (team, action, map) => ratio(hist[team][action][map] || 0, hist[team].vetos) || 0;
  const steps = [];
  for (const [team, action] of VETO_SEQ[bestOf] || VETO_SEQ[3]) {
    if (free.length <= 1) break;
    const map = bestMap(free, m => freq(team, action, m));
    const f = freq(team, action, map);
    const permanent = action === 'ban' && f >= PERMANENT_BAN;
    steps.push({ team, action, map, pct: Math.round(f * 1000) / 10, permanent });
    free.splice(free.indexOf(map), 1);
  }
  if (free.length) {
    const map = bestMap(free, m => -(freq(1, 'ban', m) + freq(2, 'ban', m)));
    steps.push({ team: null, action: 'remains', map, pct: null, permanent: false });
  }
  return steps;
}

const logit = (p) => {
  const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(q / (1 - q));
};

function mapDeviation(side, overall) {
  return (side.wr - overall.wr) + MAP_ADJ_ROUND_COEF * (side.rdAvg - overall.rdAvg);
}

/**
 * (a) series Elo → per-map probability (same on every map). (b) experimental: (a) in logit plus the pair's map
 * deviation vs their own all-map form in the window, shrunk by w = n/(n+10), n = min sample of the two teams.
 */
function mapProbabilities({ pSeries, bestOf, pool }) {
  const a = mapProbFromSeries(pSeries, bestOf);
  const b = {};
  for (const row of pool.rows) {
    const n = Math.min(row.t1.n, row.t2.n);
    if (!(n > 0)) {
      b[row.map] = { p: a, weight: 0 };
      continue;
    }
    const weight = n / (n + MAP_ADJ_N0);
    const d = mapDeviation(row.t1, pool.overall.t1) - mapDeviation(row.t2, pool.overall.t2);
    b[row.map] = { p: 1 / (1 + Math.exp(-(logit(a) + weight * d))), weight };
  }
  return { a, b, label: MAP_ADJ_LABEL };
}

/**
 * For the Valorant rounds scanner: the veto's map order for a match starting within ±12h of startAt (needs the
 * Val Lab to have fetched it) and each team's win record per map over the last windowDays, aligned to
 * (team1, team2). Same shape as cs-analysis mapStrength, so both feed cs-rounds-model mapAdjustedPMap.
 */
function mapStrength(db, team1, team2, startAt, { windowDays = 90, now = new Date() } = {}) {
  const { nameMatches } = require('./name-match');
  const same = (a, b) => !!a && !!b && nameMatches(a, b).match;
  const at = Date.parse(startAt);
  if (!Number.isFinite(at)) return null;
  const rows = db.prepare(`SELECT m.team1_id, m.team2_id, m.veto_json, t1.name AS n1, t2.name AS n2
    FROM vlr_matches m LEFT JOIN vlr_teams t1 ON t1.team_id = m.team1_id LEFT JOIN vlr_teams t2 ON t2.team_id = m.team2_id
    WHERE m.start_at BETWEEN ? AND ?`).all(new Date(at - 12 * 3600e3).toISOString(), new Date(at + 12 * 3600e3).toISOString());
  const since = dayIso(new Date(now.getTime() - windowDays * DAY_MS));
  const record = (teamId) => {
    const byMap = {};
    const overall = { wins: 0, played: 0 };
    for (const g of S.teamMapGames(db, teamId, since)) {
      const win = g.rounds_for > g.rounds_against ? 1 : 0;
      const m = byMap[g.map] || (byMap[g.map] = { wins: 0, played: 0 });
      m.wins += win;
      m.played += 1;
      overall.wins += win;
      overall.played += 1;
    }
    return { byMap, overall };
  };
  for (const r of rows) {
    const direct = same(r.n1, team1) && same(r.n2, team2);
    if (!direct && !(same(r.n1, team2) && same(r.n2, team1))) continue;
    const steps = parseJson(r.veto_json) || [];
    const maps = [...steps.filter(s => s.action === 'pick'), ...steps.filter(s => s.action === 'remains')]
      .map(s => s.map).filter(Boolean);
    if (!maps.length) return null;
    const a = record(r.team1_id);
    const b = record(r.team2_id);
    return { maps, t1: direct ? a : b, t2: direct ? b : a };
  }
  return null;
}

function roundLines(pMap) {
  const h = roundDiffParams(pMap, { sport: 'valorant' });
  const tot = roundTotalParams(pMap, { sport: 'valorant' });
  return { handicap: { mu: h.mu, sigma: h.sigma }, total: { mu: tot.mu, sigma: tot.sigma } };
}

module.exports = {
  poolView, vetoPrediction, mapProbabilities, roundLines, mapStrength, MAP_ADJ_LABEL, SMALL_N,
  pct, ratio, sum, patchInfo,
};
