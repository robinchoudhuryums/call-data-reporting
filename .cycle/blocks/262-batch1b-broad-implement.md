---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F52 (Medium) -- the bulk archive read every count from the cell's display text, so a count under a leftover number format was archived as 0
- F64 (Medium) -- the Health rows "Call_Legs retention horizon" and "Per-call tables vs retention window" looked for the tabs in the wrong workbook
- F34 (Low; FO-261-11) -- the rule-register Health row could not tell a date whose ledger write failed from history built before the ledger began
- FO-262-1 (Low) -- "remove rebuilt split tabs" deleted tabs when the bulk Neon queue could not be read
Filed in code and docs as BRS-7 / BRS-8 / BRS-9 / BRS-10 (bare F# ids already mean other things in these files).
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-import/autoImport.js
- apps-script/cdr-import/splitMultiDay.js
- apps-script/department-dashboard/NeonCoverage.gs
- apps-script/department-dashboard/SystemHealth.gs
- tests/harness/fakeSheet.js
- tests/unit/rebuild-report-truth.test.js, csr-transfer.test.js, neon-coverage.test.js, system-health.test.js, ch4-split-snapshot.test.js, build-ledger.test.js, split-multi-day.test.js, bulk-neon-finish.test.js, cross-file-pins.test.js
- docs/operator-state.md, docs/fix-history.md, docs/module-dependencies.md (regenerated), tests/README.md

CHANGES:
F52 (BRS-7) | cdr-import/autoImport.js | `processBatchArchive` takes every CDR / Q Path / QCD / CSR Transfer count from the STORED value through new `pendingCount_` / `pendingNumber_` (a number as is; a Date -- a number sitting under a leftover date or time format -- turned back into its serial in the spreadsheet's time zone and rounded; text parsed; nothing = 0 as before). `queueToPendingArchive` clears formats on its exact write range before writing, and the archive's final clear now clears formats with the content. The fake sheet gained a modelled `clearFormat` (re-renders displays from values, records the call). One hand-rolled sheet double in csr-transfer.test.js gained the method.
F64 (BRS-8) | dashboard NeonCoverage.gs, SystemHealth.gs | New `ncCallLegsHorizon_()` reads the `Call_Legs_*` tabs from the CDR Import workbook (`CDR_IMPORT_SS_ID`), once per execution, and returns a state: ok / unset / unopened. Both Health rows use it. With the property unset or the workbook unopenable both rows WARN "not checked" and say which; "no Call_Legs_* sheets found" is kept for a workbook that was read and holds none. The old `ncSurvivingCallLegsDates_(ss)` (no remaining caller) was removed.
F34 (BRS-9) | dashboard SystemHealth.gs | `healthRuleRegister_` takes the DQE sheet's dates and returns `began` (the ledger's earliest WRITE, not its earliest call date) and `unrecorded` (DQE dates after that day with no DQE ledger row). The row appends "N DQE date(s) with no ledger row -- ..." and turns to warn; the hint says why and to re-import. Reads the shared per-execution date column (`dqeDateColumnIso_`); says nothing when that reader is not in scope. The DQE-sheet-reader exemption text for SystemHealth.gs in cross-file-pins was updated to say so.
FO-262-1 (BRS-10) | cdr-import/splitMultiDay.js | `removeRebuiltSplitTabs` reads the bulk Neon queue with `bulkNeonPendingDatesStrict_()`; if that throws it shows "Not removed" with the reason and removes nothing. The source pin in bulk-neon-finish.test.js now requires the strict reader and forbids the lenient one before the delete.

TEST RESULTS: passed. `TZ=America/Chicago node --test`: 3514 tests, 3513 pass, 0 fail, 1 skipped (the golden-writer, skipped by design). 14 tests added. INV-16 duplication guard in sync; `module-deps --check` up to date after regenerating; `npm run lint:gas` clean (88 files); `npm run ci:ui` all stages passed (run against the container's pre-installed Playwright 1.63.0 through a temporary link, not the pinned 1.62.1). Bite checks: 9 mutations across the four fixes, all go red. The Health payload golden (ch4-split-snapshot) needed no regeneration. Regression Scenarios needing a deployed project were NOT walked: S5 / S28 / S33 / S34 (pipeline + Pipeline Health), and the Health page itself.

REGRESSION RISKS:
- BRS-8: once `CDR_IMPORT_SS_ID` is set, "Per-call tables vs retention window" runs its Neon comparison against real tabs for what is probably the first time in production (it had been finding no tabs). Its first live output should be read with that in mind -- a list of unmirrored dates there is new information, not a new fault. If the property is NOT set, both rows turn from muted to warn; that is intended.
- BRS-8: the Health page's fast part now opens a second workbook (one open per execution). Slower by one `openById`.
- BRS-9: the rule-register row reads the DQE date column (shared per-execution read). It names a date built by a project not yet on the ledger code as well as a failed ledger write; both are real gaps, and the hint says so.
- BRS-7: counts are now stored-value-first. A cell whose stored value is not a number, a Date or numeric text still falls back to the display, then 0. Not retroactive: a date the bulk path archived short before this fix stays short until it is re-imported (see FO-262-4).
- BRS-7: `clearFormat` on the queue range drops ALL formatting on those Pending Archive cells. Nothing sets a deliberate format on that tab (checked: its only writers are the header write, the queue write and the two clears).

INVARIANTS AT RISK: None. INV-01 untouched (no new public function; the dashboard changes are read-only). INV-02's rule is what BRS-7 applies (a 1899-epoch Date is read back in the spreadsheet's time zone). INV-16: neither duplicated file changed. INV-44: no new Pipeline Health step. INV-67: the new DQE read is the whole date column through the shared memoized reader, with no window to bound. INV-71 untouched.

NET SCORE: 2 production fixes (F52, F64) − 0 new failure modes = 2
(a) Would it have fired in production this month? F52 YES (the year-long bulk re-import is running; a CSR Transfer row landing where an earlier run's QCD row sat loses its third queue count). F64 YES (the two rows cannot have found a tab in the workbook they read). F34 NO (needs a failed ledger write; none known). FO-262-1 NO (needs an unreadable queue at the moment of a hand-run removal).
(b) New failure mode? F52 NO. F64 NO (a new warn when the property is unset is the fix working). F34 NO. FO-262-1 NO.

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import BEFORE the next bulk re-import run (BRS-7, BRS-10) | BLOCKS DEPLOY: N
- Deploy the dashboard, then open Admin -> Health: if "Call_Legs retention horizon" reads "not checked -- CDR_IMPORT_SS_ID is not set", set that Script Property on the dashboard project to the CDR Import workbook's id (Operator State #95) | BLOCKS DEPLOY: N
- Dates the bulk path archived before this push may hold short CSR Transfer counts (third queue column, Transferred, Transfer %); re-import the ones that matter (Operator State #56). Which dates is FO-262-4 | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `cd apps-script/cdr-import && clasp push -f` (or `scripts/deploy.sh apps-script/cdr-import`)
- Department Dashboard: `clasp push -f` from repo root, then Deploy -> Manage deployments -> pencil -> Version: New version -> Deploy (or `scripts/deploy.sh .`)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-4 | cdr-import, Build Ledger: nothing lists which dates the bulk archive wrote before BRS-7, so the owner cannot tell which dates may hold short CSR counts. The ledger's CSR rows written in one batch (many dates within the same minute) identify bulk-archived dates; a read-only lister would name them | → this cycle (Expansion H3)
- FO-262-5 | cdr-import autoImport.js processBatchArchive: the CDR "Text" columns (FGH / NOP / UVW) are read from the raw value, so a lone numeric token (one extension, one number) that Sheets coerced is archived as a Number, where the daily path's value may be text | → next audit
- FO-262-6 | dashboard SystemHealth.gs healthRuleRegisterRow_: the hint's "Dates before <first> were built before the ledger began" uses the earliest recorded call date; once an old date is re-imported, unrecorded dates between it and the ledger's first write are not covered by that sentence | → next audit

DOCUMENTATION UPDATES NEEDED:
- Done in this session: docs/operator-state.md (#43, #95, #96), docs/fix-history.md (`BRS-7..10`), tests/README.md, docs/module-dependencies.md.
- CLAUDE.md: none made (it is about 1.4 KB under its warning line). Its Operator State index line for #95 does not mention that the Health retention rows now need `CDR_IMPORT_SS_ID`; add that only with a matching trim.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
