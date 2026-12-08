---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: BM-1 (owner request 2026-12-08) -- the bulk run copies its own dates to Neon when it closes (inbound, outbound, DQE authoritative, Direct per-date replace) from a self-rescheduling one-shot trigger, with a per-date before -> after summary email; BULK_HOLD_NEON hold switch (default off) plus a CDR Tools menu item to finish
New capabilities (G/ST): None (BM-1 is an owner-requested process capability, not a scan G/ST item)
Files modified: apps-script/cdr-import/bulkNeonFinish.js (new), apps-script/cdr-import/autoImport.js, apps-script/cdr-import/directCallMetrics.js, apps-script/cdr-import/NeonMirror.js, apps-script/cdr-import/splitMultiDay.js, apps-script/cdr-import/CDR Tools.js, apps-script/cdr-import/propRegistry.js, tests/unit/bulk-neon-finish.test.js (new), tests/README.md, docs/operator-state.md, docs/neon-layer.md, docs/fix-history.md, CLAUDE.md, .cycle/STATE.md

CHANGES:
BM-1 | bulkNeonFinish.js | New end-pass: bulkNeonQueueDates_ (merge into BULK_NEON_PENDING, schedule runBulkNeonFinish_ 1 min out unless BULK_HOLD_NEON), runBulkNeonFinish_ (self-deleting trigger, script lock, busy -> 5 min), finishBulkNeonMirror (menu/editor; retries failed dates), bnRun_ (one probed connection; DQE + Direct rows read once per pass by a min/max span with the per-row filter kept; per date inbound -> outbound -> DQE authoritative -> Direct replace; 270 s budget, at least one date per run, reschedule; unreachable -> 15 min retry up to 8 runs then one email; a failed step sets the date aside and the pass goes on), bnFinish_ (summary email to NEON_WRITE_CONFIG.alertEmail, state cleared, failed dates kept for the retry)
BM-1 | autoImport.js | processBulkQueue's close queues the run's dates; the four hand-run reminders print only if queueing fails. processBatchArchive, when it closes a bulk run, queues its dates too
BM-1 | directCallMetrics.js | Extracted dcRowsByDateFromGrid_ and dcReplaceDateInNeon_ from backfillDirectCallToNeon (behaviour unchanged; both callers share them)
BM-1 | NeonMirror.js | Extracted nmDqePayloadRow_ from mirrorDqeForDate_ (mapping unchanged) so the deferred mirror and the end-pass map DQE identically
BM-1 | splitMultiDay.js | removeRebuiltSplitTabs keeps a tab whose date is still queued or failed in the end-pass (its inbound/outbound copy reads the tab)
BM-1 | CDR Tools.js / propRegistry.js | Bulk Export menu item "Finish Neon copy for the last bulk run"; BULK_HOLD_NEON (operator) and BULK_NEON_PENDING (engine) registered

TEST RESULTS: passed -- node --test 3,353 pass / 0 fail (TZ=America/Chicago); lint:gas clean (85 files); INV-16 guard in sync; module-deps up to date. bulk-neon-finish.test.js (10 tests) bite-checked: non-authoritative DQE write, no minimum date per run, a failed date stopping the pass, the bulk close not queueing, the split-tab guard removed, the span read dropping its row filter -- each turns the suite red.
REGRESSION RISKS: (1) The inbound_calls / outbound_calls rows of every re-imported date are now refreshed under CURRENT capture rules (they were left at their original capture before), so per-call figures for those dates can shift -- intended, but new. (2) The pass holds the script lock for up to ~5 minutes per run; a daily upload in that window is skipped and caught up by the ING-4 one-shot (same as runNeonMirror_). (3) A bad rebuild is copied to Neon without a human look unless BULK_HOLD_NEON is on (mitigated: force-path guards, empty-sheet dates left as they are, the summary email's before -> after figures).
INVARIANTS AT RISK: None. INV-16 (neonWrite / buildDQEHistoricalData untouched), INV-56 (connections via getReachableNeonConn_), INV-67 (span read keeps the per-row filter), INV-68 (reuses the inline writers), INV-44 (no new Pipeline Health step names) all hold.
NET SCORE: 0 production fixes − 1 new failure mode (documented: an automatic copy without review, item 3 above) = −1

OPERATOR ACTIONS / DEPLOY:
- None required. Optional: set BULK_HOLD_NEON=true in cdr-import Script Properties before a bulk run you want to check with runBackfillBeforeAfter first | BLOCKS DEPLOY: N
Deploy: CDR Import: `cd apps-script/cdr-import && clasp push -f` (or `scripts/deploy.sh apps-script/cdr-import`) -- new file bulkNeonFinish.js; the trigger-creation scope is already granted (ING-4 uses it)

FOLLOW-ON ITEMS:
- FO-261-19 | cdr-import bulk path: the per-call Direct list (direct_calls, #90) is still not rebuilt for bulk dates -- skipNeon skips dcWriteEvents_, the end-pass copies counts only, and Remove Split Tabs deletes a tab without the prune's PCC-1 rebuild | → decision (does the admin-only per-call Direct tab need re-imported history? rebuildDirectCallHeldDates covers it by hand meanwhile)
- FO-261-20 | dashboard NeonRead.gs / DirectCallReport.gs before/after reports print counts as "609.0" (a JDBC double) | → this cycle

DOCUMENTATION UPDATES NEEDED:
- Done in this session: Operator State #56 and #26, neon-layer.md bulk bullet, fix-history BM-1 row, tests/README entry, CLAUDE.md subsystem list + neon-layer index line
---END BROAD SCAN IMPLEMENTATION SUMMARY---
