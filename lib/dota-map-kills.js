'use strict';

/**
 * dota-map-kills.js — settles Dota2 `totalKills` market tips (Pinnacle "Total kills (map N)").
 *
 * match_results has no kill counts, so these shadow rows used to be voided after 2d. OpenDota
 * /api/proMatches lists every pro map with radiant_score + dire_score (= the map's kills),
 * series_id and start_time: the map N of a series is its Nth game by start_time.
 * Runs inside the existing MT settle cron (bot.js), before settleShadowTips.
 */

const { nameMatches } = require('./name-match');
const { expandAlias } = require('./dota-team-aliases');
const { log } = require('./utils');

const PRO_MATCHES_URL = 'https://api.opendota.com/api/proMatches';
const HTTP_TIMEOUT_MS = 20000;
const MAX_PAGES = 5;                    // 100 maps a page; ~5 pages ≈ the last 2-3 days
const SETTLE_AFTER_START_MS = 30 * 60 * 1000;
const WINDOW_BEFORE_S = 2 * 3600;       // series may start a bit before the listed time
const WINDOW_AFTER_S = 12 * 3600;

const sameTeam = (a, b) => nameMatches(expandAlias(a), expandAlias(b)).match;

function _mapNumber(tip) {
  try { return parseInt(JSON.parse(tip.meta_json || '{}').mapNumber, 10) || 1; } catch (_) { return 1; }
}

function _anchorSec(tip) {
  const ms = Date.parse(tip.match_start_at || '') || Date.parse(String(tip.created_at).replace(' ', 'T') + 'Z');
  return Math.floor(ms / 1000);
}

/** Kills of the tip's map, from a proMatches list; null when that map is not (yet) there. */
function mapKills(proMatches, tip) {
  const anchor = _anchorSec(tip);
  const series = new Map();
  for (const m of proMatches) {
    if (!(m.start_time >= anchor - WINDOW_BEFORE_S && m.start_time <= anchor + WINDOW_AFTER_S)) continue;
    const direct = sameTeam(tip.team1, m.radiant_name) && sameTeam(tip.team2, m.dire_name);
    const swapped = sameTeam(tip.team1, m.dire_name) && sameTeam(tip.team2, m.radiant_name);
    if (!direct && !swapped) continue;
    const key = m.series_id || m.match_id;
    if (!series.has(key)) series.set(key, []);
    series.get(key).push(m);
  }
  if (series.size !== 1) return null; // none, or ambiguous (two series of the pair in the window)
  const games = [...series.values()][0].sort((a, b) => a.start_time - b.start_time);
  const g = games[_mapNumber(tip) - 1];
  if (!g) return null;
  return { kills: (g.radiant_score || 0) + (g.dire_score || 0), matchId: g.match_id };
}

function outcome(side, line, kills) {
  if (Math.abs(kills - line) < 1e-9) return 'void';
  const over = kills > line;
  return (String(side).toLowerCase() === 'over') === over ? 'win' : 'loss';
}

async function _fetchJson(url) {
  const key = process.env.OPENDOTA_API_KEY;
  const u = key ? `${url}${url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(key)}` : url;
  const r = await fetch(u, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`opendota HTTP ${r.status}`);
  return r.json();
}

async function fetchProMatchesSince(oldestSec, fetchJson = _fetchJson) {
  const all = [];
  let lastId = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await fetchJson(lastId ? `${PRO_MATCHES_URL}?less_than_match_id=${lastId}` : PRO_MATCHES_URL);
    if (!Array.isArray(page) || !page.length) break;
    all.push(...page);
    lastId = page[page.length - 1].match_id;
    if (page[page.length - 1].start_time < oldestSec) break;
  }
  return all;
}

/** Settles pending dota2 totalKills shadow rows whose map is on OpenDota. Returns counts. */
async function settleDotaMapKills(db, { fetchJson = _fetchJson, nowMs = Date.now() } = {}) {
  const pending = db.prepare(`
    SELECT * FROM market_tips_shadow
    WHERE result IS NULL AND sport = 'dota2' AND market = 'totalKills' AND COALESCE(archived, 0) = 0
  `).all().filter(t => _anchorSec(t) * 1000 <= nowMs - SETTLE_AFTER_START_MS);
  if (!pending.length) return { settled: 0, pending: 0 };

  const oldest = Math.min(...pending.map(_anchorSec)) - WINDOW_BEFORE_S;
  const pro = await fetchProMatchesSince(oldest, fetchJson);
  const update = db.prepare(`
    UPDATE market_tips_shadow SET result = ?, settled_at = datetime('now'), profit_units = ?
    WHERE id = ? AND result IS NULL
  `);
  const propagate = require('./mt-result-propagator');
  let settled = 0;
  for (const t of pending) {
    const k = mapKills(pro, t);
    if (!k) continue;
    const result = outcome(t.side, Number(t.line), k.kills);
    const stake = t.stake_units || 1;
    const profit = result === 'win' ? stake * (t.odd - 1) : result === 'loss' ? -stake : 0;
    if (!update.run(result, profit, t.id).changes) continue;
    settled++;
    log('INFO', 'MT-SHADOW', `dota kills settle #${t.id} ${t.team1} vs ${t.team2} map${_mapNumber(t)}: ` +
      `${k.kills} kills (od ${k.matchId}) ${t.side} ${t.line} → ${result}`);
    try {
      propagate(db, t, result, profit);
    } catch (e) {
      log('WARN', 'MT-SHADOW', `propagator err id=${t.id} dota2 totalKills: ${e.message}`);
    }
  }
  return { settled, pending: pending.length };
}

module.exports = { mapKills, outcome, settleDotaMapKills, fetchProMatchesSince };
