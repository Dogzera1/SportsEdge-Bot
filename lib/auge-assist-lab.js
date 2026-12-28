'use strict';

/**
 * auge-assist-lab.js — what the /edge labs know about one game, cut down to what can change a bet: the best chance
 * available and at most four facts, most important first. The full labs stay on /edge.
 *
 * The chance is Pinnacle's without the margin whenever it lists the game: no lab model has beaten it (npm run replay,
 * market-blend). A model only stands in for it when there is no price.
 * Display-only: nothing here changes a verdict, an EV or a stake.
 */

const { cachedHttpGet, safeParse } = require('./utils');
const { nameMatches } = require('./name-match');
const { resolveMatchup, pinnacleLegs, closingOdds } = require('./fair-close');
const { devigEnsemble } = require('./devig');
const { closingStrength, WOMEN } = require('./football-live-fair');

const MAX_POINTS = 4;
const MAP_DATA_MAX_AGE_DAYS = 21;
const MIN_MAPS_PLAYED = 5;
const MIN_MAP_GAP = 0.25;
const MODEL_DISAGREES = 0.08;
const MIN_FORM_GAMES = 3;
const MIN_H2H_GAMES = 2;
const ROTATION_MINUTES = 20; // absences of players below this do not move an NBA line
const ESPN_NBA = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries';
const ESPN_NBA_STATS = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete?limit=600';

const _pct = (p) => `${Math.round(p * 100)}%`;
const _dec = (n, d = 1) => n.toFixed(d).replace('.', ',');
const _day = (days) => new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);

async function _json(url, ttlMs) {
  const r = await cachedHttpGet(url, { provider: 'auge-assist-lab', ttlMs, headers: { Accept: 'application/json' } });
  return r?.status === 200 ? safeParse(r.body, null) : null;
}

/** Pinnacle's chance now, or at the start when the game is on. */
function _pinnacleChance(db, g) {
  if (!g.startAt) return null;
  const football = g.sport === 'football';
  const women = football && WOMEN.test(g.league);
  const mu = resolveMatchup(db, { sport: women ? 'football_women' : g.sport, team1: g.team1, team2: g.team2, startAt: g.startAt });
  const event = mu && db.prepare('SELECT league, start_at FROM pinnacle_events WHERE matchup_id = ?').get(mu.matchupId);
  if (!event || (football && WOMEN.test(event.league || '') !== women)) return null;
  const { type, legs } = pinnacleLegs({ kind: 'moneyline', side: 'team1', threeWay: football, swapped: false });
  const now = new Date().toISOString();
  const started = event.start_at <= now;
  const odds = closingOdds(db, mu.matchupId, 0, type, legs, started ? event.start_at : now)?.odds;
  const p = odds && devigEnsemble(odds)?.probs;
  if (!p) return null;
  const [first, last] = mu.swapped ? [p[p.length - 1], p[0]] : [p[0], p[p.length - 1]];
  return { source: started ? 'Pinnacle antes do jogo' : 'Pinnacle, sem a margem', team1: first, draw: football ? p[1] : null,
    team2: last };
}

const _model = (p, few) => ({ source: few ? 'Modelo do lab, com poucos jogos' : 'Modelo do lab', team1: p, draw: null, team2: 1 - p });

function _eloModel(db, g) {
  if (g.sport === 'valorant') {
    const e = require('./valorant-ml').getValorantElo(db, g.team1, g.team2);
    return e.eloWeight > 0 ? _model(e.modelP1, e.eloWeight < 0.5) : null;
  }
  const lib = { cs: './cs-match-predict', dota2: './dota-match-predict', lol: './lol-match-predict' }[g.sport];
  const out = require(lib).predictMatch(db, { team1: g.team1, team2: g.team2 });
  return out.components.elo && out.confidence > 0 ? _model(out.prob, out.confidence < 0.5) : null;
}

function _form(db, g) {
  const { teamForm } = require('./team-form');
  // Women's sides share the club's name, so they would read the men's results.
  const game = g.sport === 'cs' ? 'cs2' : g.sport === 'football' && WOMEN.test(g.league) ? 'football_women' : g.sport;
  const one = (team) => {
    const f = teamForm(db, { team, game, days: 60, limit: 10 });
    const n = f.wins + f.losses + f.draws;
    return n >= MIN_FORM_GAMES ? `${team} ${f.wins}V ${g.sport === 'football' ? `${f.draws}E ` : ''}${f.losses}D` : null;
  };
  return [one(g.team1), one(g.team2)].filter(Boolean).join(' · ') || null;
}

function _headToHead(db, g) {
  const game = g.sport === 'cs' ? 'cs2' : g.sport === 'football' && WOMEN.test(g.league) ? 'football_women' : g.sport;
  const h = require('./team-form').headToHead(db, { team1: g.team1, team2: g.team2, game, days: 365, limit: 10 });
  return h.totalMatches >= MIN_H2H_GAMES ? `${g.team1} ${h.t1Wins} x ${h.t2Wins} ${g.team2} em ${h.totalMatches} jogos` : null;
}

