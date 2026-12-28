'use strict';
// Side panel. The odds of the chosen game are typed, or read from the auge tab while reading is on (reader.js): nothing
// read is stored and nothing is clicked. Everything else comes from the local SportsEdge server.

const API = 'http://127.0.0.1:3000/auge-assist/';
const MANUAL = 'manual';
const SPORT_NAMES = { cs: 'CS2', football: 'Futebol', basket: 'Basquete', tennis: 'Tênis', dota2: 'Dota 2', lol: 'LoL',
  valorant: 'Valorant' };
const ERRORS = { odd_invalida: 'Digite uma odd maior que 1.', valor_invalido: 'Digite um valor maior que zero.',
  placar_invalido: 'Digite o placar dos dois times.', minuto_invalido: 'Digite o minuto do jogo.',
  time_invalido: 'Preencha os dois times.', selecao_invalida: 'Escolha ou escreva a aposta.',
  jogo_nao_encontrado: 'Este jogo saiu da lista. Escolha outro.', falha_interna: 'O servidor falhou. Tente de novo.' };
const NO_REFERENCE = { not_on_pinnacle: 'A Pinnacle não lista este jogo.', started: 'O jogo já começou: o preço de antes não vale mais.',
  old_price: 'O preço da Pinnacle está velho.', no_price: 'A Pinnacle tirou esta aposta do ar.',
  red_card: 'Houve expulsão: a conta não vale mais para este jogo.', added_time: 'Nos acréscimos não dá para estimar.',
  interrupted: 'O jogo está interrompido.', score_unsure: 'O placar ainda está sendo confirmado. Espere um pouco.',
  no_clock: 'O jogo ainda está sem relógio.', over: 'O jogo acabou ou saiu da lista ao vivo.',
  map_over: 'O mapa acabou. Espere a auge atualizar o placar de mapas.',
  line_gone: 'O placar mudou e esta aposta saiu da lista. Escolha outra.' };

const $ = (id) => document.getElementById(id);
const num = (n, d = 2) => Number(n).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const brl = (n) => `${n < 0 ? '-' : ''}R$ ${num(Math.abs(n))}`;
const when = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const typedOdd = () => Number($('odd').value.trim().replace(',', '.'));

const MANUAL_HINT = $('manualHint').textContent;
// live: the game opened from the "Ao vivo" tab, while its two names stay as they came.
const state = { games: [], game: null, live: null, onPage: new Set(), others: [], chosen: false, pageSport: null, maps: null, picked: false, limitHit: false, limitBrl: 0 };

