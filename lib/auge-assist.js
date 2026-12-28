'use strict';

/**
 * auge-assist.js — server side of the Chrome side panel (extension/auge-assist): the user picks a game, types the odd
 * seen at auge, and gets it judged against Pinnacle's price without the margin, plus the /edge analyses and a journal
 * of paper and real bets (manual_bets).
 *
 * Nothing here reads auge. The odd is typed, or read by the panel from the game the user follows on their own screen
 * (extension/auge-assist/reader.js, the user's decision knowing auge's terms forbid it); only bets noted are stored.
 * No green light exists yet: a price above fair is "paper only" until a segment passes the criteria in
 * docs/superpowers/specs/2026-12-28-auge-assist-extension-design.md.
 *
 * Queries are OLTP (one matchup by index, or upcoming events by idx_pinnacle_events_start).
 */

const { devigEnsemble } = require('./devig');
const { closingOdds, pinnacleLegs, clvFairPct } = require('./fair-close');
const { DERIVATIVE } = require('./pinnacle-snapshot-store');
const footballLive = require('./football-live-fair');
const csLive = require('./cs-live-estimate');
const { brief } = require('./auge-assist-lab');
const liveFeed = require('./live-games');

const LIST_AHEAD_MS = 120 * 3600e3;
const LISTED_WITHIN_MS = 3 * 3600e3;
const MAX_BOARD = 40;
const LASTS_MS = { football: 130 * 60e3, cs: 5 * 3600e3 }; // football with half time and added time
const liveSelections = (db, game) => (game.sport === 'cs' ? csLive : footballLive).liveSelections(db, game);
// The snapshot runs every 15 min: past this, a run was missed and the price may no longer exist.
const MAX_REFERENCE_AGE_MIN = 20;
// Clean comparisons almost never show this much: far more often it is the wrong line, side or market.
const SUSPICIOUS_EDGE_PCT = 10;
const UNIT_BRL = Number(process.env.AUTO_BET_UNIT_BRL) || 5;
const DAILY_LOSS_UNITS = 3;
const MAX_NAME = 80;

const ESPORT_BY_PREFIX = { CS2: 'cs', 'Dota 2': 'dota2', 'League of Legends': 'lol', Valorant: 'valorant' };
const SPORTS = ['cs', 'football', 'basket', 'tennis', 'dota2', 'lol', 'valorant'];

function _sportOf(event) {
  if (event.sport !== 'esports') return SPORTS.includes(event.sport) ? event.sport : null;
  return ESPORT_BY_PREFIX[String(event.league || '').split(' - ')[0]] || null;
}

function listGames(db, nowMs = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString();
  return db.prepare(`SELECT matchup_id, sport, league, home, away, start_at FROM pinnacle_events
    WHERE start_at > ? AND start_at < ? AND last_seen_at > ? ORDER BY start_at`)
    .all(iso(nowMs), iso(nowMs + LIST_AHEAD_MS), iso(nowMs - LISTED_WITHIN_MS))
    .filter((e) => !DERIVATIVE.test(e.home) && !DERIVATIVE.test(e.away))
    .map((e) => ({ matchupId: e.matchup_id, sport: _sportOf(e), league: e.league, team1: e.home, team2: e.away,
      startAt: e.start_at }))
    .filter((g) => g.sport);
}

/**
 * Football and CS games that should be on, from Pinnacle's own list: the score comes from the user or from their screen.
 * A price from before the start sets the match apart from the live copy Pinnacle lists under another id.
 */
function runningGames(db, nowMs = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString();
  return db.prepare(`SELECT matchup_id, sport, league, home, away, start_at FROM pinnacle_events e
    WHERE sport IN ('football', 'esports') AND start_at BETWEEN ? AND ? AND EXISTS (SELECT 1 FROM pinnacle_odds o
      WHERE o.matchup_id = e.matchup_id AND o.captured_at <= e.start_at) ORDER BY start_at`)
    .all(iso(nowMs - Math.max(...Object.values(LASTS_MS))), iso(nowMs))
    .filter((e) => !DERIVATIVE.test(e.home) && !DERIVATIVE.test(e.away))
    .map((e) => ({ matchupId: e.matchup_id, sport: _sportOf(e), league: e.league, team1: e.home, team2: e.away,
      startAt: e.start_at, running: true }))
    .filter((g) => nowMs - Date.parse(g.startAt) <= (LASTS_MS[g.sport] || 0));
}

