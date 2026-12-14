'use strict';

/**
 * agent-triage.js — deterministic, read-only signals for the on-call agents (no LLM).
 * Each finding: { area, kind, key, severity, summary, evidence }. `key` is stable across runs so
 * lib/agent-state can drop what was already handled. Spec: docs/superpowers/specs/2026-12-13-agent-on-call-design.md
 */

const H = 3600 * 1000;
const STUCK_AFTER_MS = 6 * H;
const NO_SOURCE_AFTER_MS = 7 * 24 * H;
const SNAPSHOT_STALE_MS = 60 * 60 * 1000;
const LAUNCHER_STALE_MS = 5 * 60 * 1000;
const DRIFT_SPORTS = ['football', 'tennis', 'cs', 'dota2', 'lol', 'valorant', 'basket'];

const finding = (area, kind, key, severity, summary, evidence = {}) => ({ area, kind, key, severity, summary, evidence });
const sqlIso = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
// SQLite datetime text and ISO both parse once the space becomes a 'T' and a 'Z' is implied.
const parseTs = (s) => (s ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${String(s).replace(' ', 'T')}Z`) : NaN);

function _kickoffMs(db, matchId, fallback) {
  const id = Number((String(matchId || '').match(/(\d{8,})/) || [])[1]);
  if (id) {
    const r = db.prepare('SELECT start_at FROM pinnacle_events WHERE matchup_id = ?').get(id);
    if (r) return parseTs(r.start_at);
  }
  return parseTs(fallback);
}

function settleFindings(db, nowMs) {
  const out = [];
  const tips = db.prepare(`SELECT id, sport, match_id, participant1, participant2, sent_at FROM tips
    WHERE result IS NULL AND COALESCE(archived, 0) = 0`).all();
  const mts = db.prepare(`SELECT id, sport, team1, team2, created_at, match_start_at FROM market_tips_shadow
    WHERE result IS NULL AND COALESCE(archived, 0) = 0`).all();
  const rows = [
    ...tips.map((r) => ({ table: 'tips', id: r.id, sport: r.sport, game: `${r.participant1} x ${r.participant2}`,
      start: _kickoffMs(db, r.match_id, r.sent_at) })),
    ...mts.map((r) => ({ table: 'market_tips_shadow', id: r.id, sport: r.sport, game: `${r.team1} x ${r.team2}`,
      start: parseTs(r.match_start_at || r.created_at) })),
  ];
  for (const r of rows) {
    if (!(nowMs - r.start > STUCK_AFTER_MS)) continue;
    const noSource = nowMs - r.start > NO_SOURCE_AFTER_MS;
    out.push(finding('settle', noSource ? 'no_source_candidate' : 'stuck_pending', `settle:stuck:${r.table}:${r.id}`,
      'medium', `${r.table} #${r.id} ${r.sport} ${r.game} pendente ${Math.round((nowMs - r.start) / H)}h após o início`,
      { table: r.table, id: r.id, sport: r.sport, start_at: new Date(r.start).toISOString() }));
  }
  return out;
}

// Same checks as the 2026-12-13 sanity audit; each one is a data inconsistency, never a performance call (P2).
const TIP_CHECKS = [
  ['odds_range', 'odds IS NULL OR odds < 1.01 OR odds > 50'],
  ['ev_range', 'CAST(ev AS REAL) > 50 OR CAST(ev AS REAL) < -50'],
  ['p_range', 'model_p_pick IS NOT NULL AND (model_p_pick <= 0 OR model_p_pick >= 1)'],
  ['win_profit', "result = 'win' AND stake_reais > 0 AND ABS(profit_reais - stake_reais * (odds - 1)) > 0.02"],
  ['livefair_not_live', "match_id LIKE '%::livefair::%' AND COALESCE(is_live, 0) = 0"],
];
const MT_CHECKS = [
  ['odd_range', 'odd IS NULL OR odd < 1.01 OR odd > 50'],
  ['p_range', 'p_model IS NULL OR p_model <= 0 OR p_model >= 1'],
  ['ev_formula', 'ABS(ev_pct - (p_model * odd - 1) * 100) > 3'],
  // Raw model far from the devigged Pinnacle line = broken model input, not edge (2026-12-14 Poisson λ 5.8 case).
  ['mt_model_gap', 'model_p_raw IS NOT NULL AND p_implied > 0 AND ABS(model_p_raw - p_implied) > 0.15'],
  ['win_profit', "result = 'win' AND ABS(profit_units - stake_units * (odd - 1)) > 0.02"],
];

