'use strict';
// LoL live fair-odds core (lib/lol-live-fair): Pinnacle de-vig → fair / minimum odd, freshness,
// and the move tracker that decides when the admin gets an alert.
const assert = require('assert');
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

module.exports = function (t) {
  const L = require('../lib/lol-live-fair');

  t.test('quoteLegs: fair probs sum to 1 and minOdd = 1.03 / fairP by default', () => {
    const q = L.quoteLegs(1.80, 2.10, {});
    near(q.fairP1 + q.fairP2, 1, 'sum');
    near(q.minOdd1, 1.03 / q.fairP1, 'minOdd1');
  });

  t.test('quoteLegs: SOFT_VS_SHARP_MIN_EV_LOL overrides the margin', () => {
    const q = L.quoteLegs(1.80, 2.10, { SOFT_VS_SHARP_MIN_EV_LOL: '5' });
    near(q.minOdd1, 1.05 / q.fairP1, 'minOdd1');
  });

  t.test('quoteLegs: invalid odd → null', () => {
    assert.strictEqual(L.quoteLegs(1.0, 2.1, {}), null);
  });

  t.test('quoteLegs: minOdd outside [1.20, 5.00] → null for that side', () => {
    const q = L.quoteLegs(1.01, 30, {});
    assert.strictEqual(q.minOdd1, null);
    assert.strictEqual(q.minOdd2, null);
  });

  t.test('isFresh: within 2 × refresh, stale and far-future rejected', () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    assert.strictEqual(L.isFresh(now - 3 * 60000, now, 2), true);
    assert.strictEqual(L.isFresh(now - 5 * 60000, now, 2), false);
    assert.strictEqual(L.isFresh(now + 5 * 60000, now, 2), false);
  });

  t.test('tracker: first sighting is baseline, ≥5pp move alerts toward the side that gained', () => {
    const tr = L.createMoveTracker();
    assert.strictEqual(tr.observe('m|series', 'm', 0.50), null);
    assert.strictEqual(tr.observe('m|series', 'm', 0.54), null);
    const up = tr.observe('m|series', 'm', 0.56);
    assert.strictEqual(up.side, 1);
    near(up.deltaPp, 6, 'deltaPp');
    assert.strictEqual(tr.observe('k|series', 'k', 0.50), null);
    assert.strictEqual(tr.observe('k|series', 'k', 0.44).side, 2);
  });

  t.test('tracker: one alert per market, even when the line swings back', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.50);
    let alerts = 0;
    for (let i = 0; i < 10; i++) if (tr.observe('m|series', 'm', i % 2 ? 0.50 : 0.60)) alerts++;
    assert.strictEqual(alerts, 1);
  });

  t.test('tracker: each market of a match alerts on its own', () => {
    const tr = L.createMoveTracker();
    for (const key of ['m|series', 'm|map1', 'm|map2']) tr.observe(key, 'm', 0.50);
    for (const key of ['m|series', 'm|map1', 'm|map2']) assert.ok(tr.observe(key, 'm', 0.60));
  });

  t.test('tracker: a move toward a side with no bettable min odd does not spend the alert', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.50);
    for (let i = 0; i < 8; i++) assert.strictEqual(tr.observe('m|series', 'm', 0.70, () => false), null);
    assert.ok(tr.observe('m|series', 'm', 0.60));
  });

  t.test('tracker: retain() forgets matches gone past the grace window (baseline restarts)', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.50);
    tr.observe('k|series', 'k', 0.50);
    tr.retain(new Set(['m', 'k']), 0);
    tr.retain(new Set(['k']), 31 * 60000);
    assert.strictEqual(tr.observe('m|series', 'm', 0.70), null);
    assert.ok(tr.observe('k|series', 'k', 0.70));
  });

  t.test('tracker: a match missing briefly (feed error, suspended line) stays alerted', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.30);
    tr.retain(new Set(['m']), 0);
    assert.ok(tr.observe('m|series', 'm', 0.36));
    tr.retain(new Set(), 2 * 60000);
    tr.retain(new Set(['m']), 4 * 60000);
    assert.strictEqual(tr.observe('m|series', 'm', 0.60), null);
  });

  t.test('seriesAlertAllowed: only while the same map stays in play', () => {
    assert.strictEqual(L.seriesAlertAllowed(1, 1), true);
    assert.strictEqual(L.seriesAlertAllowed(1, 2), false);    // map 1 just decided
    assert.strictEqual(L.seriesAlertAllowed(1, null), false); // no map line open (map ending / break)
    assert.strictEqual(L.seriesAlertAllowed(undefined, 1), false); // first sight of this match
  });

  t.test('tracker.rebase: moves the baseline without alerting nor spending the alert', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.30);
    tr.rebase('m|series', 'm', 0.60);
    assert.strictEqual(tr.observe('m|series', 'm', 0.62), null);
    assert.ok(tr.observe('m|series', 'm', 0.68));
  });

  t.test('tracker.rebase: an alerted series stays closed after the map changes', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|series', 'm', 0.50);
    assert.ok(tr.observe('m|series', 'm', 0.60));
    tr.rebase('m|series', 'm', 0.70);
    assert.strictEqual(tr.observe('m|series', 'm', 0.40), null);
  });

  t.test('selectLiveEntries: stale live entries are skipped but still count as live', () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    const e = (id, isLive, ageMin) => ({ matchupId: id, isLive, fetchedAt: now - ageMin * 60000 });
    const r = L.selectLiveEntries([e('1', true, 1), e('2', true, 30), e('3', false, 0)], now, 2);
    assert.deepStrictEqual(r.fresh.map(x => x.matchupId), ['1']);
    assert.deepStrictEqual([...r.liveMatchupIds].sort(), ['1', '2']);
  });

  t.test('lolEntriesFromOddsCache: only Pinnacle entries, normalized', () => {
    const cache = {
      a: { source: 'pinnacle', isLive: true, fixtureId: 'pin_1', _fetchedAt: 5, t1: '1.8', t2: '2.1',
        t1Name: 'T1', t2Name: 'Gen.G', league: 'LCK' },
      d: { source: 'oddspapi', isLive: true, fixtureId: 'x_4', _fetchedAt: 5 },
    };
    assert.deepStrictEqual(L.lolEntriesFromOddsCache(cache), [{ matchupId: '1', team1: 'T1', team2: 'Gen.G',
      league: 'LCK', odds1: '1.8', odds2: '2.1', fetchedAt: 5, isLive: true }]);
  });

  t.test('csEntriesFromPinnacle: pin_cs_ ids, live status, odds fetch time', () => {
    const list = [{ id: 'pin_cs_9', team1: 'NAVI', team2: 'FaZe', league: 'IEM', status: 'live',
      odds: { t1: '1.7', t2: '2.2', _fetchedAt: 7 } }];
    assert.deepStrictEqual(L.csEntriesFromPinnacle(list), [{ matchupId: '9', team1: 'NAVI', team2: 'FaZe',
      league: 'IEM', odds1: '1.7', odds2: '2.2', fetchedAt: 7, isLive: true }]);
  });

  t.test('quoteLegs: CS margin from SOFT_VS_SHARP_MIN_EV_CS, not the LoL one', () => {
    const q = L.quoteLegs(1.80, 2.10, { SOFT_VS_SHARP_MIN_EV_CS: '6', SOFT_VS_SHARP_MIN_EV_LOL: '1' }, 'cs');
    near(q.minOdd1, 1.06 / q.fairP1, 'minOdd1');
  });

  t.test('buildAlertRecord: CS map alert → cs_ps_ id, cs-live-fair label', () => {
    const r = L.buildAlertRecord({ sport: 'cs', psId: '77', market: 'map', period: 2, side: 1, team1: 'NAVI',
      team2: 'FaZe', league: 'IEM', minOdd: 1.85, fairP: 0.556, seq: 3 });
    assert.strictEqual(r.matchId, 'cs_ps_77_MAP2::livefair::3');
    assert.strictEqual(r.modelLabel, 'cs-live-fair');
  });

  t.test('pickCurrentMapPeriod: lowest open period', () => {
    assert.strictEqual(require('../lib/pinnacle').pickCurrentMapPeriod([{ period: 1, status: 'closed' }, { period: 2, status: 'open' },
      { period: 3, status: 'open' }]), 2);
  });

  t.test('pickCurrentMapPeriod: nothing open (between maps, fetch failures) → null', () => {
    assert.strictEqual(require('../lib/pinnacle').pickCurrentMapPeriod([null, { period: 1, status: 'closed' }, null]), null);
  });

  const base = { psId: '77', side: 1, team1: 'T1', team2: 'Gen.G', league: 'LCK', minOdd: 1.854, fairP: 0.556 };

  t.test('buildAlertRecord: no PandaScore id → not recorded', () => {
    assert.strictEqual(L.buildAlertRecord({ ...base, psId: null, market: 'series', period: null, seq: 1 }), null);
  });

  t.test('buildAlertRecord: map alert → MAP<N>_WINNER shadow row with seq suffix', () => {
    const r = L.buildAlertRecord({ ...base, market: 'map', period: 2, seq: 3 });
    assert.strictEqual(r.matchId, 'ps_77_MAP2::livefair::3');
    assert.strictEqual(r.market_type, 'MAP2_WINNER');
    assert.strictEqual(r.isShadow, 1);
    assert.strictEqual(r.tipParticipant, 'T1');
    assert.strictEqual(r.odds, '1.85');
  });

  t.test('buildAlertRecord: ev = EV% of taking the minimum odd at the fair prob (/record-tip requires it)', () => {
    const r = L.buildAlertRecord({ ...base, market: 'series', period: null, seq: 1 });
    assert.strictEqual(r.ev, ((1.854 * 0.556 - 1) * 100).toFixed(1));
  });

  t.test('buildAlertRecord: series alert → ML shadow row', () => {
    const r = L.buildAlertRecord({ ...base, side: 2, market: 'series', period: null, seq: 1 });
    assert.strictEqual(r.matchId, 'ps_77::livefair::1');
    assert.strictEqual(r.market_type, 'ML');
    assert.strictEqual(r.tipParticipant, 'Gen.G');
    assert.strictEqual(r.modelLabel, 'lol-live-fair');
  });

  t.test('servableQuotes: age computed at serve time, stale quotes dropped', () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    const q = (min) => ({ team1: 'A', team2: 'B', league: 'L', market: 'series', period: null, fairOdd1: 2,
      fairOdd2: 2, minOdd1: 2.06, minOdd2: 2.06, fairP1: 0.5, pinFetchedAt: now - min * 60000 });
    const out = L.servableQuotes([q(1), q(10)], now, 2);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].pinAgeSec, 60);
    assert.strictEqual('fairP1' in out[0], false);
  });

  t.test('tracker: a jump above 25pp rebases without alerting (the map already swung)', () => {
    const tr = L.createMoveTracker();
    tr.observe('m|map1', 'm', 0.40);
    assert.strictEqual(tr.observe('m|map1', 'm', 0.70), null);
    assert.strictEqual(tr.observe('m|map1', 'm', 0.76).side, 1, 'later normal move still alerts');
  });

  t.test('isDeciderSeries: series alert is redundant when the map in play decides it', () => {
    assert.strictEqual(L.isDeciderSeries(3, 0.56, 0.555), true);
    assert.strictEqual(L.isDeciderSeries(2, 0.56, 0.555), false, 'map 2 never decides a Bo3/Bo5 alone');
    assert.strictEqual(L.isDeciderSeries(3, 0.80, 0.55), false, 'Bo5 at 2-0: series differs from the map');
  });

  t.test('alertMatchIdPrefix: shared by every alert on one market, seq excluded', () => {
    const r = L.buildAlertRecord({ sport: 'cs', psId: 77, market: 'map', period: 3, side: 1, team1: 'A', team2: 'B',
      league: 'X', minOdd: 1.8, fairP: 0.57, seq: 123 });
    const pre = L.alertMatchIdPrefix({ sport: 'cs', psId: 77, market: 'map', period: 3 });
    assert.strictEqual(r.matchId.startsWith(pre), true);
    assert.strictEqual(pre, 'cs_ps_77_MAP3::livefair::');
  });

  t.test('pickCycleAlerts: series and map on the same team in one cycle → only the map is recorded', () => {
    const c = (matchupId, market, side) => ({ q: { matchupId, market }, move: { side } });
    const out = L.pickCycleAlerts([c('m', 'series', 1), c('m', 'map', 1), c('k', 'series', 1), c('k', 'map', 2)]);
    assert.deepStrictEqual(out.map(x => `${x.q.matchupId}:${x.q.market}`), ['m:map', 'k:series', 'k:map']);
  });

  t.test('alertContext: move, map in play, score and pre-match prob from the pick side', () => {
    const c = L.alertContext({ side: 2, deltaPp: 7.26, mapInPlay: 2, score1: 1, score2: 0, prematchOdds: [1.5, 2.6] });
    assert.strictEqual(c.delta_pp, 7.3);
    assert.strictEqual(c.map_in_play, 2);
    assert.strictEqual(c.series_score, '0-1');
    assert.ok(c.prematch_p > 0.3 && c.prematch_p < 0.4, `away prob ${c.prematch_p}`);
  });

  t.test('alertContext: no pre-match line or score → nulls, not dropped', () => {
    const c = L.alertContext({ side: 1, deltaPp: 5, mapInPlay: null, score1: undefined, score2: null, prematchOdds: null });
    assert.deepStrictEqual(c, { delta_pp: 5, map_in_play: null, series_score: null, prematch_p: null });
  });

  t.test('buildAlertRecord: context goes to liveFair for /record-tip', () => {
    const r = L.buildAlertRecord({ ...base, market: 'map', period: 1, seq: 1, context: { delta_pp: 6 } });
    assert.deepStrictEqual(r.liveFair, { delta_pp: 6 });
  });

  t.test('buildAlertRecord: isReal → isShadow 0', () => {
    const r = L.buildAlertRecord({ ...base, market: 'map', period: 1, seq: 1, isReal: true });
    assert.strictEqual(r.isShadow, 0);
  });

  t.test('buildAlertRecord: shadow by default', () => {
    const r = L.buildAlertRecord({ ...base, market: 'map', period: 1, seq: 1 });
    assert.strictEqual(r.isShadow, 1);
  });

  const seriesQ = (mapInPlay, fairP1) => ({ matchupId: 7, market: 'series', period: null, mapInPlay, fairP1,
    fairP2: 1 - fairP1 });

  const pricedAt = (q, ms) => ({ ...q, pinFetchedAt: ms });

  t.test('createClvWatch: first line priced past the delay, same map → fair odd of the picked side, once', () => {
    const w = L.createClvWatch();
    w.add({ tipId: 1, key: L.quoteKey(seriesQ(1, 0.6)), side: 2, mapInPlay: 1, atMs: 0 });
    const out = w.take([pricedAt(seriesQ(1, 0.6), L.CLV_DELAY_MS)], L.CLV_DELAY_MS);
    assert.strictEqual(out.length, 1);
    near(out[0].fairOdd, 1 / 0.4, 'fairOdd');
    assert.strictEqual(w.take([pricedAt(seriesQ(1, 0.6), L.CLV_DELAY_MS * 2)], L.CLV_DELAY_MS * 2).length, 0, 'read once');
  });

  t.test('createClvWatch: the alert\'s own line served again by the CDN is not a CLV read', () => {
    const w = L.createClvWatch();
    w.add({ tipId: 1, key: L.quoteKey(seriesQ(1, 0.6)), side: 1, mapInPlay: 1, atMs: 0 });
    assert.strictEqual(w.take([pricedAt(seriesQ(1, 0.6), 0)], 10 * 60000).length, 0);
    const out = w.take([pricedAt(seriesQ(1, 0.7), 15 * 60000)], 16 * 60000);
    near(out[0].fairOdd, 1 / 0.7, 'fairOdd');
  });

  t.test('createClvWatch: map changed, or no later line in time → dropped without a read', () => {
    const w = L.createClvWatch();
    w.add({ tipId: 1, key: L.quoteKey(seriesQ(1, 0.6)), side: 1, mapInPlay: 1, atMs: 0 });
    assert.strictEqual(w.take([pricedAt(seriesQ(2, 0.9), L.CLV_DELAY_MS)], L.CLV_DELAY_MS).length, 0);
    assert.strictEqual(w.take([pricedAt(seriesQ(1, 0.6), L.CLV_DELAY_MS * 2)], L.CLV_DELAY_MS * 2).length, 0, 'no retry');
    w.add({ tipId: 2, key: L.quoteKey(seriesQ(1, 0.6)), side: 1, mapInPlay: 1, atMs: 0 });
    assert.strictEqual(w.take([], L.CLV_GIVE_UP_MS).length, 0);
    assert.strictEqual(w.take([pricedAt(seriesQ(1, 0.6), L.CLV_GIVE_UP_MS)], L.CLV_GIVE_UP_MS).length, 0, 'given up');
  });

};
