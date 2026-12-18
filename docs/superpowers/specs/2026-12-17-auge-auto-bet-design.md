# Auto-bet na auge.bet — design

Data: 2026-12-17. Status: revisado (builder check), aguardando aprovação do user.

## Intenção

O user quer que o bot aposte sozinho, com dinheiro real, na conta dele da auge.bet (casa BR, plataforma
Betby). Sabe que nenhum segmento tem edge comprovado (0 tips reais, eval 30d sem edge) e aceita perder o
valor: 1u = R$5, com teto baixo. O ganho esperado é sair do shadow e ter **dados reais** (`is_shadow=0`):
o que a casa aceita, a que odd e com que resultado. É isso que os crons real-only (P2) precisam para decidir.

## Decisões do user

- **Fontes apostadas:** todas as quatro: svs (soft-vs-sharp), ML do modelo pré-jogo, market tips
  (totais/handicap) e live-fair CS/LoL.
- **Execução:** Playwright (dependência npm nova, aprovada) com perfil Chromium dedicado e persistente.
  O user faz login uma vez, à mão, nesse perfil. Senha nunca fica no `.env` nem no código.
- **Unidade e limites:** 1u = R$5; teto R$10 por aposta, R$50 por dia.
- **Confirmação:** nenhuma; aposta automática. DM ao admin com o resultado de cada tentativa.
- **Regra de odd (B):** aposta se `odd_auge >= odd_tip × (1 − X/100)`, onde `odd_tip` = `tips.odds`
  gravada (não `pinnacle_odd`). X default 5 (`AUGE_AUTO_BET_MAX_SLIPPAGE_PCT`, hierarquia `<SPORT>_` >
  global > 5). **Live-fair usa X = 0**: `tips.odds` já é a odd mínima (justa Pinnacle + 3%), e abaixo dela
  o EV é negativo. Abaixo do piso não aposta e registra `odd_below_floor`.
- **Sports reais:** os 11. Jogo ou mercado que a auge não tem → `rejected` (`event_not_found` /
  `unsupported_market`) e a tip volta a shadow.
- **Arquitetura:** processo separado (`auge-bettor`) iniciado pelo `start.js`; fila em tabela nova.

## Objetivos

1. Cada tip das quatro fontes que sai **real** gera uma tentativa de aposta na auge, dentro dos limites.
2. Toda tentativa fica registrada (apostada, recusada e por quê, erro), com odd pedida, odd conseguida,
   stake e id do bilhete.
3. A contabilidade da tip (stake, odd, lucro) reflete o que foi **efetivamente apostado**; tip real sem
   aposta efetiva não conta como real.
4. Falha em qualquer ponto = não aposta + log + DM admin (regra de dinheiro do CLAUDE.md).

## Não-objetivos

- Settle pela auge (histórico de apostas da casa). O settle continua pelo nosso caminho atual; conciliar
  com a casa fica para uma fase futura.
- Line shopping entre casas: só auge.
- Mudar como as tips são geradas, EV, Kelly ou os limites sagrados.
- Pinnacle auto-bet: o módulo atual vira genérico, mas o executor Pinnacle continua sem implementação.

## Anti-objetivos (falha mesmo que funcione)

- Apostar duas vezes a mesma tip (restart, retry, timeout com aposta feita).
- Apostar com stake acima do teto ou depois de bater o teto diário.
- Apostar no jogo, mercado, linha ou lado errado (casamento de nomes fraco).
- Tip contada como real e com lucro/prejuízo no dashboard sem aposta feita de verdade.
- Travar ou derrubar server.js/bot.js por causa do navegador.

## Restrições

- **Termos de uso:** casas soft limitam ou fecham contas de bot e de quem aposta contra a Pinnacle. Risco
  aceito pelo user; o bettor imita uso humano (sem paralelismo, ritmo humano entre ações) e para tudo ao
  detectar logout, captcha ou conta limitada (DM admin, kill switch automático).
- **Schema:** só via `migrations/index.js`, migration numerada.
- **Dependência:** `playwright` (Chromium). Única dependência nova.
- **Limites sagrados intactos:** `MAX_KELLY_FRAC`, `DAILY_TIP_LIMIT`, `MT_MIN_ODD`, `MT_EV_CAP_PCT` etc.
  O teto de R$10 só **corta** stake (3u → 2u); nunca aumenta.
- **P3:** estender `lib/pinnacle-auto-bet.js` (kill switch, dry-run, tetos, rate limit,
  `fireAutoBetHook` já chamado em todos os sports) em vez de criar módulo paralelo.

## Abordagens consideradas

1. **Processo separado + fila em tabela (escolhida).** `scripts/auge-bettor.js` sobe pelo `start.js`;
   o hook grava um pedido em `auto_bets`; o bettor consome um por vez. Isola o Chromium (~300MB): um
   crash do navegador não derruba API nem settle. A tabela é a trilha de auditoria. Custo: um processo e
   uma migration.
2. **Playwright dentro do server.js.** Menos peças, mas navegador no processo que já vigia memória
   (`isMemCritical`); travamento derruba a API. Descartada.
3. **API interna Betby com token da sessão.** Sem dependência nova, mas endpoint não documentado e token
   que expira (renovação manual). Descartada pelo user.

Também descartado: usar o Chrome do dia a dia do user (sessão presa, interfere nas abas dele).

## Como funciona

### 1. Tornar as fontes reais

