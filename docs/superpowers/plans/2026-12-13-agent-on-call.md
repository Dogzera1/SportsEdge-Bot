# Agentes de plantão — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Um plantão a cada 2h que faz triagem sem LLM do sistema local e, quando há achado novo, roda um
coordenador Claude Code que delega para especialistas por área: corrigem sozinhos o que não toca dinheiro,
propõem o resto, avisam pelo Telegram.

**Architecture:** Lógica determinística testável em `lib/agent-*.js` (triagem, estado/teto, guarda de
aplicação, resumo); scripts finos em `scripts/agents/` que a chamam; definições de agente em
`.claude/agents/`; um `plantao.ps1` disparado pelo Agendador do Windows que roda `claude -p` numa
worktree fixa.

**Tech Stack:** Node 22 (`~/tools/node22`), better-sqlite3, runner próprio `tests/run.js`, PowerShell 5.1,
Claude Code CLI 2.1.346 (plano Max), Telegram Bot API.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-on-call-design.md`

## Global Constraints

- Tudo do `CLAUDE.md` vale (P1–P5, "Perguntar ANTES", limites sagrados, soft delete, sem logging novo).
- Sem dependência npm nova.
- Teto: no máximo **6** execuções com Claude por dia (dia local, `DAILY_TZ_OFFSET_H`, default −3).
- Triagem a cada **2h**; execução total com timeout de **30 min**.
- Até **3** correções automáticas por execução; diff de código ≤ **80** linhas por correção.
- Achado com a mesma `key` não reaparece por **24h**; proposta pendente não reaparece até decisão.
- Proposta de arquivar só para tip com início há mais de **7 dias**.
- Modo inicial **ensaio** (`agents/MODE` = `rehearsal`): tudo vira proposta, nada é aplicado.
- Sem push. Commits de agente com prefixo `agent(<área>):`.
- Worktree fixa `../lol-betting-agents`, branch `agents/work`, resetada para `main` a cada execução.
- Dados de execução em `agents/` (gitignored): `MODE`, `DISABLED`, `state.json`, `journal.jsonl`,
  `runs/<ts>/`, `proposals/`.
- Tarefa agendada: `SportsEdgeAgentsOnCall`.
- Pré-requisito de lançamento: o usuário commitou as alterações pendentes (o `main` é o código que roda).

## Review Focus

1. Servidor local fora do ar durante a triagem → achado `infra/server_down` (severidade alta), a triagem
   não quebra e o resto dos sinais de banco ainda é coletado. *(teste na Task 1)*
2. Execução sem nenhum achado novo → o `claude -p` não é chamado e nada conta no teto. *(teste na Task 2)*
3. Virada do dia local (21h UTC = 0h em UTC−3) zera o teto de 6, não a meia-noite UTC. *(teste na Task 2)*
4. Arquivo que o commit do agente toca e que está modificado no diretório do usuário → aplicação
   bloqueada, vira proposta. *(teste na Task 3)*
5. Resumo maior que o limite do Telegram (4096) → truncado com "…(ver journal)", envio não falha.
   *(teste na Task 4)*

---

### Task 1: Triagem (`lib/agent-triage.js` + `scripts/agents/triage.js`)

**Files:**
- Create: `lib/agent-triage.js`, `scripts/agents/triage.js`
- Test: `tests/test-agent-triage.js`

**Interfaces:**
- Produces: `Finding = { area: 'settle'|'feeds'|'tips'|'infra'|'models'|'money', kind: string, key: string,
  severity: 'high'|'medium'|'low', summary: string, evidence: object }`
- `settleFindings(db, nowMs) → Finding[]`, `tipsQualityFindings(db, nowMs) → Finding[]`,
  `feedFindings({ feedHealth, db, nowMs }) → Finding[]`,
  `infraFindings({ serverUp, heartbeat, cronStatus, errorSignatures, knownSignatures }) → Finding[]`,
  `moneyGuardFindings(db, nowMs) → Finding[]`, `modelFindings({ drift }) → Finding[]`, `collectFindings({ db, fetchJson, readFile, nowMs }) → Finding[]`

Regras (valores do spec):
- settle: tip/MT não arquivada, `result IS NULL`, início + 6h < agora (início = `pinnacle_events.start_at`
  pelo id do `match_id`, senão `match_start_at`, senão `sent_at`); `kind='stuck_pending'`,
  `key='settle:stuck:<tabela>:<id>'`. Se início > 7 dias: `kind='no_source_candidate'`.
- tips: as checagens de números absurdos já usadas na sessão de 2026-12-13 (odd fora de [1.01,50], EV
  fora de [−50,50], p fora de (0,1), profit ≠ stake×(odd−1) em win, `::livefair::` com `is_live=0`,
  mesmo par+pick+mercado com `match_id` diferente em 24h entre shadow da mesma fonte).
- feeds: `feedHealth.alerts` presentes em 2 triagens seguidas (o segundo chamado recebe `prevKeys`);
  `max(captured_at)` de `betby_odds` ou `pinnacle_odds` > 60 min.
- infra: `serverUp=false` → `high`; `crash_count` do heartbeat maior que o último visto; poll `is_stale`;
  assinatura de ERROR no log do dia que não está em `knownSignatures` (últimos 7 dias).
- money: qualquer tip `is_shadow=0` em 14 dias → `high`, `key='money:real_tip'`.
- infra: `launcher_heartbeat.json` com `ts` > 5 min atrás → `kind='launcher_down'`, `high` (o `infra-keeper`
  pode subir `node start.js` depois de conferir os 8 `*_SHADOW=true` no `.env`).
- models: resposta de `/admin/shadow-tier-divergence?days=30` — segmento com divergência sinalizada pelo
  próprio endpoint vira `low`, `key='models:<sport>:<tier>'` (só diagnóstico; P2).
- DB sempre `readonly` com `busy_timeout=5000`.

- [ ] **Step 1: Write the failing tests** (banco `:memory:` com as tabelas mínimas criadas no teste)

```js
t.test('triage: pending tip past kickoff+6h is a stuck finding', ...)      // key 'settle:stuck:tips:<id>'
t.test('triage: pending tip before kickoff+6h is not a finding', ...)
t.test('triage: livefair tip with is_live=0 is a tips finding', ...)
t.test('triage: real tip in 14 days raises money:real_tip high', ...)
t.test('triage: server down gives infra/server_down high and db checks still run', ...)  // Review Focus 1
t.test('triage: known error signature is not a finding, a new one is', ...)
t.test('triage: launcher heartbeat older than 5 min is infra/launcher_down high', ...)
```

- [ ] **Step 2: Run** `PATH="$HOME/tools/node22:$PATH" node tests/run.js` → os novos falham (módulo inexistente).
- [ ] **Step 3: Implement** as funções acima em `lib/agent-triage.js`; `scripts/agents/triage.js` chama
  `collectFindings` com `fetch` em `http://localhost:3000` (`?key=` de `ADMIN_KEY` do `.env`, timeout 15s) e
  escreve `agents/runs/<ts>/findings.json`, imprime o caminho.
