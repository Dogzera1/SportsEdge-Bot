'use strict';
// Windows process list ({ pid, cmd }) for the on-call scripts.
const { execFileSync } = require('child_process');

function listProcesses() {
  const out = execFileSync('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + \"`t\" + $_.CommandLine }"],
  { encoding: 'utf8', maxBuffer: 1 << 24 });
  return out.split(/\r?\n/).filter(Boolean).map((l) => {
    const i = l.indexOf('\t');
    return { pid: Number(l.slice(0, i)), cmd: l.slice(i + 1) };
  });
}

module.exports = { listProcesses };
