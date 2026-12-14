'use strict';
// lib/agent-triage: deterministic signals the on-call coordinator acts on.
const Database = require('better-sqlite3');
const triage = require('../lib/agent-triage');

const NOW = Date.parse('2026-12-13T18:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const H = 3600 * 1000;

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tips (id INTEGER PRIMARY KEY, sport TEXT, match_id TEXT, participant1 TEXT, participant2 TEXT,
      tip_participant TEXT, market_type TEXT, odds REAL, ev REAL, model_p_pick REAL, stake_reais REAL,
      profit_reais REAL, result TEXT, is_shadow INTEGER, is_live INTEGER, archived INTEGER, sent_at TEXT);
    CREATE TABLE market_tips_shadow (id INTEGER PRIMARY KEY, sport TEXT, team1 TEXT, team2 TEXT, market TEXT,
      line REAL, side TEXT, odd REAL, p_model REAL, p_implied REAL, model_p_raw REAL, ev_pct REAL, stake_units REAL, profit_units REAL, result TEXT,
      archived INTEGER, created_at TEXT, match_start_at TEXT);
    CREATE TABLE pinnacle_events (matchup_id INTEGER PRIMARY KEY, start_at TEXT);
    CREATE TABLE betby_odds (captured_at TEXT);
    CREATE TABLE pinnacle_odds (captured_at TEXT);
  `);
  return db;
}

function addTip(db, o) {
  const t = { sport: 'football', match_id: 'pin_fb_1641396113', participant1: 'A', participant2: 'B', tip_participant: 'A',
    market_type: 'ML', odds: 2, ev: 5, model_p_pick: 0.5, stake_reais: 1, profit_reais: null, result: null,
    is_shadow: 1, is_live: 0, archived: 0, sent_at: iso(NOW - 48 * H), ...o };
  return db.prepare(`INSERT INTO tips (sport, match_id, participant1, participant2, tip_participant, market_type, odds,
    ev, model_p_pick, stake_reais, profit_reais, result, is_shadow, is_live, archived, sent_at)
    VALUES (@sport, @match_id, @participant1, @participant2, @tip_participant, @market_type, @odds, @ev,
    @model_p_pick, @stake_reais, @profit_reais, @result, @is_shadow, @is_live, @archived, @sent_at)`).run(t)
    .lastInsertRowid;
}

const keys = (fs) => fs.map((f) => f.key);

module.exports = async function (t) {
  await t.test('triage: pending tip past kickoff+6h is a stuck finding', () => {
    const db = freshDb();
    db.prepare('INSERT INTO pinnacle_events VALUES (1641396113, ?)').run(iso(NOW - 7 * H));
    const id = addTip(db, {});
    const fs = triage.settleFindings(db, NOW);
    t.assert(keys(fs).includes(`settle:stuck:tips:${id}`), JSON.stringify(fs));
  });

  await t.test('triage: pending tip before kickoff+6h is not a finding', () => {
    const db = freshDb();
    db.prepare('INSERT INTO pinnacle_events VALUES (1641396113, ?)').run(iso(NOW - 2 * H));
    addTip(db, {});
    t.assert(triage.settleFindings(db, NOW).length === 0, 'kickoff 2h ago is still in play');
  });

  await t.test('triage: livefair tip with is_live=0 is a tips finding', () => {
    const db = freshDb();
    const id = addTip(db, { sport: 'cs', match_id: 'cs_ps_9::livefair::1', result: 'win', profit_reais: 1 });
    const fs = triage.tipsQualityFindings(db, NOW);
    t.assert(fs.some((f) => f.area === 'tips' && f.key.includes(String(id))), JSON.stringify(fs));
  });

  await t.test('triage: MT whose raw model is >15pp off the Pinnacle fair line is a tips finding', () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO market_tips_shadow (sport, team1, team2, market, odd, p_model, p_implied,
      model_p_raw, ev_pct, archived, created_at) VALUES ('football', 'A', 'B', 'totals', 2.71, 0.456, 0.369, ?, 23.6, 0, ?)`);
    const bad = ins.run(0.71, iso(NOW - H)).lastInsertRowid;
    const ok = ins.run(0.45, iso(NOW - H)).lastInsertRowid;
    const ks = keys(triage.tipsQualityFindings(db, NOW));
    t.assert(ks.includes(`tips:mt_model_gap:mt:${bad}`), JSON.stringify(ks));
    t.assert(!ks.includes(`tips:mt_model_gap:mt:${ok}`), JSON.stringify(ks));
  });

  await t.test('triage: real tip in 14 days raises money:real_tip high', () => {
    const db = freshDb();
    addTip(db, { is_shadow: 0, sent_at: iso(NOW - 3 * 24 * H) });
    const fs = triage.moneyGuardFindings(db, NOW);
    t.assert(fs.length === 1 && fs[0].key === 'money:real_tip' && fs[0].severity === 'high', JSON.stringify(fs));
  });

  await t.test('triage: a pending real tip older than 14 days still raises money:real_tip', () => {
    const db = freshDb();
    addTip(db, { is_shadow: 0, sent_at: iso(NOW - 20 * 24 * H) });
    t.assert(triage.moneyGuardFindings(db, NOW).length === 1, 'old pending real tip ignored');
  });
  await t.test('triage: one failing admin endpoint is not server_down', async () => {
    const db = freshDb();
    const fetchJson = async (p) => { if (p.includes('shadow-tier-divergence')) throw new Error('HTTP 500'); return {}; };
    const { findings } = await triage.collectFindings({ db, fetchJson, readFile: () => null, nowMs: NOW, prev: {} });
    t.assert(!findings.some((f) => f.key === 'infra:server_down'), JSON.stringify(findings));
  });
  await t.test('triage: a half-written launcher heartbeat does not abort the run', async () => {
    const db = freshDb();
    const readFile = (p) => (p === 'launcher_heartbeat.json' ? '{"ts":"2026-12-13T1' : null);
    const { findings } = await triage.collectFindings({ db, fetchJson: async () => ({}), readFile, nowMs: NOW, prev: {} });
    t.assert(Array.isArray(findings), 'no findings array');
  });
  await t.test('triage: reads the log file of the local day', async () => {
    const db = freshDb(); const asked = [];
    const readFile = (p) => { asked.push(p); return null; };
    await triage.collectFindings({ db, fetchJson: async () => ({}), readFile,
      nowMs: Date.parse('2026-12-14T01:00:00Z'), prev: {} });
    t.assert(asked.includes('logs/sportsedge-2026-12-13.log'), JSON.stringify(asked));
  });
  await t.test('triage: server down gives infra/server_down high and db checks still run', async () => {
    const db = freshDb();
    db.prepare('INSERT INTO pinnacle_events VALUES (1641396113, ?)').run(iso(NOW - 7 * H));
    addTip(db, {});
    const fetchJson = async () => { throw new Error('ECONNREFUSED'); };
    const readFile = () => null;
    const { findings } = await triage.collectFindings({ db, fetchJson, readFile, nowMs: NOW, prev: {} });
    const down = findings.find((f) => f.key === 'infra:server_down');
    t.assert(down && down.severity === 'high', JSON.stringify(findings));
    t.assert(findings.some((f) => f.area === 'settle'), 'settle checks skipped when server is down');
  });

  await t.test('triage: known error signature is not a finding, a new one is', () => {
    const log = [
      '[bot.js] [05:07:36] [ERROR] [SETTLE-GAP] no such column: mts.profit_pct ',
      '[server.js] [06:10:01] [ERROR] [PINNACLE] HTTP 503 on /0.1/sports/29',
    ].join('\n');
    const sigs = triage.errorSignatures(log);
    const known = { [sigs.find((s) => s.includes('SETTLE-GAP'))]: iso(NOW) };
    const fs = triage.infraFindings({ serverUp: true, errorSignatures: sigs, knownSignatures: known });
    t.assert(fs.length === 1 && fs[0].evidence.signature.includes('PINNACLE'), JSON.stringify(fs));
  });

  // Log lines carry UTC clock time; the file is named by local day (UTC-3).
  const aiLine = (hms) => `[server.js] [${hms}] [WARN] [AI] DeepSeek HTTP 402 body={"error":{"message":"Insufficient Balance"}}`;

  await t.test('triage: 3 AI 402s in the last 2h raise infra/ai_no_balance high', () => {
    const log = ['17:10:00', '17:30:00', '17:55:00'].map(aiLine).join('\n');
    const fs = triage.aiBalanceFindings(log, '2026-12-13', NOW);
    t.assert(fs.length === 1 && fs[0].key === 'infra:ai_no_balance:deepseek' && fs[0].severity === 'high',
      JSON.stringify(fs));
    t.assert(fs[0].evidence.count === 3, JSON.stringify(fs[0].evidence));
  });

  await t.test('triage: AI 402s older than 2h are not a finding', () => {
    const log = ['14:00:00', '14:30:00', '15:00:00'].map(aiLine).join('\n');
    t.assert(triage.aiBalanceFindings(log, '2026-12-13', NOW).length === 0, 'old 402s flagged');
  });

  await t.test('triage: AI 402s right after UTC midnight count in the local day file', () => {
    const now = Date.parse('2026-12-14T01:00:00Z'); // local day 2026-12-13
    const log = ['00:10:00', '00:20:00', '00:50:00'].map(aiLine).join('\n');
    t.assert(triage.aiBalanceFindings(log, '2026-12-13', now).length === 1, 'post-midnight 402s missed');
  });

  await t.test('triage: 3 Claude plan limit 429s in the last 2h raise infra/ai_plan_limit high', () => {
    const planLine = (hms) => `[server.js] [${hms}] [WARN] [AI] Claude CLI ai_failed (429): Claude AI usage limit reached`;
    const fs = triage.aiBalanceFindings(['17:10:00', '17:30:00', '17:55:00'].map(planLine).join('\n'), '2026-12-13', NOW);
    t.assert(fs.length === 1 && fs[0].key === 'infra:ai_plan_limit:claude_plan' && fs[0].severity === 'high',
      JSON.stringify(fs));
  });

  await t.test('triage: fewer than 3 AI 402s is not a finding', () => {
    const log = ['17:30:00', '17:55:00'].map(aiLine).join('\n');
    t.assert(triage.aiBalanceFindings(log, '2026-12-13', NOW).length === 0, 'two 402s flagged');
  });

  await t.test('triage: launcher heartbeat older than 5 min is infra/launcher_down high', () => {
    const fs = triage.infraFindings({ serverUp: true, heartbeat: { ts: iso(NOW - 6 * 60 * 1000) }, nowMs: NOW });
    const f = fs.find((x) => x.key === 'infra:launcher_down');
    t.assert(f && f.severity === 'high', JSON.stringify(fs));
  });
};
