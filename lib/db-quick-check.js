'use strict';

/**
 * db-quick-check.js — SQLite corruption check in a child process.
 *
 * PRAGMA quick_check reads the whole file (1.1GB: 2.5s warm, 15-37s cold) and better-sqlite3 is synchronous: run in
 * the bot it stopped live polling and alerts for that long, every 4h and at every boot.
 */

const { execFile } = require('child_process');

const TIMEOUT_MS = 10 * 60e3;

/** @returns {Promise<{ ok: boolean, issues: string[], fkViolations: number, ms: number }>} rejects when it cannot run */
function quickCheck(dbPath) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [__filename, dbPath], { timeout: TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { reject(new Error(String(stderr || err.message).trim().slice(0, 300))); return; }
      resolve(JSON.parse(stdout));
    });
  });
}

function _run(dbPath) {
  const Database = require('better-sqlite3');
  const t0 = Date.now();
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const rows = db.pragma('quick_check').map((r) => r.quick_check);
  const ok = rows.length === 1 && rows[0] === 'ok';
  const fkViolations = ok ? 0 : db.pragma('foreign_key_check').length;
  return { ok, issues: ok ? [] : rows.slice(0, 5), fkViolations, ms: Date.now() - t0 };
}

if (require.main === module) process.stdout.write(JSON.stringify(_run(process.argv[2])));

module.exports = { quickCheck };
