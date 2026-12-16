'use strict';
// lib/dashboard.backfillLogBuffer: refills the /logs buffer from the launcher log files after a restart.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { backfillLogBuffer } = require('../lib/dashboard');
const { getLogBuffer } = require('../lib/utils');

module.exports = function (t) {
  t.test('replays launcher lines with their own time; skips lines without a timestamp', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logs-bf-'));
    const today = new Date().toLocaleDateString('sv-SE');
    fs.writeFileSync(path.join(dir, `sportsedge-${today}.log`), [
      '[server.js] [12:00:01] [INFO] [CS] backfill-test-a',
      '    at someStackFrame (file.js:1:1)',
      '[bot.js] [12:00:02] [WARN] [VAL] backfill-test-b',
      '',
    ].join('\n'));
    const n = backfillLogBuffer(dir);
    const tail = getLogBuffer().slice(-2);
    fs.rmSync(dir, { recursive: true, force: true });
    t.assert(n === 2, `replayed ${n}`);
    t.assert(tail[0].text === '[12:00:01] [INFO] [CS] backfill-test-a' && tail[1].level === 'warn', JSON.stringify(tail));
    const iso = new Date(tail[0].t).toISOString();
    t.assert(iso.endsWith('T12:00:01.000Z'), iso);
  });
};
