# Shadow Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `/dashboard` with a focused page for shadow tip results and CLV (tabs Tips / MT tips); keep the old page at `/dashboard-old`.

**Architecture:** Pure metrics in `public/shadow-metrics.js` (UMD: `module.exports` in Node for tests, `window.ShadowMetrics` in the browser), served by its own route. New `public/dashboard.html` (vanilla HTML/CSS/JS, no build) fetches existing endpoints and renders with those metrics.

**Tech Stack:** Node 18+ http server (`server.js`), vanilla JS, custom test runner `tests/run.js` (`module.exports = function (t) { t.test(name, fn); t.assert(cond, msg) }`).

**Spec:** `docs/superpowers/specs/2026-12-12-shadow-dashboard-design.md`

## Global Constraints

- No npm/CDN dependency; single-file page + one metrics script.
- No server changes besides routes `/dashboard-old` and `/shadow-metrics.js`.
- CLV only over `result ∈ {win,loss}`, not live; Tips tab also excludes sources whose `model_label` contains `live-fair` or `dota-map`. Always show CLV n.
- ROI flat 1u over W+L only (void/push excluded).
- Groups with n < 20 rendered dimmed with tooltip "amostra pequena".
- Reuse CSS variables of the old page (`--bg --surface --text --success --danger --warn --border`, mono for numbers).
- Run tests with Node 22: `PATH="$HOME/tools/node22:$PATH" node tests/run.js`.

## Review Focus

- Tip with `clv_odds` NULL or ≤1 → excluded from CLV, still counted in n/ROI.
- Pending tip with `clv_odds` = emission odd → never in CLV.
- `model_p_pick` NULL/0/1 → excluded from "EV declarado" average, not treated as 0.
- Endpoint for one sport fails (500/timeout) → other sports still render; failed sport noted in header.
- Window "tudo" with zero tips → empty states, no NaN/Infinity printed.

---

### Task 1: Metrics module

**Files:**
- Create: `public/shadow-metrics.js`
- Modify: `server.js` (route `/shadow-metrics.js`, copy of the `/val-lab.js` block at ~37070)
- Test: `tests/test-shadow-metrics.js`

**Interfaces:**
- Produces: `ShadowMetrics.summarize(rows, opts) -> { n, settled, wins, losses, voids, pending, matches, roiPct|null, evDeclPct|null, clvPct|null, clvN }`
  - `rows`: normalized `{ result, odds, closeOdds|null, clvPct|null, pModel|null, isLive, source, matchKey }`
  - `opts.clvExcludeSource(source) -> bool` (default none)
- Produces: `ShadowMetrics.groupBy(rows, keyFn) -> [{ key, ...summary }]` sorted by n desc
- Produces: `ShadowMetrics.oddsBucket(odds) -> '<1.6'|'1.6-2'|'2-2.5'|'2.5-4'|'>4'`
- Produces: `ShadowMetrics.normTip(tipRow) -> row` and `ShadowMetrics.normMt(mtRow) -> row`
  (`normTip`: closeOdds=`clv_odds`, clvPct computed `(odds/closeOdds-1)*100`, pModel=`model_p_pick`,
  source=`model_label`, matchKey=`match_id` without `::...` suffix; `normMt`: clvPct=`clv_pct`,
  pModel=`p_model`, odds=`odd`, source=`model_version`, matchKey=`sport|team1|team2`)

- [ ] **Step 1: Write failing tests** in `tests/test-shadow-metrics.js`:
  - `roi over W+L only`: rows win@2.0, loss@1.8, void@1.5 → `roiPct === 0`, `voids === 1`
  - `clv excludes pending and live`: settled pre win odds 2.0 close 1.9; pending odds 2.0 close 2.0; settled live loss odds 1.5 close 1.4 → `clvN === 1`, `clvPct ≈ 5.263`
  - `clv excludes source by opt`: same settled pre row with source `cs-live-fair` and `clvExcludeSource: s => /live-fair|dota-map/.test(s)` → `clvN === 0`, `clvPct === null`
  - `null close odds`: settled row closeOdds null → in `settled`, not in `clvN`
  - `ev declared skips bad p`: pModel null/0/1 rows ignored; one row p=0.6 odds 2.0 → `evDeclPct ≈ 20`
  - `empty input`: `summarize([])` → `n 0`, `roiPct null`, `clvPct null`
  - `matches counts distinct matchKey`
  - `oddsBucket boundaries`: 1.6→'1.6-2', 2.0→'2-2.5', 4.0→'>4'
