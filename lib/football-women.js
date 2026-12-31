'use strict';

/**
 * football-women.js — women's football 1X2, shadow only, priced at auge (the book the user bets on).
 *
 * Results come from ESPN (match_results game='football_women'); prices from betby_odds. Tips go only to
 * market_tips_shadow under sport 'football_women': nothing here reaches /record-tip or the auto-bet, whatever
 * FOOTBALL_SHADOW says, and lib/mt-auto-promote does not list the sport.
 *
 * Model: Poisson with one attack and one defence per team, league level and home edge, time decay and a prior toward
 * the league average. Walk-forward Apr–Dec 2026 (n=818): 1X2 log-loss 0.901 vs 1.059 for league base rates. Against
 * Pinnacle it loses (0.875 vs 0.800, n=52), and 26 replayed tips at auge's own prices made −10.4u: the tips measure
 * the model, they are not an edge. Goals totals are left out: no version beat the league average.
 */

const { nameMatches } = require('./name-match');
const { log, norm } = require('./utils');

const SPORT = 'football_women';
const MODEL_VERSION = 'fbw_poisson_v1';
const HALF_LIFE_DAYS = 300;
const PRIOR_GOALS = 3;      // pseudo-goals of league-average attack/defence per team
const PRIOR_LEAGUE = { home: 1.6, away: 1.3, games: 8 };
const ITERATIONS = 25;
const MIN_GAMES = 5;
const RHO = -0.06;          // Dixon-Coles low-score correction
const MAX_GOALS = 10;
const DAY_MS = 86400e3;

const MIN_EV_PCT = 5;
const MAX_EV_PCT = 30;      // above it the gap is a model error, not a price
const MIN_ODD = 1.4;
const MAX_ODD = 5;
const MAX_LEAD_MS = 24 * 3600e3;
const MAX_FEED_AGE_MS = 15 * 60e3;

// Betby "category / tournament" → ESPN league. Cups with lower-division teams are out (few games per team).
const LEAGUES = {
  'Inglaterra / Super League, Women': 'eng.w.1',
  'Inglaterra / FA League Cup, Women': 'eng.w.league_cup',
  'Espanha / Primeira Divisão Feminina': 'esp.w.1',
  'França / Division 1, Women': 'fra.w.1',
  'Países Baixos / Eredivisie, Feminino': 'ned.w.1',
  'Austrália / Liga-W': 'aus.w.1',
  'México / Liga MX, Feminino': 'mex.w.1',
  'Internacional / Women UEFA Champions League': 'uefa.wchampions',
};

// Betby translates some clubs to Portuguese; the rest go through nameMatches.
const ALIASES = {
  'sd eidar': 'Eibar', 'atletico de bilbao': 'Athletic Club', 'rc deportivo la coruna': 'Deportivo',
  lyon: 'OL Lyonnes', '1 futebol clube bayern de munique': 'Bayern Munich', 'hb koege': 'HB Køge',
  'lionesses da cidade de londres': 'London City Lionesses', 'olympique marselha': 'Marseille',
  'rc estrasburgo': 'Strasbourg', 'sc herrenveen': 'Heerenveen',
  'brighton and hove albion': 'Brighton & Hove Albion', 'sevilha fc': 'Sevilla', 'oud-heverlee leuven': 'OH Leuven',
  'paris st. germain': 'Paris Saint-Germain', 'fc inter de milao': 'Internazionale', 'fc ajax': 'Ajax Amsterdam',
};
const _aliasKey = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const _clean = (name) => String(name || '').replace(/\b(Feminino|Feminina|Senhoras|WFC|Women|W)\b/g, '').trim();

/** ESPN name of an auge team among the teams of its league, or null when none or more than one fits. */
function resolveTeam(teams, augeName) {
  const name = _clean(augeName);
  const alias = ALIASES[_aliasKey(name)];
  if (alias) return teams.find((t) => norm(t) === norm(alias)) || null;
  const hits = teams.filter((t) => nameMatches(name, t).match);
  return hits.length === 1 ? hits[0] : null;
}

function loadGames(db, beforeMs) {
  // OLAP (idx_match_results_game_resolved), once a day.
  return db.prepare(`SELECT team1, team2, final_score, league, resolved_at FROM match_results
      WHERE game = ? ORDER BY resolved_at ASC`).all(SPORT).map((r) => {
    const [hg, ag] = String(r.final_score || '').split('-').map(Number);
    const ts = Date.parse(`${r.resolved_at.replace(' ', 'T')}Z`);
    // ESPN pads some names ('Sydney FC ').
    return { home: r.team1.trim(), away: r.team2.trim(), hg, ag, league: r.league, ts };
  }).filter((g) => Number.isInteger(g.hg) && Number.isInteger(g.ag) && g.ts < beforeMs);
}

