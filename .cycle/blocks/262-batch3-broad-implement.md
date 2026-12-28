---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F2 (QSV-1) — a one-day view could show a sub-queue department its agents' all-queue numbers: a window with no call on the department's own queue was treated as a mapping fault. Includes the day quick view, the daily alert and digest, and the agent-day header.
- F8 (QSV-2; FO-261-1) — the prior and trend windows took the current window's queue-split verdict, so a renamed queue narrowed earlier periods to zero.
- F38 (QSV-3) — the agent picker's "Active" group was decided on all-queue activity.
- F50 (QSV-4) — the agent-day view used the agent's first roster home for the exception-day mark, the own-queue cue, the usage row and meta.department.
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/Data.gs
- apps-script/department-dashboard/IndividualReport.gs
- apps-script/department-dashboard/InsightsReport.gs
- apps-script/department-dashboard/MissedCallsReport.gs
- apps-script/department-dashboard/CompanyOverview.gs
- apps-script/department-dashboard/AgentHome.gs
- apps-script/department-dashboard/Util.gs
- apps-script/department-dashboard/AgentDay.gs
- apps-script/department-dashboard/script-10-escalations.html (one comment)
- tests/unit/queue-split.test.js, manager-numbers.test.js, agent-day.test.js, cache-version-sync.test.js, cross-file-pins.test.js
- docs/fix-history.md, docs/operator-state.md (#41), docs/per-call-capture.md, docs/invariants.md (INV-30), docs/regression-scenarios.md (S80), docs/module-dependencies.md (regenerated), tests/README.md, CLAUDE.md

CHANGES:
F2 | Data.gs | `applyQueueSplitToRows_`: a window with queue names observed and none matched is rolled back only when it cannot be shown QUIET (new `qsQuietWindow_`). Quiet needs both: every observed name is claimed by some department (`qsClaimedQueues_`, each department's own queues; an unclaimed name may be this department's queue renamed, so it stays a fault) and the mapping is live — a roster row matched among the rows in hand, else within the 28 days ending at the window (`qsMappingLive_`: one DAL read on the active source with the sheet behind it, roster rows only, cached 6 h as `qsLive:v1`; an unreadable answer is never cached). Anything unknown is "not quiet", the old fall-open. New `opts.evidenceSpan` lets a caller declare its rows complete so no read happens. The helper's result gains `verdicts` and `quiet`; My Department's meta gains `queueSplitQuiet`.
F2 | MissedCallsReport.gs, CompanyOverview.gs | Pass `evidenceSpan` (their rows are complete for the span), so the Overview and the Missed section never trigger the lookback read.
F8 | Data.gs, IndividualReport.gs, InsightsReport.gs | New `opts.verdictWindows` (the shown window first). `computeSummary_`, the Individual Report and Insights name the windows they show; each is judged on its own evidence and rows outside them per calendar month. If the shown window falls open, everything is rolled back with it (one basis on screen, as before). My Department's meta gains `queueSplitPriorFellOpen`. `verdictFromIso` (Overview, agent app) is unchanged.
F2, F8 | Data.gs + six reader files | New `queueSplitCacheTag_()` (`dept-q2` / `off`) replaces the bare scope in every narrowed surface's cache key, so payloads computed under the old rule are not served after deploy; `off` keys are unchanged.
F38 | Util.gs | `computeActiveAgentsInRange_` narrows its rows through the same helper under `dept` (the sheet path then reads through col AI; `off` keeps the 8-column read) and its cache key carries the tag.
F50 | AgentDay.gs | New `agentDayViewDept_` decides the department once (the requested one only if it is a roster home the viewer owns); `getAgentDay` / `getAgentDayStrip` set `scope.dept` from it, so the narrowing, the exception-day mark, the own-queue cue, the usage row and `meta.department` agree.
F2, F8, F38, F50 | tests | queue-split.test.js +11 tests, manager-numbers.test.js +3 (the scan's 55-vs-4 repro through `getDepartmentSummary`; the prior window across a rename; the picker on both read sources), agent-day.test.js +1; three source pins updated; `qsLive` registered in cache-version-sync (three lists) and `qsMappingLive_` in the exception-day reader list.

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,686 tests, 3,685 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean (93 files, 3 projects); `npm run ci:ui` all stages passed. Bite checks: 45 of 45 mutations turn the named test red (one further mutation is behaviour-equivalent and was not counted). Regression Scenarios: NOT walked — S80 (new) and the overlapping S4, S6, S11–S14, S35, S37, S43, S47, S56, S62 need the deployed dashboard with `QUEUE_SPLIT_SCOPE=dept`; nothing here has run in Apps Script.
REGRESSION RISKS:
- Figures change in production for sub-queue departments: a window in which their own queue was silent now reads zero where it read the agents' all-queue totals. That is the fix, but managers will see numbers move, including in alert and digest emails.
- A department whose MAIN raw queue is claimed by another department, while it still matches a minor queue of its own, now reads zero on days the minor queue is silent (before: all-queue). The attribution audit cannot see this case (FO-262-36).
- After a queue rename with only the new name listed, a prior window or trend month shows all-queue figures beside narrowed current ones. Nothing on screen says so; My Department's meta carries a flag, the Individual Report and Insights carry none (FO-262-35).
- An unmapped queue name on a department's rows blocks the quiet verdict, so that department's quiet days keep falling back to all-queue figures until the queue is mapped.
- A quiet short window costs one extra 28-day read per department and day (cached 6 h), on the web path and in the alert and digest triggers.
- The picker's sheet read is wider (35 columns instead of 8) under `dept`; its result is cached 6 h.
INVARIANTS AT RISK: None broken. Touched and re-checked: INV-30 / INV-09 (the rule change is versioned through `queueSplitCacheTag_`, not per-prefix bumps — recorded in the INV-30 entry; new prefix `qsLive:v1` registered), INV-36 (the new key hashes its queue and roster lists), INV-53 (a floater's rows are narrowed in the picker like the report bodies; no total changes), INV-67 (the lookback goes through the DAL's span read), INV-01 (no write added), INV-04 (roster match stays exact).
NET SCORE: 3 − 2 = 1 (F2: fired this month — probably yes, on any one-day view of a sub-queue whose own queue was silent; not confirmable from code; new failure mode YES, FO-262-36. F8: fired NO — needs a renamed queue; new failure mode YES, the mixed-basis comparison. F38: fired YES; new failure mode NO. F50: fired YES, low impact; new failure mode NO.)

OPERATOR ACTIONS / DEPLOY:
- After the deploy, open Admin → Health and confirm the `queue-unmapped` row is clear; if not, run `auditQueueSplitAttribution()` (Operator State #41) and map the queue it names. An unmapped queue on a department's rows keeps that department's quiet days on all-queue figures. | BLOCKS DEPLOY: N
- Tell the sub-queue managers (PAP, Spanish, PAK) that one-day figures may drop on days their own queue took no call. | BLOCKS DEPLOY: N
- Walk S80 once. | BLOCKS DEPLOY: N
- At the phone-system cutover, keep each OLD raw queue name in "Inbound queue aliases" beside the new one. | BLOCKS DEPLOY: N
Deploy: Department Dashboard — `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy). No cdr-import or cdr-report change in this batch.

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-34 | Data.gs computeSummary_: an agent's `queueScoped` flag is ANDed over the PRIOR window's rows too, so when the prior window is on a different basis (QSV-2) a crossover agent's narrowed current row reads un-scoped in the combined view's de-dup; it lands in L7's "figures differ, left summed" (correct) unless the two departments' figures happen to be equal | → next audit
- FO-262-35 | client (My Department, Individual Report, Insights): nothing on screen says a comparison or trend month is on an all-queue basis, or that a zero is a quiet-window verdict; the chip that could is hidden by owner ruling (`SUBQ_BAR_HIDDEN_`), and the IR / Insights payloads publish no verdict | → decision (show a short note when a comparison mixes bases, or stay silent)
- FO-262-36 | Data.gs qsQuietWindow_: a department whose main raw queue is claimed by another department, but which still matches a minor queue, reads zero on days the minor queue is silent; `auditQueueSplitAttribution()` cannot see it. A check that a department's narrowed share of its roster's volume is not implausibly small would | → next audit
- FO-262-37 | CompanyOverview.gs, AgentHome.gs: both still use `verdictFromIso` (one span decides the whole fetch — NUM-4 / VS-1, deliberate), so a rename inside the year-to-date or trend span is not judged per period there | → next audit

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote (fix-history QSV-1..4, operator-state #41, per-call-capture agent-day passage, INV-30, S80, tests/README.md, CLAUDE.md queue-split bullet). `docs/sub-queue-split-plan.md` still describes the fail-open as it was before QSV-1; it is a plan document, so /sync-docs can decide whether to add a pointer.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
