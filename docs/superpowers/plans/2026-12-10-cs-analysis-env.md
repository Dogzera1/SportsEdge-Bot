# Ambiente de análise de CS (fase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Estender o CS Lab do `/edge` com partidas da semana, mapa pool HLTV (pick/ban, CT/TR, pistols), lado do mapa, veto e odds Pinnacle/auge, alimentado por uma coleta semanal via Claude in Chrome.

**Architecture:** O navegador só **captura** (texto da página + links) e grava JSON bruto em `data/hltv/<data>/`. Todo parsing é Node puro e testável (`lib/hltv-parse.js`). Um script de ingest grava no SQLite (migration 136). Uma lib de visão (`lib/cs-analysis.js`) monta o JSON da tela; endpoints finos no `server.js`; UI inline no `#csLab`.

**Tech Stack:** Node 18+ (sem framework), better-sqlite3, runner próprio `tests/run.js`, HTML/JS inline em `public/lol-live-dashboard.html`, Claude in Chrome para a coleta.

**Spec:** `docs/superpowers/specs/2026-12-10-cs-analysis-env-design.md`

## Global Constraints

- Display-only: nada aqui escreve em `tips`, EV, Kelly, stake ou alimenta treino. `cs_team_stats` **não é tocada**.
- Schema só via `migrations/index.js`; nova migration `136_hltv_cs_tables`, declarada após `135_*`.
- Janela das estatísticas: **últimos 3 meses** (`window_end` = dia da coleta, `window_start` = −3 meses).
- Partidas coletadas: próximos **7 dias**, só as que casam com **Pinnacle (`/cs-matches`) ou auge.bet** (mesmos 2 times, início **±6h**).
- Amostra pequena: **n < 5 mapas** → `small_sample: true`. Coleta velha: **> 7 dias** → `stale: true`.
- Simulação de veto escondida quando existe veto real.
- Casamento de nomes: `nameMatches` de `lib/name-match` com `CS_ALIASES` de `lib/esports-aliases` (não criar normalizador novo).
- Coleta: uma aba, uma página por vez, espera 3–6 s; desafio que peça clique/captcha → **parar** e pedir ao usuário.
- Fixtures de teste: texto escrito à mão imitando a HLTV — nunca páginas reais da HLTV no repo.
- Arquivos novos ≤ 1000 linhas, linhas ≤ 120 chars, `const`/`let`, `module.exports` no fim.
- Testes: módulo exporta `function (t)`, `t.test(name, fn)`, `t.assert(cond, msg)`; rodar com Node 22 (`~/tools/node22/node.exe tests/run.js`).

## Review Focus

1. Time da partida sem página de mapas coletada (time novo/tier baixo) → a tela mostra o outro time e "sem dados HLTV" no lado faltante, sem quebrar. *(teste na Task 4)*
2. Mapa no pool de um time e ausente no do outro → linha aparece com `null` do lado ausente, não some. *(Task 4)*
3. Partida HLTV com nome diferente do Pinnacle ("1win" × "1W", "Natus Vincere" × "NAVI") → casa via aliases; se não casar, bloco de odds `null` e partida ainda listada se casou com a outra casa. *(Task 3)*
4. Percentuais com vírgula/sem `%`/"-" na HLTV (mapa nunca jogado) → parser devolve `null`, não `NaN`. *(Task 1)*
5. Recoleta no mesmo dia → upsert sem duplicar linhas. *(Task 2)*

---

### Task 1: Parser das páginas HLTV

**Files:**
- Create: `lib/hltv-parse.js`
- Create: `tests/fixtures/hltv/` (`matches.json`, `match-preveto.json`, `match-postveto.json`, `team-maps.json`, `team-map.json`, `map-side.json`)
- Test: `tests/test-hltv-parse.js`

**Interfaces:**
- Consumes: captura bruta `{ kind, url, capturedAt, text, links: [{text, href}] }` (formato produzido pelo roteiro da Task 6; `href` sem query string).
- Produces:
  - `parseMatchesList(cap) → [{ matchId:number, slug:string }]` (de links `/matches/<id>/<slug>`, únicos)
  - `parseMatchPage(cap) → { matchId, team1:{id,name,slug}, team2:{...}, event:string, startAt:string|null, bestOf:number|null, isLan:boolean, vetoSim:[{step:number, text:string, pct:number|null}], veto:[string], maps:[string] }` — `maps` vazio quando só há "TBA"; `veto` vazio no pré-veto
  - `parseTeamMaps(cap) → { teamId, maps:[{ map, wins, draws, losses, winPct, pickPct, banPct, fkRoundWinPct, fdRoundWinPct, mapUrlId:number|null }] }`
  - `parseTeamMap(cap) → { teamId, mapId, map, played, wins, draws, losses, roundsPlayed, roundsWon, pistols, pistolsWon, ctRoundPct, tRoundPct, pickPct, banPct }`
  - `parseMapSide(cap) → { mapId, map, ctRoundPct, tRoundPct, ctPistolPct, tPistolPct, ctR2ConvPct, tR2ConvPct }`
  - `pct(str) → number|null` (aceita `"60.0%"`, `"60,0%"`, `"60"`; `"-"`/vazio → `null`)