function _whole(v, max, error) {
  const n = /^\d{1,3}$/.test(String(v ?? '').trim()) ? Number(v) : NaN;
  if (!(n <= max)) throw _bad(error);
  return n;
}

/** A running game with the score and minute the user typed, in the shape of a lib/live-games row. */
function typedGame(db, typed, nowMs = Date.now()) {
  const game = runningGames(db, nowMs).find((g) => g.matchupId === Number(typed.matchup));
  if (!game) return null;
  if (game.sport === 'cs') {
    const [m1, m2, r1, r2] = ['m1', 'm2', 'r1', 'r2'].map((k) => _whole(typed[k], 60, 'placar_invalido'));
    return { ...game, matchId: `pin_${game.matchupId}`, score: `${m1} x ${m2}`, clock: `mapa ${m1 + m2 + 1}: ${r1} x ${r2}`,
      state: { maps: [m1, m2], rounds: [r1, r2] } };
  }
  const goals = [_whole(typed.g1, 20, 'placar_invalido'), _whole(typed.g2, 20, 'placar_invalido')];
  const minute = _whole(typed.minute, 130, 'minuto_invalido');
  return { ...game, matchId: `pin_${game.matchupId}`, score: goals.join(' x '), clock: `${minute}'`,
    state: { goals, goalsListed: goals[0] + goals[1], minute, redCards: String(typed.red) === '1' ? 1 : 0 } };
}

function _periodLabel(sport, period) {
  if (period === 0) return '';
  if (sport === 'football') return period === 1 ? '1º tempo' : `Período ${period}`;
  // Pinnacle numbers basketball halves 1-2 and quarters 3-6.
  if (sport === 'basket') return period <= 2 ? `${period}º tempo` : `${period - 2}º quarto`;
  if (sport === 'tennis') return `${period}º set`;
  return `Mapa ${period}`;
}

/** What a handicap or total counts, so a line in kills is never read as one in maps. */
function _unit(sport, period) {
  if (sport === 'football') return 'gols';
  if (sport === 'basket') return 'pontos';
  if (sport === 'tennis') return period === 0 ? 'sets' : 'games';
  if (period === 0) return 'mapas';
  return sport === 'cs' || sport === 'valorant' ? 'rounds' : 'kills';
}

const _signed = (n) => (n > 0 ? `+${n}` : String(n));

/** Selection = { period, market, side, line }; a handicap line is always team1's, as in lib/fair-close. */
function _describe(game, s) {
  const period = _periodLabel(game.sport, s.period);
  const unit = _unit(game.sport, s.period);
  const team = s.side === 'team1' ? game.team1 : s.side === 'team2' ? game.team2 : 'Empate';
  const [market, pick] = s.market === 'moneyline' ? ['Vencedor', team]
    : s.market === 'spread' ? [`Handicap de ${unit}`, `${team} ${_signed(s.side === 'team1' ? s.line : -s.line)}`]
      : [`Total de ${unit}`, `${s.side === 'over' ? 'Mais de' : 'Menos de'} ${s.line}`];
  return { group: [period, market].filter(Boolean).join(' · '), pick };
}

/** Pinnacle's probability of a selection without the margin at a moment, or null when a leg has no price. */
function _fairAt(db, game, s, iso) {
  const spec = pinnacleLegs({ kind: s.market, side: s.side, line: s.line, threeWay: game.sport === 'football',
    swapped: false });
  if (!spec) return null;
  const prices = closingOdds(db, game.matchupId, s.period, spec.type, spec.legs, iso);
  return prices ? devigEnsemble(prices.odds)?.probs?.[spec.pickIdx] ?? null : null;
}

function _game(db, matchupId) {
  const e = db.prepare('SELECT * FROM pinnacle_events WHERE matchup_id = ?').get(Number(matchupId));
  return e && { matchupId: e.matchup_id, sport: _sportOf(e), league: e.league, team1: e.home, team2: e.away,
    startAt: e.start_at, seenAt: e.last_seen_at };
}

