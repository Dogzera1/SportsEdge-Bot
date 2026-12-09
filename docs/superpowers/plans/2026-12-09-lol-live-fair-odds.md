# LoL Live Fair-Odds Alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** During live LoL matches, DM the admin the de-vigged Pinnacle fair odd and the minimum odd worth taking at a BR soft book (push on ≥5pp moves + on-demand button), record each alert as a settleable shadow tip, and let `/confirm` store the odd the user actually took.

**Architecture:** A pure core (`lib/lol-live-fair.js`) prices legs and detects moves. `server.js` hooks it after the existing Pinnacle LoL live refresh, sends the DM itself, records shadow tips via its own loopback `/record-tip`, and exposes `GET /lol-live-fair`. `bot.js` reads that endpoint for the "⚖️ Fair Odds" button and extends `/confirm`.

**Tech Stack:** Node 22 (portable `~/tools/node22`), better-sqlite3, native http/https, test runner `node tests/run.js` (files `tests/test-*.js`, `module.exports = function (t) { t.test(name, fn) }`).

**Spec:** `docs/superpowers/specs/2026-12-09-lol-live-fair-odds-design.md`

## Global Constraints

- No new cron, no new npm dependency (CLAUDE.md P3). Migration only via `migrations/index.js`.
- Never touch real tips, stake, bankroll, Kelly: every recorded alert has `isShadow: 1` (P2).
- Min EV margin: `SOFT_VS_SHARP_MIN_EV_LOL` → `SOFT_VS_SHARP_MIN_EV` → `3` (%). Odd range accepted: `[1.20, 5.00]`.
- Move threshold: 5pp (hardcoded constant). Pinnacle data older than `2 × PINNACLE_LOL_LIVE_REFRESH_MIN` minutes → no quote, no alert.
- Switch: `LOL_LIVE_FAIR_ENABLED=true` (default off). DM via `TELEGRAM_TOKEN_ESPORTS` to every id in `ADMIN_USER_IDS`.
- `model_label='lol-live-fair'`. matchIds: series `ps_<psId>::livefair::<seq>`, map `ps_<psId>_MAP<N>::livefair::<seq>`; market_type `ML` / `MAP<N>_WINNER`.
- Use the `log(level, tag, msg)` helper (tag `LOL-LIVE-FAIR`); no `console.log`. Lines ≤ 120 chars, `const` > `let`, no `var`.
- Run tests with Node 22 on PATH: `export PATH="$HOME/tools/node22:$PATH"`. Commit hook runs the full suite.

## Review Focus

1. **Stale Pinnacle line** (refresh failing, `_fetchedAt` old): no quote, no alert — test in Task 1 (`quoteLegs` rejects) and Task 4 (stale entry skipped).
2. **Oscillating line** (T1 +5pp, −5pp, +5pp…): alert count per match capped at 6 (`MAX_ALERTS_PER_MATCH`) so the user isn't spammed — test in Task 1.
3. **First sighting / restart:** the first observation only sets the baseline, never alerts — test in Task 1.
4. **Between maps / no open map market:** map quote absent, series still quoted; no crash — test in Task 4 (`pickCurrentMapPeriod` returns null).
5. **Match without PandaScore id:** DM still sent, nothing recorded — test in Task 4 (`buildAlertRecord` returns null).

---

### Task 1: Pure pricing + move detection core

**Files:**
- Create: `lib/lol-live-fair.js`
- Test: `tests/test-lol-live-fair.js`

**Interfaces:**
- Produces:
  - `quoteLegs(odds1: number, odds2: number, env?: object) -> { fairP1, fairP2, fairOdd1, fairOdd2, minOdd1, minOdd2 } | null` — de-vig with `devigEnsemble([odds1, odds2])` from `lib/devig`; `minOdd = (1 + minEv/100) / fairP`; returns `null` if any input odd invalid (≤1 / non-finite). A side whose `minOdd` falls outside `[1.20, 5.00]` gets `minOdd = null`.
  - `isFresh(fetchedAtMs: number, nowMs: number, refreshMin: number) -> boolean` — `nowMs - fetchedAtMs <= 2 * refreshMin * 60000` and not in the future by > 2 min.
  - `createMoveTracker() -> { observe(key: string, matchKey: string, fairP1: number) -> null | { side: 1|2, deltaPp: number } }` — in-memory; first `observe` of a `key` stores baseline and returns null; afterwards returns a move when `|fairP1 - last| * 100 >= 5`, then updates `last` to the new value; returns null once `matchKey` has produced 6 moves.
  - Constants exported: `MOVE_THRESHOLD_PP = 5`, `MAX_ALERTS_PER_MATCH = 6`.

