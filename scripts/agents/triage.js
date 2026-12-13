#!/usr/bin/env node
'use strict';
/**
 * On-call triage (no LLM): node scripts/agents/triage.js --repo <live repo dir>
 * Reads the live repo's DB, logs and launcher heartbeat plus the local server's admin endpoints, and writes
 * <repo>/agents/runs/<ts>/findings.json = { at, findings, observed }. Prints that path.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { collectFindings } = require('../../lib/agent-triage');

const argRepo = process.argv.indexOf('--repo');
const repo = path.resolve(argRepo > 0 ? process.argv[argRepo + 1] : process.cwd());
require('dotenv').config({ path: path.join(repo, '.env') });

const BASE = 'http://localhost:3000';
const HTTP_TIMEOUT_MS = 15000;

async function fetchJson(p) {
  const sep = p.includes('?') ? '&' : '?';
  const r = await fetch(`${BASE}${p}${sep}key=${encodeURIComponent(process.env.ADMIN_KEY || '')}`,
    { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${p}`);
  return r.json();
}

function readFile(rel) {
  const f = path.join(repo, rel);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
}

async function main() {
  const prevFile = process.argv.indexOf('--prev');
  const prev = prevFile > 0 ? JSON.parse(fs.readFileSync(process.argv[prevFile + 1], 'utf8')) : {};
  const db = new Database(path.join(repo, process.env.DB_PATH || 'sportsedge.db'), { readonly: true });
  db.pragma('busy_timeout = 5000');
  const nowMs = Date.now();
  const { findings, observed } = await collectFindings({ db, fetchJson, readFile, nowMs, prev });
  const dir = path.join(repo, 'agents', 'runs', new Date(nowMs).toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'findings.json');
  fs.writeFileSync(out, JSON.stringify({ at: new Date(nowMs).toISOString(), findings, observed }, null, 2));
  process.stdout.write(out);
}

main().catch((e) => { process.stderr.write(`triage failed: ${e.stack || e.message}`); process.exit(1); });
