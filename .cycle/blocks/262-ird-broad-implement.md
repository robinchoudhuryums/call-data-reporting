---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- IRV-1 | Individual Report's "% answered" goal line used the company target, not the department's own
- IRV-2 | Default dates: From taken from today's month, To from the latest data, so early in a month From was after To
- IRV-3 | A saved named range reopened over the dates of the last visit; picking a range left the Active / No activity groups and the comparison hint on the old dates
- IRV-4 | "Team 0:03:29" cut off at every width, all five team figures at 1000 px and narrower
- Review wording and hygiene: excluded-pill tooltip, comparison choice, talk-time chart title, help topic, file header; Yesterday / This week / Last week presets; charts at the screen's own sharpness; both endpoints on the allowlist gate (A-1)
New capabilities (G/ST): IRD-1 | "Direct calls" section in the Individual Report: totals (colleagues / outside; answered / missed / busy), monthly trend, time of day, calls with colleagues, each call
Files modified: IndividualDirect.gs (new), AgentDay.gs, IndividualReport.gs, script-6-ir.html, dashboard.html, styles.html; tests/unit/individual-direct.test.js (new), cross-file-pins, reader-contracts, dial-in-guard, window-clamp; tools/ui-harness (gen-payloads, build-harness, drive-smoke, ci.mjs); docs (per-call-capture, client-ui-conventions, regression-scenarios S82, operator-state #90 / #99, invariants INV-69, architecture, fix-history, module-dependencies), tests/README.md, CLAUDE.md

CHANGES:
IRD-1 | IndividualDirect.gs, script-6-ir.html, dashboard.html, styles.html | getIndividualDirect: its own uncached request; direct_call_history (sheet fallback, disclosed) for totals and trend, direct_calls for one agent's call-by-call half; roster names only; no number, dial-in, hash or call id returned
IRD-1 | AgentDay.gs | the main-line read moved into agentDayMainLines_, shared; behaviour unchanged
IRV-1..4 and review items | script-6-ir.html, dashboard.html, styles.html, IndividualReport.gs | as above

TEST RESULTS: PASSED. node --test: 3,850 pass, 0 fail, 1 skipped (before this change 3,834 pass). lint:gas, INV-16 guard, module-deps clean. Rendered-UI gate: 20 of 20 runs, exit 0 (admin smoke driver 132 -> 139 checks). Planted faults: 18 of 18 caught. Not verified: nothing was run against the live database or the deployed app; S11 / S12 / S13 / S16 / S82 not walked live. The project's /verify declines in the session that did the work.
REGRESSION RISKS: opening the Individual Report now makes a second request (one Neon connection, one query; two or three for one agent). A failed one leaves the rest of the report untouched. The team-figure wrap also applies to other tiles built from .ds-kpi__compare.
INVARIANTS AT RISK: None broken. INV-69: the call list's 731-day cap passes the per-call retention horizon, so it names the earliest day held (noted in the entry). INV-01 (read-only), INV-02, INV-04, INV-58, INV-62, INV-63, INV-65 checked.
NET SCORE: 4 - 0 = 4 (IRV-1..4 are visible in normal use; IRV-2 only in the first days of a month, next on 1 January. IRD-1 is new capability, not counted.)

OPERATOR ACTIONS / DEPLOY:
- None new. Direct figures before the last rebuild follow the older credit rules (Operator State #90) | BLOCKS DEPLOY: N
Deploy: Department Dashboard only: scripts/deploy.sh .

FOLLOW-ON ITEMS:
- FO-262-66 | IndividualReport.gs / script-6-ir.html -- the report has no outbound calls section; outbound per person exists only per day (agent panel) or per department | -> roadmap
- FO-262-67 | IndividualReport.gs meta.agents -- "Showing:" lists a picked person who has no rows and so no card, with nothing saying why | -> next audit
- FO-262-68 | IndividualDirect.gs -- no comparison with an earlier period for direct calls (the monthly trend stands in for it) | -> roadmap

DOCUMENTATION UPDATES NEEDED:
- None (done in this change)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
