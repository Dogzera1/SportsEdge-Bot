'use strict';

/**
 * svs-lines.js — lines auge or SuperBT pays above Pinnacle's fair price, shadow only: totals and handicaps of
 * football, ice hockey (regulation time in both books) and handball, the winner of ice hockey (overtime included in
 * both) and volleyball, and basketball at SuperBT. The book that pays more takes the tip.
 *
 * Tips go only to market_tips_shadow under their own sport key: nothing here reaches /record-tip or the auto-bet, and
 * Pinnacle's probabilities stay out of the football model's calibration and promotion stats.
 *
 * Why it exists: replay 2026-12-21..29 (EV >= 3%, first entry) against Pinnacle's fair close: football +5%, n=40;
 * hockey winner +3.0% [-0.9, +6.9], n=44; hockey handicap +7.1% [+4.5, +9.7], n=27;
 * hockey total +2.1% [-1.2, +5.5], n=25; handball total n=6, only collecting. Basket totals and handicaps (+0.6%,
 * -0.3%) are left out at auge: no sign of an edge. SuperBT is new (2026-12-30), nothing replayed. The football number
 * is biased: Pinnacle had dropped about half of the lines before kickoff and those have no close. So every tip stores
 * what a later review needs to split them (minutes to start, Pinnacle's move), and scripts/svs-lines-report.js counts
 * the dropped lines too. The 1X2 guards (line-up window, line moving away) are recorded, not applied.
 *
 * Volleyball winner, replay 2026-12-21..30: +3.2% [-0.1, +6.0], n=26, the best of 30+ markets tried, so luck is not
 * ruled out. Its totals stay out: points at auge, sets at Pinnacle.
 *
 * The stored prices only screen: their age is that of our last poll, and Pinnacle had served it a copy up to 15 minutes
 * older. Each candidate is priced again on a read made at that moment, dated by the copy (2026-12-30).
 *
 * One rule is on trial, frozen before its data (scripts/svs-lines-report.js judges it): Pinnacle moved
 * last, the game starts within 6 hours, and the line still pays 3% on prices both books showed after the tip, 5 to 20
 * minutes later. It only marks the tip (`$.rule`). Changing it starts the count again: raise RULE.v. v2
 * (2027-01-02) also counts the signals whose line Pinnacle dropped, at an estimated close; v1 left them out, which
 * biased its verdict.
 */

const { mapOutcome, pairEvent, pairLoose } = require('./auge-pinnacle-cross');
const { pickSoftVsSharp, sharpMove, MOVE_LOOKBACK_MS, MIN_LEAD_MS } = require('./soft-vs-sharp');
const { getLeagueTierKey } = require('./league-tier');
const { recordRejection } = require('./ml-rejected-audit');
const pinnacle = require('./pinnacle');
const { superbtEvents, superbtRows, BOOK: SUPERBT } = require('./superbt-quote');
const { devigEnsemble } = require('./devig');
const { bootstrapMean } = require('./perf-eval');
const { log } = require('./utils');

// key: sport stored in market_tips_shadow; auge: its sport name there, absent = SuperBT only; period: Pinnacle's;
// markets: Betby id (the same at SuperBT) -> market name of the stored row.
// One tip per match across the keys (lib/match-tip-lock), so the order counts: the hockey lines go before the winner,
// which did worse in the replay (+0.4% against +4.5% for the handicap, 2026-12-21..30).
const SOURCES = [
  { key: 'football_svs', auge: 'Futebol', pinnacle: 'football', period: 0, idPrefix: 'pin_fb_',
    markets: { 18: 'totals', 16: 'handicap' } },
  // Pinnacle's period 6 is regulation time; its period 0 counts overtime, Betby's lines do not.
  { key: 'hockey_reg_svs', auge: 'Hóquei no gelo', pinnacle: 'hockey', period: 6, idPrefix: 'pin_hk_',
    markets: { 18: 'totals', 16: 'handicap' } },
  { key: 'hockey_svs', auge: 'Hóquei no gelo', pinnacle: 'hockey', period: 0, idPrefix: 'pin_hk_',
    markets: { 406: 'ML' } },
  { key: 'handball_svs', auge: 'Andebol', pinnacle: 'handball', period: 0, idPrefix: 'pin_hb_',
    markets: { 18: 'totals', 16: 'handicap' } },
  { key: 'volleyball_svs', auge: 'Voleibol', pinnacle: 'volleyball', period: 0, idPrefix: 'pin_vb_',
    markets: { 186: 'ML' } },
  { key: 'basket_svs', pinnacle: 'basket', period: 0, idPrefix: 'pin_bk_',
    markets: { 219: 'ML', 225: 'total', 223: 'handicap' } },
];
const MODEL_VERSION = 'soft-vs-sharp-lines_v1'; // lib/perf-eval reads 'soft-vs-sharp' as a signal, not a model
const BRAND = 'auge';
const MAX_LEAD_MS = 24 * 3600e3;
const KICKOFF_TOLERANCE_MS = 15 * 60e3;
// A club's senior, youth and women's teams share a name.
const YOUTH_RE = /\b(u|sub[- ]?)\d{2}\b/i;
const WOMEN_RE = /women|femin|\bfem\b|senhoras|liga-w\b/i;

