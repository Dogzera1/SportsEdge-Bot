'use strict';

/**
 * lib/mt-tier-classifier.js — classify (sport, league) into tier buckets
 * pra MT stake adjustments + audit/reporting.
 *
 * Source dos patterns:
 *   - Audit 2026-05-04 (mt-shadow-by-league): tier patterns per sport
 *   - Memory project_tennis_segment_round (round/segment classification)
 *   - Tennis-tier.js (existing)
 *
 * Use:
 *   const tier = classifyTier('tennis', 'ATP Madrid - R3');
 *   const mult = getTierStakeMult('tennis', tier);
 *
 * Diferente de lib/league-tier (canônica 1/2/3) porque os buckets são mais
 * finos (round de tennis, ligas de football peeled, intl vs franchised) e são
 * chave de TIER_DEFAULT_MULT / <SPORT>_<TIER>_STAKE_MULT / shrink valorant-ml.
 * Todo sub-bucket com `bands` só vale dentro desses tiers canônicos (lib/league-tier): refina, nunca
 * contradiz ("Austrian Bundesliga" não vira top5, "ITF Rome" não vira masters). Valorant fica sem bands:
 * os alphas de shrink foram calibrados nestes buckets e a canônica não separa intl de franchised.
 */

const { getLeagueTier } = require('./league-tier');
const { canonicalSportKey } = require('./utils');

const TIER_PATTERNS = {
  tennis: [
    // Qualifier / R1 / R2 detected ANTES dos tiers de liga: audit 2026-05-04
    // mostrou early-round/quali underperform regardless of tier (high variance,
    // ranking gap unreliable, fitness desconhecido). \b protege contra falso
    // match em "R10"/"R128" (R128 fica fora — memo spec é r1|r2 literais).
    { tier: 'tier_quali_or_early', regex: /\bqualif|\bq[12]\b|\br[12]\b/i },
    { tier: 'tier1_slam', bands: [1], regex: /grand slam|wimbledon|roland|us open|australian open/i },
    { tier: 'tier1_masters', bands: [1], regex: /masters 1000|atp 1000|wta 1000|miami|indian wells|monte.?carlo|madrid|rome|cincinnati|paris|toronto|shanghai|beijing/i },
    { tier: 'tier2_500', bands: [2], regex: /atp 500|wta 500/i },
    { tier: 'tier3_250', bands: [2], regex: /atp 250|wta 250/i },
    { tier: 'tier4_challenger', bands: [3], regex: /challenger|cha\b/i },
    { tier: 'tier5_itf', bands: [3], regex: /itf/i },
  ],
  // Esports: `bands` = tiers canônicos (lib/league-tier) em que o sub-bucket
  // vale. O sub-bucket refina DENTRO do tier canônico, nunca o contradiz
  // (antes "LCK CL"/"LCK Challengers" casava ^lck → tier1_major e perdia o
  // tier2_regional documentado; "IEM X Open Qualifier" virava tier1_premier).
  lol: [
    { tier: 'tier0_intl', bands: [1], regex: /worlds|msi|first stand|mid.?season invitational|world championship|esports world cup|\bewc\b/i },
    { tier: 'tier1_major', bands: [1], regex: /./ },
    { tier: 'tier2_regional', bands: [2], regex: /cblol|ljl|lcl|lec champ|lcs challengers|lck cl|lck c|lpl academy/i },
    { tier: 'tier3_minor', regex: /circuito|nlc|nacl|las|north|prime|hitpoint/i },
  ],
  dota2: [
    { tier: 'tier0_intl', bands: [1], regex: /the international|ti[0-9]/i },
    { tier: 'tier1_dpc', bands: [1], regex: /dpc|major/i },
    { tier: 'tier2_qual', regex: /qualifier|tour/i },
  ],
  cs2: [
    { tier: 'tier0_major', bands: [1], regex: /major|iem.+(katowice|cologne)/i },
    { tier: 'tier1_premier', bands: [1], regex: /iem|esl pro|blast/i },
    { tier: 'tier2_secondary', bands: [2], regex: /cct|ec[srt]l|cct south|gamerlegion|esl challenger/i },
  ],
  football: [
    { tier: 'tier0_intl', bands: [1], regex: /champions league|world cup|euro/i },
    // La Liga peeled off antes do tier1_top5 — audit 2026-05-04 mostrou totals
    // -18% ROI n=20 hit 20%. Penalty stake aplicada via TIER_DEFAULT_MULT.
    { tier: 'tier1_la_liga', bands: [1], regex: /laliga|la liga/i },
    { tier: 'tier1_top5', bands: [1], regex: /premier|serie a$|bundesliga|ligue 1/i },
    { tier: 'tier1_brazil_a', bands: [1], regex: /brasileirao serie a$|brasileirão serie a/i },
    // Brasileirão B peeled off antes do tier2_second — audit 2026-05-04 mostrou
    // +42% ROI n=13 sharp money. Boost via TIER_DEFAULT_MULT.
    { tier: 'tier1_brazil_b', bands: [2], regex: /brasileirao serie b|brasileirão serie b/i },
    { tier: 'tier2_second', bands: [2], regex: /serie b|championship|2\. bundesliga|bundesliga 2/i },
    { tier: 'tier3_cup', regex: /copa|cup|libertadores|sudamericana/i },
  ],
  basket: [
    { tier: 'tier1_nba', bands: [1], regex: /^nba$/i },
    { tier: 'tier2_top', bands: [1], regex: /euroleague|wnba/i },
  ],
  valorant: [
    // 'Champions Tour 2026: Masters Toronto' and 'Valorant Champions 2026' fell through to tier_unknown.
    { tier: 'tier1_intl', regex: /vct.+masters|valorant.+masters|champions tour.+masters|vct.+champions(?!.+tour)|valorant\W+champions(?!\W*tour)/i },
    { tier: 'tier2_franchised', regex: /champions tour.+(americas|pacific|emea)|vct.+(americas|pacific|emea)/i },
    // Pinnacle drops the VCT name ('Valorant - Pacific Kickoff: SEA Qualifier'); VLR writes 'America Kickoff'.
    { tier: 'tier2_franchised', regex: /\b(americas?|pacific|emea) kickoff\b/i },
    { tier: 'tier2_franchised', regex: /^valorant - (americas?|pacific|emea) stage\b/i },
    { tier: 'tier3_challengers', regex: /challengers|vcl|ascension/i },
    { tier: 'tier4_game_changers', regex: /game changers/i },
  ],
};

