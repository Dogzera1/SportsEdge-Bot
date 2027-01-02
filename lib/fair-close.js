'use strict';

/**
 * fair-close.js — de-vigged Pinnacle closing probability of a pick, read from the pinnacle_odds change log
 * (lib/pinnacle-snapshot-store, every 15 min, all legs of moneyline/spread/total, every period).
 *
 * CLV fair = odd taken × p_fair_close − 1: the EV of the bet measured against the sharp closing line with
 * the margin removed. tips.clv_pct compares against the same side's closing odd *with* the margin, so it
 * reads ~2-4pp low and cannot tell a +EV bet from a breakeven one.
 *
 * Coverage limits (by data, not by choice): pinnacle_odds starts 2026-12-13; soccer is stored with main
 * lines only (alternate handicap/total lines get no close); markets Pinnacle does not list (kills, map
 * rounds on most matches) return null with a reason.
 */

const { devigEnsemble } = require('./devig');
const { openQuotes, impliedProb } = require('./implied-close');
const { norm } = require('./utils');
const { DERIVATIVE } = require('./pinnacle-snapshot-store');

// First NULL "line taken down" row in pinnacle_odds. A close from before it may be a line Pinnacle had already
// withdrawn: the log only shows its last price.
const WITHDRAWALS_LOGGED_SINCE_MS = Date.parse('2026-12-21T15:29:24Z');
const START_MATCH_WINDOW_MS = 3 * 3600e3; // feed vs Pinnacle start times differ by minutes, rarely hours
const PIN_SPORT = { lol: 'esports', cs: 'esports', cs2: 'esports', dota2: 'esports', valorant: 'esports',
  football_women: 'football', football_svs: 'football', hockey_svs: 'hockey', hockey_reg_svs: 'hockey',
  handball_svs: 'handball', volleyball_svs: 'volleyball', basket_svs: 'basket' };
const TWO_WAY_ML = new Set(['hockey_svs', 'volleyball_svs', 'basket_svs']);
// Pinnacle marks women only in the league, and a club's men and women can meet the same rival on the same day.
const WOMEN_LEAGUE_RE = /women|feminin/i;

// ESPN writes "LA Clippers", Pinnacle "Los Angeles Clippers". Upper case only: "La Coruna" is not Los Angeles.
const _teamKey = (s) => norm(String(s || '').replace(/^LA\s+/, 'Los Angeles '));

function _sameTeam(a, b) {
  const x = _teamKey(a), y = _teamKey(b);
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)));
}

