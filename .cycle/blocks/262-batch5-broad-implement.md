---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F40 (MFC-1) — the Escalations "Mark resolved" checkbox did nothing; "Save resolution" always closed the escalation while its tooltip said to tick the box. Owner pick (2026-12-24): remove the checkbox.
- F7 (MFC-2) — the Insights "Compare against" row marked hidden was drawn on the fallback form.
- F41 (MFC-3) — a failed Start, Delete or Remove-department on an escalation showed no message.
- F9 (MFC-4) — "Open report" on the Team Direct Calls panel opened an admin-only modal for managers, on their landing department.
- F10 (MFC-5) — a failed Insights run left the previous department's brief on screen.
- F46 (MFC-6) — the weekly / monthly Insights-format digest link carried a comparison the page ignores.
- F43 (MFC-7) — the Insights region could not be reopened from its own toggle while the brief showed.
- F42 (MFC-8) — saving a pause or a brief release on Health did not update the admin's own session.
- F23 (MFC-9) — the "Re-send a missed email" console erased its own result, and a manual queue-report send was not recorded.
- F60 (MFC-10) — the Overview's saved snapshot was painted outside any try, was not version-keyed and never expired.
- FO-261-4 (MFC-11) — the Individual Report's comparison preview ignored one-department exception days the server uses.
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/script-10-escalations.html
- apps-script/department-dashboard/script-8-insights.html
- apps-script/department-dashboard/script-5-dept.html
- apps-script/department-dashboard/script-9-inbound-direct.html
- apps-script/department-dashboard/script-7-admin.html
- apps-script/department-dashboard/script-3-overview.html
- apps-script/department-dashboard/script-1-core.html
- apps-script/department-dashboard/script-6-ir.html
- apps-script/department-dashboard/styles.html
- apps-script/department-dashboard/dashboard.html
- apps-script/department-dashboard/Digest.gs
- apps-script/department-dashboard/QueueReportEmail.gs
- apps-script/department-dashboard/Code.gs
- apps-script/department-dashboard/Util.gs
- tools/ui-harness/build-harness.js, drive-admin.js, drive-brief-release.js, drive-deptoutbound.js
- tests/unit/manager-client-fixes.test.js (new), queue-report.test.js, digest-insights.test.js, brief-accordion.test.js, brief-release.test.js
- docs/fix-history.md, docs/operator-state.md (#12, #31, #99, #100), docs/regression-scenarios.md (S11, S23, S29, S45, S57, S61, S75), docs/client-ui-conventions.md, docs/module-dependencies.md (regenerated), tests/README.md

CHANGES:
F40 | script-10-escalations.html, styles.html | The checkbox and its style are removed. The "Save resolution" tooltip now says it saves what was done and closes the escalation, and points to "Save comment only" for a note that leaves it open. No button does anything new.
F7 | styles.html | `.ir-row[hidden] { display: none; }` — the row's own `display: grid` was beating the bare `hidden` attribute. The select stays in the page as the state the run reads (always the preceding period).
F41 | script-10-escalations.html, styles.html | Every card carries a `.esc-card-error` line outside every fold. `escRowError_` writes to the card's inner status span only while that span is on screen (`escRowErrorHidden_`: a closed `<details>` or a hidden ancestor inside the card); otherwise the message goes to the card line. Both are cleared on every call.
F9 | script-5-dept.html | `tdcOpenReport_` opens the Direct Calls modal only for an admin outside View-as, and only once the modal's department select really holds this page's department. Everyone else is switched to the Direct view of the agent table on this page, and the button reads "Show in the agent table" (`tdcOpenLabelSync_`, on every panel sync).
F10 | script-8-insights.html | New `insBriefDrop_` (sections home, then `insBriefHide_`) runs on both failure paths: the run's failure handler, after the last-good fallback and before the form shows, and the roster failure that cancels a pending run. The render's nothing-to-show branch shares `insBriefHide_`.
F46 | Digest.gs | `digestDeepLink_` no longer adds `mode=custom&pfrom&pto`; two stale comments rewritten. The email's own deltas are unchanged.
F43 | styles.html | The region's toggle is hidden only while the region is open (`.ins-region--brief[open] > .ins-region-summary`).
F42 | script-9-inbound-direct.html | New `healthSessionFlag_`: after a "Paused for managers" or "Released to managers" save, `window.__REPORTS_PAUSED__` / `USER.briefManagers` take what the server stored. The status lines say View-as shows it now.
F23 | script-7-admin.html, QueueReportEmail.gs | `alResendLoad_(keep)` carries a send's result through the table reload (and through a failed reload). `sendQcdAllDeptToSubscribers` records `Sent <date> to N subscribers (manual send by <admin>)` as the queue report's outcome when it claims the dedupe marker — the engine's target day, delivered. A send of any other date still writes nothing.
F60 | script-3-overview.html | The snapshot stores the build stamp and is painted only by the build that wrote it, within 7 days (`ovCacheUsable_`; an unusable one is deleted). `ovPaintCached_` wraps the paint: a throw drops the snapshot and the load carries on as if there were none.
FO-261-4 | Util.gs, Code.gs, dashboard.html, script-1-core.html, script-6-ir.html, build-harness.js | New `exceptionDaysByDeptFor_(user)` ships `window.__EXCEPTION_DAYS_DEPT__` — the one-department exception days of the viewer's own departments only. `isCompanyHolidayIso_` takes an optional department; `resolveComparisonWindow_` passes the run's (`irRunDept_`).

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,716 tests, 3,715 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean (93 files, 3 projects); `npm run ci:ui` all stages passed, including 12 new rendered checks (MFC-1, -2, -3, -4 ×2, -5, -7, -8, -10 ×2 and two existing checks updated). Bite checks: 34 of 34 mutations turn the named test red. Regression Scenarios: NOT walked — S11, S23, S29, S45, S57, S61, S75 each gained a step and need the deployed dashboard; nothing here has run in Apps Script.
REGRESSION RISKS:
- F60: the first Overview load after every stamped deploy shows the loading skeleton instead of an instant saved paint, once per viewer. A bare `clasp push` ships no stamp, so there the safe paint is the only guard.
- F23: Health's "Queue report — last outcome" can now read "Sent … (manual send by …)". On a day an admin covers a failed morning by hand the row reads healthy; an engine that fails every morning shows again the next day.
- F9: an admin inside View-as now gets the manager behaviour (the table's Direct view), not the modal.
- F10: a failed run on a manager's page (no brief) also re-applies the viewer's saved fold state, as every ordinary render already does.
- F40: a manager used to ticking the box will find it gone; the button behaves exactly as before.
- FO-261-4: the page now carries the viewer's departments' one-department exception dates (dates only, no reasons).
INVARIANTS AT RISK: None broken. Touched and re-checked: INV-01 (`sendQcdAllDeptToSubscribers` was already an admin-gated carve-out; the new write is a Script Property, not a sheet), INV-28 / INV-49 (the IR request still sends `priorMode`; only the preview changed, and it is pinned against `computePriorWindow_` per department), INV-39 (the snapshot still stores only the already-personalised payload, per viewer), INV-55 (no escalation verb changed), INV-45 (digest schema and cadence windows unchanged), INV-37 (no page-swap change), INV-66 (the kept re-send result stays in the neutral tone; only a failed reload turns it to the error tone).
NET SCORE: 3 − 1 = 2 (fired this month, YES: F40 — the tooltip was on every pending card; F41 — escalation writes fail while Neon is over its limit, and the message was hidden; F9 — every manager has had the panel's button since the 2026-12-14 release. Not confirmable, counted NO: F7, F10, F46, F43, F42, F23, F60, FO-261-4. New failure mode, YES: F23 — a manual send now repaints the engine's outcome row for that day, documented in Operator State #31.)

OPERATOR ACTIONS / DEPLOY:
- Deploy the dashboard with `scripts/deploy.sh` (not a bare `clasp push`), so the build stamp changes and old Overview snapshots are retired. | BLOCKS DEPLOY: N
- Tell escalation users that the "Mark resolved" checkbox is gone: "Save resolution" closes the escalation, "Save comment only" leaves it open. | BLOCKS DEPLOY: N
- Walk the new steps in S11, S23, S29, S45, S57, S61 and S75 after the deploy. | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-42 | styles.html + script-*.html: there is no global `[hidden]` rule, so `hidden` loses to any class that sets `display`. The static markup in dashboard.html is clean after MFC-2 (checked: `.ir-row` was the only such class), but markup the script fragments GENERATE with `hidden` was not swept | → next audit
- FO-262-43 | Digest.gs `digestInsightsPrior_`: the monthly Insights-format digest compares against the previous calendar month, while the page its button opens compares against the preceding same-workday window, so the two can show different changes. Choice: move the email to the page's window, or keep the calendar month and say so in the email | → decision
- FO-262-44 | Digest.gs `digestDeepLink_`: the link still carries `agents=<the whole roster>`, which the Insights page has ignored since CA-1 — a long URL for a large team, nothing more | → next audit
- FO-262-45 | script-9-inbound-direct.html `directCallEnsureDeptOptions_`: for a non-admin the Direct Calls modal's department select holds only the landing department, disabled. No manager can reach the modal today; if it is ever given to managers (#98 calls that an addition to the release), a sub-queue or multi-department manager would get the wrong department | → next audit
- FO-262-46 | script-8-insights.html `insResolvePriorRange_` / `insInitCompareMode_`: the year-ago and custom branches cannot be reached now that the row is really hidden; they and the select could be removed (F7 was a PROPOSE: the owner has not said to remove the control) | → decision

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote. Still pending from Batch 4: docs/invariants.md INV-16 does not list the `csrNameKeyer_` pair the guard compares (one line, for /sync-docs).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
