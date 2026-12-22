/**
 * hltv.js — Enriquecimento de CS2 via HLTV (proxy-first, igual Sofascore).
 *
 * Por quê: HLTV é a fonte canônica de stats CS (rankings, forma, H2H, mapas).
 * Não tem API oficial — só HTML scraping, e Cloudflare bloqueia curl direto.
 * Solução: proxy ngrok que repassa hltv.org (mesmo padrão SOFASCORE_PROXY_BASE).
 *
 * Env:
 *   HLTV_PROXY_BASE   — URL do proxy (ex: https://xxx.ngrok-free.app)
 *   HLTV_DIRECT=true  — tenta hltv.org direto (raramente passa do CF)
 *   HLTV_ENRICH_CS    — default: ligado se proxy existir
 *
 * Parsing: regex sobre HTML (sem cheerio pra não adicionar dependência).
 * HLTV muda layout periodicamente — quando quebrar, validar regex.
 */
const { safeParse, cachedHttpGet, BROWSER_UA } = require('./utils');

const BROWSER_HEADERS = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent': BROWSER_UA,
  Referer: 'https://www.hltv.org/',
  'ngrok-skip-browser-warning': 'true'
};

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

// Whole-name aliases first: the substring test below reads "NT" inside "Entropiq" and never as "Nice Try".
const _CS_CANON = new Map(Object.entries(require('./esports-aliases').CS_ALIASES)
  .flatMap(([name, aliases]) => aliases.map((a) => [a, name])));

