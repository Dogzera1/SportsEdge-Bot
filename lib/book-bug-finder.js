'use strict';

/**
 * book-bug-finder.js
 *
 * Detecta bugs de pricing nas casas BR — não só outliers (super-odd já cobre)
 * mas inconsistências MATEMATICAMENTE erradas dentro do mesmo book:
 *
 *   1. Implied sum < 100% num mercado (1X2 ou OU2.5) → arb intra-book grátis
 *   2. Cross-market: BTTS vs OU2.5 — implied(BTTS sim) e implied(Over 2.5) deveriam
 *      correlacionar; quando divergem >threshold = bug ou edge
 *   3. OU monotônico violado: implied(Over 3.5) > implied(Over 2.5) é impossível
 *      (mas só temos 2.5 hoje — placeholder pro dia que scraper publicar 3.5)
 *
 * Diferente de super-odd:
 *   super-odd: book A vs OUTROS books (cross-book outlier) → promo/erro
 *   bug-finder: book A consigo MESMO (intra-book inconsistency) → bug puro
 *
 * Env:
 *   BUG_FINDER_DISABLED=true             → desliga
 *   BUG_FINDER_MIN_ARB_PCT=0.5           → ignora arb <0.5% (ruído de rounding)
 *   BUG_FINDER_BTTS_OU_DIV=0.20          → divergência BTTS↔OU pra flag (default 20pp)
 *   BUG_FINDER_DM_COOLDOWN_MIN=120       → cooldown DM por (casa,jogo,bug_type)
 */

const _lastDmAt = require('./dm-cooldown-store').map('book_bug');

function _impliedFromOdd(o) {
  const v = parseFloat(o);
  return Number.isFinite(v) && v > 1 ? 1 / v : null;
}

