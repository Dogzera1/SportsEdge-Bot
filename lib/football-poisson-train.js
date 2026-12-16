'use strict';
/**
 * football-poisson-train.js — builds the football Poisson params (league baselines, opponent-adjusted team
 * ratings, rolling form, rest, H2H) from chronological football results. Shared by
 * POST /admin/train-football-poisson and the walk-forward replay (scripts/replay.js), so the replay trains
 * exactly the production model on past-only data.
 *
 * @param {Array<{team1, team2, final_score, league, resolved_at}>} filtered — target-league results, ASC
 * @param {{minGames:number}} opts
 * @returns {{leagues, teams, h2h, teamsCount, h2hCount}}
 */
function buildFootballParams(filtered, { minGames }) {
  // Per-league aggregates
  const byLeague = {};
  for (const r of filtered) {
    const [hg, ag] = String(r.final_score || '').split('-').map(n => parseInt(n));
    if (!Number.isFinite(hg) || !Number.isFinite(ag)) continue;
    const L = byLeague[r.league] || (byLeague[r.league] = { n: 0, home_wins: 0, draws: 0, away_wins: 0, hg_sum: 0, ag_sum: 0 });
    L.n++; L.hg_sum += hg; L.ag_sum += ag;
    if (hg > ag) L.home_wins++;
    else if (hg < ag) L.away_wins++;
    else L.draws++;
  }
  const leagueParams = {};
  for (const L in byLeague) {
    const a = byLeague[L];
    leagueParams[L] = {
      n: a.n,
      avg_home_goals: +(a.hg_sum / a.n).toFixed(4),
      avg_away_goals: +(a.ag_sum / a.n).toFixed(4),
      home_win_rate: +(a.home_wins / a.n).toFixed(4),
      draw_rate: +(a.draws / a.n).toFixed(4),
      away_win_rate: +(a.away_wins / a.n).toFixed(4),
    };
  }
  // Per-team attack/defense per role (home/away) + rolling form (últimos N jogos)
  const teamStats = {};
  const ensureTeam = (t) => teamStats[t] || (teamStats[t] = {
    home: { g: 0, gf: 0, ga: 0 }, away: { g: 0, gf: 0, ga: 0 },
    leagues: new Set(),
    history: [], // {ts, points, gf, ga} chronological for rolling form
  });
  for (const r of filtered) {
    const [hg, ag] = String(r.final_score || '').split('-').map(n => parseInt(n));
    if (!Number.isFinite(hg) || !Number.isFinite(ag)) continue;
    const ts = new Date(String(r.resolved_at || '').replace(' ', 'T') + 'Z').getTime() || 0;
    const t1 = ensureTeam(r.team1); const t2 = ensureTeam(r.team2);
    t1.home.g++; t1.home.gf += hg; t1.home.ga += ag; t1.leagues.add(r.league); t1.lastLeague = r.league;
    t2.away.g++; t2.away.gf += ag; t2.away.ga += hg; t2.leagues.add(r.league); t2.lastLeague = r.league;
    // Rolling history (chronological append — filtered already ORDER BY ASC)
    const p1Points = hg > ag ? 3 : (hg === ag ? 1 : 0);
    const p2Points = ag > hg ? 3 : (hg === ag ? 1 : 0);
    t1.history.push({ ts, points: p1Points, gf: hg, ga: ag });
    t2.history.push({ ts, points: p2Points, gf: ag, ga: hg });
  }
  // H2H pairwise — agrega goals + winners em confrontos diretos.
  // Pra cada par (sorted alfabeticamente) acumula stats. Usado em predictFootball
  // como multiplicador suave de lambda (cap ±10%).
  const _normTeam = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const h2hPairs = {};
  for (const r of filtered) {
    const [hg, ag] = String(r.final_score || '').split('-').map(n => parseInt(n));
    if (!Number.isFinite(hg) || !Number.isFinite(ag)) continue;
    const t1n = _normTeam(r.team1);
    const t2n = _normTeam(r.team2);
    if (!t1n || !t2n || t1n === t2n) continue;
    const [a, b] = t1n < t2n ? [t1n, t2n] : [t2n, t1n];
    const key = `${a}__${b}`;
    if (!h2hPairs[key]) h2hPairs[key] = { n: 0, total_goals: 0, home_wins: 0, away_wins: 0, draws: 0 };
    h2hPairs[key].n++;
    h2hPairs[key].total_goals += hg + ag;
    if (hg > ag) h2hPairs[key].home_wins++;
    else if (hg < ag) h2hPairs[key].away_wins++;
    else h2hPairs[key].draws++;
  }
  // Reduz a média/factor por par (n>=3 cobertura mínima)
  const h2hParams = {};
  let h2hQualified = 0;
  for (const k in h2hPairs) {
    const h = h2hPairs[k];
    if (h.n < 3) continue;
    h2hParams[k] = {
      n: h.n,
      avg_total_goals: +(h.total_goals / h.n).toFixed(3),
      home_wr: +(h.home_wins / h.n).toFixed(3),
      away_wr: +(h.away_wins / h.n).toFixed(3),
      draw_rate: +(h.draws / h.n).toFixed(3),
    };
    h2hQualified++;
  }

  // Opponent-adjusted ratings (lib/football-poisson-fit): goals over what the league average
  // would give against the opponents actually faced, instead of raw goals/league-avg ratios.
  const fitted = require('./football-poisson-fit').fitTeamRatings(filtered.map((r) => {
    const [hg, ag] = String(r.final_score || '').split('-').map(n => parseInt(n));
    return { home: r.team1, away: r.team2, hg, ag, league: r.league };
  }), leagueParams);
  const teamParams = {};
  let qualifiedTeams = 0;
  for (const t in teamStats) {
    const s = teamStats[t];
    const totalG = s.home.g + s.away.g;
    if (totalG < minGames) continue;
    const primaryLeague = s.lastLeague; // league it plays in now (promoted/relegated sides moved)
    const lp = leagueParams[primaryLeague];
    if (!lp) continue;
    const leagueHomeAvg = lp.avg_home_goals || 1.4;
    const leagueAwayAvg = lp.avg_away_goals || 1.1;
    // Rolling form: últimos 5 jogos, PPG ponderado (decay 0.85 por jogo antigo)
    const formWindow = 5;
    const recent = s.history.slice(-formWindow);
    let totalW = 0, weightedPoints = 0, weightedGf = 0, weightedGa = 0;
    for (let i = 0; i < recent.length; i++) {
      const w = Math.pow(0.85, recent.length - 1 - i); // mais recente = peso maior
      weightedPoints += recent[i].points * w;
      weightedGf += recent[i].gf * w;
      weightedGa += recent[i].ga * w;
      totalW += w;
    }
    const ppgRecent = totalW > 0 ? weightedPoints / totalW : 1.5;
    const gfRecent = totalW > 0 ? weightedGf / totalW : (leagueHomeAvg + leagueAwayAvg) / 2;
    const gaRecent = totalW > 0 ? weightedGa / totalW : (leagueHomeAvg + leagueAwayAvg) / 2;
    // Rest days: média de dias entre últimos N jogos. Menos de 3 dias = fadiga.
    let avgRestDays = 7; // baseline: 1 match/week
    if (s.history.length >= 3) {
      const last = s.history.slice(-6);
      const gaps = [];
      for (let i = 1; i < last.length; i++) {
        const d = (last[i].ts - last[i-1].ts) / 86400000;
        if (d > 0 && d < 30) gaps.push(d);
      }
      if (gaps.length) avgRestDays = gaps.reduce((a,b)=>a+b,0) / gaps.length;
    }
    // Last match ts — pra bot calcular dias até match atual
    const lastMatchTs = s.history.length ? s.history[s.history.length - 1].ts : 0;
    teamParams[t] = {
      primary_league: primaryLeague,
      home_games: s.home.g, away_games: s.away.g,
      attack_home: s.home.g > 0 ? +fitted[t].attack_home.toFixed(4) : 1.0,
      defense_home: s.home.g > 0 ? +fitted[t].defense_home.toFixed(4) : 1.0,
      attack_away: s.away.g > 0 ? +fitted[t].attack_away.toFixed(4) : 1.0,
      defense_away: s.away.g > 0 ? +fitted[t].defense_away.toFixed(4) : 1.0,
      form_ppg: +ppgRecent.toFixed(3),        // 0-3, baseline 1.5
      form_gf_avg: +gfRecent.toFixed(3),
      form_ga_avg: +gaRecent.toFixed(3),
      form_n: recent.length,
      avg_rest_days: +avgRestDays.toFixed(1),  // histórico médio
      last_match_ts: lastMatchTs,              // pra calcular rest do próximo jogo
    };
    qualifiedTeams++;
  }
  return { leagues: leagueParams, teams: teamParams, h2h: h2hParams, teamsCount: qualifiedTeams, h2hCount: h2hQualified };
}

module.exports = { buildFootballParams };
