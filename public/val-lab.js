'use strict';

/**
 * val-lab.js — Valorant Lab screen on /edge (display-only reading of /api/val-*: VLR on demand + Pinnacle + Elo).
 * Uses the page globals el, csWhen, csPct, csDay, aiErrMsg (via csExplain), oddsFairLines and csExplain.
 * VLR strings (team/player names) only ever reach the DOM as text nodes through el().
 */

const VAL_POLL_MS = 3000;
const VAL_POLL_MAX_MS = 180000;
const VAL_SMALL_N = 5;
const VAL_DAYS = [[30, '30d'], [90, '90d'], [180, '6m']];
const VAL_EXPERIMENTAL = 'experimental · não validado';

const valState = {
  matchId: null, days: 90, maps: [], seq: 0, timer: null, startedAt: 0, refreshAt: 0,
  aiOut: null, weekLoaded: false, prefetchTimer: null,
};

const valP = (p) => (p == null ? '—' : `${(p * 100).toFixed(1)}%`);
const valNum = (x, k) => (x == null ? '—' : x.toFixed(k));
const valSigned = (x) => (x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(1)}`);
const valSmall = (n) => (n < VAL_SMALL_N ? ' ⚠' : '');
const valName = (d, n) => (n === 1 ? d.match.team1.name : n === 2 ? d.match.team2.name : null) || `Time ${n}`;
const valAgeMin = (min) => (min < 60 ? `${min} min`
  : min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} d`);
const valAge = (iso) => (iso ? valAgeMin(Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000))) : 'nunca');

function toggleValLab(force) {
  const lab = document.getElementById('valLab');
  const open = typeof force === 'boolean' ? force : !lab.classList.contains('open');
  lab.classList.toggle('open', open);
  document.getElementById('valLabBtn').classList.toggle('primary', open);
  if (!open) {
    clearTimeout(valState.timer);
    valState.seq++;
    return;
  }
  toggleDraftLab(false);
  toggleDotaLab(false);
  toggleCsLab(false);
  if (!valState.weekLoaded) valLoadWeek();
  if (valState.matchId) valOpenMatch(valState.matchId);
}

// ── week list + prefetch ──
async function valLoadWeek() {
  const list = document.getElementById('valWeekList');
  const note = document.getElementById('valWeekNote');
  valState.weekLoaded = true;
  note.textContent = 'carregando partidas (VLR + Pinnacle)…';
  try {
    const d = await (await fetch('/api/val-week-matches')).json();
    if (!d.ok) {
      note.textContent = 'Falha ao carregar a semana.';
      valState.weekLoaded = false;
      return;
    }
    list.replaceChildren(...d.matches.map(valWeekItem));
    note.textContent = d.matches.length ? '' : 'Nenhuma partida de Valorant com odd na Pinnacle nos próximos 7 dias.';
  } catch (e) {
    note.textContent = 'Falha ao carregar a semana: ' + e.message;
    valState.weekLoaded = false;
  }
}

function valWeekItem(m) {
  const fair = m.odds && m.odds.fair ? ` · justo ${valP(m.odds.fair.p1)}/${valP(m.odds.fair.p2)}` : '';
  const price = m.odds ? `Pinnacle ${m.odds.t1}/${m.odds.t2}${fair}` : 'sem odd pré-jogo (já começou)';
  const item = el('div', { class: 'csw-item', 'data-id': m.matchId },
    el('span', { class: 'csw-when' }, m.live ? '🔴 AO VIVO' : csWhen(m.startAt)),
    el('b', {}, m.team1), ' vs ', el('b', {}, m.team2),
    el('span', { class: 'dl-gp-note' }, `${m.bestOf ? 'Bo' + m.bestOf : ''}${m.hasVeto ? ' · veto ✓' : ''}`),
    el('span', { class: 'dl-gp-note' }, price),
    el('span', { class: 'csw-event' },
      `${m.event || ''} · ${m.ageMin == null ? 'não carregado' : 'dados há ' + valAgeMin(m.ageMin)}`));
  item.onclick = () => valOpenMatch(m.matchId);
  return item;
}

const valProgressText = (p) => (p.breakerOpen ? 'VLR indisponível, tente mais tarde'
  : `${p.done}/${p.done + p.queued}${p.failed ? ` · ${p.failed} falhas` : ''}${p.queued ? '' : ' ✓'}`);

