'use strict';
// Pins the Elo K defaults tuned on deduped match_results (2026-12). The first match between two
// new teams moves the winner by K_BASE/2; once both have K_SCALE games the step is K_MIN·(1−E).
const assert = require('assert');
const Database = require('better-sqlite3');

const exp = (a, b) => 1 / (1 + Math.pow(10, (b - a) / 400));

function seed(game, nMatches, { recent = false } = {}) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
    final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare(`INSERT INTO match_results VALUES (?,?,?,?,?,NULL,?,?)`);
  const t0 = recent ? Date.now() - 3600e3 : Date.parse('2026-01-01T00:00:00Z');
  for (let i = 0; i < nMatches; i++) {
    const at = new Date(t0 + i * 1000).toISOString().replace('T', ' ').slice(0, 19);
    ins.run(`ps_${i}`, game, 'Alpha', 'Beta', 'Alpha', 'Test League', at);
  }
  return db;
}

// Winner's rating after 1 match, and the K implied by the step from match K_SCALE to K_SCALE+1.
function kSteps(compute, rating, game, kScale) {
  const first = rating(compute(seed(game, 1)), 'Alpha') - 1500;
  const before = compute(seed(game, kScale));
  const after = compute(seed(game, kScale + 1));
  const e = exp(rating(before, 'Alpha'), rating(before, 'Beta'));
  return { kBase: first * 2, kMin: (rating(after, 'Alpha') - rating(before, 'Alpha')) / (1 - e) };
}

function assertK(got, kBase, kMin) {
  assert.ok(Math.abs(got.kBase - kBase) < 1e-6, `K_BASE ${got.kBase} != ${kBase}`);
  assert.ok(Math.abs(got.kMin - kMin) < 1e-6, `K_MIN ${got.kMin} != ${kMin}`);
}

module.exports = function (t) {
  t.test('cs-ml Elo K defaults 64/32 over 40 games', () => {
    const { computeEloFromDB } = require('../lib/cs-ml');
    assertK(kSteps(computeEloFromDB, (m, n) => m.get(n).elo, 'cs2', 40), 64, 32);
  });

  t.test('valorant-ml Elo K defaults 64/32 over 40 games', () => {
    const { computeEloFromDB } = require('../lib/valorant-ml');
    assertK(kSteps(computeEloFromDB, (m, n) => m.get(n).elo, 'valorant', 40), 64, 32);
  });

  t.test('tennis-ml Elo K defaults 48/32 over 40 games (overall rating)', () => {
    const { computeEloFromDB } = require('../lib/tennis-ml');
    assertK(kSteps(computeEloFromDB, (m, n) => m.get(n.toLowerCase()).overall, 'tennis', 40), 48, 32);
  });

  t.test('lol-model Elo uses kBase 64 (first match → +32, no margin, ~no decay)', () => {
    const lm = require('../lib/lol-model');
    lm.invalidateLolEloCache();
    const db = seed('lol', 1, { recent: true });
    assert.strictEqual(lm._getElo(db).getRating('Alpha').rating, 1532);
    lm.invalidateLolEloCache();
    db.close();
  });

  t.test('dota-ml Elo K defaults 64/32 over 40 games', () => {
    const { computeEloFromDB } = require('../lib/dota-ml');
    assertK(kSteps(computeEloFromDB, (m, n) => m.get(n).elo, 'dota2', 40), 64, 32);
  });

  t.test('cs match lab uses K 64/32', () => {
    const { kBase, kMin } = require('../lib/cs-match-meta.json').eloConfig;
    assert.deepStrictEqual({ kBase, kMin }, { kBase: 64, kMin: 32 });
  });
};