function tipsQualityFindings(db, nowMs) {
  const since = sqlIso(nowMs - 30 * 24 * H);
  const out = [];
  for (const [kind, cond] of TIP_CHECKS) {
    for (const r of db.prepare(`SELECT id, sport FROM tips WHERE COALESCE(archived, 0) = 0 AND sent_at > ?
      AND (${cond})`).all(since)) {
      out.push(finding('tips', kind, `tips:${kind}:tips:${r.id}`, 'medium', `tip #${r.id} (${r.sport}) falha ${kind}`,
        { table: 'tips', id: r.id }));
    }
  }
  for (const [kind, cond] of MT_CHECKS) {
    for (const r of db.prepare(`SELECT id, sport FROM market_tips_shadow WHERE COALESCE(archived, 0) = 0
      AND created_at > ? AND (${cond})`).all(since)) {
      out.push(finding('tips', kind, `tips:${kind}:mt:${r.id}`, 'medium', `MT #${r.id} (${r.sport}) falha ${kind}`,
        { table: 'market_tips_shadow', id: r.id }));
    }
  }
  // Same pair + pick + market + strategy within 24h under another match id (Pinnacle relisted the matchup).
  const dups = db.prepare(`
    SELECT a.id ida, b.id idb, a.sport FROM tips a JOIN tips b ON b.id > a.id AND a.sport = b.sport
      AND a.participant1 = b.participant1 AND a.participant2 = b.participant2 AND a.tip_participant = b.tip_participant
      AND a.market_type = b.market_type AND a.match_id <> b.match_id
      AND (instr(a.match_id, '::softvssharp::') > 0) = (instr(b.match_id, '::softvssharp::') > 0)
      AND ABS(julianday(a.sent_at) - julianday(b.sent_at)) < 1
    WHERE COALESCE(a.archived, 0) = 0 AND COALESCE(b.archived, 0) = 0 AND a.sent_at > ?
      AND a.match_id NOT LIKE '%::livefair::%'`).all(since);
  for (const d of dups) {
    out.push(finding('tips', 'duplicate', `tips:duplicate:${d.ida}:${d.idb}`, 'low',
      `tips #${d.ida} e #${d.idb} (${d.sport}) são a mesma aposta com match_id diferente`, { ids: [d.ida, d.idb] }));
  }
  return out;
}

// Real tips sent in 14 days, or still pending at any age (a settle through /settle would liquidate them too).
function moneyGuardFindings(db, nowMs) {
  const r = db.prepare(`SELECT COUNT(*) n, MAX(sent_at) last FROM tips WHERE COALESCE(is_shadow, 0) = 0
    AND COALESCE(archived, 0) = 0 AND (sent_at > ? OR result IS NULL)`).get(sqlIso(nowMs - 14 * 24 * H));
  if (!r.n) return [];
  return [finding('money', 'real_tip', 'money:real_tip', 'high',
    `${r.n} tip(s) real(is) recente(s) ou pendente(s) (última ${r.last}): plantão só propõe`, { count: r.n, last: r.last })];
}

function feedFindings({ feedHealth, prevFeedAlertKeys = [], db, nowMs }) {
  const out = [];
  const prev = new Set(prevFeedAlertKeys);
  for (const a of (feedHealth && feedHealth.alerts) || []) {
    const key = `feeds:alert:${a.source}:${a.sport}`;
    if (!prev.has(key)) continue; // only after two triages in a row
    out.push(finding('feeds', 'feed_alert', key, 'medium', `fonte ${a.source}/${a.sport} ${a.status} (2 triagens seguidas)`, a));
  }
  for (const table of ['betby_odds', 'pinnacle_odds']) {
    const last = db.prepare(`SELECT MAX(captured_at) last FROM ${table}`).get().last;
    if (last && nowMs - parseTs(last) > SNAPSHOT_STALE_MS) {
      out.push(finding('feeds', 'snapshot_stale', `feeds:stale:${table}`, 'medium',
        `${table} sem gravação há ${Math.round((nowMs - parseTs(last)) / 60000)} min`, { table, last }));
    }
  }
  return out;
}

