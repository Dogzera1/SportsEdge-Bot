'use strict';
// lib/auge-bettor-loop: one bettor iteration against a fake site (no browser) and a temp DB.
const fs = require('fs');
const path = require('path');
const os = require('os');

const { runOnce, recoverAtBoot } = require('../lib/auge-bettor-loop');
const { enqueueAutoBet, haltAutoBet, isHalted, clearHalts } = require('../lib/auto-bet');

const NOW = Date.parse('2026-12-17T15:00:00Z');
const ON = { AUTO_BET_ENABLED: 'true' };
const LIVE = { AUTO_BET_DRY: 'false' };

function freshDb() {
  const tempPath = path.join(os.tmpdir(),
    `sportsedge-bettor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const { db } = require('../lib/database')(tempPath);
  const cleanup = () => {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tempPath + suffix); } catch (_) { /* temp file may not exist */ }
    }
  };
  return { db, cleanup };
}

let seq = 0;
function insertTip(db, o = {}) {
  seq++;
  const r = {
    sport: 'cs', match_id: `cs_ps_${500 + seq}`, market_type: 'ML', stake: '1u', odds: 2.0,
    is_shadow: 0, is_live: 0, archived: 0, participant1: 'Team Alpha', participant2: 'Team Bravo',
    event_name: 'League', tip_participant: 'Team Alpha',
    // One kickoff day per tip: the same teams on the same day would share the cross-source match cap.
    match_start_at: new Date(Date.parse('2026-12-18T18:00:00Z') + seq * 86400000).toISOString(), ...o,
  };
  const info = db.prepare(`INSERT INTO tips (sport, match_id, market_type, stake, odds, is_shadow, is_live,
    archived, participant1, participant2, event_name, tip_participant, match_start_at)
    VALUES (@sport, @match_id, @market_type, @stake, @odds, @is_shadow, @is_live, @archived, @participant1,
    @participant2, @event_name, @tip_participant, @match_start_at)`).run(r);
  return db.prepare('SELECT * FROM tips WHERE id = ?').get(info.lastInsertRowid);
}

function queue(db, tipOverrides = {}, opts = { marketId: 'ML', side: 't1', line: null }, atMs = NOW) {
  const tip = insertTip(db, tipOverrides);
  const r = enqueueAutoBet(db, tip, opts, ON, atMs);
  if (!r.queued) throw new Error(`not queued: ${r.reason}`);
  return { tip, id: r.id };
}

function fakeSite(o = {}) {
  const calls = [];
  return {
    calls,
    called: (name) => calls.filter(c => c[0] === name),
    paces: [],
    setPace(isLive) { this.paces.push(isLive); },
    knownEvent() { return o.known || null; },
    async checkAccount(url) { calls.push(['checkAccount', url]); return o.account || { ok: true }; },
    async findEvent(q) {
      calls.push(['findEvent', q]);
      if ('event' in o) return o.event;
      return { url: 'https://auge.bet/x', home: 'Team Alpha', away: 'Team Bravo', swapped: false };
    },
    async placeBet(ev, sel, opts) {
      calls.push(['placeBet', sel, opts]);
      if (opts.dry !== true && opts.dry !== false) throw new Error('placeBet without an explicit dry flag');
      if (o.throws) throw new Error(o.throws);
      if (opts.dry !== false) {
        return o.dryResult || { status: 'rejected', reason: 'dry_run', seenOdd: 1.97, stakeShown: opts.stakeBrl,
          placeButtonFound: true };
      }
      return o.place || { status: 'placed', odd: 1.98, ticketId: 'T-123' };
    },
  };
}

function notifier() {
  const texts = [];
  const notify = async (text) => { texts.push(text); };
  return { texts, notify };
}

const rowOf = (db, id) => db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(id);
const tipOf = (db, id) => db.prepare('SELECT * FROM tips WHERE id = ?').get(id);

module.exports = async function (t) {
  const { db, cleanup } = freshDb();
  // Each test leaves its row resolved, so the next claim only sees the row it queued.
  const run = (site, env = LIVE, n = notifier()) => runOnce({ db, site, env, nowMs: NOW, notify: n.notify });

  await t.test('runOnce: nothing queued → null', async () => {
    const r = await run(fakeSite());
    t.assert(r === null, JSON.stringify(r));
  });

  await t.test('runOnce: started pre-match → rejected started, tip back to shadow', async () => {
    const { tip, id } = queue(db, { match_start_at: '2026-12-17T14:59:00Z' });
    const site = fakeSite();
    const n = notifier();
    const r = await run(site, LIVE, n);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'started', JSON.stringify(r));
    t.assert(tipOf(db, tip.id).is_shadow === 1, 'tip not back to shadow');
    t.assert(site.calls.length === 0, 'site touched');
    t.assert(n.texts.length === 1, `notify x${n.texts.length}`);
  });

  await t.test('runOnce: live-fair older than 60s → rejected stale', async () => {
    const { id } = queue(db, { match_id: `cs_ps_${900 + seq}_MAP2::livefair::3`, market_type: 'MAP2_WINNER',
      is_live: 1, match_start_at: '2026-12-17T14:00:00Z' },
    { marketId: 'MAP2_WINNER', side: 't1', line: null }, NOW - 61000);
    const r = await run(fakeSite());
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'stale', JSON.stringify(r));
  });

  await t.test('runOnce: account limited → failed + halt inserted + notify', async () => {
    const { id } = queue(db);
    const n = notifier();
    const site = fakeSite({ account: { ok: false, reason: 'limited' } });
    const r = await run(site, LIVE, n);
    t.assert(r.id === id && r.status === 'failed' && r.reason === 'limited', JSON.stringify(r));
    t.assert(isHalted(db), 'no halt row');
    t.assert(n.texts.length === 1 && /limited/.test(n.texts[0]), n.texts.join('|'));
    t.assert(site.called('findEvent').length === 0, 'kept going after the account check');
    db.prepare('UPDATE auto_bet_halts SET cleared_at = ?').run(new Date(NOW).toISOString());
  });

  await t.test('runOnce: halted after claim → rejected halted, site untouched', async () => {
    const { id } = queue(db);
    haltAutoBet(db, 'captcha', NOW);
    const site = fakeSite();
    const r = await run(site);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'halted', JSON.stringify(r));
    t.assert(site.calls.length === 0, 'site touched');
    db.prepare('UPDATE auto_bet_halts SET cleared_at = ?').run(new Date(NOW).toISOString());
  });

  await t.test('runOnce: tip archived after queueing → rejected tip_not_real', async () => {
    const { tip, id } = queue(db);
    db.prepare('UPDATE tips SET archived = 1 WHERE id = ?').run(tip.id);
    const r = await run(fakeSite());
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'tip_not_real', JSON.stringify(r));
  });

  await t.test('runOnce: unmapped market → rejected unsupported_market', async () => {
    const { id } = queue(db, { market_type: 'TOTAL_KILLS' }, { marketId: 'totalKills', side: 'over', line: 50.5 });
    const site = fakeSite();
    const r = await run(site);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'unsupported_market', JSON.stringify(r));
    t.assert(site.called('findEvent').length === 0, 'looked for the event');
  });

  await t.test('runOnce: event not found → rejected event_not_found', async () => {
    const { id } = queue(db);
    const site = fakeSite({ event: null });
    const r = await run(site);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'event_not_found', JSON.stringify(r));
    const q = site.called('findEvent')[0][1];
    t.assert(q.sport === 'cs' && q.team1 === 'Team Alpha' && q.team2 === 'Team Bravo', JSON.stringify(q));
  });

  await t.test('runOnce: a known event skips the search; the account is checked on its page', async () => {
    const { id } = queue(db);
    const known = { url: 'https://auge.bet/known', home: 'Team Alpha', away: 'Team Bravo', swapped: false };
    const site = fakeSite({ known });
    const r = await run(site, {});
    t.assert(r.id === id && r.reason === 'dry_run', JSON.stringify(r));
    t.assert(site.called('findEvent').length === 0, 'searched a known event');
    t.assert(site.called('checkAccount')[0][1] === known.url, JSON.stringify(site.called('checkAccount')));
    t.assert(site.called('placeBet').length === 1, 'did not place on the known event');
  });

  await t.test('runOnce: unknown event → account on the sportsbook (no url), then search', async () => {
    queue(db);
    const site = fakeSite();
    await run(site, {});
    t.assert(site.called('checkAccount')[0][1] === undefined, JSON.stringify(site.called('checkAccount')));
    t.assert(site.called('findEvent').length === 1, 'did not search');
  });

  await t.test('runOnce: live bets run at the live pace, prematch at the slow one', async () => {
    queue(db, { match_id: `cs_ps_${900 + seq}_MAP1::livefair::3`, market_type: 'MAP1_WINNER', is_live: 1,
      match_start_at: '2026-12-17T14:00:00Z' }, { marketId: 'MAP1_WINNER', side: 't1', line: null });
    const liveSite = fakeSite();
    await run(liveSite, {});
    queue(db);
    const preSite = fakeSite();
    await run(preSite, {});
    t.assert(liveSite.paces[0] === true && preSite.paces[0] === false,
      JSON.stringify([liveSite.paces, preSite.paces]));
  });

  await t.test('runOnce: dry run → the slip runs in dry mode, rejected dry_run with what it saw', async () => {
    const { id } = queue(db);
    const site = fakeSite();
    const n = notifier();
    const r = await run(site, {}, n);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'dry_run', JSON.stringify(r));
    const detail = JSON.parse(rowOf(db, id).detail_json);
    t.assert(detail.seenOdd === 1.97 && detail.stakeShown === 5 && detail.placeButtonFound === true
      && detail.passesFloor === true, rowOf(db, id).detail_json);
    const calls = site.called('placeBet');
    t.assert(calls.length === 1 && calls[0][2].dry === true, JSON.stringify(calls));
    t.assert(n.texts.length === 1 && /1\.97/.test(n.texts[0]), n.texts.join('|'));
  });

  await t.test('runOnce: placed → tip odds/stake updated, notify contains ticket', async () => {
    const { tip, id } = queue(db, { stake: '1.5u' });
    const site = fakeSite({ place: { status: 'placed', odd: 1.98, ticketId: 'T-777' } });
    const n = notifier();
    const r = await run(site, LIVE, n);
    t.assert(r.id === id && r.status === 'placed', JSON.stringify(r));
    const placeCall = site.called('placeBet')[0];
    t.assert(placeCall[2].stakeBrl === 7.5 && Math.abs(placeCall[2].minOdd - 1.9) < 1e-9, JSON.stringify(placeCall[2]));
    const after = tipOf(db, tip.id);
    t.assert(Math.abs(after.odds - 1.98) < 1e-9 && after.stake === '1.5u' && after.is_shadow === 0,
      JSON.stringify(after));
    t.assert(rowOf(db, id).ticket_id === 'T-777', 'ticket not stored');
    t.assert(n.texts.length === 1 && n.texts[0].includes('T-777'), n.texts.join('|'));
  });

  await t.test('runOnce: auge lists the teams swapped → selection flipped to auge orientation', async () => {
    const { id } = queue(db, {}, { marketId: 'handicap', side: 't1', line: -1.5 });
    const site = fakeSite({ event: { url: 'u', home: 'Team Bravo', away: 'Team Alpha', swapped: true } });
    const r = await run(site);
    t.assert(r.id === id && r.status === 'placed', JSON.stringify(r));
    const sel = site.called('placeBet')[0][1];
    t.assert(sel.selection === 'away' && sel.line === -1.5 && sel.market === 'Handicap de mapa', JSON.stringify(sel));
  });

  await t.test('runOnce: site returns odd_below_floor → rejected odd_below_floor', async () => {
    const { tip, id } = queue(db);
    const site = fakeSite({ place: { status: 'odd_below_floor', odd: 1.85 } });
    const r = await run(site);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'odd_below_floor', JSON.stringify(r));
    t.assert(JSON.parse(rowOf(db, id).detail_json).slipOdd === 1.85, rowOf(db, id).detail_json);
    t.assert(tipOf(db, tip.id).is_shadow === 1, 'tip still real');
  });

  await t.test('runOnce: placeBet unknown → row unknown, tip still real, notify asks to check auge', async () => {
    const { tip, id } = queue(db);
    const site = fakeSite({ place: { status: 'unknown', reason: 'confirm_timeout' } });
    const n = notifier();
    const r = await run(site, LIVE, n);
    t.assert(r.id === id && r.status === 'unknown' && r.reason === 'confirm_timeout', JSON.stringify(r));
    t.assert(rowOf(db, id).status === 'unknown', rowOf(db, id).status);
    t.assert(tipOf(db, tip.id).is_shadow === 0, 'tip flipped to shadow');
    t.assert(n.texts.length === 1 && /confira na auge/i.test(n.texts[0]) && n.texts[0].includes(`id=${id}`),
      n.texts.join('|'));
  });

  await t.test('runOnce: unknown halts the bettor, the next claim is rejected halted', async () => {
    t.assert(isHalted(db), 'unknown did not halt');
    const halt = db.prepare('SELECT reason FROM auto_bet_halts WHERE cleared_at IS NULL').get();
    t.assert(/^unknown_outcome:\d+$/.test(halt.reason), halt.reason);
    // Rows queued before the halt are still in the queue: they must not reach the site.
    clearHalts(db, NOW);
    const { id } = queue(db);
    haltAutoBet(db, halt.reason, NOW);
    const site = fakeSite();
    const r = await run(site);
    t.assert(r.id === id && r.status === 'rejected' && r.reason === 'halted', JSON.stringify(r));
    t.assert(site.calls.length === 0, 'site touched while halted');
    clearHalts(db, NOW);
  });

  await t.test('runOnce: placed without a readable odd → unknown, never failed', async () => {
    const { id } = queue(db);
    const r = await run(fakeSite({ place: { status: 'placed', odd: NaN, ticketId: 'T-1' } }));
    t.assert(r.id === id && r.status === 'unknown' && r.reason === 'placed_odd_unreadable', JSON.stringify(r));
    t.assert(isHalted(db), 'unknown did not halt');
    clearHalts(db, NOW);
  });

  await t.test('runOnce: site throws → failed error:…', async () => {
    const { tip, id } = queue(db);
    const n = notifier();
    const r = await run(fakeSite({ throws: 'slip did not open' }), LIVE, n);
    t.assert(r.id === id && r.status === 'failed' && r.reason === 'error:slip did not open', JSON.stringify(r));
    t.assert(tipOf(db, tip.id).is_shadow === 1, 'tip still real');
    t.assert(n.texts.length === 1, `notify x${n.texts.length}`);
  });

  await t.test('runOnce: a click timeout names the element that is stuck', async () => {
    queue(db);
    const n = notifier();
    const r = await run(fakeSite({ throws: 'locator.click: Timeout 30000ms exceeded.\nCall log:\n' +
      '\x1b[2m  - waiting for locator(\'button[aria-label="Fechar"]\').first()\x1b[22m\n  - found' }), LIVE, n);
    const want = 'locator.click: Timeout 30000ms exceeded. [locator(\'button[aria-label="Fechar"]\').first()]';
    t.assert(r.status === 'failed' && r.reason === `error:${want}`, JSON.stringify(r));
    t.assert(n.texts[0].includes(want), n.texts[0]);
  });

  await t.test('runOnce: resolve fails → halt resolve_failed, row left placing, next claim halted', async () => {
    const { id } = queue(db);
    // Only the resolve write (placing → placed) fails; the claim (queued → placing) goes through.
    db.exec(`CREATE TRIGGER test_no_resolve BEFORE UPDATE OF status ON auto_bets WHEN NEW.status = 'placed'
      BEGIN SELECT RAISE(ABORT, 'resolve blocked'); END`);
    const n = notifier();
    let r;
    try {
      r = await run(fakeSite({ place: { status: 'placed', odd: 1.98, ticketId: 'T-9' } }), LIVE, n);
    } finally {
      db.exec('DROP TRIGGER test_no_resolve');
    }
    t.assert(r.id === id && r.fatal !== true, JSON.stringify(r));
    t.assert(rowOf(db, id).status === 'placing', rowOf(db, id).status);
    const halt = db.prepare('SELECT reason FROM auto_bet_halts WHERE cleared_at IS NULL').get();
    t.assert(halt && halt.reason === `resolve_failed:${id}`, JSON.stringify(halt));
    t.assert(n.texts.length === 1 && n.texts[0].includes(`id=${id}`), n.texts.join('|'));
    clearHalts(db, NOW);
    const next = queue(db);
    haltAutoBet(db, halt.reason, NOW);
    const r2 = await run(fakeSite());
    t.assert(r2.id === next.id && r2.status === 'rejected' && r2.reason === 'halted', JSON.stringify(r2));
    clearHalts(db, NOW);
    db.prepare(`UPDATE auto_bets SET status = 'rejected' WHERE id = ?`).run(id);
  });

  await t.test('runOnce: halt write fails on unknown → fatal, row left placing, not resolved', async () => {
    const { id } = queue(db);
    db.exec(`CREATE TRIGGER test_no_halt BEFORE INSERT ON auto_bet_halts
      BEGIN SELECT RAISE(ABORT, 'halt insert blocked'); END`);
    const n = notifier();
    let r;
    try {
      r = await run(fakeSite({ place: { status: 'unknown', reason: 'confirm_timeout' } }), LIVE, n);
    } finally {
      db.exec('DROP TRIGGER test_no_halt');
    }
    t.assert(r.id === id && r.fatal === true, JSON.stringify(r));
    t.assert(rowOf(db, id).status === 'placing', rowOf(db, id).status);
    t.assert(n.texts.length === 1 && n.texts[0].includes(`id=${id}`), n.texts.join('|'));
    db.prepare(`UPDATE auto_bets SET status = 'rejected' WHERE id = ?`).run(id);
  });

  await t.test('runOnce: notify failure never escapes the loop', async () => {
    const { id } = queue(db);
    const notify = async () => { throw new Error('telegram down'); };
    const r = await runOnce({ db, site: fakeSite({ event: null }), env: LIVE, nowMs: NOW, notify });
    t.assert(r.id === id && r.status === 'rejected', JSON.stringify(r));
  });

  await t.test('boot: placing row becomes unknown', async () => {
    const { id } = queue(db);
    db.prepare(`UPDATE auto_bets SET status = 'placing' WHERE id = ?`).run(id);
    const n = notifier();
    const recovered = await recoverAtBoot({ db, nowMs: NOW, notify: n.notify });
    t.assert(recovered.length === 1 && recovered[0] === id, JSON.stringify(recovered));
    const row = rowOf(db, id);
    t.assert(row.status === 'unknown' && row.reason === 'bettor_restarted', JSON.stringify(row));
    t.assert(n.texts.length === 1 && n.texts[0].includes(`id=${id}`) && /halt/i.test(n.texts[0]), n.texts.join('|'));
    t.assert(isHalted(db), 'boot recovery did not halt');
    t.assert(await run(fakeSite()) === null, 'unknown row was claimed again');
  });

  cleanup();
};
