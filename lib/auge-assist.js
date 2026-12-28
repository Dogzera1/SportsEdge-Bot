'use strict';

/**
 * auge-assist.js — server side of the Chrome side panel (extension/auge-assist): the user picks a game, types the odd
 * seen at auge, and gets it judged against Pinnacle's price without the margin, plus the /edge analyses and a journal
 * of paper and real bets (manual_bets).
 *
 * Nothing here reads auge: its terms forbid software that collects information from the site, so every odd is typed.
 * No green light exists yet: a price above fair is "paper only" until a segment passes the criteria in
 * docs/superpowers/specs/2026-12-28-auge-assist-extension-design.md.
 *
 * Queries are OLTP (one matchup by index, or upcoming events by idx_pinnacle_events_start).
 */

const { devigEnsemble } = require('./devig');
const { closingOdds, pinnacleLegs, clvFairPct } = require('./fair-close');
const { DERIVATIVE } = require('./pinnacle-snapshot-store');

const LIST_AHEAD_MS = 120 * 3600e3;
const LISTED_WITHIN_MS = 3 * 3600e3;
// The snapshot runs every 15 min: past this, a run was missed and the price may no longer exist.
const MAX_REFERENCE_AGE_MIN = 20;
// Clean comparisons almost never show this much: far more often it is the wrong line, side or market.
const SUSPICIOUS_EDGE_PCT = 10;
const UNIT_BRL = Number(process.env.AUTO_BET_UNIT_BRL) || 5;
const DAILY_LOSS_UNITS = 3;
const MAX_NAME = 80;
const WOMEN = /\bwom[ae]n|\bfem[ie]n|\bnwsl\b|\bwsl\b/i;

