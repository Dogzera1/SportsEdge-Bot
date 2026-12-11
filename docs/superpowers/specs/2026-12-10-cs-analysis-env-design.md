# Ambiente de análise de CS (fase 1) — design

Data: 2026-12-10 · Status: rascunho para aprovação

## Intenção

O usuário analisa apostas de CS manualmente. O fluxo dele: escolhe uma partida → olha os mapas que
serão jogados → compara os dois times em cada mapa (desempenho, **% de rounds ganhos no CT e no TR**) →
olha o lado favorecido do próprio mapa → decide. Ele faz isso **antes do veto** (quando ainda não se
sabe os mapas) e **depois do veto**.

Hoje esses dados estão espalhados na HLTV e o projeto não tem nenhum deles (tabela `cs_team_stats`
existe e está vazia; o proxy HLTV morreu com o Railway). O projeto tem Elo cs2 calibrado
(37,7k séries desde 2024), odds Pinnacle e o CS Match Lab no `/edge`.

Objetivo: um ambiente fácil de usar, que junte numa tela as estatísticas de mapa da HLTV com o que o
projeto já sabe (odds, preço justo, Elo), para acelerar e melhorar a análise manual. CS é o primeiro
esporte; o desenho deve permitir repetir o padrão em outros depois.

## Objetivos

1. Lista das partidas de CS da semana **que têm odd na Pinnacle ou na auge.bet** (decisão do usuário):
   são as apostáveis, e mantêm a coleta pequena (~15–30 partidas, ~30 times).
2. Para uma partida, **pré-veto**: mapa pool dos dois times lado a lado — jogos, vitórias/derrotas,
   WR, escolha %, ban %, rounds CT %, rounds TR %, pistols % — mais a **simulação de veto da HLTV**
   (passo a passo com %) e o lado favorecido de cada mapa.
3. **Pós-veto**: o usuário escolhe os mapas (cliques) ou pede a leitura da página da partida; a tela
   mostra o comparativo por mapa com o lado favorecido.
4. Cabeçalho da partida com odds Pinnacle, preço justo sem vig e prob. do Elo. *(Decisão do assistente:)*
   hoje o CS Lab só usa odd digitada (`bookOdds` em `/api/cs-match-analyze`); a fase 1 **busca a odd
   automaticamente** no feed `/cs-matches` (Pinnacle, server.js ~8026) via o casamento de nomes abaixo,
   mantendo os campos manuais como reserva quando não casar. Mostra também a **odd da auge.bet**
   (`lib/betby-odds.js` já cobre CS: `findMatchOdds('auge','cs',…)`) e quanto ela paga acima/abaixo do
   preço justo da Pinnacle. Com uma nota fixa: em football (2026-12-10, n=15) a auge acima da Pinnacle
   foi sinal **adverso** no fechamento — a diferença não é edge garantido.
5. Mostrar **idade e tamanho da amostra** de cada número (coletado em, n mapas). Amostra pequena
   (n<5 mapas no período) aparece marcada, não escondida. *(Decisão do assistente:)* coleta com mais de
   **7 dias** → aviso visível na partida e na lista; a simulação de veto some quando o veto real existe.
6. Coleta semanal reproduzível: uma sessão do Claude com o Claude in Chrome, seguindo um roteiro fixo,
   grava os dados no banco local.

## Não-objetivos (fase 1)

- Estatísticas de jogador (rating, ADR) — **fase 2**, decidido pelo usuário.
- Emitir tips, mexer em EV/Kelly/stake, alimentar o modelo do bot. É **display-only**, como o CS Lab.
- Coleta automática agendada pelo bot (cron). A coleta exige uma sessão do Claude aberta.
- Outros esportes.

## Anti-objetivos (falha mesmo que "funcione")

- Mostrar número velho ou de amostra minúscula como se fosse confiável.
- Contornar verificação anti-bot (captcha, desafio que pede clique). Se aparecer, a coleta **para** e
  o usuário resolve no navegador. Navegação normal pelo Chrome do usuário, uma página por vez.
- Criar uma segunda tela/endpoint paralelo ao CS Lab (P3) em vez de estendê-lo.

