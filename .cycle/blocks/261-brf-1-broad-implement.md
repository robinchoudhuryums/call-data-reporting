---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-25 (as BRF-1, owner request 2026-12-11) -- release the Insights ranked brief to managers behind a switch: INSIGHTS_BRIEF_MANAGERS, set from the Health page, off by default
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/Config.gs (insightsBriefManagersEnabled_, PROP_REGISTRY_)
- apps-script/department-dashboard/Code.gs (envelope `briefManagers`)
- apps-script/department-dashboard/SystemHealth.gs (getInsightsBriefRelease / saveInsightsBriefRelease)
- apps-script/department-dashboard/script-8-insights.html (insBriefShownFor_, insBriefActive_, shading gate, insBriefTargetNoteTitle_)
- apps-script/department-dashboard/script-9-inbound-direct.html (Health "Released to managers" loader + save)
- apps-script/department-dashboard/dashboard.html (#ins-brief without data-admin-only; Health section)
- apps-script/department-dashboard/styles.html (headline hide rule without the View-as guard)
- tests/unit/brief-release.test.js (new), tests/unit/brief-accordion.test.js, tests/unit/insights-brief.test.js
- tools/ui-harness/build-harness.js ('brief' variant, two mocks), tools/ui-harness/ci.mjs, tools/ui-harness/drive-brief-release.js (new), tools/ui-harness/README.md
- CLAUDE.md (Operator State #100 index, the brief index line, the driver count), docs/operator-state.md (#100), docs/client-ui-conventions.md, docs/regression-scenarios.md (S61), docs/fix-history.md, docs/module-dependencies.md (regenerated), tests/README.md

CHANGES:
FO-261-25 / BRF-1 | Config.gs, Code.gs, SystemHealth.gs | Fail-closed reader `insightsBriefManagersEnabled_` (only "true" releases), registered operator config; the user envelope's `briefManagers` goes to admins AND managers (View-as needs it); admin-gated, locked, Logger-audited get/save RPCs (off deletes the property) -- a Script Property write like saveReportPauses, no sheet write (INV-01 untouched).
FO-261-25 / BRF-1 | script-8-insights.html, dashboard.html, styles.html | ONE rule, PURE `insBriefShownFor_(role, viewAsManager, released)`: admin -> !viewAs || released; manager -> released; else never. `insBriefActive_` reads the page through it, so insRenderBrief_, insReportLive_ and (new) the trend-point shading all follow it. #ins-brief drops data-admin-only; the headline hide rule drops its View-as guard (insRenderBrief_ removes .ins-has-brief whenever the brief is not shown). The Default-target chip's hover text follows isAdminView_() (`insBriefTargetNoteTitle_`).
FO-261-25 / BRF-1 | script-9-inbound-direct.html, dashboard.html | Health page "Released to managers" section: one checkbox + Save, loaded with the others (request token, an unsaved tick kept on reload, a load failure says so).
FO-261-25 / BRF-1 | tests + harness | brief-release.test.js: the truth table, the reader, the admin-only locked switch, the envelope, the four gates, the chip wording. Three older pins moved off "admin-only". Harness: a `brief` variant of both sites (`briefManagers: true`) and drive-brief-release.js (10 checks: the manager's brief + hidden headline + Team row on Team total + no unmocked calls; View-as keeps it; the Health switch reads ticked and withdraws). The default builds still prove the trial (drive-smoke, drive-crossstate).

TEST RESULTS: passed -- npm run ci 3,412 pass / 0 fail (INV-16 in sync; module-deps regenerated, up to date); npm run lint:gas clean; CI=true npm run ci:ui all stages passed (new driver 10/10). Bite-checked: a manager shown the brief without release, a reader accepting any value, and shading back on the role -> each fails its BRF-1 test.
REGRESSION RISKS: Off by default, so nothing changes until an admin ticks the switch. Once released, insReportLive_ is true for managers, so their dept page generates Insights even with the bottom region collapsed (one more getInsightsReport per dept / window, on the 6 h report cache) -- the brief needs that payload, as it already did for admins. Managers' saved fold layout is set aside while the brief shows (rows start collapsed each load), as #100 says.
INVARIANTS AT RISK: None -- INV-01 (no new sheet write; an admin-gated Script Property write like the RP-1 editor), INV-39 (no Overview field), INV-30 (no payload or cache-key change).
NET SCORE: 0 production fixes − 0 new failure modes = 0 (owner-requested release mechanism)

OPERATOR ACTIONS / DEPLOY:
- To release: Health page -> "Released to managers" -> tick "Insights brief" -> Save; managers see it on their next page load; walk S61's BRF-1 step | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-26 | tools/ui-harness drive-brief-release.js: the harness fixture's dept has its own answer target, so the "Default target" chip never renders there and its manager wording is pinned by brief-release.test.js only | -> next audit
---END BROAD SCAN IMPLEMENTATION SUMMARY---