Rótulos a procurar no `text` (linhas `label` seguidas do valor), confirmados no teste de viabilidade: `Wins / draws / losses`, `Win rate`/`Win percent`, `Pick %`/`Pick percent`, `Ban %`/`Ban percent`, `Times played`, `Total rounds played`, `Rounds won`, `Pistol rounds`, `Pistol rounds won`, `CT round win percent`, `T round win percent`, `Round win-% after getting first kill`, `Round win-% after receiving first death`; mapa geral: valor **antes** do rótulo (`51.6%` / `CT round win`, `T round win`, `CT win pistol`, `T win pistol`, `CT Round 2 conversion`, `T Round 2 conversion`). Veto: linhas `N. <texto>` seguidas de `NN%` na simulação; no pós-veto, linhas `N. <texto>` sem %.

- [ ] **Step 1: Escrever fixtures** com os valores do teste de viabilidade (Vitality id 9565: Dust2 11/0/4, 73.3%, pick 68.4%, ban 0.0%, CT 60.0%, T 55.2%, pistols 30/17; Dust2 geral CT 51.6% / T 48.4%; partida 2400791 Vitality × 1win com simulação "1. 1win removes Nuke" 84%, Bo3 LAN, mapas TBA) e uma pós-veto com `veto` real e mapas `Dust2, Cache, Mirage`.
- [ ] **Step 2: Escrever testes que falham**
  - `parseTeamMap: Dust2 Vitality` → `ctRoundPct === 60`, `tRoundPct === 55.2`, `pistols === 30`, `pistolsWon === 17`, `wins === 11`, `losses === 4`
  - `parseTeamMaps: pick/ban` → Dust2 `pickPct === 68.4`, `banPct === 0`
  - `parseMapSide: Dust2` → `ctRoundPct === 51.6`, `tRoundPct === 48.4`
  - `parseMatchPage pré-veto` → `vetoSim[0]` = `{step:1, text:'1win removes Nuke', pct:84}`, `veto.length === 0`, `maps.length === 0`, `bestOf === 3`, `isLan === true`, `team1.id === 9565`
  - `parseMatchPage pós-veto` → `maps` = `['Dust2','Cache','Mirage']`, `veto.length > 0`
  - `parseMatchesList` → ids únicos, ignora links não-partida
  - `pct` → `pct('60,0%') === 60`, `pct('-') === null`, `pct('') === null` *(Review Focus 4)*
- [ ] **Step 3: Rodar** `~/tools/node22/node.exe tests/run.js` → FAIL (`Cannot find module '../lib/hltv-parse'`).
- [ ] **Step 4: Implementar** `lib/hltv-parse.js` com as funções acima (busca rótulo → próxima linha; para mapa geral, linha anterior).
- [ ] **Step 5: Rodar** a suíte → PASS.
- [ ] **Step 6: Commit** `feat(cs-lab): HLTV page parsers (display-only)`

### Task 2: Tabelas + ingest

**Files:**
- Modify: `migrations/index.js` (adicionar `136_hltv_cs_tables` após `135_tip_user_action_real_odds`)
- Create: `lib/hltv-cs-store.js`
- Create: `scripts/cs-hltv-ingest.js`
- Test: `tests/test-hltv-cs-store.js`

**Interfaces:**
- Consumes: saídas da Task 1.
- Produces:
  - Tabelas exatamente como na spec (`hltv_teams`, `hltv_team_map_stats`, `hltv_map_side_stats`, `hltv_matches`; PKs da spec; `*_json` como TEXT; datas `YYYY-MM-DD` / ISO).
  - `ingestCaptureDir(db, dir, { windowStart, windowEnd }) → { teams, teamMaps, mapSides, matches, errors:[{file, message}] }` — lê todos `*.json` da pasta, despacha por `kind` (`matches|match|team-maps|team-map|map-side`) para o parser e faz upsert numa transação; arquivo que falha entra em `errors` e não aborta os outros.
  - CLI: `node scripts/cs-hltv-ingest.js <dir>` (janela padrão = 3 meses até a data do nome da pasta), imprime o resumo.

- [ ] **Step 1: Testes que falham** (DB `:memory:` + `migrations.find(m => m.id === '136_hltv_cs_tables').up(db)`; fixtures da Task 1 copiadas para uma pasta temporária):
  - `ingest: grava 1 time, 1 mapa, 1 lado, 1 partida` (contagens)
  - `ingest: rodar 2x não duplica` → `COUNT(*)` igual *(Review Focus 5)*
  - `ingest: arquivo inválido vira errors e o resto entra`
