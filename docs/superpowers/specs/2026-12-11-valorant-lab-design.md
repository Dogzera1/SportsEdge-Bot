# Valorant Lab — ambiente de análise completo — design

Data: 2026-12-11 · Status: aguardando aprovação do usuário

## Intenção

O usuário analisa apostas de Valorant manualmente e quer o mesmo apoio que o CS Lab dá ao CS
(`docs/superpowers/specs/2026-12-10-cs-analysis-env-design.md` + `2026-12-11-cs-lab-history-design.md`):
uma tela que junte, por partida apostável, tudo que pesa na decisão — mapas, lados, veto, forma, H2H,
agentes, economia, jogadores — cruzado com o que o projeto já sabe (odds Pinnacle, preço justo, Elo,
modelo de rounds), mais a leitura por IA. Pedido explícito: **"o sistema de análise mais completo
possível"**, com o escopo do CS **mais** estatísticas de agentes (opção b: comp mais usada por mapa
**e** mudanças recentes de agente).

## Objetivos

1. **Lista da semana**: partidas de Valorant dos próximos ~7 dias que têm odd na Pinnacle
   (`/valorant-matches`) — as apostáveis. Mostra hora, evento, formato, se o veto já saiu, idade dos dados.
2. **Cabeçalho da partida**: Pinnacle ML + preço justo sem vig; mercados de série (handicap de mapas,
   total de mapas) e por mapa (handicap/total de rounds) via `/odds-markets?game=valorant[&period=N]`,
   cada um com preço justo; prob. do Elo (`valorant-ml.seriesWinProb`); linha justa do modelo de rounds
   por mapa (`valorant-rounds-model`). auge.bet só se `lib/betby-odds.js` cobrir Valorant (hoje não
   aparece no grep — o construtor confirma; se não cobrir, omitir sem criar integração nova).
3. **Pool de mapas (pré-veto)**, os dois times lado a lado, por mapa do pool ativo: jogos, W/L, WR,
   **% rounds no ATK e na DEF**, **lado inicial** (ATK 1st/DEF 1st) e WR por lado inicial, **pick % e
   ban %** (derivados dos vetos das últimas partidas), **pistol %**, n e idade de cada número.
4. **Previsão de veto**: sequência provável a partir do histórico de pick/ban de cada time (bans
   "permanentes" = banido em ≥60% dos vetos recentes). Some quando o veto real existir.
5. **Pós-veto**: o veto real da página da partida (botão "atualizar"), ou o usuário clica os mapas;
   um cartão por mapa com comparativo dos dois times, lado provável de início (quem escolhe o lado é o
   time que não escolheu o mapa — VLR nem sempre informa; quando não informar, mostrar os dois cenários),
   linha justa de rounds do modelo e odd Pinnacle daquele mapa se houver.
6. **Agentes (opção b)**: por mapa, a composição mais usada de cada time (contagem) e as **mudanças
   recentes** — agentes que entraram/saíram nas últimas 3 partidas naquele mapa vs a comp habitual.
   Patch de cada partida exibido; partidas de patch anterior ao atual marcadas.
7. **Economia**: por time (e por mapa quando n permitir), pistols ganhos/jogados, conversão pós-pistol
   (round 2/14), WR em eco/half/full buy, a partir das abas Economy das partidas recentes.
8. **Jogadores**: elenco atual; por jogador, médias nas partidas recentes — rating, ACS, KAST, ADR, HS%,
   FK, FD, FK−FD, agentes mais jogados. **Alerta de elenco**: jogador nas partidas recentes que não está
   no elenco atual, ou titular atual sem partidas recentes (stand-in / troca).
9. **Forma, H2H e histórico por mapa**: forma W-L (últimas 10 séries), margem média de rounds, H2H do
   par (da página da partida), lista por mapa das partidas recentes com placar por lado.
10. **Leitura por IA** de toda a tela (mesmo padrão do CS: `lib/claude-cli.js`, CLI local, plano Max,
    sem API key), com schema estruturado.
11. **Confiabilidade visível**: toda célula tem n e idade; n<5 mapas aparece marcado (não escondido);
    dados com mais de 7 dias avisam; amostra de patch antigo marcada.

## Não-objetivos

- Emitir tips, mexer em EV/Kelly/stake, alimentar modelos ou treino do bot. **Display-only**, como os outros Labs.
- Valorant ao vivo (live fair odds existe para LoL/CS; Valorant ao vivo fica fora desta fase).
- Cron/coleta agendada pelo bot.
- Tocar nas tabelas `valorant_team_map_stats`/`valorant_team_agent_stats` (escritas só pelo scraper
  thespike via `/admin/sync-thespike`, hoje vazias — candidato a limpeza separada, não nesta entrega).

