'use strict';

/**
 * dota-snapshot-collector.js — Dota live research data: every minute, for each live Pinnacle Dota match, the raw
 * game state (OpenDota/Steam RT: gold, kills, game time) paired with Pinnacle's live lines (series and the map in
 * play, read fresh, with their fetch time). After a map ends, fillMapWinners writes who won it.
 *
 * Question it answers (2026-12-21): does the game state add information beyond Pinnacle's live map line? That
 * needs the map line (the series line barely moves on a 2k gold swing), the state as observed (no model mixed in)
 * and the map result — the test is the Benter blend (lib/market-blend) on those rows, out of sample.
 * Research only: nothing here emits tips.
 */

const http = require('http');

const OPENDOTA_MATCH_URL = 'https://api.opendota.com/api/matches/';
// A map is over well within this after its last snapshot; OpenDota parses a pro match within minutes.
const WINNER_AFTER_MS = 60 * 60e3;
// Past this a map whose result never showed up is marked 0 and left alone.
const WINNER_GIVE_UP_MS = 3 * 86400e3;
const WINNER_BATCH = 20;

function _httpGetJson(serverBase, path, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const u = new URL(serverBase + path);
    const req = http.request({
      method: 'GET', hostname: u.hostname, port: u.port,
      path: u.pathname + u.search, timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

const _impliedP1 = (o1, o2) => (o1 > 1 && o2 > 1 ? (1 / o1) / (1 / o1 + 1 / o2) : null);

async function collectSnapshot(serverBase, db, { pinnacle = require('./pinnacle'), getJson = _httpGetJson } = {}) {
  if (!db) return { ok: false, error: 'db indisponível' };
  const matches = await getJson(serverBase, '/dota-matches');
  if (!Array.isArray(matches)) return { ok: false, error: 'no dota-matches' };
  const live = matches.filter(m => m.status === 'live' && /^pin_\d+$/.test(String(m.id)));
  if (!live.length) return { ok: true, captured: 0, reason: 'no_live_pinnacle' };

  const insert = db.prepare(`
    INSERT INTO dota_live_snapshots
    (captured_at, match_id, team1, team2, game_time, gold_diff, kills_diff, radiant_kills, dire_kills,
     pinnacle_odds_t1, pinnacle_odds_t2, implied_p1_dejuiced, source,
     map_period, pin_map_odds_t1, pin_map_odds_t2, pin_fetched_at, od_match_id, team1_radiant)
    VALUES (datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const lastOfGame = db.prepare(`SELECT MAX(game_time) AS game_time, MIN(map_period) AS map_period
    FROM dota_live_snapshots WHERE od_match_id = ?`);

  let captured = 0;
  for (const m of live) {
    const stats = await getJson(serverBase,
      `/opendota-live?team1=${encodeURIComponent(m.team1)}&team2=${encodeURIComponent(m.team2)}`, 8000);
    if (!stats?.hasLiveStats) continue;
    // Pinnacle home = /dota-matches team1.
    const lines = await pinnacle.getLiveSeriesAndMapLines(String(m.id).slice(4));
    if (!lines.series && !lines.map) continue;
    // Between maps OpenDota keeps returning the finished game, while Pinnacle already prices the next map: that
    // pair would carry the previous map's result (37 of 92 rows, 2026-12-21).
    const prev = stats.matchId != null ? lastOfGame.get(String(stats.matchId)) : null;
    if (prev?.game_time != null && !(stats.gameTime > prev.game_time)) continue;
    if (prev?.map_period != null && lines.mapPeriod != null && lines.mapPeriod !== prev.map_period) continue;

    // /opendota-live orients blueTeam to team1.
    const blue = stats.blueTeam || {}, red = stats.redTeam || {};
    const radiant = stats.team1IsRadiant === false ? red : blue;
    const dire = stats.team1IsRadiant === false ? blue : red;
    const s = lines.series, mp = lines.map;
    insert.run(
      m.id, m.team1, m.team2, stats.gameTime ?? null,
      (blue.totalGold || 0) - (red.totalGold || 0), (blue.totalKills || 0) - (red.totalKills || 0),
      radiant.totalKills || 0, dire.totalKills || 0,
      s?.oddsHome ?? null, s?.oddsAway ?? null, s ? _impliedP1(s.oddsHome, s.oddsAway) : null,
      stats._source || 'opendota',
      lines.mapPeriod, mp?.oddsHome ?? null, mp?.oddsAway ?? null, new Date(lines.fetchedAtMs).toISOString(),
      stats.matchId != null ? String(stats.matchId) : null,
      stats.team1IsRadiant == null ? null : (stats.team1IsRadiant ? 1 : 0),
    );
    captured++;
  }
  return { ok: true, captured, total_live: live.length };
}

async function _defaultFetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  return r.json();
}

// Who won each finished map: OpenDota match radiant_win, oriented by the side team1 played.
async function fillMapWinners(db, { fetchJson = _defaultFetchJson, nowMs = Date.now() } = {}) {
  const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const games = db.prepare(`
    SELECT od_match_id, MAX(team1_radiant) AS team1_radiant, MAX(captured_at) AS last_at
    FROM dota_live_snapshots
    WHERE od_match_id IS NOT NULL AND map_winner IS NULL AND team1_radiant IS NOT NULL
    GROUP BY od_match_id HAVING MAX(captured_at) < ?
    ORDER BY last_at LIMIT ?`).all(sqlTime(nowMs - WINNER_AFTER_MS), WINNER_BATCH);
  const upd = db.prepare('UPDATE dota_live_snapshots SET map_winner = ? WHERE od_match_id = ?');
  let filled = 0, gaveUp = 0;
  for (const g of games) {
    const m = await fetchJson(OPENDOTA_MATCH_URL + encodeURIComponent(g.od_match_id)).catch(() => null);
    if (typeof m?.radiant_win === 'boolean') {
      upd.run(m.radiant_win === (g.team1_radiant === 1) ? 1 : 2, g.od_match_id);
      filled++;
    } else if (Date.parse(`${g.last_at.replace(' ', 'T')}Z`) < nowMs - WINNER_GIVE_UP_MS) {
      upd.run(0, g.od_match_id);
      gaveUp++;
    }
  }
  return { checked: games.length, filled, gaveUp };
}

// How far the dataset is from the Benter test: maps with a result and snapshots priced on the map line.
function datasetSummary(db, { days = 30 } = {}) {
  const r = db.prepare(`
    SELECT COUNT(*) AS snapshots,
      SUM(pin_map_odds_t1 IS NOT NULL) AS with_map_line,
      COUNT(DISTINCT od_match_id) AS maps,
      COUNT(DISTINCT CASE WHEN map_winner IN (1, 2) THEN od_match_id END) AS maps_with_winner,
      SUM(map_winner IN (1, 2) AND pin_map_odds_t1 IS NOT NULL) AS testable_snapshots
    FROM dota_live_snapshots WHERE captured_at >= datetime('now', ?)`).get(`-${days} days`);
  return { ok: true, days, ...r, target_maps: 100 };
}

module.exports = { collectSnapshot, fillMapWinners, datasetSummary };