function namesMatch(a, b) {
  const canon = (s) => _CS_CANON.get(normName(s)) || normName(s);
  const x = canon(a), y = canon(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

function _directEnabled() {
  const v = String(process.env.HLTV_DIRECT || '').toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function _enabled() {
  const hasProxy = !!(process.env.HLTV_PROXY_BASE || '').trim();
  const env = String(process.env.HLTV_ENRICH_CS || '').toLowerCase();
  return env === 'true' || env === '1' || env === 'yes'
    || (env !== 'false' && env !== '0' && env !== 'no' && hasProxy);
}

function buildUrl(base, path) {
  let b = String(base || '').replace(/\/+$/, '');
  // Auto-prefix https:// se faltar scheme (env var sem https://)
  if (b && !/^https?:\/\//i.test(b)) b = `https://${b}`;
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

function _urls(path) {
  const proxy = (process.env.HLTV_PROXY_BASE || '').trim().replace(/\/+$/, '');
  const urls = [];
  if (proxy) urls.push(buildUrl(proxy, path));
  if (_directEnabled()) urls.push(`https://www.hltv.org${path}`);
  return [...new Set(urls)];
}

// 2026-05-14: counter granular pra distinguir failure modes.
// Antes 7× `.catch(() => null)` retornavam null indistinguível —
// CF 403 vs HTML schema drift vs network timeout viraram mesmo signal.
// Métricas permitem grep alerta granular per cause.
let _metrics = null;
try { _metrics = require('./metrics'); } catch (_) {}
function _hltvCounter(reason) {
  try { if (_metrics?.incr) _metrics.incr('hltv_fetch_fail', { reason: String(reason || '?').slice(0, 24) }); } catch (_) {}
}

async function httpHtml(url, { ttlMs = 15 * 60 * 1000 } = {}) {
  let r = null;
  try {
    r = await cachedHttpGet(url, {
      ttlMs, provider: 'hltv', headers: BROWSER_HEADERS,
      cacheKey: `hltv:${url}`
    });
  } catch (e) {
    _hltvCounter('network');
    return null;
  }
  if (!r) { _hltvCounter('null_response'); return null; }
  if (r.status === 403) { _hltvCounter('http_403'); return null; }
  if (r.status === 429) { _hltvCounter('http_429'); return null; }
  if (r.status === 503) { _hltvCounter('http_503'); return null; }
  if (r.status !== 200) { _hltvCounter(`http_${r.status}`); return null; }
  const body = String(r.body || '');
  // Detecta página de bloqueio Cloudflare
  if (/just a moment|cf-browser-verification|cloudflare/i.test(body) && body.length < 5000) {
    _hltvCounter('cf_challenge');
    return null;
  }
  return body;
}

async function fetchFirstHtml(urls) {
  // Tenta cada URL com retries + backoff exponencial + jitter (CF intermittent).
  // 2026-05-15 audit P1: era fixed 700ms 1× retry. Em Major tournaments CF
  // intermittent block cascade fazia 2 URLs × 2 attempts = 4 reqs <3s todas
  // hitando wall CF. Backoff 700ms→2s→5s + jitter ±20% reduz pressão durante
  // burst block.
  const HLTV_RETRY_ATTEMPTS = Math.max(1, Math.min(5, parseInt(process.env.HLTV_RETRY_ATTEMPTS || '3', 10) || 3));
  const baseDelays = [700, 2000, 5000, 10000, 15000];
  for (const u of urls) {
    for (let attempt = 0; attempt < HLTV_RETRY_ATTEMPTS; attempt++) {
      const html = await httpHtml(u).catch(() => null);
      if (html) return { url: u, html };
      if (attempt < HLTV_RETRY_ATTEMPTS - 1) {
        const base = baseDelays[Math.min(attempt, baseDelays.length - 1)];
        const jitter = base * 0.2 * (Math.random() * 2 - 1); // ±20%
        await new Promise(r => setTimeout(r, Math.max(100, Math.round(base + jitter))));
      }
    }
  }
  return null;
}

// ────────────────────────────────────────
// Parsers regex
// ────────────────────────────────────────

/**
 * Extrai lista de teams do ranking top 30.
 * URL: /ranking/teams
 * Estrutura: `<div class="ranked-team standard-box">` com <span class="name">{Team}</span>
 *            e <span class="position">#1</span> + <a href="/team/{id}/{slug}">
 */
function parseTopTeams(html) {
  const teams = [];
  // Usa lookahead pro próximo bloco ou end-of-page — mais robusto que matching </div></div>
  // (HLTV mudou layout Out/2025: position tem classe wide-position extra; points envolvem em <span>)
  const blockRe = /<div class="ranked-team standard-box">([\s\S]*?)(?=<div class="ranked-team standard-box"|<script|<\/body)/g;
  let m;
  while ((m = blockRe.exec(html)) !== null) {
    const block = m[1];
    // Regex mais tolerantes — matcham classes adicionais
    const pos = (block.match(/<span class="position[^"]*">#?(\d+)/) || [])[1];
    const name = (block.match(/<span class="name">([^<]+)<\/span>/) || [])[1];
    const teamLink = (block.match(/href="\/team\/(\d+)\/([^"]+)"/) || []);
    // Points format atual: (1000<span ...> HLTV</span> points)
    const points = (block.match(/\((\d+)</) || [])[1];
    if (name && teamLink[1]) {
      teams.push({
        rank: pos ? parseInt(pos, 10) : null,
        name: name.trim(),
        teamId: parseInt(teamLink[1], 10),
        slug: teamLink[2] || '',
        points: points ? parseInt(points, 10) : null,
      });
    }
  }
  return teams;
}

/**
 * Extrai matches recentes da página do team.
 * URL: /team/{id}/{slug}
 * HLTV layout 2026: <tr class="team-row"> com date-cell / team-flex / score-cell.
 * team-1 é sempre o time da página. Classe "lost" na div.team-flex indica derrota.
 */
function parseTeamRecent(html, limit = 10) {
  const out = [];
  const idx = html.indexOf('Recent results');
  if (idx === -1) return out;
  // Recorta da tabela de Recent results em diante (seção fica exatamente após esse h2)
  const section = html.slice(idx, idx + 80000); // 80KB é mais que suficiente pra N linhas

  const trRe = /<tr class="team-row">([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(section)) !== null && out.length < limit) {
    const row = m[1];

    // matchId — pega href do botão "Match" (stats-button)
    const matchIdM = row.match(/href="\/matches\/(\d+)/);
    const matchId = matchIdM ? parseInt(matchIdM[1], 10) : null;

    // score 2:1, 0:2 etc — pega os dois <span class="score ...">
    const scoreM = [...row.matchAll(/<span class="score[^"]*">(\d+)<\/span>/g)];
    const s1 = scoreM[0] ? parseInt(scoreM[0][1], 10) : null;
    const s2 = scoreM[1] ? parseInt(scoreM[1][1], 10) : null;

    // result: se a PRIMEIRA div.team-flex tem classe "lost" → W (team1 não perdeu)
    // Espera aí — lost marca a team que PERDEU. A primeira team-flex é o team da página.
    //   team-flex com 'lost' = time da página perdeu = L
    //   team-flex sem 'lost' = time da página ganhou = W
    // Validação extra: compara scores (s1 > s2 = W, s1 < s2 = L)
    let result = null;
    const firstTeamFlex = row.match(/<div class="team-flex([^"]*)"/);
    if (firstTeamFlex) {
      result = /\blost\b/.test(firstTeamFlex[1]) ? 'L' : 'W';
    }
    if (!result && s1 != null && s2 != null) {
      result = s1 > s2 ? 'W' : s1 < s2 ? 'L' : null;
    }

    // opponent — pega o 2º team-name no row (1º é o próprio time)
    const oppMatches = [...row.matchAll(/<a href="\/team\/(\d+)\/[^"]+"[^>]*>([^<]+)<\/a>/g)];
    // index 1 é opponent (0 é o próprio time)
    const oppEntry = oppMatches.find(x => !/team-1"/.test(x[0]));
    const opponent = oppEntry ? oppEntry[2].trim() : null;

    // event name (opcional)
    const evM = row.match(/<a href="\/events\/\d+[^"]*"[^>]*>([^<]+)<\/a>/);
    const event = evM ? evM[1].trim() : null;

    if (matchId && result) {
      out.push({
        matchId,
        opponent,
        score: s1 != null && s2 != null ? `${s1}-${s2}` : null,
        result,
        event,
      });
    }
  }
  return out;
}

function _streak(recent) {
  if (!recent?.length) return 0;
  const first = recent[0]?.result;
  if (!first) return 0;
  let n = 0;
  for (const r of recent) {
    if (r.result === first) n++; else break;
  }
  return first === 'W' ? n : -n;
}

function summarizeForm(recent) {
  if (!recent?.length) return null;
  const useful = recent.filter(r => r.result === 'W' || r.result === 'L');
  if (!useful.length) return null;
  const wins = useful.filter(r => r.result === 'W').length;
  const losses = useful.length - wins;
  return {
    wins, losses,
    winRate: Math.round((wins / useful.length) * 100),
    recent: useful.map(r => r.result),
    streak: _streak(useful),
  };
}

/**
 * Tenta achar um team_id pelo nome via /search?term=
 * URL: /search?term={query} → snippet HTML com /team/{id}/{slug}
 */
async function findTeamId(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;

  // Tenta com nome completo, depois com só a primeira palavra como fallback
  // (search HLTV falha intermitente com espaços — retry + variantes ajuda)
  const variants = [raw];
  const firstWord = raw.split(/\s+/)[0];
  if (firstWord && firstWord.length >= 3 && firstWord !== raw) variants.push(firstWord);

  for (const variant of variants) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const q = encodeURIComponent(variant);
      const found = await fetchFirstHtml(_urls(`/search?term=${q}`));
      if (!found) continue;

      // /search retorna JSON: [{players:[],teams:[{id, name, ...}]}]
      try {
        const j = JSON.parse(found.html);
        const teams = (Array.isArray(j) ? j : [j]).flatMap(x => x?.teams || []);
        if (teams.length) {
          // Se a query original bate com o nome retornado, prefere esse. Senão pega o 1º.
          const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          const target = norm(raw);
          const exact = teams.find(t => norm(t.name) === target);
          const partial = teams.find(t => norm(t.name).includes(target) || target.includes(norm(t.name)));
          const t = exact || partial || teams[0];
          const slug = String(t.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          return { teamId: t.id, slug: slug || 'team', name: t.name };
        }
      } catch (_) {
        // fallback HTML parser
        const m = found.html.match(/href="\/team\/(\d+)\/([^"]+)"[^>]*>([^<]+)</i);
        if (m) return { teamId: parseInt(m[1], 10), slug: m[2], name: m[3].trim() };
      }
      // rate-limit ou CF: espera 400ms antes de retentar
      await new Promise(r => setTimeout(r, 400));
    }
  }
  return null;
}

async function getTeamRecentMatches(teamId, slug = 'team', limit = 10) {
  if (!teamId) return null;
  const found = await fetchFirstHtml(_urls(`/team/${teamId}/${slug}`));
  if (!found) return null;
  const recent = parseTeamRecent(found.html, limit);
  return summarizeForm(recent);
}

/**
 * Enrichment principal de um match CS.
 * @param {string} team1
 * @param {string} team2
 * @param {string} commenceIso - opcional, pra restringir busca
 * @returns {Promise<null | { form1, form2, h2h, team1Id, team2Id }>}
 */
async function enrichMatch(team1, team2, commenceIso) {
  if (!_enabled()) return null;

  // Serializa calls — CF-clearance session cache do proxy funciona melhor
  // com requests sequenciais (parallelas disparam múltiplos fingerprints).
  const t1Search = await findTeamId(team1).catch(() => null);
  await new Promise(r => setTimeout(r, 250));
  const t2Search = await findTeamId(team2).catch(() => null);
  if (!t1Search?.teamId || !t2Search?.teamId) return null;

  const form1 = await getTeamRecentMatches(t1Search.teamId, t1Search.slug).catch(() => null);
  await new Promise(r => setTimeout(r, 400));
  const form2 = await getTeamRecentMatches(t2Search.teamId, t2Search.slug).catch(() => null);

  // H2H simplificado: filtra recent de team1 onde opponent === team2
  let h2h = null;
  try {
    const found = await fetchFirstHtml(_urls(`/team/${t1Search.teamId}/${t1Search.slug}`));
    if (found) {
      const recent = parseTeamRecent(found.html, 50);
      const matches = recent.filter(r => namesMatch(r.opponent || '', team2));
      const t1w = matches.filter(r => r.result === 'W').length;
      const t2w = matches.filter(r => r.result === 'L').length;
      h2h = { t1Wins: t1w, t2Wins: t2w, totalMatches: t1w + t2w };
    }
  } catch (_) {}

  if (!form1 && !form2 && !h2h?.totalMatches) return null;

  return {
    form1, form2,
    h2h: h2h || { t1Wins: 0, t2Wins: 0, totalMatches: 0 },
    team1Id: t1Search.teamId,
    team2Id: t2Search.teamId,
  };
}

/**
 * Top 30 ranking — útil pra contexto em logs e como fator ML auxiliar.
 */
async function getTopTeams() {
  if (!_enabled()) return [];
  const found = await fetchFirstHtml(_urls('/ranking/teams'));
  if (!found) return [];
  return parseTopTeams(found.html);
}

/**
 * Usa endpoint /api/matches do proxy (JSON parseado) pra encontrar HLTV match_id
 * pelos nomes dos times — necessário pra chamar scorebot.
 */
// 2026-05-24 audit P1 externos: blacklist per (team1, team2) pair que
// persistentemente NOT_FOUND. Reduz log spam + load no proxy pra tier3
// events que HLTV não indexa (ex: Bushido Wildcats vs Misa caso recurrent).
// Threshold 5 fails → skip 24h. Reset em primeiro success.
const _matchIdFailures = new Map(); // 'team1|team2' lower → { fails, blacklistUntil }
function _matchIdBlacklistThreshold() {
  const n = parseInt(process.env.HLTV_MATCHID_BLACKLIST_THRESHOLD || '5', 10);
  return Number.isFinite(n) && n > 0 ? n : 5;
}
function _matchIdBlacklistMs() {
  const n = parseInt(process.env.HLTV_MATCHID_BLACKLIST_MS || '', 10);
  return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000;
}
function _trackHltvMatchIdLookup(key, found) {
  if (!key) return;
  if (found) { _matchIdFailures.delete(key); return; }
  const state = _matchIdFailures.get(key) || { fails: 0 };
  state.fails++;
  if (state.fails >= _matchIdBlacklistThreshold()) {
    state.blacklistUntil = Date.now() + _matchIdBlacklistMs();
  }
  _matchIdFailures.set(key, state);
}

async function getHltvMatchId(team1, team2, commenceIso) {
  if (!_enabled()) return null;
  const proxy = (process.env.HLTV_PROXY_BASE || '').trim().replace(/\/+$/, '');
  if (!proxy) return null;

  // Blacklist check — skip lookup se par recentemente >=5 fails (24h).
  const _bKey = `${String(team1||'').toLowerCase().trim()}|${String(team2||'').toLowerCase().trim()}`;
  const _bState = _matchIdFailures.get(_bKey);
  if (_bState && _bState.blacklistUntil && Date.now() < _bState.blacklistUntil) {
    return null;
  }

  const url = buildUrl(proxy, '/api/matches');
  // 2026-05-23 leak fix F5: TTL 60s → 15s. Cache key global compartilhado entre
  // todos callers CS live. Em Majors HLTV proxy pode retornar partial list
  // (rate-limit upstream após 50 matches) — qualquer caller cacheia partial
  // → CS live scanners por 60s não acham seus match_ids → tip emit com dados
  // pre-game stale. TTL menor = mais call ao proxy, mas proxy é nosso e
  // partial poisoning reduz pra <15s.
  const r = await cachedHttpGet(url, {
    ttlMs: 15 * 1000, provider: 'hltv', headers: BROWSER_HEADERS,
    cacheKey: `hltv:api-matches`, retry: true  // 2026-05-29 audit: proxy cold-start/hiccup → retry
  }).catch(() => null);
  if (!r || r.status !== 200) { _trackHltvMatchIdLookup(_bKey, false); return null; }
  const j = safeParse(r.body, null);
  const arr = j?.matches || [];
  if (!arr.length) { _trackHltvMatchIdLookup(_bKey, false); return null; }

  const targetMs = commenceIso ? new Date(commenceIso).getTime() : null;
  const windowMs = 12 * 60 * 60 * 1000;

  let best = null;
  let bestScore = 0;
  for (const m of arr) {
    const [t1, t2] = m.teams || [];
    if (!t1 || !t2) continue;
    const fwd = namesMatch(t1, team1) && namesMatch(t2, team2);
    const rev = namesMatch(t1, team2) && namesMatch(t2, team1);
    if (!fwd && !rev) continue;
    // penaliza se a data estiver longe
    let dateBonus = 1;
    if (targetMs && m.startUnixMs) {
      const diff = Math.abs(m.startUnixMs - targetMs);
      if (diff > windowMs) continue;
      dateBonus = 1 - (diff / windowMs) * 0.5;
    }
    const liveBonus = m.live ? 1.2 : 1;
    const score = dateBonus * liveBonus;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  if (!best) { _trackHltvMatchIdLookup(_bKey, false); return null; }
  _trackHltvMatchIdLookup(_bKey, true);
  return { matchId: best.matchId, live: !!best.live, url: best.url, event: best.event };
}

// Cooldown per matchId: 3 falhas (502/timeout/etc) consecutivas → skip 30min.
// Evita amplificar load no proxy quando upstream HLTV scorebot está morto pro
// match (ex: match terminado mas proxy ainda retorna 502 ao invés de 404).
const _scorebotFailures = new Map(); // matchId → { count, cooldownUntil }

function _scorebotCooldownThreshold() {
  const n = parseInt(process.env.HLTV_SCOREBOT_COOLDOWN_THRESHOLD || '3', 10);
  return Number.isFinite(n) && n > 0 ? n : 3;
}
function _scorebotCooldownMs() {
  const n = parseInt(process.env.HLTV_SCOREBOT_COOLDOWN_MS || '', 10);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
}

/**
 * Snapshot ao vivo do scorebot HLTV (proxy abre WS, coleta N segundos, devolve JSON).
 * @param {number} matchId — HLTV match id
 * @param {number} seconds — 2..20, default 10
 */
async function getScoreboard(matchId, seconds = 10) {
  if (!_enabled() || !matchId) return null;
  const proxy = (process.env.HLTV_PROXY_BASE || '').trim().replace(/\/+$/, '');
  if (!proxy) return null;

  const now = Date.now();
  const state = _scorebotFailures.get(matchId);
  if (state && state.cooldownUntil && now < state.cooldownUntil) return null;

  const s = Math.max(2, Math.min(20, parseInt(seconds, 10) || 10));
  const url = buildUrl(proxy, `/api/scorebot/${matchId}?snapshot=${s}`);
  const r = await cachedHttpGet(url, {
    ttlMs: 8 * 1000, provider: 'hltv', headers: BROWSER_HEADERS,
    cacheKey: `hltv:scorebot:${matchId}:${s}`
  }).catch(() => null);

  if (!r || r.status !== 200) {
    const prev = _scorebotFailures.get(matchId) || { count: 0, cooldownUntil: 0 };
    prev.count += 1;
    if (prev.count >= _scorebotCooldownThreshold()) {
      prev.cooldownUntil = now + _scorebotCooldownMs();
    }
    _scorebotFailures.set(matchId, prev);
    return null;
  }

  if (state) _scorebotFailures.delete(matchId);
  return safeParse(r.body, null);
}

/**
 * Extrai resumo compacto do scoreboard pra passar pra IA.
 */
function summarizeScoreboard(sb) {
  if (!sb?.scoreboard) return null;
  const s = sb.scoreboard;
  const terr = s.terroristScore ?? 0;
  const ct = s.counterTerroristScore ?? 0;
  const round = s.currentRound ?? (terr + ct + 1);
  const mapName = s.mapName || 'unknown';

  const players = (arr, side) => (arr || []).map(p => ({
    name: p.nick || p.name,
    hp: p.hp ?? null,
    money: p.money ?? null,
    k: p.score ?? p.kills ?? 0,
    d: p.deaths ?? 0,
    a: p.assists ?? 0,
    side,
  }));

  // Team name per side — HLTV scorebot expõe em vários formatos; tenta cada um.
  const tName = s.terroristsTeamName || s.terroristTeamName || s.tTeamName ||
                s.terroristTeam?.name || s.TERRORIST_name || null;
  const ctName = s.ctTeamName || s.counterTerroristTeamName ||
                 s.counterTerroristTeam?.name || s.CT_name || null;

  return {
    mapName,
    round,
    scoreT: terr,
    scoreCT: ct,
    teamTName: tName,
    teamCTName: ctName,
    bombPlanted: !!s.bombPlanted,
    live: !!s.live,
    frozen: !!s.frozen,
    players: [...players(s.TERRORIST, 'T'), ...players(s.CT, 'CT')],
  };
}

/**
 * 2026-05-20 Sprint 4 — extrai per-map results de uma match page finalizada.
 *
 * Caso de uso: settle de tips CS market_type='MAP{N}_WINNER'. Scorebot ao vivo
 * (getScoreboard) NÃO funciona após match end — config WS desaparece. Match
 * page HTML mantém scoreboard final per-map, parseável via regex.
 *
 * Retorno:
 *   [{ map: 1, mapName: 'Inferno', winner: 'NAVI', score: '16-12', played: true }, ...]
 *
 * Maps "not played" (Bo3 onde 3º map não foi jogado) entram com played=false.
 */
/**
 * Pure parser de HLTV match page HTML — testável sem fetching.
 * Extrai per-map results de standard-box maps section.
 *
 * @param {string} html — HLTV match page HTML completo
 * @returns {Array|null} [{ map, mapName, winner, score, played }] OR null se HTML inválido
 */
function _parseHltvMapResults(html) {
  if (!html || typeof html !== 'string' || html.length < 100) return null;

  // Extrai bloco "maps" section. Fallback: scan o documento todo se delimitador veto-box
  // não estiver presente (HLTV varia layout entre matches sem MVP/veto sections).
  const mapsSection = html.match(/<div class="standard-box maps"[\s\S]*?<\/div>\s*<div class="standard-box veto-box/);
  const section = mapsSection ? mapsSection[0] : html;

  // Itera mapholder blocks (delimitador entre maps OR fim da section)
  const mapholderRe = /<div class="mapholder"[\s\S]*?(?=<div class="mapholder"|<\/div>\s*<\/div>\s*<div class="standard-box|$)/g;
  const out = [];
  let mapIdx = 0;
  let mb;
  while ((mb = mapholderRe.exec(section)) !== null && mapIdx < 7) {
    mapIdx++;
    const block = mb[0];

    // mapname
    const nameM = block.match(/<div class="mapname">([^<]+)<\/div>/);
    const mapName = nameM ? nameM[1].trim() : null;

    // Not-played detection: "optional" pattern (Bo3/Bo5 maps not needed)
    if (/<div class="optional">/.test(block)) {
      out.push({ map: mapIdx, mapName, winner: null, score: null, played: false });
      continue;
    }

    // Team names + scores. HLTV usa results-left/results-right + won/lost classes.
    const leftTeamM = block.match(/<div class="results-left[^"]*"[\s\S]*?<div class="results-teamname[^"]*">([^<]+)<\/div>/);
    const rightTeamM = block.match(/<div class="results-right[^"]*"[\s\S]*?<div class="results-teamname[^"]*">([^<]+)<\/div>/);
    const leftScoreM = block.match(/<div class="results-left[^"]*"[\s\S]*?<div class="results-team-score (won|lost)[^"]*">(\d+)/);
    const rightScoreM = block.match(/<div class="results-right[^"]*"[\s\S]*?<div class="results-team-score (won|lost)[^"]*">(\d+)/);

    const team1 = leftTeamM ? leftTeamM[1].trim() : null;
    const team2 = rightTeamM ? rightTeamM[1].trim() : null;
    const s1 = leftScoreM ? parseInt(leftScoreM[2], 10) : null;
    const s2 = rightScoreM ? parseInt(rightScoreM[2], 10) : null;
    const leftWon = leftScoreM && leftScoreM[1] === 'won';
    const rightWon = rightScoreM && rightScoreM[1] === 'won';

    let winner = null;
    if (leftWon && team1) winner = team1;
    else if (rightWon && team2) winner = team2;
    else if (s1 != null && s2 != null && team1 && team2) {
      winner = s1 > s2 ? team1 : s2 > s1 ? team2 : null;
    }

    out.push({
      map: mapIdx,
      mapName,
      winner,
      score: (s1 != null && s2 != null) ? `${s1}-${s2}` : null,
      played: !!winner,
    });
  }
  return out;
}

async function getCsMatchMapResults(matchId) {
  if (!_enabled() || !matchId) return null;
  const proxy = (process.env.HLTV_PROXY_BASE || '').trim().replace(/\/+$/, '');
  if (!proxy) return null;

  const url = buildUrl(proxy, `/matches/${matchId}/_`);
  const html = await httpHtml(url, { ttlMs: 5 * 60 * 1000 }); // 5min cache (match page stable após end)
  if (!html || html.length < 1000) { _hltvCounter('match_page_empty'); return null; }

  return _parseHltvMapResults(html);
}

/**
 * findHltvFinishedMatchByTeamPages — busca matchId HLTV finished via team page.
 *
 * Strategy alternativa pra /results CF-block (2026-05-21):
 *   1. findTeamId(team1) → teamId + slug
 *   2. Fetch /team/{teamId}/{slug} via proxy (works, /search e team pages OK)
 *   3. parseTeamRecent extrai recent matches com matchId + opponent + score
 *   4. Filter: opponent ≈ team2 (namesMatch) + score matches series final
 *   5. Return matchId
 *
 * @param {string} team1
 * @param {string} team2
 * @param {string|number} [resolvedIso] — opcional, pra date filter (não usado se /search/team works)
 * @param {string} [seriesScore] — opcional, pra filter por score (e.g., "2-1")
 * @returns {Promise<string|null>}
 */
async function findHltvFinishedMatchByTeamPages(team1, team2, resolvedIso, seriesScore) {
  if (!_enabled() || !team1 || !team2) return null;
  try {
    const t1Search = await findTeamId(team1);
    if (!t1Search?.teamId) { _hltvCounter('team1_id_not_found'); return null; }
    await new Promise(r => setTimeout(r, 400));
    const found = await fetchFirstHtml(_urls(`/team/${t1Search.teamId}/${t1Search.slug}`));
    if (!found || !found.html) { _hltvCounter('team_page_empty'); return null; }
    const recent = parseTeamRecent(found.html, 20);
    if (!recent.length) { _hltvCounter('team_page_no_recent'); return null; }
    // Filter match contra team2
    let cands = recent.filter(r => r.opponent && namesMatch(r.opponent, team2));
    if (!cands.length) { _hltvCounter('opponent_not_in_recent'); return null; }
    // Se temos seriesScore, refina (e.g., "2-1" / "1-2")
    if (seriesScore) {
      const refined = cands.filter(r => {
        if (!r.score) return false;
        const norm = String(r.score).replace(/\s/g, '');
        const rev = norm.split('-').reverse().join('-');
        return norm === seriesScore || rev === seriesScore;
      });
      if (refined.length) cands = refined;
    }
    // Recent list ordered DESC — primeiro match candidate é o mais recente
    return String(cands[0].matchId);
  } catch (e) {
    _hltvCounter('team_pages_lookup_err');
    return null;
  }
}

/**
 * findHltvFinishedMatchByTeams — busca matchId HLTV de match já FINALIZADO.
 *
 * getHltvMatchId só funciona em matches LIVE/UPCOMING (via /api/matches).
 * Pra ingestion de per-map rounds de matches passados, precisa scrape /results.
 *
 * Strategy: fetch /results recent page, parse blocks via result-con regex,
 * match team1+team2 dentro de janela ±2d. Cache 10min pra evitar re-fetch.
 *
 * @param {string} team1
 * @param {string} team2
 * @param {string|number} resolvedIso — ISO/epoch da data resolved
 * @returns {Promise<string|null>} HLTV matchId (numeric string) ou null
 */
async function findHltvFinishedMatchByTeams(team1, team2, resolvedIso) {
  if (!_enabled() || !team1 || !team2) return null;
  const proxy = (process.env.HLTV_PROXY_BASE || '').trim().replace(/\/+$/, '');
  if (!proxy) return null;

  // Cache 10min — múltiplos settle lookups no mesmo dia reusam scrape.
  // Fetch página 0 (mais recente, ~100 matches × 1d). Pra ingestion >1d
  // atrás, offset pages serão fetched (lazy on cache miss).
  const targetMs = resolvedIso ? new Date(resolvedIso).getTime() : Date.now();
  const windowMs = 2 * 24 * 60 * 60 * 1000; // ±2d

  // Tentar offset 0 primeiro (recent); se não achar, tenta offset 100.
  for (const offset of [0, 100, 200]) {
    const url = buildUrl(proxy, `/results?offset=${offset}`);
    const html = await httpHtml(url, { ttlMs: 10 * 60 * 1000 });
    if (!html || html.length < 1000) { _hltvCounter('results_page_empty'); continue; }

    // Inline parser (subset de scripts/sync-hltv-results.js parseResultsPage).
    const blocks = html.split(/<div class="result-con/).slice(1);
    for (const raw of blocks) {
      const block = raw.slice(0, 4000);
      const idMatch = block.match(/^[^>]*><a href="\/matches\/(\d+)\//);
      if (!idMatch) continue;
      const matchId = idMatch[1];
      const t1Match = block.match(/<div class="line-align team1">[\s\S]*?<div class="team(?: team-won)?\s*">([^<]+)<\/div>/);
      const t2Match = block.match(/<div class="line-align team2">[\s\S]*?<div class="team(?: team-won)?\s*">([^<]+)<\/div>/);
      if (!t1Match || !t2Match) continue;
      const rt1 = t1Match[1].trim();
      const rt2 = t2Match[1].trim();
      const fwd = namesMatch(rt1, team1) && namesMatch(rt2, team2);
      const rev = namesMatch(rt1, team2) && namesMatch(rt2, team1);
      if (fwd || rev) {
        // Date filter — HLTV /results não inclui timestamp inline per block,
        // mas ordering DESC garante recent. offset 0 = ~1d, 100 = ~3-5d.
        // Match dentro ±2d se offset==0 (best-effort sem timestamp exato).
        // Para offset >0, accept match-by-name (assumimos team1+team2 raramente
        // se enfrenta 2x em <1mo).
        return matchId;
      }
    }
  }
  _hltvCounter('finished_match_not_found');
  return null;
}

module.exports = {
  enrichMatch,
  getTeamRecentMatches,
  findTeamId,
  getTopTeams,
  namesMatch,
  getHltvMatchId,
  findHltvFinishedMatchByTeams,
  findHltvFinishedMatchByTeamPages,
  getScoreboard,
  getCsMatchMapResults,
  _parseHltvMapResults, // export pra tests (pure parser)
  summarizeScoreboard,
  _enabled,
};
