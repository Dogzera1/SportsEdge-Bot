'use strict';

// Migrations 136+137 + ingestCaptureDir: captures on disk → hltv_* tables, idempotent upsert.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { ingestCaptureDir } = require('../lib/hltv-cs-store');

const FIX = path.join(__dirname, 'fixtures', 'hltv');
const WINDOW = { windowStart: '2026-09-10', windowEnd: '2026-12-10' };

function freshDb() {
  const db = new Database(':memory:');
  for (const id of ['136_hltv_cs_tables', '137_hltv_map_results']) migrations.find(m => m.id === id).up(db);
  return db;
}

function captureDir(files, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hltv-'));
  for (const f of files) fs.copyFileSync(path.join(FIX, f), path.join(dir, f));
  for (const [name, body] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

const n = (db, table) => db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c;
const ALL = ['team-maps.json', 'team-map.json', 'map-side.json', 'match-preveto.json'];

module.exports = function (t) {
  t.test('ingest: writes teams, team maps, map side and match', () => {
    const db = freshDb();
    const r = ingestCaptureDir(db, captureDir(ALL), WINDOW);
    t.assert(r.errors.length === 0, JSON.stringify(r.errors));
    t.assert(n(db, 'hltv_teams') === 2, `teams ${n(db, 'hltv_teams')}`);
    t.assert(n(db, 'hltv_team_map_stats') === 2, `team maps ${n(db, 'hltv_team_map_stats')}`);
    t.assert(n(db, 'hltv_map_side_stats') === 1 && n(db, 'hltv_matches') === 1, 'side/match');
    const d2 = db.prepare(`SELECT * FROM hltv_team_map_stats WHERE team_id=9565 AND map='Dust2'`).get();
    t.assert(d2.ct_round_pct === 60 && d2.t_round_pct === 55.2 && d2.pick_pct === 68.4 && d2.pistols_won === 17,
      JSON.stringify(d2));
    t.assert(d2.window_start === '2026-09-10' && d2.window_end === '2026-12-10', 'window');
  });

  t.test('ingest: running twice does not duplicate rows', () => {
    const db = freshDb();
    const dir = captureDir(ALL);
    ingestCaptureDir(db, dir, WINDOW);
    ingestCaptureDir(db, dir, WINDOW);
    t.assert(n(db, 'hltv_team_map_stats') === 2 && n(db, 'hltv_matches') === 1 && n(db, 'hltv_teams') === 2,
      'counts changed on re-ingest');
  });

  t.test('ingest: a broken file goes to errors and the rest is written', () => {
    const db = freshDb();
    const r = ingestCaptureDir(db, captureDir(['map-side.json'], { 'match-bad.json': '{not json' }), WINDOW);
    t.assert(r.errors.length === 1 && r.errors[0].file === 'match-bad.json', JSON.stringify(r.errors));
    t.assert(n(db, 'hltv_map_side_stats') === 1, 'side row missing');
  });
};
