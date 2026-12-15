---
name: cs-hltv-collect
description: Weekly HLTV collection for the CS Lab analysis environment (/edge → CS Lab), plus a cheap settle run for CS rounds markets. Use when the user asks to collect/refresh HLTV CS data, "coleta HLTV", "atualizar CS Lab", "coleta de liquidação/settle HLTV", or to refresh one match after the veto.
---

# Coleta semanal HLTV → CS Lab

Captures HLTV pages with Claude in Chrome into the tab's `sessionStorage`, reads them back packed + checksummed,
writes raw JSON to `data/hltv/<YYYY-MM-DD>/` (gitignored), then `scripts/cs-hltv-ingest.js` writes the `hltv_*`
tables. Display-only data. Data persists in `sportsedge.db`: collect **once a week**, plus one page per match
after its veto.

## Rules (non-negotiable)

- **One tab, one page at a time, `wait 4` s between pages.** No parallel tabs, no bursts.
- **Captcha / "verify you are human" / any challenge that asks for a click → STOP.** Tell the user and wait.
  Never solve or bypass it. A Cloudflare "Um momento… / Just a moment" interstitial that clears by itself in a few
  seconds (no click) is fine: `wait 6`, screenshot, re-capture that page.
- Never commit anything under `data/`. Close the tab at the end.
- Stats window: **last 3 months** — `S` = collection day − 3 months, `E` = collection day.

## Setup

1. Local server running (`node start.js`) — targets reads `/cs-matches`, the CS Lab reads `/api/cs-week-matches`.
2. `D=data/hltv/<today>`; `mkdir -p $D`. Run every `node` below with **`~/tools/node22/node.exe`** (system Node
   26 fails to load better-sqlite3 → ingest `ERR_DLOPEN_FAILED`).
3. One ToolSearch: `tabs_context_mcp, tabs_create_mcp, navigate, javascript_tool, computer, tabs_close_mcp,
   browser_batch`. Open a tab, navigate to `https://www.hltv.org/matches`.
4. `node scripts/cs-hltv-unpack.js --snippet` → run its output once in the tab with `javascript_tool` (→ `'ready'`).
   It installs `sessionStorage.__cap` (capture) and `__pk` (pack) and empties `__caps`. They survive navigation
   inside the tab; re-run the snippet only if the tab changes.

## Batch loop (every page kind)

One `browser_batch` per block of ≤14 pages:

```
navigate <url>  →  javascript_tool eval(sessionStorage.__cap)('<kind>')  →  computer wait 4   (repeat)
```

Each capture returns `<n> <kind> <id> <textLen>`. `!!CHALLENGE …` → see Rules. `!!NOSECTION …` → the page
layout changed or the page is empty: screenshot and check before going on. End the block with:

```
javascript_tool eval(sessionStorage.__pk)          → "<len:hash> slices=<k>"
javascript_tool window.__p.slice(0,950)            … one call per slice, same batch
```

Join the slices exactly into one scratch file (Write tool, e.g. `<scratch>/b1.json`), then
`node scripts/cs-hltv-unpack.js <scratch>/b1.json $D <len:hash>`. A checksum mismatch means a slice was
transcribed wrong: re-read the slices, never hand-fix the file. Then reset with
`sessionStorage.__caps='[]'` as the first action of the next batch.

**Large packs (team-matches: ~6 KB per team, ~80 KB for a 6-month backfill)** — 950-char slices are too slow.
After `__pk`, put the pack in the page as text and read it with `get_page_text` in 20 000-char pieces:
`document.body.innerHTML='<article style="white-space:pre"></article>'` then
`document.querySelector('article').textContent = window.__p.slice(i*20000, (i+1)*20000)` →
`get_page_text max_chars 25000`. Write each piece to `<scratch>/c<i>.txt`, check each piece's `len:hash`
against the page (`checksum` of the same slice), then concatenate and unpack. `get_page_text` refuses a
whole 77 KB page; 20 KB passes. The Write tool decodes `\uXXXX` escapes — `cs-hltv-unpack` re-escapes before
the checksum, so the pack still verifies (2026-12-11 backfill: 15 teams, 1165 maps, 4 pieces).

## Order

