#!/usr/bin/env node
'use strict';
/**
 * npm run eval -- [--days 30] [--since YYYY-MM-DD] [--real-only] [--min-n 5] [--save-baseline] [--json] [--auge]
 *   --auge: also judge every pick at the auge price it had when sent (the book the user bets on).
 *
 * Standard evaluation of settled tips + market tips (lib/perf-eval): per segment n, hit vs mean p, Brier,
 * flat ROI and CLV vs the de-vigged Pinnacle close with 95% intervals, and a verdict. Compares with
 * eval/baseline.json when present. Tips auge did not pay (study only) are in their own "-study" segments; --save-baseline overwrites it. Read-only on the DB.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { loadRows, evaluate, augeReport, diffBaseline } = require('../lib/perf-eval');
const { loadVetoes, vetoReport, VETO_REASONS } = require('../lib/tip-veto');

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const flag = (name) => args.includes(`--${name}`);

const ROOT = path.join(__dirname, '..');
const DB_PATH = (process.env.DB_PATH || path.join(ROOT, 'sportsedge.db')).trim();
const BASELINE = path.join(ROOT, 'eval', 'baseline.json');

const days = Number(opt('days', 30));
const sinceIso = opt('since') ? new Date(`${opt('since')}T00:00:00Z`).toISOString()
  : new Date(Date.now() - days * 86400e3).toISOString();
const minN = Number(opt('min-n', 5));

const db = new Database(DB_PATH, { readonly: true });
let rows = loadRows(db, { sinceIso, auge: flag('auge') });
if (flag('real-only')) rows = rows.filter((r) => !r.shadow);
const result = evaluate(rows);

const reasons = {};
for (const r of rows) reasons[r.fairReason] = (reasons[r.fairReason] || 0) + 1;

if (flag('json')) {
  process.stdout.write(JSON.stringify({ sinceIso, n: rows.length, fairCloseCoverage: reasons, segments: result }, null, 2));
  process.exit(0);
}

const pct = (x, d = 1) => (x == null ? '   -  ' : `${x >= 0 ? '+' : ''}${x.toFixed(d)}`);
const ci = (m) => (m && m.lo != null ? `[${pct(m.lo, 0)},${pct(m.hi, 0)}]` : '');
console.log(`Eval since ${sinceIso.slice(0, 10)} — ${rows.length} settled rows${flag('real-only') ? ' (real only)' : ''}`);
const study = rows.filter((r) => r.study).length;
console.log(`${study} só de estudo (a auge não pagava), nos segmentos "-study"; as enviadas antes de 30/12 14:54Z foram`
  + ' julgadas depois, pelo preço da auge na hora do envio');
console.log(`CLV fair coverage: ${Object.entries(reasons).map(([k, v]) => `${k}=${v}`).join(' ')}`);
const doubtful = rows.filter((r) => r.withdrawalUnknown).length;
if (doubtful) {
  console.log(`${doubtful} fechamentos são de jogos antes de 21/12: podem usar uma linha que a Pinnacle já tinha retirado`);
}
console.log();
const header = 'segment'.padEnd(58) + '   n  hit%  p%   brier   ROI% [95%]        CLVfair% [95%] cov  verdict';
console.log(header);
for (const [k, s] of Object.entries(result)) {
  if (s.n < minN && !k.startsWith('TOTAL')) continue;
  console.log(k.padEnd(58).slice(0, 58)
    + String(s.n).padStart(5)
    + (s.hitRate == null ? '   -  ' : (s.hitRate * 100).toFixed(0).padStart(6))
    + (s.meanP == null ? '   - ' : (s.meanP * 100).toFixed(0).padStart(5))
    + (s.brier == null ? '     -  ' : s.brier.toFixed(3).padStart(8))
    + `  ${pct(s.roi?.mean).padStart(6)} ${ci(s.roi).padEnd(12)}`
    + `  ${pct(s.clv?.mean).padStart(6)} ${ci(s.clv).padEnd(12)}`
    + `${(s.clvCoverage * 100).toFixed(0).padStart(4)}%  ${s.verdict}`);
}

if (flag('auge')) {
  console.log('\nNa auge (preço da auge no envio; feed só pré-jogo). ROI rec = na odd registrada, ROI auge = mesmas tips'
    + ' na odd da auge; passa = EV>0 na odd da auge:');
  console.log('grupo'.padEnd(30) + '    n  auge  odd auge vs reg   ROI rec   ROI auge [95%]     CLVfair@auge   EV@auge'
    + '  passa  ROI passa   sem preço');
  for (const [k, a] of Object.entries(augeReport(rows))) {
    const why = Object.entries(a.reasons).map(([r, n]) => `${r}=${n}`).join(' ');
    console.log(k.padEnd(30).slice(0, 30) + String(a.n).padStart(5) + String(a.priced).padStart(6)
      + `   ${pct(a.priceVsRecordedPct).padStart(13)}%`
      + `  ${pct(a.roiRecorded?.mean).padStart(7)}  ${pct(a.roiAuge?.mean).padStart(7)} ${ci(a.roiAuge).padEnd(12)}`
      + `  ${pct(a.clvAuge?.mean).padStart(6)} ${ci(a.clvAuge).padEnd(10)}`
      + `  ${pct(a.evAugeMean).padStart(6)}  ${String(a.pass).padStart(5)}  ${pct(a.roiAugePass?.mean).padStart(8)}   ${why}`);
  }
}

// Human vetoes (/veto on a tip DM): do the tips the admin judged bad actually do worse than the rest?
const vetoes = loadVetoes(db);
if (vetoes.size) {
  const v = vetoReport(rows, vetoes);
  const line = (name, s) => `  ${name.padEnd(34).slice(0, 34)} n=${String(s.n).padStart(4)}  ROI ${pct(s.roi?.mean).padStart(6)} ${ci(s.roi).padEnd(12)}`
    + `  CLVfair ${pct(s.clv?.mean).padStart(6)} ${ci(s.clv)}`;
  console.log(`\nVetos humanos (${vetoes.size} registrados; liquidados no período abaixo). Acerto = vetadas piores que o resto:`);
  console.log(line('vetadas (todas)', v.vetoed));
  for (const [k, s] of Object.entries(v.byReason)) console.log(line(`  ${VETO_REASONS[k] || k}`, s));
  console.log(line('não vetadas (mesmos esportes)', v.rest));
}

if (fs.existsSync(BASELINE)) {
  const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  const diffs = diffBaseline(result, base.segments).filter((d) => d.n[1] >= minN);
  console.log(`\nvs baseline ${base.savedAt} (since ${base.sinceIso.slice(0, 10)}):`);
  for (const d of diffs) {
    if (d.roi == null && d.clv == null) continue;
    console.log(`  ${d.key.padEnd(56).slice(0, 56)} n ${d.n[0]}→${d.n[1]}  ROI ${pct(d.roi)}pp  CLV ${pct(d.clv)}pp`
      + `  Brier ${d.brier == null ? '-' : pct(d.brier, 3)}  ${d.verdict[0]}→${d.verdict[1]}`);
  }
}
if (flag('save-baseline')) {
  fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
  fs.writeFileSync(BASELINE, JSON.stringify({ savedAt: new Date().toISOString(), sinceIso, segments: result }, null, 2));
  console.log(`\nbaseline saved: ${BASELINE}`);
}
