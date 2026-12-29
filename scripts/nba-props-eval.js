#!/usr/bin/env node
'use strict';
/**
 * node scripts/nba-props-eval.js                        walk-forward check of lib/nba-props-model, one line per season
 * node scripts/nba-props-eval.js --sync 20261001 20261230   loads the box scores of those US days first (ESPN)
 *
 * Every forecast uses only earlier games. Baseline: the player's season average with the same spread. Lines are set
 * around each forecast (no historical Pinnacle prop lines exist before 2026-12-29), so this measures the model, not
 * an edge: the edge is the CLV and ROI of sport 'nba_props' in npm run eval.
 */
const path = require('path');
const Database = require('better-sqlite3');
const { STATS, MIN_GAMES, expectedValue, probOver, createLeague } = require('../lib/nba-props-model');
const { syncDays } = require('../lib/nba-player-stats');

const WARMUP_GAMES = 60;  // league games before a season's forecasts count
const MIN_MINUTES = 20;   // about who Pinnacle lists
const DAY_MS = 86400e3;

function daysBetween(from, to) {
  const ms = (d) => Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`);
  const out = [];
  for (let t = ms(from); t <= ms(to); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ''));
  return out;
}

function evaluate(rows) {
  const byGame = new Map(), history = new Map(), score = {};
  for (const r of rows) (byGame.get(r.event_id) || byGame.set(r.event_id, []).get(r.event_id)).push(r);
  let season = null, league = null, seen = 0;
  for (const game of byGame.values()) {
    if (game[0].season !== season) { season = game[0].season; league = createLeague(); seen = 0; }
    for (const r of seen >= WARMUP_GAMES ? game : []) {
      const games = history.get(r.athlete_id) || [];
      const ownSeason = games.filter((g) => g.season === season);
      if (!r.minutes || ownSeason.length < MIN_GAMES) continue;
      for (const stat of Object.keys(STATS)) {
        const x = expectedValue(games, stat, league.context(r.opp, stat));
        if (x.minutes < MIN_MINUTES) continue;
        const average = Math.max(0.3, ownSeason.reduce((s, g) => s + g[stat], 0) / ownSeason.length);
        const line = Math.floor(x.mean) + 0.5, over = r[stat] > line;
        const loss = (mean) => { const p = probOver(mean, line, STATS[stat]); return -Math.log(over ? p : 1 - p); };
        const s = score[`${season} ${stat}`] = score[`${season} ${stat}`] || { n: 0, model: 0, avg: 0, p: 0, over: 0 };
        s.n++; s.model += loss(x.mean); s.avg += loss(average); s.p += probOver(x.mean, line, STATS[stat]);
        s.over += over ? 1 : 0;
      }
    }
    league.add(game); seen++;
    for (const r of game) {
      if (r.minutes) (history.get(r.athlete_id) || history.set(r.athlete_id, []).get(r.athlete_id)).push(r);
    }
  }
  return Object.entries(score).map(([group, s]) => ({ group, n: s.n, 'log-loss model': (s.model / s.n).toFixed(4),
    'log-loss season average': (s.avg / s.n).toFixed(4), 'P(over) model': `${(100 * s.p / s.n).toFixed(1)}%`,
    'over happened': `${(100 * s.over / s.n).toFixed(1)}%` }));
}

async function main() {
  const db = new Database(path.join(__dirname, '..', process.env.DB_PATH || 'sportsedge.db'));
  db.pragma('busy_timeout = 15000');
  const i = process.argv.indexOf('--sync');
  if (i > 0) console.log(await syncDays(db, daysBetween(process.argv[i + 1], process.argv[i + 2])));
  console.table(evaluate(db.prepare('SELECT * FROM nba_player_games ORDER BY start_at, event_id').all()));
  db.close();
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
