'use strict';

/**
 * lol-snapshot-collector.js — LoL live research data, the LoL twin of lib/dota-snapshot-collector: for each live
 * Pinnacle LoL match with a Riot live feed, the raw game state (gold, kills, towers, dragons, barons, inhibitors) and
 * the series score, paired with Pinnacle's live series and in-play map lines (read fresh, with their fetch time).
 * Everything is oriented to Pinnacle team1 (home). fillLolMapWinners writes who won each map afterwards.
 *
 * Riot gives no per-game winner, only the series score (gameWins): a game's winner is the team whose score went up
 * between that game's first snapshot and the next game's first snapshot (or the final score, for the last game).
 * Research only (Benter test vs Pinnacle's map line, lib/market-blend): nothing here emits tips.
 */

const { sportNameMatch } = require('./settle-pick');

const WINNER_AFTER_MS = 60 * 60e3;
const WINNER_GIVE_UP_MS = 3 * 86400e3;
const WINNER_BATCH = 20;

const _same = (a, b) => !!sportNameMatch('lol', a, b)?.match;

// true: (a, b) are (team1, team2); false: swapped; null: names do not settle it.
function orientTo(team1, team2, a, b) {
  if (_same(team1, a) && _same(team2, b)) return true;
  if (_same(team1, b) && _same(team2, a)) return false;
  return null;
}

function _seriesScore(series, team1, team2) {
  const [a, b] = series?.teams || [];
  if (!a || !b) return null;
  const o = orientTo(team1, team2, a.name, b.name);
  if (o == null) return null;
  return o ? { t1: a.wins, t2: b.wins } : { t1: b.wins, t2: a.wins };
}

const _side = (t) => ({
  gold: t?.totalGold || 0, kills: t?.totalKills || 0, towers: t?.towerKills || 0, dragons: t?.dragons || 0,
  barons: t?.barons || 0, inhibs: t?.inhibitors || 0,
});

/**
 * @param {object} deps
 *   entries(): Pinnacle LoL entries (lib/lol-live-fair lolEntriesFromOddsCache)
 *   getJson(path): server JSON (/live-gameids, /live-game) or null
 *   riotSeries(riotMatchId): { state, teams: [{ name, wins }] } | null
 *   pinnacle: lib/pinnacle (getLiveSeriesAndMapLines)
 */
