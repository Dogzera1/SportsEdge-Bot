# LoL live fair-odds alerts (manual soft-vs-sharp) — design

Date: 2026-12-09 · Status: draft, awaiting user approval

## Intent

The user bets LoL live **manually on a Brazilian soft book**, after a Telegram DM. Model-based live
tips don't fit that: in-game odds move every fight/objective and the DM→bet delay is 1+ minute; the
LoL model is also at its practical ceiling (team-Elo Brier ~0.21, draft/form/mastery all failed OOS)
and does not beat the market. The durable edge is **soft books lagging the sharp line** (Pinnacle).

So: during live LoL matches, tell the user the **fair price** (Pinnacle, de-vigged) and the **minimum
odd** worth taking. The user compares with the BR book at bet time and bets only if it pays at least
that. The edge comes from the BR book being slow, not from our model. The user's own odd taken is
recorded, which also gives us — for the first time — real BR live prices.

## Goals

1. **Movement alert (push):** when the de-vigged fair probability of a side moves ≥ 5pp since the last
   alert for that match+market, DM the admin: the side that gained, its fair odd and minimum odd.
   Rationale: right after a sharp move the soft book is most likely still at the old (higher) price for
   the side that gained.
2. **On-demand refresh (pull):** the existing "⚖️ Fair Odds" button, in the LoL bot, shows for every
   live LoL match the current fair/min odds for series and current map, with the age of the Pinnacle
   data. Used right before betting, since minutes pass between alert and bet.
3. **Tracking:** every alert is recorded as a shadow tip (settled + CLV by existing machinery). The
   user can reply to the alert with `/confirm 2u @1.92` to store stake and the odd actually taken.

## Non-goals

- Auto-betting; reading BR book odds (scraping is CF-gated / ToS); handicap, totals, kills markets;
  CS/Dota/Valorant (same pattern can be extended later — P5 note in the plan); any model change.

## Anti-goals (a failure even if it works)

- Alert spam (more than a few DMs per match) — the user stops reading them.
- Any alert or min odd built on a stale Pinnacle line (phantom edge).
- Touching real stake, bankroll, Kelly, or real tips (`is_shadow=0`) — this is P2 research + manual action.

## Constraints

- No new cron (P3; 84 already). No new npm deps. Migration only via `migrations/index.js`.
- Reuse, don't duplicate: `lib/devig.js` `devigEnsemble`, the parameter convention of
  `lib/soft-vs-sharp.js`, Pinnacle helpers in `lib/pinnacle.js`, existing `/confirm` handler.
- Server binds 127.0.0.1 locally; runs with `PINNACLE_LOL=true`.

## Approaches considered

1. **Inside bot.js LoL live analysis** — rejected: `runAutoAnalysis` runs every ~10 min and shares a
   mutex with football (up to 25 min); alerts would be late.
2. **New dedicated cron in bot** polling Pinnacle every minute — rejected: 85th cron and duplicates a
   fetch the server already does (P3).
3. **Hook into the server's existing Pinnacle LoL live refresh (chosen by user).** `server.js`
   `pinnacle_lol_live_refresh` already runs every `PINNACLE_LOL_LIVE_REFRESH_MIN` (default 2, min 1)
   while there are live LoL matches. Right after it, compute fair/min odds, detect moves, send alerts.
   Refinement (my call): the **server sends the alert DM itself** (Telegram token
   `TELEGRAM_TOKEN_ESPORTS`, recipients `ADMIN_USER_IDS`), because routing through the bot's slow loop
   would defeat the purpose. Replies still reach bot.js, which polls that same token.

## Design

### Pure core — `lib/lol-live-fair.js` (new, unit-tested, no I/O)
- `fairQuote(legs, sideIdx)` → `{ fairP, fairOdd, minOdd }` via `devigEnsemble`;
  `minOdd = (1 + minEv/100) / fairP`, `minEv` from `SOFT_VS_SHARP_MIN_EV_LOL` → `SOFT_VS_SHARP_MIN_EV`
  → 3 (same convention as soft-vs-sharp, no new env). Reject odds outside [1.20, 5.00] like svs.
- `detectMove(prevFairP1, fairP1)` → `{ moved, side, deltaPp }`, threshold 5pp (hardcoded constant;
  see "No config for values that never change"). `side` = the side whose fair prob went up.
- First observation of a match+market only sets the baseline (no alert).

