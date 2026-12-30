'use strict';

/**
 * clv-capture.js — captura CLV pra TODAS as tips pending (regular + market shadow)
 * via fetch agressivo de odds atuais. Roda como cron dedicado (2-3min) além
 * do checkCLV legacy que roda no auto-analysis cycle.
 *
 * Estratégia:
 * - Pra CADA tip pending sem CLV, busca odd atual via endpoint apropriado
 * - Se odd atual difere da odd original ≥0.005, grava como close_odd/clv_odds
 * - market_tips_shadow: re-captura enquanto match_start_at está no futuro → o último
 *   valor pré-kickoff vira a close_odd (CLV de fechamento). Sem match_start_at, a
 *   1ª captura trava (não há como saber o fechamento).
 * - tips (MT promovidas): mesma regra, via tips.match_start_at (mig 142).
 *
 * Cobertura pré-fix (audit scripts/clv-coverage.js):
 *   Market tips shadow: 20-63% por sport
 *   Regular tips: 0-30% (football/cs zerados)
 *
 * Cobertura pós-fix esperada:
 *   90%+ pra tips com match feed ativo (cross-match com team pair normaliz.)
 */

const { log } = require('./utils');
const { QUARTER_PERIODS } = require('./basket-mt-scanner');

// 2026-05-24 audit P5 (CLV coverage gap): /odds-markets endpoint precisa de
// `game` param pra lazy-warm per-sport Pinnacle cache (server.js:6034-6048).
// Sem game param, VAL/CS/dota/football/basket/darts caem em legacy oddsCache
// (esports-only) → 400 → CLV NULL. Coverage VAL=6.4%, CS=49% pré-fix.
// Mirror SPORT_GAME do server.js:27357.
const _SPORT_GAME = { esports: 'lol', lol: 'lol', dota: 'dota2', dota2: 'dota2', cs: 'cs2', cs2: 'cs2', valorant: 'valorant' };
/** Tennis goes as sport=: with game= the server returns set and game handicaps in one list. */
function _sportParam(sport, game) {
  return game ? `&${game === 'tennis' ? 'sport' : 'game'}=${encodeURIComponent(game)}` : '';
}
function _gameForSport(sport) {
  const s = String(sport || '').toLowerCase();
  return _SPORT_GAME[s] || s; // tennis/football/basket/mma/darts: 1:1
}

function _norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
}

// Scanners that reorient Pinnacle home/away to the caller's team1 when /odds-markets says
// swap=true (odds-markets-scanner, football-mt-scanner). Tennis records Pinnacle orientation.
const _SWAP_AWARE = new Set(['lol', 'esports', 'cs', 'cs2', 'dota2', 'dota', 'valorant', 'football']);
const _TOTAL_MARKETS = new Set(['total', 'totals', 'totalGames', '1h_totals', 'totalKills']);

/**
 * CLV capture regime of a regular tip by time to its start (ms; null = unknown start).
 * near (start within 3h): re-capture every cycle, the last pre-start odd is the close.
 * far (3h..7d): capture once as an open proxy. out: started or too far — no capture, since
 * an in-play odd is not a closing line (tennis ran to 1.039 an hour into the match).
 */
function clvRegime(timeToMatch, isLive) {
  if (isLive) return 'live';
  if (timeToMatch === null) return 'unknown';
  if (timeToMatch > 0 && timeToMatch <= 3 * 3600e3) return 'near';
  if (timeToMatch > 3 * 3600e3 && timeToMatch <= 7 * 24 * 3600e3) return 'far';
  return 'out';
}

/** Map number of a MAPn_WINNER tip; null for a series/match tip. */
function tipMapNumber(tip) {
  const m = /^MAP(\d)_WINNER$/.exec(tip.market_type || '');
  return m ? Number(m[1]) : null;
}