async function api(route, params, body) {
  const url = new URL(API + route);
  for (const [k, v] of Object.entries(params || {})) if (v != null) url.searchParams.set(k, v);
  let r;
  try {
    r = await fetch(url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  } catch (e) {
    $('offline').hidden = false;
    throw e;
  }
  $('offline').hidden = true;
  const d = await r.json();
  if (!d.ok) throw new Error(ERRORS[d.error] || 'Não foi possível concluir. Tente de novo.');
  return d;
}

const liveGame = () => (state.live && state.live.sport === $('sport').value && state.live.team1 === $('team1').value.trim()
  && state.live.team2 === $('team2').value.trim() ? state.live : null);
// Football that ESPN does not cover: Pinnacle lists the game and the user types the score.
const isRunning = () => !!state.game?.running;
const isTyped = () => isRunning() && state.game.sport === 'football';
// On the auge page only: its odds can be read, but there is no fair price for them.
const onlyOnPage = () => !!state.game?.onlyPage;
const TYPED_STALE_MS = 3 * 60e3;
const typedState = () => ({ matchup: state.game.matchupId, g1: $('goals1').value.trim(), g2: $('goals2').value.trim(),
  minute: $('minute').value.trim(), red: $('red').checked ? '1' : '0' });
const typedReady = () => ['goals1', 'goals2', 'minute'].every((id) => /^\d+$/.test($(id).value.trim()));
const typedStale = () => isTyped() && Date.now() - state.typedAt > TYPED_STALE_MS;
/** What tells the server which game in play to price, or null when there is none. */
const liveSource = () => (isTyped() ? (typedReady() ? typedState() : null)
  : isRunning() ? state.maps && { matchup: state.game.matchupId, ...state.maps }
    : liveGame()?.id ? { id: liveGame().id } : null);
const isManual = () => $('game').value === MANUAL;
// What the analysis and the entry are about, whichever way the game was chosen.
function pair() {
  if (!isManual()) return state.game;
  const team1 = $('team1').value.trim(), team2 = $('team2').value.trim();
  if (!team1 || !team2) return null;
  return liveGame() || { sport: $('sport').value, team1, team2, league: '' };
}

function fillPicks(selections) {
  const keep = $('pick').value;
  const groups = new Map();
  for (const s of selections) {
    if (!groups.has(s.group)) { const g = el('optgroup'); g.label = s.group; groups.set(s.group, g); }
    // The closed list shows only this text: without the market, a team's series and map 1 would look the same.
    const o = el('option', '', `${s.group}: ${s.pick}`); o.value = s.key;
    groups.get(s.group).append(o);
  }
  $('pick').replaceChildren(...groups.values());
  if (selections.some((s) => s.key === keep)) $('pick').value = keep;
  else if (reading()) $('odd').value = ''; // it was read for the bet that is gone
}

// A football game in play has a list of estimated bets; any other bet of an unlisted game is written by hand.
const hasLivePick = () => !!liveSource() && !!$('pick').value && $('pick').value !== MANUAL;
function showPickFields() {
  const listed = !(isManual() || isRunning()) || (!!liveSource() && $('pick').options.length > 0);
  $('pickField').hidden = !listed;
  $('manualPickField').hidden = listed ? $('pick').value !== MANUAL : isTyped() && !typedReady();
}

async function loadLivePicks() {
  const source = liveSource();
  if (!source) return;
  const d = await api('live-selections', source).catch((e) => ({ failed: e.message }));
  if (JSON.stringify(liveSource()) !== JSON.stringify(source)) return;
  state.liveReason = d.failed || NO_REFERENCE[d.reason] || '';
  if (d.failed || !d.selections.length) $('pick').replaceChildren();
  else {
    const typing = $('pick').value === MANUAL;
    fillPicks(d.selections);
    const other = el('option', '', 'Outra aposta (escrever)'); other.value = MANUAL;
    $('pick').append(other);
    if (typing) $('pick').value = MANUAL;
  }
  showPickFields();
  quote();
}

function showVerdict(kind, title, prices = '', note = '') {
  $('verdict').dataset.kind = kind;
  $('verdictTitle').textContent = title;
  $('verdictPrices').textContent = prices;
  $('verdictNote').textContent = note;
}

// Only the answer to the latest question is shown: a slow one must not overwrite the current odd's verdict.
let quoteSeq = 0;
async function quote() {
  const seq = ++quoteSeq;
  if (reading() && !(typedOdd() > 1)) {
    showVerdict('idle', state.picked ? 'Aposta fora da tela' : 'Sem odd para comparar', '', state.picked ? 'A auge fechou ou tirou esta aposta. Toque em outra.' : '');
    return;
  }
  if (onlyOnPage()) {
    const margin = state.margins?.get($('pick').value);
    showVerdict('no_reference', 'SEM PREÇO JUSTO', `Odd ${num(typedOdd())}`, `A Pinnacle não tem este jogo, então não dá para saber se vale.`
      + `${margin > 0 ? ` A auge embute ${num(margin, 1)}% de margem nesta aposta.` : ''}`);
    return;
  }
  if (isRunning() && !isTyped() && !reading()) {
    showVerdict('idle', 'Ligue "Ler da tela"', '', 'No CS ao vivo, o placar de mapas e rounds vem da tela da auge.');
    return;
  }
  if (isTyped() && !typedReady()) {
    showVerdict('idle', 'Digite o placar e o minuto', '', 'Copie da auge. No intervalo, use o minuto 45.');
    return;
  }
  if (!(typedOdd() > 1)) { showVerdict('idle', 'Digite a odd', '', 'Escolha o jogo e a aposta, e copie a odd que aparece na auge.'); return; }
  const live = hasLivePick();
  if (typedStale()) {
    showVerdict('no_reference', 'ATUALIZE O PLACAR', '', 'Ele foi digitado há mais de 3 minutos. Confira gols e minuto na auge.');
    return;
  }
  if ((isManual() || isRunning()) && !live) {
    showVerdict('no_reference', 'SEM REFERÊNCIA', '', !liveGame() && !isRunning() ? NO_REFERENCE.not_on_pinnacle
      : state.liveReason || 'Só o futebol tem conta ao vivo, e só nas apostas da lista.');
    return;
  }
  if (!live && (!state.game || !$('pick').value)) return;
  try {
    const q = live ? await api('live-quote', { ...liveSource(), key: $('pick').value, odd: typedOdd() })
      : await api('quote', { matchup: state.game.matchupId, key: $('pick').value, odd: typedOdd() });
    if (seq !== quoteSeq) return;
    if (live && q.score && state.live && !isRunning()) {
      const moved = q.score !== state.live.score;
      Object.assign(state.live, { score: q.score, clock: q.clock });
      showLiveHint();
      if (moved) { loadLivePicks(); return; }
    }
    if (q.verdict === 'no_reference') { showVerdict('no_reference', 'SEM REFERÊNCIA', '', NO_REFERENCE[q.reason]); return; }
    const prices = `Odd ${num(typedOdd())} · justa ${num(q.fairOdd)} · ${q.edgePct > 0 ? '+' : ''}${num(q.edgePct, 1)}%`;
    const age = live ? `Estimativa para ${q.score}, ${q.clock}. ${isRunning() && !isTyped() ? '' : isTyped() ? reading() ? 'Teve expulsão? Marque acima.' : 'Mudou algo na auge? Digite de novo.' : 'Se a auge mostrar outro placar ou tempo, espere.'}`
      : `Pinnacle conferida há ${q.ageMin} min.`;
    if (state.limitHit) showVerdict('below_fair', 'LIMITE DO DIA ATINGIDO', prices, `Você já perdeu ${brl(state.limitBrl)} hoje. Volte amanhã.`);
    else if (q.verdict === 'below_fair') showVerdict('below_fair', 'NÃO APOSTAR', prices, `A auge paga menos que o justo. ${age}`);
    else if (q.rough) showVerdict('paper_only', 'CONTA GROSSEIRA', prices, `No meio do mapa a conta não vê lado (CT ou TR) nem dinheiro. Não confie nesta diferença. ${age}`);
    else if (q.suspicious) showVerdict('paper_only', 'CONFIRA A LEITURA', prices, live
      ? `Diferença grande demais: pode ter saído gol, pênalti ou expulsão que a conta ainda não viu. ${age}`
      : 'Diferença grande demais para ser comum. Veja se time, linha e mercado são os mesmos.');
    else showVerdict('paper_only', 'SÓ PAPEL', prices, `Paga acima do justo, mas este tipo de aposta ainda não foi aprovado. ${age}`);
  } catch (e) { if (seq === quoteSeq) showVerdict('no_reference', 'SEM REFERÊNCIA', '', e.message); }
}

function showChance(c, team1, team2) {
  $('chance').hidden = !c;
  if (!c) return;
  const pct = (p) => `${Math.round(p * 100)}%`;
  $('chance1').textContent = `${pct(c.team1)}\n${team1}`;
  $('chance2').textContent = `${pct(c.team2)}\n${team2}`;
  $('chanceDraw').textContent = c.draw ? `${pct(c.draw)}\nempate` : '';
  $('barDraw').hidden = !c.draw;
  for (const [id, p] of [['bar1', c.team1], ['barDraw', c.draw || 0], ['bar2', c.team2]]) $(id).style.flexGrow = String(p);
  $('chanceSource').textContent = `Chance de vencer: ${c.source}.`;
}

let analysisSeq = 0;
let analysisOf = '';
async function loadAnalysis() {
  const seq = ++analysisSeq;
  const p = pair();
  const live = !!liveGame();
  const about = p ? [p.sport, p.team1, p.team2].join('|') : '';
  // A refresh of the same game replaces the lines when they arrive; another game must not keep the old ones on screen.
  if (about !== analysisOf || !p) {
    analysisOf = about;
    $('analysisLines').replaceChildren();
    showChance(null);
    $('analysisNote').textContent = p ? 'Analisando…' : 'Escolha um jogo para ver a análise.';
  }
  if (!p) return;
  try {
    const d = await api('analysis', { sport: p.sport, team1: p.team1, team2: p.team2, league: p.league, startAt: p.startAt,
      live: live ? '1' : null });
    if (seq !== analysisSeq) return;
    showChance(d.chance, p.team1, p.team2);
    $('analysisLines').replaceChildren(...d.points.map((l) => {
      const row = el('div');
      row.append(el('dt', '', l.label), el('dd', '', l.value));
      return row;
    }));
    $('analysisNote').textContent = d.chance || d.points.length ? ''
      : 'Sem dados destes times. Confira o nome: abreviações nem sempre são reconhecidas.';
  } catch (e) { if (seq === analysisSeq) $('analysisNote').textContent = e.message; }
}

let gameSeq = 0;
async function chooseGame() {
  const seq = ++gameSeq;
  state.picked = false;
  state.maps = null;
  $('odd').value = '';
  showBoard([]);
  if (reading()) $('followNote').textContent = 'Lendo a auge…';
  state.game = isManual() ? null : [...state.games, ...state.others].find((g) => String(g.matchupId) === $('game').value) || null;
  $('manual').hidden = !isManual();
  showLiveHint();
  $('pick').replaceChildren();
  state.liveReason = '';
  $('typed').hidden = !isTyped();
  for (const id of ['goals1', 'goals2', 'minute']) $(id).value = '';
  $('red').checked = false;
  if (isTyped()) {
    $('goals1Label').textContent = `Gols: ${state.game.team1}`;
    $('goals2Label').textContent = `Gols: ${state.game.team2}`;
  }
  showPickFields();
  loadLivePicks();
  $('saved').textContent = '';
  loadAnalysis();
  quote();
  restartReading();
  if (!state.game || isRunning() || onlyOnPage()) return;
  const d = await api('selections', { matchup: state.game.matchupId }).catch((e) => ({ error: e.message }));
  if (seq !== gameSeq) return;
  if (d.error) { showVerdict('no_reference', 'SEM REFERÊNCIA', '', d.error); return; }
  fillPicks(d.selections);
  if (!d.selections.length) showVerdict('no_reference', 'SEM REFERÊNCIA', '', 'A Pinnacle não tem preço aberto para este jogo agora.');
  else { quote(); restartReading(); }
}

function showLiveHint() {
  const g = liveGame();
  $('manualHint').textContent = g ? `Ao vivo: ${[g.score, g.clock].filter(Boolean).join(' · ')}` : MANUAL_HINT;
}

const FOLLOW_MS = 5000;
const READ_PROBLEMS = { no_tab: 'Abra a auge numa aba do Chrome.', no_cards: 'Não achei jogos na aba da auge. Abra a lista de jogos do esporte.',
  not_found: 'Este jogo não está na lista aberta na auge.', ambiguous: 'Há mais de um jogo parecido na tela.',
  not_shown: 'A lista da auge não mostra apostas que eu saiba comparar neste jogo.', no_clock: 'A auge não mostra o minuto deste jogo.',
  no_map: 'A auge ainda não mostra mapas e rounds deste jogo.',
  started: 'Este jogo já começou na auge e não tenho preço ao vivo para ele.', ended: 'O jogo terminou.',
  score: 'O placar da auge é outro. Espere a fonte de placar atualizar.', no_game: 'Escolha um jogo.',
  failed: 'Não consegui ler a aba. Recarregue a página da auge.' };

// Reading stays on, across games and panel restarts, until the user turns it off.
const reading = () => localStorage.getItem('readScreen') === '1';
let following = null; // the running timer, or null
function restartReading() {
  clearTimeout(following);
  following = reading() ? setTimeout(follow, 0) : null;
}

function showReading() {
  document.body.toggleAttribute('data-reading', reading());
  $('follow').textContent = reading() ? 'Parar de ler' : 'Ler da tela';
  $('follow').setAttribute('aria-pressed', String(reading()));
  $('followNote').textContent = reading() ? 'Lendo a auge…' : '';
  if (!reading()) showBoard([]);
}

function toggleReading() {
  localStorage.setItem('readScreen', reading() ? '0' : '1');
  $('search').value = '';
  $('odd').value = '';
  showReading();
  if (reading()) markOnPage(); else { state.onPage = new Set(); state.others = []; state.pageSport = null; listGames(); }
  restartReading();
  quote();
}

/** Runs one function of reader.js in the auge tab. Null without a tab. */
async function inAuge(name, arg) {
  const tabs = await chrome.tabs.query({ url: 'https://auge.bet/*' });
  const tab = tabs.find((t) => t.active) || tabs[0];
  if (!tab) return null;
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['reader.js'] });
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id },
    func: (n, a) => globalThis.augeReader[n](a), args: [name, arg] });
  return result;
}

