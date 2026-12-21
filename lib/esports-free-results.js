'use strict';

/**
 * esports-free-results.js — quota-free series results for settlement.
 *
 * PandaScore's free tier (1000 req/h) was the only results source for LoL and Valorant.
 * LoL now comes from the lolesports API (same public key the bot uses for live stats) and
 * Valorant from VLR.gg's results page (lib/vlr scrapes its per-map pages). Rows use the
 * PandaScore final_score shape ("Bo3 2-1") so the settle path reads them unchanged.
 * CS has no quota-free source (HLTV is Cloudflare-blocked) and stays on PandaScore.
 */

const https = require('https');

const RIOT_KEY = '0TvQnueqKa5mxJntVWt0w4LpLfEkrV1Ta8rQBb9Z'; // public key of lolesports.com
const MAP_MINUTES = 45;      // VLR lists the start; resolved_at = start + maps played × 45min
const MAX_PAGES = 5;
const HTTP_TIMEOUT_MS = 20000;

const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function _get(host, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0', ...headers } }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.setTimeout(HTTP_TIMEOUT_MS, () => req.destroy(new Error(`${host} timeout`)));
    req.end();
  });
}

function _decode(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&ndash;/g, '–').replace(/\s+/g, ' ').trim();
}

/** "5h 34m" / "1d 2h" / "45m" → ms */
function _etaMs(eta) {
  let ms = 0;
  for (const [, n, u] of String(eta).matchAll(/(\d+)\s*([wdhm])/g)) {
    ms += Number(n) * { w: 604800e3, d: 86400e3, h: 3600e3, m: 60e3 }[u];
  }
  return ms;
}

