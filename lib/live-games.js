'use strict';

/**
 * live-games.js — games being played now, with score and clock, for the side panel (extension/auge-assist).
 * Football, NBA/college basketball and tennis come from ESPN's public scoreboard; esports from this server's own
 * /live-snapshot. No odds: Pinnacle's live copy is up to 15 min old and auge's terms forbid collecting its prices.
 *
 * Runs only when the panel asks, so nothing polls ESPN while it is closed.
 */

const { cachedHttpGet, safeParse } = require('./utils');

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/';
const TTL_MS = 15e3; // a goal not seen yet makes every old odd look like value
const LONGEST_GAME_MS = 5 * 3600e3;
const SNAPSHOT_SPORTS = { cs: 'cs', dota: 'dota2', lol: 'lol', valorant: 'valorant' };

// ESPN files a game under its US Eastern date (UTC-5; in summer the extra hour only repeats a day) and refuses date
// ranges, so a game that crosses midnight there needs the day before as well.
function espnDays(nowMs) {
  const day = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  return [...new Set([day(nowMs - LONGEST_GAME_MS), day(nowMs)])];
}

function _clock(sport, college, status) {
  const name = status.type?.name || '';
  if (/DELAY|SUSPEND/.test(name)) return 'Interrompido';
  if (name === 'STATUS_HALFTIME') return 'Intervalo';
  if (sport === 'football') return status.displayClock || '';
  const regular = college ? 2 : 4;
  const part = status.period > regular ? 'Prorrogação' : `${status.period}º ${college ? 'tempo' : 'quarto'}`;
  return name === 'STATUS_END_PERIOD' ? `Fim: ${part}` : `${part} ${status.displayClock || ''}`.trim();
}

/** What lib/football-live-fair needs. ESPN's added time reads "45'+2'": the minute stays at 45 (or 90). */
function _footballState(competition, status, home, away) {
  const events = (competition.details || []).filter((d) => !d.shootout);
  return { goals: [Number(home.score), Number(away.score)], goalsListed: events.filter((d) => d.scoringPlay).length,
    redCards: events.filter((d) => d.redCard).length, minute: parseInt(status.displayClock, 10) || 0,
    halfTime: status.type.name === 'STATUS_HALFTIME', interrupted: /DELAY|SUSPEND/.test(status.type.name || '') };
}

function parseTeamGames(json, sport, { league = '', college = false } = {}) {
  const out = [];
  for (const e of json?.events || []) {
    const c = e.competitions?.[0];
    const status = c?.status || e.status;
    if (status?.type?.state !== 'in') continue;
    const side = (which) => c.competitors?.find((x) => x.homeAway === which);
    const [home, away] = [side('home'), side('away')];
    if (!home?.team?.displayName || !away?.team?.displayName) continue;
    out.push({ id: String(e.id), sport, league: c.altGameNote || league, team1: home.team.displayName.trim(),
      team2: away.team.displayName.trim(), score: `${home.score} x ${away.score}`, clock: _clock(sport, college, status),
      startAt: e.date, ...(sport === 'football' && { state: _footballState(c, status, home, away) }) });
  }
  return out;
}

function parseTennis(json) {
  const out = [];
  for (const e of json?.events || []) {
    for (const c of (e.groupings || []).flatMap((g) => g.competitions || [])) {
      if (c.status?.type?.state !== 'in') continue;
      const [a, b] = c.competitors || [];
      // Doubles have a roster in place of an athlete; the labs only know singles.
      if (!a?.athlete?.displayName || !b?.athlete?.displayName) continue;
      const sets = (a.linescores || []).map((s, i) => `${s.value}-${b.linescores?.[i]?.value ?? 0}`);
      out.push({ sport: 'tennis', league: e.name || '', team1: a.athlete.displayName, team2: b.athlete.displayName,
        score: sets.join(' '), clock: /DELAY|SUSPEND/.test(c.status.type.name || '') ? 'Interrompido' : `${sets.length || 1}º set`,
        startAt: c.date || c.startDate || null });
    }
  }
  return out;
}

function parseSnapshot(json) {
  return Object.entries(SNAPSHOT_SPORTS).flatMap(([key, sport]) => (json?.sports?.[key] || []).map((m) => ({
    sport, league: m.league || '', team1: m.team1, team2: m.team2, score: String(m.score || '').replace('-', ' x '),
    clock: m.format ? `mapas, ${m.format}` : 'mapas', startAt: m.startTime || null })));
}

async function _json(url) {
  const r = await cachedHttpGet(url, { provider: 'live-games', ttlMs: TTL_MS, headers: { Accept: 'application/json' } });
  const json = r?.status === 200 ? safeParse(r.body, null) : null;
  if (!json) throw new Error(`HTTP ${r?.status ?? 0}`);
  return json;
}

const _footballSource = (nowMs, fetchJson) => async () => (await Promise.all(espnDays(nowMs)
  .map((d) => fetchJson(`${ESPN}soccer/all/scoreboard?limit=900&dates=${d}`)))).flatMap((j) => parseTeamGames(j, 'football'));

/** One football game in play as it is now, or null once it is over. */
async function footballGame(id, { nowMs = Date.now(), fetchJson = _json } = {}) {
  return (await _footballSource(nowMs, fetchJson)()).find((g) => g.id === String(id)) || null;
}

/** → { games, failed: [source] }. A source that fails is named: its absence must not read as "no games on". */
async function liveGames({ serverBase, nowMs = Date.now(), fetchJson = _json }) {
  const daily = (path, parse) => async () => (await Promise.all(espnDays(nowMs)
    .map((d) => fetchJson(`${ESPN}${path}/scoreboard?dates=${d}`)))).flatMap(parse);
  const sources = [
    ['Futebol', _footballSource(nowMs, fetchJson)],
    ['NBA', daily('basketball/nba', (j) => parseTeamGames(j, 'basket', { league: 'NBA' }))],
    ['Basquete universitário', daily('basketball/mens-college-basketball',
      (j) => parseTeamGames(j, 'basket', { league: 'NCAA', college: true }))],
    ['Tênis ATP', async () => parseTennis(await fetchJson(`${ESPN}tennis/atp/scoreboard`))],
    ['Tênis WTA', async () => parseTennis(await fetchJson(`${ESPN}tennis/wta/scoreboard`))],
    ['Esports', async () => parseSnapshot(await fetchJson(`${serverBase}/live-snapshot`))],
  ];
  const done = await Promise.allSettled(sources.map(([, load]) => load()));
  const failed = sources.filter((_, i) => done[i].status === 'rejected').map(([name]) => name);
  // Slams list the same match on both tours' boards.
  const seen = new Set();
  const games = done.flatMap((d) => d.value || []).filter((g) => {
    const id = `${g.sport}|${g.league}|${g.team1}|${g.team2}`;
    return !seen.has(id) && seen.add(id);
  });
  return { games, failed };
}

module.exports = { liveGames, footballGame, espnDays, parseTeamGames, parseTennis, parseSnapshot };
