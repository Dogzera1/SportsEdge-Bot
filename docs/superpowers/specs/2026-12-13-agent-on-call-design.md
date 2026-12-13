# Agentes de plantão — design

Data: 2026-12-13. Status: rascunho para aprovação.

## Intenção

Dividir o cuidado do sistema entre agentes. Cada agente é responsável por uma área, observa os dados
de verdade da área e resolve sozinho o que não envolve dinheiro: erros, dados inconsistentes, tips presas,
fontes quebradas. O que envolve dinheiro (stake, EV, Kelly, gates, modelo) vira uma proposta para o
usuário aprovar. O objetivo é que os problemas que hoje só aparecem quando o usuário abre uma sessão e
pede uma auditoria (tips que não liquidam, CLV distorcido, duplicatas, feed caído) sejam achados e
consertados sem depender disso.

Decisões do usuário:
- Autonomia: **os agentes corrigem sozinhos o que não toca dinheiro**; o resto é proposta.
- Arquitetura: **um plantonista que delega**. Um único agendamento roda um coordenador, que faz a
  triagem e aciona especialistas só onde há o que fazer.

## Objetivos

1. Achar, a cada 2 horas, os problemas operacionais do sistema local (o bot roda no PC do usuário, em
   shadow total, desde que o Railway foi perdido).
2. Consertar sozinho os problemas da lista segura (abaixo), com teste, commit próprio e jeito fácil de
   reverter.
3. Para o resto, escrever uma proposta pronta (diagnóstico, evidência, patch) e avisar pelo Telegram.
4. Deixar rastro de tudo que foi feito: o que, por quê, com que evidência, como desfazer.

## Não-objetivos

- Não substitui os ~150 crons do bot (leak guards, Kelly auto-tune, calibração). Os agentes olham o
  resultado deles; não fazem o trabalho deles em paralelo (P3).
- Não toma decisão de performance com base em shadow (P2). Hoje todas as tips são shadow, então nenhum
  agente ajusta gate, stake ou modelo por resultado; ele só investiga causa e propõe.
- Não roda na nuvem: o banco, o bot e os logs são locais.
- Não aprova propostas pelo Telegram na v1 (ver Aprovação).

## Anti-objetivos (seria fracasso mesmo funcionando)

- Um agente alterar stake, EV, Kelly, gates, limites sagrados, migrations, `.env` ou `package.json`.
- Um agente commitar por cima das alterações não commitadas do usuário.
- Correção sem teste, ou que esconde o sintoma em vez de tratar a causa (ex.: arquivar tip liquidável).
- Ruído: DM a cada execução sem nada de novo, ou o mesmo achado repetido toda hora.
- Gastar a cota do plano Max em execuções onde não havia nada a fazer.

## Restrições

- Tudo do `CLAUDE.md` vale para os agentes: P1–P5, "Perguntar ANTES de fazer", limites sagrados, soft
  delete, migrations só via `migrations/index.js`, sem logging novo sem pedido.
- Claude Code CLI 2.1.346 instalado, logado no plano Max (já usado por `lib/claude-cli.js`). Sem chave de
  API.
- Node 22 em `~/tools/node22` (o hook de pre-commit e o better-sqlite3 precisam dele).
- O PC precisa estar ligado; o agendamento usa o Agendador do Windows, como as tarefas do scraper.
- O diretório de trabalho do usuário tem alterações não commitadas em `bot.js`, `server.js` e outros.
  **Decisão do usuário:** ele commita essas alterações antes de ligar os agentes e passa a commitar com
  frequência, para que o `main` seja o código que roda. Pré-requisito do lançamento.
- **Teto de uso (decisão do usuário):** no máximo 6 execuções com Claude por dia. A triagem sem LLM
  continua a cada 2h; ao atingir o teto, os achados ficam acumulados para a próxima janela do dia
  seguinte, e achado de severidade alta ainda gera DM (sem LLM).
- O bot local é `node start.js` (launcher que relança `server.js` e `bot.js` quando o filho morre).

## Abordagens consideradas

1. **Uma sessão agendada por agente.** Ferramentas completas, mas N agendamentos independentes podem
   editar o mesmo arquivo ao mesmo tempo e repetir trabalho. Descartada a favor da 2.
2. **Plantonista que delega (escolhida).** Um agendamento; triagem determinística barata; o coordenador
   só aciona especialistas com achados; um agente mexe no código por vez.
3. **Agentes dentro do bot via `lib/claude-cli`.** Sem ferramentas, então não conseguem corrigir; soma
   crons. Descartada.

## Como funciona