- [ ] **Step 1: Write the failing tests** in `tests/test-lol-live-fair.js`:
  - `quoteLegs(1.80, 2.10)`: `fairP1 + fairP2` within 1e-9 of 1; `minOdd1` within 1e-9 of `1.03 / fairP1` (env `{}` → default 3%).
  - `quoteLegs(1.80, 2.10, { SOFT_VS_SHARP_MIN_EV_LOL: '5' })` → `minOdd1 ≈ 1.05 / fairP1`.
  - `quoteLegs(1.0, 2.1)` → `null`; `quoteLegs(1.01, 30)` → `minOdd1 === null` (below 1.20 range) and `minOdd2 === null` (above 5.00).
  - `isFresh(now - 3*60000, now, 2) === true`; `isFresh(now - 5*60000, now, 2) === false`; `isFresh(now + 5*60000, now, 2) === false`.
  - tracker: first `observe('m|series','m',0.50)` → `null`; `observe(..., 0.54)` → `null`; `observe(..., 0.56)` → `{ side: 1, deltaPp: 6 }` (±1e-9); then `observe(..., 0.50)` → `{ side: 2 }`.
  - tracker cap: alternating 0.50/0.60 on one matchKey yields exactly 6 non-null results, 7th move → `null`.

- [ ] **Step 2: Run to verify they fail** — `node tests/run.js 2>&1 | grep -A3 lol-live-fair` → FAIL (`Cannot find module '../lib/lol-live-fair'`).

- [ ] **Step 3: Implement** `lib/lol-live-fair.js` with the interfaces above; read `minEv` with the same per-sport override convention as `_sportParam` in `lib/soft-vs-sharp.js` (`SOFT_VS_SHARP_MIN_EV_LOL` ?? `SOFT_VS_SHARP_MIN_EV`, default 3). Note in the header why it differs from `lib/soft-vs-sharp.js` (no soft-book list: the human compares prices).

- [ ] **Step 4: Run** `node tests/run.js` → all pass.

- [ ] **Step 5: Commit** `feat(lol-live-fair): pure fair/min-odd pricing and move tracker`.

---

### Task 2: `/ps-result` ignores signal suffixes

**Files:**
- Modify: `lib/match-id-resolver.js` (add + export `stripSignalSuffix`)
- Modify: `server.js` `/ps-result` handler (~line 9640)
- Test: `tests/test-strip-signal-suffix.js`

**Interfaces:**
- Produces: `stripSignalSuffix(matchId: string) -> string` — returns the part before the first `::` (`'ps_9_MAP2::livefair::3' → 'ps_9_MAP2'`, `'ps_9::softvssharp::t1' → 'ps_9'`, `'ps_9' → 'ps_9'`).

- [ ] **Step 1: Failing test** — the three cases above plus `stripSignalSuffix('') === ''`.
- [ ] **Step 2: Run** → FAIL (`stripSignalSuffix is not a function`).
- [ ] **Step 3: Implement** in `lib/match-id-resolver.js`; in `/ps-result` apply it to `parsed.query.matchId` **first**, so the `_MAP(\d+)$` parse, `resolveAlias`, `psId` and the `match_results` upsert key all use the stripped id.
- [ ] **Step 4: Run** `node tests/run.js` → pass. Then with the local server up: `curl -s "http://127.0.0.1:3000/ps-result?matchId=<a real finished ps_ id from match_results>::livefair::1"` → `resolved: true` with the same winner as without the suffix.
- [ ] **Step 5 (P5 check):** `node -e` query on `sportsedge.db`: count `tips` with `match_id LIKE 'ps_%::softvssharp::%'` and `result IS NULL`; report the number in the commit message (these were unsettleable before).
- [ ] **Step 6: Commit** `fix(settle): /ps-result strips ::signal suffixes (livefair, softvssharp)`.

