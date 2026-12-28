---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F1 (filed BRS-1) — the bulk run's Neon copy kept its whole state in one Script Property; past about 60 dates the save failed and the copy ended with no email, retry or Health row
- F5 (BRS-2) — the nightly prune deleted the Call_Legs tab of a date the Neon copy was still waiting on
- F11 (BRS-3) — the per-call writers stored agent names as received, under a success row, when the roster or alias read failed
- F25 (BRS-4) — without HMAC_SECRET, a force backfill that could not check which dates are mirrored wrote them anyway
- F19 (BRS-5) — "Finish Neon copy" read the queue before taking the lock
- F20 (BRS-6) — "Clear an empty date from Neon" treated a missing DQE sheet as "no rows for this date"
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-import/bulkNeonFinish.js
- apps-script/cdr-import/DeleteOldSheets.js
- apps-script/cdr-import/inboundCalls.js
- apps-script/cdr-import/outboundCalls.js
- apps-script/cdr-import/directCallMetrics.js
- apps-script/cdr-import/propRegistry.js
- apps-script/department-dashboard/SystemHealth.gs (one list entry; see CHANGES)
- tests/harness/shim.js
- tests/unit/bulk-neon-finish.test.js, split-multi-day.test.js, outbound-calls.test.js, capture-rules.test.js
- docs/invariants.md (INV-44), docs/neon-layer.md, docs/operator-state.md (#43, #56), docs/fix-history.md, tests/README.md

CHANGES:
F1 / BRS-1 | bulkNeonFinish.js, propRegistry.js, shim.js | The queue is stored across BULK_NEON_PENDING, BULK_NEON_PENDING_2, ... when it outgrows one value (one setProperties call; a small state keeps the old plain-JSON format, so an in-flight queue reads as before). Results are emailed in parts of 150 dates and dropped from the state; each step's error text is capped at 300 characters. A stored queue that cannot be read now throws instead of reading as empty. A save that fails, or any unexpected error, stops the pass with an email ("Bulk Neon copy stopped") and no reschedule. Every outcome — done, done with failed dates, stopped, gave up on an unreachable Neon, failed dates dropped by hand — logs a `bulkNeonCopy` Pipeline Health row. The registry accepts the numbered overflow keys; the harness fake gained setProperties with the same size limits.
F5 / BRS-2 | DeleteOldSheets.js | `retentionOwedIsos_` includes every date queued or failed in the bulk Neon copy, and the split-tab branch checks the same list before the split's own rule. A queue that cannot be read keeps the tab and fails the row. The row's note names the bulk copy among the reasons a tab is kept.
F11 / BRS-3 | inboundCalls.js, directCallMetrics.js, SystemHealth.gs | `icNoteRosterFailure_` logs one failure-only `perCall:roster` Pipeline Health row per execution when the inbound / outbound or Direct canonicaliser could not read the roster or the alias sheet. The dashboard file is touched because a failure-only step that is not on `HEALTH_FAILURE_ONLY_STEPS_` never ages out of the Health page (system-health.test.js also requires INV-44 to name it).
F25 / BRS-4 | inboundCalls.js, outboundCalls.js | The guard's mirrored-dates read is strict: Neon unreachable stops the run as unreachable, a failed read refuses every date by name, a missing table is a known "none". The non-strict read used elsewhere is unchanged.
F19 / BRS-5 | bulkNeonFinish.js | `finishBulkNeonMirror` takes the lock, then reads the queue.
F20 / BRS-6 | bulkNeonFinish.js | `clearEmptyDqeDateFromNeon` refuses when DQE Historical Data is missing or holds no rows.

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3504 tests, 3502 pass, 0 fail, 2 skipped (the same 2 as before the change; baseline was 3487). 17 new tests. INV-16 duplicated-files guard in sync; `module-deps --check` up to date; `npm run lint:gas` clean. Each of the six fixes was bite-checked with scripts/bite.sh (eight mutations, all turned the named test red). `npm run ci:ui` was not run: no client file or payload changed. Regression Scenarios S5 / S28 / S33 / S34 (CDR Import) need a deployed project and were NOT walked.
REGRESSION RISKS:
- A date that stays FAILED in the bulk Neon queue, or a queue held with BULK_HOLD_NEON and forgotten, now keeps its Call_Legs tab until it is retried, dropped or released. The tab is named in the nightly prune's row and the `bulkNeonCopy` row stays red, but it does use workbook cells (#62) until then.
- Do not roll cdr-import back to the previous version while a queue of more than about 60 dates is stored: the old code cannot read the split format, treats it as empty and deletes the first part.
- A stopped copy is reported twice: cdr-import's own email, and the dashboard's pipeline-failure watchdog on the `bulkNeonCopy` failure row.
- "Remove split tabs already rebuilt" (the manual menu item) still reads an unreadable queue as empty (FO-262-1).
INVARIANTS AT RISK: None. INV-44 gains two step names (`bulkNeonCopy`, `perCall:roster`) and its entry is updated; INV-16 files were not edited; INV-67 (the span read) and INV-71 are untouched.
NET SCORE: 2 − 1 = 1
(Would have fired this month: F1 and F5 — the owner's year-long re-import, NR-1 2026-12-17, is well past 60 dates, and a stalled or held copy is exactly when the prune reaches a split tab first. F11, F25, F19, F20: no. New failure mode: F5's fix keeps a tab for as long as its date stays failed or held — documented, visible, but new.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import before the next bulk run | BLOCKS DEPLOY: Y (the fix is not live until then)
- After the push, check whether the last long bulk run left dates queued: CDR Tools -> Bulk Export -> "Finish Neon copy for the last bulk run". It says "nothing is waiting" when the queue is empty. | BLOCKS DEPLOY: N
- Deploy the dashboard (one list entry in SystemHealth.gs). Without it a `perCall:roster` failure stays on the Health page for the whole 250-row window instead of ageing out after 4 days. | BLOCKS DEPLOY: N
Deploy:
CDR Import: `cd apps-script/cdr-import && clasp push -f` (or `scripts/deploy.sh apps-script/cdr-import`)
Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from the repo root, then Deploy -> Manage deployments -> New version)

(Not complete in production until blocking operator actions are done AND
the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-1 | cdr-import splitMultiDay.js removeRebuiltSplitTabs — it reads the bulk Neon queue through `bulkNeonPendingDates_`, which returns empty when the queue cannot be read, so the manual removal can still delete a tab the copy needs; make it refuse like the prune | → this cycle (Batch 1b)
- FO-262-2 | cdr-import bulkNeonFinish.js bulkNeonQueueDates_ — a queue held with BULK_HOLD_NEON logs no Pipeline Health row, so nothing on Health says dates are waiting for a person | → this cycle (Expansion H1, the history status view)
- FO-262-3 | dashboard PipelineWatch.gs — a stopped bulk copy sends two emails (cdr-import's and the watchdog's) | → won't do (two emails for a rare stop is cheaper than a special case in the watchdog)

DOCUMENTATION UPDATES NEEDED:
- None outstanding: INV-44, docs/neon-layer.md, Operator State #43 and #56, docs/fix-history.md (`BRS-1..6`) and tests/README.md were updated in the same commit. CLAUDE.md was not changed (it is about 1.4 KB under its warning line).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
