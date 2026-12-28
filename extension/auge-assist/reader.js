'use strict';
// Reads one game's card on the auge tab the user has open: teams, score, minute and the odds shown. It runs in that page
// only while the user follows a game, returns that game alone, and never clicks, types or sends anything.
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
  const isVideoGame = (card) => /efutebol|ebasquete|e-?soccer|\d+ min (play|de jogo)/i.test(card.league)
    || /\(E\)/.test(card.team1 + card.team2);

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

  /** The odd shown for a bet of the panel (key = scope|market|line|side), or why there is none. */
  function oddOf({ card, swapped }, key, sport) {
    const [scope, market, lineText, side] = key.split('|');
    if (scope !== '0' && scope !== 'live') return { problem: 'not_shown' };
    // Elsewhere a line may count sets, games, maps or rounds, and the card does not say which.
    if (market !== 'moneyline' && sport !== 'football' && sport !== 'basket') return { problem: 'not_shown' };
    const n = (team) => ((team === 'team1') !== swapped ? '1' : '2');
    const line = Number(lineText);
    let name;
    if (market === 'moneyline') name = side === 'draw' ? 'empate' : n(side);
    else if (market === 'total') name = `${side === 'over' ? 'mais' : 'menos'} de ${line}`;
    else if (market === 'spread') name = `${n(side)} (${side === 'team1' ? line : -line})`;
    else if (market === 'double_chance') {
      name = side === 'team1_team2' ? '1 ou 2' : n(side.slice(0, 5)) === '1' ? '1 ou empate' : 'empate ou 2';
    } else return { problem: 'not_shown' };
    const found = card.outcomes.filter((o) => o.name === name);
    // Two markets with the same labels, or a draw outside football (regulation time only): not surely the same bet.
    if (found.length !== 1 || (market === 'moneyline' && sport !== 'football' && card.outcomes.some((o) => o.name === 'empate'))) {
      return { problem: 'not_shown' };
    }
    const [outcome] = found;
    return outcome.odd > 1 ? { odd: outcome.odd } : { problem: 'closed' };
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
          return { name: labelName(label?.textContent || ''),
            odd: Number(leaves(plate, id('outcomePlateName')).at(-1)) || null };
        }),
      };
    }).filter((c) => c.team1 && c.team2);
  }

  // Both run in the auge page. The sportsbook lives in an open shadow root.
  const cards = () => [document, ...[...document.querySelectorAll('*')].map((e) => e.shadowRoot).filter(Boolean)].flatMap(cardsOf);
  const findGame = (wanted) => pick(cards(), wanted);
  /** Which of the panel's own games are on the page, by position in the list. Nothing else leaves the page. */
  function onPage(games) {
    const shown = cards();
    return games.flatMap((g, i) => (pick(shown, g).card ? [i] : []));
  }

  return { findGame, onPage, labelName, pick, sameTeam, minuteOf, oddOf };
})();
if (typeof module !== 'undefined') module.exports = globalThis.augeReader;
