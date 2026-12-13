#!/usr/bin/env node
'use strict';
/**
 * node scripts/agents/run-claude.js --prompt-file P --cwd WORKTREE --out OUT.json
 * Runs the plantonista headless (plan login, no API key) with the on-call tool allowlist and a 30 min limit.
 * Exit: 0 ok, 124 timeout, 1 CLI error (details in OUT.json / stderr).
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TIMEOUT_MS = 30 * 60 * 1000;
const MODEL = 'claude-opus-5-5';
const ALLOWED = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Task', 'Bash(node:*)', 'Bash(git:*)', 'Bash(powershell:*)',
  'Bash(grep:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(sed -n:*)'];
const DISALLOWED = ['Bash(git push:*)', 'Bash(git remote:*)'];

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const bin = process.env.CLAUDE_BIN
  || path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');

const r = spawnSync(bin, ['-p', '--agent', 'plantonista', '--model', MODEL, '--permission-mode', 'dontAsk',
  '--allowedTools', ...ALLOWED, '--disallowedTools', ...DISALLOWED, '--output-format', 'json',
  '--no-session-persistence'], {
  cwd: arg('--cwd'), input: fs.readFileSync(arg('--prompt-file'), 'utf8'), encoding: 'utf8',
  timeout: TIMEOUT_MS, maxBuffer: 1 << 26, windowsHide: true,
});
fs.writeFileSync(arg('--out'), r.stdout || '');
if (r.error && r.error.code === 'ETIMEDOUT') { process.stderr.write('timeout'); process.exit(124); }
if (r.error || r.status !== 0) {
  process.stderr.write(String(r.error ? r.error.message : (r.stderr || '').slice(-500) || `exit ${r.status}`));
  process.exit(1);
}
