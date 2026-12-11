'use strict';

/**
 * hltv-cs-store.js — writes HLTV captures (data/hltv/<date>/*.json) into the hltv_* tables
 * (migrations 136, 137). Display-only data for the CS analysis environment.
 *
 * The team-maps overview and each team-map page fill different columns of the same
 * hltv_team_map_stats row, so upserts merge: a NULL from one page never erases a value
 * written by the other.
 */

const fs = require('fs');
const path = require('path');
const { norm } = require('./utils');
const P = require('./hltv-parse');

const TEAM_MAP_COLS = ['played', 'wins', 'draws', 'losses', 'rounds_played', 'rounds_won', 'pistols', 'pistols_won',
  'ct_round_pct', 't_round_pct', 'pick_pct', 'ban_pct', 'fk_round_win_pct', 'fd_round_win_pct'];

function statements(db) {
  const merge = (cols) => cols.map(c => `${c} = COALESCE(excluded.${c}, ${c})`).join(', ');
  return {
    team: db.prepare(`INSERT INTO hltv_teams (team_id, name, slug, name_norm, collected_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(team_id) DO UPDATE SET ${merge(['name', 'slug', 'name_norm', 'collected_at'])}`),
    teamMap: db.prepare(`INSERT INTO hltv_team_map_stats
      (team_id, map, window_start, window_end, ${TEAM_MAP_COLS.join(', ')}, collected_at)
      VALUES (?, ?, ?, ?, ${TEAM_MAP_COLS.map(() => '?').join(', ')}, ?)
      ON CONFLICT(team_id, map, window_start, window_end) DO UPDATE SET ${merge([...TEAM_MAP_COLS, 'collected_at'])}`),
    side: db.prepare(`INSERT INTO hltv_map_side_stats (map, window_start, window_end, ct_round_pct, t_round_pct,
      ct_pistol_pct, t_pistol_pct, ct_r2_conv_pct, t_r2_conv_pct, collected_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(map, window_start, window_end) DO UPDATE SET ${merge(['ct_round_pct', 't_round_pct', 'ct_pistol_pct',
        't_pistol_pct', 'ct_r2_conv_pct', 't_r2_conv_pct', 'collected_at'])}`),
    match: db.prepare(`INSERT INTO hltv_matches (match_id, slug, team1_id, team2_id, event, start_at, best_of, is_lan,
      veto_sim_json, veto_json, maps_json, collected_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(match_id) DO UPDATE SET slug = excluded.slug, team1_id = excluded.team1_id,
        team2_id = excluded.team2_id, event = excluded.event, start_at = COALESCE(excluded.start_at, start_at),
        best_of = excluded.best_of, is_lan = excluded.is_lan, veto_sim_json = excluded.veto_sim_json,
        veto_json = excluded.veto_json, maps_json = excluded.maps_json, collected_at = excluded.collected_at`),
    // A row first seen without the opponent link gets its missing side from the other team's own page.
    mapResult: db.prepare(`INSERT INTO hltv_map_results (mapstats_id, played_on, team_a_id, team_a_name,
      team_b_id, team_b_name, map, rounds_a, rounds_b, event, collected_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(mapstats_id) DO UPDATE SET team_b_id = excluded.team_a_id, team_b_name = excluded.team_a_name
      WHERE team_b_id IS NULL AND team_a_id <> excluded.team_a_id`),
    teamName: db.prepare('SELECT name FROM hltv_teams WHERE team_id = ?'),
    historyUntil: db.prepare(`UPDATE hltv_teams SET history_until = ?
      WHERE team_id = ? AND (history_until IS NULL OR history_until < ?)`),
  };
}

function upsertTeam(st, team, at) {
  if (!team?.id) return;
  st.team.run(team.id, team.name || null, team.slug || null, team.name ? norm(team.name) : null, at);
}

function teamMapRow(st, teamId, map, w, at, v) {
  st.teamMap.run(teamId, map, w.windowStart, w.windowEnd, ...TEAM_MAP_COLS.map(c => v[c] ?? null), at);
}

