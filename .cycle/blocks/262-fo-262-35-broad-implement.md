---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-35 (QSV-5; owner decision 2026-12-24, "Add the note") — after QSV-2 a narrowed current figure could sit beside an earlier period counted over all queues with nothing on screen saying so. My Department, the Individual Report and Insights now say it.
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/Data.gs
- apps-script/department-dashboard/IndividualReport.gs
- apps-script/department-dashboard/InsightsReport.gs
- apps-script/department-dashboard/script-1-core.html
- apps-script/department-dashboard/script-5-dept.html
- apps-script/department-dashboard/script-6-ir.html
- apps-script/department-dashboard/script-8-insights.html
- apps-script/department-dashboard/dashboard.html
- apps-script/department-dashboard/styles.html
- tools/ui-harness/build-harness.js, tools/ui-harness/drive-exceptions.js
- tests/unit/queue-split.test.js, tests/unit/manager-numbers.test.js
- docs/client-ui-conventions.md, docs/fix-history.md, docs/operator-state.md (#41), docs/regression-scenarios.md (S80), docs/module-dependencies.md (regenerated), tests/README.md

CHANGES:
FO-262-35 | Data.gs | New pure `qsMixedBasis_(info)`: from the narrowing helper's verdicts, `{ prior, months }` only when the SHOWN window stayed narrowed (or quiet) while the prior window or a trend month fell open on its own evidence; null otherwise, including when the shown window itself fell open (everything is then all-queue together). `computeSummary_`'s `meta.queueSplitPriorFellOpen` now follows this rule (it was true in the consistent all-queue case too); the combined view adds `meta.queueSplitPriorFellOpenDepts` naming the departments affected.
FO-262-35 | IndividualReport.gs, InsightsReport.gs | `meta.queueSplitAllQueue = { prior, months }` when mixed; absent otherwise.
FO-262-35 | script-1-core.html | New pure `qsBasisNoteText_({ depts, prior, months, admin })` — the earlier period by date, the department(s) by name, the trend months, and for an admin where to fix it — plus `qsBasisNoteRender_`, `qsBasisNoteUpsert_`, `qsBasisInfoFromMeta_`.
FO-262-35 | script-5-dept.html, dashboard.html, script-6-ir.html, script-8-insights.html, styles.html | `#dept-qs-note` under My Department's exception-day note; the same note upserted into the Individual Report's and Insights' results; a caution-edged `.qs-basis-note` style, hidden with the other page notes while the Insights brief shows.
FO-262-35 | tests, harness | queue-split.test.js +1, manager-numbers.test.js +3 (the rule, the three payloads, the wording); a harness flag (`window.__QS_MIXED__`) and six rendered checks in drive-exceptions.js (manager and admin).

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,690 tests, 3,689 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean; `npm run ci:ui` all stages passed. Bite checks: 15 of 15 mutations turn the named test red (a sixteenth mutated a redundant guard with no behaviour of its own). Regression Scenarios: NOT walked — S80's rename step needs a real renamed queue on the deployed dashboard.
REGRESSION RISKS:
- `meta.queueSplitPriorFellOpen` is now absent when the shown window fell open (it was true). Nothing read it before this change.
- The fixtures never mix bases, so the rendered checks rely on a harness flag that adds the server's signal to real payloads; the server signal itself is tested separately on real row sets.
- While the Insights brief shows, the Insights region's copy of the note is hidden (like the exception-day note there), so the trend-month sentence is not on screen in that view; My Department's own note still covers the comparison.
INVARIANTS AT RISK: None. INV-30: the two new meta fields change the cached payloads' shape, and those keys were already re-keyed by `queueSplitCacheTag_` (`dept-q2`) in the same undeployed batch. INV-66 (a correction is not an error): the note uses the caution edge and `role="status"`, not the error tone.
NET SCORE: 0 − 0 = 0 (fired in production this month: NO — it needs a renamed queue, the case QSV-2 introduced handling for; new failure mode: NO.)

OPERATOR ACTIONS / DEPLOY:
- None beyond Batch 3's (deploy the dashboard; keep old raw queue names in "Inbound queue aliases" at the cutover). | BLOCKS DEPLOY: N
Deploy: Department Dashboard — `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy).

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-38 | script-8-insights.html / styles.html: while the Insights brief shows, the region's note is hidden, so a mixed TREND month is not said on screen in that view (the comparison is, by My Department's note) | → next audit

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote (client-ui-conventions "A second page note", fix-history QSV-5, operator-state #41, S80, tests/README.md).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