const _record = (r) => `${r.wins}/${r.played}`;

/** The two maps where the teams differ most, among those both really play. */
function mapGaps(maps1, maps2, team1, team2) {
  return [...maps1].filter(([map, a]) => a.played >= MIN_MAPS_PLAYED && maps2.get(map)?.played >= MIN_MAPS_PLAYED)
    .map(([map, a]) => ({ map, a, b: maps2.get(map), gap: a.wins / a.played - maps2.get(map).wins / maps2.get(map).played }))
    .filter((m) => Math.abs(m.gap) >= MIN_MAP_GAP).sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap)).slice(0, 2)
    .map((m) => `${m.map} é de ${m.gap > 0 ? team1 : team2} (${_record(m.a)} x ${_record(m.b)})`).join(' · ') || null;
}

function _maps(db, g) {
  if (g.sport === 'cs' && g.startAt) {
    const veto = require('./cs-analysis').mapStrength(db, g.team1, g.team2, g.startAt);
    if (veto) {
      const rec = (t, map) => (t.byMap[map]?.played ? _record(t.byMap[map]) : '-');
      const names = veto.maps.map((m) => (typeof m === 'string' ? m : m.map)).filter(Boolean);
      return names.map((m) => `${m} ${rec(veto.t1, m)} x ${rec(veto.t2, m)}`).join(' · ') || null;
    }
  }
  const [teams, stats, date] = g.sport === 'cs' ? ['hltv_teams', 'hltv_team_map_stats', 'window_end']
    : ['vlr_teams', 'vlr_team_map_stats', 'fetched_at'];
  const { CS_ALIASES } = require('./esports-aliases');
  const all = db.prepare(`SELECT team_id, name FROM ${teams}`).all();
  const mapsOf = (team) => {
    const t = all.find((x) => x.name && nameMatches(x.name, team, g.sport === 'cs' ? { aliases: CS_ALIASES } : {}).match);
    const rows = t ? db.prepare(`SELECT map, wins, played FROM ${stats} s WHERE team_id = ? AND ${date} >= ?
      AND ${date} = (SELECT MAX(${date}) FROM ${stats} x WHERE x.team_id = s.team_id AND x.map = s.map)`)
      .all(t.team_id, _day(MAP_DATA_MAX_AGE_DAYS)) : [];
    return new Map(rows.map((r) => [r.map, r]));
  };
  return mapGaps(mapsOf(g.team1), mapsOf(g.team2), g.team1, g.team2);
}

const _lead = (gold, g) => (Math.abs(gold) < 500 ? 'ouro igual' : `${_dec(Math.abs(gold) / 1000)} mil de ouro para ${gold > 0 ? g.team1 : g.team2}`);

async function _dotaLive(db, g, { serverBase, fetchJson }) {
  const q = new URLSearchParams({ team1: g.team1, team2: g.team2 });
  const d = (await fetchJson(`${serverBase}/api/dota-live-draft?${q}`, 0))?.draft;
  if (!d || d.stale) return {};
  const heroes = [d.picks.t1, d.picks.t2].map((side) => side.map((p) => p.hero).filter(Boolean));
  const read = heroes.every((h) => h.length === 5) && require('./dota-match-predict')
    .predictMatch(db, { team1: g.team1, team2: g.team2, draft: { blue: heroes[0], red: heroes[1] } }).components.draft;
  return { now: `${d.kills.t1} x ${d.kills.t2} em kills, ${_lead(d.goldLeadT1, g)}, ${Math.floor(d.gameTime / 60)} min`,
    draft: read ? `heróis de ${g.team1} vencem ${_dec(100 * read.blueWR)}%, os de ${g.team2} ${_dec(100 * read.redWR)}%` : null };
}

async function _lolLive(db, g, { serverBase, fetchJson }) {
  const same = (a, b) => nameMatches(a, b).match;
  const row = (await fetchJson(`${serverBase}/live-snapshot`, 0))?.sports?.lol?.find((m) => same(m.team1, g.team1) && same(m.team2, g.team2));
  const s = row?.liveStats?.summary;
  if (!s?.blue) return {};
  const t1Blue = same(s.blue.name, g.team1);
  const [a, b] = t1Blue ? [s.blue, s.red] : [s.red, s.blue];
  return { now: `${a.kills} x ${b.kills} em kills, ${_lead(a.gold - b.gold, g)}, torres ${a.towers} x ${b.towers}` };
}

