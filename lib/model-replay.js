'use strict';

/**
 * model-replay.js — walk-forward replay of a production model: the gate for model changes.
 *
 * For each fold (default 7 days, the production retrain cadence) the model is trained on results strictly
 * before the fold start, with the production trainer and config, then predicts the fold's matches. So every
 * prediction only saw the past, as it would have live. Scored per match against the outcome and against
 * Pinnacle's de-vigged price for the same match: a model change only counts if it gains on the market,
 * not just on the base rate.
 *
 * Football: lib/football-poisson-train (same code as /admin/train-football-poisson) + predictFootball with
 * the params injected; config (leagues, years back, min games) read from the live params file. The xG blend
 * and closing-odds features are left out: they read football_data_csv relative to now and cannot be
 * replayed without look-ahead. Odds: football_data_csv ps_* (Pinnacle pre-match snapshot).
 *
 * Esports (cs, valorant): the ML Elo of lib/cs-ml / lib/valorant-ml (same rows, dedup and K, via
 * elo-rating.rateResultsElo). Elo is online, so each match is predicted from the ratings before it: no folds
 * needed. Only matches where both teams have the production minimum games count. Scored vs the outcome
 * (baselines: 0.5 and the past team1 win rate) and vs Pinnacle where the change log has the close (since
 * 2026-12-13). Production then blends Elo with the market price and valorant adds form/H2H/map/tier shrink;
 * the replay isolates the Elo signal, which is where any edge has to come from.
 *
 * Basket: the NBA margin/total market model (lib/basket-trained), priced per game from earlier dates only, vs
 * the opponent-adjusted candidate (lib/basket-ratings) refit per fold; see replayBasket. The winner model
 * (logistic + Elo) has its own replay: replayBasketWinner.
 */

const { buildFootballParams } = require('./football-poisson-train');
const { predictFootball } = require('./football-poisson-trained');
const { devigEnsemble } = require('./devig');
const { evaluate } = require('./perf-eval');
const { rateResultsElo, eloExpected } = require('./elo-rating');
const { _computeEce } = require('./brier-holdout-eval');
const fairCloseLib = require('./fair-close');
const { blendReport, fitWithInterval } = require('./market-blend');
const { _normalCdf } = require('./basket-mt-scanner');
const { loadBasketGames, ratingsWalkForward, intervalCoverage, PROD_CONFIG } = require('./basket-ratings');
const basketElo = require('./basket-elo');
const { createFeatureState } = require('./basket-trained');
const { fitLogistic } = require('./lol-draft-train');
const { walkForward } = require('./walk-forward');
const { sportNameMatch } = require('./settle-pick');

const DAY_MS = 86400e3;
const MIN_EV_PCT = 5;     // value-bet threshold of the simulated flat staking
const MAX_EV_PCT = 50;    // MT_EV_CAP_PCT: above it the bot treats the edge as a model error
const SIDES = ['home', 'draw', 'away'];
const BLEND_MIN_LEAGUE = 150; // per-league model weight only with enough matches for a usable interval

