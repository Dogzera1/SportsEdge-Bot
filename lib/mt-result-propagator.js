'use strict';

/**
 * mt-result-propagator.js — quando shadow row liquida (settleShadowTips), propaga
 * o resultado pra row equivalente em `tips` (caso o sport tenha sido promovido
 * via recordMarketTipAsRegular). Sem isso, tips reais ficavam pending pra sempre
 * porque o settleCompletedTips legacy só sabe lidar com market_type='ML'.
 *
 * Lookup primário: match_id sintético `${match.id}::mt::${market}::${side}`.
 * Fallback: (sport, normalized teams pair, market_type matching) com result IS NULL
 * — cobre rows criadas antes do match_id sintético existir.
 */
const { log } = require('./utils');

// 2026-04-28: espelho do _MT_MARKET_TYPE_MAP em bot.js. Mantenha sincronizado!
// Markets fora deste map caem no fallback toUpperCase() — funciona pra
// camelCase consistente (doubleChance → DOUBLECHANCE) mas pode divergir se
// um lado normalize diferente. Adicionados explicitamente:
// doubleChance, correctScore, duration, mapWinner, firstBlood, total_kills_map<N>.
const MARKET_TYPE_MAP = {
  handicap: 'HANDICAP',
  handicapSets: 'HANDICAP_SETS',
  handicapGames: 'HANDICAP_GAMES',
  total: 'TOTAL',
  totals: 'TOTAL',
  totalGames: 'TOTAL_GAMES',
  tiebreakMatch: 'TIEBREAK',
  totalAces: 'TOTAL_ACES',
  draw: 'DRAW',
  doubleChance: 'DOUBLECHANCE',
  correctScore: 'CORRECTSCORE',
  duration: 'DURATION',
  mapWinner: 'MAPWINNER',
  firstBlood: 'FIRSTBLOOD',
};

// The real tip promoted from a shadow row, by the market, side and line written in its match_id (same encoding as
// `sideLinePattern` below). Comparing market_type with the market name never paired HANDICAP_GAMES with
// handicapGames, and paired both sides of a match. Tips without the ::mt:: id keep the market_type comparison.
const MT_REAL_MATCH_SQL = `(
  instr(COALESCE(t.match_id, '') || '::', '::mt::' || mts.market || '::' || COALESCE(mts.side, 'na') || '::'
    || CASE WHEN mts.line IS NULL THEN '' WHEN mts.line < 0 THEN 'lnN' || printf('%g', -mts.line) || '::'
       WHEN mts.line > 0 THEN 'lnP' || printf('%g', mts.line) || '::' ELSE 'ln0::' END) > 0
  OR (instr(COALESCE(t.match_id, ''), '::mt::') = 0 AND UPPER(t.market_type) = UPPER(mts.market)))`;

