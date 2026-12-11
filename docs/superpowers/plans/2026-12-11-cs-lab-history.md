# CS Lab history (map results, H2H, form) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collect each team's HLTV per-map results page and show form, head-to-head and per-map history in the CS Lab match view.

**Architecture:** New capture kind `team-matches` in the existing batch transport (`scripts/cs-hltv-unpack.js`) →
parser in `lib/hltv-parse.js` → migration 137 table `hltv_map_results` (+ `hltv_teams.history_until`) written by
`lib/hltv-cs-store.js` → read model in `lib/cs-analysis.js` (`historyView`) → `/api/cs-match-maps` → CS Lab UI.

**Tech Stack:** Node 22 (`~/tools/node22/node.exe` for anything touching better-sqlite3), better-sqlite3, vanilla
JS in `public/lol-live-dashboard.html`, test runner `tests/run.js` (`module.exports = function (t) { t.test(...) }`).

**Spec:** `docs/superpowers/specs/2026-12-11-cs-lab-history-design.md`

## Global Constraints

- Display-only (P2): nothing here feeds tips, EV, stake, gates or `cs-ml`.
- No new cron, no new npm dependency. No change to the existing header (odds, fair, Elo).
- HLTV rules unchanged: 1 tab, `wait 4` between pages, stop on any challenge that asks for a click.
- Default history window **6 months**; selectable **1 / 3 / 6**; anything else → 6.
- Backfill for a team never seen: **6 months**; afterwards `startDate = history_until − 1 day`.
- Overtime = total rounds **> 24** (MR12). Small sample = **n < 5** maps (same rule as today).
- Series = maps vs the same opponent at the same event with **≤ 1 day** since the group's previous map.
- Lines ≤ 120 chars, `const`/`let` only, `module.exports` at file end, no speculative try/catch, no new logging.

## Review Focus

- Team with no history yet (`history_until` NULL, no rows) → `historyView` returns empty `series`/`h2h`/maps, UI
  says "sem histórico coletado" instead of throwing. Test in Task 3.
- Row whose opponent has no team link (deleted/renamed team) → kept with `oppId: null`, excluded from H2H, still
  counted in form. Test in Task 2.
- Same `mapstatsid` seen on both teams' pages, and the same page ingested twice → one row, no error. Test in Task 2.
- Date `dd/mm/yy` → `20yy-mm-dd` (not `mm/dd`): `04/12/26` must be `2026-12-04`. Test in Task 2.
- Rows outside the selected window (older than N months) must not leak into form/H2H/map stats. Test in Task 3.

---

### Task 1: `team-matches` capture kind + skill step

**Files:**
- Modify: `scripts/cs-hltv-unpack.js` (inside `capture`, `fileName`)
- Modify: `tests/test-cs-hltv-unpack.js`
- Modify: `.claude/skills/cs-hltv-collect/SKILL.md` (Order: new step after `team-maps`; note `historyStart`)

**Interfaces:**
- Produces: capture `{ kind: 'team-matches', url: '/stats/teams/matches/<id>/<slug>', text, links: [] }` where
  `text` lines are, in this order:
  - `E|<idx>|<event name>` once per distinct event (idx from 0, page order)
  - `M|<dd/mm/yy>|<mapstatsid>|<oppId or empty>|<oppSlug or empty>|<oppName>|<map>|<a>|<b>|<W or L>|<eventIdx>`
    one per table row, page order; `<a> - <b>` is the Result cell as shown (page team first).
- Produces: `fileName(cap)` → `team-matches-<teamId>.json`.

- [ ] **Step 1: Failing test** — in `tests/test-cs-hltv-unpack.js` add a `team-matches` capture to `CAPS`
  (url `/stats/teams/matches/8297/furia`, text `'E|0|PGL Major Singapore 2026\nM|04/12/26|245700|10621|1win|1win|Dust2|13|6|W|0'`)
  and extend the fileName assertion with `team-matches-8297.json`. The round-trip test covers packing.
- [ ] **Step 2: Run** `PATH="$HOME/tools/node22:$PATH" node tests/run.js` → `cs-hltv-unpack` fails on fileName.
- [ ] **Step 3: Implement** the `team-matches` branch of `capture` (table rows in `.contentCol table`: date cell
  `.time`, mapstatsid from `a[href^="/stats/matches/mapstatsid/"]`, opponent = the `/stats/teams/<id>/<slug>` link
  whose id ≠ page team id, its name = first line of that cell's text, map = `.statsMapPlayed`, result cell
  `\d+ - \d+`, W/L from the last cell; event = the event cell text). Return status includes row count.
  Add the `fileName` case.
- [ ] **Step 4: Run tests** → all pass. `node scripts/cs-hltv-unpack.js --snippet` still parses (`new Function`).
- [ ] **Step 5: Skill** — Order step "4b. Batch `/stats/teams/matches/<teamId>/<slug>?startDate=<historyStart>&endDate=E`
  (kind `team-matches`), 7 teams per batch; `historyStart` comes from `cs-hltv-targets` output."