const _ms = (s) => Date.parse(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z'));

/** Per-match scores + value bets for 3-way predictions with market odds. */
function scoreThreeWay(preds) {
  const scored = [];
  const bets = [];
  for (const { match: m, pred } of preds) {
    const odds = [m.oddH, m.oddD, m.oddA];
    const pMkt = devigEnsemble(odds)?.probs;
    if (!pMkt) continue;
    const pMod = [pred.pH, pred.pD, pred.pA];
    const y = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
    const ll = (p) => -Math.log(Math.max(1e-9, p[y]));
    const brier = (p) => p.reduce((s, x, i) => s + (x - (i === y ? 1 : 0)) ** 2, 0);
    scored.push({ league: m.league, ts: m.ts, pMod, pMkt, y, llModel: ll(pMod), llMkt: ll(pMkt),
      brModel: brier(pMod), brMkt: brier(pMkt),
      gapPp: Math.max(...pMod.map((p, i) => Math.abs(p - pMkt[i]))) * 100 });
    for (let i = 0; i < 3; i++) {
      const ev = (pMod[i] * odds[i] - 1) * 100;
      if (ev < MIN_EV_PCT || ev > MAX_EV_PCT) continue;
      bets.push({ source: 'replay', kind: 'model', sport: 'football', live: false, market: m.league, side: SIDES[i],
        odd: odds[i], p: pMod[i], won: i === y, shadow: true,
        clvFair: (odds[i] * pMkt[i] - 1) * 100, fairReason: 'ok' });
    }
  }
  return { scored, bets };
}

function _mean(xs) { return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null; }

/** Model-vs-market summary (log-loss and Brier: lower is better; skill > 0 = model beats market). */
function summarizeScores(scored) {
  const llModel = _mean(scored.map((s) => s.llModel));
  const llMkt = _mean(scored.map((s) => s.llMkt));
  return { n: scored.length, llModel, llMkt, llSkill: llModel != null ? llMkt - llModel : null,
    brModel: _mean(scored.map((s) => s.brModel)), brMkt: _mean(scored.map((s) => s.brMkt)),
    meanGapPp: _mean(scored.map((s) => s.gapPp)) };
}

function loadFootballMatches(db, { sinceMs, leagueOk }) {
  return db.prepare(`SELECT m.match_id, m.team1, m.team2, m.final_score, m.league, m.resolved_at,
        f.ps_h, f.ps_d, f.ps_a
      FROM match_results m LEFT JOIN football_data_csv f ON f.match_id = m.match_id
      WHERE m.game = 'football' AND m.resolved_at >= ? ORDER BY m.resolved_at ASC`)
    .all(new Date(sinceMs).toISOString().slice(0, 10))
    .filter((r) => leagueOk(r.league))
    .map((r) => {
      const [hg, ag] = String(r.final_score || '').split('-').map((n) => parseInt(n, 10));
      return { ...r, hg, ag, ts: _ms(r.resolved_at), oddH: r.ps_h, oddD: r.ps_d, oddA: r.ps_a };
    })
    .filter((m) => Number.isFinite(m.hg) && Number.isFinite(m.ag) && Number.isFinite(m.ts));
}

/**
 * @param {object} config — { targetPatterns, yearsBack, minGames } (from the live params file)
 * @returns {{ config, folds, summary, byLeague, segments }}
 */
function replayFootball(db, { fromIso, toIso, foldDays = 7, config }) {
  const fromMs = Date.parse(fromIso), toMs = Date.parse(toIso);
  const trainDays = Math.round(config.yearsBack * 365.25);
  const patterns = config.targetPatterns.map((p) => p.toLowerCase());
  const leagueOk = (l) => patterns.some((p) => String(l || '').toLowerCase().includes(p));
  const all = loadFootballMatches(db, { sinceMs: fromMs - trainDays * DAY_MS, leagueOk });
  let folds = 0;
  const preds = walkForward(all, {
    fromMs, toMs, foldDays, trainDays,
    train: (history) => { folds++; return buildFootballParams(history, { minGames: config.minGames }); },
    predict: (params, m) => (m.oddH > 1 && m.oddD > 1 && m.oddA > 1
      ? predictFootball({ teamHome: m.team1, teamAway: m.team2, league: m.league, params, asOfMs: m.ts }) : null),
  });
  const { scored, bets } = scoreThreeWay(preds);
  const byLeague = {};
  for (const s of scored) (byLeague[s.league] = byLeague[s.league] || []).push(s);
  for (const k of Object.keys(byLeague)) {
    const rows = byLeague[k];
    byLeague[k] = summarizeScores(rows);
    // Per-league model weight (P1); in-sample only, the out-of-sample test needs the pooled sample.
    if (rows.length >= BLEND_MIN_LEAGUE) byLeague[k].blend = fitWithInterval(rows, { boot: 100 });
  }
  const withOdds = all.filter((m) => m.ts >= fromMs && m.ts < toMs && m.oddH > 1).length;
  return { config, folds, coverage: { testWithOdds: withOdds, predicted: scored.length },
    summary: summarizeScores(scored), blend: blendReport(scored), byLeague, segments: evaluate(bets), nBets: bets.length };
}

// Production gates (bot.js pollCs / pollValorant): Elo is used once both teams have this many games.
// skip: rows that feed the ratings but are not a series to predict (OpenDota writes one row per map).
const ESPORTS_ELO = {
  cs: { lib: './cs-ml', minGames: 5 },
  valorant: { lib: './valorant-ml', minGames: 3 },
  dota2: { lib: './dota-ml', minGames: 6, skip: (row) => /^od_/.test(row.match_id) },
};

function _ll(p, y) { return -Math.log(Math.max(1e-9, y ? p : 1 - p)); }

/** Pinnacle de-vigged close for team1 of an esports result row, or null. */
function _pinnacleP1(db, sport, row) {
  const mu = fairCloseLib.resolveMatchup(db, { matchId: row.match_id, sport, team1: row.team1, team2: row.team2,
    startAt: row.resolved_at });
  if (!mu || !mu.startAt) return null;
  // Start from Pinnacle, not resolved_at (result time): a later cut would take in-play prices as the close.
  const r = fairCloseLib.fairClose(db, { matchId: row.match_id, sport, team1: row.team1, team2: row.team2,
    startAt: mu.startAt, kind: 'moneyline', side: 'team1' });
  return r.ok ? r.pFair : null;
}

/**
 * @param {string} sport — cs | valorant | dota2
 * @param {object} [elo] — override of the K config ({ kBase, kMin, kScale }) to test a change
 */
function replayEsportsElo(db, { sport, fromIso, toIso, elo, minGames }) {
  const def = ESPORTS_ELO[sport];
  if (!def) throw new Error(`no Elo replay for ${sport}`);
  const lib = require(def.lib);
  const config = { ...lib.ELO_CONFIG, ...(elo || {}) };
  const gate = minGames ?? def.minGames;
  const fromMs = Date.parse(fromIso), toMs = Date.parse(toIso);
  const rows = [];
  let t1Wins = 0, seen = 0, inWindow = 0;
  rateResultsElo(lib.loadEloRows(db), { ...config, onMatch: (row, t1, t2, t1Won) => {
    const ts = _ms(row.resolved_at);
    if (ts >= fromMs && ts < toMs && !def.skip?.(row)) {
      inWindow++;
      if (t1.games >= gate && t2.games >= gate) {
        rows.push({ row, p: eloExpected(t1.elo, t2.elo), y: t1Won ? 1 : 0, base: seen ? t1Wins / seen : 0.5 });
      }
    }
    seen++; if (t1Won) t1Wins++;
  } });
  for (const r of rows) if (_ms(r.row.resolved_at) >= Date.parse("2026-12-13")) r.pMkt = _pinnacleP1(db, sport, r.row);
  const score = (rs) => ({
    n: rs.length,
    llElo: _mean(rs.map((r) => _ll(r.p, r.y))),
    llBase: _mean(rs.map((r) => _ll(r.base, r.y))),
    llHalf: Math.log(2),
    brElo: _mean(rs.map((r) => (r.p - r.y) ** 2)),
    ece: _computeEce(rs.map((r) => ({ p: r.p, y: r.y }))),
  });
  const byLeague = {};
  for (const r of rows) (byLeague[r.row.league || '?'] = byLeague[r.row.league || '?'] || []).push(r);
  for (const k of Object.keys(byLeague)) byLeague[k] = score(byLeague[k]);
  const mkt = rows.filter((r) => r.pMkt != null);
  return {
    sport, config, minGames: gate, coverage: { inWindow, predicted: rows.length },
    summary: score(rows), byLeague,
    market: { n: mkt.length, llElo: _mean(mkt.map((r) => _ll(r.p, r.y))), llMkt: _mean(mkt.map((r) => _ll(r.pMkt, r.y))),
      blend: blendReport(mkt.map((r) => ({ ts: _ms(r.row.resolved_at), y: r.y ? 0 : 1,
        pMod: [r.p, 1 - r.p], pMkt: [r.pMkt, 1 - r.pMkt] }))) },
  };
}

// A spread leg not re-logged within this long of the newest leg is a line Pinnacle stopped offering: the
// change log keeps its last odd forever, and a stale alternate can look closer to even than the live main line.
const SPREAD_FRESH_MS = 60 * 60e3;
const PIN_LOG_START_MS = Date.parse('2026-12-13'); // pinnacle_odds change log starts here

function _stats(xs) {
  const m = _mean(xs);
  if (m == null) return { mae: null, bias: null, rmse: null, sd: null };
  const rmse = Math.sqrt(_mean(xs.map((x) => x * x)));
  return { mae: _mean(xs.map(Math.abs)), bias: m, rmse, sd: Math.sqrt(Math.max(0, rmse * rmse - m * m)) };
}

/**
 * Basket per-game scores. rows: { pHome, y (1 = home won), base, muM, sM, margin, muT, sT, total }.
 * Margin/total stats are on predicted − actual: bias > 0 = the model over-predicts; rmse is the σ a Normal(μ, σ)
 * would need to be calibrated (sd is that minus the bias), sigmaModel the σ it used; in50/in80 = share of
 * results inside its central 50%/80% intervals.
 */
function scoreBasket(rows) {
  return {
    n: rows.length,
    llModel: _mean(rows.map((r) => _ll(r.pHome, r.y))),
    llBase: _mean(rows.map((r) => _ll(r.base, r.y))),
    llHalf: Math.log(2),
    brModel: _mean(rows.map((r) => (r.pHome - r.y) ** 2)),
    brBase: _mean(rows.map((r) => (r.base - r.y) ** 2)),
    ece: _computeEce(rows.map((r) => ({ p: r.pHome, y: r.y }))),
    margin: { ..._stats(rows.map((r) => r.muM - r.margin)), sigmaModel: _mean(rows.map((r) => r.sM)),
      ...intervalCoverage(rows.map((r) => ({ actual: r.margin, mu: r.muM, sigma: r.sM }))) },
    total: { ..._stats(rows.map((r) => r.muT - r.total)), sigmaModel: _mean(rows.map((r) => r.sT)),
      ...intervalCoverage(rows.map((r) => ({ actual: r.total, mu: r.muT, sigma: r.sT }))) },
  };
}

/** Reliability table of P(home win) in 10 equal-width bins (empty bins left out). */
function calibrationBins(rows, nBins = 10) {
  const bins = [...Array(nBins)].map((_, i) => ({ lo: i / nBins, hi: (i + 1) / nBins, n: 0, sumP: 0, sumY: 0 }));
  for (const r of rows) {
    const b = bins[Math.min(nBins - 1, Math.max(0, Math.floor(r.pHome * nBins)))];
    b.n++; b.sumP += r.pHome; b.sumY += r.y;
  }
  return bins.filter((b) => b.n)
    .map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, meanP: b.sumP / b.n, hitRate: b.sumY / b.n }));
}

