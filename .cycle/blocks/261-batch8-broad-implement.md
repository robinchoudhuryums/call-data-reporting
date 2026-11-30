---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F40 (filed VT-1) — cdr-import's CDR Historical metrics engine credits an agent by ROSTER name (INV-24 canonicalization) and by every roster extension
- F39 (filed VT-2) — the DQE Drill-Down narrows a K..AC slot cell to its own half hour
- F13 (filed VT-3) — TR-0 (cdr-import) and TR-1 (dashboard) fold departments the same way: the seed sub-queue edges mirrored and pinned, the first Dept Config row wins; one fixture drives both REAL lookups
- F29 (filed VT-4) — the Health historical-sort row warns STALE after two days without a run
- F28 (filed VT-5) — the nightly sort's bulk-in-progress guard fails CLOSED on an unreadable marker
- F30 (filed VT-6) — a Health row forecasts the repair-backup workbook's cells (6 × DQE's grid against its 10M cap)
- F31 (filed VT-7) — a cache-warm run with some failures records PARTIAL (a Health warn), not ok
New capabilities (G/ST): None
Files modified:
- apps-script/cdr-import/autoImport.js (calculateMetricsInMemory), apps-script/cdr-import/transferFilter.js (TF_SEED_PARENT_OF_, tfBounceLookups_)
- apps-script/cdr-report/DQEdrilldown.js (slot constants + narrowing + slotStartPST), apps-script/cdr-report/sheetRepairs.js (hsBulkInProgress_ fail-closed + the skip branch)
- apps-script/department-dashboard/SystemHealth.gs (HEALTH_HISTORICAL_SORT_MAX_AGE_MS_ + the stale branch, the BULK-MARKER hint, HEALTH_HR_BACKUP_KEEP_ + repair-backup-cells), CacheWarm.gs (PARTIAL)
- tests/unit/capture-rules.test.js (F40), dqe-drilldown-parity.test.js (F39), transfer-retries.test.js (F13 + CompanyOverview.gs loaded), transfer-filter.test.js (XB-0c to the seed rule), cross-file-pins.test.js (F13 seed-equality, F30 keep-equality, SystemHealth.gs on DQE_SHEET_ONLY_ALLOWED), system-health.test.js (F29, F30; historical-sort fixtures stamped relative to now), historical-sort.test.js (F28), cache-warm-budget.test.js (F31), tests/unit/snapshots/ch4-payloads.json (the F28 hint wording), tests/README.md (capture-rules entry)
- docs/fix-history.md (VT-1..VT-7), docs/operator-state.md (#21, #59, #61), docs/module-dependencies.md (regenerated)

Fix codes: scan F40 / F39 / F13 / F29 / F28 / F30 / F31 are filed as VT-1..VT-7 (bare `F#` collides with the Neon family).

CHANGES:
F40 / VT-1 | cdr-import/autoImport.js | The active set takes `dcRosterCanonicalizer_(configSheet)` (aliases, exact, unique strip/flatten -- the DQE build's rule; identity when the roster is unreadable) over cols J / L. Every digit-only token after a roster name maps in `extToAgent`; the first token keeps its old last-row-wins mapping, and a later token never displaces anyone's first.
F39 / VT-2 | cdr-report/DQEdrilldown.js | `DQE_DD_SLOT_FIRST` (6:00 PST) / `DQE_DD_SLOT_SEC` (30 min) mirror `DQE_TIME_SLOTS`; a col 11..29 drill keeps only in-window missed legs starting in [6:00 + 30i, +30) PST and rejects the rest as "Another half-hour slot (this cell is H:MM–H:MM CST)"; the result carries `slotStartPST` (null for any other column).
F13 / VT-3 | cdr-import/transferFilter.js | `TF_SEED_PARENT_OF_` = the dashboard's OVERVIEW_PARENT_OF; `tfBounceLookups_` seeds `parentOf` from it, then the FIRST active Dept Config row per department overrides with a non-empty Overview Parent (an empty one keeps the seed) -- getOverviewParentMap_'s CFG-1 rule. The canonical fallback stays (PC-1 stores roster names on the dashboard side).
F29 / VT-4 | department-dashboard/SystemHealth.gs | `HEALTH_HISTORICAL_SORT_MAX_AGE_MS_` = 2 days; when the newest historicalSort row is older the row warns "stale: no run recorded for N days (latest row ...)" and the hint names the last verdict and the re-install.
F28 / VT-5 | cdr-report/sheetRepairs.js, SystemHealth.gs | `hsBulkInProgress_` returns `{ error }` on a throw (an absent finder API still returns null); `historicalSortCheck_` then skips every sheet with a `failure` row "BULK-MARKER-UNREADABLE -- ..."; the Health hint names the kind.
F30 / VT-6 | department-dashboard/SystemHealth.gs | The workbook-cells probe notes DQE's allocated grid; new row `repair-backup-cells` (Sheets): "6 DQE snapshots = N cells (P% of its 10M cap)", warn from WORKBOOK_CELL_WARN_PCT_ (80%), "Over the cap" lead at 100%, hint names #59 / #62 and says it is a forecast. No row when there is no DQE sheet.
F31 / VT-7 | department-dashboard/CacheWarm.gs | Outcome prefix: FAILED-ALL (unchanged) / PARTIAL when `failed > 0` / ok.
Tests | (per finding) | F40: the REAL calculateMetricsInMemory over a roster + two calls -- the un-parenthesized nickname credited to the roster name, a second extension credited. F39: every slot cell's Found-N equals the REAL build's cell over a fixture filling two slots (non-degeneracy guarded), plus slotStartPST. F13: one roster through buildDeptsByAgent_ + getOverviewParentMap_ and tfRosterFromGrid_ + tfBounceLookups_ + the roster canonicalizer -- Spanish folds into CSR on both sides, a raw spelling matches the canonical one, a Spanish pair is no case and a Power pair is one case on both; the seed constants pinned equal. F29: 60h-old rows warn stale, a 30h-old row stays ok. F28: a throwing finder -- five failure rows, nothing sorted. F30: 22% ok, 100% warn with the "Over the cap" lead, no DQE sheet = no row; the keep counts pinned equal. F31: a partial run records PARTIAL.
Bite-checks: 11 mutations, each turns its test red and is restored -- F40 canonicalization and extensions, F39 slot narrowing, F13 seed seeding and the seed pin, F29 staleness, F28 fail-closed, F30 the multiplier, F31 the prefix.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,250 tests, 3,249 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) -- see the STATE entry for the result. Failures met on the way, all from this session and fixed: XB-0c pinned the old "no seed edges in cdr-import" rule (updated to the new one, plus the empty-parent and first-row cases); four historical-sort Health fixtures were dated September and became stale under the new rule (now stamped relative to the clock); the CH-4 golden changed only by the F28 hint wording (regenerated, diff reviewed); B-2 flagged SystemHealth.gs's grid-size read (allow-listed with its reason -- it reads no cell); the F13 fixture first ran without CompanyOverview.gs loaded (a harness gap: production loads every file).
Regression scenarios: S56 / S69 (Transfer retries page), the DQE Drill-Down on a slot cell, Health (historical-sort, repair-backup-cells, out-warm), a cdr-import Manual Export of one date with a nickname-variant agent and the Custom Report Builder over it -- NOT APPLICABLE here (live deployment); walk after the deploys.

REGRESSION RISKS:
- VT-1: CDR Historical Data now gains rows for agents it used to drop, and an agent's second extension now attributes calls and paths to them -- totals on those agents rise from the next import (correct, but a visible change to anyone comparing against older dates). Not retroactive.
- VT-3: XB-0 (diagnoseTransferBounces) shares the lookup, so PAP / Spanish / PAK fold into their parents even without a Dept Config row -- the owner's XB-0c ruling ("PAP is a part of Sales"), but bounce counts between those pairs drop.
- VT-5: a transient DeveloperMetadata read error skips that night's sort and writes five failure rows (the Pipeline watchdog emails them).
- VT-7: an install where some warm fails routinely now shows a Health warn every day until the cause is fixed.

INVARIANTS AT RISK:
- INV-24 — extended: one more consumer (the CDR metrics engine) uses the pipeline's canonicalization; ambiguous / unknown names are still kept as-is.
- INV-03 — now honoured in calculateMetricsInMemory (every digit-only token is an extension).
- INV-38 — cdr-import's fold now matches the dashboard's parent map (seed + first-row override); access is not affected (diagnostics only).
- INV-16 — untouched (neither duplicated file changed; the guard is clean).
- INV-44 — a new historicalSort failure note kind, same step names.
None violated.

REFLECT:
- VT-1 (F40): (a) YES -- the nickname-variant shape is the common orphan case (~90% of them) and occurs daily, so those agents were missing from CDR Historical Data, which the Custom Report Builder reads. (b) NO.
- VT-2 (F39): (a) NO evidence (an operator drilling a slot cell). (b) NO.
- VT-3 (F13): (a) NO evidence (editor-run TR-0 vs the TR-1 page on a Spanish / PAP / PAK pair). (b) NO.
- VT-4 (F29): (a) NO evidence. (b) NO.
- VT-5 (F28): (a) NO evidence. (b) NO (the skipped night is the intended fail-closed outcome).
- VT-6 (F30): (a) NO (fails safe; capacity forecast). (b) NO.
- VT-7 (F31): (a) NO evidence. (b) NO.
Tally: 1 production fix − 0 new failure modes = 1.

NET SCORE: 1 − 0 = 1

OPERATOR ACTIONS / DEPLOY:
- Optional: re-import recent dates (CDR Tools → Make a date whole / Manual Export, Operator State #56) to rebuild their CDR Historical Data rows with the newly credited agents -- VT-1 is not retroactive. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
- CDR Import: `scripts/deploy.sh apps-script/cdr-import` (or `cd apps-script/cdr-import && clasp push -f`)
- CDR DQE Pipeline / CDR Reporting Tools: `scripts/deploy.sh apps-script/cdr-report` (or `cd apps-script/cdr-report && clasp push -f`)
(Not complete in production until the three deploys are confirmed.)

FOLLOW-ON ITEMS:
None

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (fix-history VT-1..VT-7, Operator State #21 / #59 / #61, the tests README entry, the regenerated module map). /sync-docs may want CLAUDE.md's DQEdrilldown bullet to mention the slot narrowing (VT-2) and the INV-38 entry to note cdr-import's mirrored seed map (VT-3).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
