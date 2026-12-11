'use strict';

// scripts/cs-hltv-unpack: the in-page pack and the local unpack must be exact inverses.
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  DICT, packCaps, asciiJson, checksum, unpackCap, unpackFile, fileName, snippet,
} = require('../scripts/cs-hltv-unpack');

const CAPS = [
  { kind: 'match', url: '/matches/2400792/furia-vs-spirit', capturedAt: '2026-12-11T10:06:47.202Z',
    meta: { unix: 1796990400000 }, text: 'FURIA\n \nstarts · 21%\n1. Spirit removes Inferno\n98%\nBest of 3 (LAN)',
    links: [{ text: 'FURIA', href: '/team/8297/furia' }, { text: 'PGL', href: '/events/8302/pgl' }] },
  { kind: 'team-maps', url: '/stats/teams/maps/8297/furia', capturedAt: '2026-12-11T10:11:03.411Z',
    text: 'Map overview\nMirage\nWins / draws / losses\n11 / 0 / 7\nWin rate\n61.1%',
    links: [{ text: 'Mirage', href: '/stats/teams/map/32/8297/furia' }] },
  { kind: 'team-map', url: '/stats/teams/map/47/8297/furia', capturedAt: '2026-12-11T10:11:53.394Z',
    text: 'Ancient raw stats\nTimes played\n15\nBan percent\n27.3%\n', links: [] },
  { kind: 'map-side', url: '/stats/maps/map/47/Ancient', capturedAt: '2026-12-11T10:34:31.493Z',
    text: 'Counter-Terrorist stats\n52.9%\nCT round win\nTerrorist stats\n47.1%\nT round win\n', links: [] },
  { kind: 'team-matches', url: '/stats/teams/matches/8297/furia', capturedAt: '2026-12-11T11:02:10.000Z',
    text: 'E|0|PGL Major Singapore 2026\nM|04/12/26|245700|10621|1win|1win|Dust2|13|6|W|0', links: [] },
];

module.exports = function (t) {
  t.test('pack → ASCII wire → unpack round-trips every capture kind exactly (NBSP and · included)', () => {
    const wire = asciiJson(packCaps(CAPS, DICT));
    t.assert(/^[\x20-\x7e]*$/.test(wire), 'wire must be printable ASCII');
    const back = JSON.parse(wire).map(unpackCap);
    t.assert(JSON.stringify(back) === JSON.stringify(CAPS), JSON.stringify(back));
  });

  t.test('pack refuses a page line that already looks like a token', () => {
    t.assert(packCaps([{ ...CAPS[2], text: 'x\n~3\n' }], DICT) === null);
  });

  t.test('fileName: one file per page, named as ingest expects', () => {
    const names = CAPS.map(fileName).join(' ');
    t.assert(names === 'match-2400792.json team-maps-8297.json team-map-47-8297.json map-side-47.json '
      + 'team-matches-8297.json', names);
  });

  t.test('snippet is valid JavaScript', () => {
    new Function(snippet()); // eslint-disable-line no-new-func
    t.assert(true);
  });

  t.test('unpackFile: a transcription whose \\uXXXX escapes got decoded still matches the page checksum', () => {
    const wire = asciiJson(packCaps([CAPS[0]], DICT));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hltv-unpack-'));
    const src = path.join(dir, 'packed.json');
    fs.writeFileSync(src, wire.replace(/\\u([0-9a-f]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16))));
    const names = unpackFile(src, dir, checksum(wire));
    t.assert(names.join() === 'match-2400792.json', names.join());
  });
};
