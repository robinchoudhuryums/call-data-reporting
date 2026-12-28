---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F29 (STH-1) — the test fakes accepted an empty or negative `getRange`, a second tab of a taken name, and any `openById` id.
- F30 (STH-2) — the 30-second statement limit was enforced only by a regex over the source; no JDBC double refused a larger value.
- F63 (STH-3) — a UI driver passed on its exit code, so checks that stopped running went unnoticed; two skipped branches recorded a pass.
- F32 (STH-4) — the CI workflow had no `permissions:` and two jobs had no timeout; the remote-orphan check called an empty pull "clean".
- F31 (STH-5) — the test proving that lint rejects an un-enabled advanced service never ran in CI.
- FO-261-26 (STH-6) — the "Default target" chip never rendered in the UI harness.
New capabilities (G/ST): None
Files modified:
- tests/harness/fakeSheet.js, shim.js, fakeJdbc.js (new)
- tests/unit/harness-strictness.test.js, deploy-tooling.test.js, cross-file-pins.test.js
- tests/unit (fixtures only): build-ledger, callback-worklist, caller-lookup, cdr-report-neon-timeout, csr-transfer, dial-in-guard, direct-call-metrics, direct-calls-capture, direct-line-numbers, direct-vetting, dqe-before-after, escalations-hardening, first-ring-backfill, history-status, inbound-calls, neon-backup, neon-clear-date, neon-conn-memo, neon-retention, neon-timeout-probe, outbound-call-mix, partial-day-suggestions, pending-imports, percall-agent-canon, sheet-repairs-backup, sheet-repairs-merge, status-signals
- tools/ui-harness/ci.mjs, check-floor.js (new), build-harness.js, drive-agentpanel.js, drive-brief-release.js, drive-f13.js, README.md
- scripts/check-remote-orphans.mjs
- .github/workflows/ci.yml
- CLAUDE.md, docs/fix-history.md, docs/operator-state.md (#29), tests/README.md

CHANGES:
F29 | tests/harness/fakeSheet.js, shim.js | The three calls throw with the platform's wording. The test's main workbook answers only to its own id or the configured `SPREADSHEET_ID` / `TARGET_SS_ID`. The `strictOpenById` switch is gone; strict is the only mode. Eight tests in four suites opened an id nobody had configured and were given one.
F30 | tests/harness/fakeJdbc.js | `queryTimeout()` refuses anything over 30 s and records the refusal; a test file with an unclaimed refusal exits red even when the code caught the throw. Every JDBC double in the suites uses it, and a sweep refuses a new no-op one.
F63 | tools/ui-harness/ci.mjs, check-floor.js | Each of the 20 driver runs has a minimum check count (today's count), read from the driver's own "N/M checks passed" line. Fewer, or no line, fails the gate. The two skipped branches are failures now; neither fires.
F32 | ci.yml, check-remote-orphans.mjs | `permissions: contents: read`; 15 and 10 minute limits on `test` and `lint`; an empty or manifest-only pull says SKIPPED, nothing was compared.
F31 | ci.yml, cross-file-pins.test.js | The `lint` job, which installs eslint, runs the test with `LINT_GAS_TEST_REQUIRED=1`, which removes the skip.
FO-261-26 | build-harness.js, drive-brief-release.js | The `brief` build gives CSR no target of its own; the driver requires the chip, with the admin and the manager wording.

TEST RESULTS: passed — 3,778 tests, 3,777 pass, 0 fail, 1 skipped (as before). INV-16 guard, module-deps check and lint:gas clean. ci:ui green on today's date, all 20 driver runs at their minimum. 20 of 20 deliberate breakages caught, controls green. Regression scenarios: NOT APPLICABLE, no Apps Script file changed. The new CI steps have not run on GitHub yet (they run on a PR or a push to main).
REGRESSION RISKS:
- A commit that removes UI checks must lower that driver's minimum in ci.mjs; the failure message says so.
- The UI gate is date-dependent and turns red on 2027-01-01 (FO-262-56). This was so before this batch and is not caused by it; the new minimums add no failure of their own on the four dates tried.
INVARIANTS AT RISK: None. INV-56 (statement bounds) and INV-17 (remote orphans) are better covered; no production code changed.
NET SCORE: 0 − 0 = 0 (test and CI tooling only; none of the six was a production fault)

OPERATOR ACTIONS / DEPLOY:
- None for this batch. (Still pending from earlier batches: push cdr-report + cdr-import; deploy the dashboard, whose gate runs ci:ui -- see FO-262-56 for the 1 January date.) | BLOCKS DEPLOY: N
Deploy: N/A — no Apps Script file changed

(Not complete in production until blocking operator actions are done AND
the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-56 | tools/ui-harness: the UI gate fails from 2027-01-01, so CI's blocking job and deploy.sh's dashboard gate stop until it is fixed. Run as if on 2027-01-04, 5 drivers in 6 runs fail, 20 checks; as if on 2027-03-17, 4 drivers in 5 runs, 18 checks; as if on 2026-10-01, none. Causes seen: drive-smoke.js:1596 types the fixed date 2026-12-31 as "a date past the data"; the fixtures' per-call coverage start is the fixed 2026-07-10, so year-to-date no longer reaches back past it; and several checks need a year-to-date window longer than a few weeks (day bars, day quick view, calendar, violation dates) | → [this cycle]
- FO-262-57 | .github/workflows/ci.yml: actions are pinned by tag, not by commit | → [won't do (both are GitHub's own `actions/*`, and the token is read-only now)]

DOCUMENTATION UPDATES NEEDED:
- None from this batch (docs updated with the code). Still pending from Batch 4: docs/invariants.md INV-16 should list the `csrNameKeyer_` pair.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
