/**
 * dota-map-model.js — Modelo de probabilidade de vitória de MAPA (não série) em Dota 2.
 *
 * Consome live stats do /opendota-live (Steam RT quando disponível) e calcula
 * P(team vence o mapa atual) combinando:
 *   - Gold diff (modulado por game time)
 *   - Kill diff
 *   - Momentum da série (quem ganhou mapa anterior)
 *   - Baseline pré-mapa (prob-série como prior fraco)
 *
 * Uso:
 *   predictMapWinner({ liveStats, seriesScore, baselineP, pickTeam })
 *   → { p, confidence, factors, reason }
 *
 * Design:
 *   - Probabilidade referência sempre pro BLUE team do liveStats (depois ajusta pro pick)
 *   - factors: array pra logging/debug
 *   - confidence: 0..1 — baixa em early game/sem per-player stats
 */

const { isLivePriceFresh } = require('./market-price-age');
const { devigTwoWay } = require('./edge-shrink');

// With the 0.3 blend an 8% EV near odd 2.00 already takes a 21pp raw gap; the four tips over 30pp were all bad data
// (2026-12-24).
const MAP_MAX_RAW_GAP_PP = 30;

// Live game state against an old price is a phantom edge: MODUS map 1 went out at 2.11 from a 12-min-old CDN copy,
// already 16k gold ahead (2026-12-22).
function isMapLineFresh(mapOdds, nowMs = Date.now()) {
  return isLivePriceFresh(mapOdds?._fetchedAt, nowMs);
}

/**
 * Is this OpenDota game the one being played on map mapN? Between maps OpenDota keeps returning the finished game
 * while Pinnacle already prices the next map: map 2 went out at EV 25.5% on map 1's 21k gold lead (2026-12-24).
 * dota_live_snapshots stores a game only while its clock advances, so two rows on this map mean it was seen running
 * there; a single row may be a finished game first seen after a restart. OLTP: idx_dota_snap_od_match.
 */
function isGameOnMap(db, odMatchId, mapN) {
  if (odMatchId == null) return false;
  const seen = db.prepare(`
    SELECT COUNT(*) AS n, MIN(map_period) AS first, MAX(map_period) AS last
    FROM dota_live_snapshots WHERE od_match_id = ?`).get(String(odMatchId));
  return seen.n >= 2 && seen.first === mapN && seen.last === mapN;
}

/** Model vs Pinnacle's devigged map price for team1, in pp. pModel is the model's own, before the blend. */
function mapRawGapPp(pModel, odd1, odd2) {
  return Math.abs(pModel - devigTwoWay(odd1, odd2)) * 100;
}

function _logistic(x) { return 1 / (1 + Math.exp(-x)); }

/**
 * @param {object} args
 * @param {object} args.liveStats — payload /opendota-live (hasLiveStats, gameTime, blueTeam, redTeam, radiantLead)
 * @param {object} args.seriesScore — { score1, score2, team1, team2 } (score da série até o momento, NÃO inclui mapa atual)
 * @param {number} [args.baselineP] — P(blue vence mapa) antes de live stats. Default 0.5.
 * @param {string} [args.pickTeam] — nome do time escolhido. Se fornecido, retorna P(pickTeam).
 * @param {string} [args.team1Name] — nome do team1 da série (alinha com seriesScore.score1)
 * @returns {{ p: number, confidence: number, factors: Array<{name,delta,value}>, reason: string }}
 */
