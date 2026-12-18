# Auge Auto-Bet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every real tip (svs, model ML, market tips, live-fair CS/LoL) is bet automatically on the user's auge.bet account, within R$ caps, with every attempt audited and the tip's accounting matching what was really bet.

**Architecture:** `fireAutoBetHook` (renamed module `lib/auto-bet.js`) runs the gates and queues a row in a new `auto_bets` table. A separate process `scripts/auge-bettor.js`, spawned by `start.js`, drives a persistent Playwright Chromium profile: it takes one queued row at a time, finds the event/selection on auge, applies the odd floor, places the bet and resolves the row. Resolution updates the tip (placed → effective odd/stake; otherwise back to shadow) and DMs the admin.

**Tech Stack:** Node 22, better-sqlite3, `playwright` (new dependency, approved), existing `tests/run.js` harness.

**Spec:** `docs/superpowers/specs/2026-12-17-auge-auto-bet-design.md`

## Global Constraints

- 1u = R$5 (`AUTO_BET_UNIT_BRL=5`); per bet ≤ R$10 (`AUTO_BET_MAX_STAKE_BRL=10`); per day ≤ R$50 (`AUTO_BET_DAILY_CAP_BRL=50`, BRT day); per match ≤ R$10 summed over all sources (`AUTO_BET_MATCH_CAP_BRL=10`).
- Caps only cut stake, never raise it. Sacred limits (`MAX_KELLY_FRAC`, `DAILY_TIP_LIMIT`, `MT_MIN_ODD`, `MT_EV_CAP_PCT`, `KELLY_TIER_MULT_*`, `MT_PERMANENT_DISABLE_LIST`) untouched.
- Odd floor: `floor = tips.odds × (1 − X/100)`, X from `<SPORT>_AUGE_AUTO_BET_MAX_SLIPPAGE_PCT` > `AUGE_AUTO_BET_MAX_SLIPPAGE_PCT` > 5. Live-fair tips (`match_id` contains `::livefair::`): X = 0 always.
- Kill switch `AUTO_BET_ENABLED` (default off), dry run `AUTO_BET_DRY` (default true), book `AUTO_BET_BOOK=auge`. The old `PINNACLE_AUTO_BET_*`/`PINNACLE_MAX_STAKE_BRL`/`PINNACLE_DAILY_CAP_BRL`/`PINNACLE_HOURLY_CAP_COUNT`/`PINNACLE_MIN_EV_PCT`/`PINNACLE_BET_UNIT_VALUE` envs are deleted (none is set in `.env`).
- One bet per tip ever (`auto_bets.tip_id UNIQUE`); an `unknown` outcome is never retried automatically.
- Error anywhere in the bet path = no bet + `log('WARN'|'ERROR', 'AUTO-BET', …)` + admin DM. No silent `catch (_) {}` in this path.
- Schema only via `migrations/index.js`. Browser profile lives outside the repo: `%USERPROFILE%\.sportsedge\auge-profile`. No password anywhere.
- Code/commits in English; new files ≤1000 lines; `module.exports` at the end; CRLF-aware edits. Commits end with the Co-Authored-By line; run with `export PATH="$HOME/tools/node22:$PATH"`.

## Review Focus

1. Bettor crashes or is killed while a row is `placing` → on restart that row becomes `unknown` (never re-placed), admin DM'd.
2. Two tips of the same match queued in the same minute → the second is cut/rejected by the match cap counting `queued`+`placing`+`placed`, not only `placed`.
3. Day boundary: the daily cap uses the BRT calendar day, not UTC (a bet at 22:30 BRT counts for that BRT day).
4. Odd changes in the bet slip after selection → floor re-checked against the new odd before confirming.
5. Logged out / captcha / "limite" text on the page → bettor halts (row `failed`, halt row inserted, hook stops queueing), not a retry loop.

Each line has its test in the owning task (Tasks 2, 2, 2, 6, 6).

---

### Task 1: Migration — `auto_bets` and `auto_bet_halts`

**Files:**
- Modify: `migrations/index.js` (append after `145_tip_vetoes`)
- Test: `tests/test-auto-bet-schema.js`

