'use strict';

/**
 * nba-props.js — NBA player points and rebounds, shadow only, priced at SuperBT.
 *
 * Lines come from the Pinnacle snapshot (pinnacle_events sport 'nba_props'), player history and results from ESPN box
 * scores (nba_player_games). Tips go only to market_tips_shadow under sport 'nba_props': nothing here reaches
 * /record-tip or the auto-bet, whatever BASKET_SHADOW says, and lib/mt-auto-promote does not list the sport.
 * The tip is on the line and odd of SuperBT (bookmaker_odds_current), the user's only book with these markets here
 * (2026-12-30). Pinnacle is the reference and never blocks: without it the reference is SuperBT's own fair price. A
 * line only Pinnacle has is study only (lib/auge-tip-gate). Its prices are read when the tips are made and dated by the
 * copy it serves; one older than MAX_PINNACLE_AGE_MS counts as no Pinnacle.
 */

const { devigEnsemble } = require('./devig');
const { STATS, expectedValue, probOver, createLeague } = require('./nba-props-model');
const stats = require('./nba-player-stats');
const pinnacle = require('./pinnacle');
const { log } = require('./utils');
const { superbtEvents } = require('./superbt-quote');

const SPORT = 'nba_props';
const MODEL_VERSION = 'nba_props_v2';
const MARKETS = {
  Points: { market: 'player_points', stat: 'pts', word: 'pontos', superbtType: '768' },
  Rebounds: { market: 'player_rebounds', stat: 'reb', word: 'rebotes', superbtType: '772' },
};
const BY_MARKET = Object.fromEntries(Object.values(MARKETS).map((m) => [m.market, m]));

const BOOK = 'SuperBT';
const MIN_EV_PCT = 5;          // at Pinnacle, study only
const BOOK_MIN_EV_PCT = 3;     // at the user's book, the same floor as auge
// Provisional until settled lines can fit it (lib/market-blend). On its own the model misses Pinnacle by ~8 points a
// line, and picking the largest gaps turned that error into 10-25% EVs on tips worth -5 to -7% at the close.
const MODEL_WEIGHT = 0.3;
const MAX_RAW_EV_PCT = 25;     // of the model alone: above it the model is missing something, not the price
const MIN_ODD = 1.5;
const MAX_ODD = 3;
const MAX_LEAD_MS = 4 * 3600e3; // injury news is mostly out by then
const MAX_FEED_AGE_MS = 25 * 60e3;
const MAX_PINNACLE_AGE_MS = 15 * 60e3; // the same as the other lines (lib/soft-vs-sharp)
const ROTATION_MINUTES = 24;   // a team-mate at this level who sits out changes everybody's numbers
const TEAM_GAMES = 5;
const NO_RESULT_MS = 72 * 3600e3;
const HOUR_MS = 3600e3;
const HISTORY_MS = 420 * 24 * HOUR_MS; // this season and the last one

const _iso = (ms) => new Date(ms).toISOString();
// SuperBT's registered names -> the ones ESPN and Pinnacle print (5 of 92 players on 2026-12-30).
const NAME_ALIASES = { 'alexandre sarr': 'alex sarr', 'carlton carrington': 'bub carrington',
  'joshua giddey': 'josh giddey', 'nicolas claxton': 'nic claxton', 'cameron thomas': 'cam thomas' };
const _plainName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f.'’]/g, '').toLowerCase()
  .replace(/-/g, ' ').replace(/\s+(jr|sr|ii|iii|iv)$/, '').trim();
const _nameKey = (s) => NAME_ALIASES[_plainName(s)] || _plainName(s);
// Last word is unique in the NBA and the same in both feeds ("LA Clippers" / "Los Angeles Clippers").
const _nickname = (team) => String(team || '').trim().split(/\s+/).pop().toLowerCase();

