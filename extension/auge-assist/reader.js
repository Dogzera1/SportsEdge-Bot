'use strict';
// Reads the auge tab the user has open: the names of the games listed, and score and odds of the one followed. It runs
// only while reading is on, and never clicks, types or sends anything.
// Wrapped so that it can be injected again on every read.
globalThis.augeReader = (() => {
  const GENERIC = new Set(['fc', 'sc', 'cf', 'ac', 'afc', 'cd', 'ca', 'ec', 'club', 'clube', 'sports', 'de', 'do', 'da', 'the',
    'team', 'esports', 'gaming']);
  const words = (s) => {
    const all = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const own = all.filter((w) => !GENERIC.has(w));
    return own.length ? own : all;
  };
  const sameWord = (a, b) => a === b || ((Math.min(a.length, b.length) >= 4 || a.length === 1 || b.length === 1)
    && (a.startsWith(b) || b.startsWith(a)));
  /** "United SC" = "United Sports Club", "A. Fils" = "Arthur Fils": every word of the shorter name is in the longer. */
  function sameTeam(a, b) {
    const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
    return short.length > 0 && short.some((w) => w.length > 1) && short.every((w) => long.some((l) => sameWord(w, l)));
  }

  // A club's women, youth and video-game sides carry the club's name.
  const kind = (text) => [/wom[ae]n|femin|\(f\)/i.test(text), /\bu-?\d{2}\b|sub-?\d{2}/i.test(text)].join();
  const isVideoGame = (card) => /efutebol|ebasquete|e-?soccer|\d+ min (play|de jogo)|intelig[eê]ncia artificial|\b2x2\b/i.test(card.league)
    || /\(E\)|\[AI\]/.test(card.team1 + card.team2);

  /** The one card of the wanted game, or why there is none. swapped: the page lists the sides the other way round. */
  function pick(cards, wanted) {
    const found = cards.filter((c) => !isVideoGame(c)).map((card) => ({ card,
      swapped: !(sameTeam(card.team1, wanted.team1) && sameTeam(card.team2, wanted.team2)) }))
      .filter(({ card, swapped }) => !swapped || (sameTeam(card.team1, wanted.team2) && sameTeam(card.team2, wanted.team1)))
      .filter(({ card }) => !wanted.league || kind(`${card.league} ${card.team1}`) === kind(`${wanted.league} ${wanted.team1}`));
    if (found.length !== 1) return { problem: !cards.length ? 'no_cards' : found.length ? 'ambiguous' : 'not_found' };
    return found[0];
  }

  /** "39′ 1ª parte" → 39. Added time stays at 45 or 90. Null when the page shows no minute. */
  function minuteOf(status) {
    if (/intervalo/i.test(status)) return 45;
    const m = String(status || '').match(/(\d{1,3})\s*(?:\+\s*\d+)?\s*[′'’]/);
    if (!m) return null;
    return Math.min(Number(m[1]), /1ª/.test(status) ? 45 : 90);
  }

  /** Maps and rounds of a CS card, the wanted team first. The page lists rounds, then maps won. Null without them. */
  function mapScore({ card, swapped }) {
    const [r1, r2, m1, m2] = card.score;
    const onMap = Number(String(card.status).match(/(\d)\s*º mapa/i)?.[1]);
    if (card.score.length !== 4 || card.score.some((n) => !Number.isInteger(n)) || onMap !== m1 + m2 + 1) return null;
    return swapped ? { m1: m2, m2: m1, r1: r2, r2: r1 } : { m1, m2, r1, r2 };
  }

  // Titles as in lib/auge-market-map.js. Pinnacle's period 0 is the whole game; its lines there count maps or sets.
  const WHOLE = {
    football: { moneyline: '1x2', double_chance: 'hipótese dupla', total: 'total', spread: 'handicap' },
    basket: { moneyline: 'vencedor (incl. prolongamento)', total: 'total (incl. prolongamento)', spread: 'handicap (incl. prolongamento)' },
    tennis: { moneyline: 'vencedor', total: 'total de sets', spread: 'set handicap' },
  };
  const ESPORT = { moneyline: 'vencedor', total: 'total de mapas', spread: 'handicap de mapa' };
  function titleFor(sport, period, market) {
    if (!period) return (WHOLE[sport] || ESPORT)[market];
    if (sport === 'football') return period === 1 ? { total: '1º parte - total', spread: '1º parte - handicap' }[market] : undefined;
    if (sport === 'tennis') return market === 'moneyline' ? `set ${period} - vencedor` : undefined;
    if (sport === 'basket') return undefined;
    if (market === 'moneyline') return `mapa ${period} - vencedor`;
    if (sport === 'cs' || sport === 'valorant') return `mapa ${period} - ${market === 'total' ? 'total de rondas' : 'ronda handicap'}`;
    return sport === 'dota2' ? `mapa ${period} - ${market === 'total' ? 'total de kills' : 'kill handicap'}` : undefined;
  }

  /** The odd shown for a bet of the panel (key = period|market|line|side, "live" before the period in play), or why not. */
  function oddOf({ card, swapped }, key, sport) {
    const [scope, market, lineText, side] = key.split('|');
    const title = titleFor(sport, Number(scope.replace('live', '')), market);
    if (!title) return { problem: 'not_shown' };
    const n = (team) => ((team === 'team1') !== swapped ? '1' : '2');
    const line = Number(lineText);
    let name;
    if (market === 'moneyline') name = side === 'draw' ? 'empate' : n(side);
    else if (market === 'total') name = `${side === 'over' ? 'mais' : 'menos'} de ${line}`;
    else if (market === 'spread') name = `${n(side)} (${side === 'team1' ? line : 0 - line})`;
    else name = side === 'team1_team2' ? '1 ou 2' : n(side.slice(0, 5)) === '1' ? '1 ou empate' : 'empate ou 2';
    const found = card.outcomes.filter((o) => o.market.toLowerCase() === title && o.name.toLowerCase() === name);
    if (found.length !== 1) return { problem: 'not_shown' };
    return found[0].odd > 1 ? { odd: found[0].odd } : { problem: 'closed' };
  }

  /** A handicap label, "(-1) 1" on the page, becomes "1 (-1)". */
  function labelName(text) {
    const clean = text.trim().replace(/\s+/g, ' ');
    const m = clean.match(/^(.*?)\s*\(([-+]?\d+(?:\.\d+)?)\)\s*(.*)$/);
    return m ? `${m[1] || m[3]} (${Number(m[2])})` : clean;
  }

  const id = (name) => `[data-editor-id="${name}"]`;
  function leaves(el, skip = '') {
    return [...el.querySelectorAll('*')].filter((e) => !e.children.length && e.textContent.trim() && !(skip && e.closest(skip)))
      .map((e) => e.textContent.trim());
  }

  /** The title over a bet, such as "Mapa 1 - vencedor": the names "1" and "2" repeat under every one. */
  function titleOf(plate) {
    let block = plate;
    while (block && !block.querySelector(id('eventCardTableHeader'))) block = block.parentElement;
    return block?.querySelector(id('eventCardTableHeader')).textContent.trim() || '';
  }

  function cardsOf(root) {
    return [...root.querySelectorAll(id('eventCardContent'))].map((content) => {
      let box = content;
      while (box.parentElement && box.parentElement.querySelectorAll(id('eventCardContent')).length === 1) box = box.parentElement;
      const names = leaves(content, ['eventCardStatusLabel', 'eventPlateScore', 'betBuilderLabel', 'favouritesIcon'].map(id).join())
        .filter((t) => !/^\d{1,2}:\d{2}$|^(hoje|amanhã)\b|^\d{1,2}[./]\d{1,2}/i.test(t)).slice(-2);
      const score = content.querySelector(id('eventPlateScore'));
      return {
        league: leaves(box.querySelector(id('eventCardCategory')) || content).join(' '),
        status: content.querySelector(id('eventCardStatusLabel'))?.textContent.trim() || '',
        team1: names[0] || '', team2: names[1] || '',
        score: score ? leaves(score).map(Number) : [],
        outcomes: [...box.querySelectorAll(id('outcomePlate'))].map((plate) => {
          const label = plate.querySelector(id('outcomePlateName'));
          return { market: titleOf(plate), name: labelName(label?.textContent || ''),
            odd: Number(leaves(plate, id('outcomePlateName')).at(-1)) || null };
        }),
      };
    }).filter((c) => c.team1 && c.team2);
  }

  // Both run in the auge page. The sportsbook lives in an open shadow root.
  const cards = () => [document, ...[...document.querySelectorAll('*')].map((e) => e.shadowRoot).filter(Boolean)].flatMap(cardsOf);
  const findGame = (wanted) => pick(cards(), wanted);
  // The sport of the page, from its address.
  const SLUGS = { cs: 'counter-strike', football: '/soccer', basket: '/basketball', tennis: '/tennis', dota2: 'dota', lol: 'league-of-legends',
    valorant: 'valorant' };
  /** { sport, found: positions of the panel's own games on the page, others: names of the games it does not have }. */
  function onPage({ sport, games }) {
    const shown = cards().filter((c) => !isVideoGame(c));
    const picked = games.map((g) => pick(shown, g).card);
    return { sport: Object.keys(SLUGS).find((s) => location.pathname.includes(SLUGS[s])) || null,
      found: picked.flatMap((c, i) => (c ? [i] : [])),
      others: location.pathname.includes(SLUGS[sport]) ? shown.filter((c) => !picked.includes(c))
        .map(({ team1, team2, league, score }) => ({ team1, team2, league, live: score.length > 0 })) : [] };
  }

  return { findGame, onPage, mapScore, labelName, pick, sameTeam, minuteOf, oddOf };
})();
if (typeof module !== 'undefined') module.exports = globalThis.augeReader;
