'use strict';

/**
 * vlr-lab-store.js — reads/writes the vlr_* tables (migration 139). Display-only data for the Valorant Lab.
 * Team stats are replaced wholesale on each fetch (VLR pages are the full list, so merging would accumulate
 * stale rows); match rows are upserted by id.
 */

const { norm } = require('./utils');

const json = (v) => (v == null ? null : JSON.stringify(v));

function upsertTeam(db, { teamId, name, slug, roster, rosterAt, statsAt }) {
  db.prepare(`INSERT INTO vlr_teams (team_id, name, slug, name_norm, roster_json, roster_at, stats_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(team_id) DO UPDATE SET name = COALESCE(excluded.name, name), slug = COALESCE(excluded.slug, slug),
      name_norm = COALESCE(excluded.name_norm, name_norm), roster_json = COALESCE(excluded.roster_json, roster_json),
      roster_at = COALESCE(excluded.roster_at, roster_at), stats_at = COALESCE(excluded.stats_at, stats_at)`)
    .run(teamId, name || null, slug || null, name ? norm(name) : null, json(roster), rosterAt || null,
      statsAt || null);
}

function replaceTeamStats(db, teamId, { maps, comps, games }, fetchedAt) {
  const insMap = db.prepare(`INSERT INTO vlr_team_map_stats (team_id, map, played, wins, losses, atk_first,
    def_first, atk_rw, atk_rl, def_rw, def_rl, fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insComp = db.prepare(`INSERT INTO vlr_team_map_comps (team_id, map, comp_key, agents_json, times, fetched_at)
    VALUES (?,?,?,?,?,?)`);
  const insGame = db.prepare(`INSERT OR REPLACE INTO vlr_team_map_games (team_id, map, played_on, opp_name,
    rounds_for, rounds_against, atk_w, atk_l, def_w, def_l, ot_w, ot_l, start_side, event, stage, fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.transaction(() => {
    for (const t of ['vlr_team_map_stats', 'vlr_team_map_comps', 'vlr_team_map_games']) {
      db.prepare(`DELETE FROM ${t} WHERE team_id = ?`).run(teamId);
    }
    for (const m of maps) {
      insMap.run(teamId, m.map, m.played, m.wins, m.losses, m.atkFirst, m.defFirst, m.atkRw, m.atkRl, m.defRw,
        m.defRl, fetchedAt);
    }
    for (const c of comps) {
      const agents = [...c.agents].sort();
      insComp.run(teamId, c.map, agents.join(','), JSON.stringify(agents), c.times, fetchedAt);
    }
    for (const g of games) {
      insGame.run(teamId, g.map, g.playedOn, g.oppName, g.roundsFor, g.roundsAgainst, g.atkW, g.atkL, g.defW,
        g.defL, g.otW, g.otL, g.startSide, g.event, g.stage, fetchedAt);
    }
  })();
}

/**
 * match = parseMatchPage output ({team1:{id,tag}, team2:{id,tag}, maps:[{pos,...}], players:[{mapPos,...}], ...})
 * plus {matchId, fetchedAt}. Maps/players are rewritten so a re-fetch never leaves rows of a prior parse.
 */
function upsertMatch(db, match) {
  const t1 = match.team1 || {};
  const t2 = match.team2 || {};
  db.transaction(() => {
    db.prepare(`INSERT INTO vlr_matches (match_id, slug, team1_id, team2_id, team1_tag, team2_tag, event, stage,
      start_at, best_of, patch, status, veto_json, h2h_json, past_json, winner_id, score, fetched_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(match_id) DO UPDATE SET slug = excluded.slug, team1_id = excluded.team1_id,
        team2_id = excluded.team2_id, team1_tag = excluded.team1_tag, team2_tag = excluded.team2_tag,
        event = excluded.event, stage = excluded.stage, start_at = COALESCE(excluded.start_at, start_at),
        best_of = excluded.best_of, patch = excluded.patch, status = excluded.status,
        veto_json = excluded.veto_json, h2h_json = excluded.h2h_json, past_json = excluded.past_json,
        winner_id = excluded.winner_id, score = excluded.score, fetched_at = excluded.fetched_at`)
      .run(match.matchId, match.slug || null, t1.id ?? null, t2.id ?? null, t1.tag || null, t2.tag || null,
        match.event || null, match.stage || null, match.startAt || null, match.bestOf ?? null, match.patch || null,
        match.status || null, json(match.veto), json(match.h2h), json(match.past), match.winnerId ?? null,
        match.score || null, match.fetchedAt);
    db.prepare('DELETE FROM vlr_match_maps WHERE match_id = ?').run(match.matchId);
    db.prepare('DELETE FROM vlr_match_players WHERE match_id = ?').run(match.matchId);
    const insMap = db.prepare(`INSERT INTO vlr_match_maps (match_id, map_pos, map, picked_by, t1_rounds, t2_rounds,
      t1_atk_rw, t1_def_rw, t2_atk_rw, t2_def_rw, t1_start_side) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    for (const m of match.maps || []) {
      insMap.run(match.matchId, m.pos, m.map, m.pickedBy ?? null, m.t1Rounds ?? null, m.t2Rounds ?? null,
        m.t1AtkRw ?? null, m.t1DefRw ?? null, m.t2AtkRw ?? null, m.t2DefRw ?? null, m.t1StartSide ?? null);
    }
    const insPlayer = db.prepare(`INSERT INTO vlr_match_players (match_id, map_pos, player_id, player_name, team_id,
      agent, rating, acs, k, d, a, kast, adr, hs_pct, fk, fd) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const p of match.players || []) {
      insPlayer.run(match.matchId, p.mapPos, p.playerId, p.playerName ?? null, p.teamId ?? null, p.agent ?? null,
        p.rating ?? null, p.acs ?? null, p.k ?? null, p.d ?? null, p.a ?? null, p.kast ?? null, p.adr ?? null,
        p.hsPct ?? null, p.fk ?? null, p.fd ?? null);
    }
  })();
}

function upsertEconomy(db, matchId, rows, at) {
  const ins = db.prepare(`INSERT OR REPLACE INTO vlr_match_economy (match_id, map_pos, team_id, pistol_w, pistol_p,
    conv_w, conv_p, eco_w, eco_p, half_w, half_p, full_w, full_p) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.transaction(() => {
    for (const r of rows) {
      ins.run(matchId, r.mapPos, r.teamId, r.pistolW, r.pistolP, r.convW, r.convP, r.ecoW, r.ecoP, r.halfW,
        r.halfP, r.fullW, r.fullP);
    }
    db.prepare('UPDATE vlr_matches SET economy_at = ? WHERE match_id = ?').run(at, matchId);
  })();
}

function getTeam(db, teamId) {
  return db.prepare('SELECT * FROM vlr_teams WHERE team_id = ?').get(teamId) || null;
}

function getMatch(db, matchId) {
  const match = db.prepare('SELECT * FROM vlr_matches WHERE match_id = ?').get(matchId);
  if (!match) return null;
  match.maps = db.prepare('SELECT * FROM vlr_match_maps WHERE match_id = ? ORDER BY map_pos').all(matchId);
  match.players = db.prepare('SELECT * FROM vlr_match_players WHERE match_id = ? ORDER BY map_pos, team_id, player_id')
    .all(matchId);
  match.economy = db.prepare('SELECT * FROM vlr_match_economy WHERE match_id = ? ORDER BY map_pos, team_id')
    .all(matchId);
  return match;
}

function teamFinishedMatches(db, teamId, limit = 15) {
  return db.prepare(`SELECT * FROM vlr_matches WHERE status = 'finished' AND (team1_id = ? OR team2_id = ?)
    ORDER BY start_at DESC LIMIT ?`).all(teamId, teamId, limit);
}

function teamMapGames(db, teamId, sinceIso) {
  return db.prepare('SELECT * FROM vlr_team_map_games WHERE team_id = ? AND played_on >= ? ORDER BY played_on DESC')
    .all(teamId, sinceIso);
}

function teamMapStats(db, teamId) {
  return db.prepare('SELECT * FROM vlr_team_map_stats WHERE team_id = ? ORDER BY played DESC').all(teamId);
}

function teamComps(db, teamId) {
  return db.prepare('SELECT * FROM vlr_team_map_comps WHERE team_id = ? ORDER BY times DESC').all(teamId)
    .map(r => ({ ...r, agents: JSON.parse(r.agents_json) }));
}

/** Economy rows of the team's last `limit` finished matches, each with its map name (pool + economy views). */
function teamEconomyRows(db, teamId, limit = 15) {
  return db.prepare(`SELECT e.*, mm.map, m.start_at, m.patch FROM vlr_match_economy e
    JOIN vlr_match_maps mm ON mm.match_id = e.match_id AND mm.map_pos = e.map_pos
    JOIN (SELECT match_id, start_at, patch FROM vlr_matches WHERE status = 'finished'
      AND (team1_id = ? OR team2_id = ?) ORDER BY start_at DESC LIMIT ?) m ON m.match_id = e.match_id
    WHERE e.team_id = ? ORDER BY m.start_at DESC, e.map_pos`).all(teamId, teamId, limit, teamId);
}

/** Player rows (map_pos 0 = whole series) of the team's last `limit` finished matches; map is NULL for map_pos 0. */
function teamPlayerRows(db, teamId, limit = 15) {
  return db.prepare(`SELECT p.*, mm.map, m.start_at FROM vlr_match_players p
    JOIN (SELECT match_id, start_at FROM vlr_matches WHERE status = 'finished'
      AND (team1_id = ? OR team2_id = ?) ORDER BY start_at DESC LIMIT ?) m ON m.match_id = p.match_id
    LEFT JOIN vlr_match_maps mm ON mm.match_id = p.match_id AND mm.map_pos = p.map_pos
    WHERE p.team_id = ? ORDER BY m.start_at DESC, p.match_id DESC, p.map_pos`).all(teamId, teamId, limit, teamId);
}

module.exports = {
  upsertTeam, replaceTeamStats, upsertMatch, upsertEconomy, getTeam, getMatch, teamFinishedMatches,
  teamMapGames, teamMapStats, teamComps, teamEconomyRows, teamPlayerRows,
};
