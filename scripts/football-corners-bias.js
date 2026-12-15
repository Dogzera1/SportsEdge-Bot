#!/usr/bin/env node
'use strict';
/**
 * Does Pinnacle price football corners well? Research, read-only: its closing corners lines
 * (pinnacle_events "Team (Corners)" + pinnacle_odds, from the 15-min snapshot) against the corners
 * each side won (match_results.result_meta_json.corners, from the ESPN sync). No model of ours:
 * the de-vigged closing price is the forecast; a group whose hit rate sits off its fair price,
 * consistently, is a bias worth a strategy.
 *
 *   node scripts/football-corners-bias.js [--min-n 20]
 * Full-time .5 lines only (no push). One "main" line per event and market (fair closest to 50%)
 * keeps the headline rows independent; the all-lines rows are correlated within an event.
 */
const path = require('path');
const { devigTwoWay } = require('../lib/edge-shrink');
const { pairOrientation } = require('../lib/football-poisson-trained');

const strip = (s) => String(s || '').replace(/\s*\(Corners\)\s*$/, '');
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function closingPrices(db, matchupId, startAt) {
  return db.prepare(`SELECT type, line, side, odd FROM pinnacle_odds WHERE rowid IN (
      SELECT MAX(rowid) FROM pinnacle_odds WHERE matchup_id = ? AND period = 0 AND captured_at <= ?
      GROUP BY type, line, side)`).all(matchupId, startAt);
}

function findCorners(db, home, away, startAt) {
  const t = Date.parse(startAt);
  const rows = db.prepare(`SELECT team1, team2, result_meta_json FROM match_results
    WHERE game = 'football' AND resolved_at BETWEEN ? AND ?
      AND json_valid(result_meta_json) AND json_extract(result_meta_json, '$.corners') IS NOT NULL`)
    .all(sqlTime(t - 12 * 3600e3), sqlTime(t + 12 * 3600e3));
  for (const r of rows) {
    const o = pairOrientation(home, away, r.team1, r.team2);
    if (!o) continue;
    const c = JSON.parse(r.result_meta_json).corners;
    return o === 'direct' ? { home: c.home, away: c.away } : { home: c.away, away: c.home };
  }
  return null;
}

/** One row per priced side of each full-time .5 corners line of a finished, matched event. */
function cornersBiasRows(db, { nowMs = Date.now() } = {}) {
  const events = db.prepare(`SELECT matchup_id, league, home, away, start_at FROM pinnacle_events
    WHERE sport = 'football' AND home LIKE '% (Corners)' AND start_at < ?`).all(new Date(nowMs).toISOString());
  const out = [];
  let unmatched = 0;
  for (const e of events) {
    const home = strip(e.home), away = strip(e.away);
    const c = findCorners(db, home, away, e.start_at);
    if (!c) { unmatched++; continue; }
    const px = new Map(closingPrices(db, e.matchup_id, e.start_at)
      .map(p => [`${p.type}|${p.line}|${p.side}`, p.odd]));
    const event = `${home} vs ${away}`;
    const league = String(e.league || '').replace(/\s*Corners\s*$/, '');
    const lines = [];
    for (const [k, oddA] of px) {
      const [type, lineS, side] = k.split('|');
      const line = Number(lineS);
      if (!Number.isFinite(line) || Math.abs(line * 2) % 2 !== 1) continue;
      if (type === 'total' && side === 'over') {
        const oddB = px.get(`total|${lineS}|under`);
        const fair = devigTwoWay(oddA, oddB);
        if (fair == null) continue;
        const over = c.home + c.away > line;
        lines.push([{ kind: 'total', side: 'over', line, fair, odd: oddA, won: over },
          { kind: 'total', side: 'under', line, fair: 1 - fair, odd: oddB, won: !over }]);
      } else if (type === 'spread' && side === 'home') {
        const oddB = px.get(`spread|${-line}|away`);
        const fair = devigTwoWay(oddA, oddB);
        if (fair == null) continue;
        const homeCovers = c.home - c.away + line > 0;
        lines.push([{ kind: 'spread', side: 'home', line, fair, odd: oddA, won: homeCovers },
          { kind: 'spread', side: 'away', line: -line, fair: 1 - fair, odd: oddB, won: !homeCovers }]);
      }
    }
    for (const kind of ['total', 'spread']) {
      const mine = lines.filter(([a]) => a.kind === kind);
      const dist = (l) => Math.abs(l[0].fair - 0.5);
      const main = mine.reduce((best, l) => (!best || dist(l) < dist(best) ? l : best), null);
      for (const l of mine) for (const r of l) out.push({ event, league, ...r, isMain: l === main });
    }
  }
  return { rows: out, events: events.length, unmatched };
}

function summarize(rows) {
  const n = rows.length;
  const fair = rows.reduce((s, r) => s + r.fair, 0) / n;
  const hit = rows.filter(r => r.won).length / n;
  const roi = rows.reduce((s, r) => s + (r.won ? r.odd - 1 : -1), 0) / n;
  const z = (hit - fair) / Math.sqrt(Math.max(1e-9, fair * (1 - fair) / n));
  return { n, fair, hit, roi, z };
}

module.exports = { cornersBiasRows, summarize };

if (require.main === module) {
  const Database = require('better-sqlite3');
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const minN = Number(arg('--min-n', 20));
  const db = new Database(path.join(__dirname, '..', process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
  const { rows, events, unmatched } = cornersBiasRows(db);
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const line = (label, g) => console.log(`${label.padEnd(44)} n=${String(g.n).padStart(4)}  justo ${pct(g.fair)}  `
    + `acertou ${pct(g.hit)}  ROI fech. ${g.roi >= 0 ? '+' : ''}${pct(g.roi)}  z ${g.z.toFixed(2)}`);
  console.log(`${events} jogos de escanteio terminados; ${unmatched} sem resultado de escanteios; `
    + `${new Set(rows.map(r => r.event)).size} comparados`);
  const group = (title, list, keyOf) => {
    const m = new Map();
    for (const r of list) { const k = keyOf(r); m.set(k, [...(m.get(k) || []), r]); }
    console.log(`\n${title}`);
    for (const [k, g] of [...m].sort((a, b) => b[1].length - a[1].length)) if (g.length >= minN) line(k, summarize(g));
  };
  const main = rows.filter(r => r.isMain);
  group('Linha principal por mercado e lado', main, r => `${r.kind} ${r.side}`);
  group('Linha principal por liga e lado', main, r => `${r.league} · ${r.kind} ${r.side}`);
  group('Todas as linhas por mercado, lado e linha (correlacionadas)', rows, r => `${r.kind} ${r.side} ${r.line}`);
}
