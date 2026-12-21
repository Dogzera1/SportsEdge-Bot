const https = require('https');
const http = require('http');
const crypto = require('crypto');

// Ring buffer de logs — alimenta o dashboard embutido (/logs)
// 2026-05-06: ring buffer real (modular index) em vez de Array.shift O(n).
// Em hot path (>1000 logs/min), shift recompacta o array a cada call.
// Strategy: pre-alocar array tamanho fixo, _logHead aponta pra próxima posição.
const LOG_BUFFER_MAX = parseInt(process.env.LOG_BUFFER_MAX || '5000', 10);
const _logBuffer = new Array(LOG_BUFFER_MAX);
let _logHead = 0;
let _logSize = 0;
const _logClients = new Set();
// 2026-05-15 audit P0: cap pra evitar OOM via SSE flood. Sem cap, atacante
// abre N=10k EventSource conns + cada log line itera Set → 10M writes/min →
// Railway 512MB cap dispara SIGKILL (vide memory project_oom_crash_loop_2026_05_07).
// LOG_CLIENT_MAX configurável; default 20 cobre dev local + 1-2 monitores prod.
const LOG_CLIENT_MAX = Math.max(1, Math.min(500, parseInt(process.env.LOG_CLIENT_MAX || '20', 10) || 20));

function _pushLogEntry(entry) {
  _logBuffer[_logHead] = entry;
  _logHead = (_logHead + 1) % LOG_BUFFER_MAX;
  if (_logSize < LOG_BUFFER_MAX) _logSize++;
  // Skip JSON.stringify quando não há SSE clients (perf path).
  if (_logClients.size === 0) return;
  const line = `data: ${JSON.stringify(entry)}\n\n`;
  for (const res of _logClients) {
    try { res.write(line); } catch (_) {}
  }
}

function getLogBuffer() {
  // Retorna ordered chronologically (mais antigo → mais novo).
  if (_logSize < LOG_BUFFER_MAX) return _logBuffer.slice(0, _logSize);
  // Buffer cheio: rotaciona [tail..end] + [0..head]
  const tail = _logHead;
  return _logBuffer.slice(tail).concat(_logBuffer.slice(0, tail));
}
function addLogClient(res) {
  // Evict oldest se já no cap (Set iteration = insertion order).
  while (_logClients.size >= LOG_CLIENT_MAX) {
    const oldest = _logClients.values().next().value;
    if (!oldest) break;
    try { oldest.end(); } catch (_) {}
    _logClients.delete(oldest);
  }
  _logClients.add(res);
}
function removeLogClient(res) { _logClients.delete(res); }

// ── Poll Heartbeats ──
// Tracking direto de "última execução" de cada poll loop. Substitui grep no log buffer
// (frágil: buffer evicta entries antigas em sistema busy → falso positivo poll_silent).
const _pollHeartbeats = new Map(); // name → { lastTs, count, hadLive }
function markPollHeartbeat(name, meta = {}) {
  const prev = _pollHeartbeats.get(name) || { count: 0 };
  _pollHeartbeats.set(name, {
    lastTs: Date.now(),
    count: prev.count + 1,
    hadLive: meta.hadLive ?? prev.hadLive ?? false,
    matches: meta.matches ?? prev.matches ?? null,
    // 2026-05-29 audit: lastError torna falha de poll visível em /admin/health.
    // Set quando meta.lastError; limpa quando meta.matches presente (fetch ok = sucesso);
    // senão mantém prev (chamada bare early não falseia recovery). Mirror markCronHeartbeat.
    lastError: meta.lastError !== undefined
      ? meta.lastError
      : (meta.matches !== undefined ? null : (prev.lastError ?? null)),
  });
}
function getPollHeartbeats() {
  const out = {};
  for (const [name, hb] of _pollHeartbeats.entries()) out[name] = { ...hb };
  return out;
}

// ── Source-silent throttled log ──
// Visibilidade quando fonte (Riot/Steam-RT/HLTV/Pinnacle/PandaScore) retorna
// vazio ou falha silenciosamente. Throttle 5min default per (sport, source)
// pra evitar spam em tier3 sem cobertura (CS HLTV no_match dispara ~10×/min).
// Usa log(level, tag, msg) com tag esperado (e.g. 'CS-HLTV', 'VAL-PINNACLE').
const _sourceSilentLastTs = new Map(); // `${sport}|${source}` → lastTs
function logSourceSilent(sport, source, msg, opts = {}) {
  const throttleMs = Number.isFinite(opts.throttleMs) ? opts.throttleMs : 5 * 60 * 1000;
  const level = opts.level || 'WARN';
  const tag = opts.tag || `${String(sport).toUpperCase()}-${String(source).toUpperCase()}`;
  const key = `${sport}|${source}`;
  const now = Date.now();
  const prev = _sourceSilentLastTs.get(key) || 0;
  if (now - prev < throttleMs) return false;
  _sourceSilentLastTs.set(key, now);
  log(level, tag, msg);
  return true;
}

// Cron heartbeats — análogo a poll, mas pra loops in-process (autonomy digest,
// leaks digest, db backup, mt restore, etc). Cada cron chama markCronHeartbeat
// no início + fim. /admin/cron-status agrega visualização.
const _cronHeartbeats = new Map();
function markCronHeartbeat(name, meta = {}) {
  const prev = _cronHeartbeats.get(name) || { count: 0 };
  _cronHeartbeats.set(name, {
    lastTs: Date.now(),
    count: (prev.count || 0) + 1,
    lastResult: meta.result !== undefined ? meta.result : (prev.lastResult ?? null),
    // lastError: SÓ erro real (exception). lastNote: contexto OK (ex: '104MB RSS', '5 leaks').
    // Antes ambos cabiam em lastError, gerando false positive em error_count.
    // 2026-05-23: reset em result='ok' — sem isso lastError fica sticky e mascara saúde
    // real (dd_warn era exemplo: 729 runs ok mas lastError persistia de erro antigo).
    lastError: meta.error !== undefined
      ? meta.error
      : (meta.result === 'ok' ? null : (prev.lastError ?? null)),
    lastNote: meta.note !== undefined ? meta.note : (prev.lastNote ?? null),
    lastDurationMs: meta.durationMs !== undefined ? meta.durationMs : (prev.lastDurationMs ?? null),
  });
}
function getCronHeartbeats() {
  const out = {};
  for (const [name, hb] of _cronHeartbeats.entries()) out[name] = { ...hb };
  return out;
}

// Persistência de heartbeats — sobrevive restart (Railway re-deploy).
// Pós-restart, /admin/cron-status mostraria tudo "stale" pelos primeiros
// minutos até o próximo ciclo. dump/load corrige o gap.
function dumpCronHeartbeats(filePath) {
  try {
    const fs = require('fs');
    const dump = {};
    for (const [name, hb] of _cronHeartbeats.entries()) dump[name] = hb;
    // Atomic write: tmp + rename. Evita arquivo corrompido se process
    // morre mid-write (load skiparia depois com JSON.parse throw).
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), heartbeats: dump }));
    fs.renameSync(tmp, filePath);
    return true;
  } catch (_) { return false; }
}
function loadCronHeartbeats(filePath, opts = {}) {
  try {
    const fs = require('fs');
    if (!fs.existsSync(filePath)) return 0;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.heartbeats) return 0;
    const maxAgeMs = opts.maxAgeMs || (24 * 3600 * 1000);
    const cutoff = Date.now() - maxAgeMs;
    let n = 0;
    for (const [name, hb] of Object.entries(raw.heartbeats)) {
      if (!hb || typeof hb !== 'object') continue;
      // Skip se heartbeat antigo demais (dump pode estar abandonado).
      if (Number(hb.lastTs || 0) < cutoff) continue;
      _cronHeartbeats.set(name, { ...hb });
      n++;
    }
    return n;
  } catch (_) { return 0; }
}