const _iso = (ms) => new Date(ms).toISOString();
const _sqlTs = (ms) => _iso(ms).slice(0, 19).replace('T', ' '); // created_at format
// Quarter lines pay half wins; the settle only knows win, loss and void.
const _isQuarterLine = (line) => !Number.isInteger(line * 2);

function _sameTeamKind(b, p) {
  const auge = [b.category, b.tournament, b.home, b.away].join(' ');
  const pin = [p.league, p.home, p.away].join(' ');
  return YOUTH_RE.test(auge) === YOUTH_RE.test(pin) && WOMEN_RE.test(auge) === WOMEN_RE.test(pin);
}

/** [auge event, Pinnacle event, orientation, loose name match] of every game in both lists; loose names only when nothing else fits. */
function pairAll(events, pins) {
  const out = [], rest = [], taken = new Set();
  for (const b of events) {
    let orient = null;
    const p = pins.find((x) => _sameTeamKind(b, x) && (orient = pairEvent(b, x)));
    if (p) { out.push([b, p, orient, false]); taken.add(p.matchup_id); } else rest.push(b);
  }
  const free = pins.filter((p) => !taken.has(p.matchup_id));
  const loose = rest.map((b) => free.map((p) => [b, p, pairLoose(b, p), true]).filter((x) => x[2]))
    .filter((c) => c.length === 1).map(([c]) => c);
  return out.concat(loose.filter(([, p]) => loose.filter((x) => x[1] === p).length === 1));
}

/** A line's two entries, picked side first. */
function _bothSides({ type, side, line }, get) {
  const other = { over: 'under', under: 'over', home: 'away', away: 'home' }[side];
  return [get(side, line), get(other, type === 'spread' ? 0 - line : line)];
}

/** Pinnacle's stored prices of a line at a moment and when they last changed; null unless both sides are on offer. */
function _pinnaclePair(db, matchupId, period, sel, asOfIso) {
  const q = db.prepare(`SELECT odd, captured_at FROM pinnacle_odds WHERE matchup_id = ? AND period = ? AND type = ?
    AND side = ? AND line IS ? AND captured_at <= ? ORDER BY captured_at DESC LIMIT 1`);
  const rows = _bothSides(sel, (side, line) => q.get(matchupId, period, sel.type, side, line, asOfIso));
  if (!rows.every((r) => r?.odd > 1)) return null;
  return { odds: rows.map((r) => r.odd), changedAt: rows.map((r) => r.captured_at).sort()[1] };
}

const _priceKey = (period, type, side, line) => [period, type, side, line ?? ''].join('|');

/** The game's open prices read from Pinnacle now: { prices: Map, pricedAtMs }, or null when it does not answer. */
async function readPinnacle(matchupId) {
  const markets = await pinnacle.getMatchupMarkets(matchupId, { ttlMs: 0 });
  if (!Array.isArray(markets)) return null;
  const prices = new Map();
  for (const mk of markets) {
    if (Number(mk.matchupId) !== matchupId || mk.status !== 'open') continue;
    for (const p of mk.prices || []) {
      prices.set(_priceKey(mk.period, mk.type, p.designation, p.points), pinnacle.americanToDecimal(p.price));
    }
  }
  return { prices, pricedAtMs: pinnacle.pricedAtMs(markets) };
}

