'use strict';

/**
 * vlr-lab-read-teams.js — Valorant Lab read model, per-team views (agents, economy, players, form, H2H,
 * map history). Display-only: reads the vlr_* cache, never writes. Per-match aggregates cover the team's
 * last 15 finished matches (R17).
 */

const S = require('./vlr-lab-store');
const { SMALL_N, pct, ratio, sum, patchInfo } = require('./vlr-lab-read');

const DAY_MS = 86400e3;
const RECENT_COMP_MATCHES = 3;
const FORM_SERIES = 10;
const ROSTER_RECENT_MATCHES = 3;

const lc = (s) => String(s || '').toLowerCase();
const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const round2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const mean = (rows, f) => {
  const vals = rows.map(f).filter(v => v != null && Number.isFinite(Number(v))).map(Number);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
};

/** Agents per (match, map) of the team, newest match first. */
function agentsByMapMatch(db, teamId) {
  const out = new Map();
  for (const r of S.teamPlayerRows(db, teamId, 15)) {
    if (!r.map || !r.agent) continue;
    if (!out.has(r.map)) out.set(r.map, new Map());
    const byMatch = out.get(r.map);
    if (!byMatch.has(r.match_id)) byMatch.set(r.match_id, []);
    byMatch.get(r.match_id).push(lc(r.agent));
  }
  return out;
}

function compChanges(topAgents, lastMatches) {
  const counts = new Map();
  for (const agents of lastMatches) for (const a of new Set(agents)) counts.set(a, (counts.get(a) || 0) + 1);
  const top = new Set(topAgents.map(lc));
  const ins = [...counts].filter(([a, c]) => c >= 2 && !top.has(a)).sort((x, y) => y[1] - x[1]);
  const outs = topAgents.map(lc).filter(a => (counts.get(a) || 0) < 2);
  return ins.map(([agent, inLast3], i) => ({ in: agent, out: outs[i] || null, inLast3 }));
}

function agentsView(db, teamId) {
  const recent = agentsByMapMatch(db, teamId);
  const view = {};
  for (const comp of S.teamComps(db, teamId)) {
    if (view[comp.map]) continue; // comps come sorted by times desc, so the first per map is the top one
    const byMatch = recent.get(comp.map) || new Map();
    const last = [...byMatch.values()].slice(0, RECENT_COMP_MATCHES);
    view[comp.map] = { topComp: { agents: comp.agents, times: comp.times }, changes: compChanges(comp.agents, last) };
  }
  return view;
}

function economyStats(rows) {
  const pistolW = sum(rows, e => e.pistol_w);
  const pistolP = sum(rows, e => e.pistol_p);
  const convP = sum(rows, e => e.conv_p);
  const ratePct = (w, p) => pct(sum(rows, e => e[w]), sum(rows, e => e[p]));
  return {
    pistolW, pistolP, pistolPct: pct(pistolW, pistolP),
    convPct: round2(ratio(sum(rows, e => e.conv_w), convP)),
    ecoPct: ratePct('eco_w', 'eco_p'), halfPct: ratePct('half_w', 'half_p'), fullPct: ratePct('full_w', 'full_p'),
    n: rows.length, small: rows.length < SMALL_N,
  };
}

function economyView(db, teamId) {
  const rows = S.teamEconomyRows(db, teamId, 15);
  const byMap = {};
  for (const map of new Set(rows.map(r => r.map))) byMap[map] = economyStats(rows.filter(r => r.map === map));
  return { all: economyStats(rows), byMap };
}

function rosterAlerts(rosterPlayers, recentRows, recentMatchIds) {
  const appearances = new Map();
  for (const r of recentRows) {
    if (!recentMatchIds.has(r.match_id)) continue;
    const a = appearances.get(r.player_id) || { name: r.player_name, matches: new Set() };
    a.matches.add(r.match_id);
    appearances.set(r.player_id, a);
  }
  const inRoster = new Set(rosterPlayers.map(p => p.playerId));
  const alerts = [];
  for (const [playerId, a] of appearances) {
    // 2+ of the recent series, so a one-off stand-in does not trip the alert
    if (!inRoster.has(playerId) && a.matches.size >= 2) alerts.push({ playerId, name: a.name, kind: 'not_in_roster' });
  }
  for (const p of rosterPlayers) {
    if (!appearances.has(p.playerId)) alerts.push({ playerId: p.playerId, name: p.alias, kind: 'roster_no_recent' });
  }
  return alerts;
}