```
Agendador do Windows (a cada 2h)
  └─ scripts/agents/plantao.ps1
       ├─ kill switch? (arquivo agents/DISABLED) → sai
       ├─ node scripts/agents/triage.js  → agents/runs/<ts>/findings.json   (sem LLM)
       │     nenhum achado novo → registra no diário e sai (custo zero)
       └─ claude -p (plantonista) com findings.json
             ├─ para cada área com achado → subagente especialista (.claude/agents/*.md)
             │     ├─ achado na lista segura → corrige na worktree, testa, commita, aplica
             │     └─ fora da lista → escreve agents/proposals/<id>.md
             ├─ grava agents/journal.jsonl
             └─ node scripts/agents/notify.js → 1 DM resumo no Telegram (só se houve ação/proposta)
```

### 1. Triagem (`scripts/agents/triage.js`, sem LLM)

Script node read-only que coleta sinais e devolve achados estruturados por área. Cada achado tem
`area`, `kind`, `key` (estável, para dedup), `severity`, `evidence`. Sinais da v1:

| Área | Sinal | Fonte |
|---|---|---|
| liquidação | tip/MT pendente com início + 6h passado; tip sem fonte de resultado | `tips`, `market_tips_shadow`, `match_results`, `pinnacle_events` |
| feeds | fonte com erro/latência ruim; snapshot auge/Pinnacle parado > 1h | `/admin/feed-health`, `betby_odds`/`pinnacle_odds` (max captured_at) |
| qualidade das tips | as checagens de números absurdos (odd/EV/p fora de faixa, profit ≠ stake×(odd−1), CLV de tip ao vivo, `is_live` incoerente, duplicata mesma partida+pick com id diferente) | `tips`, `market_tips_shadow` |
| infra | crash_count do launcher subindo; cron com erro/atrasado; ERROR/WARN novos no log do dia; DB grande/sem espaço | `launcher_heartbeat.json`, `/admin/cron-status`, `/admin/boot-diag`, `logs/sportsedge-<data>.log` |
| modelos | drift shadow (o que `/admin/shadow-tier-divergence` e `shadow-vs-real-drift` já calculam), CLV por esporte/mercado piorando | endpoints existentes (só leitura) |

Ruído: sinais de log/latência só viram achado acima de limiares (ex.: ERROR novo que não aparecia nos
últimos 7 dias; feed com falha em 2 triagens seguidas), para que a maioria das execuções termine sem
chamar o Claude. *(decisão do construtor)*

Dedup: `agents/state.json` guarda as `key` já tratadas ou já propostas, com data. Achado com a mesma
`key` não é reenviado por 24h (proposta pendente: não repete até o usuário decidir).

### 2. Plantonista (`.claude/agents/plantonista.md`)

Recebe `findings.json`, prioriza (severidade, dinheiro primeiro), e chama um especialista por área com
achados, **em sequência** (nunca dois editando ao mesmo tempo). No fim junta o resultado de todos e
manda uma DM só.

### 3. Especialistas (`.claude/agents/`)

| Agente | Base | Corrige sozinho | Só propõe |
|---|---|---|---|
| `settle-keeper` (novo) | — | alias de nome de time/jogador; liquidar tip **shadow** com resultado verificável em fonte que o bot já usa (ESPN, OpenDota, PandaScore, VLR) **sempre pelo caminho do bot** (`POST /settle` com o vencedor, ou gravar o resultado em `match_results` e deixar o settle normal liquidar), nunca escrevendo `result` direto | liquidar tip real; mudança em lógica de settle de dinheiro; **arquivar** tip (ver abaixo) |
| `feed-medic` (existe, ampliar) | feed-medic | config de fonte (slug, URL, alias de liga), reinício de processo | trocar de fonte, chave/credencial |
| `tips-auditor` (novo) | checagens de números absurdos | corrigir dado incoerente (`is_live`, duplicata → arquivar a cópia), bug de cálculo em métrica display-only (dashboard, relatórios) | qualquer coisa que entre em EV/stake |
| `infra-keeper` (novo) | — | reiniciar filhos do launcher, limpar arquivo temporário, corrigir bug fora do caminho de dinheiro com teste | mudança de memória/heap, novo cron, migration, retenção de dados |
| `roi-analyst` (existe) | roi-analyst | nada | diagnóstico de causa + proposta (refit, env override, gate) |

`live-scout` continua sob demanda, fora do plantão.

Arquivar tip sem fonte é sempre proposta, nunca automático: o shadow-eval em andamento precisa dessas
tips na amostra, e várias lacunas são temporárias (Sofascore fora, HLTV proxy fora, Challenger/ITF).
A proposta só é feita para tip com início há mais de 7 dias e liga que nenhum caminho de settle cobre.
*(decisão do construtor)*

### 4. Lista segura (o que pode ser corrigido sem perguntar)

Permitido, se todas as condições valerem:
- não toca nenhum arquivo/trecho da lista proibida;
- diff de código ≤ 80 linhas, com teste novo ou existente cobrindo o comportamento;
- `node tests/run.js` passa (via hook de pre-commit);
- correção de dado: `UPDATE` só em tips **shadow** ou em `archived`/`is_live`/aliases, com o antes/depois
  gravado no diário para reverter;
