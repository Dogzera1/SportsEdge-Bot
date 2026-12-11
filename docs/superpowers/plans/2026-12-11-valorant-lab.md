# Valorant Lab Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Valorant Lab no `/edge`: análise completa por partida apostável (pool de mapas por janela, veto real/previsto, agentes, economia, jogadores, forma/H2H, odds Pinnacle + justo + Elo + linhas de rounds (a)/(b), leitura por IA), dados do VLR buscados sob demanda com cache.

**Architecture:** Parsers puros (HTML VLR → objetos) → fila única de fetch com frescor + breaker próprio → tabelas `vlr_*` (mig 139) → read models puros sobre o DB → rotas `/api/val-*` → UI em `public/val-lab.js`. Reusa `cs-odds-pairing` (generalizado), `claude-cli`, `valorant-ml`, `valorant-rounds-model`, `mapProbFromSeries`.

**Tech Stack:** Node 18+ (sem framework), better-sqlite3, `tests/run.js` (arquivos `tests/test-*.js` exportando `function (t)`), HTML/JS puro no `/edge`. Rodar testes com `~/tools/node22/node.exe` no PATH (better-sqlite3 compilado p/ Node 22).

**Spec:** `docs/superpowers/specs/2026-12-11-valorant-lab-design.md`

## Global Constraints

- Display-only: nada aqui grava em `tips`, `market_tips_shadow`, gates, Kelly, EV ou stake.
- Schema só via `migrations/index.js`, migration `139_vlr_lab_tables`.
- Arquivos novos ≤1000 linhas; linhas ≤120 chars; `const`/`let`, nunca `var`; `module.exports = {…}` no fim.
- Fetch VLR: 1 request em voo no processo, ≥2500 ms entre requests, timeout 20000 ms, User-Agent = `VLR_BROWSER` de `lib/vlr.js`.
- Breaker próprio do Lab; consulta (só lê) o breaker de `lib/vlr.js` antes de cada fetch; falha do Lab nunca chama `_vlrNoteFail`.
- Frescor: partida futura 30 min; stats do time e elenco 12 h; partida terminada (overview+economy) permanente; lista da semana 30 min.
- Profundidade: 15 partidas terminadas por time. Janela padrão do pool: 90 dias; seletor 30d/90d/6m.
- n<5 mapas → marcado (não escondido); dados >7 dias → aviso; partida/linha de patch anterior ao atual → marcada.
- (b) "Elo ajustado pelo mapa": peso n/(n+10); sempre ao lado do (a); selo "experimental · não validado".
- auge.bet fora (sem cobertura Valorant em `lib/betby-odds.js`); não criar integração.
- Sem cron novo; sem log novo além de `log('WARN','VAL-LAB',…)` em erros de rota/fila.
- Não tocar `valorant_team_map_stats`/`valorant_team_agent_stats`/thespike.

## Review Focus

1. VLR responde 200 com markup mudado → parser devolve vazio/sem campos: a tela mostra "dado indisponível" na seção, a fila conta falha no breaker do Lab, o breaker de `lib/vlr.js` não muda. (teste na Task 4)
2. Partida futura com time "TBD" (time ainda não definido): aparece na lista sem odds, abrir não dispara fetch de time inexistente. (teste nas Tasks 2 e 4)
3. Bo1 e Bo5: (a) usa `mapProbFromSeries(p, bestOf)` (Bo1 = a própria prob.), veto com 7 passos em Bo1 (6 bans + decider) não quebra pick/ban %. (teste nas Tasks 2 e 6)
4. Mapa com n=0 para um dos times (nunca jogou na janela): célula "—", (b) = (a), nada de NaN. (teste na Task 6)
5. Placar com prorrogação (ex.: 15/17 com "OT 3/5") e W.O./forfeit (0 rounds): rounds de OT entram no total mas não no split ATK/DEF; partida sem mapas jogados é ignorada nos agregados. (teste nas Tasks 3 e 6)

---

### Task 1: Migration 139 + store

**Files:**
- Modify: `migrations/index.js` (append após `138_mrs_unique_after_rebuild`)
- Create: `lib/vlr-lab-store.js`
- Test: `tests/test-vlr-lab-store.js`

