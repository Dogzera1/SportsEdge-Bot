#!/usr/bin/env node
'use strict';

// Ingest one HLTV collection folder into the local DB.
// Usage: node scripts/cs-hltv-ingest.js data/hltv/2026-12-10
// Window = the 3 months up to the folder's date (the period the pages were filtered by).
const path = require('path');
const Database = require('better-sqlite3');
const { migrations } = require('../migrations');
const { ingestCaptureDir } = require('../lib/hltv-cs-store');

const dir = process.argv[2];
const day = /(\d{4}-\d{2}-\d{2})\/?$/.exec(String(dir || '').replace(/\\/g, '/'));
if (!dir || !day) {
  console.error('usage: node scripts/cs-hltv-ingest.js data/hltv/<YYYY-MM-DD>');
  process.exit(2);
}
const end = new Date(`${day[1]}T00:00:00Z`);
const start = new Date(end);
start.setUTCMonth(start.getUTCMonth() - 3);
const iso = (d) => d.toISOString().slice(0, 10);

const db = new Database(process.env.DB_PATH || path.join(__dirname, '..', 'sportsedge.db'));
// idempotent; the server records them at boot
for (const id of ['136_hltv_cs_tables', '137_hltv_map_results']) migrations.find(m => m.id === id).up(db);
const r = ingestCaptureDir(db, dir, { windowStart: iso(start), windowEnd: iso(end) });
console.log(JSON.stringify({ window: [iso(start), iso(end)], ...r }, null, 1));
process.exitCode = r.errors.length ? 1 : 0;