/**
 * Pinnacle main spread at a cut from the change log rows (side, line, odd, captured_at; any order): the line
 * whose de-vigged home price is closest to even. line is the home handicap (home covers if margin + line > 0).
 */
function mainSpreadFromLog(rows) {
  const last = new Map();
  for (const r of [...rows].sort((a, b) => _ms(a.captured_at) - _ms(b.captured_at))) last.set(`${r.side}|${r.line}`, r);
  const newest = Math.max(...[...last.values()].map((r) => _ms(r.captured_at)));
  let best = null;
  for (const h of last.values()) {
    if (h.side !== 'home') continue;
    const a = last.get(`away|${-h.line}`);
    if (!a || newest - Math.min(_ms(h.captured_at), _ms(a.captured_at)) > SPREAD_FRESH_MS) continue;
    const p = devigEnsemble([h.odd, a.odd])?.probs?.[0];
    if (!(p > 0 && p < 1)) continue;
    if (best && Math.abs(p - 0.5) >= Math.abs(best.pHome - 0.5)) continue;
    best = { line: h.line, pHome: p, odds: [h.odd, a.odd] };
  }
  return best;
}

/** Pinnacle NBA matchup of a basket_match_history game: same home/away teams, start within a day of game_date. */
function _pinnacleNbaFinder(db) {
  const events = db.prepare(`SELECT matchup_id, home, away, start_at FROM pinnacle_events
      WHERE sport = 'basket' AND league = 'NBA'`).all();
  return (g) => events.find((e) => Math.abs(_ms(e.start_at) - _ms(g.game_date)) < 1.5 * DAY_MS
    && sportNameMatch('basket', e.home, g.home_team).match
    && sportNameMatch('basket', e.away, g.away_team).match) || null;
}

