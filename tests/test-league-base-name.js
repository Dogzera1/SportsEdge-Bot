'use strict';

// Per-league stats group a tournament across its rounds ("ATP Madrid - R3" → "ATP Madrid").
const Database = require('better-sqlite3');
const { leagueBaseName } = require('../lib/utils');
const { getLeagueTrust } = require('../lib/league-trust');

module.exports = function (t) {
  t.test('leagueBaseName strips round suffixes only', () => {
    const cases = {
      'ATP Challenger Copenhagen - R16': 'ATP Challenger Copenhagen',
      'Next Generation ATP Finals - Round Robin': 'Next Generation ATP Finals',
      'ITF Women Weston - SF': 'ITF Women Weston',
      'England - Premier League': 'England - Premier League',
      'ATP Madrid - Qualification R1': 'ATP Madrid - Qualification R1',
    };
    for (const [raw, want] of Object.entries(cases)) {
      t.assert(leagueBaseName(raw) === want, `${raw} → ${leagueBaseName(raw)}`);
    }
  });

  t.test('league trust counts every round of the tournament, not other tournaments', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE tips (sport TEXT, event_name TEXT, result TEXT, odds REAL, stake_reais REAL,
      is_shadow INTEGER, archived INTEGER, sent_at TEXT, market_type TEXT)`);
    const ins = db.prepare(`INSERT INTO tips VALUES ('tennis', ?, ?, 2.0, 10, 0, 0, datetime('now'), 'ML')`);
    for (const r of ['R1', 'R1', 'R2', 'QF', 'SF']) ins.run(`ATP Madrid - ${r}`, 'win');
    ins.run('ATP Madrid - Qualification R1', 'loss');
    ins.run('ATP Madrid Open - R1', 'loss');
    const trust = getLeagueTrust(db, 'tennis', 'ATP Madrid - R3', null, { cacheBypass: true });
    t.assert(trust.n === 5, `n=${trust.n}`);
  });
};
