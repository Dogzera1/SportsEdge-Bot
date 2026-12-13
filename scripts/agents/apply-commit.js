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
const { applyDecision } = require('../../lib/agent-apply');

const RESTART_WAIT_MS = 120000;
const sha = process.argv[2];
const argRepo = process.argv.indexOf('--repo');
const repo = path.resolve(argRepo > 0 ? process.argv[argRepo + 1] : process.cwd());

const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' });

function processes() {
  const out = ps("Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + \"`t\" + $_.CommandLine }");
  return out.split(/\r?\n/).filter(Boolean).map((l) => {
    const i = l.indexOf('\t');
    return { pid: Number(l.slice(0, i)), cmd: l.slice(i + 1) };
  });
}

const childPids = () => processes().filter((p) => /node(\.exe)?"?\s.*\b(server|bot)\.js\b/.test(p.cmd)).map((p) => p.pid);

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
  const diffLines = git('show', '--numstat', '--pretty=format:', sha).split('\n').filter(Boolean)
    .reduce((s, l) => s + (Number(l.split('\t')[0]) || 0) + (Number(l.split('\t')[1]) || 0), 0);
  const diffText = git('show', '--pretty=format:', sha);
  const dirtyFiles = git('status', '--porcelain').split('\n').filter(Boolean).map((l) => l.slice(3).trim());
  const decision = applyDecision({ mode, commitFiles, dirtyFiles, processes: processes(),
    selfPids: [process.pid, process.ppid], diffLines, diffText });
  if (!decision.apply) return { applied: false, reason: decision.reason, sha, restarted: false };

  git('cherry-pick', sha);
  const applied = git('rev-parse', 'HEAD').trim();
  if (await restartAndWait()) return { applied: true, reason: 'ok', sha: applied, restarted: true };
  git('revert', '--no-edit', applied);
  const back = await restartAndWait();
  return { applied: false, reason: `bot não voltou saudável; revertido (${back ? 'voltou após revert' : 'ainda fora'})`,
    sha: applied, restarted: back };
}

main().then((r) => process.stdout.write(JSON.stringify(r)))
  .catch((e) => { process.stdout.write(JSON.stringify({ applied: false, reason: `erro: ${e.message}`, sha })); process.exit(1); });
