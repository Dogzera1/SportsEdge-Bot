'use strict';
// Train/serve parity: runtime features must be built from the same deduped match_results the
// extractor (scripts/extract-esports-features.js) trains on — cross-source copies of one series
// (ps_/golgg_/...) must not inflate games/Elo, and H2H must count all deduped history.
const assert = require('assert');
const Database = require('better-sqlite3');

const DAY = 86400e3;
const iso = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

// 4 real Alpha-vs-Beta series, the last 3 also reported by gol.gg 5h later (duplicates); the
// first one is >2 years old.
function seedDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare(`INSERT INTO match_results VALUES (?,?,?,?,?,NULL,?,?)`);
  const now = Date.now();
  const series = [now - 900 * DAY, now - 30 * DAY, now - 20 * DAY, now - 10 * DAY];
  series.forEach((t, i) => {
    const winner = i === 1 ? 'Beta' : 'Alpha';
    ins.run(`ps_${i}`, 'lol', 'Alpha', 'Beta', winner, 'LCK', iso(t));
    if (i > 0) ins.run(`golgg_${i}`, 'lol', 'Alpha', 'Beta', winner, 'LCK', iso(t + 5 * 3600e3));
  });
  return db;
}

module.exports = function (t) {
  t.test('runtime features count each series once and use all-time deduped H2H', () => {
    const { buildTrainedContext, invalidateEloCache } = require('../lib/esports-runtime-features');
    invalidateEloCache('lol');
    const ctx = buildTrainedContext(seedDb(), 'lol', { team1: 'Alpha', team2: 'Beta', league: 'LCK' });
    invalidateEloCache('lol');
    assert.ok(ctx, 'context built');
    assert.deepStrictEqual(
      { games1: ctx.games1, games2: ctx.games2, h2hDiff: ctx.h2hDiff, h2hTotal: ctx.h2hTotal },
      { games1: 4, games2: 4, h2hDiff: 2, h2hTotal: 4 });
  });
};
