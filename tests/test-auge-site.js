'use strict';
// lib/auge-site pure helpers (no browser): event card choice, kickoff labels, plate choice in a market card.
const {
  sameTeam, parseCardKickoff, pickEvent, parseLine, pickPlate, pickTableRow, parseMoney, pressPlaceButton, acquireProfileLock,
  describeLaunchError,
} = require('../lib/auge-site');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NOW = Date.parse('2026-12-17T23:00:00Z'); // 20:00 BRT

const card = (href, label, home, away, extra = []) => ({ href, label, lines: [label, home, away, ...extra] });
const CS = '/sportsbook/counter-strike/counter-strike-2/esl/magic-fnatic-1';

module.exports = async function (t) {
  // Chromium does not lock a persistent profile against a second headless launch (seen live 2026-12-18).
  t.test('acquireProfileLock: one holder at a time; a dead holder is taken over', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auge-lock-'));
    const release = acquireProfileLock(dir);
    let second = null;
    try { acquireProfileLock(dir); } catch (e) { second = e.message; }
    release();
    const again = acquireProfileLock(dir);
    again();
    fs.writeFileSync(path.join(dir, 'sportsedge-bettor.lock'), '999999999');
    const stale = acquireProfileLock(dir);
    stale();
    fs.rmSync(dir, { recursive: true, force: true });
    t.assert(second && second.includes(String(process.pid)), `second holder not refused: ${second}`);
  });

  t.test('describeLaunchError: missing Chromium names the install command', () => {
    const launchErr = new Error('browserType.launchPersistentContext: Executable doesn\'t exist at C:/x');
    const msg = describeLaunchError(launchErr);
    t.assert(/npx playwright install chromium/.test(msg), msg);
    t.assert(describeLaunchError(new Error('boom\nCall log')) === 'boom', 'first line only');
  });

  t.test('parseMoney: dot and pt-BR comma amounts', () => {
    t.assert(parseMoney('15.00') === 15 && parseMoney('R$ 10,00') === 10 && parseMoney('R$ 7,50') === 7.5, 'simple');
    t.assert(parseMoney('R$ 1.234,50') === 1234.5 && parseMoney('1,234.50') === 1234.5, 'thousands');
    t.assert(Number.isNaN(parseMoney('—')), 'no number');
  });

  await t.test('pressPlaceButton: never clicks unless dry is explicitly false', async () => {
    let clicks = 0;
    const button = { click: async () => { clicks++; } };
    for (const dry of [true, undefined, null, 'false', 0]) await pressPlaceButton(button, dry);
    t.assert(clicks === 0, `clicked ${clicks}x in dry mode`);
    await pressPlaceButton(button, false);
    t.assert(clicks === 1, `real mode clicks ${clicks}`);
  });

  t.test('parseCardKickoff: relative and dated labels are BRT', () => {
    t.assert(parseCardKickoff('Amanhã, 15:00', NOW) === Date.parse('2026-12-18T18:00:00Z'), 'amanhã');
    t.assert(parseCardKickoff('Hoje, 23:34', NOW) === Date.parse('2026-12-18T02:34:00Z'), 'hoje');
    t.assert(parseCardKickoff('20 de dez., 11:00', NOW) === Date.parse('2026-12-20T14:00:00Z'), 'dez');
    t.assert(parseCardKickoff('15 de jan. de 2027, 13:00', NOW) === Date.parse('2027-01-15T16:00:00Z'), 'jan');
    t.assert(parseCardKickoff('1º mapa', NOW) === null, 'live');
  });

  t.test('sameTeam: settle matcher, "Last, First", e-sims and weak substrings rejected', () => {
    t.assert(sameTeam('darts', 'Jose Marques', 'Marques, Jose'), 'last, first');
    t.assert(sameTeam('tennis', 'Jannik Sinner', 'Sinner, Jannik'), 'tennis');
    t.assert(!sameTeam('tennis', 'Novak Djokovic', 'Djokovic, Novak (E)'), 'e-sim');
    t.assert(!sameTeam('cs', 'Sinner', 'Inner Circle'), 'fuzzy search hit');
    t.assert(sameTeam('cs', 'NAVI', 'Natus Vincere'), 'alias');
  });

  t.test('pickEvent: orients, filters sport and kickoff', () => {
    const cards = [
      card(CS, 'Amanhã, 15:00', 'Magic', 'Fnatic'),
      card('/sportsbook/league-of-legends/lol/lec/karmine-fnatic-2', '17 de jan. de 2027, 15:15',
        'Karmine Corp', 'Fnatic'),
    ];
    const ev = pickEvent(cards, { sport: 'cs', team1: 'Fnatic', team2: 'Magic', startAt: '2026-12-18T18:30:00Z' }, NOW);
    t.assert(ev && ev.swapped === true && ev.home === 'Magic' && ev.url === `https://auge.bet${CS}`,
      JSON.stringify(ev));
    t.assert(pickEvent(cards, { sport: 'cs', team1: 'Fnatic', team2: 'Magic', startAt: '2026-12-20T18:00:00Z' }, NOW)
      === null, 'kickoff 2 days off accepted');
    t.assert(pickEvent(cards, { sport: 'lol', team1: 'Fnatic', team2: 'Magic', startAt: null }, NOW) === null,
      'other sport accepted');
  });

  t.test('pickEvent: live card only when the match already started; two fits → null', () => {
    const live = [card(CS, '1º mapa', 'Magic', 'Fnatic', ['8', '4'])];
    t.assert(pickEvent(live, { sport: 'cs', team1: 'Magic', team2: 'Fnatic', startAt: '2026-12-17T22:00:00Z' }, NOW),
      'live not found');
    t.assert(pickEvent(live, { sport: 'cs', team1: 'Magic', team2: 'Fnatic', startAt: '2026-12-19T22:00:00Z' }, NOW)
      === null, 'future match took a live card');
    const two = [card(CS, 'Amanhã, 15:00', 'Magic', 'Fnatic'), card(`${CS}0`, 'Amanhã, 16:00', 'Fnatic', 'Magic')];
    t.assert(pickEvent(two, { sport: 'cs', team1: 'Magic', team2: 'Fnatic', startAt: '2026-12-18T18:00:00Z' }, NOW)
      === null, 'ambiguous pair picked');
  });

  t.test('pickEvent: a name that fits both sides orients nothing → null', () => {
    // "Liquid" fits both "Team Liquid" and "Liquid Fire": which side it is cannot be decided.
    const cards = [card(CS, 'Amanhã, 15:00', 'Team Liquid', 'Liquid Fire')];
    t.assert(pickEvent(cards, { sport: 'cs', team1: 'Liquid', team2: 'Liquid Fire', startAt: null }, NOW) === null,
      'ambiguous orientation accepted');
  });

  t.test('parseLine: plain and list-view lines', () => {
    t.assert(parseLine('-1.5') === -1.5 && parseLine('(-1.5)1') === -1.5 && parseLine('2') === 2, 'lines');
    t.assert(parseLine('−0.25') === -0.25 && parseLine('Magic') === null, 'minus sign / name');
  });

  const HCP_HEAD = ['Magic', 'Fnatic'];
  const hcp = [['-2.5', '7.00'], ['2.5', '1.08'], ['-1.5', '3.30'], ['1.5', '1.31'], ['1.5', '1.48'], ['-1.5', '2.52']]
    .map(([name, oddText]) => ({ name, oddText }));
  const EV = { home: 'Magic', away: 'Fnatic' };

  t.test('pickPlate: winner by plate name, handicap by column and line', () => {
    const win = [{ name: '1', oddText: '2.10' }, { name: 'empate', oddText: '3' }, { name: '2', oddText: '1.69' }];
    t.assert(pickPlate(win, [], { selection: 'away', line: null }, EV) === 2, 'away');
    t.assert(pickPlate(win, [], { selection: 'draw', line: null }, EV) === 1, 'draw');
    t.assert(pickPlate(hcp, HCP_HEAD, { selection: 'away', line: 1.5 }, EV) === 3, 'away +1.5');
    t.assert(pickPlate(hcp, HCP_HEAD, { selection: 'home', line: 1.5 }, EV) === 4, 'home +1.5');
    t.assert(pickPlate(hcp, HCP_HEAD, { selection: 'home', line: -3.5 }, EV) === null, 'absent line');
  });

  // Live "Mapa 3 - linhas principais" table as seen 2026-12-18: header, then rows of label + one plate per team.
  const txt = (text) => ({ kind: 'text', text });
  const plate = (oddText) => ({ kind: 'plate', oddText, active: false });
  const IC = { home: 'Inner Circle', away: 'B8' };
  const table = [txt('Mapa 3 - linhas principais'), txt('Principal'), txt('Inner Circle'), txt('B8'),
    txt('Ronda handicap'), plate('2.14'), plate('1.62'), txt('Vencedor'), plate('1.32'), plate('3.10')];

  t.test('pickTableRow: map winner row of the live main-lines table, by column', () => {
    t.assert(pickTableRow(table, 'Vencedor', { selection: 'away', line: null }, IC) === 3, 'away = 4th plate');
    t.assert(pickTableRow(table, 'Vencedor', { selection: 'home', line: null }, IC) === 2, 'home = 3rd plate');
  });

  t.test('pickTableRow: refuses a table that is not the expected shape', () => {
    const away = { selection: 'away', line: null };
    t.assert(pickTableRow(table, 'Vencedor', away, { home: 'B8', away: 'Inner Circle' }) === null, 'teams reversed');
    t.assert(pickTableRow(table.slice(0, 7), 'Vencedor', away, IC) === null, 'no winner row');
    t.assert(pickTableRow([...table, plate('9')], 'Vencedor', away, IC) === null, 'three plates in the row');
    t.assert(pickTableRow(table, 'Vencedor', { selection: 'draw', line: null }, IC) === null, 'draw');
    t.assert(pickTableRow(table, 'Vencedor', { selection: 'away', line: 2.5 }, IC) === null, 'a line');
  });

  t.test('pickPlate: totals, and an unknown grid shape refuses', () => {
    const tot = [{ name: '20.5', oddText: '1.52' }, { name: '20.5', oddText: '2.36' }];
    t.assert(pickPlate(tot, ['Mais De', 'Menos De'], { selection: 'under', line: 20.5 }, EV) === 1, 'under');
    t.assert(pickPlate(hcp, ['Fnatic', 'Magic'], { selection: 'home', line: -2.5 }, EV) === null, 'headers swapped');
    t.assert(pickPlate(hcp.slice(1), HCP_HEAD, { selection: 'home', line: -1.5 }, EV) === null, 'odd plate count');
    const broken = [{ name: '-1.5', oddText: '2' }, { name: '2.5', oddText: '1.5' }];
    t.assert(pickPlate(broken, HCP_HEAD, { selection: 'home', line: -1.5 }, EV) === null, 'row sides disagree');
  });
};
