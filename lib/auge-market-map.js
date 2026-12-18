'use strict';

/**
 * auge-market-map.js — turns a queued auto-bet request into the auge market title and selection the bettor clicks.
 *
 * Recon 2026-12-17 (auge.bet logged out, Betby sportsbook at /sportsbook; list view + event pages), cross-checked
 * with the Betby market ids in betby_odds (lib/betby-markets). Titles exactly as rendered (pt-PT Betby strings):
 *   CS2       Vencedor [1|2] · Handicap de mapa [(-1.5) 1 | (1.5) 2] · Total de mapas [Mais De 2.5 | Menos De 2.5]
 *             (event page "Partida" tab only) · Mapa N - vencedor · Mapa N - ronda handicap [(3.5) 1 | (-3.5) 2]
 *             · Mapa N - total de rondas [mais de 21.5 | menos de 21.5] · Handicap de rondas · Total de rondas
 *   Valorant  same titles as CS2 (Vencedor, Handicap de mapa, Total de mapas, Mapa N - vencedor/ronda handicap/
 *             total de rondas, Handicap de rondas, Total de rondas)
 *   LoL       Vencedor · Handicap de mapa · Mapa N - vencedor · Total de mapas · Mapa N - barão 1
 *   Dota 2    Vencedor · Handicap de mapa · Total de mapas · Mapa N - vencedor · Mapa N - kill handicap
 *             · Mapa N - total de kills (per map only: the "Partida" tab has no match total kills)
 *   Football  1x2 [1 | empate | 2] (no 2-way winner) · Hipótese dupla · Total [mais de 3.5 | menos de 3.5;
 *             quarter lines like 4 too] · Handicap [(-1.5) 1 | (1.5) 2] · 1º parte - total · 1º parte - handicap
 *   Tennis    Vencedor · Set 1 - vencedor · Total de jogos [mais de 20.5] · Handicap de jogo [(4.5) 1 | (-4.5) 2]
 *             · Set handicap [(1.5) 1] · Total de sets
 *   Basket    Vencedor (incl. prolongamento) · Total (incl. prolongamento) · Handicap (incl. prolongamento)
 *   MMA, darts, snooker, table tennis: not opened in the browser; betby_odds shows "Vencedor" (Betby 186) for all.
 *             MMA events also carry a 3-way 1X2 (Betby 1): only the 2-way "Vencedor" is mapped, since a draw
 *             settles the two differently.
 * Lines: an auge handicap label is the line from that selection's own side. Our scanners mostly emit the same
 * (odds-markets esports, tennis games/sets, cs/valorant rounds), so `line` passes through.
 * Exception: lib/football-mt-scanner.js stores the HOME line on both sides (settle in lib/market-tips-shadow relies
 * on it), so a football away handicap is sent as -line. Totals show the line once for both sides.
 *
 * Orientation: `selection` 'home'/'away' means OUR team1/team2 (request.team1/team2). The bettor finds the auge
 * event and swaps when auge lists the teams the other way round.
 *
 * null → the bettor rejects the bet as unsupported_market: markets auge does not offer, markets whose map/period
 * the request cannot name (dota totalKills is per map on auge, the request has no map number), and markets not
 * seen in the recon (basket quarters, tennis aces/tiebreak, btts, double chance). Basket total/handicap market tips
 * are left out on purpose (user decision 2026-12-17: rough margin model, inflated EV), so they reject too.
 */

const WINNER = 'winner';
const TOTAL = 'total';
const HANDICAP = 'handicap';

const ESPORTS = new Set(['cs', 'lol', 'dota2', 'valorant']);
const WINNER_SPORTS = new Set([...ESPORTS, 'tennis', 'mma', 'darts', 'snooker', 'tabletennis']);

const SIDE = {
  t1: 'home', team1: 'home', home: 'home', h: 'home',
  t2: 'away', team2: 'away', away: 'away', a: 'away',
  d: 'draw', draw: 'draw',
  over: 'over', under: 'under',
};