/** Games on the auge page: the panel's own come first in the list, then the ones only the page has. */
async function markOnPage() {
  if (!reading() || $('check').hidden) return;
  const sport = $('sport').value;
  const games = state.games.filter((g) => g.sport === sport);
  const page = await inAuge('onPage', { sport, games: games.map(({ team1, team2, league }) => ({ team1, team2, league })) })
    .catch(() => null);
  if (!page || !reading() || sport !== $('sport').value) return;
  // The panel goes to the sport the user opens on auge, once: they can still choose another here.
  const moved = page.sport && page.sport !== state.pageSport;
  state.pageSport = page.sport;
  if (moved && page.sport !== sport) {
    $('sport').value = page.sport;
    $('sport').dispatchEvent(new Event('change'));
    return;
  }
  state.others = page.others.map((g) => ({ ...g, sport, onlyPage: true, matchupId: `page:${g.team1}|${g.team2}` }));
  // The open game stays in the list when the user moves to another page.
  if (onlyOnPage() && !state.others.some((g) => g.matchupId === state.game.matchupId)) state.others.push(state.game);
  state.onPage = new Set([...page.found.map((i) => games[i].matchupId), ...page.others.map((g) => `page:${g.team1}|${g.team2}`)]);
  // Nothing chosen yet: open on a game of the page.
  if (!state.chosen && state.onPage.size && !state.onPage.has(state.game?.matchupId)) { state.game = null; $('game').replaceChildren(); }
  listGames();
}

