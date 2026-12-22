'use strict';

/**
 * lib/auge-site.js — the auge.bet page actions the bettor needs (Playwright, persistent Chromium profile).
 * Every selector of the site lives in this file. auge runs the Betby sportsbook inside an open shadow root;
 * Playwright's CSS engine pierces it, and Betby tags its widgets with stable `data-editor-id` attributes.
 *
 * Recon 2026-12-17, logged out (headless):
 * - A sign-up modal opens on every load; its close button is `button[aria-label="Fechar"]` (light DOM).
 * - Search (`[data-cy=ic-search]` → `input[type=search]`) replaces the list with event cards
 *   (`a[data-editor-id=eventCardContent]`, href /sportsbook/<sport-slug>/<category>/<tournament>/<slug>-<id>),
 *   innerText = [status label, team1, team2, ...live score]. It is fuzzy ("Sinner" finds "Inner Circle"), needs
 *   ≥3 characters ("T1" finds nothing), shows live events too, and lists e-sim events with names ending "(E)".
 *   Individual sports show "Last, First".
 * - Event page: tabs `eventMarketTab` (Principais, Partida, Mapa N, Totais, Handicaps, Criar Aposta = bet
 *   builder, skipped); `marketCard` → `marketCardHeader` (title) → `outcomePlate` (`marketCardOutcomeName`, odd in
 *   the last line). Winner cards name plates 1 / empate / 2. Line cards have two `marketCardOutcomeCellHeader`
 *   columns (home team, away team | Mais De, Menos De), plates row-major, the name is the line of that column's
 *   side; "Mostrar tudo" (`marketCardShowMoreBtn`) reveals the other lines. Football quarter lines live only in
 *   "Handicap (Asiático)", whole and half lines in "Handicap" and "Total".
 * - Bet slip: clicking a plate adds `betslipSelection` (`betslipSelectionOdd`, `betslipStakeInput` prefilled with
 *   R$15; its children are the event link and, last, the close × in a div). `betslipAcceptOddsButton` opens the
 *   odds-change setting, default "Aceitar quaisquer mudanças de odds". `quickBetSwitcher`: the active mode's icon
 *   has pointer-events none; quick bet places on the plate click, so it must be off. Logged out the slip
 *   shows `betSlipLoginButton`.
 * NOT seen (needs the logged-in profile): the place-bet button, the post-confirm receipt and its ticket id, and
 * the logged-in header. Those parts are written to fail safe: no button → error before confirm; anything but a
 * receipt with a ticket id after confirm → `unknown`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { log } = require('./utils');
const { nameMatches } = require('./name-match');
const { CS_ALIASES, LOL_ALIASES } = require('./esports-aliases');
const { tennisSinglePlayerNameMatch } = require('./tennis-match');

const SITE = 'https://auge.bet';
const SPORTSBOOK = `${SITE}/sportsbook`;
const PROFILE_DIR = path.join(os.homedir(), '.sportsedge', 'auge-profile');
const BRT_OFFSET_MS = 3 * 60 * 60 * 1000;
const KICKOFF_TOLERANCE_MS = 2 * 60 * 60 * 1000;
const CONFIRM_WAIT_MS = 30 * 1000;
const EPS = 1e-9;

const SEL = {
  modalClose: 'button[aria-label="Fechar"]',
  sportsbookReady: '[data-editor-id=betslipHeader]',
  searchIcon: '[data-cy=ic-search]',
  searchInput: 'input[type=search]',
  eventCard: 'a[data-editor-id=eventCardContent]',
  statusLabel: '[data-editor-id=eventCardStatusLabel]',
  marketTab: '[data-editor-id=eventMarketTab]',
  marketCard: '[data-editor-id=marketCard]',
  marketHeader: '[data-editor-id=marketCardHeader]',
  showMore: '[data-editor-id=marketCardShowMoreBtn]',
  plate: '[data-editor-id=outcomePlate]',
  tableMarket: '[data-editor-id=tableMarketWrapper]',
  tablePlate: '[data-editor-id=tableOutcomePlate]',
  plateName: '[data-editor-id=marketCardOutcomeName]',
  cellHeader: '[data-editor-id=marketCardOutcomeCellHeader]',
  slipSelection: '[data-editor-id=betslipSelection]',
  slipSelectionRemove: '[data-editor-id=betslipSelection] > div:last-child',
  slipOdd: '[data-editor-id=betslipSelectionOdd]',
  slipStakeInput: '[data-editor-id=betslipStakeInput] input',
  slipTotalLine: '[data-editor-id=betslipTotalLine]',
  slipLogin: '[data-editor-id=betSlipLoginButton]',
  // The slip sits in rightSidebar on list pages and in betslipContent on event pages (never both seen at once).
  slipContainerIds: ['rightSidebar', 'betslipContent'],
  quickBetSwitcher: '[data-editor-id=quickBetSwitcher]',
  quickBetOffIcon: '[data-editor-id=quickBetIconBetSlip]',
  acceptOddsButton: '[data-editor-id=betslipAcceptOddsButton]',
  oddsPopup: '[data-editor-id=betslipOddsChangePopup]',
  oddsPopupClose: '[data-editor-id=betslipOddsChangePopup] > svg',
  oddsRadio: '[data-editor-id=betslipRadioButton]',
};
// Live (seen 2026-12-18, CS map 3), Betby drops the "Mapa N - vencedor" card and shows the map winner as the
// "Vencedor" row of a "Mapa N - linhas principais" table: a header row of the two teams, then per row a label and
// one plate per team.
const mapLinesTitle = (n) => `Mapa ${n} - linhas principais`;
const TABLE_WINNER_ROW = 'Vencedor';
const PLACE_BUTTON_RE =/^(fazer aposta|apostar|colocar aposta|confirmar aposta)/i;
const ACCEPT_HIGHER_TEXT = 'Aceitar mudanças de odds mais altas';
const SKIP_TAB_RE = /criar aposta/i;
const CAPTCHA_TITLE_RE = /just a moment|attention required|verifica/i;
const CAPTCHA_FRAME_RE = /captcha|challenges\.cloudflare|turnstile/i;
const LIMITED_RE = new RegExp(['conta (está |foi )?(limitada|restringida|suspensa|bloqueada)',
  'apostas? (estão |foram |está |foi )?(limitadas?|restringidas?)',
  'limite de aposta (foi )?reduzid'].join('|'), 'i');
const RECEIPT_RE = /aposta (foi )?(aceite|aceita|realizada|efetuada|colocada|confirmada)/i;
const TICKET_RE = /(?:id|n\.?º|bilhete|ticket)[^0-9\n]{0,20}([0-9]{6,})/i;
const REFUSED_RE = new RegExp(['\\berro\\b', 'recusad', 'rejeitad', 'insuficiente', 'não foi possível', 'limite',
  'alteraç(ão|ões) de odds', 'odds? mud'].join('|'), 'i');

const SPORT_SLUG = {
  football: 'soccer', basket: 'basketball', tennis: 'tennis', cs: 'counter-strike', lol: 'league-of-legends',
  dota2: 'dota-2', valorant: 'valorant', mma: 'mixed-martial-arts', darts: 'darts', snooker: 'snooker',
  tabletennis: 'table-tennis',
};
const ALIASES = { cs: CS_ALIASES, lol: LOL_ALIASES };
const MONTHS = { jan: 0, fev: 1, mar: 2, abr: 3, mai: 4, jun: 5, jul: 6, ago: 7, set: 8, out: 9, nov: 10, dez: 11 };
const RELATIVE_DAYS = [['hoje,', 0], ['amanhã,', 1], ['depois de amanhã,', 2]];
const WINNER_NAME ={ home: '1', away: '2', draw: 'empate' };

const firstLine = (e) => String(e.message || e).split('\n')[0].slice(0, 200);
// "15.00", "R$ 10,00", "R$ 1.234,50": the last separator is the decimal one.
function parseMoney(text) {
  const s = String(text || '').replace(/[^\d.,]/g, '');
  const dec = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
  if (!s) return NaN;
  if (dec < 0) return Number(s);
  return Number(`${s.slice(0, dec).replace(/[.,]/g, '')}.${s.slice(dec + 1)}`);
}

// The only click on the place button. Anything but an explicit dry === false is a dry run and never clicks.
async function pressPlaceButton(button, dry) {
  if (dry !== false) return false;
  await button.click();
  return true;
}

const pauseMs = () => 2000 + Math.random() * 4000;
// Live: a round can move the odd within seconds, so the human-like pace is traded for speed there.
const livePauseMs = () => 500 + Math.random() * 1000;
// Long enough to cover a series (live-fair alerts the same match map after map), short enough to drop old pairs.
const EVENT_CACHE_MS = 3 * 60 * 60 * 1000;
const MARKETS_WAIT_MS = 10000;
const SEARCH_WAIT_MS = 6000;
const normText = (s) => String(s || '').toLowerCase().replace(/[‐-―−]/g, '-').replace(/\s*-\s*/g, '-')
  .replace(/\s+/g, ' ').trim();
