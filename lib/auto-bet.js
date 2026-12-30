'use strict';

/**
 * lib/auto-bet.js — queues real tips for the auge bettor process (docs/superpowers/specs/
 * 2026-12-17-auge-auto-bet-design.md). The bot only enqueues into `auto_bets`; a separate process places the
 * bet, so a browser crash or a slow bet slip never blocks the tip flow. Every cap here only cuts the stake.
 */

const { log, norm, toIsoTimestamp, httpsPost } = require('./utils');
const { stripSignalSuffix } = require('./match-id-resolver');

const BRT_OFFSET_MS = 3 * 60 * 60 * 1000; // Brazil dropped DST in 2019: BRT is a fixed UTC−3.
const DAY_MS = 24 * 60 * 60 * 1000;
const EPS = 1e-9;
const MIN_STAKE_BRL = 1; // one minimum after every cut: smaller stakes are not placed
// Rows that hold or may still hold money at the book: an unknown may be a ticket, so it holds the cap until the
// admin resolves it (rejected/failed free it).
const OPEN_STATUSES = `('queued','placing','placed','unknown')`;

// SQL over `tips`. A real tip whose attempt placed no money goes to shadow (flipTipToShadow), so an is_shadow = 0
// filter alone would forget it: the same pick was offered again, and no emission limit ever filled in a dry run.
// Dedup counts every pick that was offered as real; exposure and daily limits count what a dry run would have bet.
const OFFERED_AS_REAL_SQL = '(COALESCE(is_shadow, 0) = 0 OR id IN (SELECT tip_id FROM auto_bets))';
const REAL_OR_DRY_RUN_SQL =
  "(COALESCE(is_shadow, 0) = 0 OR id IN (SELECT tip_id FROM auto_bets WHERE reason = 'dry_run'))";

const isTrue = (v) => /^(1|true|yes)$/i.test(String(v ?? ''));
const roundCents = (x) => Math.round(x * 100) / 100;

function numEnv(env, name, def) {
  const v = parseFloat(env[name]);
  return Number.isFinite(v) ? v : def;
}

const isLiveFair = (matchId) => String(matchId || '').includes('::livefair::');

// Live-fair tips are priced at the live fair odd already: any slippage below it is negative EV. A tip recorded at the
// auge price carries augeMinOdd (/record-tip: lowest auge odd still worth the minimum EV): slippage never goes below it.
function minOddFor({ odds, matchId, sport, augeMinOdd }, env = process.env) {
  if (isLiveFair(matchId)) return roundCents(odds);
  const sportKey = `${String(sport || '').toUpperCase()}_AUGE_AUTO_BET_MAX_SLIPPAGE_PCT`;
  const pct = numEnv(env, sportKey, numEnv(env, 'AUGE_AUTO_BET_MAX_SLIPPAGE_PCT', 5));
  const slipped = odds * (1 - pct / 100);
  // Rounded up: a cent below the break-even odd is already below the minimum EV.
  return augeMinOdd > 1 ? Math.max(roundCents(slipped), Math.ceil(augeMinOdd * 100 - 1e-9) / 100) : roundCents(slipped);
}

// Series, per-map and signal tips of one match share the match cap.
function matchKeyOf(matchId) {
  return stripSignalSuffix(matchId).replace(/_MAP\d+$/, '');
}

// Sources name one match differently (svs: pin_cs_<matchup>, live-fair: cs_ps_<id>, model: the scanner's id), so the
// match cap also groups by sport + both teams + BRT kickoff day. Live tips (live-fair) are recorded without a kickoff,
// but the match is being played now, so today's BRT day stands in. Otherwise no kickoff or teams: match key is the group.
function matchGroupOf(tipRow, nowMs = Date.now()) {
  const startIso = toIsoTimestamp(tipRow.match_start_at);
  const teams = [norm(tipRow.participant1 || ''), norm(tipRow.participant2 || '')];
  const dayMs = startIso ? Date.parse(startIso) : (tipRow.is_live === 1 ? nowMs : NaN);
  if (!Number.isFinite(dayMs) || !teams[0] || !teams[1]) return matchKeyOf(tipRow.match_id);
  const brtDay = new Date(dayMs - BRT_OFFSET_MS).toISOString().slice(0, 10);
  return [tipRow.sport, ...teams.sort(), brtDay].join('|');
}

