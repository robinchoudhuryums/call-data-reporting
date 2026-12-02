---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-14 — the nightly prune applies SPL-1's option (a) itself: a split tab is removed once rebuilt (build-ledger DQE row after the split) and never gets the per-call catch-up (owner decision 2026-12-02)
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-import/DeleteOldSheets.js (the split branch in deleteOldCDRSheets + its result fields + the Pipeline Health notes), splitMultiDay.js (header + the write dialog's text)
- tests/unit/split-multi-day.test.js (2 prune tests), tests/README.md
- docs/operator-state.md (#43, #56), docs/fix-history.md (FO-261-14)

CHANGES:
FO-261-14 | DeleteOldSheets.js | `deleteOldCDRSheets` reads `SPLIT_TABS_CREATED` once (`splitCreatedRead_`, typeof-guarded). An over-age tab in that record, after the ING-5 hold check and BEFORE the PIPE-2 / F9 / OFB-4 checks, is judged by `splitTabsRebuilt_` against the Build Ledger (read once per run from the target workbook): rebuilt -> deleted, counted in `deleted`, listed in `splitRemoved` and dropped from the record; not rebuilt, or no ledger -> kept and listed in `splitWaiting` with the reason. No per-call catch-up, Direct catch-up or owed-capture read runs for a split tab. The prune's Pipeline Health row names both lists. Ordinary tabs: unchanged.
FO-261-14 | splitMultiDay.js | The header and the write dialog say the prune removes a rebuilt split tab after its hold; the menu item only does it sooner.
Tests | split-multi-day.test.js | A rebuilt split tab removed after its hold with NO per-call / Direct catch-up and no owed-capture read, the record updated; an un-rebuilt one kept and named; a still-held one kept; no ledger -> kept; an ordinary over-age tab still gets the OFB-4 last check and its per-call catch-up.
Bite-checks: 3 mutations, each turns its test red and is restored -- the split branch disabled, the record not updated, a missing ledger read as proof.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,304 tests, 3,303 pass, 0 fail, 1 skipped (retention-prune.test.js unchanged and green); `npm run lint:gas` clean; `check-duplicated-files.sh` clean. `npm run ci:ui` not run: no dashboard file changed. No failures met on the way.
Regression scenarios: the retention prune (Operator State #43) -- NOT APPLICABLE here (live deployment); after the cdr-import deploy, the prune's Pipeline Health note names any split tabs it kept or removed.

REGRESSION RISKS:
- FO-261-14: a split tab whose date also needs per-call capture (none should: split dates are past ones) never gets it from the prune; per-call data for such a date comes only from the explicit backfills (#49 / #50), by the owner's choice.
- FO-261-14: one Build Ledger read per prune run when split tabs exist.

INVARIANTS AT RISK:
- INV-71 — untouched (the force-path delete is not involved).
None violated.

REFLECT:
- FO-261-14: (a) NO (no split tab exists in production yet). (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the cdr-import deploy. | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `scripts/deploy.sh apps-script/cdr-import` (or `cd apps-script/cdr-import && clasp push -f`)
(Not complete in production until the cdr-import deploy is confirmed.)

FOLLOW-ON ITEMS:
- None

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #43 / #56, fix-history FO-261-14, tests/README.md).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