function _parseMs(v) {
  if (v == null || v === '') return NaN;
  const s = String(v).trim().replace(' ', 'T');
  return Date.parse(/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`);
}

/**
 * Pinnacle matchup for a match, and whether team1 is Pinnacle's away side.
 * The id is taken from feed ids like pin_fb_N / pin_cs_N / tennis_pin_N; otherwise matched by
 * teams and start time in pinnacle_events.
 */
function resolveMatchup(db, { matchId, sport, team1, team2, startAt }) {
  const m = String(matchId || '').match(/(?:^|_)pin_(?:[a-z]+_)?(\d+)/);
  const byId = m ? db.prepare('SELECT matchup_id, home, away, start_at FROM pinnacle_events WHERE matchup_id = ?')
    .get(Number(m[1])) : null;
  let ev = byId;
  if (!ev) {
    const startMs = _parseMs(startAt);
    if (!Number.isFinite(startMs)) return null;
    const lo = new Date(startMs - START_MATCH_WINDOW_MS).toISOString();
    const hi = new Date(startMs + START_MATCH_WINDOW_MS).toISOString();
    const rows = db.prepare('SELECT matchup_id, league, home, away, start_at FROM pinnacle_events WHERE sport = ? AND start_at BETWEEN ? AND ?')
      .all(PIN_SPORT[sport] || sport, lo, hi)
      // "Arsenal (Corners)" contains "Arsenal": by name it would lend the corners' prices to the match.
      .filter((r) => !DERIVATIVE.test(r.home) && (sport !== 'football_women' || WOMEN_LEAGUE_RE.test(r.league)));
    ev = rows.find((r) => (_sameTeam(r.home, team1) && _sameTeam(r.away, team2))
      || (_sameTeam(r.home, team2) && _sameTeam(r.away, team1)));
    if (!ev) return null;
  }
  const swapped = !_sameTeam(ev.home, team1) && _sameTeam(ev.away, team1);
  return { matchupId: ev.matchup_id, swapped, startAt: ev.start_at };
}

/**
 * Pinnacle legs for a pick. kind: 'moneyline' | 'spread' | 'total'; side: 'team1'|'team2'|'draw'|'over'|'under';
 * line: total line, or the handicap from team1's perspective (team2's leg is −line).
 * Returns { type, legs: [{side, line}], pickIdx } in Pinnacle designations, or null.
 */
function pinnacleLegs({ kind, side, line, threeWay, swapped }) {
  const t1 = swapped ? 'away' : 'home';
  const t2 = swapped ? 'home' : 'away';
  if (kind === 'moneyline') {
    const legs = threeWay ? [{ side: 'home' }, { side: 'draw' }, { side: 'away' }] : [{ side: 'home' }, { side: 'away' }];
    const want = side === 'draw' ? 'draw' : side === 'team1' ? t1 : side === 'team2' ? t2 : null;
    const pickIdx = legs.findIndex((l) => l.side === want);
    return pickIdx >= 0 ? { type: 'moneyline', legs: legs.map((l) => ({ ...l, line: null })), pickIdx } : null;
  }
  if (!Number.isFinite(line)) return null;
  if (kind === 'spread') {
    if (side !== 'team1' && side !== 'team2') return null;
    const legs = [{ side: t1, line }, { side: t2, line: -line }];
    return { type: 'spread', legs, pickIdx: side === 'team1' ? 0 : 1 };
  }
  if (kind === 'total') {
    if (side !== 'over' && side !== 'under') return null;
    return { type: 'total', legs: [{ side: 'over', line }, { side: 'under', line }], pickIdx: side === 'over' ? 0 : 1 };
  }
  return null;
}

/** Pinnacle's "(Games)" listing of a tennis match (stored since 2027-01-02): the match's own spread and total are sets. */
function _gamesMatchup(db, mu) {
  const startMs = _parseMs(mu.startAt);
  return db.prepare(`SELECT matchup_id FROM pinnacle_events WHERE start_at BETWEEN ? AND ? AND sport = 'tennis'
      AND parent_id = ?`).get(new Date(startMs - START_MATCH_WINDOW_MS).toISOString(),
    new Date(startMs + START_MATCH_WINDOW_MS).toISOString(), mu.matchupId)?.matchup_id;
}

/** Last odd of every leg at or before startIso; null unless all legs exist (a NULL odd = line taken down before the close). */
function closingOdds(db, matchupId, period, type, legs, startIso) {
  const q = db.prepare(`SELECT odd, captured_at FROM pinnacle_odds WHERE matchup_id = ? AND period = ? AND type = ?
    AND side = ? AND ((? IS NULL AND line IS NULL) OR line = ?) AND captured_at <= ? ORDER BY captured_at DESC LIMIT 1`);
  const rows = legs.map((l) => q.get(matchupId, period, type, l.side, l.line, l.line, startIso));
  if (rows.some((r) => !r || !(r.odd > 1))) return null;
  return { odds: rows.map((r) => r.odd), capturedAt: rows.map((r) => r.captured_at).sort()[0] };
}

/**
 * Fair closing probability of a pick.
 * @returns {{ ok:true, pFair, closeOdds, matchupId, capturedAt, withdrawalUnknown } | { ok:false, reason }}
 */
function fairClose(db, { matchId, sport, team1, team2, startAt, kind, period = 0, side, line = null, threeWay = false,
  isLive, market = null }) {
  // An in-play price has no pre-match close to be measured against.
  if (isLive) return { ok: false, reason: 'live' };
  const mu = resolveMatchup(db, { matchId, sport, team1, team2, startAt });
  if (!mu) return { ok: false, reason: Number.isFinite(_parseMs(startAt)) ? 'no_matchup' : 'no_start' };
  // Pinnacle's start when the tip has none (tips before mig 142 / feeds without a time).
  const startMs = _parseMs(startAt) || _parseMs(mu.startAt);
  if (!Number.isFinite(startMs)) return { ok: false, reason: 'no_start' };
  if (kind === 'player_prop') {
    const pick = { matchupId: mu.matchupId, market, side, line };
    const f = require('./nba-props').fairAt(db, pick, new Date(startMs).toISOString());
    return f ? { ok: true, pFair: f.pFair, closeOdds: [f.price.over, f.price.under], matchupId: mu.matchupId }
      : { ok: false, reason: 'no_close' };
  }
  const spec = pinnacleLegs({ kind, side, line, threeWay, swapped: mu.swapped });
  if (!spec) return { ok: false, reason: 'unsupported_market' };
  const matchupId = sport === 'tennis' && kind !== 'moneyline' ? _gamesMatchup(db, mu) : mu.matchupId;
  const close = matchupId && closingOdds(db, matchupId, period, spec.type, spec.legs, new Date(startMs).toISOString());
  if (!close) return { ok: false, reason: 'no_close' };
  const pFair = devigEnsemble(close.odds)?.probs?.[spec.pickIdx];
  if (!(pFair > 0 && pFair < 1)) return { ok: false, reason: 'devig_failed' };
  return { ok: true, pFair, closeOdds: close.odds, matchupId, capturedAt: close.capturedAt,
    withdrawalUnknown: startMs < WITHDRAWALS_LOGGED_SINCE_MS };
}

/**
 * Fair probability of a pick whose line Pinnacle had taken down before the start, estimated from the lines still up
 * (lib/implied-close); null when fairClose measures the pick or nothing is left to estimate from.
 */
function impliedClose(db, pick) {
  if (fairClose(db, pick).reason !== 'no_close' || (pick.kind !== 'spread' && pick.kind !== 'total')) return null;
  const mu = resolveMatchup(db, pick);
  const { legs, pickIdx, type } = pinnacleLegs({ ...pick, swapped: mu.swapped });
  const { side, line } = legs[pickIdx];
  const startIso = new Date(_parseMs(pick.startAt) || _parseMs(mu.startAt)).toISOString();
  return impliedProb(PIN_SPORT[pick.sport] || pick.sport, openQuotes(db, mu.matchupId, pick.period || 0, startIso),
    { type, side, line: side === 'away' ? 0 - line : line });
}

// A pick sent after the start is in play even when it was recorded as pre-match: the close predates it.
const _sentInPlay = (sentAt, startAt) => _parseMs(sentAt) >= _parseMs(startAt);

const DRAW_RE = /^(draw|empate|x)$/i;

/** fairClose args for a tips row (ML, 1X2 draw, MAPn_WINNER); null when the market has no Pinnacle analog. */
function pickFromTip(t) {
  const mt = String(t.market_type || 'ML').toUpperCase();
  const base = { matchId: t.match_id, sport: t.sport, team1: t.participant1, team2: t.participant2,
    startAt: t.match_start_at, kind: 'moneyline', threeWay: t.sport === 'football',
    isLive: !!t.is_live || _sentInPlay(t.sent_at, t.match_start_at) };
  let period = 0;
  const map = mt.match(/^MAP(\d+)_WINNER$/);
  if (map) period = Number(map[1]);
  else if (mt !== 'ML' && mt !== '1X2_D') return null;
  const pick = String(t.tip_participant || '');
  const side = mt === '1X2_D' || DRAW_RE.test(pick) ? 'draw'
    : _sameTeam(pick, t.participant1) ? 'team1' : _sameTeam(pick, t.participant2) ? 'team2' : null;
  return side ? { ...base, period, side } : null;
}

/** fairClose args for a market_tips_shadow row; null for markets Pinnacle does not list (kills). */
function pickFromMarketTip(r) {
  const market = String(r.market || '');
  const mapN = Number((market.match(/_map(\d+)$/) || [])[1]) || 0;
  let kind = null, period = 0;
  if (/^handicap(_rounds_map\d+)?$/.test(market)) { kind = 'spread'; period = mapN; }
  else if (/^totals?(_rounds_map\d+)?$/.test(market)) { kind = 'total'; period = mapN; }
  else if (market === '1h_totals') { kind = 'total'; period = 1; }
  else if (r.sport === 'nba_props') kind = 'player_prop';
  else if (r.sport === 'football_women' && (market === 'ML' || market === 'draw')) kind = 'moneyline';
  else if (TWO_WAY_ML.has(r.sport) && market === 'ML') kind = 'moneyline';
  if (r.sport === 'tennis') kind = { handicapGames: 'spread', totalGames: 'total' }[market] ?? null;
  if (r.sport === 'hockey_reg_svs') period = 6; // regulation time
  if (!kind) return null;
  const side = { home: 'team1', away: 'team2' }[r.side] || r.side;
  // Football and svs-lines rows store the home team's handicap on both sides; every other scanner stores the picked side's own.
  const ownSideLine = kind === 'spread' && side === 'team2' && !/^football|_svs$/.test(r.sport);
  const line = r.line == null ? null : ownSideLine ? -Number(r.line) : Number(r.line);
  return { matchId: r.match_id_ref, sport: r.sport, team1: r.team1, team2: r.team2, startAt: r.match_start_at,
    kind, market, period, side, line, threeWay: kind === 'moneyline' && !TWO_WAY_ML.has(r.sport),
    isLive: !!r.is_live || _sentInPlay(r.created_at, r.match_start_at) };
}

/** CLV vs the fair close, in %: odd × pFair − 1. */
function clvFairPct(oddTaken, pFair) {
  return (Number(oddTaken) * pFair - 1) * 100;
}

module.exports = { fairClose, impliedClose, clvFairPct, pickFromTip, pickFromMarketTip, resolveMatchup, pinnacleLegs, closingOdds,
  sameTeam: _sameTeam };