- [ ] **Step 4: Run** a suíte → passa. Rode `node scripts/agents/triage.js` contra o sistema local e confira
  que o JSON sai sem erro.
- [ ] **Step 5: Commit** `feat(agents): deterministic triage of settle, feeds, tips, infra and money signals`

### Task 2: Estado, dedup e teto (`lib/agent-state.js`)

**Files:**
- Create: `lib/agent-state.js`
- Test: `tests/test-agent-state.js`

**Interfaces:**
- Consumes: `Finding` (Task 1)
- Produces: `loadState(path) → State`, `saveState(path, state)`,
  `selectNew(state, findings, nowMs) → Finding[]`, `canRunLlm(state, nowMs, max = 6) → boolean`,
  `recordLlmRun(state, nowMs)`, `markSeen(state, findings, nowMs)`, `markProposal(state, key, file)`,
  `resolveProposal(state, key)`, `appendJournal(path, entry)`;
  `State = { seen: {[key]: iso}, proposals: {[key]: file}, llmRuns: iso[], lastFeedAlertKeys: string[],
  lastCrashCount: number, knownErrorSignatures: {[sig]: iso} }`

- [ ] **Step 1: Write the failing tests**

```js
t.test('state: a key seen less than 24h ago is not new', ...)
t.test('state: a key seen 25h ago is new again', ...)
t.test('state: a key with a pending proposal is never new', ...)
t.test('state: no new findings means no llm run is needed', ...)          // Review Focus 2: selectNew → []
t.test('state: six llm runs in the local day block the seventh', ...)
t.test('state: the cap resets at local midnight (21:00 UTC at -3)', ...)  // Review Focus 3
```

- [ ] **Step 2: Run** a suíte → falham.
- [ ] **Step 3: Implement** em `lib/agent-state.js`; dia local via `DAILY_TZ_OFFSET_H` (default `-3`);
  `loadState` de arquivo ausente devolve estado vazio.
