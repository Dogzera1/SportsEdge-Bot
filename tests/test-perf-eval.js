'use strict';
// lib/perf-eval: standard segment metrics for the eval (measurement only).

const { summarize, bootstrapMean, oddBucket, segmentKey, diffBaseline, evaluate,
  loadRows } = require('../lib/perf-eval');
const { vetoReport } = require('../lib/tip-veto');

const row = (won, odd = 2.0, extra = {}) => ({ source: 'mt', kind: 'model', sport: 'cs', market: 'total', side: 'under',
  odd, p: 0.55, won, live: false, clvFair: null, ...extra });

module.exports = function (t) {
  t.test('bootstrap interval is reproducible and brackets the mean', () => {
    const xs = [1, -1, 1, 1, -1, 1, -1, 1, 1, 1];
    const a = bootstrapMean(xs, 42), b = bootstrapMean(xs, 42);
    t.assert(a.lo === b.lo && a.hi === b.hi, 'same seed, same interval');
    t.assert(a.lo <= a.mean && a.mean <= a.hi, JSON.stringify(a));
  });
  t.test('declared EV cut: p 0.6 at 2.0 (EV +20%) lands in EV|model|20+, p 0.52 at 2.0 in 03-06', () => {
    const out = evaluate([row(true, 2.0, { p: 0.6 }), row(false, 2.0, { p: 0.52 })]);
    t.assert(out['EV|model|20+']?.n === 1 && out['EV|model|03-06']?.n === 1, Object.keys(out).join(', '));
  });

  t.test('flat ROI: 6 wins at 2.0 of 10 → +20%', () => {
    const s = summarize([...Array(6)].map(() => row(true)).concat([...Array(4)].map(() => row(false))));
    t.assert(Math.abs(s.roi.mean - 20) < 1e-9, `roi ${s.roi.mean}`);
  });
  t.test('verdicts: n<20 no decision; clear loser at n=40 is a leak', () => {
    t.assert(summarize([row(true)]).verdict === 'no_decision', 'small n');
    const losers = [...Array(36)].map(() => row(false)).concat([...Array(4)].map(() => row(true)));
    t.assert(summarize(losers).verdict === 'leak', summarize(losers).verdict);
  });
  t.test('edge candidate needs ROI interval above 0 and CLV fair not negative', () => {
    const winners = [...Array(30)].map(() => row(true, 2.0, { clvFair: -3 })).concat([...Array(10)].map(() => row(false)));
    t.assert(summarize(winners).verdict === 'unclear', 'negative CLV blocks the edge verdict');
    const both = winners.map((r) => ({ ...r, clvFair: r.clvFair == null ? null : 3 }));
    t.assert(summarize(both).verdict === 'edge_candidate', summarize(both).verdict);
  });
  t.test('segments split by pre/live and odd bucket (P1)', () => {
    t.assert(oddBucket(1.5) === '1.4-1.6' && oddBucket(5) === '>4', 'buckets');
    t.assert(segmentKey(row(true)) !== segmentKey(row(true, 2.0, { live: true })), 'live split');
  });
  t.test('window: a tip later on the first day is in, one before the start is out', () => {
    const db = new (require('better-sqlite3'))(':memory:');
    db.exec(`CREATE TABLE tips (id, sport, odds, market_type, result, archived, sent_at, model_label, tip_context_json);
      CREATE TABLE market_tips_shadow (id, odd, result, archived, created_at, meta_json);
      INSERT INTO tips VALUES (1,'x',2,'ML','win',0,'2026-12-15 01:00:00','',NULL),
        (2,'x',2,'ML','win',0,'2026-12-15 13:00:00','',NULL)`);
    const ids = loadRows(db, { sinceIso: '2026-12-15T02:00:00.000Z' }).map((r) => r.id);
    db.close();
    t.assert(ids.join() === '2', ids.join());
  });
  t.test('study-only tips (no price at auge) have their own segments and totals, in both tables', () => {
    const db = new (require('better-sqlite3'))(':memory:');
    const study = '{"auge":{"pickable":false,"reason":"ev_below_min"}}', pick = '{"auge":{"pickable":true}}';
    db.exec(`CREATE TABLE tips (id, sport, odds, market_type, result, archived, sent_at, model_label, tip_context_json);
      CREATE TABLE market_tips_shadow (id, sport, market, side, odd, result, archived, created_at, model_version, meta_json);
      INSERT INTO tips VALUES (1,'cs',2,'ML','win',0,'2026-12-31 13:00:00','','${pick}'),
        (2,'cs',2,'ML','loss',0,'2026-12-31 13:00:00','','${study}'), (3,'cs',2,'ML','win',0,'2026-12-20 13:00:00','',NULL);
      INSERT INTO market_tips_shadow VALUES (4,'cs','total','over',2,'loss',0,'2026-12-31 13:00:00','','${study}'),
        (5,'cs','total','over',2,'win',0,'2026-12-31 13:00:00','','${pick}')`);
    const rows = loadRows(db, { sinceIso: '2026-12-15T00:00:00.000Z' });
    db.close();
    const out = evaluate(rows);
    const n = (k) => out[k]?.n;
    t.assert(n('TOTAL|tip|model|cs') === 2 && n('TOTAL|tip|model-study|cs') === 1 && n('TOTAL|mt|model|cs') === 1
      && n('TOTAL|mt|model-study|cs') === 1, Object.keys(out).join(', '));
    const veto = vetoReport(rows, new Map([['tip:1', 'odd']]));
    t.assert(veto.rest.n === 2, `the admin never saw the study tips: ${veto.rest.n}`);
  });
  t.test('baseline diff reports ROI change for shared segments only', () => {
    const d = diffBaseline({ a: { n: 30, roi: { mean: 5 }, clv: null, brier: 0.2, verdict: 'unclear' } },
      { a: { n: 20, roi: { mean: 2 }, clv: null, brier: 0.25, verdict: 'no_decision' }, b: { n: 1 } });
    t.assert(d.length === 1 && d[0].roi === 3 && Math.abs(d[0].brier + 0.05) < 1e-9, JSON.stringify(d));
  });
};
