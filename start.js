// ── Railway / Production Launcher ──
// Spawns server.js + bot.js in the same container, sharing the same port.
// Railway sets $PORT automatically; we bridge it to SERVER_PORT so both
// processes agree on which port to use for internal HTTP communication.

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

// Running locally, stdout dies with the terminal and /logs/ingest is an in-memory
// buffer — mirror everything to logs/sportsedge-YYYY-MM-DD.log (local date),
// one file per day, keeping LOG_FILE_KEEP_DAYS days (default 7).
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE_RE = /^sportsedge-(\d{4}-\d{2}-\d{2})\.log$/;
const LOG_KEEP_DAYS = Math.max(1, parseInt(process.env.LOG_FILE_KEEP_DAYS || '7', 10) || 7);
let _logDay = null;
let _logStream = null;
function _localDay() {
  return new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD in local time
}
function _sweepOldLogs(today) {
  const cutoffMs = Date.parse(today) - LOG_KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const f of fs.readdirSync(LOG_DIR)) {
    const m = f.match(LOG_FILE_RE);
    if (m && Date.parse(m[1]) <= cutoffMs) fs.unlinkSync(path.join(LOG_DIR, f));
  }
}
function writeLogFile(line) {
  const day = _localDay();
  if (day !== _logDay) {
    if (_logStream) _logStream.end();
    _logDay = day;
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      _sweepOldLogs(day);
      _logStream = fs.createWriteStream(path.join(LOG_DIR, `sportsedge-${day}.log`), { flags: 'a' });
      _logStream.on('error', (e) => {
        process.stderr.write(`[LAUNCHER] log file disabled until next day: ${e.message}\n`);
        _logStream = null;
      });
    } catch (e) {
      process.stderr.write(`[LAUNCHER] log file unavailable: ${e.message}\n`);
      _logStream = null;
    }
  }
  if (_logStream) _logStream.write(line + '\n');
}
function launcherLog(msg) {
  console.error(msg);
  writeLogFile(msg);
}

// Buffer de linhas pra mandar ao /logs/ingest do server (batched)
const _pendingLines = [];
let _flushTimer = null;
function scheduleIngestFlush() {
  if (_flushTimer) return;
  _flushTimer = setTimeout(flushIngest, 500);
  _flushTimer.unref?.();
}
function flushIngest() {
  _flushTimer = null;
  if (!_pendingLines.length) return;
  const lines = _pendingLines.splice(0, _pendingLines.length);
  const payload = JSON.stringify({ lines });
  const req = http.request({
    host: '127.0.0.1',
    port: process.env.SERVER_PORT || process.env.PORT || 3000,
    path: '/logs/ingest',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    timeout: 4000,
  }, (res) => { res.resume(); });
  req.on('error', () => { /* server pode estar reiniciando; descarta */ });
  req.on('timeout', () => req.destroy());
  req.write(payload); req.end();
}
function pipeLineToServer(raw) {
  const line = String(raw || '').replace(/\r$/, '');
  if (!line.trim()) return;
  _pendingLines.push(line);
  if (_pendingLines.length >= 40) flushIngest();
  else scheduleIngestFlush();
}

const PORT = process.env.PORT || process.env.SERVER_PORT || '3000';
process.env.SERVER_PORT = String(PORT); // keep in sync
// Em dev local, algumas máquinas já tem PORT=3000 setado no ambiente.
// Mantém ambos alinhados para que server.js use a porta correta.
process.env.PORT = String(PORT);

// Alinha com server.js: Railway às vezes cola "=/path" ou tabs no env
const DB_PATH = (process.env.DB_PATH || 'sportsedge.db')
  .trim()
  .replace(/^[\s=]+/, '')
  .trim() || 'sportsedge.db';
process.env.DB_PATH = DB_PATH;

console.log(`[LAUNCHER] PORT=${PORT} | DB=${DB_PATH}`);

const _crashCount = {};
const _spawnTs = {};