## Anti-objetivos (falha mesmo que "funcione")

- Mostrar número velho, de amostra minúscula ou de patch antigo como se fosse confiável.
- Martelar o VLR: nada de paralelismo, nada de re-baixar página que não muda.
- Criar segunda versão de algo que já existe (P3): odds/fair, IA, aliases, Elo, modelo de rounds
  são **reusados**, não reescritos.

## Restrições

- Node 18+ sem framework; SQLite better-sqlite3; schema só via `migrations/index.js` (próxima: `139_*`).
  Arquivos novos ≤1000 linhas (o `lol-live-dashboard.html` já é monólito: o JS novo vai em arquivo próprio).
- Roda local (`npm run server` → `/edge`).
- VLR é HTML raspado por regex (frágil por design, como `lib/vlr.js`): toda extração concentrada num
  módulo de parsers puros, fácil de ajustar.
- Ritmo: 1 request VLR em voo por vez no processo, ≥2,5 s entre requests, timeout 20 s.
- *(Decisão do assistente, revisão do construtor:)* **breaker próprio do Lab**. O breaker de `lib/vlr.js`
  (em memória, no processo do server) também protege o settle por mapa (`/settle` MAP N) e o enriquecimento
  ao vivo; falhas de parser novo do Lab **não contam** para ele. O Lab só **consulta** o breaker
  compartilhado antes de cada fetch (se aberto, não busca) — exportar um `isOpen` de `lib/vlr.js`.
  User-Agent: o `VLR_BROWSER` usado em `_cachedGet`.

## Viabilidade (testado 2026-12-11, fetch direto do Node, todos HTTP 200)

| Página | URL | Campos |
|---|---|---|
| Partidas futuras | `/matches` | links `/<id>/<slug>` |
| Partida | `/<id>/<slug>` | times `/team/<id>/<slug>`, Bo, patch, **veto em texto** ("SP ban Lotus; GODX ban Bind; SP pick Haven; …; Sunset remains"), H2H, "Past Matches" dos dois times, scoreboard por jogador (Rating, ACS, K/D/A, KAST, ADR, HS%, FK, FD) por mapa e total |
| Economia | `/<id>/<slug>/?game=all&tab=economy` | Pistol won, Conv., Eco/Half/Full buy vs Eco/Half/Full (ganhos/jogados) por time |
| Stats do time | `/team/stats/<id>/<slug>/` | por mapa: WIN%, W, L, ATK 1st, DEF 1st, ATK RWin% (RW/RL), DEF RWin% (RW/RL), composições de agentes (contagem), partidas recentes no mapa com placar e split por lado (ex.: "13/9 atk 5/7 def 8/2") |
| Time | `/team/<id>/<slug>` | elenco atual (jogadores + staff) |

Página de stats do time é grande (~1,6 MB HTML) — parsear e descartar, nunca guardar o HTML.

**Janela (verificado 2026-12-11):** a página de stats do time **ignora** `?timespan=` — os agregados do
topo são de **todo o histórico** (ex.: Fnatic Bind 88 jogos, multi-ano). Por isso *(decisão do assistente,
revisão do construtor)* os números do pool **não** usam esses agregados: são **calculados por nós** a
partir da lista de partidas por mapa da mesma página (data, adversário, placar, split ATK/DEF, lado
inicial), na janela padrão de **90 dias** (seletor 30d/90d/6m como o CS). O agregado de todo o histórico
aparece só como coluna secundária ("histórico"). Pick/ban %, pistols, economia, jogadores e
comps-por-partida vêm das partidas em cache (profundidade **15** partidas terminadas por time, para
reduzir n<5); cada partida tem patch. Linhas da lista por mapa ganham patch por data (partidas anteriores
à 1ª data vista do patch atual nas partidas em cache = patch antigo).

## Abordagens consideradas

- **1) Busca sob demanda no servidor com cache no SQLite (escolhida — decisão do assistente, o usuário
  deixou o "como" em aberto ao pedir "o mais completo possível").** Abrir uma partida dispara a busca do
  que estiver velho; o resto vem do banco. Sem sessão do Claude, sem cron; primeira abertura mais lenta.
- 2) Coleta em lote agendada — mais um cron (P3) e dados envelhecendo entre coletas; veto desatualizado.
- 3) Coleta pelo Claude in Chrome como no CS — só fazia sentido porque a HLTV bloqueia fetch direto; o VLR não bloqueia.

## Design

### Fluxo
1. Usuário abre **Valorant Lab** no `/edge` → lista da semana (VLR `/matches` casado com Pinnacle;
   TTL 30 min).