**Interfaces:**
- Produces: tables
  - `auto_bets(id INTEGER PK AUTOINCREMENT, tip_id INTEGER NOT NULL UNIQUE, book TEXT NOT NULL, match_key TEXT NOT NULL, sport TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('svs','model','mt','livefair')), status TEXT NOT NULL CHECK(status IN ('queued','placing','placed','rejected','failed','unknown')), reason TEXT, requested_odd REAL NOT NULL, min_odd REAL NOT NULL, placed_odd REAL, stake_units REAL NOT NULL, stake_brl REAL NOT NULL, ticket_id TEXT, is_live INTEGER NOT NULL DEFAULT 0, request_json TEXT NOT NULL, detail_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`, indexes on `(status, created_at)` and `(match_key)`.
  - `auto_bet_halts(id INTEGER PK AUTOINCREMENT, reason TEXT NOT NULL, created_at TEXT NOT NULL, cleared_at TEXT)`.

- [ ] **Step 1: Failing test** `auto_bets schema`: open `:memory:`, run `applyMigrations`, assert both tables exist; inserting two rows with the same `tip_id` throws `UNIQUE`; inserting `status='bogus'` throws `CHECK`.
- [ ] **Step 2: Run** `node tests/run.js test-auto-bet-schema` → FAIL (no table).
- [ ] **Step 3: Add migration** `146_auto_bets` with the DDL above; comment says why (auge auto-bet audit trail, spec path).
- [ ] **Step 4: Run** the test and `node tests/run.js test-migrations-order` → PASS.
- [ ] **Step 5: Commit** `feat(auto-bet): auto_bets and auto_bet_halts tables (mig 146)`.

### Task 2: `lib/auto-bet.js` — gates and queue (replaces `lib/pinnacle-auto-bet.js`)

**Files:**
- Create: `lib/auto-bet.js` (git mv from `lib/pinnacle-auto-bet.js`, then rewrite)
- Modify: `bot.js:35` require path; `server.js` 13170-13280 (delete `/admin/pinnacle-auto-bet-status` and `/admin/pinnacle-bet-confirm`; replaced in Task 4)
- Test: `tests/test-auto-bet.js`

**Interfaces:**
- Produces:
  - `minOddFor({ odds: number, matchId: string, sport: string }, env) -> number` (floor per Global Constraints, rounded to 2 decimals at output only).
  - `matchKeyOf(matchId: string) -> string` — `stripSignalSuffix` then drop `_MAP<N>` (`'cs_ps_9_MAP2::livefair::3' → 'cs_ps_9'`).
  - `sourceOf(tipRow) -> 'svs'|'model'|'mt'|'livefair'` (`::softvssharp::` → svs, `::livefair::` → livefair, `market_type` not ML/MAPn_WINNER or `tip_context_json` from MT promote → mt, else model).
  - `enqueueAutoBet(db, tipRow, opts, env = process.env, nowMs = Date.now()) -> { queued: boolean, reason?: string, id?: number }` — opts `{ marketId, side, line }`. Gates in order: `AUTO_BET_ENABLED`; active halt (`cleared_at IS NULL`) → `halted`; `is_shadow=1` → `shadow`; `archived=1`; `is_live=1` and source ≠ livefair → `live_not_supported`; existing row for tip → `duplicate`; units from `tips.stake` (`"1.5u"`) × `AUTO_BET_UNIT_BRL`, cut to `AUTO_BET_MAX_STAKE_BRL` (stake_units recomputed from the cut BRL); daily used (`stake_brl` of rows `queued|placing|placed` created in the current BRT day) + stake > cap → `daily_cap`; match used (same `match_key`, same statuses) + stake > match cap → cut to the remainder, `match_cap` if remainder < R$1. Inserts `queued` with `request_json` = `{ marketId, side, line, team1, team2, league, tipParticipant, matchStartAt, marketType }`.
  - `fireAutoBetHook(db, opts)` — same call signature as today (`{ tipId, marketId, side, line, … }`); reads the tip row, calls `enqueueAutoBet`, logs the reason at INFO; never throws.
- Consumes: `stripSignalSuffix` from `lib/match-id-resolver.js`.