function feedAlertKeys(feedHealth) {
  return ((feedHealth && feedHealth.alerts) || []).map((a) => `feeds:alert:${a.source}:${a.sport}`);
}

// "[bot.js] [05:07:36] [ERROR] [SETTLE-GAP] no such column: x" → "SETTLE-GAP no such column: x" with digits as #.
function errorSignatures(logText) {
  const sigs = new Set();
  for (const line of String(logText || '').split('\n')) {
    const m = line.match(/\[ERROR\]\s*\[([^\]]+)\]\s*(.*)$/);
    if (m) sigs.add(`${m[1]} ${m[2].trim().replace(/\d+/g, '#')}`.slice(0, 120));
  }
  return [...sigs];
}

const AI_402_WINDOW_MS = 2 * H;
const AI_402_MIN = 3;

// An AI provider out of credit answers HTTP 402 and the server logs it as WARN ("[AI] DeepSeek HTTP 402"),
// so errorSignatures never sees it, yet every AI-gated tip stops. Log lines carry UTC clock time inside a
// file named by local day: a time before the local midnight (in UTC) belongs to the next UTC date.
function aiBalanceFindings(logText, day, nowMs, tzH = -3) {
  const dayStartMs = Date.parse(`${day}T00:00:00Z`) - tzH * H;
  const byKey = {};
  for (const line of String(logText || '').split('\n')) {
    // Metered API out of credit (HTTP 402), or the Claude plan CLI hitting its usage limit (server answers 429).
    const paid = line.match(/\[(\d\d:\d\d:\d\d)\]\s*\[[A-Z]+\]\s*\[AI\]\s*(\w+) HTTP 402/);
    const plan = paid ? null : line.match(/\[(\d\d:\d\d:\d\d)\]\s*\[[A-Z]+\]\s*\[AI\]\s*Claude CLI \w+ \(429\)/);
    const m = paid || plan;
    if (!m) continue;
    let ms = Date.parse(`${day}T${m[1]}Z`);
    if (ms < dayStartMs) ms += 24 * H;
    if (nowMs - ms > AI_402_WINDOW_MS || ms > nowMs) continue;
    const kind = paid ? 'ai_no_balance' : 'ai_plan_limit';
    const provider = paid ? m[2].toLowerCase() : 'claude_plan';
    const k = `${kind}:${provider}`;
    byKey[k] = byKey[k] || { kind, provider, count: 0, last: null };
    byKey[k].count++;
    byKey[k].last = new Date(ms).toISOString();
  }
  return Object.values(byKey).filter((v) => v.count >= AI_402_MIN).map(({ kind, provider, count, last }) =>
    finding('infra', kind, `infra:${kind}:${provider}`, 'high', kind === 'ai_no_balance'
      ? `IA ${provider} sem saldo (HTTP 402 ${count}x em 2h): tips que passam pela IA não saem`
      : `limite de uso do plano Claude atingido (${count}x em 2h): tips que passam pela IA não saem até a cota renovar`,
    { provider, count, last }));
}

