'use strict';

/**
 * cs-analysis.js — read side of the CS analysis environment: the week's collected matches and,
 * per match, the side-by-side map pool (HLTV, last 3 months) plus map side bias and veto, and the teams' history
 * (form, head-to-head, per-map results) from hltv_map_results.
 * Reads only the hltv_* tables (migrations 136, 137). Display-only, except mapStrength (CS rounds scanner).
 */

const DAY_MS = 86400000;
const STALE_MS = 7 * DAY_MS;
// A match being played now stays in the week list; a Bo5 can run past 4h.
const LIVE_KEEP_MS = 6 * 3600000;
const SMALL_SAMPLE_MAPS = 5;
const HISTORY_MONTHS = [1, 3, 6];
const FORM_SERIES = 10;
const LAST_MAPS = 5;
const MR12_REGULATION = 24; // a total above 24 rounds went to overtime

const parseJson = (s, fallback) => {
  try { return s ? JSON.parse(s) : fallback; } catch (_) { return fallback; }
};
const isStale = (collectedAt, now) => !(Date.parse(collectedAt) > now - STALE_MS);

function listWeekMatches(db, { now = Date.now() } = {}) {
  return db.prepare(`
    SELECT m.match_id, m.event, m.start_at, m.best_of, m.is_lan, m.collected_at,
           t1.name AS team1, t2.name AS team2
      FROM hltv_matches m
      LEFT JOIN hltv_teams t1 ON t1.team_id = m.team1_id
      LEFT JOIN hltv_teams t2 ON t2.team_id = m.team2_id
     WHERE m.start_at >= ? AND m.start_at < ?
     ORDER BY m.start_at`).all(new Date(now - LIVE_KEEP_MS).toISOString(), new Date(now + STALE_MS).toISOString())
    .map(r => ({
      matchId: r.match_id, team1: r.team1, team2: r.team2, event: r.event, startAt: r.start_at,
      bestOf: r.best_of, isLan: !!r.is_lan, collectedAt: r.collected_at, stale: isStale(r.collected_at, now),
    }));
}

// Latest collected window per team; one row per map.
function teamRows(db, teamId) {
  const rows = db.prepare(`SELECT * FROM hltv_team_map_stats WHERE team_id = ?
    AND window_end = (SELECT MAX(window_end) FROM hltv_team_map_stats WHERE team_id = ?)`).all(teamId, teamId);
  const out = new Map();
  for (const r of rows) {
    const played = r.played ?? null;
    out.set(r.map, {
      played, wins: r.wins, losses: r.losses,
      winPct: played ? Math.round((r.wins / played) * 1000) / 10 : null,
      pickPct: r.pick_pct, banPct: r.ban_pct, ctRoundPct: r.ct_round_pct, tRoundPct: r.t_round_pct,
      pistolPct: r.pistols ? Math.round((r.pistols_won / r.pistols) * 1000) / 10 : null,
      small_sample: !(played >= SMALL_SAMPLE_MAPS),
    });
  }
  return out;
}

function sideRows(db) {
  const rows = db.prepare(`SELECT s.* FROM hltv_map_side_stats s
    WHERE s.window_end = (SELECT MAX(window_end) FROM hltv_map_side_stats x WHERE x.map = s.map)`).all();
  return new Map(rows.map(r => [r.map, {
    ctRoundPct: r.ct_round_pct, tRoundPct: r.t_round_pct, ctPistolPct: r.ct_pistol_pct, tPistolPct: r.t_pistol_pct,
  }]));
}

const round1 = v => Math.round(v * 10) / 10;
const mean = xs => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / DAY_MS;