// Pinnacle's CDN repeats one copy for ~15 min: a map line priced before this gap is still the tip's own price.
const MAP_CLV_DELAY_MS = 3 * 60 * 1000;

/**
 * Can this /odds answer be the CLV reference of a regular tip? A map tip needs the map's own line (/odds falls
 * back to the series), priced after the tip's.
 */
function isUsableClvOdds(tip, o) {
  if (!(parseFloat(o?.t1) > 1) || o.fallback === 'pinnacle-cache') return false;
  if (!tipMapNumber(tip)) return true;
  return o.mapMarket === true && o._fetchedAt - Date.parse(tip.odds_fetched_at) >= MAP_CLV_DELAY_MS;
}

/** Market without its period suffix, and that Pinnacle period: handicap_q1 → handicap/3, total_rounds_map2 → total/2. */
function splitPeriodMarket(market) {
  const m = /^(handicap|total)(_q|_rounds_map)(\d)$/.exec(market || '');
  if (!m) return { base: market, period: 0 };
  return { base: m[1], period: m[2] === '_q' ? QUARTER_PERIODS[m[3]] : Number(m[3]) };
}

/** /odds-markets game + period for a tip: 1H football = period 1, Dota kills = the map's period. */
function marketsQuery(tip) {
  let { period } = splitPeriodMarket(tip.market);
  if (/^1h_/.test(tip.market)) period = 1;
  else if (tip.market === 'totalKills') {
    try { period = parseInt(JSON.parse(tip.meta_json || '{}').mapNumber, 10) || 1; } catch (_) { period = 1; }
  }
  return { game: _gameForSport(tip.sport), period };
}

/**
 * Current price of the tip's exact side/line in an /odds-markets payload; null when absent.
 * Handicap lines: Pinnacle rows carry the HOME line. Esports/tennis tips store the line from
 * the picked side's own view; football AH stores the home (team1) line for both sides.
 */
function marketOddForTip(tip, markets) {
  if (!markets) return null;
  const { base, period } = splitPeriodMarket(tip.market);
  // The basket quarter scanner reorients to team1 too (lib/basket-mt-scanner).
  const swap = !!markets.swap && (_SWAP_AWARE.has(String(tip.sport)) || period > 0);
  const isT1 = tip.side === 'home' || tip.side === 'team1';
  const isT2 = tip.side === 'away' || tip.side === 'team2';
  const ok = (o) => (Number.isFinite(o) && o > 1 ? o : null);

  if (base === 'handicap' || tip.market === 'handicapSets' || tip.market === 'handicapGames') {
    if (!isT1 && !isT2) return null;
    const line = Number(tip.line);
    const homePerspective = tip.sport === 'football' && tip.market === 'handicap';
    const lineT1 = homePerspective || isT1 ? line : -line;
    const pinHomeLine = swap ? -lineT1 : lineT1;
    const sideIsPinHome = isT1 !== swap;
    const rows = tip.market === 'handicapSets' && markets.setsHandicaps ? markets.setsHandicaps : markets.handicaps;
    const h = (rows || []).find(x => Math.abs(Number(x.line) - pinHomeLine) < 0.01);
    if (!h) return null;
    return ok(Number(sideIsPinHome ? h.oddsHome : h.oddsAway));
  }
  if (_TOTAL_MARKETS.has(base)) {
    const tipLine = Number(tip.line);
    let t = (markets.totals || []).find(x => Math.abs(Number(x.line) - tipLine) < 0.01);
    // Pinnacle may have moved the line (21.5 → 22.5): nearest line within ±1.5.
    if (!t) {
      const cand = (markets.totals || [])
        .map(x => ({ x, d: Math.abs(Number(x.line) - tipLine) }))
        .filter(c => c.d <= 1.5)
        .sort((a, b) => a.d - b.d);
      if (cand.length) t = cand[0].x;
    }
    if (!t) return null;
    return ok(Number(tip.side === 'over' ? t.oddsOver : t.oddsUnder));
  }
  if (tip.market === 'ML' && markets.moneyline) {
    if (!isT1 && !isT2) return null; // draw/over/under: not a 2-way moneyline
    const sideIsPinHome = isT1 !== swap;
    return ok(Number(sideIsPinHome ? markets.moneyline.oddsHome : markets.moneyline.oddsAway));
  }
  return null;
}

