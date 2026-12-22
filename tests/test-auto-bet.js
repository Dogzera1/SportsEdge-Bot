'use strict';
// lib/auto-bet: odd floor, match key, source and the enqueue gates (stake, daily and match caps).
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  minOddFor, matchKeyOf, sourceOf, enqueueAutoBet, fireAutoBetHook,
  claimNextAutoBet, resolveAutoBet, recoverStalePlacing, expireStaleQueued, isHalted, haltAutoBet, clearHalts,
  resolveUnknownAutoBet, autoBetSummary,
} = require('../lib/auto-bet');

const NOW = Date.parse('2026-12-17T15:00:00Z');
const ON = { AUTO_BET_ENABLED: 'true' };

function freshDb() {
  const tempPath = path.join(os.tmpdir(),
    `sportsedge-autobet-q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const { db } = require('../lib/database')(tempPath);
  const cleanup = () => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tempPath + suffix); } catch (_) { /* temp file may not exist */ }
    }
  };
  return { db, cleanup };
}

let tipSeq = 0;
function insertTip(db, o = {}) {
  tipSeq++;
  const r = {
    sport: 'cs', match_id: `cs_ps_${100 + tipSeq}`, market_type: 'ML', stake: '1u', odds: 2.0,
    is_shadow: 0, is_live: 0, archived: 0, participant1: 'A', participant2: 'B', event_name: 'League',
    tip_participant: 'A', stake_reais: null, open_odds: null, tip_context_json: null, ...o,
  };
  const info = db.prepare(`INSERT INTO tips (sport, match_id, market_type, stake, odds, is_shadow, is_live,
    archived, participant1, participant2, event_name, tip_participant, stake_reais, open_odds, tip_context_json)
    VALUES (@sport, @match_id, @market_type, @stake, @odds, @is_shadow, @is_live, @archived, @participant1,
    @participant2, @event_name, @tip_participant, @stake_reais, @open_odds, @tip_context_json)`).run(r);
  return db.prepare('SELECT * FROM tips WHERE id = ?').get(info.lastInsertRowid);
}

function insertBet(db, o = {}) {
  const r = {
    tip_id: 900000 + (++tipSeq), match_key: `other_${tipSeq}`, status: 'queued', stake_brl: 5,
    created_at: new Date(NOW).toISOString(), ...o,
  };
  db.prepare(`INSERT INTO auto_bets (tip_id, book, match_key, sport, source, status, requested_odd, min_odd,
    stake_units, stake_brl, request_json, created_at, updated_at)
    VALUES (@tip_id, 'auge', @match_key, 'cs', 'model', @status, 2, 1.9, 1, @stake_brl, '{}', @created_at,
    @created_at)`).run(r);
}

const OPTS = { marketId: 'ML', side: 't1', line: null };

module.exports = function (t) {
  t.test('minOddFor: 5% below tip odd by default', () => {
    const v = minOddFor({ odds: 2.00, matchId: 'x', sport: 'cs' }, {});
    t.assert(Math.abs(v - 1.90) < 1e-9, `got ${v}`);
  });

  t.test('minOddFor: an auge-priced tip never floors below its break-even odd (rounded up)', () => {
    const v = minOddFor({ odds: 2.00, matchId: 'x', sport: 'cs', augeMinOdd: 1.9512 }, {});
    t.assert(Math.abs(v - 1.96) < 1e-9, `got ${v}`);
  });

  t.test('minOddFor: sport env overrides global', () => {
    const env = { CS_AUGE_AUTO_BET_MAX_SLIPPAGE_PCT: '2', AUGE_AUTO_BET_MAX_SLIPPAGE_PCT: '8' };
    const v = minOddFor({ odds: 2.00, matchId: 'x', sport: 'cs' }, env);
    t.assert(Math.abs(v - 1.96) < 1e-9, `got ${v}`);
  });

  t.test('minOddFor: live-fair ignores slippage', () => {
    const v = minOddFor({ odds: 1.85, matchId: 'cs_ps_9_MAP2::livefair::3', sport: 'cs' },
      { AUGE_AUTO_BET_MAX_SLIPPAGE_PCT: '8' });
    t.assert(Math.abs(v - 1.85) < 1e-9, `got ${v}`);
  });

  t.test('matchKeyOf strips signal and map', () => {
    t.assert(matchKeyOf('cs_ps_9_MAP2::livefair::3') === 'cs_ps_9', matchKeyOf('cs_ps_9_MAP2::livefair::3'));
  });

  t.test('sourceOf: svs, livefair, mt marker, model', () => {
    t.assert(sourceOf({ match_id: 'x::softvssharp::1', market_type: 'ML' }) === 'svs');
    t.assert(sourceOf({ match_id: 'x_MAP1::livefair::2', market_type: 'MAP1_WINNER' }) === 'livefair');
    const mtCtx = JSON.stringify({ factors: [{ label: 'MT', value: 'total/over' }] });
    t.assert(sourceOf({ match_id: 'x', market_type: 'TOTAL', tip_context_json: mtCtx }) === 'mt');
    t.assert(sourceOf({ match_id: 'x', market_type: 'OVER_2.5', tip_context_json: '{"factors":[]}' }) === 'model');
    t.assert(sourceOf({ match_id: 'x', market_type: 'MAP2_WINNER', tip_context_json: null }) === 'model');
    t.assert(sourceOf({ match_id: 'x', market_type: 'HANDICAP', tip_context_json: null }) === 'mt');
  });

  const { db, cleanup } = freshDb();
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM auto_bets').get().n;

  t.test('enqueue: disabled → no row', () => {
    const tip = insertTip(db);
    const r = enqueueAutoBet(db, tip, OPTS, {}, NOW);
    t.assert(r.queued === false && r.reason === 'disabled', JSON.stringify(r));
    t.assert(count() === 0, 'row inserted');
  });

  t.test('enqueue: shadow tip not queued', () => {
    const r = enqueueAutoBet(db, insertTip(db, { is_shadow: 1 }), OPTS, ON, NOW);
    t.assert(r.queued === false && r.reason === 'shadow', JSON.stringify(r));
  });

  t.test('enqueue: live model tip not queued', () => {
    const r = enqueueAutoBet(db, insertTip(db, { is_live: 1 }), OPTS, ON, NOW);
    t.assert(r.queued === false && r.reason === 'live_not_supported', JSON.stringify(r));
  });

  t.test('enqueue: live-fair live tip queued', () => {
    const tip = insertTip(db, { is_live: 1, match_id: 'cs_ps_50_MAP1::livefair::1', market_type: 'MAP1_WINNER' });
    const r = enqueueAutoBet(db, tip, OPTS, ON, NOW);
    t.assert(r.queued === true && r.id > 0, JSON.stringify(r));
    const row = db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(r.id);
    t.assert(row.source === 'livefair' && row.is_live === 1 && row.match_key === 'cs_ps_50', JSON.stringify(row));
    t.assert(row.status === 'queued' && Math.abs(row.min_odd - 2.0) < 1e-9, JSON.stringify(row));
  });

  t.test('enqueue: 3u tip cut to R$10 / 2u', () => {
    const tip = insertTip(db, { stake: '3u' });
    const r = enqueueAutoBet(db, tip, OPTS, ON, NOW);
    const row = db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(r.id);
    t.assert(Math.abs(row.stake_brl - 10) < 1e-9 && Math.abs(row.stake_units - 2) < 1e-9, JSON.stringify(row));
    const req = JSON.parse(row.request_json);
    t.assert(req.marketId === 'ML' && req.side === 't1' && req.team1 === 'A' && req.league === 'League',
      row.request_json);
  });

  t.test('enqueue: second call for same tip → duplicate', () => {
    const tip = insertTip(db);
    t.assert(enqueueAutoBet(db, tip, OPTS, ON, NOW).queued === true, 'first not queued');
    const r = enqueueAutoBet(db, tip, OPTS, ON, NOW);
    t.assert(r.queued === false && r.reason === 'duplicate', JSON.stringify(r));
  });
  cleanup();

  t.test('enqueue: daily cap counts queued+placing+placed in the BRT day', () => {
    const fx = freshDb();
    const lateYesterdayBrt = '2026-12-17T01:00:00.000Z';
    insertBet(fx.db, { stake_brl: 20, status: 'placed', created_at: lateYesterdayBrt });
    insertBet(fx.db, { stake_brl: 25, status: 'queued', created_at: lateYesterdayBrt });
    insertBet(fx.db, { stake_brl: 40, status: 'failed', created_at: '2026-12-17T12:00:00.000Z' });
    const r1 = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '2u' }), OPTS, ON, NOW);
    t.assert(r1.queued === true, `previous BRT day counted: ${JSON.stringify(r1)}`);
    fx.db.prepare('DELETE FROM auto_bets WHERE id = ?').run(r1.id);
    const today = '2026-12-17T12:00:00.000Z';
    insertBet(fx.db, { stake_brl: 20, status: 'placed', created_at: today });
    insertBet(fx.db, { stake_brl: 15, status: 'placing', created_at: today });
    insertBet(fx.db, { stake_brl: 10, status: 'queued', created_at: today });
    const r2 = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '2u' }), OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r2.queued === false && r2.reason === 'daily_cap', JSON.stringify(r2));
  });

  t.test('enqueue: match cap cuts to remainder', () => {
    const fx = freshDb();
    insertBet(fx.db, { match_key: 'cs_ps_9', stake_brl: 5, status: 'queued' });
    const tip = insertTip(fx.db, { stake: '2u', match_id: 'cs_ps_9_MAP1::livefair::1', market_type: 'MAP1_WINNER' });
    const r1 = enqueueAutoBet(fx.db, tip, OPTS, ON, NOW);
    const row = r1.queued ? fx.db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(r1.id) : null;
    const tip2 = insertTip(fx.db, { stake: '2u', match_id: 'cs_ps_9_MAP2::livefair::1', market_type: 'MAP2_WINNER' });
    const r2 = enqueueAutoBet(fx.db, tip2, OPTS, ON, NOW);
    fx.cleanup();
    t.assert(row && Math.abs(row.stake_brl - 5) < 1e-9 && Math.abs(row.stake_units - 1) < 1e-9,
      `r1=${JSON.stringify(r1)} row=${JSON.stringify(row)}`);
    t.assert(r2.queued === false && r2.reason === 'match_cap', JSON.stringify(r2));
  });

  t.test('enqueue: an unknown row counts toward the match cap', () => {
    const fx = freshDb();
    insertBet(fx.db, { match_key: 'cs_ps_9', stake_brl: 10, status: 'unknown' });
    const r = enqueueAutoBet(fx.db, insertTip(fx.db, { match_id: 'cs_ps_9' }), OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r.queued === false && r.reason === 'match_cap', JSON.stringify(r));
  });

  t.test('enqueue: an unknown row counts toward the daily cap', () => {
    const fx = freshDb();
    insertBet(fx.db, { stake_brl: 45, status: 'unknown', created_at: '2026-12-17T12:00:00.000Z' });
    const r = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '2u' }), OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r.queued === false && r.reason === 'daily_cap', JSON.stringify(r));
  });

  t.test('enqueue: active halt blocks', () => {
    const fx = freshDb();
    fx.db.prepare("INSERT INTO auto_bet_halts (reason, created_at) VALUES ('captcha', '2026-12-17T10:00:00Z')").run();
    const r = enqueueAutoBet(fx.db, insertTip(fx.db), OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r.queued === false && r.reason === 'halted', JSON.stringify(r));
  });

  t.test('enqueue: NULL is_shadow / archived fail closed', () => {
    const fx = freshDb();
    const tip = insertTip(fx.db);
    const r1 = enqueueAutoBet(fx.db, { ...tip, is_shadow: null }, OPTS, ON, NOW);
    const r2 = enqueueAutoBet(fx.db, { ...tip, archived: null }, OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r1.queued === false && r1.reason === 'shadow', JSON.stringify(r1));
    t.assert(r2.queued === false && r2.reason === 'archived', JSON.stringify(r2));
  });

  t.test('enqueue: match cut happens before the daily cap check', () => {
    const fx = freshDb();
    insertBet(fx.db, { stake_brl: 45, status: 'placed', created_at: '2026-12-17T12:00:00.000Z' });
    // Queued for this match before BRT midnight: counts for the match cap, not for today's cap.
    insertBet(fx.db, { match_key: 'cs_ps_9', stake_brl: 5, created_at: '2026-12-17T01:00:00.000Z' });
    const tip = insertTip(fx.db, { stake: '2u', match_id: 'cs_ps_9' });
    const r = enqueueAutoBet(fx.db, tip, OPTS, ON, NOW);
    const row = r.queued ? fx.db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(r.id) : null;
    fx.cleanup();
    t.assert(row && Math.abs(row.stake_brl - 5) < 1e-9, `r=${JSON.stringify(r)}`);
  });

  t.test('enqueue: daily cap is inclusive (R$40 used + R$10 tip → queued)', () => {
    const fx = freshDb();
    insertBet(fx.db, { stake_brl: 40, status: 'placed', created_at: '2026-12-17T12:00:00.000Z' });
    const r = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '2u' }), OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r.queued === true, JSON.stringify(r));
  });

  t.test('enqueue: stake below R$1 after cuts → below_min', () => {
    const fx = freshDb();
    const r = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '0.1u' }), OPTS, ON, NOW);
    fx.cleanup();
    t.assert(r.queued === false && r.reason === 'below_min', JSON.stringify(r));
  });

  t.test('enqueue: stake text must be a plain unit count', () => {
    const fx = freshDb();
    const bad = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '.5u' }), OPTS, ON, NOW);
    const comma = enqueueAutoBet(fx.db, insertTip(fx.db, { stake: '1,5u' }), OPTS, ON, NOW);
    const row = comma.queued ? fx.db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(comma.id) : null;
    fx.cleanup();
    t.assert(bad.queued === false && bad.reason === 'invalid_stake', JSON.stringify(bad));
    t.assert(row && Math.abs(row.stake_brl - 7.5) < 1e-9, `comma=${JSON.stringify(comma)}`);
  });

  t.test('fireAutoBetHook: a DB error does not throw into the tip flow and is logged at WARN', () => {
    const fx = freshDb();
    fx.cleanup();
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      fireAutoBetHook(fx.db, { tipId: 1, marketId: 'ML', side: 't1' });
    } finally {
      console.log = origLog;
    }
    t.assert(lines.some(l => l.includes('[WARN] [AUTO-BET] tip#1 enqueue failed')), lines.join('\n'));
  });

  t.test('fireAutoBetHook: with auto-bet on, an enqueue error DMs the admins', async () => {
    const fx = freshDb();
    fx.cleanup();
    const sent = [];
    const origLog = console.log;
    console.log = () => {};
    try {
      fireAutoBetHook(fx.db, { tipId: 7, marketId: 'ML', side: 't1', notify: async (text) => { sent.push(text); } },
        { AUTO_BET_ENABLED: 'true' });
      await new Promise((r) => setImmediate(r));
    } finally {
      console.log = origLog;
    }
    t.assert(sent.length === 1 && sent[0].includes('tip#7') && sent[0].includes('NÃO voltou para shadow'),
      JSON.stringify(sent));
  });

  // A real tip the hook cannot queue has no bet behind it: it must leave the real-only books.
  const hookRun = (fx, tip, opts = OPTS) => fireAutoBetHook(fx.db,
    { tipId: tip.id, marketId: opts.marketId, side: opts.side, line: opts.line }, ON, NOW);
  function assertRejected(fx, tip, reasonRe) {
    const after = fx.db.prepare('SELECT * FROM tips WHERE id = ?').get(tip.id);
    const bet = fx.db.prepare('SELECT * FROM auto_bets WHERE tip_id = ?').get(tip.id);
    const ctx = JSON.parse(after.tip_context_json || '{}');
    t.assert(after.is_shadow === 1, `tip still real: ${JSON.stringify(after)}`);
    t.assert(ctx.auto_bet && ctx.auto_bet.status === 'rejected' && reasonRe.test(ctx.auto_bet.reason),
      after.tip_context_json);
    t.assert(bet && bet.status === 'rejected' && reasonRe.test(bet.reason) && bet.stake_brl === 0, JSON.stringify(bet));
  }

  t.test('hook fail-closed: halted → tip to shadow + rejected row', () => {
    const fx = freshDb();
    haltAutoBet(fx.db, 'captcha', NOW);
    const tip = insertTip(fx.db, { tip_context_json: JSON.stringify({ factors: [{ label: 'x' }] }) });
    hookRun(fx, tip);
    assertRejected(fx, tip, /^halted$/);
    const raw = fx.db.prepare('SELECT tip_context_json FROM tips WHERE id = ?').get(tip.id).tip_context_json;
    const ctx = JSON.parse(raw);
    fx.cleanup();
    t.assert(Array.isArray(ctx.factors) && ctx.factors[0].label === 'x', 'prior context lost');
  });

  t.test('hook fail-closed: cap reasons (match_cap, daily_cap) → shadow + rejected row', () => {
    const fx = freshDb();
    insertBet(fx.db, { match_key: 'cs_ps_77', stake_brl: 10, status: 'placed' });
    const capped = insertTip(fx.db, { match_id: 'cs_ps_77' });
    hookRun(fx, capped);
    assertRejected(fx, capped, /^match_cap$/);
    insertBet(fx.db, { stake_brl: 40, status: 'placed', created_at: '2026-12-17T12:00:00.000Z' });
    const daily = insertTip(fx.db, { stake: '2u' });
    hookRun(fx, daily);
    assertRejected(fx, daily, /^daily_cap$/);
    fx.cleanup();
  });

  t.test('hook fail-closed: stake reasons (invalid_stake, below_min) → shadow + rejected row', () => {
    const fx = freshDb();
    const bad = insertTip(fx.db, { stake: 'abc' });
    hookRun(fx, bad);
    assertRejected(fx, bad, /^invalid_stake$/);
    const tiny = insertTip(fx.db, { stake: '0.1u' });
    hookRun(fx, tiny);
    assertRejected(fx, tiny, /^below_min$/);
    fx.cleanup();
  });

  t.test('hook fail-closed: live model tip → shadow + rejected live_not_supported', () => {
    const fx = freshDb();
    const live = insertTip(fx.db, { is_live: 1 });
    hookRun(fx, live);
    assertRejected(fx, live, /^live_not_supported$/);
    fx.cleanup();
  });

  t.test('hook fail-closed: enqueue throws → shadow + rejected enqueue_error', () => {
    const fx = freshDb();
    fx.db.exec(`CREATE TRIGGER test_no_queue BEFORE INSERT ON auto_bets WHEN NEW.status = 'queued'
      BEGIN SELECT RAISE(ABORT, 'queue insert blocked'); END`);
    const tip = insertTip(fx.db);
    hookRun(fx, tip);
    assertRejected(fx, tip, /^enqueue_error:.*queue insert blocked/);
    fx.cleanup();
  });

  t.test('hook: auto-bet switched off sends the real tip to shadow (nobody bets it)', () => {
    const fx = freshDb();
    const off = insertTip(fx.db);
    fireAutoBetHook(fx.db, { tipId: off.id, marketId: 'ML', side: 't1' }, {}, NOW);
    assertRejected(fx, off, /^disabled$/);
    fx.cleanup();
  });

  t.test('expireStaleQueued: only rows the bettor left 10 min past kickoff (or creation when live)', () => {
    const fx = freshDb();
    const at = (min) => new Date(NOW + min * 60000).toISOString();
    const add = (o, start, created) => {
      const tip = insertTip(fx.db, o);
      fx.db.prepare('UPDATE tips SET match_start_at = ? WHERE id = ?').run(start, tip.id);
      insertBet(fx.db, { tip_id: tip.id, created_at: created, status: o.bet || 'queued' });
      fx.db.prepare('UPDATE auto_bets SET is_live = ? WHERE tip_id = ?').run(o.is_live || 0, tip.id);
      return tip.id;
    };
    const started = add({}, at(-11), at(-300));
    const future = add({}, at(60), at(-300));
    const live = add({ is_live: 1 }, null, at(-11));
    const fresh = add({ is_live: 1 }, null, at(-1));
    const unknown = add({ bet: 'unknown' }, at(-60), at(-90));
    const expired = expireStaleQueued(fx.db, NOW).map(r => r.tip_id).sort((a, b) => a - b);
    const shadow = [started, future, live, fresh, unknown].map(id =>
      fx.db.prepare('SELECT is_shadow FROM tips WHERE id = ?').get(id).is_shadow);
    fx.cleanup();
    t.assert(JSON.stringify(expired) === JSON.stringify([started, live]), JSON.stringify(expired));
    t.assert(JSON.stringify(shadow) === '[1,0,1,0,0]', JSON.stringify(shadow));
  });

  t.test('hook: shadow and duplicate leave the tip alone', () => {
    const fx = freshDb();
    const shadow = insertTip(fx.db, { is_shadow: 1 });
    hookRun(fx, shadow);
    const twice = insertTip(fx.db);
    hookRun(fx, twice);
    hookRun(fx, twice);
    const st = (id) => fx.db.prepare('SELECT is_shadow FROM tips WHERE id = ?').get(id).is_shadow;
    const stillReal = st(twice.id) === 0;
    const rows = fx.db.prepare('SELECT tip_id, status FROM auto_bets').all();
    fx.cleanup();
    t.assert(stillReal, 'real tip flipped');
    t.assert(rows.length === 1 && rows[0].tip_id === twice.id && rows[0].status === 'queued', JSON.stringify(rows));
  });

  t.test('match cap spans sources: svs + live-fair + model rows of one match share R$10', () => {
    const fx = freshDb();
    const base = { participant1: 'Team Alpha', participant2: 'Team Bravo' };
    const START = '2026-12-17T18:00:00Z';
    const setStart = (tip) => {
      fx.db.prepare('UPDATE tips SET match_start_at = ? WHERE id = ?').run(START, tip.id);
      return { ...tip, match_start_at: START };
    };
    const svs = setStart(insertTip(fx.db, { ...base, match_id: 'pin_cs_1::softvssharp::t1' }));
    const lf = setStart(insertTip(fx.db, { ...base, match_id: 'cs_ps_2_MAP1::livefair::1', is_live: 1,
      participant1: 'TEAM BRAVO', participant2: 'team-alpha', market_type: 'MAP1_WINNER' }));
    const model = setStart(insertTip(fx.db, { ...base, match_id: 'cs_ps_2' }));
    const r1 = enqueueAutoBet(fx.db, svs, OPTS, ON, NOW);
    const r2 = enqueueAutoBet(fx.db, lf, OPTS, ON, NOW);
    const r3 = enqueueAutoBet(fx.db, model, OPTS, ON, NOW);
    const req = r1.queued ? JSON.parse(fx.db.prepare('SELECT request_json FROM auto_bets WHERE id = ?').get(r1.id)
      .request_json) : {};
    fx.cleanup();
    t.assert(r1.queued && r2.queued, JSON.stringify({ r1, r2 }));
    t.assert(req.matchGroup === 'cs|teamalpha|teambravo|2026-12-17', JSON.stringify(req));
    t.assert(r3.queued === false && r3.reason === 'match_cap', JSON.stringify(r3));
  });

  t.test('match cap spans sources: live-fair without a kickoff shares the svs group of the same teams today', () => {
    const fx = freshDb();
    const base = { participant1: 'Team Alpha', participant2: 'Team Bravo' };
    const day = new Date(NOW - 3 * 3600 * 1000).toISOString().slice(0, 10);
    const START = `${day}T22:00:00Z`;
    const svsTip = insertTip(fx.db, { ...base, match_id: 'pin_cs_7::softvssharp::t1' });
    fx.db.prepare('UPDATE tips SET match_start_at = ? WHERE id = ?').run(START, svsTip.id);
    const lf = insertTip(fx.db, { ...base, match_id: 'cs_ps_8_MAP1::livefair::1', is_live: 1,
      market_type: 'MAP1_WINNER' });
    const extra = insertTip(fx.db, { ...base, match_id: 'cs_ps_8_MAP2::livefair::2', is_live: 1,
      market_type: 'MAP2_WINNER' });
    const r1 = enqueueAutoBet(fx.db, { ...svsTip, match_start_at: START }, OPTS, ON, NOW);
    const r2 = enqueueAutoBet(fx.db, lf, OPTS, ON, NOW);
    const r3 = enqueueAutoBet(fx.db, extra, OPTS, ON, NOW);
    const req = JSON.parse(fx.db.prepare('SELECT request_json FROM auto_bets WHERE id = ?').get(r2.id).request_json);
    fx.cleanup();
    t.assert(r1.queued && r2.queued, JSON.stringify({ r1, r2 }));
    t.assert(req.matchGroup === `cs|teamalpha|teambravo|${day}`, JSON.stringify(req));
    t.assert(r3.queued === false && r3.reason === 'match_cap', JSON.stringify(r3));
  });

  t.test('match group: without a start time the match key is the group', () => {
    const fx = freshDb();
    const r = enqueueAutoBet(fx.db, insertTip(fx.db, { match_id: 'cs_ps_31' }), OPTS, ON, NOW);
    const req = JSON.parse(fx.db.prepare('SELECT request_json FROM auto_bets WHERE id = ?').get(r.id).request_json);
    fx.cleanup();
    t.assert(req.matchGroup === 'cs_ps_31', JSON.stringify(req));
  });

  // Queues a real tip and claims it, as the bettor does before opening the bet slip.
  function claimedBet(fx, tipOverrides = {}) {
    const tip = insertTip(fx.db, tipOverrides);
    const r = enqueueAutoBet(fx.db, tip, OPTS, ON, NOW);
    const row = claimNextAutoBet(fx.db, NOW + 1000);
    return { tip, id: r.id, row };
  }
  const tipById = (db, id) => db.prepare('SELECT * FROM tips WHERE id = ?').get(id);
  const betById = (db, id) => db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(id);

  t.test('claim takes the oldest queued and marks it placing', () => {
    const fx = freshDb();
    insertBet(fx.db, { created_at: '2026-12-17T14:00:00.000Z' });
    insertBet(fx.db, { created_at: '2026-12-17T13:00:00.000Z' });
    insertBet(fx.db, { created_at: '2026-12-17T12:00:00.000Z', status: 'failed' });
    const row = claimNextAutoBet(fx.db, NOW);
    const queued = fx.db.prepare("SELECT COUNT(*) AS n FROM auto_bets WHERE status = 'queued'").get().n;
    fx.cleanup();
    t.assert(row && row.status === 'placing' && row.created_at === '2026-12-17T13:00:00.000Z', JSON.stringify(row));
    t.assert(row.updated_at === new Date(NOW).toISOString(), row.updated_at);
    t.assert(queued === 1, `queued left: ${queued}`);
  });

  t.test('claim returns null when none', () => {
    const fx = freshDb();
    insertBet(fx.db, { status: 'placed' });
    const row = claimNextAutoBet(fx.db, NOW);
    fx.cleanup();
    t.assert(row === null, JSON.stringify(row));
  });

  t.test('resolve placed updates tip odd and units, keeps open_odds', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx, { stake: '3u', odds: 2.0, stake_reais: 3 });
    const row = resolveAutoBet(fx.db, id, { status: 'placed', placedOdd: 1.95, ticketId: 'T-1' }, NOW + 2000);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(row.status === 'placed' && Math.abs(row.placed_odd - 1.95) < 1e-9 && row.ticket_id === 'T-1',
      JSON.stringify(row));
    t.assert(Math.abs(after.odds - 1.95) < 1e-9 && after.stake === '2u', JSON.stringify(after));
    t.assert(Math.abs(after.open_odds - 2.0) < 1e-9, `open_odds ${after.open_odds}`);
    t.assert(Math.abs(after.stake_reais - 2) < 1e-9, `stake_reais ${after.stake_reais}`);
    t.assert(after.is_shadow === 0, 'tip left real');
  });

  t.test('resolve placed keeps an existing open_odds, a NULL stake_reais and formats 1.5u', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx, { stake: '1,5u', odds: 2.1, open_odds: 2.3 });
    resolveAutoBet(fx.db, id, { status: 'placed', placedOdd: 2.05 }, NOW + 2000);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(after.stake === '1.5u' && Math.abs(after.open_odds - 2.3) < 1e-9, JSON.stringify(after));
    t.assert(after.stake_reais === null, `stake_reais ${after.stake_reais}`);
  });

  t.test('resolve rejected returns tip to shadow with reason in context', () => {
    const fx = freshDb();
    const ctx = JSON.stringify({ factors: [{ label: 'MT' }], model: 'v2' });
    const { tip, id } = claimedBet(fx, { tip_context_json: ctx });
    const row = resolveAutoBet(fx.db, id, { status: 'rejected', reason: 'odd_below_floor' }, NOW + 2000);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    const c = JSON.parse(after.tip_context_json);
    t.assert(row.status === 'rejected' && row.reason === 'odd_below_floor', JSON.stringify(row));
    t.assert(after.is_shadow === 1 && Math.abs(after.odds - 2.0) < 1e-9, JSON.stringify(after));
    t.assert(c.auto_bet.status === 'rejected' && c.auto_bet.reason === 'odd_below_floor', after.tip_context_json);
    t.assert(c.model === 'v2' && c.factors[0].label === 'MT', after.tip_context_json);
  });

  t.test('resolve failed keeps an unparseable context under prior_raw', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx, { tip_context_json: 'not json' });
    resolveAutoBet(fx.db, id, { status: 'failed', reason: 'logged_out', detail: { url: 'x' } }, NOW + 2000);
    const after = tipById(fx.db, tip.id);
    const bet = betById(fx.db, id);
    fx.cleanup();
    const c = JSON.parse(after.tip_context_json);
    t.assert(after.is_shadow === 1 && c.prior_raw === 'not json' && c.auto_bet.reason === 'logged_out',
      after.tip_context_json);
    t.assert(JSON.parse(bet.detail_json).url === 'x', bet.detail_json);
  });

  t.test('resolve unknown leaves tip real', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx, { stake: '2u' });
    const row = resolveAutoBet(fx.db, id, { status: 'unknown', reason: 'slip_timeout' }, NOW + 2000);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(row.status === 'unknown', JSON.stringify(row));
    t.assert(after.is_shadow === 0 && after.stake === '2u' && after.tip_context_json === null, JSON.stringify(after));
  });

  t.test('resolve twice throws and does not re-apply', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx, { stake: '2u', stake_reais: 10 });
    resolveAutoBet(fx.db, id, { status: 'placed', placedOdd: 1.9 }, NOW + 2000);
    let threw = false;
    try {
      resolveAutoBet(fx.db, id, { status: 'placed', placedOdd: 1.8 }, NOW + 3000);
    } catch (_) { threw = true; }
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(threw, 'second resolve did not throw');
    t.assert(Math.abs(after.odds - 1.9) < 1e-9 && Math.abs(after.stake_reais - 10) < 1e-9, JSON.stringify(after));
  });

  t.test('resolve a queued row throws (must be claimed first)', () => {
    const fx = freshDb();
    const r = enqueueAutoBet(fx.db, insertTip(fx.db), OPTS, ON, NOW);
    let threw = false;
    try { resolveAutoBet(fx.db, r.id, { status: 'failed', reason: 'x' }, NOW); } catch (_) { threw = true; }
    const bet = betById(fx.db, r.id);
    fx.cleanup();
    t.assert(threw && bet.status === 'queued', JSON.stringify(bet));
  });

  t.test('resolve an unknown row (admin path) applies the outcome', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx);
    resolveAutoBet(fx.db, id, { status: 'unknown', reason: 'slip_timeout' }, NOW + 2000);
    resolveAutoBet(fx.db, id, { status: 'failed', reason: 'not_on_book' }, NOW + 3000);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(after.is_shadow === 1, JSON.stringify(after));
  });

  t.test('resolve placed without a valid odd throws and changes nothing', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx);
    let threw = false;
    try { resolveAutoBet(fx.db, id, { status: 'placed' }, NOW + 2000); } catch (_) { threw = true; }
    const bet = betById(fx.db, id);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(threw && bet.status === 'placing' && Math.abs(after.odds - 2.0) < 1e-9, JSON.stringify(bet));
  });

  t.test('recoverStalePlacing turns placing into unknown', () => {
    const fx = freshDb();
    insertBet(fx.db, { status: 'placing' });
    insertBet(fx.db, { status: 'queued' });
    const n = recoverStalePlacing(fx.db, NOW);
    const rows = fx.db.prepare("SELECT * FROM auto_bets WHERE status = 'unknown'").all();
    fx.cleanup();
    t.assert(n === 1 && rows.length === 1 && rows[0].reason === 'bettor_restarted', JSON.stringify(rows));
    t.assert(rows[0].updated_at === new Date(NOW).toISOString(), rows[0].updated_at);
  });

  t.test('halt then clear', () => {
    const fx = freshDb();
    const before = isHalted(fx.db);
    haltAutoBet(fx.db, 'captcha', NOW);
    const during = isHalted(fx.db);
    clearHalts(fx.db, NOW + 1000);
    const after = isHalted(fx.db);
    const halt = fx.db.prepare('SELECT * FROM auto_bet_halts').get();
    fx.cleanup();
    t.assert(before === false && during === true && after === false, `${before} ${during} ${after}`);
    t.assert(halt.reason === 'captcha' && halt.cleared_at === new Date(NOW + 1000).toISOString(), JSON.stringify(halt));
  });

  t.test('admin resolve rejects non-unknown rows', () => {
    const fx = freshDb();
    const { id } = claimedBet(fx);
    const r = resolveUnknownAutoBet(fx.db, id, { status: 'placed', odd: 2.0, ticket: 'T1' }, NOW + 2000);
    const bet = betById(fx.db, id);
    fx.cleanup();
    t.assert(r.ok === false && /unknown/.test(r.error) && bet.status === 'placing', JSON.stringify({ r, bet }));
  });

  t.test('admin resolve: unknown → placed with odd and ticket', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx);
    recoverStalePlacing(fx.db, NOW + 1500);
    const r = resolveUnknownAutoBet(fx.db, id, { status: 'placed', odd: 1.95, ticket: 'T1' }, NOW + 2000);
    const bet = betById(fx.db, id);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(r.ok === true && bet.status === 'placed' && bet.ticket_id === 'T1', JSON.stringify({ r, bet }));
    t.assert(Math.abs(bet.placed_odd - 1.95) < 1e-9 && Math.abs(after.odds - 1.95) < 1e-9, JSON.stringify(after));
  });

  t.test('admin resolve keeps the ticket and detail the bettor saw when it marked the row unknown', () => {
    const fx = freshDb();
    const { id } = claimedBet(fx);
    resolveAutoBet(fx.db, id, { status: 'unknown', reason: 'confirm_timeout', ticketId: 'T9',
      detail: { slipOdd: 1.97 } }, NOW + 1500);
    resolveUnknownAutoBet(fx.db, id, { status: 'placed', odd: 1.97 }, NOW + 2000);
    const bet = betById(fx.db, id);
    fx.cleanup();
    t.assert(bet.ticket_id === 'T9' && JSON.parse(bet.detail_json).slipOdd === 1.97, JSON.stringify(bet));
  });

  t.test('admin resolve: placed needs a finite odd > 1; only placed/rejected allowed', () => {
    const fx = freshDb();
    const { id } = claimedBet(fx);
    recoverStalePlacing(fx.db, NOW + 1500);
    const noOdd = resolveUnknownAutoBet(fx.db, id, { status: 'placed', odd: 'abc' }, NOW + 2000);
    const failed = resolveUnknownAutoBet(fx.db, id, { status: 'failed' }, NOW + 2000);
    const bet = betById(fx.db, id);
    fx.cleanup();
    t.assert(!noOdd.ok && !failed.ok && bet.status === 'unknown', JSON.stringify({ noOdd, failed, bet }));
  });

  t.test('admin resolve: unknown → rejected returns the tip to shadow', () => {
    const fx = freshDb();
    const { tip, id } = claimedBet(fx);
    recoverStalePlacing(fx.db, NOW + 1500);
    const r = resolveUnknownAutoBet(fx.db, id, { status: 'rejected' }, NOW + 2000);
    const after = tipById(fx.db, tip.id);
    fx.cleanup();
    t.assert(r.ok === true && after.is_shadow === 1, JSON.stringify({ r, after }));
  });

  t.test('admin resolve: missing row → error, no throw', () => {
    const fx = freshDb();
    const r = resolveUnknownAutoBet(fx.db, 424242, { status: 'rejected' }, NOW);
    fx.cleanup();
    t.assert(r.ok === false && /not found/.test(r.error), JSON.stringify(r));
  });

  t.test('autoBetSummary: window, counts by status/reason, mean slippage of placed rows', () => {
    const fx = freshDb();
    insertBet(fx.db, { status: 'placed' });
    insertBet(fx.db, { status: 'placed' });
    insertBet(fx.db, { status: 'rejected' });
    insertBet(fx.db, { status: 'placed', created_at: new Date(NOW - 10 * 86400000).toISOString() });
    fx.db.prepare(`UPDATE auto_bets SET placed_odd = 1.9 WHERE status = 'placed'`).run();
    fx.db.prepare(`UPDATE auto_bets SET placed_odd = 2.1 WHERE id = 1`).run();
    fx.db.prepare(`UPDATE auto_bets SET reason = 'odd_below_floor' WHERE status = 'rejected'`).run();
    haltAutoBet(fx.db, 'captcha', NOW);
    const s = autoBetSummary(fx.db, 7, NOW);
    fx.cleanup();
    t.assert(s.halted === true && s.halts.length === 1 && s.rows.length === 3, JSON.stringify(s));
    t.assert(s.summary.byStatus.placed === 2 && s.summary.byStatus.rejected === 1, JSON.stringify(s.summary));
    t.assert(s.summary.byReason.odd_below_floor === 1, JSON.stringify(s.summary));
    // requested 2.0 → placed 2.1 (+5%) and 1.9 (−5%): mean 0.
    t.assert(Math.abs(s.summary.slippagePct) < 1e-9, JSON.stringify(s.summary));
  });

  t.test('autoBetSummary: floor gap per source/sport/live from dry runs, below-floor refusals and placed odds', () => {
    const fx = freshDb();
    // min_odd 1.9 for every row (insertBet): seen 1.71 (−10%), 2.09 (+10%) and placed 1.995 (+5%).
    insertBet(fx.db, { status: 'rejected' });
    insertBet(fx.db, { status: 'rejected' });
    insertBet(fx.db, { status: 'placed' });
    insertBet(fx.db, { status: 'rejected' });
    fx.db.prepare(`UPDATE auto_bets SET reason = 'dry_run', detail_json = ? WHERE id = 1`)
      .run(JSON.stringify({ seenOdd: 1.71 }));
    fx.db.prepare(`UPDATE auto_bets SET reason = 'odd_below_floor', detail_json = ? WHERE id = 2`)
      .run(JSON.stringify({ slipOdd: 2.09 }));
    fx.db.prepare(`UPDATE auto_bets SET placed_odd = 1.995 WHERE id = 3`).run();
    fx.db.prepare(`UPDATE auto_bets SET reason = 'event_not_found' WHERE id = 4`).run();
    const g = autoBetSummary(fx.db, 7, NOW).summary.floorGap;
    fx.cleanup();
    const seg = g['model|cs|pre'];
    t.assert(seg && seg.n === 3 && seg.passed === 2, JSON.stringify(g));
    t.assert(Math.abs(seg.meanGapPct - 5 / 3) < 1e-9, JSON.stringify(g));
  });

  t.test('dry run: the pick may already have a shadow copy, the flip archives the pending one', () => {
    const fx = freshDb();
    try {
      const flip = (twinResult) => {
        const mid = `cs_ps_twin_${twinResult}`;
        const old = insertTip(fx.db, { match_id: mid, is_shadow: 1 });
        fx.db.prepare('UPDATE tips SET result = ? WHERE id = ?').run(twinResult, old.id);
        const tip = insertTip(fx.db, { match_id: mid });
        const q = enqueueAutoBet(fx.db, tip, OPTS, { ...ON, AUTO_BET_MATCH_CAP_BRL: '1000' }, NOW);
        t.assert(q.queued, JSON.stringify(q));
        claimNextAutoBet(fx.db, NOW);
        resolveAutoBet(fx.db, q.id, { status: 'rejected', reason: 'dry_run' }, NOW);
        const st = (id) => fx.db.prepare('SELECT is_shadow || archived AS s FROM tips WHERE id = ?').get(id).s;
        return `${st(old.id)} ${st(tip.id)}`;
      };
      t.assert(flip(null) === '11 10', 'pending copy archived, attempted tip kept');
      t.assert(flip('win') === '10 11', 'settled copy kept');
    } finally { fx.cleanup(); }
  });
};
