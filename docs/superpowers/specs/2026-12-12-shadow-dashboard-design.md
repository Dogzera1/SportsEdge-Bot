# /dashboard repaginado — resultados shadow + CLV

Data: 2026-12-12 · Status: aprovado pelo user (abordagem 1, MT em aba separada)

## Intenção

O bot roda local em **shadow total** (nenhuma tip real desde 2026-12-08). O `/dashboard` atual
(`public/dashboard.html`, 6.693 linhas, ~40 módulos) foi feito para operação com dinheiro real no
Railway: blocklist, leak guards, readiness-learner, Kelly, custo, ROI por casa. Esses blocos estão
vazios ou zerados hoje e enterram o que o user de fato olha. O user quer abrir o `/dashboard` e ver
**resultado das tips shadow e CLV**, com boa legibilidade.

## Objetivos

- Uma página focada: KPIs, breakdown granular, lista de tips, pendentes.
- CLV **correto**: só tips settladas (win/loss) e só tips pré-jogo; tips ao vivo e pendentes ficam
  fora do CLV (pendente tem `clv_odds` = odd de emissão; ao vivo não tem fechamento comparável).
- Duas abas: **Tips** (tabela `tips`, `is_shadow=1`) e **MT tips** (tabela `market_tips_shadow`).
- Granularidade P1 mínima no breakdown: esporte × fonte (`model_label`) × mercado; filtros de
  janela, esporte e fonte; faixa de odd e confiança como agrupamentos alternativos.

## Não-objetivos

- Nada de ações admin (settle manual, repair, forensics, run-settle) — continuam na página antiga.
- Nada de bankroll/stake em R$ (shadow não tem dinheiro).
- Sem mudanças no servidor além de servir a página antiga em nova rota.
- Não mexer em `/edge` (`lol-live-dashboard.html`).

## Anti-objetivos (falha mesmo funcionando)

- CLV médio que inclua pendentes ou tips ao vivo.
- ROI calculado sobre void/push.
- Página que exige admin key só para ler resultados (os endpoints usados são públicos hoje).
- Qualquer dependência npm/CDN nova.

## Restrições

- HTML + JS vanilla num arquivo, mesmo padrão do atual (sem build). Meta ~1.000 linhas.
- `public/dashboard.html` tem mudanças não commitadas do user — **não reescrever por cima**:
  renomear com `git mv` para `public/dashboard-old.html` (as mudanças pendentes vão junto no
  working tree) e criar o novo `dashboard.html`.
- Rota nova `/dashboard-old` em `server.js` (cópia do bloco `/dashboard`, linha ~37037).

## Abordagens consideradas

1. **Página nova enxuta; antiga em `/dashboard-old`** — ESCOLHIDA. Arquivo limpo e reversível;
   antiga continua acessível até o user decidir apagar.
2. Repaginar o arquivo atual apagando módulos — mistura o corte com as edições pendentes do user;
   estado espalhado por 111 funções torna "repaginação completa" cara.
3. Só esconder/reordenar módulos — barato, mas não é repaginação.

## Dados

**Aba Tips** — `GET /tips-history?sport=<s>&include_shadow=1&limit=5000`, uma chamada por esporte
(`football, cs, tennis, dota2, lol, valorant, basket, mma, darts, snooker, tabletennis`), em
paralelo; descartar `is_shadow != 1` e `archived = 1`. O endpoint não filtra por data: janela é
aplicada no cliente sobre `sent_at`. Campos usados: `id, sport, sent_at, settled_at, event_name,
participant1, participant2, tip_participant, market_type, odds, ev, confidence, is_live, result,
clv_odds, model_label, model_p_pick, match_id`.

Métricas por grupo (flat 1u):
- n, settladas, W–L, void, pendentes, nº de partidas distintas (`match_id` sem sufixo de mapa)
- ROI = Σ(win: odds−1; loss: −1) / (W+L)
- EV declarado médio = média de `model_p_pick × odds − 1` nas settladas (quando p válido)
- CLV = média de `(odds / clv_odds − 1) × 100` só onde `result ∈ {win,loss}`, `clv_odds > 1`,
  `is_live` falso **e** fonte não é live-fair (`model_label` contém `live-fair` ou `dota-map`).
  Mostrar sempre o n do CLV ao lado.