function fitModel(games, asOfMs) {
  const teams = {}, leagues = {}, leagueTeams = {};
  const weighted = games.map((g) => ({ ...g, w: 0.5 ** ((asOfMs - g.ts) / DAY_MS / HALF_LIFE_DAYS) }));
  for (const g of weighted) {
    for (const t of [g.home, g.away]) {
      teams[t] = teams[t] || { attack: 1, defence: 1, games: 0 };
      teams[t].games++;
      (leagueTeams[g.league] = leagueTeams[g.league] || new Set()).add(t);
    }
    leagues[g.league] = leagues[g.league] || { home: PRIOR_LEAGUE.home, away: PRIOR_LEAGUE.away };
  }
  const refit = (key, other) => {
    const acc = Object.fromEntries(Object.keys(teams).map((t) => [t, [PRIOR_GOALS, PRIOR_GOALS]]));
    for (const g of weighted) {
      const l = leagues[g.league];
      // Attack counts the goals a side scored; defence, the goals it conceded.
      const [homeGoals, awayGoals] = key === 'attack' ? [g.hg, g.ag] : [g.ag, g.hg];
      const [homeLevel, awayLevel] = key === 'attack' ? [l.home, l.away] : [l.away, l.home];
      acc[g.home][0] += g.w * homeGoals; acc[g.home][1] += g.w * homeLevel * teams[g.away][other];
      acc[g.away][0] += g.w * awayGoals; acc[g.away][1] += g.w * awayLevel * teams[g.home][other];
    }
    for (const t of Object.keys(teams)) teams[t][key] = acc[t][0] / acc[t][1];
  };
  for (let i = 0; i < ITERATIONS; i++) {
    refit('attack', 'defence');
    refit('defence', 'attack');
    const n = PRIOR_LEAGUE.games;
    const prior = [n * PRIOR_LEAGUE.home, n, n * PRIOR_LEAGUE.away, n];
    const acc = Object.fromEntries(Object.keys(leagues).map((l) => [l, [...prior]]));
    for (const g of weighted) {
      const a = acc[g.league], h = teams[g.home], w = teams[g.away];
      a[0] += g.w * g.hg; a[1] += g.w * h.attack * w.defence;
      a[2] += g.w * g.ag; a[3] += g.w * w.attack * h.defence;
    }
    for (const l of Object.keys(leagues)) leagues[l] = { home: acc[l][0] / acc[l][1], away: acc[l][2] / acc[l][3] };
  }
  return { teams, leagues, leagueTeams: Object.fromEntries(Object.entries(leagueTeams).map(([l, s]) => [l, [...s]])) };
}

/** 1X2 probabilities { home, draw, away }, or null when a team has too few games. */
function predict(model, home, away, league) {
  const h = model.teams[home], a = model.teams[away], l = model.leagues[league];
  if (!h || !a || !l || h.games < MIN_GAMES || a.games < MIN_GAMES) return null;
  const lamH = l.home * h.attack * a.defence, lamA = l.away * a.attack * h.defence;
  const pmf = (lam) => {
    const out = [Math.exp(-lam)];
    for (let k = 1; k <= MAX_GOALS; k++) out.push(out[k - 1] * lam / k);
    return out;
  };
  const ph = pmf(lamH), pa = pmf(lamA);
  const tau = (i, j) => (i + j === 0 ? 1 - lamH * lamA * RHO : i === 1 && j === 1 ? 1 - RHO
    : i === 0 && j === 1 ? 1 + lamH * RHO : i === 1 && j === 0 ? 1 + lamA * RHO : 1);
  const p = { home: 0, draw: 0, away: 0 };
  let total = 0;
  for (let i = 0; i <= MAX_GOALS; i++) {
    for (let j = 0; j <= MAX_GOALS; j++) {
      const v = ph[i] * pa[j] * tau(i, j);
      p[i > j ? 'home' : i === j ? 'draw' : 'away'] += v;
      total += v;
    }
  }
  return { home: p.home / total, draw: p.draw / total, away: p.away / total };
}

const OUTCOME = { 1: 'home', 2: 'draw', 3: 'away' };

/** Auge 1X2 as of asOfIso: { home, draw, away }, or null unless the three are on offer. */
function augeOdds(db, brand, eventId, asOfIso) {
  // OLTP: one event.
  const rows = db.prepare(`SELECT outcome_id, odd FROM betby_odds WHERE rowid IN (SELECT MAX(rowid) FROM betby_odds
      WHERE brand = ? AND event_id = ? AND market_id = '1' AND captured_at <= ? GROUP BY outcome_id)`)
    .all(brand, eventId, asOfIso);
  const odds = Object.fromEntries(rows.map((r) => [OUTCOME[r.outcome_id], r.odd]));
  return ['home', 'draw', 'away'].every((s) => odds[s] > 1) ? odds : null;
}

