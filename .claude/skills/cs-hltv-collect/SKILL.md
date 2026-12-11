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

`javascript_tool` output is cut at ~1 KB, so a whole page never comes back. Each capture keeps only
the section the parser reads (validated on real pages 2026-12-10). On every page, after it loads, run
(set `KIND` first):

```js
const KIND = 'team-maps'; // matches | match | team-maps | team-map | map-side
const root = document.querySelector('.contentCol') || document.body;
const full = root.innerText.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n');
const cut = (a, b) => { const i = a instanceof RegExp ? full.search(a) : full.indexOf(a);
  const j = b ? full.indexOf(b, i + 1) : -1; return full.slice(Math.max(0, i), j > i ? j : undefined); };
const SECTION = {
  matches: () => '',
  match: () => cut('', '\nWatch('),                          // header, veto/simulation, "Best of"
  'team-maps': () => cut('Map overview', 'TEAM CONTEXT')
    .replace(/\n(Biggest win|Biggest defeat|Total rounds)\n[^\n]*/g, ''),
  'team-map': () => cut(/[^\n]* raw stats\n/, 'Side breakdown'),
  'map-side': () => cut('Counter-Terrorist stats', 'MR12'),
};
const unixEl = document.querySelector('.timeAndEvent [data-unix]');
const LINKS = { matches: /^\/matches\/\d+\//, match: /^\/(team|events)\//, 'team-maps': /^\/stats\/teams\/map\/\d+\// };
const byHref = new Map(); // first non-empty text per href (logo-only anchors have no text)
for (const a of root.querySelectorAll('a[href]')) {
  const href = (a.getAttribute('href') || '').split('?')[0];
  if (LINKS[KIND] && LINKS[KIND].test(href) && !byHref.get(href)) byHref.set(href, a.innerText.trim());
}
const links = [...byHref].map(([href, text]) => ({ text, href }));
window.__cap = JSON.stringify({ kind: KIND, url: location.pathname, capturedAt: new Date().toISOString(),
  meta: KIND === 'match' && unixEl ? { unix: Number(unixEl.getAttribute('data-unix')) } : undefined,
  text: SECTION[KIND](), links });
window.__cap.length
```

Then read it back in slices — `window.__cap.slice(0, 900)`, `window.__cap.slice(900, 1800)`, … until
empty — join the slices exactly and save with the Write tool as `$D/<kind>-<id>.json` (`id` = match id,
team id, `<mapId>-<teamId>` or map id). For `matches`, skip the file: read
`JSON.parse(window.__cap).links.map(l => l.href.slice(9)).join(' ')` (`<id>/<slug>` pairs, in slices) and
open the match pages from it — only `match-*.json` files feed the targets and ingest steps.

`url` is the pathname only (the parser reads ids from it). Real sizes: match ≈0.5 KB, team-maps ≈1.5 KB,
team-map ≈0.5 KB, map-side ≈0.5 KB.

## Order

1. `https://www.hltv.org/matches` → capture `matches` (no file, see above) → `<id>/<slug>` list.
   Pre-filter BEFORE opening any match page (keeps HLTV volume low):
   `node scripts/cs-hltv-targets.js --prefilter "<id>/<slug> <id>/<slug> ..."` → prints only the slugs whose
   two teams are on Pinnacle or auge right now.
2. Each pre-filtered match page `/matches/<id>/<slug>` → capture `match` (`$D/match-<id>.json`).
   Skip TBD/TBA matches (no two team links) — they are not collectable yet.
3. `node scripts/cs-hltv-targets.js $D` → `keep` (next 7 days, Pinnacle or auge odds) and `teams`.
   Dropped matches are moved to `$D/dropped/` so ingest never lists them.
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
