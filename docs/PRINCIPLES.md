# Princípios P1–P5 — versão completa

Versão detalhada (porquês, casos reais, status histórico) das regras resumidas no `CLAUDE.md`.
Consultar antes de decisões grandes ou quando uma regra parecer ambígua.

## P1 — Granularidade primeiro

**Regra:** Toda análise e correção deve considerar a granularidade adequada — não tratar o sport/sistema como bloco único quando há sub-partições com comportamento heterogêneo.

**Por quê:** Performance agregada esconde leaks/edges localizados. ROI overall +5% pode mascarar tier1 +15% / tier2 -8%. Calibração monolítica subajusta tier-specific (caso tennis ATP Challenger leak 2026-05-07: shadow ROI -2.3% overall, mas Challenger sozinho -12.6%; refit por tier necessário).

**Como aplicar — dimensões a considerar antes de qualquer decisão:**

1. **Sport** (lol/cs/dota/valorant/tennis/football/basket/mma/darts/snooker/tt) — não generalizar entre sports
2. **Tier** dentro do sport — esports (tier1/tier2/other), tennis (Slam/Masters/250-500/Challenger/ITF), football (top5/UEFA/BR/continental), basket (NBA/Euroleague/regional), mma (UFC/Bellator/regional)
3. **League** — tier sozinho às vezes não captura (CBLOL ≠ LFL apesar de ambos tier2)
4. **Market** — ML, handicap, totals (under/over), kills, MAP_WINNER, AH, BTTS, etc.
5. **Side** — over/under, home/away, team1/team2, draw — tratamentos podem ser direcionais
6. **Bucket de odd** — 1.4-1.6 / 1.6-2.0 / 2.0-2.5 / 2.5-4.0 / >4.0 — leaks tipicamente concentram em buckets
7. **Confidence** (ALTA/MÉDIA/BAIXA) — tratamento por tier de confidence
8. **Período/regime** — pré/live, pre-match/in-play, regimes históricos (split changes 2026-04-22)
9. **Bo3 vs Bo5** — formato muda matemática (totais, sweep prob)

**Anti-patterns (NÃO fazer):**
- ❌ "Tennis ROI -2% → bloquear tennis MT global"
- ❌ "LoL UNDER 2.5 ruim → desativar UNDER 2.5 todo"
- ❌ "Calib monolítica para todos os sports/tiers"
- ❌ Refit modelo só com sample agregado (sem split per-tier)
- ❌ Dashboard só com KPI overall, sem breakdown granular

**Patterns (fazer):**
- ✅ Por padrão buckets em qualquer análise (bucket × tier × side é mínimo)
- ✅ Schema v2 tier-aware (caso tennis Markov calib: `markets.X.tiers[tier].bins`)
- ✅ Env hierarchy: `<SPORT>_<PARAM>_<TIER>` > `<SPORT>_<PARAM>` > default
- ✅ Filtros em endpoints `/admin/*-by-league` / `/admin/shadow-tier-divergence` permitem audit per-granularidade
- ✅ Quando sample tier é insuficiente (n<20), fallback default (não decidir)

**Status atual no projeto:**
- ✅ Tennis Markov calib v2 (tier-aware) — schema implementado
- ✅ LoL momentum env tier-aware (LOL_MOMENTUM_TIER1/TIER2/OTHER)
- ✅ CS2/Dota/Val momentum tier-aware (commit 95cc4a0)
- ✅ Endpoint `/admin/shadow-tier-divergence` cross-sport
- ✅ MT leak guards com side+tier+league granularidade (mig 091)
- ✅ EV calibration data-driven per (sport, bucket)
- ⚠️ Tech debt: 3 tier classifiers paralelos não unificados (LoL inline / lib/league-tier numeric / endpoint inline)

---

## P2 — Shadow=causa, Real=sintoma

**Regra:** Análise de tips shadow é estritamente para entender CAUSA (calibração, regime change, model drift). Tratamento de SINTOMA (block, disable, cap, throttle) só pode ser triggered por dados de tips reais (`is_shadow=0`).

