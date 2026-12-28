---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F49 (PNA-1) — CSR Transfer and the QCD CSR rows matched raw 8x8 names against the CSR team list, so an agent the feed spells differently from the roster had no CSR Transfer row and sat on the wrong side of the queue report's CSR rows. Both engines and both mirrors now use the roster name rule.
- F55 (PNA-2) — Transfer retries dropped every call whose stored path a SQL rewrite had re-serialised.
- F39 (PNA-3) — a duration cell showing a bare day fraction read as about zero seconds and dragged multi-day averages down.
- F33 (PNA-4; FO-261-8) — Transfer retries neither left out nor marked a call on an exception day.
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-import/autoImport.js
- apps-script/cdr-import/qcdDqeDiagnostic.js
- apps-script/cdr-import/buildDQEHistoricalData.js and apps-script/cdr-report/buildDQEHistoricalData.js (the rules version; byte-identical)
- apps-script/cdr-report/dataFilters.js
- apps-script/department-dashboard/TransferRetries.gs
- apps-script/department-dashboard/Data.gs
- apps-script/department-dashboard/SystemHealth.gs
- apps-script/department-dashboard/script-7-admin.html
- scripts/check-duplicated-files.sh
- tools/ui-harness/gen-phase3.js, tools/ui-harness/drive-admin.js
- tests/unit/qcd-sidebar-parity.test.js, csr-transfer.test.js, qcd-dqe-diagnostic.test.js, transfer-retries.test.js, data-parsing.test.js, company-overview.test.js, reader-contracts.test.js, manager-numbers.test.js
- docs/fix-history.md, docs/operator-state.md (#56, #89, #96), docs/regression-scenarios.md (S15, S69), docs/module-dependencies.md (regenerated), tests/README.md, CLAUDE.md

CHANGES:
F49 | cdr-import/autoImport.js | New `csrNameKeyer_(ss)`: the lowercased ROSTER-canonical form of a name (alias overrides, exact roster name, a unique strip / flatten match — the DQE build's rule), memoized; a name that is not a roster variant keeps its raw lowercased form, and with the roster unreadable every name does. `calcQcdReport` keys the `csr_team` / `csr_exceptions` list entries and the caller / callee cells through it for its three CSR tests; `calcCsrReport` keys the caller, the callee and each list entry. Queue names and every queue rule are untouched.
F49 | cdr-report/dataFilters.js | A byte-identical copy of `csrNameKeyer_`, used by the Extraction Sidebar for the same three tests and the same lists.
F49 | cdr-import/qcdDqeDiagnostic.js | The QCD-vs-DQE mirror keys its lists and cells through the same keyer (`ctx.nameKey`).
F49 | scripts/check-duplicated-files.sh | The INV-16 guard compares the two `csrNameKeyer_` copies.
F49 | buildDQEHistoricalData.js (both copies), SystemHealth.gs | `BUILD_LEDGER_RULES_VERSION_` 3 → 4 and an `IMPORT_RULE_CHANGES_` entry (outputs CSR, QCD): the rule is not retroactive, and the Health `rule-register` row names the dates still on the old one.
F55 | TransferRetries.gs | New `trJourneyFlagSql_`: each of the three prefilter flags is tested in both stored texts — the capture's compact JSON and Postgres's own `jsonb::text` (a space after the colon), which the agent-name rewrite and the ring backfill store.
F39 | Data.gs | `parseHmsDisplay_`: a colon-less value strictly between 0 and 1 is a day fraction (× 86400, rounded); whole numbers stay raw seconds.
F33 | TransferRetries.gs, script-7-admin.html | `trBuildFromRows_` takes `opts.markDay`: each case and redirect on a listed exception day carries `exceptionDay`, and `summary.exceptionDays` counts them over every case, before the list cap. `getTransferRetries` supplies `exceptionDayMark_`. The page shows an "Exception day" chip on the row and one line in the summary.
F49, F55, F39, F33 | tests, harness | qcd-sidebar-parity +5 (variant spellings give the same QCD output and the same sidebar rows; the copies are identical), csr-transfer +1, qcd-dqe-diagnostic +1, transfer-retries +2 (a LIKE emulation over both serialisations; the marks), data-parsing +1; the Avg Answer probe test, two source pins and the Transfer retries reader contract (`marked`) updated; one rendered check in drive-admin.js on a fixture case marked through the real builder.

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,700 tests, 3,699 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync (with the new pair); module-deps up to date; `npm run lint:gas` clean (93 files, 3 projects); `npm run ci:ui` all stages passed. Bite checks: 21 of 21 mutations turn the named test red. Regression Scenarios: NOT walked — S15, S69, S32, S44 and the pipeline scenarios (S5, S33, S34) need the pushed projects; nothing here has run in Apps Script.
REGRESSION RISKS:
- F49 changes what future imports write for a CSR-team agent whose feed name is not their roster name: they gain a CSR Transfer row, and their calls move to the CSR side of the QCD CSR rows. Rows already stored keep the old result until the date is re-imported, so a trend across the push date can step for those agents.
- An Agent Alias Override now applies to these two engines as well: an alias pointing at a CSR-team roster name moves that feed name's calls to the CSR side from the next import.
- If the roster cannot be read during an import, the keyer falls back to raw names for that run with no signal of its own (FO-262-39).
- F55: counts on the Transfer retries page can RISE for past windows if a rewrite has run inside the 90-day horizon. That is the fix.
- F39: `probeOverviewAvgAnswer` no longer lists a date whose cell shows a bare day fraction (it is read now); a date showing "0" is still listed.
- F33: `trBuildFromRows_`'s output is unchanged unless a day rule is passed, so the cdr-import parity mirror and the availability probe are unaffected.
INVARIANTS AT RISK: None broken. Touched and re-checked: INV-16 (both `buildDQEHistoricalData.js` copies edited together; a new guarded pair added), INV-24 (the same canonicalisation rule, reused rather than re-implemented), INV-50 / INV-52 (QCD and CSR Transfer schemas unchanged — only which rows a name lands in), INV-44 (no new step name), INV-02 (the duration parser still reads display text), INV-58 / the EXC-2 rule (a call-level view marks an exception day).
NET SCORE: 1 − 1 = 0 (F49: fired this month — not confirmable without the live roster, counted NO; new failure mode YES, the silent fallback on a failed roster read. F55: fired — probably yes if the #72 rewrite has run inside the horizon, counted YES; new failure mode NO. F39: NO; NO. F33: not confirmable, counted NO; NO.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import and cdr-report together (the two `buildDQEHistoricalData.js` copies must stay identical), then deploy the dashboard. | BLOCKS DEPLOY: N
- After the first import on the new code, read Health → `rule-register`: it names the dates still on rules version 3 or lower for CSR / QCD. Re-import (#56) only the dates on which a CSR-team agent with a parenthetical in their roster name took calls; no other date differs. | BLOCKS DEPLOY: N
- Check the `csr_team` and `csr_exceptions` named ranges still cover the CSR roster cells. | BLOCKS DEPLOY: N
- Walk S15's new step and S69's two new steps. | BLOCKS DEPLOY: N
Deploy:
- CDR Import: `scripts/deploy.sh apps-script/cdr-import` (or `cd apps-script/cdr-import && clasp push -f`)
- CDR DQE Pipeline / CDR Reporting Tools: `scripts/deploy.sh apps-script/cdr-report` (or `cd apps-script/cdr-report && clasp push -f`)
- Department Dashboard: `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-39 | cdr-import autoImport.js `csrNameKeyer_`: a failed roster read falls back to raw names for that import with no Pipeline Health note (the per-call capture's canonicalizer logs `perCall:roster`; this keyer does not) | → next audit
- FO-262-40 | cdr-import inboundCalls.js (`rewritePerCallAgentNames`, the BF-1 ring backfill): SQL rewrites store a journey as `jsonb::text` — spaced, keys re-ordered — so any future reader that filters on journey TEXT meets the F55 class again; nothing states the two stored shapes as a rule | → next audit
- FO-262-41 | cdr-import / cdr-report `normalizeDuration` (neonWrite.js): what a bare day-fraction duration cell is mirrored to Neon as was not checked; under `QCD_READ_SOURCE=neon` the dashboard reads that text, not the sheet | → next audit

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote (fix-history PNA-1..4; operator-state #56, #89, #96; S15 and S69 steps; tests/README.md; CLAUDE.md guard list, sidebar and canonicalisation bullets). docs/invariants.md INV-16's entry does not yet list the `csrNameKeyer_` pair the guard now compares — a one-line addition for /sync-docs.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
