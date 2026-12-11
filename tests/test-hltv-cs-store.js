'use strict';

// Migrations 136+137 + ingestCaptureDir: captures on disk → hltv_* tables, idempotent upsert.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { ingestCaptureDir, recaptureMatch, collectionWindow } = require('../lib/hltv-cs-store');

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

  // Post-veto recapture from the CS Lab button: one match page, into the folder that already holds it.
  const postveto = () => JSON.parse(fs.readFileSync(path.join(FIX, 'match-postveto.json'), 'utf8'));
  function collectionRoot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hltv-root-'));
    const pre = JSON.parse(fs.readFileSync(path.join(FIX, 'match-preveto.json'), 'utf8'));
    pre.url = postveto().url; // same match, before the veto
    for (const day of ['2026-12-03', '2026-12-10']) fs.mkdirSync(path.join(root, day));
    fs.writeFileSync(path.join(root, '2026-12-10', 'match-2400791.json'), JSON.stringify(pre));
    return root;
  }

  t.test('collection window: the 3 months up to the folder day', () => {
    const w = collectionWindow('2026-12-10');
    t.assert(w.windowStart === '2026-09-10' && w.windowEnd === '2026-12-10', JSON.stringify(w));
  });

  t.test('recapture: overwrites the match file in its collection folder and writes the real veto', () => {
    const db = freshDb();
    const root = collectionRoot();
    const r = recaptureMatch(db, root, 2400791, postveto());
    t.assert(r.day === '2026-12-10' && r.errors.length === 0, JSON.stringify(r));
    const saved = JSON.parse(fs.readFileSync(path.join(root, '2026-12-10', 'match-2400791.json'), 'utf8'));
    t.assert(saved.text.includes('1win removed Nuke'), 'file overwritten');
    const m = db.prepare('SELECT veto_json, maps_json FROM hltv_matches WHERE match_id = 2400791').get();
    t.assert(JSON.parse(m.veto_json).length > 0 && JSON.parse(m.maps_json).includes('Cache'), JSON.stringify(m));
  });

  t.test('recapture: rejects another kind, another match and a match never collected', () => {
    const db = freshDb();
    const root = collectionRoot();
    t.assert(recaptureMatch(db, root, 2400791, { kind: 'team-maps', url: '/x', text: '' }).error === 'not_a_match_capture',
      'kind');
    t.assert(recaptureMatch(db, root, 999, postveto()).error === 'wrong_match', 'id mismatch');
    const other = postveto();
    other.url = '/matches/777/a-vs-b';
    t.assert(recaptureMatch(db, root, 777, other).error === 'not_collected', 'never collected');
    t.assert(!fs.existsSync(path.join(root, '2026-12-03', 'match-777.json')), 'nothing written');
  });
};