**Por quê:**
- Shadow é research universe — captura tips com EV ≥ 0% (shadowMinEv default 0)
- Real é dispatched universe — passou todos gates (EV ≥ minEv, oddOk, maxPerMatch, league trust, etc)
- Shadow ROI é estruturalmente menor que real ROI (low-EV bucket pesa shadow pra baixo)
- Auto-disable baseado em shadow → bloqueia coleta de research → feedback loop ruim
- Caso histórico: 69 markets bloqueados equivocadamente por leak guards lendo shadow direto (2026-05-06)

**Como aplicar:**

**Shadow data PODE alimentar:**
- ✅ Calibration refit (todas predições com outcomes reais — universo correto)
- ✅ Reports/digests pra humano analisar e decidir
- ✅ A/B comparison (shadow vs shadow filtered)
- ✅ Tier divergence audit (`/admin/shadow-tier-divergence`)
- ✅ Gate optimizer suggest-only mode
- ✅ Detecção de drift de modelo (warn → human review)
- ✅ Pre-promote evaluation quando sport ainda não tem real volume (caso football MT promote check)

**Shadow data NÃO PODE:**
- ❌ Auto-disable markets/sides/leagues
- ❌ Auto-set caps de odd/EV/Kelly
- ❌ Auto-flip sport para shadow-only mode
- ❌ Trigger alert "disable_recommended" sem human review
- ❌ Bloquear emissão de tips real

**Real data (`tips WHERE is_shadow=0 AND archived=0`) DEVE alimentar:**
- ✅ Leak guard (CLV/ROI auto-disable)
- ✅ Kelly auto-tune
- ✅ League trust score
- ✅ Bankroll Guardian flips
- ✅ Permanent disable list

**Pattern padrão para crons que decidem (cross-sport):**
```sql
INNER JOIN tips t ON
  t.sport = mts.sport
  AND UPPER(t.market_type) = UPPER(mts.market)
  AND COALESCE(t.is_shadow, 0) = 0
  AND (t.archived IS NULL OR t.archived = 0)
  AND t.result IN ('win','loss','void','push')
  AND ABS(julianday(COALESCE(t.sent_at, t.settled_at)) - julianday(mts.created_at)) < 14
  AND (norm participants matched both directions)
```

Use env opt-out `<COMPONENT>_REAL_ONLY=true` (default) para preservar comportamento.

**Status atual no projeto (2026-05-07):**
- ✅ 9/9 violators corrigidos. Wave 1 (5 originais, commits eeb8af8 e anteriores):
  - runMarketTipsLeakGuard (`MT_LEAK_REAL_ONLY`)
  - runMarketTipsRoiGuardSided (`MT_ROI_GUARD_REAL_ONLY`)
  - runMtBucketGuardCycle (`MT_BUCKET_GUARD_REAL_ONLY`)
  - /admin/mt-calib-validation auto-disable (`MT_VALIDATION_REAL_ONLY`)
  - computeKillsCalibration (`KILLS_CALIB_REAL_ONLY`)
- ✅ Wave 2 (re-audit "verifique se shadow está puro", commit c618bd9):
  - lib/ev-calibration (`EV_CALIB_REAL_ONLY` — flippado false→true; mult que multiplica stake real não pode ter shadow contaminando)
  - lib/league-trust (`LEAGUE_TRUST_REAL_ONLY` novo; trust ratio aplicado em stake real era misturado com market_tips_shadow)
  - lib/mt-auto-promote (`MT_AUTO_PROMOTE_REAL_ONLY` novo; PROMOTE shadow=ok/eval, REVERT/LEAGUE=real/sintoma)
- ✅ Wave 3 (commit cb016b7): readiness-learner snapshot+verify+holdout default flippado is_shadow=1→0
- ✅ Detectores P2-compliant adicionais:
  - lib/shadow-vs-real-drift (cron 24h) — early warning quando shadow ROI degrada e real ainda OK
  - lib/gate-attribution (cron weekly) — counterfactual: saved_loss vs lost_profit per gate
