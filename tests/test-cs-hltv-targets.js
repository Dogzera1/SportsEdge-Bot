'use strict';

// scripts/cs-hltv-targets selectTargets: which HLTV matches/teams the weekly collection keeps.
const { selectTargets, prefilterSlugs, moveDropped } = require('../scripts/cs-hltv-targets');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 86400000;
const cap = (id, t1, t2, startMs) => ({
  kind: 'match', url: `/matches/${id}/x`, text: 'Best of 3 (LAN)', meta: { unix: startMs },
  links: [{ text: t1[1], href: `/team/${t1[0]}/${t1[2]}` }, { text: t2[1], href: `/team/${t2[0]}/${t2[2]}` }],
});
const VIT = [9565, 'Vitality', 'vitality'];
const ONEWIN = [10621, '1win', '1win'];
const FURIA = [8297, 'FURIA', 'furia'];
const pin = { team1: 'Vitality', team2: '1W', time: new Date(NOW + DAY).toISOString(),
  odds: { t1: '1.13', t2: '6.68', bookmaker: 'Pinnacle' } };

const Database = require('better-sqlite3');
const { settleTargets } = require('../scripts/cs-hltv-targets');

// Settle run: one known HLTV team per finished match that a pending CS rounds tip waits on.
function settleDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE market_tips_shadow (id INTEGER PRIMARY KEY, sport TEXT, team1 TEXT, team2 TEXT, market TEXT,
      result TEXT, created_at TEXT, archived INTEGER DEFAULT 0);
    CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT, winner TEXT, final_score TEXT,
      resolved_at TEXT, result_meta_json TEXT);
    CREATE TABLE hltv_teams (team_id INTEGER, name TEXT, slug TEXT, name_norm TEXT, collected_at TEXT, history_until TEXT);
    CREATE TABLE hltv_map_results (mapstats_id INTEGER, played_on TEXT, team_a_id INTEGER, team_a_name TEXT,
      team_b_id INTEGER, team_b_name TEXT, map TEXT, rounds_a INTEGER, rounds_b INTEGER, event TEXT, collected_at TEXT);`);
  const tip = db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, result, created_at) VALUES (?,?,?,?,?,?)`);
  const mr = db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, resolved_at, result_meta_json)
    VALUES (?,?,?,?,?,?,?,?)`);
  tip.run('cs', 'Nemesis', 'Inner Circle Academy', 'handicap_rounds_map3', null, '2026-12-08 16:19:21');
  mr.run('cs_ps_1', 'cs', 'Inner Circle Academy', 'Nemesis', 'Nemesis', 'Bo3 1-2', '2026-12-08 17:40:00', null);
  tip.run('cs', 'G2', 'FURIA', 'total_rounds_map1', null, '2026-12-09 10:00:00'); // not finished yet
  tip.run('cs', 'Vitality', 'MOUZ', 'handicap_rounds_map1', null, '2026-12-07 10:00:00');
  mr.run('cs_ps_2', 'cs', 'Vitality', 'MOUZ', 'Vitality', 'Bo3 2-0', '2026-12-07 13:00:00', '{"maps":[{"map":1}]}');
  db.prepare(`INSERT INTO hltv_map_results (mapstats_id, played_on, team_a_id, team_a_name, team_b_id, team_b_name)
    VALUES (1, '2026-11-20', 13355, 'Nemesis', 11861, 'Inner Circle Academy')`).run();
  return db;
}

module.exports = function (t) {
  t.test('settleTargets: one HLTV team per finished match a pending rounds tip waits on', () => {
    const r = settleTargets(settleDb());
    const [team, ...rest] = r.teams;
    t.assert(rest.length === 0 && [13355, 11861].includes(team?.id) && team.historyStart === '2026-12-07'
      && r.unknown.length === 0, JSON.stringify(r));
  });

  t.test('settleTargets: pairs the odds feed\'s team names with the result\'s (Fire Flux = Fire Flux Esports)', () => {
    const db = settleDb();
    db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, result, created_at)
      VALUES ('cs', 'PCIFIC', 'Spectre', 'total_rounds_map2', NULL, '2026-12-15 19:17:05')`).run();
    db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, resolved_at)
      VALUES ('cs2_ps_9', 'cs2', 'WRAITH PCIFIC', 'Spectre Esports', 'WRAITH PCIFIC', 'Bo3 2-1', '2026-12-15 21:13:55')`).run();
    const r = settleTargets(db);
    t.assert(r.matches.some(m => m.team1 === 'WRAITH PCIFIC' && m.day === '2026-12-15'), JSON.stringify(r.matches));
  });

  t.test('pendingRoundsMatches: per-map rows (_MAP2) are not ingest candidates, only the series row', () => {
    const db = settleDb();
    db.prepare(`INSERT INTO match_results (match_id, game, team1, team2, winner, final_score, resolved_at)
      VALUES ('cs_ps_1_MAP2', 'cs', 'Inner Circle Academy', 'Nemesis', 'Nemesis', '', '2026-12-08 17:00:00')`).run();
    const ids = require('../lib/cs-per-map-ingest').pendingRoundsMatches(db, '2026-12-01').map(r => r.match_id);
    t.assert(ids.includes('cs_ps_1') && !ids.includes('cs_ps_1_MAP2'), JSON.stringify(ids));
  });

  t.test('prefilterSlugs: keeps only slugs whose two teams are on a book (aliases apply)', () => {
    const slugs = ['2400791/vitality-vs-1win-pgl-major-singapore-2026', '2400800/furia-vs-spirit-cct-season-3',
      '2400801/natus-vincere-vs-g2-blast-open'];
    const r = prefilterSlugs(slugs, [['Vitality', '1W'], ['G2', 'NAVI']]);
    t.assert(JSON.stringify(r) === JSON.stringify([slugs[0], slugs[2]]), JSON.stringify(r));
  });

  t.test('moveDropped: dropped match captures leave the ingest folder', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hltv-t-'));
    fs.writeFileSync(path.join(dir, 'match-1.json'), '{}');
    fs.writeFileSync(path.join(dir, 'match-2.json'), '{}');
    moveDropped(dir, [{ matchId: 2, reason: 'no_odds' }]);
    t.assert(fs.existsSync(path.join(dir, 'match-1.json')) && !fs.existsSync(path.join(dir, 'match-2.json')), 'files');
    t.assert(fs.existsSync(path.join(dir, 'dropped', 'match-2.json')), 'moved');
  });

  t.test('selectTargets: match without Pinnacle or auge is dropped as no_odds', () => {
    const r = selectTargets([cap(1, VIT, ONEWIN, NOW + DAY), cap(2, FURIA, ONEWIN, NOW + DAY)], [pin], {}, NOW);
    t.assert(r.keep.length === 1 && r.keep[0] === 1, JSON.stringify(r));
    t.assert(r.drop.some(d => d.matchId === 2 && d.reason === 'no_odds'), JSON.stringify(r.drop));
  });

  t.test('selectTargets: auge-only match is kept', () => {
    const r = selectTargets([cap(2, FURIA, ONEWIN, NOW + DAY)], [], { 2: true }, NOW);
    t.assert(r.keep.length === 1 && r.keep[0] === 2, JSON.stringify(r));
  });

  t.test('selectTargets: match 8 days ahead is out_of_window', () => {
    const r = selectTargets([cap(3, VIT, ONEWIN, NOW + 8 * DAY)], [pin], { 3: true }, NOW);
    t.assert(r.keep.length === 0 && r.drop[0].reason === 'out_of_window', JSON.stringify(r));
  });

  t.test('selectTargets: two captures of the same match keep it once', () => {
    const r = selectTargets([cap(1, VIT, ONEWIN, NOW + DAY), cap(1, VIT, ONEWIN, NOW + DAY)], [pin], {}, NOW);
    t.assert(r.keep.length === 1, JSON.stringify(r.keep));
  });

  t.test('selectTargets: teams of kept matches are deduplicated', () => {
    const pin2 = { ...pin, team1: '1W', team2: 'FURIA', time: new Date(NOW + 2 * DAY).toISOString() };
    const r = selectTargets([cap(1, VIT, ONEWIN, NOW + DAY), cap(4, ONEWIN, FURIA, NOW + 2 * DAY)], [pin, pin2], {}, NOW);
    t.assert(r.keep.length === 2 && r.teams.length === 3, JSON.stringify(r.teams));
    t.assert(r.teams.some(x => x.id === 10621 && x.slug === '1win'), JSON.stringify(r.teams));
  });
};
