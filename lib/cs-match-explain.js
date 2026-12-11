'use strict';
/**
 * cs-match-explain.js — display-only AI reading of one CS match for the CS Lab.
 * The prompt carries every number the screen shows (market, Elo, map pool, form, H2H, per-map history) so the
 * model crosses data instead of recalling it. Never a bet signal: no stake, no tip.
 */
const CS_EXPLAIN_MODEL = 'claude-opus-5-5';
const TEXT_KEYS = ['overview', 'series', 'market', 'gaps', 'verdict'];

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['overview', 'series', 'maps', 'market', 'gaps', 'verdict'],
  properties: {
    overview: { type: 'string' },
    series: { type: 'string' },
    maps: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['map', 'read'],
      properties: { map: { type: 'string' }, read: { type: 'string' } } } },
    market: { type: 'string' },
    gaps: { type: 'string' },
    verdict: { type: 'string' },
  },
};

const pct = p => `${(p * 100).toFixed(1)}%`;
const day = iso => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '?');
const small = r => (r && r.small_sample ? ' (amostra pequena)' : '');

function marketLines(d, t1, t2, bookOdds) {
  const out = [];
  const o = d.odds;
  if (o && o.pinnacle) {
    out.push(`- Pinnacle: ${t1} ${o.pinnacle.t1} / ${t2} ${o.pinnacle.t2}; justo sem margem: ${t1} ${pct(o.fair.p1)}`
      + ` / ${t2} ${pct(o.fair.p2)}`);
  }
  if (o && o.auge) out.push(`- auge.bet: ${t1} ${o.auge.t1} / ${t2} ${o.auge.t2}`);
  if (bookOdds) out.push(`- odd informada pelo usuário para ${t1}: ${bookOdds}`);
  if (d.elo) {
    out.push(`- Elo: P(${t1}) ${pct(d.elo.pTeam1)}; rating ${d.elo.ratingTeam1} vs ${d.elo.ratingTeam2}`
      + (d.elo.gamesTeam1 != null ? ` (${d.elo.gamesTeam1} / ${d.elo.gamesTeam2} jogos)` : ''));
  }
  return out;
}

function poolLines(d, t1, t2) {
  const team = (name, r) => (r ? `${name} ${r.wins}-${r.losses} (${r.winPct}%), pick ${r.pickPct}% ban ${r.banPct}%,`
    + ` CT ${r.ctRoundPct}% T ${r.tRoundPct}% pistol ${r.pistolPct}%${small(r)}` : `${name} não jogou`);
  return (d.pool || []).map(p => `- ${p.map}: ${team(t1, p.t1)} | ${team(t2, p.t2)}`
    + (p.side ? ` | lado no geral CT ${p.side.ctRoundPct}%` : ''));
}

function seriesLine(s) {
  const maps = s.maps.map(m => `${m.map} ${m.rf}-${m.ra}`).join(', ');
  return `${day(s.end)} vs ${s.oppName} (${s.event || '?'}) ${s.mapsWon}-${s.mapsLost} [${maps}]`;
}

function historyLines(h, t1, t2) {
  const out = [`Histórico HLTV (${h.months} meses; séries = mapas vs mesmo adversário+evento):`];
  for (const [name, f, cov] of [[t1, h.form.t1, h.coverage.t1], [t2, h.form.t2, h.coverage.t2]]) {
    if (!cov && !f.series.length) { out.push(`- ${name}: sem histórico coletado`); continue; }
    out.push(`- Forma ${name}: ${f.w}-${f.l} nas últimas ${f.series.length} séries (Bo1 ${f.bo1.w}-${f.bo1.l},`
      + ` Bo3+ ${f.bo3.w}-${f.bo3.l})${cov ? '' : ' — parcial, só como adversário'}`);
    f.series.forEach(s => out.push(`  · ${seriesLine(s)}`));
  }
  out.push(h.h2h.length ? `- Confronto direto (placar do ponto de vista de ${t1}):` : '- Confronto direto: nenhum');
  h.h2h.forEach(s => out.push(`  · ${seriesLine(s)}`));
  for (const [map, m] of Object.entries(h.maps)) {
    const side = (name, r) => (r && r.n ? `${name} n=${r.n}, rounds/mapa ${r.avgTotal}, OT ${r.otPct}%,`
      + ` saldo ${r.avgMargin}${small(r)}` : `${name} sem jogos`);
    const h2h = m.h2h.length ? `; h2h ${m.h2h.map(x => `${day(x.playedOn)} ${x.rf}-${x.ra}`).join(', ')}` : '';
    out.push(`- ${map}: ${side(t1, m.t1)} | ${side(t2, m.t2)}${h2h}`);
  }
  return out;
}

/**
 * @param {object} d  /api/cs-match-maps payload, or { match: {team1, team2}, elo } for typed teams.
 * @param {{selectedMaps?: string[], bookOdds?: number|null}} opts
 */
