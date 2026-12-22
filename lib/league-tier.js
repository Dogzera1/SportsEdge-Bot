'use strict';

/**
 * league-tier.js — Resolver de tier centralizado por (sport, league).
 *
 * Tier semantics: 1 = top, 2 = mid, 3 = obscuro/early-stage.
 * Usado por leak guards (MT CLV/ROI), bucket gates e outros agregadores
 * que precisam detectar leak em sample agregado por tier mesmo quando
 * sample por liga individual é insuficiente.
 *
 * Estende esports leagueTier (lib/esports-runtime-features.js) para
 * tennis/football/basket/mma com regex baseado em backtest histórico.
 */

// Esports: reutiliza heurística existente, normalizando para 1=top.
function _esportsTier(league) {
  // Riot/PandaScore slugs chegam como "lck_challengers_league" / "first_stand":
  // '_' é word char, então sem normalizar \bchallengers\b não casava e o slug
  // caía em /lck/ tier 1.
  const l = String(league || '').toLowerCase().replace(/[_\-.]+/g, ' ');
  // 2026-05-21: tier 2 PRECEDÊNCIA pra "challenger(s)" — bug discovered:
  // "LCK Challengers League" matchava /lck/ tier 1 ANTES de avaliar tier 2,
  // classificando feeder league como top. Audit P0: Kiwoom DRX Challengers
  // (LCK CL) @ 2.16 perdeu em LoL AI; com LOL_AI_TIER1_ONLY=true bug deixava
  // passar. Cross-sport: aplica pra qualquer "X Challengers/Challenger League"
  // (EU Challengers, EU Masters etc — todas feeder). Mirror do fix football
  // 2026-05-08 que reordena tier 2 antes de tier 1.
  // "LCK CL 2025 Kickoff" (abreviação real do feed) não tem a palavra challengers.
  // 2026-12-08: circuitos de acesso de organizadores tier 1 também são tier 2:
  // "BLAST Premier Rising Event" casava "blast premier" (tier 1), DreamLeague
  // Division 2 e VCT Ascension casariam dreamleague/vct abaixo.
  if (/\bchallengers?\b|academy|game changers|\blck cl\b|\bblast (?:premier )?rising\b|\bdreamleague division 2\b|\bascension\b/.test(l)) return 2;
  // Qualifier/RMR de evento tier 1 ("IEM Dallas Open Qualifier", "Road To The
  // International - Regional Qualifiers", "Major ... RMR") = times de fora do
  // evento principal → tier 2, nunca tier 1. "Qualifying Series" da LCP fica
  // tier 1 (disputada pelos próprios times da LCP).
  const qualifierOfTier1 = /\bqualifiers?\b|\brmr\b/.test(l);
  // CS/Dota Major é tier 1 (regra do antigo CS_TIER1_RE do bot.js). Cidade-sede
  // (Austin/Rio/Paris...) não entra: "Austin LAN" casava tier 1 no regex antigo.
  if (/\bmajor\b/.test(l)) return qualifierOfTier1 ? 2 : 1;
  // Top: ligas regulares globais + Worlds/Majors + IEM/Blast Premier
  // 2026-05-11: adicionado "champions tour" (formato VCT Americas/EMEA/Pacific
  // dos feeds: "Valorant - Champions Tour: Americas") + "vct (americas|emea|
  // pacific|china)" — antes caía em tier 3 mascarando ROI tier-1 em audit.
  // 2026-05-15 (Sprint 2 unification): sync com lib/esports-runtime-features
  // — adicionado \biem\b (catch IEM cities futuros), \bewc\b + esports world
  //  cup, blast (world|fall|spring) sem "final". NÃO adicionado "esl pro
  //  league" (canonical test mantém ESL Pro como tier2 — discrepancy
  //  intencional vs runtime-feat que tratava como tier1 erroneamente).
  // 2026-12-08: siglas curtas com \b ("LPLOL" português casava /lpl/); LCP
  // (Pacific) e LTA (Americas) são ligas principais Riot desde 2025 com vaga
  // direta em MSI/Worlds; MSI por extenso e "World Championship" = Worlds.
  // 2026-12-08: BLAST Open/Bounty/Rivals (circuito tier 1 BLAST CS desde 2025),
  // DreamLeague Season N (ESL Pro Tour Dota, nome Pinnacle "Dota 2 - DreamLeague")
  // e "VCT" sem região (Valorant Champions Tour = liga tier 1; Challengers/
  // Ascension/Game Changers já saíram como tier 2 acima) caíam em tier 3.
  // BLAST Bounty (open-qualifier format, mixed fields) and a bare "VCT" with no stage
  // (can be Challengers/qualifier play) stay tier 2; VCT Masters/Champions/international
  // leagues are matched as tier 1 below.
  if (/\bblast bounty\b|\bvct\b(?!.*\b(?:masters|champions|americas|emea|pacific|china)\b)/.test(l)) return 2;
  if (/\bblast (?:open|rivals)\b|\bdreamleague\b/.test(l)) return qualifierOfTier1 ? 2 : 1;
  if (/\b(?:lck|lpl|lec|lcs|lcp|lta|msi)\b|worlds|^(?:league of legends )?world championship\b|mid season invitational|first stand|the international|\bti\d*\b|major championship|valorant (?:champions|masters)|vct (?:masters|champions)|vct (americas|emea|pacific|china)|champions tour|\biem\b|iem (katowice|cologne|rio|sydney|dallas|chengdu|melbourne)|blast premier|blast (world final|spring final|fall final)|blast (world|fall|spring)|esl one (cologne|stockholm)|riyadh masters|pgl major|\bewc\b|esports world cup/.test(l)) return qualifierOfTier1 ? 2 : 1;
  // Mid: regional secundário, ligas tier-2 conhecidas, masters/qualifiers grandes
  // 2026-05-08: regex challengers? cobre singular (ESL Challenger League Europe) e plural
  // 2026-05-15 (Sprint 2 unification): adicionado \bcct\b + challenger series
  //  (audit 2026-05-11 documentou leak UNDER 2.5 CCT ROI -100% n=5).
  // 2026-12-08: \b nas siglas curtas — /lla/ casava "YaLLa Compass".
  if (/\b(?:lla|vcs|pcs|ljl|dpc|epl)\b|cblol|masters|academy|emea|prime league|pro league|\bone\b|major|esl pro|swiss|game changers|challengers?|\bcct\b|challenger series/.test(l)) return 2;
  return 3;
}

