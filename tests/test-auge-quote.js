'use strict';
// lib/auge-quote: the auge price one of our picks had at a given moment.
const Database = require('better-sqlite3');
const { augeQuote, priceTipAtAuge } = require('../lib/auge-quote');

const KICK = '2026-12-20T17:30:00.000Z';
const KICK_MS = Date.parse(KICK);
const HOUR = 3600e3;

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE betby_events (brand TEXT, event_id TEXT, sport_id TEXT, sport TEXT, category TEXT,
      tournament TEXT, type TEXT, scheduled_at TEXT, home TEXT, away TEXT, first_seen_at TEXT, last_seen_at TEXT);
    CREATE TABLE betby_odds (brand TEXT, event_id TEXT, market_id TEXT, specifier TEXT, outcome_id TEXT, odd REAL,
      captured_at TEXT);`);
  const ev = (id, sport, home, away, at = KICK) => db.prepare(`INSERT INTO betby_events (brand, event_id, sport, type,
    scheduled_at, home, away, last_seen_at) VALUES ('auge', ?, ?, 'match', ?, ?, ?, ?)`)
    .run(id, sport, at, home, away, new Date(KICK_MS - HOUR - 5 * 60e3).toISOString());
  const odd = (id, market, spec, outcome, price, atMs) => db.prepare(`INSERT INTO betby_odds VALUES ('auge', ?, ?, ?, ?,
    ?, ?)`).run(id, market, spec, outcome, price, new Date(atMs).toISOString());
  return { db, ev, odd };
}

module.exports = function (t) {
  t.test('auge-quote: the price is the last one auge showed before the pick was sent', () => {
    const fx = fixture();
    fx.ev('e1', 'Futebol', 'Getafe', 'Levante');
    fx.odd('e1', '1', '', '1', 2.10, KICK_MS - 10 * HOUR);
    fx.odd('e1', '1', '', '1', 1.95, KICK_MS - 2 * HOUR);
    const q = augeQuote(fx.db, { sport: 'football', team1: 'Getafe', team2: 'Levante', startAt: KICK,
      marketId: '1X2_H', side: 't1' }, KICK_MS - 5 * HOUR);
    t.assert(q.odd === 2.10, JSON.stringify(q));
  });

  t.test('auge-quote: teams listed the other way round still price our side with its own handicap line', () => {
    const fx = fixture();
    fx.ev('e2', 'Futebol', 'Levante', 'Getafe');
    // auge hcp is Levante's (home) line: Levante -0.5 / Getafe +0.5.
    fx.odd('e2', '16', 'hcp=-0.5', '1714', 2.30, KICK_MS - 5 * HOUR);
    fx.odd('e2', '16', 'hcp=-0.5', '1715', 1.58, KICK_MS - 5 * HOUR);
    // Football MT store the home (Getafe) line on both sides: Getafe +0.5.
    const q = augeQuote(fx.db, { sport: 'football', team1: 'Getafe', team2: 'Levante', startAt: KICK,
      marketId: 'handicap', side: 'home', line: 0.5 }, KICK_MS - HOUR);
    t.assert(q.odd === 1.58, JSON.stringify(q));
  });

  t.test('auge-quote: a pick sent after kickoff has no auge price (pre-match feed)', () => {
    const fx = fixture();
    fx.ev('e3', 'Counter-Strike', 'GenOne', 'Nice Try');
    fx.odd('e3', '186', '', '4', 1.80, KICK_MS - HOUR);
    const q = augeQuote(fx.db, { sport: 'cs', team1: 'GenOne', team2: 'Nice Try', startAt: KICK, marketId: 'ML',
      side: 't1' }, KICK_MS + 10 * 60e3);
    // The event id still comes: the odds cleanup keeps every event a tip was recorded on.
    t.assert(q.reason === 'after_kickoff' && q.eventId === 'e3', JSON.stringify(q));
  });

  t.test('auge-quote: esports kickoff drifting over an hour between sources still pairs', () => {
    const fx = fixture();
    fx.ev('e4', 'Valorant', 'CGN Esports', 'Team Liquid', new Date(KICK_MS - 70 * 60e3).toISOString());
    fx.odd('e4', '331', 'hcp=-2.5|mapnr=1', '1715', 1.85, KICK_MS - 3 * HOUR);
    const q = augeQuote(fx.db, { sport: 'valorant', team1: 'CGN Esports', team2: 'Team Liquid', startAt: KICK,
      marketId: 'handicap_rounds_map1', side: 'team2', line: 2.5 }, KICK_MS - 2 * HOUR);
    t.assert(q.odd === 1.85, JSON.stringify(q));
  });

  t.test('auge-quote: with no recorded start, the next meeting after the pick is used', () => {
    const fx = fixture();
    fx.ev('e5', 'Basquetebol', 'Boston Celtics', 'Miami Heat');
    fx.odd('e5', '219', '', '5', 2.40, KICK_MS - 6 * HOUR);
    const q = augeQuote(fx.db, { sport: 'basket', team1: 'Boston Celtics', team2: 'Miami Heat', startAt: null,
      marketId: 'ML', side: 't2' }, KICK_MS - 4 * HOUR);
    t.assert(q.odd === 2.40, JSON.stringify(q));
  });

  t.test('auge-quote: CS team aliases pair (NAVI Junior on our side, Natus Vincere Junior on auge)', () => {
    const fx = fixture();
    fx.ev('e6', 'Counter-Strike', 'Natus Vincere Junior', 'Prestige Esport');
    fx.odd('e6', '186', '', '5', 2.05, KICK_MS - 3 * HOUR);
    const q = augeQuote(fx.db, { sport: 'cs', team1: 'NAVI Junior', team2: 'Prestige', startAt: KICK, marketId: 'ML',
      side: 't2' }, KICK_MS - HOUR);
    t.assert(q.odd === 2.05, JSON.stringify(q));
  });

  t.test('auge-quote: a market the bettor cannot place has no quote', () => {
    const fx = fixture();
    const q = augeQuote(fx.db, { sport: 'basket', team1: 'A', team2: 'B', startAt: KICK, marketId: 'total',
      side: 'over', line: 220.5 }, KICK_MS - HOUR);
    t.assert(q.reason === 'no_auge_market', JSON.stringify(q));
  });
  t.test('priceTipAtAuge: keeps the sender probability and re-prices EV at the auge odd', () => {
    const fx = fixture();
    fx.ev('p1', 'Counter-Strike', 'GenOne', 'Nice Try');
    fx.odd('p1', '186', '', '4', 1.90, KICK_MS - 3 * HOUR);
    // Sent at Pinnacle 2.00 with EV +10% -> p = 0.55; at auge 1.90: EV = 0.55*1.90 - 1 = +4.5%.
    const r = priceTipAtAuge(fx.db, { sport: 'cs', p1: 'GenOne', p2: 'Nice Try', tipParticipant: 'GenOne',
      odds: 2.00, ev: 10, marketType: 'ML', matchStartAt: KICK }, { minEvPct: 2, nowMs: KICK_MS - HOUR });
    t.assert(r.odd === 1.90 && Math.abs(r.ev - 4.5) < 1e-9, JSON.stringify(r));
    t.assert(Math.abs(r.minOdd - 1.02 / 0.55) < 1e-9, JSON.stringify(r));
  });

  t.test('priceTipAtAuge: MT payloads are quoted by their scanner market/side/line', () => {
    const fx = fixture();
    fx.ev('p2', 'Valorant', 'CGN Esports', 'Team Liquid');
    fx.odd('p2', '331', 'hcp=-2.5|mapnr=1', '1715', 1.85, KICK_MS - 3 * HOUR);
    const r = priceTipAtAuge(fx.db, { sport: 'valorant', p1: 'CGN Esports', p2: 'Team Liquid',
      tipParticipant: 'Team Liquid +2.5', odds: 1.95, ev: 8, marketType: 'HANDICAP_ROUNDS_MAP1', matchStartAt: KICK,
      mtSourceMarket: 'handicap_rounds_map1', mtSourceSide: 'team2', mtSourceLine: 2.5 }, { nowMs: KICK_MS - HOUR });
    t.assert(r.odd === 1.85, JSON.stringify(r));
  });

  t.test('priceTipAtAuge: a match auge does not list has no price', () => {
    const fx = fixture();
    const r = priceTipAtAuge(fx.db, { sport: 'cs2', p1: 'A', p2: 'B', tipParticipant: 'A', odds: 2, ev: 5,
      marketType: 'ML', matchStartAt: KICK }, { nowMs: KICK_MS - HOUR });
    t.assert(r.reason === 'no_auge_event', JSON.stringify(r));
  });
  t.test('auge-quote: a line auge took down has no price, not its last odd', () => {
    const fx = fixture();
    fx.ev('w1', 'Counter-Strike', 'GenOne', 'Nice Try');
    fx.odd('w1', '186', '', '4', 1.80, KICK_MS - 3 * HOUR);
    fx.db.prepare(`INSERT INTO betby_odds VALUES ('auge', 'w1', '186', '', '4', NULL, ?)`)
      .run(new Date(KICK_MS - 2 * HOUR).toISOString());
    const q = augeQuote(fx.db, { sport: 'cs', team1: 'GenOne', team2: 'Nice Try', startAt: KICK, marketId: 'ML',
      side: 't1' }, KICK_MS - HOUR);
    t.assert(q.reason === 'auge_line_withdrawn', JSON.stringify(q));
  });

  t.test('priceTipAtAuge: an event the feed stopped listing has no price, however long its last odd stood', () => {
    const fx = fixture();
    fx.ev('s1', 'Counter-Strike', 'GenOne', 'Nice Try');
    fx.odd('s1', '186', '', '4', 1.90, KICK_MS - 3 * HOUR);
    const at = (nowMs) => priceTipAtAuge(fx.db, { sport: 'cs', p1: 'GenOne', p2: 'Nice Try', tipParticipant: 'GenOne',
      odds: 2.00, ev: 10, marketType: 'ML', matchStartAt: KICK }, { nowMs });
    t.assert(at(KICK_MS - HOUR + 10 * 60e3).odd === 1.90, 'seen 15 min ago is still a price');
    t.assert(at(KICK_MS - HOUR + 11 * 60e3).reason === 'auge_price_stale', 'older is not');
    fx.db.prepare('UPDATE betby_events SET last_seen_at = NULL').run();
    t.assert(at(KICK_MS - HOUR).reason === 'auge_price_stale', 'unknown sighting fails closed');
  });
};