// A kill mid-writeFileSync leaves a truncated JSON that /admin/boot-diag can't parse;
// rename is atomic, so readers see either the old file or the complete new one.
function _writeJsonAtomic(out, payload) {
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, out);
}

// 2026-05-14: launcher heartbeat persisted file pra diagnose container restarts.
// Antes _writeChildExit só rodava em child.on('exit'), mas se container morre
// (Railway recycle / Linux OOM kill nível root), launcher também morre sem
// rodar exit handler. Heartbeat 30s persiste {pid, mem_mb, children, ts} em disco.
// Boot subsequente lê e correlaciona pra detectar parent kill.
function _writeLauncherHeartbeat() {
  try {
    const fs = require('fs');
    const path = require('path');
    const dbDir = path.dirname(path.isAbsolute(DB_PATH) ? DB_PATH : path.resolve(DB_PATH));
    const out = path.join(dbDir, 'launcher_heartbeat.json');
    const mem = process.memoryUsage();
    const payload = {
      ts: new Date().toISOString(),
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      rss_mb: Math.round(mem.rss / 1024 / 1024),
      heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024),
      children: Object.fromEntries(
        Object.entries(_spawnTs).map(([name, ts]) => [
          name,
          { spawn_ts: ts, uptime_s: Math.round((Date.now() - ts) / 1000), crash_count: _crashCount[name] || 0 }
        ])
      ),
    };
    _writeJsonAtomic(out, payload);
  } catch (_) {}
}
setInterval(_writeLauncherHeartbeat, 30_000).unref();
// Inicial logo após launcher subir
setTimeout(_writeLauncherHeartbeat, 5_000).unref?.();

// 2026-05-19 audit boot-loop forensics: launcher-level exit recorder. Quando
// container muere (Railway recycle / kernel OOM SIGKILL), child.on('exit') do
// child pode não disparar a tempo de _writeChildExit. Launcher captura próprios
// sinais síncronamente — boot subsequente lê last_launcher_exit pra distinguir:
//   - SIGTERM = Railway redeploy/recycle (clean)
//   - SIGKILL = container OOM (impossível registrar — process já morto)
//   - SIGINT = manual stop
//   - exit(0) = clean shutdown via code
//   - uncaughtException = bug não-tratado em launcher
// 2026-05-19 audit fix: race condition entre signal handlers e process.on('exit').
// start.js:319 tem SIGTERM/SIGINT handlers que chamam process.exit(0) → triggera
// process.on('exit') → segunda chamada overwrite a primeira (signal_SIGTERM).
// Resultado: last_launcher_exit sempre mostrava 'process_exit' mesmo com SIGTERM.
// Flag _exitReasonRecorded preserva o PRIMEIRO write (signal real captured).
let _exitReasonRecorded = false;
function _writeLauncherExit(reason, extra = {}) {
  // process_exit é o catch-all default — skip se signal handler já gravou
  if (_exitReasonRecorded && reason === 'process_exit') return;
  _exitReasonRecorded = true;
  try {
    const fs = require('fs');
    const path = require('path');
    const dbDir = path.dirname(path.isAbsolute(DB_PATH) ? DB_PATH : path.resolve(DB_PATH));
    const out = path.join(dbDir, 'last_launcher_exit.json');
    const mem = process.memoryUsage();
    const payload = {
      reason,
      at: new Date().toISOString(),
      uptime_s: Math.round(process.uptime()),
      rss_mb: Math.round(mem.rss / 1024 / 1024),
      heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024),
      children: Object.fromEntries(
        Object.entries(_spawnTs).map(([name, ts]) => [
          name,
          { uptime_s: Math.round((Date.now() - ts) / 1000), crash_count: _crashCount[name] || 0 }
        ])
      ),
      ...extra,
    };
    _writeJsonAtomic(out, payload);
  } catch (_) {}
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT']) {
  try {
    process.on(sig, () => {
      _writeLauncherExit(`signal_${sig}`);
      // Não chamamos process.exit() — deixa Node propagar default behavior.
      // Children recebem mesmo signal via subprocess inheritance.
    });
  } catch (_) {}
}
process.on('uncaughtException', (err) => {
  _writeLauncherExit('uncaught_exception', { message: String(err?.message || err).slice(0, 500), stack: String(err?.stack || '').slice(0, 1000) });
});
process.on('unhandledRejection', (reason) => {
  _writeLauncherExit('unhandled_rejection', { reason: String(reason).slice(0, 500) });
});
process.on('exit', (code) => {
  _writeLauncherExit('process_exit', { exit_code: code });
});