const WINNER_MARKET_RE = /^(ML|1X2(_[A-Z])?|MAP\d+_WINNER)$/i;

// Signal tips are tagged in match_id. recordMarketTipAsRegular (bot.js) writes factors [{label:'MT'}] into
// tip_context_json, which is the MT marker; only when the context is missing or unparseable does a
// non-winner market_type count as MT (model football totals carry factors without the MT label).
function sourceOf(tipRow) {
  const matchId = String(tipRow.match_id || '');
  if (matchId.includes('::softvssharp::')) return 'svs';
  if (isLiveFair(matchId)) return 'livefair';
  let ctx = null;
  try { ctx = tipRow.tip_context_json ? JSON.parse(tipRow.tip_context_json) : null; } catch (_) { ctx = null; }
  if (ctx && typeof ctx === 'object') {
    const factors = Array.isArray(ctx.factors) ? ctx.factors : [];
    return factors.some(f => f && f.label === 'MT') ? 'mt' : 'model';
  }
  const mt = String(tipRow.market_type || '');
  return mt && !WINNER_MARKET_RE.test(mt) ? 'mt' : 'model';
}

function bookPriceOf(tipRow) {
  try {
    return (tipRow.tip_context_json && JSON.parse(tipRow.tip_context_json).auge) || {};
  } catch (_) { return {}; }
}

function brtDayBoundsIso(nowMs) {
  const start = Math.floor((nowMs - BRT_OFFSET_MS) / DAY_MS) * DAY_MS + BRT_OFFSET_MS;
  return [new Date(start).toISOString(), new Date(start + DAY_MS).toISOString()];
}

function parseUnits(stake) {
  const m = String(stake || '').match(/^\s*(\d+(?:[.,]\d+)?)\s*u\s*$/i);
  return m ? parseFloat(m[1].replace(',', '.')) : NaN;
}