- [ ] **Step 2:** Run `PATH="$HOME/tools/node22:$PATH" node tests/run.js` → new tests FAIL (module missing).
- [ ] **Step 3:** Implement `public/shadow-metrics.js` (UMD wrapper: `if (typeof module !== 'undefined') module.exports = M; else window.ShadowMetrics = M;`) and the `/shadow-metrics.js` route.
- [ ] **Step 4:** Run tests → PASS.
- [ ] **Step 5:** Commit `feat(dashboard): shadow metrics module`.

### Task 2: Keep the old page at /dashboard-old

**Files:**
- Rename: `public/dashboard.html` → `public/dashboard-old.html` (`git mv`; the user's uncommitted edits move with it)
- Modify: `server.js` (route `/dashboard-old` next to `/dashboard` at ~37037, same headers)

- [ ] **Step 1:** `git mv public/dashboard.html public/dashboard-old.html`; add route.
- [ ] **Step 2:** `node -c server.js`; restart server child (kill `server.js` PID, launcher relaunches); GET `/dashboard-old` → 200 and contains `Pipeline Health`.
- [ ] **Step 3:** Commit only the rename + route (stage `server.js` hunk only; the file has unrelated user edits — build the index blob from HEAD, as done in `60bcdf9`). Do NOT commit the user's pending content changes in `dashboard-old.html`: stage the rename of the HEAD blob.

### Task 3: New page — shell + Tips tab

**Files:**
- Create: `public/dashboard.html`

**Interfaces:**
- Consumes: `ShadowMetrics.*` (Task 1) via `<script src="/shadow-metrics.js">`
- Data: `GET /tips-history?sport=<s>&include_shadow=1&include_markets=1&limit=5000` for
  `football, cs, cs2, tennis, dota2, lol, valorant, basket, mma, darts, snooker, tabletennis` in
  parallel (`Promise.allSettled`); keep `is_shadow == 1`, `archived != 1`; show `cs2` as `cs`.

- [ ] **Step 1:** Header: title, tabs [Tips | MT tips], window [7d | 30d | tudo] (filter on `sent_at`), sport select, source select (Tips only), refresh button + last-update time, failed sports note. State in `localStorage` key `shadowDash.v1`.
- [ ] **Step 2:** KPI row: Tips, Settladas, W–L, ROI, EV declarado, CLV (n), Pendentes — from `summarize` with `clvExcludeSource`.
- [ ] **Step 3:** Breakdown table with group-by selector [esporte×fonte×mercado | faixa de odd | confiança | dia]; columns grupo · n · partidas · W–L · ROI · EV decl. · CLV (n); sortable headers; n<20 dimmed + tooltip.
- [ ] **Step 4:** Tips list: search box, [todas | settladas | pendentes], columns data · esporte · jogo · pick · mercado · odd · fechamento · CLV · resultado · fonte · ● ao vivo; "mostrar mais" in steps of 100; source label shortened (strip `football-` prefix, `+` → ` `).
- [ ] **Step 5:** Pending section ordered by `sent_at` asc. Footer link "painel antigo →" `/dashboard-old`. Auto-refresh 60s that re-renders without clearing (keep scroll and inputs).
- [ ] **Step 6:** Verify in browser at `http://localhost:3000/dashboard`, window "tudo": compare with SQL (`tips`, `is_shadow=1`, `archived=0`, `sent_at>='2026-12-08'`) — totals, W–L and the `football|ML|elo+poisson+override` group must match the SQL recomputed now. No console errors.
- [ ] **Step 7:** Commit `feat(dashboard): shadow results page (Tips tab)`.

### Task 4: MT tips tab

**Files:**
- Modify: `public/dashboard.html`

**Interfaces:**
- Data: `GET /market-tips-recent?days=<7|30|180>&limit=500&dedup=1&includeVoid=1&offset=<k>`; read the response shape in `server.js:12567` first. Page with `offset` until a page returns < 500 rows on initial load / window change; the 60s refresh reloads offset 0 and merges by `id`.
- Consumes: `ShadowMetrics.normMt`, `summarize` (no `clvExcludeSource`; live excluded by `isLive`), `groupBy`.

- [ ] **Step 1:** KPI row identical to Tips tab; source filter hidden.
- [ ] **Step 2:** Breakdown group-by [esporte×mercado×lado | faixa de odd | modelo | dia].
- [ ] **Step 3:** List columns data · esporte · jogo · mercado (label) · odd · fechamento (`close_odd`) · CLV · resultado · ● ao vivo.
- [ ] **Step 4:** Verify against SQL on `market_tips_shadow` (`archived=0`, `created_at>=` window): n and W–L per sport match (allowing for dedup — note the dedup difference if any). Commit `feat(dashboard): MT tips tab`.
