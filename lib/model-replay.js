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
 */

const { buildFootballParams } = require('./football-poisson-train');
const { predictFootball } = require('./football-poisson-trained');
const { devigEnsemble } = require('./devig');
const { evaluate } = require('./perf-eval');
const { rateResultsElo, eloExpected } = require('./elo-rating');
const { _computeEce } = require('./brier-holdout-eval');
const fairCloseLib = require('./fair-close');
const { blendReport, fitWithInterval } = require('./market-blend');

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

module.exports = { walkForward, scoreThreeWay, summarizeScores, replayFootball, replayEsportsElo };
