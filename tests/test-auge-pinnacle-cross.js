'use strict';
// lib/auge-pinnacle-cross: pairing auge (Betby) outcomes with Pinnacle de-vigged prices.
const { mapOutcome, fairProbs, pairEvent, crossNow } = require('../lib/auge-pinnacle-cross');

const near = (a, b) => Math.abs(a - b) < 1e-9;

module.exports = function (t) {
  t.test('cross: 1X2 draw maps to 3-way moneyline', () => {
    const m = mapOutcome('1', '', '2', 'direct');
    t.assert(m && m.type === 'moneyline' && m.side === 'draw' && m.line === null, JSON.stringify(m));
  });
  t.test('cross: handicap away side carries its own line', () => {
    const m = mapOutcome('16', 'hcp=-0.75', '1715', 'direct');
    t.assert(m.type === 'spread' && m.side === 'away' && near(m.line, 0.75), JSON.stringify(m));
  });
  t.test('cross: reversed pairing swaps side, keeps the team line', () => {
    const m = mapOutcome('16', 'hcp=-0.75', '1714', 'reversed');
    t.assert(m.side === 'away' && near(m.line, -0.75), JSON.stringify(m));
  });
  t.test('cross: total keeps side and line under reversal', () => {
    const m = mapOutcome('18', 'total=2.5', '12', 'reversed');
    t.assert(m.type === 'total' && m.side === 'over' && near(m.line, 2.5), JSON.stringify(m));
  });
  t.test('cross: unmapped market returns null', () => {
    t.assert(mapOutcome('900001', '', '1', 'direct') === null, 'unknown market mapped');
  });
  t.test('cross: double chance legs follow the orientation', () => {
    const m = mapOutcome('10', '', '9', 'reversed');
    t.assert(m.derived === 'dc' && m.legs.join() === 'away,draw', JSON.stringify(m));
  });
  t.test('cross: set and map winners read the Pinnacle period from the specifier', () => {
    t.assert(mapOutcome('202', 'setnr=2', '4', 'direct').period === 2, 'set 2');
    t.assert(mapOutcome('330', 'mapnr=1', '5', 'reversed').side === 'home', 'map 1 reversed');
  });
  t.test('cross: fair probs remove the margin proportionally', () => {
    const p = fairProbs({ home: 1.9, away: 1.9 });
    t.assert(near(p.home, 0.5) && near(p.away, 0.5), JSON.stringify(p));
  });
  t.test('cross: incomplete group has no fair price', () => {
    t.assert(fairProbs({ home: 1.9 }) === null, 'one side only');
  });
  t.test('cross: crossNow compares like with like (1X2 never against a 2-way line)', () => {
    const Database = require('better-sqlite3');
    const { migrations } = require('../migrations');
    const db = new Database(':memory:');
    for (const id of ['140_betby_snapshot', '141_pinnacle_snapshot']) migrations.find((m) => m.id === id).up(db);
    const ko = '2026-12-13T18:00:00.000Z', at = '2026-12-13T12:00:00.000Z';
    db.prepare(`INSERT INTO betby_events (brand, event_id, sport, tournament, type, scheduled_at, home, away)
      VALUES ('auge','e1','Hóquei no gelo','NHL','match',?,'Rangers','Bruins')`).run(ko);
    const bo = db.prepare(`INSERT INTO betby_odds VALUES ('auge','e1',?,?,?,?,?)`);
    bo.run('1', '', '1', 2.6, at); bo.run('406', '', '4', 2.0, at); bo.run('406', '', '5', 1.8, at);
    db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, league, home, away, start_at)
      VALUES (9,'hockey','NHL','Bruins','Rangers',?)`).run(ko);
    const po = db.prepare(`INSERT INTO pinnacle_odds VALUES (9,0,'moneyline',NULL,?,?,?)`);
    po.run('home', 1.8, at); po.run('away', 2.1, at);
    const rows = crossNow(db, Date.parse('2026-12-13T13:00:00Z'));
    t.assert(rows.length === 2 && rows.every((r) => r.market.startsWith('Vencedor')), JSON.stringify(rows));
    const rangers = rows.find((r) => r.outcome === 'time 1');
    t.assert(near(rangers.pinOdd, 2.1), `orientation: ${rangers.pinOdd}`);
  });
  t.test('cross: double chance and draw-no-bet priced from the 3-way fair line', () => {
    const Database = require('better-sqlite3');
    const { migrations } = require('../migrations');
    const db = new Database(':memory:');
    for (const id of ['140_betby_snapshot', '141_pinnacle_snapshot']) migrations.find((m) => m.id === id).up(db);
    const ko = '2026-12-13T18:00:00.000Z', at = '2026-12-13T12:00:00.000Z';
    db.prepare(`INSERT INTO betby_events (brand, event_id, sport, tournament, type, scheduled_at, home, away)
      VALUES ('auge','e1','Futebol','Serie A','match',?,'Lazio','Roma')`).run(ko);
    const bo = db.prepare(`INSERT INTO betby_odds VALUES ('auge','e1',?,?,?,?,?)`);
    bo.run('10', '', '9', 1.5, at); bo.run('11', '', '4', 2.0, at);
    db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, league, home, away, start_at)
      VALUES (9,'football','Serie A','Lazio','Roma',?)`).run(ko);
    const po = db.prepare(`INSERT INTO pinnacle_odds VALUES (9,0,'moneyline',NULL,?,?,?)`);
    po.run('home', 2.5, at); po.run('draw', 4, at); po.run('away', 4, at); // fair 0.4 / 0.25 / 0.25 x 1/0.9
    const rows = crossNow(db, Date.parse('2026-12-13T13:00:00Z'));
    const dc = rows.find((r) => r.market === 'Dupla chance');
    const dnb = rows.find((r) => r.market === 'Empate anula');
    const pH = 0.4 / 0.9, pD = 0.25 / 0.9;
    t.assert(dc && near(dc.edgePct, (1.5 * (pH + pD) - 1) * 100), JSON.stringify(dc));
    t.assert(dnb && near(dnb.edgePct, (2.0 * pH + pD - 1) * 100) && dnb.pinOdd === null, JSON.stringify(dnb));
  });
  t.test('cross: Pinnacle derivative matchups (corners) never pair', () => {
    const b = { home: 'Nagoya Grampus', away: 'Mito HollyHock', scheduled_at: '2026-12-13T06:00:00.000Z' };
    t.assert(pairEvent(b, { home: 'Nagoya Grampus (Corners)', away: 'Mito HollyHock (Corners)',
      start_at: '2026-12-13T06:00:00Z' }) === null, 'corners paired');
  });
  t.test('cross: tennis pairs "Surname, First" with "First Surname" across a late start', () => {
    const b = { sport: 'Ténis', home: 'Tabata, Ryo', away: 'Julien de Cuyper', scheduled_at: '2026-12-13T05:30:00.000Z' };
    t.assert(pairEvent(b, { home: 'Julien De Cuyper', away: 'Ryo Tabata', start_at: '2026-12-13T04:00:00Z' }) === 'reversed', 'tennis');
  });
  t.test('cross: event pairing by kickoff and names, either orientation', () => {
    const b = { home: 'Lakers', away: 'Boston Celtics', scheduled_at: '2026-12-13T18:00:00.000Z' };
    t.assert(pairEvent(b, { home: 'Boston Celtics', away: 'Lakers', start_at: '2026-12-13T18:05:00Z' }) === 'reversed', 'rev');
    t.assert(pairEvent(b, { home: 'Lakers', away: 'Boston Celtics', start_at: '2026-12-13T20:00:00Z' }) === null, 'kickoff');
  });
  const crossDb = () => {
    const Database = require('better-sqlite3');
    const { migrations } = require('../migrations');
    const db = new Database(':memory:');
    for (const id of ['140_betby_snapshot', '141_pinnacle_snapshot']) migrations.find((m) => m.id === id).up(db);
    return db;
  };
  t.test('cross: a Pinnacle line taken down (NULL odd) is not a fair price', () => {
    const db = crossDb();
    const ko = '2026-12-13T18:00:00.000Z', at = '2026-12-13T12:00:00.000Z', later = '2026-12-13T12:30:00.000Z';
    db.prepare(`INSERT INTO betby_events (brand, event_id, sport, tournament, type, scheduled_at, home, away)
      VALUES ('auge','e1','Futebol','Liga','match',?,'Alfa','Beta')`).run(ko);
    db.prepare(`INSERT INTO betby_odds VALUES ('auge','e1','16','hcp=-1','1714',2.30,?)`).run(at);
    db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, league, home, away, start_at)
      VALUES (9,'football','Liga','Alfa','Beta',?)`).run(ko);
    const po = db.prepare(`INSERT INTO pinnacle_odds VALUES (9,0,'spread',?,?,?,?)`);
    po.run(-1, 'home', 1.83, at); po.run(1, 'away', 1.91, at);
    po.run(-1, 'home', null, later); po.run(1, 'away', null, later);
    t.assert(crossNow(db, Date.parse('2026-12-13T13:00:00Z')).length === 0, 'withdrawn line priced');
  });
  t.test('cross: tennis games handicap is not compared with Pinnacle\'s sets spread', () => {
    const db = crossDb();
    const ko = '2026-12-13T18:00:00.000Z', at = '2026-12-13T12:00:00.000Z';
    db.prepare(`INSERT INTO betby_events (brand, event_id, sport, tournament, type, scheduled_at, home, away)
      VALUES ('auge','e1','Ténis','ATP','match',?,'Loof, Thijmen','Jesse Delaney')`).run(ko);
    db.prepare(`INSERT INTO betby_odds VALUES ('auge','e1','187','hcp=1.5','1714',1.78,?)`).run(at);
    db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, league, home, away, start_at)
      VALUES (9,'tennis','ATP','Thijmen Loof','Jesse Delaney',?)`).run(ko);
    const po = db.prepare(`INSERT INTO pinnacle_odds VALUES (9,0,'spread',?,?,?,?)`);
    po.run(1.5, 'home', 1.469, at); po.run(-1.5, 'away', 2.66, at);
    t.assert(crossNow(db, Date.parse('2026-12-13T13:00:00Z')).length === 0, 'games vs sets compared');
  });
};