const parseOdd = (s) => {
  const v = Number(String(s || '').trim().replace(',', '.'));
  return Number.isFinite(v) && v > 1 ? v : null;
};

// The settle matcher, weak substrings rejected. Betby shows individuals as "Last, First" and e-sims with "(E)".
function sameTeam(sport, ours, theirs) {
  if (!ours || !theirs || /\(E\)\s*$/.test(theirs)) return false;
  if (sport === 'tennis') return !theirs.includes('/') && tennisSinglePlayerNameMatch(theirs, ours);
  const m = /^([^,]+),\s*(.+)$/.exec(theirs);
  const r = nameMatches(ours, m ? `${m[2]} ${m[1]}` : theirs, { aliases: ALIASES[sport] });
  return r.match && r.method !== 'substring_weak';
}

// Card labels are BRT wall clock (the browser runs in America/Sao_Paulo): "Hoje, 21:00", "Amanhã, 15:00",
// "Depois de amanhã, 12:00", "20 de dez., 11:00", "15 de jan. de 2027, 13:00". Live labels ("1º mapa") → null.
function parseCardKickoff(label, nowMs) {
  const s = String(label || '').trim().toLowerCase();
  const hm = /(\d{1,2}):(\d{2})$/.exec(s);
  if (!hm) return null;
  const brt = new Date(nowMs - BRT_OFFSET_MS);
  const at = (y, mo, d) => Date.UTC(y, mo, d, Number(hm[1]), Number(hm[2])) + BRT_OFFSET_MS;
  const rel = RELATIVE_DAYS.find(([prefix]) => s.startsWith(prefix));
  if (rel) return at(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate() + rel[1]);
  // A date without a year is in the current BRT year: auge writes the year out for the next one.
  const m = /^(\d{1,2}) de ([a-zç]{3})\.?(?: de (\d{4}))?,/.exec(s);
  if (!m || !(m[2] in MONTHS)) return null;
  return at(m[3] ? Number(m[3]) : brt.getUTCFullYear(), MONTHS[m[2]], Number(m[1]));
}