/**
 * Football tem fonte de odds diferente (TheOddsAPI via /football-matches, não Pinnacle).
 * /odds-markets retorna 400 pra football → CLV nunca era capturado. Este path lê
 * odds.ou25 (over/under 2.5 gols) e odds.d (draw) direto do feed /football-matches.
 *
 * @param {object} tip — row de market_tips_shadow (sport='football')
 * @param {Array} fbMatches — payload de /football-matches (cache do caller)
 */
function _fetchCurrentFootballOdd(tip, fbMatches) {
  if (!Array.isArray(fbMatches) || !fbMatches.length) return null;
  const n1 = _norm(tip.team1), n2 = _norm(tip.team2);
  if (!n1 || !n2) return null;
  const match = fbMatches.find(m => {
    const mn1 = _norm(m.team1), mn2 = _norm(m.team2);
    if (!mn1 || !mn2) return false;
    const direct = (mn1.includes(n1) || n1.includes(mn1)) && (mn2.includes(n2) || n2.includes(mn2));
    const swap = !direct && (mn1.includes(n2) || n2.includes(mn1)) && (mn2.includes(n1) || n1.includes(mn2));
    return direct || swap;
  });
  if (!match || !match.odds) return null;
  const o = match.odds;
  // OVER/UNDER 2.5 gols: line é fixed 2.5 no feed (TheOddsAPI default).
  if (tip.market === 'totals' && Number(tip.line) === 2.5) {
    if (tip.side === 'over' && o.ou25?.over) return Number(o.ou25.over);
    if (tip.side === 'under' && o.ou25?.under) return Number(o.ou25.under);
    return null;
  }
  // Draw (1X2_D)
  if (tip.market === 'draw' && tip.side === 'd' && o.d) return Number(o.d);
  // BTTS yes/no
  if (tip.market === 'btts') {
    if (tip.side === 'yes' && o.btts?.yes) return Number(o.btts.yes);
    if (tip.side === 'no' && o.btts?.no) return Number(o.btts.no);
    return null;
  }
  return null;
}

/**
 * Captura CLV pra tips market_tips_shadow pending sem close_odd.
 *
 * @param {object} db — sqlite db
 * @param {function} serverGet — serverGet(path) do bot.js
 * @returns {Promise<{checked, updated}>}
 */
