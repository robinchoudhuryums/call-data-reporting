---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-16 | the #104 repair's record is now where the dashboard can read it (the Run Ledger), beside its Script Property record (RLG-1)
- FO-262-23 | a "Finish what is owed" session in flight, finished, stopped or stalled shows on the Health page (RLG-2)
- FO-262-4 | read-only lister of the dates a bulk archive last wrote CSR Transfer rows for (HPR-1)
- FO-262-18 | read-only count of placed-and-handed-over calls per held Call_Legs tab (HPR-2)

New capabilities (G/ST):
- G3 -> RLG-1 | a run ledger for one-time repairs, shown on Health: cdr-import and cdr-report append one row per APPLY run to the `Run Ledger` tab of the CDR Report workbook; the Health row "One-time repairs: last runs" reads the four the gap named (#104, #72, #73, #90)
- G7 (first half) -> NCK-1 | the zero-talk and duplicate-row checks run inside the bulk run's Neon copy and appear as warnings in its summary
- G7 (second half) -> XDR-1 | the export tabs drain their changed older dates under a time budget, with the count in their Health note

Files modified:
- apps-script/cdr-import/runLedger.js (new)
- apps-script/cdr-report/runLedger.js (new; byte-identical to the cdr-import copy)
- apps-script/cdr-import/historyProbes.js (new)
- apps-script/cdr-import/autoImport.js (runLedgerHome_ only)
- apps-script/cdr-import/bulkNeonFinish.js
- apps-script/cdr-import/directCallMetrics.js
- apps-script/cdr-import/inboundCalls.js
- apps-script/cdr-import/finishOwed.js
- apps-script/cdr-import/CDR Tools.js
- apps-script/cdr-report/sheetRepairs.js
- apps-script/cdr-report/inboundCallsExport.js
- apps-script/cdr-report/outboundCallsExport.js
- apps-script/department-dashboard/SystemHealth.gs
- tests/unit/run-ledger.test.js (new, 14 tests)
- tests/unit/history-probes.test.js (new, 5 tests)
- tests/unit/bulk-neon-finish.test.js (3 tests added)
- tests/unit/inbound-export.test.js (the ten-a-run test rewritten for the time budget; the outbound twin's pin extended)
- tests/unit/finish-owed.test.js (ledger rows asserted in four tests)
- tests/unit/snapshots/ch4-payloads.json (regenerated: two new Health rows, additive -- 96 insertions, no other change)
- tests/README.md
- docs/operator-state.md (#107 new; #49, #56, #72 updated)
- docs/regression-scenarios.md (S78 new)
- docs/fix-history.md (RLG-1, RLG-2, NCK-1, XDR-1, HPR-1, HPR-2)
- docs/architecture.md, docs/next-steps.md, docs/module-dependencies.md (regenerated)
- CLAUDE.md (Operator State index 107, S78, subsystem list, the Health row list; index lines shortened to match: 183,151 -> 183,213 bytes)

CHANGES:
G3 / RLG-1 | cdr-import + cdr-report runLedger.js | New, ONE file in both projects. `runLedgerAppend_` writes a plain-text row (Ran At, Project, Tool, Outcome, Rows, Notes, Build Stamp) to the `Run Ledger` tab, created on first use, kept to seven columns and about 2,000 rows; it never throws. `runLedgered_(tool, fn)` wraps an entry point: ok / partial / no-op from the result, FAILED and re-thrown on an error. Notes take only numbers and booleans from a result, and `runLedgerSafeText_` blanks anything shaped like a phone number, a call id or a hash. Each project's own `runLedgerHome_()` (cdr-import: autoImport.js, by id; cdr-report: sheetRepairs.js, the bound workbook) says which project it is and where the workbook is.
G3 / RLG-1 | cdr-report sheetRepairs.js; cdr-import inboundCalls.js, directCallMetrics.js | The APPLY entry points record their run: `repairQcdViolationFlags` (#73) and the five DQE sheet repairs; `rewritePerCallAgentNames` (#72); `rebuildDirectCallHeldDates` (#90; it now also returns `failed`, `stoppedAtBudget` and `partial` -- partial means it stopped at its budget or a date failed, never an empty tab); the #104 repair (FO-262-16, beside its existing property record). Previews record nothing. Every wrapper is guarded, so a suite that loads a file without the ledger still runs it.
G3 / RLG-1 | department-dashboard/SystemHealth.gs | Health row `run-ledger` ("One-time repairs: last runs", pipeline section): ok when each of the four watched repairs has a clean last run; muted when some have none on record (a run before the ledger existed is not there, and the row says so); warn when a last run was FAILED or partial. The hint lists each repair's last run and any other tool on record. The dashboard never writes the tab.
FO-262-23 / RLG-2 | cdr-import finishOwed.js; SystemHealth.gs | A session records `started` when it is started and `done` / `stopped` / `STOPPED` when it ends. Health row `finish-owed`: running, finished, stopped by request, WARN when it stopped needing a person, and WARN "stalled" when a start is more than 26 hours old with no end after it.
G7 / NCK-1 | cdr-import bulkNeonFinish.js | `bnDqeChecks_` / `bnDqeWarnings_` run on each date's DQE rows before the copy. Three or more agent rows with answered calls and 0:00:00 talk, or an agent with more than one row for the date, add a WARNING line under that date in the summary email, "with warnings" in its subject and a count in the `bulkNeonCopy` success note (the count survives a budget pause). The date is copied all the same.
G7 / XDR-1 | cdr-report inboundCallsExport.js, outboundCallsExport.js | Changed older dates are re-read newest first: the first ten always (the old guarantee), then as many as fit in a 4-minute budget from the run's start (`exportDrainMayContinue_`, shared). What is not reached stays in PENDING exactly as before. The run's Pipeline Health note says how many it re-exported, ahead of the list of what is left.
FO-262-4 / HPR-1 | cdr-import historyProbes.js (new) | `listBulkArchivedCsrDates(beforeIso)` -- read-only, Diagnostics menu. From the Build Ledger: the dates whose LATEST CSR row was written in a batch of two or more dates within 90 seconds of each other, before a cut-off date. It says what it cannot see (dates archived before the ledger held CSR rows; a bulk run of a single date).
FO-262-18 / HPR-2 | cdr-import historyProbes.js | `countPlacedHandOvers()` -- read-only, Diagnostics menu. Per held Call_Legs tab, the number of placed-and-handed-over calls by the build's own detector; dates and counts only.

TEST RESULTS: passed -- `TZ=America/Chicago node --test`: 3,662 tests, 3,661 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; `module-deps --check` up to date (regenerated); `npm run lint:gas` clean (93 files, 3 projects) -- it caught one real fault on the way (the shared ledger file called a function only cdr-import defines; fixed with the per-project hook). `npm run ci:ui` all stages passed with the two new Health rows. Bite checks: 42 of 42 mutations turn their named test red (one exposed a weak pin -- the data row's plain-text format -- which was tightened; one mutation had to be re-typed). NOT walked: Regression Scenario S78 and S5 / S28 / S33 / S76 / S77 (they need the deployed projects). Nothing here has run in Apps Script.

REGRESSION RISKS:
- A new tab, `Run Ledger`, appears in the CDR Report workbook on the first recorded run. It is small (seven columns, capped rows) but it is a new tab in the workbook team-tools also reads; team-tools reads tabs by name, so it is unaffected.
- The six sheet-repair entry points, `rewritePerCallAgentNames` and `rebuildDirectCallHeldDates` now go through a wrapper. Return values and thrown errors are unchanged; `rebuildDirectCallHeldDates` returns three extra fields.
- An export run with a backlog now takes up to about four minutes plus one date, where it took seconds. If a project's trigger ceiling is short, a run could be cut off; its per-date bookkeeping resumes at the next run and the tab re-sorts itself then (OFB-1).
- The Neon copy's summary line is two or more lines for a date with a warning. Anything parsing that email by line would see the extra lines (nothing in the repo does).
- The Health page reads one more tab (a bounded tail) on each load.

INVARIANTS AT RISK:
- INV-01: the dashboard only READS the Run Ledger (pinned: with no tab it creates none).
- INV-62: ledger notes are filtered for number- and hash-shaped text, and summaries copy numbers only; the two history tools print dates and counts only (pinned).
- INV-16: neither guarded file was touched. The new identical-file pair is pinned by `run-ledger.test.js`, not by the INV-16 script (follow-on).
- INV-44: no new Pipeline Health step; the `bulkNeonCopy`, `inboundExport` and `outboundExport` notes gained text. History Status still finds "still to export:" in the export note (its suite passes).
- INV-60: export columns unchanged.

NET SCORE: 0 − 1 = −1
(Everything here is new capability or a follow-on that has not met production, so none would have fired this month. New failure mode, documented and bounded: an export run can now run for minutes, so a short execution ceiling could cut one off -- it resumes at the next run.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import and cdr-report (each gains `runLedger.js`; cdr-import also `historyProbes.js`; nothing to delete in the web editor) | BLOCKS DEPLOY: N
- Deploy the dashboard (the two Health rows) from the same commit | BLOCKS DEPLOY: N
- After the pushes, run whichever of the four repairs its item says is still owed (#104, #72, #73, #90); the Health row moves from "no run on record yet" as each lands. A repair you already ran before this push is NOT on record -- the row cannot know | BLOCKS DEPLOY: N
- Optional: CDR Tools -> Diagnostics -> "Dates a bulk archive wrote (CSR check)…" with the date you pushed BRS-7, and "Placed-and-handed-over calls per held tab" | BLOCKS DEPLOY: N
- Walk Regression Scenario S78 | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `cd apps-script/cdr-import && clasp push -f`
- CDR Reporting Tools / CDR DQE Pipeline: `cd apps-script/cdr-report && clasp push -f`
- Department Dashboard: `clasp push -f` from repo root, then Deploy -> Manage deployments -> pencil -> Version: New version -> Deploy

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-25 | dashboard Escalations.gs (#88 `backfillEscalationCommentGaps`, #24 `backfillEscalationActivity`) and cdr-import's other one-off tools (`dropFailedBulkNeonDates`, `clearEmptyDqeDateFromNeon`, `repairCsrTransferForRawDataDate`): none records in the Run Ledger. The dashboard may not write a sheet outside INV-01's carve-outs, so its tools would need a Script Property the Health row also reads | → next audit
- FO-262-26 | cdr-import bulkNeonFinish.js NCK-1: a date with the zero-talk signature is warned about but still copied, and in the Aug 2026 incident Neon was the intact side. Holding such a date out of the copy until a person releases it is a behaviour change | → decision (hold a warned date back, or keep warn-and-copy?)
- FO-262-27 | scripts/check-duplicated-files.sh: the INV-16 guard does not cover the `runLedger.js` pair; only `run-ledger.test.js` pins it, so the SessionStart hook does not report a drift | → next audit
- FO-262-28 | dashboard SystemHealth.gs `run-ledger`: it shows each repair's LAST run and cannot say a repair is owed AGAIN after a later push (#72 after a new alias, #90 after a direct-credit push). Tying a repair to the rule version or build stamp it must follow would close that | → next audit
- FO-262-29 | cdr-import Build Ledger / HPR-1: a bulk run of ONE date looks like a daily import in the ledger, so the lister cannot name it; recording the path (bulk / daily) on the ledger row would make the list exact | → next audit

DOCUMENTATION UPDATES NEEDED:
- docs/operator-state.md #104, #72, #73, #90: each could say in one line that its apply run is recorded in the Run Ledger (#107 says so from the other side)
- docs/invariants.md: the `Run Ledger` tab is a cross-project schema with no INV entry yet (a candidate for /sync-docs to propose); INV-44's `bulkNeonCopy` / export notes text is unchanged in the entry
- Still open from H2: #56's body, a known-issues entry for the manual chain; from Batch 2: the S70 / S38 / S47 / S56 lines
---END BROAD SCAN IMPLEMENTATION SUMMARY---