**Interfaces:**
- Produces (todos síncronos, `db` = better-sqlite3):
  - `upsertTeam(db, {teamId, name, slug, roster?, rosterAt?, statsAt?})`
  - `replaceTeamStats(db, teamId, {maps:[{map,played,wins,losses,atkFirst,defFirst,atkRw,atkRl,defRw,defRl}], comps:[{map,agents:string[],times}], games:[{map,playedOn,oppName,roundsFor,roundsAgainst,atkW,atkL,defW,defL,otW,otL,startSide,event,stage}]}, fetchedAt)` — apaga e regrava as 3 tabelas do time numa transação.
  - `upsertMatch(db, match)` — `match` = saída de `parseMatchPage` (Task 2) + `{matchId, fetchedAt}`; regrava `vlr_match_maps`/`vlr_match_players` dessa partida.
  - `upsertEconomy(db, matchId, rows:[{mapPos,teamId,pistolW,pistolP,convW,convP,ecoW,ecoP,halfW,halfP,fullW,fullP}], at)`
    (acrescentar `conv_w, conv_p` em `vlr_match_economy` além das colunas do spec)
  - `getTeam(db, teamId)`, `getMatch(db, matchId)` (com `maps`, `players`, `economy`), `teamFinishedMatches(db, teamId, limit=15)`, `teamMapGames(db, teamId, sinceIso)`, `teamMapStats(db, teamId)`, `teamComps(db, teamId)`.
- Tabelas exatamente como no spec (seção "Dados (migration 139)") incluindo `vlr_team_map_games` e os 3 índices.

- [ ] **Step 1: Teste falhando** — `tests/test-vlr-lab-store.js`, DB `:memory:` aplicando só `139_vlr_lab_tables`:
  - `t.test('139 creates the vlr_* tables')` → `sqlite_master` tem `vlr_teams, vlr_team_map_stats, vlr_team_map_comps, vlr_team_map_games, vlr_matches, vlr_match_maps, vlr_match_players, vlr_match_economy`.
  - `t.test('replaceTeamStats replaces, never accumulates')` → chamar 2× com 2 e depois 1 game → `teamMapGames` devolve 1.
  - `t.test('upsertMatch twice keeps one row per map and player')`.
  - `t.test('teamFinishedMatches orders by start_at desc and caps at limit')` com 17 partidas → 15.
- [ ] **Step 2:** `node tests/run.js` → falha (`Cannot find module '../lib/vlr-lab-store'`).
- [ ] **Step 3:** Implementar migration + store.
- [ ] **Step 4:** `node tests/run.js` → `vlr-lab-store` todos ✓, total sem falhas.
- [ ] **Step 5:** Commit `feat(val-lab): vlr_* tables (mig 139) and store`.

### Task 2: Parsers — partida, economia, lista

**Files:**
- Create: `lib/vlr-lab-parse.js`
- Create: `tests/fixtures/vlr-lab/match-finished.html`, `match-upcoming.html`, `match-tbd.html`, `economy.html`, `matches-list.html` — **trechos mínimos escritos à mão** imitando a estrutura real (copiar só a marcação necessária, sem páginas inteiras).
- Test: `tests/test-vlr-lab-parse.js`

**Interfaces:**
- Produces (puras, `html: string`):
  - `parseUpcomingList(html) → [{matchId:number, slug, team1, team2, startAt|null, event}]` — ignora links sem id numérico.
  - `parseMatchPage(html) → {team1:{id,name,slug}|null, team2:…, event, stage, startAt, bestOf, patch, status:'upcoming'|'live'|'finished', score:{t1,t2}|null, veto:[{teamSlugOrName, action:'ban'|'pick'|'remains', map}], maps:[{pos, map, pickedBy, t1Rounds, t2Rounds, t1AtkRw, t1DefRw, t2AtkRw, t2DefRw, t1StartSide:'atk'|'def'|null}], players:[{mapPos (0=total), playerId, playerName, teamId, agent, rating, acs, k, d, a, kast, adr, hsPct, fk, fd}], h2h:[{date, winner, score, event}], past:{t1:[{matchId, date, opp, score}], t2:[…]}}` — campo ausente = `null`, nunca throw por falta de seção; time "TBD" = `null`.
  - `parseEconomy(html) → [{mapPos, teamName, pistolW, pistolP, convW, convP, ecoW, ecoP, halfW, halfP, fullW, fullP}]`
    ("–" = 0/0; `conv` = coluna "Conv." — rounds ganhos logo após pistol ganho).
  - `parseVeto(text) → veto[]` exportada (formato real: `"SP ban Lotus; GODX ban Bind; SP pick Haven; GODX pick Summit; SP ban Corrode; GODX ban Abyss; Sunset remains"`).