const TIER_FALLBACK = {
  tennis: 'tier_unknown',
  lol: 'tier_unknown',
  dota2: 'tier_other',
  cs2: 'tier3_other',
  valorant: 'tier_unknown',
  football: 'tier4_lower',
  basket: 'tier3_other',
};

function classifyTier(sport, league) {
  sport = canonicalSportKey(sport); // tips store 'cs'; patterns/defaults are keyed 'cs2'
  const lg = String(league || '').trim();
  if (!lg) return 'tier_unknown';
  const patterns = TIER_PATTERNS[sport];
  if (!patterns) return 'tier_unknown';
  let canonTier = null;
  for (const p of patterns) {
    if (p.bands) {
      if (canonTier === null) canonTier = getLeagueTier(sport, lg);
      if (!p.bands.includes(canonTier)) continue;
    }
    if (p.regex.test(lg)) return p.tier;
  }
  return TIER_FALLBACK[sport] || 'tier_unknown';
}

/**
 * Stake multiplier por (sport, tier) baseado em ROI realizado audit.
 *
 * Defaults derivados do audit 2026-05-04 (60d window):
 *   - Tiers com ROI consistente positivo: boost 1.1-1.3
 *   - Tiers neutros: 1.0
 *   - Tiers com leak/variance: 0.5-0.8
 *
 * Override via env: <SPORT>_<TIER>_STAKE_MULT
 *   Ex: CS2_TIER2_SECONDARY_STAKE_MULT=1.3
 *       TENNIS_TIER4_CHALLENGER_STAKE_MULT=0.5
 */
const TIER_DEFAULT_MULT = {
  // CS2: tier2 secondary +63% ROI no audit (CCT/ESL Challenger SA com CLV+14%)
  'cs2|tier2_secondary': 1.3,
  // LoL: tier2 regional +26% ROI no audit (LCK CL especialmente)
  'lol|tier2_regional': 1.2,
  // Tennis: challenger +qualifier sangra (-25-80% leaks frequentes)
  'tennis|tier4_challenger': 0.6,
  // Tennis: quali/R1/R2 high variance + ranking unreliable → 50% stake
  'tennis|tier_quali_or_early': 0.5,
  // Football: tier1 top5 + brazil_a sharp; tier4_lower sangra
  'football|tier4_lower': 0.7,
  // Football: La Liga totals -18% ROI n=20 (audit 2026-05-04) — penalty stake
  'football|tier1_la_liga': 0.7,
  // Football: Brasileirão B +42% ROI n=13 (audit 2026-05-04) — boost stake
  'football|tier1_brazil_b': 1.15,
};

function getTierStakeMult(sport, tier) {
  if (!sport || !tier) return 1.0;
  sport = canonicalSportKey(sport); // 'cs' → 'cs2' (else CS never got its tier mult)
  const envKey = `${sport.toUpperCase()}_${tier.toUpperCase()}_STAKE_MULT`;
  const envVal = parseFloat(process.env[envKey]);
  if (Number.isFinite(envVal) && envVal > 0 && envVal <= 2.0) return envVal;
  const defaultMult = TIER_DEFAULT_MULT[`${sport}|${tier}`];
  return Number.isFinite(defaultMult) ? defaultMult : 1.0;
}

/**
 * EV cap por sport (MT path) — defaults baseados em calibration gap audit:
 *   - EV >30% mostrou gap +40-115pp (modelo broken)
 *   - Cap nesta faixa rejeita tips marginais.
 *
 * Override: <SPORT>_MT_EV_MAX (number) ou <SPORT>_MT_EV_MAX_DISABLED=true
 */
// Tips gravam sport='cs'; os defaults usam 'cs2' → normaliza antes do lookup.
const EV_MAX_DEFAULTS = {
  tennis: 25,
  lol: 20,
  cs2: 20,
  football: 20,
  dota2: 20,
  valorant: 20,
  basket: 25,
  mma: 30,
};

function getEvMaxCap(sport) {
  if (!sport) return Infinity;
  const upKey = String(sport).toUpperCase();
  if (/^(1|true|yes)$/i.test(String(process.env[`${upKey}_MT_EV_MAX_DISABLED`] || ''))) return Infinity;
  const env = parseFloat(process.env[`${upKey}_MT_EV_MAX`]);
  if (Number.isFinite(env) && env > 0) return env;
  return EV_MAX_DEFAULTS[canonicalSportKey(sport)] ?? 30;
}

module.exports = {
  classifyTier,
  getTierStakeMult,
  getEvMaxCap,
  TIER_PATTERNS,
  TIER_DEFAULT_MULT,
  EV_MAX_DEFAULTS,
};