/** Calls fn(gamesOfOneDate) per game_date, in order. */
function _byDate(games, fn) {
  for (let i = 0; i < games.length;) {
    let j = i;
    while (j < games.length && games[j].game_date === games[i].game_date) j++;
    fn(games.slice(i, j));
    i = j;
  }
}

/** Naive baseline per game: home win share of all games before its date. */
function _homeBaseRates(games) {
  const out = new Map();
  let seen = 0, wins = 0;
  _byDate(games, (day) => {
    for (const g of day) out.set(g.key, seen ? wins / seen : 0.5);
    for (const g of day) { seen++; if (g.hs > g.as) wins++; }
  });
  return out;
}

/*
 * Legacy rolling market model, kept only as the replay's 'current' baseline (production served it until
 * basket_ratings_v1): μ home pts = (home pts scored L10 + away pts allowed L10) / 2 + homeAdv / 2, away the mirror;
 * σ fixed 13 (margin) / 18 (total). Same arithmetic and rounding as the served version, so baselines stay comparable.
 */
function _rollingPush(state, g) {
  const push = (m, n, v) => {
    const arr = m.get(n) || [];
    arr.push(v);
    if (arr.length > state.rolling) arr.shift();
    m.set(n, arr);
  };
  push(state.pace, g.home, g.hs);
  push(state.def, g.home, g.as);
  push(state.pace, g.away, g.as);
  push(state.def, g.away, g.hs);
}

