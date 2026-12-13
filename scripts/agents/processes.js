'use strict';
// Windows process list ({ pid, ppid, cmd }) for the on-call scripts.
const { execFileSync } = require('child_process');

function listProcesses() {
  const out = execFileSync('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + \"`t\" + $_.ParentProcessId + \"`t\" + $_.CommandLine }"],
  { encoding: 'utf8', maxBuffer: 1 << 24 });
  return out.split(/\r?\n/).filter(Boolean).map((l) => {
    const [pid, ppid, ...cmd] = l.split('\t');
    return { pid: Number(pid), ppid: Number(ppid), cmd: cmd.join('\t') };
  });
}

module.exports = { listProcesses };

// node scripts/agents/processes.js [regex] → JSON of matching processes (for agents, which have no powershell).
if (require.main === module) {
  const re = new RegExp(process.argv[2] || '.', 'i');
  process.stdout.write(JSON.stringify(listProcesses().filter((p) => re.test(p.cmd || '')), null, 1));
}