async function valPrefetch() {
  const note = document.getElementById('valPrefetchNote');
  note.textContent = 'enfileirando…';
  try {
    const d = await (await fetch('/api/val-prefetch-week', { method: 'POST' })).json();
    if (!d.ok) {
      note.textContent = 'falha ao enfileirar';
      return;
    }
    valPrefetchPoll();
  } catch (e) { note.textContent = 'falha: ' + e.message; }
}

async function valPrefetchPoll() {
  clearTimeout(valState.prefetchTimer);
  const note = document.getElementById('valPrefetchNote');
  try {
    const p = await (await fetch('/api/val-prefetch-progress')).json();
    note.textContent = valProgressText(p);
    if (p.breakerOpen || p.queued === 0) return;
  } catch (e) {
    note.textContent = 'falha: ' + e.message;
    return;
  }
  valState.prefetchTimer = setTimeout(valPrefetchPoll, VAL_POLL_MS);
}

// ── match: fetch + progressive re-poll ──
function valOpenMatch(id, days) {
  if (id !== valState.matchId) {
    valState.maps = [];
    valState.aiOut = null;
    valState.refreshAt = 0;
  }
  valState.matchId = id;
  if (days) valState.days = days;
  valState.startedAt = Date.now();
  document.querySelectorAll('#valWeekList .csw-item')
    .forEach(n => n.classList.toggle('active', n.dataset.id === String(id)));
  document.getElementById('valMatchView').textContent = 'carregando…';
  return valFetchMatch(++valState.seq);
}

// R26: sections whose VLR page failed are not polled again for 10 min; they are named instead of "carregando".
function valStatusText(pending, progress, breaker, polling, refreshing, failed) {
  const gone = failed.length ? `indisponível no VLR: ${failed.join(', ')}` : '';
  return [valQueueText(pending, progress, breaker, polling, refreshing), gone].filter(Boolean).join(' · ');
}

function valQueueText(pending, progress, breaker, polling, refreshing) {
  if (breaker && (pending.length || refreshing)) return 'VLR indisponível, tente mais tarde.';
  if (!pending.length && !refreshing) return '';
  const what = pending.length ? `${pending.length} pendentes (${pending.join(', ')})` : 'veto';
  if (!polling) return `⚠ VLR não terminou em 3 min (${what}) — dados incompletos; reabra a partida.`;
  return `atualizando VLR… ${what} · fila ${progress.done}/${progress.done + progress.queued}`;
}

async function valFetchMatch(seq) {
  clearTimeout(valState.timer);
  const root = document.getElementById('valMatchView');
  const q = `match_id=${encodeURIComponent(valState.matchId)}&days=${valState.days}`
    + (valState.maps.length ? '&maps=' + encodeURIComponent(valState.maps.join(',')) : '');
  let d;
  try {
    d = await (await fetch('/api/val-match?' + q)).json();
  } catch (e) {
    if (seq === valState.seq) root.textContent = 'Falha: ' + e.message;
    return;
  }
  if (seq !== valState.seq) return;
  const pending = d.pending || [];
  const progress = d.progress || { queued: 0, done: 0, failed: 0, breakerOpen: false };
  const breaker = !!progress.breakerOpen;
  if (valState.refreshAt && d.ok && Date.parse(d.freshness.matchAt) >= valState.refreshAt) valState.refreshAt = 0;
  const expired = Date.now() - valState.startedAt > VAL_POLL_MAX_MS;
  const poll = (pending.length > 0 || !!valState.refreshAt) && !breaker && !expired;
  const status = valStatusText(pending, progress, breaker, poll, !!valState.refreshAt, d.failed || []);
  if (!poll) valState.refreshAt = 0;
  if (d.ok) valRenderMatch(root, d, status);
  else if (d.error !== 'match_not_found') root.textContent = 'Falha ao montar a partida.';
  else if (!pending.length && !breaker) root.textContent = 'Partida não encontrada no VLR.';
  else root.textContent = breaker ? status : `carregando… ${status}`;
  if (poll) valState.timer = setTimeout(() => valFetchMatch(seq), VAL_POLL_MS);
}