// Ingere linha externa (do bot.js, via launcher) no buffer do processo atual.
// Parseia formato "[HH:MM:SS] [LEVEL] [TAG] message" e cai em fallback caso não bata.
// atMs: the line's own time when replayed from the log file (dashboard.backfillLogBuffer).
function ingestExternalLog(raw, atMs) {
  const text = String(raw || '').replace(/\r$/, '').trim();
  if (!text) return;
  const m = text.match(/^\[\d{2}:\d{2}:\d{2}\]\s*\[([A-Z]+)\]\s*\[([^\]]+)\]\s*(.*)$/);
  _pushLogEntry({
    t: Number.isFinite(atMs) ? atMs : Date.now(),
    text,
    level: m ? m[1].toLowerCase() : 'info',
    tag: m ? m[2] : null,
  });
}

// 2026-05-06: LOG_LEVEL filter — antes DEBUG sempre ia ao stdout, em hot path
// (DEBUG ~700/min) inundava log Railway. Default INFO; opt-in DEBUG via env.
const _LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const _LOG_MIN = _LOG_LEVELS[String(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? 1;

function log(level, tag, msg, data) {
  const lvlNum = _LOG_LEVELS[String(level).toLowerCase()] ?? 1;
  if (lvlNum < _LOG_MIN) return; // filtro level
  const ts = new Date().toISOString().slice(11, 19);
  const line = `[${ts}] [${level}] [${tag}] ${msg}`;
  const extra = data !== undefined ? (typeof data === 'object' ? JSON.stringify(data) : String(data)) : '';
  // EPIPE-safe: stdout pipe pode fechar mid-write em Railway redeploy.
  // last_exit_server.json registrou crash 2026-05-05 por uncaughtException EPIPE.
  try { console.log(line, extra); } catch (_) {}
  _pushLogEntry({
    t: Date.now(),
    text: extra ? `${line} ${extra}` : line,
    level: String(level || 'info').toLowerCase(),
    tag: String(tag || ''),
  });
}

function _envInt(name, def) {
  const v = process.env[name];
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function _sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function _isRetryableError(err) {
  const code = err && (err.code || err.errno);
  if (code && ['ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(String(code))) return true;
  const msg = String(err && err.message || '');
  return /timeout|timed out|socket hang up/i.test(msg);
}

function _isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

async function fetchWithRetry(tag, fn, opts = {}) {
  const maxAttempts = opts.maxAttempts ?? _envInt('AI_RETRY_ATTEMPTS', 4);
  const baseDelayMs = opts.baseDelayMs ?? _envInt('AI_RETRY_BASE_DELAY_MS', 500);
  const maxDelayMs = opts.maxDelayMs ?? _envInt('AI_RETRY_MAX_DELAY_MS', 8000);
  const jitter = opts.jitter ?? (process.env.AI_RETRY_JITTER || 'full');

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await fn();
      const st = r && r.status;
      if (!Number.isFinite(st) || !_isRetryableStatus(st) || attempt === maxAttempts) return r;

      const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      const minWait = opts.minDelayMs ?? Math.max(500, Math.floor(baseDelayMs * 0.5));
      const wait = Math.max(minWait, jitter === 'none'
        ? exp
        : jitter === 'equal'
          ? (exp / 2) + Math.floor(Math.random() * (exp / 2))
          : Math.floor(Math.random() * exp)); // full jitter with floor
      log('WARN', tag || 'RETRY', `retry status=${st} attempt=${attempt}/${maxAttempts} wait=${wait}ms`);
      await _sleep(wait);
      continue;
    } catch (e) {
      lastErr = e;
      const retryable = _isRetryableError(e);
      if (!retryable || attempt === maxAttempts) throw e;

      const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      const minWait = opts.minDelayMs ?? Math.max(500, Math.floor(baseDelayMs * 0.5));
      const wait = Math.max(minWait, jitter === 'none'
        ? exp
        : jitter === 'equal'
          ? (exp / 2) + Math.floor(Math.random() * (exp / 2))
          : Math.floor(Math.random() * exp));
      log('WARN', tag || 'RETRY', `retry error=${e.code || e.message} attempt=${attempt}/${maxAttempts} wait=${wait}ms`);
      await _sleep(wait);
    }
  }
  if (lastErr) throw lastErr;
}

const _circuitBreakers = new Map();

function _cbDefaultsForProvider(provider) {
  const up = String(provider || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return {
    failureThreshold: _envInt(`AI_CB_${up}_FAILURE_THRESHOLD`, _envInt('AI_CB_FAILURE_THRESHOLD', 5)),
    openMs: _envInt(`AI_CB_${up}_OPEN_MS`, _envInt('AI_CB_OPEN_MS', 2 * 60 * 1000)),
    halfOpenMaxConcurrent: _envInt(`AI_CB_${up}_HALFOPEN_MAX_CONCURRENT`, _envInt('AI_CB_HALFOPEN_MAX_CONCURRENT', 1)),
  };
}

function _getCircuitBreaker(provider) {
  const key = String(provider || 'default');
  if (_circuitBreakers.has(key)) return _circuitBreakers.get(key);

  const cfg = _cbDefaultsForProvider(key);
  const br = {
    provider: key,
    state: 'CLOSED', // CLOSED | OPEN | HALF_OPEN
    failures: 0,
    openUntil: 0,
    halfOpenInFlight: 0,
    cfg
  };
  _circuitBreakers.set(key, br);
  return br;
}

function _cbLogState(br, nextState, why) {
  if (br.state === nextState) return;
  log('WARN', 'AI_CB', `${br.provider} ${br.state} -> ${nextState}${why ? ` (${why})` : ''}`);
}

function _cbAllow(br) {
  const now = Date.now();
  if (br.state === 'OPEN') {
    if (now < br.openUntil) return { ok: false, state: br.state, retryAfterMs: br.openUntil - now };
    _cbLogState(br, 'HALF_OPEN', 'cooldown');
    br.state = 'HALF_OPEN';
    br.halfOpenInFlight = 0;
  }
  if (br.state === 'HALF_OPEN') {
    if (br.halfOpenInFlight >= br.cfg.halfOpenMaxConcurrent) return { ok: false, state: br.state };
    br.halfOpenInFlight++;
    return { ok: true, state: br.state };
  }
  return { ok: true, state: br.state };
}

function _cbSuccess(br) {
  if (br.state === 'HALF_OPEN') br.halfOpenInFlight = Math.max(0, br.halfOpenInFlight - 1);
  br.failures = 0;
  br.openUntil = 0;
  _cbLogState(br, 'CLOSED', 'success');
  br.state = 'CLOSED';
}

function _cbFailure(br, why) {
  if (br.state === 'HALF_OPEN') br.halfOpenInFlight = Math.max(0, br.halfOpenInFlight - 1);
  br.failures++;
  if (br.failures >= br.cfg.failureThreshold) {
    br.openUntil = Date.now() + br.cfg.openMs;
    _cbLogState(br, 'OPEN', why || `failures=${br.failures}`);
    br.state = 'OPEN';
  }
}

function calcKelly(evStr, oddsStr) {
  return calcKellyFraction(evStr, oddsStr, 0.25);
}

// Versão com fração configurável: 0.25 = ¼ Kelly, ~0.167 = ⅙ Kelly, 0.10 = 1/10 Kelly
// opts.sport (opcional): habilita EV→ROI calibration per-sport (lib/ev-calibration).
function calcKellyFraction(evStr, oddsStr, fraction, opts) {
  const ev = parseFloat(String(evStr).replace('%', '').replace('+', '')) / 100;
  const odds = parseFloat(String(oddsStr).replace(',', '.'));
  // 2026-05-18 (FIN-4 audit fix): returning '0.5u' em invalid input violava
  // CLAUDE.md "Erro em fluxo de aposta = NÃO APOSTA + LOG". Fallback positivo
  // 0.5u é fail-positive (stake real em input lixo). Agora '0u' fail-safe —
  // callers já trataram '0u' como Kelly negativo (skip emit).
  if (!ev || ev <= 0 || !odds || odds <= 1) return '0u';
  const frac = fraction != null ? fraction : 0.25;
  // Kelly completo: f* = (p*odds - 1) / (odds - 1) = (b*p - q) / b
  // p derivado do EV (aproximação quando p do modelo não está disponível)
  const p = (ev + 1) / odds;
  return _applyKelly(p, odds, frac, opts);
}

// Versão que recebe p diretamente do modelo ML (evita circularidade EV→p→Kelly)
// Usar quando mlResult.modelP1/modelP2 estiver disponível
function calcKellyWithP(pDirect, oddsStr, fraction, opts) {
  const p = parseFloat(pDirect);
  const odds = parseFloat(String(oddsStr).replace(',', '.'));
  // 2026-05-18 (FIN-4 audit fix): same fail-safe '0u' em input inválido.
  if (!p || p <= 0 || p >= 1 || !odds || odds <= 1) return '0u';
  const frac = fraction != null ? fraction : 0.25;
  return _applyKelly(p, odds, frac, opts);
}

// Fator de calibração global do Kelly — ajuste fino baseado em ROI histórico.
// KELLY_GLOBAL_MULT=0.625 reduz todas as stakes em 37.5% (conservador após drawdown).
// KELLY_GLOBAL_MULT=1.2 aumenta em 20% (agressivo após ROI positivo confirmado).
// Retrocompat: LOL_KELLY_CAL continua funcionando (alias).
const _kellyCal = Math.max(0.3, Math.min(2.0,
  parseFloat(process.env.KELLY_GLOBAL_MULT ?? process.env.LOL_KELLY_CAL ?? '1.0') || 1.0));

// Tips gravam sport='cs' e TT como 'tabletennis', mas mapas de config usam 'cs2'/'tt'.
// Normaliza pra chave canônica antes de olhar defaults per-sport (tetos de EV, pModel, correlação).
const _SPORT_CANON = { cs: 'cs2', tt: 'tabletennis', table_tennis: 'tabletennis' };
function canonicalSportKey(sport) {
  const s = String(sport || '').toLowerCase().trim();
  return _SPORT_CANON[s] || s;
}

// The other direction: tables keyed by the bet (tips, market_tips_shadow, bankroll, MT disables)
// store CS as 'cs' and Dota as 'dota2', while scanners and results use 'cs2' / legacy 'dota'.
const _TIPS_SPORT = { cs2: 'cs', dota: 'dota2' };
function tipsSportKey(sport) {
  const s = String(sport || '').toLowerCase().trim();
  return _TIPS_SPORT[s] || s;
}

// Legacy env prefix for sports whose env names predate the game key: DOTA2_* also read as
// DOTA_*, CS2_* as CS_*. Takes the upper-case sport; null when there is no alias.
function sportEnvAlias(upperSport) {
  return { DOTA2: 'DOTA', CS2: 'CS' }[upperSport] || null;
}

// Teto absoluto de stake (u) por tip, compartilhado por bot.js applyGlobalRisk e o
// backstop do server /record-tip. Default 4u = teto ML ALTA (¼ Kelly).
function getMaxStakeUnits() {
  const v = parseFloat(process.env.MAX_STAKE_UNITS || '4');
  return Number.isFinite(v) && v > 0 ? v : 4;
}

// Menor stake apostável (u). Stake final abaixo disso NÃO sobe pro piso (isso anulava
// drawdown/trust/tier): a tip REAL vira shadow com reason stake_below_min (server.js
// /record-tip + bot.js recordMarketTipAsRegular).
const MIN_STAKE_UNITS = 0.5;
function isBelowMinStake(units) {
  return Number.isFinite(units) && units > 0 && units < MIN_STAKE_UNITS - 1e-9;
}
// Abaixo do mínimo arredonda PRA BAIXO em 0.1u (mín 0.1u): o toFixed(1) dos callers
// nunca a leva de volta a 0.5u, e o valor segue >0 pro server não tratar como stake inválida.
function snapBelowMinStake(units) {
  return Math.max(0.1, Math.floor(units * 10 + 1e-9) / 10);
}

// Tennis feeds append the round to the event ("ATP Madrid - R3"); per-league stats keyed on the raw name
// split one tournament into one bucket per round. Only round tokens are stripped ("England - Premier League"
// and "- Qualification R1" stay as they are).
const _ROUND_SUFFIX_RE = /\s+-\s+(r\d+|round of \d+|round robin|qf|sf|f|final|quarter-?finals?|semi-?finals?|(1st|2nd|3rd|4th) round)$/i;
function leagueBaseName(name) {
  return String(name || '').trim().replace(_ROUND_SUFFIX_RE, '');
}

// Product cap on the composed Kelly fraction. KELLY_PRODUCT_CAP_FRAC can only tighten it:
// above 0.15 (or invalid) the env is ignored, so an env typo cannot raise stakes.
const KELLY_PRODUCT_CAP_MAX = 0.15;
function kellyProductCap() {
  const v = parseFloat(process.env.KELLY_PRODUCT_CAP_FRAC);
  return Number.isFinite(v) && v > 0 && v <= KELLY_PRODUCT_CAP_MAX ? v : KELLY_PRODUCT_CAP_MAX;
}

function _applyKelly(p, odds, frac, opts) {
  // 2026-05-15 audit P0 product cap: previne kellyFrac product (CLV × trust ×
  // autotune × tier × steam × stage) exceder limite catastrophic. CLAUDE.md
  // SAGRADO base = MAX_KELLY_FRAC=0.10; cap product em 1.5× (=0.15 default)
  // preserva boost intencional mas tampa downside. Env KELLY_PRODUCT_CAP_FRAC
  // pra calibrar empiricamente após observation. Telemetria via metric counter
  // 'kelly_product_capped' + log INFO quando dispara.
  const _KELLY_PRODUCT_CAP = kellyProductCap();
  let _effFrac = frac;
  if (Number.isFinite(frac) && Number.isFinite(_KELLY_PRODUCT_CAP) && _KELLY_PRODUCT_CAP > 0 && frac > _KELLY_PRODUCT_CAP) {
    _effFrac = _KELLY_PRODUCT_CAP;
    try {
      log('INFO', 'KELLY-CAP', `${(opts && opts.sport) || '?'} ${(opts && opts.confKey) || '?'}: kellyFrac=${frac.toFixed(3)} > cap=${_KELLY_PRODUCT_CAP} → capped`);
    } catch (_) {}
    try { require('./metrics').incr('kelly_product_capped', { sport: (opts && opts.sport) || 'unknown' }); } catch (_) {}
  }
  const kellyFull = (p * (odds - 1) - (1 - p)) / (odds - 1);
  // Kelly negativo ou zero = sem value → não apostar
  if (kellyFull <= 0) return '0u';
  // 2026-05-01: EV→ROI calibration data-driven (lib/ev-calibration).
  // Pega mult per-(sport,bucket) baseado em ROI realizado de tips settled.
  // Quando bucket tem n suficiente, sobrescreve throttle hardcoded — ex: CS
  // 8-12% rodou +29.9% ROI, calibration retorna 1.0 (preserva edge), enquanto
  // throttle global cortaria 0.6. Fallback: throttle quando calibration null.
  const evPct = (p * odds - 1) * 100;
  let evMult = 1;
  let calibHit = false;
  try {
    const evCalib = require('./ev-calibration');
    // 2026-05-06: passa market pra cascade (sport+market → sport → global).
    // Most callers em utils.js são ML; quando market_type setado em opts, prefere
    // calibração mais fina (ex: LoL ML vs LoL HANDICAP_GAMES têm bucket profiles distintos).
    // 2026-05-14: layer 4 tier-aware. opts.league passa pra layer mais granular
    // (sport, market, tier, bucket). Quando ausente, cascade fallback existing.
    const m = evCalib.getEvCalibrationMult(opts && opts.sport, evPct, opts && opts.market, opts && opts.league);
    // 2026-05-21: ceiling raised 1.0 → 2.0 pra acomodar boost mode opt-in
    // (EV_CALIB_BOOST=true permite mult>1 quando ROI+ICstrong). Kelly product
    // cap em _applyKelly (lib/utils.js MAX_KELLY_FRAC=0.15) limita stake
    // absoluto regardless do mult — boost amplia gradualmente, não escapa cap.
    if (Number.isFinite(m) && m > 0 && m <= 2) {
      evMult = m;
      calibHit = true;
    }
  } catch (_) {}
  if (!calibHit && !/^(0|false|no)$/i.test(String(process.env.HIGH_EV_THROTTLE ?? ''))) {
    // 2026-05-21: per-sport disable. Audit recomenda OFF em basket/mma/tt onde
    // calib não pronta (sample baixo) — throttle blanket 0.6 corta edge mesmo
    // em buckets bem calibrados.
    const sportKey = String(opts && opts.sport || '').toLowerCase();
    const disabledSports = String(process.env.HIGH_EV_THROTTLE_DISABLED_SPORTS || '')
      .toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    if (!disabledSports.includes(sportKey)) {
      const trigger = parseFloat(process.env.HIGH_EV_THROTTLE_THRESHOLD ?? '8');
      const mult = parseFloat(process.env.HIGH_EV_THROTTLE_MULT ?? '0.6');
      if (Number.isFinite(evPct) && evPct > trigger
          && Number.isFinite(mult) && mult > 0 && mult <= 1) {
        evMult = mult;
      }
    }
  }
  // 2026-05-24 (audit P0-2 financial): _effFrac × evMult clamp ao KELLY_PRODUCT_CAP.
  // Antes evMult até 2.0 (boost mode) aplicado APÓS cap → effective frac até 0.30
  // (2× SAGRADO 0.15). Comment L391 já declarava "boost não escapa cap" — código
  // agora enforça. Telemetria separada via metric 'kelly_evmult_capped'.
  // 2026-05-28 (audit P1 financial): _kellyCal (KELLY_GLOBAL_MULT, até 2.0) era
  // aplicado APÓS o product cap → único multiplier escapando SAGRADO. Agora
  // entra no clamp final junto com evMult, garantindo invariante stake ≤ cap.
  const _finalFrac = Math.min(_KELLY_PRODUCT_CAP, _effFrac * evMult * _kellyCal);
  const _rawProduct = _effFrac * evMult * _kellyCal;
  if (_rawProduct > _KELLY_PRODUCT_CAP) {
    try { log('INFO', 'KELLY-EVMULT-CAP', `${(opts && opts.sport) || '?'} ${(opts && opts.confKey) || '?'}: effFrac=${_effFrac.toFixed(3)} × evMult=${evMult.toFixed(2)} × kellyCal=${_kellyCal.toFixed(2)} = ${_rawProduct.toFixed(3)} > cap=${_KELLY_PRODUCT_CAP} → capped`); } catch (_) {}
    try { require('./metrics').incr('kelly_evmult_capped', { sport: (opts && opts.sport) || 'unknown' }); } catch (_) {}
  }
  const kellyStake = kellyFull * _finalFrac;
  // Max 4u (ALTA ¼ Kelly), 3u (MÉDIA ⅙ Kelly), 1.5u (BAIXA 1/10 Kelly).
  // 2026-05-06 FIX: cap deve respeitar a CONF ORIGINAL (não frac final inflada
  // por stage boost). Caller passa opts.confKey ('ALTA'/'MEDIA'/'BAIXA') pra
  // garantir que stage boost não promova MÉDIA → cap de ALTA. Antes, stage boost
  // ×1.5 em LCK final fazia frac=0.167×1.5=0.25, ativando maxStake=4 mesmo
  // com label conf=MÉDIA, gerando inconsistência label/stake observada em prod
  // (avg LoL MÉDIA = 2.27u quando esperado ~1u; tips até 3.5u).
  let maxStake;
  // Normaliza acentos (MÉDIA → MEDIA, ALTA OK, etc).
  const confKey = String(opts && opts.confKey || '').toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (confKey === 'ALTA') maxStake = 4;
  else if (confKey === 'MEDIA') maxStake = 3;
  else if (confKey === 'BAIXA') maxStake = 1.5;
  else {
    // Back-compat: caller não passou confKey — usa frac (comportamento antigo,
    // mas agora frac base do CALLER, não pós-stage-boost se caller respeitar).
    // 2026-05-15: usa _effFrac (capped) pra que mult composto não escolha
    // maxStake=4 quando frac product foi acima do cap.
    maxStake = _effFrac >= 0.25 ? 4 : _effFrac >= 0.15 ? 3 : 1.5;
  }
  const units = Math.min(maxStake, kellyStake * 100);
  const stake = isBelowMinStake(units) ? snapBelowMinStake(units) : Math.round(units * 2) / 2;
  return `${stake}u`;
}

// 2026-05-14: throttle global per-host. Antes cada lib (5× sofascore-*)
// mantinha seu próprio _lastReqMs — paralelos burst-violavam 200ms gap
// 4× (tennis+darts+mma+football+tt rodando concorrentes contra mesmo proxy
// ngrok). Sofascore 403 burst documentado consistente.
// Uso: await throttleHost('sofascore', 200) antes de cachedHttpGet.
const _hostThrottle = new Map(); // host → lastReqMs
async function throttleHost(host, minGapMs) {
  if (!host || !(minGapMs > 0)) return;
  const _now = Date.now();
  const last = _hostThrottle.get(host) || 0;
  const wait = minGapMs - (_now - last);
  if (wait > 0 && last > 0) {
    await new Promise(r => setTimeout(r, wait));
  }
  _hostThrottle.set(host, Date.now());
}

function norm(s) {
  return String(s).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // remove acentos (á→a, é→e, etc.)
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Raw HTTP GET com MAX_BODY anti-OOM (default 5MB; override per-call via
 * _opts.maxBodyBytes). Para integrações novas PREFIRA cachedHttpGet (linha 544)
 * que adiciona cache + circuit breaker + provider tag pra métrica.
 *
 * Casos legítimos pra usar httpGet direto:
 *   1. Headers sensíveis (variam por user/cred) — cache poluiria
 *   2. Local cache semântico mais específico que URL-level cache (ex:
 *      lib/news.js cache por (sport, name1, name2) + cache de "no result")
 *   3. Implementação própria com handling específico (ex: lib/vlr.js)
 *
 * Audit Sprint 5 (2026-05-15): 17/27 callers já em cachedHttpGet (63%).
 * Remaining 10 callers verificados — todos com razão legítima OR scripts
 * manuais (low value migrate).
 */

// 2026-05-19 audit P3 consolidation: User-Agent + Accept headers duplicados
// em 17 libs (sofascore-*, hltv, vlr, pinnacle, espn, etc). Rotação UA pra
// bypass WAF antes era 17 edits. Centraliza aqui pra single source.
// Override via env BROWSER_UA caso provider rotacione e precise hotfix sem release.
const BROWSER_UA = process.env.BROWSER_UA
  || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_HEADERS = Object.freeze({
  'User-Agent': BROWSER_UA,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
});

function httpGet(targetUrl, headers = {}, _redirects = 0, _opts = {}) {
  return new Promise((resolve, reject) => {
    const p = require('url').parse(targetUrl);
    const mod = p.protocol === 'https:' ? https : http;
    // 2026-05-14: MAX_BODY anti-OOM. Sofascore HTML 10MB+ scraping, PandaScore
    // 200+ matches paginated bufferiza tudo em string → Railway 512MB cap
    // ressuscita pattern OOM crash loop (memory project_oom_crash_loop_2026_05_07).
    // Default 5MB cover JSON gigantes (Pinnacle markets) + HTML normal sem permitir runaway.
    // 2026-06-10 (plano causal #4): _opts.maxBodyBytes permite cap per-call —
    // Pinnacle soccer matchups passou de 5MiB (starve 2026-05-30: football sem
    // sharp anchor ≥29min) sem precisar subir o teto global (OOM Sofascore HTML).
    const MAX_BODY = Number.isFinite(_opts.maxBodyBytes)
      ? _opts.maxBodyBytes
      : _envInt('HTTP_GET_MAX_BODY_BYTES', 5 * 1024 * 1024);
    const req = mod.request({
      hostname: p.hostname,
      port: p.port || (p.protocol === 'https:' ? 443 : 80),
      path: p.path,
      method: 'GET',
      headers: { 'Accept': 'text/html,application/json', 'User-Agent': 'Mozilla/5.0', ...headers }
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && _redirects < 5) {
        const loc = res.headers.location;
        const next = loc.startsWith('http') ? loc : `${p.protocol}//${p.hostname}${loc}`;
        res.resume();
        resolve(httpGet(next, headers, _redirects + 1, _opts));
        return;
      }
      // 2026-05-21: Buffer array accumulation em vez de string `d += c`.
      // String concat em chunks é O(n²) em V8 (cada += realoca string completa
      // até v8 promover para cons string). Audit logs 2026-05-21 17h mostrou
      // heap+122MB / rss+122MB em 137s auto_analysis tick com Sofascore 2-5MB
      // bodies → rss 192→325MB em 10min, próximo do cap 512MB Railway.
      // Buffer.concat faz 1 alloc final; toString em buffer único economiza
      // ~3-5x peak heap em response 5MB.
      const chunks = [];
      let bodyBytes = 0;
      let aborted = false;
      res.on('data', c => {
        if (aborted) return;
        bodyBytes += c.length;
        if (bodyBytes > MAX_BODY) {
          aborted = true;
          req.destroy();
          reject(new Error(`Response body exceeded MAX_BODY=${MAX_BODY} bytes (got ${bodyBytes}+)`));
          return;
        }
        chunks.push(c);
      });
      // 2026-05-14: res.on('error') previne resolve com body truncado em socket
      // mid-stream. Antes erro de network resolvia parse silencioso retornando {}.
      res.on('error', err => { if (!aborted) { aborted = true; reject(err); } });
      res.on('end', () => {
        if (aborted) return;
        // 2026-05-16: warn quando body > N MB pra identificar culprit OOM
        // (server.js OOM SIGABRT 14:49:57 UTC heap 149/151MB em JSON.parse cumulative).
        // Default 2MB. JSON.parse expande 5-10x → body 2MB ≈ 10-20MB heap.
        // 2026-05-22 (memory project_csa_session_2026_05_22 audit): hosts conhecidos
        // (ESPN WTA scoreboard 2.4MB, HLTV proxy 2.6MB, Sofascore schedules 2-5MB)
        // são bodies legítimos esperados e produziam warn noise recurring no log.
        // Allowlist substring (CSV env) silencia warn pra hosts conhecidos.
        // Default cobre os 3 hosts observados em logs prod.
        const LARGE = _envInt('HTTP_GET_LARGE_BODY_WARN_BYTES', 2 * 1024 * 1024);
        if (bodyBytes > LARGE) {
          const allowlistCsv = String(process.env.HTTP_LARGE_BODY_WARN_ALLOWLIST
            ?? 'site.api.espn.com,api.sofascore.com,api.sofascore.app,pleasant-compassion-production,victorious-expression-production').trim();
          const allowlist = allowlistCsv ? allowlistCsv.split(',').map(s => s.trim()).filter(Boolean) : [];
          const isAllowlisted = allowlist.some(h => p.hostname && p.hostname.includes(h));
          if (!isAllowlisted) {
            process.stderr.write(`[WARN] [HTTP-LARGE] ${p.hostname}${p.path.slice(0, 100)}: body=${(bodyBytes/1024/1024).toFixed(2)}MB (warn threshold=${(LARGE/1024/1024).toFixed(1)}MB)\n`);
          }
        }
        const body = Buffer.concat(chunks, bodyBytes).toString('utf8');
        // A CDN answers with a stored copy: Age is how old it already is (Pinnacle: up to 15 min).
        const ageS = parseInt(res.headers.age, 10);
        resolve({ status: res.statusCode, body, asOfMs: Date.now() - (ageS > 0 ? ageS * 1000 : 0) });
      });
    });
    req.on('error', reject);
    // 2026-05-06: default 30s→12s. Em poll cycles (60s), endpoint stuck pode
    // bloquear pipeline inteiro até timeout. 12s acomoda Pinnacle (slow ~6s)
    // sem permitir dead-lock long. Override via env HTTP_GET_TIMEOUT_MS.
    const to = _envInt('HTTP_GET_TIMEOUT_MS', 12000);
    req.setTimeout(to, () => req.destroy(new Error('Timeout')));
    req.end();
  });
}

// ── HTTP cache (TTL + in-flight dedupe) ──
const _httpCache = new Map(); // cacheKey -> { exp, value }
const _httpInFlight = new Map(); // cacheKey -> Promise

const _metricsLite = {
  httpCache: { hits: 0, misses: 0, sets: 0, evictions: 0 },
  http429ByProvider: {}, // provider -> count
  http429LastAt: {}, // provider -> iso
};

function _inc429(provider) {
  const k = String(provider || 'unknown');
  _metricsLite.http429ByProvider[k] = (_metricsLite.http429ByProvider[k] || 0) + 1;
  _metricsLite.http429LastAt[k] = new Date().toISOString();
}

const _SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-claude-key',
  'x-rapidapi-key',
  'x-rapidapi-host',
  'proxy-authorization'
]);

// Responses to credentialed requests may differ per credential, so the cache/in-flight
// key is scoped by a hash of the credential values. Previously such requests bypassed
// cache AND dedupe entirely, which silently disabled every ttlMs Pinnacle asked for.
function _credentialScope(headers) {
  const h = headers && typeof headers === 'object' ? headers : {};
  const parts = Object.keys(h)
    .filter(k => _SENSITIVE_HEADERS.has(String(k).toLowerCase()))
    .sort()
    .map(k => `${String(k).toLowerCase()}=${h[k]}`);
  if (!parts.length) return '';
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

function _cacheSweep(maxEntries) {
  if (_httpCache.size <= maxEntries) return;
  const now = Date.now();
  // 1) remove expirados
  for (const [k, v] of _httpCache.entries()) {
    if (!v || v.exp <= now) {
      _httpCache.delete(k);
      _metricsLite.httpCache.evictions++;
    }
  }
  if (_httpCache.size <= maxEntries) return;
  // 2) remove aleatórios (mantém simples)
  const over = _httpCache.size - maxEntries;
  let i = 0;
  for (const k of _httpCache.keys()) {
    _httpCache.delete(k);
    _metricsLite.httpCache.evictions++;
    i++;
    if (i >= over) break;
  }
}

// Opt-in circuit breaker pra scraping providers. Default OFF (não muda
// comportamento). Ativa via env HTTP_CB_<PROVIDER>=true (ex HTTP_CB_PINNACLE=true)
// ou HTTP_CB_ALL=true. Reusa _circuitBreakers Map dos providers AI — chave é
// `http:<provider>` pra não colidir.
function _shouldUseCbForHttpProvider(provider) {
  if (!provider || provider === 'http') return false;
  const up = String(provider).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  if (/^(1|true|yes)$/i.test(String(process.env[`HTTP_CB_${up}`] || ''))) return true;
  if (/^(1|true|yes)$/i.test(String(process.env.HTTP_CB_ALL || ''))) return true;
  return false;
}

async function cachedHttpGet(targetUrl, opts = {}) {
  const url = String(targetUrl || '');
  const headers = opts.headers || {};
  const provider = opts.provider || opts.tag || 'http';

  const ttlMs = Number.isFinite(opts.ttlMs)
    ? opts.ttlMs
    : _envInt('HTTP_CACHE_DEFAULT_TTL_MS', 0);
  const maxEntries = _envInt('HTTP_CACHE_MAX_ENTRIES', 500);

  // TTL 0 -> sem cache persistente, mas ainda dedupe in-flight (simultâneas)
  const scope = _credentialScope(headers);
  const cacheKey = String(opts.cacheKey || url) + (scope ? `#cred:${scope}` : '');
  const now = Date.now();

  // 1. Check cache persistente
  if (ttlMs > 0) {
    const hit = _httpCache.get(cacheKey);
    if (hit && hit.exp > now) {
      _metricsLite.httpCache.hits++;
      return hit.value;
    }
  }

  // 2. Check in-flight (uma requisição idêntica já está no cabo)
  if (_httpInFlight.has(cacheKey)) {
    return _httpInFlight.get(cacheKey);
  }

  _metricsLite.httpCache.misses++;

  // 3. Circuit breaker (opt-in via env). Se OPEN, retorna early com status sintético
  // 503 — caller decide se serve cache stale ou propaga falha. Bloqueia spam de
  // requests durante outage do provider.
  const useCb = !!opts.useCircuitBreaker || _shouldUseCbForHttpProvider(provider);
  let br = null;
  if (useCb) {
    br = _getCircuitBreaker(`http:${provider}`);
    const gate = _cbAllow(br);
    if (!gate.ok) {
      log('WARN', 'HTTP_CB', `${provider} deny state=${gate.state} retryAfterMs=${gate.retryAfterMs ?? '-'}`);
      return { status: 503, body: '', _cbBlocked: true, _cbState: gate.state, _cbRetryAfterMs: gate.retryAfterMs };
    }
  }

  const _t0Http = Date.now();
  const _emitHttpTiming = (status) => {
    try {
      const m = require('./metrics');
      const bucket = !Number.isFinite(status) ? 'error'
        : status === 0 ? 'error'
        : status >= 500 ? '5xx'
        : status === 429 ? '429'
        : status >= 400 ? '4xx'
        : status >= 200 ? '2xx' : 'other';
      m.timing('http_ms', Date.now() - _t0Http, { provider });
      m.incr('http_status', { provider, bucket });
    } catch (_) {}
  };

  const p = (async () => {
    try {
      // 2026-05-29 audit ingestão: retry opt-in (default OFF = byte-identical).
      // opts.retry=true usa defaults HTTP; opts.retry={...} customiza. Reusa
      // fetchWithRetry (backoff+jitter, só 429/5xx/timeout). CB/cache contabilizam
      // o resultado FINAL pós-retry (accounting abaixo intacto). Dedupe in-flight:
      // a sequência de retry inteira é o único promise compartilhado em _httpInFlight.
      const _fetchOnce = () => httpGet(url, headers, 0, { maxBodyBytes: opts.maxBodyBytes });
      const r = opts.retry
        ? await fetchWithRetry(`http:${provider}`, _fetchOnce, (typeof opts.retry === 'object' && opts.retry) || {
            maxAttempts: _envInt('HTTP_RETRY_ATTEMPTS', 3),
            baseDelayMs: _envInt('HTTP_RETRY_BASE_DELAY_MS', 400),
            maxDelayMs: _envInt('HTTP_RETRY_MAX_DELAY_MS', 5000),
          })
        : await _fetchOnce();
      if (r && r.status === 429) _inc429(provider);
      if (br) {
        if (r && _isRetryableStatus(r.status)) _cbFailure(br, `status=${r.status}`);
        else _cbSuccess(br);
      }
      _emitHttpTiming(r?.status);
      if (ttlMs > 0 && r && r.status === 200) {
        // 2026-05-21: cap body size cacheado pra prevenir heap pressure.
        // Sofascore tennis/football schedules retornam 2-5MB; cachear 10min
        // mantém 25MB+ residente. Audit log 2026-05-21 17h: 8 [HTTP-LARGE]
        // bodies + rss growth 13MB/min. Override via HTTP_CACHE_MAX_BODY_BYTES.
        // Default 1MB — bodies maiores re-fetch (custo: 1 HTTP a mais por TTL).
        const _maxCacheBody = _envInt('HTTP_CACHE_MAX_BODY_BYTES', 1024 * 1024);
        const _respSize = (r.body && typeof r.body === 'string') ? r.body.length : 0;
        if (_respSize <= _maxCacheBody) {
          _httpCache.set(cacheKey, { exp: now + ttlMs, value: r });
          _metricsLite.httpCache.sets++;
          _cacheSweep(maxEntries);
        }
      }
      return r;
    } catch (e) {
      if (br) {
        if (_isRetryableError(e) || _isRetryableStatus(e?.status)) _cbFailure(br, e.code || e.message);
        else _cbFailure(br, 'error');
      }
      _emitHttpTiming(0);
      throw e;
    } finally {
      // Pequeno delay antes de deletar do in-flight para garantir que micro-bursts sequenciais
      // ainda peguem o resultado do cache no hit persistente logo acima.
      setTimeout(() => _httpInFlight.delete(cacheKey), 1000);
    }
  })();

  _httpInFlight.set(cacheKey, p);
  return p;
}

function httpsPost(targetUrl, body, headers = {}, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = require('url').parse(targetUrl);
    const s = typeof body === 'string' ? body : JSON.stringify(body);
    const req = https.request({
      hostname: p.hostname,
      path: p.path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s), ...headers }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    req.on('error', reject);
    const to = timeoutMs != null ? timeoutMs : _envInt('AI_HTTP_TIMEOUT_MS', 20000);
    req.setTimeout(to, () => req.destroy(Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' })));
    req.write(s);
    req.end();
  });
}

async function aiPost(provider, targetUrl, body, headers = {}, opts = {}) {
  const br = _getCircuitBreaker(provider);
  const gate = _cbAllow(br);
  if (!gate.ok) {
    try {
      const m = require('./metrics');
      m.incr('ai_call', { provider, status: 'cb_open' });
    } catch (_) {}
    const e = new Error(`Circuit breaker ${provider} ${gate.state}`);
    e.status = 503;
    e.code = 'CIRCUIT_OPEN';
    e.provider = provider;
    if (gate.retryAfterMs != null) e.retryAfterMs = gate.retryAfterMs;
    log('WARN', 'AI_CB', `${provider} deny state=${gate.state} retryAfterMs=${gate.retryAfterMs ?? '-'}`);
    throw e;
  }

  const _t0 = Date.now();
  try {
    const r = await fetchWithRetry(`AI_${String(provider).toUpperCase()}`, () =>
      httpsPost(targetUrl, body, headers, opts.timeoutMs),
      opts.retry
    );
    if (r && r.status === 429) _inc429(`ai:${provider}`);
    if (r && _isRetryableStatus(r.status)) _cbFailure(br, `status=${r.status}`);
    else _cbSuccess(br);
    try {
      const m = require('./metrics');
      const ok = !!(r && r.status >= 200 && r.status < 300);
      m.timing('ai_ms', Date.now() - _t0, { provider });
      m.incr('ai_call', { provider, status: ok ? 'ok' : `http_${r?.status || 'err'}` });
    } catch (_) {}
    return r;
  } catch (e) {
    if (_isRetryableError(e) || _isRetryableStatus(e && e.status)) _cbFailure(br, e.code || e.message);
    else _cbFailure(br, 'error');
    try {
      const m = require('./metrics');
      m.timing('ai_ms', Date.now() - _t0, { provider });
      m.incr('ai_call', { provider, status: e?.code === 'ETIMEDOUT' ? 'timeout' : 'error' });
    } catch (_) {}
    throw e;
  }
}

function safeParse(str, fallback) {
  try { return JSON.parse(str); } catch(_) { return fallback; }
}

// Env com JSON-objeto de override (ex.: TIP_EV_MAX_PER_SPORT). Chamar no boot: JSON
// inválido/não-objeto → null (caller usa o default seguro) + WARN uma vez, em vez de
// um catch silencioso a cada tip.
function parseJsonEnv(name) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) {
    log('WARN', 'ENV-JSON', `${name} inválido (${e.message}) — usando defaults`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log('WARN', 'ENV-JSON', `${name} não é um objeto JSON — usando defaults`);
    return null;
  }
  return parsed;
}

// 2026-05-15 audit P1 (defense-in-depth): CORS allow-origin não mais hardcoded '*'.
// Default: no header (same-origin pages do not need it; '*' let any site read admin JSON). Override via env:
//   CORS_ALLOWED_ORIGINS=https://app.com,https://admin.app.com — reflection
//   condicional baseada em request Origin header.
// Pré-fix: TODA JSON response carregava Access-Control-Allow-Origin: * — leak
// info pra cross-origin reads de admin endpoints (mesmo com auth, info shape
// vazada via timing/error patterns).
const _CORS_ALLOWED = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
function _resolveCorsOrigin(req) {
  if (_CORS_ALLOWED.length === 1 && _CORS_ALLOWED[0] === '*') return '*';
  const reqOrigin = req && req.headers && req.headers.origin;
  if (reqOrigin && _CORS_ALLOWED.includes(reqOrigin)) return reqOrigin;
  return _CORS_ALLOWED[0] || null; // fallback first allowed (denies request from disallowed origin)
}
function sendJson(res, data, status, req) {
  const allowOrigin = _resolveCorsOrigin(req);
  const headers = { 'Content-Type': 'application/json' };
  if (allowOrigin) headers['Access-Control-Allow-Origin'] = allowOrigin;
  res.writeHead(status || 200, headers);
  res.end(typeof data === 'string' ? data : JSON.stringify(data));
}

function fmtDate(s) {
  if (!s) return '—';
  try {
    const d = new Date(s);
    if (isNaN(d.getTime())) return s;
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch(_) { return s; }
}

// Kickoff times arrive as ISO strings, epoch ms or epoch seconds depending on the source.
function toIsoTimestamp(v) {
  if (v == null || v === '' || v === 0) return null;
  let ms;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = Number(v);
    ms = n < 1e12 ? n * 1000 : n;
  } else {
    const s = String(v).trim();
    // Zoneless "YYYY-MM-DD HH:MM[:SS]" is the DB/ESPN UTC convention, not local time.
    ms = Date.parse(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s);
  }
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function fmtDateTime(s) {
  if (!s) return '—';
  try {
    const d = new Date(s);
    if (isNaN(d.getTime())) return s;
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch(_) { return s; }
}

function fmtDuration(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fuzzyName(a, b) {
  const n = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const na = n(a), nb = n(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 3 && (na.includes(nb) || nb.includes(na))) return true;
  const al = String(a).trim().split(/\s+/).pop();
  const bl = String(b).trim().split(/\s+/).pop();
  return n(al).length >= 4 && n(al) === n(bl);
}

// ── The Odds API monthly budget (MMA/tênis/futebol) ──
// Padrão 450 ≈ tier free 500 req/mês com margem. Planos pagos: THE_ODDS_MONTHLY_BUDGET=20000 (etc.)
function oddsMonthlyBudget() {
  const raw = process.env.THE_ODDS_MONTHLY_BUDGET || process.env.ODDS_MONTHLY_BUDGET;
  const n = raw != null && String(raw).trim() !== '' ? parseInt(String(raw), 10) : NaN;
  if (Number.isFinite(n) && n >= 1) return Math.min(500000, n);
  return 450;
}

let _oddsReqCount = 0;
let _oddsReqMonthKey = ''; // YYYY-MM para reset correto virada de ano
let _oddsLimitLastLogTs = 0;

function oddsMonthKey(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function oddsApiDisabled() {
  return String(process.env.THE_ODDS_DISABLED || '').toLowerCase() === 'true';
}

let _oddsDisabledLastLogTs = 0;
function oddsApiAllowed(tag) {
  if (oddsApiDisabled()) {
    const ts = Date.now();
    if (ts - _oddsDisabledLastLogTs > 10 * 60 * 1000) {
      _oddsDisabledLastLogTs = ts;
      log('INFO', tag || 'ODDS', 'The Odds API desativado via THE_ODDS_DISABLED=true');
    }
    return false;
  }
  const now = new Date();
  const mk = oddsMonthKey(now);
  if (mk !== _oddsReqMonthKey) { _oddsReqCount = 0; _oddsReqMonthKey = mk; }
  const cap = oddsMonthlyBudget();
  if (_oddsReqCount >= cap) {
    const ts = Date.now();
    if (ts - _oddsLimitLastLogTs > 60 * 1000) {
      _oddsLimitLastLogTs = ts;
      log('WARN', tag || 'ODDS', `Limite mensal atingido (${_oddsReqCount}/${cap}). Usando cache.`);
    }
    return false;
  }
  _oddsReqCount++;
  if (_oddsReqCount % 10 === 0 || _oddsReqCount >= cap - 50) {
    log('INFO', tag || 'ODDS', `Quota The Odds API: ${_oddsReqCount}/${cap} no mês`);
  }
  return true;
}

// Verifica quota sem incrementar (para lógica de fallback)
function oddsApiPeek() {
  if (oddsApiDisabled()) return false;
  const now = new Date();
  const mk = oddsMonthKey(now);
  if (mk !== _oddsReqMonthKey) return true;
  return _oddsReqCount < oddsMonthlyBudget();
}

// Retorna status detalhado da quota (para /health e /alerts)
function oddsApiQuotaStatus() {
  const now = new Date();
  const mk = oddsMonthKey(now);
  const used = (mk !== _oddsReqMonthKey) ? 0 : _oddsReqCount;
  const cap = oddsMonthlyBudget();
  return { used, cap, pct: cap > 0 ? +(used / cap * 100).toFixed(1) : 0, disabled: oddsApiDisabled() };
}

function getMetricsLite() {
  return {
    httpCache: { ..._metricsLite.httpCache, size: _httpCache.size, inFlight: _httpInFlight.size },
    http429ByProvider: { ..._metricsLite.http429ByProvider },
    http429LastAt: { ..._metricsLite.http429LastAt },
  };
}

// 2026-05-16 audit adversarial #1: Live odds stale exploit guard. Tennis tem
// drift>12 check inline em bot.js:18861 mas LoL/CS/Dota/Val NÃO — odds podem
// mover 30-50% em poucos minutos in-play (round CS, gold swing LoL, fight Dota).
// Sem refetch pré-DM, tip vai com odd já desatualizada → edge sumiu. Audit
// estimou -2 a -8% ROI sustained loss em multi-sport live.
//
// Uso (caller fetch fresh odds, helper só compute drift + decide):
//   const drift = checkLiveOddsDrift({ tipOdd: 1.85, freshOdd: 2.15, sport: 'lol' });
//   if (drift.stale) { log('WARN', tag, `stale: ${drift.driftPct}%`); continue; }
//
// Threshold per-sport env <SPORT>_LIVE_DRIFT_PP (default 12 — mirror tennis).
// Sport pode passar driftCapPp explícito pra override hot path sem env read.
function checkLiveOddsDrift({ tipOdd, freshOdd, sport, driftCapPp } = {}) {
  const t = parseFloat(tipOdd);
  const f = parseFloat(freshOdd);
  if (!Number.isFinite(t) || !Number.isFinite(f) || t <= 1 || f <= 1) {
    return { stale: false, driftPct: 0, reason: 'invalid_odds' };
  }
  // drift positivo = mercado precificou pra pior (odd diminuiu) → edge sumiu
  const driftPct = ((t - f) / t) * 100;
  let cap = Number.isFinite(driftCapPp) && driftCapPp > 0 ? driftCapPp : null;
  if (cap == null && sport) {
    const sp = String(sport).toUpperCase();
    const envVal = parseFloat(process.env[`${sp}_LIVE_DRIFT_PP`]);
    cap = Number.isFinite(envVal) && envVal > 0 ? envVal : 12;
  }
  if (cap == null) cap = 12;
  return {
    stale: driftPct > cap,
    driftPct: +driftPct.toFixed(1),
    cap,
    reason: driftPct > cap ? 'odds_moved_against_pick' : null,
  };
}

// 2026-05-18 (EXT-1 audit P5 propagation): logging compartilhado pra
// sofascore non-200. lib/sofascore-football.js:115-160 já tinha logging
// rich (throttled 1h, distinguishes proxy/direct, hint-aware 403/404).
// mma/tennis/darts/tabletennis ficaram silent — surfacing zero quando
// WAF/proxy block, indistinguível de "no events today". Audit log 2026-05-18
// mostrou 0 SOFA-FB errors num intervalo de 13min porque WAF recuperou —
// mas 4 sports continuam invisíveis. Single helper exporta cross-sport.
//
// Args:
//   url        — URL chamada (proxy ou direct)
//   status     — HTTP status (null = transport error/timeout)
//   providerTag — log tag ('SOFA-MMA', 'SOFA-TENNIS', 'SOFA-DARTS', 'SOFA-TT')
//                 default 'SOFA' se não passado.
//
// Throttle: 1h per (status, hostname) — mesmo pattern do football.
function logSofaNon200(url, status, providerTag) {
  try {
    global._sofaErrLogged = global._sofaErrLogged || new Map();
    const _hostname = new URL(url).hostname;
    const _isDirect = _hostname.includes('api.sofascore.com') || _hostname.includes('api.sofascore.app');
    const _path = _isDirect ? 'direct' : 'proxy';
    const _statusKey = status == null ? 'null' : String(status);
    const key = `${_statusKey}:${_hostname}`;
    const last = global._sofaErrLogged.get(key) || 0;
    if (Date.now() - last > 60 * 60 * 1000) {
      let _msg;
      if (status == null) {
        _msg = `${url.slice(0, 80)} unreachable (transport error/timeout) path=${_path}`;
      } else {
        const _hint = _path === 'proxy' && status === 404
          ? '(upstream blocked? proxy alive but Sofascore returns 404)'
          : _path === 'proxy' && status === 403
          ? '(upstream WAF blocked — bump SOFASCORE_IMPERSONATE no proxy Railway env)'
          : '(proxy/CF blocked?)';
        _msg = `${url.slice(0, 80)} status=${status} path=${_path} ${_hint}`;
      }
      log('WARN', providerTag || 'SOFA', _msg);
      try { require('./metrics').incr('sofascore_fail', { status: _statusKey, path: _path }); } catch (_) {}
      global._sofaErrLogged.set(key, Date.now());
      if (global._sofaErrLogged.size > 50) {
        const oldest = global._sofaErrLogged.keys().next().value;
        global._sofaErrLogged.delete(oldest);
      }
    }
  } catch (_) { /* logging shouldn't crash caller */ }
}

// "/confirm [stake][u] [@odd]" or "/skip", replying to a tip DM. tipId comes from the "#<id>" the
// live-fair alert (lol/cs) carries; null → caller falls back to team-name matching.
function parseConfirmCommand(text, replyText) {
  const parts = String(text || '').trim().split(/\s+/);
  const num = s => parseFloat(String(s).replace(',', '.'));
  const stakeArg = parts.slice(1).find(p => !p.startsWith('@'));
  const oddArg = parts.slice(1).find(p => p.startsWith('@'));
  const stake = stakeArg != null ? num(stakeArg.replace(/u$/i, '')) : NaN;
  const odd = oddArg != null ? num(oddArg.slice(1)) : NaN;
  // Anchored to the alert's "· #<id>" so a stray "#3" in another DM can't confirm real tip 3.
  const idMatch = String(replyText || '').match(/· #(\d+)/);
  return {
    action: parts[0] === '/skip' ? 'skipped' : 'placed',
    stake: Number.isFinite(stake) && stake >= 0 ? stake : null,
    odd: Number.isFinite(odd) && odd > 1 ? odd : null,
    tipId: idMatch ? parseInt(idMatch[1], 10) : null,
  };
}

// Per-map scanners (rounds/kills) build labels like "Handicap +2.5 rounds team2" and put the map only in the market
// name (handicap_rounds_map1): name the map and the team so the DM says what to bet.
function mapScopedLabel(market, label, team1, team2) {
  let out = String(label || '').replace(/\bteam1\b/g, team1 || 'team1').replace(/\bteam2\b/g, team2 || 'team2');
  const m = /_map(\d+)$/.exec(String(market || ''));
  if (m && !/\bmapa?\s*\d/i.test(out)) out = `Mapa ${m[1]} — ${out}`;
  return out;
}

module.exports = { mapScopedLabel, parseConfirmCommand, MIN_STAKE_UNITS, isBelowMinStake, snapBelowMinStake, kellyProductCap, leagueBaseName, canonicalSportKey, tipsSportKey, sportEnvAlias, getMaxStakeUnits, log, calcKelly, calcKellyFraction, calcKellyWithP, norm, httpGet, cachedHttpGet, httpsPost, fetchWithRetry, aiPost, safeParse, parseJsonEnv, sendJson, fmtDate, fmtDateTime, toIsoTimestamp, fmtDuration, fuzzyName, oddsApiAllowed, oddsApiPeek, oddsApiQuotaStatus, getMetricsLite, getLogBuffer, addLogClient, removeLogClient, ingestExternalLog, markPollHeartbeat, getPollHeartbeats, logSourceSilent, markCronHeartbeat, getCronHeartbeats, dumpCronHeartbeats, loadCronHeartbeats, throttleHost, checkLiveOddsDrift, logSofaNon200, BROWSER_UA, BROWSER_HEADERS };