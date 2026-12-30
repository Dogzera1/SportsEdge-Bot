'use strict';

/**
 * apisports-results.js — final scores from API-Sports, to settle the *_svs shadow tips (lib/svs-lines) that no other
 * source has: hockey, handball, volleyball, basketball but the NBA and the football leagues ESPN does not carry.
 *
 * Free plan: 100 requests a day per sport, one request is a whole day of games. It asks only for the days of the tips
 * still open, and stops at MIN_REMAINING. Measured on 12-29 and 12-30: 164 of 206 Pinnacle games found; in the 131
 * finished hockey games the periods always added up to the result. Basketball: 247 of 317, and 3 of 331 finished games
 * whose quarters do not add up. Football: 138 of 216. A game it does not have is voided later by
 * lib/market-tips-shadow.
 */

const { pairAll, SOURCES } = require('./svs-lines');
const { log } = require('./utils');

const HOSTS = { hockey: 'v1.hockey.api-sports.io', handball: 'v1.handball.api-sports.io',
  volleyball: 'v1.volleyball.api-sports.io', basket: 'v1.basketball.api-sports.io',
  football: 'v3.football.api-sports.io' };
const MIN_REMAINING = 50;
const MIN_GAME_MS = 80 * 60e3; // nothing here ends sooner
const HOUR_MS = 3600e3;
const PENDING_MS = 48 * HOUR_MS;
const RELISTED_MS = 3 * HOUR_MS;

const _iso = (ms) => new Date(ms).toISOString();
const _low = new Map(); // host -> UTC day on which it reached MIN_REMAINING

/** Whether a shadow row settles here; the NBA and ESPN's football leagues settle by match_results. */
function settlesHere({ sport, league }) {
  if (sport === 'basket_svs') return league !== 'NBA';
  if (sport === 'football_svs') return !require('./espn-soccer').hasResultSource(league);
  return /^(hockey|handball|volleyball)_/.test(sport);
}

/** A football fixture in the format of the other sports, on the score of the 90 minutes, which the lines pay on. */
function fromFixture({ fixture, league, teams, score }) {
  const { id, date, status } = fixture;
  return { id, date, status, country: { name: league.country }, league, teams, scores: score.fulltime };
}

/** Games of a UTC day. Throws on a refusal, which this API sends as HTTP 200 with `errors`. */
async function fetchDay(host, day) {
  const football = host === HOSTS.football;
  const res = await fetch(`https://${host}/${football ? 'fixtures' : 'games'}?date=${day}`, {
    signal: AbortSignal.timeout(15e3),
    headers: { 'x-apisports-key': process.env.API_FOOTBALL_KEY || process.env.API_SPORTS_KEY || '' } });
  const body = await res.json();
  const refusals = Object.values(body.errors || {});
  if (!res.ok || refusals.length) throw new Error(refusals.join('; ') || `HTTP ${res.status}`);
  if (Number(res.headers.get('x-ratelimit-requests-remaining') ?? 100) <= MIN_REMAINING) {
    _low.set(host, _iso(Date.now()).slice(0, 10));
  }
  return football ? body.response.map(fromFixture) : body.response;
}

/** Full-time points, overtime included, or null when the quarters do not add up to them. */
function _basketPoints(side) {
  const parts = [side?.quarter_1, side?.quarter_2, side?.quarter_3, side?.quarter_4];
  if (!parts.every(Number.isInteger)) return null;
  return parts.reduce((sum, n) => sum + n, side.over_time || 0) === side.total ? side.total : null;
}

/** The [home, away] score a tip of this sport is settled on, or null when the game is not over or does not add up. */
function scoreFor(sportKey, game) {
  const status = game.status?.short;
  let { home, away } = game.scores || {};
  if (sportKey === 'basket_svs') [home, away] = [_basketPoints(home), _basketPoints(away)];
  if (!Number.isInteger(home) || !Number.isInteger(away)) return null;
  if (sportKey === 'handball_svs' || sportKey === 'volleyball_svs') return status === 'FT' ? [home, away] : null;
  if (sportKey === 'football_svs') return ['FT', 'AET', 'PEN'].includes(status) ? [home, away] : null;
  if (sportKey === 'basket_svs') return ['FT', 'AOT'].includes(status) ? [home, away] : null;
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
  const margin = market.startsWith('total') ? home + away - line
    : market === 'handicap' ? home - away + line : home - away;
  if (margin === 0) return 'void';
  return margin > 0 === (side === 'over' || side === 'home') ? 'win' : 'loss';
}

