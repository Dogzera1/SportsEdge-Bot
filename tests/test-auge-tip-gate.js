'use strict';

// A pre-match shadow tip is priced at auge, the book the user can bet on; what auge does not pay stays for study only.
const { logShadowTip, setShadowTipNotifier } = require('../lib/market-tips-shadow');
const { mtShadowText } = require('../lib/shadow-dm');
const { seedDb, iso } = require('./test-mt-shadow-settle-guards').helpers;

const match = { id: 'basket_espn_1', team1: 'Utah Jazz', team2: 'Miami Heat', league: 'NBA', time: iso(5) };
const total = { market: 'total', line: 226.5, side: 'over', odd: 2, pModel: 0.55, ev: 10, label: 'Over 226.5' };

function augeDb({ seenMinAgo = 1 } = {}) {
  const db = seedDb();
  db.exec(`CREATE TABLE betby_events (brand TEXT, event_id TEXT, sport TEXT, category TEXT, tournament TEXT, type TEXT,
      scheduled_at TEXT, home TEXT, away TEXT, last_seen_at TEXT);
    CREATE TABLE betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
      captured_at TEXT);`);
  db.prepare("INSERT INTO betby_events VALUES ('auge','9','Basquetebol','EUA','NBA','match',?,'Utah Jazz','Miami Heat',?)")
    .run(match.time, iso(-seenMinAgo / 60));
  return db;
}
const price = (db, market, spec, outcome, odd) => db.prepare("INSERT INTO betby_odds VALUES ('auge','9',?,?,?,?,?)")
  .run(market, spec, outcome, odd, iso(-0.01));
const rows = (db) => db.prepare('SELECT * FROM market_tips_shadow WHERE COALESCE(archived, 0) = 0 ORDER BY id').all()
  .map((r) => ({ ...r, auge: JSON.parse(r.meta_json || '{}').auge }));

/** Runs fn with the auge pricing on and returns the tips sent to Telegram. */
function emitting(fn) {
  const before = process.env.AUGE_PRICED_TIPS, sent = [];
  process.env.AUGE_PRICED_TIPS = 'true';
  setShadowTipNotifier((e) => sent.push(e));
  try { fn(); } finally {
    setShadowTipNotifier(null);
    if (before === undefined) delete process.env.AUGE_PRICED_TIPS; else process.env.AUGE_PRICED_TIPS = before;
  }
  return sent;
}
const log = (db, tip = total, o = {}) => logShadowTip(db, { sport: 'basket', match, tip, ...o });

module.exports = function (t) {
  t.test('auge gate: the tip is recorded and sent at the auge odd, with the EV it gives there', () => {
    const db = augeDb();
    price(db, '225', 'total=226.5', '12', 1.95);
    const sent = emitting(() => log(db));
    const [r] = rows(db); // p = 1.10 / 2 = 0.55 -> EV at 1.95 = +7.25%
    t.assert(r.odd === 1.95 && Math.abs(r.ev_pct - 7.25) < 1e-6 && r.auge.pickable === true && r.auge.ref_odd === 2,
      JSON.stringify(r));
    const text = mtShadowText(sent[0]);
    t.assert(sent.length === 1 && /@ 1.95 \(/.test(text) && /Casa: \*auge\*/.test(text) && /mínima 1\.8[78]/.test(text), text);
  });

  t.test('auge gate: a line auge does not have, or pays badly, is kept for study and not sent', () => {
    const other = augeDb(), poor = augeDb(), stale = augeDb({ seenMinAgo: 40 });
    price(other, '225', 'total=227.5', '12', 1.95);
    price(poor, '225', 'total=226.5', '12', 1.85); // +1.75%
    price(stale, '225', 'total=226.5', '12', 1.95);
    for (const [db, reason] of [[other, 'no_auge_price'], [poor, 'ev_below_min'], [stale, 'auge_price_stale']]) {
      const sent = emitting(() => log(db));
      const [r] = rows(db);
      t.assert(sent.length === 0 && r.odd === 2 && r.ev_pct === 10 && r.auge.pickable === false
        && r.auge.reason === reason, JSON.stringify([reason, r]));
    }
  });

  t.test('auge gate: the basketball handicap is read from the picked side', () => {
    const db = augeDb();
    price(db, '223', 'hcp=-4.5', '1715', 1.95); // home -4.5, so away +4.5
    emitting(() => log(db, { market: 'handicap', line: 4.5, side: 'team2', odd: 2, pModel: 0.55, ev: 10 }));
    t.assert(rows(db)[0].auge.pickable === true, JSON.stringify(rows(db)));
  });

  t.test('auge gate: a study tip does not hold the game, is not repeated and leaves when auge opens the line', () => {
    const db = augeDb();
    const first = emitting(() => { log(db); log(db); });
    t.assert(rows(db).length === 1 && first.length === 0, 'one study row');
    price(db, '225', 'total=226.5', '12', 1.95);
    const sent = emitting(() => { log(db); log(db); });
    const r = rows(db);
    t.assert(sent.length === 1 && r.length === 1 && r[0].auge.pickable === true, JSON.stringify(r));
    t.assert(db.prepare('SELECT COUNT(*) n FROM market_tips_shadow').get().n === 2, 'the study row is archived, not deleted');
  });

  t.test('auge gate: live tips and the tips already priced at auge are left as they are', () => {
    const live = augeDb(), svs = augeDb();
    const sent = emitting(() => {
      log(live, { ...total, pricedAtMs: Date.now() }, { isLive: true });
      log(svs, total, { sport: 'handball_svs' });
    });
    t.assert(sent.length === 2 && rows(live)[0].odd === 2 && !rows(live)[0].auge && !rows(svs)[0].auge, 'untouched');
  });
};
