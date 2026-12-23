'use strict';

/**
 * esports-aliases.js — LoL and CS2 team alias tables in nameMatches format
 * (lib/name-match: norm(canonical) → [norm(variants)]), used by settle, odds pairing and the
 * live-fair PandaScore lookup. Dota/Valorant keep their own expandAlias tables
 * (lib/dota-team-aliases, lib/valorant-team-aliases); football uses _TEAM_ALIASES in
 * lib/football-poisson-trained.
 */

const LOL_ALIASES = {
  // LCK
  'nongshimredforce': ['ns', 'nongshim', 'nsredforce'],
  'hanwhalifeesports': ['hle', 'hanwha', 'hanwhalife'],
  'dpluskia': ['dk', 'dplus', 'dwg', 'damwon'],
  'kiwoomdrx': ['drx'],
  'ktrolster': ['kt'],
  'geng': ['gen', 'gengolden', 'gengaming'],
  't1': ['skt', 'skt1'],
  'hanwhajinbrion': ['brion', 'bro', 'hanjinbrion', 'jinbrion'],
  // Rosters Challengers (LCK CL) só casam com variante que carrega o sufixo:
  // antes 'bro'/'dns' expandiam pro main E pro academy → tip do main settlava
  // contra winner "BRO Challengers" (mesma classe do P0 LoL #4607).
  'brochallengers': ['brocl', 'brionchallengers', 'hanjinbrionchallengers', 'okbrionchallengers'],
  'dnsoopers': ['dns', 'soopers'],
  'dnschallengers': ['dnscl', 'dnsooperschallengers', 'sooperschallengers'],
  'fearx': ['fearxesports', 'fx'],
  // LCS
  'cloud9': ['c9'],
  'teamliquid': ['tl', 'liquid'],
  'flyquest': ['fly', 'fq'],
  '100thieves': ['100t'],
  // 'dig' é a sigla da Dignitas; Disguised = 'dsg'. Antes 'dig' nas duas
  // fazia Dignitas casar Disguised (ambas LTA North 2025) no win/loss.
  'digitalsports': ['disguised', 'dsg'],
  'dignitas': ['dig', 'digs', 'team dignitas'],
  'disguised': ['dsg'],
  'shopifyrebellion': ['sr', 'shopify', 'rebellion'],
  'sentinels': ['sen'],
  'lyongaming': ['lg', 'lyon'],
  // LEC
  'giantsgaming': ['gnt', 'giants'],
  'teamvitality': ['vit', 'vitality'],
  'fnatic': ['fnc'],
  'rogue': ['rog'],
  'movistarkoi': ['koi', 'movistar'],
  'natusvincere': ['navi', 'nv'],
  'skgaming': ['sk'],
  'teamheretics': ['th', 'heretics'],
  'giantx': ['gx'],
  'shifters': ['skgamingshifters'],
  'madlions': ['mad'],
  'bds': ['bdsgaming', 'bdsesport'],
  'g2esports': ['g2'],
  // LPL
  'jdggaming': ['jdg', 'jd'],
  'beijingjdgesports': ['jdg', 'jdggaming', 'jd'],
  // 'blg'/'bilibili' = só Bilibili Gaming (478 jogos LoL + 130 Val no DB). Saiu a entrada
  // 'bilibiliblaze' que dividia as duas siglas: o nome não existe no DB e a academy real
  // é "Bilibili Gaming Junior" (LDL), que fica sem alias (main ⊂ Junior → quarantine).
  'bilibiligaming': ['blg', 'bilibili'],
  'ninerosters': ['ninerosters'],
  'weibo': ['wbg', 'weiboesports', 'weibogaming'],
  'wbgesports': ['wbg', 'weibo', 'weibogaming'],
  'weibogaming': ['wbg', 'weiboesports', 'weibo'],
  'topesports': ['tes'],
  'invictusgaming': ['ig'],
  'anyoneslegend': ['al', 'anyone'],
  'longzhutigers': ['lgt', 'longzhu'],
  'funplusphoenix': ['fpx'],
  'edwardgaming': ['edg'],
  // 'rng' = só o main (231 jogos LPL/TI/VCT no DB como "Royal Never Give Up"). A entrada
  // da academy RNG High School (ausente do DB) dividia 'rng' → tip "RNG" casaria a academy
  // no win/loss; academy sem alias, como as rosters Challengers acima.
  'royalnevergiveuprng': ['rng', 'royalnevergiveup'],
  'lgdesports': ['lgd'],
  'omgesports': ['omg'],
  'vici': ['vg', 'vicigaming'],
  // LPL — Riot API usa prefixo de cidade, OddsPapi não
  'xianteamwe': ['teamwe', 'we'],
  'shenzhenninjasinpyjamas': ['ninjasinpyjamas', 'nip', 'ninjas', 'nipesports'],
  'ninjasinpyjamas': ['nip', 'shenzhenninjasinpyjamas', 'ninjas'],
  // CBLOL
  'paingaming': ['png', 'pain'],
  'redcanidskalunga': ['redcanids', 'red', 'redkalunga'],
  'fluxo': ['flx'],
  'kabum': ['kbm', 'kabumilhadaslendas', 'kabumeports'], // 'Eports': Riot's own typo in the schedule
  'losgrandes': ['los'],
  'loud': ['lod'],
  'isurus': ['isr'],
  'vivokeydstars': ['keydstars', 'keyd', 'vivo'],
  'keydstars': ['keyd', 'vivo', 'vivokeydstars'],
  // LLA / LTA
  // No key or variant may contain 'los' alone: LOS (ex-Los Grandes) plays Leviatan in the CBLOL.
  'leviatanesports': ['leviatan', 'losleviatan'],
  // Prime League (Alemanha)
  'berlininternationalgaming': ['big', 'berlin'],
  'g2nord': ['g2n'],
  'ewieeinfachesports': ['ewe', 'ewieeinfach'],
  'vfbstuttgart': ['vfb', 'stuttgart'],
  'vfbesports': ['vfb', 'stuttgart'],
  'eintrachtfrankfurt': ['sge', 'frankfurt', 'eintracht'],
  'eintrachtspandau': ['spandau', 'efs'],
  'kauflandhangryknights': ['hk', 'hangryknights'],
  'unicornsoflovesexyedition': ['uol', 'unicorns', 'unicornsoflove'],
  'rossmanncentaurs': ['centaurs', 'rossmann'],
  'teamorangegaming': ['tog', 'orange'],
  // Hellenic Legends League (Grécia)
  'goalesports': ['goal'],
  'theparadox': ['paradox'],
  // LoL Italian Tournament
  'gmblersesports': ['gmblers', 'gmb'],
  'aeternaesports': ['aeterna'],
  'colossalgaming': ['colossal', 'clg'],
  'zenaesports': ['zena'],
  'ekoesports': ['eko'],
  'stonehengeesports': ['stonehenge', 'shg'],
  'hmble': ['humble'],
  // Road of Legends (Portugal)
  'senshiesports': ['senshi'],
  'senshiesportsclub': ['senshi'],
  'fritesesportsclub': ['frites'],
  'mythesports': ['myth'],
  'onceuponateam': ['ouat'],
  // NACL
  'ccgesports': ['ccg', 'ccgesport'],
  'supernova': ['snv', 'supernovaesports', 'supernovagg'],
  'doradogaming': ['dorado'],
  'nrgesports': ['nrg'],
  'citadelgaming': ['citadel'],
  // LCP
  'relovedeepcrossgaming': ['deepcrossgaming', 'deepcross'],
  'groundzerogaming': ['gzg', 'gz'],
  'detonationfocusme': ['dfm'],
};

// CS2 Pinnacle ↔ PandaScore team aliases (nameMatches format: canonical → variants). Shared by
// /cs-matches pairing and the CS live-fair PandaScore lookup.
const CS_ALIASES = {
  betboomteam: ['bbteam', 'bb'],
  g2: ['g2a'],
  '1win': ['1w', 'theone'], // PandaScore's CS name for Pinnacle's "1W" is "THE ONE"
  natusvincere: ['navi'],
  pcific: ['wraithpcific'], // same team with and without the sponsor
  dendele: ['dendelecs'], // Pinnacle "DENDELE", results "DENDELE CS"
  nicetry: ['nt'], // HLTV's name for Pinnacle's "Nice Try"
  // Aliases match whole names: the academy team needs its own entry.
  natusvincerejunior: ['navijunior', 'navijr'],
};

module.exports = { LOL_ALIASES, CS_ALIASES };