function _label({ type, side, line }, p, { period, pinnacle }) {
  const unit = pinnacle === 'basket' ? 'pontos' : 'gols';
  if (type === 'moneyline') {
    return `${side === 'home' ? p.home : p.away} vence${pinnacle === 'hockey' ? ' (com prorrogação)' : ''}`;
  }
  const scope = period === 6 ? 'sem prorrogação' : null;
  if (type === 'total') return `${side === 'over' ? 'Mais' : 'Menos'} de ${line} ${unit}${scope ? ` (${scope})` : ''}`;
  const team = side === 'home' ? p.home : p.away;
  return `${team} ${line > 0 ? '+' : ''}${line} (${['handicap', scope].filter(Boolean).join(', ')})`;
}

/**
 * The best line of one paired event above the gates of lib/soft-vs-sharp at nowMs, or null. With `fresh` (readPinnacle)
 * the stored lines take the prices and the age of that read; without it the result is only a candidate.
 */
function tipForPair(db, source, b, p, orient, nowMs, fresh = null) {
  const nowIso = _iso(nowMs);
  // OLTP: one event.
  const rows = b.brand === SUPERBT ? superbtRows(db, b, Object.keys(source.markets))
    : db.prepare(`SELECT market_id, specifier, outcome_id, odd, captured_at FROM betby_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM betby_odds WHERE brand = ? AND event_id = ? AND captured_at <= ?
        GROUP BY market_id, specifier, outcome_id)`).all(b.brand, b.event_id, nowIso)
      .filter((r) => source.markets[r.market_id]);
  const tier = getLeagueTierKey(source.pinnacle, p.league);
  // Same floor as logShadowTip, applied before the pick: a line it refuses must not hide a valid one.
  const minOdd = parseFloat(process.env.MT_MIN_ODD || '1.4');
  let best = null;
  for (const r of rows) {
    const sel = r.odd >= minOdd ? mapOutcome(r.market_id, r.specifier, r.outcome_id, orient) : null;
    if (!sel || _isQuarterLine(sel.line)) continue;
    const stored = _pinnaclePair(db, p.matchup_id, source.period, sel, nowIso);
    if (!stored) continue;
    const pinOdds = !fresh ? stored.odds
      : _bothSides(sel, (side, line) => fresh.prices.get(_priceKey(source.period, sel.type, side, line)));
    const verdict = pickSoftVsSharp({ sport: source.pinnacle, tier, pinOdds, sideIdx: 0,
      pinFetchedAt: fresh ? fresh.pricedAtMs : p.last_seen_at,
      books: [{ bookmaker: b.brand, odd: r.odd, _capturedAt: b.last_seen_at }], nowMs });
    if (verdict.ok && !(best?.verdict.evPct >= verdict.evPct)) best = { r, sel, pinOdds, stored, verdict };
  }
  if (!best) return null;
  const { r, sel, pinOdds, stored, verdict } = best;
  const moved = pinOdds.some((o, i) => Math.abs(o - stored.odds[i]) > 1e-6);
  const before = _pinnaclePair(db, p.matchup_id, source.period, sel, _iso(nowMs - MOVE_LOOKBACK_MS));
  const fairP = +verdict.fairP.toFixed(4);
  return {
    tip: { market: source.markets[r.market_id], side: sel.side,
      // Rows keep the home team's handicap on both sides (lib/fair-close, settle).
      line: sel.type === 'spread' && sel.side === 'away' ? 0 - sel.line : sel.line,
      odd: r.odd, pModel: fairP, pImplied: fairP, ev: +verdict.evPct.toFixed(2),
      label: `${_label(sel, p, source)}, odd da ${b.brand}`, book: b.brand },
    match: { id: `${source.idPrefix}${p.matchup_id}`, team1: p.home, team2: p.away, time: p.start_at, league: p.league },
    meta: { book: b.brand, [b.brand === SUPERBT ? 'superbt' : 'auge']: { event_id: b.event_id, market_id: r.market_id,
      specifier: r.specifier, outcome_id: r.outcome_id }, pin_odd: pinOdds[0],
    // Which book moved last splits the good signals from the bad ones in the replay.
    pin_age_min: verdict.sharpAgeMin, pin_changed_at: moved ? _iso(fresh.pricedAtMs) : stored.changedAt,
    book_changed_at: r.captured_at ?? null,
    mins_to_start: Math.round((Date.parse(p.start_at) - nowMs) / 60e3),
    pin_move_30m_pp: before ? sharpMove({ before: before.odds, now: pinOdds, sideIdx: 0 }).movePp : null },
  };
}