async function valRefreshVeto(btn) {
  btn.disabled = true;
  try {
    const d = await (await fetch('/api/val-match-refresh', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ match_id: valState.matchId }) })).json();
    if (!d.ok) {
      btn.textContent = 'falha ao atualizar — tentar de novo';
      btn.disabled = false;
      return;
    }
    // the user may have closed the Lab while the POST was in flight; reopening resumes the match anyway
    if (!document.getElementById('valLab').classList.contains('open')) return;
    valState.refreshAt = Date.now();
    valState.startedAt = Date.now();
    valFetchMatch(++valState.seq);
  } catch (e) {
    btn.textContent = 'falha: ' + e.message;
    btn.disabled = false;
  }
}

// ── match: render (sections in the spec's order) ──
function valRenderMatch(root, d, status) {
  root.replaceChildren(valHeader(d, status), valPoolSection(d), valVetoSection(d), valMapsSection(d),
    valEconomySection(d), valPlayersSection(d), valFormSection(d),
    el('div', { class: 'dl-gp-note' }, 'VLR.gg · ⚠ = menos de 5 mapas/partidas · display-only, não é sinal de aposta'));
}

function valHeader(d, status) {
  const m = d.match;
  const t1 = valName(d, 1);
  const t2 = valName(d, 2);
  const head = el('div', { class: 'csw-head' });
  head.appendChild(el('div', {}, el('b', {}, `${t1} vs ${t2}`),
    `  ·  ${m.event || ''}${m.stage ? ' — ' + m.stage : ''}  ·  ${m.startAt ? csWhen(m.startAt) : 'horário ?'}`,
    `  ·  Bo${m.bestOf}${m.patch ? '  ·  patch ' + m.patch : ''}`,
    m.status !== 'upcoming' ? `  ·  ${m.status}${m.score ? ' ' + m.score : ''}` : '',
    '  ', el('a', { href: m.url, target: '_blank', rel: 'noopener' }, 'VLR ↗')));
  const pin = oddsFairLines(d.odds, t1, t2);
  if (pin.length) head.append(...pin);
  else head.appendChild(el('div', { class: 'dl-gp-note' }, 'Pinnacle: sem linha agora.'));
  head.appendChild(valEloLine(d, t1));
  head.append(...valSeriesMarkets(d, t1, t2));
  const f = d.freshness;
  head.appendChild(el('div', { class: 'dl-gp-note' },
    `dados VLR: partida há ${valAge(f.matchAt)} · stats ${t1} há ${valAge(f.t1StatsAt)}`
    + ` · stats ${t2} há ${valAge(f.t2StatsAt)}`));
  if (f.stale) {
    head.appendChild(el('div', { class: 'dl-gp-warn' }, '⚠ dados com mais de 7 dias — podem estar desatualizados.'));
  }
  if (status) head.appendChild(el('div', { class: 'dl-gp-warn' }, status));
  head.append(...valRosterAlerts(d));
  head.appendChild(valActions(d));
  return head;
}

// R22: (a) is the series Elo with its own weight as confidence; without Elo the map numbers are hidden, not 50%.
function valEloLine(d, t1) {
  const e = d.elo;
  if (!e.available) {
    return el('div', { class: 'dl-gp-warn' }, 'Elo indisponível (poucos jogos) — chance por mapa e linhas ocultas.');
  }
  return el('div', {}, `Elo da série: ${t1} ${valP(e.pTeam1)}`, el('span', { class: 'dl-gp-note' },
    `  (peso Elo ${Math.round(e.eloWeight * 100)}% · ${e.games1} / ${e.games2} jogos no Elo; o resto é 50%)`));
}

const valHandicapText = (h, t1, t2) => `${t1} ${valSigned(h.line)} @${h.oddsT1} / ${t2} ${valSigned(-h.line)}`
  + ` @${h.oddsT2} · justo ${t1} ${valP(h.fairT1)}`;
const valTotalText = (t) => `${t.line}: over @${t.over} / under @${t.under} · justo over ${valP(t.fairOver)}`;
// R24: lib/val-odds puts the main line first (main:true); any other line shown is an alternate, never "the" line.
const valAlt = (l) => (l.main ? '' : ' (alt)');
const valAltClass = (l) => (l.main ? '' : 'val-old');

function valSeriesMarkets(d, t1, t2) {
  const s = d.markets && d.markets.series;
  if (!s) return [];
  return [
    ...s.handicaps.slice(0, 3).map(h => el('div', { class: 'dl-gp-note' }, `Handicap de mapas${valAlt(h)}: `
      + valHandicapText(h, t1, t2))),
    ...s.totals.slice(0, 3).map(t => el('div', { class: 'dl-gp-note' },
      `Total de mapas${valAlt(t)} ` + valTotalText(t))),
  ];
}