// One team's maps since `from`, oldest first, from that team's side whichever page the row came from.
function teamMaps(db, teamId, from) {
  // Names stored at ingest can be a slug (team not yet named); hltv_teams has the current display name.
  return db.prepare(`SELECT r.*, COALESCE(ta.name, r.team_a_name) AS team_a_name,
      COALESCE(tb.name, r.team_b_name) AS team_b_name
    FROM hltv_map_results r
    LEFT JOIN hltv_teams ta ON ta.team_id = r.team_a_id LEFT JOIN hltv_teams tb ON tb.team_id = r.team_b_id
    WHERE (r.team_a_id = ? OR r.team_b_id = ?) AND r.played_on >= ?
    ORDER BY r.played_on, r.mapstats_id`).all(teamId, teamId, from).map((r) => {
    const a = r.team_a_id === teamId;
    return { playedOn: r.played_on, oppId: a ? r.team_b_id : r.team_a_id, oppName: a ? r.team_b_name : r.team_a_name,
      event: r.event, map: r.map, rf: a ? r.rounds_a : r.rounds_b, ra: a ? r.rounds_b : r.rounds_a };
  });
}

/**
 * HLTV lists maps, not series: maps vs the same opponent at the same event with ≤1 day since the group's previous
 * map form one series. Two series in a row between the same teams at one event merge (accepted, shown in the UI).
 */
function groupSeries(rows) {
  const out = [];
  const open = new Map();
  for (const r of rows) {
    const key = `${r.oppId ?? r.oppName}|${r.event}`;
    let s = open.get(key);
    if (!s || daysBetween(s.end, r.playedOn) > 1) {
      s = { oppId: r.oppId, oppName: r.oppName, event: r.event, start: r.playedOn, end: r.playedOn, maps: [],
        mapsWon: 0, mapsLost: 0, won: null };
      open.set(key, s);
      out.push(s);
    }
    const won = r.rf > r.ra;
    s.end = r.playedOn;
    s.maps.push({ map: r.map, rf: r.rf, ra: r.ra, won });
    if (won) s.mapsWon++; else s.mapsLost++;
    s.won = s.mapsWon === s.mapsLost ? null : s.mapsWon > s.mapsLost;
  }
  return out;
}

function formOf(rows) {
  const series = groupSeries(rows).reverse().slice(0, FORM_SERIES);
  const tally = list => ({ w: list.filter(s => s.won === true).length, l: list.filter(s => s.won === false).length });
  return { ...tally(series), bo1: tally(series.filter(s => s.maps.length === 1)),
    bo3: tally(series.filter(s => s.maps.length > 1)), series };
}

function mapStats(rows) {
  const n = rows.length;
  return {
    n, small_sample: n < SMALL_SAMPLE_MAPS,
    last5: rows.slice(-LAST_MAPS).reverse()
      .map(r => ({ playedOn: r.playedOn, oppName: r.oppName, rf: r.rf, ra: r.ra, won: r.rf > r.ra })),
    avgTotal: mean(rows.map(r => r.rf + r.ra)),
    otPct: n ? round1((rows.filter(r => r.rf + r.ra > MR12_REGULATION).length / n) * 100) : null,
    avgMargin: mean(rows.map(r => r.rf - r.ra)), // signed, from this team's side
  };
}

function historyView(db, team1Id, team2Id, { months = 6, now = Date.now() } = {}) {
  const m = HISTORY_MONTHS.includes(months) ? months : 6;
  const start = new Date(now);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - m);
  // Clamp: Mar 31 − 1 month is Feb 28, not Mar 3.
  start.setUTCDate(Math.min(day, new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()));
  const from = start.toISOString().slice(0, 10);
  const r1 = teamMaps(db, team1Id, from);
  const r2 = teamMaps(db, team2Id, from);
  const vs = r1.filter(r => r.oppId === team2Id);
  const coverage = id => db.prepare('SELECT history_until FROM hltv_teams WHERE team_id = ?').get(id)?.history_until
    ?? null;
  const maps = {};
  for (const map of new Set([...r1, ...r2].map(r => r.map))) {
    maps[map] = { t1: mapStats(r1.filter(r => r.map === map)), t2: mapStats(r2.filter(r => r.map === map)),
      h2h: vs.filter(r => r.map === map).reverse()
        .map(r => ({ playedOn: r.playedOn, map, rf: r.rf, ra: r.ra, won: r.rf > r.ra })) };
  }
  return { months: m, coverage: { t1: coverage(team1Id), t2: coverage(team2Id) },
    form: { t1: formOf(r1), t2: formOf(r2) }, h2h: groupSeries(vs).reverse(), maps };
}

