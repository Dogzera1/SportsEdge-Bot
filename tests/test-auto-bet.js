'use strict';
// lib/auto-bet: odd floor, match key, source and the enqueue gates (stake, daily and match caps).
const fs = require('fs');
const path = require('path');
const os = require('os');

const { minOddFor, matchKeyOf, sourceOf, enqueueAutoBet, fireAutoBetHook } = require('../lib/auto-bet');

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
    tip_participant: 'A', ...o,
  };
  const info = db.prepare(`INSERT INTO tips (sport, match_id, market_type, stake, odds, is_shadow, is_live,
    archived, participant1, participant2, event_name, tip_participant)
    VALUES (@sport, @match_id, @market_type, @stake, @odds, @is_shadow, @is_live, @archived, @participant1,
    @participant2, @event_name, @tip_participant)`).run(r);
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
};