function _round(n, d = 4) {
  if (!Number.isFinite(n)) return null;
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

/**
 * Detecta arb 1X2 dentro do mesmo book.
 * Retorna {bug:'arb_1x2', impliedSum, profitPct, casa, ...} ou null.
 */
function detect1x2Arb(casa, jogoId, mercados, opts = {}) {
  const m = mercados?.['1x2'] || mercados?.['1X2'];
  if (!m) return null;
  const oH = parseFloat(m['1'] ?? m.home ?? m.h);
  const oD = parseFloat(m['x'] ?? m.X ?? m.draw ?? m.d);
  const oA = parseFloat(m['2'] ?? m.away ?? m.a);
  if (![oH, oD, oA].every(v => Number.isFinite(v) && v > 1)) return null;
  const sum = (1 / oH) + (1 / oD) + (1 / oA);
  const minArb = parseFloat(opts.minArbPct ?? process.env.BUG_FINDER_MIN_ARB_PCT ?? '0.5') / 100;
  if (sum >= 1 - minArb) return null;
  const profitPct = +((1 / sum - 1) * 100).toFixed(3);
  return {
    bug: 'arb_1x2', casa, jogoId,
    odds: { h: oH, d: oD, a: oA },
    impliedSum: _round(sum, 4),
    impliedPct: _round(sum * 100, 2),
    profitPct,
  };
}

/**
 * Detecta arb OU 2.5 dentro do mesmo book (over+under implied <1).
 */
function detectOuArb(casa, jogoId, mercados, opts = {}) {
  const ou = mercados?.['over-under'] ?? mercados?.['over_under'] ?? mercados?.ou;
  if (!ou || typeof ou !== 'object') return null;
  const oOver = parseFloat(ou.over);
  const oUnder = parseFloat(ou.under);
  if (![oOver, oUnder].every(v => Number.isFinite(v) && v > 1)) return null;
  const sum = (1 / oOver) + (1 / oUnder);
  const minArb = parseFloat(opts.minArbPct ?? process.env.BUG_FINDER_MIN_ARB_PCT ?? '0.5') / 100;
  if (sum >= 1 - minArb) return null;
  const profitPct = +((1 / sum - 1) * 100).toFixed(3);
  return {
    bug: 'arb_ou25', casa, jogoId,
    odds: { over: oOver, under: oUnder },
    impliedSum: _round(sum, 4),
    impliedPct: _round(sum * 100, 2),
    profitPct,
  };
}

/**
 * Detecta arb BTTS dentro do mesmo book.
 */
function detectBttsArb(casa, jogoId, mercados, opts = {}) {
  const b = mercados?.btts;
  if (!b || typeof b !== 'object') return null;
  const oYes = parseFloat(b.sim ?? b.yes);
  const oNo = parseFloat(b.nao ?? b.no);
  if (![oYes, oNo].every(v => Number.isFinite(v) && v > 1)) return null;
  const sum = (1 / oYes) + (1 / oNo);
  const minArb = parseFloat(opts.minArbPct ?? process.env.BUG_FINDER_MIN_ARB_PCT ?? '0.5') / 100;
  if (sum >= 1 - minArb) return null;
  const profitPct = +((1 / sum - 1) * 100).toFixed(3);
  return {
    bug: 'arb_btts', casa, jogoId,
    odds: { yes: oYes, no: oNo },
    impliedSum: _round(sum, 4),
    impliedPct: _round(sum * 100, 2),
    profitPct,
  };
}

/**
 * Detecta divergência BTTS vs OU2.5 (mesmo book).
 *
 * Heurística: P(over 2.5) e P(BTTS sim) devem ser próximos em magnitude pra ligas
 * típicas — empate europeu mostra correlação ~0.85. Quando divergem em mais de
 * BUG_FINDER_BTTS_OU_DIV (default 0.20 = 20pp absolute), o book provavelmente
 * tem bug em UM dos dois mercados.
 *
 * NÃO é bug puro como arb intra-book — é heurística de inconsistência. Útil pra
 * descobrir qual mercado errar (se BTTS=80% mas Over=40%, alguma coisa tá errada).
 */
function detectBttsOuDivergence(casa, jogoId, mercados, opts = {}) {
  const ou = mercados?.['over-under'] ?? mercados?.['over_under'] ?? mercados?.ou;
  const b = mercados?.btts;
  if (!ou || !b) return null;
  const oOver = parseFloat(ou.over), oUnder = parseFloat(ou.under);
  const oYes = parseFloat(b.sim ?? b.yes), oNo = parseFloat(b.nao ?? b.no);
  if (![oOver, oUnder, oYes, oNo].every(v => Number.isFinite(v) && v > 1)) return null;
  // Devig: extrai P "verdadeira" multiplicativa
  const sumOu = (1 / oOver) + (1 / oUnder);
  const sumBtts = (1 / oYes) + (1 / oNo);
  const pOver = (1 / oOver) / sumOu;
  const pBtts = (1 / oYes) / sumBtts;
  const diff = Math.abs(pOver - pBtts);
  const threshold = parseFloat(opts.divThreshold ?? process.env.BUG_FINDER_BTTS_OU_DIV ?? '0.20');
  if (diff < threshold) return null;
  // Se BTTS muito maior que Over → BTTS odd Yes baixa demais (book errou Yes)
  // Se Over muito maior que BTTS → Over odd baixa demais (book errou Over)
  const culprit = pBtts > pOver ? 'btts_yes_too_low' : 'over_25_too_low';
  return {
    bug: 'btts_ou_divergence', casa, jogoId,
    pOverDevig: _round(pOver, 4),
    pBttsDevig: _round(pBtts, 4),
    divPp: _round(diff * 100, 2),
    odds: { over: oOver, under: oUnder, btts_yes: oYes, btts_no: oNo },
    culprit,
  };
}

// Ring buffer pra histórico de BR mediana per (sport, matchKey, side).
// Usado pelo detectPinVsBrLag — diferente de stale-line per-book ring buffer.
const _brMedianBuf = new Map();
const _BR_BUF_MAX = 32;

// 2026-05-06 FIX: TTL eviction. Buf crescia monotônico ~14k chaves/semana.
const _BUF_TTL_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [k, buf] of _brMedianBuf) {
    const last = buf[buf.length - 1];
    if (!last || (now - last.ts) > _BUF_TTL_MS) _brMedianBuf.delete(k);
  }
}, 60 * 60 * 1000).unref();

function _trackBrMedian(sport, matchKey, side, median, ts = Date.now()) {
  const k = `${sport}|${matchKey}|${side}`;
  const buf = _brMedianBuf.get(k) || [];
  buf.push({ ts, odd: Number(median) });
  while (buf.length > _BR_BUF_MAX) buf.shift();
  _brMedianBuf.set(k, buf);
}

function _getOldBrMedian(sport, matchKey, side, minMinutesAgo = 15) {
  const k = `${sport}|${matchKey}|${side}`;
  const buf = _brMedianBuf.get(k);
  if (!buf || buf.length < 2) return null;
  const cutoff = Date.now() - minMinutesAgo * 60 * 1000;
  const candidates = buf.filter(e => e.ts <= cutoff);
  if (!candidates.length) return null;
  return candidates[candidates.length - 1].odd;
}

function _median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Detecta lag direcional Pinnacle vs BR mediana.
 *
 * Sinal: Pinnacle moveu >X% em ~15min mas BR mediana ficou estagnada (<Y%).
 * Significado: sharp money entrou em Pinnacle mas BR consensus não acompanhou
 * → todas casas BR estão pagando preço defasado naquele lado.
 * Ação: apostar no lado que ficou overpaying na BR (lado oposto à direção
 * que Pinnacle moveu — se Pinnacle baixou home, o lado away/draw da BR ficou
 * relativamente caro).
 *
 * Atualiza ring buffer em-memória per call (precisa ser chamado regularmente
 * no mesmo processo).
 *
 * @param {object} args
 * @param {string} args.sport
 * @param {string} args.team1, args.team2
 * @param {string} args.side
 * @param {number} args.pinOdd      — Pinnacle current
 * @param {number[]} args.brOdds    — BR books current odds (sem Pinnacle)
 * @param {object} [opts]
 * @returns {object|null} evento ou null
 */
