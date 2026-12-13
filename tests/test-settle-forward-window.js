'use strict';

// Settle row-find windows: forward-only, closest to sent_at, and the football name
// match by normalized name/alias (never a loose substring).
const Database = require('better-sqlite3');
const { findFootballFixtureRow, pairOrientation } = require('../lib/football-poisson-trained');
const { liveLookbackHours, settleLookbackMinutes } = require('../lib/constants');

const SENT = '2026-06-10 18:00:00';
function at(hours) {
  const ms = Date.parse(SENT.replace(' ', 'T') + 'Z') + hours * 3600 * 1000;
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}
function seed(rows) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE match_results (match_id TEXT, game TEXT, team1 TEXT, team2 TEXT,
    winner TEXT, final_score TEXT, league TEXT, resolved_at TEXT)`);
  const ins = db.prepare(`INSERT INTO match_results VALUES (?,?,?,?,?,?,?,?)`);
  for (const r of rows) ins.run(r.id, 'football', r.t1, r.t2, r.w, r.s || '1-0', '', r.at);
  return db;
}

module.exports = function (t) {
  t.test('football: "Inter Miami" never fits "Internacional"', () => {
    const db = seed([{ id: 'a', t1: 'Internacional', t2: 'Orlando City', w: 'Internacional', at: at(2) }]);
    t.assert(findFootballFixtureRow(db, 'Inter Miami', 'Orlando City', SENT) === null, 'matched Internacional');
  });
  t.test('football: "AC Milan" does not fit "Inter Milan" (substring, not prefix)', () => {
    t.assert(pairOrientation('AC Milan', 'Roma', 'Inter Milan', 'Roma') === null, 'milan ⊂ intermilan matched');
  });
  t.test('football: exact pair beats a closer prefix-only fit', () => {
    const db = seed([
      { id: 'near', t1: 'Wolverhampton Wanderers', t2: 'Chelsea', w: 'Chelsea', at: at(1) },
      { id: 'exact', t1: 'Wolves', t2: 'Chelsea', w: 'Wolves', at: at(30) },
    ]);
    t.assert(findFootballFixtureRow(db, 'Wolves', 'Chelsea', SENT).match_id === 'exact', 'took prefix fit');
  });
  t.test('football: "Wolves" alias + prefix still fits "Wolverhampton Wanderers"', () => {
    const db = seed([{ id: 'w', t1: 'Chelsea', t2: 'Wolverhampton Wanderers', w: 'Chelsea', at: at(2) }]);
    t.assert(findFootballFixtureRow(db, 'Wolves', 'Chelsea', SENT)?.match_id === 'w', 'no match');
  });
  t.test('football: "Paris FC" (prefix of PSG) still orients PSG x Paris FC', () => {
    t.assert(pairOrientation('Paris Saint-Germain', 'Paris FC', 'Paris Saint-Germain', 'Paris FC') === 'direct', 'direct');
    t.assert(pairOrientation('Paris FC', 'Paris Saint-Germain', 'Paris Saint-Germain', 'Paris FC') === 'reversed', 'rev');
  });
  t.test('football: Pinnacle "Celta Vigo II" fits ESPN "RC Celta Fortuna"', () => {
    const db = seed([{ id: 'cf', t1: 'Las Palmas', t2: 'RC Celta Fortuna', w: 'Draw', at: at(2) }]);
    t.assert(findFootballFixtureRow(db, 'Las Palmas', 'Celta Vigo II', SENT)?.match_id === 'cf', 'no match');
  });
  t.test('football live tip: kickoff 90min before sent_at settles', () => {
    const db = seed([{ id: 'live', t1: 'Santos', t2: 'Coritiba', w: 'Santos', at: at(-1.5) }]);
    t.assert(findFootballFixtureRow(db, 'Santos', 'Coritiba', SENT)?.match_id === 'live', 'live game missed');
  });
  t.test('football: the pair\'s previous game (4 days before) never settles the tip', () => {
    const db = seed([{ id: 'prev', t1: 'Santos', t2: 'Coritiba', w: 'Santos', at: at(-96) }]);
    t.assert(findFootballFixtureRow(db, 'Santos', 'Coritiba', SENT) === null, 'previous game matched');
  });
  t.test('football: closest fixture wins over a later leg of the same pair', () => {
    const db = seed([
      { id: 'leg2', t1: 'Coritiba', t2: 'Santos', w: 'Coritiba', at: at(96) },
      { id: 'leg1', t1: 'Santos', t2: 'Coritiba', w: 'Santos', at: at(2) },
    ]);
    t.assert(findFootballFixtureRow(db, 'Santos', 'Coritiba', SENT).match_id === 'leg1', 'took leg 2');
  });

  // Live lookback: only games whose resolved_at is the kickoff look before sent_at.
  t.test('footballNameMatch: PT pick vs EN winner and do/da names match via the single table', () => {
    const { footballNameMatch } = require('../lib/football-poisson-trained');
    t.assert(footballNameMatch('Costa do Marfim', 'Ivory Coast').match, 'costa do marfim');
    t.assert(footballNameMatch('Vasco da Gama', 'Vasco').match, 'vasco');
    t.assert(footballNameMatch('Clube do Remo', 'Remo').match, 'remo');
    t.assert(!footballNameMatch('França', 'Argentina').match, 'loss');
  });

  t.test('footballNameMatch: Milan pick vs Inter Milan winner is never a win (derby)', () => {
    const { footballNameMatch } = require('../lib/football-poisson-trained');
    t.assert(!footballNameMatch('Milan', 'Inter Milan').match);
  });

  t.test('footballNameMatch: bare Inter vs Internacional stays substring_weak (quarantine)', () => {
    const { footballNameMatch } = require('../lib/football-poisson-trained');
    t.assert(footballNameMatch('Inter', 'Internacional').method === 'substring_weak');
  });

  t.test('live lookback: kickoff-stamped games look back one match length', () => {
    t.assert(liveLookbackHours('football') === 3 && liveLookbackHours('tennis') === 4, 'football/tennis');
    t.assert(settleLookbackMinutes('football') === 180, 'football minutes');
  });
  t.test('live lookback: end-stamped games (esports) get only the 30min slack', () => {
    for (const g of ['lol', 'cs', 'cs2', 'dota2', 'valorant', 'darts', 'snooker']) {
      t.assert(liveLookbackHours(g) === 0 && settleLookbackMinutes(g) === 30, g);
    }
  });
};
