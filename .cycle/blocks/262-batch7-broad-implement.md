---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F13 (CTL-1) — the Inbound / Outbound Calls tab exports read their whole window in one statement under the 30-second limit and never shrank it after a timeout.
- FO-261-17 (CTL-2) — `backfillDQEHistory` and `backfillQCDHistory` still bound every value of every row.
- F35 / FO-261-18 (CTL-3) — `backfillDQEHistoryUpsert`'s resume pointer was not tied to its date window.
- F21 (CTL-4) — a stale `CRB_DIAG_COL` value made every Custom Report Builder run fail.
- F36 (CTL-5) — stale text naming column L and a menu that no longer exists; commented-out menu code.
- F14 (CTL-6) — a failed table check in the outbound export was reported as "no table", a success.
- F22 (CTL-7) — the Queue Overlap Audit read the insurance columns as department rosters.
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-report/inboundCallsExport.js
- apps-script/cdr-report/outboundCallsExport.js
- apps-script/cdr-report/neonbackfill.js
- apps-script/cdr-report/dashboardCDR.js
- apps-script/cdr-report/CDR Tools menu.js
- apps-script/cdr-report/queueOverlapAudit.js
- tests/unit/inbound-export.test.js, neon-backfill-resume.test.js, dashboard-cdr-core.test.js, queue-overlap-audit.test.js
- docs/fix-history.md, docs/operator-state.md (#19, #49, #50, #56), tests/README.md

CHANGES:
F13 | inboundCallsExport.js, outboundCallsExport.js | `exportReadInPieces_` (shared) reads a week at a time, oldest first, and writes each piece before reading the next. A timeout halves the piece and the shorter length is kept; one day that times out, or any other error, fails the run. A no-argument run resumes after what a stopped run wrote. A daily run is still one statement. A malformed date is refused; an end after today is cut to today.
FO-261-17 | neonbackfill.js | `nbInsertFillOnly_` sends both fill-only backfills through the shared inline insert (INV-68). The shared fallback for an oversize row ends in DO UPDATE, so its ending is swapped for DO NOTHING, and a statement with any other ending is refused. The "newly inserted" count still leaves out conflicts. The DQE commit unit is 200 rows (was 50). neonWrite.js was not edited (INV-16).
F35 | neonbackfill.js | The pointer stores its window; a different window restarts from 0 and the log says why. The upsert is idempotent, so a restart costs time only.
F21 | dashboardCDR.js | A value no panel can have had falls back to the default column; the clear stops at the sheet's last column.
F36 | dashboardCDR.js, CDR Tools menu.js | Text says "right of the report" and names the real menu item. The commented `onOpen` and two commented menu items are gone. `runDiagnosticsOnly` stays: the scan listed it as unreferenced, but it is a live menu item (FO-262-55).
F14 | outboundCallsExport.js | The check's error fails the run (one failure row, emailed). A table that really is missing is still a clean skip.
F22 | queueOverlapAudit.js | Stops at the first blank header, the dashboard's own rule.

TEST RESULTS: passed — 3,769 tests, 3,768 pass, 0 fail, 1 skipped (as before). INV-16 guard, module-deps check and lint:gas clean. 22 of 22 deliberate breakages caught, with the unmodified controls green. ci:ui not run: no dashboard file changed. Test doubles updated: the export fake honours each statement's date range and refuses a zero-row range; the report-builder fake refuses a range past the last column; one runner test's fixed August date moved inside the seed window. Regression scenarios not walked (they need the deployed project); none covers these tools directly.
REGRESSION RISKS:
- A long export now makes more, shorter reads and writes. A run cut off by the execution ceiling leaves whole weeks done and is continued from the last day named in its log; before, it left nothing.
- A `DQE_UPSERT_RESUME` pointer saved before this push restarts once from the top.
- Nothing here has run in Apps Script. `getUpdateCount()` on a plain statement is assumed to behave as on a prepared one; if it gives no count, the log falls back to the batch size, as before.
INVARIANTS AT RISK: None. INV-16 (neonWrite.js untouched), INV-60 (export columns unchanged), INV-68 (inline == bound pinned for both fills) and INV-11 (roster block rule) checked.
NET SCORE: 1 − 0 = 1 (F36's wrong text is on screen today; the other six are latent or were not seen to fire this month)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-report (with cdr-import, which earlier batches of this cycle also changed) | BLOCKS DEPLOY: N
- Once Neon is reachable again, let the daily exports run, or run `exportInboundCalls('<from>','<to>')` / `exportOutboundCalls('<from>','<to>')` for days the tabs lack | BLOCKS DEPLOY: N
Deploy: cd apps-script/cdr-report && clasp push -f

(Not complete in production until blocking operator actions are done AND
the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-54 | neonbackfill.js: `CDR_BACKFILL_RESUME` and `CDR_PHONES_BACKFILL_RESUME` are not tied to `CDR_BACKFILL_BEFORE`, the same class as F35; #56 now says to clear them by hand | → [next audit]
- FO-262-55 | dashboardCDR.js / CDR Tools menu.js: "Run Diagnostics Only" runs nothing, it shows a note saying where the panel is. Choice: remove or rename the item, or keep it | → [decision]

DOCUMENTATION UPDATES NEEDED:
- None from this batch (docs updated with the code). Still pending from Batch 4: docs/invariants.md INV-16 should list the `csrNameKeyer_` pair.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