const HANDLERS = {
  matches: () => 'skipped', // list only drives target selection (scripts/cs-hltv-targets.js)
  match(st, cap, w, at) {
    const m = P.parseMatchPage(cap);
    if (!m.matchId || !m.team1 || !m.team2) throw new Error('match page without id or two teams');
    upsertTeam(st, m.team1, at);
    upsertTeam(st, m.team2, at);
    st.match.run(m.matchId, m.slug, m.team1.id, m.team2.id, m.event, m.startAt, m.bestOf, m.isLan ? 1 : 0,
      JSON.stringify(m.vetoSim), JSON.stringify(m.veto), JSON.stringify(m.maps), at);
    return 'matches';
  },
  'team-maps'(st, cap, w, at) {
    const r = P.parseTeamMaps(cap);
    if (!r.teamId) throw new Error('team-maps page without team id');
    const slug = (/\/stats\/teams\/maps\/\d+\/([^/?]+)/.exec(cap.url) || [])[1] || null;
    upsertTeam(st, { id: r.teamId, slug }, at);
    for (const m of r.maps) {
      const played = [m.wins, m.draws, m.losses].every(Number.isFinite) ? m.wins + m.draws + m.losses : null;
      teamMapRow(st, r.teamId, m.map, w, at, { played, wins: m.wins, draws: m.draws, losses: m.losses,
        pick_pct: m.pickPct, ban_pct: m.banPct, fk_round_win_pct: m.fkRoundWinPct, fd_round_win_pct: m.fdRoundWinPct });
    }
    return 'teamMaps';
  },
  'team-map'(st, cap, w, at) {
    const r = P.parseTeamMap(cap);
    if (!r.teamId || !r.map) throw new Error('team-map page without team id or map');
    teamMapRow(st, r.teamId, r.map, w, at, { played: r.played, wins: r.wins, draws: r.draws, losses: r.losses,
      rounds_played: r.roundsPlayed, rounds_won: r.roundsWon, pistols: r.pistols, pistols_won: r.pistolsWon,
      ct_round_pct: r.ctRoundPct, t_round_pct: r.tRoundPct, pick_pct: r.pickPct, ban_pct: r.banPct });
    return 'teamMaps';
  },
  'team-matches'(st, cap, w, at) {
    const r = P.parseTeamMatches(cap);
    if (!r.teamId) throw new Error('team-matches page without team id');
    upsertTeam(st, { id: r.teamId, slug: r.teamSlug }, at);
    const name = st.teamName.get(r.teamId)?.name || r.teamSlug;
    for (const m of r.rows) {
      st.mapResult.run(m.mapstatsId, m.playedOn, r.teamId, name, m.oppId, m.oppName, m.map, m.roundsTeam,
        m.roundsOpp, m.event, at);
    }
    const day = at.slice(0, 10);
    st.historyUntil.run(day, r.teamId, day);
    return 'mapResults';
  },
  'map-side'(st, cap, w, at) {
    const r = P.parseMapSide(cap);
    if (!r.map) throw new Error('map-side page without map');
    st.side.run(r.map, w.windowStart, w.windowEnd, r.ctRoundPct, r.tRoundPct, r.ctPistolPct, r.tPistolPct,
      r.ctR2ConvPct, r.tR2ConvPct, at);
    return 'mapSides';
  },
};

/**
 * @returns {{teams:number, teamMaps:number, mapSides:number, matches:number, mapResults:number,
 *   errors:Array<{file,message}>}} teamMaps and mapResults count page writes, not distinct rows.
 */
function ingestCaptureDir(db, dir, { windowStart, windowEnd }) {
  const st = statements(db);
  const out = { teams: 0, teamMaps: 0, mapSides: 0, matches: 0, mapResults: 0, errors: [] };
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  db.transaction(() => {
    for (const file of files) {
      try {
        const cap = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        const handler = HANDLERS[cap.kind];
        if (!handler) throw new Error(`unknown kind "${cap.kind}"`);
        const key = handler(st, cap, { windowStart, windowEnd }, cap.capturedAt || new Date().toISOString());
        if (out[key] != null) out[key]++;
      } catch (e) {
        out.errors.push({ file, message: e.message });
      }
    }
  })();
  out.teams = db.prepare('SELECT COUNT(*) c FROM hltv_teams').get().c;
  return out;
}

/** Stats window of a collection folder: the 3 months up to its day (the period the pages were filtered by). */
function collectionWindow(day) {
  const end = new Date(`${day}T00:00:00Z`);
  const start = new Date(end);
  start.setUTCMonth(start.getUTCMonth() - 3);
  return { windowStart: start.toISOString().slice(0, 10), windowEnd: day };
}

/**
 * Post-veto refresh from the CS Lab button: the user's own browser captured one match page; it replaces
 * match-<id>.json in the newest collection folder that already holds that match, and the folder is re-ingested
 * with its own window, exactly like the weekly collection.
 */
function recaptureMatch(db, dataRoot, matchId, cap) {
  if (!cap || cap.kind !== 'match' || typeof cap.text !== 'string' || typeof cap.url !== 'string') {
    return { error: 'not_a_match_capture' };
  }
  if (P.parseMatchPage(cap).matchId !== matchId) return { error: 'wrong_match' };
  const file = `match-${matchId}.json`;
  if (!fs.existsSync(dataRoot)) return { error: 'not_collected' };
  const day = fs.readdirSync(dataRoot)
    .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && fs.existsSync(path.join(dataRoot, d, file))).sort().pop();
  if (!day) return { error: 'not_collected' };
  const { kind, url, capturedAt, meta, text, links } = cap;
  const dir = path.join(dataRoot, day);
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ kind, url, capturedAt, meta, text,
    links: Array.isArray(links) ? links : [] }));
  return { day, ...ingestCaptureDir(db, dir, collectionWindow(day)) };
}

module.exports = { ingestCaptureDir, collectionWindow, recaptureMatch };