function buildCsExplainPrompt(d, { selectedMaps = [], bookOdds = null } = {}) {
  const m = d.match;
  const t1 = m.team1 || 'Time 1';
  const t2 = m.team2 || 'Time 2';
  const lines = [`Partida de CS2: ${t1} vs ${t2}`
    + (m.event ? ` — ${m.event}` : '') + (m.bestOf ? ` — Bo${m.bestOf}` : '')
    + (m.bestOf ? (m.isLan ? ' LAN' : ' online') : '') + (m.startAt ? ` — início ${m.startAt}` : '')];
  if (d.collectedAt) lines.push(`Dados coletados em ${d.collectedAt}${d.stale ? ' (DESATUALIZADOS)' : ''}.`);
  lines.push('', 'Mercado e modelo:', ...marketLines(d, t1, t2, bookOdds));
  if (d.veto && d.veto.length) {
    lines.push('', 'Veto real:', ...d.veto.map(v => `- ${typeof v === 'string' ? v : v.text}`));
  } else if (d.vetoSim && d.vetoSim.length) {
    lines.push('', 'Simulação de veto da HLTV:', ...d.vetoSim.map(v => `- ${v.text} (${v.pct}%)`));
  }
  if (selectedMaps.length) lines.push(`Usuário marcou os mapas escolhidos: ${selectedMaps.join(', ')}`);
  if (d.pool && d.pool.length) lines.push('', 'Pool de mapas (últimos 3 meses):', ...poolLines(d, t1, t2));
  if (d.history) lines.push('', ...historyLines(d.history, t1, t2));
  if (!d.pool && !d.history) lines.push('', 'Partida sem dados HLTV coletados: só mercado e Elo disponíveis.');
  lines.push('', 'Você é um analista de Counter-Strike. Cruze os dados acima: forma, confronto direto, força por'
    + ' mapa e lado, e onde eles concordam ou discordam do preço justo da Pinnacle. Use só estes dados; quando'
    + ' faltar dado ou a amostra for pequena, diga em "gaps" em vez de completar com memória. Responda em PT-BR,'
    + ' 1-3 frases por campo; em "maps", um item por mapa provável (os escolhidos, se marcados).'
    + ' NÃO sugira valor de aposta nem diga "aposte".');
  return lines.join('\n');
}

function parseCsExplain(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj;
  try { obj = JSON.parse(m[0]); } catch (_) { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const k of TEXT_KEYS) out[k] = typeof obj[k] === 'string' ? obj[k] : '';
  out.maps = Array.isArray(obj.maps) ? obj.maps.filter(x => x && typeof x.map === 'string')
    .map(x => ({ map: x.map, read: typeof x.read === 'string' ? x.read : '' })) : [];
  if (!TEXT_KEYS.some(k => out[k].trim()) && !out.maps.length) return null;
  return out;
}

/**
 * Runs through the local Claude Code CLI so the reading uses the user's own Claude plan login (no API key).
 * No tools, no saved session, cwd in the temp dir so the repo's CLAUDE.md is not loaded.
 */
function claudeCliArgs() {
  return ['-p', '--model', CS_EXPLAIN_MODEL, '--effort', 'medium', '--tools', '', '--output-format', 'json',
    '--json-schema', JSON.stringify(SCHEMA), '--no-session-persistence', '--strict-mcp-config',
    '--setting-sources', 'project',
    '--system-prompt', 'Você é um analista de Counter-Strike. Responda só o JSON pedido.'];
}

/** @returns {{analysis?: object, model?: string, error?: 'ai_auth'|'ai_failed', detail?: string}} */
function readCliResult(stdout) {
  let d;
  try { d = JSON.parse(stdout); } catch (_) { return { error: 'ai_failed', detail: String(stdout).slice(0, 200) }; }
  if (d.is_error) {
    const msg = String(d.result || '');
    return { error: /log ?in|authenticat/i.test(msg) ? 'ai_auth' : 'ai_failed', detail: msg.slice(0, 200) };
  }
  const analysis = d.structured_output ? parseCsExplain(JSON.stringify(d.structured_output)) : parseCsExplain(d.result);
  if (!analysis) return { error: 'ai_failed', detail: String(d.result || '').slice(0, 200) };
  return { analysis, model: Object.keys(d.modelUsage || {})[0] || CS_EXPLAIN_MODEL };
}

const CLI_TIMEOUT_MS = 180000;

function runClaudeCli(prompt) {
  const { spawn } = require('child_process');
  const os = require('os');
  return new Promise((resolve) => {
    const child = spawn(process.env.CLAUDE_CLI || 'claude', claudeCliArgs(), { cwd: os.tmpdir(), windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), CLI_TIMEOUT_MS);
    child.stdout.on('data', (b) => { out += b; });
    child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: 'ai_unavailable', detail: e.message }); });
    child.on('close', () => {
      clearTimeout(timer);
      const r = readCliResult(out);
      resolve(r.error && !out ? { error: 'ai_failed', detail: err.slice(0, 200) || 'timeout' } : r);
    });
    child.stdin.end(prompt);
  });
}

module.exports = { CS_EXPLAIN_MODEL, buildCsExplainPrompt, parseCsExplain, claudeCliArgs, readCliResult, runClaudeCli };