/** Completed series from a VLR.gg /matches/results page. */
function parseVlrResults(html, nowMs = Date.now()) {
  const rows = [];
  const blocks = String(html).split(/<a href="\/(?=\d+\/[^"]*" class="wf-module-item match-item)/).slice(1);
  for (const b of blocks) {
    const id = (b.match(/^(\d+)\//) || [])[1];
    const teams = [...b.matchAll(/<div class="match-item-vs-team ?([^"]*)">([\s\S]*?)match-item-vs-team-score[^>]*>\s*(\d+)\s*</g)];
    if (!id || teams.length !== 2) continue;
    const name = (chunk) => _decode((chunk.match(/<div class="text-of">\s*(?:<span[^>]*><\/span>)?([\s\S]*?)<\/div>/) || [])[1] || '');
    const [t1, t2] = teams.map(m => name(m[2]));
    let [s1, s2] = teams.map(m => Number(m[3]));
    // A Bo1 is listed with its round score (13-5): a series never goes past 3 maps won.
    if (Math.max(s1, s2) > 3) [s1, s2] = s1 > s2 ? [1, 0] : [0, 1];
    const w = teams.findIndex(m => /mod-winner/.test(m[1]));
    if (!t1 || !t2 || w < 0 || s1 === s2) continue;
    const eta = (b.match(/class="ml-eta[^"]*">([^<]*)</) || [])[1];
    if (!eta) continue;
    const ev = b.match(/match-item-event text-of">[\s\S]*?<\/div>([\s\S]*?)<\/div>/);
    const startMs = nowMs - _etaMs(eta);
    rows.push({
      matchId: `valorant_vlr_${id}`, game: 'valorant', team1: t1, team2: t2,
      winner: w === 0 ? t1 : t2,
      score: `Bo${2 * Math.max(s1, s2) - 1} ${s1}-${s2}`,
      league: _decode(ev ? ev[1] : 'Valorant').slice(0, 120) || 'Valorant',
      resolvedAt: sqlTime(startMs + (s1 + s2) * MAP_MINUTES * 60e3),
    });
  }
  return rows;
}

/** Completed bestOf series from lolesports getSchedule events. */
function riotEventsToRows(events) {
  const rows = [];
  for (const e of events || []) {
    const m = e.match;
    const [a, b] = m?.teams || [];
    if (e.state !== 'completed' || !a?.result || !b?.result) continue;
    const g1 = a.result.gameWins, g2 = b.result.gameWins;
    if (!Number.isFinite(g1) || !Number.isFinite(g2) || g1 === g2) continue;
    const winner = a.result.outcome === 'win' ? a.name : b.result.outcome === 'win' ? b.name : (g1 > g2 ? a.name : b.name);
    const bo = Number(m.strategy?.count) || (2 * Math.max(g1, g2) - 1);
    rows.push({
      matchId: `lol_riot_${m.id}`, game: 'lol', team1: a.name, team2: b.name, winner,
      score: `Bo${bo} ${g1}-${g2}`,
      league: String(e.league?.name || 'LoL').slice(0, 120),
      resolvedAt: sqlTime(Date.parse(e.startTime) + (g1 + g2) * MAP_MINUTES * 60e3),
    });
  }
  return rows;
}

/**
 * Finished Dota series from OpenDota /api/proMatches maps (series_type 0=Bo1, 1=Bo3, 2=Bo5).
 * Teams swap radiant/dire between maps, so wins are counted by team name. team1 = the
 * radiant side of the first map. A series whose first listed map is before completeFromSec is skipped: its earlier
 * maps may be past the end of the list, and a 2-1 without its first map reads as 2-0.
 */
function openDotaSeriesToRows(proMatches, { completeFromSec = -Infinity } = {}) {
  const bySeries = new Map();
  for (const m of proMatches || []) {
    if (!m.series_id || !m.radiant_name || !m.dire_name || m.radiant_win == null) continue;
    if (!bySeries.has(m.series_id)) bySeries.set(m.series_id, []);
    bySeries.get(m.series_id).push(m);
  }
  const rows = [];
  for (const [sid, maps] of bySeries) {
    maps.sort((a, b) => a.start_time - b.start_time);
    const bo = { 0: 1, 1: 3, 2: 5 }[maps[0].series_type];
    if (!bo || maps[0].start_time < completeFromSec) continue;
    const t1 = maps[0].radiant_name, t2 = maps[0].dire_name;
    const wins = { [t1]: 0, [t2]: 0 };
    for (const m of maps) {
      const w = m.radiant_win ? m.radiant_name : m.dire_name;
      if (!(w in wins)) { wins[t1] = -1; break; } // roster/name changed mid-series: skip
      wins[w]++;
    }
    const need = (bo + 1) / 2;
    if (wins[t1] < 0 || Math.max(wins[t1], wins[t2]) !== need) continue;
    const last = maps[maps.length - 1];
    rows.push({
      matchId: `dota2_odseries_${sid}`, game: 'dota2', team1: t1, team2: t2,
      winner: wins[t1] === need ? t1 : t2,
      score: `Bo${bo} ${wins[t1]}-${wins[t2]}`,
      league: String(maps[0].league_name || 'Dota 2').trim().slice(0, 120),
      resolvedAt: sqlTime((last.start_time + (last.duration || 0)) * 1000),
    });
  }
  return rows;
}

const MAX_SERIES_SEC = 12 * 3600; // longer than any Bo5, breaks included

async function fetchOpenDotaResults({ daysBack = 3, nowMs = Date.now() } = {}) {
  const { fetchProMatchesSince } = require('./dota-map-kills');
  const pro = await fetchProMatchesSince(Math.floor(nowMs / 1000) - daysBack * 86400 - MAX_SERIES_SEC);
  const oldest = pro.reduce((min, m) => Math.min(min, m.start_time), Infinity);
  return openDotaSeriesToRows(pro, { completeFromSec: oldest + MAX_SERIES_SEC });
}

async function fetchRiotResults({ daysBack = 3, nowMs = Date.now() } = {}) {
  const since = nowMs - daysBack * 86400e3;
  const rows = [];
  let token = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const path = `/persisted/gw/getSchedule?hl=en-US${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`;
    const r = await _get('esports-api.lolesports.com', path, { 'x-api-key': RIOT_KEY });
    if (r.status !== 200) throw new Error(`lolesports HTTP ${r.status}`);
    const sched = JSON.parse(r.body)?.data?.schedule;
    const events = sched?.events || [];
    rows.push(...riotEventsToRows(events.filter(e => Date.parse(e.startTime) >= since)));
    if (!events.length || Date.parse(events[0].startTime) < since || !sched.pages?.older) break;
    token = sched.pages.older;
  }
  return rows;
}

async function fetchVlrResults({ daysBack = 3, nowMs = Date.now() } = {}) {
  const since = sqlTime(nowMs - daysBack * 86400e3);
  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await _get('www.vlr.gg', `/matches/results?page=${page}`);
    if (r.status !== 200) throw new Error(`vlr HTTP ${r.status}`);
    const pageRows = parseVlrResults(r.body, nowMs);
    rows.push(...pageRows.filter(x => x.resolvedAt >= since));
    if (!pageRows.length || pageRows.some(x => x.resolvedAt < since)) break;
    await new Promise(res => setTimeout(res, 2000)); // VLR asks for >= 2s between requests
  }
  return rows;
}

module.exports = {
  parseVlrResults, riotEventsToRows, openDotaSeriesToRows,
  fetchRiotResults, fetchVlrResults, fetchOpenDotaResults, MAP_MINUTES,
};
