'use strict';
// PostToolUse hook (Edit|Write): syntax-check an edited .js file so a broken bot.js/server.js is caught
// at edit time, not at the next restart or commit. Exit 2 sends stderr back to Claude.
const { spawnSync } = require('child_process');

let raw = '';
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', () => {
  let file = '';
  try {
    const input = JSON.parse(raw);
    file = (input.tool_input && input.tool_input.file_path) || (input.tool_response && input.tool_response.filePath) || '';
  } catch (_) { process.exit(0); } // not our payload: nothing to check
  if (!/\.(c|m)?js$/i.test(file)) process.exit(0);
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status === 0) process.exit(0);
  process.stderr.write(`node --check failed for ${file}:\n${(r.stderr || '').trim()}\n`);
  process.exit(2);
});
