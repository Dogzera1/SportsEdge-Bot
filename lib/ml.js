const { devigTwoWay } = require('./edge-shrink');
const { getDynamicWeights } = require('./ml-weights');

/**
 * Calcula streak recente de um time a partir de dados de forma.
 * Retorna +N (N vitórias seguidas) ou -N (N derrotas seguidas).
 */
function _calcStreak(formData) {
  // formData pode ser array de {winner, team} ou objeto {wins, losses, recent:[]}
  if (!formData) return 0;
  // Se vier como array de partidas
  if (Array.isArray(formData)) {
    if (!formData.length) return 0;
    const firstResult = formData[0]?.isWin;
    let streak = 0;
    for (const m of formData) {
      if (m.isWin === firstResult) streak += (m.isWin ? 1 : -1);
      else break;
    }
    return streak;
  }
  // Se vier como {streak: N} direto
  if (formData.streak != null && typeof formData.streak === 'number') return formData.streak;
  return 0;
}

/**
 * opts.elo ({ p1, weight }, optional): the model is that Elo mixed with the price by its weight, in place of the
 * form / head-to-head / streak points. At weight 0 the model is the price.
 */
function esportsPreFilter(match, odds, enrich, hasLiveStats, gamesContext, compScore, stmts = null, opts = {}) {
  if (opts?.elo) enrich = null;
  // Se não tem odds, manda para a IA para avaliação — sem odds não dá pra calcular edge real
  if (!odds?.t1 || parseFloat(odds.t1) <= 1 || parseFloat(odds.t2) <= 1) return { pass: true, direction: null, score: 0, t1Edge: 0, t2Edge: 0, modelP1: 0.5, modelP2: 0.5, impliedP1: 0.5, impliedP2: 0.5, factorCount: 0 };

  const o1 = parseFloat(odds.t1);
  const o2 = parseFloat(odds.t2 || '2.00');

  // ── 1xBet margin awareness ──
  // 1xBet tem margem ~6-10% em esports. Precisamos de vantagem REAL acima desta margem.
  const raw1 = 1 / o1;
  const raw2 = 1 / o2;
  const overround = raw1 + raw2;
  const marginPct = (overround - 1) * 100; // ex: 7.5

  // De-juiced implied probabilities (base bayesiana)
  const impliedP1 = devigTwoWay(o1, o2);
  const impliedP2 = 1 - impliedP1;

  const safeNum = (v) => { const n = parseFloat(v); return isNaN(n) ? null : n; };

  let scorePoints = 0;
  let factorCount = 0;

  // Pesos dinâmicos (ajustados semanalmente por accuracy real)
  const weights = stmts ? getDynamicWeights(stmts) : { forma: 0.25, h2h: 0.30, comp: 0.35, streak: 0.05, kd10: 0.10 };

  let formFactorUsed = false;
  let h2hFactorUsed = false;
  let compFactorUsed = false;

  // 1. Diferencial de Forma Recente (Win Rate) — peso dinâmico (padrão 0.25)
  // Só conta se ambos os times têm jogos registrados (wins+losses > 0)
  // GRID: fallback quando DB (match_results) não tem forma suficiente
  let wr1 = safeNum(enrich?.form1?.winRate);
  let wr2 = safeNum(enrich?.form2?.winRate);
  let f1Games = (enrich?.form1?.wins || 0) + (enrich?.form1?.losses || 0);
  let f2Games = (enrich?.form2?.wins || 0) + (enrich?.form2?.losses || 0);
  const g1 = enrich?.grid?.form1;
  const g2 = enrich?.grid?.form2;
  const g1n = (g1?.wins || 0) + (g1?.losses || 0);
  const g2n = (g2?.wins || 0) + (g2?.losses || 0);
  if (f1Games < 3 && g1n >= 3 && safeNum(g1?.winRate) != null) {
    wr1 = safeNum(g1.winRate);
    f1Games = g1n;
  }
  if (f2Games < 3 && g2n >= 3 && safeNum(g2?.winRate) != null) {
    wr2 = safeNum(g2.winRate);
    f2Games = g2n;
  }
  // Small-sample guard: exige ≥3 jogos de cada lado. Com 1-2 jogos, wr=100%/0% infla scorePoints.
  if (wr1 !== null && wr2 !== null && f1Games >= 3 && f2Games >= 3) {
    scorePoints += (wr1 - wr2) * weights.forma;
    factorCount++;
    formFactorUsed = true;
  }

  // 2. Histórico Direto (H2H) — peso dinâmico (padrão 0.30); GRID se DB vazio
  const h2h = enrich?.h2h;
  const gh2h = enrich?.grid?.h2h;
  const useGridH2h = gh2h && (gh2h.t1Wins + gh2h.t2Wins >= 2)
    && (!h2h || (parseInt(h2h.t1Wins, 10) + parseInt(h2h.t2Wins, 10) < 2));
  const h2hEff = useGridH2h ? gh2h : h2h;
  // Small-sample guard: exige ≥2 partidas H2H. Com 1 match isolado, WR=100%/0% não é sinal real.
  // LoL leaves it out: with the Elo as prior it made 2026 worse (log-loss .6271 -> .6322, n=2862).
  if (opts?.sport !== 'lol' && h2hEff && (h2hEff.t1Wins + h2hEff.t2Wins >= 2)) {
    const t1W = parseInt(h2hEff.t1Wins, 10) || 0;
    const t2W = parseInt(h2hEff.t2Wins, 10) || 0;
    const h2hWinRateT1 = (t1W / (t1W + t2W)) * 100;
    const h2hWinRateT2 = (t2W / (t1W + t2W)) * 100;
    const h2hW = useGridH2h ? weights.h2h * 0.85 : weights.h2h;
    scorePoints += (h2hWinRateT1 - h2hWinRateT2) * h2hW;
    factorCount++;
    h2hFactorUsed = true;
  }

  // 3. Vantagem de meta/composição (WR de campeões em pro play) — peso dinâmico (padrão 0.35)
  // compScore = diferença em pp do WR médio dos campeões: positivo = t1(blue) favorecido
  if (compScore !== null && !isNaN(compScore)) {
    scorePoints += compScore * weights.comp;
    factorCount++;
    compFactorUsed = true;
  }

  // 4. Streak recente — peso 0.05 (sinal fraco mas consistente)
  // enrich.streak1 / enrich.streak2: +N = N vitórias seguidas, -N = derrotas
  let streakFactorUsed = false;
  const streak1 = safeNum(enrich?.streak1);
  const streak2 = safeNum(enrich?.streak2);
  if (streak1 !== null && streak2 !== null) {
    const streakDiff = streak1 - streak2; // [-10, +10]
    const wStreak = weights.streak ?? 0.05;
    scorePoints += streakDiff * wStreak;
    factorCount++;
    streakFactorUsed = true;
  }

  // 5. Kill differential @10min médio (match_stats) — peso 0.10
  // enrich.stats.killDiff10: diferencial médio de abates aos 10min dos últimos jogos (t1 perspective)
  let kd10FactorUsed = false;
  const killDiff10 = safeNum(enrich?.stats?.killDiff10);
  if (killDiff10 !== null) {
    const wKd10 = weights.kd10 ?? 0.10;
    scorePoints += killDiff10 * wKd10;
    factorCount++;
    kd10FactorUsed = true;
  }

  // 6. Gold differential @10min médio — peso 0.08 (correlato com killDiff mas captura economia)
  // enrich.stats.goldDiff10: em centenas (ex: 5.0 = +500 gold para t1 aos 10min)
  const goldDiff10 = safeNum(enrich?.stats?.goldDiff10);
  if (goldDiff10 !== null && !kd10FactorUsed) {
    // Usa goldDiff10 como substituto de kd10 se kd10 não disponível
    scorePoints += goldDiff10 * (weights.kd10 ?? 0.10) * 0.8;
    factorCount++;
    kd10FactorUsed = true;
  }

  // Counts as two factors, like the form + head-to-head it replaces, so the minimum edge below still applies.
  const eloUsed = opts?.elo?.weight > 0;
  if (eloUsed) factorCount += 2;

  // 7. Dados ao vivo (estado do jogo) — peso extra se disponível
  if (hasLiveStats && typeof gamesContext === 'string') {
    factorCount++; // ao vivo = dado extra que a IA pode usar melhor que o ML
  }

  // Sem dados suficientes — deixa passar para a IA avaliar
  if (factorCount < 1) return { pass: true, direction: null, score: 0, t1Edge: 0, t2Edge: 0, modelP1: impliedP1, modelP2: impliedP2, impliedP1, impliedP2, factorCount: 0, factorActive: [] };

  // ── Conversão logística heurística ──
  // scorePoints vai tipicamente entre [-20, +20]
  // Usamos implied probability como prior bayesiano e injetamos o ajuste do modelo
  let logOddsBase = Math.log(impliedP1 / (1 - impliedP1));
  logOddsBase += (scorePoints * 0.05);
  const heuristicP1 = 1 / (1 + Math.exp(-logOddsBase));
  const modelP1Raw = eloUsed ? opts.elo.weight * opts.elo.p1 + (1 - opts.elo.weight) * heuristicP1 : heuristicP1;
  // Clamp opt-in (via opts.maxDivergence): limita divergência vs mercado pra evitar EV absurdo
  // a partir de modelP inflado por small-sample. Desligado por padrão para preservar callers existentes.
  const maxDivergence = parseFloat(opts?.maxDivergence);
  const modelP1 = Number.isFinite(maxDivergence) && maxDivergence > 0
    ? Math.min(impliedP1 + maxDivergence, Math.max(impliedP1 - maxDivergence, modelP1Raw))
    : modelP1Raw;
  const modelP2 = 1 - modelP1;

  // Edge = diferença entre probabilidade do modelo e break-even da bookie
  // Para ter valor REAL, o edge precisa superar a margem da 1xBet
  const t1Edge = (modelP1 - impliedP1) * 100;
  const t2Edge = (modelP2 - impliedP2) * 100;
  const rawEdge = Math.abs((modelP1Raw - impliedP1) * 100);

  const direction = t1Edge >= t2Edge ? 't1' : 't2';
  const maxEdge = Math.max(t1Edge, t2Edge);

  // Track which factors contributed to this score
  const factorActive = [];
  if (eloUsed)          factorActive.push('elo');
  if (formFactorUsed)   factorActive.push('forma');
  if (h2hFactorUsed)    factorActive.push(useGridH2h ? 'h2h(grid)' : 'h2h');
  if (compFactorUsed)   factorActive.push('comp');
  if (streakFactorUsed) factorActive.push('streak');
  if (kd10FactorUsed)   factorActive.push(killDiff10 !== null ? 'kd10' : 'gold10');

  const hasComp = compScore !== null && !isNaN(compScore);

  // Bonus de gate para partidas AO VIVO sem live stats (STATS_DISABLED pela Riot em tier-2).
  // Nesses casos so temos draft/forma/h2h — edge precisa ser maior pra compensar a cegueira.
  const isLiveNoStats = (match?.status === 'live' || match?.status === 'inprogress') && !hasLiveStats;
  const statsPenalty = isLiveNoStats ? parseFloat(process.env.LOL_LIVE_NOSTATS_BONUS ?? '2.0') : 0;

  // 2026-05-13: per-sport ML edge minimum override (shadow research expansion).
  // Quando opts.sport setado E env <SPORT>_ML_EDGE_MIN definido, substitui
  // thresholds default (3pp comp / 4pp no-comp). Permite expandir SHADOW
  // universe em sports com lift baixo (mma/dota/val) sem afetar LoL.
  // Opcional — fallback pro path comp/no-comp existente se env não setado.
  const _optsSport = opts?.sport ? String(opts.sport).toLowerCase() : null;
  if (_optsSport) {
    const _spU = _optsSport.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const _sportEdgeOverride = parseFloat(process.env[`${_spU}_ML_EDGE_MIN`]);
    if (Number.isFinite(_sportEdgeOverride)) {
      const _threshold = _sportEdgeOverride + statsPenalty;
      if (maxEdge < _threshold) {
        return { pass: false, direction: null, score: maxEdge, t1Edge, t2Edge, modelP1, modelP2, modelP1Raw, rawEdge, scorePoints, impliedP1, impliedP2, factorCount, factorActive };
      }
      return { pass: true, direction, score: maxEdge, t1Edge, t2Edge, modelP1, modelP2, modelP1Raw, rawEdge, scorePoints, impliedP1, impliedP2, factorCount, factorActive };
    }
  }

  if (hasComp) {
    // Com compScore disponível, exige edge real > 3pp (5pp se live sem stats)
    const minEdgeComp = 3.0 + statsPenalty;
    if (maxEdge < minEdgeComp) return { pass: false, direction: null, score: maxEdge, t1Edge, t2Edge, modelP1, modelP2, modelP1Raw, rawEdge, scorePoints, impliedP1, impliedP2, factorCount, factorActive };
    return { pass: true, direction, score: maxEdge, t1Edge, t2Edge, modelP1, modelP2, modelP1Raw, rawEdge, scorePoints, impliedP1, impliedP2, factorCount, factorActive };
  }

  // Sem compScore mas com forma+H2H (factorCount >= 2): bloqueia quando edge é fraco
  // Raciocínio: temos dados objetivos mostrando que não há vantagem real — IA não deveria apostar
  if (factorCount >= 2) {
    const MIN_EDGE_NO_COMP = (parseFloat(process.env.LOL_MIN_EDGE_NO_COMP ?? '4.0') || 4.0) + statsPenalty;
    if (maxEdge < MIN_EDGE_NO_COMP) {
      return { pass: false, direction: null, score: maxEdge, t1Edge, t2Edge, modelP1, modelP2, modelP1Raw, rawEdge, scorePoints, impliedP1, impliedP2, factorCount, factorActive };
    }
  }

  // Sem dados suficientes (factorCount <= 1) ou edge > threshold: deixa a IA avaliar
  return { pass: true, direction, score: maxEdge, t1Edge, t2Edge, modelP1, modelP2, modelP1Raw, rawEdge, scorePoints, impliedP1, impliedP2, factorCount, factorActive };
}

module.exports = { esportsPreFilter };