function enqueueAutoBet(db, tipRow, opts = {}, env = process.env, nowMs = Date.now()) {
  if (!isTrue(env.AUTO_BET_ENABLED)) return { queued: false, reason: 'disabled' };
  if (isHalted(db)) return { queued: false, reason: 'halted' };
  // Fail closed: only an explicit 0 is real money (NULL from a legacy or broken insert is not).
  if (tipRow.is_shadow !== 0) return { queued: false, reason: 'shadow' };
  if (tipRow.archived !== 0) return { queued: false, reason: 'archived' };
  // The bettor places at auge only, and this tip was worth it at another book.
  if ((bookPriceOf(tipRow).book || 'auge') !== 'auge') return { queued: false, reason: 'other_book' };
  const source = sourceOf(tipRow);
  if (tipRow.is_live === 1 && source !== 'livefair') return { queued: false, reason: 'live_not_supported' };

  const unitBrl = numEnv(env, 'AUTO_BET_UNIT_BRL', 5);
  const units = parseUnits(tipRow.stake);
  if (!(units > 0) || !(unitBrl > 0)) return { queued: false, reason: 'invalid_stake' };
  let stakeBrl = roundCents(Math.min(units * unitBrl, numEnv(env, 'AUTO_BET_MAX_STAKE_BRL', 10)));
  const matchKey = matchKeyOf(tipRow.match_id);
  const matchGroup = matchGroupOf(tipRow, nowMs);
  const [dayStart, dayEnd] = brtDayBoundsIso(nowMs);
  const nowIso = new Date(nowMs).toISOString();

  // One transaction so the cap reads and the insert see the same state as the bettor's status updates. IMMEDIATE
  // because a deferred read-then-write in WAL fails with SQLITE_BUSY_SNAPSHOT (not retried) if the bettor commits
  // in between.
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM auto_bets WHERE tip_id = ?').get(tipRow.id)) {
      return { queued: false, reason: 'duplicate' };
    }
    // Match cut first, so the daily cap judges the stake that would actually be queued. OLTP: the OR on json_extract
    // scans auto_bets, which holds a handful of rows per day (≤ R$50/day of bets), so no index is needed.
    const matchUsed = db.prepare(`SELECT COALESCE(SUM(stake_brl), 0) AS s FROM auto_bets
      WHERE status IN ${OPEN_STATUSES} AND (match_key = ? OR json_extract(request_json, '$.matchGroup') = ?)`)
      .get(matchKey, matchGroup).s;
    const matchLeft = roundCents(numEnv(env, 'AUTO_BET_MATCH_CAP_BRL', 10) - matchUsed);
    if (matchLeft < EPS) return { queued: false, reason: 'match_cap' };
    stakeBrl = Math.min(stakeBrl, matchLeft);
    const dailyUsed = db.prepare(`SELECT COALESCE(SUM(stake_brl), 0) AS s FROM auto_bets
      WHERE status IN ${OPEN_STATUSES} AND created_at >= ? AND created_at < ?`).get(dayStart, dayEnd).s;
    if (dailyUsed + stakeBrl > numEnv(env, 'AUTO_BET_DAILY_CAP_BRL', 50) + EPS) {
      return { queued: false, reason: 'daily_cap' };
    }
    if (stakeBrl < MIN_STAKE_BRL - EPS) return { queued: false, reason: 'below_min' };

    const request = {
      marketId: opts.marketId ?? null, side: opts.side ?? null, line: opts.line ?? null,
      team1: tipRow.participant1, team2: tipRow.participant2, league: tipRow.event_name,
      tipParticipant: tipRow.tip_participant, matchStartAt: tipRow.match_start_at, marketType: tipRow.market_type,
      matchGroup,
    };
    const odds = Number(tipRow.odds);
    const info = db.prepare(`INSERT INTO auto_bets (tip_id, book, match_key, sport, source, status, requested_odd,
      min_odd, stake_units, stake_brl, is_live, request_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      tipRow.id, env.AUTO_BET_BOOK || 'auge', matchKey, tipRow.sport, source, odds,
      minOddFor({ odds, matchId: tipRow.match_id, sport: tipRow.sport, augeMinOdd: Number(bookPriceOf(tipRow).min_odd) || null }, env),
      stakeBrl / unitBrl, stakeBrl, tipRow.is_live === 1 ? 1 : 0, JSON.stringify(request), nowIso, nowIso);
    return { queued: true, id: Number(info.lastInsertRowid) };
  }).immediate();
}

const QUEUE_EXPIRY_MS = 10 * 60 * 1000;

// The bettor takes a queued row within seconds and refuses a started match itself. A row still queued 10 min after
// kickoff (after its creation when live or without a kickoff) means the bettor is down: no bet was placed, and the
// tip must not settle as real. Returns the expired rows.
function expireStaleQueued(db, nowMs = Date.now()) {
  return db.transaction(() => {
    const stale = db.prepare(`SELECT b.id, b.tip_id, b.created_at, b.is_live, t.match_start_at, t.tip_context_json
      FROM auto_bets b JOIN tips t ON t.id = b.tip_id WHERE b.status = 'queued'`).all().filter((r) => {
      const startIso = r.is_live === 1 ? null : toIsoTimestamp(r.match_start_at);
      return nowMs - Date.parse(startIso || r.created_at) > QUEUE_EXPIRY_MS;
    });
    const reason = 'expired_unclaimed';
    for (const r of stale) {
      db.prepare(`UPDATE auto_bets SET status = 'rejected', reason = ?, updated_at = ? WHERE id = ?`)
        .run(reason, new Date(nowMs).toISOString(), r.id);
      flipTipToShadow(db, r.tip_id, r.tip_context_json, { status: 'rejected', reason });
    }
    return stale;
  }).immediate();
}

// The hook runs after the DMs of a tip: a crash in between leaves a real tip that nothing will ever bet. After
// QUEUE_EXPIRY_MS its price is old, so it goes to shadow like a queued row nobody took. Returns the tip ids.
function rejectOrphanTips(db, env = process.env, nowMs = Date.now()) {
  const ids = db.prepare(`SELECT id FROM tips WHERE is_shadow = 0 AND archived = 0 AND result IS NULL
      AND sent_at BETWEEN datetime(?, 'unixepoch', '-1 day') AND datetime(?, 'unixepoch')
      AND NOT EXISTS (SELECT 1 FROM auto_bets b WHERE b.tip_id = tips.id)`)
    .all(nowMs / 1000, (nowMs - QUEUE_EXPIRY_MS) / 1000).map((r) => r.id);
  for (const id of ids) rejectUnqueuedTip(db, id, 'hook_missed', env, nowMs);
  return ids;
}

function isHalted(db) {
  return !!db.prepare('SELECT 1 FROM auto_bet_halts WHERE cleared_at IS NULL LIMIT 1').get();
}

function haltAutoBet(db, reason, nowMs = Date.now()) {
  db.prepare('INSERT INTO auto_bet_halts (reason, created_at) VALUES (?, ?)')
    .run(reason, new Date(nowMs).toISOString());
}

function clearHalts(db, nowMs = Date.now()) {
  return db.prepare('UPDATE auto_bet_halts SET cleared_at = ? WHERE cleared_at IS NULL')
    .run(new Date(nowMs).toISOString()).changes;
}

// IMMEDIATE takes the write lock before the read, so the bot and a second bettor can never claim the same row.
function claimNextAutoBet(db, nowMs = Date.now()) {
  return db.transaction(() => {
    const row = db.prepare(`SELECT id FROM auto_bets WHERE status = 'queued'
      ORDER BY created_at, id LIMIT 1`).get();
    if (!row) return null;
    db.prepare(`UPDATE auto_bets SET status = 'placing', updated_at = ? WHERE id = ?`)
      .run(new Date(nowMs).toISOString(), row.id);
    return db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(row.id);
  }).immediate();
}

// A row left `placing` may or may not have a ticket at the book: it is never re-placed, an admin settles it.
// Assumes exactly one bettor process, calling this at boot before its first claim: a second bettor would mark
// the other's in-flight row unknown while its bet is still being placed.
function recoverStalePlacing(db, nowMs = Date.now()) {
  return db.prepare(`UPDATE auto_bets SET status = 'unknown', reason = 'bettor_restarted', updated_at = ?
    WHERE status = 'placing'`).run(new Date(nowMs).toISOString()).changes;
}

const formatUnits = (units) => `${roundCents(units)}u`;

function mergeAutoBetContext(raw, autoBet) {
  let ctx = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      ctx = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { prior_raw: raw };
    } catch (_) {
      ctx = { prior_raw: raw };
    }
  }
  return JSON.stringify({ ...ctx, auto_bet: autoBet });
}

// No money moved for this tip: it leaves the real-only books, with the attempt's outcome kept in its context.
// The pick may already have a shadow row (recorded before auge had a price): idx_tips_unique_active allows one, so the
// pending copy is archived and the attempted tip stays; a settled copy is history and stays, and this one is archived.
function flipTipToShadow(db, tipId, rawContext, autoBet) {
  const twin = db.prepare(`SELECT o.id, o.result FROM tips t JOIN tips o ON o.match_id = t.match_id AND o.sport = t.sport
      AND COALESCE(o.market_type, 'ML') = COALESCE(t.market_type, 'ML') AND o.tip_participant = t.tip_participant
    WHERE t.id = ? AND o.id <> t.id AND o.is_shadow = 1 AND COALESCE(o.archived, 0) = 0
      AND (o.result IS NULL OR o.result NOT IN ('void', 'push'))`).get(tipId);
  if (twin) db.prepare('UPDATE tips SET archived = 1 WHERE id = ?').run(twin.result == null ? twin.id : tipId);
  db.prepare('UPDATE tips SET is_shadow = 1, tip_context_json = ? WHERE id = ?')
    .run(mergeAutoBetContext(rawContext, autoBet), tipId);
}

// The match can end before the attempt is resolved: the tip was settled at the issued odd and stake as real money.
// Brings the profit and the bankroll to what the attempt turned out to be.
function reconcileSettledTip(db, tipId, before) {
  if (before.result == null) return;
  const tip = db.prepare('SELECT sport, result, odds, stake_reais, is_shadow FROM tips WHERE id = ?').get(tipId);
  const stake = Number(tip.stake_reais) || 0;
  const profit = tip.result === 'win' ? roundCents(stake * (Number(tip.odds) - 1))
    : tip.result === 'loss' ? -stake : 0;
  db.prepare('UPDATE tips SET profit_reais = ? WHERE id = ?').run(profit, tipId);
  const credited = before.is_shadow === 1 ? 0 : Number(before.profit_reais) || 0;
  const due = tip.is_shadow === 1 ? 0 : profit;
  db.prepare(`UPDATE bankroll SET current_banca = round(current_banca + ?, 2), updated_at = datetime('now')
    WHERE sport = ?`).run(due - credited, tip.sport);
  db.prepare(`INSERT INTO tip_settlement_audit (tip_id, sport, prev_result, new_result, prev_profit_reais,
    new_profit_reais, actor, reason, source) VALUES (?, ?, ?, ?, ?, ?, 'system', 'auto_bet_resolved', 'lib/auto-bet.js')`)
    .run(tipId, tip.sport, before.result, tip.result, before.profit_reais, profit);
}

// `unknown` is resolvable only by the admin path, once the ticket was checked on the book.
const RESOLVABLE_FROM = {
  placing: ['placed', 'rejected', 'failed', 'unknown'],
  unknown: ['placed', 'rejected', 'failed'],
};

// Applies the attempt to the tip so the tip's accounting matches the money at the book: placed → the odd and
// units actually bet; rejected/failed → back to shadow (no money moved); unknown → tip stays real meanwhile.
function resolveAutoBet(db, id, { status, reason = null, placedOdd = null, ticketId = null, detail = null },
  nowMs = Date.now()) {
  return db.transaction(() => {
    const bet = db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(id);
    if (!bet) throw new Error(`auto_bets#${id} not found`);
    if (!(RESOLVABLE_FROM[bet.status] || []).includes(status)) {
      throw new Error(`auto_bets#${id} cannot go ${bet.status} → ${status}`);
    }
    if (status === 'placed' && !(Number.isFinite(placedOdd) && placedOdd > 1)) {
      throw new Error(`auto_bets#${id} placed without a valid odd: ${placedOdd}`);
    }
    // From unknown, the admin resolve brings no ticket/detail of its own: keep what the bettor saw.
    db.prepare(`UPDATE auto_bets SET status = ?, reason = ?, placed_odd = ?, ticket_id = COALESCE(?, ticket_id),
      detail_json = COALESCE(?, detail_json), updated_at = ? WHERE id = ?`)
      .run(status, reason, status === 'placed' ? placedOdd : null, ticketId,
      detail == null ? null : JSON.stringify(detail), new Date(nowMs).toISOString(), id);

    const tip = db.prepare(`SELECT stake, stake_reais, tip_context_json, result, profit_reais, is_shadow
      FROM tips WHERE id = ?`).get(bet.tip_id);
    if (!tip) throw new Error(`auto_bets#${id}: tip#${bet.tip_id} not found`);
    if (status === 'placed') {
      // stake_reais follows the units actually bet, in the tip's own unit value (the settle may not recompute it).
      let stakeReais = tip.stake_reais;
      if (stakeReais != null) {
        const oldUnits = parseUnits(tip.stake);
        if (!(oldUnits > 0)) throw new Error(`auto_bets#${id}: tip#${bet.tip_id} stake '${tip.stake}' unparseable`);
        stakeReais = roundCents(stakeReais * bet.stake_units / oldUnits);
      }
      // SET expressions read the pre-update row, so open_odds takes the odd the tip was issued at.
      db.prepare(`UPDATE tips SET open_odds = COALESCE(open_odds, odds), odds = ?, stake = ?, stake_reais = ?
        WHERE id = ?`).run(placedOdd, formatUnits(bet.stake_units), stakeReais, bet.tip_id);
    } else if (status === 'rejected' || status === 'failed') {
      flipTipToShadow(db, bet.tip_id, tip.tip_context_json, { status, reason });
    }
    if (status !== 'unknown') reconcileSettledTip(db, bet.tip_id, tip);
    return db.prepare('SELECT * FROM auto_bets WHERE id = ?').get(id);
  }).immediate();
}