- no máximo 3 correções por execução; o resto vira proposta.

Proibido (sempre proposta): stake, EV, Kelly, `lib/market-tip-processor.js`, gates/limites
(`MT_MIN_ODD`, `DAILY_TIP_LIMIT`, `MAX_KELLY_FRAC`, permanent disable list...), `/record-tip`,
liquidação de tip real (`is_shadow=0`), `migrations/`, `.env*`, `package.json`, crons novos, deletar
arquivo, mudar a lista segura ou os próprios agentes, push.

### 5. Onde o agente trabalha e como a correção chega no bot

- Cada execução usa uma worktree fixa `../lol-betting-agents` (branch `agents/work`), resetada para o
  `main` no começo. O diretório de trabalho do usuário nunca é editado.
- Correção pronta = commit na worktree com prefixo `agent(<área>):` e corpo com achado, evidência e como
  reverter.
- Aplicar no `main`: `git -C <repo> cherry-pick <sha>` **só se** nenhum arquivo do commit estiver
  modificado e não commitado no diretório do usuário. Se estiver, a correção vira proposta ("pronta,
  bloqueada pelas suas alterações locais em X").
- Depois de aplicar código, reinicia `server.js`/`bot.js` (o launcher relança) e confere que voltaram.
- Correções só de dado (SQL) rodam direto no `sportsedge.db`.
- Sem push: o usuário decide quando subir.
- Worktree tem `node_modules` próprio ou junction; atenção ao gotcha conhecido: remover a junction antes
  de `git worktree remove` (já apagou `@duckdb/node-api` uma vez).

### 6. Aprovação de propostas

Proposta = `agents/proposals/<data>-<área>-<slug>.md` com diagnóstico, evidência (queries e números),
impacto, patch e como reverter. A DM do Telegram lista as propostas novas com uma linha cada. Na v1 o
usuário aprova abrindo uma sessão do Claude Code e pedindo "aplique a proposta X" (aplicação normal, com
pre-flight do `CLAUDE.md`). Aprovar pelo Telegram fica para depois.

### 7. Diário e avisos

- `agents/journal.jsonl`: uma linha por ação (execução, achado, correção, proposta, reversão) com
  timestamp, área, key, commit ou SQL antes/depois.
- `scripts/agents/notify.js`: DM pelo Telegram no padrão de `scripts/check-model-freshness.js`
  (`TELEGRAM_TOKEN_ESPORTS` + primeiro `ADMIN_USER_IDS`). Uma DM por execução, só se houve correção,
  proposta nova ou falha do próprio plantão. Formato: correções feitas (1 linha + commit), propostas
  novas, alertas.
- Falha do plantão (timeout, erro do CLI, login expirado) gera DM e linha no diário.

### 8. Segurança da execução

- `claude -p` com `--allowedTools` restrito: Read, Grep, Glob, Edit, Write, Task e Bash limitado a node,
  git (sem push), sqlite via node, PowerShell de processo (só server.js/bot.js). Sem rede além de
  localhost e das fontes que o bot já usa.
- Timeout total da execução: 30 min. Se estourar, mata e avisa.
- Kill switch: arquivo `agents/DISABLED` (ou desabilitar a tarefa agendada).
- Sessão do usuário aberta: se houver outro processo `claude` interativo rodando, a execução não aplica
  código, não reinicia processos e não roda SQL; só triagem e propostas. *(decisão do construtor)*
- Launcher caído (`start.js` não roda): o `infra-keeper` pode iniciá-lo, porque é voltar ao estado
  previsto; antes confere que todos os `*_SHADOW=true` estão no `.env`. *(decisão do construtor)*
- Guarda de dinheiro: a triagem confere se apareceu tip com `is_shadow=0`. Se aparecer, o plantão
  inteiro passa para modo só-propostas e manda alerta, porque as regras de "tip shadow" deixam de cobrir
  tudo. Hoje (2026-12-13) os 8 `*_SHADOW` estão `true` e não há tip real em 14 dias.
- `agents/` entra no `.gitignore` exceto as definições em `.claude/agents/` e os scripts.

## O que fica para o construtor

- Formato exato de `findings.json`, `state.json` e `journal.jsonl`.
- Limiares finos da triagem (ex.: quantos ERROR novos no log contam como achado).
- Texto dos prompts dos especialistas, respeitando a tabela da seção 3 e a lista segura.
- Testes: triagem (cada sinal com fixture), regra de aplicação (bloqueia quando o arquivo está sujo),
  dedup de achados, notify sem token não quebra.
- Primeira semana em modo ensaio: tudo vira proposta, nada é aplicado, para calibrar ruído e a lista
  segura. Depois liga a correção automática.
