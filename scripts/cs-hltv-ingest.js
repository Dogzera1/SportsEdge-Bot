#!/usr/bin/env node
'use strict';

// Ingest one HLTV collection folder into the local DB.
// Usage: node scripts/cs-hltv-ingest.js data/hltv/2026-12-10
// Window = the 3 months up to the folder's date (the period the pages were filtered by).
const path = require('path');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { ingestCaptureDir, collectionWindow } = require('../lib/hltv-cs-store');

const dir = process.argv[2];
const day = /(\d{4}-\d{2}-\d{2})\/?$/.exec(String(dir || '').replace(/\\/g, '/'));
if (!dir || !day) {
  console.error('usage: node scripts/cs-hltv-ingest.js data/hltv/<YYYY-MM-DD>');
  process.exit(2);
}
const w = collectionWindow(day[1]);

const db = new Database(process.env.DB_PATH || path.join(__dirname, '..', 'sportsedge.db'));
// idempotent; the server records them at boot
for (const id of ['136_hltv_cs_tables', '137_hltv_map_results']) migrations.find(m => m.id === id).up(db);
const r = ingestCaptureDir(db, dir, w);
console.log(JSON.stringify({ window: [w.windowStart, w.windowEnd], ...r }, null, 1));
process.exitCode = r.errors.length ? 1 : 0;