- [ ] **Step 6: Commit** `feat(cs-lab): team-matches capture kind for per-map history`

### Task 2: Fixture, parser, migration 137, store

**Files:**
- Create: `tests/fixtures/hltv/team-matches.json` (real capture, see Step 1)
- Modify: `lib/hltv-parse.js` (+ `parseTeamMatches`)
- Modify: `migrations/index.js` (append `137_hltv_map_results` after 136)
- Modify: `lib/hltv-cs-store.js` (statements + `'team-matches'` handler + `mapResults` counter)
- Modify: `scripts/cs-hltv-targets.js` (+ `historyStarts`, printed in `teams`)
- Test: `tests/test-cs-lab-history.js` (new; parser/store/targets parts)

**Interfaces:**
- Consumes: Task 1 capture format.
- Produces: `parseTeamMatches(cap) → { teamId:number, teamSlug:string, rows: Array<{ mapstatsId:number,
  playedOn:'YYYY-MM-DD', oppId:number|null, oppSlug:string|null, oppName:string, map:string, roundsTeam:number,
  roundsOpp:number, event:string|null }> }`; throws `Error('W/L mismatch at mapstatsid <id>')` when W/L disagrees
  with the score.
- Produces: table `hltv_map_results(mapstats_id INTEGER PRIMARY KEY, played_on TEXT, team_a_id INTEGER,
  team_a_name TEXT, team_b_id INTEGER, team_b_name TEXT, map TEXT, rounds_a INTEGER, rounds_b INTEGER, event TEXT,
  collected_at TEXT)`, indexes `idx_hltv_map_results_a(team_a_id, played_on)`, `idx_hltv_map_results_b(team_b_id,
  played_on)`; column `hltv_teams.history_until TEXT`.
- Produces: `ingestCaptureDir` result gains `mapResults` (pages written). Insert is `INSERT OR IGNORE`;
  `team_a_name` = `hltv_teams.name` of the page team; opponents are **not** added to `hltv_teams`;
  `history_until` = max(existing, `capturedAt` date).
- Produces: `historyStarts(db, teams:Array<{id,slug}>, today:'YYYY-MM-DD') → Array<{id, slug, historyStart}>`
  exported from `scripts/cs-hltv-targets.js`; `main` opens the DB read-only (same path resolution as
  `scripts/cs-hltv-ingest.js`) and prints `teams` with `historyStart`.

- [ ] **Step 1: Fixture** — with the Task 1 snippet installed, capture one real page
  `https://www.hltv.org/stats/teams/matches/8297/furia?startDate=2026-11-27&endDate=2026-12-11` (1 HLTV page),
  pack/unpack it, save as `tests/fixtures/hltv/team-matches.json`. Note its row count and first row for Step 2.