1. On `/matches`: `eval(sessionStorage.__cap)('matches')` → `window.__ids` (only `-vs-` slugs; TBD/TBA
   placeholders are dropped, they are not collectable). Read it in 950-char slices and run
   `node scripts/cs-hltv-targets.js --prefilter "<slugs>"` → only matches whose teams are on Pinnacle or auge.
2. Batch the pre-filtered `/matches/<id>/<slug>` pages with kind `match` → unpack.
3. `node scripts/cs-hltv-targets.js $D` → `keep` (next 7 days with odds) and `teams` (each with `historyStart`).
   Dropped matches move to `$D/dropped/`.
4. Batch `/stats/teams/maps/<teamId>/<slug>?startDate=S&endDate=E` (kind `team-maps`) for every team. Each
   capture prints `maps=<ids>`: that is the team's pool. A team with no maps in the window prints `maps=` (fine).
4b. Batch `/stats/teams/matches/<teamId>/<slug>?startDate=<historyStart>&endDate=E` (kind `team-matches`), 7 teams
   per batch. One line per map played (`rows=<n>`); `historyStart` is 6 months back for a team never collected,
   else the last collection day − 1 (incremental). A team with no maps returns `rows=0` (empty page, saved so it goes incremental too).
5. Batch `/stats/teams/map/<mapId>/<teamId>/<slug>?startDate=S&endDate=E` (kind `team-map`) for each team × pool
   map — 2 teams per batch.
6. Batch `/stats/maps/map/<mapId>/<Name>?startDate=S&endDate=E` (kind `map-side`) for the active pool seen in
   step 4 (ids: Ancient 47, Anubis 48, Cache 29, Dust2 31, Inferno 33, Mirage 32, Nuke 34, Overpass 40,
   Train 35, Vertigo 46).
7. `node scripts/cs-hltv-ingest.js $D` → must print `"errors": []`. Recapture any file listed.
8. Close the tab. Check `GET /api/cs-week-matches` lists the kept matches. Report pages, minutes, kept/dropped.

Reference run (2026-12-11): 13 matches kept, 15 teams, 82 team-map + 7 map-side pages, ~115 pages, ~30 min,
ingest `errors: []`.

## After the veto (one match)

In a tab with the snippet installed: `/matches/<id>/<slug>` → kind `match` → pack → unpack into the **original**
collection folder `$D` (overwrites `match-<id>.json`; the stats window stays the same) → step 7. The CS Lab then
shows the real veto and pre-selects the played maps.

## Settle run (rounds markets, cheap)

Settles CS `handicap_rounds_mapN` / `total_rounds_mapN` shadow tips: their per-map rounds come only from
`hltv_map_results` (`lib/cs-per-map-ingest`), and the weekly run reads a team only when it plays next week.

1. `node scripts/cs-hltv-targets.js --settle` → `teams` (one per finished match a pending rounds tip waits on).
   Empty `teams` → stop, nothing to do (no tab opened). Teams in `unknown` were never seen on HLTV: skip them.
2. `D=data/hltv/settle/<today>`; setup steps 3–4 above (tab + snippet).
3. One batch: `/stats/teams/matches/<id>/<slug>?startDate=<historyStart>&endDate=<today>` (kind `team-matches`)
   per team, ≤7 per batch → pack (small: read in 950-char slices) → unpack into `$D` → `node scripts/cs-hltv-ingest.js $D`.
4. Close the tab. The bot's `cs_permap_ingest` cron (30 min) fills `result_meta_json` and the tips settle.
   Report pages and how many matches got maps.

## Notes

- Packing: whole lines equal to a `DICT` label become `~N`, map links lose their `/stats/teams/map/` prefix
  (~60% of raw size), and every non-ASCII char is sent as `\uXXXX` (match pages carry NBSP and `·`, which
  get swapped silently when transcribed — the checksum caught it on the first live test). `DICT` lives only in `scripts/cs-hltv-unpack.js` and the snippet is generated from it —
  append new labels at the end, never reorder.
- `match` captures keep only the first 2 `/team/` links + first `/events/` link (the sidebar adds 100+ teams the
  parser ignores) and cut at `\nWatch(` or `\nWatch\n` (BO1/TBA pages).
