'use strict';

/**
 * ESPN basketball scoreboard — fonte gratuita (sem API key) pra results
 * finalizados e schedule upcoming. Espelha lib/espn-soccer.js.
 *
 * Endpoint: https://site.api.espn.com/apis/site/v2/sports/basketball/<league>/scoreboard?dates=YYYYMMDD
 *
 * Fase 1: NBA primário. WNBA + Euroleague + CBB ficam pra fase 2 quando shadow
 * NBA validar (n≥30 settled CLV≥0).
 */

const https = require('https');
const { log } = require('./utils');
const { extractPeriods } = require('./espn-soccer');
const { _norm } = require('./basket-elo');

// Fase 1 default: NBA. 2026-05-10: Euroleague opt-in via env BASKET_LEAGUES_EXTRA
// (csv de slugs ESPN: 'euroleague,wnba,mens-college-basketball'). Adicionar mais
// expande cobertura sem mudança de código, mas precisa seed histórico via
// /admin/basket-seed pra os novos slugs antes do Elo funcionar (cold-start skipa).
function _resolveLeagues() {
  const base = ['nba'];
  const extra = String(process.env.BASKET_LEAGUES_EXTRA || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return [...new Set([...base, ...extra])];
}
const LEAGUES = _resolveLeagues();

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

function fmtYmd(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

// Q1-Q4 (+ OT as p5, p6...) only when they add up to the final score.
function _quarters(home, away, hs, as) {
  const periods = extractPeriods(home, away, 4, true);
  if (!periods) return null;
  const sumH = periods.reduce((s, x) => s + x.home, 0);
  const sumA = periods.reduce((s, x) => s + x.away, 0);
  return sumH === hs && sumA === as ? periods : null;
}

function parseFinished(ev, leagueSlug) {
  try {
    const comp = Array.isArray(ev?.competitions) ? ev.competitions[0] : null;
    if (!comp) return null;
    const status = comp.status?.type?.name || comp.status?.type?.state;
    const detail = String(comp.status?.type?.detail || comp.status?.type?.shortDetail || '');
    // 2026-05-06: forfeit detection. NBA tecnicamente reporta 0-1 ou 2-0 técnico
    // em raríssimos casos (ESPN status detail contém "Forfeit"/"FF"/"Default").
    // Tip handicap/total nesse caso → void (placar não reflete jogo real).
    const isForfeit = /\b(forfeit|forfeited|default)\b/i.test(detail);
    const completed = comp.status?.type?.completed === true
      || /STATUS_FINAL|post/i.test(String(status || ''));
    if (!completed && !isForfeit) return null;
    const cps = Array.isArray(comp.competitors) ? comp.competitors : [];
    if (cps.length < 2) return null;
    const home = cps.find(c => c.homeAway === 'home') || cps[0];
    const away = cps.find(c => c.homeAway === 'away') || cps[1];
    const homeName = home?.team?.displayName || home?.team?.name || '';
    const awayName = away?.team?.displayName || away?.team?.name || '';
    const hs = parseInt(home?.score, 10);
    const as = parseInt(away?.score, 10);
    if (!homeName || !awayName || !Number.isFinite(hs) || !Number.isFinite(as)) return null;
    // No NBA não há empate (overtime resolve), mas guard defensivo.
    const winner = hs > as ? homeName : (as > hs ? awayName : null);
    if (!winner) return null;
    const tournament = ev?.league?.name || comp.league?.name || leagueSlug;
    const startIso = (ev?.date || '').replace('T', ' ').replace(/Z$/, '').slice(0, 19)
      || new Date().toISOString().slice(0, 19).replace('T', ' ');
    return {
      eventId: String(ev.id || `${leagueSlug}_${homeName}_${awayName}_${startIso}`),
      home: homeName, away: awayName,
      homeScore: hs, awayScore: as,
      winner, score: `${hs}-${as}`,
      forfeit: isForfeit,
      periods: _quarters(home, away, hs, as),
      season: ev.season?.year || null,
      seasonType: ev.season?.slug || comp.season?.slug || null,
      startIso,
      tournament,
      leagueSlug,
    };
  } catch (_) { return null; }
}

function parseUpcoming(ev, leagueSlug) {
  try {
    const comp = Array.isArray(ev?.competitions) ? ev.competitions[0] : null;
    if (!comp) return null;
    const status = comp.status?.type?.state;
    // 'pre' = scheduled. 'in' = live. Ambos aceitos pra schedule (live tip path
    // pode ler tip já antes do tip-off + during).
    if (status !== 'pre' && status !== 'in') return null;
    const cps = Array.isArray(comp.competitors) ? comp.competitors : [];
    if (cps.length < 2) return null;
    const home = cps.find(c => c.homeAway === 'home') || cps[0];
    const away = cps.find(c => c.homeAway === 'away') || cps[1];
    const homeName = home?.team?.displayName || home?.team?.name || '';
    const awayName = away?.team?.displayName || away?.team?.name || '';
    if (!homeName || !awayName || !ev.date) return null;
    // Without the Z the readers took it as local time: 3h off in the back-to-back flags and in the tip's DM.
    const startIso = new Date(ev.date).toISOString();
    return {
      eventId: String(ev.id || `${leagueSlug}_${homeName}_${awayName}_${startIso}`),
      home: homeName,
      away: awayName,
      startIso,
      isLive: status === 'in',
      tournament: ev?.league?.name || comp.league?.name || leagueSlug,
      leagueSlug,
    };
  } catch (_) { return null; }
}

/**
 * Busca matches finalizados nos últimos `daysBack` dias.
 *
 * @param {object} opts
 * @param {number} opts.daysBack — N dias passados (default 3, max 14)
 * @param {Array<string>} [opts.leagues]
 * @returns {Promise<Array>}
 */
async function getFinishedMatches({ daysBack = 3, leagues = LEAGUES } = {}) {
  const out = [];
  const seen = new Set();
  const today = new Date();
  const backs = Math.max(1, Math.min(14, daysBack));
  // 2026-05-06: paralelização concurrency=8 (mesma estratégia espn-soccer).
  const tasks = [];
  for (const league of leagues) {
    for (let i = 0; i <= backs; i++) {
      const d = new Date(today.getTime() - i * 24 * 60 * 60 * 1000);
      tasks.push({ league, ymd: fmtYmd(d) });
    }
  }
  const _ESPN_CONCURRENCY = parseInt(process.env.ESPN_CONCURRENCY || '8', 10);
  let queries = 0, errors = 0;
  for (let i = 0; i < tasks.length; i += _ESPN_CONCURRENCY) {
    const batch = tasks.slice(i, i + _ESPN_CONCURRENCY);
    const results = await Promise.all(batch.map(async ({ league, ymd }) => {
      queries++;
      const r = await espnGet(`/apis/site/v2/sports/basketball/${league}/scoreboard?dates=${ymd}&limit=200`);
      if (r.status !== 200 || !r.body) { errors++; return { league, events: [] }; }
      return { league, events: Array.isArray(r.body?.events) ? r.body.events : [] };
    }));
    for (const { league, events } of results) {
      for (const ev of events) {
        const parsed = parseFinished(ev, league);
        if (!parsed) continue;
        if (seen.has(parsed.eventId)) continue;
        seen.add(parsed.eventId);
        out.push(parsed);
      }
    }
  }
  if (errors > queries / 2) {
    log('WARN', 'ESPN-BASKET', `espn retornou erro em ${errors}/${queries} queries`);
  }
  return out;
}

/**
 * Busca matches scheduled (próximos `daysAhead` dias) + live agora.
 * Usado pelo scanner pré-jogo do bot.
 */
// ESPN's `dates=` is the US day, not the UTC day: a 23:10 ET tip-off sits on the
// previous UTC date's scoreboard. Starting at today-UTC dropped late US games from
// 00:00Z on, so they came back as Pinnacle-only (basket_pin_) and duplicated the
// ESPN-id tip. Finished games of the extra day are filtered out by parseUpcoming.
function upcomingScoreboardDates(now, daysAhead) {
  const ahead = Math.max(0, Math.min(7, daysAhead));
  const dates = [];
  for (let i = -1; i <= ahead; i++) dates.push(fmtYmd(new Date(now.getTime() + i * 24 * 60 * 60 * 1000)));
  return dates;
}

async function getUpcomingMatches({ daysAhead = 2, leagues = LEAGUES } = {}) {
  const out = [];
  const seen = new Set();
  const dates = upcomingScoreboardDates(new Date(), daysAhead);
  // 2026-05-15 audit P1: paralelização concurrency=8 (espelha getFinishedMatches L139-166).
  // Antes era sequential (league × day = ~14-21 reqs × 2s/req = 28-42s wall time → cron stale).
  const tasks = [];
  for (const league of leagues) {
    for (const ymd of dates) tasks.push({ league, ymd });
  }
  const _ESPN_CONCURRENCY = parseInt(process.env.ESPN_CONCURRENCY || '8', 10);
  let queries = 0, errors = 0;
  for (let i = 0; i < tasks.length; i += _ESPN_CONCURRENCY) {
    const batch = tasks.slice(i, i + _ESPN_CONCURRENCY);
    const results = await Promise.all(batch.map(async ({ league, ymd }) => {
      queries++;
      const r = await espnGet(`/apis/site/v2/sports/basketball/${league}/scoreboard?dates=${ymd}&limit=200`);
      if (r.status !== 200 || !r.body) { errors++; return { league, events: [] }; }
      return { league, events: Array.isArray(r.body?.events) ? r.body.events : [] };
    }));
    for (const { league, events } of results) {
      for (const ev of events) {
        const parsed = parseUpcoming(ev, league);
        if (!parsed) continue;
        if (seen.has(parsed.eventId)) continue;
        seen.add(parsed.eventId);
        out.push(parsed);
      }
    }
  }
  if (errors > queries / 2) {
    log('WARN', 'ESPN-BASKET', `espn upcoming erro em ${errors}/${queries} queries`);
  }
  return out;
}

const SAME_GAME_MS = 12 * 3600e3; // feeds differ by minutes; the same pair never plays twice within 12h

/**
 * The odds row of one game, with its price oriented to (home, away). The same pair often meets again within days with
 * the home side reversed, so the names alone can return the other game's row, or this one with the sides crossed.
 * @param {string} [startIso] without it the first row of the pair is taken
 * @returns {{row: object, swapped: boolean, odds: object}|null}
 */
function findBasketOdds(rows, home, away, startIso) {
  const h = _norm(home), a = _norm(away);
  const startMs = Date.parse(startIso || '');
  for (const row of rows) {
    const r1 = _norm(row.team1), r2 = _norm(row.team2);
    const swapped = r1 === a && r2 === h;
    if (!swapped && !(r1 === h && r2 === a)) continue;
    if (Number.isFinite(startMs) && !(Math.abs(Date.parse(row.time) - startMs) <= SAME_GAME_MS)) continue;
    return { row, swapped, odds: swapped && row.odds ? { ...row.odds, t1: row.odds.t2, t2: row.odds.t1 } : row.odds };
  }
  return null;
}

module.exports = { getFinishedMatches, getUpcomingMatches, parseFinished, parseUpcoming, findBasketOdds,
  upcomingScoreboardDates, LEAGUES };