function showBoard(rows) {
  $('board').hidden = !rows.length;
  $('board').replaceChildren(...rows.map((r) => {
    const b = el('button'); b.type = 'button';
    b.setAttribute('aria-pressed', String(r.key === $('pick').value));
    b.append(el('span', '', [...$('pick').options].find((o) => o.value === r.key)?.textContent || ''), el('span', '', num(r.odd)),
      el('span', `edge ${r.rough ? 'rough' : r.edgePct < 0 ? 'below' : ''}`,
        r.edgePct == null ? '–' : `${r.rough ? '~' : ''}${r.edgePct > 0 ? '+' : ''}${num(r.edgePct, r.rough ? 0 : 1)}%`));
    b.addEventListener('click', () => {
      state.picked = true;
      $('pick').value = r.key;
      $('odd').value = num(r.odd);
      showBoard(rows);
      quote();
    });
    return b;
  }));
}

/** Score and minute from the page. Returns a problem code when its odds cannot be compared. */
async function applyScore(seen) {
  if (seen.problem) return seen.problem;
  if (/terminado|encerrado/i.test(seen.card.status)) return 'ended';
  const goals = seen.swapped ? [...seen.card.score].reverse() : seen.card.score;
  if (isTyped() && goals.length === 2) {
    const before = JSON.stringify(typedState());
    $('goals1').value = goals[0];
    $('goals2').value = goals[1];
    const minute = augeReader.minuteOf(seen.card.status);
    if (minute != null) { $('minute').value = minute; state.typedAt = Date.now(); }
    if (!typedReady() || typedStale()) return 'no_clock';
    if (JSON.stringify(typedState()) !== before) await loadLivePicks();
  } else if (isRunning() && !isTyped()) {
    const before = JSON.stringify(state.maps);
    state.maps = augeReader.mapScore(seen);
    if (!state.maps) return 'no_map';
    if (JSON.stringify(state.maps) !== before) await loadLivePicks();
  } else if (liveGame()?.id && goals.length === 2 && goals.join(' x ') !== liveGame().score) return 'score';
  // A live odd against a price from before the start would look like value.
  return goals.length && !liveSource() && !onlyOnPage() ? 'started' : null;
}