// 2026-05-01: persiste exit signature do child em disco. Se SIGKILL/OOM (sem
// grace period), o próprio child não tem chance de escrever last_exit_*.json,
// mas o launcher captura via 'exit' event e persiste {code, signal, uptime_ms}.
// Boot subsequente do server lê e correlaciona.
function _writeChildExit(name, code, signal, uptimeMs) {
  try {
    const fs = require('fs');
    const path = require('path');
    const dbDir = path.dirname(path.isAbsolute(DB_PATH) ? DB_PATH : path.resolve(DB_PATH));
    const out = path.join(dbDir, `last_child_exit_${name.replace(/\W+/g,'_')}.json`);
    // 2026-05-19 audit boot-loop forensics: enrich exit record com:
    //   - signal_category: SIGKILL=oom_likely, SIGTERM=scheduler_likely,
    //     SIGSEGV/SIGBUS=native_crash, code=1=uncaught_error, code=0=clean
    //   - launcher_heap/rss at exit time (proxy for container mem pressure)
    //   - uptime_class: rapid (<5min) / short (<30min) / normal (>30min)
    //   - last_heartbeat: latest launcher heartbeat (mem snapshot 30s antes)
    // Bot subsequente lê via /admin/boot-diag → diagnose padrão crashes 47/24h.
    let signalCategory = 'unknown';
    if (signal === 'SIGKILL') signalCategory = 'oom_likely';
    else if (signal === 'SIGTERM') signalCategory = 'scheduler_likely';
    else if (signal === 'SIGSEGV' || signal === 'SIGBUS' || signal === 'SIGABRT') signalCategory = 'native_crash';
    else if (signal == null && code === 0) signalCategory = 'clean_exit';
    else if (signal == null && code === 1) signalCategory = 'uncaught_error';
    else if (signal == null && Number.isFinite(code)) signalCategory = `exit_${code}`;
    let uptimeClass = 'normal';
    if (uptimeMs < 5 * 60 * 1000) uptimeClass = 'rapid';
    else if (uptimeMs < 30 * 60 * 1000) uptimeClass = 'short';
    const mem = process.memoryUsage ? process.memoryUsage() : {};
    const launcherMem = {
      rss_mb: mem.rss ? Math.round(mem.rss / 1048576) : null,
      heap_used_mb: mem.heapUsed ? Math.round(mem.heapUsed / 1048576) : null,
    };
    // Last heartbeat lookup — pode capturar mem do child via launcher heartbeat
    let lastHeartbeat = null;
    try {
      const hbFile = path.join(dbDir, 'launcher_heartbeat.json');
      if (fs.existsSync(hbFile)) {
        const hbRaw = fs.readFileSync(hbFile, 'utf8');
        const hb = JSON.parse(hbRaw);
        const hbMs = hb?.ts ? new Date(hb.ts).getTime() : 0;
        const ageS = hbMs ? Math.round((Date.now() - hbMs) / 1000) : null;
        lastHeartbeat = { ts: hb?.ts, age_s: ageS, rss_mb: hb?.rss_mb, heap_used_mb: hb?.heap_used_mb };
      }
    } catch (_) { /* heartbeat optional */ }
    const payload = {
      name, code, signal,
      signal_category: signalCategory,
      uptime_ms: uptimeMs, uptime_class: uptimeClass,
      launcher_mem: launcherMem,
      last_heartbeat: lastHeartbeat,
      at: new Date().toISOString(),
    };
    _writeJsonAtomic(out, payload);
  } catch (_) {}
}

