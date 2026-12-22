'use strict';

/**
 * lib/auge-bettor-loop.js — one iteration of the auge bettor (scripts/auge-bettor.js): claim the oldest queued
 * auto_bets row, re-check it, find the event and selection on the site, place the bet (dry run: stop right before
 * the confirm click) and resolve the row. The site is injected, so this runs against a fake in tests and never
 * opens a browser there.
 *
 * Every claimed row ends resolved here; the only way a row stays `placing` is the process dying mid-placeBet,
 * and recoverAtBoot turns that into `unknown` (a ticket may exist at the book, so it is never re-placed).
 */

const { log, toIsoTimestamp } = require('./utils');
const {
  claimNextAutoBet, resolveAutoBet, recoverStalePlacing, isHalted, haltAutoBet,
} = require('./auto-bet');
const { toAugeSelection } = require('./auge-market-map');

const LIVE_FAIR_MAX_AGE_MS = 60 * 1000;
const FLIP = { home: 'away', away: 'home' };
const EPS = 1e-9;
const MAX_REASON_LEN = 200;

// Playwright errors carry a multi-line, coloured call log. The reason keeps the first line plus the element it was
// waiting for: "Timeout 30000ms exceeded" alone does not say which button is stuck (auto_bets#31).
function errorReason(e) {
  const text = String(e.message || e).replace(/\x1b\[\d+m/g, '');
  const target = /waiting for (.+)/.exec(text);
  return `${text.split('\n')[0]}${target ? ` [${target[1].trim()}]` : ''}`.slice(0, MAX_REASON_LEN);
}

// Dry run is the default: only an explicit false places money.
const isDry = (env) => !/^(0|false|no)$/i.test(String(env.AUTO_BET_DRY ?? 'true'));

function parseRequest(bet) {
  const req = JSON.parse(bet.request_json || '{}');
  return { ...req, sport: bet.sport };
}

// auge may list the teams the other way round; a handicap line is quoted from the selection's own side,
// so flipping the side keeps the line.
function orient(augeSel, swapped) {
  if (!swapped || !FLIP[augeSel.selection]) return augeSel;
  return { ...augeSel, selection: FLIP[augeSel.selection] };
}

const UNKNOWN_HELP = (id) => 'Bettor PARADO (halt). Confira na auge, resolva com ' +
  `POST /admin/auto-bets/resolve?id=${id}&status=placed|rejected e depois POST /admin/auto-bets/clear-halt`;

function rejected(reason, detail = null) { return { status: 'rejected', reason, detail }; }

async function attempt({ db, site, env, nowMs, bet, req }) {
  if (isHalted(db)) return rejected('halted');
  const tip = db.prepare('SELECT is_shadow, archived FROM tips WHERE id = ?').get(bet.tip_id);
  if (!tip || tip.is_shadow !== 0 || tip.archived !== 0) return rejected('tip_not_real');

  if (bet.source === 'livefair') {
    if (nowMs - Date.parse(bet.created_at) > LIVE_FAIR_MAX_AGE_MS) return rejected('stale');
  } else if (bet.is_live !== 1) {
    const startIso = toIsoTimestamp(req.matchStartAt);
    if (startIso && Date.parse(startIso) <= nowMs) return rejected('started');
  }

  // A live odd moves within a round: short pauses there; prematch keeps the slower human-like pace.
  site.setPace(bet.is_live === 1);
  const query = { sport: bet.sport, team1: req.team1, team2: req.team2, league: req.league,
    startAt: req.matchStartAt };
  // An event seen in the last hours (live-fair repeats a match) is checked on its own page, which placeBet then
  // reuses: one page load instead of sportsbook (account) + sportsbook (search) + event.
  const known = site.knownEvent(query);
  const account = await site.checkAccount(known ? known.url : undefined);
  if (!account.ok) {
    haltAutoBet(db, account.reason, nowMs);
    return { status: 'failed', reason: account.reason, halted: true };
  }

  const augeSel = toAugeSelection(req);
  if (!augeSel) return rejected('unsupported_market');

  const event = known || await site.findEvent(query);
  if (!event) return rejected('event_not_found');
  const sel = orient(augeSel, event.swapped);
  const where = { url: event.url, home: event.home, away: event.away, selection: sel };

  // Dry run drives the same slip as a real bet (quick bet, plate, odds setting, stake, place button) and stops
  // right before the confirm click, so the dry run tests the money-moving UI, not only the odd read.
  const dry = isDry(env);
  const res = await site.placeBet(event, sel, { stakeBrl: bet.stake_brl, minOdd: bet.min_odd, dry });
  if (dry && res.status === 'rejected' && res.reason === 'dry_run') {
    return rejected('dry_run', { ...where, seenOdd: res.seenOdd, stakeShown: res.stakeShown,
      placeButtonFound: res.placeButtonFound, passesFloor: res.seenOdd >= bet.min_odd - EPS });
  }
  if (res.status === 'odd_below_floor') return rejected('odd_below_floor', { ...where, slipOdd: res.odd });
  if (res.status === 'placed') {
    const odd = Number(res.odd);
    // Money may be on the book: an odd we cannot read is an admin check, never a failure.
    if (!(Number.isFinite(odd) && odd > 1)) {
      return { status: 'unknown', reason: 'placed_odd_unreadable', detail: { ...where, raw: res } };
    }
    return { status: 'placed', placedOdd: odd, ticketId: res.ticketId == null ? null : String(res.ticketId),
      detail: where };
  }
  if (res.status === 'unknown') return { status: 'unknown', reason: res.reason || 'unknown', detail: where };
  return { status: 'unknown', reason: `unexpected_site_status:${res.status}`, detail: { ...where, raw: res } };
}

function describe(bet, req) {
  const line = req.line == null ? '' : ` ${req.line}`;
  return `auto_bets id=${bet.id} tip#${bet.tip_id} ${bet.sport} ${req.team1} x ${req.team2}` +
    ` ${req.marketId}/${req.side}${line} R$${bet.stake_brl} (odd ${bet.requested_odd}, mín ${bet.min_odd})`;
}

function outcomeText(bet, req, out) {
  const head = describe(bet, req);
  if (out.status === 'placed') return `✅ auge: apostou ${head} @ ${out.placedOdd} — bilhete ${out.ticketId || '?'}`;
  if (out.status === 'unknown') {
    return `⚠️ auge: resultado incerto (${out.reason}) ${head}. ${UNKNOWN_HELP(bet.id)}`;
  }
  if (out.reason === 'dry_run') {
    const d = out.detail;
    const floor = d.passesFloor ? 'passa no' : 'abaixo do';
    return `🧪 auge dry-run: ${head} — odd vista ${d.seenOdd} (${floor} piso), ` +
      `stake no bilhete R$${d.stakeShown}, botão de apostar ${d.placeButtonFound ? 'achado' : 'NÃO achado'}`;
  }
  const halt = out.halted ? ' — bettor PARADO (halt), conferir conta e POST /admin/auto-bets/clear-halt' : '';
  return `❌ auge: não apostou (${out.status}: ${out.reason}) ${head}${halt}`;
}

async function safeNotify(notify, text, sport) {
  try {
    await notify(text, { sport });
  } catch (e) {
    log('WARN', 'AUTO-BET', `notify failed: ${e.message}`);
  }
}

// A halt that cannot be written leaves nothing to stop the next bet: the caller exits the loop with the row still
// `placing`, so recoverAtBoot marks it unknown and halts at the next boot.
async function haltOrStop(db, notify, bet, reason, nowMs) {
  try {
    haltAutoBet(db, reason, nowMs);
    return true;
  } catch (e) {
    log('ERROR', 'AUTO-BET', `auto_bets#${bet.id} halt ${reason} failed: ${e.message}`);
    await safeNotify(notify, `🚨 auge: auto_bets id=${bet.id} precisa de halt (${reason}) e o halt falhou: ` +
      `${e.message}. Bettor saindo sem resolver a linha; confira na auge.`, bet.sport);
    return false;
  }
}

async function runOnce({ db, site, env = process.env, nowMs = Date.now(), notify }) {
  const bet = claimNextAutoBet(db, nowMs);
  if (!bet) return null;
  let req = { team1: '?', team2: '?' };
  let out;
  try {
    req = parseRequest(bet);
    out = await attempt({ db, site, env, nowMs, bet, req });
  } catch (e) {
    const msg = errorReason(e);
    log('WARN', 'AUTO-BET', `auto_bets#${bet.id} attempt threw: ${msg}`);
    out = { status: 'failed', reason: `error:${msg}` };
  }

  // An unknown may be money on the book: halt before resolving, so neither a broken receipt read nor a failed resolve
  // write lets the next bet go out before the admin checked this one.
  if (out.status === 'unknown') {
    const halted = await haltOrStop(db, notify, bet, `unknown_outcome:${bet.id}`, nowMs);
    if (!halted) return { id: bet.id, status: out.status, reason: out.reason, fatal: true };
  }
  try {
    resolveAutoBet(db, bet.id, { status: out.status, reason: out.reason ?? null, placedOdd: out.placedOdd ?? null,
      ticketId: out.ticketId ?? null, detail: out.detail ?? null }, nowMs);
  } catch (e) {
    // The row stays `placing` and may be a ticket: halt, and the next boot turns it into `unknown`.
    log('ERROR', 'AUTO-BET', `auto_bets#${bet.id} resolve ${out.status} failed: ${e.message}`);
    const halted = await haltOrStop(db, notify, bet, `resolve_failed:${bet.id}`, nowMs);
    if (!halted) return { id: bet.id, status: out.status, reason: out.reason, fatal: true };
    await safeNotify(notify, `🚨 auge: auto_bets id=${bet.id} ficou sem resolver ` +
      `(${out.status}: ${out.reason}) — ${e.message}. Bettor PARADO (halt). Confira na auge e depois ` +
      'POST /admin/auto-bets/clear-halt', bet.sport);
    return { id: bet.id, status: out.status, reason: out.reason };
  }
  log('INFO', 'AUTO-BET', `auto_bets#${bet.id} → ${out.status}${out.reason ? `: ${out.reason}` : ''}`);
  await safeNotify(notify, outcomeText(bet, req, out), bet.sport);
  return { id: bet.id, status: out.status, reason: out.reason ?? null };
}

// Single-bettor invariant: called once per process, before the first runOnce.
async function recoverAtBoot({ db, nowMs = Date.now(), notify }) {
  const rows = db.prepare(`SELECT id, tip_id, sport FROM auto_bets WHERE status = 'placing' ORDER BY id`).all();
  if (!rows.length) return [];
  // Halts first: if one cannot be written, boot fails with the rows still placing and the next boot retries.
  for (const r of rows) haltAutoBet(db, `unknown_outcome:${r.id}`, nowMs);
  recoverStalePlacing(db, nowMs);
  for (const r of rows) {
    log('WARN', 'AUTO-BET', `auto_bets#${r.id} was placing at boot → unknown, halted`);
    await safeNotify(notify, `⚠️ auge: bettor reiniciou com auto_bets id=${r.id} (tip#${r.tip_id}) ` +
      `em andamento — marcado unknown. ${UNKNOWN_HELP(r.id)}`,
    r.sport);
  }
  return rows.map(r => r.id);
}

module.exports = { runOnce, recoverAtBoot };