/** Every bet of a game that only the page has, with auge's own margin on it. */
function pageRows(card) {
  const team = (name) => name.replace(/^([12])(?= \(|$)/, (n) => (n === '1' ? card.team1 : card.team2));
  const open = card.outcomes.filter((o) => o.odd > 1 && o.name);
  const rows = open.map((o) => ({ key: `page|${o.market}|${o.name}`, odd: o.odd, edgePct: null }));
  fillPicks(open.map((o, i) => ({ key: rows[i].key, group: o.market, pick: team(o.name) })));
  state.margins = new Map(open.map((o, i) => {
    const same = card.outcomes.filter((x) => x.market === o.market);
    // Three double-chance legs pay two results each, and several lines share a title: only a plain pair or 1x2 adds up.
    const whole = same.every((x) => x.odd > 1) && (same.length === 2 || o.market.toLowerCase() === '1x2');
    return [rows[i].key, whole ? 100 * (same.reduce((sum, x) => sum + 1 / x.odd, 0) - 1) : 0];
  }));
  state.pageClock = [card.status, card.score.length === 4 ? `rounds ${card.score[0]} x ${card.score[1]}` : ''].filter(Boolean).join(', ');
  return rows;
}

async function follow() {
  const run = following;
  const seq = gameSeq;
  // The user moved on, or stopped, while the page was being read.
  const current = () => run === following && seq === gameSeq;
  const again = () => { following = setTimeout(follow, FOLLOW_MS); };
  if ($('check').hidden) { again(); return; }
  const game = pair();
  let rows = [];
  let problem = 'no_game';
  try {
    if (game) {
      const seen = await inAuge('findGame', { team1: game.team1, team2: game.team2, league: game.league });
      if (!current()) return;
      problem = seen ? await applyScore(seen) : 'no_tab';
      if (!current()) return;
      if (!problem && onlyOnPage()) rows = pageRows(seen.card);
      const odds = problem || rows.length ? [] : [...$('pick').options].filter((o) => o.value !== MANUAL)
        .map((o) => ({ key: o.value, odd: augeReader.oddOf(seen, o.value, game.sport).odd })).filter((o) => o.odd);
      if (odds.length) ({ rows } = await api('board', null, { odds, ...(isRunning() ? { typed: liveSource() } : liveSource() || { matchupId: game.matchupId }) }));
      else if (!problem && !rows.length) problem = state.liveReason ? '' : 'not_shown';
    }
  } catch (e) { problem = 'failed'; }
  if (!current()) return;
  // Until a bet is chosen, the first one on the page is judged.
  if (rows.length && !state.picked && !rows.some((r) => r.key === $('pick').value)) $('pick').value = rows[0].key;
  const row = rows.find((r) => r.key === $('pick').value);
  // An odd that is no longer on screen must not keep its verdict.
  $('odd').value = row ? num(row.odd) : '';
  showBoard(rows);
  const score = state.maps ? `Mapas ${state.maps.m1} x ${state.maps.m2}, rounds ${state.maps.r1} x ${state.maps.r2}. ` : isTyped() && typedReady() ? `${$('goals1').value} x ${$('goals2').value}, ${$('minute').value}'. ` : '';
  $('followNote').textContent = problem == null ? `${score}Lida às ${new Date().toLocaleTimeString('pt-BR')}.` : READ_PROBLEMS[problem] || state.liveReason;
  quote();
  if (problem !== 'ended') again();
}

function openLive(g) {
  state.live = g;
  state.chosen = true;
  state.game = null;
  $('sport').value = g.sport;
  $('search').value = '';
  listGames();
  $('game').value = MANUAL;
  $('team1').value = g.team1;
  $('team2').value = g.team2;
  $('manualPick').value = '';
  $('odd').value = '';
  chooseGame();
  showTab('check');
  if (!reading()) $('odd').focus();
}

function liveRow(g) {
  const b = el('button'); b.type = 'button';
  b.append(el('span', '', `${g.team1} x ${g.team2}`), el('span', 'score', g.score), el('span', 'meta', g.league),
    el('span', 'meta', g.clock));
  b.addEventListener('click', () => openLive(g));
  return b;
}

async function loadLive() {
  if (!$('liveGames').childElementCount) $('liveNote').textContent = 'Buscando jogos…';
  let d;
  try { d = await api('live'); } catch (e) { $('liveNote').textContent = e.message; return; }
  const sections = [];
  for (const [sport, name] of Object.entries(SPORT_NAMES)) {
    const games = d.games.filter((g) => g.sport === sport);
    if (games.length) sections.push(el('h2', '', `${name} (${games.length})`), ...games.map(liveRow));
  }
  $('liveGames').replaceChildren(...sections);
  const time = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  $('liveNote').textContent = `${d.games.length ? 'Toque num jogo para ver a análise e anotar.' : 'Nenhum jogo ao vivo nas fontes de placar.'}`
    + ` Atualizado às ${time}.${d.failed.length ? ` Sem resposta: ${d.failed.join(', ')}.` : ''}`;
  const running = state.games.filter((g) => g.running && g.sport === 'football' && !d.games.some((x) => x.sport === 'football' && x.team1 === g.team1)).length;
  $('typedGames').hidden = !running;
  $('typedGames').textContent = `Mais ${running} ${running === 1 ? 'jogo' : 'jogos'} de futebol sem placar na ESPN`;
  // The score of the open game moves on too.
  const open = liveGame();
  if (open) state.live = d.games.find((g) => g.sport === open.sport && g.team1 === open.team1 && g.team2 === open.team2) || open;
  showLiveHint();
  if (open && !$('check').hidden) loadAnalysis();
}

function listGames() {
  const text = $('search').value.trim().toLowerCase();
  const keep = $('game').value;
  const found = [...state.games, ...state.others].filter((g) => g.sport === $('sport').value
    && (!text || `${g.team1} ${g.team2} ${g.league}`.toLowerCase().includes(text)));
  found.sort((a, b) => state.onPage.has(b.matchupId) - state.onPage.has(a.matchupId));
  const options = found.map((g) => {
    const o = el('option', '', `${state.onPage.has(g.matchupId) && !g.onlyPage ? 'Na tela · ' : ''}${g.onlyPage ? g.live ? 'Ao vivo, sem preço justo' : 'Sem preço justo' : g.running ? 'Em andamento' : when(g.startAt)} · ${g.team1} x ${g.team2}`); o.value = g.matchupId; o.title = g.league;
    return o;
  });
  const manual = el('option', '', 'Outro jogo (fora da lista)'); manual.value = MANUAL;
  $('game').replaceChildren(...options, manual);
  if ([...$('game').options].some((o) => o.value === keep)) $('game').value = keep;
  if ($('game').value !== keep || !state.game) chooseGame();
}

// The score goes into the text of a live bet: later it is the only record of the moment the odd was seen.
function manualPick() {
  const text = $('manualPick').value.trim();
  const g = isTyped() && typedReady() ? { score: `${$('goals1').value} x ${$('goals2').value}`, clock: `${$('minute').value}'` } : liveGame();
  return g && text ? `${text} (${[g.score, g.clock].filter(Boolean).join(', ')})` : text;
}

async function save(mode) {
  const p = pair();
  const buttons = [$('savePaper'), $('saveReal')];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    if (!p) throw new Error(ERRORS.time_invalido);
    if (typedStale()) throw new Error('Atualize o placar e o minuto antes de anotar.');
    const common = { mode, odd: $('odd').value, stake: $('stake').value, boost: $('boost').checked };
    const e = await api('entry', null, hasLivePick()
      ? { ...common, ...(isRunning() ? { typed: liveSource() } : { liveId: liveGame().id }), key: $('pick').value } : isManual() || isRunning() || onlyOnPage()
      ? { ...common, sport: p.sport, team1: p.team1, team2: p.team2, league: p.league, startAt: p.startAt, pick: onlyOnPage() ? `${$('pick').selectedOptions[0]?.textContent || ''} (${state.pageClock})`.slice(0, 80) : manualPick() }
      : { ...common, matchupId: p.matchupId, key: $('pick').value });
    $('saved').textContent = `${mode === 'real' ? 'Aposta feita' : 'Aposta no papel'} anotada (nº ${e.id}). Marque o resultado em Anotações.`;
    $('odd').value = '';
    $('boost').checked = false;
    quote();
  } catch (e) { $('saved').textContent = e.message; }
  buttons.forEach((b) => { b.disabled = false; });
}

