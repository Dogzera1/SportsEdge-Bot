#!/usr/bin/env node
'use strict';
/**
 * Review of the lines auge paid above Pinnacle's fair price (lib/svs-lines), read-only.
 *
 *   node scripts/svs-lines-report.js
 *
 * `npm run eval` only sees tips with a result, and most of these leagues have none. This counts every tip whose game
 * started: CLV against Pinnacle's fair close. Pinnacle drops lines the market moved away from, so those get a close
 * estimated from the lines still up (lib/implied-close), and auge's own last price.
 *
 * It opens with the rule on trial (lib/svs-lines RULE): its CLV stays hidden until the counts fixed beforehand, so that
 * nobody stops at a lucky moment.
 */
const path = require('path');
const Database = require('better-sqlite3');
const { fairClose, impliedClose, clvFairPct, pickFromMarketTip } = require('../lib/fair-close');
const { bootstrapMean } = require('../lib/perf-eval');
const { SOURCES, RULE, ruleVerdict } = require('../lib/svs-lines');

const db = new Database(path.join(__dirname, '..', process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
const rows = db.prepare(`SELECT * FROM market_tips_shadow WHERE sport LIKE '%\\_svs' ESCAPE '\\'
  AND COALESCE(archived, 0) = 0 AND julianday(match_start_at) <= julianday('now')`).all().map((r) => {
  const pick = pickFromMarketTip(r), close = fairClose(db, pick);
  const pFair = close.ok ? close.pFair : impliedClose(db, pick);
  const meta = JSON.parse(r.meta_json || '{}');
  const rule = meta.rule?.v === RULE.v ? meta.rule : null;
  return { ...r, rule, estimated: !close.ok && pFair != null,
    ruleClv: rule?.odd && pFair ? clvFairPct(rule.odd, pFair) : null,
    clvAll: pFair ? clvFairPct(r.odd, pFair) : null,
    loose: meta.loose_pair === true, clvFair: close.ok ? clvFairPct(r.odd, close.pFair) : null,
    away: meta.pin_move_30m_pp < -1,
    lineup: meta.mins_to_start >= 40 && meta.mins_to_start <= 90 };
});

const ci = (xs) => {
  const b = bootstrapMean(xs);
  if (!b) return '-';
  return `${b.mean.toFixed(1)}%${b.lo == null ? '' : ` [${b.lo.toFixed(1)}, ${b.hi.toFixed(1)}]`} n=${xs.length}`;
};
const groups = {
  todos: () => true, totais: (r) => r.market === 'totals', handicap: (r) => r.market === 'handicap',
  'EV 3-5%': (r) => r.ev_pct < 5, 'EV 5%+': (r) => r.ev_pct >= 5,
  'nome aproximado': (r) => r.loose, 'nome exato': (r) => !r.loose,
  'Pinnacle se afastando': (r) => r.away, '40-90 min antes': (r) => r.lineup,
};
const STATUS = { collecting: 'em andamento', stopped: 'ENCERRADA na espiada: perde', passed: 'PASSOU', failed: 'NÃO passou' };
const trial = (last) => {
  const marked = rows.filter((r) => r.rule?.near && r.rule.holds && r.rule.last === last);
  const signals = marked.filter((r) => r.ruleClv != null)
    .sort((a, b) => a.rule.checked_at.localeCompare(b.rule.checked_at))
    .map((r) => ({ game: [r.match_start_at, r.team1, r.team2].join('|'), clv: r.ruleClv }));
  const v = ruleVerdict(signals);
  return `${STATUS[v.status]}: ${v.n}/${RULE.decideAt} sinais, ${v.games}/${RULE.minGames} jogos, `
    + `${marked.filter((r) => r.estimated).length} com fechamento estimado, ${marked.length - v.n} sem como estimar`
    + (v.clv ? `, CLV ${v.clv.mean.toFixed(1)}% [${v.clv.lo.toFixed(1)}, ${v.clv.hi.toFixed(1)}]` : '');
};
console.log(`Regra em teste (v${RULE.v}), Pinnacle mexeu por último: ${trial('pinnacle')}`);
console.log(`  comparação, casa mexeu por último: ${trial('book')}`);
console.log(`  tips medidas pela regra: ${rows.filter((r) => r.rule).length}\n`);
console.log(`${rows.length} tips com jogo iniciado (n < 30 não decide nada)\n`);
for (const [name, keep, sport] of SOURCES.flatMap((s) => Object.entries(groups).map((g) => [...g, s.key]))) {
  const g = rows.filter((r) => r.sport === sport && keep(r));
  if (!g.length) continue;
  const settled = g.filter((r) => r.result === 'win' || r.result === 'loss');
  const dropped = g.filter((r) => r.clvFair == null);
  console.log(`${sport} ${name}: n=${g.length}\n  CLV justo, com as retiradas estimadas: ${ci(g.flatMap((r) => r.clvAll ?? []))}`
    + `\n  CLV justo (linha ainda na Pinnacle): ${ci(g.flatMap((r) => r.clvFair ?? []))}`
    + `\n  linha retirada pela Pinnacle: ${dropped.length}, odd vs última da casa: `
    + `${ci(dropped.flatMap((r) => r.clv_pct ?? []))}`
    + `\n  ROI 1u (com placar): ${ci(settled.map((r) => (r.result === 'win' ? r.odd - 1 : -1) * 100))}`);
}