function infraFindings({ serverUp, heartbeat, cronStatus, errorSignatures: sigs = [], knownSignatures = {},
  lastCrashCount = null, nowMs = Date.now() }) {
  const out = [];
  if (!serverUp) out.push(finding('infra', 'server_down', 'infra:server_down', 'high', 'servidor local não responde em :3000'));
  if (heartbeat && heartbeat.ts && nowMs - parseTs(heartbeat.ts) > LAUNCHER_STALE_MS) {
    out.push(finding('infra', 'launcher_down', 'infra:launcher_down', 'high',
      `launcher sem heartbeat desde ${heartbeat.ts}`, { ts: heartbeat.ts }));
  }
  const crashes = heartbeat?.children?.['bot.js']?.crash_count;
  if (Number.isFinite(crashes) && Number.isFinite(lastCrashCount) && crashes > lastCrashCount) {
    out.push(finding('infra', 'crash', `infra:crash:${crashes}`, 'medium', `bot.js reiniciou (crash_count ${crashes})`,
      { crashes, previous: lastCrashCount }));
  }
  for (const [name, poll] of Object.entries((cronStatus && cronStatus.polls) || {})) {
    if (poll && poll.is_stale) {
      out.push(finding('infra', 'poll_stale', `infra:poll_stale:${name}`, 'medium', `poll ${name} parado há ${poll.age_s}s`,
        { name, age_s: poll.age_s, lastError: poll.lastError }));
    }
  }
  for (const sig of sigs) {
    if (knownSignatures[sig]) continue;
    out.push(finding('infra', 'new_error', `infra:error:${sig}`, 'medium', `erro novo no log: ${sig}`, { signature: sig }));
  }
  return out;
}

function modelFindings({ drift = {} }) {
  const out = [];
  for (const [sport, r] of Object.entries(drift)) {
    if (!(r && r.significant_divergence_buckets > 0)) continue;
    out.push(finding('models', 'tier_divergence', `models:${sport}:divergence`, 'low',
      `${sport}: ${r.significant_divergence_buckets} faixa(s) com divergência entre tiers (diagnóstico)`,
      { sport, recommendation: r.recommendation }));
  }
  return out;
}

/**
 * Every check in one run. `prev` comes from lib/agent-state ({ knownErrorSignatures, lastCrashCount,
 * lastFeedAlertKeys }); `observed` goes back into it. HTTP failures make the server-side checks a single
 * server_down finding; the database checks still run.
 */
async function collectFindings({ db, fetchJson, readFile, nowMs = Date.now(), prev = {} }) {
  // Only an unreachable feed-health (the first call) means the server is down; a single failing
  // endpoint afterwards just leaves that signal empty.
  let serverUp = true;
  const get = async (path) => {
    try { return await fetchJson(path); } catch (_) { return null; }
  };
  const feedHealth = await get('/admin/feed-health');
  if (feedHealth === null) serverUp = false;
  const cronStatus = serverUp ? await get('/admin/cron-status') : null;
  const drift = {};
  if (serverUp) for (const s of DRIFT_SPORTS) drift[s] = await get(`/admin/shadow-tier-divergence?days=30&sport=${s}`);
  const heartbeatText = readFile('launcher_heartbeat.json');
  let heartbeat = null;
  // start.js rewrites the file in place; a read mid-write is a partial JSON. Skip it this run.
  try { heartbeat = heartbeatText ? JSON.parse(heartbeatText) : null; } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  // start.js names log files by local date.
  const tzH = Number(process.env.DAILY_TZ_OFFSET_H ?? -3);
  const day = new Date(nowMs + tzH * H).toISOString().slice(0, 10);
  const logText = readFile(`logs/sportsedge-${day}.log`);
  const sigs = errorSignatures(logText);
  const observed = {
    errorSignatures: sigs,
    crashCount: heartbeat?.children?.['bot.js']?.crash_count ?? null,
    feedAlertKeys: feedAlertKeys(feedHealth),
  };
  const findings = [
    ...moneyGuardFindings(db, nowMs),
    ...infraFindings({ serverUp, heartbeat, cronStatus, errorSignatures: sigs,
      knownSignatures: prev.knownErrorSignatures || {}, lastCrashCount: prev.lastCrashCount ?? null, nowMs }),
    ...aiBalanceFindings(logText, day, nowMs, tzH),
    ...settleFindings(db, nowMs),
    ...tipsQualityFindings(db, nowMs),
    ...feedFindings({ feedHealth, prevFeedAlertKeys: prev.lastFeedAlertKeys || [], db, nowMs }),
    ...modelFindings({ drift }),
  ];
  return { findings, observed };
}

module.exports = {
  settleFindings, tipsQualityFindings, moneyGuardFindings, feedFindings, infraFindings, aiBalanceFindings, modelFindings,
  errorSignatures, collectFindings,
};