function listSelections(db, matchupId, nowMs = Date.now()) {
  const game = _game(db, matchupId);
  if (!game?.sport) return null;
  const rows = db.prepare('SELECT DISTINCT period, type, line FROM pinnacle_odds WHERE matchup_id = ?')
    .all(game.matchupId);
  const nowIso = new Date(nowMs).toISOString();
  const sidesOf = { moneyline: game.sport === 'football' ? ['team1', 'draw', 'team2'] : ['team1', 'team2'],
    spread: ['team1', 'team2'], total: ['over', 'under'] };
  const keys = new Map();
  for (const r of rows) {
    // Both legs of a handicap are stored with their own sign: only the home row describes team1's line, and reading
    // every line as team1's builds the pair for both signs. A pair without two prices is dropped by _fairAt.
    for (const side of sidesOf[r.type] || []) {
      const s = { period: r.period, market: r.type, side, line: r.line };
      keys.set([s.period, s.market, s.line ?? '', side].join('|'), s);
    }
  }
  const order = { moneyline: 0, spread: 1, total: 2 };
  const selections = [...keys].filter(([, s]) => _fairAt(db, game, s, nowIso) != null)
    .map(([key, s]) => ({ key, ...s, ..._describe(game, s) }))
    .sort((a, b) => a.period - b.period || order[a.market] - order[b.market] || (a.line ?? 0) - (b.line ?? 0));
  return { game, selections };
}

function _selectionFromKey(key) {
  const [period, market, line, side] = String(key || '').split('|');
  return { period: Number(period), market, side, line: line === '' || line == null ? null : Number(line) };
}

/** verdict: 'no_reference' | 'below_fair' | 'paper_only'. */
function judge(db, { matchupId, key, odd }, nowMs = Date.now()) {
  const game = matchupId ? _game(db, matchupId) : null;
  const none = (reason) => ({ verdict: 'no_reference', reason, pFair: null, fairOdd: null, edgePct: null, ageMin: null });
  if (!game) return none('not_on_pinnacle');
  if (Date.parse(game.startAt) <= nowMs) return none('started');
  const ageMin = Math.max(0, Math.round((nowMs - Date.parse(game.seenAt)) / 60000));
  if (ageMin > MAX_REFERENCE_AGE_MIN) return { ...none('old_price'), ageMin };
  const pFair = _fairAt(db, game, _selectionFromKey(key), new Date(nowMs).toISOString());
  if (pFair == null) return { ...none('no_price'), ageMin };
  return { ..._against(odd, pFair), ageMin };
}

function _against(odd, pFair) {
  const edgePct = clvFairPct(odd, pFair);
  return { verdict: edgePct < 0 ? 'below_fair' : 'paper_only', reason: null, pFair, fairOdd: 1 / pFair, edgePct,
    ageMin: null, suspicious: edgePct > SUSPICIOUS_EDGE_PCT };
}

/** judge() for a football game in play. game: lib/live-games row read now, null once it is over. */
const _livePrices = (db, game) => (game ? liveSelections(db, game) : { reason: 'over', selections: [] });
function judgeLive(db, { game, key, odd }, { reason, selections } = _livePrices(db, game)) {
  const selection = selections.find((s) => s.key === key);
  const verdict = selection ? _against(odd, selection.pFair) : { verdict: 'no_reference', reason: reason || 'line_gone',
    pFair: null, fairOdd: null, edgePct: null, ageMin: null };
  // Rounds already played: side and money are not seen, so the map in play is only roughly priced.
  const rough = !!game?.state?.rounds?.some((r) => r > 0) && !!selection
    && (selection.period === 0 || selection.period === 1 + game.state.maps[0] + game.state.maps[1]);
  return { ...verdict, rough, selection, score: game?.score ?? null, clock: game?.clock ?? null };
}

const _bad = (error) => Object.assign(new Error(error), { badInput: true });

function _odd(v) {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!(n > 1 && n <= 1000)) throw _bad('odd_invalida');
  return n;
}

function _text(v, error) {
  const s = String(v ?? '').trim();
  if (!s || s.length > MAX_NAME) throw _bad(error);
  return s;
}