function detectPinVsBrLag({ sport, team1, team2, side, pinOdd, brOdds }, opts = {}) {
  if (/^(1|true|yes)$/i.test(String(process.env.PIN_VS_BR_LAG_DISABLED || ''))) return null;
  const pinNum = parseFloat(pinOdd);
  if (!Number.isFinite(pinNum) || pinNum <= 1) return null;
  if (!Array.isArray(brOdds) || brOdds.length < 3) return null;
  const brMedNow = _median(brOdds.filter(o => Number.isFinite(o) && o > 1));
  if (!brMedNow) return null;
  const matchKey = [team1, team2].map(s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')).sort().join('-');
  // Track BOTH histories. Pinnacle vai pro mesmo ring do stale-line via _track,
  // mas aqui usamos buf separado pra BR mediana.
  _trackBrMedian(sport, matchKey, side, brMedNow);
  const histMin = parseInt(opts.histMin ?? process.env.PIN_VS_BR_LAG_HIST_MIN ?? '15', 10);
  const minPinMove = parseFloat(opts.minPinMovePct ?? process.env.PIN_VS_BR_LAG_PIN_MOVE ?? '3');
  const maxBrMove = parseFloat(opts.maxBrMovePct ?? process.env.PIN_VS_BR_LAG_BR_MAX ?? '1');
  // Necessitamos pinOld via stale-line ring buffer (compartilhado).
  // Caller passa pinOld diretamente quando disponível (mais limpo).
  const pinOld = parseFloat(opts.pinOld);
  if (!Number.isFinite(pinOld) || pinOld <= 1) return null;
  const brMedOld = _getOldBrMedian(sport, matchKey, side, histMin);
  if (!Number.isFinite(brMedOld) || brMedOld <= 1) return null;
  const pinDeltaPct = (pinNum / pinOld - 1) * 100;
  const brDeltaPct = (brMedNow / brMedOld - 1) * 100;
  if (Math.abs(pinDeltaPct) < minPinMove) return null;
  if (Math.abs(brDeltaPct) > maxBrMove) return null;
  // Sinais opostos seriam ainda mais fortes (BR moveu na direção CONTRÁRIA),
  // mas exigir só |brDelta| < maxBr é suficiente pra capturar lag.
  return {
    bug: 'pin_vs_br_lag', casa: 'br_block', sport, matchKey,
    matchLabel: `${team1} vs ${team2}`, side,
    pinOld: _round(pinOld, 3), pinNew: _round(pinNum, 3),
    pinDeltaPct: _round(pinDeltaPct, 2),
    brMedOld: _round(brMedOld, 3), brMedNew: _round(brMedNow, 3),
    brDeltaPct: _round(brDeltaPct, 2),
    histMin,
    // Direção: se Pinnacle subiu (lado virou underdog), BR deveria subir tb;
    // como não subiu, BR está pagando preço antigo MENOR que devido → BAD pra apostar
    // neste lado (overrated still). Inverso: Pinnacle baixou → este lado favorito,
    // BR pagando preço alto = oportunidade.
    advice: pinDeltaPct < 0 ? 'apostar_neste_lado' : 'evitar_neste_lado_BR',
  };
}

/**
 * Detecta velocidade anômala num lado de mercado por (casa, jogo) ao longo
 * de múltiplos snapshots. Sharp money ou erro de scraper podem mover odd
 * >5% em 15min na mesma casa BR — diferente de movimento Pinnacle (lento).
 *
 * @param {Array<{casa_slug, jogo_id, mercados, coletado_em}>} snapshots — ordenados ASC por coletado_em
 * @param {object} opts
 * @returns {Array<eventos>}
 */
function detectBrVelocity(snapshots, opts = {}) {
  if (/^(1|true|yes)$/i.test(String(process.env.BUG_FINDER_DISABLED || ''))) return [];
  if (!Array.isArray(snapshots) || snapshots.length < 2) return [];
  const minDeltaPct = parseFloat(opts.minDeltaPct ?? process.env.BR_VELOCITY_MIN_PCT ?? '5');
  const maxWindowMin = parseInt(opts.maxWindowMin ?? process.env.BR_VELOCITY_WINDOW_MIN ?? '15', 10);
  const minOdd = parseFloat(opts.minOdd ?? '1.30'); // ignora favoritos extremos (movimento %abs significa pouco)
  // Group por (casa, jogo)
  const groups = new Map();
  for (const s of snapshots) {
    const k = `${s.casa_slug}|${s.jogo_id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const events = [];
  // Estrutura sides genérica: market+side+odd-extractor
  const SIDES = [
    { market: '1x2', side: 'h', get: m => parseFloat(m?.['1x2']?.['1']) },
    { market: '1x2', side: 'd', get: m => parseFloat(m?.['1x2']?.['x']) },
    { market: '1x2', side: 'a', get: m => parseFloat(m?.['1x2']?.['2']) },
    { market: 'over-under', side: 'over', get: m => parseFloat(m?.['over-under']?.over) },
    { market: 'over-under', side: 'under', get: m => parseFloat(m?.['over-under']?.under) },
    { market: 'btts', side: 'sim', get: m => parseFloat(m?.btts?.sim) },
    { market: 'btts', side: 'nao', get: m => parseFloat(m?.btts?.nao) },
  ];
  for (const [k, list] of groups) {
    list.sort((a, b) => new Date(a.coletado_em) - new Date(b.coletado_em));
    if (list.length < 2) continue;
    const [casa, jogoId] = k.split('|');
    for (const sd of SIDES) {
      // Acha primeiro e último com odd válida
      const valid = list
        .map(s => ({ ts: new Date(s.coletado_em).getTime(), odd: sd.get(s.mercados) }))
        .filter(x => Number.isFinite(x.odd) && x.odd >= minOdd);
      if (valid.length < 2) continue;
      const first = valid[0], last = valid[valid.length - 1];
      const windowMin = (last.ts - first.ts) / 60000;
      if (windowMin > maxWindowMin || windowMin < 1) continue;
      const deltaPct = ((last.odd - first.odd) / first.odd) * 100;
      if (Math.abs(deltaPct) < minDeltaPct) continue;
      events.push({
        bug: 'br_velocity', casa, jogoId,
        market: sd.market, side: sd.side,
        oldOdd: _round(first.odd, 3), newOdd: _round(last.odd, 3),
        deltaPct: _round(deltaPct, 2),
        windowMin: _round(windowMin, 1),
        direction: deltaPct > 0 ? 'up' : 'down',
      });
    }
  }
  return events;
}

/**
 * Roda todos detectores num snapshot único.
 */
function findBugsInSnapshot({ casa_slug, jogo_id, mercados }, opts = {}) {
  if (/^(1|true|yes)$/i.test(String(process.env.BUG_FINDER_DISABLED || ''))) return [];
  if (!mercados) return [];
  const bugs = [];
  const detectors = [detect1x2Arb, detectOuArb, detectBttsArb, detectBttsOuDivergence];
  for (const fn of detectors) {
    try {
      const evt = fn(casa_slug, jogo_id, mercados, opts);
      if (evt) bugs.push(evt);
    } catch (_) {}
  }
  return bugs;
}

/**
 * Cooldown DM por (casa, jogo, bug_type).
 */
function shouldDm(casa, jogoId, bugType, cooldownMs = null) {
  const cd = cooldownMs ?? (parseInt(process.env.BUG_FINDER_DM_COOLDOWN_MIN || '120', 10) * 60 * 1000);
  const k = `${casa}|${jogoId}|${bugType}`;
  if (_lastDmAt.size > 1000) {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const [key, ts] of _lastDmAt) if (ts < cutoff) _lastDmAt.delete(key);
  }
  const last = _lastDmAt.get(k) || 0;
  if (Date.now() - last < cd) return false;
  _lastDmAt.set(k, Date.now());
  return true;
}

/**
 * Persistir em book_bug_events (schema criado via migration).
 * Best-effort — silencia se tabela não existir.
 */
function persistEvent(db, evt) {
  if (!db || !evt) return;
  try {
    db.prepare(`
      INSERT INTO book_bug_events (casa, jogo_id, bug_type, payload_json)
      VALUES (?, ?, ?, ?)
    `).run(evt.casa, evt.jogoId, evt.bug, JSON.stringify(evt));
  } catch (_) {}
}

function getRecentEvents(db, opts = {}) {
  if (!db) return [];
  const hours = opts.hours || 24;
  const casa = opts.casa || null;
  const conds = [`detected_at >= datetime('now', '-${hours} hours')`];
  const params = [];
  if (casa) { conds.push('casa = ?'); params.push(casa); }
  try {
    return db.prepare(`
      SELECT * FROM book_bug_events
      WHERE ${conds.join(' AND ')}
      ORDER BY detected_at DESC
      LIMIT 200
    `).all(...params);
  } catch (_) { return []; }
}

module.exports = {
  detect1x2Arb,
  detectOuArb,
  detectBttsArb,
  detectBttsOuDivergence,
  detectBrVelocity,
  detectPinVsBrLag,
  findBugsInSnapshot,
  shouldDm,
  persistEvent,
  getRecentEvents,
};