const _M1000_CITY = '(?:miami|rome|madrid|monte carlo|canada|montreal|paris|shanghai)';
const _M1000_CITY_MASTERS_RE = new RegExp(`\\b${_M1000_CITY}\\b[^\\[(]*\\bmasters\\b`);
const _M1000_BARE_CITY_RE = new RegExp(`^${_M1000_CITY} \\[(?:hard|clay|grass)\\]$`);

function _tennisTier(league) {
  const l = String(league || '').toLowerCase();
  // Tier 1: Grand Slams + WTA 1000 + ATP Masters 1000
  // 2026-05-11: adicionado "atp rome|atp madrid|atp cincinnati|atp toronto|
  // atp canada|wta rome|wta madrid|wta cincinnati" — strings reais nos
  // feeds (ex: "ATP Rome handicapGames") não tinham "Open" nem "Masters"
  // mas são Masters 1000. Memory: ATP Rome ROI +11.4% n=128 (sweet spot
  // tier1 real). Antes caía em tier2 perdendo Kelly mult 1.30→1.00.
  if (/grand slam|wimbledon|us open|french open|roland garros|australian open|atp finals|wta finals|masters 1000|atp 1000|wta 1000|indian wells|miami open|monte.?carlo|madrid open|italian open|rome open|cincinnati|shanghai|paris (master|rolex)|canadian open|toronto|atp (rome|madrid|toronto|canada|montreal)\b|wta (rome|madrid|toronto|canada|montreal|cincinnati|miami)\b/.test(l)) return 1;
  // 2026-12-08: Masters 1000 no formato "<cidade> Masters" ("ATP Miami Masters (Hard) [M]",
  // "Rome Masters [clay]") e cidade pura + superfície ("Miami [hard]" — mesma série do
  // "Miami Masters [hard]" no feed; Cincinnati/Toronto puros já eram tier 1).
  if (!/challenger|itf/.test(l) && (_M1000_CITY_MASTERS_RE.test(l) || _M1000_BARE_CITY_RE.test(l))) return 1;
  // Tier 2: ATP/WTA 500 + 250 main tour
  if (/atp 500|atp 250|wta 500|wta 250|atp\b|wta\b/.test(l) && !/challenger|itf|college/.test(l)) return 2;
  // Tier 3: Challenger + ITF + amador
  return 3;
}