// Admin route: settles an `unknown` row after the ticket was checked on the book. Returns instead of throwing,
// since every bad input here is the admin's typo, not a broken invariant.
function resolveUnknownAutoBet(db, id, { status, odd, ticket } = {}, nowMs = Date.now()) {
  const bet = db.prepare('SELECT status FROM auto_bets WHERE id = ?').get(id);
  if (!bet) return { ok: false, error: `auto_bets#${id} not found` };
  if (bet.status !== 'unknown') return { ok: false, error: `auto_bets#${id} is ${bet.status}, not unknown` };
  if (status !== 'placed' && status !== 'rejected') {
    return { ok: false, error: `status must be placed or rejected, got ${status}` };
  }
  const placedOdd = Number(odd);
  if (status === 'placed' && !(Number.isFinite(placedOdd) && placedOdd > 1)) {
    return { ok: false, error: `placed needs an odd > 1, got ${odd}` };
  }
  const row = resolveAutoBet(db, id, { status, reason: 'admin_resolved',
    placedOdd: status === 'placed' ? placedOdd : null, ticketId: ticket || null }, nowMs);
  return { ok: true, row };
}

// OLAP (admin): last `days` of auto_bets. slippagePct = mean (placed − requested) / requested over placed rows.
function autoBetSummary(db, days, nowMs = Date.now()) {
  const since = new Date(nowMs - days * DAY_MS).toISOString();
  const rows = db.prepare('SELECT * FROM auto_bets WHERE created_at >= ? ORDER BY created_at DESC, id DESC')
    .all(since);
  const byStatus = {};
  const byReason = {};
  const slips = [];
  for (const r of rows) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    if (r.reason) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
    if (r.status === 'placed' && r.placed_odd > 1 && r.requested_odd > 1) {
      slips.push((r.placed_odd - r.requested_odd) / r.requested_odd * 100);
    }
  }
  const halts = db.prepare('SELECT * FROM auto_bet_halts WHERE cleared_at IS NULL ORDER BY created_at').all();
  return {
    halted: halts.length > 0, halts, rows,
    summary: { byStatus, byReason, slippagePct: slips.length ? slips.reduce((a, b) => a + b, 0) / slips.length : null,
      floorGap: floorGapBySegment(rows) },
  };
}

