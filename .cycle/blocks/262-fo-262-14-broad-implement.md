---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-14 (scan F4, the inbound half; owner ruling 2026-12-22 "keep it and mark it") -> CNH-7 | a call an employee places and hands to a colleague stays in the inbound capture but is marked, so no inbound figure counts it

New capabilities (G/ST): None

Files modified:
- apps-script/cdr-import/inboundCalls.js, outboundCalls.js (comment)
- apps-script/cdr-import/buildDQEHistoricalData.js + apps-script/cdr-report/buildDQEHistoricalData.js (the INV-16 pair: rule version 3)
- apps-script/department-dashboard/Util.gs, CallerLookup.gs, AgentDay.gs, InboundReport.gs (comment), SystemHealth.gs
- apps-script/department-dashboard/script-5-dept.html, script-10-escalations.html
- tests/unit/outbound-handover.test.js (19 tests, 7 new), tests/README.md
- docs/operator-state.md (#104), docs/per-call-capture.md, docs/fix-history.md (CNH-7), docs/module-dependencies.md, CLAUDE.md

CHANGES:
FO-262-14 / CNH-7 | cdr-import/inboundCalls.js | `icMarkPlacedHandOvers_`, run last in `buildInboundCallRecords_`: on a placed-and-handed-over call (the rule the outbound capture and the Direct build already share) it sets `is_internal` = TRUE, `origin_agent` / `origin_dept` = the placer, and `related_call_id` = the call's own id with `related_call_kind` = `outbound`. Disposition, first agent, wait, caller hash and journey do not move. The two diagnostics that list internal records skip hand-overs.
FO-262-14 / CNH-7 | buildDQEHistoricalData.js (both copies), SystemHealth.gs | Not retroactive: build-ledger rule version 3, output Inbound.
FO-262-14 / CNH-7 | dashboard Util.gs, CallerLookup.gs, AgentDay.gs | `isPlacedHandOverRow_` reads the mark (the self-link). The call path and the agent-day row carry `handOver`; the agent-day read asks for the two link columns through to_jsonb.
FO-262-14 / CNH-7 | script-5-dept.html, script-10-escalations.html | The call path says "Placed by <name>, then handed over — not a call the customer placed" with a link to the outbound record; the agent's day lists it as "Outside party, via <name>" and "handed over", never "internal".

Rejected on the way: routing these calls through the existing internal-origin control flow. That path scopes answered / wait / abandon to the originator's legs, writes no caller hash and can drop the record after the transfer match -- all wrong for a call with a live outside party. Only the stored fields are set.

TEST RESULTS: passed. `TZ=America/Chicago node --test`: 3,606 tests, 3,605 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean; `npm run ci:ui` all stages passed. 11 bite checks: 10 bite; the 11th removes a guard that cannot be reached (an internal-origin call has no Incoming leg, so it is never a hand-over) and is defensive only. Not walked, because they need a deployed project: S38, S47, S56 and the call-path drill.

REGRESSION RISKS:
- Every inbound figure loses these calls once a date is re-imported: the Inbound report, the heatmap, the callback denominators. That is the ruling; a date still on the old rule keeps counting them until rebuilt.
- A hand-over the colleague did not answer no longer counts as an unreturned direct-line call.
- A hand-over into a QUEUE that nobody answered now counts on the "Transfers not answered" tile, like any other unanswered internal call into a queue.
- The self-link lets the receiving dept's manager open the OUTBOUND record of the same call (the existing "the link is the capability" rule). It is the same call they can already open as an inbound record.
- A reader that takes every `is_internal` row for an internal request, or every outbound-linked row for an assist placed during another call, is wrong for these rows. The five dashboard readers and the cdr-import diagnostics were checked; team-tools does not read this table.

INVARIANTS AT RISK: None. Checked: INV-16 (pair in sync), INV-57 (the record's figures are not re-scoped), INV-60 (no new export column -- the mark uses columns the tab already carries), INV-62 (no number or hash added to a payload), INV-63 (the two link columns are read through to_jsonb in the new read), INV-30 (no aggregation code changed; the data change reaches caches through the freshness tag).

NET SCORE: 1 − 1 = 0
(Production fix: the Inbound report counted a call no customer placed. New failure mode, documented: the same call id is in both tables by design, and a reader that assumes otherwise is wrong.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import and cdr-report, deploy the dashboard (same three as Batch 2; nothing extra). | BLOCKS DEPLOY: N
- To apply the mark to stored dates: re-import them (#56) or run `backfillInboundCalls(.., true)` inside the Call_Legs window. The Health `rule-register` row will list dates built before rule v3. | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `cd apps-script/cdr-import && clasp push -f`
- CDR DQE Pipeline / CDR Reporting Tools: `cd apps-script/cdr-report && clasp push -f`
- Department Dashboard: `clasp push -f` from repo root, then Apps Script editor -> Deploy -> Manage deployments -> pencil -> Version: New version -> Deploy (or `scripts/deploy.sh .`)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-18 | cdr-import: nothing counts how many placed-and-handed-over calls a day holds; a read-only count over the held Call_Legs tabs (icPlacedHandOverRoots_) would say whether re-importing old dates for rules v2 / v3 is worth it | -> this cycle (H3, with the other checks)
- FO-262-19 | cdr-import transferFilter.js: it takes a call for "captured" only when the inbound record is not internal, so a marked hand-over now reads as uncaptured in the transfer-shape probe (a read-only dialog; its tests pass) | -> next audit

DOCUMENTATION UPDATES NEEDED:
- docs/next-steps.md: the cycle 262 row (Batch 2 and F4 complete)
- docs/regression-scenarios.md: S47 / S56 could gain a line for a handed-over call's wording
- (Already done: Operator State #104, per-call-capture.md, fix-history CNH-7, tests/README.md, CLAUDE.md index)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