- [ ] **Step 2: Failing tests** in `tests/test-cs-lab-history.js` (fresh `:memory:` DB running migrations 136
  and 137, pattern of `tests/test-hltv-cs-store.js`):
  - `parseTeamMatches: real page` → `teamId === 8297`, `rows.length ===` fixture count, a row with
    `mapstatsId 245700` has `playedOn '2026-12-04'`, `oppId 10621`, `map 'Dust2'`, `roundsTeam 13`, `roundsOpp 6`.
  - `parseTeamMatches: W/L mismatch throws` (fixture with one row's `W` flipped to `L`).
  - `parseTeamMatches: row without opponent link keeps oppId null`.
  - `ingest: same mapstatsid from both teams' pages → 1 row; re-ingest → still 1 row, errors []`.
  - `ingest: history_until = capture date; opponent not added to hltv_teams`.
  - `historyStarts`: team with `history_until '2026-12-11'` → `'2026-12-10'`; team unknown → `'2026-06-11'`
    for `today '2026-12-11'`.
- [ ] **Step 3: Run** → fails (functions/table missing).
- [ ] **Step 4: Implement** migration, parser, handler, `historyStarts` (signatures above).
- [ ] **Step 5: Run** full suite with Node 22 → all pass.
- [ ] **Step 6: Commit** `feat(cs-lab): hltv_map_results (mig 137) + team-matches parser and ingest`

### Task 3: Read model — `historyView`

**Files:**
- Modify: `lib/cs-analysis.js`
- Test: `tests/test-cs-lab-history.js` (read-model part)

**Interfaces:**
- Consumes: `hltv_map_results`, `hltv_teams.history_until` (Task 2).
- Produces (exported): `groupSeries(rows) → Array<{ oppId, oppName, event, start, end, maps: Array<{map, rf, ra,
  won}>, mapsWon, mapsLost, won:boolean|null }>` — input = one team's perspective rows ascending by `playedOn`
  (`{playedOn, oppId, oppName, event, map, rf, ra}`); `won` null when maps are tied.
- Produces (exported): `historyView(db, team1Id, team2Id, { months = 6, now = Date.now() }) →
  { months, coverage: { t1, t2 } (history_until or null),
    form: { t1, t2 } each `{ w, l, bo1: {w,l}, bo3: {w,l}, series: last 10 desc }` (bo1 = 1-map series, bo3 = 2+),
    h2h: series between the two ids, desc,
    maps: { [map]: { t1, t2 } each `{ n, last5: [{playedOn, oppName, rf, ra, won}] desc, avgTotal, otPct,
      avgMargin, small_sample }`, h2h: [{playedOn, map, rf, ra, won}] from team1's perspective } }`.
  Rows from either side are folded to the requested team's perspective (`team_a` or `team_b` = that id).
  Window start = `now` minus `months` calendar months; `months ∉ {1,3,6}` → 6. Numbers rounded to 1 decimal.
- Produces: `matchView(db, matchId, { now, months })` adds `history: historyView(db, team1_id, team2_id, …)`.

- [ ] **Step 1: Failing tests** (seed rows directly into `hltv_map_results`):
  - `groupSeries: same opp+event within 1 day → one series; 2-day gap → two; won/maps counted`.
  - `historyView: otPct counts 16-14 not 13-11; avgMargin; last5 newest first`.
  - `historyView: h2h only rows between the two ids, from team1 perspective`.
  - `historyView: months=1 excludes a row from 2 months ago; months=7 behaves as 6`.
  - `historyView: team without history → empty form/h2h/maps, coverage null, no throw`.
  - `historyView: small_sample true when n=4, false when n=5`.
  - `matchView: includes history for the match's two team ids`.
- [ ] **Step 2: Run** → fails.
- [ ] **Step 3: Implement** in `lib/cs-analysis.js` (keep the file's header comment accurate: it now also reads
  `hltv_map_results`).
- [ ] **Step 4: Run** full suite → pass.
- [ ] **Step 5: Commit** `feat(cs-lab): history read model (form, h2h, per-map)`

### Task 4: Route + UI

**Files:**
- Modify: `server.js` (`/api/cs-match-maps`: pass `months` from query to `matchView`)
- Modify: `public/lol-live-dashboard.html` (CS Lab: `csOpenMatch(id, months)`, new `csHistorySection(d)`,
  `csMapCard` extra lines)

**Interfaces:**
- Consumes: `d.history` (Task 3).

- [ ] **Step 1: Route** — `matchView(db, id, { months: parseInt(parsed.query.months, 10) })`; nothing else changes.
- [ ] **Step 2: UI** — after the header/veto block, `csHistorySection(d)`:
  window buttons `1m 3m 6m` (active = `d.history.months`, click → `csOpenMatch(id, m)`), a **Forma** block per team
  (`W-L`, `Bo1 w-l · Bo3 w-l`, last 10 series: date, opponent, event, map score, maps with rounds) and a
  **Confronto direto** block (series with maps/rounds, or "sem confronto na janela"). Coverage note per team:
  "histórico até <date>" or "sem histórico coletado". `csMapCard` adds per team: last 5 as `W/L` letters with
  scores on hover (`title`), `rounds médios`, `OT %`, `n` (⚠ if small sample), and the map H2H line.
  Footer note adds: "séries agrupadas por adversário+evento (≤1 dia) — pode juntar duas séries seguidas".
- [ ] **Step 3: Verify** — `node -c server.js`; restart server; open `/edge` → CS Lab → a match: history renders,
  1m/3m/6m switch works, a team without history shows the empty note. (Needs Task 5 data or the fixture ingested
  into the local DB for a smoke check.)
- [ ] **Step 4: Commit** `feat(cs-lab): history section and per-map history in match view`

### Task 5: First backfill + end-to-end check

**Files:** none tracked (data under `data/hltv/2026-12-11`, gitignored).

- [ ] **Step 1:** `node scripts/cs-hltv-targets.js data/hltv/2026-12-11` → `teams` with `historyStart`
  (all `2026-06-11` on first run).
- [ ] **Step 2:** Collect the 15 `team-matches` pages per the skill (batches of 7, checksum per batch).
- [ ] **Step 3:** `node scripts/cs-hltv-ingest.js data/hltv/2026-12-11` → `"errors": []`, `mapResults: 15`.
- [ ] **Step 4:** `GET /api/cs-match-maps?match_id=2400792&months=6` → `history.h2h`/`form` populated; spot-check
  3 FURIA map results against the HLTV page captured in Step 2.
- [ ] **Step 5:** Re-run Step 1 → `historyStart` is the collection day − 1 for those 15 teams.
- [ ] **Step 6:** Update memory `project_cs_analysis_env_2026_12_11.md` (history shipped, backfill done).