- ⚠️ Tech debt menor: ~3 endpoints informacionais display shadow data sem disclaimer "research-only" (mt-shadow-by-league é misleading — feedback prévio em memory)

**Quando flagrar shadow ROI ruim:**
1. Próximo passo é INVESTIGAR CAUSA — não bloquear
2. Hipóteses: model bias? data source? regime change? calibração desatualizada? sample pequeno?
3. Soluções na causa: refit calib, tier-aware schema, env override, model rollback
4. Bloqueio só se já houver real data confirmando o leak

---

## P3 — Anti-overfeaturing (cuidado com features redundantes)

**Regra:** Antes de adicionar feature/cron/env/endpoint nova, **verificar via grep se algo similar já existe**. Refactor/delegate preferível a paralelo. Overfeaturing amplifica variance, dilui edge real, e cria surface area enorme de bugs.

**Por quê:** Sistema atual tem 26k linhas bot.js + 32k linhas server.js + **1.039 envs únicas** + **84 crons**. Cada feature nova multiplica interações imprevisíveis. Cases reais:

- **3 tier classifiers paralelos** (bot.js inline + lib/league-tier + lib/esports-runtime-features) com semantics diferentes. Resultado: CBLOL classified como tier1 em bot.js mas tier2 em lib → Kelly mult inconsistente. Fix em commit `7f9dcc9` (delegate).
- **hour-gate manual adicionado em sessão de audit** (commit `fec26df`) era redundante com `TIME_OF_DAY_AUTO` já existente em server.js:23081 (auto, granular per market). Revertido em `f28587f`.
- **4 multipliers Kelly compostos** (clv × trust × auto-tune × tier) amplificam variance quando aplicados juntos. Mantidos pq usam proxy diferente, mas overlap monitored.

**Como aplicar antes de adicionar feature:**

1. **Grep extensivo**: nome similar + função similar + comment similar
   ```bash
   grep -rE "function.*<feature_name>|<feature_concept>" bot.js server.js lib/
   ```
2. **Verificar envs existentes**: `process.env\.[A-Z_]+` — pode já ter env pra esse use case
3. **Verificar crons existentes**: `setInterval.*_wrapCron|setTimeout` — frequência similar?
4. **Olhar memory** (`memory/MEMORY.md`): feature já foi tentada e descontinuada?
5. **Se feature similar existe**: delegate/extend em vez de paralelo

**Anti-patterns (NÃO fazer):**

- ❌ Adicionar feature sem grep prévio
- ❌ Reimplementar regex/lógica que já existe em lib helper
- ❌ Adicionar cron que duplica intent de cron existente
- ❌ Env opt-in nova quando env legacy similar já existe e nunca foi limpa
- ❌ Endpoint admin paralelo a endpoint existente (mesmo nome plural/singular)
- ❌ Defensive layers redundantes (4 disable sources com overlap)
- ❌ "Por garantia" implementations (vai adicionar safety mas amplifica complexity)

**Patterns (fazer):**

- ✅ Delegate pra fonte canônica (`lib/league-tier`, `lib/utils`)
- ✅ Marker `DORMANT` no header de arquivos a deletar (próxima sessão decide)
- ✅ Comment "differente de X porque Y" quando 2 features fazem coisas similares
- ✅ Sunset envs legacy via env audit (`/admin/env-audit`)
- ✅ Cron `runOverfeaturingAuditCycle` (semanal) detecta features dormentes
- ✅ Antes de mergear PR, perguntar "isso já existe?"

**Pegada de "feature que parece útil mas é overfeature":**

