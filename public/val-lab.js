'use strict';

/**
 * val-lab.js — Valorant Lab screen on /edge (display-only reading of /api/val-*: VLR on demand + Pinnacle + Elo).
 * Uses the page globals el, csWhen, csPct, csDay, csExplain (→ aiErrMsg) and the lab* visual helpers.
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

function valWeekOdds(m) {
  if (!m.odds) return [el('div', { class: 'lab-wi-odds' }, 'sem odd pré-jogo (já começou)')];
  const f = m.odds.fair;
  return [
    el('div', { class: 'lab-wi-odds' }, el('span', {}, `${m.odds.t1}${f ? ' · ' + labPct0(f.p1) : ''}`),
      el('span', {}, `${f ? labPct0(f.p2) + ' · ' : ''}${m.odds.t2}`)),
    f ? labProbBar(f.p1, null, '', true) : null,
  ];
}

function valWeekItem(m) {
  const item = el('div', { class: 'csw-item', 'data-id': m.matchId },
    el('div', { class: 'lab-wi-top' },
      m.live ? el('span', { class: 'lab-live' }, '● AO VIVO') : el('span', { class: 'csw-when' }, csWhen(m.startAt)),
      m.bestOf ? labPill('Bo' + m.bestOf) : null, m.hasVeto ? labPill('veto ✓', 'good') : null),
    labTeamsLine(m.team1, m.team2), ...valWeekOdds(m),
    el('div', { class: 'csw-event', title: m.ageMin == null ? 'não carregado' : 'dados há ' + valAgeMin(m.ageMin) },
      m.event || ''));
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
  root.replaceChildren(valHeader(d, status), valVetoSection(d), valPoolSection(d), valMapsSection(d),
    valFormSection(d), valEconomySection(d), valPlayersSection(d), valNotes(d));
}

function valHeader(d, status) {
  const m = d.match;
  const t1 = valName(d, 1);
  const t2 = valName(d, 2);
  const e = d.elo;
  const f = d.freshness;
  const pills = [
    m.status === 'live' ? el('span', { class: 'lab-live' }, '● AO VIVO') : labPill(m.startAt ? csWhen(m.startAt) : 'horário ?'),
    m.event ? labPill(`${m.event}${m.stage ? ' — ' + m.stage : ''}`) : null, labPill(`Bo${m.bestOf}`),
    m.patch ? labPill('patch ' + m.patch) : null,
    m.status !== 'upcoming' && m.status !== 'live' ? labPill(`${m.status}${m.score ? ' ' + m.score : ''}`) : null,
    labPinPill(d.odds), f.stale ? labPill('dados VLR >7 dias', 'warn') : null,
    labPill(el('a', { href: m.url, target: '_blank', rel: 'noopener' }, 'VLR ↗')),
  ];
  // R22: (a) is the series Elo with its own weight as confidence; without Elo the map numbers are hidden, not 50%.
  const eloLabel = e.available ? `Elo ${t1} ${labPct0(e.pTeam1)} (peso ${Math.round(e.eloWeight * 100)}%)` : '';
  const board = labScoreboard(t1, t2, d.odds, e.available ? e.pTeam1 : null, eloLabel, pills);
  if (!e.available) {
    board.appendChild(el('div', { class: 'lab-board-legend' },
      el('span', { class: 'lab-bad' }, 'Elo indisponível (poucos jogos) — chance por mapa e linhas ocultas.')));
  }
  const s = d.markets && d.markets.series;
  if (s && (s.handicaps.length || s.totals.length)) board.appendChild(labMore('mercados da série (Pinnacle)',
    valLinesTable(s.handicaps.slice(0, 3), s.totals.slice(0, 3), t1, t2, 'mapas')));
  const head = el('div', {}, board);
  if (status) head.appendChild(el('div', { class: 'dl-gp-warn' }, status));
  head.append(...valRosterAlerts(d));
  head.appendChild(valActions(d));
  return head;
}

// R24: lib/val-odds puts the main line first (main:true); any other line shown is an alternate, never "the" line.
const valAlt = (l) => (l.main ? '' : ' (alt)');
const valAltClass = (l) => (l.main ? '' : 'val-old');

function valLinesTable(handicaps, totals, t1, t2, unit) {
  const table = el('table', { class: 'lab-mini' },
    el('tr', {}, el('th', {}, ''), el('th', {}, 'linha'), el('th', {}, 'odds'), el('th', {}, 'justo')));
  handicaps.forEach(h => table.appendChild(el('tr', { class: valAltClass(h) },
    el('td', {}, `handicap ${unit}${valAlt(h)}`),
    el('td', {}, `${t1} ${valSigned(h.line)} / ${t2} ${valSigned(-h.line)}`),
    el('td', {}, `${h.oddsT1} / ${h.oddsT2}`), el('td', {}, `${t1} ${valP(h.fairT1)}`))));
  totals.forEach(t => table.appendChild(el('tr', { class: valAltClass(t) },
    el('td', {}, `total ${unit}${valAlt(t)}`), el('td', {}, String(t.line)),
    el('td', {}, `over ${t.over} / under ${t.under}`), el('td', {}, `over ${valP(t.fairOver)}`))));
  return table;
}

function valNotes(d) {
  const f = d.freshness;
  const e = d.elo;
  const p = d.pool;
  return labNotes([
    `dados VLR: partida há ${valAge(f.matchAt)} · stats ${valName(d, 1)} há ${valAge(f.t1StatsAt)}`
      + ` · stats ${valName(d, 2)} há ${valAge(f.t2StatsAt)}`,
    e.available ? `Elo da série: peso ${Math.round(e.eloWeight * 100)}% · ${e.games1} / ${e.games2} jogos no Elo;`
      + ' o resto é 50%' : '',
    p ? `Pool ${csDay(p.window.from)} → ${csDay(p.window.to)}${p.currentPatch ? ' · patch atual ' + p.currentPatch : ''}`
      + ` · pick/ban/pistol/economia/jogadores: ${d.meta.depth.label} · histórico = todo o histórico VLR` : '',
    'VLR.gg · ⚠ = menos de 5 mapas/partidas/vetos · cinza = linha alternativa ou patch antigo',
    'display-only — não é sinal de aposta.',
  ]);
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
    const b = el('button', { class: 'dl-ai-btn lab-mr' }, '🔄 Atualizar veto');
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
  const chips = el('div', { class: 'csw-chips tight' });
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
        el('td', { class: old ? 'lab-bad' : '' }, old)));
    });
  }
  return table;
}

// The mirrored WR rows read first; the 13-column table stays one click away.
function valPoolMirror(d) {
  const box = labPoolBox(valName(d, 1), valName(d, 2));
  for (const row of d.pool.rows) {
    const txt = (r) => (r && r.n ? `${valP(r.wr)} ${r.n}J${valSmall(r.n).trim()}` : '—');
    const pct = (r) => (r && r.n && r.wr != null ? r.wr * 100 : null);
    const pick = (r) => (r && r.pickPct ? `${Math.round(r.pickPct)}%` : '');
    const sub = pick(row.t1) || pick(row.t2) ? `pick ${pick(row.t1) || '—'}/${pick(row.t2) || '—'}` : '';
    box.appendChild(labMirror(row.map, pct(row.t1), pct(row.t2), txt(row.t1), txt(row.t2), sub));
  }
  return box;
}

function valPoolSection(d) {
  const p = d.pool;
  if (!p) return el('div', { class: 'dl-gp-warn' }, 'Pool de mapas: time ainda indefinido (TBD).');
  const head = el('div', { class: 'lab-row' }, el('span', { class: 'lab-section' }, 'Pool de mapas'),
    valDaysChips(d));
  const wrap = el('div', {}, head);
  if (!p.rows.length) wrap.appendChild(el('div', { class: 'dl-gp-warn' }, 'Sem mapas no cache ainda.'));
  else wrap.append(valPoolMirror(d), labMore('tabela completa (lados, 1º lado, pick/ban, pistol, patch)', valPoolTable(d)));
  return wrap;
}

// ── veto ──
// R16: "remains" has no acting team → "sobra"; a team without veto history shows "sem histórico", never 0%.
function valVetoStep(d, s, predicted) {
  const kind = s.action === 'remains' ? 'remains' : s.action === 'pick' ? 'pick' : 'ban';
  if (s.action === 'remains') return { kind, text: `${s.map} sobra` };
  let pct = '';
  if (predicted) pct = s.noHistory || s.pct == null ? 'sem histórico' : `${s.pct}%`;
  if (s.permanent) pct += (pct ? ' ' : '') + 'permanente';
  return { kind, text: `${s.team ? valName(d, s.team) : '?'} ${s.action} ${s.map}`, pct };
}

function valVetoSection(d) {
  if (d.veto.real.length) return labVetoChips('Veto', d.veto.real.map(s => valVetoStep(d, s, false)));
  const pred = d.veto.predicted || [];
  if (!pred.length) return el('div', { class: 'dl-gp-note' }, 'Previsão de veto: sem vetos no cache destes times.');
  return labVetoChips(`Veto previsto (${d.meta.depth.label})`, pred.map(s => valVetoStep(d, s, true)), '→');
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
  if (m.t1StartSide) return [el('div', { class: 'dl-gp-note' }, `${t1} começou no ${m.t1StartSide === 'atk' ? 'ATK' : 'DEF'}`)];
  return (m.sideScenarios || []).map(x => (x.t1Start === 'atk'
    ? labMirror(`se ${t1} abre ATK`, x.t1AtkPct, x.t2DefPct, `ATK ${csPct(x.t1AtkPct)}`, `DEF ${csPct(x.t2DefPct)}`)
    : labMirror(`se ${t1} abre DEF`, x.t1DefPct, x.t2AtkPct, `DEF ${csPct(x.t1DefPct)}`, `ATK ${csPct(x.t2AtkPct)}`)));
}

const valLineText = (t1, l) => `saldo ${t1} ${valSigned(l.handicap.mu)} (σ ${valNum(l.handicap.sigma, 1)})`
  + ` · total ${valNum(l.total.mu, 1)}`;

// (b) is never shown alone: it always sits next to (a) with its experimental badge.
function valAbLines(d, m) {
  const t1 = valName(d, 1);
  if (!m.lines) return el('div', { class: 'dl-gp-note' }, 'Elo indisponível (poucos jogos) — sem chance nem linha.');
  const { a, b } = m.lines;
  return el('div', {},
    el('div', { class: 'lab-board-legend' }, el('span', {}, el('b', { class: 'lab-t1' }, `${t1} ${valP(a.pMap)}`),
      ' Elo da série'), el('span', {}, `▮ ${valP(b.pMap)} ajustado pelo mapa`,
      el('span', { class: 'val-badge' }, VAL_EXPERIMENTAL))),
    labProbBar(a.pMap, b.pMap, `(b) ajustado pelo mapa ${valP(b.pMap)} — ${VAL_EXPERIMENTAL}`, true),
    labMore('linhas de rounds (modelo × Pinnacle)',
      el('div', { class: 'dl-gp-note' }, `(a) Elo da série — igual em todos os mapas: ${valLineText(t1, a)}`),
      el('div', { class: 'dl-gp-note' }, `(b) ajustado pelo mapa (peso ${Math.round(b.weight * 100)}%, `
        + `${VAL_EXPERIMENTAL}): ${valLineText(t1, b)}`),
      m.pinnacle ? valLinesTable(m.pinnacle.handicaps.slice(0, 2), m.pinnacle.totals.slice(0, 2), t1, valName(d, 2),
        'rounds') : el('div', { class: 'dl-gp-note' }, 'Pinnacle do mapa: sem linha')));
}

const VAL_MAP_ROWS = [['Vitória', r => (r.wr == null ? null : r.wr * 100), r => valP(r.wr)],
  ['ATK', r => r.atkPct], ['DEF', r => r.defPct], ['Pistol', r => r.pistolPct]];

function valTeamMapRows(d, map) {
  const row = d.pool && d.pool.rows.find(r => r.map === map);
  const r1 = row && row.t1 && row.t1.n ? row.t1 : null;
  const r2 = row && row.t2 && row.t2.n ? row.t2 : null;
  if (!r1 && !r2) return [el('div', { class: 'dl-gp-note' }, 'sem mapas na janela para os dois times')];
  return [labCardTeams(`${valName(d, 1)} · ${r1 ? `${r1.n}J ${r1.wins}-${r1.n - r1.wins}${valSmall(r1.n)}` : '0J'}`,
    `${r2 ? `${r2.n}J ${r2.wins}-${r2.n - r2.wins}${valSmall(r2.n)}` : '0J'} · ${valName(d, 2)}`),
  ...VAL_MAP_ROWS.map(([label, f, txt]) => labMirror(label, r1 ? f(r1) : null, r2 ? f(r2) : null,
    r1 && txt ? txt(r1) : undefined, r2 && txt ? txt(r2) : undefined))];
}

function valAgentLines(d, map, n) {
  const v = d.agents[`t${n}`] && d.agents[`t${n}`][map];
  if (!v) return [];
  return [
    el('div', { class: 'lab-agents' }, el('span', { class: `lab-t${n}` }, valName(d, n)),
      ...v.topComp.agents.map(a => labPill(a)), el('span', { class: 'dl-gp-note' }, `${v.topComp.times}x`)),
    v.changes.length ? labMore(`↻ ${v.changes.length} mudança(s) de comp recente(s)`, ...v.changes.map(c =>
      el('div', { class: 'lab-bad' }, `${c.in}${c.out ? ' no lugar de ' + c.out : ''} (${c.inLast3}/3 últimas)`)))
      : null,
  ].filter(Boolean);
}

// convPct is 0-1 (R19); every other *Pct is already 0-100.
const VAL_ECON_ROWS = [['Pistol', e => e.pistolPct, e => `${csPct(e.pistolPct)} ${e.pistolW}/${e.pistolP}`],
  ['Conversão', e => (e.convPct == null ? null : e.convPct * 100), e => valP(e.convPct)],
  ['Eco', e => e.ecoPct], ['Half', e => e.halfPct], ['Full', e => e.fullPct]];

function valEconMirrors(e1, e2) {
  return VAL_ECON_ROWS.map(([label, f, txt]) => labMirror(label + (e1 && e1.small || e2 && e2.small ? ' ⚠' : ''),
    e1 ? f(e1) : null, e2 ? f(e2) : null, e1 && txt ? txt(e1) : undefined, e2 && txt ? txt(e2) : undefined));
}

function valMapCard(d, m) {
  const title = el('h4', {}, `${m.pos}. ${m.map} `);
  title.appendChild(m.pickedBy ? labPill(`pick ${valName(d, m.pickedBy)}`) : labPill('decisivo'));
  const card = el('div', { class: 'csw-card' }, title);
  card.appendChild(el('div', { class: 'dl-gp-note' }, m.pickedBy
    ? `${valName(d, m.sideChooser)} escolhe o lado` : 'sem pick — quem escolhe o lado não informado'));
  card.append(valAbLines(d, m), ...valTeamMapRows(d, m.map), ...valSideLines(d, m),
    ...valAgentLines(d, m.map, 1), ...valAgentLines(d, m.map, 2));
  const e1 = d.economy.t1 && d.economy.t1.byMap[m.map];
  const e2 = d.economy.t2 && d.economy.t2.byMap[m.map];
  if (e1 || e2) card.appendChild(labMore('economia neste mapa', ...valEconMirrors(e1, e2)));
  return card;
}

function valMapsSection(d) {
  const wrap = el('div', {});
  const fixed = d.veto.real.length > 0 || d.maps.some(m => !valState.maps.includes(m.map));
  wrap.appendChild(el('div', { class: 'lab-section' }, fixed ? 'Mapas da série (veto real / jogados)'
    : `Mapas · escolha até ${d.match.bestOf} (sem veto real ainda)`));
  if (!fixed && d.pool && d.pool.rows.length) wrap.appendChild(valMapChips(d));
  wrap.appendChild(el('div', { class: 'csw-cards' }, ...d.maps.map(m => valMapCard(d, m))));
  return wrap;
}

// ── economy, players, form / H2H / map history ──
function valEconomySection(d) {
  const e1 = d.economy.t1 && d.economy.t1.all.n ? d.economy.t1.all : null;
  const e2 = d.economy.t2 && d.economy.t2.all.n ? d.economy.t2.all : null;
  const card = el('div', { class: 'csw-card' }, el('h4', {}, `Economia (${d.meta.depth.label})`),
    labCardTeams(valName(d, 1) + (e1 ? '' : ' · sem dados'), (e2 ? '' : 'sem dados · ') + valName(d, 2)),
    ...valEconMirrors(e1, e2));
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
  // rating is the one number worth scanning: green from 1.10, red under 0.90
  const ratingCls = (r) => (r == null ? '' : r >= 1.1 ? 'lab-good' : r < 0.9 ? 'lab-bad' : '');
  [1, 2].forEach(n => (d.players[`t${n}`] ? d.players[`t${n}`].players : []).forEach(p => {
    table.appendChild(el('tr', {}, el('td', { class: `t${n}` }, valName(d, n)),
      el('td', { class: 'map' }, p.name + valSmall(p.n)), ...VAL_PLAYER_COLS.map(([h, f]) => el('td', {
        class: h === 'Rating' ? ratingCls(p.rating) : '' }, f(p))),
      el('td', { class: 'map' }, p.agents.slice(0, 3).map(a => `${a.agent} ${a.n}`).join(', '))));
  }));
  return labMore(`Jogadores (médias nas ${d.meta.depth.label})`, table);
}

function valFormCard(d, n) {
  const f = d.form[`t${n}`];
  const card = el('div', { class: 'csw-card' }, el('h4', { class: `lab-t${n}` }, valName(d, n)));
  if (!f || !f.series.length) {
    card.appendChild(el('div', { class: 'dl-gp-note' }, 'sem séries no cache'));
    return card;
  }
  card.appendChild(el('div', {}, el('span', { class: 'lab-big' }, `${f.wl.w}-${f.wl.l}`), '  ',
    labDots(f.series.map(s => ({ won: s.won, title: `${csDay(s.date)} ${s.score || ''} ${s.opp || '?'}` })))));
  card.appendChild(el('div', { class: 'dl-gp-note' },
    `margem média ${valSigned(f.avgMargin)} rounds/mapa · últimas ${f.series.length} séries`));
  card.appendChild(labMore('ver séries', ...f.series.map(s => el('div', {}, `${csDay(s.date)} `,
    el('span', { class: s.won ? 'lab-good' : 'lab-bad' }, s.won ? 'W' : 'L'),
    ` ${s.score || ''} ${s.opp || '?'} · `, el('span', { class: 'dl-gp-note' }, s.event || '')))));
  return card;
}

function valH2hCard(d) {
  const card = el('div', { class: 'csw-card' }, el('h4', {}, 'Confronto direto'));
  if (!d.h2h.length) card.appendChild(el('div', { class: 'dl-gp-note' }, 'sem confronto na página da partida'));
  d.h2h.forEach(h => card.appendChild(el('div', {}, `${h.date || ''} · `, el('b', {}, h.winner || '?'),
    ` ${h.score || ''} · `, el('span', { class: 'dl-gp-note' }, h.event || ''))));
  return card;
}

function valMapHistory(d) {
  const wrap = el('div', {}, el('div', { class: 'lab-section' }, 'Histórico por mapa'),
    el('div', { class: 'dl-gp-note' }, 'placar · ATK · DEF · lado inicial; cinza = patch antigo'));
  Object.entries(d.mapHistory || {}).forEach(([map, h]) => {
    const det = el('details', { class: 'lab-more' }, el('summary', {},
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
  return el('div', {}, el('div', { class: 'lab-section' }, 'Forma recente'),
    el('div', { class: 'csw-cards flush' }, valFormCard(d, 1), valFormCard(d, 2), valH2hCard(d)),
    valMapHistory(d));
}

document.getElementById('valPrefetchBtn').addEventListener('click', valPrefetch);
