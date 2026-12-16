#!/usr/bin/env node
'use strict';
/**
 * npm run replay -- football [--from 2025-08-15] [--to 2026-01-17] [--fold-days 7] [--min-n 20]
 *                             [--years-back N] [--min-games N] [--save-baseline] [--json]
 *
 * Walk-forward replay of the production football Poisson (lib/model-replay): retrains per fold on the past
 * only, scores against the outcome and against Pinnacle's de-vigged price. Run before and after a model
 * change (--save-baseline before); the diff of log-loss skill vs market is the verdict. Read-only on the DB.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { replayFootball } = require('../lib/model-replay');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const flag = (name) => args.includes(`--${name}`);

const ROOT = path.join(__dirname, '..');
const DB_PATH = (process.env.DB_PATH || path.join(ROOT, 'sportsedge.db')).trim();
const model = args[0];
if (model !== 'football') {
  console.error('usage: npm run replay -- football [options]  (only football is wired)');
  process.exit(1);
}
const BASELINE = path.join(ROOT, 'eval', `replay-${model}.json`);

// The model actually serving: its own training config, overridable to test a change.
const live = JSON.parse(fs.readFileSync(path.join(path.dirname(path.resolve(DB_PATH)), 'football-poisson-params.json'), 'utf8'));
const config = {
  targetPatterns: live.targetPatterns,
  yearsBack: Number(opt('years-back', live.yearsBack)),
  minGames: Number(opt('min-games', live.minGames)),
};

const db = new Database(DB_PATH, { readonly: true });
const t0 = Date.now();
const r = replayFootball(db, { fromIso: opt('from', '2025-08-15'), toIso: opt('to', '2026-01-17'),
  foldDays: Number(opt('fold-days', 7)), config });
if (flag('json')) { process.stdout.write(JSON.stringify(r, null, 2)); process.exit(0); }

const f = (x, d = 4) => (x == null ? '-' : x.toFixed(d));
const s = r.summary;
console.log(`Football Poisson walk-forward — ${r.folds} folds, years_back=${config.yearsBack} min_games=${config.minGames}`
  + ` (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
console.log(`coverage: ${r.coverage.predicted}/${r.coverage.testWithOdds} matches with Pinnacle odds predicted\n`);
console.log(`log-loss model ${f(s.llModel)}  market ${f(s.llMkt)}  skill ${f(s.llSkill)} (>0 = beats market)`);
console.log(`Brier    model ${f(s.brModel)}  market ${f(s.brMkt)}   mean max gap vs market ${f(s.meanGapPp, 1)}pp\n`);

const minN = Number(opt('min-n', 20));
console.log('per league (n >= min-n): n  LL model  LL market  skill');
for (const [k, v] of Object.entries(r.byLeague).sort((a, b) => b[1].n - a[1].n)) {
  if (v.n < minN) continue;
  console.log(`  ${k.padEnd(34).slice(0, 34)} ${String(v.n).padStart(4)}  ${f(v.llModel)}  ${f(v.llMkt)}  ${f(v.llSkill)}`);
}
const tot = r.segments[Object.keys(r.segments).find((k) => k.startsWith('TOTAL'))];
if (tot) {
  const ci = tot.roi.lo != null ? ` [${tot.roi.lo.toFixed(0)}, ${tot.roi.hi.toFixed(0)}]` : '';
  console.log(`\nsimulated value bets (EV ${'>='} 5% vs Pinnacle): n=${tot.n} hit ${(tot.hitRate * 100).toFixed(0)}%`
    + ` vs p ${(tot.meanP * 100).toFixed(0)}%  ROI ${tot.roi.mean.toFixed(1)}%${ci}  verdict ${tot.verdict}`);
}

if (fs.existsSync(BASELINE)) {
  const b = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  console.log(`\nvs baseline ${b.savedAt} (years_back=${b.config.yearsBack} min_games=${b.config.minGames}):`
    + ` skill ${f(b.summary.llSkill)} → ${f(s.llSkill)}  (Δ ${f(s.llSkill - b.summary.llSkill)})`
    + `  n ${b.summary.n} → ${s.n}`);
}
if (flag('save-baseline')) {
  fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
  fs.writeFileSync(BASELINE, JSON.stringify({ savedAt: new Date().toISOString(), ...r }, null, 2));
  console.log(`\nbaseline saved: ${BASELINE}`);
}