| Sintoma | Sinal |
|---|---|
| 2 features com nome similar | `*HOURS_BLOCKED` + `TIME_OF_DAY_AUTO` |
| Env opt-in que nunca foi setada em prod | Dead opt-in |
| Cron com `count=0` em 30d | Cron sem trigger |
| Disable source com `count=0` no `mt_disable_list` | Auto-detection nunca dispara |
| Multiplier que retorna `1.0` em 95% dos calls | No-op em majoria |
| Audit grep retorna 3+ implementações | Paralelismo, refactor candidate |

**Status atual (2026-05-11):**

- ✅ Tier classifier unificado (commit `7f9dcc9`)
- ✅ hour-gate revertido (commit `f28587f`)
- ⚠️ `lib/esports-runtime-features.leagueTier` ainda paralela (numeração invertida, conversão consciente em esports-segment-gate) — não unificada
- ⚠️ 5 disable sources mantidas — cada captura signal diferente
- ⚠️ 4 Kelly multipliers compostos — variance amplification monitored
- ⏳ Cron `runOverfeaturingAuditCycle` deployed pra alerta automático

**Auditoria periódica:** `/admin/overfeaturing-audit` endpoint + cron 7d DM admin se findings > threshold.

---

## P4 — Otimização contínua de código

**Regra:** Em toda task — bug fix, feature, refactor, audit — buscar ativamente oportunidades de otimização (consolidar, deletar dead code, simplificar). Não é "while I'm here" gratuito (vide princípios gerais), mas sim **scan deliberado durante o trabalho normal**.

**Por quê:** Sistema acumula entropy. 26k linhas bot.js + 32k server.js cresceram com camadas históricas. Sem pressão sistemática pra reduzir, codebase fica progressivamente mais difícil. P3 evita ADIÇÃO de overfeaturing; P4 reduz overfeaturing PRÉ-EXISTENTE. Cases:
- Cleanup 2026-05-11: `external/sportsbook-odds-scraper/` (1422 linhas) + `lib/hour-gate.js` + 7 tests ESPN órfãos = ~4350 linhas mortas removidas.
- `_leagueTier` paralelo em bot.js → delegate pra `lib/league-tier` (commit `7f9dcc9`).
- Refit defaults `days=90` quebrado pra shadow retention `45d` → ajustado.

**Como aplicar — durante qualquer task, scan lateral:**

1. **Grep relacionado**: ao tocar arquivo X, grep funções similares — pode ter copy-paste.
2. **Dead imports**: cada arquivo aberto, conferir se há `require()` não usado.
3. **Dead branches**: `if (x) {...}` com `x` sempre true/false em uso atual.
4. **Hot path queries**: query OLTP > 10ms = candidato a index OR cache.
5. **Configurabilidade morta**: env opt-in nunca setada em prod = hardcode + delete env.
6. **Comments desatualizados**: comment que descreve old behavior = delete.
7. **Helpers single-caller**: lib helper usado em só 1 lugar = inline (a não ser que abstraction tenha valor semântico).

**Anti-patterns (NÃO fazer):**

- ❌ Otimização que NÃO foi pedida E mistura intent com bug fix no mesmo commit (split commits).
- ❌ Refactor profundo sem authorization (vide "Anti-patterns código": refactor não-relacionado).
- ❌ Deletar arquivo grande sem grep imports + autorização (vide "Perguntar ANTES").
- ❌ Premature optimization (otimizar algo que não está medido como hot).
- ❌ Cosmetic optimization (renomear var sem motivo concreto).

**Patterns (fazer):**

- ✅ Ao tocar arquivo: **2 min scan** procurando dead code adjacente → ANOTE no fim da response (não conserte na mesma).
- ✅ Quando feature está sendo deprecada: marker `// @DORMANT YYYY-MM-DD` no header — próxima sessão decide deletar.
- ✅ Ao adicionar feature: incluir delete de feature obsoleta no MESMO commit (delete-as-you-go).
- ✅ Periodic audit via `/admin/overfeaturing-audit` + `/admin/feature-inventory`.
- ✅ Sempre que detectar 3+ implementações paralelas (P3 trigger), refactor pra delegate.
- ✅ Antes de fechar response: 1 frase "Otimizações detectadas (não aplicadas): X, Y" — registro pra próxima sessão.