function totalsTable(d) {
  const t = el('table');
  const head = el('tr');
  ['', 'Fechadas', 'Lucro', 'ROI', 'CLV'].forEach((h) => head.append(el('th', '', h)));
  const thead = el('thead'); thead.append(head);
  const body = el('tbody');
  for (const [mode, name] of [['paper', 'Papel'], ['real', 'Real']]) {
    for (const [span, label] of [['today', 'hoje'], ['all', 'total']]) {
      const s = d.totals[mode][span];
      const tr = el('tr');
      tr.append(el('th', '', `${name}, ${label}`), el('td', '', String(s.n)), el('td', '', brl(s.profit)),
        el('td', '', s.staked ? `${num((100 * s.profit) / s.staked, 0)}%` : '–'),
        el('td', '', s.clvN ? `${num(s.clv, 1)}%` : '–'));
      body.append(tr);
    }
  }
  t.append(thead, body);
  return t;
}

const RESULTS = { win: 'Ganhou', loss: 'Perdeu', void: 'Anulada' };
function entryItem(e) {
  const li = el('li');
  const facts = [e.mode === 'real' ? 'Real' : 'Papel', `odd ${num(e.odd)}`, brl(e.stake_brl)];
  if (e.p_fair) facts.push(`justa ${num(1 / e.p_fair)}`);
  if (e.clv_pct != null) facts.push(`CLV ${num(e.clv_pct, 1)}%`);
  if (e.is_boost) facts.push('turbinada');
  li.append(el('div', 'meta', `nº ${e.id} · ${when(e.created_at)} · ${e.team1} x ${e.team2}`), el('div', 'pick', e.pick),
    el('div', 'meta', facts.join(' · ')));
  const row = el('div', 'settle');
  const button = (label, result) => {
    const b = el('button', '', label); b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      await api('settle', null, { id: e.id, result }).catch((err) => { b.disabled = false; b.title = err.message; });
      loadJournal();
    });
    return b;
  };
  if (e.result) row.append(el('span', '', `${RESULTS[e.result]} · ${brl(e.profit_brl)}`), button('Corrigir', null));
  else for (const [r, label] of Object.entries(RESULTS)) row.append(button(label, r));
  li.append(row);
  return li;
}

