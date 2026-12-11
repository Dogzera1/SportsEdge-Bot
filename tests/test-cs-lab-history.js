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
const { teamMatches } = require('../scripts/cs-hltv-unpack');
const { groupSeries, historyView, matchView } = require('../lib/cs-analysis');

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

  t.test('parseTeamMatches: a row without mapstatsid, date or score throws (NULL PK would duplicate)', () => {
    for (const bad of ['M||245700|', 'M|04/12/26||', 'M|4/12/26|245700|']) {
      const cap = furia();
      cap.text = cap.text.replace('M|04/12/26|245700|', bad);
      let msg = '';
      try { parseTeamMatches(cap); } catch (e) { msg = e.message; }
      t.assert(msg.startsWith('malformed row'), `${bad} → ${msg}`);
    }
    const cap = furia();
    cap.text = cap.text.replace('|Dust2|13|6|W|', '|Dust2|||-|');
    let msg = '';
    try { parseTeamMatches(cap); } catch (e) { msg = e.message; }
    t.assert(msg.startsWith('malformed row'), msg);
  });

  t.test('parseTeamMatches: current wire has no oppSlug field; saved old-format files still parse the same', () => {
    const old = furia();
    const cur = { ...old, text: old.text.split('\n')
      .map(l => (l.startsWith('M|') ? l.split('|').filter((x, i) => i !== 4).join('|') : l)).join('\n') };
    const strip = r => r.rows.map(({ oppSlug, ...x }) => x);
    t.assert(JSON.stringify(strip(parseTeamMatches(cur))) === JSON.stringify(strip(parseTeamMatches(old))),
      JSON.stringify(parseTeamMatches(cur).rows[0]));
  });

  t.test('parseTeamMatches: row without opponent link keeps oppId null', () => {
    const cap = furia();
    cap.text = cap.text.replace('|245700|10621|1win|1win|', '|245700|||Old Team|');
    const row = parseTeamMatches(cap).rows.find(x => x.mapstatsId === 245700);
    t.assert(row.oppId === null && row.oppName === 'Old Team', JSON.stringify(row));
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

  // --- read model ---------------------------------------------------------------------------------------------
  const NOW = Date.parse('2026-12-11T12:00:00Z');
  let msid = 1;
  const put = (db, playedOn, a, b, map, ra, rb, event = 'Ev') => db.prepare(`INSERT INTO hltv_map_results
    (mapstats_id, played_on, team_a_id, team_a_name, team_b_id, team_b_name, map, rounds_a, rounds_b, event)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(msid++, playedOn, a, `T${a}`, b, b == null ? 'Old' : `T${b}`, map, ra, rb, event);
  const row = (playedOn, oppId, map, rf, ra, event = 'Ev') => ({
    playedOn, oppId, oppName: `T${oppId}`, event, map, rf, ra });

  t.test('groupSeries: same opp+event within 1 day → one series; a 2-day gap → two', () => {
    const s = groupSeries([row('2026-12-01', 2, 'Dust2', 13, 5), row('2026-12-02', 2, 'Mirage', 9, 13),
      row('2026-12-02', 2, 'Nuke', 13, 11), row('2026-12-04', 2, 'Inferno', 13, 3)]);
    t.assert(s.length === 2, `series ${s.length}`);
    t.assert(s[0].mapsWon === 2 && s[0].mapsLost === 1 && s[0].won === true && s[0].maps.length === 3
      && s[0].start === '2026-12-01' && s[0].end === '2026-12-02', JSON.stringify(s[0]));
    t.assert(s[1].maps.length === 1 && s[1].won === true, JSON.stringify(s[1]));
  });

  t.test('historyView: overtime counts 16-14 not 13-11; avgMargin; last5 newest first', () => {
    const db = freshDb();
    put(db, '2026-12-01', 1, 3, 'Dust2', 16, 14);
    put(db, '2026-12-03', 1, 4, 'Dust2', 13, 11);
    put(db, '2026-12-05', 5, 1, 'Dust2', 13, 7); // team 1 on side b: lost 7-13
    const d = historyView(db, 1, 2, { now: NOW }).maps.Dust2.t1;
    t.assert(d.n === 3 && d.otPct === 33.3 && d.avgTotal === 24.7, JSON.stringify(d));
    t.assert(d.avgMargin === -0.7, `margin ${d.avgMargin}`); // (2 + 2 − 6) / 3
    t.assert(d.last5[0].playedOn === '2026-12-05' && d.last5[0].won === false && d.last5[0].rf === 7
      && d.last5[0].oppName === 'T5', JSON.stringify(d.last5[0]));
  });

  t.test('historyView: h2h only between the two ids, from team1 perspective', () => {
    const db = freshDb();
    put(db, '2026-12-01', 2, 1, 'Nuke', 13, 8);
    put(db, '2026-12-01', 2, 1, 'Ancient', 10, 13);
    put(db, '2026-12-01', 2, 1, 'Mirage', 13, 4);
    put(db, '2026-12-02', 1, 3, 'Nuke', 13, 0);
    const v = historyView(db, 1, 2, { now: NOW });
    t.assert(v.h2h.length === 1 && v.h2h[0].mapsWon === 1 && v.h2h[0].mapsLost === 2 && v.h2h[0].won === false,
      JSON.stringify(v.h2h));
    t.assert(v.maps.Nuke.h2h.length === 1 && v.maps.Nuke.h2h[0].rf === 8 && v.maps.Nuke.h2h[0].won === false,
      JSON.stringify(v.maps.Nuke.h2h));
  });

  t.test('historyView: months=1 drops a row from 2 months ago; months=7 behaves as 6', () => {
    const db = freshDb();
    put(db, '2026-10-05', 1, 3, 'Dust2', 13, 5);
    put(db, '2026-12-05', 1, 3, 'Dust2', 13, 6);
    t.assert(historyView(db, 1, 2, { now: NOW, months: 1 }).maps.Dust2.t1.n === 1, 'months=1');
    const v = historyView(db, 1, 2, { now: NOW, months: 7 });
    t.assert(v.months === 6 && v.maps.Dust2.t1.n === 2, `months=${v.months}`);
  });

  t.test('historyView: team without history → empty form/h2h/maps, coverage null', () => {
    const v = historyView(freshDb(), 1, 2, { now: NOW });
    t.assert(v.form.t1.series.length === 0 && v.form.t1.w === 0 && v.h2h.length === 0
      && Object.keys(v.maps).length === 0 && v.coverage.t1 === null, JSON.stringify(v));
  });

  t.test('historyView: small_sample true at n=4, false at n=5', () => {
    const db = freshDb();
    for (let i = 1; i <= 4; i++) put(db, `2026-11-0${i}`, 1, 3, 'Mirage', 13, i);
    t.assert(historyView(db, 1, 2, { now: NOW }).maps.Mirage.t1.small_sample === true, 'n=4');
    put(db, '2026-11-09', 1, 3, 'Mirage', 13, 9);
    t.assert(historyView(db, 1, 2, { now: NOW }).maps.Mirage.t1.small_sample === false, 'n=5');
  });

  t.test('historyView: form counts Bo1 (1-map series) apart from Bo3, last 10 series newest first', () => {
    const db = freshDb();
    put(db, '2026-11-01', 1, 3, 'Dust2', 13, 5, 'A');
    put(db, '2026-11-10', 1, 4, 'Nuke', 13, 5, 'B');
    put(db, '2026-11-10', 1, 4, 'Mirage', 13, 7, 'B');
    put(db, '2026-11-20', 5, 1, 'Ancient', 13, 2, 'C');
    const f = historyView(db, 1, 2, { now: NOW }).form.t1;
    t.assert(f.w === 2 && f.l === 1 && f.bo1.w === 1 && f.bo1.l === 1 && f.bo3.w === 1 && f.bo3.l === 0,
      JSON.stringify(f));
    t.assert(f.series[0].oppName === 'T5' && f.series[0].won === false, JSON.stringify(f.series[0]));
  });

  t.test('historyView: row whose opponent has no id counts in form, never in h2h', () => {
    const db = freshDb();
    put(db, '2026-12-01', 1, null, 'Dust2', 13, 5);
    const v = historyView(db, 1, 2, { now: NOW });
    t.assert(v.form.t1.w === 1 && v.h2h.length === 0, JSON.stringify(v.form.t1));
  });

  t.test('matchView: includes history for the match two team ids', () => {
    const db = freshDb();
    db.prepare(`INSERT INTO hltv_matches (match_id, team1_id, team2_id, start_at, collected_at)
      VALUES (9, 1, 2, '2026-12-12T10:00:00Z', '2026-12-11T10:00:00Z')`).run();
    put(db, '2026-12-01', 1, 2, 'Nuke', 13, 8);
    const v = matchView(db, 9, { now: NOW });
    t.assert(v.history && v.history.h2h.length === 1 && v.history.months === 6, JSON.stringify(v.history));
  });

  t.test('ingest: the other team page fills team_b of a row first stored without the opponent link', () => {
    const db = freshDb();
    const noLink = naviPage();
    noLink.url = '/stats/teams/matches/8297/furia';
    noLink.text = 'E|0|PGL Major Singapore 2026\nM|03/12/26|245507|||Natus Vincere|Mirage|13|2|W|0';
    ingestCaptureDir(db, dirWith([noLink]), WINDOW);
    ingestCaptureDir(db, dirWith([naviPage()]), WINDOW);
    const r = db.prepare('SELECT * FROM hltv_map_results').all();
    t.assert(r.length === 1 && r[0].team_a_id === 8297 && r[0].team_b_id === 4608 && r[0].rounds_a === 13,
      JSON.stringify(r));
    t.assert(historyView(db, 4608, 8297, { now: NOW }).h2h.length === 1, 'navi sees the map');
  });

  t.test('historyView: opponent name comes from hltv_teams when known (not the stored slug)', () => {
    const db = freshDb();
    put(db, '2026-12-01', 1, 3, 'Nuke', 13, 8);
    db.prepare("INSERT INTO hltv_teams (team_id, slug, name, collected_at) VALUES (3, 't3', 'Team Three', 'x')").run();
    const s = historyView(db, 1, 2, { now: NOW }).form.t1.series[0];
    t.assert(s.oppName === 'Team Three', JSON.stringify(s));
  });

  t.test('historyView: months=1 on Mar 31 starts Feb 28, not Mar 3', () => {
    const db = freshDb();
    put(db, '2027-03-02', 1, 3, 'Nuke', 13, 8);
    const v = historyView(db, 1, 2, { now: Date.parse('2027-03-31T12:00:00Z'), months: 1 });
    t.assert(v.maps.Nuke && v.maps.Nuke.t1.n === 1, JSON.stringify(v.maps));
  });

  t.test('capture: 0-map table saves an empty page; no table is NOSECTION; empty tr skipped', () => {
    const store = {};
    global.sessionStorage = store;
    global.location = { pathname: '/stats/teams/matches/12901/semperfi' };
    const root = (table, rows) => ({ querySelector: q => (q === 'table.stats-table' ? table : null),
      querySelectorAll: () => rows });
    t.assert(teamMatches(root(null, [])).startsWith('!!NOSECTION'), 'no table');
    const out = teamMatches(root({}, [{ children: [], querySelector: () => null, querySelectorAll: () => [] }]));
    const caps = JSON.parse(store.__caps);
    t.assert(out === '1 team-matches 12901 rows=0 0' && caps[0].text === '', out);
    delete global.sessionStorage;
    delete global.location;
  });
};