**Pegada (sinais que algo pode otimizar):**

| Sintoma | Otimização candidata |
|---|---|
| Função > 100 linhas | Split em sub-functions |
| Query repetida em 3+ endpoints | Helper em lib/ |
| Try/catch envolvendo 30+ linhas | Catch narrow ao código que falha |
| Mesmo regex em 2+ arquivos | Const em lib/utils ou lib/regex.js |
| Env opt-in que nunca foi setada | Hardcode + delete env |
| Comment "// TODO" > 30d | Resolve agora ou delete |
| Test file pra função deletada | Delete teste órfão |
| Dependência npm com 1 import só | Re-implementar inline OR documenta justificativa |

**Cadência:**

- **Toda sessão**: scan lateral durante task normal, anotar findings no fim.
- **Semanal**: `/admin/feature-inventory` + `/admin/overfeaturing-audit` review.
- **Mensal**: sessão dedicada de cleanup quando findings acumulados ≥ 5.

**Documentação live:**

- `FEATURE_INVENTORY.md` — catálogo de features ativas (grep antes de adicionar similar).
- `COMMON_PITFALLS.md` — top cases de bugs reais (consulta antes de mexer em área similar).
- `/admin/feature-inventory` — snapshot live programático.

**Status atual (2026-05-11):**

- ✅ ~4350 linhas dead code removidas em sessão única
- ✅ Tier classifier unificado
- ✅ Hour-gate redundante revertido
- ✅ `FEATURE_INVENTORY.md` + `COMMON_PITFALLS.md` criados
- ✅ Endpoint `/admin/feature-inventory` exposto
- ⏳ Continuous scan em cada session

---

## P5 — Cross-sport bug verification

**Regra:** Toda vez que achar bug/falha em um sport, **verificar imediatamente se os outros sports têm o mesmo bug** antes de fechar o fix. Bug raramente é isolado — código compartilhado (libs, helpers, pipelines genéricas) propaga o mesmo defeito por múltiplos sports silenciosamente.

**Por quê:** Sistema usa MUITO código compartilhado per-sport (lib/market-tip-processor, lib/sport-mt-calib, lib/league-tier, propagators MT, settle paths, hierarchy de envs `<SPORT>_<PARAM>`). Bug numa lib afeta TODOS os sports que chamam. Casos reais:

- **2026-05-07 LoL UNDER 2.5 leak** (momentum hardcoded 0.03 em bot.js underfitting regime atual). User: "verifique CS e Dota também" → audit revelou **CS2/Dota2/Val compartilhavam pricingLib lol-markets** + tinham MESMO bug arquitetural (momentum hardcoded 0.04 + mapProbFromSeries momentum=0). Bonus: CS2 live momentum=0.03 vs scanMarkets 0.04 = inconsistência interna. Fix `95cc4a0` cobre TODOS via `<SPORT>_MOMENTUM_<TIER>` env hierarchy. Sem cross-check, fix seria só LoL e bug permaneceria latente nos outros 3.
- **2026-05-07 P2 violators re-audit**. User: "verifique se shadow está puro" → re-audit do mesmo princípio P2 (já com 5 fixes em wave 1) encontrou **3 violators adicionais** (ev-calibration, league-trust, mt-auto-promote) que tinham padrão similar mas não foram pegos no audit inicial. Wave 2 essencial.
- **2026-05-09 propagator sport mismatch** (cs2→cs causou MT cs/cs2 pending forever). Propagator é GENÉRICO cross-sport → mesma classe de bug podia afetar lol/dota/valorant. Audit confirmou só cs2 (sport key alias único), mas o instinto de checar foi correto.
- **2026-05-13 basket ML `NBA`/`nba` lowercase bug**. Fallback hardcoded `'NBA'` em bot.js:22438. Poluía breakdown `/admin/*-by-league` shadow-readiness. Single sport (basket) mas vale pattern: TODO fallback literal `'<LEAGUE>'` em todos sports deveria ser lowercase. Cross-check rápido: nenhum outro sport tinha esse pattern, mas a verificação custou 30s.

