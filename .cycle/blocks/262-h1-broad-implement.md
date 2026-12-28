---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-2 | a bulk Neon copy held with BULK_HOLD_NEON now shows on the History Status tab and the Health `history-owed` row as waiting for a person (closed by HST-1)

New capabilities (G/ST):
- G2 (as restated in the addendum) -> HST-1 | one `History Status` tab published by cdr-import: a row per date (yesterday back 30 days, plus any date on a pending list) with the Call_Legs tab, the six history sheets, the seven Neon tables, the rule version per output, what is owed, who has to act and the next action; one Health row `history-owed` reads it
- FO-261-3 (the "shown as owed" half only; H2 heals it) | a daily Direct write that missed Neon shows as `neon:direct_call_history` / `neon:direct_calls` owed

Files modified:
- apps-script/cdr-import/historyStatus.js (new)
- apps-script/cdr-import/autoImport.js
- apps-script/cdr-import/DeleteOldSheets.js
- apps-script/cdr-import/bulkNeonFinish.js
- apps-script/cdr-import/CDR Tools.js
- apps-script/cdr-import/propRegistry.js
- apps-script/cdr-report/inboundCallsExport.js
- apps-script/cdr-report/outboundCallsExport.js
- apps-script/department-dashboard/SystemHealth.gs
- tests/unit/history-status.test.js (new, 39 tests)
- tests/unit/rebuild-report-truth.test.js (2 tests added; bulkHarness takes extra files)
- tests/unit/cdr-tools-menus.test.js
- tests/unit/snapshots/ch4-payloads.json (regenerated: the new Health row, additive)
- tests/README.md
- docs/operator-state.md (#105 new; #56 points to it)
- docs/fix-history.md (HST-1)
- docs/module-dependencies.md (regenerated)
- CLAUDE.md (Operator State index line 105; subsystem list)

CHANGES:
G2 / HST-1 | cdr-import/historyStatus.js | New file. Pure rules: `hsOwed_` (what a date is owed, from evidence only), `hsNextAction_` (who acts and what to run), `hsParseHealth_` (newest Pipeline Health outcome per date and output), `hsExportPending_`, `hsPickDates_`, `hsRulesCell_`. Gather: the six sheets' date columns, QCD call totals, one grouped count per Neon table (30 s statement bound, metered as `ledger:history-status`), the Build Ledger, and every pending list (bulk queue, Pending Archive, failed bulk dates, the import retry ledger, the bulk Neon copy incl. held / failed / stalled, the Neon Mirror Queue, both export tabs). Publish: `historyStatusPublish_` writes the tab plain-text and trimmed to size; `historyStatusPublishSafe_` never throws; `refreshHistoryStatus` is the menu entry and runs under the script lock.
G2 / HST-1 | cdr-import/autoImport.js | The bulk run keeps a date that came back PARTIAL or threw in a new `BULK_FAILED_DATES` property (it used to exist only in the closing alert), clears it when the date rebuilds, and republishes the tab when the run closes (both close paths). "Make a date whole" clears a date it made whole. The daily import republishes after its toast, only after a real import and only when the import left time in the budget.
G2 / HST-1 | cdr-import/DeleteOldSheets.js | The nightly prune republishes the tab last, outside its try/catch, so a failed prune still refreshes it.
G2 / HST-1, FO-262-2 | cdr-import/bulkNeonFinish.js | The bulk Neon copy republishes when it finishes, stops or gives up (the last two without probing Neon again).
G2 / HST-1 | cdr-import/CDR Tools.js, propRegistry.js | Top-level menu item "Refresh History Status"; `BULK_FAILED_DATES` registered as engine state.
G2 / HST-1 | cdr-report/inboundCallsExport.js, outboundCallsExport.js | The export's success row now names the older changed dates still to export (up to 20), in a fixed phrase cdr-import reads back. Nothing else about the export changed.
G2 / HST-1 | department-dashboard/SystemHealth.gs | `history-owed` row in the pipeline section: warns and names up to four dates (and what to run) when a date needs a person, when the tab is more than 3 days old, when its layout is not the one this build reads, or when a pending list could not be read; OK otherwise, saying what is clearing on its own; muted until the tab is first published.

TEST RESULTS: passed. `TZ=America/Chicago node --test`: 3555 tests, 3554 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean (89 files, 3 projects); `npm run ci:ui` all stages passed (run before the final test-only commit; no client file changed after it). 16 bite checks, all biting (two source pins did not bite at first and were replaced by tests that drive the real bulk run and the real prune). Not walked, because they need a deployed project: S5 / S28 / S33 / S34 and the live Health page. The tab has never been published against real data.

REGRESSION RISKS:
- The owed rule is evidence-based and untested on real data: the first live tab may list dates that are in fact fine (most likely `neon:direct_calls` on dates whose per-call list was never written, or a per-call capture flagged on a working day that truly had none). Read the first tab before acting on it.
- The daily import now does one more thing after its toast (reads six date columns, up to 6000 Pipeline Health rows, seven Neon counts). It is skipped when the import already used its time budget, and it cannot fail the import, but it lengthens a normal run.
- The publish clears the tab and then writes it. A run killed between the two leaves an empty tab; the Health row then warns "empty" until the next publish. Chosen over write-then-trim, which could leave old rows under a new timestamp.
- cdr-report's export success note is longer when dates are pending. No reader parses that note other than the new one.
- cdr-import's top-level CDR Tools menu has a third item (the pin was raised on purpose).

INVARIANTS AT RISK: None. Checked: INV-01 (the dashboard only reads the tab), INV-16 (no duplicated file touched), INV-44 (no new Pipeline Health step), INV-56 (no connection property; statement bound 30 s), INV-60 (export columns untouched), INV-62 (the tab holds dates, counts and list names only -- no caller number or hash), INV-17 (a file added, none removed).

NET SCORE: 0 − 1 = −1 (G2 is new capability, not a production fix; FO-262-2 is a visibility gap that fires only when the hold is in use. New failure mode, documented: an empty tab after a killed publish, surfaced as a Health warning.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import (new file `historyStatus.js`, the menu item) | BLOCKS DEPLOY: N
- Push cdr-report (the export note) -- until then the tab cannot show the export tabs' pending dates | BLOCKS DEPLOY: N
- Deploy the dashboard (the `history-owed` Health row; muted until the tab exists) | BLOCKS DEPLOY: N
- After the cdr-import push: CDR Tools -> Refresh History Status once, and read the tab for dates that are listed but fine (Operator State #105) | BLOCKS DEPLOY: N
- The retention prune trigger (#43) must be installed for the nightly refresh; without it the tab refreshes only on a daily import, a bulk run or the menu | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `cd apps-script/cdr-import && clasp push -f`
- CDR Reporting Tools: `cd apps-script/cdr-report && clasp push -f`
- Department Dashboard: `clasp push -f` from repo root, then Apps Script editor -> Deploy -> Manage deployments -> pencil -> Version: New version -> Deploy (or `scripts/deploy.sh .`)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-7 | cdr-import historyStatus.js hsOwed_: the `:neon` Pipeline Health outcomes are parsed but not used; with Neon unreachable the seven columns read "?" and no Neon gap is judged, though a logged mirror failure could still say one is owed | -> this cycle (H2)
- FO-262-8 | cdr-import historyStatus.js: the owed rule has not met real data; the first published tab may list dates that are fine (a `direct_calls` list never written for older dates, a per-call zero on a real working day). Read it and adjust the evidence rule before H2 acts on the list unattended | -> this cycle (H2, first step)
- FO-262-9 | cdr-import historyStatus.js: a date wrongly listed has no dismiss; it stays until it leaves the 30-day window | -> next audit
- FO-262-10 | cdr-import autoImport.js: the catch-up trigger path (pending imports finished by the one-shot trigger) does not republish the tab; the nightly prune does | -> this cycle (H2 republishes after it finishes what is owed)
- FO-262-11 | cdr-import autoImport.js daily QCD write: a `-guard` failure row appears to be logged before the same run's success row, so any newest-wins reader (the new one included) would not see it | -> next audit

DOCUMENTATION UPDATES NEEDED:
- docs/architecture.md: the `History Status` tab is not in the data-flow description (who writes it, who reads it)
- docs/next-steps.md: H1 done; H2 / H3 next in the history-correction work
- (Already done this session: docs/operator-state.md #105, docs/fix-history.md HST-1, tests/README.md, CLAUDE.md index + subsystem list, docs/module-dependencies.md)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
