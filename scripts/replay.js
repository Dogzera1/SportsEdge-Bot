#!/usr/bin/env node
'use strict';
/**
 * npm run replay -- <football|cs|valorant|dota2|basket> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--min-n 20] [--save-baseline]
 *   [--json]
 *   football: [--fold-days 7] [--years-back N] [--min-games N]
 *   cs/valorant/dota2: [--k-base N] [--k-min N] [--k-scale N] [--min-games N]
 *   basket: [--model current|ratings|both] [--tune-to YYYY-MM-DD] [--half-life N --lambda N] [--min-games N]
 *     [--elo-home N: winner model with the Elo rebuilt at that home edge, next to production's]
 *     NBA margin/total market model (lib/basket-trained) vs the opponent-adjusted candidate (lib/basket-ratings),
 *     and vs Pinnacle's main spread where logged
 *
 * Walk-forward replay of a production model (lib/model-replay): every prediction sees only the past.
 * Run before and after a model change (--save-baseline before); the diff is the verdict. Read-only on the DB.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { replayFootball, replayEsportsElo, replayBasket, replayBasketWinner } = require('../lib/model-replay');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const num = (name) => (opt(name) == null ? undefined : Number(opt(name)));
const flag = (name) => args.includes(`--${name}`);

const ROOT = path.join(__dirname, '..');
const DB_PATH = (process.env.DB_PATH || path.join(ROOT, 'sportsedge.db')).trim();
const model = args[0];
if (!['football', 'cs', 'valorant', 'dota2', 'basket'].includes(model)) {
  console.error('usage: npm run replay -- <football|cs|valorant|dota2|basket> [options]');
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
  const ratings = { halfLifeDays: num('half-life'), lambda: num('lambda'), minGames: num('min-games') };
  // The candidate's half-life/λ are tuned on games before --tune-to; the evaluation window starts after it.
  const window = { fromIso: opt('from', '2025-08-01'), toIso: opt('to', new Date().toISOString()), params };
  return {
    ...replayBasket(db, { ...window, model: opt('model', 'both'), ratings, tuneToIso: opt('tune-to', '2025-08-01') }),
    winner: replayBasketWinner(db, { ...window, eloHomeAdv: num('elo-home') }),
  };
}

function printBasket(r) {
  const names = Object.keys(r.models);
  const cols = (fn, d = 4) => names.map((k) => f(fn(r.models[k]), d).padStart(10)).join('');
  const line = (label, fn, d) => console.log(`  ${label.padEnd(30)}${cols(fn, d)}`);
  const cur = r.models.current?.params, rat = r.models.ratings?.params;
  console.log(`basket market model replay ${r.window.fromIso.slice(0, 10)}..${r.window.toIso.slice(0, 10)}`
    + ` (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  if (cur) console.log(`current: rolling ${cur.rolling}, home edge ${cur.homeAdvPts} pts, σ fixed 13/18`);
  if (rat) {
    const fit = rat.lastFit || {};
    console.log(`ratings: half-life ${rat.halfLifeDays}d, λ ${rat.lambda}; last fit home edge ${f(fit.hca, 2)} pts,`
      + ` b2b own ${f(fit.b2bOwn, 2)} opp ${f(fit.b2bOpp, 2)}`);
    const tu = r.models.ratings.tuning;
    if (tu) {
      console.log(`  tuned on games before ${tu.toIso} by margin RMSE (n=${tu.best.n}):`);
      for (const x of tu.table) {
        console.log(`    hl ${String(x.halfLifeDays).padStart(3)}  λ ${String(x.lambda).padStart(2)}`
          + `  rmse ${f(x.rmse, 3)}${x === tu.best ? '  <' : ''}`);
      }
    }
  }
  const c = r.coverage;
  console.log(`coverage: ${c.compared}/${c.inWindow} games in the window scored by every model`
    + ` (${names.map((k) => `${k} ${c.predicted[k]}`).join(', ')})\n`);
  console.log(`  ${''.padEnd(30)}${names.map((k) => k.padStart(10)).join('')}`);
  const s = (k) => (m) => m.summary[k];
  line('P(home win) log-loss', s('llModel'));
  line('  home base rate log-loss', s('llBase'));
  line('P(home win) Brier', s('brModel'));
  line('ECE', s('ece'));
  for (const k of ['margin', 'total']) {
    line(`${k} MAE`, (m) => m.summary[k].mae, 2);
    line(`${k} bias (pred − actual)`, (m) => m.summary[k].bias, 2);
    line(`${k} realized σ (rmse)`, (m) => m.summary[k].rmse, 2);
    line(`${k} model σ (mean)`, (m) => m.summary[k].sigmaModel, 2);
    line(`${k} inside 50% interval`, (m) => m.summary[k].in50, 3);
    line(`${k} inside 80% interval`, (m) => m.summary[k].in80, 3);
  }
  if (r.paired) {
    const pr = r.paired;
    console.log(`\npaired log-loss current − ratings: ${f(pr.llDiff)} ± ${f(pr.se)} (se; >0 = ratings better),`
      + ` ratings better on ${(pr.bBetterShare * 100).toFixed(0)}% of ${pr.n} games`);
  }
  console.log('\ncalibration P(home win), per model: bin  n  mean p  hit rate');
  for (const k of names) {
    console.log(`  ${k}`);
    for (const b of r.models[k].calibration) {
      const bin = `${b.lo.toFixed(1)}-${b.hi.toFixed(1)}`;
      console.log(`    ${bin}  ${String(b.n).padStart(5)}  ${f(b.meanP, 3)}  ${f(b.hitRate, 3)}`);
    }
  }
  console.log('\nper season (last = current season): n  LL model  LL base  margin MAE  bias  rmse  in80');
  for (const k of names) {
    for (const [season, v] of Object.entries(r.models[k].bySeason)) {
      console.log(`  ${k.padEnd(8)} ${season}  ${String(v.n).padStart(5)}  ${f(v.llModel)}  ${f(v.llBase)}`
        + `  ${f(v.margin.mae, 2)}  ${f(v.margin.bias, 2)}  ${f(v.margin.rmse, 2)}  ${f(v.margin.in80, 3)}`);
    }
  }
  const mk = c.market;
  const n = r.models[names[0]].market.n;
  console.log(`\nvs Pinnacle main spread at start (n=${n}${n < minN ? ', no decision' : ''};`
    + ` no matchup ${mk.noMatchup}, no spread ${mk.noSpread}, pushes ${mk.pushes})`);
  for (const k of names) {
    const m = r.models[k].market;
    console.log(`${k}: P(home covers) LL model ${f(m.llModel)}  market ${f(m.llMkt)}   Brier ${f(m.brModel)}`
      + ` vs ${f(m.brMkt)}; μ vs line mean |gap| ${f(m.meanAbsGapPts, 2)} pts;`
      + ` MAE vs result model ${f(m.maeModel, 2)}  Pinnacle ${f(m.maeMkt, 2)}`);
    printBlend(m.blend);
  }
  printBasketWinner(r.winner);
}

function printBasketWinner({ eloHomeAdv, models }) {
  const seasons = Object.keys(models.production.bySeason);
  const own = eloHomeAdv.candidate == null ? '' : `, candidate ${eloHomeAdv.candidate}`;
  console.log(`\nwinner model (n=${models.production.n}, home won ${f(models.production.homeWon, 3)};`
    + ` Elo home edge ${eloHomeAdv.production}${own})`);
  console.log(`  ${'model'.padEnd(12)}log-loss  gain vs production ± se   mean p   ECE`
    + `   log-loss ${seasons.join(' / ')}`);
  for (const [k, m] of Object.entries(models)) {
    console.log(`  ${k.padEnd(12)}${f(m.ll)}    ${f(m.gain).padStart(7)} ± ${f(m.gainSe)}`
      + `          ${f(m.meanP, 3)}   ${f(m.ece, 3)}`
      + `   ${seasons.map((s) => f(m.bySeason[s].ll)).join(' / ')}`);
  }
  const mk = models.production.market;
  console.log(`  vs Pinnacle moneyline at start (n=${mk.n}): market ${f(mk.llMkt)}  `
    + Object.entries(models).map(([k, m]) => `${k} ${f(m.market.ll)}`).join('  '));
  printBlend(mk.blend);
}

const RUN = { football: runFootball, cs: runEsports, valorant: runEsports, dota2: runEsports, basket: runBasket };
const PRINT = { football: printFootball, cs: printEsports, valorant: printEsports, dota2: printEsports,
  basket: printBasket };
const r = RUN[model]();
if (flag('json')) { process.stdout.write(JSON.stringify(r, null, 2)); process.exit(0); }
PRINT[model](r);

// The comparable number per model: log-loss skill vs market (football), Elo log-loss (esports) and P(home win)
// log-loss per basket model, negated so higher = better.
const [hName, headline] = model === 'football'
  ? ['skill', (x) => x.summary.llSkill] : ['-LL Elo', (x) => -x.summary.llElo];
if (fs.existsSync(BASELINE)) {
  const b = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  if (model === 'basket') {
    for (const [k, m] of Object.entries(r.models)) {
      const old = b.models?.[k];
      if (!old) continue;
      console.log(`\nvs baseline ${b.savedAt} (${k}): -LL model ${f(-old.summary.llModel)} → ${f(-m.summary.llModel)}`
        + `  (Δ ${f(old.summary.llModel - m.summary.llModel)}, >0 = better)  n ${old.summary.n} → ${m.summary.n}`);
    }
  } else {
    console.log(`\nvs baseline ${b.savedAt}: ${hName} ${f(headline(b))} → ${f(headline(r))}`
      + `  (Δ ${f(headline(r) - headline(b))}, >0 = better)  n ${b.summary.n} → ${r.summary.n}`);
  }
}
if (flag('save-baseline')) {
  fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
  fs.writeFileSync(BASELINE, JSON.stringify({ savedAt: new Date().toISOString(), ...r }, null, 2));
  console.log(`\nbaseline saved: ${BASELINE}`);
}