function _rollingPredict(state, home, away, homeAdvPts) {
  const mean = (arr) => (arr && arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : null);
  const hGames = (state.pace.get(home) || []).length, aGames = (state.pace.get(away) || []).length;
  if (hGames < 5 || aGames < 5) return { isCold: true, hGames, aGames };
  const muHome = (mean(state.pace.get(home)) + mean(state.def.get(away))) / 2 + homeAdvPts / 2;
  const muAway = (mean(state.pace.get(away)) + mean(state.def.get(home))) / 2 - homeAdvPts / 2;
  return { isCold: false, hGames, aGames, totalMu: +(muHome + muAway).toFixed(2), totalSigma: 18,
    marginMu: +(muHome - muAway).toFixed(2), marginSigma: 13 };
}

/**
 * Legacy model per game from the games strictly before its date; games of a date enter the state only after all
 * are priced. Cold games (a team with < 5 games) are skipped.
 */
function _currentPredictions(games, params, fromMs, toMs) {
  const state = { rolling: params.rolling_window || 10, pace: new Map(), def: new Map() };
  const homeAdvPts = Number.isFinite(params.home_adv_pts) ? params.home_adv_pts : 3.0;
  const out = new Map();
  _byDate(games, (day) => {
    for (const g of day) {
      if (!(g.ts >= fromMs && g.ts < toMs)) continue;
      const raw = _rollingPredict(state, g.home, g.away, homeAdvPts);
      if (raw.isCold) continue;
      out.set(g.key, { muM: raw.marginMu, sM: raw.marginSigma, muT: raw.totalMu, sT: raw.totalSigma, raw });
    }
    for (const g of day) _rollingPush(state, g);
  });
  return out;
}

const RATINGS_GRID = { halfLifeDays: [30, 60, 120, 240], lambda: [2, 5, 10, 25, 50] };

/** Grid search of half-life × λ on games before toMs only, by out-of-sample margin RMSE. */
function tuneRatings(games, { toMs, grid = RATINGS_GRID, minGames = 5 }) {
  const byKey = new Map(games.map((g) => [g.key, g]));
  const table = [];
  for (const halfLifeDays of grid.halfLifeDays) {
    for (const lambda of grid.lambda) {
      const { preds } = ratingsWalkForward(games, { fromMs: games[0].ts, toMs, halfLifeDays, lambda, minGames,
        trainDays: PROD_CONFIG.trainDays });
      const res = [...preds].map(([k, p]) => byKey.get(k).hs - byKey.get(k).as - p.muM);
      table.push({ halfLifeDays, lambda, n: res.length, rmse: Math.sqrt(_mean(res.map((r) => r * r))) });
    }
  }
  const best = table.reduce((a, b) => (b.rmse < a.rmse ? b : a));
  return { toIso: new Date(toMs).toISOString().slice(0, 10), best, table };
}

