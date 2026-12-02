---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-12 — the build ledger now also covers CDR Historical, QCD, CSR Transfer and the per-call direct_calls list (owner decision 2026-12-02: yes)
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-import/buildDQEHistoricalData.js + apps-script/cdr-report/buildDQEHistoricalData.js (INV-16 pair: BUILD_LEDGER_OUTPUTS_)
- apps-script/cdr-import/autoImport.js (ledgerIsoOfDate_, ledgerRecordDay_, ledgerRecordBatch_; the daily CDR / QCD / CSR blocks; processBatchArchive)
- apps-script/cdr-import/directCallMetrics.js (writeDirectCallRowsToNeon_)
- apps-script/department-dashboard/SystemHealth.gs (the baseline rule's outputs + VT-1)
- tests/unit/build-ledger.test.js (3 tests + one example changed), tests/README.md
- docs/operator-state.md (#96), docs/fix-history.md (FO-261-12; the ST3 row's "not covered yet")

CHANGES:
FO-261-12 | buildDQEHistoricalData.js (both copies) | `BUILD_LEDGER_OUTPUTS_` = DQE, Direct, Inbound, Outbound, CDR, QCD, CSR, DirectCalls.
FO-261-12 | autoImport.js | `ledgerRecordDay_` after each daily CDR / QCD / CSR success row (rows > 0; the importer's noon-local date read by its own y/m/d). `ledgerRecordBatch_` right after the batch archive's four writes: one ledger row per date (col C, keyed by `historyDateKey_` / `historyCellIso_` exactly as `dedupeAlreadyArchived_` keys it) per sheet, from the post-dedup rows -- a date the dedup dropped records nothing. Q Path is not recorded (no reader, INV-52).
FO-261-12 | directCallMetrics.js | `writeDirectCallRowsToNeon_` records `DirectCalls` after the commit whenever it rebuilt the per-call list (`events` passed; a quiet day records 0 rows); an older caller that passes no events records nothing. Covers `rebuildDirectCallHeldDates()` (#90) and every Direct build that writes the list.
FO-261-12 | SystemHealth.gs | The baseline `IMPORT_RULE_CHANGES_` entry lists all eight outputs and names VT-1 beside TT-1 (no version bump: the ledger is not deployed yet, so v1 is still its start).
Tests | build-ledger.test.js | A daily QCD write records its date and an empty CSR rebuild nothing; the batch archive records one row per date per sheet with the right count and never a deduped date; a committed direct_calls rebuild records DirectCalls (a quiet day included), an events-less call nothing. The "unknown output" example moved from QCD to QPath.
Bite-checks: 5 mutations, each turns its test red and is restored -- the daily QCD record, the batch CDR record, the per-date count (after adding a second same-date row: the first attempt did NOT bite), the DirectCalls record.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,310 tests, 3,309 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date; the CH-4 Health goldens unchanged (the rule-register row is muted with no ledger). `npm run ci:ui` not run locally: the one dashboard change is a rule's text, shown only in a warn hint; CI's ui-harness job runs on the PR. Failures met on the way, all from this session: the writer test's "unknown output" was QCD (now valid); the daily fixture's blank QCD row and its unstubbed Neon mirror; the count bite (fixture strengthened).
Regression scenarios: S33 (Pipeline Health per-output rows) / S28 -- NOT APPLICABLE here (live deployment); after the deploy, a daily import adds CDR / QCD / CSR rows to the Build Ledger beside DQE / Direct.

REGRESSION RISKS:
- FO-261-12: up to three more ledger appends per daily import and one per (date, sheet) per batch archive -- small writes, each best-effort (a ledger failure never fails the import).
- FO-261-12: the ledger grows ~7-8 rows a day instead of ~4.

INVARIANTS AT RISK:
- INV-16 — both build copies changed identically; the guard is clean.
- INV-52 — Q Path deliberately untracked (no reader).
None violated.

REFLECT:
- FO-261-12: (a) NO (no non-retroactive CDR / QCD / CSR rule has shipped since the ledger -- VT-1 ships with it). (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploys. | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `scripts/deploy.sh apps-script/cdr-import`
- CDR DQE Pipeline: `scripts/deploy.sh apps-script/cdr-report`
- Department Dashboard: `scripts/deploy.sh .`
(Not complete in production until the deploys are confirmed.)

FOLLOW-ON ITEMS:
- None

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #96, fix-history FO-261-12 + ST3, tests/README.md).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