function playerAgents(rows) {
  const counts = new Map();
  for (const r of rows) if (r.agent) counts.set(r.agent, (counts.get(r.agent) || 0) + 1);
  return [...counts].map(([agent, n]) => ({ agent, n })).sort((a, b) => b.n - a.n || a.agent.localeCompare(b.agent));
}

function playersView(db, teamId) {
  const rows = S.teamPlayerRows(db, teamId, 15);
  const byPlayer = new Map();
  for (const r of rows) {
    if (!byPlayer.has(r.player_id)) byPlayer.set(r.player_id, []);
    byPlayer.get(r.player_id).push(r);
  }
  const players = [...byPlayer].map(([playerId, prows]) => {
    const series = prows.filter(r => r.map_pos === 0);
    return {
      playerId, name: prows[0].player_name, n: series.length,
      rating: round2(mean(series, r => r.rating)), acs: round1(mean(series, r => r.acs)),
      kast: round1(mean(series, r => r.kast)), adr: round1(mean(series, r => r.adr)),
      hsPct: round1(mean(series, r => r.hs_pct)), fk: round1(mean(series, r => r.fk)),
      fd: round1(mean(series, r => r.fd)),
      fkfd: round1(mean(series, r => (r.fk == null || r.fd == null ? null : r.fk - r.fd))),
      agents: playerAgents(prows.filter(r => r.map_pos > 0)),
    };
  }).sort((a, b) => b.n - a.n || String(a.name).localeCompare(String(b.name)));
  const team = S.getTeam(db, teamId);
  const roster = team && team.roster_json ? JSON.parse(team.roster_json).players || [] : [];
  const recentIds = new Set(S.teamFinishedMatches(db, teamId, ROSTER_RECENT_MATCHES).map(m => m.match_id));
  return { players, rosterAlert: roster.length ? rosterAlerts(roster, rows, recentIds) : [] };
}

function formView(db, teamId) {
  const matches = S.teamFinishedMatches(db, teamId, FORM_SERIES);
  let margins = 0;
  let maps = 0;
  const series = matches.map(m => {
    const isT1 = m.team1_id === teamId;
    const oppTeam = S.getTeam(db, isT1 ? m.team2_id : m.team1_id);
    const [a, b] = String(m.score || '').split('-');
    for (const mp of S.getMatch(db, m.match_id).maps) {
      if (mp.t1_rounds == null || mp.t2_rounds == null) continue;
      margins += isT1 ? mp.t1_rounds - mp.t2_rounds : mp.t2_rounds - mp.t1_rounds;
      maps += 1;
    }
    return {
      date: m.start_at ? m.start_at.slice(0, 10) : null, opp: oppTeam ? oppTeam.name : null,
      won: m.winner_id === teamId, score: m.score ? (isT1 ? `${a}-${b}` : `${b}-${a}`) : null, event: m.event,
    };
  });
  const w = series.filter(s => s.won).length;
  return { series, wl: { w, l: series.length - w }, avgMargin: round1(ratio(margins, maps)) };
}

function h2hView(match) {
  const rows = match.h2h_json ? JSON.parse(match.h2h_json) : [];
  return rows.map(r => ({ date: r.date, winner: r.winner, score: r.score, event: r.event }));
}

function mapHistoryView(db, teamId, map, { windowDays = 90, now = new Date() } = {}) {
  const since = new Date(now.getTime() - windowDays * DAY_MS).toISOString().slice(0, 10);
  const { patchStartDay } = patchInfo(S.teamFinishedMatches(db, teamId, 15));
  const wl = (w, l) => `${w}-${l}`;
  return S.teamMapGames(db, teamId, since).filter(g => g.map === map).map(g => ({
    playedOn: g.played_on, opp: g.opp_name, score: wl(g.rounds_for, g.rounds_against),
    atk: wl(g.atk_w, g.atk_l), def: wl(g.def_w, g.def_l),
    ot: g.ot_w + g.ot_l > 0 ? wl(g.ot_w, g.ot_l) : null,
    startSide: g.start_side, oldPatch: patchStartDay ? g.played_on < patchStartDay : false,
  }));
}

module.exports = { agentsView, economyView, playersView, formView, h2hView, mapHistoryView };
