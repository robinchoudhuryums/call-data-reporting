---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (expansion batch only)
New capabilities (G/ST):
- G5 — a Health row (`queue-unmapped`, Config) naming every RAW queue in the last 14 days' per-queue split that no department claims, with its rings and days, and what QUEUE_SPLIT_SCOPE makes that mean
- G3 — a Health row (`percall-ledger`, Neon) lining the four per-call stores up against each other per workday over the last 30 days, naming any store that is empty on a day
Files modified:
- apps-script/department-dashboard/SystemHealth.gs (HEALTH_PERCALL_LEDGER_DAYS_, HEALTH_QUEUE_UNMAPPED_DAYS_, healthIsoMinusDays_, healthUnmappedSplitQueues_, healthUnmappedQueueRow_ + its two call sites, the percall-ledger block in healthNeonLiveRows_)
- apps-script/department-dashboard/NeonCoverage.gs (NC_PERCALL_STORES_, ncPerCallLedger_, ncPerCallLedgerRow_)
- tests/unit/system-health.test.js (G5), tests/unit/neon-coverage.test.js (G3), tests/unit/cross-file-pins.test.js (the #81 function-sweep allow-list entry), tests/unit/snapshots/ch4-payloads.json (the new row in the goldens)
- docs/operator-state.md (#35, #41), docs/fix-history.md (G5, G3), docs/module-dependencies.md (regenerated)

CHANGES:
G5 | SystemHealth.gs | `healthUnmappedQueueRow_(add, ctx)`: reads 14 days ending at the latest DQE date through the ACTIVE source -- the sheet arm in the fast half when DQE_READ_SOURCE is sheet, the Neon arm (falling back to the sheet on an unusable read) in the Neon half when it is neon, so the fast half never opens Neon (R21). The mapped set is the union of every department's `inboundQueuesForDept_(d, { includeChildren: false })`, trimmed + lowercased exactly as `applyQueueSplitToRows_` matches. Pure `healthUnmappedSplitQueues_(rows, mapped)` skips sentinel rows (INV-23), rows with no or unparseable split, and ringless queues; returns `{ queues (busiest first), splitRows }`. Row: warn with up to 5 queues "(N rings over D days)" and a hint that depends on `getQueueSplitScope_()` (dept: left out of every department; off: the Missed card misses them and they drop out at the flip, #42) plus the Dept Config fix (#14) and the audit (#41); ok when all map; muted when the window has no split; "n/a (probe unavailable)" when its helpers are not loaded (the golden harness).
G3 | NeonCoverage.gs, SystemHealth.gs | `ncPerCallLedger_(conn, from, to, holidayFn)`: per store MIN(call_date) (empty -> "not captured yet"), the existing metered `ncNeonDateCounts_`, and `ncExpectedWeekdayGaps_` floored at that store's own start; a missing table is "not created", any other error is kept. Returns the workdays with any store empty, with the missing and present stores. Pure `ncPerCallLedgerRow_` -> warn ("D X empty" for a partial day, "D no per-call data at all" for a missing import; newest first, 6 shown; per-store remedies #90 / #56 / #49 / #50 / #26), ok naming the window and stores, warn (never ok) when a store could not be read. The Health Neon half renders it on the shared connection over 30 days ending at the latest DQE date; Neon unreachable = muted.
Tests | system-health.test.js | G5 pure: case- and space-insensitive matching, sentinels / blank / bad JSON / ringless excluded, busiest first, day + agent counts. G5 row: the 14-day window, the warn text, both scope hints, ok, muted, and the fast half leaving a Neon source to the Neon half.
Tests | neon-coverage.test.js | G3 ledger through a fake JDBC connection: the F1 day named with the stores that hold it, a store's pre-capture days and the weekend not gaps, a day no store holds, an empty store and a missing table as "not captured yet", a read timeout never green; the Health page wiring (Neon section, one shared connection, the 30-day window, muted when unreachable).
Bite-checks: 5 mutations, each turns its test red and is restored -- G3's per-store floor, G3's error-never-ok, G5's matching rule, G5's sentinel skip, G5's fast/neon split.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,256 tests, 3,255 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; neon-egress-coverage green (the ledger reads through the already-metered `ncNeonDateCounts_`); `npm run ci:ui` (CI=true) -- see the STATE entry for the result. Failures met on the way, all from this session: the CH-4 goldens (an intended new row -- regenerated; the first regeneration froze a "probe failed" because the golden harness loads no DQE readers, so the row now reads "n/a (probe unavailable)" when its helpers are absent, and the golden diff is additions only); the #81 function sweep flagged the new DQE reader (allow-listed: a detector sees outage days too); two G3 test expectations of mine (a day no store holds reads "no per-call data at all", by design; a fixture with real gaps before its data).
Regression scenarios: the admin Health page (both halves) -- NOT APPLICABLE here (live deployment); after the deploy, open Health and read the two new rows.

REGRESSION RISKS:
- G3: four MIN + four count queries on every Health Neon-half load (small json payloads, metered under `coverage`, #47).
- G5: the fast half now reads 14 days of the DQE sheet span on each Health load (the memoized DAL read; sheet source only).
- G5: a queue that is DELIBERATELY mapped to no department keeps the row amber with no way to mark it as intended (FO-261-7).

INVARIANTS AT RISK:
- INV-67 — the G5 read goes through the span-bounded DAL (`sheetFetchDqeRows_`), no new span logic.
- INV-23 — sentinel rows are skipped, as the narrowing skips them.
- B-2 / #81 (cross-file-pins) — the new DQE reader references the Neon arm (B-2) and is on the function-level exception-day allow-list with its reason.
None violated.

REFLECT:
- G5: (a) NO (new capability). (b) YES (Low) -- a deliberately unmapped queue warns every load with no ignore mechanism (FO-261-7).
- G3: (a) NO (new capability). (b) NO.
Tally: 0 production fixes − 1 new failure mode = −1.

NET SCORE: 0 − 1 = −1

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-7 | SystemHealth.gs healthUnmappedQueueRow_: no way to mark a raw queue as deliberately unmapped (a test line, an IVR-only queue), so such a queue keeps the G5 row amber | → decision (owner: add an ignore list -- e.g. a Dept Config "not a department's" row or a Script Property -- or map every live queue)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #35 / #41, fix-history G3 / G5, the regenerated module map). /sync-docs may want CLAUDE.md's System Health bullet to mention the two new rows.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
