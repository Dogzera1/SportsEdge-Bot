'use strict';
/**
 * claude-cli.js — runs the display-only AI readings through the local Claude Code CLI, so they use the
 * user's own Claude plan login instead of a metered API key. No tools, no saved session, cwd in the temp
 * dir so the repo's CLAUDE.md is not loaded. Never feeds stake/EV.
 */
const CLAUDE_CLI_MODEL = 'claude-opus-5-5';
const CLI_TIMEOUT_MS = 180000;

function claudeCliArgs({ schema = null, image = null, effort = 'medium', system = null } = {}) {
  const a = ['-p', '--model', CLAUDE_CLI_MODEL, '--effort', effort, '--tools', '', '--no-session-persistence',
    '--strict-mcp-config', '--setting-sources', 'project'];
  // An image can only travel as a content block, which needs stream-json input (and output, with --verbose).
  if (image) a.push('--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose');
  else a.push('--output-format', 'json');
  if (schema) a.push('--json-schema', JSON.stringify(schema));
  if (system) a.push('--system-prompt', system);
  return a;
}

function cliStdin(prompt, image) {
  if (!image) return prompt;
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [
    { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.b64 } },
    { type: 'text', text: prompt },
  ] } }) + '\n';
}

/** @returns {{text: string, structured: object|null, model: string} | {error: string, detail: string}} */
function readCliResult(stdout) {
  let d = null;
  for (const line of String(stdout).trim().split('\n').reverse()) {
    try { const o = JSON.parse(line); if (o && o.type === 'result') { d = o; break; } } catch (_) { /* not JSON */ }
  }
  if (!d) return { error: 'ai_failed', detail: String(stdout).slice(0, 200) };
  if (d.is_error) {
    const msg = String(d.result || '');
    return { error: /log ?in|authenticat/i.test(msg) ? 'ai_auth' : 'ai_failed', detail: msg.slice(0, 200) };
  }
  return { text: String(d.result || ''), structured: d.structured_output || null,
    model: Object.keys(d.modelUsage || {})[0] || CLAUDE_CLI_MODEL };
}

/** @param {{prompt: string, image?: {mediaType: string, b64: string}, schema?: object, effort?: string, system?: string}} o */
function runClaudeCli(o) {
  const { spawn } = require('child_process');
  const os = require('os');
  return new Promise((resolve) => {
    const child = spawn(process.env.CLAUDE_CLI || 'claude', claudeCliArgs(o), { cwd: os.tmpdir(), windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), CLI_TIMEOUT_MS);
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: 'ai_unavailable', detail: e.message }); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out ? readCliResult(out) : { error: 'ai_failed', detail: err.slice(0, 200) || 'timeout' });
    });
    child.stdin.end(cliStdin(o.prompt, o.image));
  });
}

module.exports = { CLAUDE_CLI_MODEL, claudeCliArgs, cliStdin, readCliResult, runClaudeCli };