/** The book's present price for a stored tip row (lib/clv-capture), or null when the line is off its board. */
function currentOdd(db, row, asOfIso = new Date().toISOString()) {
  const { auge: a, superbt: s } = JSON.parse(row.meta_json || '{}');
  if (s) {
    const startMs = Date.parse(row.match_start_at);
    const event = superbtEvents(db, SOURCES.find((x) => x.key === row.sport).pinnacle, startMs - KICKOFF_TOLERANCE_MS - 1,
      startMs + KICKOFF_TOLERANCE_MS).find((e) => e.event_id === s.event_id);
    return (event && superbtRows(db, event, [s.market_id])
      .find((r) => r.specifier === s.specifier && r.outcome_id === s.outcome_id)?.odd) || null;
  }
  if (!a) return null;
  return db.prepare(`SELECT odd FROM betby_odds WHERE brand = ? AND event_id = ? AND market_id = ? AND specifier = ?
    AND outcome_id = ? AND captured_at <= ? ORDER BY rowid DESC LIMIT 1`)
    .get(BRAND, a.event_id, a.market_id, a.specifier, a.outcome_id, asOfIso)?.odd || null;
}

const RULE = { v: 2, maxLeadMin: 360, minEvPct: 3, waitMs: 5 * 60e3, giveUpMs: 20 * 60e3,
  peekAt: 75, decideAt: 150, minGames: 120 };

/**
 * Marks the tips of the last minutes with the rule on trial, on the prices now. A tip without two later prices inside
 * the window stays unmarked: it is neither for nor against the rule.
 */
async function markRule(db, nowMs, read) {
  const rows = db.prepare(`SELECT * FROM market_tips_shadow WHERE sport LIKE '%\\_svs' ESCAPE '\\'
    AND created_at BETWEEN ? AND ? AND match_start_at > ? AND json_extract(meta_json, '$.rule') IS NULL`)
    .all(_sqlTs(nowMs - RULE.giveUpMs), _sqlTs(nowMs - RULE.waitMs), _iso(nowMs));
  for (const row of rows) {
    const source = SOURCES.find((s) => s.key === row.sport), meta = JSON.parse(row.meta_json);
    if (!meta.pin_changed_at || !meta.book_changed_at) continue;
    const tipMs = Date.parse(`${row.created_at.replace(' ', 'T')}Z`);
    // Auge has just been read (emitShadowTips runs on its snapshot); SuperBT is read apart, every 10 minutes.
    if (meta.superbt && !(Date.parse(db.prepare(`SELECT MAX(last_seen_at) AS at FROM bookmaker_odds_current
      WHERE bookmaker = ? AND event_id = ?`).get(SUPERBT, meta.superbt.event_id).at) > tipMs)) continue;
    const fresh = await read(Number(row.match_id_ref.slice(source.idPrefix.length)));
    if (!(fresh?.pricedAtMs > tipMs)) continue;
    const type = { ML: 'moneyline', handicap: 'spread' }[row.market] || 'total';
    const line = type === 'spread' && row.side === 'away' ? 0 - row.line : row.line;
    const pin = _bothSides({ type, side: row.side, line },
      (side, l) => fresh.prices.get(_priceKey(source.period, type, side, l)));
    const odd = currentOdd(db, row, _iso(nowMs));
    const fairP = pin.every((o) => o > 1) ? devigEnsemble(pin)?.probs?.[0] : null;
    const ev = odd && fairP ? +((fairP * odd - 1) * 100).toFixed(2) : null;
    const last = meta.pin_changed_at > meta.book_changed_at ? 'pinnacle' : 'book';
    const holds = ev >= RULE.minEvPct, near = meta.mins_to_start <= RULE.maxLeadMin;
    db.prepare("UPDATE market_tips_shadow SET meta_json = json_set(meta_json, '$.rule', json(?)) WHERE id = ?")
      .run(JSON.stringify({ v: RULE.v, last, near, holds, ok: last === 'pinnacle' && near && holds, odd, ev,
        checked_at: _iso(nowMs) }), row.id);
  }
}

/**
 * Verdict of the rule on trial, from its signals in time order ({ game, clv }). It looks only twice, at fixed counts:
 * at 75 just to stop a clear loser, and at 150 signals over 120 games to decide. Resampled by game.
 */