async function loadJournal() {
  const d = await api('journal').catch(() => null);
  if (!d) return;
  state.limitHit = d.limitHit;
  state.limitBrl = d.limitBrl;
  if (!$('stake').value) $('stake').value = num(d.unitBrl);
  $('totals').replaceChildren(totalsTable(d), el('p', 'hint', `Limite de perda real por dia: ${brl(d.limitBrl)}${d.limitHit ? ', atingido.' : '.'}`));
  $('entries').replaceChildren(...(d.entries.length ? d.entries.map(entryItem) : [el('li', 'meta', 'Nenhuma aposta anotada ainda.')]));
}

const TABS = { check: ['tabCheck', () => quote()], live: ['tabLive', () => loadLive()], journal: ['tabJournal', () => loadJournal()] };
function showTab(open) {
  for (const [name, [button]] of Object.entries(TABS)) {
    $(name).hidden = name !== open;
    $(button).setAttribute('aria-pressed', String(name === open));
  }
  TABS[open][1]();
}

async function start() {
  try {
    await loadJournal();
    const d = await api('games');
    state.games = d.games;
    const keep = $('sport').value;
    $('sport').replaceChildren(...d.sports.map((s) => {
      const o = el('option', '', `${SPORT_NAMES[s]} (${d.games.filter((g) => g.sport === s).length})`); o.value = s;
      return o;
    }));
    // The first sport with games opens; an empty CS list would open on "Outro jogo".
    $('sport').value = keep || d.sports.find((s) => d.games.some((g) => g.sport === s)) || d.sports[0];
    listGames();
    markOnPage();
  } catch { /* the offline message is already on screen */ }
}