// 2026-05-15 audit P0: restart loop 50 boots/24h root cause = V8 default
// heap_size_limit ~4GB (unbounded vs Railway 512MB cap). Bot.js grew
// ~46 MB/h até container OOM @ ~3-5h uptime. SIGKILL pre exit handler.
// Last OOM snapshot 07:04Z mostrou bot RSS 383 MB.
// Fix: cap heap explicit per process. V8 GCs aggressive at cap → throws
// "JavaScript heap OOM" gracefully (catchable) BEFORE container OOM SIGKILL.
// Budget Railway 512 MB: launcher 50 + server cap 200 = ~250 RSS +
// bot cap 180 = ~260 RSS = ~510 total (margem apertada mas viável).
// 2026-05-16: SERVER_HEAP_MB 150→200 (server.js OOM SIGABRT 14:49:57 UTC
// estourou cap 150 em JSON parse cumulative — heap 149/151 MB no crash).
// Pode ter causado corrupção SQLite WAL via SIGABRT mid-write.
// 2027-01-02: bot 180→400. Runtime is a local 32 GB machine; overlapping crons peaked over 180 and aborted twice in a
// day (floor stays ~90 MB, no leak). Back on Railway: BOT_HEAP_MB=180.
const BOT_HEAP_MB = parseInt(process.env.BOT_HEAP_MB || '400', 10);
const SERVER_HEAP_MB = parseInt(process.env.SERVER_HEAP_MB || '200', 10);
console.log(`[LAUNCHER] heap caps: bot=${BOT_HEAP_MB}MB server=${SERVER_HEAP_MB}MB`);

// Echoes child lines to the console, the daily log file and (bot only) the
// server's /logs/ingest buffer — server.js already buffers its own log lines.
function pipeChildOutput(child, name, ingest) {
  for (const [src, dest] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    let buf = '';
    src.on('data', d => {
      buf += d.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop() || '';
      for (const ln of parts) {
        dest.write(ln + '\n');
        writeLogFile(`[${name}] ${ln.replace(/\r$/, '')}`);
        if (ingest) pipeLineToServer(ln);
      }
    });
  }
}

function spawnChild(name, file) {
  // Captura stdout/stderr via pipe pra espelhar no Railway console E ingerir no buffer do server.
  // 2026-05-22 audit log memory leak (CRON-MEM +110MB rss per cron consistente, heap só +9-54MB):
  // --expose-gc habilita global.gc() em hot paths pra forçar V8 mark-sweep + retornar non-heap
  // ao OS. Workaround pra fragmentação glibc + V8 LargeObject space retido após Sofa JSON parse.
  // Opt-out via env DISABLE_EXPOSE_GC=true.
  const exposeGc = !/^(1|true|yes)$/i.test(String(process.env.DISABLE_EXPOSE_GC || ''));
  const flags = [`--max-old-space-size=${BOT_HEAP_MB}`];
  if (exposeGc) flags.unshift('--expose-gc');
  flags.push(file);
  // Same node binary as the launcher: PATH `node` may be another major (native better-sqlite3 ABI).
  const child = spawn(process.execPath, flags, {
    stdio: ['inherit', 'pipe', 'pipe'],
    env: process.env
  });
  _spawnTs[name] = Date.now();
  pipeChildOutput(child, name, true);

  child.on('exit', (code, signal) => {
    _crashCount[name] = (_crashCount[name] || 0) + 1;
    const uptimeMs = Date.now() - (_spawnTs[name] || Date.now());
    _writeChildExit(name, code, signal, uptimeMs);
    // Backoff exponencial: 3s, 6s, 12s, 24s, max 60s
    const delay = Math.min(3000 * Math.pow(2, Math.min(_crashCount[name] - 1, 4)), 60000);
    launcherLog(`[LAUNCHER] ${name} exited (code=${code} signal=${signal} uptime=${Math.round(uptimeMs/1000)}s) — restart #${_crashCount[name]} em ${delay/1000}s`);
    setTimeout(() => spawnChild(name, file), delay);
  });

  child.on('error', (err) => {
    launcherLog(`[LAUNCHER] ${name} error: ${err.message}`);
  });

  return child;
}

