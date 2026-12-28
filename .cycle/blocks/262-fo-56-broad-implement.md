---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-56 (STH-7) — the rendered-UI gate, and one unit test, would have failed from 1 January 2027, stopping CI and `deploy.sh`'s dashboard gate.
New capabilities (G/ST): None
Files modified:
- tools/ui-harness/clock.js (new), gen-payloads.js, gen-phase3.js, build-harness.js, build-agent.js, drive-smoke.js, drive-admin.js, README.md
- tests/unit/deploy-tooling.test.js, release-readiness.test.js, caller-lookup.test.js
- docs/fix-history.md, tests/README.md

CHANGES:
FO-262-56 | tools/ui-harness/clock.js and the files that load it | The gate runs on a pinned day, 2026-10-21, whatever the real date is. The clock is set in Node before the server code loads and is first in `<head>` of every built page. Only the day is pinned; the time of day is real and keeps running. `UI_HARNESS_TODAY=YYYY-MM-DD` runs the gate as another day.
FO-262-56 | gen-payloads.js | The year-to-date fixture starts in the latest data day's year, as the app does. On 1-3 January it asked for a window ending before it began, and the generator crashed.
FO-262-56 | drive-smoke.js | "A date past the data" is worked out from the data; it was the fixed date 2026-12-31.
FO-262-56 | release-readiness.test.js | The wiring check counts its ages from the real clock, which the code under test reads.
FO-262-56 | caller-lookup.test.js | The G4 window counts back from the horizon. With its fixed start it would have passed the 366-day cap from about April 2027.
FO-262-56 | deploy-tooling.test.js | Two tests: every harness file that reads the clock loads the pinned one, before the server code, and both builders put it first in the page; the clock gives the pinned day in Node and in a page and leaves dated values alone.

TEST RESULTS: passed — 3,780 tests, 3,779 pass, 0 fail, 1 skipped (as before). INV-16 guard, module-deps check and lint:gas clean. The unit suite also passes as if on 2027-01-01, 2027-04-15, 2027-12-31 and 2028-02-29. ci:ui: all 20 driver runs at their minimum on the real date, and as if the real date were 2027-01-01 and 2027-03-17. 11 of 11 deliberate breakages caught, control green (a twelfth changed nothing and showed a guard line was unnecessary; removed). Regression scenarios: NOT APPLICABLE, no Apps Script file changed.
REGRESSION RISKS:
- The UI gate now sees one day only, so a client fault that appears only on certain dates (a month end, New Year) will not turn it red. Such a rule needs a unit test; the harness README says so.
- No product fault is hidden by the pin that we know of: in the January runs the client was right each time (a year to date of one day has no month bars). With the pinned day moved to 2027-03-17, past the clock change, five checks fail and all five only need a longer year to date; the 30-day and daily views that looked wrong there on 2026-12-28 pass (the earlier probe had shifted the date twice).
INVARIANTS AT RISK: None. No production code changed.
NET SCORE: 0 − 0 = 0 (test tooling only)

OPERATOR ACTIONS / DEPLOY:
- None for this item. (Still pending from earlier batches: push cdr-report + cdr-import together; deploy the dashboard. The 1 January date no longer matters for either.) | BLOCKS DEPLOY: N
Deploy: N/A — no Apps Script file changed

(Not complete in production until blocking operator actions are done AND
the deploy step is confirmed.)

FOLLOW-ON ITEMS: None

DOCUMENTATION UPDATES NEEDED:
- None from this item. Still pending from Batch 4: docs/invariants.md INV-16 should list the `csrNameKeyer_` pair.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
