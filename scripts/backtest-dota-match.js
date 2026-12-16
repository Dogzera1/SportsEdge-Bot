'use strict';
// Point-in-time Elo replay for the Dota match predictor. No draft/form (Dota has no
// historical draft in match_results). Predicts P(team1 wins); getP() BEFORE rate() (no leakage).
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createEloSystem } = require('../lib/elo-rating');
const { dedupMatchResults } = require('../lib/match-results-dedup');
const { _applyIsotonicBlocks, fitIsotonicPav } = require('../lib/brier-holdout-eval');
const M = require('../lib/lol-match-metrics');

const db = new Database(path.join(__dirname, '..', 'sportsedge.db'), { readonly: true });
const ELO_CONFIG = { kBase: 64, kMin: 32, kScale: 40, halfLifeDays: 0, confidenceScale: 20, confidenceFloor: 5 };

const rawGames = db.prepare(`
  SELECT match_id, team1, team2, winner, final_score, resolved_at
  FROM match_results
  WHERE game='dota2' AND winner IS NOT NULL AND winner!=''
    AND team1 IS NOT NULL AND team2 IS NOT NULL
  ORDER BY resolved_at ASC
`).all();
const games = dedupMatchResults(rawGames, 'dota2');

const elo = createEloSystem(ELO_CONFIG);
const samples = []; // { p: P(team1 wins), y }
for (const g of games) {
  const pred = elo.getP(g.team1, g.team2);              // PREDICT first
  const y = (String(g.winner).toLowerCase() === String(g.team1).toLowerCase()) ? 1 : 0;
  if (pred.foundA && pred.foundB && pred.confidence > 0) samples.push({ p: pred.pA, y, date: g.resolved_at });
  const winner = y ? g.team1 : g.team2, loser = y ? g.team2 : g.team1;
  const sc = String(g.final_score || '').match(/(\d+)\s*[-:]\s*(\d+)/);
  const margin = sc ? Math.max(1, Math.abs(parseInt(sc[1]) - parseInt(sc[2]))) : 1;
  elo.rate(winner, loser, margin, g.resolved_at);        // UPDATE after
}
db.close();

// Walk-forward 70/30 by date
samples.sort((a, b) => String(a.date) < String(b.date) ? -1 : 1);
const cut = Math.floor(samples.length * 0.7);
const train = samples.slice(0, cut), test = samples.slice(cut);
const pStar = train.reduce((s, x) => s + x.y, 0) / Math.max(1, train.length); // base rate (team1 win)

let blocks = fitIsotonicPav(train);
const testRaw = test.map(s => ({ p: s.p, y: s.y }));
const testCal = test.map(s => ({ p: _applyIsotonicBlocks(blocks, s.p), y: s.y }));
const brierRaw = M.brier(testRaw);
const brierCal = blocks.length ? M.brier(testCal) : Infinity;
const keptOOS = blocks.length > 0 && brierCal < brierRaw;
if (!keptOOS) blocks = [];
const baselineBrier = M.brier(test.map(s => ({ p: pStar, y: s.y })));

console.log(`[dota] n=${samples.length} (train=${train.length} test=${test.length}) baseRate(team1)=${pStar.toFixed(4)}`);
console.log(`[dota] Elo raw:   Brier=${brierRaw.toFixed(4)} ECE=${M.ece(testRaw).toFixed(4)}`);
console.log(`[dota] baseline:  Brier=${baselineBrier.toFixed(4)}`);
console.log(`[dota] Elo beats base-rate OOS? ${brierRaw < baselineBrier ? 'YES' : 'NO'}  | calib kept? ${keptOOS}`);

fs.writeFileSync(path.join(__dirname, '..', 'lib', 'dota-match-meta.json'), JSON.stringify({
  game: 'dota2', level: 'match', predicts: 'P(team1 wins)', eloConfig: ELO_CONFIG, trainedAt: new Date().toISOString(),
  n: samples.length, walkForward: { trainN: train.length, testN: test.length }, baseRate: +pStar.toFixed(6),
  oos: { baselineBrier: +baselineBrier.toFixed(6), eloRawBrier: +brierRaw.toFixed(6), eloRawEce: +M.ece(testRaw).toFixed(6), beatsBaseline: brierRaw < baselineBrier },
}, null, 2));
fs.writeFileSync(path.join(__dirname, '..', 'lib', 'dota-match-calib.json'), JSON.stringify({ method: 'isotonic_pav', blocks, keptOOS }, null, 2));
console.log('[dota] wrote lib/dota-match-meta.json + lib/dota-match-calib.json');
