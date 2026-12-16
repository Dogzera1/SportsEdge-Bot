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

  t.test('a poll heartbeat older than its stale limit marks the sport as stopped', () => {
    const old = Date.now() - 3 * 3600e3;
    const darts = computeStatus({ polls: { darts: { lastTs: old } } }).sports.find(s => s.bot === 'darts');
    t.assert(darts.status === 'error' && /^Poll parado/.test(darts.issues[0]), JSON.stringify(darts.issues));
  });

  t.test('a fresh heartbeat overrides the log-only "no cycles" issue', () => {
    const st = computeStatus({ polls: { snooker: { lastTs: Date.now(), matches: 3 } } });
    const sn = st.sports.find(s => s.bot === 'snooker');
    t.assert(!sn.issues.some(i => /Nenhuma atividade|Sem ciclos/.test(i)) && sn.healthFrom === 'heartbeat', JSON.stringify(sn));
  });

  t.test('a WARN line saying "failed" is a warning, not an error', () => {
    ingestExternalLog('[13:00:00] [WARN] [PINNACLE-STORE] sports failed: football: pinnacle HTTP 404 /0.1/matchups/1');
    const fb = computeStatus().sports.find(s => s.bot === 'football');
    t.assert(fb.metrics.errors === 0, JSON.stringify(fb.metrics));
  });

  t.test('bot.js counts as not running when its heartbeat bridge goes quiet', () => {
    t.assert(computeStatus({ botIngestTs: Date.now() - 10 * 60e3 }).subprocess.running === false, 'stale');
    t.assert(computeStatus({ botIngestTs: Date.now() }).subprocess.running === true, 'fresh');
  });

  t.test('a sport the bot has disabled is off, not judged by its missing poll', () => {
    const st = computeStatus({ enabledSports: ['esports', 'cs'], botIngestTs: Date.now() });
    const darts = st.sports.find(s => s.bot === 'darts');
    const lol = st.sports.find(s => s.bot === 'lol');
    t.assert(darts.status === 'off' && lol.status !== 'off', `${darts.status} ${lol.status}`);
  });
};
