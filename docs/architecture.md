# Architecture

How call data flows from the upstream telephony system to the manager-facing
dashboards. Useful when something is broken and you need to know which layer
to look at first.

## Data flow

```
External CDR system (telephony provider)
        │
        │  daily CSV export
        ▼
┌─────────────────────────────────────────────┐
│ CDR Import (Apps Script project)            │
│   autoImport.js                              │
│   - Pulls the day's CSV                      │
│   - Writes rows into "Raw Data" sheet of     │
│     the CDR Report spreadsheet               │
└─────────────────────────────────────────────┘
        │
        ▼
┌─────────────────────────────────────────────┐
│ CDR Report spreadsheet                       │
│                                              │
│  ┌───────────────┐                           │
│  │ Raw Data      │  ← per-leg call rows      │
│  └──────┬────────┘                           │
│         │                                    │
│  buildDQEHistoricalData.js                   │
│  - Aggregates per-agent per-date metrics     │
│  - Filters to the 6:30AM-3PM PST work window │
│  - Writes one row per agent per day          │
│  (now invoked inline by cdr-import's         │
│   processIntegratedHistory as the 5th block, │
│   so DQE refreshes alongside CDR/QPath/QCD/  │
│   CSR in one run; cdr-report keeps a daily   │
│   trigger copy as a safety net -- INV-16)    │
│         │                                    │
│         ▼                                    │
│  ┌─────────────────────────┐                 │
│  │ DQE Historical Data     │  ← canonical    │
│  └──────┬──────────────────┘    per-agent   │
│         │                       per-day      │
│         │                       metrics      │
│         │                                    │
│         │  neonWrite.js mirrors rows         │
│         ▼                                    │
│  Neon Postgres (dqe_history table)           │
│                                              │
│  ┌─────────────────────────┐                 │
│  │ DO NOT EDIT!            │  ← roster +     │
│  │ (dept agents + queue    │    queue        │
│  │ extensions)             │    mapping      │
│  └─────────────────────────┘                 │
└─────────────────────────────────────────────┘
        │
        ├──────────────────────────────────────┐
        ▼                                       ▼
┌──────────────────────┐         ┌─────────────────────────┐
│ DQE Report (legacy   │         │ Department Dashboard    │
│ spreadsheet,         │         │ (this repo, web app at  │
│ being retired)       │         │ apps-script/department- │
│                      │         │ dashboard/)             │
│ - Per-dept tabs with │         │ - Reads DQE Historical  │
│   formulas filtering │         │   Data + DO NOT EDIT!   │
│   DQE Historical     │         │ - Caches in CacheService│
│   Data per dept      │         │   6 h, freshness-tagged │
└──────────────────────┘         └────────────┬────────────┘
                                              │
                                              ▼
                                       Manager's browser
                                       (Google Workspace auth)
```

## Where each piece of code lives

