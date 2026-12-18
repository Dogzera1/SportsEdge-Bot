#!/usr/bin/env node
'use strict';
/**
 * npm run replay -- <football|cs|valorant|basket> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--min-n 20] [--save-baseline]
 *   [--json]
 *   football: [--fold-days 7] [--years-back N] [--min-games N]
 *   cs/valorant: [--k-base N] [--k-min N] [--k-scale N] [--min-games N]
 *   basket: NBA margin/total market model (lib/basket-trained), vs Pinnacle's main spread where logged
 *
 * Walk-forward replay of a production model (lib/model-replay): every prediction sees only the past.
 * Run before and after a model change (--save-baseline before); the diff is the verdict. Read-only on the DB.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { replayFootball, replayEsportsElo, replayBasket } = require('../lib/model-replay');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const num = (name) => (opt(name) == null ? undefined : Number(opt(name)));
const flag = (name) => args.includes(`--${name}`);

const ROOT = path.join(__dirname, '..');
const DB_PATH = (process.env.DB_PATH || path.join(ROOT, 'sportsedge.db')).trim();
const model = args[0];
if (!['football', 'cs', 'valorant', 'basket'].includes(model)) {
  console.error('usage: npm run replay -- <football|cs|valorant|basket> [options]');
  process.exit(1);
}
const BASELINE = path.join(ROOT, 'eval', `replay-${model}.json`);
const minN = Number(opt('min-n', 20));
const f = (x, d = 4) => (x == null ? '-' : x.toFixed(d));
const VERDICT = { adds_information: 'o modelo acrescenta informação ao preço da Pinnacle',
  no_information: 'o modelo NÃO acrescenta nada ao preço da Pinnacle', contrarian: 'o modelo erra de forma sistemática',
  unclear: 'inconclusivo', insufficient: 'amostra insuficiente (precisa de 300+ jogos com fechamento)' };
// Benter test (lib/market-blend): weight of the model once the market price is known.
function printBlend(b) {
  if (!b) return;
  const w = b.full ? `peso do modelo a=${f(b.full.a, 3)} [${f(b.full.aLo, 3)}, ${f(b.full.aHi, 3)}]  mercado b=${f(b.full.b, 3)}` : 'sem ajuste';
  const o = b.oos ? `  fora da amostra (n=${b.oos.n}): skill da mistura vs mercado ${f(b.oos.skill)} [${f(b.oos.skillLo)}, ${f(b.oos.skillHi)}]` : '';
  console.log(`mistura com a Pinnacle (n=${b.n}): ${w}${o}`);
  console.log(`veredito: ${VERDICT[b.verdict] || b.verdict}\n`);
}
const db = new Database(DB_PATH, { readonly: true });
const t0 = Date.now();

function runFootball() {
  // The model actually serving: its own training config, overridable to test a change.
  const live = JSON.parse(fs.readFileSync(path.join(path.dirname(path.resolve(DB_PATH)), 'football-poisson-params.json'), 'utf8'));
  const config = {
    targetPatterns: live.targetPatterns,
    yearsBack: Number(opt('years-back', live.yearsBack)),
    minGames: Number(opt('min-games', live.minGames)),
  };
  return replayFootball(db, { fromIso: opt('from', '2025-08-15'), toIso: opt('to', '2026-01-17'),
    foldDays: Number(opt('fold-days', 7)), config });
}

function printFootball(r) {
  const s = r.summary;
  console.log(`Football Poisson walk-forward — ${r.folds} folds, years_back=${r.config.yearsBack}`
    + ` min_games=${r.config.minGames} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  console.log(`coverage: ${r.coverage.predicted}/${r.coverage.testWithOdds} matches with Pinnacle odds predicted\n`);
  console.log(`log-loss model ${f(s.llModel)}  market ${f(s.llMkt)}  skill ${f(s.llSkill)} (>0 = beats market)`);
  console.log(`Brier    model ${f(s.brModel)}  market ${f(s.brMkt)}   mean max gap vs market ${f(s.meanGapPp, 1)}pp\n`);
  printBlend(r.blend);
  console.log('per league (n >= min-n): n  LL model  LL market  skill  model weight a [95%]');
  for (const [k, v] of Object.entries(r.byLeague).sort((a, b) => b[1].n - a[1].n)) {
    if (v.n < minN) continue;
    const bw = v.blend ? `  ${f(v.blend.a, 2)} [${f(v.blend.aLo, 2)}, ${f(v.blend.aHi, 2)}]` : '';
    console.log(`  ${k.padEnd(34).slice(0, 34)} ${String(v.n).padStart(4)}  ${f(v.llModel)}  ${f(v.llMkt)}  ${f(v.llSkill)}${bw}`);
  }
  const tot = r.segments[Object.keys(r.segments).find((k) => k.startsWith('TOTAL'))];
  if (tot) {
    const ci = tot.roi.lo != null ? ` [${tot.roi.lo.toFixed(0)}, ${tot.roi.hi.toFixed(0)}]` : '';
    console.log(`\nsimulated value bets (EV >= 5% vs Pinnacle): n=${tot.n} hit ${(tot.hitRate * 100).toFixed(0)}%`
      + ` vs p ${(tot.meanP * 100).toFixed(0)}%  ROI ${tot.roi.mean.toFixed(1)}%${ci}  verdict ${tot.verdict}`);
  }
}

function runEsports() {
  const elo = Object.fromEntries([['kBase', num('k-base')], ['kMin', num('k-min')], ['kScale', num('k-scale')]]
    .filter(([, v]) => v != null));
  return replayEsportsElo(db, { sport: model, fromIso: opt('from', new Date(Date.now() - 182 * 86400e3).toISOString()),
    toIso: opt('to', new Date().toISOString()), elo, minGames: num('min-games') });
}

function printEsports(r) {
  const s = r.summary;
  const c = r.config;
  console.log(`${r.sport} Elo replay — K ${c.kBase}/${c.kMin}/${c.kScale}, both teams >= ${r.minGames} games`
    + ` (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  console.log(`coverage: ${r.coverage.predicted}/${r.coverage.inWindow} results in the window predicted\n`);
  console.log(`log-loss Elo ${f(s.llElo)}  team1 base rate ${f(s.llBase)}  coin ${f(s.llHalf)}   Brier ${f(s.brElo)}`
    + `  ECE ${f(s.ece)}`);
  const m = r.market;
  console.log(`vs Pinnacle close (n=${m.n}${m.n < minN ? ', no decision' : ''}): LL Elo ${f(m.llElo)}  market ${f(m.llMkt)}`);
  printBlend(m.blend);
  console.log('per league (n >= min-n): n  LL Elo  LL base  ECE');
  for (const [k, v] of Object.entries(r.byLeague).sort((a, b) => b[1].n - a[1].n)) {
    if (v.n < minN) continue;
    console.log(`  ${k.padEnd(40).slice(0, 40)} ${String(v.n).padStart(5)}  ${f(v.llElo)}  ${f(v.llBase)}  ${f(v.ece, 3)}`);
  }
}

function runBasket() {
  // The market model's live settings (rolling window, home edge, σ) come from the params file it serves with.
  const paramsFile = path.join(path.dirname(path.resolve(DB_PATH)), 'basket-trained-params.json');
  const params = JSON.parse(fs.readFileSync(paramsFile, 'utf8'));
  return replayBasket(db, { fromIso: opt('from', '2024-12-01'), toIso: opt('to', new Date().toISOString()), params });
}

function printBasket(r) {
  const s = r.summary;
  const p = r.params;
  console.log(`basket market model replay — rolling ${p.rolling}, home edge ${p.homeAdvPts} pts,`
    + ` σ margin ${p.sigmaMargin} / total ${p.sigmaTotal} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  console.log(`coverage: ${r.coverage.predicted}/${r.coverage.inWindow} games in the window predicted (rest cold)\n`);
  console.log(`P(home win) log-loss model ${f(s.llModel)}  home base rate ${f(s.llBase)}  coin ${f(s.llHalf)}`
    + `   Brier ${f(s.brModel)} vs base ${f(s.brBase)}  ECE ${f(s.ece)}`);
  for (const [k, v] of [['margin', s.margin], ['total', s.total]]) {
    console.log(`${k.padEnd(6)} MAE ${f(v.mae, 2)}  bias ${f(v.bias, 2)} (pred − actual)`
      + `  realized σ: rmse ${f(v.rmse, 2)}`
      + `  sd ${f(v.sd, 2)}  vs fixed ${k === 'margin' ? p.sigmaMargin : p.sigmaTotal}`);
  }
  console.log('\ncalibration P(home win): bin  n  mean p  hit rate');
  for (const b of r.calibration) {
    const bin = `${b.lo.toFixed(1)}-${b.hi.toFixed(1)}`;
    console.log(`  ${bin}  ${String(b.n).padStart(5)}  ${f(b.meanP, 3)}  ${f(b.hitRate, 3)}`);
  }
  console.log('\nper season: n  LL model  LL base  margin MAE  bias  rmse');
  for (const [k, v] of Object.entries(r.bySeason)) {
    console.log(`  ${k}  ${String(v.n).padStart(5)}  ${f(v.llModel)}  ${f(v.llBase)}  ${f(v.margin.mae, 2)}`
      + `  ${f(v.margin.bias, 2)}  ${f(v.margin.rmse, 2)}`);
  }
  const m = r.market;
  console.log(`\nvs Pinnacle main spread at start (n=${m.n}${m.n < minN ? ', no decision' : ''};`
    + ` no matchup ${m.noMatchup}, no spread ${m.noSpread}, pushes ${m.pushes}):`
    + ` P(home covers) LL model ${f(m.llModel)}  market ${f(m.llMkt)}`
    + `   Brier ${f(m.brModel)} vs ${f(m.brMkt)}`);
  console.log(`margin: model μ vs Pinnacle line mean |gap| ${f(m.meanAbsGapPts, 2)} pts;`
    + ` MAE vs result model ${f(m.maeModel, 2)}  Pinnacle ${f(m.maeMkt, 2)}`);
  printBlend(m.blend);
}

const RUN = { football: runFootball, cs: runEsports, valorant: runEsports, basket: runBasket };
const PRINT = { football: printFootball, cs: printEsports, valorant: printEsports, basket: printBasket };
const r = RUN[model]();
if (flag('json')) { process.stdout.write(JSON.stringify(r, null, 2)); process.exit(0); }
PRINT[model](r);

// The comparable number per model: log-loss skill vs market (football), Elo log-loss (esports) and P(home win)
// log-loss (basket), negated so higher = better.
const HEADLINE = { football: ['skill', (x) => x.summary.llSkill], basket: ['-LL model', (x) => -x.summary.llModel] };
const [hName, headline] = HEADLINE[model] || ['-LL Elo', (x) => -x.summary.llElo];
if (fs.existsSync(BASELINE)) {
  const b = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  console.log(`\nvs baseline ${b.savedAt}: ${hName} ${f(headline(b))} → ${f(headline(r))}`
    + `  (Δ ${f(headline(r) - headline(b))}, >0 = better)  n ${b.summary.n} → ${r.summary.n}`);
}
if (flag('save-baseline')) {
  fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
  fs.writeFileSync(BASELINE, JSON.stringify({ savedAt: new Date().toISOString(), ...r }, null, 2));
  console.log(`\nbaseline saved: ${BASELINE}`);
}