/** Records a bet. The fair price is read again here: the panel's copy may be minutes old. */
function addEntry(db, input, nowMs = Date.now(), live = null) {
  if (input.mode !== 'paper' && input.mode !== 'real') throw _bad('modo_invalido');
  const odd = _odd(input.odd);
  const stake = Number(String(input.stake ?? UNIT_BRL).replace(',', '.'));
  if (!(stake > 0 && stake <= 10000)) throw _bad('valor_invalido');
  let game, pick, j, s = {};
  if (input.liveId || input.typed) {
    j = judgeLive(db, { game: live, key: input.key, odd });
    if (!j.selection) throw _bad('selecao_invalida');
    s = { period: 0, ...j.selection };
    // No matchup id: with one, the pre-match close would be filled in as this bet's closing price.
    game = { ...live, matchupId: null, startAt: new Date(live.startAt).toISOString() };
    pick = `${s.group}: ${s.pick} (${live.score}, ${live.clock})`;
  } else if (input.matchupId) {
    game = _game(db, input.matchupId);
    if (!game?.sport) throw _bad('jogo_nao_encontrado');
    s = _selectionFromKey(input.key);
    if (!pinnacleLegs({ kind: s.market, side: s.side, line: s.line, threeWay: true, swapped: false })) {
      throw _bad('selecao_invalida');
    }
    const d = _describe(game, s);
    pick = `${d.group}: ${d.pick}`;
  } else {
    if (!SPORTS.includes(input.sport)) throw _bad('esporte_invalido');
    // The start tells a bet placed during the game (created_at after it) from one placed before.
    const start = Date.parse(input.startAt);
    game = { matchupId: null, sport: input.sport, league: String(input.league || '').slice(0, 200) || null,
      startAt: Number.isFinite(start) ? new Date(start).toISOString() : null,
      team1: _text(input.team1, 'time_invalido'), team2: _text(input.team2, 'time_invalido') };
    pick = _text(input.pick, 'selecao_invalida');
  }
  j = j || judge(db, { matchupId: game.matchupId, key: input.key, odd }, nowMs);
  const { lastInsertRowid } = db.prepare(`INSERT INTO manual_bets (created_at, mode, sport, league, team1, team2, start_at,
      matchup_id, period, market, side, line, pick, odd, stake_brl, is_boost, p_fair, ref_age_min, verdict)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(new Date(nowMs).toISOString(), input.mode, game.sport, game.league, game.team1, game.team2, game.startAt,
      game.matchupId, s.period ?? null, s.market ?? null, s.side ?? null, s.line ?? null, pick, odd, stake,
      input.boost ? 1 : 0, j.pFair, j.ageMin, j.verdict);
  return { id: Number(lastInsertRowid), ...j };
}

/** result: 'win' | 'loss' | 'void', or null to reopen an entry settled by mistake. */
function settleEntry(db, { id, result }, nowMs = Date.now()) {
  if (!['win', 'loss', 'void', null].includes(result)) throw _bad('resultado_invalido');
  const b = db.prepare('SELECT odd, stake_brl FROM manual_bets WHERE id = ?').get(Number(id));
  if (!b) throw _bad('aposta_nao_encontrada');
  const profit = { win: b.stake_brl * (b.odd - 1), loss: -b.stake_brl, void: 0 }[result] ?? null;
  db.prepare('UPDATE manual_bets SET result = ?, profit_brl = ?, settled_at = ? WHERE id = ?')
    .run(result, profit, result ? new Date(nowMs).toISOString() : null, Number(id));
  return { id: Number(id), result, profit };
}

/** Stores the closing fair price of started games once: the odds log is thinned out weeks later. */
function _fillCloses(db, nowIso) {
  const rows = db.prepare(`SELECT id, sport, team1, team2, start_at, matchup_id, period, market, side, line, odd
    FROM manual_bets WHERE p_close IS NULL AND matchup_id IS NOT NULL AND start_at <= ?`).all(nowIso);
  const set = db.prepare('UPDATE manual_bets SET p_close = ?, clv_pct = ? WHERE id = ?');
  for (const r of rows) {
    const p = _fairAt(db, { matchupId: r.matchup_id, sport: r.sport }, r, r.start_at);
    if (p != null) set.run(p, clvFairPct(r.odd, p), r.id);
  }
}

// Brazil has no daylight saving time: the betting day is UTC-3 all year.
const _dayStartIso = (nowMs) => {
  const local = new Date(nowMs - 3 * 3600e3).toISOString().slice(0, 10);
  return new Date(`${local}T03:00:00Z`).toISOString();
};

function journal(db, nowMs = Date.now()) {
  _fillCloses(db, new Date(nowMs).toISOString());
  const entries = db.prepare(`SELECT id, created_at, mode, sport, team1, team2, start_at, matchup_id, pick, odd, stake_brl,
    is_boost, p_fair, verdict, clv_pct, result, profit_brl FROM manual_bets ORDER BY id DESC LIMIT 100`).all();
  const totals = {};
  for (const mode of ['paper', 'real']) {
    const sum = (where, ...args) => db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(profit_brl), 0) profit,
      COALESCE(SUM(stake_brl), 0) staked, AVG(clv_pct) clv, COUNT(clv_pct) clvN
      FROM manual_bets WHERE mode = ? AND result IS NOT NULL ${where}`).get(mode, ...args);
    totals[mode] = { today: sum('AND settled_at >= ?', _dayStartIso(nowMs)), all: sum('') };
  }
  const limitBrl = DAILY_LOSS_UNITS * UNIT_BRL;
  return { entries, totals, unitBrl: UNIT_BRL, limitBrl, limitHit: totals.real.today.profit <= -limitBrl };
}