function valRosterAlerts(d) {
  const out = [];
  [[1, d.players.t1], [2, d.players.t2]].forEach(([n, p]) => (p ? p.rosterAlert : []).forEach(a => {
    out.push(el('div', { class: 'dl-gp-warn' }, `⚠ Elenco ${valName(d, n)}: ${a.name} `
      + (a.kind === 'not_in_roster' ? 'jogou 2+ das últimas 3 séries sem estar no elenco atual'
        : 'está no elenco atual sem jogar as últimas 3 séries')));
  }));
  return out;
}

function valActions(d) {
  const wrap = el('div', { class: 'dl-gp-ai' });
  if (d.match.status !== 'finished') {
    const b = el('button', { class: 'dl-ai-btn', style: 'margin-right:6px' }, '🔄 Atualizar veto');
    b.onclick = () => valRefreshVeto(b);
    wrap.appendChild(b);
  }
  // the AI output node survives re-polls of the same match, so a reading in flight is not wiped
  if (!valState.aiOut) valState.aiOut = el('div', { class: 'dl-ai-out' });
  const out = valState.aiOut;
  const ai = el('button', { class: 'dl-ai-btn' }, '🤖 Análise da IA (série e mapas)');
  ai.onclick = () => csExplain(ai, out, { match_id: d.match.matchId, days: valState.days,
    maps: d.maps.map(x => x.map) }, '/api/val-match-explain');
  wrap.append(ai, out);
  return wrap;
}

// ── pool ──
const VAL_POOL_COLS = [
  ['J', r => String(r.n)], ['V-D', r => `${r.wins}-${r.n - r.wins}`], ['WR', r => valP(r.wr)],
  ['ATK%', r => csPct(r.atkPct)], ['DEF%', r => csPct(r.defPct)], ['1º ATK', r => `${r.atkFirstN}/${r.n}`],
  ['WR 1ºATK', r => valP(r.atkFirstWr)], ['WR 1ºDEF', r => valP(r.defFirstWr)],
  ['Pick', r => valVetoPct(r.pickPct, r)], ['Ban', r => valVetoPct(r.banPct, r)], ['Pistol', r => csPct(r.pistolPct)],
];

// R25: pick/ban % shows how many of the team's vetos it comes from; under 5 vetos is flagged like small maps.
function valVetoPct(v, r) {
  return `${csPct(v)} (n${r.vetoN})${r.vetoSmall ? ' ⚠' : ''}`;
}

function valDaysChips(d) {
  const chips = el('div', { class: 'csw-chips' }, el('span', { class: 'dl-gp-note' }, 'Janela: '));
  VAL_DAYS.forEach(([days, label]) => {
    const b = el('button', { class: 'csw-chip' + (valState.days === days ? ' on' : '') }, label);
    b.onclick = () => valOpenMatch(d.match.matchId, days);
    chips.appendChild(b);
  });
  return chips;
}

function valPoolTable(d) {
  const table = el('table', { class: 'csw-table' });
  table.appendChild(el('tr', {}, el('th', { class: 'map' }, 'Mapa'), el('th', { class: 'map' }, 'Time'),
    ...VAL_POOL_COLS.map(([h]) => el('th', {}, h)), el('th', {}, 'histórico'), el('th', {}, 'patch')));
  for (const row of d.pool.rows) {
    [1, 2].forEach(n => {
      const r = row[`t${n}`];
      const hist = row.history[`t${n}`];
      const old = r.oldPatchShare ? `antigo ${valP(r.oldPatchShare)}` : '';
      table.appendChild(el('tr', {}, el('td', { class: 'map' }, n === 1 ? row.map : ''),
        el('td', { class: `t${n}` }, valName(d, n) + valSmall(r.n)),
        ...VAL_POOL_COLS.map(([, f]) => el('td', {}, f(r))),
        el('td', {}, hist.played ? `${hist.played}J ${valP(hist.wr)}` : '—'),
        el('td', { class: old ? 'csw-bad' : '' }, old)));
    });
  }
  return table;
}