- [ ] **Step 4: Run** a suíte → passa.
- [ ] **Step 5: Commit** `feat(agents): finding dedup, proposal tracking and daily llm cap`

### Task 3: Guarda de aplicação (`lib/agent-apply.js` + `scripts/agents/apply-commit.js`)

**Files:**
- Create: `lib/agent-apply.js`, `scripts/agents/apply-commit.js`
- Test: `tests/test-agent-apply.js`

**Interfaces:**
- Produces: `blockingFiles(commitFiles: string[], dirtyFiles: string[]) → string[]`,
  `forbiddenFiles(commitFiles: string[]) → string[]`, `interactiveClaudeRunning(processes: {pid, cmd}[],
  selfPids: number[]) → boolean`, `applyDecision({ mode, commitFiles, dirtyFiles, processes, selfPids,
  diffLines }) → { apply: boolean, reason: string }`
- CLI: `node scripts/agents/apply-commit.js <sha> <worktreeDir>` → imprime JSON `{ applied, reason,
  restarted }`; usado pelos agentes, nunca `git cherry-pick` direto.

Regras: lista proibida do spec §4 (`lib/market-tip-processor.js`, `migrations/`, `.env*`, `package.json`,
`.claude/agents/`, `lib/agent-*.js`, `scripts/agents/`, além de qualquer arquivo cujo diff toque
`stake|kelly|ev_pct|MAX_KELLY_FRAC|MT_MIN_ODD|DAILY_TIP_LIMIT|record-tip`); `mode==='rehearsal'` → nunca
aplica; `diffLines > 80` → não aplica; sessão interativa → não aplica. Se aplicar: `git cherry-pick`, mata
os filhos `server.js`/`bot.js` (o `start.js` relança), espera até 120s pelos dois de volta e por
`/health` 200; se não voltarem, `git revert --no-edit` do commit e reinicia de novo.

- [ ] **Step 1: Write the failing tests**

```js
t.test('apply: a commit file dirty in the user tree blocks apply', ...)   // Review Focus 4
t.test('apply: migrations or package.json are forbidden', ...)
t.test('apply: rehearsal mode never applies', ...)
t.test('apply: diff over 80 lines does not apply', ...)
t.test('apply: another interactive claude process blocks apply', ...)
```

- [ ] **Step 2: Run** → falham.
- [ ] **Step 3: Implement** as funções puras e o CLI (processos via
  `powershell Get-CimInstance Win32_Process`).
- [ ] **Step 4: Run** a suíte → passa.
- [ ] **Step 5: Commit** `feat(agents): apply guard (dirty files, forbidden paths, rehearsal, sessions)`

### Task 4: Resumo e Telegram (`lib/agent-notify.js` + `scripts/agents/notify.js`)

**Files:**
- Create: `lib/agent-notify.js`, `scripts/agents/notify.js`
- Test: `tests/test-agent-notify.js`

**Interfaces:**
- Consumes: `runs/<ts>/summary.json` = `{ fixes: [{area, summary, commit|sql}], proposals: [{area, summary,
  file}], alerts: [string], failure: string|null }`
- Produces: `formatSummary(summary) → string|null` (null quando não há nada), `sendTelegram(text,
  { token, chatId, fetchImpl }) → Promise<{ sent: boolean, reason?: string }>`

- [ ] **Step 1: Write the failing tests**

```js
t.test('notify: empty summary sends nothing', ...)
t.test('notify: fixes and proposals each get one line', ...)
t.test('notify: text over 4096 chars is truncated with a journal pointer', ...)   // Review Focus 5
t.test('notify: missing token resolves sent:false without throwing', ...)
```

- [ ] **Step 2: Run** → falham.
- [ ] **Step 3: Implement**; token `TELEGRAM_TOKEN_ESPORTS`, chat = primeiro de `ADMIN_USER_IDS`
  (padrão de `scripts/check-model-freshness.js`), texto puro sem Markdown.
- [ ] **Step 4: Run** → passa.
- [ ] **Step 5: Commit** `feat(agents): run summary and Telegram notice`

### Task 5: Definições dos agentes (`.claude/agents/`)

**Files:**
- Create: `.claude/agents/plantonista.md`, `.claude/agents/settle-keeper.md`,
  `.claude/agents/tips-auditor.md`, `.claude/agents/infra-keeper.md`, `docs/agents-on-call-rules.md`
- Modify: `.claude/agents/feed-medic.md` (seção "No plantão"), `.claude/agents/roi-analyst.md` (seção
  "No plantão": só propõe)