- [ ] **Step 1: Testes falhando:**
  - `parseVeto` do texto acima → 7 itens; `[2]` = `{teamSlugOrName:'SP', action:'pick', map:'Haven'}`; `[6]` = `{action:'remains', map:'Sunset'}`.
  - `parseVeto` Bo1 (6 bans + remains) → 7 itens, 0 picks.
  - `parseMatchPage(match-finished)` → `status:'finished'`, `bestOf:3`, `patch:'13.11'`, `maps.length===3`, players por mapa com `mapPos` 1..3 e totais `mapPos 0`, 10 jogadores no total.
  - `parseMatchPage(match-upcoming)` → `status:'upcoming'`, `maps` vazio, `veto` vazio ou parcial, `past.t1.length>0`.
  - `parseMatchPage(match-tbd)` → `team2 === null`, sem throw.
  - `parseMatchPage('<html></html>')` → objeto com campos `null`/vazios, sem throw.
  - `parseEconomy(economy)` → pistol `{w:2,p:2}` para o time vencedor do exemplo; linha com "–" → `0/0`.
  - `parseUpcomingList(matches-list)` → só ids numéricos.
- [ ] **Step 2:** rodar → falha.
- [ ] **Step 3:** Implementar `lib/vlr-lab-parse.js` (regex/indexOf sobre HTML, como `lib/vlr.js`; nenhum I/O).
- [ ] **Step 4:** rodar → ✓.
- [ ] **Step 5:** Commit `feat(val-lab): VLR match/economy/list parsers`.

### Task 3: Parsers — stats do time e elenco

**Files:**
- Modify: `lib/vlr-lab-parse.js`
- Create: `tests/fixtures/vlr-lab/team-stats.html` (2 mapas, 1 com OT, 1 com W.O.), `team.html`
- Test: `tests/test-vlr-lab-parse.js` (acrescentar)

**Interfaces:**
- Produces:
  - `parseTeamStats(html) → {maps:[…aggregates como em replaceTeamStats], comps:[{map, agents:string[5], times}], games:[{map, playedOn:'YYYY-MM-DD', oppName, roundsFor, roundsAgainst, atkW, atkL, defW, defL, otW, otL, startSide:'atk'|'def', event, stage}]}` — formato real de linha: `"2026/12/10 YFP 13/9 atk 5/7 def 8/2 Day 1 Main Event"`; lado inicial = o primeiro listado; `"OT 3/5"` opcional.
  - `parseRoster(html) → {players:[{playerId, alias, name}], staff:[{alias, role}]}`.

- [ ] **Step 1: Testes falhando:**
  - linha `"2026/12/10 YFP 13/9 atk 5/7 def 8/2 …"` → `{roundsFor:13, roundsAgainst:9, atkW:5, atkL:7, defW:8, defL:2, startSide:'atk', otW:0, otL:0}`.
  - linha `"2026/4/01 Eternal Fire 15/17 atk 4/8 def 8/4 OT 3/5 …"` → `otW:3, otL:5`, `atkW+defW+otW === 15`.
  - linha `"… 12/14 def 5/7 atk 7/5 …"` → `startSide:'def'`.
  - agregado Bind `(88) 72% 63 25 56 32 60% 586 396 53% 473 413` → `{played:88, wins:63, losses:25, atkFirst:56, defFirst:32, atkRw:586, atkRl:396, defRw:473, defRl:413}`.
  - comps: cada comp com 5 agentes e `times` numérico.
  - `parseRoster(team)` → 5 jogadores, staff separado.
- [ ] **Step 2:** rodar → falha. **Step 3:** implementar. **Step 4:** rodar → ✓.
- [ ] **Step 5:** Commit `feat(val-lab): VLR team stats and roster parsers`.

### Task 4: Fila de fetch com frescor e breaker próprio

**Files:**
- Modify: `lib/vlr.js` (exportar `vlrSharedBreakerOpen: () => _vlrOpen()` e `VLR_BROWSER`)
- Create: `lib/vlr-lab-fetch.js`
- Test: `tests/test-vlr-lab-fetch.js`