function valPoolSection(d) {
  const p = d.pool;
  if (!p) return el('div', { class: 'dl-gp-warn' }, 'Pool de mapas: time ainda indefinido (TBD).');
  const wrap = el('div', {}, valDaysChips(d), el('div', { class: 'dl-gp-note' },
    `Pool de mapas ${csDay(p.window.from)} → ${csDay(p.window.to)}`
    + `${p.currentPatch ? ' · patch atual ' + p.currentPatch : ''}`
    + ` · pick/ban/pistol: ${d.meta.depth.label} · histórico = todo o histórico VLR`));
  if (!p.rows.length) wrap.appendChild(el('div', { class: 'dl-gp-warn' }, 'Sem mapas no cache ainda.'));
  else wrap.appendChild(valPoolTable(d));
  return wrap;
}

// ── veto ──
// R16: "remains" has no acting team → "sobra"; a team without veto history shows "sem histórico", never 0%.
function valVetoStep(d, s, predicted) {
  if (s.action === 'remains') return `${s.map} sobra`;
  let txt = `${s.team ? valName(d, s.team) : '?'} ${s.action} ${s.map}`;
  if (predicted) txt += s.noHistory || s.pct == null ? ' (sem histórico)' : ` (${s.pct}%)`;
  if (s.permanent) txt += ' [permanente]';
  return txt;
}

function valVetoSection(d) {
  if (d.veto.real.length) {
    return el('div', { class: 'dl-gp-note' }, 'Veto: ' + d.veto.real.map(s => valVetoStep(d, s, false)).join(' · '));
  }
  const pred = d.veto.predicted || [];
  if (!pred.length) return el('div', { class: 'dl-gp-note' }, 'Previsão de veto: sem vetos no cache destes times.');
  return el('div', { class: 'dl-gp-note' },
    `Previsão de veto (${d.meta.depth.label}): ` + pred.map(s => valVetoStep(d, s, true)).join(' → '));
}

// ── map cards ──
function valMapChips(d) {
  const chips = el('div', { class: 'csw-chips' });
  d.pool.rows.forEach(r => {
    const on = valState.maps.includes(r.map);
    const b = el('button', { class: 'csw-chip' + (on ? ' on' : '') }, r.map);
    b.onclick = () => {
      valState.maps = on ? valState.maps.filter(x => x !== r.map) : [...valState.maps, r.map].slice(-d.match.bestOf);
      valFetchMatch(++valState.seq);
    };
    chips.appendChild(b);
  });
  return chips;
}

function valSideLines(d, m) {
  const t1 = valName(d, 1);
  const t2 = valName(d, 2);
  if (m.t1StartSide) return [el('div', {}, `${t1} começou no ${m.t1StartSide === 'atk' ? 'ATK' : 'DEF'}`)];
  return (m.sideScenarios || []).map(x => el('div', { class: 'dl-gp-note' }, x.t1Start === 'atk'
    ? `se ${t1} começa ATK: ${t1} ATK ${csPct(x.t1AtkPct)} vs ${t2} DEF ${csPct(x.t2DefPct)}`
    : `se ${t1} começa DEF: ${t1} DEF ${csPct(x.t1DefPct)} vs ${t2} ATK ${csPct(x.t2AtkPct)}`));
}

function valLineNodes(t1, l) {
  return [el('div', {}, `P(${t1}) ${valP(l.pMap)}`), el('div', { class: 'dl-gp-note' },
    `saldo rounds ${t1} ${valSigned(l.handicap.mu)} (σ ${valNum(l.handicap.sigma, 1)})`
    + ` · total ${valNum(l.total.mu, 1)}`)];
}

// (b) is never shown alone: it always sits next to (a) with its experimental badge.
function valAbLines(d, m) {
  const t1 = valName(d, 1);
  if (!m.lines) return el('div', { class: 'dl-gp-note' }, 'Elo indisponível (poucos jogos) — sem chance nem linha.');
  return el('div', { class: 'val-ab' },
    el('div', {}, el('b', {}, '(a) Elo da série'), el('span', { class: 'val-badge' }, 'igual em todos os mapas'),
      ...valLineNodes(t1, m.lines.a)),
    el('div', {}, el('b', {}, '(b) Elo ajustado pelo mapa'), el('span', { class: 'val-badge' }, VAL_EXPERIMENTAL),
      ...valLineNodes(t1, m.lines.b),
      el('div', { class: 'dl-gp-note' }, `peso do mapa ${Math.round(m.lines.b.weight * 100)}%`)));
}

