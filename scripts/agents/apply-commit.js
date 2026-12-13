#!/usr/bin/env node
'use strict';
/**
 * node scripts/agents/apply-commit.js <sha> --repo <live repo dir>
 * The only way an on-call agent's commit reaches main: checks lib/agent-apply, cherry-picks onto the live
 * repo, restarts server.js/bot.js (start.js relaunches them) and reverts if they do not come back healthy.
 * Prints JSON { applied, reason, sha, restarted }.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const { applyDecision, cherryPickOrAbort, revertOrAbort } = require('../../lib/agent-apply');
const { moneyGuardFindings } = require('../../lib/agent-triage');
const { listProcesses: processes } = require('./processes');

const RESTART_WAIT_MS = 120000;
const sha = process.argv[2];
const argRepo = process.argv.indexOf('--repo');
const repo = path.resolve(argRepo > 0 ? process.argv[argRepo + 1] : process.cwd());

// GIT_* from a calling git process (hook, rebase exec) would redirect -C to another repo.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, env: gitEnv });
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' });

// server.js/bot.js children of the start.js launcher (they run with relative paths, so match by parent).
function childPids() {
  const all = processes();
  const launchers = new Set(all.filter((p) => /node(\.exe)?"?\s+start\.js\b/.test(p.cmd)).map((p) => p.pid));
  return all.filter((p) => launchers.has(p.ppid) && /\b(server|bot)\.js\b/.test(p.cmd)).map((p) => p.pid);
}

function realTipPresent() {
  const db = new Database(path.join(repo, 'sportsedge.db'), { readonly: true });
  try {
    db.pragma('busy_timeout = 5000');
    return moneyGuardFindings(db, Date.now()).length > 0;
  } finally { db.close(); }
}

// "XY path", "XY old -> new" or a quoted path (spaces) → the path as git names it in the commit.
const porcelainPath = (l) => l.slice(3).split(' -> ').pop().trim().replace(/^"(.*)"$/, '$1');

async function healthy() {
  try { return (await fetch('http://localhost:3000/health', { signal: AbortSignal.timeout(5000) })).ok; }
  catch (_) { return false; }
}

async function restartAndWait() {
  for (const pid of childPids()) ps(`Stop-Process -Id ${pid} -Force -Confirm:$false`);
  const t0 = Date.now();
  while (Date.now() - t0 < RESTART_WAIT_MS) {
    await new Promise((r) => setTimeout(r, 5000));
    if (childPids().length >= 2 && await healthy()) return true;
  }
  return false;
}

async function main() {
  if (!/^[0-9a-f]{7,40}$/i.test(String(sha || ''))) throw new Error('usage: apply-commit.js <sha> --repo <dir>');
  const modeFile = path.join(repo, 'agents', 'MODE');
  const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : 'rehearsal';
  const commitFiles = git('show', '--name-only', '--pretty=format:', sha).split('\n').filter(Boolean);
  // Binary files show "-" in numstat: count them as too big, so they stay proposals.
  const diffLines = git('show', '--numstat', '--pretty=format:', sha).split('\n').filter(Boolean)
    .reduce((s, l) => { const [a, d] = l.split('\t'); return s + (a === '-' ? Infinity : Number(a) + Number(d)); }, 0);
  const diffText = git('show', '--pretty=format:', sha);
  const dirtyFiles = git('status', '--porcelain').split('\n').filter(Boolean).map(porcelainPath);
  const decision = applyDecision({ mode, commitFiles, dirtyFiles, processes: processes(),
    selfPids: [process.pid, process.ppid], diffLines, diffText, realTip: realTipPresent() });
  if (!decision.apply) return { applied: false, reason: decision.reason, sha, restarted: false };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
  if (branch !== 'main') return { applied: false, reason: `repo vivo está em ${branch}, não em main`, sha, restarted: false };

  const picked = cherryPickOrAbort(git, sha);
  if (!picked.ok) return { applied: false, reason: picked.reason, sha, restarted: false };
  const applied = git('rev-parse', 'HEAD').trim();
  if (await restartAndWait()) return { applied: true, reason: 'ok', sha: applied, restarted: true };
  const reverted = revertOrAbort(git, applied);
  if (!reverted.ok) {
    return { applied: true, reason: `bot não voltou saudável e o revert falhou (${reverted.reason}): AÇÃO MANUAL`,
      sha: applied, restarted: false };
  }
  const back = await restartAndWait();
  return { applied: false, reason: `bot não voltou saudável; revertido (${back ? 'voltou após revert' : 'ainda fora'})`,
    sha: applied, restarted: back };
}

main().then((r) => process.stdout.write(JSON.stringify(r)))
  .catch((e) => { process.stdout.write(JSON.stringify({ applied: false, reason: `erro: ${e.message}`, sha })); process.exit(1); });
