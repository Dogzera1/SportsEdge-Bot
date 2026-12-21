'use strict';

// Match-level dedup in logShadowTip: a match recorded days ahead must not be
// recorded again once the first row is older than 24h (2026-12-10 duplicates).
const { logShadowTip } = require('../lib/market-tips-shadow');
const { seedDb, ts, iso, addTip } = require('./test-mt-shadow-settle-guards').helpers;

const match = { team1: 'Atalanta', team2: 'Genoa', league: 'Italy - Serie A' };
const tip = { market: 'handicap', line: -1.5, side: 'home', odd: 3.24, pModel: 0.4, ev: 8 };

function count(db) {
  return db.prepare('SELECT COUNT(*) n FROM market_tips_shadow').get().n;
}

module.exports = function (t) {
  t.test('skips a match already recorded 30h ago whose kickoff is still ahead', () => {
    const db = seedDb();
    addTip(db, { sport: 'football', team1: 'Atalanta', team2: 'Genoa', market: 'handicap',
      line: -1.5, side: 'home', created_at: ts(-30), match_start_at: iso(48) });
    const r = logShadowTip(db, { sport: 'football', match, tip });
    t.assert(r === false && count(db) === 1, `expected skip, got r=${r} rows=${count(db)}`);
  });

  t.test('records again once the earlier row\'s match started long ago', () => {
    const db = seedDb();
    addTip(db, { sport: 'football', team1: 'Atalanta', team2: 'Genoa', market: 'handicap',
      line: -1.5, side: 'home', created_at: ts(-40), match_start_at: iso(-30) });
    logShadowTip(db, { sport: 'football', match, tip });
    t.assert(count(db) === 2, `expected a new row, got ${count(db)}`);
  });

  t.test('skips a rescheduled match (old kickoff passed) with the same source match id', () => {
    const db = seedDb();
    addTip(db, { sport: 'cs', team1: 'Prestige', team2: 'NAVI Junior', market: 'total', line: 2.5, side: 'under',
      created_at: ts(-25), match_start_at: iso(-18), match_id_ref: 'pin_cs_1642122803' });
    const r = logShadowTip(db, { sport: 'cs', match: { id: 'pin_cs_1642122803', team1: 'Prestige',
      team2: 'NAVI Junior' }, tip: { market: 'total', line: 2.5, side: 'under', odd: 1.81, pModel: 0.6, ev: 8 } });
    t.assert(r === false && count(db) === 1, `expected skip, got r=${r} rows=${count(db)}`);
  });

  t.test('a zoneless ESPN kickoff (basket/soccer startIso) is stored as UTC', () => {
    const db = seedDb();
    logShadowTip(db, { sport: 'football', match: { ...match, time: '2026-12-16 01:00' }, tip });
    const got = db.prepare('SELECT match_start_at FROM market_tips_shadow').get().match_start_at;
    t.assert(got === '2026-12-16T01:00:00.000Z', `got ${got}`);
  });
};
