'use strict';

/**
 * cs-analysis.js — read side of the CS analysis environment: the week's collected matches and,
 * per match, the side-by-side map pool (HLTV, last 3 months) plus map side bias and veto.
 * Display-only; reads the hltv_* tables (migration 136) and nothing else.
 */

const DAY_MS = 86400000;
const STALE_MS = 7 * DAY_MS;
const SMALL_SAMPLE_MAPS = 5;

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
     ORDER BY m.start_at`).all(new Date(now - 3 * 3600000).toISOString(), new Date(now + STALE_MS).toISOString())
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

function matchView(db, matchId, { now = Date.now() } = {}) {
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
      matchId: m.match_id, team1: m.team1, team2: m.team2, event: m.event, startAt: m.start_at,
      bestOf: m.best_of, isLan: !!m.is_lan,
    },
    collectedAt: m.collected_at, stale: isStale(m.collected_at, now),
    vetoSim: veto.length ? null : parseJson(m.veto_sim_json, []),
    veto, maps: parseJson(m.maps_json, []), pool,
  };
}

module.exports = { listWeekMatches, matchView };