/** Report of one model on the shared games; spreads: [{ g, line, pMkt, yCover }] for the same games. */
function _basketModelReport(games, preds, bases, spreads) {
  const rows = games.map((g) => {
    const p = preds.get(g.key);
    return { g, ts: g.ts, base: bases.get(g.key), y: g.hs > g.as ? 1 : 0, margin: g.hs - g.as, total: g.hs + g.as,
      muM: p.muM, sM: p.sM, muT: p.muT, sT: p.sT, pHome: 1 - _normalCdf(-p.muM / p.sM) };
  });
  const bySeason = {};
  for (const r of rows) (bySeason[r.g.season] = bySeason[r.g.season] || []).push(r);
  for (const k of Object.keys(bySeason)) bySeason[k] = scoreBasket(bySeason[k]);
  const m = spreads.map((s) => {
    const p = preds.get(s.g.key);
    return { ...s, muM: p.muM, margin: s.g.hs - s.g.as, pMod: 1 - _normalCdf((-s.line - p.muM) / p.sM) };
  });
  return {
    summary: scoreBasket(rows), calibration: calibrationBins(rows), bySeason,
    market: {
      n: m.length,
      llModel: _mean(m.map((r) => _ll(r.pMod, r.yCover))), llMkt: _mean(m.map((r) => _ll(r.pMkt, r.yCover))),
      brModel: _mean(m.map((r) => (r.pMod - r.yCover) ** 2)), brMkt: _mean(m.map((r) => (r.pMkt - r.yCover) ** 2)),
      // Pinnacle's line is its median margin: −line vs the model μ, and both vs what happened.
      meanAbsGapPts: _mean(m.map((r) => Math.abs(r.muM + r.line))),
      maeModel: _mean(m.map((r) => Math.abs(r.muM - r.margin))),
      maeMkt: _mean(m.map((r) => Math.abs(-r.line - r.margin))),
      blend: blendReport(m.map((r) => ({ ts: r.g.ts, y: r.yCover ? 0 : 1, pMod: [r.pMod, 1 - r.pMod],
        pMkt: [r.pMkt, 1 - r.pMkt] }))),
      rows: m.map((r) => ({ date: r.g.game_date, home: r.g.home, away: r.g.away, muM: r.muM,
        line: r.line, pMod: r.pMod, pMkt: r.pMkt, margin: r.margin })),
    },
  };
}

/** Per-game P(home win) log-loss of a minus b on the same games: mean, standard error, share of games b wins. */
function _pairedLogLoss(games, a, b) {
  const p = (m, g) => 1 - _normalCdf(-m.get(g.key).muM / m.get(g.key).sM);
  const d = games.map((g) => { const y = g.hs > g.as ? 1 : 0; return _ll(p(a, g), y) - _ll(p(b, g), y); });
  const m = _mean(d);
  const se = Math.sqrt(_mean(d.map((x) => (x - m) ** 2)) / d.length);
  return { n: d.length, llDiff: m, se, bBetterShare: d.filter((x) => x > 0).length / d.length };
}

/**
 * Walk-forward replay of basket market models on the same games: 'current' (production, lib/basket-trained),
 * 'ratings' (candidate, lib/basket-ratings) or 'both' (scored only on games both price). The candidate's
 * half-life and λ come from opts.ratings or are tuned on games before tuneToIso, which must not overlap the
 * window. Pinnacle comparison only on games with a pre-start main spread (change log since 2026-12-13); the
 * model side is the raw Normal price, before the scanner's market anchor.
 */
function replayBasket(db, { fromIso, toIso, params, model = 'both', ratings = {}, tuneToIso }) {
  const fromMs = Date.parse(fromIso), toMs = Date.parse(toIso);
  const games = loadBasketGames(db);
  const want = model === 'both' ? ['current', 'ratings'] : [model];
  const preds = {};
  const out = { sport: 'basket', window: { fromIso, toIso }, models: {} };
  if (want.includes('current')) {
    preds.current = _currentPredictions(games, params, fromMs, toMs);
    out.models.current = { params: { rolling: params.rolling_window || 10,
      homeAdvPts: Number.isFinite(params.home_adv_pts) ? params.home_adv_pts : 3.0 } };
  }
  if (want.includes('ratings')) {
    let hp = ratings.halfLifeDays && ratings.lambda
      ? { halfLifeDays: ratings.halfLifeDays, lambda: ratings.lambda } : null;
    let tuning = null;
    if (!hp) {
      const tuneToMs = Date.parse(tuneToIso);
      if (!(tuneToMs <= fromMs)) throw new Error('tuning window must end before the evaluation window starts');
      tuning = tuneRatings(games, { toMs: tuneToMs, minGames: ratings.minGames });
      hp = { halfLifeDays: tuning.best.halfLifeDays, lambda: tuning.best.lambda };
    }
    const rw = ratingsWalkForward(games, { fromMs: games[0].ts, toMs, ...hp, minGames: ratings.minGames,
      trainDays: PROD_CONFIG.trainDays });
    preds.ratings = new Map([...rw.preds].filter(([k]) => _ms(k.slice(0, 10)) >= fromMs));
    out.models.ratings = { params: { ...hp, lastFit: rw.lastFit }, tuning };
  }
  const inWindow = games.filter((g) => g.ts >= fromMs && g.ts < toMs);
  const shared = inWindow.filter((g) => want.every((m) => preds[m].has(g.key)));
  const findPin = _pinnacleNbaFinder(db);
  const spreadQ = db.prepare(`SELECT side, line, odd, captured_at FROM pinnacle_odds
      WHERE matchup_id = ? AND period = 0 AND type = 'spread' AND captured_at <= ?`);
  const spreads = [];
  const mkt = { noMatchup: 0, noSpread: 0, pushes: 0 };
  for (const g of shared) {
    if (g.ts < PIN_LOG_START_MS) continue;
    const ev = findPin(g);
    if (!ev) { mkt.noMatchup++; continue; }
    const spread = mainSpreadFromLog(spreadQ.all(ev.matchup_id, ev.start_at));
    if (!spread) { mkt.noSpread++; continue; }
    const cover = g.hs - g.as + spread.line;
    if (Math.abs(cover) < 1e-9) { mkt.pushes++; continue; }
    spreads.push({ g, line: spread.line, pMkt: spread.pHome, yCover: cover > 0 ? 1 : 0 });
  }
  const bases = _homeBaseRates(games);
  for (const m of want) Object.assign(out.models[m], _basketModelReport(shared, preds[m], bases, spreads));
  if (preds.current && preds.ratings) out.paired = _pairedLogLoss(shared, preds.current, preds.ratings);
  out.coverage = { inWindow: inWindow.length, compared: shared.length,
    predicted: Object.fromEntries(want.map((m) => [m, preds[m].size])), market: mkt };
  if (preds.current) {
    const byKey = new Map(inWindow.map((g) => [g.key, g]));
    out.predictions = [...preds.current].map(([k, p]) => ({ date: byKey.get(k).game_date, home: byKey.get(k).home,
      away: byKey.get(k).away, pred: p.raw }));
  }
  return out;
}