async function captureMarketTipsClv(db, serverGet) {
  const out = { checked: 0, updated: 0, errors: 0, bySport: {}, skipped: { match: 0, odd: 0, sameOdd: 0, badOdd: 0 }, skippedBySport: {} };
  let rows;
  try {
    // Janela 14d (era 3d). Football tem lead time até 5-14 dias entre criação
    // da tip e kickoff (Sport Recife criado Apr 27, match May 3 = 6d). Janela
    // 3d fazia tips football saírem do SELECT antes do close de Pinnacle ser
    // capturado, resultando em 0 CLV pra football. Tennis/esports tem lead
    // time 1-2d então não eram afetados.
    // 2026-04-29 Sprint 4: gate anti-artifact. Tips capturadas TARDE pegam
    // odds LIVE pós-set-1 → CLV inflado negativo (root cause tennis CLV -26%
    // false flag). Restringe janela:
    //   - tennis/esports: matches começam dentro de 24h da emissão típica
    //   - football: lead time até 5d (Sport Recife 6d), mas captura close
    //     pré-match dentro de 30min do kickoff (não rastreável aqui sem match_start).
    //   - default: 24h pós-tip
    // Tip ≥X horas antiga = match já terminou ou está acontecendo → odds atuais
    // não representam closing line. Skip.
    // Override: CLV_CAPTURE_MAX_AGE_HOURS env (default 24).
    const maxAgeHours = parseInt(process.env.CLV_CAPTURE_MAX_AGE_HOURS || '24', 10);
    // 2026-05-03 FIX: ORDER BY created_at ASC pra capturar tips mais antigas primeiro
    // (próximas do kickoff = closing line mais relevante). LIMIT bumped 300→1500
    // para janela 14d×múltiplos sports — antes 300 deixava tail antiga sem capture.
    // Override via CLV_CAPTURE_MAX_BATCH.
    const maxBatch = parseInt(process.env.CLV_CAPTURE_MAX_BATCH || '1500', 10);
    // 2026-05-18 (P6 multi-window): prioriza tips com kickoff próximo via
    // match_start_at (mig 115). ORDER BY composite:
    //   1. Tips com match_start_at NULL → ordem ascending created_at (legacy fallback)
    //   2. Tips com match_start_at: prioriza janela T-30min..T-1min (closing line
    //      consolidado). Calcula |unix_ts(match_start_at) - now| e ordena ASC.
    //   Resultado: tips perto do kickoff capture primeiro, tips lead-time longo capture
    //   por created_at (old logic).
    // strftime('%s', x) retorna unix epoch. ABS diff em segundos.
    // CLV_CAPTURE_PRIORITY_WINDOW_MIN: faixa em minutos onde match_start_at conta como
    // "near kickoff" (default 30). Tips fora dessa janela ordenam por created_at ASC.
    const priorityWindowMin = parseInt(process.env.CLV_CAPTURE_PRIORITY_WINDOW_MIN || '30', 10);
    rows = db.prepare(`
      SELECT id, sport, team1, team2, league, market, line, side, odd, created_at, match_start_at, meta_json,
        match_id_ref
      FROM market_tips_shadow
      WHERE result IS NULL
        -- Known kickoff: capture only before it (in-play odds are not a close) and keep
        -- re-capturing until then, however many days ahead the tip was scanned.
        -- Unknown kickoff: first capture within the age window, then locked.
        AND (
          (match_start_at IS NOT NULL AND julianday(match_start_at) > julianday('now'))
          OR (match_start_at IS NULL AND close_odd IS NULL
              AND created_at >= datetime('now', '-' || ? || ' hours'))
        )
        AND (market IN ('ML', 'handicap', 'handicapSets', 'handicapGames', 'total', 'totals', 'totalGames', 'draw', 'btts',
                        '1h_totals', 'totalKills')
             OR market GLOB 'handicap_q[1-4]' OR market GLOB 'total_q[1-4]'
             OR market GLOB 'handicap_rounds_map[1-5]' OR market GLOB 'total_rounds_map[1-5]'
             OR sport = 'nba_props')
        AND created_at <= datetime('now', '-5 minutes')
      ORDER BY
        (close_odd IS NULL) DESC,
        CASE
          WHEN match_start_at IS NOT NULL
            AND ABS(strftime('%s', match_start_at) - strftime('%s', 'now')) <= ? * 60
          THEN 0
          ELSE 1
        END ASC,
        match_start_at ASC NULLS LAST,
        created_at ASC
      LIMIT ?
    `).all(maxAgeHours, priorityWindowMin, maxBatch);
  } catch (e) { return { ...out, errors: 1, error: e.message }; }

  if (!rows.length) return out;
  for (const r of rows) {
    const k = r.sport || 'unknown';
    out.bySport[k] = (out.bySport[k] || 0) + 1;
  }

  // Cache por (sport, team1, team2) pra evitar múltiplos fetches no mesmo match
  const fetchCache = new Map();
  const cached = (sport, t1, t2) => {
    const k = `${sport}|${_norm(t1)}|${_norm(t2)}`;
    return fetchCache.get(k) || null;
  };
  const setCache = (sport, t1, t2, v) => {
    const k = `${sport}|${_norm(t1)}|${_norm(t2)}`;
    fetchCache.set(k, v || 'empty');
  };

  const fetchMarketsFor = async (tip) => {
    const { game, period } = marketsQuery(tip);
    const sport = tip.sport, t1 = tip.team1, t2 = tip.team2;
    const c = cached(`${sport}#${period}`, t1, t2);
    if (c === 'empty') return null;
    if (c) return c;
    const url = `/odds-markets?team1=${encodeURIComponent(t1)}&team2=${encodeURIComponent(t2)}&period=${period}${_sportParam(sport, game)}${tip.match_start_at ? `&start=${encodeURIComponent(tip.match_start_at)}` : ''}`;
    const r = await serverGet(url).catch((e) => {
      // Captura primeiro erro Pinnacle por sport pra surfacing diag
      out.pinnacleFetchErrors = out.pinnacleFetchErrors || {};
      if (!out.pinnacleFetchErrors[sport]) out.pinnacleFetchErrors[sport] = e.message || String(e);
      return null;
    });
    setCache(`${sport}#${period}`, t1, t2, r);
    return r || null;
  };

  // 2026-05-22 audit perf: consolidar updStmt + updHistoryStmt em 1 UPDATE
  // (antes 2 UPDATEs por tip per cron tick = 1000+ writes/3min em 500 tips/batch).
  // Single UPDATE atualiza close_odd + clv_pct + close_captured_at + clv_history.
  // history NULL = preserva valor existente (passa-through via COALESCE).
  const updStmt = db.prepare(`
    UPDATE market_tips_shadow
    SET close_odd = ?, clv_pct = ?, close_captured_at = datetime('now'),
        clv_history = COALESCE(?, clv_history)
    WHERE id = ?
  `);
  const selHistoryStmt = db.prepare(`
    SELECT clv_history FROM market_tips_shadow WHERE id = ?
  `);
  // Compute mins_to_match a partir de match_start_at (mig 115) — null se ausente.
  const _minsToMatch = (matchStartAt) => {
    if (!matchStartAt) return null;
    const diffMs = new Date(matchStartAt).getTime() - Date.now();
    return Math.round(diffMs / 60000);
  };
  // Retorna JSON history serializado pronto pra UPDATE, OR null se sem mudança.
  // Append regra: delta odd > 0.01 vs último entry (fix audit: strict > previne
  // edge degenerado em odd oscillation 1.80→1.81→1.80 com delta exato 0.01).
  // Cap 10 entries (slice(-10)).
  const _buildHistoryJson = (tipId, odd, matchStartAt) => {
    try {
      const row = selHistoryStmt.get(tipId);
      let history = [];
      if (row?.clv_history) {
        try { history = JSON.parse(row.clv_history) || []; } catch (_) { history = []; }
      }
      if (!Array.isArray(history)) history = [];
      const lastOdd = history.length ? Number(history[history.length - 1].odd) : null;
      // 2026-05-23 leak fix: operator era `<= 0.01` (bloqueava delta exato 0.01),
      // contradizia comment "strict >" + "delta > 0.01" acima. Agora `< 0.01` —
      // delta=0.01 legítimo persiste em history (movimento de 0.5% em odds 1.80-2.50).
      if (lastOdd != null && Math.abs(odd - lastOdd) < 0.01) return null;
      history.push({
        ts: new Date().toISOString(),
        odd: +odd.toFixed(3),
        mins_to_match: _minsToMatch(matchStartAt),
      });
      if (history.length > 10) history = history.slice(-10);
      return JSON.stringify(history);
    } catch (_) { return null; }
  };

  // Football lazy-fetch: TheOddsAPI tem rate-limit, busca uma vez se houver football tip.
  // Erros de fetch eram engolidos silenciosamente — agora capturados em out.fbFetchError
  // pra surfacing via /admin/clv-capture-trace.
  let fbMatchesPromise = null;
  const getFootballMatches = () => {
    if (!fbMatchesPromise) {
      fbMatchesPromise = serverGet('/football-matches').catch((e) => {
        out.fbFetchError = e.message || String(e);
        return [];
      });
    }
    return fbMatchesPromise;
  };

  for (const tip of rows) {
    out.checked++;
    let currentOdd;
    // Football MT is priced off Pinnacle (/odds-markets game=football) like the other sports;
    // the legacy /football-matches feed only still serves draw/btts.
    // Women's football and football_svs are priced at auge, so their close is auge's own last price before kickoff.
    // Player props are read at the tip's own line, since Pinnacle moves the line and not only the price.
    currentOdd = tip.sport === 'football_women' ? require('./football-women').currentOdd(db, tip)
      : tip.sport === 'football_svs' ? require('./football-svs-lines').currentOdd(db, tip)
      : tip.sport === 'nba_props' ? require('./nba-props').currentOdd(db, tip)
      : marketOddForTip(tip, await fetchMarketsFor(tip));
    if (!currentOdd && tip.sport === 'football' && (tip.market === 'draw' || tip.market === 'btts')) {
      currentOdd = _fetchCurrentFootballOdd(tip, await getFootballMatches());
    }
    const sportKey = tip.sport || 'unknown';
    const bumpSkip = (kind) => {
      out.skipped[kind]++;
      out.skippedBySport[sportKey] = out.skippedBySport[sportKey] || { match: 0, sameOdd: 0, badOdd: 0, odd: 0 };
      out.skippedBySport[sportKey][kind]++;
      // 2026-05-18 (P6 observability): per-league breakdown surface leagues que
      // /odds-markets não cobre (Valorant Challengers Spain 16h UTC skip.match=N
      // audit memory project_valorant_challengers_spain_2026_05_17). Permite
      // diagnose via /admin/clv-capture-trace sem dump completo de tips.
      if (tip.league) {
        out.skippedByLeague = out.skippedByLeague || {};
        const lk = `${sportKey}::${tip.league}`;
        out.skippedByLeague[lk] = out.skippedByLeague[lk] || { match: 0, sameOdd: 0, badOdd: 0, odd: 0 };
        out.skippedByLeague[lk][kind]++;
      }
    };
    if (!currentOdd) { bumpSkip('match'); continue; }
    if (!Number.isFinite(currentOdd) || currentOdd <= 1) { bumpSkip('badOdd'); continue; }
    const openOdd = Number(tip.odd);
    if (!Number.isFinite(openOdd) || openOdd <= 1) { bumpSkip('odd'); continue; }
    // 2026-05-01: sameOdd ANTES skipava sem persistir → 87% das tips com close_odd=NULL
    // mesmo quando capture funcionava. Indistinguível de "match não encontrado".
    // Agora persiste com clv_pct=0 → sinal positivo de "captured, no movement".
    // 2026-05-03 FIX: persistir close_odd=open *cedo* (e.g. 5min após scanner) bloqueia
    // re-captura quando odd se move depois (clv_pct=0 final pode subestimar). Adicionar
    // age gate: só persistir sameOdd quando tip tem idade ≥ CLV_SAMEODD_LOCK_MIN_AGE_H
    // (default 2h) — antes disso só conta no counter pra diagnose, mantém close_odd
    // NULL pra próximo cron checar de novo.
    if (Math.abs(currentOdd - openOdd) < 0.005) {
      bumpSkip('sameOdd');
      const lockMinH = parseFloat(process.env.CLV_SAMEODD_LOCK_MIN_AGE_H || '2');
      const ageMs = Date.now() - new Date(tip.created_at).getTime();
      const ageH = ageMs / (60 * 60 * 1000);
      if (ageH >= lockMinH) {
        try {
          const historyJson = _buildHistoryJson(tip.id, currentOdd, tip.match_start_at);
          updStmt.run(currentOdd, 0, historyJson, tip.id);
          out.updated++;
        } catch (e) {
          out.errors++;
          if (out.errors === 1) out.firstError = e.message;
        }
      }
      continue;
    }
    const clvPct = (openOdd / currentOdd - 1) * 100;
    try {
      const historyJson = _buildHistoryJson(tip.id, currentOdd, tip.match_start_at);
      updStmt.run(currentOdd, +clvPct.toFixed(2), historyJson, tip.id);
      out.updated++;
    } catch (e) {
      out.errors++;
      if (out.errors === 1) out.firstError = e.message;
    }
  }

  return out;
}

