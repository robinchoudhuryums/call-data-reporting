---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (no scan findings in scope)
New capabilities (G/ST):
- G1d (part), G1e, G1f (part), G1g -> RCC-1: the RingCentral call-log converter for every call shape the two real days (2026-12-22, 2026-12-23) proved. Not wired into the import.
- Two read-only menu tools: "Try the converter on a day", "How 8x8 writes a day".
Files modified: apps-script/cdr-import/ringCentralCalls.js (new), apps-script/cdr-import/CDR Tools.js, tests/unit/ringcentral-calls.test.js (new), tests/README.md, CLAUDE.md, docs/ringcentral-migration-plan.md, docs/operator-state.md, docs/regression-scenarios.md, docs/architecture.md, docs/next-steps.md, docs/fix-history.md, .cycle/STATE.md, .cycle/blocks/262-cutover-plan.md, .cycle/blocks/262-r2a-broad-implement.md

CHANGES:
G1d | ringCentralCalls.js | A Detailed record -> a neutral call (steps, whose phone rang) -> the 8x8 leg tree: menus legs 1-2, first queue leg 3, then 4, 5; the queue leg carries the queue wait; one ring row per person per moment; answered only when a person's phone connected
G1d | ringCentralCalls.js | Sister-company, fax and rejected calls left out and counted; queues this project does not recognize are read as menus AND named
G1e | ringCentralCalls.js | A person's extension comes from the roster by name, RingCentral's own as the fallback
G1f | ringcentral-calls.test.js | The measured shapes through the REAL DQE, QCD, inbound, outbound, direct and CDR Output engines against hand counts (CSR Transfer engine not run: it needs the transfer example)
G1g | ringCentralCalls.js | Every unproven shape is refused by name and counted; every record read is in exactly one count
tool | CDR Tools.js, ringCentralCalls.js | previewRingCentralDay, describe8x8Day: read-only; no caller's number, name or call id

TEST RESULTS: passed -- 3,874 of 3,875 (1 skipped, as before); lint:gas, the INV-16 guard and module-deps clean; ten planted faults, all caught (one only after a test case was added). The UI gate was not run: no dashboard file changed. S81's new steps need the owner's live account.
REGRESSION RISKS: None for current data: no import path calls the converter (pinned). The only live change is two menu items.
INVARIANTS AT RISK: None. INV-06 / 07 / 08 / 21 / 23 / 57 are exercised by the converted day; no engine was edited.
NET SCORE: 0 production fixes - 0 new failure modes = 0 (new capability only)

OPERATOR ACTIONS / DEPLOY:
- Run "Try the converter on a day" for 2026-12-22 and "How 8x8 writes a day" for any recent day; paste both | BLOCKS DEPLOY: N
- Stage six calls on one day (the five + one that goes to voicemail), then paste "Check API access" and "Describe this export" for that day | BLOCKS DEPLOY: N (blocks R2b)
Deploy: cd apps-script/cdr-import && clasp push -f (only to use the two tools)

FOLLOW-ON ITEMS:
- FO-262-69 | cdr-import ringCentralCalls.js -- A11-A13 are inferred 8x8 conventions; read them off a real day | -> this cycle (R2b)
- FO-262-70 | cdr-import ringCentralCalls.js `timesOf` -- the call log has no ring / talk / hold split; join the export's seconds; the nightly API pull (G1n) cannot replace the export | -> this cycle (R2b)
- FO-262-71 | cdr-import converter -- no Departments value, so no final department or answering agent on converted inbound calls; the roster department could fill it | -> this cycle (R2b)
- FO-262-72 | cdr-import converter -- queue extensions are RingCentral's, the config holds 8x8's | -> this cycle (R3, G1k)
- FO-262-73 | cdr-import ringCentralAdapter.js -- blank Context, no "+", hop-order leg ids: reduce it to the seconds source | -> this cycle (R2b)
- FO-262-74 | cdr-import R3 -- 8x8's file is a Pacific day, the API read here a Central one | -> this cycle (R3)
- FO-262-75 | cdr-import converter -- voicemail calls are refused; the only examples were the sister company's | -> this cycle (R2b)

DOCUMENTATION UPDATES NEEDED: None (done in this change)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