**Interfaces:**
- Consumes: parsers (Tasks 2–3), store (Task 1).
- Produces:
  - `createLabFetcher({db, httpGet = defaultGet, now = Date.now, sleep = ms=>new Promise(r=>setTimeout(r,ms)), sharedOpen = vlr.vlrSharedBreakerOpen})` → objeto com:
    - `ensureMatch(matchId, {priority=false}) → Promise<void>` — busca na ordem: página da partida (se velha) → stats+elenco dos 2 times (se velhos) → para cada time, partidas terminadas de `past` ainda não em cache (até 15) → economy de cada partida terminada sem `economy_at`.
    - `refreshMatch(matchId) → Promise<void>` — só a página da partida, ignora frescor.
    - `listWeek() → Promise<[{matchId,…}]>` — `/matches`, TTL 30 min (memória).
    - `prefetchWeek(matchIds) → void` (enfileira, não espera).
    - `pending(matchId) → string[]` (o que falta para a partida), `progress() → {queued, done, failed, breakerOpen}`.
  - `httpGet(path) → Promise<{status, body}>`; default usa `https` com `VLR_BROWSER`, timeout 20000.
- Regras: 1 em voo; ≥2500 ms entre requests; `priority` vai para a frente da fila; dedupe por path; breaker do Lab: 4 falhas seguidas (HTTP≠200 **ou** parse vazio — página de partida sem times, stats sem mapas) → aberto 15 min; `sharedOpen()` true → não busca, marca `pending`. Partida terminada já em cache nunca é rebuscada.

- [ ] **Step 1: Testes falhando** (httpGet/now/sleep falsos, DB `:memory:` com mig 139):
  - `two requests are spaced ≥2500 ms` (sleep falso registra durações).
  - `finished match in cache is never refetched` (2× `ensureMatch` → página da partida terminada pedida 1×).
  - `upcoming match page older than 30 min is refetched; younger is not`.
  - `priority ensureMatch jumps the prefetch queue`.
  - `4 empty parses open the Lab breaker and do not touch lib/vlr breaker` (stub de `_vlrNoteFail` não chamado; `progress().breakerOpen === true`).
  - `shared breaker open → no request, pending lists the sections`.
  - `TBD team → no team fetch` (`parseMatchPage` com `team2:null`).
- [ ] **Step 2:** rodar → falha. **Step 3:** implementar. **Step 4:** rodar → ✓ (incluindo testes existentes de `lib/vlr.js`).
- [ ] **Step 5:** Commit `feat(val-lab): on-demand VLR fetch queue with freshness and own breaker`.

### Task 5: Odds — generalizar pairing + mercados Pinnacle

**Files:**
- Modify: `lib/cs-odds-pairing.js` → aceitar `same` e `augeLookup` opcionais
- Create: `lib/val-odds.js`
- Test: `tests/test-val-odds.js` (e os testes CS existentes continuam ✓)

**Interfaces:**
- `findPinnacle(pinMatches, {team1, team2, startAt}, {same = csSame} = {})` — mesmo retorno, + `matchupId` extraído de `m.id` (`/^pin_valorant_(\d+)$/` ou o id numérico que já vier).
- `oddsBlock({pinMatches, team1, team2, startAt, same, augeLookup})` — `augeLookup: null` → `auge: null` sem chamar betby. Default inalterado para o CS.
- `lib/val-odds.js`:
  - `valSame(a, b) → boolean` via `expandAlias` de `lib/valorant-team-aliases.js` + `nameMatches`.
  - `valMarkets({matchupId, swap, bestOf, getHandicaps, getTotals}) → Promise<{series:{handicaps:[{line,oddsT1,oddsT2,fairT1}], totals:[{line,over,under,fairOver}]}, maps:{[pos]:{handicaps, totals}}}>` — `getHandicaps/getTotals` = `pinnacle.getMatchupHandicaps/getMatchupTotals` (period 0 = série, 1..bestOf = mapa); de-vig com `devigEnsemble`; `swap` reorienta home/away para team1/team2. Falha de um período → período ausente, não throw.