- [ ] **Step 1: Failing tests** (in-memory DB with `applyMigrations` + a minimal `tips` row helper):
  - `minOddFor: 5% below tip odd by default` → `minOddFor({odds:2.00,matchId:'x',sport:'cs'},{})` = 1.90.
  - `minOddFor: sport env overrides global` → `{CS_AUGE_AUTO_BET_MAX_SLIPPAGE_PCT:'2', AUGE_AUTO_BET_MAX_SLIPPAGE_PCT:'8'}` → 1.96.
  - `minOddFor: live-fair ignores slippage` → matchId `cs_ps_9_MAP2::livefair::3`, odds 1.85, env 8% → 1.85.
  - `matchKeyOf strips signal and map` → as above.
  - `enqueue: disabled → no row` (`AUTO_BET_ENABLED` unset → `{queued:false, reason:'disabled'}`).
  - `enqueue: shadow tip not queued`; `enqueue: live model tip not queued`; `enqueue: live-fair live tip queued`.
  - `enqueue: 3u tip cut to R$10 / 2u` → row `stake_brl=10`, `stake_units=2`.
  - `enqueue: second call for same tip → duplicate`.
  - `enqueue: daily cap counts queued+placing+placed in the BRT day` → rows totalling R$45 created at 2026-12-17T01:00Z (= 22:00 BRT of the 16th) do NOT count for nowMs 2026-12-17T15:00Z; rows totalling R$45 created at 2026-12-17T12:00Z do, and a R$10 tip → `daily_cap`.
  - `enqueue: match cap cuts to remainder` → existing `queued` R$5 on `cs_ps_9`, new 2u tip on `cs_ps_9_MAP1::livefair::1` → queued with `stake_brl=5`; with R$10 existing → `match_cap`.
  - `enqueue: active halt blocks` → `halted`.
- [ ] **Step 2: Run** `node tests/run.js test-auto-bet` → FAIL.
- [ ] **Step 3: Implement** the functions above; delete `tryAutoBet`, `markBetExecuted`, `_httpPostJson`, hourly/EV gates and the old env names (the EV gate already happened at emission; slippage floor replaces it). Update `bot.js:35` to `require('./lib/auto-bet')`; delete the two old admin endpoints in `server.js`.
- [ ] **Step 4: Run** `node tests/run.js` → all PASS; `node -c bot.js && node -c server.js`.
- [ ] **Step 5: Commit** `feat(auto-bet): queue real tips for the auge bettor with stake, daily and match caps`.

### Task 3: Resolution and accounting

**Files:**
- Modify: `lib/auto-bet.js`
- Test: `tests/test-auto-bet.js`

**Interfaces:**
- Produces:
  - `claimNextAutoBet(db, nowMs) -> row | null` — one transaction: oldest `queued` → `placing`, `updated_at` = now.
  - `resolveAutoBet(db, id, { status: 'placed'|'rejected'|'failed'|'unknown', reason?, placedOdd?, ticketId?, detail? }, nowMs) -> row` — updates the row; then the tip:
    - `placed`: `tips.odds = placedOdd`, `tips.open_odds` keeps the original (set it only if NULL), `tips.stake = '<stake_units>u'` (units actually bet), `stake_reais = NULL` so the settle recomputes it with the unit value.
    - `rejected`/`failed`: `tips.is_shadow = 1`, `tip_context_json.auto_bet = { status, reason }` merged into the existing JSON.
    - `unknown`: tip untouched (still real) until an admin resolves it.
  - `recoverStalePlacing(db, nowMs) -> number` — rows `placing` at bettor boot → `unknown` with reason `bettor_restarted`.
  - `isHalted(db) -> boolean`, `haltAutoBet(db, reason, nowMs)`, `clearHalts(db, nowMs)`.
- Consumes: Task 1 tables, Task 2 rows.

- [ ] **Step 1: Failing tests:**
  - `claim takes the oldest queued and marks it placing`; `claim returns null when none`.
  - `resolve placed updates tip odd and units, keeps open_odds` → tip odds 2.00 stake '3u', placed at 1.95 with 2u → tip odds 1.95, stake '2u', open_odds 2.00, stake_reais NULL.
  - `resolve rejected returns tip to shadow with reason in context` → is_shadow 1, context has `auto_bet.reason='odd_below_floor'` and keeps prior keys.
  - `resolve unknown leaves tip real`.
  - `recoverStalePlacing turns placing into unknown` → count 1, reason `bettor_restarted`.
  - `halt then clear`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `node tests/run.js` → PASS.
- [ ] **Step 5: Commit** `feat(auto-bet): resolve attempts into the tip's accounting`.

### Task 4: Wiring — svs and live-fair go through the hook; admin endpoints