**Interfaces:**
- Consumes: `findings.json` (Task 1), `apply-commit.js` (Task 3), formato de `summary.json` (Task 4)
- Produces: o plantonista grava `agents/runs/<ts>/summary.json` e propostas em
  `agents/proposals/<data>-<área>-<slug>.md` (diagnóstico, evidência, impacto, patch, como reverter).

Conteúdo obrigatório:
- `docs/agents-on-call-rules.md`: lista segura e proibida do spec §3–§4 copiadas literalmente; regra de
  liquidar só via `POST /settle` ou gravando em `match_results`; arquivar = sempre proposta; teto de 3
  correções; P2 (nada de ajuste por resultado shadow); modo ensaio. Todo agente lê este arquivo primeiro.
- `plantonista.md`: lê `findings.json`, ordena por severidade (`money` primeiro: se houver
  `money:real_tip`, tudo vira proposta), chama especialistas em sequência via Task, nunca em paralelo,
  escreve `summary.json` e linhas no journal, chama `notify.js`.
- Especialistas: frontmatter com `tools` mínimos; tabela do spec §3 para o que corrigem vs propõem;
  correção = worktree, teste, commit `agent(<área>):` com achado/evidência/reverter, depois
  `apply-commit.js`; correção de dado = SQL com antes/depois no journal.

- [ ] **Step 1:** Escreva os arquivos.
- [ ] **Step 2: Verify** `claude -p --agents` não é necessário: rode na worktree
  `claude -p "liste os subagentes disponíveis"` e confira que os 6 aparecem.
- [ ] **Step 3: Commit** `feat(agents): coordinator and specialist definitions with on-call rules`

### Task 6: Execução agendada (`scripts/agents/plantao.ps1` + `install-task.ps1`)

**Files:**
- Create: `scripts/agents/plantao.ps1`, `scripts/agents/install-task.ps1`
- Modify: `.gitignore` (adiciona `agents/`)

Fluxo de `plantao.ps1` (spec §Como funciona e §8):
1. Sai se `agents/DISABLED` existe.
2. Garante a worktree `../lol-betting-agents` (branch `agents/work`), `git reset --hard main`;
   `node_modules` por junction (ao remover a worktree, remover a junction antes — gotcha conhecido).
3. Roda `scripts/agents/triage.js`; aplica `selectNew`. Sem achados novos → journal `run:quiet`, sai.
4. Se `canRunLlm` falso → journal `run:capped`; achado `high` gera `notify.js` sem LLM; sai.
5. `recordLlmRun`; roda na worktree
   `claude -p --agent plantonista --model claude-opus-5-5 --permission-mode acceptEdits
   --allowedTools "Read Grep Glob Edit Write Task Bash(node:*) Bash(git:*) Bash(powershell:*)"
   --disallowedTools "Bash(git push:*)" --output-format json` com o caminho do `findings.json` no prompt;
   confirme o nome exato das flags com `claude --help` antes.
6. Timeout de 30 min: mata o processo, `summary.failure='timeout'`, `notify.js`.
7. Erro/login expirado do CLI → `notify.js` com a falha.

`install-task.ps1`: registra `SportsEdgeAgentsOnCall` a cada 2h (`PT2H`), usuário atual, só quando logado,
e escreve `agents/MODE` = `rehearsal` se não existir.

- [ ] **Step 1:** Escreva os scripts e o `.gitignore`.
- [ ] **Step 2: Verify** `powershell -File scripts/agents/plantao.ps1` manual com `agents/MODE=rehearsal`:
  sai em `run:quiet` ou gera propostas sem aplicar nada; `agents/journal.jsonl` tem a execução.
- [ ] **Step 3: Verify** criando `agents/DISABLED`: a execução sai sem rodar nada.
- [ ] **Step 4: Commit** `feat(agents): scheduled on-call runner and task installer`

### Task 7: Lançamento em ensaio

- [ ] **Step 1:** Confirme que `git status` no repo está limpo (pré-requisito do usuário).
- [ ] **Step 2:** `powershell -File scripts/agents/install-task.ps1`; confira a tarefa em
  `Get-ScheduledTask SportsEdgeAgentsOnCall`.
- [ ] **Step 3:** Depois de 24h, leia `agents/journal.jsonl` e as propostas com o usuário: ruído, limiares,
  lista segura. Ajuste e só então troque `agents/MODE` para `auto` (decisão do usuário).
- [ ] **Step 4:** Memória: registre o sistema em `memory/` (onde fica, como desligar, modo atual).
