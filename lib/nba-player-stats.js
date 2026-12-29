'use strict';

/**
 * nba-player-stats.js — NBA box scores from ESPN, one row per player per finished game (nba_player_games).
 * Feeds the player-prop model and settles its shadow tips (lib/nba-props).
 */

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const HTTP_TIMEOUT_MS = 25000;
const PARALLEL = 6;
const DAY_MS = 86400e3;
const SEASON_TYPES = new Set([2, 3, 5]); // regular season, playoffs, play-in: no preseason, no all-star

async function fetchEspn(path) {
  const r = await fetch(ESPN + path, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`ESPN HTTP ${r.status} ${path}`);
  return r.json();
}

async function mapLimit(items, fn) {
  const queue = [...items], out = [];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (queue.length) out.push(await fn(queue.shift()));
  }));
  return out;
}

const _made = (v) => parseInt(String(v).split('-')[0], 10) || 0; // '3-8' → 3

/** Player rows of one ESPN game summary; [] while the box score is not there yet. */
function parseBoxScore(ev, body) {
  const teams = body?.boxscore?.players || [];
  if (teams.length !== 2) return [];
  const names = teams.map((t) => t.team.displayName);
  const rows = [];
  teams.forEach((t, i) => {
    const { labels, athletes } = t.statistics?.[0] || {};
    for (const a of athletes || []) {
      const stat = (label) => _made(a.didNotPlay ? 0 : a.stats?.[labels.indexOf(label)]);
      rows.push({ event_id: ev.id, athlete_id: String(a.athlete.id), player: a.athlete.displayName, team: names[i],
        opp: names[1 - i], is_home: ev.home === names[i] ? 1 : 0, start_at: ev.startIso, season: ev.season,
        starter: a.starter ? 1 : 0, minutes: stat('MIN'), pts: stat('PTS'), reb: stat('REB'), ast: stat('AST'),
        tpm: stat('3PT') });
    }
  });
  return rows;
}

/** Finished NBA games of the given US days ('YYYYMMDD'). */
async function finishedGames(days, get = fetchEspn) {
  const boards = await mapLimit(days, (d) => get(`/scoreboard?dates=${d}`));
  return boards.flatMap((b) => b.events || [])
    .filter((e) => e.status.type.completed && SEASON_TYPES.has(e.season.type))
    .map((e) => ({ id: String(e.id), startIso: new Date(e.date).toISOString(), season: e.season.year,
      home: e.competitions[0].competitors.find((c) => c.homeAway === 'home').team.displayName }));
}

/** Stores the box scores still missing for those days. Returns { games, rows }. */
async function syncDays(db, days, get = fetchEspn) {
  const has = db.prepare('SELECT 1 FROM nba_player_games WHERE event_id = ? LIMIT 1');
  const missing = (await finishedGames(days, get)).filter((g) => !has.get(g.id));
  const ins = db.prepare(`INSERT OR REPLACE INTO nba_player_games (event_id, athlete_id, player, team, opp, is_home,
      start_at, season, starter, minutes, pts, reb, ast, tpm) VALUES (@event_id, @athlete_id, @player, @team, @opp,
      @is_home, @start_at, @season, @starter, @minutes, @pts, @reb, @ast, @tpm)`);
  const save = db.transaction((rows) => { for (const r of rows) ins.run(r); });
  const counts = await mapLimit(missing, async (g) => {
    const rows = parseBoxScore(g, await get(`/summary?event=${g.id}`));
    save(rows);
    return rows.length;
  });
  return { games: counts.filter(Boolean).length, rows: counts.reduce((s, n) => s + n, 0) };
}

/** US days from `daysBack` days ago to today, as ESPN keys its scoreboard. */
function recentDays(nowMs, daysBack) {
  return Array.from({ length: daysBack + 1 }, (_, i) => new Date(nowMs - i * DAY_MS).toISOString().slice(0, 10)
    .replace(/-/g, ''));
}

/** ESPN injury list → Map(player name → status), e.g. 'Out', 'Day-To-Day'. */
async function injuries(get = fetchEspn) {
  const body = await get('/injuries');
  return new Map((body.injuries || []).flatMap((t) => t.injuries.map((i) => [i.athlete.displayName, i.status])));
}

module.exports = { syncDays, finishedGames, parseBoxScore, recentDays, injuries };