- [ ] **Step 2: Rodar** → FAIL.
- [ ] **Step 3: Implementar** migration (`CREATE TABLE IF NOT EXISTS`), `lib/hltv-cs-store.js` (`INSERT … ON CONFLICT DO UPDATE`) e o CLI.
- [ ] **Step 4: Rodar** suíte + `node -c server.js` → PASS (inclui `test-migrations-order`).
- [ ] **Step 5: Commit** `feat(cs-lab): hltv tables (mig 136) + capture ingest`

### Task 3: Casamento HLTV ↔ Pinnacle/auge

**Files:**
- Create: `lib/cs-odds-pairing.js`
- Test: `tests/test-cs-odds-pairing.js`

**Interfaces:**
- Consumes: `nameMatches` (`lib/name-match`), `CS_ALIASES` (`lib/esports-aliases`), `devigEnsemble` (`lib/devig`), `findMatchOdds` (`lib/betby-odds`).
- Produces:
  - `findPinnacle(pinMatches, { team1, team2, startAt }) → { t1:number, t2:number, fetchedAt } | null` — `pinMatches` = array de `/cs-matches` (`{team1, team2, time, odds:{t1,t2,bookmaker,_fetchedAt}}`); alinha a orientação (troca t1/t2 se os nomes vierem invertidos); só `bookmaker` Pinnacle; início ±6h.
  - `async oddsBlock({ pinMatches, team1, team2, startAt, augeLookup = findMatchOdds }) → { pinnacle:{t1,t2}|null, fair:{p1,p2}|null, auge:{t1,t2,vsFairPct1,vsFairPct2}|null }` — `fair` via `devigEnsemble([t1,t2])`; `vsFairPct = (odd × p_justa − 1) × 100`, 1 casa; erro da auge → `auge: null`.
  - `isBettable(block) → boolean` (Pinnacle ou auge presentes).

- [ ] **Step 1: Testes que falham**
  - `findPinnacle: '1win' casa com '1W'` *(Review Focus 3; se `CS_ALIASES` não tiver `1win`, adicionar `'1win': ['1w']` no próprio `lib/esports-aliases.js`)*
  - `findPinnacle: nomes invertidos trocam t1/t2`
  - `findPinnacle: início a 7h de distância → null`
  - `oddsBlock: sem Pinnacle e auge presente → pinnacle null, fair null, auge com vsFair null, isBettable true`
  - `oddsBlock: augeLookup lança → auge null`
- [ ] **Step 2: Rodar** → FAIL. **Step 3: Implementar.** **Step 4: Rodar** → PASS.
- [ ] **Step 5: Commit** `feat(cs-lab): HLTV↔Pinnacle/auge odds pairing`

### Task 4: Visão da partida + endpoints

**Files:**
- Create: `lib/cs-analysis.js`
- Modify: `server.js` (junto de `/api/cs-match-analyze`, ~linha 5553)
- Test: `tests/test-cs-analysis.js`

**Interfaces:**
- Consumes: tabelas da Task 2, `oddsBlock`/`isBettable` da Task 3, `predictMatch` (`lib/cs-match-predict`).
- Produces:
  - `listWeekMatches(db, { now = Date.now() }) → [{ matchId, team1, team2, event, startAt, bestOf, isLan, collectedAt, stale }]` — `startAt` entre agora e +7 dias, ordenado por início.
  - `matchView(db, matchId, { now = Date.now() }) → { match, collectedAt, stale, vetoSim:[]|null, veto:[], maps:[], pool:[{ map, side:{ctRoundPct,tRoundPct,ctPistolPct,tPistolPct}|null, t1:Row|null, t2:Row|null }] }` com `Row = { played, wins, losses, winPct, pickPct, banPct, ctRoundPct, tRoundPct, pistolPct, small_sample }`; `vetoSim` = `null` quando `veto` não vazio; pool = união dos mapas dos dois times ordenada por (pick do t1 + pick do t2) desc.
  - `GET /api/cs-week-matches` → `{ ok, matches }`; `GET /api/cs-match-maps?match_id=N` → `{ ok, ...matchView, odds: await oddsBlock(...), elo: predictMatch(db,{team1,team2}) }`; 404 `{ ok:false, error:'match_not_found' }`. Leitura apenas.

- [ ] **Step 1: Testes que falham** (DB memória + mig 136 + linhas inseridas à mão):
  - `matchView: mapa só no pool do t1 → t2 null` *(Review Focus 2)*
  - `matchView: time sem linhas → t2 null em todos os mapas, sem erro` *(Review Focus 1)*
  - `matchView: played 4 → small_sample true; played 5 → false`
  - `matchView: collectedAt há 8 dias → stale true; 6 dias → false`
  - `matchView: veto real presente → vetoSim null`
  - `listWeekMatches: partida em 8 dias fica fora`