function matchView(db, matchId, { now = Date.now(), months } = {}) {
  const m = db.prepare(`SELECT m.*, t1.name AS team1, t2.name AS team2 FROM hltv_matches m
    LEFT JOIN hltv_teams t1 ON t1.team_id = m.team1_id LEFT JOIN hltv_teams t2 ON t2.team_id = m.team2_id
    WHERE m.match_id = ?`).get(matchId);
  if (!m) return null;
  const a = teamRows(db, m.team1_id);
  const b = teamRows(db, m.team2_id);
  const sides = sideRows(db);
  const veto = parseJson(m.veto_json, []);
  const pick = (r) => r?.pickPct || 0;
  const pool = [...new Set([...a.keys(), ...b.keys()])]
    .map(map => ({ map, side: sides.get(map) || null, t1: a.get(map) || null, t2: b.get(map) || null }))
    .sort((x, y) => (pick(y.t1) + pick(y.t2)) - (pick(x.t1) + pick(x.t2)));
  return {
    match: {
      matchId: m.match_id, slug: m.slug, team1: m.team1, team2: m.team2, event: m.event, startAt: m.start_at,
      bestOf: m.best_of, isLan: !!m.is_lan,
    },
    collectedAt: m.collected_at, stale: isStale(m.collected_at, now),
    vetoSim: veto.length ? null : parseJson(m.veto_sim_json, []),
    veto, maps: parseJson(m.maps_json, []), pool,
    history: historyView(db, m.team1_id, m.team2_id, { months, now }),
  };
}

/**
 * Bot side (CS rounds scanner): the vetoed maps of a Pinnacle pair's HLTV match (start within 12h) and each team's
 * record per map and overall (latest collected window), aligned to (team1, team2). Null without a collected veto.
 */
function mapStrength(db, team1, team2, startAt) {
  const { nameMatches } = require('./name-match');
  const { CS_ALIASES } = require('./esports-aliases');
  const same = (a, b) => !!a && !!b && nameMatches(a, b, { aliases: CS_ALIASES }).match;
  const at = Date.parse(startAt);
  if (!Number.isFinite(at)) return null;
  const rows = db.prepare(`SELECT m.team1_id, m.team2_id, m.maps_json, t1.name AS n1, t2.name AS n2
    FROM hltv_matches m LEFT JOIN hltv_teams t1 ON t1.team_id = m.team1_id LEFT JOIN hltv_teams t2 ON t2.team_id = m.team2_id
    WHERE m.start_at BETWEEN ? AND ?`).all(new Date(at - 12 * 3600000).toISOString(), new Date(at + 12 * 3600000).toISOString());
  for (const r of rows) {
    const direct = same(r.n1, team1) && same(r.n2, team2);
    if (!direct && !(same(r.n1, team2) && same(r.n2, team1))) continue;
    const maps = parseJson(r.maps_json, []);
    if (!maps.length) return null;
    const record = (teamId) => {
      const byMap = {};
      const overall = { wins: 0, played: 0 };
      for (const [map, s] of teamRows(db, teamId)) {
        byMap[map] = { wins: s.wins || 0, played: s.played || 0 };
        overall.wins += s.wins || 0;
        overall.played += s.played || 0;
      }
      return { byMap, overall };
    };
    const a = record(r.team1_id);
    const b = record(r.team2_id);
    return { maps, t1: direct ? a : b, t2: direct ? b : a };
  }
  return null;
}

module.exports = { listWeekMatches, matchView, historyView, groupSeries, mapStrength };
