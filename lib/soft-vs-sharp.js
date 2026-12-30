'use strict';

/**
 * soft-vs-sharp.js — picks the best +EV SOFT-book price against the de-vigged
 * SHARP (Pinnacle) line, for a single side of a market.
 *
 * Research basis (leak diagnosis 2026-05-29): the model-vs-sharp strategy is
 * adverse-selected; the durable +EV is betting SOFT books that lag the sharp
 * line. Rewrite 2026-12-08 (audit): EV is computed per book directly vs the
 * devigged fair prob — the old path piggybacked on detectSuperOdd (ratio ≥1.13
 * pre-filter ⇒ only EV ≳10% outliers reached the gate, MIN_EV was a no-op), took
 * any non-Pinnacle book (no whitelist ⇒ unbettable prices) and checked freshness
 * only AFTER choosing the top book (a stale outlier hid a fresh +EV book).
 *
 * Pure/synchronous → unit-testable. Default OFF (SOFT_VS_SHARP_ENABLED unset).
 *
 * Env (per-sport override first: <NAME>_<SPORT>, e.g. SOFT_VS_SHARP_MIN_EV_TENNIS):
 *   SOFT_VS_SHARP_ENABLED      opt-in master switch
 *   SOFT_VS_SHARP_BOOKS        REQUIRED comma list of book substrings the user can bet (e.g. "auge")
 *   SOFT_VS_SHARP_MIN_EV       min EV% vs devigged sharp (default 3)
 *   SOFT_VS_SHARP_MAX_GAP_PCT  max soft-over-Pinnacle price gap % (odd / pinOdd − 1) below tier 1 (default 20;
 *                              tier 1 uncapped). Lookup <NAME>_<SPORT>_<TIER> > <NAME>_<TIER> > <NAME>_<SPORT> > <NAME>.
 *   SOFT_VS_SHARP_MAX_AGE_MIN  max age (minutes) of the soft price AND of the sharp anchor (default 15)
 *
 * The sharp anchor must carry its fetch time (pinFetchedAt): an old Pinnacle line
 * vs a fresh soft price is a phantom EV (the sharp already moved). Missing →
 * sharp_no_timestamp; older than MAX_AGE_MIN → sharp_stale.
 */

const { devigEnsemble } = require('./devig');

// Anchor age for the first screen only: Pinnacle's CDN copy reaches 15 min and our cache adds up to 3 more. The
// decision re-reads Pinnacle and keeps SOFT_VS_SHARP_MAX_AGE_MIN.
const SCREEN_SHARP_AGE_MIN = 20;

const MIN_ODD = 1.20;
const MAX_ODD = 5.00;
// Capture clock slightly ahead of ours (NTP drift) is fine; far-future means a TZ bug.
const MAX_FUTURE_SKEW_MIN = 2;

function _isOn(v) { return /^(1|true|yes)$/i.test(String(v || '')); }

function _sportParam(env, name, sport, dflt) {
  const raw = env[`${name}_${String(sport || '').toUpperCase()}`] ?? env[name];
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : dflt;
}

// A soft price far above Pinnacle in a thin (non-tier-1) market is more often a stale or palpable-error line
// the book voids or limits than a bettable edge. Tier 1 stays uncapped unless configured.
const DEFAULT_MAX_GAP_PCT = 20;
function _maxGapPct(env, sport, tier) {
  const S = String(sport || '').toUpperCase();
  const T = String(tier || '').toUpperCase();
  const name = 'SOFT_VS_SHARP_MAX_GAP_PCT';
  const keys = [...(T ? [`${name}_${S}_${T}`, `${name}_${T}`] : []), `${name}_${S}`, name];
  const n = parseFloat(env[keys.find((k) => env[k] != null && env[k] !== '')]);
  if (Number.isFinite(n)) return n;
  return T === 'TIER1' ? Infinity : DEFAULT_MAX_GAP_PCT;
}

// Naive timestamps (no offset) are UTC — Date.parse would read them as local time
// (BRT → price looks 3h fresher than it is).
function _parseCapturedMs(v) {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v;
  const s = String(v).trim().replace(' ', 'T');
  const hasTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
  return Date.parse(hasTz ? s : `${s}Z`);
}