---

### Task 3: `/confirm` with `#id` and `@odd` + migration 135

**Files:**
- Modify: `migrations/index.js` (append migration `135_tip_user_action_real_odds`)
- Modify: `lib/utils.js` (add + export `parseConfirmCommand`)
- Modify: `bot.js` `/confirm` handler (~lines 16106-16165)
- Test: `tests/test-parse-confirm-command.js`

**Interfaces:**
- Produces: `parseConfirmCommand(text: string, replyText: string) -> { action: 'placed'|'skipped', stake: number|null, odd: number|null, tipId: number|null }` — `text` like `/confirm`, `/confirm 2u`, `/confirm 1,5u @1.92`, `/confirm @1,90`, `/skip`; `tipId` from the first `#(\d+)` in `replyText`. Comma decimals accepted. `odd` must be > 1 else `null`.
- Migration `135_tip_user_action_real_odds`: `ALTER TABLE tip_user_action ADD COLUMN real_odds REAL` guarded by `PRAGMA table_info` (idempotent), same style as neighbouring migrations.

- [ ] **Step 1: Failing tests**: `('/confirm 2u @1.92','… #4821 …')` → `{action:'placed', stake:2, odd:1.92, tipId:4821}`; `('/confirm @1,90','x')` → `{stake:null, odd:1.9, tipId:null}`; `('/skip','#7')` → `{action:'skipped', tipId:7}`; `('/confirm @0.9','')` → `odd:null`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `parseConfirmCommand`; add migration 135; in the bot handler: if `tipId` present, load that row (`SELECT … FROM tips WHERE id=?` with `archived=0` and either `is_shadow=0` or `model_label='lol-live-fair'`), else keep today's team-name lookup unchanged. Write `real_odds` in both `INSERT OR REPLACE INTO tip_user_action` statements (NULL when absent). Echo the odd in the confirmation message when given.
- [ ] **Step 4: Run** `node tests/run.js` → pass; `node -c bot.js`.
- [ ] **Step 5: Commit** `feat(confirm): /confirm #id @odd — store real_odds (mig 135)`.

---

### Task 4: Server — quotes, alerts, recording, endpoint

**Files:**
- Modify: `server.js` (hook after `fetchLoLOddsFromPinnacle` in the `pinnacle_lol_live_refresh` interval ~line 40576; new route `/lol-live-fair`; extract a `_sendTelegramText(token, chatId, text)` helper from the `/admin/test-broadcast` handler ~line 15245 and reuse it there)
- Modify: `lib/lol-live-fair.js` (pure helpers below)
- Test: `tests/test-lol-live-fair.js` (extend)

**Interfaces:**
- Consumes: Task 1 (`quoteLegs`, `isFresh`, `createMoveTracker`), Task 2 (`stripSignalSuffix` not needed here), `pinnacle.getMatchupMoneylineByPeriod(matchupId, period)` → `{ oddsHome, oddsAway, status, period } | null`.
- Produces (pure, in `lib/lol-live-fair.js`):
  - `pickCurrentMapPeriod(periodResults: Array<{period:number, status:string}|null>) -> number|null` — lowest `period` with `status === 'open'`, else `null`.
  - `buildAlertRecord({ psId, market, period, side, team1, team2, league, minOdd, fairP, seq }) -> object|null` — `null` when `psId` falsy; else the `/record-tip` body: `matchId` per Global Constraints, `market_type` `ML` or `MAP<period>_WINNER`, `p1/p2/eventName`, `tipParticipant` = picked team, `odds` = `minOdd.toFixed(2)`, `modelPPick` = `fairP`, `isShadow: 1`, `isLive: true`, `modelLabel: 'lol-live-fair'`, `stake: '1u'`.
  - `formatAlert({ team1, team2, league, marketLabel, pick, minOdd, fairOdd, fairP, pinAgeSec, deltaPp, tipId, seriesLine }) -> string` — the DM text from the spec sketch, ending with `#<tipId>` when `tipId` set and the `/confirm` hint.
