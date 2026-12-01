---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-9 — the admin "include exception days" switch now reaches the outbound report and its drills and the department-day abandons drill (owner 2026-12-01: extend to the interactive surfaces, emails excluded); the all-department queue report held back (FO-261-13)
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/OutboundReport.gs (getOutboundReport, getOutboundUncalled, getOutboundCalledBack, getOutboundDirectCallbacks, getOutboundDirectRepeats), InboundReport.gs (getDeptDayAbandons)
- apps-script/department-dashboard/script-1-core.html (excReqPage_, excPageKey_), script-8-insights.html (callbacks fetch + its two keys + the brief's lookup key, the day drill), script-9-inbound-direct.html (direct-line callbacks + its key, the four drills)
- tests/unit/exception-days-rest.test.js (3 tests), reader-contracts.test.js (six contracts flipped to `honoured`; the self-test's overstated example moved to the queue report), insights-brief.test.js (F20 key pins), brief-accordion.test.js + client-reloads.test.js (sandbox stand-ins for the two helpers), tests/README.md
- docs/operator-state.md (#81), docs/fix-history.md (FO-261-9), docs/module-dependencies.md (regenerated)

CHANGES:
FO-261-9 | OutboundReport.gs, InboundReport.gs | Each of the six RPCs calls `setExceptionIncludeFromReq_(req)` right after its request is resolved -- before its cache key (the cached two key on `reportFreshnessTag_`, which carries the `i` suffix while an admin includes) and before any read. A manager's flag is still ignored server-side.
FO-261-9 | script-1-core.html | `excReqPage_(req)` = `excReq_` except on the Overview (no switch there, and its tiles always leave exception days out); `excPageKey_()` is the matching memo-key suffix (`''` / `'|x'`).
FO-261-9 | script-8-insights.html, script-9-inbound-direct.html | The Insights callbacks fetch, direct-line callbacks and the four drills (uncalled, called back, two repeat drills) send it through `excReqPage_`; the department-day abandons drill through `excReq_`, as the missed lens beside it already did (with the switch on, that drill showed the day in one lens and not the other). Every memo key holding one of these answers carries `excPageKey_()` -- `insCbSync_`, `insCbRetry_`, `obDlSync_` and the Insights brief's callbacks lookup, which rebuilt that key by hand (insights-brief's F20 pin failed until it matched).
Tests | exception-days-rest.test.js | Server order (each RPC reads the switch before its cache key and first read; the outbound email and the queue report do not read it); the client helper on the dept page, the Overview and with the switch off; every wired call and memo key, and the Overview / queue-report calls left as they are. reader-contracts: six `include: 'honoured'` contracts (two-way checked against the code).
Bite-checks: 5 mutations, each turns its test red and is restored -- a removed server read (FO-261-9 test, and separately the registry), the Overview exclusion in excReqPage_, the obDlSync_ key suffix, the brief's key suffix.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,284 tests, 3,283 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) -- see the STATE entry for the result. Failures met on the way, all from this session: six client vm sandboxes lacked the two new helpers (stand-ins added); the F20 pin (a real defect of the change -- the brief's hand-built key -- fixed, pin updated to the new key); the ST2 self-test used getOutboundReport's old `not read` as its overstated example (moved to the queue report, which still does not read it).
Regression scenarios: S68 (exception days: left out everywhere, an admin can put it back) and S57 / S59 / S60 (outbound + callbacks + direct lines on My Department) -- NOT APPLICABLE here (live deployment); after the deploy, as an admin with an exception day in the window, press "Include them" on My Department and check the Callbacks, Direct lines and their drills follow, then open the Overview and check its callbacks section does not.

REGRESSION RISKS:
- FO-261-9: with the switch on, the Insights brief, callbacks and direct lines on My Department now quote figures WITH the exception day; the page's note says "INCLUDED", but the part notes under those sections only ever name excluded days, so they go quiet rather than say "included".
- FO-261-9: an admin's included outbound report is cached under its own key (the `i` suffix), a second 6 h copy while exception days exist.

INVARIANTS AT RISK:
- INV-30 — no aggregation rule changed; the include variant re-keys through `reportFreshnessTag_` as every honouring report already does, so no version bump.
- INV-01 — read-only RPCs; the switch is admin-only server-side.
- INV-39 — the Overview's payloads are untouched (the Overview never sends the switch).
None violated.

REFLECT:
- FO-261-9: (a) NO -- an admin-only comparison view that had to be switched on by hand; no manager figure changed. (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-13 | QCDReport.gs getQcdAllDepartments + script-11-qcd-boot.html: the all-department queue report leaves exception days out but shows NO note saying so, and does not read the include switch. Honouring the switch there would change its figures with nothing on the page to say so, so it was held back: it first needs `meta.exceptionDays` (per department -- a one-department day applies to that department's queues only) and the shared note with its switch | → this cycle (the owner already chose to extend the switch; this is the disclosure it needs first)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #81, fix-history FO-261-9, tests/README.md, the regenerated module map).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
