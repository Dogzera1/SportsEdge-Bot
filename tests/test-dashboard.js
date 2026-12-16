'use strict';
// lib/dashboard: /logs buffer backfill, line classification and per-sport status.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { backfillLogBuffer, classify, computeStatus } = require('../lib/dashboard');
const { getLogBuffer, ingestExternalLog } = require('../lib/utils');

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

  t.test('basket lines are their own sport, not system', () => {
    t.assert(classify('[12:38:42] [INFO] [AUTO-BASKET] Sem edge: Pelicans vs Knicks').bot === 'basket', 'AUTO-BASKET');
  });

  t.test('MMA cycles are counted from the real [AUTO-MMA] Iniciando line', () => {
    ingestExternalLog('[12:37:43] [INFO] [AUTO-MMA] Iniciando verificação de lutas MMA...');
    const mma = computeStatus().sports.find(s => s.bot === 'mma');
    t.assert(mma.metrics.cycles >= 1, JSON.stringify(mma.metrics));
  });
};
