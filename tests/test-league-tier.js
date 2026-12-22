/**
 * Tests for lib/league-tier — resolver de tier centralizado.
 *
 * Garante que getLeagueTier cobre os casos críticos usados por classifiers
 * inline em bot.js (isLolTier1, isCsTier1) e scripts/backtest-v2.js.
 *
 * Quando tech debt do tier-classifier-unification for resolvido, esses
 * classifiers inline devem ser substituídos por chamadas a getLeagueTier
 * — esses tests servem de safety net pra garantir comportamento consistente.
 */

const { getLeagueTier, getLeagueTierKey } = require('../lib/league-tier');

module.exports = function runTests(t) {
  // ── Esports ──
  t.test('esports tier 1: LCK/LEC/LCS/LPL/Worlds/MSI', () => {
    t.assert(getLeagueTier('lol', 'LCK Spring 2026') === 1, 'LCK');
    t.assert(getLeagueTier('lol', 'LEC Winter') === 1, 'LEC');
    t.assert(getLeagueTier('lol', 'LCS') === 1, 'LCS');
    t.assert(getLeagueTier('lol', 'LPL Spring') === 1, 'LPL');
    t.assert(getLeagueTier('lol', 'Worlds 2026') === 1, 'Worlds');
    t.assert(getLeagueTier('lol', 'MSI 2026') === 1, 'MSI');
  });

  t.test('esports tier 2: regional + secundário', () => {
    t.assert(getLeagueTier('lol', 'CBLOL Split 1') === 2, 'CBLOL');
    t.assert(getLeagueTier('lol', 'LLA Apertura') === 2, 'LLA');
    t.assert(getLeagueTier('lol', 'PCS Spring') === 2, 'PCS');
    t.assert(getLeagueTier('lol', 'VCS') === 2, 'VCS');
  });

  t.test('esports tier 3: obscuro', () => {
    t.assert(getLeagueTier('lol', 'Random Amateur League XYZ') === 3, 'unknown');
    t.assert(getLeagueTier('lol', '') === 3, 'empty');
  });

  t.test('CS2: IEM Katowice + Major + ESL Pro são tier 1/2', () => {
    t.assert(getLeagueTier('cs', 'IEM Katowice 2026') === 1, 'IEM Katowice');
    t.assert(getLeagueTier('cs', 'PGL Major Copenhagen') === 1, 'PGL Major');
    t.assert(getLeagueTier('cs', 'BLAST Premier Spring') === 1, 'BLAST Premier');
    t.assert(getLeagueTier('cs2', 'ESL Pro League S20') === 2, 'ESL Pro = tier2');
    t.assert(getLeagueTier('cs', 'ESL Challenger Europe') === 2, 'ESL Challenger has "challengers" → tier2');
  });

  t.test('valorant: VCT Champions tier 1, Game Changers tier 2', () => {
    t.assert(getLeagueTier('valorant', 'VCT Masters Madrid') === 1, 'VCT Masters');
    t.assert(getLeagueTier('valorant', 'Valorant Champions') === 1, 'Valorant Champions');
    t.assert(getLeagueTier('valorant', 'Game Changers Championship') === 2, 'Game Changers');
  });

  t.test('dota2: TI/Major tier 1, DPC tier 2', () => {
    t.assert(getLeagueTier('dota2', 'The International 2025') === 1, 'TI');
    t.assert(getLeagueTier('dota2', 'Riyadh Masters') === 1, 'Riyadh');
    t.assert(getLeagueTier('dota2', 'DPC Western Europe') === 2, 'DPC');
  });

  // ── Tennis ──
  t.test('tennis tier 1: Grand Slams + Masters 1000', () => {
    t.assert(getLeagueTier('tennis', 'Wimbledon Singles') === 1);
    t.assert(getLeagueTier('tennis', 'US Open') === 1);
    t.assert(getLeagueTier('tennis', 'Australian Open') === 1);
    t.assert(getLeagueTier('tennis', 'Roland Garros') === 1);
    t.assert(getLeagueTier('tennis', 'ATP 1000 Indian Wells') === 1);
    t.assert(getLeagueTier('tennis', 'Madrid Open') === 1);
  });

  t.test('tennis tier 2: ATP/WTA 250-500 main tour', () => {
    t.assert(getLeagueTier('tennis', 'ATP 250 Buenos Aires') === 2);
    t.assert(getLeagueTier('tennis', 'WTA 500 Adelaide') === 2);
  });

  t.test('tennis tier 3: Challenger + ITF', () => {
    t.assert(getLeagueTier('tennis', 'ATP Challenger Lille') === 3);
    t.assert(getLeagueTier('tennis', 'ITF M25 Antalya') === 3);
  });

  // ── Football ──
  t.test('football tier 1: top-5 europeu + champions league', () => {
    t.assert(getLeagueTier('football', 'Premier League') === 1);
    t.assert(getLeagueTier('football', 'La Liga') === 1);
    t.assert(getLeagueTier('football', 'Bundesliga') === 1);
    t.assert(getLeagueTier('football', 'Serie A') === 1);
    t.assert(getLeagueTier('football', 'Ligue 1') === 1);
    t.assert(getLeagueTier('football', 'Champions League') === 1);
    t.assert(getLeagueTier('football', 'Brasileirão A') === 1);
  });

  t.test('football: shared league names are tier 1 only in their own country', () => {
    const tier1 = ['England - Premier League', 'England - Premier League Corners', 'Italy - Serie A', 'Brazil - Serie A',
      'Spain - La Liga', 'La Liga - Spain', 'Germany - Bundesliga', 'France - Ligue 1', 'UEFA - Champions League',
      'UEFA - Conference League'];
    const not = ['Uganda - Premier League', 'Mauritania - Ligue 1', 'Austria - Bundesliga', 'Ecuador - Serie A',
      'CAF - Champions League', 'Gulf Club Champions League', 'England - Premier League 2 U21',
      'England - Northern Premier League', 'Germany - Bundesliga Women', 'International - Premier League Cup U21'];
    const { classifyTierString } = require('../lib/tier-classifier');
    for (const l of tier1) t.assert(getLeagueTier('football', l) === 1, l);
    for (const l of not) {
      t.assert(getLeagueTier('football', l) === 3, l);
      t.assert(classifyTierString('football', l) === 'other', `string tier ${l}`);
    }
  });

  t.test('football tier 2: segundas divisões + ligas secundárias', () => {
    t.assert(getLeagueTier('football', 'Championship') === 2, 'EFL Championship');
    t.assert(getLeagueTier('football', 'Bundesliga 2') === 2);
    t.assert(getLeagueTier('football', 'MLS') === 2);
    t.assert(getLeagueTier('football', 'Eredivisie') === 2);
  });

  // ── Basket ──
  t.test('basket tier 1: NBA + EuroLeague', () => {
    t.assert(getLeagueTier('basket', 'NBA Regular Season') === 1);
    t.assert(getLeagueTier('basket', 'EuroLeague Top 16') === 1);
    t.assert(getLeagueTier('basket', 'WNBA') === 1);
  });

  t.test('basket tier 2: ACB + EuroCup + NBB', () => {
    t.assert(getLeagueTier('basket', 'ACB Liga Endesa') === 2);
    t.assert(getLeagueTier('basket', 'EuroCup') === 2);
    t.assert(getLeagueTier('basket', 'NBB Brasileiro') === 2);
  });

  // ── MMA ──
  t.test('mma tier 1: UFC + PFL Championship + Bellator', () => {
    t.assert(getLeagueTier('mma', 'UFC 311') === 1);
    t.assert(getLeagueTier('mma', 'UFC Fight Night') === 1);
    t.assert(getLeagueTier('mma', 'Bellator 305') === 1);
    t.assert(getLeagueTier('mma', 'PFL Championship') === 1);
  });

  t.test('mma tier 2: regional', () => {
    t.assert(getLeagueTier('mma', 'LFA 200') === 2);
    t.assert(getLeagueTier('mma', 'Cage Warriors 175') === 2);
  });

  // ── Edge cases ──
  t.test('sport unknown → tier 3 default', () => {
    t.assert(getLeagueTier('darts', 'PDC World Championship') === 3, 'darts não suportado');
    t.assert(getLeagueTier('snooker', 'World Championship') === 3, 'snooker não suportado');
  });

  t.test('league null/undefined/empty → tier 3', () => {
    t.assert(getLeagueTier('lol', null) === 3);
    t.assert(getLeagueTier('lol', undefined) === 3);
    t.assert(getLeagueTier('lol', '') === 3);
  });

  t.test('getLeagueTierKey retorna string format', () => {
    t.assert(getLeagueTierKey('lol', 'LCK') === 'tier1');
    t.assert(getLeagueTierKey('lol', 'CBLOL') === 'tier2');
    t.assert(getLeagueTierKey('lol', 'random') === 'tier3');
  });

  t.test('case insensitive', () => {
    t.assert(getLeagueTier('lol', 'lck spring') === 1, 'lowercase');
    t.assert(getLeagueTier('lol', 'LCK SPRING') === 1, 'uppercase');
    t.assert(getLeagueTier('lol', 'Lck Spring') === 1, 'mixed');
  });

  t.test('cs2 alias resolve igual a cs', () => {
    const a = getLeagueTier('cs', 'IEM Katowice 2026');
    const b = getLeagueTier('cs2', 'IEM Katowice 2026');
    t.assert(a === b, `cs(${a}) e cs2(${b}) deveriam ser iguais`);
  });

  t.test('esports: siglas curtas exigem fronteira de palavra', () => {
    t.assert(getLeagueTier('cs2', 'YaLLa Compass Fall 2024') === 3, 'YaLLa não é LLA');
    t.assert(getLeagueTier('dota2', 'PGL Wallachia 2025 Season 4') === 3, 'Wallachia não é LLA');
    t.assert(getLeagueTier('lol', 'LPLOL') === 3, 'LPLOL (Portugal) não é LPL');
  });

  t.test('lol: LCP/LTA/MSI por extenso/World Championship são tier 1', () => {
    t.assert(getLeagueTier('lol', 'LCP 2026 Split 1') === 1, 'LCP');
    t.assert(getLeagueTier('lol', 'LTA North') === 1, 'LTA North');
    t.assert(getLeagueTier('lol', 'LTA South') === 1, 'LTA South');
    t.assert(getLeagueTier('lol', '2025 Mid-Season Invitational') === 1, 'MSI por extenso');
    t.assert(getLeagueTier('lol', 'World Championship 2022') === 1, 'World Championship');
    t.assert(getLeagueTier('cs2', 'IESF World Championship 2024') !== 1, 'IESF WC não é Worlds');
  });

  t.test('lol: CBLOL segue tier 2 (7f9dcc9) e LCK CL abreviado é tier 2', () => {
    t.assert(getLeagueTier('lol', 'CBLOL 2026 Split 1') === 2, 'CBLOL');
    t.assert(getLeagueTier('lol', 'LCK CL 2025 Kickoff') === 2, 'LCK CL');
    t.assert(getLeagueTier('lol', 'lck_challengers_league') === 2, 'slug LCK CL');
    t.assert(getLeagueTier('lol', 'first_stand') === 1, 'slug First Stand');
  });

  t.test('cs2: Major tier 1, qualifier de Major e cidade-sede não', () => {
    t.assert(getLeagueTier('cs2', 'BLAST.tv Austin Major 2025 Stage 1') === 1, 'Austin Major');
    t.assert(getLeagueTier('cs2', 'BLAST.tv Austin Major 2025 Europe Regional Qualifier') === 2, 'qualifier');
    t.assert(getLeagueTier('cs2', 'Austin LAN') === 3, 'Austin LAN');
  });

  t.test('qualifier de evento tier 1 é tier 2', () => {
    t.assert(getLeagueTier('cs2', 'IEM Dallas 2025 Europe Open Qualifier') === 2, 'IEM qualifier');
    t.assert(getLeagueTier('dota2', 'The International 2026 - Regional Qualifier Europe') === 2, 'TI qualifier');
    t.assert(getLeagueTier('lol', 'LCP 2025 Mid Season Qualifying Series') === 1, 'LCP Qualifying Series');
  });

  t.test('isCsGateTier1: ESL Pro League tier 1 só no gate CS', () => {
    const { isCsGateTier1 } = require('../lib/league-tier');
    t.assert(isCsGateTier1('ESL Pro League Season 22') === true, 'EPL gate tier1');
    t.assert(getLeagueTier('cs2', 'ESL Pro League Season 22') === 2, 'EPL canônica tier2');
    t.assert(isCsGateTier1('ESL Pro League Season 22 Europe Closed Qualifier') === false, 'EPL qualifier');
    t.assert(isCsGateTier1('European Pro League Season 27') === false, 'European Pro League');
  });

  t.test('mt-tier-classifier: sub-bucket esports respeita tier canônico', () => {
    const { classifyTier } = require('../lib/mt-tier-classifier');
    t.assert(classifyTier('lol', 'LCK CL 2026 Kickoff') === 'tier2_regional', 'LCK CL');
    t.assert(classifyTier('lol', 'LCK Spring 2024') === 'tier1_major', 'LCK');
    t.assert(classifyTier('lol', 'Mid-Season Invitational') === 'tier0_intl', 'MSI extenso');
    t.assert(classifyTier('cs2', 'IEM Dallas 2025 Europe Open Qualifier') === 'tier3_other', 'IEM qualifier');
    t.assert(classifyTier('cs2', 'CCT Europe') === 'tier2_secondary', 'CCT');
  });

  t.test('cross-significance by_tier uses the MT stake buckets; mma falls back to the canonical tier', () => {
    const { classifyTier } = require('../lib/cross-significance');
    t.assert(classifyTier('tennis', 'Paris Challenger', null) === 'tier4_challenger', 'tennis');
    t.assert(classifyTier('football', null, 'Germany - Bundesliga 2') === 'tier2_second', 'football');
    t.assert(classifyTier('mma', 'UFC 320', null) === 'tier1', 'mma');
    t.assert(classifyTier('cs', null, null) === null, 'no league');
  });

  t.test('mt-tier-classifier: football/tennis/basket sub-buckets never contradict the canonical tier', () => {
    const { classifyTier } = require('../lib/mt-tier-classifier');
    const cases = [
      ['football', 'Germany - Bundesliga 2', 'tier2_second'],
      ['football', 'Austrian Bundesliga', 'tier4_lower'],
      ['football', 'Russian Premier League', 'tier4_lower'],
      ['football', 'England - Premier League', 'tier1_top5'],
      ['football', 'Spain - La Liga', 'tier1_la_liga'],
      ['tennis', 'ITF Rome', 'tier5_itf'],
      ['tennis', 'Paris Challenger', 'tier4_challenger'],
      ['tennis', 'ATP Madrid', 'tier1_masters'],
      ['tennis', 'ATP Madrid - R2', 'tier_quali_or_early'],
      ['basket', 'NBA', 'tier1_nba'],
    ];
    for (const [sp, lg, want] of cases) t.assert(classifyTier(sp, lg) === want, `${sp} ${lg}: ${classifyTier(sp, lg)}`);
  });

  // ── Lacunas 2026-12-08 ──
  t.test('tennis: Masters 1000 "<cidade> Masters" e cidade pura → tier 1', () => {
    t.assert(getLeagueTier('tennis', 'ATP Miami Masters') === 1, 'ATP Miami Masters');
    t.assert(getLeagueTier('tennis', 'ATP Miami Masters (Hard) [M]') === 1, 'feed [M]');
    t.assert(getLeagueTier('tennis', 'Rome Masters [clay]') === 1, 'Rome Masters [clay]');
    t.assert(getLeagueTier('tennis', 'Miami [hard]') === 1, 'Miami [hard]');
    t.assert(getLeagueTier('tennis', 'WTA Miami (Hard) [PM]') === 1, 'WTA Miami');
  });

  t.test('tennis: fronteiras — challenger/olimpíada/cidade não-1000 não sobem', () => {
    t.assert(getLeagueTier('tennis', 'ATP Challenger Rome Masters') === 3, 'challenger');
    t.assert(getLeagueTier('tennis', 'Paris Olympics [clay]') === 3, 'olimpíada');
    t.assert(getLeagueTier('tennis', 'Monterrey [hard]') === 3, 'Monterrey');
    t.assert(getLeagueTier('tennis', 'Romeville Masters') === 3, 'substring de cidade');
  });

  t.test('esports: BLAST Open/Rivals e DreamLeague → tier 1; BLAST Bounty e VCT puro → tier 2', () => {
    t.assert(getLeagueTier('cs', 'BLAST Open Lisbon 2025') === 1, 'BLAST Open');
    t.assert(getLeagueTier('cs', 'BLAST Bounty 2025 Season 1 Finals') === 2, 'BLAST Bounty');
    t.assert(getLeagueTier('cs', 'BLAST Rivals 2025 Season 2') === 1, 'BLAST Rivals');
    t.assert(getLeagueTier('dota2', 'Dota 2 - DreamLeague') === 1, 'DreamLeague (Pinnacle)');
    t.assert(getLeagueTier('dota2', 'DreamLeague Season 27') === 1, 'DreamLeague S27');
    t.assert(getLeagueTier('valorant', 'VCT') === 2, 'VCT');
  });

  t.test('esports: acesso/qualifier dos mesmos circuitos → tier 2', () => {
    t.assert(getLeagueTier('dota2', 'DreamLeague Division 2 Season 4') === 2, 'DL Division 2');
    t.assert(getLeagueTier('dota2', 'DreamLeague Season 28 Qualifiers') === 2, 'DL qualifier');
    t.assert(getLeagueTier('cs', 'RES Showdown 1: BLAST Premier Rising Event') === 2, 'BLAST Premier Rising');
    t.assert(getLeagueTier('cs', 'BLAST Rising Asia 2025 Season 1') === 2, 'BLAST Rising');
    t.assert(getLeagueTier('valorant', 'VCT Ascension EMEA') === 2, 'VCT Ascension');
    t.assert(getLeagueTier('valorant', 'VCT Challengers Brazil') === 2, 'VCT Challengers');
    t.assert(getLeagueTier('cs', 'BLAST Premier World Final 2024') === 1, 'BLAST Premier WF intacto');
  });
};
