'use strict';

// logShadowTip tells the registered notifier about each new shadow MT row (shadow tips mirrored to
// Telegram), and only about new rows.
const mts = require('../lib/market-tips-shadow');
const { seedDb, ts, iso, addTip } = require('./test-mt-shadow-settle-guards').helpers;

const match = { team1: 'Ajax', team2: 'PSV', league: 'Eredivisie' };
const tip = { market: 'totals', line: 2.5, side: 'under', odd: 1.95, pModel: 0.55, ev: 7 };

module.exports = function (t) {
  t.test('mt notifier: a new shadow row is passed to the notifier', () => {
    const seen = [];
    mts.setShadowTipNotifier((e) => seen.push(e));
    try {
      const r = mts.logShadowTip(seedDb(), { sport: 'football', match, tip, stakeUnits: 0.5 });
      t.assert(r === true && seen.length === 1, `r=${r} seen=${seen.length}`);
      t.assert(seen[0].sport === 'football' && seen[0].tip.odd === 1.95 && seen[0].stakeUnits === 0.5,
        JSON.stringify(seen[0]));
    } finally { mts.setShadowTipNotifier(null); }
  });

  t.test('mt notifier: a skipped tip is not passed on', () => {
    const seen = [];
    mts.setShadowTipNotifier((e) => seen.push(e));
    try {
      const db = seedDb();
      addTip(db, { sport: 'football', team1: 'Ajax', team2: 'PSV', market: 'totals', line: 2.5, side: 'under',
        created_at: ts(-30), match_start_at: iso(48) });
      const r = mts.logShadowTip(db, { sport: 'football', match, tip });
      t.assert(r === false && seen.length === 0, `r=${r} seen=${seen.length}`);
    } finally { mts.setShadowTipNotifier(null); }
  });

  t.test('mt notifier: a throwing notifier does not undo the recorded row', () => {
    mts.setShadowTipNotifier(() => { throw new Error('boom'); });
    try {
      const db = seedDb();
      const r = mts.logShadowTip(db, { sport: 'football', match, tip });
      const n = db.prepare('SELECT COUNT(*) n FROM market_tips_shadow').get().n;
      t.assert(r === true && n === 1, `r=${r} rows=${n}`);
    } finally { mts.setShadowTipNotifier(null); }
  });
};
