---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-19 -- the BM-1 end-pass now rebuilds each bulk date's per-call Direct list (direct_calls, #90) from its Call_Legs tab, in the same transaction as the counts; FO-261-20 -- the two before/after reports no longer log counts as "609.0"
New capabilities (G/ST): None
Files modified: apps-script/cdr-import/directCallMetrics.js, apps-script/cdr-import/bulkNeonFinish.js, apps-script/department-dashboard/Util.gs, apps-script/department-dashboard/NeonRead.gs, apps-script/department-dashboard/DirectCallReport.gs, tests/unit/bulk-neon-finish.test.js, tests/unit/direct-call-metrics.test.js, tests/unit/dqe-before-after.test.js, tests/README.md, docs/operator-state.md, docs/neon-layer.md, docs/fix-history.md, docs/module-dependencies.md, .cycle/STATE.md

CHANGES:
FO-261-19 | directCallMetrics.js | Extracted dcComputeDayFromRaw_ from buildDirectCallFromRaw_, unchanged: the P-4 date check, the C-5 roster check, the S2C-3 off-day drop, the engine with events and the DID-1 dial-in reading, writing nothing. buildDirectCallFromRaw_ is now that compute plus its writes. dcReplaceDateInNeon_ takes an optional `events` argument and writes direct_calls before its one commit; backfillDirectCallToNeon passes none, so it is unchanged.
FO-261-19 | bulkNeonFinish.js | New bnDirectEvents_ reads the date's Call_Legs tab and runs dcComputeDayFromRaw_ with expectedDate, using the DO NOT EDIT! roster. In bnMirrorDate_ the Direct step passes the events to dcReplaceDateInNeon_ (counts and list in one transaction) and records the FO-261-12 'DirectCalls' build-ledger row. A missing tab keeps the old list and the summary says so. A compute refusal fails the date ("Direct calls list: ...") but still replaces the counts. bnRun_ runs dcEnsureEventsTable_ in autocommit. The summary line gains "direct calls listed N", and the budget comment is updated.
FO-261-20 | Util.gs / NeonRead.gs / DirectCallReport.gs | New Util.gs::logPlain_ stringifies number arguments before Logger.log; Apps Script formats a number in a %s slot as a Java Double. compareDqeBeforeAfter_ and compareDirectBeforeAfter_ log through it.

TEST RESULTS: passed -- npm run ci: 3,355 pass / 0 fail / 1 skipped (TZ=America/Chicago), INV-16 guard in sync, module-deps up to date; lint:gas clean (85 files). Bite-checked, each turns the suite red: the events argument dropped from the end-pass, the per-call list committed outside the counts transaction, a compute refusal skipping the counts replace, and logPlain_ passing numbers through.
REGRESSION RISKS: (1) Each bulk date now costs one more Call_Legs tab read plus the Direct compute (roughly +20 s); the budget reschedule absorbs it. (2) A date whose per-call compute is refused (stray first row, empty roster read) is now FAILED and its split tab is kept; before, it read as done with a stale list. A menu retry fails the same way until the cause is fixed. (3) The extraction moved code between two functions; the direct suites and build-ledger cover the build unchanged.
INVARIANTS AT RISK: None. INV-16 (neither duplicated file touched), INV-56 (the pass's own connection), INV-62 (the list stores hashes only, the daily writer's tuple), INV-01 (logPlain_ writes no sheet) all hold.
NET SCORE: 2 production fixes (19: every bulk batch left direct_calls stale until a hand run; 20: the owner's before/after logs read "609.0") − 1 new failure mode (a refused per-call compute keeps the date FAILED with its tab held until the cause is fixed, documented) = 1

OPERATOR ACTIONS / DEPLOY:
- None | BLOCKS DEPLOY: N
Deploy: CDR Import: `cd apps-script/cdr-import && clasp push -f`
Deploy: Department Dashboard: `clasp push -f` from repo root, then Manage deployments → New version (or `scripts/deploy.sh .`)

FOLLOW-ON ITEMS:
- FO-261-21 | cdr-import bulkNeonFinish.js: a date that fails the same way on every retry (e.g. a refused per-call compute) stays in BULK_NEON_PENDING.failed and holds its split tab with no way to drop it but editing the property | → decision (owner: add a "drop failed dates" menu item, or accept)
- FO-261-22 | dashboard / cdr-import / cdr-report: other editor-run diagnostics also pass bare numbers to Logger.log format strings and print "N.0" (cosmetic) | → next audit

DOCUMENTATION UPDATES NEEDED:
- None. Done in this session: Operator State #56 and #90, neon-layer.md bulk bullet, fix-history row, tests/README (bulk-neon-finish, dqe-before-after), module-dependencies.md regenerated
---END BROAD SCAN IMPLEMENTATION SUMMARY---
