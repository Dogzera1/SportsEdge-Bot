# CS2 Live Fair-Odds Alerts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** CS2 gets the same live fair/min-odd alerts as LoL by generalizing the LoL code by sport.
**Architecture:** `lib/lol-live-fair.js` functions take `sport`; server keeps one state + cycle per
sport fed by a per-sport source adapter; `/cs-result` settles maps from PandaScore `games[]`.
**Tech Stack:** Node 18+, better-sqlite3, tests via `node tests/run.js`.
**Spec:** `docs/superpowers/specs/2026-12-09-cs-live-fair-odds-design.md`

## Global Constraints
- Alerts are SHADOW tips only (P2). No new cron, no npm deps (P3). Lines ≤ 120.
- LoL behaviour unchanged (existing LoL tests stay green).

## Review Focus
1. CS map alert settled against the series winner (suffix not stripped / no per-map source) — Task 2.
2. LoL regression from generalization (id prefix `ps_`, label, env) — Task 1 keeps LoL tests.
3. CS Pinnacle cache older than 2× refresh served as current — Task 3 uses the same `isFresh`.
4. PandaScore map not finished / not found → unresolved, never series winner — Task 2.

---

### Task 1: Sport-parametrized core
**Files:** `lib/lol-live-fair.js`, `lib/constants.js`, `tests/test-lol-live-fair.js`
**Produces:** `quoteLegs(o1, o2, env, sport='lol')` (margin `SOFT_VS_SHARP_MIN_EV_<SPORT>`);
`buildAlertRecord({sport='lol', ...})` → matchId prefix `ps_` (lol) / `cs_ps_` (cs), modelLabel
`<sport>-live-fair`; `selectLiveEntries(entries, nowMs, refreshMin)` over normalized
`{matchupId, team1, team2, league, odds1, odds2, fetchedAt, isLive}` → `{liveMatchupIds, fresh}`;
`SIGNAL_MODEL_LABELS` + `'cs-live-fair'`.
- [ ] Tests first: cs margin env; cs map record `cs_ps_77_MAP2::livefair::3` label `cs-live-fair`;
  selectLiveEntries on normalized list; existing LoL tests unchanged except the selectLiveEntries input.
- [ ] Implement, suite green, commit `feat(live-fair): sport-parametrized core (lol, cs)`.

### Task 2: CS per-map settle via PandaScore
**Files:** `lib/match-id-resolver.js` (pure `pandaMapWinner(match, mapN)`), `server.js` `/cs-result` +
`resolveEsportsResult`, `tests/test-strip-signal-suffix.js`
**Produces:** `pandaMapWinner(m, mapN)` → `{state:'not_found'|'in_progress'|'finished', winner|null}`.
- [ ] Tests first: finished game → winner name by opponent id; unfinished → in_progress; missing → not_found.
- [ ] `/cs-result`: `parsePandaResultId` on matchId; in CS map branch, `cs_ps_<id>` → PandaScore
  `/matches/<id>` games → resolved `{winner, map, score:''}` before HLTV; not finished → unresolved.
- [ ] Live check: real finished CS PS id + `_MAP1::livefair::1` → map-1 winner. Commit
  `fix(settle): /cs-result per-map via PandaScore games + ::signal suffix strip`.

### Task 3: Server cycle per sport + CS source + /live-fair
**Files:** `server.js`
- [ ] `_liveFair = {lol:{tracker,quotes}, cs:{…}}`; `runLiveFairCycle(sport)`; sources: LoL from
  oddsCache, CS from `getPinnacleCsMatches()` (id `pin_cs_<n>`, `odds._fetchedAt`); per-map periods 1..5
  as LoL; ps match via `getPandaScoreLolMatches`/`getPandaScoreCsMatches`; DM token per sport; enable env
  per sport; timer runs CS refresh+cycle when CS has a live match; `/live-fair?sport=` replaces
  `/lol-live-fair`. Commit `feat(cs-live-fair): server cycle per sport + /live-fair`.

### Task 4: Bot + env
**Files:** `bot.js`, `.env.example`, `.env`
- [ ] Fair Odds section via `/live-fair?sport=<lol|cs>` (cs bot shows it); `/confirm #id` accepts
  `model_label IN ('lol-live-fair','cs-live-fair')`; document `CS_LIVE_FAIR_ENABLED`; set it locally.
- [ ] Restart, `/live-fair?sport=cs` 200. Commit `feat(cs-live-fair): bot Fair Odds + /confirm for CS`.
