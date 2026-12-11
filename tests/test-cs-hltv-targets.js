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

module.exports = function (t) {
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