// The odd the book showed for our selection: the slip read of a dry run or of a below-floor refusal, else the odd
// taken. Null when the bettor never reached the selection.
function seenOddOf(r) {
  if (r.status === 'placed' && r.placed_odd > 1) return r.placed_odd;
  const d = r.detail_json ? JSON.parse(r.detail_json) : null;
  if (!d) return null;
  const odd = r.reason === 'dry_run' ? d.seenOdd : r.reason === 'odd_below_floor' ? d.slipOdd : null;
  return odd > 1 ? odd : null;
}

// Per source × sport × pre/live: how far the book's odd sits from the tip's floor, the number that decides whether
// a source can be executed on this book at all. gapPct < 0 = the book paid less than the floor.
function floorGapBySegment(rows) {
  const seg = {};
  for (const r of rows) {
    const seen = seenOddOf(r);
    if (seen == null || !(r.min_odd > 1)) continue;
    const key = `${r.source}|${r.sport}|${r.is_live === 1 ? 'live' : 'pre'}`;
    const s = seg[key] || (seg[key] = { n: 0, passed: 0, gapSum: 0 });
    s.n++;
    if (seen >= r.min_odd - EPS) s.passed++;
    s.gapSum += (seen - r.min_odd) / r.min_odd * 100;
  }
  const out = {};
  for (const [k, s] of Object.entries(seg)) out[k] = { n: s.n, passed: s.passed, meanGapPct: s.gapSum / s.n };
  return out;
}