/** Season-to-date league totals plus each player's games, from the stored box scores. OLAP, once per emission. */
function loadHistory(db, beforeIso) {
  const rows = db.prepare(`SELECT * FROM nba_player_games WHERE start_at BETWEEN ? AND ? ORDER BY start_at, event_id`)
    .all(_iso(Date.parse(beforeIso) - HISTORY_MS), beforeIso);
  const season = rows.at(-1)?.season;
  const games = new Map(), league = createLeague(), players = new Map(), teamGames = new Map();
  for (const r of rows) (games.get(r.event_id) || games.set(r.event_id, []).get(r.event_id)).push(r);
  for (const g of games.values()) {
    if (g[0].season === season) league.add(g);
    for (const r of g) {
      const p = players.get(r.athlete_id) || players.set(r.athlete_id, { games: [] }).get(r.athlete_id);
      p.name = r.player; p.team = r.team; p.season = r.season;
      if (r.minutes > 0) p.games.push(r);
      if (r.season !== season) continue;
      const t = teamGames.get(r.team) || teamGames.set(r.team, []).get(r.team);
      if (t.at(-1)?.id !== r.event_id) t.push({ id: r.event_id, minutes: new Map() });
      t.at(-1).minutes.set(r.player, r.minutes);
    }
  }
  const byName = new Map();
  for (const p of players.values()) {
    if (p.season !== season) continue;
    const k = _nameKey(p.name);
    byName.set(k, byName.has(k) ? null : p); // two active players with one name: refused
  }
  return { league, byName, teamGames };
}

/** Rotation players of a team who played most of its last games but are listed out: the model cannot price that. */
function missingRotation(history, team, injuries) {
  const last = (history.teamGames.get(team) || []).slice(-TEAM_GAMES);
  const names = new Set(last.flatMap((g) => [...g.minutes.keys()]));
  return [...names].filter((n) => {
    const played = last.map((g) => g.minutes.get(n) || 0).filter((m) => m > 0);
    return /^(out|doubtful)/i.test(injuries.get(n) || '') && played.length >= 2
      && played.reduce((s, m) => s + m, 0) / played.length >= ROTATION_MINUTES;
  });
}

/** Last over/under pair of a prop at or before `iso`: { line, over, under, limit }, or null when off the board. */
function linesAt(db, matchupId, iso) {
  // OLTP: one matchup. Pinnacle keeps one line per prop; when it moves, the old one is logged with a NULL odd.
  const rows = db.prepare(`SELECT line, side, odd, max_stake FROM pinnacle_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM pinnacle_odds WHERE matchup_id = ? AND type = 'total' AND captured_at <= ?
      GROUP BY line, side) AND odd > 1`).all(matchupId, iso);
  for (const { line } of rows) {
    const side = (s) => rows.find((r) => r.line === line && r.side === s);
    if (side('over') && side('under')) {
      return { line, over: side('over').odd, under: side('under').odd, limit: side('over').max_stake };
    }
  }
  return null;
}

/** A game's props read from Pinnacle now: { prices: Map(matchupId -> { line, over, under, limit }), pricedAtMs }. */
async function readGame(gameId) {
  const [markets, related] = await Promise.all([pinnacle.getMatchupMarkets(gameId, { ttlMs: 0 }),
    pinnacle.getRelatedMatchups(gameId)]);
  if (!Array.isArray(markets) || !Array.isArray(related)) return null;
  const sides = new Map(related.flatMap((m) => m.participants || []).map((p) => [p.id, p.name]));
  const prices = new Map();
  for (const mk of markets) {
    if (mk.type !== 'total' || mk.period !== 0) continue;
    const of = (name) => (mk.prices || []).find((p) => sides.get(p.participantId) === name);
    const over = of('Over'), under = of('Under');
    if (!over || over.points !== under?.points) continue;
    prices.set(mk.matchupId, { line: over.points, over: pinnacle.americanToDecimal(over.price),
      under: pinnacle.americanToDecimal(under.price),
      limit: mk.limits?.find((l) => l.type === 'maxRiskStake')?.amount ?? null });
  }
  return { prices, pricedAtMs: pinnacle.pricedAtMs(markets) };
}

