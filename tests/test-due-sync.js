'use strict';
// lib/due-sync — background syncs run by the date of their last success, not by a timer a restart resets.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { lastSyncMs, lastSyncError, isSyncDue, runSyncWhenDue } = require('../lib/due-sync');

const HOUR = 3600e3;

function newDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE dataset_imports (key TEXT PRIMARY KEY, source TEXT, imported_at TEXT, rows INTEGER)');
  return db;
}

/** Runs a one-line script as the job's child process and waits for it to close. */
async function runScript(db, name, code, extra = {}) {
  const script = path.join(os.tmpdir(), `due-sync-${process.pid}-${name}.js`);
  fs.writeFileSync(script, code);
  const child = runSyncWhenDue(db, { name, tag: 'TEST', script, everyDays: 1, ...extra });
  const second = runSyncWhenDue(db, { name, tag: 'TEST', script, everyDays: 1, ...extra });
  if (child) await new Promise(resolve => child.on('close', resolve));
  fs.unlinkSync(script);
  return { child, second };
}

module.exports = async function (t) {
  t.test('isSyncDue: due when it never ran or the last success is older than the period', () => {
    const db = newDb();
    t.assert(isSyncDue(db, 'x', 7) && lastSyncMs(db, 'x') === null, 'never ran');
    db.prepare("INSERT INTO dataset_imports VALUES ('sync:x', 's', '2026-12-20 10:00:00', 0)").run();
    const done = Date.parse('2026-12-20T10:00:00Z');
    t.assert(lastSyncMs(db, 'x') === done, 'the stored date is UTC');
    t.assert(!isSyncDue(db, 'x', 1, done + 23 * HOUR) && isSyncDue(db, 'x', 1, done + 24 * HOUR), 'period of 1 day');
  });

  await t.test('runSyncWhenDue: a success stores the date and the next call does not start it', async () => {
    const db = newDb();
    let done = 0;
    const { child, second } = await runScript(db, 'good', 'process.exit(0)', { onDone: () => { done++; } });
    t.assert(child && second === null, 'started once while running');
    t.assert(done === 1 && Date.now() - lastSyncMs(db, 'good') < 60e3, 'date stored');
    t.assert(runSyncWhenDue(db, { name: 'good', tag: 'TEST', script: 'none.js', everyDays: 1 }) === null, 'not due');
  });

  await t.test('runSyncWhenDue: a hung script is killed and the job can start again', async () => {
    const db = newDb();
    await runScript(db, 'hung', 'setInterval(() => {}, 1000)', { maxRunMs: 300 });
    t.assert(isSyncDue(db, 'hung', 1), 'no date stored');
    const { child } = await runScript(db, 'hung', 'process.exit(0)');
    t.assert(child !== null, 'not stuck as running');
  });

  await t.test('runSyncWhenDue: a failure stores nothing, so the next check tries again', async () => {
    const db = newDb();
    await runScript(db, 'bad', 'process.exit(1)', { onDone: () => { throw new Error('must not run'); } });
    t.assert(lastSyncMs(db, 'bad') === null && isSyncDue(db, 'bad', 7), 'still due');
    t.assert(/^exit=1/.test(lastSyncError('bad')), 'the reason is kept');
  });
};
