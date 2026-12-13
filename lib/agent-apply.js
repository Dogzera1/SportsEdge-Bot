'use strict';

/**
 * agent-apply.js — decides whether an on-call agent commit may be cherry-picked onto main and reach the
 * running bot. Spec §4 (safe list) and §8 (sessions): anything not clearly safe stays a proposal.
 */

const MAX_DIFF_LINES = 80;
const FORBIDDEN_PATHS = [
  /^migrations\//, /^\.env/, /^package(-lock)?\.json$/, /^lib\/market-tip-processor\.js$/,
  /^\.claude\/agents\//, /^lib\/agent-[\w-]+\.js$/, /^scripts\/agents\//, /^docs\/agents-on-call-rules\.md$/,
  // The monoliths mix emission, gates and settle with everything else: a line regex cannot vouch for them.
  /^(bot|server)\.js$/,
];
// Money vocabulary on a changed line: stake, EV gates, Kelly, odds gates, shadow/real switch, sacred limits.
const MONEY_LINE = new RegExp(['stake', 'kelly', 'bankroll', 'units', '\\bev\\b', '\\bev_', 'min_?ev', 'ev_?pct',
  'is_?shadow', '_SHADOW', 'oddOk', 'MT_MIN_ODD', 'MT_EV_CAP', 'DAILY_TIP_LIMIT', 'record-tip'].join('|'), 'i');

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

function applyDecision({ mode, commitFiles, dirtyFiles, processes, selfPids, diffLines, diffText, realTip = false }) {
  if (mode !== 'auto') return { apply: false, reason: `modo ${mode || 'rehearsal'}: só proposta` };
  if (realTip) return { apply: false, reason: 'há tip real no período: só proposta' };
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

// Runs a git cherry-pick/revert; on conflict aborts it so the live checkout never stays mid-operation.
function gitOrAbort(git, op, ...args) {
  try {
    git(op, ...args);
    return { ok: true };
  } catch (e) {
    try { git(op, '--abort'); } catch (abortErr) { return { ok: false, reason: `${op} falhou e o abort também: ${abortErr.message}` }; }
    return { ok: false, reason: `${op} em conflito, abortado` };
  }
}
const cherryPickOrAbort = (git, sha) => gitOrAbort(git, 'cherry-pick', sha);
const revertOrAbort = (git, sha) => gitOrAbort(git, 'revert', '--no-edit', sha);

module.exports = {
  cherryPickOrAbort, revertOrAbort,
  forbiddenFiles, blockingFiles, moneyLines, interactiveClaudeRunning, applyDecision, dataApplyAllowed, MAX_DIFF_LINES,
};
