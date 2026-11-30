---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F16 (filed VP-1) — the admin's "include exception days" switch no longer carries into a View-as manager preview
- F17 (filed VP-2) — in a View-as preview the raw call-id chip and the agent panel's Direct tab follow the previewed (manager) role
- F18 (filed VP-3) — an open agent panel re-opens when its row now belongs to another department
- F19 (filed VP-4) — the missed section's stale-reply key carries the include switch
- F20 (filed VP-5) — partial-day suggestions are cleared on a department change; "Mark all shown" refuses another department's suggestions
- F21 (filed VP-5) — a failed Partial Days editor open clears its tables and offers Retry (adminInitError_)
- F22 (filed VP-6) — the Inbound / Direct run buttons capture their idle label once
- F25 (filed VP-7; was FO-260-1) — the "queues with no calls" fold starts closed for a new department or window
- F26 (filed VP-8; was FO-260-2) — the queue chart's partial-month marks are paired with the team trend's by month label, not by equal length
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/script-2-chrome.html (isAdminView_), script-1-core.html (excIncludeOn_), script-5-dept.html (parentIdBadge, the missed request key), script-10-escalations.html (apDayHtml_ Direct tab, apReattach_), script-7-admin.html (pdSuggestDeptChanged_, pdSuggestMarkAll_ guard, pdEditorClear_, pdEditorLoad_), script-9-inbound-direct.html (both run buttons), script-8-insights.html (insRenderQueueHealth_ scope key, insPartialByLabel_)
- tests/unit/client-dead-ends.test.js (F16-F22, F25), insights-partial-month.test.js (F26 behavioural + the updated pin), insights-report.test.js and direct-calls-capture.test.js (pins updated to the new text)
- docs/fix-history.md (VP-1..VP-8)

Fix codes: scan F16 / F17 / F18 / F19 / F20+F21 / F22 / F25 / F26 are filed as VP-1..VP-8 (bare `F#` collides with the Neon family).