// Names shared by many countries: tier 1 only in the league's own country. Pinnacle names are "Country - League", and
// 61 of the 77 leagues it matched as tier 1 were Uganda's "Premier League", Mauritania's "Ligue 1", U21, women...
const _FOOTBALL_TIER1_HOME = {
  'premier league': ['england'], 'la liga': ['spain'], 'serie a': ['italy', 'brazil'], 'bundesliga': ['germany'],
  'ligue 1': ['france'], 'champions league': ['uefa'], 'europa league': ['uefa'], 'conference league': ['uefa'],
};
const _FOOTBALL_NOT_FIRST_TEAM_RE = /\bu-?\d{2}\b|\bwomen\b|\bfemin|\breserves?\b|\byouth\b|\bpremier league (?:2|cup)\b/;
const _FOOTBALL_OTHER_CONFED_RE = /^(?:gulf|caf|afc|ofc|concacaf|asean)\b/;

function _isFootballTier1(l) {
  if (_FOOTBALL_NOT_FIRST_TEAM_RE.test(l) || _FOOTBALL_OTHER_CONFED_RE.test(l)) return false;
  const sep = l.indexOf(' - ');
  if (sep < 0) return true;
  const left = l.slice(0, sep).trim();
  const right = l.slice(sep + 3).trim();
  const shared = Object.keys(_FOOTBALL_TIER1_HOME).find((k) => left.includes(k) || right.includes(k));
  if (!shared) return true;
  const home = _FOOTBALL_TIER1_HOME[shared];
  // "England - Northern Premier League" is a regional league: the name itself must open the league part.
  return (home.includes(left) && right.startsWith(shared)) || (left === shared && home.includes(right));
}

function _footballTier(league) {
  const l = String(league || '').toLowerCase();
  // 2026-05-08: tier 2 checked PRIMEIRO pra evitar precedência incorreta —
  // "Bundesliga 2" matchava `bundesliga` em tier 1 antes do tier 2 ser avaliado.
  // Mesma issue pra "Serie B" / "La Liga 2" / "Ligue 2" que continham
  // substring de tier 1. Re-ordenando, segundas divisões classificadas correto.
  // 2026-05-18: false-positive fix tier 1 — "Russian Premier League" /
  // "Indian Premier League" / "Scottish Premier League" matchavam /premier
  // league/ → tier 1 errado. "Austrian Bundesliga" matchava /bundesliga/ →
  // tier 1. Country-prefix check ANTES dos tier 1/2 regex evita escalation
  // espúria em Kelly mult + leak guard.
  if (/^(russian|indian|scottish|welsh|finnish|norwegian|swedish|danish|austrian|albanian|hungarian|czech|polish|romanian|ukrainian|israeli|cypriot|maltese)\b/i.test(l)) return 3;
  // Tier 2: segundas divisões + ligas grandes secundárias + Sul-Americana + Brasileirão B
  // 2026-05-19 audit P0-4: brasileir.{1,4} b/a era frágil ('Brasileirão Série B' tem
  // 8 chars entre 'brasileir' e ' b'). Padrão clean: variações 'brasileirão/brasileirao/
  // brasileira' + opcional ' série/serie' (com ou sem acento) + final ' a/b' word boundary.
  if (/championship|la liga 2|serie b\b|bundesliga 2|ligue 2|brasileir(?:ã?o|a)\b(?:\s+s[eé]rie)?\s+b\b|copa sudamericana|primeira liga|eredivisie|jupiler|super lig|saudi pro|mls/.test(l)) return 2;
  // Tier 1: top-5 europeu + Champions/Europa League + Brasileirão A
  if (/premier league|la liga|serie a$|bundesliga|ligue 1|champions league|europa league|conference league|brasileir(?:ã?o|a)\b(?:\s+s[eé]rie)?\s+a\b|copa libertadores|copa do mundo|euro \d{4}|copa am[eé]rica/.test(l)) return _isFootballTier1(l) ? 1 : 3;
  return 3;
}

