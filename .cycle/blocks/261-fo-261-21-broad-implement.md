---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-21 -- new CDR Tools -> Bulk Export -> "Drop failed Neon-copy dates" (dropFailedBulkNeonDates) gives up on dates the BM-1 end-pass keeps failing and releases their split tabs; FO-261-22 (the simple part only) -- the end-pass's log helper bnLog_ no longer prints counts as "1.0"
New capabilities (G/ST): None
Files modified: apps-script/cdr-import/bulkNeonFinish.js, apps-script/cdr-import/CDR Tools.js, tests/unit/bulk-neon-finish.test.js, tests/README.md, docs/operator-state.md, docs/neon-layer.md, docs/fix-history.md, .cycle/STATE.md

CHANGES:
FO-261-21 | bulkNeonFinish.js / CDR Tools.js | New dropFailedBulkNeonDates, under the script lock (busy changes nothing). It clears only BULK_NEON_PENDING.failed; queued dates are untouched and nothing is written to Neon. With a UI it first shows a YES/NO listing each date and its failure, and No keeps them; an editor run proceeds. The menu item sits under Bulk Export. The finish alert and the summary email now name the drop item.
FO-261-22 | bulkNeonFinish.js | bnLog_ substitutes its %s arguments into one string before Logger.log, which is dcLog_'s rule. Apps Script formats a number in a %s slot as a Java Double, so "1 date(s) copied" had been printing as "1.0". Check result: about 525 other Logger.log format calls across the three projects pass bare numbers, so a full sweep is not a simple fix and is not done (FO-261-23).

TEST RESULTS: passed -- npm run ci: 3,358 pass / 0 fail (TZ=America/Chicago), INV-16 guard in sync, module-deps up to date; lint:gas clean (85 files). Bite-checked, each turns the suite red: the drop also clearing the queue, the drop skipping its confirmation, and bnLog_ passing numbers through.
REGRESSION RISKS: (1) Dropping a date is final for the end-pass. Neon keeps its old rows for that date, and Remove Split Tabs may then delete the tab, after which the per-call tables can only be fixed by re-importing the source. The confirmation says so. (2) bnLog_ now takes a format string as its first argument, and every existing call already passes one.
INVARIANTS AT RISK: None. The drop writes only cdr-import's own engine-state property, takes the script lock and writes neither a sheet nor Neon.
NET SCORE: 1 production fix (22: the end-pass's log lines print "1.0") − 0 new failure modes = 1. (21 is an owner-requested escape hatch: a date failing every retry had not yet happened in production.)

OPERATOR ACTIONS / DEPLOY:
- None | BLOCKS DEPLOY: N
Deploy: CDR Import: `cd apps-script/cdr-import && clasp push -f`

FOLLOW-ON ITEMS:
- FO-261-23 | all three projects: about 525 Logger.log format calls pass bare numbers and print "N.0" | → won't do (cosmetic; fixed where the owner reads logs every batch -- the before/after reports, the bulk end-pass, and dcLog_ already did it for the Direct tools; a 525-site sweep is churn without a reader. Reopen per tool if one is read often)

DOCUMENTATION UPDATES NEEDED:
- None. Done in this session: Operator State #56, neon-layer.md bulk bullet, fix-history row, tests/README entry
---END BROAD SCAN IMPLEMENTATION SUMMARY---
