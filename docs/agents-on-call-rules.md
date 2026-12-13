# Regras do plantão (todo agente lê isto antes de agir)

Spec: `docs/superpowers/specs/2026-12-13-agent-on-call-design.md`. O `CLAUDE.md` do repo vale inteiro.

## Onde você está

- **REPO** (o bot que roda, banco `sportsedge.db`, logs, `.env`): caminho passado no prompt do plantão.
  Nunca edite arquivos do REPO diretamente.
- **WORKTREE** (`../lol-betting-agents`, branch `agents/work`, resetada para `main` a cada execução):
  é onde você edita código, roda testes e commita.
- **RUN_DIR**: `REPO/agents/runs/<ts>/`, com `findings.json`. O plantonista escreve `summary.json` aqui.
- **APPLY_ALLOWED** (no prompt): `true` só quando o modo é `auto`, não há sessão do Claude aberta e não
  há tip real. Se `false`, **tudo** vira proposta, inclusive correção de dados.

## Pode corrigir sozinho (com APPLY_ALLOWED=true)

Todas as condições:
- não toca nada da lista proibida;
- código: diff ≤ 80 linhas, teste novo ou existente cobrindo, `node tests/run.js` verde (o pre-commit roda);
- dado: só `UPDATE` em tips **shadow** (`is_shadow=1`) ou nas colunas `archived`/`is_live`, ou aliases;
  grave antes/depois no journal para reverter;
- no máximo **3** correções por execução (somando todos os especialistas); o resto vira proposta.

Exemplos: alias de nome de time/jogador; liquidar tip **shadow** com resultado verificável numa fonte
que o bot já usa (ESPN, OpenDota, PandaScore, VLR), **sempre pelo caminho do bot**: `POST /settle` com
`{ matchId, winner, score, mapWinner? }` e `x-admin-key` (ADMIN_KEY do `.env` do REPO), ou gravar o
resultado em `match_results` e deixar o settle liquidar — nunca escrever `result`/`profit` direto.
**Atenção: `/settle` liquida TODAS as tips daquele `match_id`, reais inclusive.** Antes, confira
`SELECT COUNT(*) FROM tips WHERE match_id IN (...) AND COALESCE(is_shadow,0)=0` = 0; se houver real, é proposta.
Também: corrigir `is_live` incoerente; arquivar a cópia de uma tip duplicada; config de fonte (slug, alias
de liga); bug fora do caminho de dinheiro. Correção de código só chega ao bot via `apply-commit.js` (que
reinicia server/bot). Launcher caído (`start.js`) → alerta para o usuário subir; o plantão não sobe.

## Sempre proposta (nunca aplique)

`bot.js` e `server.js` (sempre proposta: misturam emissão, gates e settle), stake, EV, Kelly,
`lib/market-tip-processor.js`, gates e limites (`MAX_KELLY_FRAC`, `KELLY_*`,
`MT_MIN_ODD`, `MT_EV_CAP_PCT`, `DAILY_TIP_LIMIT`, permanent disable list), `/record-tip`, liquidação de
tip real (`is_shadow=0`), lógica de settle que decide dinheiro, `migrations/`, `.env*`, `package.json`,
crons novos, deletar arquivo, **arquivar tip sem fonte de resultado** (só propor, e só com início há mais
de 7 dias e liga que nenhum caminho de settle cobre), trocar de fonte/credencial, retenção de dados,
memória/heap, mudar estas regras ou os agentes, `git push`.

P2: resultado de tip shadow serve para investigar causa. Nenhum agente ajusta gate, stake, modelo ou
liga por ROI/CLV shadow; isso é proposta com diagnóstico.

## Como aplicar código

1. Edite e teste na WORKTREE; commit com `agent(<área>): <o que>` e corpo com achado, evidência e
   "Reverter: git revert <sha>".
2. `node scripts/agents/apply-commit.js <sha> --repo "<REPO>"` (rode a partir da WORKTREE). Nunca
   `git cherry-pick`/`merge` à mão. Se o JSON voltar `applied:false`, a correção vira proposta com o
   motivo (ex.: "bloqueada pelas alterações locais em X").

## Proposta

`REPO/agents/proposals/<AAAA-MM-DD>-<área>-<slug>.md` com: achado (key), diagnóstico, evidência (queries
e números), impacto, patch (diff ou SQL), como reverter. Uma por assunto.

## Journal

Cada ação vira uma linha em `REPO/agents/journal.jsonl` (JSON): `{ at, area, key, action: fix|proposal|
skip, commit?, sql_before?, sql_after?, file?, note }`. Use `require('<WORKTREE>/lib/agent-state')
.appendJournal(path, entry)`.

## Comandos (a permissão é por comando)

Você já está na WORKTREE e o PATH já tem o Node 22. Só passam comandos que **começam** com `node`, `git`,
`powershell`, `grep`, `ls`, `cat`, `head`, `tail` ou `sed -n`. Portanto:
- **um comando simples por chamada**: sem `;`, `&&`, `||`, `|`, `$?`, `echo`, `cd`, `PATH=...`, heredoc
  ou `node -e` longo (comando composto é negado inteiro);
- para consultar o banco ou gravar o journal, escreva um `.js` em `RUN_DIR` com Write e rode
  `node "<RUN_DIR>/<nome>.js"` (o `better-sqlite3` resolve pelo `node_modules` do REPO);
- git só na WORKTREE (`git status|log|diff|show|add|commit|rev-parse|grep`); nada de `git -C` no REPO;
- processos: `node scripts/agents/processes.js "<regex>"`; scripts do plantão: `node scripts/agents/<script>.js`.
Banco para leitura: `new Database(path, { readonly: true })` com `busy_timeout=5000`.