function valPinMapLines(m, t1, t2) {
  const pm = m.pinnacle;
  if (!pm) return [el('div', { class: 'dl-gp-note' }, 'Pinnacle do mapa: sem linha')];
  return [
    ...pm.handicaps.slice(0, 2).map(h => el('div', { class: valAltClass(h) },
      `Pinnacle handicap rounds${valAlt(h)}: ` + valHandicapText(h, t1, t2))),
    ...pm.totals.slice(0, 2).map(t => el('div', { class: valAltClass(t) },
      `Pinnacle total rounds${valAlt(t)} ` + valTotalText(t))),
  ];
}

function valTeamMapLine(d, map, n) {
  const row = d.pool && d.pool.rows.find(r => r.map === map);
  const r = row && row[`t${n}`];
  const name = valName(d, n);
  if (!r || !r.n) return el('div', {}, `${name}: sem mapas na janela`);
  return el('div', {}, `${name}${valSmall(r.n)}: ${r.n}J ${r.wins}-${r.n - r.wins} · WR ${valP(r.wr)}`
    + ` · ATK ${csPct(r.atkPct)} · DEF ${csPct(r.defPct)} · pistol ${csPct(r.pistolPct)}`);
}

function valAgentLines(d, map, n) {
  const v = d.agents[`t${n}`] && d.agents[`t${n}`][map];
  if (!v) return [];
  return [
    el('div', { class: 'dl-gp-note' }, `${valName(d, n)} comp: ${v.topComp.agents.join(', ')} (${v.topComp.times}x)`),
    ...v.changes.map(c => el('div', { class: 'csw-bad' },
      `  ↻ ${c.in}${c.out ? ' no lugar de ' + c.out : ''} (${c.inLast3}/3 últimas)`)),
  ];
}

// convPct is 0-1 (R19); every other *Pct is already 0-100.
const valEconText = (e) => `pistol ${e.pistolW}/${e.pistolP} (${csPct(e.pistolPct)}) · conv. ${valP(e.convPct)}`
  + ` · eco ${csPct(e.ecoPct)} · half ${csPct(e.halfPct)} · full ${csPct(e.fullPct)}${e.small ? ' ⚠' : ''}`;

function valMapCard(d, m) {
  const t1 = valName(d, 1);
  const t2 = valName(d, 2);
  const card = el('div', { class: 'csw-card' }, el('h4', {}, `${m.pos}. ${m.map}`));
  card.appendChild(el('div', { class: 'dl-gp-note' }, m.pickedBy
    ? `pick de ${valName(d, m.pickedBy)} · ${valName(d, m.sideChooser)} escolhe o lado`
    : 'decisivo / sem pick — quem escolhe o lado não informado'));
  card.append(...valSideLines(d, m), valAbLines(d, m), ...valPinMapLines(m, t1, t2),
    valTeamMapLine(d, m.map, 1), valTeamMapLine(d, m.map, 2), ...valAgentLines(d, m.map, 1),
    ...valAgentLines(d, m.map, 2));
  [1, 2].forEach(n => {
    const e = d.economy[`t${n}`] && d.economy[`t${n}`].byMap[m.map];
    if (e) card.appendChild(el('div', { class: 'dl-gp-note' }, `${valName(d, n)} economia: ${valEconText(e)}`));
  });
  return card;
}

function valMapsSection(d) {
  const wrap = el('div', {});
  const fixed = d.veto.real.length > 0 || d.maps.some(m => !valState.maps.includes(m.map));
  if (!fixed && d.pool && d.pool.rows.length) wrap.appendChild(valMapChips(d));
  wrap.appendChild(el('div', { class: 'dl-gp-note' }, fixed ? 'Mapas (veto real / jogados):'
    : `Mapas: clique para escolher até ${d.match.bestOf} (sem veto real ainda)`));
  wrap.appendChild(el('div', { class: 'csw-cards' }, ...d.maps.map(m => valMapCard(d, m))));
  return wrap;
}

// ── economy, players, form / H2H / map history ──
function valEconomySection(d) {
  const card = el('div', { class: 'csw-card' }, el('h4', {}, `Economia (${d.meta.depth.label})`));
  [1, 2].forEach(n => {
    const e = d.economy[`t${n}`];
    card.appendChild(el('div', {}, `${valName(d, n)}: ` + (e && e.all.n ? valEconText(e.all) : 'sem dados')));
  });
  return el('div', { class: 'csw-cards' }, card);
}