- [ ] **Step 2: Rodar** → FAIL. **Step 3: Implementar** `lib/cs-analysis.js` e as 2 rotas. `pinMatches` = `_csMatchesResp.data` (cache que a rota `/cs-matches` já mantém, server.js ~8026); cache vazio → `odds.pinnacle` `null` (sem HTTP do servidor para si mesmo).
- [ ] **Step 4: Rodar** suíte + `node -c server.js` → PASS.
- [ ] **Step 5: Commit** `feat(cs-lab): week matches + match map view endpoints`

### Task 5: Tela no CS Lab

**Files:**
- Modify: `public/lol-live-dashboard.html` (markup `#csLab` ~1406; JS do CS Lab ~2878)

**Interfaces:**
- Consumes: `/api/cs-week-matches`, `/api/cs-match-maps` (Task 4); `csAnalyze` existente continua.
- Produces: no `#csLab`, acima dos campos atuais: (1) lista "Partidas da semana" com aviso de coleta velha; (2) ao clicar: cabeçalho (Pinnacle, justo, Elo, auge com % vs justo e a nota fixa "auge acima da Pinnacle foi sinal adverso no football (n=15) — não é edge garantido"); (3) simulação de veto (se houver); (4) tabela do mapa pool como no esboço da spec (⚠ em `small_sample`, "sem dados HLTV" em `null`); (5) chips de mapa clicáveis — selecionar mapas filtra para cartões por mapa lado a lado com o lado do mapa; veto real pré-seleciona os chips. Preenche `csTeam1/csTeam2` ao escolher a partida.

- [ ] **Step 1: Implementar** markup + JS (mesmas classes `dl-*`/`btn` do Lab; escapar nomes com a função de escape já usada no arquivo).
- [ ] **Step 2: Validar sintaxe** dos scripts inline (`new Function` em cada `<script>` sem `src`) → 0 erros.
- [ ] **Step 3: Verificar no navegador** com o servidor local e dados das Tasks 1–2 ingeridos (fixtures servem): lista aparece, clique abre a partida, chips filtram, ⚠ aparece em amostra pequena. Screenshot.
- [ ] **Step 4: Commit** `feat(cs-lab): week matches, map pool and veto UI`

### Task 6: Roteiro de coleta + primeira coleta real

**Files:**
- Create: `.claude/skills/cs-hltv-collect/SKILL.md`
- Create: `scripts/cs-hltv-targets.js`

**Interfaces:**
- Consumes: `parseMatchesList`/`parseMatchPage` (Task 1), `findPinnacle` + auge (Task 3), CLI de ingest (Task 2).
- Produces:
  - `node scripts/cs-hltv-targets.js <dir>` → lê as capturas `match` já feitas na pasta, consulta `/cs-matches` local e auge, imprime JSON `{ keep:[matchId], drop:[{matchId, reason}], teams:[{id, slug}] }` (próximos 7 dias, Pinnacle **ou** auge, ±6h).
  - SKILL.md com: pré-requisito (servidor local rodando); captura padrão = um snippet JS que devolve `{kind,url,capturedAt,text:contentCol.innerText,links:[{text,href(pathname)}]}` gravado como `data/hltv/<YYYY-MM-DD>/<kind>-<id>.json`; ordem: `/matches` → páginas de partida → `cs-hltv-targets` → por time `stats/teams/maps/<id>/<slug>?startDate&endDate` → `stats/teams/map/<mapId>/<id>/<slug>?…` para cada mapa do pool → `stats/maps/map/<mapId>/<Nome>?…` por mapa ativo → `node scripts/cs-hltv-ingest.js <pasta>`; ritmo 3–6 s, uma aba; **parar** em desafio com clique/captcha; pós-veto = recapturar 1 partida + ingest; fechar a aba no fim.

- [ ] **Step 1: Teste do targets** em `tests/test-cs-hltv-targets.js` com lógica pura extraída para uma função `selectTargets(matchCaps, pinMatches, augeHits, now)` no próprio script (exportada): partida sem casa → `drop` com `reason:'no_odds'`; partida em 8 dias → `drop` `'out_of_window'`; times deduplicados.
- [ ] **Step 2: Rodar** → FAIL. **Step 3: Implementar** script + SKILL.md. **Step 4: Rodar** → PASS.
- [ ] **Step 5: Coleta real** seguindo o SKILL.md (sessão com o usuário presente) → ingest sem `errors` → `/edge` mostra as partidas reais. Registrar no fim: nº de páginas, minutos, partidas mantidas/descartadas.
- [ ] **Step 6: Commit** `feat(cs-lab): HLTV weekly collection runbook + targets` (sem commitar `data/`, que é gitignored).
