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
 * Basket: the NBA margin/total market model (lib/basket-trained), priced per game from earlier dates only;
 * see replayBasket.
 */

const { buildFootballParams } = require('./football-poisson-train');
const { predictFootball } = require('./football-poisson-trained');
const { devigEnsemble } = require('./devig');
const { evaluate } = require('./perf-eval');
const { rateResultsElo, eloExpected } = require('./elo-rating');
const { _computeEce } = require('./brier-holdout-eval');
const fairCloseLib = require('./fair-close');
const { blendReport, fitWithInterval } = require('./market-blend');
const { createMarketsState, pushMarketsGame, marketsFromState } = require('./basket-trained');
const { _normalCdf } = require('./basket-mt-scanner');
const { sportNameMatch } = require('./settle-pick');

const DAY_MS = 86400e3;
const MIN_EV_PCT = 5;     // value-bet threshold of the simulated flat staking
const MAX_EV_PCT = 50;    // MT_EV_CAP_PCT: above it the bot treats the edge as a model error
const SIDES = ['home', 'draw', 'away'];
const BLEND_MIN_LEAGUE = 150; // per-league model weight only with enough matches for a usable interval

const _ms = (s) => Date.parse(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z'));

/**
 * Generic walk-forward: folds of foldDays over [fromMs, toMs). train(history) gets only matches with
 * ts < fold start and inside the training window; predict(model, match) runs per test match.
 */
function walkForward(matches, { fromMs, toMs, foldDays = 7, trainDays, train, predict }) {
  const out = [];
  for (let start = fromMs; start < toMs; start += foldDays * DAY_MS) {
    const end = Math.min(toMs, start + foldDays * DAY_MS);
    const test = matches.filter((m) => m.ts >= start && m.ts < end);
    if (!test.length) continue;
    const history = matches.filter((m) => m.ts < start && (!trainDays || m.ts >= start - trainDays * DAY_MS));
    const model = train(history);
    for (const m of test) {
      const pred = predict(model, m);
      if (pred) out.push({ match: m, pred, foldStart: start });
    }
  }
  return out;
}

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
const ESPORTS_ELO = { cs: { lib: './cs-ml', minGames: 5 }, valorant: { lib: './valorant-ml', minGames: 3 } };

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
 * @param {string} sport — cs | valorant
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
    if (ts >= fromMs && ts < toMs) {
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
 * Basket per-game scores. rows: { pHome, y (1 = home won), base, muM, margin, muT, total }.
 * Margin/total stats are on predicted − actual: bias > 0 = the model over-predicts; rmse is the σ a Normal(μ, σ)
 * would need to be calibrated (sd is that minus the bias).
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
    margin: _stats(rows.map((r) => r.muM - r.margin)),
    total: _stats(rows.map((r) => r.muT - r.total)),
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

/**
 * Walk-forward replay of the basket market model (lib/basket-trained predictTrainedBasketMarkets: rolling
 * points for/against, fixed home edge and σ). The model is online and has no fitted parameters, so there are no
 * folds: each game is priced from the games strictly before its date (the production `game_date < ?` cut), and
 * games of the same date are added to the state only after all of them are priced. Cold games (a team with < 5
 * games) are skipped as in production. Pinnacle comparison only on games with a pre-start main spread
 * (change log since 2026-12-13); the model side is the raw Normal price, before the scanner's market anchor.
 */
function replayBasket(db, { fromIso, toIso, params }) {
  const fromMs = Date.parse(fromIso), toMs = Date.parse(toIso);
  const games = db.prepare(`SELECT game_date, season, home_team, away_team, home_team_norm, away_team_norm,
        home_score, away_score FROM basket_match_history
      WHERE home_score IS NOT NULL AND away_score IS NOT NULL ORDER BY game_date ASC`).all();
  const findPin = _pinnacleNbaFinder(db);
  const spreadQ = db.prepare(`SELECT side, line, odd, captured_at FROM pinnacle_odds
      WHERE matchup_id = ? AND period = 0 AND type = 'spread' AND captured_at <= ?`);
  const state = createMarketsState(params);
  const rows = [];
  const mkt = { rows: [], noMatchup: 0, noSpread: 0, pushes: 0 };
  let inWindow = 0, seen = 0, homeWins = 0;
  for (let i = 0; i < games.length;) {
    let j = i;
    while (j < games.length && games[j].game_date === games[i].game_date) j++;
    const ts = _ms(games[i].game_date);
    const base = seen ? homeWins / seen : 0.5;
    for (const g of games.slice(i, j)) {
      if (!(ts >= fromMs && ts < toMs)) continue;
      inWindow++;
      const pred = marketsFromState(state, g.home_team_norm, g.away_team_norm, params);
      if (pred.isCold) continue;
      const margin = g.home_score - g.away_score;
      const row = { g, pred, ts, base, y: margin > 0 ? 1 : 0, margin, total: g.home_score + g.away_score,
        muM: pred.marginMu, muT: pred.totalMu, pHome: 1 - _normalCdf(-pred.marginMu / pred.marginSigma) };
      rows.push(row);
      if (ts < PIN_LOG_START_MS) continue;
      const ev = findPin(g);
      if (!ev) { mkt.noMatchup++; continue; }
      const spread = mainSpreadFromLog(spreadQ.all(ev.matchup_id, ev.start_at));
      if (!spread) { mkt.noSpread++; continue; }
      if (Math.abs(margin + spread.line) < 1e-9) { mkt.pushes++; continue; }
      const pMod = 1 - _normalCdf((-spread.line - pred.marginMu) / pred.marginSigma);
      mkt.rows.push({ ...row, line: spread.line, pMod, pMkt: spread.pHome, yCover: margin + spread.line > 0 ? 1 : 0 });
    }
    for (const g of games.slice(i, j)) {
      pushMarketsGame(state, g);
      seen++;
      if (g.home_score > g.away_score) homeWins++;
    }
    i = j;
  }
  const bySeason = {};
  for (const r of rows) (bySeason[r.g.season] = bySeason[r.g.season] || []).push(r);
  for (const k of Object.keys(bySeason)) bySeason[k] = scoreBasket(bySeason[k]);
  const m = mkt.rows;
  return {
    sport: 'basket',
    params: { rolling: state.rolling, homeAdvPts: Number.isFinite(params.home_adv_pts) ? params.home_adv_pts : 3.0,
      sigmaMargin: rows[0]?.pred.marginSigma ?? null, sigmaTotal: rows[0]?.pred.totalSigma ?? null },
    coverage: { inWindow, predicted: rows.length },
    summary: scoreBasket(rows), calibration: calibrationBins(rows), bySeason,
    market: {
      n: m.length, noMatchup: mkt.noMatchup, noSpread: mkt.noSpread, pushes: mkt.pushes,
      llModel: _mean(m.map((r) => _ll(r.pMod, r.yCover))), llMkt: _mean(m.map((r) => _ll(r.pMkt, r.yCover))),
      brModel: _mean(m.map((r) => (r.pMod - r.yCover) ** 2)), brMkt: _mean(m.map((r) => (r.pMkt - r.yCover) ** 2)),
      // Pinnacle's line is its median margin: −line vs the model μ, and both vs what happened.
      meanAbsGapPts: _mean(m.map((r) => Math.abs(r.muM + r.line))),
      maeModel: _mean(m.map((r) => Math.abs(r.muM - r.margin))),
      maeMkt: _mean(m.map((r) => Math.abs(-r.line - r.margin))),
      blend: blendReport(m.map((r) => ({ ts: r.ts, y: r.yCover ? 0 : 1, pMod: [r.pMod, 1 - r.pMod],
        pMkt: [r.pMkt, 1 - r.pMkt] }))),
      rows: m.map((r) => ({ date: r.g.game_date, home: r.g.home_team_norm, away: r.g.away_team_norm, muM: r.muM,
        line: r.line, pMod: r.pMod, pMkt: r.pMkt, margin: r.margin })),
    },
    predictions: rows.map((r) => ({ date: r.g.game_date, home: r.g.home_team_norm, away: r.g.away_team_norm,
      pred: r.pred })),
  };
}

module.exports = { walkForward, scoreThreeWay, summarizeScores, replayFootball, replayEsportsElo,
  replayBasket, scoreBasket, calibrationBins, mainSpreadFromLog };
