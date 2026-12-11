# CS Lab — histórico de mapas, confronto direto e forma (Fases 1+2)

Data: 2026-12-11 · Status: aprovado 2026-12-11 (migration 137 incluída)

## Intenção

O CS Lab (`/edge` → CS Lab) mostra hoje, por partida da semana, o pool de mapas dos dois times (agregado HLTV
dos últimos 3 meses), viés CT/T e veto. Falta o **histórico**: como cada time foi nos últimos jogos, em cada mapa,
e contra o adversário. O objetivo desta rodada é que, ao abrir uma partida, dê para responder sem sair da tela:

- Como está a forma de cada time (últimas séries, por formato)?
- Já se enfrentaram? Como foi, em quais mapas?
- Em cada mapa provável: últimos resultados de cada time, placar de rounds, tendência de jogo longo/curto?

Continua **display-only** (P2): nada aqui alimenta tip, EV, stake ou gate.

## Achados que moldam o desenho

1. `match_results` tem ~37,7k séries CS2 (2024→hoje, só placar de série, sem mapa). Casar time HLTV ↔ nome do
   histórico é frágil: nos 15 times da semana, 5 têm 0 match exato (UNiTY, DONSTU, ABT, RBLS, SemperFi) e o match
   aproximado contamina (Spirit → 134 séries incluindo "Spirit Academy"). **Não serve como base de forma/H2H.**
2. A HLTV tem, por time, a página `/stats/teams/matches/<id>/<slug>?startDate&endDate`: uma linha **por mapa**
   (data, evento, adversário com id, mapa, placar de rounds, W/L) e um id único do mapa (`mapstatsid`). Ids de time
   → sem casamento por nome. FURIA, 3 meses = 90 linhas, uma página.
3. `lib/cs-per-map-ingest.js` / `result_meta_json` (mapas por série) está vazio: a fonte (proxy HLTV) morreu e o
   PandaScore não traz nome do mapa. Não é reaproveitável sem a série casada (achado 1), então não é usado aqui.
4. Elo: o cabeçalho da partida **já mostra** o Elo cs2 (`/api/cs-match-maps` → `predictMatch(...).components.elo`).
   Fica como está (P3) — fora do escopo.

## Abordagens consideradas

- **A. Histórico via `match_results` + casamento de nomes** — zero coleta nova, mas só série (sem mapa) e nomes
  falham/contaminam em 1/3 dos times. Descartada como base.
- **B. Histórico via página "Matches" da HLTV (escolhida)** — por mapa, por id, +1 página por time na coleta que já
  existe. Incremental (só linhas novas após a 1ª vez). Custo: transcrição das linhas.
- **C. Fonte paga/API (GRID)** — completa, mas depende de decisão/conta do usuário (pendente desde 12-09). Fora.

## Escopo

### Coleta (skill `cs-hltv-collect`)
- Novo kind de captura `team-matches` em `scripts/cs-hltv-unpack.js` (capture + `fileName` → `team-matches-<id>.json`).
- Seção capturada = linhas compactas da tabela, uma por mapa:
  `yymmdd|mapstatsid|oppId|oppSlug|oppName|map|roundsTime|roundsAdv|eventIdx` + lista de eventos da página
  (o nome do evento se repete em dezenas de linhas). W/L é derivado do placar.
- Janela **incremental por time**: `startDate` = `hltv_teams.history_until` − 1 dia (cobre o dia parcial); time novo → backfill de **6 meses** (decisão minha: H2H entre dois times raramente cabe em 3 meses; o
  agregado de stats continua em 3 meses). `targets` passa a imprimir o `startDate` de cada time.
- Novo passo na ordem da skill, depois de `team-maps`.

### Armazenamento — **migration 137 (precisa de aprovação: schema)**
`hltv_map_results`, uma linha por mapa jogado, deduplicada por `mapstats_id` (o mesmo mapa aparece na página dos
dois times):

| coluna | |
|---|---|
| `mapstats_id` INTEGER PK | id HLTV do mapa |
| `played_on` TEXT | `YYYY-MM-DD` |
| `team_a_id`, `team_a_name` | time da página onde a linha foi vista primeiro |
| `team_b_id`, `team_b_name` | adversário |
| `map` TEXT | nome do mapa |
| `rounds_a`, `rounds_b` INTEGER | placar |
| `event` TEXT | |
| `collected_at` TEXT | |

E `hltv_teams.history_until TEXT` (`addColumnIfMissing`): até que dia a página "Matches" **do próprio time** já foi
lida. É a base do `startDate` incremental — não dá para usar a última data em `hltv_map_results`, porque um time
aparece ali também como adversário na página de outro time, com cobertura parcial.

Índices: `(team_a_id, played_on)`, `(team_b_id, played_on)`. `INSERT OR IGNORE`. OLAP leve (consulta por time em
tela de admin/local).

### Leitura — `lib/cs-analysis.js`
`matchView` ganha `history` (janela padrão 6 meses, parâmetro `months` 1/3/6):

- **form[team]**: últimas 10 séries (mapas agrupados por adversário + evento + ≤1 dia desde o mapa anterior do grupo), cada uma com
  data, adversário, evento, placar de mapas e mapas/rounds; W-L geral e por formato (Bo1 = série de 1 mapa).
- **h2h**: todas as séries entre os dois ids na janela, com mapas e rounds.
- **maps[map][team]**: últimos 5 resultados naquele mapa (data, adversário, placar, W/L); média de rounds totais,
  % de prorrogação (total > 24, MR12), margem média; `n` e flag de amostra pequena (n<5, mesma regra atual).
- **mapH2h[map]**: mapas entre os dois times naquele mapa.

### Tela — CS Lab, visão da partida
Duas seções novas acima do pool atual e enriquecimento dos cards de mapa:

```
FURIA  vs  Spirit                     (cabeçalho atual: odds, justo, Elo — sem mudança)
─ Forma (6m) ───────────────────────  ─ Confronto direto ──────────────
FURIA   7-3   Bo3 6-2 · Bo1 1-1       12/11 IEM Chengdu  FURIA 2-1
 04/12 1win     2-0  Dust2 13-6 …       Inferno 13-9 · Mirage 8-13 · Dust2 13-11
 …
Spirit  6-4   …                       (2 séries)
─ Pool de mapas (cards existentes) + por mapa: ──────────────────────
 Dust2   FURIA últimos 5: W W L W W  · rounds médios 21,4 · OT 10%
         Spirit últimos 5: L W L L W · …     H2H no mapa: 1-0
```

Seletor de janela 1/3/6 meses na seção de histórico.

## Não-objetivos

Elo (já existe no cabeçalho), histórico de odds/linha (Fase 3, exige cron), matriz de cruzamento e probabilidade da série (Fase 4), jogadores,
lineups, qualquer efeito em tips/modelo, mudança de comportamento no `cs-ml`.

## Restrições

- P2: display-only. P3: reusa coleta/unpack/ingest e o Elo já exibido; não cria cron.
- HLTV: +1 página por time por semana (~15), mesmas regras (1 aba, 4 s, parar em captcha).
- Testes: parser da página `team-matches` (fixture real), agrupamento mapa→série, métricas por mapa, H2H.

## Deixado para quem implementar

Formato exato da linha compacta e da lista de eventos; nomes dos campos da resposta; layout fino da tela dentro do
padrão atual do CS Lab; e o agrupamento de série é a regra simples acima — o caso de borda (mesmo
adversário 2× no mesmo evento em dias seguidos vira uma série só) é aceito e documentado na tela.