function _tennis(db, g) {
  const { detectSurface, tournamentTier } = require('./tennis-model');
  const surface = detectSurface(g.league);
  const bestOf = tournamentTier(g.league) === 'grandslam' && !/wom[ae]n|wta|qualif/i.test(g.league) ? 5 : 3;
  const out = require('./tennis-match-lab').analyzeTennisMatch(db, { player1: g.team1, player2: g.team2, surface, bestOf,
    league: g.league, iters: 5000 });
  if (!out?.ok || !(out.quality.eloFound1 && out.quality.eloFound2)) return {};
  const total = [...out.markets.totalGames].sort((a, b) => Math.abs(a.pOver - 0.5) - Math.abs(b.pOver - 0.5))[0];
  return { model: _model(out.headline.probP1, out.headline.confidence < 0.5),
    shape: [{ dura: 'piso duro', saibro: 'saibro', grama: 'grama' }[surface], total && `cerca de ${Math.floor(total.line)} games`,
      `tie-break em ${_pct(out.markets.tiebreak.pMatchHasTiebreak)}`].filter(Boolean).join(', ') };
}

/** NBA regulars listed as out or doubtful, heaviest scorers first: the ratings do not know about them. */
async function _nbaAbsences(g, { fetchJson }) {
  const { parseInjuries, parsePlayerStats } = require('./nba-read');
  const { _norm } = require('./basket-elo');
  const [injuryBody, statsBody] = await Promise.all([fetchJson(ESPN_NBA, 10 * 60e3), fetchJson(ESPN_NBA_STATS, 6 * 3600e3)]);
  if (!injuryBody || !statsBody) return null;
  const injuries = parseInjuries(injuryBody), stats = parsePlayerStats(statsBody);
  const of = (team) => {
    const out = (injuries.get(_norm(team)) || []).map((i) => ({ ...i, s: stats.get(i.id) }))
      .filter((i) => i.s?.min >= ROTATION_MINUTES).sort((a, b) => b.s.pts - a.s.pts).slice(0, 3)
      .map((i) => `${i.name} (${Math.round(i.s.pts)} pts${/^out$/i.test(i.status) ? '' : ', dúvida'})`);
    return out.length ? `${team}: ${out.join(', ')}` : null;
  };
  return [of(g.team1), of(g.team2)].filter(Boolean).join(' · ') || 'nenhum titular';
}

async function _basket(db, g, deps) {
  const { predictBasketRatingsMarkets } = require('./basket-ratings');
  const r = /^nba$/i.test(g.league) ? predictBasketRatingsMarkets(db, g.team1, g.team2, { startIso: g.startAt }) : null;
  if (!r || r.isCold) return {};
  const tired = [r.debug.b2bH && g.team1, r.debug.b2bA && g.team2].filter(Boolean);
  return { model: _model(require('./nba-read').normCdf(r.marginMu / r.marginSigma)), absences: await _nbaAbsences(g, deps),
    shape: `${r.marginMu > 0 ? g.team1 : g.team2} por ${_dec(Math.abs(r.marginMu))}, total ${_dec(r.totalMu)}`,
    tired: tired.length ? `${tired.join(' e ')} jogou ontem` : null };
}

function _goals(db, g) {
  if (!g.startAt) return null;
  const s = closingStrength(db, g);
  return s.reason ? null : `${g.team1} ${_dec(s.home)} x ${_dec(s.away)} ${g.team2}`;
}

/** g: { sport, team1, team2, league, startAt, live } → { chance: { source, team1, draw, team2 } | null, points: [{ label, value }] } */
async function brief(db, g, { serverBase, fetchJson = _json } = {}) {
  const deps = { serverBase, fetchJson };
  const market = _pinnacleChance(db, g);
  let model = null, facts = [];
  if (g.sport === 'football') facts = [['Gols esperados', _goals(db, g)]];
  else if (g.sport === 'tennis') {
    const t = _tennis(db, g);
    model = t.model;
    facts = [['Jogo provável', t.shape]];
  } else if (g.sport === 'basket') {
    const b = await _basket(db, g, deps);
    model = b.model;
    facts = [['Desfalques', b.absences], ['Cansaço', b.tired], ['Placar esperado, sem contar desfalques', b.shape]];
  } else {
    model = _eloModel(db, g);
    const now = !g.live ? {} : g.sport === 'dota2' ? await _dotaLive(db, g, deps) : g.sport === 'lol' ? await _lolLive(db, g, deps) : {};
    facts = [['Mapa atual', now.now], ['Draft', now.draft],
      ['Mapas', g.sport === 'cs' || g.sport === 'valorant' ? _maps(db, g) : null]];
  }
  // Agreeing with the bar above, the model says nothing new.
  if (market && model && Math.abs(model.team1 - market.team1) >= MODEL_DISAGREES) {
    facts.push(['Modelo do lab discorda; na dúvida, vale a Pinnacle', `${model.team1 >= 0.5 ? `${_pct(model.team1)} para ${g.team1}` : `${_pct(model.team2)} para ${g.team2}`}`
      + (/poucos/.test(model.source) ? ', com poucos jogos' : '')]);
  }
  if (g.sport !== 'basket') facts.push(['Últimos jogos', _form(db, g)], ['Confronto direto', _headToHead(db, g)]);
  return { chance: market || model || null,
    points: facts.filter(([, value]) => value).slice(0, MAX_POINTS).map(([label, value]) => ({ label, value })) };
}

module.exports = { brief, mapGaps };