- [ ] **Step 1: Testes falhando:**
  - `findPinnacle` com item `{id:'pin_valorant_1642008704', team1:'G2 Esports', team2:'Fnatic', …}` e query `('Fnatic','G2')` → odds invertidas, `matchupId:1642008704`.
  - `oddsBlock(... augeLookup:null)` → `auge === null`.
  - `valMarkets` com handicap `{line:-1.5, oddsHome:2.2, oddsAway:1.7}` e `swap:true` → `oddsT1 === 1.7`; período 2 rejeitando → `maps[2]` ausente.
- [ ] **Step 2–4:** falha → implementar → ✓ (incluir `node tests/run.js` completo: testes CS de pairing intactos).
- [ ] **Step 5:** Commit `feat(val-lab): generalized odds pairing + Pinnacle series/map markets`.

### Task 6: Read model — pool, veto, chance por mapa

**Files:**
- Create: `lib/vlr-lab-read.js`
- Test: `tests/test-vlr-lab-read.js`

**Interfaces:**
- Consumes: store (Task 1).
- Produces (puras sobre DB + objetos):
  - `poolView(db, team1Id, team2Id, {windowDays=90, now}) → {window:{from,to}, currentPatch, rows:[{map, t1:{n, wins, wr, atkPct, defPct, atkFirstN, atkFirstWr, defFirstWr, pickPct, banPct, pistolPct, small:boolean, oldPatchShare}, t2:{…}, history:{t1:{played,wr}, t2:{…}}}]}` — números de `vlr_team_map_games` na janela; `history` = agregado de `vlr_team_map_stats`; pick/ban/pistol de `teamFinishedMatches(…,15)`; `small = n<5`; pool ativo = mapas que aparecem nos vetos das partidas do patch atual em cache (se nenhum, todos com n>0).
  - `vetoPrediction(db, team1Id, team2Id, bestOf) → [{team:1|2, action:'ban'|'pick'|'remains', map, pct}]` — alterna como o formato (Bo3: ban,ban,pick,pick,ban,ban,remains; Bo1: 6 bans + remains; Bo5: ban,ban,pick,pick,pick,pick,remains); cada passo escolhe o mapa ainda livre com maior frequência daquela ação no histórico do time; "permanente" = ban em ≥60% dos vetos.
  - `mapProbabilities({pSeries, bestOf, pool}) → {a:number, b:{[map]:{p, weight}}}` — (a) = `mapProbFromSeries(pSeries, bestOf)`; (b) em logit: `logit(a) + w·(d1 − d2)`, `w = n/(n+10)` com `n = min(n1,n2)` naquele mapa, `dX` = (WR do time no mapa − WR do time em todos os mapas na janela) + 0.02·(saldo médio de rounds no mapa − saldo médio geral); `n=0` → `p = a`.
  - `roundLines(pMap) → {handicap:{mu, sigma}, total:{mu, sigma}}` via `roundDiffParams/roundTotalParams` de `lib/valorant-rounds-model.js`.

- [ ] **Step 1: Testes falhando:**
  - jogos fora da janela de 90 dias não entram em `n`.
  - `atkPct` = atkW/(atkW+atkL) somando os jogos; OT fora do split.
  - mapa jogado 3× → `small:true`.
  - mapa com n=0 para time 2 → `t2.wr === null`, sem NaN em nenhum campo.
  - `vetoPrediction` Bo3 com time que bane Lotus em 4/5 vetos → passo 1 `ban Lotus`, `pct 80`.
  - `vetoPrediction` Bo1 → 7 passos, nenhum pick.
  - `mapProbabilities` Bo1 → `a === pSeries`; Bo3 `pSeries 0.6` → `a` < 0.6 e >0.5; n=0 → `b[map].p === a`; n=40 com d positivo → `b[map].p > a`.
  - `roundLines(0.5).handicap.mu === 0`.
- [ ] **Step 2–4:** falha → implementar → ✓.
- [ ] **Step 5:** Commit `feat(val-lab): pool, veto prediction and per-map probabilities read model`.

### Task 7: Read model — agentes, economia, jogadores, forma/H2H

**Files:**
- Create: `lib/vlr-lab-read-teams.js`
- Test: `tests/test-vlr-lab-read-teams.js`