const WINNER_REFIT_MS = 28 * DAY_MS;
const WINNER_LOGIT_WEIGHT = 0.65; // BASKET_TRAINED_WEIGHT default (bot.js, basket ML)

/** Elo as lib/basket-elo keeps it (K 20, 25% pull to the mean between seasons), at a given home edge. */
function _eloReplay(homeAdv) {
  const ratings = new Map();
  const get = (t) => ratings.get(t) ?? basketElo.INITIAL;
  const pHome = (h, a) => eloExpected(get(h) + homeAdv, get(a));
  return {
    pHome,
    push(g) {
      const h = g.home_team_norm, a = g.away_team_norm;
      const delta = basketElo.K_REG * ((g.home_score > g.away_score ? 1 : 0) - pHome(h, a));
      ratings.set(h, get(h) + delta);
      ratings.set(a, get(a) - delta);
    },
    newSeason() {
      for (const [t, r] of ratings) {
        ratings.set(t, basketElo.INITIAL + (r - basketElo.INITIAL) * (1 - basketElo.SEASON_DECAY));
      }
    },
  };
}

/** De-vigged Pinnacle P(home win) at the start, from the last logged moneyline; null without both sides. */
function _pinnacleHomeWin(db) {
  const find = _pinnacleNbaFinder(db);
  const q = db.prepare(`SELECT side, odd FROM pinnacle_odds WHERE matchup_id = ? AND period = 0
      AND type = 'moneyline' AND captured_at <= ? ORDER BY captured_at ASC`);
  return (g) => {
    const ev = g.ts >= PIN_LOG_START_MS ? find(g) : null;
    if (!ev) return null;
    const last = Object.fromEntries(q.all(ev.matchup_id, ev.start_at).map((r) => [r.side, r.odd]));
    if (!(last.home > 1 && last.away > 1)) return null;
    return devigEnsemble([last.home, last.away])?.probs?.[0] ?? null;
  };
}

/**
 * Walk-forward replay of the basket WINNER model (lib/basket-trained logistic + lib/basket-elo), which
 * replayBasket does not cover. The logistic is refit every 28 days on earlier games only: the served params file
 * was trained on games of this window. 'production' = the live mix; eloHomeAdv adds a 'candidate' with the Elo
 * rebuilt at that home edge. Scored on NBA games warm for both teams that the ratings model also prices.
 */