/** Pinnacle props of the games starting soon, from the stored snapshot. */
function storedProps(db, nowMs) {
  return db.prepare(`SELECT p.*, g.home AS game_home, g.away AS game_away FROM pinnacle_events p
      JOIN pinnacle_events g ON g.matchup_id = p.parent_id
      WHERE p.sport = ? AND p.start_at > ? AND p.start_at <= ? AND p.last_seen_at >= ?`)
    .all(SPORT, _iso(nowMs), _iso(nowMs + MAX_LEAD_MS), _iso(nowMs - MAX_FEED_AGE_MS)).filter((p) => MARKETS[p.away]);
}

/** SuperBT's open over/under pairs of the games starting soon. OLTP: ~25 ms to list the games, then by index. */
function superbtLines(db, nowMs) {
  // Rows are never removed: a quote missing from the last read of its event was taken down.
  const ofEvent = db.prepare(`SELECT event_name, start_at, market_type_id, outcome, line, price, last_seen_at
      FROM bookmaker_odds_current WHERE bookmaker = ? AND event_id = ? AND last_seen_at = ?
        AND market_type_id IN (?, ?) AND odd_status = 0 AND is_live = 0`);
  const rows = superbtEvents(db, 'basket', nowMs, nowMs + MAX_LEAD_MS)
    .filter((e) => e.tournament === 'NBA' && e.last_seen_at >= _iso(nowMs - MAX_FEED_AGE_MS))
    .flatMap((e) => ofEvent.all(BOOK, e.event_id, e.last_seen_at, MARKETS.Points.superbtType,
      MARKETS.Rebounds.superbtType));
  const pairs = new Map();
  for (const r of rows) {
    const [, name, word] = r.outcome.match(/^(.+) \([A-Z]+\) (mais|menos) /) || [];
    const line = Number(r.line);
    if (!name || !Number.isFinite(line) || Number.isInteger(line)) continue;
    const k = [r.event_name, name, r.market_type_id, line].join('|');
    const pair = pairs.get(k) || pairs.set(k, { name, teams: r.event_name.split(' vs. '), startAt: r.start_at,
      seenAt: r.last_seen_at, line, m: Object.values(MARKETS).find((m) => m.superbtType === r.market_type_id) }).get(k);
    pair[word === 'mais' ? 'over' : 'under'] = r.price;
  }
  return [...pairs.values()].filter((p) => p.over && p.under);
}

/** Best side of a line against the reference fair probability of the over. */
function pickTip(mean, minutes, price, fairOver, minEv, m, player) {
  const over = probOver(mean, price.line, STATS[m.stat]);
  return [['over', over, price.over, fairOver, 'Mais'], ['under', 1 - over, price.under, 1 - fairOver, 'Menos']]
    .map(([side, pModelRaw, odd, pImplied, word]) => (
      { side, pModelRaw, odd, pImplied, word, p: MODEL_WEIGHT * pModelRaw + (1 - MODEL_WEIGHT) * pImplied }))
    .filter((t) => (t.pModelRaw * t.odd - 1) * 100 <= MAX_RAW_EV_PCT)
    .map(({ side, pModelRaw, odd, pImplied, word, p }) => ({
      market: m.market, side, line: price.line, odd, pModel: +p.toFixed(4), pModelRaw: +pModelRaw.toFixed(4),
      pImplied: +pImplied.toFixed(4),
      ev: +((p * odd - 1) * 100).toFixed(2), minOdd: +((1 + minEv / 100) / p).toFixed(2),
      label: `${player}: ${word} de ${price.line} ${m.word}`,
      note: `Modelo espera ${mean.toFixed(1)} ${m.word} em ${Math.round(minutes)} min`,
    })).filter((t) => t.ev >= minEv && t.odd >= MIN_ODD && t.odd <= MAX_ODD)
    .sort((a, b) => b.ev - a.ev)[0] || null;
}

