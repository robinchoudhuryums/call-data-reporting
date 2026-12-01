---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: FO-261-10 -- ST3's design question, settled by the owner (option B, 2026-12-01) and built here
New capabilities (G/ST):
- ST3 — the per-date BUILD LEDGER (cdr-import and cdr-report's DQE safety net record each date + output they rebuild, with a rules version) and the Health row `rule-register` naming the dates still built under an older import rule
Files modified:
- apps-script/cdr-import/buildDQEHistoricalData.js + apps-script/cdr-report/buildDQEHistoricalData.js (INV-16 pair: BUILD_LEDGER_* constants, recordBuildLedger_, the DQE record)
- apps-script/cdr-import/directCallMetrics.js (the Direct record), inboundCalls.js (buildLedgerTargetSs_ + the Inbound record), outboundCalls.js (the Outbound record)
- apps-script/department-dashboard/SystemHealth.gs (IMPORT_RULE_CHANGES_, healthRuleRegister_, healthRuleRegisterRow_ + its call)
- tests/unit/build-ledger.test.js (NEW), tests/README.md, tests/unit/snapshots/ch4-payloads.json (the new row)
- CLAUDE.md (Operator State index #96), docs/operator-state.md (#96), docs/fix-history.md (ST3), docs/module-dependencies.md (regenerated)

CHANGES:
ST3 | buildDQEHistoricalData.js (both copies) | `recordBuildLedger_(ss, iso, output, rows)`: appends `Date | Output | Built At | Rules Version | Rows | Build Stamp` to the `Build Ledger` tab -- created on first use, trimmed to six columns (#62), every cell plain text before the write (F-3), rows inserted when the grid is full; refuses an impossible date, an unknown output or no spreadsheet; never throws. Append-only, so the two projects never overwrite each other's rows. `BUILD_LEDGER_RULES_VERSION_ = 1`. The build records its date (`'DQE'`, rows written) after its success row -- never on the dup-guard no-op or a refusal.
ST3 | directCallMetrics.js | `buildDirectCallFromRaw_` records `'Direct'` when it wrote rows (every caller: daily, bulk, pending catch-up, Make a date whole).
ST3 | inboundCalls.js, outboundCalls.js | After a committed Neon write, the writers record `'Inbound'` / `'Outbound'` for the expected date, or the one date the records share (a multi-date call records none). `buildLedgerTargetSs_()` opens the target workbook once per run; it lives in cdr-import because `getTargetSsId_` exists only there (lint caught the cdr-report copy referencing it).
ST3 | SystemHealth.gs | `IMPORT_RULE_CHANGES_` (v1 = the ledger's start, naming TT-1); pure `healthRuleRegister_` takes the latest row per (date, output) by Built At and, per rule after v1, the recorded dates of that rule's outputs still below its version, newest first; `healthRuleRegisterRow_` (Pipeline section, fast half): muted with no tab or no rows, ok naming the ledger's start and that dates before it predate every rule, warn naming rule, dates and outputs, with the #56 re-import path and the 14-day window note.
Tests | build-ledger.test.js | 17 tests: the writer (tab, trim, plain text, growth, refusals, never throws), the four hooks (a DQE build records once and a dup-guard re-run nothing; Direct only with rows; per-call only after a Neon write, the expected or single derived date; the target opened once per run), the register and row states, and the pin: the build's version equals the newest IMPORT_RULE_CHANGES_ version, versions contiguous from 1, outputs and tab name shared.
Bite-checks: 8 mutations, each turns its test red and is restored -- the DQE record, Direct's rows-written gate, the plain-text format, the register's version compare, the version pin, the outbound record (twice: before and after the opener move), the opener's memo.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,281 tests, 3,280 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean (after the fix below); `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) -- see the STATE entry for the result. Failures met on the way, all from this session: the five CH-4 Health goldens (an intended new row -- regenerated, additions only, the muted "not started" row); lint flagged `getTargetSsId_` in cdr-report's copy of the ledger helper (guarded, so it could not throw, but the name resolves to nothing there) -- the opener moved to cdr-import's inboundCalls.js.
Regression scenarios: S28 / S33 / S34 (the pipeline writes its Health rows), S5 (the daily DQE build) -- NOT APPLICABLE here (live deployment); after deploying cdr-import + cdr-report, import a date and read the `Build Ledger` tab and the Health `rule-register` row.

REGRESSION RISKS:
- ST3: each rebuilt date costs two to four extra small sheet writes (one per output); a long bulk run (#70 time budget) pays two per date.
- ST3: the per-call writers open the target workbook once per run, an extra openById on the daily path.
- ST3: a failed ledger write (logged only) leaves that date unrecorded, and the register cannot tell it from history built before the ledger began (FO-261-11).
- ST3: two projects appending in the same instant could land on one row (append-only, rare: cdr-report's safety net runs at another hour).

INVARIANTS AT RISK:
- INV-16 — both copies of buildDQEHistoricalData.js changed identically; the guard is clean.
- INV-01 — the Health row only reads; the ledger is written by cdr-import / cdr-report, not by a dashboard RPC.
- INV-44 — Pipeline Health is unchanged; the ledger is a separate tab.
None violated.

REFLECT:
- ST3: (a) NO (new capability). (b) YES (Low) -- a ledger write that fails leaves the date unrecorded, read as pre-ledger history (FO-261-11).
Tally: 0 production fixes − 1 new failure mode = −1.

NET SCORE: 0 − 1 = −1

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploys: the tab creates itself on the first import after cdr-import is deployed (Operator State #96). | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `scripts/deploy.sh apps-script/cdr-import` (or `cd apps-script/cdr-import && clasp push -f`)
- CDR DQE Pipeline / CDR Reporting Tools: `scripts/deploy.sh apps-script/cdr-report` (or `cd apps-script/cdr-report && clasp push -f`)
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the three deploys are confirmed.)

FOLLOW-ON ITEMS:
- FO-261-11 | SystemHealth.gs healthRuleRegisterRow_: a date after the ledger's start with NO row (a failed ledger write, or a date built before the deploy reached both projects) reads like pre-ledger history; the row could compare DQE's dates since the ledger began with the ledger's and name the unrecorded ones | → next audit
- FO-261-12 | The ledger tracks DQE / Direct / Inbound / Outbound only: CDR Historical (VT-1 changed it this cycle), QCD and CSR Transfer are not recorded, nor is the #90 `rebuildDirectCallHeldDates()` rebuild of `direct_calls` | → decision (owner: add CDR / QCD / CSR to the ledger -- the bulk path writes those in a later batch step, so it is more than a one-line hook -- or leave them, since their rules change rarely)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #96 + its CLAUDE.md index line, fix-history ST3, tests/README.md, the regenerated module map). /sync-docs may want CLAUDE.md's System Health bullet to mention the `rule-register` row and the developer rule (bump the version + add the entry).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
