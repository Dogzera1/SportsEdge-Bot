#!/usr/bin/env node
'use strict';
/**
 * Review of the lines auge paid above Pinnacle's fair price (lib/svs-lines), read-only.
 *
 *   node scripts/svs-lines-report.js
 *
 * `npm run eval` only sees tips with a result, and most of these leagues have none. This counts every tip whose game
 * started: CLV against Pinnacle's fair close, and for the lines Pinnacle dropped before kickoff (no close, the source
 * of the bias) auge's own last price.
 */
const path = require('path');
const Database = require('better-sqlite3');
const { fairClose, clvFairPct, pickFromMarketTip } = require('../lib/fair-close');
const { bootstrapMean } = require('../lib/perf-eval');
const { SOURCES } = require('../lib/svs-lines');

const db = new Database(path.join(__dirname, '..', process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
const rows = db.prepare(`SELECT * FROM market_tips_shadow WHERE sport LIKE '%\\_svs' ESCAPE '\\'
  AND COALESCE(archived, 0) = 0 AND julianday(match_start_at) <= julianday('now')`).all().map((r) => {
  const close = fairClose(db, pickFromMarketTip(r));
  const meta = JSON.parse(r.meta_json || '{}');
  return { ...r, loose: meta.loose_pair === true, clvFair: close.ok ? clvFairPct(r.odd, close.pFair) : null, away: meta.pin_move_30m_pp < -1,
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
console.log(`${rows.length} tips com jogo iniciado (n < 30 não decide nada)\n`);
for (const [name, keep, sport] of SOURCES.flatMap((s) => Object.entries(groups).map((g) => [...g, s.key]))) {
  const g = rows.filter((r) => r.sport === sport && keep(r));
  if (!g.length) continue;
  const settled = g.filter((r) => r.result === 'win' || r.result === 'loss');
  const dropped = g.filter((r) => r.clvFair == null);
  console.log(`${sport} ${name}: n=${g.length}\n  CLV justo (linha ainda na Pinnacle): ${ci(g.flatMap((r) => r.clvFair ?? []))}`
    + `\n  linha retirada pela Pinnacle: ${dropped.length}, odd vs última da casa: `
    + `${ci(dropped.flatMap((r) => r.clv_pct ?? []))}`
    + `\n  ROI 1u (com placar): ${ci(settled.map((r) => (r.result === 'win' ? r.odd - 1 : -1) * 100))}`);
}