/**
 * Every pick inside the gates for the games starting soon: the ones at SuperBT first, then best EV first.
 * `reads` maps a game to its readGame answer.
 */
function findTips(db, injuries, reads, nowMs = Date.now()) {
  const props = storedProps(db, nowMs).map((p) => {
    const read = reads.get(p.parent_id), fresh = read && nowMs - read.pricedAtMs <= MAX_PINNACLE_AGE_MS;
    const price = fresh ? read.prices.get(p.matchup_id) : null;
    return { name: p.home, m: MARKETS[p.away], teams: [p.game_home, p.game_away], startAt: p.start_at,
      seenAt: read && _iso(read.pricedAtMs), matchupId: p.matchup_id,
      price: price && !Number.isInteger(price.line) ? price : null };
  });
  const lines = [...superbtLines(db, nowMs).map((l) => ({ ...l, book: BOOK })),
    ...props.filter((p) => p.price).map((p) => ({ ...p, ...p.price }))];
  if (!lines.length) return [];
  const history = loadHistory(db, _iso(nowMs));
  const fullName = (team) => [...history.teamGames.keys()].find((t) => _nickname(t) === _nickname(team)) || team;
  const found = [];
  for (const l of lines) {
    const { m, book } = l, player = history.byName.get(_nameKey(l.name));
    const teams = l.teams.map(fullName); // one spelling for both feeds: lib/match-tip-lock compares them
    // A traded player's history belongs to another team and role.
    if (!player || !teams.includes(player.team) || injuries.has(player.name)) continue;
    if (missingRotation(history, player.team, injuries).length) continue;
    const x = expectedValue(player.games, m.stat,
      history.league.context(teams.find((t) => t !== player.team), m.stat));
    if (!x) continue;
    const pin = book ? props.find((p) => p.m === m && _nameKey(p.name) === _nameKey(l.name)) : l;
    const pinFair = book && pin?.price && fairFrom(pin.price, { market: m.market, side: 'over', line: l.line });
    const fairOver = pinFair?.pFair ?? devigEnsemble([l.over, l.under])?.probs?.[0];
    const minEv = book ? BOOK_MIN_EV_PCT : MIN_EV_PCT;
    const tip = fairOver && pickTip(x.mean, x.minutes, l, fairOver, minEv, m, player.name);
    if (!tip) continue;
    found.push({ tip: { ...tip, book, pricedAtMs: Date.parse(l.seenAt) },
      meta: { book, min_odd: tip.minOdd, mean: +x.mean.toFixed(2), minutes: +x.minutes.toFixed(1), limit: l.limit,
        reference: !book || pinFair ? 'pinnacle' : 'own',
        pin_age_min: !book || pinFair ? +((nowMs - Date.parse(pin.seenAt)) / 60e3).toFixed(1) : null },
      match: { id: pin ? `pin_prop_${pin.matchupId}` : null, team1: player.name, team2: teams.join(' x '),
        time: l.startAt, league: 'NBA' } });
  }
  return found.sort((a, b) => !!b.tip.book - !!a.tip.book || b.tip.ev - a.tip.ev);
}

/** Records the shadow tips; lib/match-tip-lock keeps one per player and game, the best EV of the first run. */
async function emitShadowTips(db, injuries, nowMs = Date.now()) {
  const { logShadowTip } = require('./market-tips-shadow');
  const reads = new Map();
  for (const id of new Set(storedProps(db, nowMs).map((p) => p.parent_id))) reads.set(id, await readGame(id));
  let logged = 0;
  for (const f of findTips(db, injuries, reads, nowMs)) {
    if (logShadowTip(db, { sport: SPORT, match: f.match, bestOf: null, tip: f.tip, isLive: false, stakeUnits: 1,
      modelVersion: MODEL_VERSION, meta: f.meta })) logged++;
  }
  return logged;
}