async function collectLolSnapshots(db, { entries, getJson, riotSeries, pinnacle = require('./pinnacle') }) {
  const live = (await entries()).filter(e => e.isLive && /^\d+$/.test(String(e.matchupId)));
  if (!live.length) return { ok: true, captured: 0, reason: 'no_live_pinnacle' };
  const insert = db.prepare(`
    INSERT INTO lol_live_snapshots
    (captured_at, matchup_id, team1, team2, league, riot_match_id, game_id, game_number, team1_blue, game_state,
     frame_at, game_start_at, gold_t1, gold_t2, kills_t1, kills_t2, towers_t1, towers_t2, dragons_t1, dragons_t2,
     barons_t1, barons_t2, inhibs_t1, inhibs_t2, series_t1, series_t2,
     pin_series_odds_t1, pin_series_odds_t2, map_period, pin_map_odds_t1, pin_map_odds_t2, pin_fetched_at)
    VALUES (datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let captured = 0;
  for (const e of live) {
    const games = await getJson(`/live-gameids?team1=${encodeURIComponent(e.team1)}&team2=${encodeURIComponent(e.team2)}`);
    // Completed games carry no live data; the lowest open one is in play (or next up, between games: no stats yet).
    const game = (Array.isArray(games) ? games : []).filter(g => g.hasLiveData)
      .sort((a, b) => (a.gameNumber || 0) - (b.gameNumber || 0))[0];
    if (!game) continue;
    const lg = await getJson(`/live-game?gameId=${encodeURIComponent(game.gameId)}`);
    if (!lg?.hasLiveStats || lg.gameState !== 'in_game') continue;
    const t1Blue = orientTo(e.team1, e.team2, lg.blueTeam?.name, lg.redTeam?.name);
    if (t1Blue == null) continue;
    const lines = await pinnacle.getLiveSeriesAndMapLines(e.matchupId);
    if (!lines.series && !lines.map) continue;

    const t1 = _side(t1Blue ? lg.blueTeam : lg.redTeam), t2 = _side(t1Blue ? lg.redTeam : lg.blueTeam);
    const score = _seriesScore(await riotSeries(game.matchId), e.team1, e.team2);
    const s = lines.series, mp = lines.map;
    insert.run(
      e.matchupId, e.team1, e.team2, e.league || null, String(game.matchId), String(game.gameId),
      game.gameNumber ?? null, t1Blue ? 1 : 0, lg.gameState, lg.frameAt || null, lg.firstFrameAt || null,
      t1.gold, t2.gold, t1.kills, t2.kills, t1.towers, t2.towers, t1.dragons, t2.dragons,
      t1.barons, t2.barons, t1.inhibs, t2.inhibs, score?.t1 ?? null, score?.t2 ?? null,
      s?.oddsHome ?? null, s?.oddsAway ?? null, lines.mapPeriod, mp?.oddsHome ?? null, mp?.oddsAway ?? null,
      new Date(lines.fetchedAtMs).toISOString(),
    );
    captured++;
  }
  return { ok: true, captured, total_live: live.length };
}

// Winner of one game from the series score before it and after it: exactly one side gained one game.
function _winnerFromScores(before, after) {
  if (!before || !after) return null;
  const d1 = after.t1 - before.t1, d2 = after.t2 - before.t2;
  if (d1 === 1 && d2 === 0) return 1;
  if (d1 === 0 && d2 === 1) return 2;
  return null;
}

async function fillLolMapWinners(db, { riotSeries, nowMs = Date.now() }) {
  const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const games = db.prepare(`
    SELECT riot_match_id, game_id, game_number, team1, team2, MAX(captured_at) AS last_at
    FROM lol_live_snapshots WHERE map_winner IS NULL
    GROUP BY game_id HAVING MAX(captured_at) < ?
    ORDER BY last_at LIMIT ?`).all(sqlTime(nowMs - WINNER_AFTER_MS), WINNER_BATCH);
  const firstScore = db.prepare(`
    SELECT series_t1 AS t1, series_t2 AS t2 FROM lol_live_snapshots
    WHERE game_id = ? AND series_t1 IS NOT NULL ORDER BY captured_at LIMIT 1`);
  const nextGameScore = db.prepare(`
    SELECT series_t1 AS t1, series_t2 AS t2 FROM lol_live_snapshots
    WHERE riot_match_id = ? AND game_number > ? AND series_t1 IS NOT NULL
    ORDER BY game_number, captured_at LIMIT 1`);
  const upd = db.prepare('UPDATE lol_live_snapshots SET map_winner = ? WHERE game_id = ?');
  let filled = 0, gaveUp = 0;
  for (const g of games) {
    const before = firstScore.get(g.game_id);
    let after = nextGameScore.get(g.riot_match_id, g.game_number);
    if (!after) {
      const series = await riotSeries(g.riot_match_id);
      // The final score settles only the series' last game.
      const fin = series?.state === 'completed' ? _seriesScore(series, g.team1, g.team2) : null;
      if (fin && before && fin.t1 + fin.t2 === before.t1 + before.t2 + 1) after = fin;
    }
    const w = _winnerFromScores(before, after);
    if (w) { upd.run(w, g.game_id); filled++; continue; }
    if (Date.parse(`${g.last_at.replace(' ', 'T')}Z`) < nowMs - WINNER_GIVE_UP_MS) { upd.run(0, g.game_id); gaveUp++; }
  }
  return { checked: games.length, filled, gaveUp };
}

function lolDatasetSummary(db, { days = 30 } = {}) {
  const r = db.prepare(`
    SELECT COUNT(*) AS snapshots,
      SUM(pin_map_odds_t1 IS NOT NULL) AS with_map_line,
      COUNT(DISTINCT game_id) AS maps,
      COUNT(DISTINCT CASE WHEN map_winner IN (1, 2) THEN game_id END) AS maps_with_winner,
      SUM(map_winner IN (1, 2) AND pin_map_odds_t1 IS NOT NULL) AS testable_snapshots
    FROM lol_live_snapshots WHERE captured_at >= datetime('now', ?)`).get(`-${days} days`);
  return { ok: true, days, ...r, target_maps: 100 };
}

module.exports = { collectLolSnapshots, fillLolMapWinners, lolDatasetSummary };