| Layer | Apps Script project | Files (representative) | This repo path |
|---|---|---|---|
| CSV ingest | CDR Import | `autoImport.js`, `importBulkCSVsFromDrive.js` (editor-run; status in Operator State #35), `AbandonedFilter.js` + `AbandonedFilterDialog.html` (the abandoned-call filter dialog, AF-1), `CDR Tools.js`, `DeleteOldSheets.js`, `neonWrite.js`, `inboundCalls.js` (per-call inbound capture -> Neon `inbound_calls` + `backfillInboundCalls`), `outboundCalls.js` (per-call outbound capture -> Neon `outbound_calls` + `backfillOutboundCalls`, Option B), `directCallMetrics.js` (direct-extension call metrics, cdr-import-only), `ringCentralAdapter.js` (not wired yet) + `ringCentralExport.js` + `ringCentralApi.js` / `ringCentralCalls.js` (the RingCentral cutover, Operator State #108), `NeonMirror.js` (the deferred Neon mirror queue drain), `queueSplitSample.js`, `qcdDqeDiagnostic.js` (read-only QCD-vs-DQE gate diagnostic, Operator State #66), `execCeilingProbe.js` (execution-ceiling probe, #70), `bulkNeonFinish.js` (the bulk run's own Neon copy, BM-1 / BRS-1), `historyStatus.js` (the `History Status` tab, HST-1, #105), `finishOwed.js` ("Finish what is owed": the unattended chain that works through it, FWO-1, #106), `runLedger.js` (the `Run Ledger` writer, RLG-1, #107 -- the SAME file is in cdr-report), `historyProbes.js` (two read-only history tools, HPR-1/2), `splitMultiDay.js` (splits a multi-day export into per-day tabs), `transferFilter.js` + `TransferShapesDialog.html` (the read-only transfer-shape probe), `queueSplitTalkProbe.js` (F41-0, #97), `directDialReport.js` (the monthly direct-line report import, DDR-1, #102), `ringCentralAdapter.js` (the RingCentral Call Records -> 8x8 Raw Data converter; step 1, NOT wired into the import -- [ringcentral-migration-plan.md](ringcentral-migration-plan.md)), `historyStatus.js` (publishes the `History Status` tab, HST-1 -- see "History Status" below), `propRegistry.js` (the cdr-import Script Property registry), `buildStamp.js`, `appsscript.json` | `apps-script/cdr-import/` |
| Per-agent aggregation + downstream tooling | CDR Report | `buildDQEHistoricalData.js`, `DQEdrilldown.js`, `DQEDrilldownSidebar.html`, `dashboardCDR.js`, `dataFilters.js` (extraction sidebar), `dbHistorical.js`, `emailDailyReport.js`, `neonWrite.js`, `neonbackfill.js`, `inboundCallsExport.js` (Neon `inbound_calls` -> "Inbound Calls" fallback tab), `insuranceNumbers.js` (insurer-number hashing -> Neon `insurance_numbers`), `outboundCallsExport.js` (Neon `outbound_calls` -> "Outbound Calls" fallback tab), `sheetRepairs.js` (the DQE coercion repairs, the duplicate merge, the date-column census + Phase 1 normalize, the Phase 2 nightly sort check), `sheetSpace.js` (workbook cell-space trim, Operator State #62), `neonEgress.js`, `queueOverlapAudit.js`, `propRegistry.js` (the cdr-report Script Property registry), `buildStamp.js`, `CDR Tools menu.js`, `appsscript.json` | `apps-script/cdr-report/` |
| Manager dashboard | Department Dashboard (standalone) | `Code.gs`, `Auth.gs`, `Data.gs`, `DayQuickView.gs` (QV-2: the day quick view's one request), `Config.gs`, `BuildStamp.gs`, `Setup.gs`, `Util.gs`, `Diagnostics.gs`, `MissedCallsReport.gs`, `IndividualReport.gs`, `IndividualDirect.gs` (IRD-1: its Direct calls section), `InsightsReport.gs`, `InboundReport.gs`, `DirectCallReport.gs`, `OutboundReport.gs`, `AgentHome.gs`, `AgentDay.gs` (the 6d agent-day interaction view), `Coaching.gs`, `CallerLookup.gs`, `CompanyOverview.gs`, `QCDReport.gs`, `Alerts.gs`, `Notifications.gs` (Step 5: alert history, test send, the stricter-only manager layer), `AlertReasons.gs` (Step 5c: the admin-trial alert reasons), `Digest.gs`, `OrphanFix.gs`, `DeptConfig.gs`, `Escalations.gs`, `NeonRead.gs`, `NeonKeepWarm.gs`, `CacheWarm.gs`, `IngestWatchdog.gs`, `PipelineWatch.gs`, `NeonBackup.gs`, `NeonCoverage.gs`, `NeonRetention.gs`, `SheetCoverage.gs`, `SystemHealth.gs`, `SmokeCheck.gs`, `QueueReportEmail.gs`, `EmailKit.gs`, `DeptSummaryEmail.gs`, `DqeSilenceWatch.gs`, `dashboard.html`, `styles.html`, `script.html` (an ASSEMBLER -- it splices the `script-N-*.html` fragments into ONE IIFE), `agent.html` + `agentApp.html` (the separate agent-role page), `access_denied.html`, `appsscript.json` | `apps-script/department-dashboard/` |
| Postgres mirror | shared lib used by both CDR Import and CDR Report | `neonWrite.js` (duplicated across both projects, currently identical) | see [known-issues.md](known-issues.md) |
| Per-agent DQE build (duplicated) | both CDR Import and CDR Report | `buildDQEHistoricalData.js` (duplicated across both projects, currently identical -- INV-16). cdr-import invokes inline inside `processIntegratedHistory`; cdr-report keeps a daily trigger copy as a safety net. | `apps-script/cdr-import/` + `apps-script/cdr-report/` |
| Legacy reports (migration COMPLETE — frozen, awaiting spreadsheet decommission) | DQE Report (spreadsheet) | `DQEdashboard.js`, 4 report pairs (`SingleRangeReport`, `IndividualReport`, `MissedCallsReport`, `MultiComparisonTool` + their `.html` modals), `sendManualAlert.js`, `showFAQ.js` + `FAQGuide.html`, `menu DQE Tools.js`, `appsscript.json` | `apps-script/dqe-report/` |

Each subdirectory under `apps-script/` has its own `.clasp.json` (gitignored,
per-developer) so each project deploys independently:

```bash
clasp push -f                                            # the web app (dashboard) — pushed from the REPO ROOT
cd apps-script/cdr-report          && clasp push -f      # the data hub
cd apps-script/cdr-import          && clasp push -f      # the CSV ingester
```

NB the dashboard's `.clasp.json` lives at the **repo root** (with
`rootDir: "./apps-script/department-dashboard"`) — there is deliberately no
`.clasp.json` inside `apps-script/department-dashboard/` itself; only the two
sibling projects carry their own.

A first-time checkout needs to populate each `.clasp.json` with the
corresponding scriptId (from the Apps Script project's Settings page).
The top-level `.clasp.json` controls the dashboard's push from the repo
root, as before.

## Module dependencies

The table above says WHERE code lives; it does not say what depends on what.
Apps Script's single global scope makes that graph invisible (no imports), so
it is computed rather than written:
[`module-dependencies.md`](module-dependencies.md) carries the per-file
fan-out, the most-shared symbols, and the cross-project seams. Regenerate it
with `node scripts/module-deps.mjs --write`.

## Key cross-project assumptions

These are easy to break inadvertently. Change one without the other and the
dashboard silently produces wrong numbers (we've already lived through
several of these — see [known-issues.md](known-issues.md)).

1. **Sheet names must stay literal.** The dashboard's `Config.gs` references
   `"DQE Historical Data"`, `"DO NOT EDIT!"`, and `"Access Control"` by
   string. Rename a sheet and the dashboard breaks.
2. **Column positions in `DQE Historical Data`** are pinned in
   `HISTORICAL_COLS` in the dashboard's `Config.gs`. Adding/removing
   columns in the source pipeline requires updating that constant.
3. **The 6:30 AM – 3:00 PM PST work window** (constants `DQE_WINDOW_START`,
   `DQE_WINDOW_END` in `buildDQEHistoricalData.js`) bounds what counts as
   "in shift". TTT/ATT, missed-call slot totals, etc. all use it. Changing
   it shifts every metric. See [conventions.md](conventions.md).
4. **`DO NOT EDIT!` cell format** is `"Name, ext1, ext2"`. The dashboard
   parses this in `Data.gs` (`parseRosterCell_`). Whoever maintains the
   roster sheet must keep the format consistent or agents silently drop
   off the roster.
5. **Agent-name matching at the dashboard layer is exact** between
   `DQE Historical Data`'s Agent column and the names in `DO NOT EDIT!`
   cells (after stripping extensions). The pipeline canonicalizes
   paren-variant names against the roster before writing (see "Pipeline
   reads roster" below), so the downstream exact-match remains reliable
   even when the CDR feed varies. Genuinely-mismatched names (not just
   paren differences) still disappear silently — diagnose via the
   dashboard's Diagnostics panel.
6. **Spreadsheet timezone** is currently set to Mexico City; script
   timezone (in `appsscript.json`) is `America/Chicago`. These don't match
   but the dashboard works around it. See `known-issues.md` if you ever
   touch this.
7. **The `History Status` tab is a three-project contract (HST-1).**
   cdr-import writes it, the dashboard's Health row reads it by tab name,
   `Format` number and column NAMES, and cdr-import reads the export tabs'
   pending dates back out of cdr-report's Pipeline Health note by the fixed
   phrase "still to export:". Change one side and the row reads "unknown
   layout" or the pending dates silently stop showing;
   `tests/unit/history-status.test.js` pins all three.

## Pipeline reads the roster for name canonicalization

`buildDQEHistoricalData` (CDR Report project) reads the dashboard's
`DO NOT EDIT!` roster sheet at the start of every build. The roster is
the source of truth for canonical agent names; any incoming CDR row
whose `calleeName`, paren-stripped, matches exactly one roster entry
is rewritten to that roster name before per-agent aggregation.

It's documented in `loadRosterCanonicalNames_` and called out as
INV-24 (`docs/invariants.md`; CLAUDE.md carries the index line). If the roster sheet's layout ever changes
(column F start, name-comma-extensions cell format), update
`loadRosterCanonicalNames_` in the pipeline at the same time as
`Data.gs`'s `parseRosterCell_` in the dashboard.

The same `loadRosterCanonicalNames_` also reads the
`Agent Alias Overrides` sheet (created in the dashboard's
`setup()`, written by the dashboard's `OrphanFix.gs` admin modal).
Each active row -- `Old Name | Canonical Name | Active=TRUE` --
becomes a higher-priority lookup in the canonicalization map (alias
> roster-exact > paren-strip). The read is best-effort: missing or
empty sheet leaves the build's behavior byte-identical to
pre-OrphanFix. See INV-46 in `docs/invariants.md` for the full contract.

## QCD: dept ↔ queue coupling lives in the dashboard

`QCD Historical Data` is written daily by the import pipeline
(`autoImport.js::processIntegratedHistory`) with `Call Queue`
populated from the `QCDR Output` sheet's column A labels --
raw queue names like `A_Q_CSR` / `A_Q_PowerChairs`, not
dashboard dept names. The dashboard reads from three sites
(`QCDReport.gs`, `CompanyOverview.gs::computeQcdSnapshots_`,
`Data.gs::computeDeptQcdSnapshot_`), and all three route the
queue ↔ dept mapping through `getDeptQcdQueues_` (DeptConfig.gs) -- the
admin-authored `Dept Config` sheet layered over the `Config.gs::DEPT_QCD_QUEUES`
seed (INV-54); never index the constant directly.

That mapping is **dashboard-side only** -- the pipeline doesn't
know about dashboard depts and the QCDR Output labels don't know
about which dashboard dept owns which queue. Two consequences:

1. **Renaming a queue upstream silently breaks the dashboard
   until `DEPT_QCD_QUEUES` is updated.** If the CSR queue gets
   renamed from `A_Q_CSR` to `A_Q_CustomerService` in QCDR
   Output, QCD Historical Data starts emitting the new name on
   the next ingest. The dashboard's CSR dept loses its QCD chips
   + chips until the CSR row in `Dept Config` (or the seed constant) is updated.
2. **New depts producing QCD rows don't surface in the
   dashboard until they're added to the map.** The dashboard
   doesn't auto-discover dept-name-like values in col D because
   they aren't there to begin with.

See INV-50 / INV-51 in `docs/invariants.md` for the full contract;
`known-issues.md` → "QCD Report engine" covers the operator
onboarding flow.

## Exception days: one exclusion step beside every reader

An exception day is a day whose call data is real but unfair to judge by
(the 2026-09-21 phone-system outage is the case that asked for it). It is a
READ-side rule only: the pipeline imports and stores the day like any
other, and nothing in cdr-import or cdr-report knows the list exists. The
dashboard leaves the day out when it reads.

- **Where the list lives.** The `Exception Days` sheet in the CDR Report
  workbook (date, departments -- `ALL` or a pick -- reason, active, added
  by / at), written only by the admin editor in `ExceptionDays.gs`
  (Admin ▾ → Holidays & exception days; an INV-01 carve-out). A failed sheet read
  serves the last good copy.
- **Where it is applied.** `Util.gs` owns the reader and the step:
  `getExceptionDays_`, `applyExceptionDays_`, `exceptionDaysTag_`. Every DQE
  reader calls `applyExceptionDays_` beside `applyQueueSplitToRows_`; queue
  data is filtered inside `readQcdGrid_`; the per-call reports (Inbound,
  Direct, the Overview tiles' outbound and direct lines) leave it out of
  their totals since EXC-2. Counts go as well as rates, so a screen's
  numbers still add up, and every surface names the day it left out.
- **What makes it safe to forget.** `cross-file-pins.test.js` fails a DQE
  reader that applies the queue split without the exception step, and the
  list's hash is part of `reportFreshnessTag_`, so a save re-keys every
  cached report at once.
- **What does NOT follow it.** Call-level views (Caller Lookup, the call
  path, Agent Day) list what happened and only mark the day; callbacks, the
  abandon heatmap and team-tools' own reads of the workbook still count it.

Operator State #81 has the full list of surfaces, the admin "include them"
switch and the engines' behaviour on such a day; Regression Scenario S68
walks it.

## History Status: what each date holds and is owed

Correcting history spans two workbooks, six history sheets, seven Neon tables
and several pending lists, each with its own signal. cdr-import's
`historyStatus.js` (HST-1, Operator State #105) gathers them into ONE tab,
`History Status`, in the CDR Report workbook: a row per date for yesterday
back 30 days, plus any date still on a list.

- **Reads (nothing else is written):** the six history sheets' date columns,
  QCD call totals, one grouped count per Neon table, the `Build Ledger`,
  the last 6000 `Pipeline Health` rows, the `Call_Legs_*` tabs in the CDR
  Import workbook, and every pending list -- the bulk queue, `Pending
  Archive`, the import retry ledger, the bulk run's Neon copy (queued, held,
  failed or stalled), the `Neon Mirror Queue`, both export tabs' pending
  dates, and `BULK_FAILED_DATES` (bulk dates that failed, kept after the
  closing alert).
- **Says, per date:** what it holds, what it is owed (from evidence, never
  from absence alone -- a weekend's empty sheets are not owed), whether it
  needs a person (`you`) or is clearing on its own (`auto`), and the next
  action.
- **Published by:** the nightly retention prune (the guaranteed refresh), a
  completed daily import when time is left, a bulk run's close, the bulk Neon
  copy's finish / stop / give-up, and CDR Tools -> Refresh History Status.
  The publish never throws into the path it rides on.
- **Read by:** the dashboard's `history-owed` Health row
  (`SystemHealth.gs::healthHistoryOwedVerdict_`). The dashboard never writes
  the tab (INV-01).

It is a status view, not a third ledger: it holds no state of its own beyond
`BULK_FAILED_DATES`, and the tab is rebuilt whole on every publish. It holds
dates, counts and list names only -- never a caller's number or hash.

**Acting on it: "Finish what is owed" (`finishOwed.js`, FWO-1, Operator State
#106).** One menu action shows a plan and then runs, from its own one-shot
trigger and under one script lock per run, the chain a person used to click
through: an open bulk queue to its end (the bulk run's headless core,
`bulkQueueRun_`; `processBulkQueue` is the same core behind UI prompts), one
retry of the dates a bulk run failed on, Pending Archive, the bulk run's Neon
copy (a `BULK_HOLD_NEON` hold is respected), the deferred mirror queue, a
re-mirror of any archive mirror gap, and Make a date whole for each date it
may fix. It decides from a fresh `historyStatusBuild_` -- never from the
published tab -- and it is bounded on purpose: three failing bulk dates in a
row stop it with the queue open, a date is made whole at most twice for the
same owed codes, and a run the platform kills is picked up by a fallback
trigger. It ends with one email, one `finishOwed` Pipeline Health row and a
republished tab.

**The `Run Ledger` tab is the fourth three-project contract (RLG-1, Operator
State #107).** cdr-import and cdr-report append one row per APPLY run of a
one-time repair (and each "Finish what is owed" session's start and end) to
the `Run Ledger` tab of the CDR Report workbook, through `runLedger.js` -- one
identical file in both projects, with each project's own `runLedgerHome_()`
saying which project it is and how it reaches the workbook. Columns: Ran At |
Project | Tool | Outcome | Rows | Notes | Build Stamp. The dashboard reads it
for two Health rows (`run-ledger`, `finish-owed`) and never writes it
(INV-01). It exists because a project's Script Properties are invisible to
the other two: before it, the Health page could not say whether a repair had
been run. Notes hold counts and dates only -- the writer blanks anything
shaped like a phone number, a call id or a hash.

## Cross-project writes from the dashboard

Until OrphanFix.gs shipped, the dashboard had ZERO write paths into
shared sheets -- everything in `apps-script/department-dashboard/`
was read-only via the trailing-underscore convention (INV-01). The
Orphan Fix engine introduced the first admin-only public writes. **INV-01
(docs/invariants.md) carries the AUTHORITATIVE carve-out list** -- since
then: Dept Config, Access Control, the Alert/Digest config editors, the
answer targets (`saveAnswerTargets`, which republishes `Dashboard
Standards`), the Queue Report subscriber editor, the Alert Log appends
from `previewAlerts` / `sendAlerts`, the Escalations (per-dept, Neon) and
Coaching (Neon) verbs, and the review worksheet in its own workbook. The
Orphan Fix engine's own writes:

| Function | Writes to | Notes |
|---|---|---|
| `addAgentAlias`, `removeAgentAlias` | `Agent Alias Overrides` (in CDR Report spreadsheet) | Forward-fix only; future builds honor the alias. |
| `applyOrphanRename` | `DQE Historical Data` Agent Name column (in CDR Report spreadsheet) | Backfills past rows. Also typically writes to `Agent Alias Overrides` (`alsoAddAlias=true`) so the next build keeps the mapping, and mirrors the rename to Neon `dqe_history` (best-effort; its outcome is a `neon-rename` log row, S2B-3). |
| `addOrphanToRoster` | one `"Name, ext1, ext2"` cell in a dept's `DO NOT EDIT!` column | The New Assignment flow (a new hire or a reassignment); extensions required, confined to the dept block. |

All of them are admin-only at the server boundary
(`assertAdmin_()`), input-validated (no queue sentinels,
length-capped, canonical destination must be on some roster),
serialized via `LockService`, and audited to the `Orphan Fix Log`
sheet (also in the CDR Report spreadsheet) before returning.
INV-01's text was widened to spell out this carve-out; a new public
write needs the same four mitigations (or, for config paths, at least the
admin gate) and a line in INV-01.

**Dashboard → Neon write (orphan-rename-to-Neon).** `applyOrphanRename`
also best-effort mirrors the rename into Neon's `dqe_history`
(`renameAgentInNeon_` in `OrphanFix.gs`) so the change isn't lost once
aged rows are dropped from the sheet (forward-looking for the Neon
read-back). It was the dashboard's FIRST Neon write; Escalations
(INV-55, per-dept gated) and the Coaching worklist write Neon too. It it needs the `script.external_request` OAuth
scope plus `NEON_HOST/NEON_DB/NEON_USER/NEON_PASS` Script Properties on
the dashboard project. It is conflict-safe: `uq_dqe_history` is
`UNIQUE (call_date, agent_name)`, so rows whose `(call_date, toName)`
slot is already taken are LEFT under `fromName` (returned + logged as
`neonSkipped`) rather than violating the constraint — those few are
reconciled later. Never throws: a missing config / unreachable Neon /
SQL error returns null and the authoritative sheet rename still
succeeds. INV-01 is unaffected (it governs spreadsheet writes; this is
a Postgres write).

## Report server entry points (Department Dashboard)

The dashboard serves the reports below plus three admin-only
operations engines (Alerts, Digest, Orphan Fix). Each is backed by
its own `.gs` file with public entry points callable via
`google.script.run`. All public functions follow the read-only
safety rule (INV-01) EXCEPT `OrphanFix.gs`'s three admin write
callables, which have the documented carve-out. Helpers that touch
spreadsheet state end in `_`. Alerts, Digest, and Orphan Fix
enforce admin role checks at the server boundary (INV-32).

Cache prefix versions below are reference-only; INV-30 (`docs/invariants.md`)
is canonical and reflects current code.

| Report | File | Public entries | Cache prefix | Admin-only |
|---|---|---|---|---|
| Main per-agent table | `Data.gs` | `getDepartmentSummary` | `summary:v29:` | no |
| Missed Calls Report | `MissedCallsReport.gs` | `getMissedCallsReport` | `missed:v18:` | no |
| Individual / Peer Comparison | `IndividualReport.gs` | `getIndividualReportInit`, `getIndividualReport`, `sendIndividualReportEmail` | `individual:v16:`, `individual_active:v3:` | no |
| Individual Report -- Direct calls section (IRD-1: long-term direct calls per person) | `IndividualDirect.gs` | `getIndividualDirect` | none (never cached; #98 / #99 checked per request) | no (follows the Direct release and pause) |
| Performance Report | RETIRED (PR->Insights consolidation; `PerformanceReport.gs` deleted -- `deltaBlock_` moved to `Util.gs`; legacy `#/report/performance` deep links land on Insights) | — | — | — |
| Compare Ranges | RETIRED (CR->Insights consolidation; `CompareRangesReport.gs` deleted -- Insights custom-prior mode + the vs-Prior chart basis replace it; legacy `#/report/compare` deep links land on Insights) | — | — | — |
| Company Overview | `CompanyOverview.gs` | `getCompanyOverview` | `companyOverview:v32` | partial (admin-only `companyAggregate`, `pipelineFreshness`, `orphanNag`, `unmappedQcd` fields; plus the tiles' direct-line row, always; the tiles' `outbound` line only while its release switch is on (released 2026-12-02) or reporting is paused, #99) |
| Overview YTD chart trend (the chart's own payload when the range control is YTD -- the 90-day series ride the Company Overview blob above; the full series would blow its ~100KB cap) | `CompanyOverview.gs` | `getOverviewChartTrend` | `overviewChartYtd:v5` | partial (admin-only `company` -- the Company aggregate LINE, weighted % answered + abandoned % + (MD2) avg answer time, the last admin-only; this endpoint is manager-or-admin with a SHARED cache, so unlike `companyAggregate` it cannot ride a wholesale strip: `ovStripChartTrend_` removes the field on serve, fail-closed, on all three return paths -- cache hit, degraded, fresh) |
| DQE-silence watchdog (push twin of the tile badge) | `DqeSilenceWatch.gs` | (trigger-driven; `runDqeSilenceCheckNow` admin RPC) | (no cache; state in `DQE_SILENCE_STREAKS`) | admin-only |
| QCD (retired as a standalone report -- QCD->Insights consolidation; queue data lives in Insights Queue health) | `QCDReport.gs` | `getQcdAllDepartments` (all-departments daily report, open to all signed-in users; `computeQcdReport_` serves Insights + the snapshots) | `qcdAll:v6:` | no (all-dept report is company-wide read-only) |
| Insights Report (period comparison: team rollup + per-agent cards) | `InsightsReport.gs` | `getInsightsReportInit`, `getInsightsReport`, `sendInsightsReportEmail` | `insights:v32:` | no (per-dept gate like IR/PR/CR) |
| Inbound Report (per-call inbound view from Neon `inbound_calls`) | `InboundReport.gs` | `getInboundReport`, `getInboundInsurerDaily`, `getInboundHeatmap` (weekday×hour abandon heatmap; degrades to the `Inbound Calls` SHEET when Neon is unreachable -- mirrored bucketing + two-arm dept attribution, never cached, disclosed via `meta.fallbackSource`, cell drill suppressed), `getCallJourney` (per-call path drill; manager fallback entitlement-gated via the dept's own Missed report, F-4; the inbound arm degrades to the `Inbound Calls` sheet cols 18-22 when Neon is unreachable -- same auth, disclosed, journey cells windowed by INBOUND_EXPORT_JOURNEY_DAYS; the outbound arm has no fallback. `kind:'outbound'` also serves the OUTBOUND call an internal assist was placed from -- the one place a dept sees another dept's customer call, gated by a SERVER-RE-DERIVED capability: an internal record must link to it AND itself be drillable by that manager. Owner ruling in docs/known-issues.md) | `inbound:v19:`, `inboundHeatmap:v5:` | TEMPORARILY admin-only while vetted (per-dept manager path kept intact); `getCallJourney` is manager-reachable for own dept |
| Direct Call Report (per-agent direct-extension metrics from Neon `direct_call_history`; DC-1: degrades to the `Direct Call History` SHEET when Neon is unreachable -- that sheet is the PRIMARY and Neon the mirror, so the fallback's figures are COMPLETE; shared shaper, never cached) | `DirectCallReport.gs` | `getDirectCallReport` | `directCall:v10:` | no -- RELEASED to managers 2026-12-14 for their own dept(s) (`DIRECT_VETTING_GATE_` false, Operator State #98; refused while paused, #99). Managers read it on My Department; the Reports-menu modal and the Overview tile row stay admin-only |
| Outbound Report ("did we call back the ones who abandoned?" + per-agent outbound activity from Neon `outbound_calls`; abandon denominator = the Inbound report's Abandoned population verbatim) | `OutboundReport.gs` | `getOutboundReport`, `getOutboundUncalled` (not-called-back drill, uncached), `getOutboundCalledBack` (the called-back list, CE-2, uncached), `getOutboundDirectCallbacks` + `getOutboundDirectRepeats` (CE-3: unanswered calls to a person's line, misdials out since FO-1; both fall back to the Inbound + Outbound Calls tabs when Neon is unreachable, FO-2), `getDeptOutboundSummary` (the My Department Outbound / Both view, Team Outbound and the Outbound summary under the outbound table (UX-1) -- the report's per-agent half, Batch D), `probeOutboundSourceAgreement` (editor-run, read-only, Operator State #74) | `outboundReport:v12:`, `deptOutbound:v2:`, `outboundDirect:v6:` | no -- RELEASED to managers 2026-12-02 for their own dept(s) (`OUTBOUND_VETTING_GATE_` false, Operator State #63; refused while paused, #99). The Overview's Callbacks by department stays admin-only (`callbackByDept` stripped for every non-admin) |
| Day quick view (QV-1/QV-2: a team-card day bar's pop-up -- up to 3 days per call, the open day or both neighbours) | `DayQuickView.gs` | `getDayQuickView` (wraps `getDepartmentSummary`, `getMissedCallsReport` and, when asked, `getDeptOutboundSummary` for one-day windows in one execution; inner usage rows suppressed, one `dayView` row, none for a prefetch) | (none of its own -- each part uses its endpoint's) | no (per-dept gate up front; SEC-1; the outbound part goes through the Outbound report's own gate -- released, refused while paused; the pop-up itself is admin-only client-side with the day bars) |
| Agent Day (one agent's inbound + outbound calls for a day; the inline agent panel's day strip) | `AgentDay.gs` | `getAgentDay` (the modal + the panel's day view, 6d), `getAgentDayStrip` (the agent's days with activity in a window, at most 31, Batch B) | (none -- uncached) | no (per-dept gate on the agent's roster dept, `agentDayAuthorize_`; SEC-1 window cap) |
| Coaching worklist (weekly answer-rate flags from Neon `coaching_flags`; SEPARATE from Escalations by owner ruling) | `Coaching.gs` | `getCoachingWorklist`, `updateCoachingFlagStatus` (admin Neon write; closes as met / rotated / dismissed), `previewCoachingFlags`, `saveCoachingDeptRule` / `saveCoachingDeptRules` (per-dept gates, Step 5b; Save all + the flat answer-% gate, CO-1), `previewCoachingManagerEmail` (the held manager email, to the caller), trigger RPCs (+ `runCoachingDelivery_` weekly trigger, `COACHING_DELIVERY_ENABLED`-gated) | (uncached) | admin-only until released |
| Caller Lookup (per-number communication history: inbound per-call from `inbound_calls`, outbound per-call from `outbound_calls`, day-level outbound history from `call_history_phones` -- all the same hash space) | `CallerLookup.gs` | `getCallerLookup` | (intentionally uncached) | yes |
| Transfer retries (TR-1: calls where an agent tried someone in another department, got no answer, then tried someone else there -- read from the IXT-1 / OXT-1 person-transfer events on `inbound_calls` / `outbound_calls` journeys; the rule is cdr-import's TR-0, mirrored and parity-pinned) | `TransferRetries.gs` | `getTransferRetries`, `getTransferRetriesInit`, `probeTransferRetryAvailability` (editor-run, read-only: the match rate behind P10's free / on-a-call column, which reads Neon `direct_calls`) | (intentionally uncached) | yes |
| Partial days (P7-P9: an agent-day that counts as a share of a day in the DIVISOR of per-day figures; the `Partial Days` sheet; suggestions from first-to-last call times in the per-call tables) | `PartialDays.gs` (+ `creditedDays_` / `agentDaysBlock_` in `Util.gs`) | `getPartialDaysInit`, `savePartialDay`, `savePartialDays`, `removePartialDay`, `getPartialDaySuggestions`, `dismissPartialDaySuggestion` | (the marks fold into `reportFreshnessTag_`) | yes |
| Callback worklist (P11: callers not yet called back, and the ONE place a caller's phone number is shown -- read from the CDR IMPORT workbook's `Call_Legs_<date>` tab and proven against the stored `caller_hash`; every lookup appended to the `Callback Number Log` sheet first) | `CallbackWorklist.gs` | `getCallbackWorklist`, `revealCallbackNumber`, `setCallbackNumbersForManagers`, `probeCallbackNumberLookup` (editor-run, read-only) | (never cached; `cbwReveal:v1:` is a per-user counter) | admin; a manager only behind `CALLBACK_NUMBERS_MANAGERS` + the outbound release |
| Escalations worklist (Neon `escalations` + `escalation_activity`) | `Escalations.gs` | `getEscalationsInit`, `getEscalationsBadge` (R12-20 nav-badge aggregate), `getEscalations`, `getEscalationActivity` (read), `createEscalation`, `updateEscalation` (admin write), `resolveEscalation`, `startEscalation` (C6), `approveEscalation`/`rejectEscalation` (Phase-2 review), `updateEscalationComment`, `reopenEscalation` (per-dept write, INV-55), `deleteEscalation` (one copy -- its comments move to a surviving copy, ESC-C4 -- or every linked copy), `previewEscalationCommentGaps` / `backfillEscalationCommentGaps` (ESC-C2, admin editor-run), `moveEscalation` (ESC-R1), `linkEscalationDepartment` / `removeEscalationDepartment` / `restoreEscalationDepartment` (ESC-L2/L3, linked copies) | (no cache; an outage snapshot of open rows + their threads in Script Properties, E2/ESC-S1) | no (per-dept; create/edit/move/link/remove/restore/delete admin-only) |
| Low Answer Rate Alerts | `Alerts.gs` | `getAlertsInit`, `previewAlerts`, `sendAlerts`, `installAlertTrigger`, `uninstallAlertTrigger`, `saveAlertConfigRow`/`removeAlertConfigRow` (C3 config editor), `saveAnswerTargets` (R12-25 display standards), `backfillAlertConfigToNeon`/`compareAlertConfigSources` (editor-run C3 gates) (+ `runDailyAlerts_` time trigger, which also runs `AlertReasons.gs::runAlertReasons_`) | (no cache) | yes |
| Notifications (Step 5) | `Notifications.gs`, `AlertReasons.gs` | `getAlertHistory`, `sendAlertTest`, `setNotifyManagerEdit`, `saveAlertReasonRule` (admin); `getNotifyRules`, `saveNotifyManagerRule` (admin, or a manager once `NOTIFY_MANAGER_EDIT` is on -- the one non-admin write, a Script Property) | (no cache) | admin-only until released |
| Manager Digest engine | `Digest.gs` | `getDigestsInit`, `sendPreviewDigest`, `installDigestTriggers`, `uninstallDigestTriggers`, `saveDigestConfigRow`/`removeDigestConfigRow` (C3 config editor), `backfillDigestConfigToNeon`/`compareDigestConfigSources` (editor-run C3 gates) (+ `runDailyDigests_`, `runWeeklyDigests_`, `runMonthlyDigests_` time triggers) | (no cache) | yes |
| Orphan Fix engine (admin write path) | `OrphanFix.gs` | `getOrphanFixInit`, `addAgentAlias`, `removeAgentAlias`, `applyOrphanRename`, `addOrphanToRoster` | (no cache; busts `COMPANY_OVERVIEW_CACHE_KEY` -- currently `companyOverview:v32` -- on write) | yes |

All reports use the same auth resolution (`resolveUser_(email)`), the
same roster reader (`getRosterForDepartment_`), and — for the picker —
the same active-in-range subset cache (`individual_active:v3:`). The
Individual and Insights "Email image" exports (Performance and Compare
Ranges were retired into Insights) AND
the Alerts engine all require the `script.send_mail` OAuth scope
declared in `appsscript.json`.

## Where Neon fits in

Neon Postgres is the long-term archive and the future query backend.

- `buildDQEHistoricalData.js` writes to both the sheet AND `neonWrite.js`.
  Sheet write is the primary; Neon write is best-effort with email
  notification on failure (`notifyNeonWriteFailure`). The three live
  writers (`writeDQE/QCD/CDRRowsToNeon`) use `ON CONFLICT DO UPDATE`, and
  the phone child rows are per-parent DELETE-then-insert (IMP-4 -- the old
  `DO NOTHING` never propagated corrections; `DO NOTHING` remains only as
  an intra-payload duplicate guard), so a re-import / force-rebuild
  propagates corrected values to Neon instead of skipping the existing
  row — the mechanism that lets corrections (e.g. the F2 name-splitter
  fix) actually reach Neon, and a prerequisite for the read-back.
- `processIntegratedHistory` in cdr-import also mirrors CDR Historical
  Data rows to `call_history_dept` + `call_history_phones` via
  `writeCDRRowsToNeon`. Phone numbers are HMAC-SHA256 hashed
  (`HMAC_SECRET` Script Property) for PHI protection; JSONB name-list
  fields parse the complex caller-name columns. Same best-effort
  pattern: Neon failure doesn't block the sheet write.
- The dashboard's DQE reads are sheet-first with a **flag-gated Neon
  read-back** (`NeonRead.gs`, the F1 phase): when the `DQE_READ_SOURCE`
  Script Property is `neon`, the cut-over readers (`getLatestDataDate`,
  `getCompanyOverview`, `computeSummary_`, the IR / PR / CR / Insights
  builders) read `dqe_history` and fall back to the sheet on any
  null/empty/error. Default (unset) is byte-identical to sheet-only.
  Gate the flip on `runDqeParityCheck` (see README). The admin-only
  **Inbound report** (`InboundReport.gs`) reads Neon with an `Inbound Calls`
  tab fallback (Operator State #49); the Neon-ONLY surfaces are the Coaching
  worklist, Caller Lookup's day-level history, and every Neon write.
- **Per-call inbound capture** (`cdr-import/inboundCalls.js`):
  `processIntegratedHistory` builds one record per distinct inbound
  call from Raw Data (caller HMAC hash, dial-in line, disposition +
  abandon stage, abandoned-on-hold + hold/wait seconds, queue journey)
  and upserts them to Neon's `inbound_calls` (PK `(call_date,
  call_id)`, `ON CONFLICT DO UPDATE`). The journey is enriched with
  internal-transfer paths (R11-N): when the answering agent transfers
  the caller to a queue where they then abandon, the abandon is
  cross-referenced back to that agent's concurrent inbound and, ONLY on a
  unique match, appended as a synthetic `transfer:true` abandon event
  (journey-only; no disposition/count/queue field changes). Since
  Round-17 that internal leg group is ALSO written as its OWN
  `is_internal` record — the abandon belongs to the RECEIVING dept, whose
  path drill would otherwise resolve `not-captured` — prefixed with the
  reconstructed origin hop and carrying `origin_agent` / `origin_dept`
  (who placed it) plus `related_call_id` / `related_call_kind`
  ('inbound' | 'outbound') naming the call they were on. Because a CDR
  root is a leg TREE rather than a call, every internal-origin derivation
  is scoped to the ORIGINATOR (`icLegFromOriginator_`, and the earliest
  QUEUE leg for identity) — a warm transfer puts two people's legs under
  one root, and that root is captured by `outbound_calls` too. Historical gaps are filled by
  the editor-run `backfillInboundCalls` (same file; iterates surviving
  `Call_Legs_*` sheets, skips already-mirrored dates, time-budgeted).
  `cdr-report/inboundCallsExport.js::exportInboundCalls` mirrors
  `inbound_calls` into the "Inbound Calls" tab as a durable,
  pivot-friendly fallback copy (refresh-in-window semantics); its cols
  23-24 (First Agent / First Ring Sec, FO-2) feed the direct-line
  callback figures' fallback.
- **Per-call outbound capture** (`cdr-import/outboundCalls.js`, Option
  B — the outbound twin): right after the inbound block,
  `processIntegratedHistory` builds one record per distinct OUTBOUND
  external call (a leg group with NO Incoming leg + at least one
  Outgoing leg to an external number and not named in another call's
  Transfer To Call ID — the no-Incoming gate keeps an answered inbound
  call's agent 'Outgoing' talk leg out, the Transfer To gate a warm
  transfer's continuation, OBX-1 / Operator State #82) and upserts to
  Neon's `outbound_calls` (PK `(call_date, call_id)`, authoritative
  per-date replace + the P-1 expected-date guard; the writer
  auto-creates the table + `idx_outbound_calls_callee_hash`). Captures
  the hashed callee (`callee_hash`, the same HMAC space as
  `inbound_calls.caller_hash` / `call_history_phones`), the dialing
  agent, connected/talk/ring/attempts, raw-PST `call_start`, and the
  PHI-masked journey. NO sheet primary — failures surface as
  `processIntegratedHistory:Outbound` Pipeline Health rows + email;
  deferred mode drains it as `neonMirror:Outbound`. History: editor-run
  `backfillOutboundCalls` (surviving `Call_Legs_*` sheets only).
  Consumers: the Caller Lookup communication history (which also reads
  `call_history_phones` day-level aggregates for pre-capture dates)
  and the Outbound report (`OutboundReport.gs` -- callback linkage +
  per-agent activity; released to managers 2026-12-02, Operator State #63).
- **Insurer labeling** (`cdr-report/insuranceNumbers.js`): the
  insurance block in `DO NOT EDIT!` (cols X–AG: header = insurer name,
  rows = that insurer's published numbers) is hashed with the same
  `HMAC_SECRET` the import uses and synced to Neon's
  `insurance_numbers` `{phone_hash -> insurance_name}` reference table
  via the editor-run `syncInsuranceNumbersToNeon` (full replace per
  run). Joining it against `call_history_phones` (outbound) or
  `inbound_calls.caller_hash` (inbound) yields labeled per-insurer
  call counts with zero raw customer PHI stored anywhere. Re-run the
  sync after editing the insurance block.
- `apps-script/cdr-report/neonbackfill.js` is for one-off historical
  backfills from the sheet into Neon: `backfillDQEHistory()` /
  `backfillQCDHistory()` (idempotent `DO NOTHING`), plus
  `backfillCDRHistory()` — a repair tool that re-mirrors `CDR Historical
  Data` with `DO UPDATE` to fix the JSONB name columns corrupted before
  the F2 splitter fix and fill partially-written phone children
  (requires `HMAC_SECRET`; resumable via `CDR_BACKFILL_RESUME`); and
  `backfillDQEHistoryUpsert()` — the `DO UPDATE` DQE mirror for repairs
  (a bulk rebuild defers the per-date DQE→Neon mirror via `skipNeon`, and
  since BM-1 copies its own dates afterwards, cdr-import `bulkNeonFinish.js`),
  so re-calculated rows overwrite stale `dqe_history` rows (resumable via
  `DQE_UPSERT_RESUME`; one connection per invocation).

## Future improvements

- **Client-orchestrated bulk-import sidebar.** The bulk rebuild
  (`bulkHistoricalUpdate` → `processBulkQueue`) is a single long server
  loop with toast + execution-log feedback and a 15-min pause/Resume
  cycle. A live progress sidebar/dialog is *not* possible on top of that
  design (Apps Script has no server→client push, and the running loop
  blocks the sidebar's callbacks). The long-term superior UX is to invert
  control: a **sidebar drives the loop**, calling a `processOneBulkDate()`
  -style endpoint one date/batch at a time and updating its own HTML
  between calls. That gives a live progress bar + a Stop button, and as a
  bonus **eliminates the pause/Resume clicks and the blocking `ui.alert`
  hangs** (each server call is short, well under the execution ceiling).
  It's a real re-architecture of the bulk orchestration, deferred until
  the bulk UX is worth that investment.

### Cross-project reader: team-tools

The `team-tools` repo's Metrics module reads DQE Historical Data
directly via `SpreadsheetApp.openById(CDR_SS_ID)` — a separate
Google Apps Script project that opens this spreadsheet as a read-only
consumer (Option A). It replicates the `HISTORICAL_COLS` mapping,
uses `getDisplayValues()` for duration columns (matching this
dashboard's `parseHmsDisplay_` pattern), and skips queue-sentinel
rows. The deployer of team-tools must have Viewer access on the
CDR Report spreadsheet. This is a soft coupling: column-position
changes to DQE Historical Data must be reflected in team-tools'
`CDR` constant in `Code.js`. A future Neon read-back (Phase 3)
would replace both this dashboard's sheet reads AND team-tools'
`getCdrAgentMetrics_()` / `getCdrDailyBreakdown_()` helpers.

## Auth model (Department Dashboard)

- **Visitors** open the web app URL. Identity = `Session.getActiveUser().getEmail()`
  (Google Workspace domain only — the deployment is `access: DOMAIN`).
- **`Code.gs` → `Auth.gs`** resolves them via:
  - `Config.gs::getAdminEmails_()` — reads the `ADMIN_EMAILS` Script Property
    (comma-separated) at request time, falls back to `ADMIN_EMAILS_FALLBACK`
    constant if unset; bypasses dept check
  - `Access Control` sheet (Email | Department | Notes | Role | Agent Name):
    managers (one row per dept; several rows = a multi-dept manager, `ALL` =
    all departments) and, with `AGENT_ROLE_ENABLED`, agents (Role `agent`)
- **Execute-as: deployer.** The script runs with Robin's permissions, so
  managers don't need direct access to CDR Report. Read-only safety relies
  on every public function (`google.script.run`-callable) being read-only.
  See [known-issues.md](known-issues.md) for the design rule.
