---
name: shadow-review
description: Periodic profit review of the shadow tips (ROI, CLV, calibration) broken down by sport × market × side × odd bucket, to decide what is ready for real money and what is leaking. Use when the user asks how the tips are doing, for the scheduled post-guard review (~2026-12-30), or before promoting any segment to real.
---

# Shadow review

Goal: find segments with evidence of edge, not an overall ROI. Follow P1 (granularity) and P2 (shadow
informs causes; blocks/caps only from real tips, `is_shadow=0 AND archived=0`).

1. Read the latest audit memory first (`project_profit_audit_*.md`, `project_tip_criteria_audit_*.md`)
   for the previous numbers and what changed since (anchor 2026-12-14, svs guards `49478b7` 2026-12-16).
2. Start from the standard eval (main checkout, Node 22 on PATH):
   `npm run eval -- --days 30` (add `--real-only` for real money, `--save-baseline` after the review so the
   next one diffs against it). It gives per-segment n, hit vs p, Brier, flat ROI and CLV vs the de-vigged
   Pinnacle close with 95% intervals, coverage reasons and a verdict. Use the steps below only to dig into
   a segment the eval flags.
   For digging: query `sportsedge.db` read-only with Node 22 (`~/tools/node22/node.exe`), settled tips only
   (`result IN ('win','loss')`, `archived = 0`), for each source:
   - `tips` — split model tips vs signal tips by `model_label` / match_id tag
     (`::softvssharp::`, `::livefair::`); the live-fair tips record the alert's minimum odd, so their
     EV is constant by design: judge them by realized ROI and CLV only.
   - `market_tips_shadow` — per sport × market × side.
   Since 2026-12-30 (`lib/auge-tip-gate.js`) a tip auge did not pay is study only (`$.auge.pickable = false` in
   `tip_context_json` / `meta_json`): the eval keeps it in `-study` segments; keep it apart when querying too.
   Columns — tips: `odds`, `ev`, `stake_reais`, `profit_reais`, `clv_pct`, `model_p_pick`, `confidence`,
   `is_live`, `sent_at`, `match_start_at`; market_tips_shadow: `market`, `side`, `line`, `odd`, `p_model`,
   `ev_pct`, `stake_units`, `profit_units`, `clv_pct`, `regime_tag`.
3. For each segment report n, hit rate vs mean predicted p, ROI, mean CLV, and a 95% interval for ROI
   (n < 30 → "insufficient", n < 20 → no decision at all).
4. Calibration: Brier and predicted-vs-realized per probability bucket; flag gaps > 10pp.
5. Compare with the previous review: did the svs football guards stop the bleeding? Did the anchor
   remove the EV inflation (declared EV vs realized ROI)?
6. Output: a short table of segments with candidate edge (positive ROI and CLV, n ≥ 30), segments
   leaking (cause hypothesis, not a block), and what needs more data. Any proposal to go real or to
   change stake/emission goes to the user for confirmation (money rule).
7. Save the numbers and decisions to a memory file and update MEMORY.md.

Useful endpoints (server on :3000): `/admin/risk-metrics?days=30`, `/shadow-readiness?groupBy=sport_market`,
`/admin/shadow-tier-divergence`, `/admin/mt-shadow-by-ev`.