/**
 * @param {object}   args
 * @param {string}   args.sport
 * @param {number[]} args.pinOdds   all legs of the sharp market (2-way or 3-way, same order as sideIdx)
 * @param {number}   args.sideIdx   index of the picked side in pinOdds
 * @param {number}   [args.legs]    expected leg count (3 for football 1X2); incomplete sharp market → reject
 * @param {any}      args.pinFetchedAt  fetch time of the sharp odds (ms or ISO; naive = UTC)
 * @param {number}   [args.sharpMaxAgeMin]  wider age limit for the sharp anchor alone (never narrows the env one)
 * @param {Array<{bookmaker:string, odd:number, _capturedAt:any}>} args.books  soft candidates for this side
 * @returns {{ok:boolean, reason:string, book?:string, odd?:number, fairP?:number, evPct?:number,
 *            ageMin?:number, capturedAt?:any, minEv?:number, maxAgeMin?:number, rejected?:object}}
 */
function pickSoftVsSharp({ sport, tier, pinOdds, sideIdx, legs = 2, pinFetchedAt, books, sharpMaxAgeMin = 0,
  env = process.env, nowMs = Date.now() } = {}) {
  if (!_isOn(env.SOFT_VS_SHARP_ENABLED)) return { ok: false, reason: 'disabled' };
  const whitelist = String(env.SOFT_VS_SHARP_BOOKS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!whitelist.length) return { ok: false, reason: 'no_books_configured' };

  const pins = Array.isArray(pinOdds) ? pinOdds.map(Number) : [];
  if (pins.length !== legs || pins.some(o => !Number.isFinite(o) || o <= 1)) return { ok: false, reason: 'incomplete_sharp_market' };
  const maxAgeMin = _sportParam(env, 'SOFT_VS_SHARP_MAX_AGE_MIN', sport, 15);
  const sharpMs = _parseCapturedMs(pinFetchedAt);
  if (!Number.isFinite(sharpMs)) return { ok: false, reason: 'sharp_no_timestamp' };
  const sharpAgeMin = (nowMs - sharpMs) / 60000;
  if (sharpAgeMin < -MAX_FUTURE_SKEW_MIN || sharpAgeMin > Math.max(maxAgeMin, sharpMaxAgeMin)) {
    return { ok: false, reason: 'sharp_stale', sharpAgeMin: +sharpAgeMin.toFixed(1), maxAgeMin };
  }
  const dv = devigEnsemble(pins);
  const fairP = dv?.probs?.[sideIdx];
  if (!Number.isFinite(fairP) || fairP <= 0 || fairP >= 1) return { ok: false, reason: 'bad_fair_prob' };

  const minEv = _sportParam(env, 'SOFT_VS_SHARP_MIN_EV', sport, 3);
  const maxGapPct = _maxGapPct(env, sport, tier);
  const rejected = { not_whitelisted: 0, odd_out_of_range: 0, no_capture_time: 0, stale: 0, clock_skew: 0, ev_below_min: 0,
    gap_too_wide: 0 };
  let best = null;
  for (const b of (Array.isArray(books) ? books : [])) {
    const name = String(b?.bookmaker || '');
    const lname = name.toLowerCase();
    if (!name || /pinnacle/.test(lname) || !whitelist.some(w => lname.includes(w))) { rejected.not_whitelisted++; continue; }
    const odd = Number(b.odd);
    if (!Number.isFinite(odd) || odd < MIN_ODD || odd > MAX_ODD) { rejected.odd_out_of_range++; continue; }
    const capMs = _parseCapturedMs(b._capturedAt);
    if (!Number.isFinite(capMs)) { rejected.no_capture_time++; continue; }
    const ageMin = (nowMs - capMs) / 60000;
    if (ageMin < -MAX_FUTURE_SKEW_MIN) { rejected.clock_skew++; continue; }
    if (ageMin > maxAgeMin) { rejected.stale++; continue; }
    const evPct = (odd * fairP - 1) * 100;
    if (evPct < minEv) { rejected.ev_below_min++; continue; }
    if ((odd / pins[sideIdx] - 1) * 100 > maxGapPct) { rejected.gap_too_wide++; continue; }
    if (!best || evPct > best.evPct) best = { book: name, odd, evPct, ageMin, capturedAt: b._capturedAt };
  }
  if (!best) return { ok: false, reason: 'no_eligible_book', fairP, minEv, maxAgeMin, rejected };
  return {
    ok: true, reason: 'emit', fairP, minEv, maxAgeMin, rejected, sharpAgeMin: +sharpAgeMin.toFixed(1),
    book: best.book, odd: best.odd, evPct: best.evPct,
    ageMin: +best.ageMin.toFixed(1), capturedAt: best.capturedAt,
  };
}