function _normTeam(s) {
  return String(s || '').toLowerCase().replace(/[\s\-.']/g, '');
}

// 2026-05-06: prepared statement cache. Antes db.prepare era chamado em cada
// settle propagation × 3 lookups × dezenas de tips/ciclo = parsing custoso
// repetido. Cache amortiza prepare cost (~50-200μs SQL parse → 0).
let _stmts = null;
function _getStmts(db) {
  if (_stmts && _stmts._db === db) return _stmts;
  _stmts = {
    _db: db,
    lookupLineSuffix: db.prepare(`
      SELECT id, stake, stake_reais, odds, open_odds, sport, sent_at, is_shadow
      FROM tips
      WHERE sport = ? AND market_type = ?
        AND match_id LIKE ?
        AND result IS NULL AND (archived IS NULL OR archived = 0)
        AND sent_at >= datetime('now', '-30 days')
        AND (
          (REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','') = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','') = ?)
          OR
          (REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','') = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','') = ?)
        )
      ORDER BY sent_at DESC LIMIT 5
    `),
    lookupPattern: db.prepare(`
      SELECT id, stake, stake_reais, odds, open_odds, sport, sent_at, is_shadow
      FROM tips
      WHERE sport = ? AND market_type = ?
        AND match_id LIKE ?
        AND result IS NULL AND (archived IS NULL OR archived = 0)
        AND sent_at >= datetime('now', '-30 days')
        AND (
          (REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','') = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','') = ?)
          OR
          (REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','') = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','') = ?)
        )
      ORDER BY sent_at DESC LIMIT 5
    `),
    lookupPair: db.prepare(`
      SELECT id, stake, stake_reais, odds, open_odds, sport, sent_at, is_shadow FROM tips
      WHERE sport = ?
        AND market_type = ?
        AND result IS NULL
        AND (archived IS NULL OR archived = 0)
        AND COALESCE(is_shadow, 0) = 0
        AND sent_at >= datetime('now', '-30 days')
        AND (
          (REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','') = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','') = ?)
          OR
          (REPLACE(REPLACE(REPLACE(REPLACE(lower(participant1),' ',''),'-',''),'.',''),'''','') = ?
           AND REPLACE(REPLACE(REPLACE(REPLACE(lower(participant2),' ',''),'-',''),'.',''),'''','') = ?)
        )
      ORDER BY sent_at DESC LIMIT 5
    `),
    updateTipResult: db.prepare(`
      UPDATE tips
      SET result = ?, settled_at = datetime('now'),
          stake_reais = ?, profit_reais = ?
      WHERE id = ? AND result IS NULL
    `),
    bumpBankroll: db.prepare(`
      UPDATE bankroll SET current_banca = round(current_banca + ?, 2),
        updated_at = datetime('now') WHERE sport = ?
    `),
  };
  return _stmts;
}

/**
 * @param {object} db - sqlite db
 * @param {object} shadowRow - row from market_tips_shadow (id, sport, team1, team2, market, line, side, odd, stake_units)
 * @param {'win'|'loss'} result
 * @param {number} profitUnits
 */
function propagateMtResultToTips(db, shadowRow, result, profitUnits) {
  if (!shadowRow || !result) return null;
  const market_type = MARKET_TYPE_MAP[shadowRow.market] || String(shadowRow.market || '').toUpperCase();
  if (!market_type) return null;

  // 2026-05-10 BUG FIX: sport bucket mismatch entre market_tips_shadow e tips.
  // Convention (memory project_cs_cs2_convention):
  //   - market_tips_shadow.sport = 'cs2'  (game id)
  //   - tips.sport             = 'cs'   (bankroll bucket)
  // Propagator usava WHERE sport = shadowRow.sport (= 'cs2') → ZERO match em tips.
  // Resultado: shadow row settled mas tip real ficava pending pra sempre. Caso
  // real CS TOTAL: tips 2379 (GenOne vs Ursa) e 2383 (Bounty Hunters vs Pagode)
  // pending 12-14h enquanto shadow já tinha result=loss.
  //
  // Fix: mapeia shadowRow.sport pro bucket correspondente em tips. cs2→cs é o
  // unico caso documentado, mas dota/dota2/lol/esports legacy também podem
  // divergir. Map preferencial (game→bucket); fallback identidade.
  const tipsSport = require('./utils').tipsSportKey(shadowRow.sport);

  // BUG FIX 2026-04-27 #4: lookup ANTES era só por suffix LIKE '%::mt::market::side'
  // — pegava QUALQUER tip pendente com esse market+side, INDEPENDENTE do par
  // de teams. Resultado: shadow de "Bencic vs Baptiste" handicapGames/away
  // settled → propagator pegou tip pendente de "Atmane vs Zverev"
  // handicapGames/away (mesmo sufixo) e marcou WIN sem o match real ter
  // acontecido. Bug crítico de cross-tip contamination.
  //
  // Fix: SEMPRE filtra por pair (participant1/participant2 vs shadowRow.team1/team2)
  // ALÉM de match_type+market_type+sport. Sem isso, o LIKE é frouxo demais.
  const t1n = _normTeam(shadowRow.team1);
  const t2n = _normTeam(shadowRow.team2);
  if (!t1n || !t2n) {
    log('DEBUG', 'MT-PROP', `shadow missing team names — skip propagation`);
    return null;
  }
  // Lookup pattern: prefere com line encoded (`::ln<tag>`), fallback sem.
  // Bot pós-2026-04-28 grava line no match_id; tips legacy usam só market::side.
  // A line-suffix variant é mais segura — exato match em vez de odd heurística.
  // The shadow's odds id is the same base the real MT tip's match_id starts with; anchoring
  // on it keeps a rematch of the pair (same market/side/line) from taking this result.
  const _base = shadowRow.match_id_ref ? String(shadowRow.match_id_ref) : '%';
  const sidePattern = `${_base}::mt::${shadowRow.market}::${shadowRow.side ?? 'na'}%`;
  // Encode line do shadow no formato match_id pra match exato (preferido)
  let shadowLineSuffix = '';
  if (Number.isFinite(shadowRow.line)) {
    const ln = Number(shadowRow.line);
    const tag = ln < 0 ? `N${Math.abs(ln)}` : ln > 0 ? `P${ln}` : '0';
    shadowLineSuffix = `::ln${tag}`;
  }
  const sideLinePattern = shadowLineSuffix
    ? `${_base}::mt::${shadowRow.market}::${shadowRow.side ?? 'na'}${shadowLineSuffix}`
    : null;

  // INVARIANTE TEMPORAL: shadow.created_at deve estar dentro de ±14d de tip.sent_at.
  // Bug evitado: shadow row de match X liquidando tip de match Y do mesmo par
  // jogada semanas depois.
  const TIME_WINDOW_DAYS = 14;
  const shadowCreatedMs = shadowRow.created_at ? new Date(shadowRow.created_at).getTime() : NaN;
  const isTimeMatch = (tipSentAt) => {
    if (!Number.isFinite(shadowCreatedMs)) return true; // sem timestamp shadow, não bloqueia
    const tipMs = new Date(tipSentAt || '').getTime();
    if (!Number.isFinite(tipMs)) return true;
    return Math.abs(tipMs - shadowCreatedMs) <= TIME_WINDOW_DAYS * 86400000;
  };

  // BUG FIX 2026-04-27 #2: line-mismatch via odd heurística. Mantém como segunda
  // camada quando line-suffix não está presente (tips legacy).
  const ODD_TOL_PCT = 0.07;
  const isOddMatch = (tipOdd) => {
    const a = Number(tipOdd) || 0;
    const b = Number(shadowRow.odd) || 0;
    if (a <= 1 || b <= 1) return true;
    return Math.abs(a - b) / a <= ODD_TOL_PCT;
  };
  // The auge bettor rewrites tips.odds with the odd actually placed and keeps the issued odd in open_odds.
  const oddMatches = (c) => isOddMatch(c.odds) || (Number(c.open_odds) > 1 && isOddMatch(c.open_odds));
  // A tip the auto-bet did not place went back to shadow: it still needs its result, but a real one goes first.
  // Candidates come newest first; take the one sent closest to the shadow instead.
  const _byCloseness = (rows) => (Number.isFinite(shadowCreatedMs)
    ? [...rows].sort((a, b) => (a.is_shadow === 1) - (b.is_shadow === 1) || Math.abs(new Date(a.sent_at).getTime() - shadowCreatedMs)
                             - Math.abs(new Date(b.sent_at).getTime() - shadowCreatedMs))
    : rows);
  let tipRow = null;
  let matchPath = '';
  const _stmtsCache = _getStmts(db);
  // Lookup #1 (preferido): line-suffix exato — mais robusto que odd heurística
  if (sideLinePattern) {
    try {
      const candidates = _stmtsCache.lookupLineSuffix.all(tipsSport, market_type, sideLinePattern, t1n, t2n, t2n, t1n);
      tipRow = _byCloseness(candidates).find(c => isTimeMatch(c.sent_at)) || null;
      if (tipRow) matchPath = 'line_suffix';
    } catch (e) {
      log('DEBUG', 'MT-PROP', `lookup line-suffix err: ${e.message}`);
    }
  }
  // Lookup #2: pattern legacy + odd-match (tips antes do line-suffix)
  if (!tipRow) {
    try {
      const candidates = _stmtsCache.lookupPattern.all(tipsSport, market_type, sidePattern, t1n, t2n, t2n, t1n);
      // Aplica TRÊS filtros: time + odd. Ambos têm que passar.
      tipRow = _byCloseness(candidates).find(c => isTimeMatch(c.sent_at) && oddMatches(c)) || null;
      if (tipRow) matchPath = 'pattern_odd_time';
      if (candidates.length > 0 && !tipRow) {
        log('WARN', 'MT-PROP',
          `${candidates.length} tip candidate(s) pra ${shadowRow.sport}/${market_type} ${shadowRow.team1} vs ${shadowRow.team2} ` +
          `rejeitados (time+odd validation). shadow.odd=${shadowRow.odd} shadow.line=${shadowRow.line} shadow.created=${shadowRow.created_at}. ` +
          `Tip ids: ${candidates.map(c => `${c.id}@${c.odds} sent=${(c.sent_at||'').slice(0,16)}`).join(',')}`);
      }
    } catch (e) {
      log('DEBUG', 'MT-PROP', `lookup pattern err: ${e.message}`);
    }
  }

  // Fallback: tip MT pode ter sido criada com match_id sem sufixo ::mt::
  // (pre-aaab32d). Procura por pair match sem o LIKE de sufixo. Mesma defesa
  // por odd-match — nunca propaga pra tip com line diferente.
  if (!tipRow) {
    try {
      const candidates = _stmtsCache.lookupPair.all(tipsSport, market_type, t1n, t2n, t2n, t1n);
      tipRow = _byCloseness(candidates).find(c => isTimeMatch(c.sent_at) && oddMatches(c)) || null;
      if (tipRow) matchPath = 'pair_only_odd_time';
    } catch (e) {
      log('DEBUG', 'MT-PROP', `lookup pair-only err: ${e.message}`);
    }
  }

  if (!tipRow) return null;

  // UPDATE result + stake_reais/profit_reais (R$) + reflexo em bankroll.current_banca.
  // BUG FIX 2026-04-27: propagator antes só fazia UPDATE result/settled_at, deixando
  // profit_reais=NULL → /tips-history summary mostrava P&L 0, current_banca não
  // refletia tips MT. Agora replica lógica de settleCompletedTips (server.js:3680).
  try {
    const stakeU = parseFloat(String(tipRow.stake || '').replace(/u/i, '')) || 1;
    const odds = Number(tipRow.odds) || 1;
    let stakeR = 0, profitR = 0;
    try {
      const bk = db.prepare(`SELECT current_banca, initial_banca FROM bankroll WHERE sport = ?`).get(tipRow.sport);
      stakeR = require('./sport-unit').settledStakeReais(tipRow, bk);
      // 2026-05-06 FIX: result='void'/'push' antes virava -stakeR (loss).
      // Pinnacle voida em walkover, totals integer line push, totalGames push,
      // mapWinner not-played, bestOf mismatch — esses devolvem stake (profit=0).
      profitR = result === 'win'
        ? parseFloat((stakeR * (odds - 1)).toFixed(2))
        : (result === 'void' || result === 'push')
          ? 0
          : parseFloat((-stakeR).toFixed(2));
    } catch (eU) {
      // Fallback: usa unit value 1.0 se sport-unit falhar
      stakeR = stakeU;
      profitR = result === 'win' ? stakeU * (odds - 1)
              : (result === 'void' || result === 'push') ? 0
              : -stakeU;
    }

    // 2026-05-15 audit P0 architectural: idempotency guard pra prevent
    // double-credit em restore-voided → re-settle cycle. Pre-tx check evita
    // re-fire desnecessário se já creditado pelo propagator com mesmo result.
    // An unsettle after that credit already took the money back, so the same result must be credited again.
    // Spec: docs/superpowers/specs/2026-05-15-bankroll-integrity-design.md (B)
    const existingAudit = db.prepare(`
      SELECT 1 FROM tip_settlement_audit a
      WHERE tip_id = ? AND source = 'lib/mt-result-propagator.js' AND new_result = ?
        AND NOT EXISTS (SELECT 1 FROM tip_settlement_audit u
          WHERE u.tip_id = a.tip_id AND u.id > a.id AND u.prev_result = a.new_result AND u.new_result IS NULL)
      LIMIT 1
    `).get(tipRow.id, result);
    if (existingAudit) {
      log('DEBUG', 'MT-PROP', `tip id=${tipRow.id} ${result} já creditado via propagator — idempotent skip`);
      return null;
    }

    db.transaction(() => {
      const upd = _stmtsCache.updateTipResult.run(result, stakeR, profitR, tipRow.id);
      // 2026-05-06: só toca bankroll se o UPDATE da tip realmente mudou row.
      // Antes: read+sum+write padrão deixava race com /settle paralelo (read
      // pegava valor stale, depois write sobrescrevia delta de /settle).
      // Agora: incremental delta direto via UPDATE +=, idempotente e tip-gated.
      if (upd.changes > 0) {
        // 2026-05-15 audit P0 architectural: audit trail no propagator path.
        // Era missing — só /settle gravava audit. Necessário pra idempotency
        // guard (B) + traceability cross-source.
        // Spec: docs/superpowers/specs/2026-05-15-bankroll-integrity-design.md (A)
        db.prepare(`
          INSERT INTO tip_settlement_audit
            (tip_id, sport, prev_result, new_result, prev_profit_reais, new_profit_reais, actor, reason, source)
          VALUES (?, ?, NULL, ?, NULL, ?, 'system', 'mt-result-propagator', 'lib/mt-result-propagator.js')
        `).run(tipRow.id, tipRow.sport, result, profitR);
        if (tipRow.is_shadow !== 1) _stmtsCache.bumpBankroll.run(profitR, tipRow.sport);
      }
    })();

    log('INFO', 'MT-PROP',
      `tip id=${tipRow.id} ${shadowRow.sport}/${market_type}/${shadowRow.side} line=${shadowRow.line} ` +
      `shadow_id=${shadowRow.id} match_path=${matchPath} → ${result} ` +
      `R$${profitR >= 0 ? '+' : ''}${profitR.toFixed(2)} (stake R$${stakeR.toFixed(2)} odd=${odds} shadow_odd=${shadowRow.odd})`);
    return tipRow.id;
  } catch (e) {
    log('WARN', 'MT-PROP', `update err id=${tipRow.id}: ${e.message}`);
    return null;
  }
}

module.exports = propagateMtResultToTips;
module.exports.propagateMtResultToTips = propagateMtResultToTips;
module.exports.MARKET_TYPE_MAP = MARKET_TYPE_MAP;
module.exports.MT_REAL_MATCH_SQL = MT_REAL_MATCH_SQL;