function ruleVerdict(signals) {
  const look = (part) => {
    const games = new Map();
    for (const s of part) (games.get(s.game) || games.set(s.game, []).get(s.game)).push(s.clv);
    return bootstrapMean([...games.values()].map((xs) => xs.reduce((a, x) => a + x, 0) / xs.length));
  };
  const seen = new Set();
  const end = signals.findIndex((s, i) => seen.add(s.game).size >= RULE.minGames && i + 1 >= RULE.decideAt) + 1;
  const base = { n: signals.length, games: new Set(signals.map((s) => s.game)).size };
  const peek = signals.length >= RULE.peekAt && look(signals.slice(0, RULE.peekAt));
  if (peek && peek.hi < 0) return { ...base, status: 'stopped', clv: peek };
  if (!end) return { ...base, status: 'collecting' };
  const clv = look(signals.slice(0, end));
  return { ...base, status: clv.lo > 0 ? 'passed' : 'failed', clv };
}

/** Records the shadow tips of the games that start within a day. Called after each stored auge snapshot. */
async function emitShadowTips(db, nowMs = Date.now(), read = readPinnacle) {
  await markRule(db, nowMs, read);
  let n = 0;
  for (const source of SOURCES) n += await _emitSource(db, source, nowMs, read);
  return n;
}

async function _emitSource(db, source, nowMs, read) {
  if (!/^(1|true|yes)$/i.test(String(process.env.SOFT_VS_SHARP_ENABLED || ''))) return 0;
  const range = [_iso(nowMs + MIN_LEAD_MS), _iso(nowMs + MAX_LEAD_MS)];
  // `+brand`: every row is auge's, and its index made this read the whole table (20 ms -> 1.5 ms) instead of the day.
  const atAuge = source.auge ? db.prepare(`SELECT * FROM betby_events WHERE +brand = ? AND sport = ? AND type = 'match'
    AND scheduled_at > ? AND scheduled_at <= ?`).all(BRAND, source.auge, ...range) : [];
  const pins = db.prepare(`SELECT * FROM pinnacle_events WHERE sport = ? AND start_at > ? AND start_at <= ?`)
    .all(source.pinnacle, range[0], _iso(nowMs + MAX_LEAD_MS + KICKOFF_TOLERANCE_MS));
  const known = db.prepare('SELECT 1 FROM market_tips_shadow WHERE sport = ? AND match_id_ref = ? LIMIT 1');
  const { logShadowTip } = require('./market-tips-shadow');
  const best = new Map(); // Pinnacle game -> the book that pays more
  const atSuperbt = superbtEvents(db, source.pinnacle, nowMs, nowMs + MAX_LEAD_MS);
  for (const [b, p, orient, loose] of [...pairAll(atAuge, pins), ...pairAll(atSuperbt, pins)]) {
    if (known.get(source.key, `${source.idPrefix}${p.matchup_id}`)) continue;
    const found = tipForPair(db, source, b, p, orient, nowMs);
    if (found && !(best.get(p.matchup_id)?.found.tip.ev >= found.tip.ev)) {
      best.set(p.matchup_id, { found, loose, pair: [b, p, orient] });
    }
  }
  let logged = 0;
  for (const { found: candidate, loose, pair } of best.values()) {
    const fresh = await read(pair[1].matchup_id);
    const found = fresh && tipForPair(db, source, ...pair, nowMs, fresh);
    if (!found) {
      const { odd, ev } = candidate.tip;
      recordRejection(db, source.key, `${pair[1].home} vs ${pair[1].away}`,
        fresh ? 'svs_ev_gone_on_fresh_pinnacle' : 'svs_no_fresh_pinnacle',
        { odd, ev, pinAgeMin: fresh ? +((nowMs - fresh.pricedAtMs) / 60e3).toFixed(1) : null });
      continue;
    }
    if (logShadowTip(db, { sport: source.key, match: found.match, bestOf: null, tip: found.tip, isLive: false,
      modelVersion: MODEL_VERSION, meta: { ...found.meta, loose_pair: loose } })) logged++;
  }
  if (logged) log('INFO', 'SVS-LINES', `${logged} ${source.key} shadow tip(s) above Pinnacle's fair price`);
  return logged;
}

module.exports = { emitShadowTips, pairAll, tipForPair, currentOdd, SOURCES, MODEL_VERSION,
  RULE, ruleVerdict };
