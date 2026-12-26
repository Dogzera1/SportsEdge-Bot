'use strict';
// Dota Lab: week matches, one match's Elo, form and head to head, and the latest collected results (display-only).
// Uses the page's lab helpers (el, labScoreboard, labDots...), valWeekOdds() from val-lab.js and dotaExplain().

const dotaState = { open: null };

const dotaScore = (s) => (s ? `${s[0]}-${s[1]}` : '');

function dotaOpenTeams(t1, t2, match) {
  dotaState.open = { t1, t2, match };
  document.getElementById('dota_blueTeam').value = t1;
  document.getElementById('dota_redTeam').value = t2;
  return dotaShowMatch();
}

function dotaWeekItem(m) {
  const pin = m.odds.pinnacle;
  const odds = pin ? { t1: pin.t1, t2: pin.t2, fair: m.odds.fair } : null;
  const item = el('div', { class: 'csw-item', 'data-id': m.id },
    el('div', { class: 'lab-wi-top' },
      m.live ? el('span', { class: 'lab-live' }, `● AO VIVO ${dotaScore(m.score)}`)
        : el('span', { class: 'csw-when' }, csWhen(m.startAt)),
      m.bestOf ? labPill('Bo' + m.bestOf) : null),
    labTeamsLine(m.team1, m.team2),
    ...(odds ? valWeekOdds({ odds }) : [el('div', { class: 'lab-wi-odds' }, 'sem odd na Pinnacle')]),
    el('div', { class: 'csw-event' }, m.league || ''));
  item.onclick = () => dotaOpenTeams(m.team1, m.team2, m);
  return item;
}

function dotaResultRow(r) {
  const name = (t) => el(t === r.winner ? 'b' : 'span', { class: t === r.winner ? 'lab-good' : '' }, t);
  const row = el('div', { class: 'csw-item' }, el('div', { class: 'lab-wi-top' },
    el('span', { class: 'csw-when' }, csWhen(r.date.replace(' ', 'T') + 'Z'))),
  el('div', {}, name(r.team1), ` ${dotaScore(r.score) || 'x'} `, name(r.team2)),
  el('div', { class: 'csw-event' }, r.league || ''));
  row.onclick = () => dotaOpenTeams(r.team1, r.team2, null);
  return row;
}

async function dotaLoadWeek() {
  const list = document.getElementById('dotaWeekList');
  const note = document.getElementById('dotaWeekNote');
  if (!list.children.length) note.textContent = 'carregando partidas (PandaScore + Pinnacle)…';
  try {
    const d = await (await fetch('/api/dota-week')).json();
    if (!d.ok) { note.textContent = 'Falha ao carregar as partidas.'; return; }
    list.replaceChildren(...d.matches.map(dotaWeekItem));
    note.textContent = d.matches.length ? '' : 'Nenhuma partida de Dota ao vivo ou marcada para os próximos 7 dias.';
    const results = labMore(`Resultados coletados nos últimos 3 dias (${d.results.length})`,
      el('div', { class: 'csw-list' }, ...d.results.map(dotaResultRow)));
    results.open = document.querySelector('#dotaResults details')?.open ?? true;
    document.getElementById('dotaResults').replaceChildren(results);
    if (dotaState.open) dotaShowMatch();
  } catch (e) { note.textContent = 'Falha ao carregar as partidas: ' + e.message; }
}

function dotaFormCard(n, name, f) {
  const card = el('div', { class: 'csw-card' }, el('h4', { class: `lab-t${n}` }, name));
  if (!f.series.length) {
    card.appendChild(el('div', { class: 'dl-gp-note' }, 'sem séries nos últimos 90 dias'));
    return card;
  }
  card.append(el('div', {}, el('span', { class: 'lab-big' }, `${f.w}-${f.l}`), '  ',
    labDots(f.series.map(s => ({ won: s.won, title: `${csDay(s.date)} ${dotaScore(s.score)} ${s.opp}` })))),
  el('div', { class: 'dl-gp-note' }, `últimas ${f.series.length} séries, mais recente primeiro`),
  ...f.series.map(s => el('div', {}, `${csDay(s.date)} `,
    el('span', { class: s.won ? 'lab-good' : 'lab-bad' }, dotaScore(s.score) || (s.won ? 'W' : 'L')),
    ` ${s.opp} · `, el('span', { class: 'dl-gp-note' }, s.league || ''))));
  return card;
}

function dotaH2hCard(h, t1, t2) {
  const card = el('div', { class: 'csw-card' }, el('h4', {}, 'Confronto direto'));
  if (!h.series.length) {
    card.appendChild(el('div', { class: 'dl-gp-note' }, 'nenhum no último ano'));
    return card;
  }
  card.append(el('div', {}, el('span', { class: 'lab-t1' }, t1), el('span', { class: 'lab-big' },
    ` ${h.t1Wins}-${h.t2Wins} `), el('span', { class: 'lab-t2' }, t2)),
  ...h.series.map(s => el('div', {}, `${csDay(s.date)} `, el('b', {}, s.winner),
    ` ${s.score ? [...s.score].sort((a, b) => b - a).join('-') : ''} · `,
    el('span', { class: 'dl-gp-note' }, s.league || ''))));
  return card;
}

function dotaRenderMatch(root, d, { t1, t2, match }) {
  const odds = match ? match.odds : null;
  const pills = [match?.live ? labPill('AO VIVO ' + dotaScore(match.score), 'warn') : null,
    match?.bestOf ? labPill('Bo' + match.bestOf) : null, labPinPill(odds),
    d.elo ? labPill(`Elo ${d.elo.elo1} vs ${d.elo.elo2} · ${labPct0(d.elo.p1)} x ${labPct0(1 - d.elo.p1)}`)
      : labPill('sem Elo: histórico curto', 'warn')];
  const aiOut = el('div', { class: 'dl-ai-out' });
  const aiBtn = el('button', { class: 'dl-ai-btn' }, '🤖 Análise da IA');
  aiBtn.addEventListener('click', () => dotaExplain(aiBtn, aiOut, { team1: t1, team2: t2, blue: [], red: [] }));
  root.replaceChildren(labScoreboard(t1, t2, odds, d.elo ? d.elo.p1 : null, 'Elo pré-jogo', pills),
    el('div', { class: 'csw-cards flush' }, dotaFormCard(1, t1, d.form.t1), dotaFormCard(2, t2, d.form.t2),
      dotaH2hCard(d.h2h, t1, t2)),
    el('div', { class: 'dl-gp-ai' }, aiBtn, aiOut),
    el('div', { class: 'dl-gp-warn' }, '⚠ display-only — não é sinal de aposta'));
}

async function dotaShowMatch() {
  const open = dotaState.open;
  const root = document.getElementById('dotaMatchView');
  document.querySelectorAll('#dotaWeekList .csw-item')
    .forEach(n => n.classList.toggle('active', n.dataset.id === open.match?.id));
  if (!root.children.length) root.textContent = 'carregando…';
  try {
    const d = await (await fetch('/api/dota-match?' + new URLSearchParams({ team1: open.t1, team2: open.t2 }))).json();
    if (open !== dotaState.open) return; // another match was opened meanwhile
    if (!d.ok) { root.textContent = 'Falha ao carregar os dados da partida.'; return; }
    dotaRenderMatch(root, d, open);
    root.scrollIntoView({ block: 'nearest' });
  } catch (e) { root.textContent = 'Falha: ' + e.message; }
}
