#!/usr/bin/env node
'use strict';
/**
 * auge (Betby) vs Pinnacle fair price, from betby_odds + pinnacle_odds (research, read-only).
 *
 *   node scripts/auge-vs-pinnacle.js                 # upcoming events: latest auge vs latest fair
 *   node scripts/auge-vs-pinnacle.js --close [--days 30]   # started events: auge close/best vs Pinnacle close
 *   options: --min-n 10 (groups shown), --top 15 (largest single edges)
 */
const path = require('path');
const Database = require('better-sqlite3');
const { crossNow, crossClose } = require('../lib/auge-pinnacle-cross');
const { oddsBucket } = require('../public/shadow-metrics');

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const close = process.argv.includes('--close');
const minN = Number(arg('--min-n', 10));
const top = Number(arg('--top', 15));

const db = new Database(path.join(__dirname, '..', process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
const rows = close ? crossClose(db, Date.now(), Number(arg('--days', 30))) : crossNow(db);
const pct = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`);

console.log(`${close ? 'Fechamento' : 'Agora'}: ${rows.length} resultados comparados em ${new Set(rows.map((r) => r.event)).size} jogos`);
const groups = new Map();
for (const r of rows) {
  const k = `${r.sport} · ${r.market.replace(/^(Mapa|Set|Game) \d+/, '$1 N')} · ${oddsBucket(r.augeOdd)}`;
  const g = groups.get(k) || { n: 0, ev: new Set(), edge: 0, pos: 0, best: 0 };
  g.n++; g.ev.add(r.event); g.edge += r.edgePct; g.pos += r.edgePct > 0 ? 1 : 0; g.best += r.bestEdgePct || 0;
  groups.set(k, g);
}
const table = [...groups].filter(([, g]) => g.n >= minN).map(([k, g]) => ({
  grupo: k, n: g.n, jogos: g.ev.size, 'edge médio': pct(g.edge / g.n), '% edge>0': `${Math.round((g.pos / g.n) * 100)}%`,
  ...(close ? { 'melhor preço': pct(g.best / g.n) } : {}),
})).sort((a, b) => parseFloat(b['edge médio']) - parseFloat(a['edge médio']));
console.table(table);
console.log(`\nMaiores edges individuais (${close ? 'preço de fechamento' : 'agora'}):`);
console.table([...rows].sort((a, b) => b.edgePct - a.edgePct).slice(0, top).map((r) => ({
  esporte: r.sport, liga: r.league, jogo: r.event, mercado: `${r.market}${r.line == null ? '' : ' ' + r.line}`,
  lado: r.outcome, auge: r.augeOdd, pinnacle: r.pinOdd ?? '—', 'odd justa': r.fairOdd.toFixed(2),
  edge: pct(r.edgePct),
})));
