---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: WWP-1 (found while implementing G5, needed by it): the My Department work-window line had never been visible since it shipped on 2026-05-28
New capabilities (G/ST): G5: the work-window line states the selected department's own start, or both; ST1: "same day, any window" test over every reader of agent call data
Files modified: apps-script/department-dashboard/{InboundReport.gs, Code.gs, Config.gs (comment), dashboard.html, script-1-core.html, script-4-nav.html, script-5-dept.html, styles.html}, tests/unit/{same-day-any-window,work-window-pill}.test.js (new), tests/README.md, tools/ui-harness/{gen-payloads.js, build-harness.js, drive-subqueue.js, ci.mjs}, CLAUDE.md, docs/{invariants, client-ui-conventions, regression-scenarios, fix-history, next-steps, module-dependencies}.md, .cycle/{STATE.md, blocks/262-cutover-plan.md, blocks/262-e2a-broad-implement.md}

CHANGES:
G5 | InboundReport.gs, Code.gs | `deptWorkWindowKind_` reads a department's mapped queues (its sub-queues included) and answers standard, early (all CSR-family queues) or both; `workWindowPayload_` sends that for the departments the viewer can open; a failed config read leaves the standard text
G5 | script-1-core.html, script-5-dept.html, styles.html | the line is repainted on every department load; when both apply it reads "... some queues from 8:00 AM CST" and the tooltip names them; it wraps on a phone
G5 | dashboard.html, script-4-nav.html | two Help sentences and the "Unique" tooltip no longer state 8:30 as everyone's start
WWP-1 | script-1-core.html | the line's class is display:none and the client cleared the inline style instead of setting one; it now sets `block`
ST1 | tests/unit/same-day-any-window.test.js | seven workdays with the queues renamed and the call ids changing format half way, two quiet days for a sub-queue, a crossover agent, an all-department and a one-department exception day; every reader over all 28 windows, sheet and Neon branch, against figures taken from the fixture; a new reader fails the last test until it is driven or exempt with a reason

TEST RESULTS: passed -- 3,816 pass, 0 fail, 1 skipped; lint:gas clean; INV-16 guard and module-deps clean; ci:ui passed (20 of 20 driver runs); 13 of 13 bite checks go red. ST1 found no production fault. Scenario S2 has a new step for the line; the rendered half is driven in drive-subqueue.js, the live half (your real Dept Config) needs the owner.
REGRESSION RISKS: a line managers have never seen now shows at the top of My Department (about 24 px on a desktop, 2-3 text lines on a phone). Opening the page can read the Dept Config once more when the sign-in cache already answered.
INVARIANTS AT RISK: None. INV-06 (the constants are untouched; its text now names both pages that show the early window). INV-01 (read-only). No cache key or report payload changed (INV-30).
NET SCORE: 1 − 0 = 1

OPERATOR ACTIONS / DEPLOY:
- After the deploy, open My Department on CSR: the line must read 8:00 AM - 5:00 PM CST. If it reads 8:30 with "some queues from 8:00 AM", add CSR's raw queue name to Dept Config "Inbound queue aliases" | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `clasp push -f` from repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy (or `scripts/deploy.sh .`)

FOLLOW-ON ITEMS:
- FO-262-62 | Data.gs applyQueueSplitToRows_ + script-5-dept.html: a queue renamed in the phone system and not yet mapped in Dept Config makes a longer window count NONE of the new days for that department (the old name still matches, so nothing falls open); the payload names the queue, My Department shows nothing, only the Health page's `queue-unmapped` row does. The RingCentral switch must map every new queue name before the first import under it | → this cycle (R3, G1k)
- FO-262-63 | script-9-inbound-direct.html + dashboard.html: the Inbound report's "before 8:30 AM CST" row and window note, the Direct Calls note and the direct-line "Work hours" row still state one start; the Inbound figures already use 8:00 for the CSR queues (PC-9) | → next audit

DOCUMENTATION UPDATES NEEDED:
- None (done in this batch)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
