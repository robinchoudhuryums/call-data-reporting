---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-16 -- `runDirectBeforeAfterReport`, the Direct twin of FO-261-15: a read-only per-date before/after report for the Direct-call history backfill (rebuilt `Direct Call History` sheet vs Neon `direct_call_history`, before `backfillDirectCallToNeon()`)
New capabilities (G/ST): None
Files modified: apps-script/department-dashboard/DirectCallReport.gs, apps-script/department-dashboard/Config.gs, tests/unit/dqe-before-after.test.js, tests/README.md, docs/operator-state.md (#26, #56), docs/fix-history.md, docs/next-steps.md, docs/module-dependencies.md (regenerated), .cycle/STATE.md

CHANGES:
FO-261-16 | DirectCallReport.gs | compareDirectBeforeAfter_ + runDirectBeforeAfterReport (assertAdmin_), pure dcBeforeAfterByDate_ / dcBaFigures_ / dcBaDeptLine_, and dcNeonHistoryRows_ (one json_agg over direct_call_history for the window, setQueryTimeout(60), metered as 'direct-before-after', connection closed in finally, null on any failure). AFTER is read by directCallSheetRows_ (the report's own sheet-fallback reader, by position). Window from DIRECT_BEFORE_AFTER_FROM/_TO (no default, <= 31 days). Per date: status changed / same / new / gone (any of the 14 stored columns differing marks it changed); each department's answered / missed / missed while busy / talk / answer rate (directCallAnswerRate_, busy misses out) / calls to colleagues (DO-1) / calls to outside numbers before -> after; (agent, department) rows added / dropped (B-1); the five largest per-agent changes; duplicate rows summed and named. Logs that it must run BEFORE backfillDirectCallToNeon(), and warns when every date is unchanged that the backfill may already have run. Writes nothing; the window is kept.
FO-261-16 | Config.gs | DIRECT_BEFORE_AFTER_FROM / _TO registered as 'tool' in PROP_REGISTRY_.
FO-261-16 | dqe-before-after.test.js | six Direct tests: the per-date comparison and the department line (rate excludes busy), a non-headline column still reads changed / same / new, the log incl. "BEFORE backfillDirectCallToNeon()" and the all-unchanged warning, the four refusals (no window, over 31 days, no sheet, Neon unreachable), the Neon read's column mapping / SQL / close-on-failure, the admin gate; every run asserts no property written.

TEST RESULTS: passed -- node --test 3,327/3,327 (TZ=America/Chicago); npm run lint:gas clean; scripts/check-duplicated-files.sh clean; module-deps regenerated (--write) after --check flagged the new DirectCallReport.gs edges. No client file changed, so ci:ui was not re-run. Regression scenario S67 (Direct Calls report) overlaps DirectCallReport.gs: NOT APPLICABLE -- no existing function in the file changed; the new code is an editor-run tool no report path reaches.
REGRESSION RISKS: None for the report -- the additions are new functions only; computeDirectCallReport_ and its sheet fallback are untouched. The tool itself reads the whole window from Neon in one json_agg (31 days of per-(agent, dept) rows, far smaller than the DQE read FO-261-15 already makes).
INVARIANTS AT RISK: None -- INV-01 (writes nothing), INV-56 (no JDBC URL change; statement bounded by setQueryTimeout), INV-58/59 (an editor tool, not a report surface: it refuses rather than falling back when Neon is unreachable), OD-3 (the read is metered; neon-egress-coverage stays green).
NET SCORE: 1 production fix (the Direct backfill erased the old figures with no record of what changed, and the backfill is about to start) − 0 new failure modes = 1

OPERATOR ACTIONS / DEPLOY:
- Before each backfill batch's `backfillDirectCallToNeon()` (cdr-import): set DIRECT_BEFORE_AFTER_FROM / _TO (dashboard Script Properties) to the rebuilt dates and run runDirectBeforeAfterReport from the dashboard editor; read the log (Operator State #26) | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
None

DOCUMENTATION UPDATES NEEDED:
- None outstanding -- Operator State #26 / #56, fix-history (FO-261-16), tests/README.md, next-steps and module-dependencies updated in this commit.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
