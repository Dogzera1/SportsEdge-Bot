#!/usr/bin/env node
'use strict';
/**
 * On-call state bridge for plantao.ps1 (state in <repo>/agents/state.json):
 *   state-cli.js prev   --repo R                 → writes agents/prev.json for triage.js --prev, prints its path
 *   state-cli.js select --repo R --findings F    → read-only; prints JSON { newKeys, canRun, applyAllowed }
 *   state-cli.js capped --repo R --findings F    → capped run: prints JSON array of new high-finding summaries
 *        not alerted in the last 24h, and marks them alerted
 *   state-cli.js begin  --repo R --findings F    → counts one LLM run and stores what triage observed
 *   state-cli.js finish --repo R --findings F --summary S → marks the new findings seen and the run's
 *        proposals pending (7 days). Only after a successful run: a failed one is retried next time.
 */
const fs = require('fs');
const path = require('path');
const st = require('../../lib/agent-state');
const { dataApplyAllowed } = require('../../lib/agent-apply');
const { listProcesses } = require('./processes');

const MAX_LLM_RUNS_PER_DAY = 6;
const cmd = process.argv[2];
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const repo = path.resolve(arg('--repo') || process.cwd());
const dir = path.join(repo, 'agents');
const stateFile = path.join(dir, 'state.json');
fs.mkdirSync(dir, { recursive: true });

const state = st.loadState(stateFile);
const nowMs = Date.now();
const readFindings = () => JSON.parse(fs.readFileSync(arg('--findings'), 'utf8'));

if (cmd === 'prev') {
  const out = path.join(dir, 'prev.json');
  fs.writeFileSync(out, JSON.stringify(st.prevForTriage(state)));
  process.stdout.write(out);
} else if (cmd === 'select') {
  const { findings } = readFindings();
  const fresh = st.selectNew(state, findings, nowMs);
  const modeFile = path.join(dir, 'MODE');
  const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : 'rehearsal';
  process.stdout.write(JSON.stringify({
    newKeys: fresh.map((f) => f.key),
    canRun: st.canRunLlm(state, nowMs, MAX_LLM_RUNS_PER_DAY),
    applyAllowed: dataApplyAllowed({ mode, processes: listProcesses(), selfPids: [process.pid, process.ppid],
      findings }),
  }));
} else if (cmd === 'capped') {
  const { findings } = readFindings();
  const high = st.selectNew(state, findings, nowMs).filter((f) => f.severity === 'high');
  const alerts = st.takeUnalerted(state, high, nowMs).map((f) => f.summary);
  st.saveState(stateFile, state);
  process.stdout.write(JSON.stringify(alerts));
} else if (cmd === 'begin') {
  // Observed signatures/crash count/feed keys are stored only when the LLM actually looks at them: a
  // capped run must not swallow a one-shot error signature or crash increase.
  const { observed } = readFindings();
  st.recordLlmRun(state, nowMs);
  st.applyObserved(state, observed, nowMs);
  st.saveState(stateFile, state);
} else if (cmd === 'finish') {
  const { findings } = readFindings();
  const summary = JSON.parse(fs.readFileSync(arg('--summary'), 'utf8'));
  st.markSeen(state, st.selectNew(state, findings, nowMs), nowMs);
  for (const p of summary.proposals || []) if (p.key) st.markProposal(state, p.key, p.file, nowMs);
  st.saveState(stateFile, state);
} else {
  process.stderr.write('usage: state-cli.js prev|select|capped|begin|finish --repo <dir> ...');
  process.exit(2);
}