// A timer per field: moving on to the odd must not cancel the score just typed.
const soon = (fn) => { let timer; return () => { clearTimeout(timer); timer = setTimeout(fn, 300); }; };
// Emptied first, so the new sport opens on its first game instead of keeping "Outro jogo" from the last one.
$('sport').addEventListener('change', () => { state.game = null; state.chosen = false; state.onPage = new Set(); state.others = []; $('game').replaceChildren(); listGames(); markOnPage(); });
$('search').addEventListener('input', soon(listGames));
$('game').addEventListener('change', () => { state.chosen = true; chooseGame(); });
$('typedGames').addEventListener('click', () => {
  $('sport').value = 'football';
  $('search').value = '';
  state.game = null;
  $('game').replaceChildren();
  listGames();
  showTab('check');
});
const typedChanged = () => { state.typedAt = Date.now(); if (typedReady()) loadLivePicks(); else { $('pick').replaceChildren(); quote(); } };
for (const id of ['goals1', 'goals2', 'minute']) $(id).addEventListener('input', soon(typedChanged));
$('red').addEventListener('change', typedChanged);
$('pick').addEventListener('change', () => { showPickFields(); quote(); });
$('odd').addEventListener('input', soon(quote));
$('follow').addEventListener('click', toggleReading);
for (const id of ['team1', 'team2']) $(id).addEventListener('change', () => { showLiveHint(); showPickFields(); loadAnalysis(); quote(); });
$('savePaper').addEventListener('click', () => save('paper'));
$('saveReal').addEventListener('click', () => save('real'));
for (const [name, [button]] of Object.entries(TABS)) $(button).addEventListener('click', () => showTab(name));
$('retry').addEventListener('click', start);
// The panel stays open for hours: keep the list and the price age current.
// In play the minute moves the price: the open bet is judged again far more often than a pre-match one.
setInterval(() => { if (!$('check').hidden && hasLivePick()) quote(); }, 20000);
setInterval(() => { if (!$('live').hidden || liveGame()) loadLive(); }, 60000);
setInterval(() => { api('games').then((d) => { state.games = d.games; return markOnPage(); }).catch(() => {}); if (!$('check').hidden) quote(); }, 60000);
setInterval(markOnPage, 10000);
showReading();
start();