**Como aplicar — após identificar bug em sport X, ANTES de fechar fix:**

1. **Grep cross-sport**: o código onde está o bug é compartilhado?
   ```bash
   grep -rE "<função_bugada>|<padrão_problema>" bot.js server.js lib/
   ```
   Se sim → 99% dos sports que chamam essa função têm o mesmo bug.

2. **Variantes per-sport**: tem `lib/<sport>-X.js` paralelos? (`lib/basket-trained.js`, `lib/tennis-trained.js`, `lib/lol-markets.js`)
   - Mesma classe de bug pode estar replicada em cada arquivo paralelo
   - Pattern: bug arquitetural num sport → grep nome similar nos outros

3. **Envs hierárquicos**: bug é em `<SPORT>_<PARAM>` default? Cheque todos os SPORTS:
   - LOL_X, CS_X, DOTA2_X, VALORANT_X, TENNIS_X, FOOTBALL_X, BASKET_X, MMA_X, etc.
   - Hardcoded fallback (`process.env.X || '<DEFAULT>'`) que era certo pra um sport mas errado pra outro?

4. **Crons genéricos**: cron itera `for (sport of SPORTS)`? Bug afeta TODOS (e talvez nenhum sport-specific guard exista).

5. **Documente decisão**: no commit message OU no fim da response — "Cross-check: verifiquei lol/cs/dota/val (idem affected | only X | not applicable porque Y)". Sem isso, próxima sessão re-audit do zero.

**Anti-patterns (NÃO fazer):**

- ❌ Fechar fix do sport X sem grep mínimo nos arquivos compartilhados (`lib/market-tip-processor`, `lib/sport-mt-calib`, propagators)
- ❌ Assumir "bug é único deste sport" sem evidência (default suspeito é o oposto)
- ❌ Fix per-sport quando código é compartilhado — duplica fix e gera inconsistência
- ❌ "Não tenho tempo de checar os outros" — custo de cross-check é < 1min vs custo de bug latente em prod

**Patterns (fazer):**

- ✅ Após fix, **2-3 min cross-sport grep** mesmo se bug parece isolado
- ✅ Quando bug é em código compartilhado (lib/), fix DEVE ser cross-sport por construção (não per-sport)
- ✅ Anotar em commit message: "Affected: lol/cs/dota/val (compartilham lib X)" ou "Only basket (variant em lib/basket-trained não replica padrão)"
- ✅ Quando user diz "verifique X também" — esse instinto sempre pega bugs. Adotar como rotina pessoal (não esperar user pedir)
- ✅ Se cross-check revela paralelismo (3+ implementações similares), aplica P3 → refactor pra delegate

**Status atual:**

- ✅ Padrão estabelecido em 2026-05-07 (CS/Dota cross-check momentum) + 2026-05-07 P2 re-audit
- ✅ CLAUDE.md P5 documenta (2026-05-13)
- ⏳ Aplicar em toda sessão de fix daqui pra frente — cross-sport check antes do commit

---

## Como adicionar premissas novas

Quando o user lembrar de outro princípio fundamental:
1. Adicione como `## P<n> — <título>` neste arquivo
2. Estruture com Regra / Por quê / Como aplicar / Anti-patterns / Patterns / Status
3. Atualize a memory `feedback_*.md` correspondente
4. Cross-reference em `memory/MEMORY.md` na seção "Princípios arquiteturais"

---

## Convenções para violações

Se em algum momento for necessário violar uma premissa (caso edge raro), o commit message deve:
1. Citar explicitamente qual premissa está violando (`P1`/`P2`)
2. Justificar por quê é exceção
3. Listar plano de retorno à conformidade (se aplicável)

Sem essa transparência, qualquer violação é code smell que precisa ser refactorada.

---