/** Mean of the count whose P(over line) is p. */
function _meanFor(p, line, c) {
  let lo = 0.05, hi = 80;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (probOver(mid, line, c) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Pinnacle's fair probability of a stored pick at a moment, translated to the pick's own line: prop lines move by
 * whole points, and comparing only the unmoved ones would drop exactly the tips the market agreed or disagreed with.
 */
function fairAt(db, pick, iso) {
  return fairFrom(linesAt(db, pick.matchupId, iso), pick);
}

function fairFrom(price, { market, side, line }) {
  const m = BY_MARKET[market], pOver = price && devigEnsemble([price.over, price.under])?.probs?.[0];
  if (!m || !(pOver > 0 && pOver < 1)) return null;
  const c = STATS[m.stat];
  const over = price.line === line ? pOver : probOver(_meanFor(pOver, price.line, c), line, c);
  return { pFair: side === 'over' ? over : 1 - over, price, margin: 1 / price.over + 1 / price.under };
}

const matchupOf = (row) => Number(String(row.match_id_ref || '').replace(/^pin_prop_/, ''));

/** Pinnacle's present price for a stored tip row at the tip's own line, margin included (lib/clv-capture). */
function currentOdd(db, row, iso = new Date().toISOString()) {
  const f = fairAt(db, { matchupId: matchupOf(row), market: row.market, side: row.side, line: Number(row.line) }, iso);
  return f && +(1 / (f.pFair * f.margin)).toFixed(3);
}

/** Settles from the box score: a player who did not play is void. Returns { win, loss, void }. */
function settleTips(db, nowMs = Date.now()) {
  const pending = db.prepare(`SELECT id, team1, market, side, line, odd, stake_units, match_start_at
      FROM market_tips_shadow WHERE sport = ? AND result IS NULL AND match_start_at < ?`).all(SPORT, _iso(nowMs));
  const box = db.prepare(`SELECT minutes, pts, reb FROM nba_player_games
      WHERE player = ? AND start_at BETWEEN ? AND ?`);
  const upd = db.prepare(`UPDATE market_tips_shadow SET result = ?, profit_units = ?, settled_at = datetime('now')
      WHERE id = ? AND result IS NULL`);
  const out = { win: 0, loss: 0, void: 0 };
  for (const t of pending) {
    const start = Date.parse(t.match_start_at);
    const r = box.get(t.team1, _iso(start - 6 * HOUR_MS), _iso(start + 6 * HOUR_MS));
    // Not on the box score (or postponed) long after the start: no result is coming.
    if (!r && nowMs - start < NO_RESULT_MS) continue;
    const played = r && r.minutes > 0;
    const won = played && (r[BY_MARKET[t.market].stat] > t.line) === (t.side === 'over');
    const result = !played ? 'void' : won ? 'win' : 'loss';
    upd.run(result, !played ? 0 : won ? +(t.stake_units * (t.odd - 1)).toFixed(4) : -t.stake_units, t.id);
    out[result]++;
  }
  return out;
}

/** New box scores → settle. */
async function syncAndSettle(db, nowMs = Date.now()) {
  await stats.syncDays(db, stats.recentDays(nowMs, 2));
  const s = settleTips(db, nowMs);
  if (s.win + s.loss + s.void) log('INFO', 'NBA-PROPS', `settled ${s.win}W ${s.loss}L ${s.void} void`);
}

/** Cron: settle → tips for the games starting soon. */
async function tick(db, nowMs = Date.now()) {
  await syncAndSettle(db, nowMs);
  const logged = await emitShadowTips(db, await stats.injuries(), nowMs);
  if (logged) log('INFO', 'NBA-PROPS', `${logged} shadow tip(s)`);
}

module.exports = { SPORT, tick, syncAndSettle, readGame, findTips, emitShadowTips, settleTips, fairAt, currentOdd,
  missingRotation, loadHistory };