**Interfaces:**
- Produces:
  - `agentsView(db, teamId) → {[map]:{topComp:{agents, times}, changes:[{in, out, inLast3:number}]}}` — "mudança" = agente presente em ≥2 das 3 últimas partidas do time no mapa (de `vlr_match_players` por `mapPos`) e ausente de `topComp`; `out` = agente da `topComp` ausente nessas mesmas.
  - `economyView(db, teamId) → {all:{pistolW,pistolP,pistolPct,convPct,ecoPct,halfPct,fullPct,n}, byMap:{[map]:{…}}}` — `convPct = convW/convP`, `null` quando `convP 0`.
  - `playersView(db, teamId) → {players:[{playerId, name, n, rating, acs, kast, adr, hsPct, fk, fd, fkfd, agents:[{agent, n}]}], rosterAlert:[{playerId, name, kind:'not_in_roster'|'roster_no_recent'}]}` — médias nas 15 partidas (`mapPos 0`).
  - `formView(db, teamId) → {series:[{date, opp, won, score, event}], wl:{w,l}, avgMargin}` (últimas 10 séries; margem = média de (rounds a favor − contra) por mapa, com sinal).
  - `h2hView(match) → [{date, winner, score, event}]` (de `vlr_matches.h2h_json`).
  - `mapHistoryView(db, teamId, map, {windowDays}) → [{playedOn, opp, score, atk, def, ot, startSide, oldPatch}]`.

- [ ] **Step 1: Testes falhando:**
  - comp mais usada `[Viper,…]` e últimas 3 com Harbor 2× → `changes` tem `{in:'harbor', out:'viper', inLast3:2}`.
  - jogador em 3 partidas recentes e fora do elenco → `rosterAlert` `not_in_roster`; titular sem partidas → `roster_no_recent`.
  - economia "–" agregada não divide por zero (`pistolPct null` quando `pistolP 0`).
  - `formView` com 12 séries → 10, `avgMargin` com sinal.
- [ ] **Step 2–4:** falha → implementar → ✓.
- [ ] **Step 5:** Commit `feat(val-lab): agents, economy, players and form read models`.

### Task 8: Payload, rotas, IA e servir o JS

**Files:**
- Create: `lib/val-lab-payload.js`, `lib/val-match-explain.js`
- Modify: `server.js` — rotas ao lado de `/api/cs-*` (~linha 5575) + rota `/val-lab.js` ao lado de `/edge` (~linha 36959)
- Test: `tests/test-val-lab-payload.js`, `tests/test-val-match-explain.js`

**Interfaces:**
- `buildValMatchPayload({db, matchId, windowDays, pinMatches, fetcher, eloFn = valorantMl.getValorantElo, marketsFn}) → Promise<null | {match, odds, markets, elo:{pTeam1, games1, games2}, probs, pool, veto:{real, predicted}, maps:[{pos, map, lines:{a, b}, pinnacle}], agents:{t1,t2}, economy:{t1,t2}, players:{t1,t2}, form:{t1,t2}, h2h, mapHistory, freshness:{matchAt, t1StatsAt, t2StatsAt, stale:boolean}, pending:string[]}>` — não espera o fetch: chama `fetcher.ensureMatch(matchId,{priority:true})` sem `await` e monta com o que há no DB; `pending = fetcher.pending(matchId)`. `stale` = qualquer dado >7 dias. `veto.predicted` só quando `veto.real` vazio.
  `elo` = `getValorantElo(db, t1, t2, fair?.p1, fair?.p2)` → `{pTeam1: modelP1, games1: eloMatches1, games2: eloMatches2}`;
  `probs = mapProbabilities({pSeries: elo.pTeam1, bestOf, pool})`. Cada item de `maps` traz
  `sideChooser: 1|2|null` (o time que **não** escolheu o mapa; decider → `null`) e, quando o lado inicial não
  é conhecido, `sideScenarios: [{t1Start:'atk', t1AtkPct, t2DefPct}, {t1Start:'def', …}]` (dos números do pool).
