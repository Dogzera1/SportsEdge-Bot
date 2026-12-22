'use strict';
// lib/tennis-model-trained + the ranking the bot hands to it (lib/tennis-model parseRankLabel).

const Database = require('better-sqlite3');
const { predictTrainedTennis } = require('../lib/tennis-model-trained');
const { getTennisProbability, parseRankLabel } = require('../lib/tennis-model');

const CTX = {
  eloOverall1: 1720, eloOverall2: 1610, eloSurface1: 1650, eloSurface2: 1640, gamesSurface1: 30, gamesSurface2: 12,
  surface: 'grama', bestOf: 5, rank1: 12, rank2: 70, rankPoints1: 3000, rankPoints2: 800,
  h2hSurface1: 1, h2hSurface2: 0, h2hAll1: 3, h2hAll2: 1, winStreakDiff: 4, wrLast10Diff: 0.2,
};
const SWAPPED = {
  eloOverall1: 1610, eloOverall2: 1720, eloSurface1: 1640, eloSurface2: 1650, gamesSurface1: 12, gamesSurface2: 30,
  surface: 'grama', bestOf: 5, rank1: 70, rank2: 12, rankPoints1: 800, rankPoints2: 3000,
  h2hSurface1: 0, h2hSurface2: 1, h2hAll1: 1, h2hAll2: 3, winStreakDiff: -4, wrLast10Diff: -0.2,
};

module.exports = function (t) {
  t.test('the order of the players does not change the probability', () => {
    const a = predictTrainedTennis(CTX);
    const b = predictTrainedTennis(SWAPPED);
    t.assert(Math.abs(a.p1 + b.p1 - 1) < 2e-4 && Math.abs(a.raw + b.raw - 1) < 2e-4, `${a.p1} + ${b.p1}`);
    t.assert(a.p1 > 0.5 && a.confidence === b.confidence, JSON.stringify(a));
  });

  t.test('the ranking moves the probability but not the weight against the market', () => {
    const { rank1, rank2, rankPoints1, rankPoints2, ...noRank } = CTX;
    const without = predictTrainedTennis(noRank);
    const better = predictTrainedTennis({ ...noRank, rank1: 5, rank2: 140, rankPoints1: 5000, rankPoints2: 400 });
    t.assert(better.p1 > without.p1 + 0.01, `${better.p1} vs ${without.p1}`);
    t.assert(better.confidence === without.confidence, `${better.confidence} vs ${without.confidence}`);
  });

  t.test('parseRankLabel: rank and points apart, never one number', () => {
    t.assert(JSON.stringify(parseRankLabel('#5 (3000pts)')) === '{"rank":5,"points":3000}', 'full label');
    t.assert(JSON.stringify(parseRankLabel('#88 (undefinedpts)')) === '{"rank":88,"points":null}', 'no points');
    t.assert(parseRankLabel(null) === null && parseRankLabel('') === null, 'no ranking');
  });

  t.test('getTennisProbability: a ranking in the shape the bot sends reaches the trained model', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT,
      final_score TEXT, league TEXT, resolved_at TEXT)`);
    const ins = db.prepare(`INSERT INTO match_results
      VALUES (?, 'tennis', ?, ?, ?, '6-4 6-4', 'ATP Doha', datetime('now', ?))`);
    for (let i = 1; i <= 12; i++) {
      ins.run(`a${i}`, 'Ana One', `Rival ${i}`, 'Ana One', `-${i * 9} days`);
      ins.run(`b${i}`, 'Bea Two', `Rival ${i}`, i % 2 ? 'Bea Two' : `Rival ${i}`, `-${i * 9} days`);
    }
    const p = (r1, r2) => getTennisProbability(db, { team1: 'Ana One', team2: 'Bea Two', league: 'ATP Doha' },
      { t1: '1.80', t2: '2.05' }, { ranking1: parseRankLabel(r1), ranking2: parseRankLabel(r2) })._trained;
    const plain = p(null, null);
    const ranked = p('#140 (400pts)', '#5 (5000pts)');
    t.assert(ranked.nSignals === plain.nSignals + 1, `${ranked.nSignals} vs ${plain.nSignals}`);
    t.assert(ranked.p1 < plain.p1 && ranked.confidence === plain.confidence, JSON.stringify([plain, ranked]));
  });
};
