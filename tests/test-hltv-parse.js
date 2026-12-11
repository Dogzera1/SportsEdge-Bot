'use strict';

// HLTV capture parsers (lib/hltv-parse). Fixtures are hand-written text that mimics the
// HLTV pages checked on 2026-12-10 — never real HLTV pages.
const path = require('path');
const P = require('../lib/hltv-parse');

const fx = (name) => require(path.join(__dirname, 'fixtures', 'hltv', name));

module.exports = function (t) {
  t.test('parseTeamMap: Dust2 Vitality CT/T, pistols, W/L', () => {
    const r = P.parseTeamMap(fx('team-map.json'));
    t.assert(r.teamId === 9565 && r.mapId === 31 && r.map === 'Dust2', JSON.stringify(r));
    t.assert(r.ctRoundPct === 60 && r.tRoundPct === 55.2, `ct/t ${r.ctRoundPct}/${r.tRoundPct}`);
    t.assert(r.pistols === 30 && r.pistolsWon === 17, `pistols ${r.pistols}/${r.pistolsWon}`);
    t.assert(r.wins === 11 && r.draws === 0 && r.losses === 4 && r.played === 15, `wdl ${JSON.stringify(r)}`);
    t.assert(r.roundsPlayed === 323 && r.roundsWon === 186, 'rounds');
  });

  t.test('parseTeamMaps: pick/ban per map and map url ids', () => {
    const r = P.parseTeamMaps(fx('team-maps.json'));
    const d2 = r.maps.find(m => m.map === 'Dust2');
    const nuke = r.maps.find(m => m.map === 'Nuke');
    t.assert(r.teamId === 9565 && r.maps.length === 2, JSON.stringify(r));
    t.assert(d2.pickPct === 68.4 && d2.banPct === 0 && d2.mapUrlId === 31, JSON.stringify(d2));
    t.assert(nuke.winPct === 25 && nuke.wins === 1 && nuke.losses === 3 && nuke.mapUrlId === 34, JSON.stringify(nuke));
  });

  t.test('parseMapSide: Dust2 CT 51.6 / T 48.4', () => {
    const r = P.parseMapSide(fx('map-side.json'));
    t.assert(r.mapId === 31 && r.map === 'Dust2', JSON.stringify(r));
    t.assert(r.ctRoundPct === 51.6 && r.tRoundPct === 48.4, `${r.ctRoundPct}/${r.tRoundPct}`);
    t.assert(r.ctPistolPct === 52.5 && r.tPistolPct === 47.5, 'pistols');
    t.assert(r.ctR2ConvPct === 82.3 && r.tR2ConvPct === 80.3, 'r2');
  });

  t.test('parseMatchPage pre-veto: simulation, no veto, no maps', () => {
    const r = P.parseMatchPage(fx('match-preveto.json'));
    t.assert(r.matchId === 2400791, `id ${r.matchId}`);
    t.assert(r.team1.id === 9565 && r.team2.id === 10621 && r.team2.name === '1win', JSON.stringify(r));
    t.assert(r.vetoSim[0].step === 1 && r.vetoSim[0].text === '1win removes Nuke' && r.vetoSim[0].pct === 84,
      JSON.stringify(r.vetoSim[0]));
    t.assert(r.veto.length === 0 && r.maps.length === 0, `veto ${r.veto.length} maps ${r.maps.length}`);
    t.assert(r.bestOf === 3 && r.isLan === true, `bo ${r.bestOf} lan ${r.isLan}`);
    t.assert(r.event === 'PGL Major Singapore 2026', r.event);
    t.assert(r.startAt === new Date(1796979600000).toISOString(), r.startAt);
  });

  t.test('parseMatchPage post-veto: real veto and maps', () => {
    const r = P.parseMatchPage(fx('match-postveto.json'));
    t.assert(JSON.stringify(r.maps) === JSON.stringify(['Cache', 'Dust2', 'Mirage']), JSON.stringify(r.maps));
    t.assert(r.veto.length === 7 && r.veto[0] === '1win removed Nuke', JSON.stringify(r.veto));
    t.assert(r.vetoSim.length === 0, 'no sim after veto');
  });

  t.test('parseMatchPage: team name from the first link that has text', () => {
    const cap = { ...fx('match-preveto.json'), links: [
      { text: '', href: '/team/9565/vitality' }, { text: 'Vitality', href: '/team/9565/vitality' },
      { text: '1win', href: '/team/10621/1win' }] };
    const r = P.parseMatchPage(cap);
    t.assert(r.team1.name === 'Vitality' && r.team2.name === '1win', JSON.stringify([r.team1, r.team2]));
  });

  t.test('parseMatchesList: unique match ids, ignores non-match links', () => {
    const r = P.parseMatchesList(fx('matches.json'));
    t.assert(r.length === 2 && r[0].matchId === 2400791 && r[1].slug === 'furia-vs-spirit-pgl-major-singapore-2026',
      JSON.stringify(r));
  });

  t.test('pct: comma, missing and dash', () => {
    t.assert(P.pct('60,0%') === 60 && P.pct('55.2%') === 55.2 && P.pct('60') === 60, 'numbers');
    t.assert(P.pct('-') === null && P.pct('') === null && P.pct(undefined) === null, 'nulls');
  });
};
