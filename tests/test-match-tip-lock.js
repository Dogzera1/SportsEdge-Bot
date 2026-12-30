'use strict';

// One pre-match shadow tip per game across both tip tables and every market (lib/match-tip-lock).
const { findOpenMatchTip } = require('../lib/match-tip-lock');
const { logShadowTip } = require('../lib/market-tips-shadow');
const { seedDb, ts, iso, addTip } = require('./test-mt-shadow-settle-guards').helpers;

function addMl(db, o) {
  db.prepare(`INSERT INTO tips (sport, match_id, participant1, participant2, market_type, tip_participant, match_start_at,
    sent_at, result, is_live, is_shadow, archived) VALUES (@sport, @match_id, @p1, @p2, @market, @p1, @start, @sent,
    @result, @live, @shadow, @archived)`).run({ sport: 'football', match_id: 'pin_fb_10', p1: 'Liverpool', p2: 'Hull City',
    market: '1X2_H', start: iso(5), sent: ts(-1), result: null, live: 0, shadow: 1, archived: 0, ...o });
}
const hull = { id: 'pin_fb_10', team1: 'Hull City', team2: 'Liverpool', time: iso(5) };
const find = (db, o) => findOpenMatchTip(db, { sport: 'football', matchId: 'x', team1: 'Hull City', team2: 'Liverpool',
  startAt: iso(5), ...o });