const FOOTBALL_1X2 = new Set(['ML', '1X2_H', '1X2_D', '1X2_A']);

function matchWinner(sport, marketId) {
  if (sport === 'football') return FOOTBALL_1X2.has(marketId) ? { market: '1x2', kind: WINNER, draw: true } : null;
  if (marketId !== 'ML') return null;
  if (sport === 'basket') return { market: 'Vencedor (incl. prolongamento)', kind: WINNER };
  return WINNER_SPORTS.has(sport) ? { market: 'Vencedor', kind: WINNER } : null;
}

// Dota's map hook sends marketId 'MAP_WINNER'; the map number then lives only in the tip's market_type.
function mapWinner(sport, marketId, marketType) {
  if (!ESPORTS.has(sport)) return null;
  const m = /^MAP(\d)_WINNER$/.exec(marketId) || (marketId === 'MAP_WINNER' && /^MAP(\d)_WINNER$/.exec(marketType));
  if (!m) return null;
  const n = Number(m[1]);
  return { market: `Mapa ${n} - vencedor`, kind: WINNER, period: n };
}

function perMapRounds(sport, marketId) {
  if (sport !== 'cs' && sport !== 'valorant') return null;
  const m = /^(total|handicap)_rounds_map(\d)$/.exec(marketId);
  if (!m) return null;
  const n = Number(m[2]);
  return m[1] === 'total'
    ? { market: `Mapa ${n} - total de rondas`, kind: TOTAL, period: n }
    : { market: `Mapa ${n} - ronda handicap`, kind: HANDICAP, period: n };
}

// Market tips: keyed by our scanner market key, then sport (the same key means maps in esports). Basket is absent:
// its market tips stay out of real auto-bet (user decision 2026-12-17); auge titles them "Total/Handicap (incl.
// prolongamento)".
const MT = {
  total: { cs: 'Total de mapas', lol: 'Total de mapas', dota2: 'Total de mapas', valorant: 'Total de mapas' },
  totals: { football: 'Total' },
  '1h_totals': { football: '1º parte - total' },
  totalGames: { tennis: 'Total de jogos' },
  handicap: { cs: 'Handicap de mapa', lol: 'Handicap de mapa', dota2: 'Handicap de mapa', valorant: 'Handicap de mapa',
    football: 'Handicap' },
  handicapGames: { tennis: 'Handicap de jogo' },
  handicapSets: { tennis: 'Set handicap' },
};
const MT_KIND = {
  total: TOTAL, totals: TOTAL, '1h_totals': TOTAL, totalGames: TOTAL,
  handicap: HANDICAP, handicapGames: HANDICAP, handicapSets: HANDICAP,
};

function marketTip(sport, marketId) {
  const market = MT[marketId]?.[sport];
  if (!market) return null;
  return { market, kind: MT_KIND[marketId], homeLine: sport === 'football' && marketId === 'handicap' };
}

function resolveMarket(request) {
  const { sport, marketId, marketType } = request;
  return matchWinner(sport, marketId) || mapWinner(sport, marketId, marketType)
    || perMapRounds(sport, marketId) || marketTip(sport, marketId);
}

function toAugeSelection(request) {
  const spec = resolveMarket(request);
  if (!spec) return null;
  const selection = SIDE[String(request.side)];
  const line = request.line == null ? null : Number(request.line);
  if (spec.kind === WINNER) {
    const ok = selection === 'home' || selection === 'away' || (selection === 'draw' && spec.draw);
    if (!ok) return null;
    return { market: spec.market, selection, line: null, period: spec.period ?? null };
  }
  if (!Number.isFinite(line)) return null;
  const sides = spec.kind === TOTAL ? ['over', 'under'] : ['home', 'away'];
  if (!sides.includes(selection)) return null;
  // 0 - line, not -line: a level (0) handicap must stay 0, not -0.
  const sideLine = spec.homeLine && selection === 'away' ? 0 - line : line;
  return { market: spec.market, selection, line: sideLine, period: spec.period ?? null };
}

module.exports = { toAugeSelection };