// Mirrors bot.js resolveTipsToken (TIPS_UNIFIED_TOKEN, then the sport's bot); lol and dota2 tips go out on the
// esports bot, and any sport without a bot falls back to it.
function tokenFor(sport) {
  const unified = (process.env.TIPS_UNIFIED_TOKEN || '').trim();
  if (unified) return unified;
  const { SPORTS } = require('./sports');
  const key = sport === 'lol' || sport === 'dota2' ? 'esports' : sport;
  return SPORTS[key]?.token || SPORTS.esports?.token || null;
}

async function notifyAdmins(text, { sport } = {}) {
  const token = tokenFor(sport);
  const adminIds = String(process.env.ADMIN_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!token || !adminIds.length) throw new Error(`no Telegram token/admin for ${sport}`);
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const errors = [];
  for (const chatId of adminIds) {
    // Plain text: ids like auto_bets and admin URLs break Markdown, which would cost a failed call every time.
    const r = await httpsPost(url, { chat_id: chatId, text }, {}, 10000);
    if (r.status !== 200) errors.push(`${chatId}: HTTP ${r.status}`);
  }
  if (errors.length) throw new Error(errors.join('; '));
}

// The hook runs inline in the tip flow, so the DM is not awaited; a failed DM is still logged.
function alertAdmins(notify, text, sport) {
  Promise.resolve().then(() => notify(text, { sport }))
    .catch((e) => log('ERROR', 'AUTO-BET', `admin DM failed: ${e.message} — ${text}`));
}