**Files:**
- Modify: `bot.js` svs dispatch (~30464, after `rec.tipId`, only when not `_svsShadow`): `fireAutoBetHook(db, { tipId: rec.tipId, marketId: 'ML', side })`.
- Modify: `lib/lol-live-fair.js` `buildAlertRecord`: new param `isReal = false` → `isShadow: isReal ? 0 : 1`.
- Modify: `server.js` `_recordLiveFairTip`: `isReal` = `/^(1|true|yes)$/i` on `LIVE_FAIR_REAL_<SPORT>`; when the tip is recorded and real, call `fireAutoBetHook(db, { tipId, marketId: record.market_type, side: move.side === 1 ? 't1' : 't2' })`. The DM header uses the real/shadow text accordingly (shadow DM only when shadow).
- Modify: `server.js` admin routes (next to the deleted pinnacle ones):
  - `GET /admin/auto-bets?days=7` → `{ halted, rows: [...], summary: { byStatus, byReason, slippagePct: mean((placed_odd − requested_odd)/requested_odd) } }` (OLAP).
  - `POST /admin/auto-bets/resolve?id=&status=placed|rejected&odd=&ticket=` → for `unknown` rows only, calls `resolveAutoBet`.
  - `POST /admin/auto-bets/clear-halt` → `clearHalts`.
- Test: `tests/test-lol-live-fair.js`, `tests/test-auto-bet.js`

