// Shadow dashboard metrics. Pure functions over normalized rows:
//   { sport, result, odds, closeOdds, clvPct, pModel, isLive, source, matchKey, ... }
// Loaded by /dashboard (window.ShadowMetrics) and by tests (module.exports).
(function () {
  'use strict';

  const num = (v) => (v == null || v === '' ? null : (Number.isFinite(+v) ? +v : null));
  const isSettled = (r) => r.result === 'win' || r.result === 'loss';
  // Stakes arrive as 1, "1" or "1.5u".
  const units = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : null; };

  // Profit in units for one tip: null while pending or when the stake is unknown.
  function unitProfit(r) {
    const stake = units(r.stake), odds = num(r.odds);
    if (stake == null) return null;
    if (r.result === 'win') return odds > 1 ? stake * (odds - 1) : null;
    if (r.result === 'loss') return -stake;
    if (r.result === 'void' || r.result === 'push') return 0;
    return null;
  }

  // Pending tips carry closeOdds = emission odd and live tips have no comparable close,
  // so CLV is only meaningful on settled pre-match rows.
  function clvEligible(r, opts) {
    if (!isSettled(r) || r.isLive || r.clvPct == null) return false;
    return !(opts.clvExcludeSource && opts.clvExcludeSource(r.source || ''));
  }

  function withClv(r) {
    const odds = num(r.odds), close = num(r.closeOdds);
    const clvPct = odds > 1 && close > 1 ? (odds / close - 1) * 100 : null;
    return { ...r, clvPct };
  }

  function summarize(rows, opts = {}) {
    const s = { n: 0, settled: 0, wins: 0, losses: 0, voids: 0, pending: 0, matches: 0,
      roiPct: null, evDeclPct: null, clvPct: null, clvN: 0, profitU: null, stakedU: 0 };
    let pl = 0, ev = 0, evN = 0, clv = 0, profitU = 0, profitN = 0;
    const keys = new Set();
    for (const r of rows) {
      s.n++;
      if (r.matchKey) keys.add(r.matchKey);
      const odds = num(r.odds);
      if (r.result === 'win') { s.wins++; pl += odds - 1; }
      else if (r.result === 'loss') { s.losses++; pl -= 1; }
      else if (r.result === 'void' || r.result === 'push') s.voids++;
      else s.pending++;
      if (isSettled(r)) {
        const p = num(r.pModel);
        if (p != null && p > 0 && p < 1 && odds > 1) { ev += p * odds - 1; evN++; }
      }
      if (clvEligible(r, opts)) { clv += r.clvPct; s.clvN++; }
      const pu = isSettled(r) ? unitProfit(r) : null;
      if (pu != null) { profitU += pu; profitN++; s.stakedU += units(r.stake); }
    }
    s.settled = s.wins + s.losses;
    s.matches = keys.size;
    if (s.settled) s.roiPct = (pl / s.settled) * 100;
    if (evN) s.evDeclPct = (ev / evN) * 100;
    if (s.clvN) s.clvPct = clv / s.clvN;
    if (profitN) s.profitU = profitU;
    return s;
  }

  function groupBy(rows, keyFn, opts) {
    const m = new Map();
    for (const r of rows) {
      const k = keyFn(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return [...m].map(([key, rs]) => ({ key, ...summarize(rs, opts) })).sort((a, b) => b.n - a.n);
  }

  function oddsBucket(odds) {
    const o = num(odds);
    if (o == null) return '?';
    if (o < 1.6) return '<1.6';
    if (o < 2) return '1.6-2';
    if (o < 2.5) return '2-2.5';
    if (o < 4) return '2.5-4';
    return '>4';
  }

  // The winner of the game (or the draw) is a "Tips" bet even when it was recorded as a market tip.
  const isWinnerBet = (r) => r.market === 'ML' || r.market === 'draw';

  const normSport = (s) => (s === 'cs2' ? 'cs' : s || '?');

  // A close captured within minutes of the emission is the emission odd itself (the capture
  // job never saw a later line), not a closing price.
  const STALE_CLOSE_MS = 10 * 60 * 1000;
  function closeOf(t) {
    const sent = Date.parse(String(t.sent_at || '').replace(' ', 'T') + 'Z');
    const cap = Date.parse(String(t.clv_captured_at || '').replace(' ', 'T') + 'Z');
    if (Number.isFinite(sent) && Number.isFinite(cap) && cap - sent < STALE_CLOSE_MS) return null;
    return num(t.clv_odds);
  }

  function normTip(t) {
    return withClv({
      raw: t,
      id: t.id,
      sport: normSport(t.sport),
      at: t.sent_at,
      startAt: t.match_start_at || null,
      result: t.result || null,
      odds: num(t.odds),
      closeOdds: closeOf(t),
      pModel: num(t.model_p_pick),
      isLive: !!t.is_live,
      source: t.model_label || '?',
      market: t.market_type || 'ML',
      confidence: t.confidence || '?',
      stake: units(t.stake),
      game: t.participant1 && t.participant2 ? `${t.participant1} x ${t.participant2}` : t.event_name,
      league: t.event_name,
      pick: t.tip_participant,
      matchKey: String(t.match_id || 'id:' + t.id).split('::')[0],
    });
  }

  function normMt(t) {
    return {
      raw: t,
      id: t.id,
      sport: normSport(t.sport),
      at: t.created_at,
      startAt: t.match_start_at || null,
      result: t.result || null,
      odds: num(t.odd),
      closeOdds: num(t.close_odd),
      clvPct: num(t.clv_pct),
      pModel: num(t.p_model),
      isLive: !!t.is_live,
      source: t.model_version || '?',
      market: t.market || '?',
      side: t.side || '',
      confidence: '—',
      game: `${t.team1} x ${t.team2}`,
      league: t.league,
      pick: t.label || `${t.market} ${t.line == null ? '' : t.line} ${t.side}`,
      stake: units(t.stake_units),
      matchKey: [t.sport, t.team1, t.team2].join('|'),
    };
  }

  // Declared EV of one tip (pending too), from the model probability and the odd taken.
  function evPct(r) {
    const p = num(r.pModel);
    const odds = num(r.odds);
    return p != null && p > 0 && p < 1 && odds > 1 ? (p * odds - 1) * 100 : null;
  }

  const M = { summarize, groupBy, oddsBucket, withClv, normTip, normMt, isWinnerBet, unitProfit, evPct };
  if (typeof module !== 'undefined' && module.exports) module.exports = M;
  else window.ShadowMetrics = M;
})();