- `buildValWeek({fetcher, pinMatches}) → Promise<[{matchId, team1, team2, startAt, event, bestOf, hasVeto, odds, ageMin}]>` — só partidas casadas com Pinnacle (`findPinnacle` com `valSame`), próximos 7 dias.
- `lib/val-match-explain.js`: `VAL_EXPLAIN_SCHEMA`, `buildValExplainPrompt(d, {selectedMaps})`, `explainVal(prompt)` — espelho de `lib/cs-match-explain.js` sobre `runClaudeCli`, system `'Você é um analista de Valorant. Responda só o JSON pedido.'`; o prompt inclui todas as seções do payload e diz explicitamente que (b) é experimental.
- Rotas (todas `sendJson`, erro → `log('WARN','VAL-LAB',…)` + 500):
  - `GET /api/val-week-matches` → `{ok, matches}`
  - `GET /api/val-match?match_id=&days=` → `{ok, ...payload}` | 404 `match_not_found`
  - `POST /api/val-match-refresh` body `{match_id}` → `{ok}` (dispara `fetcher.refreshMatch`)
  - `POST /api/val-prefetch-week` → `{ok, queued}`; `GET /api/val-prefetch-progress` → `{ok, ...progress}`
  - `POST /api/val-match-explain` body `{match_id, days, maps}` → usa `takeAiDailySlot(req,res,'analysis')` e `sendAiCliError(res,'VAL-LAB',out)` existentes.
  - `GET /val-lab.js` → `public/val-lab.js`, `Content-Type: application/javascript; charset=utf-8`, `Cache-Control: no-store`.
- Um único `fetcher` por processo (`createLabFetcher({db})` lazy no server). `pinMatches` = `_valorantMatchesResp.data || []`.

- [ ] **Step 1: Testes falhando:**
  - payload com DB sem dados da partida + fetcher falso → `null`; com partida e sem odds → `odds.pinnacle === null`, demais seções presentes; `pending` repassado do fetcher.
  - `veto.predicted` ausente quando `veto.real` tem itens.
  - `freshness.stale === true` com stats de 8 dias.
  - `buildValWeek` descarta partida sem Pinnacle e partida a >7 dias.
  - `buildValExplainPrompt` contém "experimental" e o nome dos mapas escolhidos.
- [ ] **Step 2–4:** falha → implementar → ✓; `node -c server.js`.
- [ ] **Step 5:** Commit `feat(val-lab): payload, routes and AI reading`.

### Task 9: UI do Valorant Lab

**Files:**
- Create: `public/val-lab.js`
- Modify: `public/lol-live-dashboard.html` — botão `⚗ Valorant Lab` ao lado de `#csLabBtn` (~linha 1381), container `#valLab` ao lado de `#csLab` (~1429) com o mesmo CSS base (`#valLab{display:none} #valLab.open{display:block}`), `<script src="/val-lab.js"></script>` no fim do body; `toggleCsLab`/`toggleDraftLab`/`toggleDotaLab` fecham `#valLab` e vice-versa.
- Modify (P3): extrair de `csOddsHeader` a parte Pinnacle/justo para `oddsFairLines(o, t1, t2)` reutilizada pelos dois Labs.

**Interfaces:**
- Consumes: rotas da Task 8; globais da página `el()`, `csWhen`, `csPct`, `aiErrMsg`.
- Produces: `toggleValLab(force)`, `valLoadWeek()`, `valOpenMatch(id, days)`.
- Comportamento: lista da semana com botão "Pré-carregar semana" (mostra `progress`); abrir partida → render imediato + re-poll de `/api/val-match` a cada 3 s enquanto `pending.length>0` (máx. 3 min), indicador "atualizando VLR… k pendentes"; seções na ordem do esboço do spec; mapas por veto real ou cliques; cada cartão de mapa mostra (a) e (b) lado a lado com o selo de (b); n<5 com ⚠; aviso de >7 dias; patch antigo marcado; botão "Atualizar veto" → POST refresh + re-poll; botão IA → `/api/val-match-explain` com os mapas escolhidos, aviso "leitura da IA — não é sinal de aposta".

- [ ] **Step 1:** Implementar `public/val-lab.js` + mudanças no HTML.
- [ ] **Step 2:** `node -c public/val-lab.js` e `node tests/run.js` → sem falhas.
- [ ] **Step 3: Smoke manual** — reiniciar o server (matar só o filho `server.js`; o launcher relança), abrir `/edge` → Valorant Lab → lista aparece; abrir 1 partida real → seções preenchem; "Atualizar veto"; IA responde. CS Lab continua abrindo e mostrando o cabeçalho de odds igual.
- [ ] **Step 4:** Commit `feat(val-lab): Valorant Lab screen`.