Cada fonte já tem um caminho real; o auto-bet só age em `is_shadow=0`:
- ML do modelo: `<SPORT>_SHADOW=false` por sport.
- svs: segue `_isShadowDispatch` do sport.
- Market tips: `<SPORT>_MARKET_TIPS_ENABLED=true` promove MT para `tips` — exceto basket, que fica shadow (decisão do user 2026-12-17: modelo de margem grosseiro, EV inflado).
- Live-fair: hoje `isShadow: 1` fixo em `buildAlertRecord`. Ganha env `LIVE_FAIR_REAL_<SPORT>` (default
  false) e, quando real, chama o hook. Live hoje é recusado pelo hook (`is_live=1`): a recusa passa a
  valer só para fontes não-live-fair.

Os gates reais existentes (faixa de odd, EV cap, `DAILY_TIP_LIMIT`, risk manager) continuam valendo: menos
tips reais do que shadow é esperado.

**Ordem de ligar (call do design):** dry-run primeiro com tudo real-mas-sem-aposta por 1–2 dias para
validar o casamento de jogos; depois `AUGE_AUTO_BET_DRY=false`. O user pediu automático total; o dry-run
inicial é curto e só confere que o bettor acha o jogo certo.

### 2. Hook → fila

`fireAutoBetHook` (renomear para genérico; `pinnacle-auto-bet.js` passa a `lib/auto-bet.js` com o
executor escolhido por `AUTO_BET_BOOK=auge`) valida kill switch, real, não-arquivada, idempotência
(`auto_bets` já tem a tip?), teto por aposta (corta a stake), teto diário (soma `stake_brl` de
`auto_bets` status `placed` do dia, fuso BRT; ordem de chegada, o que passar do teto → `rejected:
daily_cap` — call do design), teto por jogo (R$10 somando todas as fontes e mercados do mesmo jogo,
`placed`+`placing`+`queued` → `rejected: match_cap` — call do design) e grava um pedido `queued` com: tip_id, sport, fonte,
mercado, linha, lado, nomes dos times, liga, início, odd da tip, odd mínima (regra B), stake BRL.

### 3. Tabela `auto_bets` (migration)

`id, tip_id UNIQUE, book, status (queued|placing|placed|rejected|failed|unknown), reason, requested_odd,
min_odd, placed_odd, stake_units, stake_brl, ticket_id, created_at, updated_at, attempts, detail_json`.
`tip_id UNIQUE` garante uma aposta por tip.

### 4. Bettor (`scripts/auge-bettor.js` + `lib/auge-bettor-*.js`, cada um ≤1000 linhas)

- Chromium persistente em `~/.sportsedge/auge-profile` (fora do repo). `npm run auge-login` abre o perfil
  com janela para o user logar.
- Loop: pega o `queued` mais antigo, marca `placing` (transação), executa, grava resultado. Um por vez.
- Passos: achar o evento (busca pelo nome do time na auge; casar com `nameMatches` do settle, rejeitar
  match fraco), abrir o mercado, achar a seleção (mercado + linha + lado), ler a odd, aplicar regra B,
  digitar a stake, confirmar, ler o bilhete (id, odd, stake aceitos).
- Odd mudou no bilhete: reavalia a regra B; aceita só se ainda passa.
- Pedido velho: pré-jogo com início já passado → `rejected: started`; live-fair com mais de 60s →
  `rejected: stale`.
- Saída ambígua (timeout depois de clicar confirmar): `unknown`, nunca retry automático; DM admin para
  conferir na casa. Evita aposta dupla.
- Sinais de conta (deslogado, captcha, "limite", aposta máxima reduzida): para o bettor, liga kill switch
  em DB e manda DM admin.
- Heartbeat em arquivo como os outros processos; `start.js` reinicia se cair.

### 5. Contabilidade

- `placed`: grava na tip a odd e a stake efetivas (`odds`, `stake`, `stake_reais` com 1u = R$5 via
  `AUTO_BET_UNIT_BRL`), mantendo a odd original em `open_odds`. O settle calcula o lucro com elas.
- `rejected`/`failed`/`unknown` ainda sem conferência: a tip volta a shadow (`is_shadow=1`) com o motivo
  no contexto, para não poluir o real-only com aposta que não existiu. `unknown` confirmado pelo user
  vira `placed` por endpoint admin.
- DM admin a cada tentativa: apostou (odd, stake, bilhete) ou não (motivo).
- A DM da tip real sai como hoje, antes da aposta (call do design): a DM do resultado da aposta é a
  correção quando ela não acontece. Não há estado "real pendente" no `/record-tip`.
- A fila precisa da chave do jogo (match_id sem sufixo de sinal/mapa) para o teto por jogo.

### 6. Admin

- `GET /admin/auto-bets?days=7`: tentativas e motivos, taxa de acerto do casamento, odd pedida vs
  conseguida (slippage real).
- Kill switch: env `AUTO_BET_ENABLED` + flag em DB ligada pelo bettor ao detectar problema na conta.

## Envs novas

`AUTO_BET_BOOK=auge`, `AUTO_BET_UNIT_BRL=5`, `AUTO_BET_MAX_STAKE_BRL=10`, `AUTO_BET_DAILY_CAP_BRL=50`,
`AUGE_AUTO_BET_MAX_SLIPPAGE_PCT=5` (+ `<SPORT>_`), `LIVE_FAIR_REAL_<SPORT>`. As envs `PINNACLE_AUTO_BET_*`
existentes são renomeadas para `AUTO_BET_*`.

## Fica para o builder

- Seletores e fluxo exatos do site da auge (recon com o navegador no início da implementação).
- Mapeamento de mercados nossos (ML, MAPn_WINNER, totals, handicap, totalKills…) para os nomes da auge;
  mercado sem mapeamento → `rejected: unsupported_market`.
- Ritmo humano entre ações e timeouts.
- Testes: lógica pura (regra B, tetos, idempotência, transições de status, contabilidade) com DB em
  memória; nada contra a auge nem o DB de produção.
