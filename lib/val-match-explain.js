'use strict';

/**
 * val-match-explain.js — display-only AI reading of one Valorant match for the Valorant Lab.
 * Mirror of cs-match-explain: same JSON schema and CLI result handling (reused, not copied); only the prompt
 * differs. The prompt carries every section of the screen so the model crosses data instead of recalling it.
 * Never a bet signal: no stake, no tip.
 */

const { CS_EXPLAIN_SCHEMA, csAnalysisFromCli } = require('./cs-match-explain');

const pctP = p => (p == null ? '?' : `${(p * 100).toFixed(1)}%`);
const num = v => (v == null ? '?' : v);
const small = r => (r && r.small ? ' (amostra pequena, n<5)' : '');
const opt = (v, s) => (v ? s : '');
// R25: real number of finished matches in cache behind the aggregates, never the nominal 15.
const depth = d => d.meta.depth.label;

function header(d, t1, t2) {
  const m = d.match;
  const f = d.freshness || {};
  return [
    `Partida de Valorant: ${t1} vs ${t2}${opt(m.event, ` — ${m.event}`)}${opt(m.stage, ` (${m.stage})`)}`
      + ` — Bo${m.bestOf}${opt(m.startAt, ` — início ${m.startAt}`)}${opt(m.patch, ` — patch ${m.patch}`)}`,
    `Dados VLR: partida lida em ${f.matchAt || '?'}; stats ${t1} ${f.t1StatsAt || '?'},`
      + ` ${t2} ${f.t2StatsAt || '?'}${opt(f.stale, ' (ALGUM DADO COM MAIS DE 7 DIAS)')}`
      + opt(d.pending && d.pending.length, `; ainda buscando: ${(d.pending || []).join(', ')}`),
  ];
}

function marketLines(d, t1, t2) {
  const out = [];
  const o = d.odds || {};
  if (o.pinnacle) {
    out.push(`- Pinnacle ML: ${t1} ${o.pinnacle.t1} / ${t2} ${o.pinnacle.t2};`
      + ` justo sem margem: ${t1} ${pctP(o.fair?.p1)} / ${t2} ${pctP(o.fair?.p2)}`);
  } else out.push('- Sem odd Pinnacle casada.');
  const s = d.markets && d.markets.series;
  if (s) {
    s.handicaps.forEach(h => out.push(`- Handicap de mapas ${t1} ${h.line}: ${h.oddsT1}/${h.oddsT2}`
      + ` (justo ${t1} ${pctP(h.fairT1)})`));
    s.totals.forEach(x => out.push(`- Total de mapas ${x.line}: over ${x.over} / under ${x.under}`
      + ` (justo over ${pctP(x.fairOver)})`));
  }
  const e = d.elo || {};
  out.push(e.available ? `- Elo (independente do mercado): P(${t1}) série ${pctP(e.pTeam1)}`
    + ` (${e.games1} / ${e.games2} jogos no Elo; peso Elo ${(e.eloWeight || 0).toFixed(2)}, o resto é 50%)`
    :`- Elo indisponível (${e.games1 || 0} / ${e.games2 || 0} jogos, abaixo do mínimo): sem chance por mapa.`);
  return out;
}

function poolLines(d, t1, t2) {
  const side = (name, r) => (r && r.n ? `${name} ${r.wins}-${r.n - r.wins} WR ${pctP(r.wr)},`
    + ` ATK ${num(r.atkPct)}% DEF ${num(r.defPct)}%, 1º ATK ${r.atkFirstN}/${r.n},`
    + ` pick ${num(r.pickPct)}% ban ${num(r.banPct)}% (de ${r.vetoN} vetos${opt(r.vetoSmall, ', amostra pequena')})`
    + ` pistol ${num(r.pistolPct)}%${small(r)}` : `${name} sem jogos`);
  return d.pool.rows.map(r => `- ${r.map}: ${side(t1, r.t1)} | ${side(t2, r.t2)}`);
}

function vetoLines(d, t1, t2) {
  const who = s => (s.team === 1 ? t1 : s.team === 2 ? t2 : 'sobra');
  if (d.veto.real.length) return ['', 'Veto real:', ...d.veto.real.map(s => `- ${who(s)} ${s.action} ${s.map}`)];
  if (!d.veto.predicted || !d.veto.predicted.length) return [];
  const extra = s => (s.noHistory ? ' (sem histórico)' : s.pct != null ? ` (${s.pct}%)` : '')
    + opt(s.permanent, ' [permanente]');
  return ['', `Veto previsto (histórico das ${depth(d)}, não oficial):`,
    ...d.veto.predicted.map(s => `- ${who(s)} ${s.action} ${s.map}${extra(s)}`)];
}

function mapLine(m, t1, t2) {
  const l = m.lines;
  const model = l ? `(a) Elo da série → mapa P(${t1}) ${pctP(l.a.pMap)}, rounds ${t1}`
    + ` ${l.a.handicap.mu.toFixed(1)} total ${l.a.total.mu.toFixed(1)};`
    + ` (b) EXPERIMENTAL, não validado: ${pctP(l.b.pMap)} (peso ${l.b.weight.toFixed(2)})` : 'sem chance por mapa';
  const chooser = m.sideChooser ? ` (escolhe ${m.sideChooser === 1 ? t1 : t2})` : '';
  const side = m.t1StartSide ? `${t1} começa ${m.t1StartSide}` : `lado inicial desconhecido${chooser}`;
  const pinItems = m.pinnacle ? m.pinnacle.handicaps.map(h => `hcp ${h.line} ${h.oddsT1}/${h.oddsT2}`)
    .concat(m.pinnacle.totals.map(x => `total ${x.line} ${x.over}/${x.under}`)) : [];
  const pin = opt(pinItems.length, `; Pinnacle mapa: ${pinItems.join(', ')}`);
  return `- Mapa ${m.pos} ${m.map}: ${model}; ${side}${pin}`;
}