CHANGES:
F16 / VP-1 | script-2-chrome.html, script-1-core.html | New `isAdminView_()` = `USER.role === 'admin'` and no `viewAsDept_`, beside `isAllDeptViewer_`. `excIncludeOn_` returns `EXC_INCLUDE_ === true && isAdminView_()`, so `excReq_` sends no include flag and the note renders the manager's wording during a preview; `applyViewAs_`'s existing `refresh()` re-requests; leaving the preview restores the admin's setting.
F17 / VP-2 | script-5-dept.html, script-10-escalations.html | `parentIdBadge` shows the raw id chip + copy only when `isAdminView_()`; `apDayHtml_`'s `showDirect = !!meta.directSource && isAdminView_()`.
F18 / VP-3 | script-10-escalations.html | `apReattach_` reads the row's department (`data-dept`, else the page's) and re-opens the panel when it differs from `AP_.dept`, as it already did for a changed window.
F19 / VP-4 | script-5-dept.html | `deptMissedReqKey` = dept|from|to|(include ? 'x' : '').
F20 / VP-5 | script-7-admin.html | The `pd-dept` change listener is `pdSuggestDeptChanged_`: suggestions read for another department are dropped (state, table, status) before `pdSuggestScope_`; `pdSuggestMarkAll_` refuses with a message if the selected department differs from `PD_STATE_.suggestDept`.
F21 / VP-5 | script-7-admin.html | `pdEditorLoad_`'s failure runs `pdEditorClear_()` (state, marks, suggestions, reviewed, unreadable note) then `adminInitError_('pd-status', err, pdEditorLoad_)`.
F22 / VP-6 | script-9-inbound-direct.html | Both run functions: `if (!gen.dataset.idleLabel) gen.dataset.idleLabel = gen.textContent; const prev = gen.dataset.idleLabel;`.
F25 / VP-7 | script-8-insights.html | `insRenderQueueHealth_(qh, scopeKey)`; the caller passes department|from|to from `data.meta`; a changed key removes `is-empty-open` before the fold row is drawn; the same key keeps it.
F26 / VP-8 | script-8-insights.html | New PURE `insPartialByLabel_(labels, teamLabels, teamPartial)`; the queue chart marks `insPartialByLabel_(labels, data.trendData.labels, insPartialForData_(data))`; an unknown label marks nothing; the equal-length guard (and the unused `teamMonths`) is gone.
Tests | client-dead-ends.test.js | isAdminView_ behaviour (admin, previewing, manager, ALL manager, none) + its three readers; apReattach_'s dept re-open; the missed key; the department-change handler, the Mark-all refusal, the failed-open clear + Retry; both run buttons; the fold's scope reset.
Tests | insights-partial-month.test.js | F26 behaviour: same label marked, a shifted list marks the right month, an unknown month unmarks all, empty and no-team-marks cases; the wiring pin now names insPartialByLabel_ and refuses the equal-length test.
Bite-checks: 11 mutations, each turns its test red and is restored -- the helper, the include switch, the call-id chip, the Direct tab, the panel re-open, the missed key, the department listener, the Retry, the run button, the fold reset, the label pairing.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,242 tests, 3,241 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean (the new cross-fragment helper is declared); `module-deps.mjs --check` up to date; `npm run ci:ui` (CI=true) -- see the STATE entry for the result. Three failures on the first full run, all source pins matching the OLD text (`showDirect = !!meta.directSource;`, and twice the queue chart's equal-length guard); each was updated to the new rule, not loosened.
Regression scenarios: S56 (agent panel), S68 (exception days incl. the admin switch), S73 (partial days), S37 / S61 (Insights queue health), S38 / S67 (Inbound / Direct run buttons), and a View-as walk of My Department -- NOT APPLICABLE here (they need the live deployment); walk after the deploy.

REGRESSION RISKS:
- VP-3: a panel whose agent moves to a different row of a combined view (fewer rows after a re-render) re-opens instead of re-attaching -- one extra fetch, same figures.
- VP-1: an admin who previews a manager and leaves sees their include setting return; reports loaded during the preview are re-requested by applyViewAs_'s refresh, as before.
- VP-7: the fold now closes when the window changes; a viewer who kept it open across windows has to open it again (intended).

INVARIANTS AT RISK:
- INV-39 / the View-as contract — strengthened: the preview now hides the last three admin-only client details it showed. Server authorization is unchanged (the real admin is still entitled).
- INV-01 — no server change.
None violated.

REFLECT:
- VP-1 (F16): (a) NO evidence (needs the include switch on, then a preview). (b) NO.
- VP-2 (F17): (a) NO evidence (an admin previewing a manager on a page with call ids / the panel's Direct tab). (b) NO.
- VP-3 (F18): (a) NO evidence (an open panel across a department switch, two-roster agent, QUEUE_SPLIT_SCOPE=dept). (b) NO.
- VP-4 (F19): (a) NO (a fast toggle). (b) NO.
- VP-5 (F20/F21): (a) NO evidence. (b) NO.
- VP-6 (F22): (a) NO (latent; needs a run started during a run). (b) NO.
- VP-7 (F25): (a) YES, likely -- any viewer who opened the fold and switched department in the same session saw it open (a UX leak, no misstatement). (b) NO.
- VP-8 (F26): (a) NO (latent; both lists come from the same months today). (b) NO.
Tally: 1 production fix − 0 new failure modes = 1.

NET SCORE: 1 − 0 = 1

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
None. (FO-261-5 -- the picker init ignoring the admin's include switch -- was planned beside F16 but is not in Batch 7's scope; it stays open for `/broad-implement FO-261-5`. FO-260-1 / FO-260-2 are closed as F25 / F26.)

DOCUMENTATION UPDATES NEEDED:
- None beyond fix-history VP-1..VP-8. /sync-docs may want docs/client-ui-conventions.md's View-as notes to name `isAdminView_()` as the gate for admin-only detail inside a shared view.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