/** One entry per game: Pinnacle lists a football game again, under other ids, once it starts. The tipped one stays. */
function _withoutRelisted(pins, rows) {
  const tipped = new Set(rows.map(_matchupId)), kept = [];
  for (const p of [...pins].sort((a, b) => tipped.has(b.matchup_id) - tipped.has(a.matchup_id))) {
    if (!kept.some((k) => k.home === p.home && k.away === p.away
      && Math.abs(Date.parse(k.start_at) - Date.parse(p.start_at)) < RELISTED_MS)) kept.push(p);
  }
  return kept;
}

function _matchupId(row) {
  return Number(row.match_id_ref.slice(SOURCES.find((s) => s.key === row.sport).idPrefix.length));
}

/** A game in the format pairAll reads. Women's teams end in ' W' here, which hides the name: the league says it. */
function _event(game) {
  const { home, away } = game.teams, women = / W$/;
  const tournament = (game.league?.name || '') + (women.test(home.name) || women.test(away.name) ? ' Women' : '');
  return { game, event_id: game.id, category: game.country?.name || '', tournament, home: home.name.replace(women, ''),
    away: away.name.replace(women, ''), scheduled_at: _iso(Date.parse(game.date)) };
}

/** Settles the rows of one sport with the games given, and marks for the dashboard those it has no game for. Returns
 *  how many it settled. */
function settleRows(db, sport, rows, games) {
  const at = rows.map((r) => Date.parse(r.match_start_at));
  // Every game of the hours around, not only the tipped ones: that is what lets a loose name be refused as ambiguous.
  const around = db.prepare('SELECT * FROM pinnacle_events WHERE sport = ? AND start_at BETWEEN ? AND ?')
    .all(sport, _iso(Math.min(...at) - HOUR_MS), _iso(Math.max(...at) + HOUR_MS));
  const pins = _withoutRelisted(around, rows);
  const byMatchup = new Map(pairAll(games.map(_event), pins).map(([e, p, orient]) => [p.matchup_id, { ...e, orient }]));
  const upd = db.prepare(`UPDATE market_tips_shadow SET result = ?, profit_units = ?, settled_at = datetime('now'),
    meta_json = json_set(COALESCE(meta_json, '{}'), '$.score', json(?)) WHERE id = ? AND result IS NULL`);
  const mark = db.prepare(`UPDATE market_tips_shadow SET meta_json = json_set(COALESCE(meta_json, '{}'),
    '$.no_score_source', @missing)
    WHERE id = @id AND COALESCE(json_extract(meta_json, '$.no_score_source'), 0) <> @missing`);
  let settled = 0;
  for (const row of rows) {
    const found = byMatchup.get(_matchupId(row));
    mark.run({ missing: found ? 0 : 1, id: row.id });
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
      AND result IS NULL AND match_start_at >= ?`).all(...keys, _iso(nowMs - PENDING_MS)).filter(settlesHere);
    const dayOf = (r) => _iso(Date.parse(r.match_start_at)).slice(0, 10);
    const days = new Set(rows.filter((r) => Date.parse(r.match_start_at) <= nowMs - MIN_GAME_MS).map(dayOf));
    if (!days.size || _low.get(host) === _iso(nowMs).slice(0, 10)) continue;
    try {
      const games = [];
      for (const day of days) games.push(...await fetchGames(host, day));
      // The later games of those days come in the same answer: their tips are marked before they start.
      total += settleRows(db, sport, rows.filter((r) => days.has(dayOf(r))), games);
    } catch (e) {
      log('WARN', 'APISPORTS', `${sport} scores not read: ${e.message}`);
      if (/suspend|token|key|access|subscription/i.test(e.message)) alert?.(e.message);
    }
  }
  if (total) log('INFO', 'APISPORTS', `${total} shadow tip(s) settled`);
  return total;
}

module.exports = { tick, settleRows, scoreFor, gradeTip, fetchDay, fromFixture, settlesHere, HOSTS };