/** Routes under /auge-assist/. Returns { status, body }; input errors answer 400 with a code the panel translates. */
async function handle(db, method, route, query, body, { serverBase, feed = liveFeed } = {}) {
  const ok = (data) => ({ status: 200, body: { ok: true, ...data } });
  try {
    // One football game in play: ESPN's by id, or Pinnacle's with the score typed.
    const inPlay = (q) => (q.id ? feed.footballGame(q.id) : typedGame(db, q));
    if (method === 'GET' && route === 'games') return ok({ games: [...runningGames(db), ...listGames(db)], sports: SPORTS });
    if (method === 'GET' && route === 'live') return ok(await feed.liveGames({ serverBase }));
    if (method === 'GET' && route === 'live-selections') {
      const game = await inPlay(query);
      return ok({ score: game?.score, clock: game?.clock, ...(game ? liveSelections(db, game) : { reason: 'over', selections: [] }) });
    }
    if (method === 'GET' && route === 'live-quote') {
      const odd = _odd(query.odd);
      return ok(judgeLive(db, { game: await inPlay(query), key: query.key, odd }));
    }
    if (method === 'GET' && route === 'selections') {
      const d = listSelections(db, query.matchup);
      return d ? ok(d) : { status: 404, body: { ok: false, error: 'jogo_nao_encontrado' } };
    }
    if (method === 'GET' && route === 'quote') {
      return ok(judge(db, { matchupId: query.matchup, key: query.key, odd: _odd(query.odd) }));
    }
    // Every bet of one game that the page shows, judged at once.
    if (method === 'POST' && route === 'board') {
      const { id, typed, matchupId, odds } = body || {};
      const live = id ? await inPlay({ id }) : typed ? await inPlay({ ...typed, id: null }) : null;
      const prices = id || typed ? _livePrices(db, live) : null;
      return ok({ rows: (Array.isArray(odds) ? odds : []).slice(0, MAX_BOARD).map(({ key, odd }) => ({ key, odd: _odd(odd),
        ...(id || typed ? judgeLive(db, { game: live, key, odd: _odd(odd) }, prices) : judge(db, { matchupId, key, odd: _odd(odd) })) })) });
    }
    if (method === 'GET' && route === 'analysis') {
      if (!SPORTS.includes(query.sport)) throw _bad('esporte_invalido');
      return ok(await brief(db, { sport: query.sport, team1: _text(query.team1, 'time_invalido'),
        team2: _text(query.team2, 'time_invalido'), league: String(query.league || '').slice(0, 200),
        startAt: Number.isFinite(Date.parse(query.startAt)) ? query.startAt : null, live: query.live === '1' }, { serverBase }));
    }
    if (method === 'GET' && route === 'journal') return ok(journal(db));
    if (method === 'POST' && route === 'entry') {
      return ok(addEntry(db, body || {}, Date.now(), body?.liveId ? await inPlay({ id: body.liveId })
        : body?.typed ? await inPlay({ ...body.typed, id: null }) : null));
    }
    if (method === 'POST' && route === 'settle') return ok(settleEntry(db, body || {}));
    return { status: 404, body: { ok: false, error: 'rota_desconhecida' } };
  } catch (e) {
    if (e.badInput) return { status: 400, body: { ok: false, error: e.message } };
    throw e;
  }
}

module.exports = { listGames, runningGames, typedGame, listSelections, judge, judgeLive, addEntry, settleEntry, journal, handle,
  MAX_REFERENCE_AGE_MIN };