## Restrições

- Projeto Node 18+ sem framework; SQLite better-sqlite3; schema só via `migrations/index.js`
  (próxima: `136_*`). Arquivos novos ≤1000 linhas.
- Roda **local** (`npm run server` → `/edge`); Railway foi desligado.
- Termos da HLTV proíbem coleta automatizada: volume baixo (~250 páginas/semana), ritmo lento,
  sem paralelismo, uso pessoal. Risco residual de bloqueio de conta/IP aceito pelo usuário.
- HLTV muda layout: extração deve ficar concentrada em um lugar (os extratores do roteiro), fácil de
  ajustar.

## Viabilidade (testada em 2026-12-10)

Pelo Chrome do usuário, a verificação Cloudflare passou sozinha (~8 s, sem interação). Páginas e campos
confirmados (filtro de período via `?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD`):

| Página | URL | Campos |
|---|---|---|
| Partidas | `/matches` | links `/matches/<id>/<slug>` (163 na semana testada) |
| Partida | `/matches/<id>/<slug>` | times `/team/<id>/<slug>`, formato (Bo3, LAN), `.veto-box` (pré-veto: simulação com %; pós-veto: veto real), `.mapholder .mapname` (TBA antes do veto) |
| Mapas do time | `/stats/teams/maps/<teamId>/<slug>` | por mapa: W/D/L, WR, total rounds, % após first kill/death, **pick %, ban %** |
| Mapa do time | `/stats/teams/map/<mapId>/<teamId>/<slug>` | vezes jogado, W/D/L, rounds jogados/ganhos, pistols e %, **CT round %, T round %**, pick/ban %, partidas recentes |
| Mapa geral | `/stats/maps/map/<mapId>/<Nome>` | CT/T round %, CT/T pistol %, conversão round 2, % após first kill/death |

IDs de mapa: Dust2 31, Mirage 32, Inferno 33, Nuke 34, Train 35, Overpass 40, Vertigo 46, Ancient 47,
Anubis 48, Cache 29 (o pool ativo muda — ler da página `Mapas do time`, não fixar).

Custo: por time 1 + ~7 páginas; ~30 times/semana ≈ 250 páginas ≈ 30–45 min de sessão.

## Abordagens consideradas

- **A) Estender o CS Lab no `/edge` (escolhida pelo usuário).** Coleta grava no SQLite; a tela cruza com
  Elo/odds já existentes; veto vira clique. Mais código, mas é a única que junta HLTV + Pinnacle + Elo e
  se adapta ao veto.
- B) Relatório HTML estático por partida após cada coleta — simples, mas parado (sem odds atuais nem veto).
- C) Planilha alimentada pela coleta — flexível, mas sem integração e o cruzamento é manual.

## Design

### Fluxo semanal
1. Usuário pede "coleta CS" numa sessão do Claude (bot/servidor local rodando).
2. Claude segue o roteiro de coleta (ver abaixo): `/matches` → filtra partidas dos próximos ~7 dias
   **que casam com uma partida do feed Pinnacle `/cs-matches` ou da auge.bet** (mesmos dois times,
   início ±6h; sem casamento em nenhuma das duas = fora da coleta) → abre cada partida (times, formato, veto) → para cada time único: página de mapas + página de cada
   mapa do pool → páginas gerais dos mapas do pool ativo.
3. Cada extração vira JSON; ao fim, é gravado no banco (ver Ingestão).
4. Pós-veto, perto do jogo: usuário clica os mapas no Lab, ou pede "atualiza veto da partida X"
   (1 página).

### Roteiro de coleta
Um skill de projeto (`.claude/skills/cs-hltv-collect/SKILL.md`) com: ordem das páginas, URLs, os
extratores JS (um por tipo de página, devolvendo JSON), regras de ritmo (uma aba, uma página por vez,
espera entre páginas) e a regra de parada em captcha. Assim cada sessão é igual e ajustar a HLTV é
editar um lugar só.

