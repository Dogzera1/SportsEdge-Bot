# Operação — configs recomendadas e workflows admin

Referência movida do `CLAUDE.md` (2026-12-16). Endpoints admin exigem `?key=<ADMIN_KEY>` ou header `x-admin-key`.

## Configurações operacionais recomendadas (Railway env)

Defaults que devem estar setados em prod além dos opt-ins padrão:

### Overfitting protection (auto-tunes)

```
FROZEN_HOLDOUT_DAYS=60
```

**Por quê:** auto-tunes (kelly_auto_tune, mt_auto_promote, gates_autotune, ev_calibration, learned_corrections, readiness_learner, leak/bucket guards) treinam em janela rolling 30-90d. Sem holdout, decisão "promote MT" / "tune kelly_mult" é tomada usando dados que serão re-avaliados pelos mesmos sistemas — overfitting estrutural. Defaults atuais com `FROZEN_HOLDOUT_DAYS=0` (OFF) deixam todos vulneráveis.

**Tradeoff:** auto-tunes ficam menos reativos (60d pra incorporar regime change novo). Aceitável vs churn em ruído. Override per-sistema disponível (`FROZEN_HOLDOUT_KELLY_DAYS=120` etc).

**Validação:** `GET /admin/holdout-status` (admin auth) retorna `{ default_days, per_system: {kelly: {days, cutoff_iso}, mt_auto_promote: {...}, ...} }`. Confirmar que `default_days >= 60` em prod.

**Single source of truth P2:** `GET /admin/p2-status` (admin auth) retorna config dos 11 envs P2 + frozen_holdout + lista de issues compliance. Use pra validação rápida antes de deploys ou quando suspeitar de regressão.

### Shadow vs real drift detection

```
SHADOW_VS_REAL_DRIFT_AUTO=true   # default já é true
```

P2-compliant: só DM admin, sem auto-action. Cron 24h às 8h local. Detecta modelo base degradando enquanto gates mascaram em real.

### Gate attribution counterfactual

```
GATE_ATTRIBUTION_AUTO=true       # default já é true
```

Cron seg 15h UTC. DM admin com top 5 gates por |saved_loss − lost_profit|. Identifica gates cortando edge.

### Readiness learner (opt-in OFF)

```
# READINESS_LEARNER_AUTO=true    # NÃO ativar sem 1-2 ciclos dry_run validados
```

Após Wave 3 fix (commit cb016b7) está P2-compliant — snapshot+verify+holdout usam `is_shadow=0`. Recomendação antes de ON: rodar `POST /admin/readiness-learner-run?dry_run=1&days=30` 1-2x e revisar `r.applied` + `r.verified`.

---

## Workflows operacionais comuns

### Disable manual de market problemático

Quando readiness-learner não pode agir (sample <minN=20) mas leak está confirmado em real:

```
POST /admin/mt-disable?sport=<sport>&market=<MARKET>&side=<over|under|team1|team2>&reason=<texto>&key=<KEY>
```

- `side` opcional: omita pra disable do market inteiro pra esse sport
- Persiste em `market_tips_runtime_state` source='manual'
- Bot.js refresh in-memory no próximo cron leak guard (1h) ou restart

**Restore manual:**
```
DELETE FROM market_tips_runtime_state WHERE sport=? AND market=? AND source='manual';
```
(via SQL direto até criar /admin/mt-restore endpoint)

### Audit per sport+market

Visibilidade interna pra investigar leak/edge:

```
GET /admin/mt-shadow-by-league?sport=<sport>&days=30&minN=5&key=<KEY>
GET /shadow-readiness?source=real&groupBy=sport_market&sport=<sport>&days=30&key=<KEY>
GET /admin/mt-shadow-by-ev?sport=<sport>&days=30&key=<KEY>
```

Inclui disclaimer "research-only" no payload (P2-compliant).

### Cap manual de stake per (sport, market, conf)

Hierarquia de override da **fração base** de Kelly (mais específico ganha). O valor SUBSTITUI a fração
base (defaults ML: ALTA 0.15 / MÉDIA 0.10 / BAIXA 0.0625) — não é multiplicador nem teto: pra cortar
stake, use valor MENOR que o default. Aceito 0 < v ≤ 0.50; o produto final é cortado em 0.15
(`KELLY_PRODUCT_CAP_FRAC`, só pode apertar).
1. `KELLY_<SPORT>_<MARKET>_<CONF>` — ex: `KELLY_TENNIS_HANDICAP_GAMES_MEDIA=0.05` (também aceita `HANDICAPGAMES`)
2. `KELLY_<SPORT>_<CONF>` — ex: `KELLY_CS_BAIXA=0.04`
3. `KELLY_<CONF>` — ex: `KELLY_BAIXA=0.05`
4. Auto-tune (`kelly_mult` em gates_runtime_state) × default, senão default × mult do sport

Market tips usam sempre conf `BAIXA` no Kelly (a conf gravada é por EV, só display): override de MT = `_BAIXA`.
Use pra leaks com sample <20 (abaixo do learner threshold).

### Promover sport/market manualmente

```
POST /admin/mt-block-league?sport=<sport>&market=<MARKET>&league=<league>&reason=<...>&key=<KEY>
POST /admin/mt-unblock-league?sport=<sport>&market=<MARKET>&league=<league>&key=<KEY>
```

### Validar compliance P2 antes de deploy

```
GET /admin/p2-status?key=<KEY>
```

`compliance_summary` deve ser `✅`. `version.commit_short` confirma deploy mais recente.


---

## Scraping / integração com casas (repo agregador-odds separado)

- **Rate limit respeitado.** Cada casa tem `rate_limit_sec` em config. Se não souber o limite real, perguntar.
- **Selectors em config** (`LIGAS_<CASA>` dict em `scraper/src/casas/<casa>.py`), nunca hardcoded no meio da lógica de coleta.
- **Toda HTTP/Playwright request tem timeout explícito** (default 60s). Sem timeout = não merge.
- **Captcha/login/2FA: não tente "dar um jeito" criativo.** Perguntar — pode requerer proxy residencial OR mudança de approach.
- **Anti-bot bypass**: usar `tf-playwright-stealth` (importado como `from playwright_stealth import stealth_async`) + `Sec-Fetch-*` headers + webdriver flag removal. Documentado em `betano.py` / `betfair.py`.
- **Proxy**: `SCRAPER_PROXY_URL` env (Webshare residential BR). Validar quota Webshare antes de deploy (`X-Webshare-Reason: bandwidthlimit` = 402).


## Health (Railway — legado)

```bash
BASE="https://sportsedge-bot-production.up.railway.app"
curl -s "$BASE/health"
curl -s -H "x-admin-key: $KEY" "$BASE/admin/p2-status"
curl -s -H "x-admin-key: $KEY" "$BASE/admin/risk-metrics?days=30"
```
