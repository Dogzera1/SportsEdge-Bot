'use strict';

/**
 * agent-apply.js — decides whether an on-call agent commit may be cherry-picked onto main and reach the
 * running bot. Spec §4 (safe list) and §8 (sessions): anything not clearly safe stays a proposal.
 */

const MAX_DIFF_LINES = 80;
const FORBIDDEN_PATHS = [
  /^migrations\//, /^\.env/, /^package(-lock)?\.json$/, /^lib\/market-tip-processor\.js$/,
  /^\.claude\/agents\//, /^lib\/agent-[\w-]+\.js$/, /^scripts\/agents\//, /^docs\/agents-on-call-rules\.md$/,
];
// Money vocabulary on a changed line: stake, EV, Kelly, sacred limits, tip recording.
const MONEY_LINE = /stake|kelly|ev_pct|\bev\b|MAX_KELLY_FRAC|MT_MIN_ODD|MT_EV_CAP|DAILY_TIP_LIMIT|record-tip|bankroll/i;

const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

function forbiddenFiles(commitFiles) {
  return commitFiles.map(norm).filter((f) => FORBIDDEN_PATHS.some((re) => re.test(f)));
}

function blockingFiles(commitFiles, dirtyFiles) {
  const dirty = new Set(dirtyFiles.map(norm));
  return commitFiles.map(norm).filter((f) => dirty.has(f));
}

function moneyLines(diffText) {
  return String(diffText || '').split('\n')
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l) && MONEY_LINE.test(l));
}

// A user's Claude Code session: the claude binary (or its node entry) without -p/--print. The on-call run
// itself and lib/claude-cli calls are headless (-p), so they never count.
function interactiveClaudeRunning(processes, selfPids = []) {
  return processes.some((p) => !selfPids.includes(p.pid)
    && /claude(\.exe)?["']?(\s|$)|claude-code[\\/]/i.test(p.cmd || '')
    && !/\s(-p|--print)(\s|$)/.test(p.cmd || ''));
}

function applyDecision({ mode, commitFiles, dirtyFiles, processes, selfPids, diffLines, diffText }) {
  if (mode !== 'auto') return { apply: false, reason: `modo ${mode || 'rehearsal'}: só proposta` };
  const forbidden = forbiddenFiles(commitFiles);
  if (forbidden.length) return { apply: false, reason: `arquivo proibido: ${forbidden.join(', ')}` };
  const money = moneyLines(diffText);
  if (money.length) return { apply: false, reason: `diff toca dinheiro (money): ${money[0].slice(0, 80)}` };
  if (diffLines > MAX_DIFF_LINES) return { apply: false, reason: `diff de ${diffLines} linhas (máx ${MAX_DIFF_LINES})` };
  const blocking = blockingFiles(commitFiles, dirtyFiles);
  if (blocking.length) return { apply: false, reason: `alterações locais não commitadas em ${blocking.join(', ')}` };
  if (interactiveClaudeRunning(processes, selfPids)) return { apply: false, reason: 'sessão do Claude Code aberta' };
  return { apply: true, reason: 'ok' };
}

// APPLY_ALLOWED for the run's data fixes (SQL, /settle, restarts), which do not go through applyDecision.
function dataApplyAllowed({ mode, processes, selfPids, findings }) {
  return mode === 'auto' && !interactiveClaudeRunning(processes, selfPids)
    && !findings.some((f) => f.key === 'money:real_tip');
}

module.exports = {
  forbiddenFiles, blockingFiles, moneyLines, interactiveClaudeRunning, applyDecision, dataApplyAllowed, MAX_DIFF_LINES,
};
