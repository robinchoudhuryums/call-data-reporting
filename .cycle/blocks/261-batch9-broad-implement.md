---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-261-5 (filed PE-6) — the IR / Insights agent picker honours an admin's "include exception days" switch (both init calls send it; the server reads it)
- F14 (filed DR-1) — regression scenarios S46 and S47 agree: the agent-day view's outbound block is the one manager-visible outbound surface before the release
- F27 (filed DR-2) — INV-72 / INV-73 say what the escalation code does (the shared-field edit and delete-all reach removed copies; restore needs no one-copy check)
- F24 (filed DR-3) — Operator State #95 term (1) names the all-departments manager's company-wide reveal scope
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/IndividualReport.gs (getIndividualReportInit reads the switch), script-6-ir.html and script-8-insights.html (the four picker init calls through excReq_)
- tests/unit/exception-days.test.js (FO-261-5), tests/unit/client-reloads.test.js (the CCX-2 vm context gains an identity excReq_)
- docs/regression-scenarios.md (S46), docs/invariants.md (INV-72, INV-73), CLAUDE.md (the INV-72 / INV-73 index lines), docs/operator-state.md (#95 term 1), docs/fix-history.md (PE-6, DR-1..DR-3), docs/module-dependencies.md (regenerated)

Fix codes: FO-261-5 continues PE-2's family as PE-6; scans F14 / F27 / F24 are DR-1..DR-3 (bare `F#` collides with the Neon family; `DC-` is taken).

CHANGES:
FO-261-5 / PE-6 | IndividualReport.gs, script-6-ir.html, script-8-insights.html | `getIndividualReportInit` (which `getInsightsReportInit` delegates to) calls `setExceptionIncludeFromReq_(req)` after the dept gate, before `computeActiveAgentsInRange_` builds its key; the two IR and two Insights init calls send `excReq_({ department, from, to })` -- the flag only for an admin, never in a View-as preview (VP-1). No cache bump: `individual_active:v3` carries the include state through `reportFreshnessTag_` (`exceptionDaysTag_`'s `i`). The agent-day list's init (script-10, no window) is unchanged -- it never reaches the picker computation.
F14 / DR-1 | docs/regression-scenarios.md | S46's pre-release step and its "Fails if" name the gated surfaces (the direction switch, the Outbound summary / Callbacks sections, the tiles' outbound line, getOutboundReport) and the deliberate exception: the agent-day view shows the agent's own outbound calls to a manager (S47; AgentDay.gs has no vetting gate, confirmed).
F27 / DR-2 | docs/invariants.md, CLAUDE.md | INV-72: read-only to every PER-COPY write verb (`escAssertNotRemoved_`, which also refuses an edit started from a removed copy); the shared-field edit from a live copy and delete-all reach removed copies on purpose (ESC-L2 / ESC-D3). INV-73: the link and move verbs check it; restore makes no check and needs none -- the partial unique index covers removed rows, so a removed copy holds its slot. Both index lines updated.
F24 / DR-3 | docs/operator-state.md | #95 term (1): a multi-department manager reveals for each of their departments; an all-departments manager for every department, company view included (the shared outbound resolver's admin-style branch, confirmed in OutboundReport.gs) -- flagged as a decision before the #63 release.
Tests | exception-days.test.js | The REAL getIndividualReportInit over one outage day: an admin without the switch gets ['Anna'], with it ['Anna', 'Ben'], a manager asking for it ['Anna']; the four client init calls go through excReq_. Bite-checked both halves (server line removed; one client call unwrapped).

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,251 tests, 3,250 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; claude-md-split green (the INV index lines); `npm run ci:ui` (CI=true) -- see the STATE entry for the result. One failure on the first full run, caused by this session and fixed: client-reloads' CCX-2 test runs `insEnsureRoster` in its own vm context with no `excReq_` (a test double missing the new dependency; given an identity one).
Regression scenarios: S11 / S37 (IR / Insights pickers, with the admin include switch on and off), S68 (exception days) -- NOT APPLICABLE here (live deployment). S46 / S47 text changed, not their steps' behaviour.

REGRESSION RISKS:
- PE-6: an admin who includes exception days now sees the outage-only agents in the picker (intended); the picker re-keys on the switch, so its first open in each mode is a cold computation.

INVARIANTS AT RISK:
- INV-72 / INV-73 — reworded to match the code; no behaviour changed.
- INV-01 — no write path touched.
None violated.

REFLECT:
- PE-6 (FO-261-5): (a) NO evidence (an admin with the include switch on, opening a picker over an exception day). (b) NO.
- DR-1 / DR-2 / DR-3: documentation -- (a) NO (no runtime behaviour). (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-6 | CallbackWorklist.gs / OutboundReport.gs outboundResolveRequest_: once the #63 release lets managers reveal callback numbers, an all-departments (`ALL`) manager can reveal company-wide | → decision (owner: keep the allDepts breadth on the reveal, or restrict the reveal to explicitly assigned departments before flipping `CALLBACK_NUMBERS_MANAGERS`)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