function agentLine(name, ag) {
  const change = c => `${c.in}${opt(c.out, ` no lugar de ${c.out}`)}`;
  const comps = Object.entries(ag || {}).map(([map, a]) => `${map}: ${a.topComp.agents.join('/')}`
    + ` (${a.topComp.times}x)${opt(a.changes.length, ` mudanças ${a.changes.map(change).join(', ')}`)}`);
  return comps.length ? [`- Comps ${name}: ${comps.join('; ')}`] : [];
}

function economyLine(name, eco, label) {
  const ec = eco && eco.all;
  if (!ec) return [];
  return [`- Economia ${name} (${label}): pistol ${ec.pistolW}/${ec.pistolP} (${num(ec.pistolPct)}%),`
    + ` conversão pós-pistol ${pctP(ec.convPct)}, eco ${num(ec.ecoPct)}% half ${num(ec.halfPct)}%`
    + ` full ${num(ec.fullPct)}%${small(ec)}`];
}

function playerLines(name, pl) {
  if (!pl) return [];
  const row = p => `${p.name} (n${p.n}) rating ${num(p.rating)} ACS ${num(p.acs)} KAST ${num(p.kast)}`
    + ` ADR ${num(p.adr)} FK-FD ${num(p.fkfd)}`;
  return [`- Jogadores ${name}: ${pl.players.map(row).join('; ')}`,
    ...pl.rosterAlert.map(a => `  ⚠ elenco: ${a.name} ${a.kind === 'not_in_roster'
      ? 'jogou recente sem estar no elenco' : 'no elenco sem jogos recentes'}`)];
}

function formLine(name, f) {
  if (!f) return [];
  return [`- Forma ${name}: ${f.wl.w}-${f.wl.l} (margem média ${num(f.avgMargin)} rounds/mapa): `
    + f.series.map(s => `${s.date || '?'} vs ${s.opp || '?'} ${s.score || '?'}`).join(', ')];
}

function teamLines(d, t1, t2) {
  const out = [];
  for (const [name, k] of [[t1, 't1'], [t2, 't2']]) {
    out.push(...agentLine(name, d.agents[k]), ...economyLine(name, d.economy[k], depth(d)),
      ...playerLines(name, d.players[k]), ...formLine(name, d.form[k]));
  }
  const h2h = d.h2h.map(h => `${h.date || '?'} ${h.winner} ${h.score}`).join(', ');
  out.push(`- Confronto direto: ${h2h || 'nenhum'}`);
  const recent = (name, rows) => `${name} ${(rows || []).slice(0, 5)
    .map(g => `${g.score}${opt(g.oldPatch, '*')}`).join(' ') || 'sem jogos'}`;
  for (const [map, h] of Object.entries(d.mapHistory || {})) {
    out.push(`- Histórico ${map}: ${recent(t1, h.t1)} | ${recent(t2, h.t2)}`);
  }
  return out;
}

/**
 * @param {object} d  buildValMatchPayload output
 * @param {{selectedMaps?: string[]}} opts
 */
function buildValExplainPrompt(d, { selectedMaps = [] } = {}) {
  const t1 = d.match.team1.name || 'Time 1';
  const t2 = d.match.team2.name || 'Time 2';
  const lines = [...header(d, t1, t2), '', 'Mercado e modelo:', ...marketLines(d, t1, t2)];
  if (d.pool && d.pool.rows.length) {
    lines.push('', `Pool de mapas (${d.pool.window.from} a ${d.pool.window.to}; pick/ban/pistol = ${depth(d)}):`,
      ...poolLines(d, t1, t2));
  }
  lines.push(...vetoLines(d, t1, t2));
  if (selectedMaps.length) lines.push(`Usuário marcou os mapas escolhidos: ${selectedMaps.join(', ')}`);
  if (d.maps.length) lines.push('', 'Mapas:', ...d.maps.map(m => mapLine(m, t1, t2)));
  lines.push('', 'Times:', ...teamLines(d, t1, t2));
  lines.push('', 'Você é um analista de Valorant. Cruze os dados acima: forma, confronto direto, força por mapa e'
    + ' lado, comps, economia, jogadores e onde eles concordam ou discordam do preço justo da Pinnacle. A chance'
    + ' (b) "Elo ajustado pelo mapa" é experimental e não validada: use só como indício, sempre ao lado da (a).'
    + ' Use só estes dados; quando faltar dado ou a amostra for pequena (n<5, marcada), diga em "gaps" em vez de'
    + ' completar com memória. "*" no histórico = patch anterior ao atual. Responda em PT-BR, 1-3 frases por'
    + ' campo; em "maps", um item por mapa provável (os escolhidos, se marcados).'
    + ' NÃO sugira valor de aposta, stake nem diga "aposte".');
  return lines.join('\n');
}

async function explainVal(prompt) {
  const { runClaudeCli } = require('./claude-cli');
  return csAnalysisFromCli(await runClaudeCli({ prompt, schema: CS_EXPLAIN_SCHEMA,
    system: 'Você é um analista de Valorant. Responda só o JSON pedido.' }));
}

module.exports = { VAL_EXPLAIN_SCHEMA: CS_EXPLAIN_SCHEMA, buildValExplainPrompt, explainVal };
