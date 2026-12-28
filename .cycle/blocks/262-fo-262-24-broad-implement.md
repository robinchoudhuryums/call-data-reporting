---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-24 | the bulk run a person clicks through now stops after three failing dates in a row, as the unattended run does (FWO-6; owner ruling 2026-12-23 "Stop UI run too")

New capabilities (G/ST): None

Files modified:
- apps-script/cdr-import/autoImport.js
- apps-script/cdr-import/finishOwed.js
- apps-script/cdr-import/propRegistry.js
- tests/unit/finish-owed.test.js
- tests/README.md
- docs/operator-state.md (#106)
- docs/fix-history.md (FWO-6; FWO-1's constant name)

CHANGES:
FO-262-24 / FWO-6 | cdr-import/autoImport.js | The three-in-a-row stop is the DEFAULT for `bulkQueueRun_`, so `processBulkQueue` (Resume Bulk Processing) has it too. Its "Stopped" alert names the last failed date, how many dates are left, and that Resume goes on. The constant is renamed `BULK_MAX_FAIL_STREAK_` (was `BULK_HEADLESS_MAX_FAIL_STREAK_`). The count is now queue state -- Script Property `bulkFailStreak`, saved beside `bulkIndex` after every date -- so it carries across time-limit pauses and across the UI and unattended runs. It starts from zero on a new queue (index 0), is reset to zero when the run stops on a streak (going on is the person's decision), and is deleted when the run closes (both closing paths). `maxFailStreak: 0` still switches the rule off for a caller.
FO-262-24 / FWO-6 | cdr-import/finishOwed.js | The session no longer carries its own copy of the count or passes the limit; it takes the core's default and the queue's own count.
FO-262-24 / FWO-6 | cdr-import/propRegistry.js | `bulkFailStreak` registered (engine state).

TEST RESULTS: passed -- `TZ=America/Chicago node --test`: 3,640 tests, 3,639 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean. `npm run ci:ui` not re-run (no dashboard file changed). Bite checks: 8 of 8 mutations turn their named test red (one needed a different mutation -- the first contained a double quote the script refuses). NOT walked: Regression Scenario S77 and the pipeline scenarios (they need the deployed project).

REGRESSION RISKS:
- A hand-run bulk queue that used to continue through "not fully rebuilt" dates to its closing alert now stops after three in a row. Nothing is lost -- the queue stays open and Resume continues -- but a person who expects one alert at the end sees a "Stopped" alert earlier.
- A thrown date still asks "Continue?" first; answering Yes three times in a row now ends in the stop alert as well.
- The count is read from a Script Property; if it cannot be written the run goes on with the in-memory count (the guard is best-effort, the rebuild is not affected).

INVARIANTS AT RISK: None (INV-44: no new step name -- the stop logs the existing `bulkBackfill:paused` failure row; INV-16 files untouched).

NET SCORE: 0 − 0 = 0
(Would not have fired this month as far as is known: no bulk run on record hit three "not fully rebuilt" dates in a row. No new failure mode: the stop leaves the queue open and resumable.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import (with the H2 push; same project) | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `cd apps-script/cdr-import && clasp push -f`

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS: None

DOCUMENTATION UPDATES NEEDED:
- None beyond the three items already listed in the H2 block (Operator State #56's body, a known-issues entry, the Batch 2 scenario lines)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
