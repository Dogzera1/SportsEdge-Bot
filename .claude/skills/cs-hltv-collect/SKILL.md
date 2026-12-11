---
name: cs-hltv-collect
description: Weekly HLTV collection for the CS Lab analysis environment (/edge → CS Lab). Use when the user asks to collect/refresh HLTV CS data, "coleta HLTV", "atualizar CS Lab", or to refresh one match after the veto.
---

# Coleta semanal HLTV → CS Lab

Captures HLTV pages with Claude in Chrome, saves raw JSON to `data/hltv/<YYYY-MM-DD>/` (gitignored),
then `scripts/cs-hltv-ingest.js` parses and writes the `hltv_*` tables. Display-only data.

## Rules (non-negotiable)

- **One tab, one page at a time, wait 3–6 s between pages.** No parallel tabs, no bursts.
- **Captcha / "verify you are human" / any challenge that asks for a click → STOP.** Tell the user and
  wait. Never try to solve or bypass it.
- Never commit anything under `data/`. Close the tab at the end.
- Stats window: **last 3 months** — `startDate` = collection day − 3 months, `endDate` = collection day.

## Before starting

1. Local server running (`node start.js` or `npm run server`) — the targets step reads `/cs-matches`.
2. `D=data/hltv/<today>`; create the folder.
3. Load Chrome tools in one ToolSearch (tabs_context_mcp, tabs_create_mcp, navigate, javascript_tool,
   computer, tabs_close_mcp) and open a new tab.

## Capture snippet

On every page, after it loads, run with `javascript_tool` (set `KIND` first) and save the returned object
with the Write tool as `$D/<kind>-<id>.json` (`id` = match id, team id, `<mapId>-<teamId>` or map id):

```js
const KIND = 'team-maps'; // matches | match | team-maps | team-map | map-side
const root = document.querySelector('.contentCol') || document.body;
const unixEl = document.querySelector('.timeAndEvent [data-unix], .match-page [data-unix]');
({
  kind: KIND,
  url: location.pathname,
  capturedAt: new Date().toISOString(),
  meta: unixEl ? { unix: Number(unixEl.getAttribute('data-unix')) } : undefined,
  text: root.innerText,
  links: [...root.querySelectorAll('a[href]')]
    .map(a => ({ text: a.innerText.trim(), href: (a.getAttribute('href') || '').split('?')[0] }))
    .filter(l => /^\/(matches|team|events|stats)\//.test(l.href)),
})
```

`url` must be the pathname only (the parser reads ids from it; query strings are dropped).

## Order

1. `https://www.hltv.org/matches` → capture `matches` (`$D/matches-list.json`).
   Upcoming match ids = links `/matches/<id>/<slug>`. Keep those starting within 7 days (date headers
   on the page); skip obvious showmatches.
2. Each upcoming match page `/matches/<id>/<slug>` → capture `match` (`$D/match-<id>.json`).
3. `node scripts/cs-hltv-targets.js $D` → `keep` (matches with Pinnacle or auge odds) and `teams`.
   Matches in `drop` are not collected further (their `match-*.json` may stay; ingest is harmless).
4. For each team in `teams`:
   - `/stats/teams/maps/<teamId>/<slug>?startDate=<S>&endDate=<E>` → `team-maps` (`$D/team-maps-<teamId>.json`)
   - for each map in that page's pool (map links `/stats/teams/map/<mapId>/<teamId>/<slug>`), open it with the
     same `?startDate&endDate` → `team-map` (`$D/team-map-<mapId>-<teamId>.json`)
5. For each active-duty map (ids: Ancient 47, Anubis 48, Dust2 31, Inferno 33, Mirage 32, Nuke 34,
   Overpass 40, Train 35, Vertigo 46, Cache 29 — use the current pool):
   `/stats/maps/map/<mapId>/<Name>?startDate=<S>&endDate=<E>` → `map-side` (`$D/map-side-<mapId>.json`)
6. `node scripts/cs-hltv-ingest.js $D` → must print `"errors": []`. Fix/recapture any file listed.
7. Open `/edge` → CS Lab and check the week list. Report pages captured, minutes, kept/dropped matches.

## After the veto (one match)

Recapture only `/matches/<id>/<slug>` as `$D/match-<id>.json` (overwrite; `$D` = the original collection
folder so the stats window stays the same) and run step 6. The CS Lab then shows the real veto and
pre-selects the played maps.