function _basketTier(league) {
  const l = String(league || '').toLowerCase();
  // 2026-05-18: false-positive fix. /\bnba\b/ matchava "NBA G League",
  // "NBA Summer League", "NBA 2K League" → tier 1 errado (essas são feeder/
  // developmental leagues, deveriam tier 2 ou menor). Exclude PRIMEIRO.
  if (/nba (g[\s-]?league|summer league|2k league|d-league|development league)/i.test(l)) return 2;
  // Tier 1: NBA + EuroLeague + WNBA
  if (/\bnba\b|euroleague|wnba/.test(l)) return 1;
  // Tier 2: ACB, EuroCup, NBL, NBB
  if (/euro ?cup|acb|nbb|liga endesa|nbl|cba|chinese basketball/.test(l)) return 2;
  return 3;
}

function _mmaTier(league) {
  const l = String(league || '').toLowerCase();
  if (/\bufc\b|pfl championship|bellator/.test(l)) return 1;
  if (/lfa|cage warriors|one championship|rizin|pfl/.test(l)) return 2;
  return 3;
}

/**
 * Retorna tier numérico (1=top, 2=mid, 3=obscuro) para (sport, league).
 * Sport string normaliza (lol/dota2/cs/cs2/valorant viram esports tier).
 */
function getLeagueTier(sport, league) {
  if (!league) return 3;
  const sp = String(sport || '').toLowerCase();
  if (sp === 'lol' || sp === 'esports' || sp === 'dota2' || sp === 'cs' || sp === 'cs2' || sp === 'valorant') {
    return _esportsTier(league);
  }
  if (sp === 'tennis') return _tennisTier(league);
  if (sp === 'football') return _footballTier(league);
  if (sp === 'basket' || sp === 'basketball') return _basketTier(league);
  if (sp === 'mma') return _mmaTier(league);
  // Default conservador: tier 3 quando sport desconhecido
  return 3;
}

/**
 * Retorna chave string 'tier1'|'tier2'|'tier3' para uso em keys/labels.
 */
function getLeagueTierKey(sport, league) {
  return `tier${getLeagueTier(sport, league)}`;
}

/**
 * Tier 1 do gate CS (bot.js CS_MIN_EV vs CS_TIER2_MIN_EV + mirrors retroativos).
 * Override explícito: ESL Pro League (fora qualifiers) conta como tier 1 aqui
 * — regra documentada do antigo CS_TIER1_RE — mas é tier 2 em getLeagueTier
 * (Kelly tier mult, teste canônico). Unificar exige decisão humana.
 */
function isCsGateTier1(league) {
  if (getLeagueTier('cs2', league) === 1) return true;
  const l = String(league || '').toLowerCase();
  return /\besl pro league\b/.test(l) && !/\bqualifiers?\b/.test(l);
}

module.exports = { getLeagueTier, getLeagueTierKey, isCsGateTier1 };