### Dados (migration 136)
- `hltv_teams(team_id PK, name, slug, name_norm, collected_at)`
- `hltv_team_map_stats(team_id, map, window_start, window_end, played, wins, draws, losses,
  rounds_played, rounds_won, pistols, pistols_won, ct_round_pct, t_round_pct, pick_pct, ban_pct,
  fk_round_win_pct, fd_round_win_pct, collected_at, PK(team_id, map, window_start, window_end))`
- `hltv_map_side_stats(map, window_start, window_end, ct_round_pct, t_round_pct, ct_pistol_pct,
  t_pistol_pct, ct_r2_conv_pct, t_r2_conv_pct, collected_at, PK(map, window_start, window_end))`
- `hltv_matches(match_id PK, slug, team1_id, team2_id, event, start_at, best_of, is_lan,
  veto_sim_json, veto_json, maps_json, collected_at)`

*(Decisão do assistente:)* `cs_team_stats` (vazia, lida por features de treino — migration 049) **não é
tocada**: preenchê-la mudaria o treino do modelo, contra o não-objetivo display-only.

Janela padrão: últimos 3 meses (`window_end` = dia da coleta). Upsert por chave → recoletar sobrescreve.
Histórico de coletas anteriores fica (janelas diferentes), útil depois.

### Ingestão
Extratores devolvem JSON → Claude grava em `data/hltv/<YYYY-MM-DD>/*.json` → script
`scripts/cs-hltv-ingest.js <pasta>` valida e faz upsert nas tabelas (transação). Arquivos JSON ficam
como registro bruto (re-ingestão se o schema mudar).

### Casamento de nomes
HLTV ↔ Pinnacle/`match_results` diferem ("Natus Vincere"/"NAVI"). Usar `team_id` da HLTV como chave
interna; para cruzar com odds/Elo, casar por nome normalizado reaproveitando o normalizador/aliases
de esports existente (não criar outro). Sem casamento → a tela mostra as estatísticas HLTV e avisa
"sem odds/Elo para este time".

### Servidor (estende o CS Lab)
- `GET /api/cs-week-matches` — partidas de `hltv_matches` dos próximos dias + idade da coleta.
- `GET /api/cs-match-maps?match_id=` — mapa pool dos dois times (stats + lado do mapa), simulação e
  veto, amostra/idade por linha.
- `/api/cs-match-analyze` existente continua dando Elo/odds/preço justo; a tela chama os dois.
Todas display-only, sem escrita.

### Tela (`#csLab` em `public/lol-live-dashboard.html`)
```
┌ Partidas da semana ───────── coletado há 2 dias ┐
│ Vitality vs 1win · PGL Major · Bo3 LAN · 15:00  │ ← clique abre a partida
├ Vitality vs 1win ───────────────────────────────┤
│ Pinnacle 1.58 / 2.45 · justo 61% / 39% · Elo 64%│
│ auge 1.62 / 2.50 (+1.2% / −2.0% vs justo)       │
│ Simulação de veto HLTV: 1win remove Nuke 84% …  │
├ Mapa pool (3 meses) ────────────────────────────┤
│ Mapa   | Vit: J  WR  pick ban CT  TR  pist | 1win: … | lado mapa │
│ Dust2  |     15 73% 68%  0% 60% 55% 57%  | …       | CT 51.6%  │
│ Nuke ⚠ |      4 25%  4% 26% …  (n<5)     | …       | …         │
├ Veto: [Dust2] [Cache] [Mirage]  ← clique escolhe os mapas ┤
│ cartão por mapa: comparativo lado a lado + lado favorecido │
└─────────────────────────────────────────────────┘
```

### Testes
- Unit dos extratores sobre **trechos mínimos de HTML escritos à mão** que imitam a estrutura da HLTV
  (`tests/fixtures/hltv/`) — *(decisão do assistente)* não versionar páginas da HLTV (termos de uso).
- Unit do ingest (JSON → linhas, upsert idempotente).
- Unit dos endpoints sobre DB em memória (amostra pequena marcada, partida sem odds).

## Decisões em aberto para o construtor
- Nome exato das rotas/arquivos, layout fino da tabela e cores (seguir o visual do `/edge`).
- Espera entre páginas (sugestão 3–6 s).
- Como apresentar a simulação de veto (lista ou barra).