function replayBasketWinner(db, { fromIso, toIso, params, eloHomeAdv, minFit = 200 }) {
  const fromMs = Date.parse(fromIso), toMs = Date.parse(toIso);
  const nba = loadBasketGames(db);
  const byKey = new Map(nba.map((g) => [g.key, g]));
  const { preds: ratings } = ratingsWalkForward(nba, { fromMs: nba[0].ts, toMs, ...PROD_CONFIG });
  // Production reads every scored row of the table, preseason included.
  const rows = db.prepare(`SELECT * FROM basket_match_history WHERE home_score IS NOT NULL
      AND away_score IS NOT NULL ORDER BY game_date ASC`).all().filter((g) => g.home_team_norm && g.away_team_norm);
  const state = createFeatureState(params);
  const elo = _eloReplay(basketElo.HOME_ADV);
  const candElo = eloHomeAdv == null ? null : _eloReplay(eloHomeAdv);
  const elos = candElo ? [elo, candElo] : [elo];
  const pinHome = _pinnacleHomeWin(db);
  const samples = [], predictions = [];
  let weights = null, fitAt = -Infinity, season = null;
  _byDate(rows, (day) => {
    const ts = Date.parse(day[0].game_date);
    if (ts >= toMs) return;
    if (season != null && day[0].season !== season) elos.forEach((e) => e.newSeason());
    season = day[0].season;
    if (ts >= fromMs && samples.length >= minFit && ts - fitAt >= WINNER_REFIT_MS) {
      weights = fitLogistic(samples, { lr: 1, epochs: 300, l2: 0.001 });
      fitAt = ts;
    }
    const today = day.map((g) => ({ g, h: g.home_team_norm, a: g.away_team_norm,
      fe: state.features(g.home_team_norm, g.away_team_norm, g.game_date, g.season) }));
    for (const { g, h, a, fe } of ts >= fromMs && weights ? today : []) {
      const key = `${g.game_date}|${h}|${a}`;
      const rat = ratings.get(key);
      if (fe.isCold || !rat) continue;
      const z = weights[0] + fe.features.reduce((s, x, k) => s + x * weights[k + 1], 0);
      const logistic = 1 / (1 + Math.exp(-z));
      const mix = (e) => WINNER_LOGIT_WEIGHT * logistic + (1 - WINNER_LOGIT_WEIGHT) * e.pHome(h, a);
      predictions.push({ date: g.game_date, home: h, away: a, season: g.season, y: g.home_score > g.away_score ? 1 : 0,
        production: mix(elo), ...(candElo && { candidate: mix(candElo) }), logistic, elo: elo.pHome(h, a),
        ratings: 1 - _normalCdf(-rat.muM / rat.sM), pinnacle: pinHome(byKey.get(key)) });
    }
    for (const { g, fe } of today) {
      samples.push({ x: fe.features, y: g.home_score > g.away_score ? 1 : 0 });
      state.push(g);
      elos.forEach((e) => e.push(g));
    }
  });
  const names = ['production', ...(candElo ? ['candidate'] : []), 'logistic', 'elo', 'ratings'];
  const priced = predictions.filter((p) => p.pinnacle != null);
  const score = (ps, k) => ({ n: ps.length, ll: _mean(ps.map((p) => _ll(p[k], p.y))), meanP: _mean(ps.map((p) => p[k])),
    homeWon: _mean(ps.map((p) => p.y)) });
  const models = {};
  for (const k of names) {
    const d = predictions.map((p) => _ll(p.production, p.y) - _ll(p[k], p.y));
    const gain = _mean(d);
    models[k] = {
      ...score(predictions, k), ece: _computeEce(predictions.map((p) => ({ p: p[k], y: p.y }))),
      gain, gainSe: d.length ? Math.sqrt(_mean(d.map((x) => (x - gain) ** 2)) / d.length) : null,
      bySeason: Object.fromEntries([...new Set(predictions.map((p) => p.season))]
        .map((s) => [s, score(predictions.filter((p) => p.season === s), k)])),
      market: { ...score(priced, k), llMkt: _mean(priced.map((p) => _ll(p.pinnacle, p.y))),
        blend: blendReport(priced.map((p) => ({ ts: Date.parse(p.date), y: p.y ? 0 : 1, pMod: [p[k], 1 - p[k]],
          pMkt: [p.pinnacle, 1 - p.pinnacle] }))) },
    };
  }
  return { eloHomeAdv: { production: basketElo.HOME_ADV, candidate: eloHomeAdv ?? null }, models, predictions };
}

module.exports = { replayBasketWinner, walkForward, scoreThreeWay, summarizeScores, replayFootball, replayEsportsElo,
  replayBasket, tuneRatings, scoreBasket, calibrationBins, mainSpreadFromLog };
