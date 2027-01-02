'use strict';
// lib/fair-close: de-vigged Pinnacle closing probability of a pick (measurement only; no money path).

const Database = require('better-sqlite3');
const { fairClose, clvFairPct, pickFromTip, pickFromMarketTip, resolveMatchup } = require('../lib/fair-close');

const START = '2026-12-20T18:00:00Z';
function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE pinnacle_events (matchup_id INTEGER, sport_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT,
             start_at TEXT, first_seen_at TEXT, last_seen_at TEXT);
           CREATE TABLE pinnacle_odds (matchup_id INTEGER, period INTEGER, type TEXT, line REAL, side TEXT, odd REAL,
             captured_at TEXT);`);
  db.prepare('INSERT INTO pinnacle_events (matchup_id, sport, home, away, start_at) VALUES (?, ?, ?, ?, ?)')
    .run(100, 'esports', 'Alpha', 'Beta', START);
  db.prepare('INSERT INTO pinnacle_events (matchup_id, sport, home, away, start_at) VALUES (?, ?, ?, ?, ?)')
    .run(200, 'football', 'Home FC', 'Away FC', START);
  const ins = db.prepare('INSERT INTO pinnacle_odds VALUES (?, ?, ?, ?, ?, ?, ?)');
  // esports moneyline: an early price, the close, and a post-start (in-play) price that must be ignored
  ins.run(100, 0, 'moneyline', null, 'home', 1.80, '2026-12-20T10:00:00Z');
  ins.run(100, 0, 'moneyline', null, 'away', 2.00, '2026-12-20T10:00:00Z');
  ins.run(100, 0, 'moneyline', null, 'home', 1.50, '2026-12-20T17:45:00Z');
  ins.run(100, 0, 'moneyline', null, 'away', 2.60, '2026-12-20T17:45:00Z');
  ins.run(100, 0, 'moneyline', null, 'home', 3.00, '2026-12-20T18:30:00Z');
  ins.run(100, 0, 'moneyline', null, 'away', 1.35, '2026-12-20T18:30:00Z');
  // map 1 spread (home -1.5) and maps total 2.5
  ins.run(100, 1, 'spread', -1.5, 'home', 2.10, '2026-12-20T17:45:00Z');
  ins.run(100, 1, 'spread', 1.5, 'away', 1.75, '2026-12-20T17:45:00Z');
  ins.run(100, 0, 'total', 2.5, 'over', 1.95, '2026-12-20T17:45:00Z');
  ins.run(100, 0, 'total', 2.5, 'under', 1.85, '2026-12-20T17:45:00Z');
  // football 1X2
  ins.run(200, 0, 'moneyline', null, 'home', 2.20, '2026-12-20T17:45:00Z');
  ins.run(200, 0, 'moneyline', null, 'draw', 3.40, '2026-12-20T17:45:00Z');
  ins.run(200, 0, 'moneyline', null, 'away', 3.30, '2026-12-20T17:45:00Z');
  return db;
}

module.exports = function (t) {
  t.test('close = last price of every leg at or before kickoff, not in-play', () => {
    const r = fairClose(makeDb(), { matchId: 'pin_cs_100', sport: 'cs', team1: 'Alpha', team2: 'Beta', startAt: START,
      kind: 'moneyline', side: 'team1' });
    t.assert(r.ok && r.closeOdds.join('/') === '1.5/2.6', JSON.stringify(r));
    t.assert(r.pFair > 0.6 && r.pFair < 0.66, `pFair ${r.pFair}`);
  });
  t.test('matchup found by teams + start when the id is not Pinnacle; team1 = Pinnacle away is mapped', () => {
    const r = fairClose(makeDb(), { matchId: 'cs_ps_9', sport: 'cs', team1: 'Beta', team2: 'Alpha', startAt: START,
      kind: 'moneyline', side: 'team1' });
    t.assert(r.ok && r.matchupId === 100 && r.pFair < 0.4, JSON.stringify(r));
  });
  t.test('ESPN "LA Clippers" finds the Pinnacle game of the "Los Angeles Clippers"', () => {
    const db = makeDb();
    db.prepare("UPDATE pinnacle_events SET sport = 'basket', home = 'Los Angeles Clippers', away = 'Memphis Grizzlies' WHERE matchup_id = 100").run();
    const r = fairClose(db, { matchId: 'espn_1', sport: 'basket', team1: 'LA Clippers', team2: 'Memphis Grizzlies',
      startAt: START, kind: 'moneyline', side: 'team1' });
    t.assert(r.ok && r.closeOdds.join('/') === '1.5/2.6', JSON.stringify(r));
  });
  t.test('spread: team2 leg is the negated team1 line, on the map period', () => {
    const r = fairClose(makeDb(), { matchId: 'pin_cs_100', sport: 'cs', team1: 'Alpha', team2: 'Beta', startAt: START,
      kind: 'spread', period: 1, side: 'team2', line: -1.5 });
    t.assert(r.ok && r.closeOdds.join('/') === '2.1/1.75' && r.pFair > 0.5, JSON.stringify(r));
  });
  t.test('3-way football draw uses all three legs', () => {
    const r = fairClose(makeDb(), { matchId: 'pin_fb_200', sport: 'football', team1: 'Home FC', team2: 'Away FC',
      startAt: START, kind: 'moneyline', side: 'draw', threeWay: true });
    t.assert(r.ok && r.closeOdds.length === 3 && r.pFair > 0.26 && r.pFair < 0.31, JSON.stringify(r));
  });
  t.test('live pick and missing line give a reason, not a number', () => {
    const db = makeDb();
    const base = { matchId: 'pin_cs_100', sport: 'cs', team1: 'Alpha', team2: 'Beta', startAt: START };
    t.assert(fairClose(db, { ...base, kind: 'moneyline', side: 'team1', isLive: true }).reason === 'live', 'live');
    t.assert(fairClose(db, { ...base, kind: 'total', side: 'over', line: 3.5 }).reason === 'no_close', 'alt line');
  });
  t.test('clvFairPct = odd × pFair − 1', () => {
    t.assert(Math.abs(clvFairPct(2.2, 0.5) - 10) < 1e-9, 'clv');
  });
  t.test('row adapters: MAP2_WINNER → moneyline period 2; home handicap → team1 spread; kills unsupported', () => {
    const tip = pickFromTip({ market_type: 'MAP2_WINNER', sport: 'cs', participant1: 'Alpha', participant2: 'Beta',
      tip_participant: 'Beta', match_id: 'x', match_start_at: START });
    t.assert(tip.kind === 'moneyline' && tip.period === 2 && tip.side === 'team2', JSON.stringify(tip));
    const mt = pickFromMarketTip({ sport: 'football', market: 'handicap', side: 'home', line: -0.5 });
    t.assert(mt.kind === 'spread' && mt.side === 'team1' && mt.line === -0.5, JSON.stringify(mt));
    t.assert(pickFromMarketTip({ sport: 'dota2', market: 'totalKills', side: 'under', line: 50.5 }) === null, 'kills');
  });

  t.test('own-side handicap line: a team2 +1.5 is Pinnacle away +1.5; football keeps the home line', () => {
    const row = { sport: 'cs', market: 'handicap_rounds_map1', side: 'team2', line: 1.5, team1: 'Alpha', team2: 'Beta',
      match_id_ref: 'pin_cs_100', match_start_at: START, created_at: '2026-12-20 10:00:00' };
    const r = fairClose(makeDb(), pickFromMarketTip(row));
    t.assert(r.ok && r.closeOdds.join('/') === '2.1/1.75', JSON.stringify(r));
    const fb = pickFromMarketTip({ sport: 'football', market: 'handicap', side: 'away', line: -0.5 });
    t.assert(fb.side === 'team2' && fb.line === -0.5, JSON.stringify(fb));
  });
  t.test('a pick sent after the start has no pre-match close, whatever is_live says', () => {
    const mt = pickFromMarketTip({ sport: 'cs', market: 'total', side: 'under', line: 2.5, is_live: 0,
      match_start_at: START, created_at: '2026-12-20 18:51:00' });
    const tip = pickFromTip({ market_type: 'ML', sport: 'cs', participant1: 'A', participant2: 'B', tip_participant: 'A',
      is_live: 0, match_start_at: START, sent_at: '2026-12-20 17:59:00' });
    t.assert(mt.isLive === true && tip.isLive === false, `${mt.isLive} ${tip.isLive}`);
  });
  t.test('tennis games handicap closes on the "(Games)" listing, never on the sets line of the match', () => {
    const db = makeDb();
    db.exec('ALTER TABLE pinnacle_events ADD COLUMN parent_id INTEGER');
    const ev = db.prepare(`INSERT INTO pinnacle_events (matchup_id, sport, home, away, start_at, parent_id)
      VALUES (?, 'tennis', ?, ?, ?, ?)`);
    ev.run(300, 'Ann', 'Bea', START, null);
    const odd = db.prepare("INSERT INTO pinnacle_odds VALUES (?, 0, 'spread', ?, ?, ?, '2026-12-20T17:00:00Z')");
    odd.run(300, -2.5, 'home', 5.0); odd.run(300, 2.5, 'away', 1.15);
    const tip = { sport: 'tennis', market: 'handicapGames', match_id_ref: 'tennis_pin_300', team1: 'Ann', team2: 'Bea',
      side: 'away', line: 2.5, match_start_at: START, created_at: '2026-12-20 10:00:00' };
    t.assert(fairClose(db, pickFromMarketTip(tip)).reason === 'no_close', 'without the games listing');
    ev.run(301, 'Ann (Games)', 'Bea (Games)', START, 300);
    odd.run(301, -2.5, 'home', 2.10); odd.run(301, 2.5, 'away', 1.75);
    const r = fairClose(db, pickFromMarketTip(tip));
    t.assert(r.ok && r.closeOdds.join('/') === '2.1/1.75' && r.pFair > 0.5, JSON.stringify(r));
    t.assert(pickFromMarketTip({ ...tip, market: 'handicapSets' }) === null, 'sets stay unmapped');
  });
  t.test('a match found by name is never its corners listing', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE pinnacle_events (matchup_id INTEGER, sport TEXT, league TEXT, home TEXT, away TEXT, start_at TEXT)');
    const add = db.prepare("INSERT INTO pinnacle_events VALUES (?, 'football', 'L', ?, ?, ?)");
    add.run(1, 'Home FC (Corners)', 'Away FC (Corners)', START);
    add.run(2, 'Home FC', 'Away FC', START);
    const mu = resolveMatchup(db, { sport: 'football', team1: 'Home FC', team2: 'Away FC', startAt: START });
    t.assert(mu.matchupId === 2, `matchup ${mu.matchupId}`);
  });
};