2. Clica numa partida → a tela mostra **na hora** o que já estiver no banco e dispara a atualização do
   que estiver velho, preenchendo seções conforme chegam (carregamento progressivo, ordem: partida →
   stats dos 2 times → elenco → partidas recentes (overview + economy)). Indicador "atualizando VLR… 7/22".
3. Botão **"Pré-carregar semana"** na lista: enfileira tudo das partidas listadas em segundo plano
   (mesma fila, mesma cadência), com progresso. Abrir uma partida fura a fila.
4. Botão **"Atualizar veto"** na partida: re-busca só a página da partida.

### Cache (frescor)
| Dado | Validade |
|---|---|
| Página de partida futura (veto/H2H/past) | 30 min |
| Stats do time, elenco | 12 h |
| Partida terminada (overview + economy) | permanente (não muda) |
| Lista da semana | 30 min |

Profundidade: últimas **15 partidas terminadas** de cada time (da lista "Past Matches"/stats). Depois da
primeira semana, só partidas novas são baixadas (~2–3 por time/semana).

### Chance por mapa (decisão do usuário: "a e b juntos")
O modelo de rounds (`valorant-rounds-model` → `roundDiffParams`/`roundTotalParams`) precisa de `pMap`
(chance do time 1 ganhar o mapa). Cada cartão de mapa mostra **duas** linhas justas lado a lado:
- **(a) Elo da série → mapa (principal).** `seriesWinProb` do Elo convertido para prob. por mapa pela
  inversa da fórmula de série (reusar o helper existente de série↔mapa do pricing esports, 
  `mapProbFromSeries` em `lib/lol-series-model.js:75`; não reescrever). Mesmo valor em todos os mapas — selo "Elo da série, igual em todos os mapas".
- **(b) Elo ajustado pelo mapa (experimental).** Parte do (a) em logit e soma o desvio do time no mapa
  na janela de 90 dias (WR e saldo de rounds dos dois times naquele mapa, vs a média do próprio time em
  todos os mapas na mesma janela), **encolhido para zero pela amostra** (peso n/(n+n0), n0 = 10 mapas;
  com n pequeno o (b) ≈ (a)). Selo visível "experimental · não validado"; nunca exibido sozinho, sempre
  ao lado do (a). Coeficientes e forma exata ficam no read model, em um lugar só, com teste.
- Odd Pinnacle do mapa (de-vig) ao lado das duas, quando existir.
Validar o (b) contra resultados (Brier (a) vs (b) em mapas passados do cache) fica como passo seguinte,
fora desta entrega; até lá o selo experimental permanece.

### Módulos
- `lib/vlr-lab-parse.js` — parsers **puros** (HTML → objeto) por tipo de página; zero I/O.
- `lib/vlr-lab-fetch.js` — fila única (1 em voo, ≥2,5 s), breaker de `lib/vlr.js`, regras de frescor,
  grava no banco via store. Expõe `ensureMatch(matchId, {priority})`, `prefetchWeek()`, `progress()`.
- `lib/vlr-lab-store.js` — upserts e leituras das tabelas `vlr_*`.
- `lib/vlr-lab-read.js` — modelo de leitura da tela: agrega pool, pick/ban, previsão de veto, agentes
  (comp + mudanças), economia, jogadores, alerta de elenco, forma/H2H/histórico por mapa, n/idade/patch.
- `lib/val-odds-pairing.js` **ou** generalizar `lib/cs-odds-pairing.js` para receber o jogo e os aliases
  (preferível: generalizar — P3) — casa VLR ↔ Pinnacle (`lib/valorant-team-aliases.js`, kickoff ±6 h).
- `lib/val-match-explain.js` — prompt + schema da IA, espelho de `lib/cs-match-explain.js`, sobre `lib/claude-cli.js`.
- `public/val-lab.js` — UI do Valorant Lab; `lol-live-dashboard.html` ganha só o botão, o container
  `#valLab` e o `<script src>`. Peças de UI genéricas do CS (cabeçalho odds/justo, linha de série, cartão
  de forma) reaproveitadas — extrair para função compartilhada em vez de copiar.

### Dados (migration 139)
- `vlr_teams(team_id PK, name, slug, name_norm, roster_json, roster_at, stats_at)`
- `vlr_team_map_stats(team_id, map, played, wins, losses, atk_first, def_first, atk_rw, atk_rl, def_rw,
  def_rl, fetched_at, PK(team_id, map))` — agregado de todo o histórico (só coluna secundária).
- `vlr_team_map_games(team_id, map, played_on, opp_name, rounds_for, rounds_against, atk_w, atk_l, def_w,
  def_l, ot_w, ot_l, start_side, event, stage, fetched_at, PK(team_id, map, played_on, opp_name))` — a
  lista por mapa; base dos números do pool por janela.
