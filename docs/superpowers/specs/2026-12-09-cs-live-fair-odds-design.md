# CS2 live fair-odds alerts — design (short)

Approved by user 2026-12-09 ("aprovado, pode fazer direto"). Ports the LoL live fair-odds alerts
(`docs/superpowers/specs/2026-12-09-lol-live-fair-odds-design.md`) to CS2.

## Intent
Same as LoL: during a live CS2 match, DM the admin the de-vigged Pinnacle fair odd and the minimum odd
worth taking at a BR book; user bets manually and replies `/confirm 1u @odd`. Each alert is a SHADOW tip
(research only, P2) so the edge of "bet ≥ min odd" can be measured.

## Approaches
- **Generalize the LoL code by sport (chosen).** One lib, one cycle, one endpoint with `sport`. P3: no
  parallel implementation; every later fix lands in both sports.
- Copy into `cs-live-fair` (rejected: duplicate code, divergent fixes — P3 anti-pattern).
- CS series-only alerts (rejected: PandaScore exposes CS per-map winners, verified live 2026-12-09, so
  map alerts can settle).

## Decisions
- Lib `lib/lol-live-fair.js` stays (name kept — renaming churns imports); functions take `sport`.
  - margin: `SOFT_VS_SHARP_MIN_EV_<SPORT>` → `SOFT_VS_SHARP_MIN_EV` → 3.
  - match id: lol `ps_<id>`, cs `cs_ps_<id>`; + `_MAP<N>` + `::livefair::<epochSec>`.
  - model_label `<sport>-live-fair`; `cs-live-fair` joins `SIGNAL_MODEL_LABELS`.
  - `selectLiveEntries` takes a normalized list `{matchupId, team1, team2, league, odds1, odds2,
    fetchedAt, isLive}`; each sport has a source adapter (LoL: oddsCache; CS: `getPinnacleCsMatches`).
- Server: per-sport state `{tracker, quotes}`; `runLiveFairCycle(sport)`. The existing Pinnacle live
  timer (`pinnacle_lol_live_refresh`, 2 min) also refreshes Pinnacle CS and runs the CS cycle when CS
  has a live match. No new cron. Switch `CS_LIVE_FAIR_ENABLED` (LoL keeps `LOL_LIVE_FAIR_ENABLED`).
- PandaScore pair match: `getPandaScoreCsMatches` (live), same `nameMatches` rule (CS aliases: none →
  `{}`).
- DM token: lol `TELEGRAM_TOKEN_ESPORTS`, cs `TELEGRAM_TOKEN_CS`; recipients `ADMIN_USER_IDS`.
- Endpoint `/live-fair?sport=lol|cs` replaces `/lol-live-fair` (only caller is the bot).
- Bot: "⚖️ Fair Odds" in the CS bot shows the CS section; `/confirm #id` accepts both live-fair labels.
- Settle: `/cs-result` strips `::` suffixes (`parsePandaResultId`) and, for `cs_ps_<id>_MAP<N>`, takes
  the map winner from PandaScore `games[]` before the HLTV path (HLTV is down locally). Returns `map`,
  so `/settle` uses the per-map rule (`classifyMapTipSettle`). Also unblocks existing CS per-map tips.

## Non-goals
Valorant/Dota (no ask); real-money anything; changing LoL behaviour.

## Anti-goals
Phantom edge (stale line served as current) — same freshness rules as LoL. Map alerts settled against
the series winner.
