'use strict';
module.exports = function (t) {
  const { claudeCliArgs, cliStdin, readCliResult } = require('../lib/claude-cli');
  const at = (a, flag) => a[a.indexOf(flag) + 1];

  t.test('claude-cli args: print mode, Opus 5.5, no tools, no saved session, JSON result', () => {
    const a = claudeCliArgs({});
    t.assert(a.includes('-p') && at(a, '--model') === 'claude-opus-5-5' && at(a, '--tools') === ''
      && at(a, '--output-format') === 'json' && a.includes('--no-session-persistence')
      && !a.includes('--json-schema') && !a.includes('--input-format'), a.join(' '));
  });

  t.test('claude-cli args: schema adds --json-schema; effort and system prompt pass through', () => {
    const a = claudeCliArgs({ schema: { type: 'object' }, effort: 'low', system: 'S' });
    t.assert(at(a, '--json-schema') === '{"type":"object"}' && at(a, '--effort') === 'low'
      && at(a, '--system-prompt') === 'S', a.join(' '));
  });

  t.test('claude-cli image: stream-json in and out, stdin carries the image block before the text', () => {
    const img = { mediaType: 'image/png', b64: 'AAAA' };
    const a = claudeCliArgs({ image: img });
    t.assert(at(a, '--input-format') === 'stream-json' && at(a, '--output-format') === 'stream-json'
      && a.includes('--verbose'), a.join(' '));
    const msg = JSON.parse(cliStdin('read it', img).trim());
    const c = msg.message.content;
    t.assert(msg.type === 'user' && c[0].type === 'image' && c[0].source.data === 'AAAA'
      && c[0].source.media_type === 'image/png' && c[1].text === 'read it', JSON.stringify(msg));
    t.assert(cliStdin('plain', null) === 'plain', 'text prompt goes as-is');
  });

  t.test('claude-cli result: json and stream-json both give text, structured and model', () => {
    const res = { type: 'result', is_error: false, result: '{"a":1}', structured_output: { a: 1 },
      modelUsage: { 'claude-opus-5-5': {} } };
    const one = readCliResult(JSON.stringify(res));
    t.assert(one.text === '{"a":1}' && one.structured.a === 1 && one.model === 'claude-opus-5-5', JSON.stringify(one));
    const stream = readCliResult(JSON.stringify({ type: 'system' }) + '\n' + JSON.stringify(res) + '\n');
    t.assert(stream.text === '{"a":1}', JSON.stringify(stream));
  });

  t.test('claude-cli result: not logged in → ai_auth; other error or garbage → ai_failed', () => {
    t.assert(readCliResult(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }))
      .error === 'ai_auth', 'auth');
    t.assert(readCliResult(JSON.stringify({ type: 'result', is_error: true, result: 'overloaded' })).error === 'ai_failed',
      'other');
    t.assert(readCliResult('not json').error === 'ai_failed', 'garbage');
  });
};