- `vlr_team_map_comps(team_id, map, comp_key, agents_json, times, fetched_at, PK(team_id, map, comp_key))`
- `vlr_matches(match_id PK, slug, team1_id, team2_id, event, stage, start_at, best_of, patch, status
  ('upcoming'|'live'|'finished'), veto_json, h2h_json, past_json, winner_id, score, fetched_at, economy_at)`
- `vlr_match_maps(match_id, map_pos, map, picked_by, t1_rounds, t2_rounds, t1_atk_rw, t1_def_rw,
  t2_atk_rw, t2_def_rw, t1_start_side, PK(match_id, map_pos))`
- `vlr_match_players(match_id, map_pos (0 = total), player_id, player_name, team_id, agent, rating,
  acs, k, d, a, kast, adr, hs_pct, fk, fd, PK(match_id, map_pos, player_id))`
- `vlr_match_economy(match_id, map_pos (0 = total), team_id, pistol_w, pistol_p, eco_w, eco_p,
  half_w, half_p, full_w, full_p, PK(match_id, map_pos, team_id))`

Índices: `vlr_matches(team1_id, start_at)`, `(team2_id, start_at)`, `vlr_match_players(player_id)`.
Todas OLAP leves (tela local), nenhuma em caminho quente do bot.

### Servidor (rotas novas, todas display-only, sem efeito em tips)
- `GET /api/val-week-matches` — lista + odds casadas + idade.
- `GET /api/val-match?match_id=` — payload completo do modelo de leitura + `pending` (o que ainda está
  sendo buscado). A tela re-consulta enquanto `pending` não estiver vazio.
- `POST /api/val-match-refresh?match_id=` — força re-busca da página da partida (veto).
- `POST /api/val-prefetch-week` / `GET /api/val-prefetch-progress`.
- `POST /api/val-match-explain` — IA.

### Tela (esboço)
```
┌ Valorant Lab ─ Partidas da semana ─────── [Pré-carregar semana 12/40] ┐
│ Fnatic vs G2 · Red Bull Home Ground · Bo3 · 18:00 · veto ✓ · 2h       │
├ Fnatic vs G2 ─────────────────────────────── [Atualizar veto] [IA] ───┤
│ Pinnacle 1.80/2.02 · justo 53%/47% · Elo 55% · handicap mapas ±1.5 …   │
│ Elenco: G2 ⚠ "jogador X jogou 3 das últimas 5 sem estar no elenco"     │
├ Pool de mapas (últimos ~3 meses) ─────────────────────────────────────┤
│ Mapa  | FNC J WR ATK% DEF% 1ºATK pick ban pist | G2 … | n/idade      │
│ Bind  |  88 72% 60% 53%  56/32 31%  0%  58%   | …    |              │
│ Lotus⚠|   3 33% …  (n<5)                       | …    |              │
├ Previsão de veto: G2 ban Lotus (80%) → FNC ban Abyss (70%) → …        │
├ Mapas: [Haven][Summit][Sunset] ← veto real ou cliques                 ┤
│ cartão por mapa: lados, rounds justo (modelo) vs Pinnacle, comps +     │
│ mudanças ("G2: Harbor no lugar de Viper nas últimas 3"), economia       │
├ Jogadores (últimas 10 partidas): rating ACS KAST ADR HS FK FD agentes  │
├ Forma · H2H · histórico por mapa (placar por lado)                     │
└───────────────────────────────────────────────────────────────────────┘
```

### Testes
- Parsers sobre **trechos mínimos de HTML escritos à mão** imitando a estrutura do VLR
  (`tests/fixtures/vlr-lab/`), não páginas inteiras versionadas.
- Read model: agregações (pick/ban %, previsão de veto, comp + mudanças, economia, alerta de elenco,
  n<5, patch antigo) sobre DB em memória.
- Fila: 1 em voo, intervalo, prioridade de partida aberta, frescor (não re-baixa partida terminada).
- Endpoints sobre DB em memória (partida sem odds, partida sem veto, `pending`).
- Smoke manual: abrir 1 partida real no `/edge`.

## Deixado ao construtor
- Nomes finos de funções/arquivos dentro do desenho acima; layout e cores (seguir `/edge`).
- Formato exato do prompt da IA (seguir `cs-match-explain`).
- Como derivar o mapa pool ativo (sugestão: mapas que aparecem nos vetos das partidas do patch atual).
- Limiar de "mudança de agente" (sugestão: agente presente em ≥2 das últimas 3 partidas no mapa e ausente da comp mais usada).