// Outcomes that are not a real bet the bettor could have placed: the tip is left as it is.
const LEAVE_TIP_ALONE = new Set(['shadow', 'archived', 'duplicate']);

// A real tip that will never be bet must not settle into the bankroll as if it were: an audit row 'rejected' with no
// stake, and the tip goes to shadow. A tip that already has an attempt row is left to that attempt.
function rejectUnqueuedTip(db, tipId, reason, env = process.env, nowMs = Date.now()) {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM auto_bets WHERE tip_id = ?').get(tipId)) return;
    const tip = db.prepare(`SELECT id, sport, match_id, market_type, odds, is_live, participant1, participant2,
      match_start_at, tip_context_json FROM tips WHERE id = ?`).get(tipId);
    if (!tip) throw new Error(`tip#${tipId} not found`);
    const nowIso = new Date(nowMs).toISOString();
    const odds = Number(tip.odds) || 0;
    db.prepare(`INSERT INTO auto_bets (tip_id, book, match_key, sport, source, status, reason, requested_odd, min_odd,
      stake_units, stake_brl, is_live, request_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'rejected', ?, ?, ?, 0, 0, ?, ?, ?, ?)`).run(tip.id, env.AUTO_BET_BOOK || 'auge',
      matchKeyOf(tip.match_id), tip.sport, sourceOf(tip), reason, odds, odds, tip.is_live === 1 ? 1 : 0,
      JSON.stringify({ matchGroup: matchGroupOf(tip, nowMs), notQueued: true }), nowIso, nowIso);
    flipTipToShadow(db, tip.id, tip.tip_context_json, { status: 'rejected', reason });
  }).immediate();
}