- [ ] **Step 1: Failing tests:** `buildAlertRecord: isReal → isShadow 0`; default stays 1. `admin resolve rejects non-unknown rows` (test the pure helper the route calls: `resolveUnknownAutoBet(db, id, args) -> { ok, error? }`, exported from `lib/auto-bet.js`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `node tests/run.js` → PASS; `node -c` both files.
- [ ] **Step 5: Commit** `feat(auto-bet): svs and live-fair real tips reach the auto-bet queue; admin routes`.

### Task 5: Auge market mapping (with site recon)

**Files:**
- Create: `lib/auge-market-map.js`
- Test: `tests/test-auge-market-map.js`

**Interfaces:**
- Produces: `toAugeSelection(request) -> { market: string, selection: 'home'|'away'|'over'|'under'|'draw', line: number|null, period: number|null } | null` where `request` is `auto_bets.request_json` + `{ sport, marketType }`. `null` → `unsupported_market`.

- [ ] **Step 1: Recon** auge.bet (logged-out is enough) with the Chrome tools: for one CS, one LoL, one football, one tennis, one basket event, record the market titles and selection labels for match winner, map N winner, totals (maps/rounds/goals/games), handicap, total kills. Write the findings as a comment block at the top of `lib/auge-market-map.js` (title strings per sport) — this is the mapping's source of truth.
- [ ] **Step 2: Failing tests** from the recon, one per market we emit: `ML t1 → match winner home`, `MAP2_WINNER t2 → map 2 winner away`, `MT total under 2.5 → totals under 2.5`, `MT handicap home -1.5`, `football 1X2 draw`, `dota totalKills → null when auge has no kills market` (adjust to recon), `unknown market → null`.
- [ ] **Step 3: Run** → FAIL. **Step 4: Implement** as a table keyed by our `marketType`/`marketId`. **Step 5: Run** → PASS. **Step 6: Commit** `feat(auto-bet): map our markets to auge selections`.

### Task 6: The bettor process

**Files:**
- Create: `lib/auge-site.js` (Playwright page actions only), `scripts/auge-bettor.js` (loop), `lib/auge-bettor-loop.js` (one-iteration logic, testable with a fake site)
- Modify: `package.json` (`playwright` dependency; scripts `"auge-login": "node scripts/auge-bettor.js --login"`), `start.js` (`spawnChild('auge-bettor', 'scripts/auge-bettor.js')` only when `AUTO_BET_ENABLED` is truthy and `AUTO_BET_BOOK=auge`)
- Test: `tests/test-auge-bettor-loop.js`

**Interfaces:**
- `lib/auge-site.js` produces an object from `openAugeSite({ profileDir, headless }) -> site` with:
  `site.checkAccount() -> { ok: true } | { ok: false, reason: 'logged_out'|'captcha'|'limited' }`,
  `site.findEvent({ sport, team1, team2, league, startAt }) -> { url, home, away } | null` (names matched with the settle matcher `nameMatches`, `substring_weak` rejected, home/away orientation returned),
  `site.readSelection(event, augeSel) -> { odd: number } | null`,
  `site.placeBet(event, augeSel, { stakeBrl, minOdd }) -> { status: 'placed', odd, ticketId } | { status: 'odd_below_floor', odd } | { status: 'unknown', reason }`,
  `site.close()`.
  `placeBet` re-reads the slip odd after adding the selection and returns `odd_below_floor` before clicking confirm if it moved under `minOdd`; any timeout after clicking confirm returns `unknown`.
- `lib/auge-bettor-loop.js` produces `runOnce({ db, site, env, nowMs, notify }) -> { id, status, reason } | null`:
  claim → stale checks (pre-match with `matchStartAt` ≤ now → `rejected: started`; live-fair older than 60s → `rejected: stale`) → `checkAccount` (not ok → `haltAutoBet`, `failed: <reason>`) → `toAugeSelection` (null → `rejected: unsupported_market`) → `findEvent` (null → `rejected: event_not_found`) → orient side to auge home/away → `AUTO_BET_DRY` true: `readSelection` → `rejected: dry_run` with `detail.seenOdd` → else `placeBet` → resolve. Every outcome calls `notify(text)` once. A thrown error → `failed: error:<message>` + notify.
- `scripts/auge-bettor.js`: boot → `recoverStalePlacing` (notify each) → loop `runOnce` every 5s when idle, with a human-like 2–6s pause between page actions inside `auge-site`; `--login` opens the profile headed and waits for the user to close it. Heartbeat file `auge_bettor_heartbeat.json` like the other children. `notify` sends Telegram to every `ADMIN_USER_IDS` with `TELEGRAM_TOKEN_<SPORT>` (fallback esports token for lol/cs/dota/valorant per `resolveTipsToken` rules).
- Consumes: Tasks 2, 3, 5.

- [ ] **Step 1: Failing tests** (fake `site` object, in-memory DB):
  - `runOnce: nothing queued → null`.
  - `runOnce: started pre-match → rejected started, tip back to shadow`.
  - `runOnce: live-fair older than 60s → rejected stale`.
  - `runOnce: account limited → failed + halt inserted + notify` (Review Focus 5).
  - `runOnce: unmapped market → rejected unsupported_market`.
  - `runOnce: event not found → rejected event_not_found`.
  - `runOnce: dry run → rejected dry_run with seen odd, placeBet never called`.
  - `runOnce: placed → tip odds/stake updated, notify contains ticket`.
  - `runOnce: site returns odd_below_floor → rejected odd_below_floor` (Review Focus 4: the fake returns a slip odd under `minOdd`).
  - `runOnce: placeBet unknown → row unknown, tip still real, notify asks to check auge`.
  - `runOnce: site throws → failed error:…`.
  - `boot: placing row becomes unknown` (Review Focus 1, via `recoverStalePlacing`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** `auge-bettor-loop.js`, then `auge-site.js` against the real site using the recon from Task 5 (selectors live only in this file). **Step 4: Run** `node tests/run.js` → PASS.
- [ ] **Step 5: Install** `npm install playwright` and `npx playwright install chromium`; confirm `node scripts/auge-bettor.js --login` opens a headed window on auge.bet.
- [ ] **Step 6: Commit** `feat(auto-bet): auge bettor process (Playwright, persistent profile)`.

### Task 7: Dry-run rollout, then live

Not code; done with the user.

- [ ] **Step 1:** User runs `npm run auge-login` and logs in once.
- [ ] **Step 2:** `.env`: `AUTO_BET_ENABLED=true`, `AUTO_BET_DRY=true`, `AUTO_BET_BOOK=auge`, `AUTO_BET_UNIT_BRL=5`, `AUTO_BET_MAX_STAKE_BRL=10`, `AUTO_BET_DAILY_CAP_BRL=50`, `AUTO_BET_MATCH_CAP_BRL=10`, `AUGE_AUTO_BET_MAX_SLIPPAGE_PCT=5`; real flags for the 11 sports: `<SPORT>_SHADOW=false`, `<SPORT>_MARKET_TIPS_ENABLED=true` for every sport EXCEPT basket (user 2026-12-17: basket MT stays shadow — margin model too crude, EV inflated; revisit when the model-vs-Pinnacle gap bucket ≥10pp has n≥20 with CLV), `LIVE_FAIR_REAL_CS=true`, `LIVE_FAIR_REAL_LOL=true`. Restart (skill `restart-local-server`).
- [ ] **Step 3:** After 1–2 days, `GET /admin/auto-bets?days=2`: check `event_not_found`/`unsupported_market` rates and that the `dry_run` rows found the right event (spot-check 10 against auge by hand).
- [ ] **Step 4:** With the user's OK, `AUTO_BET_DRY=false`, restart, watch the first 3 bets in Telegram and on auge.
- [ ] **Step 5:** Save the rollout state to memory (`project_auge_auto_bet_2026_12_17.md` + MEMORY.md line).