- Hoje `is_live` é zerado nas tips antigas (fix `60bcdf9` só vale daqui pra frente) — por isso a
  exclusão também pela fonte.

**Aba MT tips** — `GET /market-tips-recent?days=<d>&limit=500&dedup=1&includeVoid=1` (e
`offset` se precisar paginar). Ler o formato de resposta no handler (`server.js:12567`) antes de
codar. Usa `clv_pct` (já calculado na tabela). Breakdown: esporte × mercado × lado.

### Decisões após revisão (calls do autor, marcadas)

- **Todos os mercados na aba Tips:** passar `include_markets=1` (o default do endpoint corta tudo que
  não é ML fora do tênis). A auditoria de referência foi SQL direto em `tips`
  (`is_shadow=1, archived=0, sent_at >= '2026-12-08'`, sem dedup). O dedup do endpoint por
  `match_id` hoje não colide em nenhuma tip shadow (verificado: 0 `match_id` repetidos; mapas de CS
  e svs têm sufixo próprio), então o endpoint serve sem mudança no servidor. *[call]*
- **Esportes buscados:** `football, cs, cs2, tennis, dota2, lol, valorant, basket, mma, darts,
  snooker, tabletennis`. As tips de CS são gravadas como `cs`; `cs2` entra só por garantia.
  Unificar como "cs" na tela. *[call]*
- **CLV das MT tips:** mesmas exclusões da aba Tips, calculadas no cliente sobre as linhas:
  só `result ∈ {win,loss}` e `is_live` falso, usando `clv_pct`. O `avg_clv` do servidor não é usado.
  *[call]*
- **"tudo" nas MT tips = 180 dias** (limite do endpoint; o shadow-eval começou em 08/12). Paginar
  com `offset` até acabar só na carga inicial e quando trocar a janela; o refresh de 60s recarrega
  só a primeira página e mescla por `id`. *[call]*
- **Filtro "fonte" fica oculto na aba MT** (a tabela não tem `model_label`); o breakdown da MT
  oferece `model_version` como agrupamento opcional. *[call]*

## Layout

```
SportsEdge · Shadow            [Tips | MT tips]          [7d|30d|tudo] [esporte▾] [fonte▾]  ↻ 23:10
┌ Tips 121 ┬ Settladas 100 ┬ W–L 46–55 ┬ ROI −3,1% ┬ EV declarado +9% ┬ CLV −0,5% (n70) ┬ Pend 20 ┐
Breakdown  [agrupar: esporte×fonte×mercado | faixa de odd | confiança | dia]
  tabela ordenável: grupo · n · partidas · W–L · ROI · EV decl. · CLV (n)
Tips recentes  [busca]  [todas|settladas|pendentes]
  data · esporte · jogo · pick · mercado · odd · fechamento · CLV · resultado · fonte · ●ao vivo
```

- Cores: verde/vermelho só em ROI, CLV e resultado. Tema escuro, reaproveitando as variáveis CSS
  do atual (`--bg --surface --text --success --danger --warn --border`, fonte mono pra números).
- Números alinhados à direita, tabular-nums; n pequeno (< 20) com opacidade reduzida e tooltip
  "amostra pequena" (P1: não decidir com n<20).
- Estado na URL/localStorage (aba, janela, filtros). Auto-refresh 60s, sem piscar a tela.
- Link discreto "painel antigo →" no rodapé para `/dashboard-old`.

## Deixado para o builder

- Estrutura interna do JS, CSS exato, ordenação padrão das tabelas.
- Paginação ou "mostrar mais" da lista de tips.
- Como mapear `model_label` longo para rótulo curto de fonte (ex.: `football-elo+poisson+override`
  → "elo+poisson override").

## Verificação

- Abrir `/dashboard` e `/dashboard-old` no :3000 local; conferir KPIs da aba Tips contra a query
  de auditoria de 2026-12-12 (121 ativas, 46W–55L, football override 16–19).
- Teste unitário só da função de métricas (ROI/CLV com exclusões) se for extraída como pura.