// Called inline from every real-tip dispatch path: it must never break the tip flow, so errors are logged. A real tip
// that is not queued fails closed (rejectUnqueuedTip), the throw path and auto-bet switched off included.
function fireAutoBetHook(db, opts = {}, env = process.env, nowMs = Date.now()) {
  if (!opts.tipId) return;
  const notify = opts.notify || notifyAdmins;
  let sport;
  try {
    const tipRow = db.prepare(`SELECT id, sport, match_id, market_type, stake, odds, is_shadow, is_live, archived,
      participant1, participant2, event_name, tip_participant, match_start_at, tip_context_json
      FROM tips WHERE id = ?`).get(opts.tipId);
    if (!tipRow) {
      log('WARN', 'AUTO-BET', `tip#${opts.tipId} not found`);
      return;
    }
    sport = tipRow.sport;
    const r = enqueueAutoBet(db, tipRow, { marketId: opts.marketId, side: opts.side, line: opts.line ?? null }, env,
      nowMs);
    log('INFO', 'AUTO-BET', r.queued ? `tip#${opts.tipId} queued as auto_bets#${r.id}`
      : `tip#${opts.tipId} not queued: ${r.reason}`);
    if (!r.queued && !LEAVE_TIP_ALONE.has(r.reason)) {
      // An expected reason (cap, odd floor...) that went to shadow needs no DM: the audit row records it.
      const shadowErr = rejectOrLog(db, opts.tipId, r.reason, env, nowMs);
      if (shadowErr) alertAdmins(notify, `🚨 auto-bet: tip#${opts.tipId} não enfileirada (${r.reason}) e NÃO `
        + `voltou para shadow (${shadowErr}): segue real sem aposta, conferir`, sport);
    }
  } catch (e) {
    log('WARN', 'AUTO-BET', `tip#${opts.tipId} enqueue failed: ${e.message}`);
    const shadowErr = rejectOrLog(db, opts.tipId, `enqueue_error:${String(e.message).split('\n')[0]}`, env, nowMs);
    alertAdmins(notify, `🚨 auto-bet: erro ao enfileirar tip#${opts.tipId}: ${e.message} — `
      + (shadowErr ? `e NÃO voltou para shadow (${shadowErr}): segue real sem aposta, conferir`
        : 'sem aposta, a tip foi para shadow'), sport);
  }
}

// Returns null when the tip went to shadow, else the error message.
function rejectOrLog(db, tipId, reason, env, nowMs) {
  try {
    rejectUnqueuedTip(db, tipId, reason, env, nowMs);
    log('INFO', 'AUTO-BET', `tip#${tipId} not queued (${reason}) → shadow`);
    return null;
  } catch (e) {
    log('ERROR', 'AUTO-BET', `tip#${tipId} not queued (${reason}) and could not go to shadow: ${e.message}`);
    return e.message;
  }
}

module.exports = {
  OFFERED_AS_REAL_SQL, rejectOrphanTips,
  REAL_OR_DRY_RUN_SQL,
  minOddFor,
  matchKeyOf,
  sourceOf,
  enqueueAutoBet,
  fireAutoBetHook,
  notifyAdmins,
  claimNextAutoBet,
  resolveAutoBet,
  resolveUnknownAutoBet,
  autoBetSummary,
  recoverStalePlacing,
  expireStaleQueued,
  isHalted,
  haltAutoBet,
  clearHalts,
};
