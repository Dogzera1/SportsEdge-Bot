'use strict';
// Unit tests for lib/soft-vs-sharp (money-affecting: picks the soft book/price of a tip).
// Runner convention: module.exports = function(t) { t.test(name, fn); t.assert(cond,msg) }

const { pickSoftVsSharp, refusalReason, timingBlock, sharpMove } = require('../lib/soft-vs-sharp');

const NOW = Date.parse('2026-05-30T12:00:00Z');
const iso = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const ENV = { SOFT_VS_SHARP_ENABLED: 'true', SOFT_VS_SHARP_BOOKS: 'auge', SOFT_VS_SHARP_MIN_EV: '3', SOFT_VS_SHARP_MAX_AGE_MIN: '15' };
// Symmetric 2-way Pinnacle 1.95/1.95 → fair 0.5 for either side.
const PIN = [1.95, 1.95];
const run = (books, over = {}) => pickSoftVsSharp({ sport: 'tennis', pinOdds: PIN, sideIdx: 0, pinFetchedAt: NOW - 60000, books, env: ENV, nowMs: NOW, ...over });

module.exports = function (t) {
  t.test('sharp anchor without timestamp → sharp_no_timestamp', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { pinFetchedAt: undefined });
    t.assert(!r.ok && r.reason === 'sharp_no_timestamp', JSON.stringify(r));
  });
  t.test('old sharp anchor vs fresh soft price → sharp_stale (phantom EV)', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { pinFetchedAt: iso(40) });
    t.assert(!r.ok && r.reason === 'sharp_stale' && r.sharpAgeMin === 40, JSON.stringify(r));
  });
  t.test('sharp anchor within MAX_AGE_MIN (naive ISO = UTC) is accepted', () => {
    const naive = new Date(NOW - 5 * 60000).toISOString().slice(0, 19).replace('T', ' ');
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { pinFetchedAt: naive });
    t.assert(r.ok && r.sharpAgeMin === 5, JSON.stringify(r));
  });
  t.test('disabled without SOFT_VS_SHARP_ENABLED', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { env: { SOFT_VS_SHARP_BOOKS: 'auge' } });
    t.assert(!r.ok && r.reason === 'disabled', JSON.stringify(r));
  });
  t.test('no whitelist configured → no_books_configured', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { env: { SOFT_VS_SHARP_ENABLED: 'true' } });
    t.assert(!r.ok && r.reason === 'no_books_configured', JSON.stringify(r));
  });
  t.test('football needs all 3 sharp legs', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { legs: 3 });
    t.assert(!r.ok && r.reason === 'incomplete_sharp_market', JSON.stringify(r));
  });
  t.test('non-whitelisted book is never picked even with higher EV', () => {
    const r = run([{ bookmaker: 'Betano', odd: 2.6, _capturedAt: iso(1) }, { bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }]);
    t.assert(r.ok && r.book === 'auge' && r.odd === 2.2, JSON.stringify(r));
  });
  t.test('modest EV (+5%) emits — no ratio pre-filter', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.10, _capturedAt: iso(1) }]);
    t.assert(r.ok && Math.abs(r.evPct - 5) < 1e-6 && Math.abs(r.fairP - 0.5) < 1e-9, JSON.stringify(r));
  });
  t.test('EV below min → no_eligible_book', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.04, _capturedAt: iso(1) }]);
    t.assert(!r.ok && r.reason === 'no_eligible_book' && r.rejected.ev_below_min === 1, JSON.stringify(r));
  });
  t.test('per-sport MIN_EV override wins over global', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.10, _capturedAt: iso(1) }], { env: { ...ENV, SOFT_VS_SHARP_MIN_EV_TENNIS: '8' } });
    t.assert(!r.ok && r.minEv === 8, JSON.stringify(r));
  });
  t.test('missing capture time is rejected (no fail-open)', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2 }]);
    t.assert(!r.ok && r.rejected.no_capture_time === 1, JSON.stringify(r));
  });
  t.test('stale top book does not hide a fresh eligible book', () => {
    const r = run([{ bookmaker: 'auge-old', odd: 2.6, _capturedAt: iso(60) }, { bookmaker: 'auge', odd: 2.2, _capturedAt: iso(2) }]);
    t.assert(r.ok && r.book === 'auge' && r.rejected.stale === 1, JSON.stringify(r));
  });
  t.test('naive timestamp is UTC (not local time)', () => {
    const naive = new Date(NOW - 30 * 60000).toISOString().slice(0, 19).replace('T', ' ');
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: naive }]);
    t.assert(!r.ok && r.rejected.stale === 1, JSON.stringify(r));
  });
  t.test('capture far in the future → clock_skew', () => {
    const r = run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(-30) }]);
    t.assert(!r.ok && r.rejected.clock_skew === 1, JSON.stringify(r));
  });
  t.test('odd outside 1.20-5.00 rejected', () => {
    const r = run([{ bookmaker: 'auge', odd: 5.5, _capturedAt: iso(1) }]);
    t.assert(!r.ok && r.rejected.odd_out_of_range === 1, JSON.stringify(r));
  });
  t.test('3-way football fair uses devig of all legs', () => {
    const r = pickSoftVsSharp({ sport: 'football', pinOdds: [2.9, 3.05, 2.56], sideIdx: 1, legs: 3, pinFetchedAt: NOW - 60000,
      books: [{ bookmaker: 'auge', odd: 3.6, _capturedAt: NOW - 60000 }], env: ENV, nowMs: NOW });
    t.assert(r.ok && r.fairP > 0.29 && r.fairP < 0.33, JSON.stringify(r));
  });
  t.test('timing: >24h to kickoff → too_early; football 40-90min → lineup_window; tennis 60min ok', () => {
    const H = 3600e3;
    t.assert(timingBlock('cs', 25 * H) === 'too_early', 'too_early');
    t.assert(timingBlock('cs', 4 * 60e3) === 'too_close_to_start' && timingBlock('cs', 6 * 60e3) === null, 'too close');
    t.assert(timingBlock('football', 60 * 60e3) === 'lineup_window', 'lineup');
    t.assert(timingBlock('football', 120 * 60e3) === null && timingBlock('football', 30 * 60e3) === null, 'football outside window');
    t.assert(timingBlock('tennis', 60 * 60e3) === null, 'tennis');
  });
  t.test('sharp move: pick lengthening >1pp → sharp_moving_away; shortening ok; no history rejected', () => {
    const away = sharpMove({ before: [1.9, 2.0], now: [2.05, 1.85], sideIdx: 0 });
    t.assert(!away.ok && away.reason === 'sharp_moving_away' && away.movePp < -1, JSON.stringify(away));
    const toward = sharpMove({ before: [2.05, 1.85], now: [1.9, 2.0], sideIdx: 0 });
    t.assert(toward.ok && toward.movePp > 0, JSON.stringify(toward));
    t.assert(sharpMove({ before: null, now: [1.9, 2.0], sideIdx: 0 }).reason === 'sharp_no_history', 'no history');
  });
  // Price gap cap: PIN 1.95 → auge 2.5 is a 28% gap (EV +25% vs fair 0.5).
  t.test('gap above 20% below tier 1 → gap_too_wide; tier 1 uncapped', () => {
    const books = [{ bookmaker: 'auge', odd: 2.5, _capturedAt: iso(1) }];
    const t2 = run(books, { tier: 'tier2' });
    t.assert(!t2.ok && t2.rejected.gap_too_wide === 1, JSON.stringify(t2));
    t.assert(run(books, { tier: 'tier1' }).ok, 'tier1 uncapped');
  });
  t.test('refusalReason: wide gap, old price and bad anchor are recorded; a plain low price is not', () => {
    const at = (odd, min) => run([{ bookmaker: 'auge', odd, _capturedAt: iso(min) }], { tier: 'tier2' });
    t.assert(refusalReason(at(2.5, 1)) === 'gap_too_wide', 'gap');
    t.assert(refusalReason(at(2.2, 60)) === 'soft_stale', 'stale');
    t.assert(refusalReason(at(1.9, 1)) === null && refusalReason(run([])) === null, 'normal cases');
    t.assert(refusalReason({ ok: false, reason: 'sharp_stale' }) === 'sharp_stale', 'anchor');
    t.assert(refusalReason(at(2.2, 1)) === null, 'accepted');
  });
  t.test('sharpMaxAgeMin widens the anchor age only: soft price keeps the 15 min limit', () => {
    const at = (softMin, extra) => run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(softMin) }],
      { tier: 'tier2', ...extra });
    t.assert(at(1, { pinFetchedAt: iso(18) }).reason === 'sharp_stale', 'decision: 15 min');
    t.assert(at(1, { pinFetchedAt: iso(18), sharpMaxAgeMin: 20 }).ok, 'screen: 20 min');
    t.assert(at(1, { pinFetchedAt: iso(21), sharpMaxAgeMin: 20 }).reason === 'sharp_stale', 'screen still has a limit');
    t.assert(!at(18, { sharpMaxAgeMin: 20 }).ok, 'old soft price');
  });
  t.test('gap within the cap still emits', () => {
    t.assert(run([{ bookmaker: 'auge', odd: 2.2, _capturedAt: iso(1) }], { tier: 'tier3' }).ok, '12.8% gap');
  });
  t.test('gap cap env: sport+tier override beats the generic one', () => {
    const books = [{ bookmaker: 'auge', odd: 2.5, _capturedAt: iso(1) }];
    const env = { ...ENV, SOFT_VS_SHARP_MAX_GAP_PCT: '10', SOFT_VS_SHARP_MAX_GAP_PCT_TENNIS_TIER2: '30' };
    t.assert(run(books, { tier: 'tier2', env }).ok, 'tennis tier2 = 30%');
    t.assert(!run(books, { tier: 'tier1', env }).ok, 'generic 10% applies to tier1 when set');
  });
};