// Search cards → the one event of this pair, oriented. Ambiguous (two events of the pair fit) → null.
function pickEvent(cards, { sport, team1, team2, startAt }, nowMs) {
  const slug = SPORT_SLUG[sport];
  const startMs = startAt ? Date.parse(startAt) : NaN;
  const found = new Map();
  for (const c of cards) {
    if (!slug || !String(c.href).startsWith(`/sportsbook/${slug}/`)) continue;
    if (!c.lines.length || c.lines[0] !== c.label) continue;
    const [home, away] = c.lines.slice(1, 3);
    let swapped;
    const s = (ours, theirs) => sameTeam(sport, ours, theirs);
    // Each of our names must fit exactly one side, or the orientation (and so the bet side) is a guess.
    if (s(team1, home) && s(team2, away) && !s(team1, away) && !s(team2, home)) swapped = false;
    else if (s(team1, away) && s(team2, home) && !s(team1, home) && !s(team2, away)) swapped = true;
    else continue;
    if (Number.isFinite(startMs)) {
      const kick = parseCardKickoff(c.label, nowMs);
      // No kickoff on the card = live: only a match that already started can be it.
      if (kick == null ? startMs > nowMs + KICKOFF_TOLERANCE_MS : Math.abs(kick - startMs) > KICKOFF_TOLERANCE_MS) {
        continue;
      }
    }
    found.set(c.href, { url: SITE + c.href, home, away, swapped });
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

// "-1.5", "3", "(-1.5)1" (list view) → number; anything else (e.g. split quarter lines) → null.
function parseLine(name) {
  const s = String(name || '').trim().replace(/[−–]/g, '-');
  const m = /^(?:\(([+-]?\d+(?:\.\d+)?)\)\s*[12]?|([+-]?\d+(?:\.\d+)?))$/.exec(s);
  return m ? Number(m[1] ?? m[2]) : null;
}

/**
 * Index of the plate for `sel` in one market card, or null when it is absent or the card does not have the
 * shape we know. plates: [{ name, oddText }] in DOM order; headers: column header texts.
 */
function pickPlate(plates, headers, sel, event) {
  if (sel.line == null) {
    const target = WINNER_NAME[sel.selection];
    const idx = plates.map((p, i) => (normText(p.name) === target ? i : -1)).filter(i => i >= 0);
    return idx.length === 1 ? idx[0] : null;
  }
  if (headers.length !== 2 || plates.length % 2 !== 0) return null;
  const isTotal = sel.selection === 'over' || sel.selection === 'under';
  if (isTotal ? !(/^mais/i.test(headers[0]) && /^menos/i.test(headers[1]))
    : !(normText(headers[0]) === normText(event.home) && normText(headers[1]) === normText(event.away))) return null;
  const col = sel.selection === 'home' || sel.selection === 'over' ? 0 : 1;
  const hits = [];
  for (let row = 0; row < plates.length / 2; row++) {
    const a = parseLine(plates[row * 2].name);
    const b = parseLine(plates[row * 2 + 1].name);
    // A row must pair one line from both sides; anything else means the grid is not what we think it is.
    if (a == null || b == null || Math.abs((isTotal ? a - b : a + b)) > EPS) return null;
    const mine = col === 0 ? a : b;
    if (Math.abs(mine - sel.line) < EPS) hits.push(row * 2 + col);
  }
  return hits.length === 1 ? hits[0] : null;
}

// Plate ordinal (among the table's plates) of our side in row `rowLabel`, or null when the table is not the shape
// we expect: the event's teams as the header in event order, one such row, exactly two plates in it.
function pickTableRow(tokens, rowLabel, sel, event) {
  if (sel.line != null || (sel.selection !== 'home' && sel.selection !== 'away')) return null;
  const texts = tokens.filter(k => k.kind === 'text').map(k => normText(k.text));
  const h = texts.indexOf(normText(event.home));
  if (h < 0 || texts[h + 1] !== normText(event.away)) return null;
  const rows = tokens.map((k, i) => (k.kind === 'text' && normText(k.text) === normText(rowLabel) ? i : -1))
    .filter(i => i >= 0);
  if (rows.length !== 1) return null;
  const r = rows[0];
  const isPlate = (i) => tokens[i] && tokens[i].kind === 'plate';
  if (!isPlate(r + 1) || !isPlate(r + 2) || isPlate(r + 3)) return null;
  const at = r + (sel.selection === 'home' ? 1 : 2);
  return tokens.slice(0, at).filter(k => k.kind === 'plate').length;
}

const LOCK_FILE = 'sportsedge-bettor.lock';

function pidAlive(pid) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists but belongs to another user
  }
}