/** The best 1X2 pick at auge's prices inside the gates, or null. */
function pickTip(probs, odds, { home, away }) {
  const name = { home: `${home} vence`, draw: 'Empate', away: `${away} vence` };
  const inv = 1 / odds.home + 1 / odds.draw + 1 / odds.away;
  return ['home', 'draw', 'away'].map((side) => ({
    market: side === 'draw' ? 'draw' : 'ML', side, line: null, odd: odds[side],
    pModel: +probs[side].toFixed(4), pImplied: +(1 / odds[side] / inv).toFixed(4),
    ev: +((probs[side] * odds[side] - 1) * 100).toFixed(2), label: `${name[side]} (1X2, odd da auge)`,
  })).filter((t) => t.ev >= MIN_EV_PCT && t.ev <= MAX_EV_PCT && t.odd >= MIN_ODD && t.odd <= MAX_ODD)
    .sort((a, b) => b.ev - a.ev)[0] || null;
}

/** Tip for one auge event at a moment, with the match in ESPN names; null when nothing qualifies. */
function tipForEvent(db, model, ev, asOfIso) {
  const league = LEAGUES[`${ev.category} / ${ev.tournament}`];
  const teams = model.leagueTeams[league];
  if (!teams) return null;
  const home = resolveTeam(teams, ev.home), away = resolveTeam(teams, ev.away);
  const probs = home && away && home !== away ? predict(model, home, away, league) : null;
  const odds = probs && augeOdds(db, ev.brand, ev.event_id, asOfIso);
  const tip = odds && pickTip(probs, odds, { home, away });
  return tip && { tip, match: { id: `betby_${ev.event_id}`, team1: home, team2: away, time: ev.scheduled_at,
    league: `${ev.category} - ${ev.tournament}` } };
}

/** Auge's present price for a stored tip row (lib/clv-capture), or null when the 1X2 is off the board. */
function currentOdd(db, row, asOfIso = new Date().toISOString()) {
  const eventId = String(row.match_id_ref || '').replace(/^betby_/, '');
  return augeOdds(db, 'auge', eventId, asOfIso)?.[row.side] || null;
}

let _model = null; // { day, model }: refit once a day, ESPN adds results in between

/** Records the shadow tips of the auge events that start within a day. Called after each stored auge snapshot. */
function emitShadowTips(db, nowMs = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString();
  const events = db.prepare(`SELECT * FROM betby_events WHERE sport = 'Futebol' AND type = 'match'
      AND scheduled_at > ? AND scheduled_at <= ? AND last_seen_at >= ?`)
    .all(iso(nowMs), iso(nowMs + MAX_LEAD_MS), iso(nowMs - MAX_FEED_AGE_MS))
    .filter((e) => LEAGUES[`${e.category} / ${e.tournament}`]);
  if (!events.length) return 0;
  const day = iso(nowMs).slice(0, 10);
  if (_model?.day !== day) _model = { day, model: fitModel(loadGames(db, nowMs), nowMs) };
  const known = db.prepare('SELECT 1 FROM market_tips_shadow WHERE sport = ? AND match_id_ref = ? LIMIT 1');
  const { logShadowTip } = require('./market-tips-shadow');
  let logged = 0;
  for (const ev of events) {
    if (known.get(SPORT, `betby_${ev.event_id}`)) continue;
    const found = tipForEvent(db, _model.model, ev, iso(nowMs));
    if (found && logShadowTip(db, { sport: SPORT, match: found.match, bestOf: null, tip: found.tip, isLive: false,
      modelVersion: MODEL_VERSION, meta: { book: ev.brand } })) logged++;
  }
  if (logged) log('INFO', 'FB-WOMEN', `${logged} shadow tip(s) at auge prices`);
  return logged;
}

/**
 * Voids the open tips of games ESPN lists as postponed or canceled (lib/espn-soccer onCalledOff). The kickoff has to
 * match too: the same pair meets again within the season. No void_reason: the dashboard reads it as "no score source".
 */
function voidCalledOff(db, games) {
  const upd = db.prepare(`UPDATE market_tips_shadow SET result = 'void', profit_units = 0, settled_at = datetime('now'),
      meta_json = json_set(COALESCE(meta_json, '{}'), '$.called_off', 1)
    WHERE sport = ? AND result IS NULL AND team1 = ? AND team2 = ?
      AND ABS(julianday(match_start_at) - julianday(?)) < 0.25`);
  const voided = games.reduce((n, g) => n + upd.run(SPORT, g.home.trim(), g.away.trim(), g.startIso).changes, 0);
  if (voided) log('INFO', 'FB-WOMEN', `${voided} tip(s) void: game postponed or canceled`);
  return voided;
}

module.exports = { emitShadowTips, voidCalledOff, currentOdd, tipForEvent, fitModel, loadGames, predict, pickTip,
  resolveTeam, LEAGUES, SPORT };
