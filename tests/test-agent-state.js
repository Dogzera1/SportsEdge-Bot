'use strict';
// lib/agent-state: what the on-call already saw, pending proposals, and the daily LLM cap.
const st = require('../lib/agent-state');

const H = 3600 * 1000;
const NOW = Date.parse('2026-12-13T18:00:00Z');
const f = (key) => ({ area: 'settle', kind: 'stuck_pending', key, severity: 'medium', summary: key, evidence: {} });

module.exports = function (t) {
  t.test('state: a key seen less than 24h ago is not new', () => {
    const s = st.emptyState();
    st.markSeen(s, [f('a')], NOW - 23 * H);
    t.assert(st.selectNew(s, [f('a')], NOW).length === 0, 'seen 23h ago came back');
  });
  t.test('state: a key seen 25h ago is new again', () => {
    const s = st.emptyState();
    st.markSeen(s, [f('a')], NOW - 25 * H);
    t.assert(st.selectNew(s, [f('a')], NOW).length === 1, 'seen 25h ago stayed hidden');
  });
  t.test('state: a key with a proposal younger than 7 days is not new', () => {
    const s = st.emptyState();
    st.markSeen(s, [f('a')], NOW - 100 * H);
    st.markProposal(s, 'a', 'agents/proposals/x.md', NOW - 6 * 24 * H);
    t.assert(st.selectNew(s, [f('a')], NOW).length === 0, 'pending proposal came back');
  });
  t.test('state: the money guard never starts an LLM run on its own', () => {
    const s = st.emptyState();
    const guard = { ...f('money:real_tip'), area: 'money', kind: 'real_tip', severity: 'high' };
    t.assert(st.selectNew(s, [guard], NOW).length === 0, 'money guard selected as new work');
  });
  t.test('state: a capped run alerts a high finding once per 24h', () => {
    const s = st.emptyState();
    const hi = { ...f('infra:server_down'), severity: 'high' };
    t.assert(st.takeUnalerted(s, [hi], NOW - 2 * H).length === 1, 'first alert not sent');
    t.assert(st.takeUnalerted(s, [hi], NOW).length === 0, 'same alert re-sent 2h later');
    t.assert(st.takeUnalerted(s, [hi], NOW + 23 * H).length === 1, 'alert never repeated after 24h');
  });
  t.test('state: a proposal older than 7 days lets the key come back', () => {
    const s = st.emptyState();
    st.markProposal(s, 'a', 'agents/proposals/x.md', NOW - 8 * 24 * H);
    t.assert(st.selectNew(s, [f('a')], NOW).length === 1, 'old proposal suppressed the key forever');
  });
  t.test('state: no new findings means no llm run is needed', () => {
    const s = st.emptyState();
    t.assert(st.selectNew(s, [], NOW).length === 0, 'empty triage produced work');
  });
  t.test('state: observed error signatures are remembered for 7 days', () => {
    const s = st.emptyState();
    st.applyObserved(s, { errorSignatures: ['old'], crashCount: 6, feedAlertKeys: ['k'] }, NOW - 8 * 24 * H);
    st.applyObserved(s, { errorSignatures: ['new'], crashCount: 7, feedAlertKeys: [] }, NOW);
    const p = st.prevForTriage(s);
    t.assert(p.knownErrorSignatures.new && !p.knownErrorSignatures.old, JSON.stringify(p));
    t.assert(p.lastCrashCount === 7 && p.lastFeedAlertKeys.length === 0, JSON.stringify(p));
  });
  t.test('state: six llm runs in the local day block the seventh', () => {
    const s = st.emptyState();
    for (let i = 0; i < 6; i++) st.recordLlmRun(s, NOW - i * H);
    t.assert(st.canRunLlm(s, NOW) === false, 'seventh run allowed');
  });
  t.test('state: the cap resets at local midnight (03:00 UTC at -3)', () => {
    const s = st.emptyState();
    const beforeMidnight = Date.parse('2026-12-14T02:30:00Z'); // 23:30 local on the 13th
    for (let i = 0; i < 6; i++) st.recordLlmRun(s, beforeMidnight - i * 60 * 1000);
    t.assert(st.canRunLlm(s, Date.parse('2026-12-14T02:59:00Z'), 6, -3) === false, 'reset before local midnight');
    t.assert(st.canRunLlm(s, Date.parse('2026-12-14T03:01:00Z'), 6, -3) === true, 'no reset at local midnight');
  });
};
