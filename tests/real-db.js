'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

/** The local sportsedge.db, read-only, or null where it does not exist (a fresh clone, GitHub Actions). */
function openRealDb() {
  const file = path.join(__dirname, '..', 'sportsedge.db');
  return fs.existsSync(file) ? new Database(file, { readonly: true }) : null;
}

/** Runs body(db) with the real database; without it, leaves a line that says the checks were skipped. */
async function withRealDb(t, body) {
  const db = openRealDb();
  if (!db) { t.test('skipped: no sportsedge.db', () => {}); return; }
  try { await body(db); } finally { db.close(); }
}

module.exports = { withRealDb };
