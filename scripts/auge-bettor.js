'use strict';
require('dotenv').config({ override: true });

/**
 * scripts/auge-bettor.js — the auge bettor process (spawned by start.js when AUTO_BET_ENABLED is on and the book is
 * auge). Places the queued auto_bets one at a time through a persistent Chromium profile; lib/auge-bettor-loop has
 * the per-row logic, lib/auge-site the page actions.
 *
 *   node scripts/auge-bettor.js            run the loop (headless)
 *   node scripts/auge-bettor.js --login    open the profile in a window to log in; exits when it is closed.
 *                                          Stop the bettor first: Chromium locks the profile to one process.
 *
 * Kill switch while running: the halt table. The bettor inserts a halt on logged out / captcha / limited and on every
 * unknown outcome, an admin can insert one with lib/auto-bet haltAutoBet, and POST /admin/auto-bets/clear-halt re-arms
 * it; while a halt is active nothing is queued and claimed rows are rejected 'halted'. AUTO_BET_ENABLED is read only
 * at boot (start.js decides whether to spawn this process; lib/auto-bet stops queueing when it is off).
 */

const fs = require('fs');
const path = require('path');
const { log, httpsPost } = require('../lib/utils');
const initDatabase = require('../lib/database');
const { SPORTS } = require('../lib/sports');
const { runOnce, recoverAtBoot } = require('../lib/auge-bettor-loop');
const { openAugeSite, PROFILE_DIR } = require('../lib/auge-site');

const IDLE_MS = 5000;
const HEARTBEAT_MS = 30 * 1000;
const CRASH_DM_EVERY_MS = 30 * 60 * 1000;
const DB_PATH = (process.env.DB_PATH || 'sportsedge.db').trim().replace(/^[\s=]+/, '').trim() || 'sportsedge.db';

// Mirrors bot.js resolveTipsToken (TIPS_UNIFIED_TOKEN, then the sport's bot); lol and dota2 tips go out on the
// esports bot, and any sport without a bot falls back to it.
function tokenFor(sport) {
  const unified = (process.env.TIPS_UNIFIED_TOKEN || '').trim();
  if (unified) return unified;
  const key = sport === 'lol' || sport === 'dota2' ? 'esports' : sport;
  return SPORTS[key]?.token || SPORTS.esports?.token || null;
}

async function notify(text, { sport } = {}) {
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

// Same resolution as lib/database: a relative DB_PATH is relative to the project root, not the cwd.
function besideDb(name) {
  const dbFile = path.isAbsolute(DB_PATH) ? DB_PATH : path.resolve(__dirname, '..', DB_PATH);
  return path.join(path.dirname(dbFile), name);
}

// start.js restarts a dead bettor forever (backoff ≤60s): a cause that persists (profile in use, no Chromium) would
// DM every minute. The last crash DM time lives on disk because each exit is a new process.
function crashDmDue(nowMs) {
  const file = besideDb('auge_bettor_crash_dm.json');
  const last = fs.existsSync(file) ? Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).last_dm_at) || 0 : 0;
  if (nowMs - last < CRASH_DM_EVERY_MS) return false;
  fs.writeFileSync(file, JSON.stringify({ last_dm_at: new Date(nowMs).toISOString() }));
  return true;
}

const state = { startedAt: Date.now(), lastIterationAt: null, lastResult: null };

// Best effort, like launcher_heartbeat.json: a missed write only blinds diagnostics, it never stops a bet.
function writeHeartbeat() {
  const file = besideDb('auge_bettor_heartbeat.json');
  const mem = process.memoryUsage();
  try {
    fs.writeFileSync(file, JSON.stringify({
      ts: new Date().toISOString(), pid: process.pid, uptime_s: Math.round(process.uptime()),
      rss_mb: Math.round(mem.rss / 1024 / 1024), last_iteration_at: state.lastIterationAt,
      last_result: state.lastResult,
    }));
  } catch (e) {
    log('WARN', 'AUTO-BET', `heartbeat write failed: ${e.message}`);
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function login() {
  const site = await openAugeSite({ profileDir: PROFILE_DIR, headless: false });
  await site.openLogin();
  log('INFO', 'AUTO-BET', `auge profile open at ${PROFILE_DIR}: log in, then close the window`);
  await site.waitForClose();
}

async function run() {
  const { db } = initDatabase(DB_PATH);
  // The profile lock (lib/auge-site acquireProfileLock) comes first: a second bettor dies here instead of marking the
  // first one's in-flight row unknown in recoverAtBoot.
  const site = await openAugeSite({ profileDir: PROFILE_DIR, headless: true });
  await recoverAtBoot({ db, nowMs: Date.now(), notify });
  writeHeartbeat();
  setInterval(writeHeartbeat, HEARTBEAT_MS).unref();
  log('INFO', 'AUTO-BET', `auge bettor up (profile ${PROFILE_DIR})`);
  for (;;) {
    const r = await runOnce({ db, site, env: process.env, nowMs: Date.now(), notify });
    state.lastIterationAt = new Date().toISOString();
    if (r) state.lastResult = r;
    // A halt could not be written: stop with the row still placing; recoverAtBoot halts it at the next boot.
    if (r && r.fatal) throw new Error(`auto_bets#${r.id} left placing: halt write failed`);
    // A dead browser fails every next row: exit so start.js restarts us (recoverAtBoot runs again).
    if (site.isClosed()) throw new Error('browser closed');
    if (!r) await sleep(IDLE_MS);
  }
}

const main = process.argv.includes('--login') ? login : run;
main().then(() => process.exit(0), (e) => {
  log('ERROR', 'AUTO-BET', `auge bettor stopped: ${e.stack || e.message}`);
  let due = true;
  try {
    due = crashDmDue(Date.now());
  } catch (err) {
    log('WARN', 'AUTO-BET', `crash DM throttle unreadable, sending: ${err.message}`);
  }
  if (!due) process.exit(1);
  notify(`🚨 auge bettor parou: ${e.message} (start.js reinicia; próximo aviso de parada em ≥30 min)`, {})
    .catch(err => log('WARN', 'AUTO-BET', `notify failed: ${err.message}`))
    .finally(() => process.exit(1));
});