### Server — after each live refresh
- For each `oddsCache` entry with `source==='pinnacle' && isLive` and a fresh `_fetchedAt`
  (age ≤ 2 × refresh interval; older → skip, never alert):
  - Series: legs `t1/t2` from the cache.
  - Current map: `getMatchupMoneylineByPeriod(matchupId, period)` for the **lowest period 1..5 with an
    open moneyline** (= map in play or next map between maps).
- In-memory state per `matchupId|market` (`series` / `map<N>`): last alerted `fairP1`. Lost on restart
  (acceptable: next refresh re-baselines).
- On move: send DM, then record the shadow signal (below). Dedupe: one alert per state change.
- Endpoint `GET /lol-live-fair` (loopback/admin): current quotes for all live matches
  `{ team1, team2, league, market, period, fairOdd1, fairOdd2, minOdd1, minOdd2, pinAgeSec }`.
  Serves the button; computed from the same cache + core (no extra Pinnacle call beyond the refresh).
- Button: `handleFairOdds` LoL branch **adds** a "Pinnacle ao vivo — odd mínima" section from this
  endpoint on top; the existing model fair-odds view (live/draft/upcoming, also used by the other
  esports bots via `/lol-matches`) stays unchanged below it.

### Alert DM (sketch)
```
⚡ LoL LIVE — linha mexeu (+7pp)
T1 vs Gen.G · LCK · Mapa 2 (série 1-0)
Aposte em *T1* se a casa pagar ≥ *1.85*
Justa 1.79 (55,9%) · Pinnacle há 40s · #4821
Série: T1 justa 1.52 · mín 1.57
Responda /confirm 1u @1.90 se apostar
```
One DM per market that moved (series and map are independent states; each alert = its own row).

### Recording (shadow, `tips` table, existing settle)
Every alert = one shadow row in `tips` (`is_shadow=1`, `model_label='lol-live-fair'`,
odds = min odd, model prob = fairP at alert). Both markets go to `tips` (user decision: map results
must be measurable, so map alerts can't live in `market_tips_shadow`, whose mapWinner only settles
from 2-0/3-0 sweeps).
- **Series:** `market_type='ML'`, matchId `ps_<psId>::livefair::<seq>`.
- **Map N:** `market_type='MAP<N>_WINNER'`, matchId `ps_<psId>_MAP<N>::livefair::<seq>`.
  The bot settle loop already routes `MAP\d+_WINNER` + `ps_` ids to `/ps-result`, which reads the
  winner of game N from PandaScore `m.games` (per-map, not sweep-based). `PANDASCORE_TOKEN` is set.
- `<seq>` = per-match alert counter, so several alerts on the same side/market don't collide with
  `idx_tips_unique_active (match_id, sport, market_type, tip_participant)`.
- **Required fix in `/ps-result`:** strip any `::…` suffix from `matchId` before the `_MAP(\d+)$`
  parse, the alias resolve and the `match_results` upsert key (today `ps_X::softvssharp::t1` would
  yield psId `X::softvssharp::t1`). This also fixes settle of existing LoL svs tips (P5 — verify).
- **PandaScore id:** the alert needs the `ps_` id of the match. Map the Pinnacle matchup to the live
  LoL match list (team-name match; it carries PandaScore ids). No `ps_` id found → DM only, not recorded.
- **CLV:** not used for these signals (pre-match closing line is meaningless in-game, and bot-side
  live CLV capture doesn't run for server-inserted tips). The measures are: settled result vs fairP
  at alert, and — when confirmed — EV at entry = `real_odds × fairP − 1`.
- Insert through the server's own record path with `isShadow: 1` explicitly (the svs payload builder
  lives in bot.js and is not reused); never touch bankroll / real tips (P2).

### `/confirm` with odd
- The alert DM text carries `#<tipId>`. `/confirm` first parses `#(\d+)` from the replied message
  (exact row, works for series and map); falls back to today's team-name match for other tips.
- Accept `@<odd>` in `/confirm [stake] [@odd]`. Store in `tip_user_action.real_odds`
  (**new column — migration, needs user approval**). Confirming a `lol-live-fair` shadow tip is
  allowed (today `/confirm` only searches `is_shadow=0`); it records the user's action only — the
  tip stays shadow and no bankroll path reads it.
- `/myrecap` using `real_odds` for real P&L is out of scope.

### Switch
- `LOL_LIVE_FAIR_ENABLED=true` in `.env` (default off so prod/Railway doesn't start DMing unexpectedly).

## Left to the builder
- Exact message wording/format; where in `server.js` to hook after `fetchLoLOddsFromPinnacle` returns.
- How to obtain the series score for the DM header (from the live match list, if cheap; else omit).
- Test layout (one behaviour per test) for `lib/lol-live-fair.js`.
