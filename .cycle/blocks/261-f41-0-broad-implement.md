---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (F41 itself stays a decision; this is the read-only sizing the owner asked for first, 2026-12-02)
New capabilities (G/ST):
- F41-0 — `diagnoseQueueSplitTalk` (cdr-import, read-only): how much per-queue talk would move if the split gave an overflow call's talk to the queue that ANSWERED; computed by the DQE build itself through a new read-only probe mode
Files modified:
- apps-script/cdr-import/buildDQEHistoricalData.js + apps-script/cdr-report/buildDQEHistoricalData.js (INV-16 pair: `opts.splitProbe`)
- apps-script/cdr-import/queueSplitTalkProbe.js (NEW), CDR Tools.js (Diagnostics menu item)
- tests/unit/queue-split-talk-probe.test.js (NEW), tests/README.md
- CLAUDE.md (CDR Import file list; Operator State index #97), docs/operator-state.md (#97), docs/fix-history.md (F41-0)

CHANGES:
F41-0 | buildDQEHistoricalData.js (both copies) | `opts.splitProbe` (an object): the duplicate guard is skipped (so an already-built date can be probed), the expected-date refusal logs no Pipeline Health row, each agent's in-window queue legs (queue, parent call, answered, missed, start) and own talk per parent call are pushed to `splitProbe.agents`, and the build RETURNS right after its outputRows check -- before the widen, every sheet write, the Neon mirror, Pipeline Health and the ledger. Without the option nothing changes (pipeline-build / queue-split / build-ledger suites green).
F41-0 | queueSplitTalkProbe.js | `diagnoseQueueSplitTalk()`: every held `Call_Legs_<date>` tab (newest first, within 80% of the bulk time budget) through the build's probe via a Raw Data stand-in (`qsTalkRawShim_`, the tab's display values sliced to MAX_COLS as the import stages them, parent = the target workbook for the roster). Pure `qsTalkCompare_` = today's rule through the build's own `dqeQueueSplitForAgent_` vs the alternative (talk + "has talk" count to the queue of the agent's earliest ANSWERED leg on the call; a call with no answered leg keeps today's queue); pure `qsTalkAggregate_` per queue. Logs a VERDICT (calls and minutes that would move, of the totals), per queue (answered; talk minutes and average now -> alternative; calls moving out / in) and sample call ids; returns the same. Unique calls stay on the earliest leg's queue under both rules.
Tests | queue-split-talk-probe.test.js | Probe mode returns legs + talk and writes nothing even for a date already built (DQE sheet byte-identical, no Pipeline Health row, no ledger, Neon writer throws if called); the comparison (an overflow call's talk moves to the answering queue, an unanswered call's stays, the aggregate); the tool end to end over a held tab, writing nothing.
Bite-checks: 3 mutations, each turns its test red and is restored -- the probe still hitting the duplicate guard, the probe falling through to the writes, the alternative ignoring the answering queue.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,307 tests, 3,306 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean. Failures met on the way, all from this session: cross-file-pins' R46 rule (my fixture pinned to the script timezone without a reason -- the pin dropped; the suite passes under the live split). `npm run ci:ui` not run: no dashboard file changed.
Regression scenarios: S5 / S34 (the daily DQE build) -- NOT APPLICABLE here (live deployment); the build's default path is untouched by construction (`splitProbe` null).

REGRESSION RISKS:
- F41-0: one new branch in the DQE build; with no `opts.splitProbe` every line runs as before.
- F41-0: the probe reads the source tab's display values directly, where the build normally reads Raw Data after staging; a cell Sheets re-renders on staging could differ (parent / call ids, start times) -- the tool is a sizing estimate, not a parity check.

INVARIANTS AT RISK:
- INV-16 — both copies changed identically; the guard is clean.
- INV-08 / INV-07 — the probe reads the build's own talk and window legs; nothing restated.
None violated.

REFLECT:
- F41-0: (a) NO (new capability, read-only). (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- After the cdr-import (and cdr-report) deploy, run CDR Tools > Diagnostics > "Queue split: talk if it followed the answer (F41)" and decide F41 BEFORE the long backfill (#56). | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `scripts/deploy.sh apps-script/cdr-import`
- CDR DQE Pipeline: `scripts/deploy.sh apps-script/cdr-report` (the byte-identical build copy)
(Not complete in production until the deploys are confirmed.)

FOLLOW-ON ITEMS:
- None (F41 remains the owner's decision, now with this tool)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #97 + its CLAUDE.md index line, the CDR Import file list, fix-history F41-0, tests/README.md).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