module.exports = function (t) {
  t.test('a handicap is refused when the winner tip of the same game is open (Hull x Liverpool)', () => {
    const db = seedDb();
    addMl(db);
    const r = logShadowTip(db, { sport: 'football_svs', match: hull,
      tip: { market: 'handicap', line: 0.5, side: 'home', odd: 1.95, pModel: 0.55, ev: 7 } });
    t.assert(r === false, `expected refusal, got ${r}`);
    t.assert(db.prepare('SELECT COUNT(*) n FROM market_tips_shadow').get().n === 0, 'nothing recorded');
  });

  t.test('two market keys of one sport share the game (hockey winner + regulation handicap)', () => {
    const db = seedDb();
    const match = { id: 'pin_hk_7', team1: 'Storhamar', team2: 'Valerenga', time: iso(3) };
    const tip = { market: 'ML', side: 'team1', odd: 1.9, pModel: 0.56, ev: 6 };
    t.assert(logShadowTip(db, { sport: 'hockey_svs', match, tip }) === true, 'the first tip is recorded');
    const second = logShadowTip(db, { sport: 'hockey_reg_svs', match,
      tip: { market: 'handicap', line: -1.5, side: 'team1', odd: 2.5, pModel: 0.42, ev: 5 } });
    t.assert(second === false, 'the second is refused');
  });

  t.test('player props have their own limit: one per player and game, apart from the basketball tips', () => {
    const db = seedDb();
    const game = { team2: 'Denver Nuggets x LA Clippers', startAt: iso(4) };
    addTip(db, { sport: 'basket', team1: 'Denver Nuggets', team2: 'Los Angeles Clippers', market: 'handicap',
      created_at: ts(-2), match_start_at: iso(4) });
    const prop = (o) => findOpenMatchTip(db, { sport: 'nba_props', matchId: 'pin_prop_2', team1: 'Nikola Jokic',
      ...game, ...o });
    t.assert(prop() === null, 'a basketball tip does not hold the props');
    addTip(db, { sport: 'nba_props', team1: 'Jamal Murray', team2: game.team2, market: 'player_points',
      created_at: ts(-1), match_start_at: iso(4), match_id_ref: 'pin_prop_1' });
    t.assert(prop() === null, 'another player of the same game is free');
    const same = { team1: 'Jamal Murray' };
    t.assert(prop(same)?.market === 'player_points', 'the rebounds of the same player are refused');
    t.assert(prop({ ...same, team2: 'Phoenix Suns x Utah Jazz' }) === null, 'another game is free');
    const r = findOpenMatchTip(db, { sport: 'basket', matchId: 'basket_espn_1', team1: 'Los Angeles Clippers',
      team2: 'Denver Nuggets', startAt: iso(4) });
    t.assert(r && r.sport === 'basket', 'a prop does not hold the basketball tips');
  });

  t.test('basketball: the total lives with the winner or the handicap; two sides of one group do not', () => {
    const db = seedDb();
    const match = { id: 'basket_espn_5', team1: 'Utah Jazz', team2: 'Phoenix Suns', time: iso(4) };
    const log = (market, side) => logShadowTip(db, { sport: 'basket', match,
      tip: { market, line: 5.5, side, odd: 1.9, pModel: 0.56, ev: 6 } });
    addMl(db, { sport: 'basket', match_id: 'basket_espn_5', p1: 'Utah Jazz', p2: 'Phoenix Suns', market: 'ML' });
    t.assert(log('handicap', 'team1') === false, 'the winner holds the handicap');
    t.assert(log('total', 'over') === true, 'the total is free');
    t.assert(log('total_q1', 'over') === false, 'the total holds the quarter total');
    const cand = { sport: 'basket', matchId: 'basket_espn_5', team1: 'Utah Jazz', team2: 'Phoenix Suns', startAt: iso(4) };
    t.assert(findOpenMatchTip(db, cand), 'without a market any open tip holds the game');
  });

  t.test('football: the goals stay tied to the winner (r = 0.17)', () => {
    const db = seedDb();
    addMl(db);
    t.assert(find(db, { matchId: 'pin_fb_10', market: 'totals' }), 'expected the winner tip to hold the game');
  });

  t.test('the same source id is the same game even when the names are spelled apart', () => {
    const db = seedDb();
    addMl(db, { match_id: 'pin_fb_77::softvssharp::h', p1: 'Noruega', p2: 'Letonia' });
    t.assert(find(db, { matchId: 'pin_fb_77', team1: 'Norway', team2: 'Latvia' }), 'expected a match by id');
  });

  t.test('live, real, settled and archived tips do not hold the game', () => {
    const db = seedDb();
    addMl(db, { live: 1 });
    addMl(db, { shadow: 0 });
    addMl(db, { result: 'win' });
    addMl(db, { archived: 1 });
    t.assert(find(db) === null, JSON.stringify(find(db)));
  });

  t.test('another sport, another opponent or another day is another game', () => {
    const db = seedDb();
    addMl(db);
    t.assert(find(db, { sport: 'cs' }) === null, 'other sport');
    t.assert(find(db, { team1: 'Everton' }) === null, 'other opponent');
    t.assert(find(db, { startAt: iso(5 + 48) }) === null, 'other day');
  });

  t.test('without a kickoff on the open tip, only one sent in the last 24h holds the game', () => {
    const recent = seedDb(), old = seedDb();
    addMl(recent, { start: null, sent: ts(-3) });
    addMl(old, { start: null, sent: ts(-30) });
    t.assert(find(recent), 'sent 3h ago');
    t.assert(find(old) === null, 'sent 30h ago');
  });

  t.test('a live tip is recorded even with a pre-match tip open', () => {
    const db = seedDb();
    addMl(db);
    const r = logShadowTip(db, { sport: 'football', match: hull, isLive: true,
      tip: { market: 'totals', line: 2.5, side: 'over', odd: 1.95, pModel: 0.55, ev: 7, pricedAtMs: Date.now() } });
    t.assert(r === true, `got ${r}`);
  });

  t.test('the refused tip is kept in the rejection log', () => {
    const db = seedDb();
    db.exec(`CREATE TABLE ml_gate_rejected_audit (sport, match_id, league, team1, team2, tip_participant, pick_side, odd,
      ev_pct, model_p_pick, conf, is_live, rejected_by_gate, gate_meta, rejected_at)`);
    addMl(db, { p1: 'Refused A', p2: 'Refused B', match_id: 'pin_fb_88' });
    logShadowTip(db, { sport: 'football', match: { id: 'pin_fb_88', team1: 'Refused A', team2: 'Refused B', time: iso(5) },
      tip: { market: 'totals', line: 2.5, side: 'over', odd: 1.95, pModel: 0.55, ev: 7 } });
    const r = db.prepare('SELECT rejected_by_gate g, odd, gate_meta m FROM ml_gate_rejected_audit').get();
    t.assert(r && r.g === 'one_tip_per_match:totals' && r.odd === 1.95 && JSON.parse(r.m).line === 2.5, JSON.stringify(r));
  });
};
