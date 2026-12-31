'use strict';

/**
 * ESPN soccer scoreboard — fonte gratuita (sem API key) pra resultados
 * finalizados. Fallback pro sofascore (que requer proxy + às vezes 403).
 *
 * Endpoint: https://site.api.espn.com/apis/site/v2/sports/soccer/<league>/scoreboard?dates=YYYYMMDD
 *
 * Cobertura: top ligas europeias + CONMEBOL + MLS + ligas nacionais populares.
 * Nem todas as ligas (ex: Superettan sueca, Liga J1, 2.Liga alemã) têm cobertura
 * profunda no ESPN — cruzar com sofascore maximiza hits.
 */

const https = require('https');
const { log } = require('./utils');

// League slugs no formato ESPN. Adicionar conforme cobertura necessária.
// Lista ordenada por volume esperado de tips (top leagues first → early exit se
// perf virar issue).
const LEAGUES = [
  // Top-5 europeias
  'eng.1',  // Premier League
  'esp.1',  // La Liga
  'ita.1',  // Serie A
  'ger.1',  // Bundesliga
  'fra.1',  // Ligue 1
  // Segunda divisão das top-5 (já apareceu na /void-audit: La Liga 2, Serie B, League 1)
  'eng.2',  // Championship
  'eng.3',  // League One
  'eng.4',  // League Two
  'esp.2',  // La Liga 2
  'ita.2',  // Serie B
  'ger.2',  // 2.Bundesliga
  'fra.2',  // Ligue 2
  // Copas europeias
  'uefa.champions',
  'uefa.europa',
  'uefa.europa.conf',
  'eng.fa',
  'eng.league_cup',
  'esp.copa_del_rey',
  'ita.coppa_italia',
  // América do Sul
  'bra.1',  // Brasileirão A
  'bra.2',  // Série B
  'conmebol.libertadores',
  'conmebol.sudamericana',
  'arg.1',
  'arg.2',  // Argentina Primera B Nacional (n=17 void-audit 2026-05-13)
  // Outras populares
  'ned.1',
  'por.1',
  'tur.1',
  'bel.1',
  'mls',
  'sco.1',
  'uefa.nations',
  'fifa.world',  // FIFA World Cup (sem este slug os jogos da Copa não entram em match_results → tips stuck)
  'fifa.worldq.uefa',
  'fifa.worldq.conmebol',
  // Escandinávia (Superettan apareceu no void-audit)
  'swe.1',
  'swe.2',  // Superettan
  'nor.1',
  'den.1',
  // Pinnacle prices these (corners included); each slug checked to return finished games with
  // corners (2026-12-15). Swiss/Romanian/Czech/Serie C slugs returned no games, so not added.
  'jpn.1', 'gre.1', 'aut.1', 'sco.2', 'ksa.1', 'chi.1', 'aus.1', 'ind.1', 'ned.2', 'mex.1', 'col.1', 'rsa.1',
];

// Women's competitions, stored under game='football_women': ESPN and Pinnacle give both sides of a club the same name
// ("Melbourne City"), so under 'football' they would settle and train the men's team. Results only, no tips.
// Each slug checked to return finished games (2026-12-25); ger/ita/bra/sco.w.1 answer 400.
const WOMEN_LEAGUES = ['eng.w.1', 'eng.w.fa', 'eng.w.league_cup', 'usa.nwsl', 'esp.w.1', 'fra.w.1', 'aus.w.1', 'mex.w.1',
  'ned.w.1', 'uefa.wchampions'];

function espnGet(path, { timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'site.api.espn.com',
      path,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch (_) {}
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', () => resolve({ status: 0, body: null }));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve({ status: 0, body: null }); });
    req.end();
  });
}

// A game that needs nothing more from the scoreboard: over (or off), and not decided in AET/PEN.
function _dayIsOver(ev) {
  const type = ev?.competitions?.[0]?.status?.type || ev?.status?.type || {};
  return type.state === 'post' && !/AET|PEN/.test(String(type.name || ''));
}