let botStarted = false;
let botStartTimer = null;

function startBotOnce() {
  if (botStarted) return;
  botStarted = true;
  spawnChild('bot.js', 'bot.js');
}

function spawnServer() {
  // Sempre passa PORT+SERVER_PORT para o child (evita usar valor "antigo")
  const env = { ...process.env, PORT: String(PORT), SERVER_PORT: String(PORT) };
  // 2026-05-22: --expose-gc mirror em server.js (server.js:37915 já chama global.gc() fallback).
  const exposeGc = !/^(1|true|yes)$/i.test(String(process.env.DISABLE_EXPOSE_GC || ''));
  const srvFlags = [`--max-old-space-size=${SERVER_HEAP_MB}`];
  if (exposeGc) srvFlags.unshift('--expose-gc');
  srvFlags.push('server.js');
  const srv = spawn(process.execPath, srvFlags, { stdio: ['inherit', 'pipe', 'pipe'], env });
  pipeChildOutput(srv, 'server.js', false);

  // 2026-05-06: bot spawn delay 3s→10s. Antes, com server crashing+port-retry,
  // bot subia em 3s com env stale (PORT/SERVER_PORT do parent já mutado mid-flight),
  // e logs ingest falhavam silenciosamente. 10s dá tempo do server estabilizar.
  if (botStartTimer) clearTimeout(botStartTimer);
  botStartTimer = setTimeout(() => startBotOnce(), 10000);

  srv.on('exit', (code, signal) => {
    launcherLog(`[LAUNCHER] server.js exited (code=${code} signal=${signal}) — restarting in 3s`);
    setTimeout(() => spawnServer(), 3000);
  });

  srv.on('error', (err) => {
    launcherLog(`[LAUNCHER] server.js error: ${err.message}`);
  });

  return srv;
}

// The children load .env with override, so .env wins over the shell here too; the launcher itself never loads it.
const _dotenvFile = path.join(__dirname, '.env');
const _dotenvVals = fs.existsSync(_dotenvFile) ? require('dotenv').parse(fs.readFileSync(_dotenvFile)) : {};
const _envOf = (k) => _dotenvVals[k] ?? process.env[k];
// The auge bettor drives a real-money browser session: only with the kill switch on and auge as the book
// (lib/auto-bet queues for auge when AUTO_BET_BOOK is unset). Delayed so Chromium does not boot with server.js.
const _autoBetOn = /^(1|true|yes)$/i.test(String(_envOf('AUTO_BET_ENABLED') || ''));

function refuseStart(reason) {
  launcherLog(`[LAUNCHER] not starting: ${reason}`);
  _exitReasonRecorded = true; // last_launcher_exit.json belongs to the launcher that is running
  setTimeout(() => process.exit(1), 300); // lets the log line reach the file
}

async function main() {
  const { acquireInstanceLock, waitForFreePort } = require('./lib/single-instance');
  if (!(await acquireInstanceLock(path.resolve(__dirname, DB_PATH)))) {
    refuseStart(`another launcher already runs ${DB_PATH}`);
    return;
  }
  if (!(await waitForFreePort(Number(PORT), _envOf('BIND_HOST') || '0.0.0.0'))) {
    refuseStart(`port ${PORT} is in use`);
    return;
  }
  spawnServer(); // the bot follows 10s later
  if (_autoBetOn && (_envOf('AUTO_BET_BOOK') || 'auge') === 'auge') {
    setTimeout(() => spawnChild('auge-bettor', 'scripts/auge-bettor.js'), 15000);
  }
}
main();

// Keep the launcher process alive and propagate signals
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT',  () => process.exit(0));
