'use strict';
// lib/agent-apply: when an agent commit may reach the running bot.
const ap = require('../lib/agent-apply');

const ok = { mode: 'auto', commitFiles: ['lib/football-poisson-trained.js'], dirtyFiles: [], processes: [],
  selfPids: [], diffLines: 10, diffText: '+ celtavigoii: "rcceltafortuna",' };

module.exports = function (t) {
  t.test('apply: a clean small commit outside money paths applies in auto mode', () => {
    t.assert(ap.applyDecision(ok).apply === true, JSON.stringify(ap.applyDecision(ok)));
  });
  t.test('apply: a commit file dirty in the user tree blocks apply', () => {
    const d = ap.applyDecision({ ...ok, dirtyFiles: ['lib/football-poisson-trained.js', 'bot.js'] });
    t.assert(d.apply === false && /football-poisson-trained/.test(d.reason), JSON.stringify(d));
  });
  t.test('apply: migrations or package.json are forbidden', () => {
    t.assert(ap.forbiddenFiles(['migrations/index.js', 'package.json', 'lib/x.js']).length === 2, 'forbidden missed');
    t.assert(ap.applyDecision({ ...ok, commitFiles: ['migrations/index.js'] }).apply === false, 'migration applied');
  });
  t.test('apply: a diff touching stake or kelly is forbidden', () => {
    const d = ap.applyDecision({ ...ok, diffText: '+  const stake = kellyFraction * 2;' });
    t.assert(d.apply === false && /money/.test(d.reason), JSON.stringify(d));
  });
  t.test('apply: rehearsal mode never applies', () => {
    t.assert(ap.applyDecision({ ...ok, mode: 'rehearsal' }).apply === false, 'rehearsal applied');
  });
  t.test('apply: diff over 80 lines does not apply', () => {
    t.assert(ap.applyDecision({ ...ok, diffLines: 81 }).apply === false, '81 lines applied');
  });
  t.test('apply: data fixes allowed only in auto mode, no session and no real tip', () => {
    const base = { mode: 'auto', processes: [], selfPids: [], findings: [] };
    t.assert(ap.dataApplyAllowed(base) === true, 'clean auto run blocked');
    t.assert(ap.dataApplyAllowed({ ...base, mode: 'rehearsal' }) === false, 'rehearsal allowed');
    t.assert(ap.dataApplyAllowed({ ...base, findings: [{ key: 'money:real_tip' }] }) === false, 'real tip allowed');
    t.assert(ap.dataApplyAllowed({ ...base, processes: [{ pid: 1, cmd: 'claude.exe' }] }) === false, 'session allowed');
  });
  t.test('apply: another interactive claude process blocks apply', () => {
    const processes = [{ pid: 10, cmd: 'node C:\\...\\claude-code\\cli.js' }, { pid: 20, cmd: 'claude -p --agent plantonista' }];
    t.assert(ap.interactiveClaudeRunning(processes, [20]) === true, 'interactive session not seen');
    t.assert(ap.applyDecision({ ...ok, processes, selfPids: [20] }).apply === false, 'applied during a session');
    t.assert(ap.interactiveClaudeRunning([processes[1]], [20]) === false, 'own run counted as a session');
  });
};