const ESPORT_BY_PREFIX = { CS2: 'cs', 'Dota 2': 'dota2', 'League of Legends': 'lol', Valorant: 'valorant' };
const SPORTS = ['football', 'basket', 'tennis', 'cs', 'dota2', 'lol', 'valorant'];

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
  const edgePct = clvFairPct(odd, pFair);
  return { verdict: edgePct < 0 ? 'below_fair' : 'paper_only', reason: null, pFair, fairOdd: 1 / pFair, edgePct, ageMin,
    suspicious: edgePct > SUSPICIOUS_EDGE_PCT };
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
function addEntry(db, input, nowMs = Date.now()) {
  if (input.mode !== 'paper' && input.mode !== 'real') throw _bad('modo_invalido');
  const odd = _odd(input.odd);
  const stake = Number(String(input.stake ?? UNIT_BRL).replace(',', '.'));
  if (!(stake > 0 && stake <= 10000)) throw _bad('valor_invalido');
  let game, pick, s = {};
  if (input.matchupId) {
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
  const j = judge(db, { matchupId: game.matchupId, key: input.key, odd }, nowMs);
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

const _pct = (p) => `${Math.round(p * 100)}%`;

/** The /edge models and history for a pair, as short lines. Context only: none of them has beaten Pinnacle. */
function analysis(db, { sport, team1, team2, league = '' }) {
  const lines = [];
  const add = (label, value) => { if (value) lines.push({ label, value }); };
  if (['cs', 'dota2', 'lol'].includes(sport)) {
    const lib = { cs: './cs-match-predict', dota2: './dota-match-predict', lol: './lol-match-predict' }[sport];
    const out = require(lib).predictMatch(db, { team1, team2, side: 'blue', draft: null });
    const known = out.components?.elo && out.confidence > 0;
    add('Modelo do lab', known ? `${team1} ${_pct(out.prob)} · ${team2} ${_pct(1 - out.prob)}`
      + (out.confidence < 0.5 ? ' (poucos jogos)' : '') : null);
  }
  if (sport === 'tennis') {
    const surface = require('./tennis-model').detectSurface(league);
    const out = require('./tennis-match-lab').analyzeTennisMatch(db, { player1: team1, player2: team2, surface, bestOf: 3,
      league, iters: 5000 });
    if (out?.ok) {
      add('Modelo do lab', `${team1} ${_pct(out.headline.probP1)} · ${team2} ${_pct(out.headline.probP2)}`);
      add('Superfície usada', surface);
      add('Chance de tie-break', _pct(out.markets.tiebreak.pMatchHasTiebreak));
    }
  }
  if (sport === 'cs') add('Mapas (HLTV)', _csMaps(db, team1, team2));
  if (sport !== 'basket') {
    const { teamForm, headToHead } = require('./team-form');
    // The names match_results uses. Women's sides share the club's name, so they would read the men's results.
    const game = sport === 'cs' ? 'cs2' : sport === 'football' && WOMEN.test(league) ? 'football_women' : sport;
    for (const team of [team1, team2]) {
      const f = teamForm(db, { team, game, days: 60, limit: 10 });
      const n = (f.wins || 0) + (f.losses || 0) + (f.draws || 0);
      add(`Forma: ${team}`, n ? `${f.wins}V ${f.draws ? `${f.draws}E ` : ''}${f.losses}D nos últimos ${n}` : null);
    }
    const h = headToHead(db, { team1, team2, game, days: 365, limit: 10 });
    add('Confronto direto', h.totalMatches ? `${team1} ${h.t1Wins} x ${h.t2Wins} ${team2} (${h.totalMatches} ${h.totalMatches === 1 ? 'jogo' : 'jogos'})` : null);
  }
  return { lines };
}

/** Win record of both teams on their most picked maps, when the CS Lab collected this match. */
function _csMaps(db, team1, team2) {
  const { nameMatches } = require('./name-match');
  const { CS_ALIASES } = require('./esports-aliases');
  const { listWeekMatches, matchView } = require('./cs-analysis');
  const same = (a, b) => !!a && nameMatches(a, b, { aliases: CS_ALIASES }).match;
  const m = listWeekMatches(db).find((x) => (same(x.team1, team1) && same(x.team2, team2))
    || (same(x.team1, team2) && same(x.team2, team1)));
  if (!m) return null;
  const view = matchView(db, m.matchId);
  const swapped = !same(m.team1, team1);
  const rec = (r) => (r?.played ? `${r.wins || 0}/${r.played}` : '-');
  return view.pool.slice(0, 5).map((x) => {
    const [a, b] = swapped ? [x.t2, x.t1] : [x.t1, x.t2];
    return `${x.map} ${rec(a)} x ${rec(b)}`;
  }).join(', ') || null;
}

/** Routes under /auge-assist/. Returns { status, body }; input errors answer 400 with a code the panel translates. */
function handle(db, method, route, query, body) {
  const ok = (data) => ({ status: 200, body: { ok: true, ...data } });
  try {
    if (method === 'GET' && route === 'games') return ok({ games: listGames(db), sports: SPORTS });
    if (method === 'GET' && route === 'selections') {
      const d = listSelections(db, query.matchup);
      return d ? ok(d) : { status: 404, body: { ok: false, error: 'jogo_nao_encontrado' } };
    }
    if (method === 'GET' && route === 'quote') {
      return ok(judge(db, { matchupId: query.matchup, key: query.key, odd: _odd(query.odd) }));
    }
    if (method === 'GET' && route === 'analysis') {
      if (!SPORTS.includes(query.sport)) throw _bad('esporte_invalido');
      return ok(analysis(db, { sport: query.sport, team1: _text(query.team1, 'time_invalido'),
        team2: _text(query.team2, 'time_invalido'), league: String(query.league || '').slice(0, 200) }));
    }
    if (method === 'GET' && route === 'journal') return ok(journal(db));
    if (method === 'POST' && route === 'entry') return ok(addEntry(db, body || {}));
    if (method === 'POST' && route === 'settle') return ok(settleEntry(db, body || {}));
    return { status: 404, body: { ok: false, error: 'rota_desconhecida' } };
  } catch (e) {
    if (e.badInput) return { status: 400, body: { ok: false, error: e.message } };
    throw e;
  }
}

module.exports = { listGames, listSelections, judge, addEntry, settleEntry, journal, analysis, handle,
  MAX_REFERENCE_AGE_MIN };
