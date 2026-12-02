---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-261-2 — CLOSED by the owner's probe run (2026-12-02, 2026-11-30's data): TT-1 "partly reached", 1 of 615 answered calls; the other 8 of that shape carry no agent on either side of the leg, so no rule can credit them. Recorded in fix-history (TT-1) and Operator State #56; no code change.
New capabilities (G/ST):
- SPL-1 (owner request 2026-12-02, plan approved with option a) — split ONE sheet holding several days of the 8x8 call-legs export into the daily `Call_Legs_<date>` tabs the unchanged bulk path reads, queue Bulk Export, and remove the split tabs once the build ledger shows them rebuilt
Files modified:
- apps-script/cdr-import/splitMultiDay.js (NEW), importBulkCSVsFromDrive.js (writeCallLegsTab_ extracted from importCallLegsCsv_), CDR Tools.js (two Bulk Export menu items), propRegistry.js (SPLIT_TABS_CREATED)
- tests/unit/split-multi-day.test.js (NEW), tests/README.md
- CLAUDE.md (CDR Import subsystem file list), docs/operator-state.md (#56), docs/fix-history.md (SPL-1; TT-1's measurement)

CHANGES:
SPL-1 | splitMultiDay.js | `splitMultiDaySheet()` (menu): source = another spreadsheet's link/id or a tab in this workbook; CAP-3's `sourceLayoutProblem_` on the whole sheet (refused, nothing written); pure `splitPlan_` puts each CALL on its earliest dated leg's date (a call crossing midnight stays whole; a row without a call id on its own date; rows with no date and no dated call counted and left out); at most 31 days; pure `splitShortDays_` holds back a WEEKDAY at either END with < 50% of the median weekday's calls (needs 3 weekdays; weekends and mid-week never flagged), written only when typed in; a day whose tab already has data is never written but COMPARED (pure `splitCompareDay_`: legs missing / extra / first differing cell, keyed CALL_ID|LEG_ID); the summary dialog lists each day's decision; new tabs through `writeCallLegsTab_`, held from the prune 30 days (`retentionHoldTabs_`) and recorded in `SPLIT_TABS_CREATED`; then an offer to queue Bulk Export for exactly the written dates (refused, with the resume instruction, while a queue is in progress). Cells: a number keeps its value (a 13-digit call id may DISPLAY as 1.76224E+12), everything else its displayed text, so dates and durations re-parse exactly as a CSV upload whatever the scratch sheet's time zone.
SPL-1 | splitMultiDay.js | `removeRebuiltSplitTabs()` (menu): pure `splitTabsRebuilt_` removes a recorded split tab only when the Build Ledger (ST3) has a DQE row built AFTER the split (Direct alone is not proof; an older build is not); confirms first, deletes, clears the record and the hold; never touches a tab the split did not write; removes nothing without a ledger (says to deploy cdr-import with ST3).
SPL-1 | importBulkCSVsFromDrive.js | `writeCallLegsTab_(ss, name, rows)` is the ING-5 tab write (never overwrite data, fill an empty tab, pad rows, remove a tab it created on a failed write); `importCallLegsCsv_` parses and calls it -- unchanged behaviour (retention-prune.test.js still green).
Tests | split-multi-day.test.js | 11 tests: the plan (earliest leg with out-of-order rows, undated, blank), the short-day rule, cell values, compare, the cleanup rule; the menu flow end to end with a scripted dialog (write / hold back / compare IDENTICAL / holds + record / queue exactly the written dates), typing a held-back date, the layout refusal, the queue-in-progress refusal, a source in another spreadsheet (only read), cleanup removing / keeping / clearing holds, cleanup with no ledger.
Bite-checks: 9 mutations, each turns its test red and is restored -- earliest leg (after strengthening the fixture: the first attempt did NOT bite because the fixture listed the earlier leg first), edges-only flagging, numbers kept, rebuild-after-split, the layout refusal, the queue refusal, the holds, the compare-instead-of-write.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,302 tests, 3,301 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date (cdr-import only). `npm run ci:ui` not run: no dashboard file changed (the gate drives only dashboard code). Failures met on the way, all from this session: the tests/README coverage map (the new suite, added); the earliest-leg bite (fixture strengthened).
Regression scenarios: S55-adjacent CDR Tools menus; Operator State #56's reprocessing -- NOT APPLICABLE here (live deployment). First live run: one week that includes ONE recent day still holding its original tab -- expect "compared: IDENTICAL" on that day before trusting the rest.

REGRESSION RISKS:
- SPL-1: if "Remove split tabs already rebuilt" is not run within 30 days, the nightly prune's OFB-4 last check writes those old dates' per-call capture to Neon (inbound / outbound / direct_calls) before deleting the tabs -- the opposite of option (a), and against the Neon storage cap (#57) (FO-261-14).
- SPL-1: the short-day flag looks only at the two END days; a truncation in the middle of an export is not caught (8x8 truncation is expected at an end).
- SPL-1: a week of tabs adds its cells to the CDR Import workbook until removed (31-day cap per split; one week recommended).

INVARIANTS AT RISK:
- INV-16 — untouched (no duplicated file changed).
- INV-71 / the force-path guards — unchanged: the bulk path's deletes and guards run exactly as before on the split tabs.
- INV-67 — no new reader over a historical sheet.
None violated.

REFLECT:
- FO-261-2: (a) NO (a measurement, no code). (b) NO.
- SPL-1: (a) NO (new capability). (b) YES (Low) -- forgetting the cleanup lets the prune write old dates' per-call data to Neon after 30 days (FO-261-14).
Tally: 0 production fixes − 1 new failure mode = −1.

NET SCORE: 0 − 1 = −1

OPERATOR ACTIONS / DEPLOY:
- Deploy cdr-import (and cdr-report + the dashboard, still owed for cycle 261) BEFORE the first split -- the rebuild must run the current pipeline, and the cleanup needs the build ledger (ST3). | BLOCKS DEPLOY: N
- Per week: split -> Bulk Export -> "Remove split tabs already rebuilt"; after a batch of weeks, `backfillDQEHistoryUpsert()` (cdr-report) and `backfillDirectCallToNeon` (Operator State #56 / #26). | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `scripts/deploy.sh apps-script/cdr-import` (or `cd apps-script/cdr-import && clasp push -f`)
(Not complete in production until the cdr-import deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-14 | DeleteOldSheets.js deleteOldCDRSheets (OFB-4 last check): a split tab whose 30-day hold ended is treated like any over-age tab, so the prune writes its per-call capture to Neon before deleting it -- undoing option (a) if the cleanup was forgotten | → decision (owner: should the prune treat a recorded split tab as done once its DQE + Direct are rebuilt, i.e. honour option (a) itself, or keep the manual cleanup as the only path)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (CLAUDE.md subsystem list, Operator State #56, fix-history SPL-1 + TT-1, tests/README.md).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