// Chromium does not stop a second headless launch on the same persistent profile (seen live 2026-12-18), so two
// bettors, or the bettor and `npm run auge-login`, would share one session. A pid file is the lock; a holder that is
// no longer running is taken over. Returns the release function.
function acquireProfileLock(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const file = path.join(profileDir, LOCK_FILE);
  const take = () => fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  try {
    take();
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const holder = Number(fs.readFileSync(file, 'utf8'));
    if (pidAlive(holder)) {
      throw new Error(`perfil ${profileDir} em uso pelo processo ${holder} (outro bettor ou npm run auge-login); ` +
        `se esse processo não existe mais, apague ${file}`);
    }
    fs.unlinkSync(file);
    take();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // The refusal message tells the user to delete a stuck lock by hand, so it may already be gone.
    if (fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8')) === process.pid) fs.unlinkSync(file);
  };
}

// Launch failures the user can fix get a message that says how.
function describeLaunchError(e) {
  const msg = firstLine(e);
  if (/executable doesn't exist/i.test(msg)) {
    return `Chromium do Playwright não instalado: rode npx playwright install chromium (${msg})`;
  }
  return msg;
}

async function openAugeSite({ profileDir = PROFILE_DIR, headless = true } = {}) {
  const { chromium } = require('playwright');
  const release = acquireProfileLock(profileDir);
  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless, viewport: { width: 1400, height: 900 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo',
    });
  } catch (e) {
    release();
    throw new Error(describeLaunchError(e));
  }
  let closed = false;
  context.on('close', () => {
    closed = true;
    release();
  });
  const page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(30000);
  // The site's modal pops up ~1s after a page is ready, later than a live-paced closeModal() looks for it: closed
  // before every click/fill instead, so it can never swallow a click on a tab or a plate.
  await page.addLocatorHandler(page.locator(SEL.modalClose).first(), async (btn) => { await btn.click(); });

  let live = false;
  let loadedUrl = null;
  // The odds-change setting is kept by the account, so one successful set per session is enough.
  let oddsSettingDone = false;
  const eventCache = new Map();
  const pause = () => page.waitForTimeout(live ? livePauseMs() : pauseMs());
  const visible = (selector) => page.locator(selector).first().isVisible();
  const eventKey = ({ sport, team1, team2 }) => `${sport}|${normText(team1)}|${normText(team2)}`;

  function knownEvent(query) {
    const hit = eventCache.get(eventKey(query));
    return hit && Date.now() - hit.at < EVENT_CACHE_MS ? hit.event : null;
  }

  // A DOM click on what is there now: btn.click() first ran the locator handler above, which closed the modal, and
  // then waited 30s for the button it had just closed (auto_bets#31, 2026-12-22).
  async function closeModal() {
    if (!(await visible(SEL.modalClose))) return;
    await page.locator(SEL.modalClose).evaluateAll(btns => btns[0] && btns[0].click());
    await pause();
  }

  async function load(url) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SEL.sportsbookReady, { state: 'attached' });
    loadedUrl = url;
    await pause();
    await closeModal();
  }

  async function pageText() {
    return page.evaluate(() => {
      const shadow = [...document.querySelectorAll('*')].filter(e => e.shadowRoot)
        .map(e => e.shadowRoot.textContent || '').join('\n');
      return `${document.body ? document.body.innerText : ''}\n${shadow}`;
    });
  }

  // Checked on `url` (the sportsbook, or a known event's page) so the next step starts from a page already loaded.
  async function checkAccount(url = SPORTSBOOK) {
    loadedUrl = null;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await pause();
    if (CAPTCHA_TITLE_RE.test(await page.title()) || page.frames().some(f => CAPTCHA_FRAME_RE.test(f.url()))) {
      return { ok: false, reason: 'captcha' };
    }
    await page.waitForSelector(SEL.sportsbookReady, { state: 'attached' });
    loadedUrl = url;
    await closeModal();
    if (await page.locator('button', { hasText: /^\s*Entrar\s*$/ }).first().isVisible()) {
      return { ok: false, reason: 'logged_out' };
    }
    if (LIMITED_RE.test(await pageText())) return { ok: false, reason: 'limited' };
    return { ok: true };
  }

  async function searchCards(query) {
    const input = page.locator(SEL.searchInput).first();
    if (!(await input.isVisible())) {
      await page.locator(SEL.searchIcon).first().click();
      await pause();
    }
    await input.fill(query);
    await pause();
    const read = () => page.locator(SEL.eventCard).evaluateAll((nodes, labelSel) => nodes.map(a => {
      const label = a.querySelector(labelSel);
      return { href: a.getAttribute('href') || '', label: label ? label.innerText.trim() : '',
        lines: a.innerText.split('\n').map(s => s.trim()).filter(Boolean) };
    }), SEL.statusLabel);
    // Results render after the pause at the live pace (all four live-paced searches of 2026-12-18/19 came back
    // empty): read until a card names the query or the wait runs out (then the query simply has no event).
    const q = normText(query);
    const deadline = Date.now() + SEARCH_WAIT_MS;
    let cards = await read();
    while (!cards.some(c => normText(c.lines.join(' ')).includes(q)) && Date.now() < deadline) {
      await page.waitForTimeout(300);
      cards = await read();
    }
    return cards;
  }

  // Full names first, then each team's longest word: auge names differ from ours ("Bayern Munique").
  function searchQueries(team1, team2) {
    const longest = (n) => String(n || '').split(/[\s,]+/).sort((a, b) => b.length - a.length)[0] || '';
    return [...new Set([team1, team2, longest(team1), longest(team2)].map(q => String(q || '').trim()))]
      .filter(q => q.length >= 3);
  }

  async function findEvent({ sport, team1, team2, league, startAt }) {
    if (!SPORT_SLUG[sport]) return null;
    if (loadedUrl !== SPORTSBOOK) await load(SPORTSBOOK);
    for (const q of searchQueries(team1, team2)) {
      const cards = await searchCards(q);
      const ev = pickEvent(cards, { sport, team1, team2, startAt }, Date.now());
      if (ev) {
        const key = eventKey({ sport, team1, team2 });
        ev.cacheKey = key;
        eventCache.set(key, { event: ev, at: Date.now() });
        return ev;
      }
    }
    log('INFO', 'AUGE-SITE', `no single event for ${sport} ${team1} x ${team2} (${league || '-'})`);
    return null;
  }

  async function readCard(card) {
    const more = card.locator(SEL.showMore);
    if (await more.count()) {
      await more.first().click();
      await pause();
    }
    const headers = (await card.locator(SEL.cellHeader).allInnerTexts()).map(s => s.trim());
    const plates = await card.locator(SEL.plate).evaluateAll((nodes, nameSel) => nodes.map(p => {
      const nameEl = p.querySelector(nameSel);
      const lines = p.innerText.split('\n').map(s => s.trim()).filter(Boolean);
      return { name: nameEl ? nameEl.innerText.trim() : '', oddText: lines.length > 1 ? lines[lines.length - 1] : '',
        active: p.getAttribute('data-active') === 'true' };
    }), SEL.plateName);
    return { headers, plates };
  }

  async function cardOnTab(title, tableTitle) {
    const cards = page.locator(SEL.marketCard);
    const titles = await cards.evaluateAll((nodes, headSel) => nodes.map(c => {
      const h = c.querySelector(headSel);
      return h ? h.innerText.split('\n')[0] : '';
    }), SEL.marketHeader);
    const i = titles.findIndex(t => normText(t) === normText(title));
    if (i >= 0) return { card: cards.nth(i), table: false };
    if (!tableTitle) return null;
    const tables = page.locator(SEL.tableMarket);
    const tableTitles = await tables.evaluateAll(nodes => nodes.map(n => n.innerText.split('\n')[0]));
    const j = tableTitles.findIndex(t => normText(t) === normText(tableTitle));
    return j >= 0 ? { card: tables.nth(j), table: true } : null;
  }

  // The default tab first, then the others: some markets (e.g. "Total de mapas") only show on "Partida".
  async function findCard(title, tableTitle) {
    let found = await cardOnTab(title, tableTitle);
    if (found) return found;
    const tabs = page.locator(SEL.marketTab);
    const names = await tabs.allInnerTexts();
    for (let i = 0; i < names.length; i++) {
      if (SKIP_TAB_RE.test(names[i])) continue;
      await tabs.nth(i).click();
      await pause();
      found = await cardOnTab(title, tableTitle);
      if (found) return found;
    }
    return null;
  }

  // The table's texts and plates in document order; a plate's own texts (line, odd) stay inside its token.
  async function readTable(table) {
    return table.evaluate((root, plateSel) => {
      const tokens = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(plateSel)) {
            const lines = c.innerText.split('\n').map(s => s.trim()).filter(Boolean);
            tokens.push({ kind: 'plate', oddText: lines[lines.length - 1] || '',
              active: c.getAttribute('data-active') === 'true' });
            continue;
          }
          const own = [...c.childNodes].filter(x => x.nodeType === 3).map(x => x.textContent.trim()).join(' ').trim();
          if (own) tokens.push({ kind: 'text', text: own });
          walk(c);
        }
      };
      walk(root);
      return tokens;
    }, SEL.tablePlate);
  }

  // Throws market_not_found (no card or table with that title on any tab) or selection_not_in_market (the market
  // is there but its grid is not the shape we expect, or our line/side is missing): two different fixes.
  async function locateSelection(event, sel) {
    if (loadedUrl !== event.url) await load(event.url);
    // The page may be fresh from checkAccount: wait for the markets to render instead of trusting a pause.
    const rendered = await page.locator(`${SEL.marketCard}, ${SEL.tableMarket}`).first()
      .waitFor({ state: 'attached', timeout: MARKETS_WAIT_MS }).then(() => true, () => false);
    if (!rendered) throw new Error(`market_not_found:no markets on the page (${sel.market})`);
    const tableTitle = sel.period != null && sel.line == null ? mapLinesTitle(sel.period) : null;
    const found = await findCard(sel.market, tableTitle);
    if (!found) {
      // A cached event whose page lost the market may be a finished match: search it again next time.
      if (event.cacheKey) eventCache.delete(event.cacheKey);
      throw new Error(`market_not_found:${sel.market}${tableTitle ? ` | ${tableTitle}` : ''}`);
    }
    const card = found.card;
    if (found.table) {
      const tokens = await readTable(card);
      const idx = pickTableRow(tokens, TABLE_WINNER_ROW, sel, event);
      if (idx == null) throw new Error(`selection_not_in_market:${tableTitle}`);
      const plate = tokens.filter(k => k.kind === 'plate')[idx];
      return { plate: card.locator(SEL.tablePlate).nth(idx), odd: parseOdd(plate.oddText), active: plate.active };
    }
    const { headers, plates } = await readCard(card);
    const idx = pickPlate(plates, headers, sel, event);
    if (idx == null) throw new Error(`selection_not_in_market:${sel.market}`);
    return { plate: card.locator(SEL.plate).nth(idx), odd: parseOdd(plates[idx].oddText), active: plates[idx].active };
  }

  async function slipOdd() {
    const txt = await page.locator(SEL.slipOdd).first().innerText();
    return parseOdd(txt.split('\n')[0]);
  }

  async function clearSlip() {
    for (let i = 0; i < 10 && await page.locator(SEL.slipSelection).count(); i++) {
      await page.locator(SEL.slipSelectionRemove).first().click();
      await pause();
    }
    if (await page.locator(SEL.slipSelection).count()) throw new Error('bet slip did not clear');
  }

  async function ensureQuickBetOff() {
    const quickOn = () => page.locator(SEL.quickBetSwitcher).first().evaluate(n => {
      const kids = [...n.children];
      return getComputedStyle(kids[kids.length - 1]).pointerEvents === 'none';
    });
    if (!(await quickOn())) return;
    await page.locator(SEL.quickBetOffIcon).first().click();
    await pause();
    if (await quickOn()) throw new Error('quick bet is on and did not switch off');
  }

  // A lower odd after the confirm click must not be taken silently: only higher changes are accepted.
  async function acceptOnlyHigherOdds() {
    await page.locator(SEL.acceptOddsButton).first().click();
    await pause();
    const popup = page.locator(SEL.oddsPopup).first();
    await popup.getByText(ACCEPT_HIGHER_TEXT, { exact: true }).click();
    await pause();
    // The checked radio is the one whose ::after dot is opaque (no attribute or class marks it).
    const checked = await popup.locator(SEL.oddsRadio).evaluateAll(ns => ns
      .filter(n => getComputedStyle(n, '::after').opacity === '1').map(n => n.parentElement.innerText.trim()));
    // The popup's backdrop swallows every other click until it is closed with its ×.
    await page.locator(SEL.oddsPopupClose).first().click();
    await pause();
    if (checked.length !== 1 || checked[0] !== ACCEPT_HIGHER_TEXT) {
      throw new Error(`odds-change setting not applied (checked: ${checked.join(', ') || 'none'})`);
    }
  }

  // The container that holds our selection, so the button and the receipt are read from the slip we filled.
  async function slipContainer() {
    const id = await page.locator(SEL.slipSelection).first().evaluate((n, ids) => {
      for (let p = n.parentElement; p; p = p.parentElement) {
        if (ids.includes(p.getAttribute('data-editor-id'))) return p.getAttribute('data-editor-id');
      }
      return null;
    }, SEL.slipContainerIds);
    if (!id) throw new Error('bet slip container not found');
    return `[data-editor-id=${id}]`;
  }

  // Unverified: Betby's logged-in place button, matched by editor id or label.
  async function findPlaceButton(container) {
    const buttons = page.locator(`${container} button`);
    const meta = await buttons.evaluateAll(ns => ns.map(b => ({
      id: b.getAttribute('data-editor-id') || '', text: b.innerText.trim(), disabled: b.disabled,
    })));
    const i = meta.findIndex(m => !m.disabled && (/placebet/i.test(m.id) || PLACE_BUTTON_RE.test(m.text)));
    return i >= 0 ? buttons.nth(i) : null;
  }

  // Before the plate click every problem throws (no bet was sent). A plate click that does not leave exactly our
  // selection in the slip, a failed confirm click and every outcome after it but a receipt with a ticket id are
  // `unknown`, so the admin checks the book instead of the bettor retrying into a double bet.
  async function placeBet(event, sel, { stakeBrl, minOdd, dry }) {
    if (loadedUrl !== event.url) await load(event.url);
    await ensureQuickBetOff();
    await clearSlip();
    const found = await locateSelection(event, sel);
    // An active plate is already in the slip: clicking it would take it out.
    if (found.active) throw new Error('selection already active after clearing the slip');
    // Below the floor on the plate already: refuse before touching the slip (a dry run goes on to test it).
    if (dry === false && found.odd != null && found.odd < minOdd - EPS) {
      return { status: 'odd_below_floor', odd: found.odd };
    }
    // From the plate click on, a quick bet that ensureQuickBetOff misread may already be a ticket: a slip that does
    // not hold exactly our selection is unknown, never a failure that sends the tip back to shadow.
    try {
      await found.plate.click();
    } catch (e) {
      return { status: 'unknown', reason: `plate_click:${firstLine(e)}` };
    }
    await pause();
    const inSlip = await page.locator(SEL.slipSelection).count();
    if (inSlip !== 1) return { status: 'unknown', reason: `slip_selections_after_click:${inSlip}` };
    const container = await slipContainer();
    if (!oddsSettingDone) {
      await acceptOnlyHigherOdds();
      oddsSettingDone = true;
    }

    const input = page.locator(SEL.slipStakeInput).first();
    await input.fill(String(stakeBrl));
    await pause();
    const totals = await page.locator(SEL.slipTotalLine).allInnerTexts();
    const stakeShown = parseMoney(String(totals[0] || '').split('\n').pop());
    if (!(Math.abs(stakeShown - stakeBrl) < 0.005)) throw new Error(`stake not set (slip shows ${totals[0]})`);

    const odd = await slipOdd();
    if (odd == null) throw new Error('slip odd unreadable');
    // A dry run goes on below the floor: it reports what it saw instead of stopping early.
    if (odd < minOdd - EPS && dry === false) {
      await clearSlip();
      return { status: 'odd_below_floor', odd };
    }
    if (await visible(SEL.slipLogin)) throw new Error('logged_out');
    const button = await findPlaceButton(container);
    if (dry !== false) {
      await clearSlip();
      return { status: 'rejected', reason: 'dry_run', seenOdd: odd, stakeShown, placeButtonFound: !!button };
    }
    if (!button) throw new Error('place button not found');

    try {
      await pressPlaceButton(button, dry);
    } catch (e) {
      // A failed click may still have reached the page: never assume no bet went out.
      return { status: 'unknown', reason: `confirm_click:${firstLine(e)}` };
    }
    return awaitReceipt(container, odd);
  }

  async function awaitReceipt(container, slipOddAtConfirm) {
    try {
      const deadline = Date.now() + CONFIRM_WAIT_MS;
      while (Date.now() < deadline) {
        await page.waitForTimeout(1000);
        const text = await page.locator(container).first().innerText();
        if (RECEIPT_RE.test(text)) {
          const ticket = TICKET_RE.exec(text);
          if (!ticket) return { status: 'unknown', reason: 'receipt_without_ticket' };
          // "Accept only higher odds" makes the slip odd a floor of the odd taken; the receipt odd is not parsed.
          return { status: 'placed', odd: slipOddAtConfirm, ticketId: ticket[1] };
        }
        const refused = REFUSED_RE.exec(text);
        if (refused) return { status: 'unknown', reason: `slip_message:${refused[0]}` };
      }
      return { status: 'unknown', reason: 'confirm_timeout' };
    } catch (e) {
      return { status: 'unknown', reason: `after_confirm:${firstLine(e)}` };
    }
  }

  async function openLogin() {
    await page.goto(SITE, { waitUntil: 'domcontentloaded' });
  }

  return {
    checkAccount, findEvent, knownEvent, placeBet, openLogin,
    setPace: (isLive) => { live = !!isLive; },
    isClosed: () => closed,
    waitForClose: () => (closed ? Promise.resolve() : new Promise(resolve => context.on('close', resolve))),
    close: () => context.close(),
  };
}

module.exports = {
  openAugeSite, PROFILE_DIR, sameTeam, parseCardKickoff, pickEvent, parseLine, pickPlate, pickTableRow, parseMoney,
  pressPlaceButton,
  acquireProfileLock, describeLaunchError,
};
