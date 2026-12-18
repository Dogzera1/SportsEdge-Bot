# SportsEdge-Bot — regras do projeto

Bot de apostas esportivas multi-sport. Estas regras valem para toda análise, fix, refactor e feature;
violar uma exige justificativa explícita do user. Detalhes, porquês e casos reais:
`docs/PRINCIPLES.md` (P1–P5 completos) e `docs/OPERATIONS.md` (configs e workflows admin).

## Contexto

- **Stack**: Node.js (bot.js ~26k linhas + server.js ~32k + lib/*.js), http nativo, sem TypeScript.
- **Runtime atual**: local, shadow total. `node start.js` sobe server.js (:3000, só 127.0.0.1) + bot.js.
  Node 22 portátil em `~/tools/node22` (better-sqlite3 e o pre-commit exigem). Railway é legado.
- **DB**: SQLite `sportsedge.db` (~490MB, WAL) via better-sqlite3.
- **Sports**: lol, cs, dota2, valorant, tennis, football, basket, mma, darts, snooker, tabletennis.
- **Odds**: Pinnacle Guest API = âncora sharp (`pinnacle_odds` = log de mudanças); auge/Betby = soft.
  Sofascore e HLTV mortos localmente; ESPN cobre resultados de futebol.
- **Telegram**: token por sport (`TELEGRAM_TOKEN_<SPORT>`), DM admin via `ADMIN_USER_IDS`.
- **Escala**: ~1.000 envs e ~84 crons — toda adição multiplica interações (ver P3).
- **Idioma**: prosa com o user em pt-BR; código, identificadores e commits em inglês.

## P1 — Granularidade primeiro

Nunca decidir com o agregado do sport. Quebrar no mínimo por bucket de odd × tier × side, e considerar
league, market, confidence, pré/live, regime e Bo3/Bo5. Sample de um segmento com n<20 → fallback
default, não decidir. Env hierarchy: `<SPORT>_<PARAM>_<TIER>` > `<SPORT>_<PARAM>` > default.
❌ "tennis ROI −2% → bloquear tennis MT inteiro". ✅ isolar o segmento que vaza (ex.: só Challenger).

## P2 — Shadow = causa, Real = sintoma

- Shadow (`is_shadow=1`) serve para entender causa: refit/calibração, reports, drift, A/B, gate optimizer
  em modo sugestão, avaliação pré-promote.
- Tratamento de sintoma (block, disable, cap de odd/EV/Kelly, flip para shadow, alerta
  "disable_recommended") só com dados reais: `is_shadow=0 AND archived=0`.
- Shadow ROI ruim → investigar a causa (calib, fonte, regime, sample), nunca bloquear direto.
- Crons que decidem usam o filtro real-only; opt-outs `<COMPONENT>_REAL_ONLY` (default true).
- Status/compliance: `GET /admin/p2-status`.

## P3 — Anti-overfeaturing

Antes de adicionar feature, cron, env ou endpoint: grep por nome, conceito e envs/crons parecidos, e
olhar a memória (já foi tentado?). Se algo similar existe, estender/delegar em vez de criar paralelo
(`lib/league-tier`, `lib/utils`). Sinais de overfeature: opt-in nunca setado, cron com 0 disparos,
multiplier que devolve 1.0 quase sempre, 3+ implementações da mesma coisa.

## P4 — Otimização contínua

Em toda task, scan lateral do arquivo tocado: dead code, imports/branches mortos, comentários
desatualizados, env nunca setada, query quente lenta. Delete-as-you-go ao substituir feature.
Não misturar otimização não pedida com bug fix no mesmo commit. Fechar a resposta com
"Otimizações detectadas (não aplicadas): …".

## P5 — Cross-sport

Bug achado num sport → antes de fechar, grep no código compartilhado (lib/market-tip-processor,
calibração, propagators, settle, envs `<SPORT>_X`) e nas variantes `lib/<sport>-*.js`. Fix em lib
compartilhada é cross-sport por construção. Registrar no commit: "Cross-check: lol/cs/dota/val …".

## Execução

- Faça o mínimo que resolve o pedido; sem "while I'm here". Bug não relacionado → anotar no fim.
- Ambíguo → perguntar antes de codar. Editar > criar arquivo.
- **Pre-flight** (3–5 linhas: o que muda + arquivos) e **esperar confirmação** quando a mudança toca
  >1 arquivo, >50 linhas, ou fluxo crítico (Kelly/stake/EV/schema/credenciais).
- Não refatorar o que não foi pedido.

## Perguntar ANTES

- Cálculo de stake / EV / Kelly, ou emissão de tip real.
- Schema DB (migration, alter, índice).
- Credenciais / `.env` sensíveis (nunca imprimir valores de segredos).
- Nova dependência npm (package.json é sagrado).
- Cron novo ou feature parecida com algo existente (P3).
- Deletar arquivos tracked: >2 arquivos ou >200 linhas.
- Alterar limites sagrados.

## Dinheiro (crítico)

- Mudança em stake, bankroll, kelly_fraction, EV ou emissão real: pre-flight com fórmula e chamadores,
  confirmação do user, teste ou validação via endpoint admin, e bloco de devil's advocate antes de fechar.
- Floats: `.toFixed(N)` só na apresentação; comparar com `Math.abs(a - b) < EPS`; arredondar na saída.
- Erro no fluxo de aposta = não aposta + log + DM admin. Nunca `catch (_) {}` em path de tip real.
- **Limites sagrados** (não alterar sem pedido explícito): `MAX_KELLY_FRAC = 0.10`
  (lib/market-tip-processor.js), `KELLY_AUTO_TUNE_CEILING` (1.50), `KELLY_TIER_MULT_<SPORT>_<TIER>`,
  `DAILY_TIP_LIMIT` por sport, `MT_MIN_ODD = 1.40`, `MT_EV_CAP_PCT = 50`, `MT_PERMANENT_DISABLE_LIST`.
- Override de Kelly (`KELLY_<SPORT>_<MARKET>_<CONF>` …) SUBSTITUI a fração base, não multiplica;
  market tips usam sempre conf BAIXA. Detalhes em `docs/OPERATIONS.md`.

## Banco de dados

- Migrations só via `migrations/index.js` (numeradas). Nada de ALTER manual.
- Query nova: declarar OLTP (path quente, indexada, ≤10ms) ou OLAP (admin/cron).
- Tips: soft delete only (`archived=1`). Real-only canônico: `is_shadow=0 AND archived=0`.
- `PRAGMA cache_size=-8000`, `mmap_size=0`; OLAP pesado em cron checa `isMemCritical()`.

## Código

- Sem try/catch especulativo; catch silencioso só em logging best-effort documentado.
- Logging só via `log('LEVEL', 'TAG', msg)` e só quando pedido.
- Comentário explica o PORQUÊ, nunca o quê. Sem TODO/FIXME no código.
- Sem abstração com 1 implementação, sem wrapper de wrapper, sem config para valor que nunca muda.
- Sem validação defensiva de input interno; sem `catch (e) { throw e; }`.
- Estilo: `const` > `let` (nada de `var`), async/await, linhas ≤120, nomes descritivos,
  `module.exports = { … }` no fim. Arquivo novo ≤1000 linhas (bot.js/server.js são legado).
- Helper repetido em 2+ lugares → `lib/`.

## Testes

- Testar lógica real, 1 teste = 1 comportamento; mock elaborado = sinal de design ruim.
- Nunca contra DB/Telegram de produção.
- Suíte: `node tests/run.js` (o pre-commit roda tudo; exige node22 no PATH). Skill `run-tests`.
- **Prova de resultado**: mudança de modelo ou de emissão só fecha com `npm run eval` antes/depois
  (`--save-baseline` antes; o eval mostra o diff). Métrica principal: CLV vs fechamento justo da Pinnacle
  (lib/fair-close); ROI é ruído em janelas curtas. Segmento com n<20 não decide nada.
  Mudança de **modelo**: `npm run replay -- <football|cs|valorant|basket>` (só passado em cada previsão; futebol =
  skill de log-loss vs Pinnacle, esports = log-loss do Elo de ML, basket = modelo de margem/total atual vs legado;
  compare na MESMA cobertura). `--save-baseline` antes.
  O replay também roda o **teste Benter** (lib/market-blend): peso do modelo numa mistura com a Pinnacle, fora da
  amostra. `no_information` = o modelo não acrescenta nada ao preço; não dê peso a ele em produção.

## Comandos

```bash
export PATH="$HOME/tools/node22:$PATH"   # antes de node/git commit
node -c bot.js && node -c server.js      # sintaxe (o hook PostToolUse já checa .js editado)
node start.js                            # server + bot locais
```

- Reiniciar servidor local: skill `restart-local-server`.
- Revisão de retorno das tips shadow: skill `shadow-review`.
- Admin local: `http://localhost:3000/admin/...` (rotas abertas: bind só em 127.0.0.1).
- Arquivos usam CRLF: scripts de replace devem detectar `\r\n`.

## Regras novas e violações

- Premissa nova → `## P<n>` aqui (curta) + versão completa em `docs/PRINCIPLES.md` + memória.
- Violação de premissa → o commit cita qual (`P1`…), por que é exceção e o plano de volta.