// A postponed or canceled game as { home, away, startIso }, else null.
function _calledOff(ev) {
  const comp = ev?.competitions?.[0];
  if (!/^STATUS_(POSTPONED|CANCELED)$/.test(comp?.status?.type?.name || '')) return null;
  const team = (side) => comp.competitors?.find((c) => c.homeAway === side)?.team?.displayName;
  return team('home') && team('away') ? { home: team('home'), away: team('away'), startIso: ev.date } : null;
}

function fmtYmd(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

// ESPN linescore entry → non-negative integer goals/points, else null. Scoreboard
// entries carry `value` (+`period`); summary header entries only `displayValue`.
function _linescoreValue(x) {
  const v = Number(x?.value ?? x?.displayValue);
  return Number.isInteger(v) && v >= 0 ? v : null;
}

/**
 * Per-period score from ESPN competitors' linescores, stored in
 * match_results.result_meta_json.periods. home/away are ESPN's homeAway, which
 * the ESPN syncs write as row team1/team2.
 *
 * @param {object} home      ESPN competitor with homeAway='home'
 * @param {object} away      ESPN competitor with homeAway='away'
 * @param {number} regulation  periods that must all be present (football 2, basket 4)
 * @param {boolean} keepExtra  keep periods after regulation (basket OT); football drops
 *                             them (ET halves + the shootout tally are not goals of a half)
 * @returns {Array<{p:number,home:number,away:number}>|null}
 */
function extractPeriods(home, away, regulation, keepExtra = false) {
  const hl = Array.isArray(home?.linescores) ? home.linescores : [];
  const al = Array.isArray(away?.linescores) ? away.linescores : [];
  if (hl.length < regulation || al.length < regulation) return null;
  if (keepExtra && hl.length !== al.length) return null;
  const n = keepExtra ? hl.length : regulation;
  const out = [];
  for (let i = 0; i < n; i++) {
    for (const x of [hl[i], al[i]]) {
      if (x?.period != null && Number(x.period) !== i + 1) return null;
    }
    const h = _linescoreValue(hl[i]);
    const a = _linescoreValue(al[i]);
    if (h == null || a == null) return null;
    out.push({ p: i + 1, home: h, away: a });
  }
  return out;
}

// Halves only when they add up to the regulation score; with ET/PEN (more
// linescores than halves) the final score is not comparable and is not checked.
function _footballHalves(home, away, hs, as) {
  const periods = extractPeriods(home, away, 2);
  if (!periods) return null;
  const extra = (home?.linescores?.length || 0) > 2 || (away?.linescores?.length || 0) > 2;
  if (!extra && (periods[0].home + periods[1].home !== hs || periods[0].away + periods[1].away !== as)) return null;
  return periods;
}

// Corners won by each side (scoreboard competitor.statistics.wonCorners); null unless both are present.
function _corners(home, away) {
  const won = (c) => {
    const st = (Array.isArray(c?.statistics) ? c.statistics : []).find(x => x?.name === 'wonCorners');
    const n = st ? parseInt(st.displayValue, 10) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  const h = won(home), a = won(away);
  return h == null || a == null ? null : { home: h, away: a };
}

function parseEvent(ev, leagueSlug) {
  try {
    const comp = Array.isArray(ev?.competitions) ? ev.competitions[0] : null;
    if (!comp) return null;
    const status = comp.status?.type?.name || comp.status?.type?.state;
    // 2026-05-06 FIX: regex /post/i casava POSTPONED/POST-MATCH-PENDING como
    // "completed" e ESPN às vezes traz score parcial → settle disparava win/loss
    // errado. Allowlist explícita de status finais reais.
    const statusU = String(status || '').toUpperCase();
    // STATUS_AGGREGATE NÃO incluído: trata-se de 2nd leg KO; score parcial,
    // settle correto exige aggregate score que ESPN scoreboard não fornece.
    const FINAL_STATUSES = new Set([
      'STATUS_FINAL', 'STATUS_FULL_TIME',
      'STATUS_FINAL_AET', 'STATUS_FINAL_PEN', 'STATUS_END_OF_REGULATION',
    ]);
    const completed = comp.status?.type?.completed === true && FINAL_STATUSES.has(statusU);
    if (!completed) return null;
    const cps = Array.isArray(comp.competitors) ? comp.competitors : [];
    if (cps.length < 2) return null;
    const home = cps.find(c => c.homeAway === 'home') || cps[0];
    const away = cps.find(c => c.homeAway === 'away') || cps[1];
    const homeName = home?.team?.displayName || home?.team?.name || '';
    const awayName = away?.team?.displayName || away?.team?.name || '';
    let hs = parseInt(home?.score, 10);
    let as = parseInt(away?.score, 10);
    // 2026-05-06: PEN/AET correction. Em STATUS_FINAL_PEN ESPN retorna score
    // INCLUINDO pênaltis (1-1 + 4-3 pen → home.score=5 / away.score=4).
    // Settle 1X2/OU/BTTS deveria usar score de regulamentar (90'). linescores
    // tem períodos: [1H, 2H, OT1, OT2, PEN]. Soma 1H+2H = regulamentar.
    const aet = statusU === 'STATUS_FINAL_AET';
    const pen = statusU === 'STATUS_FINAL_PEN';
    // 2026-05-06: STATUS_AGGREGATE (UCL/UEL 2nd leg) reporta score do leg atual,
    // não agregado. Tip 1X2 deveria ser settled pelo agregado (ida+volta) que
    // ESPN single-leg view não fornece. Drop matchResult silenciosamente —
    // settle cai no auto-void-stuck após cutoff. Memória + future fix:
    // ler comp.aggregateScore se ESPN expor.
    if (statusU === 'STATUS_AGGREGATE') return null;
    if (pen || aet) {
      try {
        const homeLs = Array.isArray(home?.linescores) ? home.linescores : [];
        const awayLs = Array.isArray(away?.linescores) ? away.linescores : [];
        // Períodos 1+2 = regulamentar (90'). 3+4 = OT halves. 5 = PEN.
        if (homeLs.length >= 2 && awayLs.length >= 2) {
          const reg1 = +(homeLs[0]?.value || 0) + +(homeLs[1]?.value || 0);
          const reg2 = +(awayLs[0]?.value || 0) + +(awayLs[1]?.value || 0);
          if (Number.isFinite(reg1) && Number.isFinite(reg2)) {
            hs = reg1; as = reg2;
          }
        }
      } catch (_) {}
    }
    if (!homeName || !awayName || !Number.isFinite(hs) || !Number.isFinite(as)) return null;
    // Provisional: getFinishedMatches rewrites AET/PEN to the 90' score with winner Draw.
    const winner = pen ? 'Draw' : (hs > as ? homeName : (as > hs ? awayName : 'Draw'));
    const tournament = ev?.league?.name || comp.league?.name || leagueSlug;
    const startIso = (ev?.date || '').replace('T', ' ').replace(/Z$/, '').slice(0, 19)
      || new Date().toISOString().slice(0, 19).replace('T', ' ');
    // 2026-05-06: fallback eventId NÃO inclui leagueSlug — mesmo fixture
     // visível em 2 ligas (UCL + nacional) gerava 2 rows distintas em
    // match_results, dupando settle. Hash determinístico baseado em times+data.
    const _normT = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
    const _dateOnly = startIso.slice(0, 10);
    const _fallbackId = `${_normT(homeName)}_${_normT(awayName)}_${_dateOnly}`;
    return {
      eventId: String(ev.id || _fallbackId),
      home: homeName, away: awayName,
      homeScore: hs, awayScore: as,
      winner, score: `${hs}-${as}`,
      aet, pen,
      // The scoreboard usually omits soccer linescores (null → getEventPeriods).
      periods: _footballHalves(home, away, hs, as),
      // The scoreboard counts extra-time corners; corners markets settle on 90 minutes.
      corners: aet || pen ? null : _corners(home, away),
      startIso,
      tournament,
      leagueSlug,
    };
  } catch (_) { return null; }
}

/**
 * Busca matches finalizados nos últimos `daysBack` dias varrendo múltiplas ligas.
 * Retorna array no mesmo shape do sofascore.getFinishedMatches pra mesmo pipeline
 * de upsert em match_results.
 *
 * @param {object} opts
 * @param {number} opts.daysBack — N dias passados (default 3, max 14)
 * @param {Array<string>} [opts.leagues] — override da lista padrão
 * @param {function} [opts.onCalledOff] — gets { home, away, startIso } of each postponed or canceled game
 * @returns {Promise<Array>}
 */
// league|ymd days at least 2 days old whose games were all over (no AET/PEN, which need a summary
// fetch and are retried): the sync (skipSettledDays) does not fetch them again in this process.
// It runs every 10 min over ~60 leagues x 6 days; settled days are most of those ~370 requests.
const _settledDays = new Set();
const SETTLED_AFTER_DAYS = 2;

async function getFinishedMatches({ daysBack = 3, leagues = LEAGUES, skipSettledDays = false, get = espnGet,
  onCalledOff = () => {} } = {}) {
  const out = [];
  const seen = new Set();
  const today = new Date();
  const dates = [];
  const backs = Math.max(1, Math.min(14, daysBack));
  for (let i = 0; i <= backs; i++) {
    const d = new Date(today.getTime() - i * 24 * 60 * 60 * 1000);
    dates.push(fmtYmd(d));
  }
  // 2026-05-06: paralelização com concurrency=8 (era seq, 34 ligas × 4 dias =
  // 136 reqs × ~1-3s = minutos quando ESPN está lento). Concurrency 8 mantém
  // ESPN feliz e reduz latência total ~10x.
  const tasks = [];
  const settledBefore = fmtYmd(new Date(today.getTime() - (SETTLED_AFTER_DAYS - 1) * 24 * 60 * 60 * 1000));
  for (const league of leagues) {
    for (const ymd of dates) {
      if (skipSettledDays && _settledDays.has(`${league}|${ymd}`)) continue;
      tasks.push({ league, ymd });
    }
  }
  const _ESPN_CONCURRENCY = parseInt(process.env.ESPN_CONCURRENCY || '8', 10);
  let queries = 0, errors = 0;
  // Execute em batches de N concurrent
  for (let i = 0; i < tasks.length; i += _ESPN_CONCURRENCY) {
    const batch = tasks.slice(i, i + _ESPN_CONCURRENCY);
    const results = await Promise.all(batch.map(async ({ league, ymd }) => {
      queries++;
      const r = await get(`/apis/site/v2/sports/soccer/${league}/scoreboard?dates=${ymd}&limit=200`);
      if (r.status !== 200 || !r.body) { errors++; return { league, events: [] }; }
      const events = Array.isArray(r.body?.events) ? r.body.events : [];
      if (ymd < settledBefore && events.every(_dayIsOver)) _settledDays.add(`${league}|${ymd}`);
      return { league, events };
    }));
    for (const { league, events } of results) {
      for (const ev of events) {
        const off = _calledOff(ev);
        if (off) onCalledOff(off);
        const parsed = parseEvent(ev, league);
        if (!parsed) continue;
        const key = parsed.eventId;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(parsed);
      }
    }
  }
  if (errors > queries / 2) {
    log('WARN', 'ESPN-SOCCER', `espn retornou erro em ${errors}/${queries} queries — rede instável?`);
  }
  // AET/PEN: the scoreboard score includes extra time (and the shootout for PEN) and
  // carries no linescores, so the regulation correction in parseEvent never ran. Settle
  // is on 90' (1X2/OU/BTTS): fetch the halves from the summary; regulation was tied by
  // definition → winner Draw. Without halves the event is dropped (retried next sync)
  // rather than settled on the wrong score.
  const kept = [];
  for (const m of out) {
    if (!m.aet && !m.pen) { kept.push(m); continue; }
    const halves = m.periods || await getEventPeriods(m.eventId, m.leagueSlug).catch(() => null);
    if (!halves || halves.length < 2) continue;
    const hs = halves[0].home + halves[1].home;
    const as = halves[0].away + halves[1].away;
    if (hs !== as) continue; // went to ET/PEN, so 90' must be level — inconsistent data
    kept.push({ ...m, homeScore: hs, awayScore: as, score: `${hs}-${as}`, winner: 'Draw', periods: halves });
  }
  return kept;
}

/**
 * Halves of one finished event from the summary endpoint (its header carries the
 * linescores the scoreboard omits). One request per event: callers only ask for
 * events that a pending 1H tip needs.
 * @returns {Promise<Array<{p,home,away}>|null>}
 */
async function getEventPeriods(eventId, leagueSlug) {
  const r = await espnGet(`/apis/site/v2/sports/soccer/${leagueSlug}/summary?event=${encodeURIComponent(eventId)}`);
  const comp = r.status === 200 ? r.body?.header?.competitions?.[0] : null;
  const cps = Array.isArray(comp?.competitors) ? comp.competitors : [];
  const home = cps.find(c => c.homeAway === 'home');
  const away = cps.find(c => c.homeAway === 'away');
  if (!home || !away) return null;
  return _footballHalves(home, away, parseInt(home.score, 10), parseInt(away.score, 10));
}

/** Finished matches into match_results under `game`, in one transaction (one fsync instead of one per row). */
function storeFinishedMatches(db, stmts, matches, game) {
  let inserted = 0, skipped = 0;
  const sample = [];
  db.transaction((rows) => {
    for (const m of rows) {
      try {
        const matchId = `espn_${m.eventId}`;
        const league = String(m.tournament || 'Football').slice(0, 120);
        stmts.upsertMatchResultWithDate.run(matchId, game, m.home, m.away, m.winner, m.score, league, m.startIso);
        if (m.periods) stmts.mergeMatchResultPeriods.run(JSON.stringify(m.periods), matchId, game);
        if (m.corners) stmts.mergeMatchResultCorners.run(JSON.stringify(m.corners), matchId, game);
        try { stmts.insertMatchResultSource.run(matchId, game, 'espn', m.home, m.away, m.winner, m.score); } catch (_) {}
        inserted++;
        if (sample.length < 8) {
          sample.push({ match_id: matchId, teams: `${m.home} vs ${m.away}`, winner: m.winner, score: m.score, league,
            at: m.startIso });
        }
      } catch (_) { skipped++; }
    }
  })(matches);
  return { inserted, skipped, sample };
}

// Nomes de liga Pinnacle ("País - Liga") cobertos pelos slugs de LEAGUES. Liga fora daqui
// não tem fonte de resultado → tip ficaria pending para sempre. Manter em sincronia com LEAGUES.
const _PIN_COVERED = [
  /^england - (premier league|championship|league one|league two|fa cup|efl cup|league cup|carabao cup)$/,
  /^spain - (la ?liga|segunda division|la ?liga 2|copa del rey)$/,
  /^italy - (serie a|serie b|coppa italia)$/,
  /^germany - (bundesliga|bundesliga 2|2\. bundesliga)$/,
  /^france - (ligue 1|ligue 2)$/,
  /^uefa - (champions league|europa league|conference league|nations league)$/,
  /^brazil - (serie a|serie b|brasileirao( serie a| serie b)?)$/,
  /^conmebol - (copa )?(libertadores|sudamericana)$/,
  /^argentina - (liga profesional|primera division|primera nacional|primera b nacional)$/,
  /^netherlands - eredivisie$/, /^portugal - (primeira liga|liga portugal)$/, /^turkey - super lig$/,
  /^belgium - (pro league|first division a|jupiler pro league)$/, /^usa - (mls|major league soccer)$/,
  /^scotland - premiership$/, /^sweden - (allsvenskan|superettan)$/, /^norway - eliteserien$/,
  /^denmark - superliga(en)?$/,
  /^japan - j league$/, /^greece - super league$/, /^austria - bundesliga$/, /^scotland - championship$/,
  /^saudi arabia - pro league$/, /^chile - primera division$/, /^australia - a league$/, /^india - super league$/,
  /^netherlands - eerste divisie$/, /^mexico - liga mx$/, /^colombia - primera a$/, /^south africa - psl$/,
  /^fifa - world cup( qualifiers? - (uefa|europe|conmebol|south america))?$/,
];

function hasResultSource(league) {
  const l = String(league || '').toLowerCase().trim();
  if (/\bu\d{2}\b|women|reserve|youth/.test(l)) return false;
  return _PIN_COVERED.some(re => re.test(l));
}

module.exports = { getFinishedMatches, storeFinishedMatches, getEventPeriods, extractPeriods, parseEvent, hasResultSource,
  LEAGUES, WOMEN_LEAGUES };
