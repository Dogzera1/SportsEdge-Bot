'use strict';

// CS Lab history: team-matches parser, hltv_map_results ingest (migration 137) and the incremental window.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { parseTeamMatches } = require('../lib/hltv-parse');
const { ingestCaptureDir } = require('../lib/hltv-cs-store');
const { historyStarts } = require('../scripts/cs-hltv-targets');

const FIX = path.join(__dirname, 'fixtures', 'hltv');
const WINDOW = { windowStart: '2026-09-11', windowEnd: '2026-12-11' };
const furia = () => JSON.parse(fs.readFileSync(path.join(FIX, 'team-matches.json'), 'utf8'));

function freshDb() {
  const db = new Database(':memory:');
  for (const id of ['136_hltv_cs_tables', '137_hltv_map_results']) migrations.find(m => m.id === id).up(db);
  return db;
}

function dirWith(caps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hltv-hist-'));
  caps.forEach((c, i) => fs.writeFileSync(path.join(dir, `team-matches-${i}.json`), JSON.stringify(c)));
  return dir;
}

// The same NaVi Mirage map as seen from NaVi's own page (reversed sides).
const naviPage = () => ({ kind: 'team-matches', url: '/stats/teams/matches/4608/natus-vincere',
  capturedAt: '2026-12-11T12:00:00.000Z', links: [],
  text: 'E|0|PGL Major Singapore 2026\nM|03/12/26|245507|8297|furia|FURIA|Mirage|2|13|L|0' });

module.exports = function (t) {
  t.test('parseTeamMatches: real page', () => {
    const r = parseTeamMatches(furia());
    t.assert(r.teamId === 8297 && r.teamSlug === 'furia' && r.rows.length === 7, JSON.stringify(r).slice(0, 200));
    const d2 = r.rows.find(x => x.mapstatsId === 245700);
    t.assert(d2.playedOn === '2026-12-04' && d2.oppId === 10621 && d2.oppName === '1win' && d2.map === 'Dust2'
      && d2.roundsTeam === 13 && d2.roundsOpp === 6 && d2.event === 'PGL Major Singapore 2026', JSON.stringify(d2));
  });

  t.test('parseTeamMatches: W/L disagreeing with the score throws', () => {
    const cap = furia();
    cap.text = cap.text.replace('|Dust2|13|6|W|', '|Dust2|13|6|L|');
    let msg = '';
    try { parseTeamMatches(cap); } catch (e) { msg = e.message; }
    t.assert(msg === 'W/L mismatch at mapstatsid 245700', msg);
  });

  t.test('parseTeamMatches: row without opponent link keeps oppId null', () => {
    const cap = furia();
    cap.text = cap.text.replace('|245700|10621|1win|1win|', '|245700|||Old Team|');
    const row = parseTeamMatches(cap).rows.find(x => x.mapstatsId === 245700);
    t.assert(row.oppId === null && row.oppSlug === null && row.oppName === 'Old Team', JSON.stringify(row));
  });

  t.test('ingest: same mapstatsid from both pages → one row; re-ingest keeps one, no errors', () => {
    const db = freshDb();
    const dir = dirWith([furia(), naviPage()]);
    const r1 = ingestCaptureDir(db, dir, WINDOW);
    const r2 = ingestCaptureDir(db, dir, WINDOW);
    t.assert(r1.errors.length === 0 && r2.errors.length === 0, JSON.stringify(r1.errors.concat(r2.errors)));
    t.assert(r1.mapResults === 2, `mapResults ${r1.mapResults}`);
    const rows = db.prepare('SELECT * FROM hltv_map_results WHERE mapstats_id = 245507').all();
    t.assert(rows.length === 1, `rows ${rows.length}`);
    t.assert(db.prepare('SELECT COUNT(*) c FROM hltv_map_results').get().c === 7, 'total rows');
  });

  t.test('ingest: history_until = capture date; opponents are not added to hltv_teams', () => {
    const db = freshDb();
    ingestCaptureDir(db, dirWith([furia()]), WINDOW);
    const teams = db.prepare('SELECT team_id, slug, history_until FROM hltv_teams').all();
    t.assert(teams.length === 1 && teams[0].team_id === 8297 && teams[0].history_until === '2026-12-11',
      JSON.stringify(teams));
    const row = db.prepare('SELECT * FROM hltv_map_results WHERE mapstats_id = 245700').get();
    t.assert(row.team_a_id === 8297 && row.team_b_id === 10621 && row.rounds_a === 13 && row.rounds_b === 6
      && row.played_on === '2026-12-04', JSON.stringify(row));
  });

  t.test('historyStarts: known team → history_until − 1 day; unknown → 6 months back', () => {
    const db = freshDb();
    db.prepare("INSERT INTO hltv_teams (team_id, slug, history_until) VALUES (8297, 'furia', '2026-12-11')").run();
    const r = historyStarts(db, [{ id: 8297, slug: 'furia' }, { id: 4608, slug: 'natus-vincere' }], '2026-12-11');
    t.assert(r[0].historyStart === '2026-12-10' && r[1].historyStart === '2026-06-11', JSON.stringify(r));
  });
};