/** Reason to record for a refused verdict; null for the normal case (no soft price, or one below the EV floor). */
function refusalReason({ ok, reason, rejected }) {
  if (ok || reason === 'disabled' || reason === 'no_books_configured') return null;
  if (reason !== 'no_eligible_book') return reason;
  if (rejected.gap_too_wide) return 'gap_too_wide';
  return rejected.stale || rejected.no_capture_time || rejected.clock_skew ? 'soft_stale' : null;
}

// Adverse-selection guards (2026-12-16, user-approved). Football svs lost 9 of 11 and on all 10 settled
// home/away picks Pinnacle lengthened the pick by close (6 sent 55-75 min pre-kickoff): the soft price was
// ahead of the sharp move, not lagging it.
const MAX_LEAD_MS = 24 * 3600e3;       // early lines are thin; Pinnacle limits are low
const MIN_LEAD_MS = 5 * 60e3;          // later than this the user cannot place it (2026-12-30: one came 5 s before)
const FOOTBALL_LINEUP_WINDOW_MS = [40 * 60e3, 90 * 60e3];
const MOVE_LOOKBACK_MS = 30 * 60e3;
const MAX_MOVE_AWAY_PP = 1.0;          // pick's de-vigged Pinnacle prob may not have dropped more than this

/** Reason to skip by time to kickoff, or null. */
function timingBlock(sport, msToStart) {
  if (!Number.isFinite(msToStart)) return 'no_kickoff';
  if (msToStart > MAX_LEAD_MS) return 'too_early';
  if (msToStart < MIN_LEAD_MS) return 'too_close_to_start';
  if (sport === 'football' && msToStart >= FOOTBALL_LINEUP_WINDOW_MS[0] && msToStart <= FOOTBALL_LINEUP_WINDOW_MS[1]) {
    return 'lineup_window';
  }
  return null;
}

/** Whether a pre-match tip comes too late to be placed. An unknown start does not refuse it. */
function startsTooSoon(startAt, nowMs = Date.now()) {
  return _parseCapturedMs(startAt) - nowMs < MIN_LEAD_MS;
}

function _proportionalFair(odds) {
  const inv = odds.map((o) => 1 / o);
  const s = inv.reduce((a, b) => a + b, 0);
  return inv.map((x) => x / s);
}

/**
 * Pinnacle movement on the picked side over the lookback: change (pp) of its de-vigged prob.
 * Negative = Pinnacle moving away from the pick. `before` null (matchup not tracked that long) → not ok.
 */
function sharpMove({ before, now, sideIdx }) {
  const valid = (a) => Array.isArray(a) && a.length === now.length && a.every((o) => Number.isFinite(o) && o > 1);
  if (!valid(now)) return { ok: false, reason: 'sharp_now_invalid' };
  if (!valid(before)) return { ok: false, reason: 'sharp_no_history' };
  const movePp = +((_proportionalFair(now)[sideIdx] - _proportionalFair(before)[sideIdx]) * 100).toFixed(2);
  if (movePp < -MAX_MOVE_AWAY_PP) return { ok: false, reason: 'sharp_moving_away', movePp };
  return { ok: true, reason: 'sharp_flat_or_toward', movePp };
}

module.exports = { pickSoftVsSharp, refusalReason, timingBlock, startsTooSoon, sharpMove, MIN_LEAD_MS, MOVE_LOOKBACK_MS,
  MAX_MOVE_AWAY_PP,
  SCREEN_SHARP_AGE_MIN };
