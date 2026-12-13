'use strict';

/**
 * agent-state.js — on-call memory between runs (agents/state.json): findings already handled, pending
 * proposals, the daily LLM cap, and what the last triage observed (error signatures, crash count, feed alerts).
 */

const fs = require('fs');

const SEEN_TTL_MS = 24 * 3600 * 1000;
const SIGNATURE_TTL_MS = 7 * 24 * 3600 * 1000;
const PROPOSAL_TTL_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_TZ_OFFSET_H = -3;

const emptyState = () => ({ seen: {}, proposals: {}, llmRuns: [], lastFeedAlertKeys: [], lastCrashCount: null,
  knownErrorSignatures: {} });

function loadState(path) {
  if (!fs.existsSync(path)) return emptyState();
  return { ...emptyState(), ...JSON.parse(fs.readFileSync(path, 'utf8')) };
}

function saveState(path, state) {
  fs.writeFileSync(path, JSON.stringify(state, null, 2));
}

function selectNew(state, findings, nowMs) {
  return findings.filter((f) => {
    // A proposal waits a week for the user; then the finding (if it still holds) is raised again.
    if (nowMs - Date.parse(state.proposals[f.key]?.at || '') < PROPOSAL_TTL_MS) return false;
    const seen = Date.parse(state.seen[f.key] || '');
    return !(nowMs - seen < SEEN_TTL_MS);
  });
}

function markSeen(state, findings, nowMs) {
  for (const f of findings) state.seen[f.key] = new Date(nowMs).toISOString();
}

function markProposal(state, key, file, nowMs) { state.proposals[key] = { file, at: new Date(nowMs).toISOString() }; }

const _localDay = (ms, tzH) => new Date(ms + tzH * 3600 * 1000).toISOString().slice(0, 10);

function canRunLlm(state, nowMs, max = 6, tzH = Number(process.env.DAILY_TZ_OFFSET_H ?? DEFAULT_TZ_OFFSET_H)) {
  const today = _localDay(nowMs, tzH);
  return state.llmRuns.filter((r) => _localDay(Date.parse(r), tzH) === today).length < max;
}

function recordLlmRun(state, nowMs) {
  state.llmRuns = [...state.llmRuns.filter((r) => nowMs - Date.parse(r) < 2 * SEEN_TTL_MS),
    new Date(nowMs).toISOString()];
}

function applyObserved(state, observed, nowMs) {
  const at = new Date(nowMs).toISOString();
  for (const sig of observed.errorSignatures || []) state.knownErrorSignatures[sig] = at;
  for (const [sig, when] of Object.entries(state.knownErrorSignatures)) {
    if (nowMs - Date.parse(when) > SIGNATURE_TTL_MS) delete state.knownErrorSignatures[sig];
  }
  if (observed.crashCount != null) state.lastCrashCount = observed.crashCount;
  state.lastFeedAlertKeys = observed.feedAlertKeys || [];
}

function prevForTriage(state) {
  return { knownErrorSignatures: state.knownErrorSignatures, lastCrashCount: state.lastCrashCount,
    lastFeedAlertKeys: state.lastFeedAlertKeys };
}

function appendJournal(path, entry) {
  fs.appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

module.exports = {
  emptyState, loadState, saveState, selectNew, markSeen, markProposal, canRunLlm, recordLlmRun,
  applyObserved, prevForTriage, appendJournal,
};