function predictMapWinner({ liveStats, seriesScore, baselineP = 0.5, pickTeam, team1Name }) {
  const factors = [];
  if (!liveStats?.hasLiveStats) {
    return { p: baselineP, confidence: 0.2, factors, reason: 'sem live stats — usando baseline' };
  }

  const blue = liveStats.blueTeam || {};
  const red  = liveStats.redTeam  || {};
  const gameTime = Number(liveStats.gameTime) || 0; // segundos
  const gameMin = gameTime / 60;

  // 1) Gold diff modulado por tempo
  // Pre-10min: gold diff fraco (lane phase). 10-25min: médio. 25+: forte.
  const goldDiff = (blue.totalGold || 0) - (red.totalGold || 0); // + = blue na frente
  const timeWeight = Math.min(1, Math.max(0.3, (gameMin - 5) / 25)); // 0.3 aos 5min → 1.0 aos 30min
  // 10k lead aos 30min → ~+0.73; 10k aos 10min → ~+0.55
  const goldShift = _logistic(goldDiff / 10000 * timeWeight * 2) - 0.5;
  if (goldDiff !== 0) factors.push({ name: 'goldDiff', delta: +goldShift.toFixed(3), value: goldDiff });

  // 2) Kill diff — sinaliza snowball/tempo
  const killDiff = (blue.totalKills || 0) - (red.totalKills || 0);
  const killShift = _logistic(killDiff / 12) - 0.5; // ±12 kills → ±0.22
  if (killDiff !== 0) factors.push({ name: 'killDiff', delta: +killShift.toFixed(3), value: killDiff });

  // 2026-05-03 FIX: name match flexível (mesmo padrão de lol-map-model.js).
  const _normTeam = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
  const _teamMatches = (a, b) => {
    const na = _normTeam(a), nb = _normTeam(b);
    if (!na || !nb) return false;
    return na === nb || (na.length >= 3 && (na.includes(nb) || nb.includes(na)));
  };

  // 3) Momentum da série (mapa anterior)
  let momentumShift = 0;
  const s1 = seriesScore?.score1 || 0;
  const s2 = seriesScore?.score2 || 0;
  if (s1 + s2 >= 1 && team1Name) {
    const blueIsTeam1 = _teamMatches(liveStats.blueTeam?.name, team1Name);
    // quem ganhou mapa anterior ganha +0.04
    if (s1 > s2) momentumShift = blueIsTeam1 ? +0.04 : -0.04;
    else if (s2 > s1) momentumShift = blueIsTeam1 ? -0.04 : +0.04;
    if (momentumShift) factors.push({ name: 'momentum', delta: momentumShift, value: `${s1}-${s2}` });
  }

  // 4) Radiant side advantage (~53% historical pro play).
  // Aplica só quando liveStats.team1IsRadiant é conhecido. Pequeno shift pro blue=team1.
  let radiantShift = 0;
  if (typeof liveStats.team1IsRadiant === 'boolean') {
    radiantShift = liveStats.team1IsRadiant ? 0.015 : -0.015;
    factors.push({ name: 'radiantSide', delta: radiantShift, value: liveStats.team1IsRadiant ? 'team1 Radiant' : 'team1 Dire' });
  }

  // 5) Draft meta factor — picks forte vs fraco na meta pro (via OpenDota hero stats).
  // Requer liveStats.blueTeam.heroes + liveStats.redTeam.heroes + db injected.
  let draftShift = 0;
  if (liveStats._db && Array.isArray(blue.players) && Array.isArray(red.players)) {
    try {
      const { getDraftMatchupFactor } = require('./dota-hero-features');
      const blueHeroes = blue.players.map(p => p.hero).filter(h => h && h !== '?');
      const redHeroes  = red.players.map(p => p.hero).filter(h => h && h !== '?');
      if (blueHeroes.length >= 3 && redHeroes.length >= 3) {
        const mf = getDraftMatchupFactor(liveStats._db, blueHeroes, redHeroes);
        if (mf) {
          // factor é em pp; converte pra shift (×0.01)
          draftShift = Math.max(-0.04, Math.min(0.04, mf.factor * 0.01));
          if (draftShift !== 0) factors.push({ name: 'draftMeta', delta: +draftShift.toFixed(3), value: mf.detail });
        }
      }
    } catch (_) { /* fail silent */ }
  }

  // 6) Baseline (prior fraco): 0.3 peso quando live stats sólidas, 0.7 quando não
  const hasPerPlayer = !!liveStats.hasPlayerStats;
  const baselineWeight = hasPerPlayer ? 0.25 : 0.6;
  const baselineShift = (baselineP - 0.5) * baselineWeight;
  if (baselineShift !== 0) factors.push({ name: 'baseline', delta: +baselineShift.toFixed(3), value: baselineP });

  let pBlue = 0.5 + goldShift + killShift + momentumShift + radiantShift + draftShift + baselineShift;
  pBlue = Math.max(0.05, Math.min(0.95, pBlue));

  // Confiança: função de game time + tipo de dados
  let confidence = 0.35;
  if (gameMin >= 10) confidence += 0.15;
  if (gameMin >= 25) confidence += 0.15;
  if (hasPerPlayer) confidence += 0.2;
  if (Math.abs(goldDiff) >= 8000) confidence += 0.1;
  confidence = Math.min(0.95, confidence);

  // Ajusta pra perspectiva do pickTeam se fornecido
  let p = pBlue;
  if (pickTeam) {
    const pickIsBlue = _teamMatches(pickTeam, blue.name);
    const pickIsRed  = _teamMatches(pickTeam, red.name);
    if (pickIsRed && !pickIsBlue) p = 1 - pBlue;
    else if (!pickIsBlue && !pickIsRed) {
      return { p: baselineP, confidence: 0.15, factors, reason: `pickTeam "${pickTeam}" não bate com blue/red (${blue.name}/${red.name})` };
    }
  }

  const reason = `gameMin=${gameMin.toFixed(1)} goldDiff=${goldDiff} killDiff=${killDiff} pBlue=${(pBlue*100).toFixed(1)}%`;
  return { p: +p.toFixed(3), confidence: +confidence.toFixed(2), factors, reason };
}

module.exports = { predictMapWinner, isMapLineFresh, isGameOnMap, mapRawGapPp, MAP_MAX_RAW_GAP_PP };
