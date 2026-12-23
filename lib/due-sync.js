'use strict';
/**
 * due-sync.js — background data syncs (scripts/sync-*.js) that run when their last success is old enough.
 *
 * A 7-day setInterval never fires here: every restart resets it. And a sync fired on each boot runs too often
 * (Oracle's Elixir: 22 downloads in a week, 15 refused by the Google Drive quota). The date of the last success
 * lives in dataset_imports, so both survive a restart.
 */
const path = require('path');
const { spawn } = require('child_process');
const { log } = require('./utils');

const DAY_MS = 864e5;
const ROOT = path.join(__dirname, '..');
const OUTPUT_TAIL = 300;
const MAX_RUN_MS = 30 * 60e3; // a stalled download never closes, and the job would stay "running" until a restart
const _running = new Set();

const _key = (name) => `sync:${name}`;

/** When the sync last finished well, in ms; null if never. */
function lastSyncMs(db, name) {
  const row = db.prepare('SELECT imported_at FROM dataset_imports WHERE key = ?').get(_key(name));
  return row ? Date.parse(`${row.imported_at.replace(' ', 'T')}Z`) : null;
}

function isSyncDue(db, name, everyDays, now = Date.now()) {
  const last = lastSyncMs(db, name);
  return last == null || now - last >= everyDays * DAY_MS;
}

/**
 * Starts the job's script unless it is already running or its last success is newer than everyDays.
 * job: { name, tag, script, everyDays, args?: (lastMs|null) => string[], onDone?: () => void, maxRunMs?: number }
 * A failed run leaves no date, so the next check tries again. Returns the child, or null when not started.
 */
function runSyncWhenDue(db, job) {
  if (_running.has(job.name) || !isSyncDue(db, job.name, job.everyDays)) return null;
  const args = job.args ? job.args(lastSyncMs(db, job.name)) : [];
  const child = spawn(process.execPath, [path.resolve(ROOT, job.script), ...args], { cwd: ROOT, env: process.env,
    timeout: job.maxRunMs ?? MAX_RUN_MS });
  _running.add(job.name);
  // The exit code alone hid a 7-month 403 of Oracle's Elixir: keep the end of the output for the log.
  let tail = '';
  const keepTail = (chunk) => { tail = (tail + chunk).slice(-OUTPUT_TAIL); };
  child.stdout.on('data', keepTail);
  child.stderr.on('data', keepTail);
  child.on('error', (e) => { _running.delete(job.name); log('WARN', job.tag, `sync did not start: ${e.message}`); });
  child.on('close', (code, signal) => {
    _running.delete(job.name);
    if (code !== 0) {
      log('WARN', job.tag, `sync failed, exit=${signal || code} | ${tail.replace(/\s+/g, ' ').trim().slice(-200)}`);
      return;
    }
    db.prepare(`
      INSERT INTO dataset_imports (key, source, rows, imported_at) VALUES (?, ?, 0, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET imported_at = excluded.imported_at
    `).run(_key(job.name), job.script);
    log('INFO', job.tag, `sync done, next in ${job.everyDays}d`);
    if (job.onDone) job.onDone();
  });
  log('INFO', job.tag, 'sync started (background)');
  return child;
}

module.exports = { lastSyncMs, isSyncDue, runSyncWhenDue };
