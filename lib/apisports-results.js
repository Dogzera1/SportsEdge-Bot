'use strict';

/**
 * apisports-results.js — final scores of hockey, handball and volleyball from API-Sports, to settle the *_svs shadow
 * tips of these sports (lib/svs-lines). No other source has them (2026-12-30): these tips were all void.
 *
 * Free plan: 100 requests a day per sport, one request is a whole day of games. It asks only for the days of the tips
 * still open, and stops at MIN_REMAINING. Measured on 12-29 and 12-30: 164 of 206 Pinnacle games found; in the 131
 * finished hockey games the periods always added up to the result. A game it does not have is voided later by
 * lib/market-tips-shadow.
 */

const { pairAll, SOURCES } = require('./svs-lines');
const { log } = require('./utils');

const HOSTS = { hockey: 'v1.hockey.api-sports.io', handball: 'v1.handball.api-sports.io',
  volleyball: 'v1.volleyball.api-sports.io' };
const MIN_REMAINING = 50;
const MIN_GAME_MS = 80 * 60e3; // nothing here ends sooner
const HOUR_MS = 3600e3;
const PENDING_MS = 48 * HOUR_MS;

const _iso = (ms) => new Date(ms).toISOString();
const _low = new Map(); // host -> UTC day on which it reached MIN_REMAINING

/** Games of a UTC day. Throws on a refusal, which this API sends as HTTP 200 with `errors`. */
async function fetchDay(host, day) {
  const res = await fetch(`https://${host}/games?date=${day}`, { signal: AbortSignal.timeout(15e3),
    headers: { 'x-apisports-key': process.env.API_FOOTBALL_KEY || process.env.API_SPORTS_KEY || '' } });
  const body = await res.json();
  const refusals = Object.values(body.errors || {});
  if (!res.ok || refusals.length) throw new Error(refusals.join('; ') || `HTTP ${res.status}`);
  if (Number(res.headers.get('x-ratelimit-requests-remaining') ?? 100) <= MIN_REMAINING) {
    _low.set(host, _iso(Date.now()).slice(0, 10));
  }
  return body.response;
}

/** The [home, away] score a tip of this sport is settled on, or null when the game is not over or does not add up. */
function scoreFor(sportKey, game) {
  const status = game.status?.short, { home, away } = game.scores || {};
  if (!Number.isInteger(home) || !Number.isInteger(away)) return null;
  if (sportKey === 'handball_svs' || sportKey === 'volleyball_svs') return status === 'FT' ? [home, away] : null;
  if (!['FT', 'AOT', 'AP'].includes(status)) return null;
  if (sportKey === 'hockey_svs') return [home, away];
  const periods = ['first', 'second', 'third'].map((k) => /^(\d+)-(\d+)$/.exec(game.periods?.[k] || ''));
  if (!periods.every(Boolean)) return null;
  const reg = [1, 2].map((i) => periods.reduce((sum, m) => sum + Number(m[i]), 0));
  const adds = status === 'FT' ? reg[0] === home && reg[1] === away : reg[0] === reg[1];
  return adds ? reg : null;
}

/** 'win' | 'loss' | 'void' (tie with the line) of a tip row on the score of its own home and away teams. */
function gradeTip({ market, side, line }, [home, away]) {
  // Rows keep the home team's handicap on both sides.
  const margin = market === 'totals' ? home + away - line : market === 'handicap' ? home - away + line : home - away;
  if (margin === 0) return 'void';
  return margin > 0 === (side === 'over' || side === 'home') ? 'win' : 'loss';
}

/** Settles the rows of one sport with the games given. Returns how many. */
function settleRows(db, sport, rows, games) {
  const at = rows.map((r) => Date.parse(r.match_start_at));
  // Every game of the hours around, not only the tipped ones: that is what lets a loose name be refused as ambiguous.
  const pins = db.prepare('SELECT * FROM pinnacle_events WHERE sport = ? AND start_at BETWEEN ? AND ?')
    .all(sport, _iso(Math.min(...at) - HOUR_MS), _iso(Math.max(...at) + HOUR_MS));
  const events = games.map((g) => ({ game: g, event_id: g.id, category: g.country?.name || '',
    tournament: g.league?.name || '', home: g.teams.home.name, away: g.teams.away.name,
    scheduled_at: _iso(Date.parse(g.date)) }));
  const byMatchup = new Map(pairAll(events, pins).map(([e, p, orient]) => [p.matchup_id, { ...e, orient }]));
  const upd = db.prepare(`UPDATE market_tips_shadow SET result = ?, profit_units = ?, settled_at = datetime('now'),
    meta_json = json_set(COALESCE(meta_json, '{}'), '$.score', json(?)) WHERE id = ? AND result IS NULL`);
  let settled = 0;
  for (const row of rows) {
    const { idPrefix } = SOURCES.find((s) => s.key === row.sport);
    const found = byMatchup.get(Number(row.match_id_ref.slice(idPrefix.length)));
    let score = found && scoreFor(row.sport, found.game);
    if (!score) continue;
    if (found.orient === 'reversed') score = [...score].reverse();
    const result = gradeTip(row, score);
    const profit = result === 'void' ? 0 : result === 'win' ? +(row.stake_units * (row.odd - 1)).toFixed(4)
      : -row.stake_units;
    settled += upd.run(result, profit, JSON.stringify({ home: score[0], away: score[1],
      status: found.game.status.short, game_id: found.game.id }), row.id).changes;
  }
  return settled;
}

/** Cron: settles what already ended. `alert(message)` is called when the account is refused. */
async function tick(db, { alert, nowMs = Date.now(), fetchGames = fetchDay } = {}) {
  let total = 0;
  for (const [sport, host] of Object.entries(HOSTS)) {
    const keys = SOURCES.filter((s) => s.pinnacle === sport).map((s) => s.key);
    const rows = db.prepare(`SELECT * FROM market_tips_shadow WHERE sport IN (${keys.map(() => '?').join()})
      AND result IS NULL AND match_start_at BETWEEN ? AND ?`)
      .all(...keys, _iso(nowMs - PENDING_MS), _iso(nowMs - MIN_GAME_MS));
    if (!rows.length || _low.get(host) === _iso(nowMs).slice(0, 10)) continue;
    try {
      const games = [];
      for (const day of new Set(rows.map((r) => _iso(Date.parse(r.match_start_at)).slice(0, 10)))) {
        games.push(...await fetchGames(host, day));
      }
      total += settleRows(db, sport, rows, games);
    } catch (e) {
      log('WARN', 'APISPORTS', `${sport} scores not read: ${e.message}`);
      if (/suspend|token|key|access|subscription/i.test(e.message)) alert?.(e.message);
    }
  }
  if (total) log('INFO', 'APISPORTS', `${total} shadow tip(s) settled`);
  return total;
}

module.exports = { tick, settleRows, scoreFor, gradeTip, fetchDay, HOSTS };