/**
 * 2026-05-04: captura CLV pra tips MT JÁ PROMOVIDAS (tabela `tips`,
 * match_id LIKE '%::mt::%'). Audit revelou 21% capture rate em tennis real
 * (13/62) porque o checkCLV legacy skipa tennis MT (h2h feed só tem ML),
 * e o capture market-tips só toca market_tips_shadow.
 *
 * Estratégia: parse synthetic match_id (`base::mt::market::side::lnTAG`),
 * fetch odds via /odds-markets como faz capture shadow, UPDATE tips.
 *
 * @param {object} db — sqlite db
 * @param {function} serverGet — serverGet(path)
 */
async function capturePromotedMtTipsClv(db, serverGet) {
  const out = { checked: 0, updated: 0, errors: 0, bySport: {}, skipped: { parse: 0, match: 0, sameOdd: 0, badOdd: 0 } };
  let rows;
  try {
    const maxAgeHours = parseInt(process.env.CLV_CAPTURE_MAX_AGE_HOURS || '24', 10);
    const maxBatch = parseInt(process.env.CLV_CAPTURE_PROMOTED_MAX_BATCH || '500', 10);
    rows = db.prepare(`
      SELECT id, sport, match_id, participant1 AS team1, participant2 AS team2,
             tip_participant, odds AS odd, open_odds, sent_at AS created_at, market_type, match_start_at
      FROM tips
      WHERE match_id LIKE '%::mt::%'
        AND result IS NULL
        AND COALESCE(archived, 0) = 0
        -- Same rule as market_tips_shadow: known kickoff re-captures until it; unknown locks.
        AND (
          (match_start_at IS NOT NULL AND julianday(match_start_at) > julianday('now'))
          OR (match_start_at IS NULL AND clv_odds IS NULL
              AND sent_at >= datetime('now', '-' || ? || ' hours'))
        )
        AND sent_at <= datetime('now', '-5 minutes')
      ORDER BY (clv_odds IS NULL) DESC, match_start_at ASC NULLS LAST, sent_at ASC
      LIMIT ?
    `).all(maxAgeHours, maxBatch);
  } catch (e) { return { ...out, errors: 1, error: e.message }; }

  if (!rows.length) return out;

  // Cache fetch /odds-markets por par (sport, team1, team2)
  const fetchCache = new Map();
  const cached = (sport, t1, t2) => fetchCache.get(`${sport}|${_norm(t1)}|${_norm(t2)}`);
  const setCache = (sport, t1, t2, v) => fetchCache.set(`${sport}|${_norm(t1)}|${_norm(t2)}`, v || 'empty');

  const fetchMarkets = async (sport, t1, t2, start) => {
    const c = cached(sport, t1, t2);
    if (c === 'empty') return null;
    if (c) return c;
    // 2026-05-24 audit P5: pass game param pra lazy-warm per-sport Pinnacle cache.
    const game = _gameForSport(sport);
    const url = `/odds-markets?team1=${encodeURIComponent(t1)}&team2=${encodeURIComponent(t2)}&period=0${_sportParam(sport, game)}${start ? `&start=${encodeURIComponent(start)}` : ''}`;
    const r = await serverGet(url).catch(() => null);
    setCache(sport, t1, t2, r);
    return r || null;
  };

  // Parse match_id sintético: `<base>::mt::<market>::<side>::ln<tag>`
  // tag formato: P3.5 (line +3.5) | N3.5 (line -3.5) | 21.5 (over/under)
  const parseSynthetic = (mid) => {
    if (typeof mid !== 'string' || !mid.includes('::mt::')) return null;
    const parts = mid.split('::mt::')[1].split('::');
    if (parts.length < 2) return null;
    const market = String(parts[0] || '').toLowerCase();
    const side = String(parts[1] || '').toLowerCase();
    let line = null;
    if (parts[2] && parts[2].startsWith('ln')) {
      const tag = parts[2].slice(2);
      if (tag.startsWith('N')) line = -parseFloat(tag.slice(1));
      else if (tag.startsWith('P')) line = parseFloat(tag.slice(1));
      else line = parseFloat(tag);
    }
    return { market, side, line: Number.isFinite(line) ? line : null };
  };

  const updStmt = db.prepare(`
    UPDATE tips
    SET clv_odds = ?, clv_pct = ?, clv_captured_at = datetime('now')
    WHERE id = ?
  `);

  for (const tip of rows) {
    out.checked++;
    out.bySport[tip.sport || 'unknown'] = (out.bySport[tip.sport || 'unknown'] || 0) + 1;

    const parsed = parseSynthetic(tip.match_id);
    if (!parsed) { out.skipped.parse++; continue; }

    // Markets sem odds dinâmicas via /odds-markets (kills, aces, duration)
    if (!['handicap','handicapsets','handicapgames','total','totals','totalgames','draw','btts'].includes(parsed.market)) {
      out.skipped.parse++;
      continue;
    }

    const markets = await fetchMarkets(tip.sport, tip.team1, tip.team2, tip.match_start_at);
    if (!markets) { out.skipped.match++; continue; }

    // Reusa _fetchCurrentMarketOdd com tip "sintético" (mesmos campos que shadow row)
    const synthTip = {
      sport: tip.sport, team1: tip.team1, team2: tip.team2,
      market: parsed.market === 'totalgames' ? 'totalGames'
            : parsed.market === 'handicapgames' ? 'handicapGames'
            : parsed.market === 'handicapsets' ? 'handicapSets'
            : parsed.market,
      line: parsed.line, side: parsed.side,
    };
    const currentOdd = marketOddForTip(synthTip, markets);
    if (!currentOdd) { out.skipped.match++; continue; }
    if (!Number.isFinite(currentOdd) || currentOdd <= 1) { out.skipped.badOdd++; continue; }
    const openOdd = Number(tip.open_odds || tip.odd);
    if (!Number.isFinite(openOdd) || openOdd <= 1) { out.skipped.badOdd++; continue; }

    if (Math.abs(currentOdd - openOdd) < 0.005) {
      out.skipped.sameOdd++;
      const lockMinH = parseFloat(process.env.CLV_SAMEODD_LOCK_MIN_AGE_H || '2');
      const ageH = (Date.now() - new Date(tip.created_at).getTime()) / (60 * 60 * 1000);
      if (ageH >= lockMinH) {
        try { updStmt.run(currentOdd, 0, tip.id); out.updated++; } catch (e) { out.errors++; }
      }
      continue;
    }
    const clvPct = (openOdd / currentOdd - 1) * 100;
    try { updStmt.run(currentOdd, +clvPct.toFixed(2), tip.id); out.updated++; }
    catch (e) { out.errors++; if (out.errors === 1) out.firstError = e.message; }
  }

  return out;
}

module.exports = {
  captureMarketTipsClv,
  capturePromotedMtTipsClv,
  marketOddForTip, marketsQuery, clvRegime, tipMapNumber, isUsableClvOdds,
  _norm, _fetchCurrentFootballOdd,
};