const VAL_PLAYER_COLS = [
  ['n', p => String(p.n)], ['Rating', p => valNum(p.rating, 2)], ['ACS', p => valNum(p.acs, 1)],
  ['KAST', p => csPct(p.kast)], ['ADR', p => valNum(p.adr, 1)], ['HS%', p => csPct(p.hsPct)],
  ['FK', p => valNum(p.fk, 1)], ['FD', p => valNum(p.fd, 1)], ['FK−FD', p => valSigned(p.fkfd)],
];

function valPlayersSection(d) {
  const table = el('table', { class: 'csw-table' });
  table.appendChild(el('tr', {}, el('th', { class: 'map' }, 'Time'), el('th', { class: 'map' }, 'Jogador'),
    ...VAL_PLAYER_COLS.map(([h]) => el('th', {}, h)), el('th', { class: 'map' }, 'agentes')));
  [1, 2].forEach(n => (d.players[`t${n}`] ? d.players[`t${n}`].players : []).forEach(p => {
    table.appendChild(el('tr', {}, el('td', { class: `t${n}` }, valName(d, n)),
      el('td', { class: 'map' }, p.name + valSmall(p.n)), ...VAL_PLAYER_COLS.map(([, f]) => el('td', {}, f(p))),
      el('td', { class: 'map' }, p.agents.slice(0, 3).map(a => `${a.agent} ${a.n}`).join(', '))));
  }));
  return el('div', { style: 'margin-top: var(--pad-3)' },
    el('div', { class: 'dl-gp-note' }, `Jogadores (médias nas ${d.meta.depth.label}):`), table);
}

function valFormCard(d, n) {
  const f = d.form[`t${n}`];
  const card = el('div', { class: 'csw-card' }, el('h4', {}, `Forma · ${valName(d, n)}`));
  if (!f || !f.series.length) {
    card.appendChild(el('div', { class: 'dl-gp-note' }, 'sem séries no cache'));
    return card;
  }
  card.appendChild(el('div', {}, el('b', {}, `${f.wl.w}-${f.wl.l}`),
    `  ·  margem média ${valSigned(f.avgMargin)} rounds/mapa`,
    el('span', { class: 'dl-gp-note' }, `  (últimas ${f.series.length} séries)`)));
  f.series.forEach(s => card.appendChild(el('div', {}, `${csDay(s.date)} `,
    el('span', { class: s.won ? 'csw-good' : 'csw-bad' }, s.won ? 'W' : 'L'),
    ` ${s.score || ''} ${s.opp || '?'} · `, el('span', { class: 'dl-gp-note' }, s.event || ''))));
  return card;
}

function valH2hCard(d) {
  const card = el('div', { class: 'csw-card' }, el('h4', {}, 'Confronto direto'));
  if (!d.h2h.length) card.appendChild(el('div', { class: 'dl-gp-note' }, 'sem confronto na página da partida'));
  d.h2h.forEach(h => card.appendChild(el('div', {}, `${h.date || ''} · vencedor ${h.winner || '?'} ${h.score || ''} · `,
    el('span', { class: 'dl-gp-note' }, h.event || ''))));
  return card;
}

function valMapHistory(d) {
  const wrap = el('div', {}, el('div', { class: 'dl-gp-note' },
    'Histórico por mapa na janela (placar · ATK · DEF · lado inicial; cinza = patch antigo):'));
  Object.entries(d.mapHistory || {}).forEach(([map, h]) => {
    const det = el('details', {}, el('summary', {},
      `${map} — ${valName(d, 1)} ${h.t1 ? h.t1.length : 0} · ${valName(d, 2)} ${h.t2 ? h.t2.length : 0} mapas`));
    [[1, h.t1], [2, h.t2]].forEach(([n, rows]) => (rows || []).forEach(g => det.appendChild(
      el('div', { class: g.oldPatch ? 'val-old' : '' }, `${valName(d, n)} ${csDay(g.playedOn)} vs ${g.opp}: ${g.score}`
        + ` · atk ${g.atk} · def ${g.def}${g.ot ? ' · OT ' + g.ot : ''}`
        + `${g.startSide ? ' · 1º ' + g.startSide.toUpperCase() : ''}${g.oldPatch ? ' · patch antigo' : ''}`))));
    wrap.appendChild(det);
  });
  return wrap;
}

function valFormSection(d) {
  return el('div', {}, el('div', { class: 'csw-cards' }, valFormCard(d, 1), valFormCard(d, 2), valH2hCard(d)),
    valMapHistory(d));
}

document.getElementById('valPrefetchBtn').addEventListener('click', valPrefetch);