- Produces (server): `GET /lol-live-fair` (`requireLoopbackOrAdmin`) → `{ ok: true, enabled, quotes: [{ team1, team2, league, market: 'series'|'map', period, fairOdd1, fairOdd2, minOdd1, minOdd2, pinAgeSec }] }`.

- [ ] **Step 1: Failing tests** for the pure helpers: `pickCurrentMapPeriod([{period:1,status:'closed'},{period:2,status:'open'},{period:3,status:'open'}]) === 2`; all closed / nulls → `null`; `buildAlertRecord({psId:null,…}) === null`; map record → `matchId === 'ps_77_MAP2::livefair::3'`, `market_type === 'MAP2_WINNER'`, `isShadow === 1`; series record → `matchId === 'ps_77::livefair::1'`, `market_type === 'ML'`; `formatAlert` output contains `≥ *1.85*` and `#4821`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement the pure helpers.**
- [ ] **Step 4: Implement the server wiring** (guard everything with `LOL_LIVE_FAIR_ENABLED`): after each live refresh, for every `oddsCache` entry with `source==='pinnacle' && isLive && isFresh(...)`: series quote from `t1/t2`; matchupId = `fixtureId.replace('pin_','')`; query periods 1..5 with `getMatchupMoneylineByPeriod` (sequential, catch per call → null) and quote the `pickCurrentMapPeriod` one. One module-level tracker; keys `${matchupId}|series` and `${matchupId}|map${period}`, matchKey `matchupId`. On a move: resolve `psId` by team-name match against `getLoLMatches()` live entries whose id starts `ps_` (use `norm` already in server.js), POST `buildAlertRecord(...)` to `http://127.0.0.1:${PORT}/record-tip?sport=lol` (skip when `null`), take `tipId` from the response, then `_sendTelegramText` the `formatAlert(...)` text to each `ADMIN_USER_IDS` id. Per-match `seq` counter in memory. Errors: `log('WARN','LOL-LIVE-FAIR',…)`; never throw into the refresh cron. Cache the latest quotes in memory for the endpoint.
- [ ] **Step 5: Verify** — `node -c server.js`; `node tests/run.js` → pass; restart via `node start.js`; `curl -s http://127.0.0.1:3000/lol-live-fair` → `{ ok: true, enabled: true, quotes: [...] }` (quotes empty when no live LoL — acceptable; note it).
- [ ] **Step 6: Commit** `feat(lol-live-fair): server alerts on Pinnacle live moves + /lol-live-fair`.

---

### Task 5: Bot button section + enable locally

**Files:**
- Modify: `bot.js` `handleFairOdds` (~line 15776), LoL/default branch only
- Modify: `.env.example` (document `LOL_LIVE_FAIR_ENABLED`), local `.env` (`LOL_LIVE_FAIR_ENABLED=true`)

**Interfaces:**
- Consumes: Task 4 `GET /lol-live-fair`.

- [ ] **Step 1: Implement** — when `sport` is the LoL/esports default branch, `serverGet('/lol-live-fair')`; if `quotes.length`, prepend a section `🎯 *PINNACLE AO VIVO — odd mínima*` listing per quote: teams, `Série`/`Mapa N`, each side `justa X · mín Y` (skip sides with `minOdd null`), `Pinnacle há Ns`. Then the existing model view, unchanged. Endpoint failure → skip the section silently-with-log (`log('WARN','LOL-LIVE-FAIR',…)`).
- [ ] **Step 2: Verify** — `node -c bot.js`; `node tests/run.js` → pass; restart; in Telegram tap "⚖️ Fair Odds" in the esports bot: section appears when a LoL match is live (otherwise only the old view — note which you observed).
- [ ] **Step 3: Commit** `feat(lol-live-fair): Fair Odds button shows Pinnacle live min odds`.
