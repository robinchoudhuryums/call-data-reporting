# Conventions

Naming, formatting, and semantic rules used across the call-data-reporting
projects. If you find yourself wondering "should X be done like Y or like
Z?" — check here first, and add an entry if the answer wasn't documented.

## Work window

The canonical work window for DQE metrics, in each zone's LOCAL clock time
(the same all year -- see "Timezones" below; the code says "PST" for the
Pacific clock, DST included):

| | Pacific (source) | Central (team) |
|---|---|---|
| Start | 6:30 AM | 8:30 AM |
| End   | 3:00 PM | 5:00 PM |

In code (`buildDQEHistoricalData.js`):

```js
const DQE_WINDOW_START = (6 * 60 + 30) * 60;  // 6:30 AM PST in seconds
const DQE_WINDOW_END   = 15 * 60 * 60;        // 3:00 PM PST in seconds
```

**R49 (owner 2026-09-16): the CSR queue family starts half an hour earlier.**
Legs that rang through `A_Q_CSR`, `A_Q_Intake`, `Backup CSR` or `A_Q_Spanish`
(`DQE_EARLY_QUEUES`) count from **6:00 AM Pacific / 8:00 AM Central**; every
other queue keeps 6:30. The floor is per QUEUE, never per dept, and the end
(3:00 PM Pacific) is the same for all. One helper, `dqeWindowStartForQueue_`,
owns it -- see CLAUDE.md "The work-window FLOOR is per QUEUE".

`Total Rung`, `Total Missed`, `Total Answered`, `TTT`, `ATT`, and the 19
missed-call time-slot columns (K-AC) all filter to this window. Calls
outside the window are dropped from those aggregates entirely.

Abandoned-call columns (AD, AE, AF, AG, AH) currently do **not** apply
the work window — they reflect all-day abandoned counts. If that turns
out to be wrong, fix it in the source pipeline and add an entry to
[known-issues.md](known-issues.md).

### After-hours capture window (Batch 3, 2026-09)

The half hour immediately AFTER the work window is captured separately,
into two additive columns, `AJ After-Hrs Answered` and `AK After-Hrs TTT
(sec)`:

| | Pacific (source) | Central (team) |
|---|---|---|
| Start | 3:00 PM | 5:00 PM |
| End   | 3:30 PM | 5:30 PM |

```js
const DQE_AFTER_HOURS_END = (15 * 60 + 30) * 60;   // 3:30 PM PST in seconds
// after-hours legs: startPST ∈ [DQE_WINDOW_END, DQE_AFTER_HOURS_END)
```

Half-open on both ends and disjoint from the work window, so a leg is in
at most one of the two. AK is **integer seconds** (not `H:MM:SS`), and the
pair is `0` / `0` when the agent had nothing after hours; a blank cell means
the row was built before the capture existed (mirrors to Neon as NULL).
Nothing in cols A–AI reads differently. No dashboard surface consumes the
pair yet (capture only — the 14-day `Call_Legs` window is why it shipped
first). Mirror: `DASHBOARD_AFTER_HOURS_WINDOW` in the dashboard `Config.gs`,
pinned against the pipeline constant by `cross-file-pins.test.js`.

## Timezones

| Where | Value | Why |
|---|---|---|
| Raw Data timestamps | Pacific LOCAL time (PST in winter, PDT in summer) | Comes from the external CDR system this way -- confirmed by the owner 2026-10-02 (DX-11): a test call during DST showed a 2 h gap to Central, not 3 h |
| `DQE Historical Data` display | CST (via `pstToCSTStr` in `buildDQEHistoricalData.js`) | Internal team's home timezone |
| Spreadsheet timezone (CDR Report) | "Central Time - Mexico City" (GMT-06:00, no DST) | Historical — see [known-issues.md](known-issues.md) |
| Script timezone (`appsscript.json`) | `America/Chicago` | Matches the team's home TZ |
| Dashboard date pickers | Browser-local | Phase 1 default. Phase 3 may add explicit TZ controls. |

The Pacific-to-Central offset is hardcoded: `DQE_PST_TO_CST = 7200` (2 hours).
That is right ALL YEAR because the source is Pacific LOCAL time and both US
zones change for DST on the same night, so the clock gap stays 2 hours (the
"PST" / "CST" names in the code mean the local clocks). It would be silently
wrong in summer -- every window an hour late -- if the provider ever switched
to fixed PST (UTC-8) all year. Re-check with one test call during DST if the
provider or its export settings change: a 3-hour gap means fixed PST.

## `DO NOT EDIT!` roster sheet format

The right block of the `DO NOT EDIT!` sheet (cols F onward, starting at
row 2 for agent data) holds the dept rosters.

### Column layout

- **Row 1**: department headers (`CSR`, `Sales`, `Power`, `Resupply`, ...)
- **Row 2+**: agent cells

### Cell format

Each agent cell is **`Name`** or **`Name, ext1, ext2, ...`** where:

- The agent's name is everything **before the first comma**.
- Subsequent comma-separated tokens are queue extensions. Only digit-only
  tokens are kept; other tokens (like a "Jr." suffix) are ignored.

Examples:

| Cell value | Parsed |
|---|---|
| `Dalia Nared` | name=`Dalia Nared`, extensions=`[]` |
| `Robin Choudhury, 139` | name=`Robin Choudhury`, extensions=`["139"]` |
| `Robin Choudhury, 139, 165` | name=`Robin Choudhury`, extensions=`["139","165"]` |

### Dept block boundary

The dept block ends at the **first blank cell** in row 1 starting from
column F. Anything past that gap (currently cols X-AG hold unrelated
reference data) is ignored. If you add a new dept, append a column at
the right edge of the dept block — don't insert a gap.

### Left block (queues)

Cols A-C of the same sheet hold queue metadata (`Call Queue | Extension
| Call Queue`). This is not currently read by the Department Dashboard
(extensions come from the roster cells), but `buildDQEHistoricalData.js`
may reference it. Don't touch it without checking.

## Agent name matching

**Exact string match at the dashboard layer.** No normalization for
whitespace or case at read time. The pipeline canonicalizes
parenthesized-nickname variants against the roster before writing, so
the exact match stays reliable across CDR feed spelling variations.

- `DQE Historical Data` Col C (Agent Name) must match `DO NOT EDIT!`
  cell values byte-for-byte (after the cell is parsed via the rules
  above).
- A typo on either side that is *not* just a parens difference will
  still cause the agent to silently disappear from their dept's view.
- Paren-variant case: `buildDQEHistoricalData` reads the roster once
  per build; any incoming CDR row whose paren-stripped name matches
  exactly one roster entry is rewritten to the roster's canonical
  form. The strip removes the PARENTHETICAL (parens + contents), so
  roster `Roman (Robin) Paulose` consolidates an incoming
  `Roman Paulose` or `Roman (Bob) Paulose` — both strip to
  `Roman Paulose`, the roster entry's stripped form. A name with an
  EXTRA word, like `Roman Robin Paulose`, does NOT consolidate — it
  strips to itself, which matches no roster entry, and is written
  as-is (it surfaces as an orphan for the Orphan Fix modal). See
  `docs/known-issues.md` → "Roster-driven
  name canonicalization" for details + edge cases.
- The Department Dashboard surfaces orphans in its Diagnostics panel
  (and via the `whyNoMatches` editor diagnostic) — check there first
  when an expected agent doesn't show up.

When an agent's display name changes (marriage, alias, etc.), update
both sides at once -- OR use the dashboard's **Admin → Orphan Fix**
modal to map the orphan to an existing roster name (writes to
`Agent Alias Overrides` so future builds keep the mapping, and
optionally backfill-renames past rows in DQE Historical Data).

### Canonicalization layers (priority order)

`buildDQEHistoricalData`'s `canonicalizeAgentName` checks three
layers in order, returning the first hit:

1. **Admin alias overrides** -- `Agent Alias Overrides` sheet (only
   `Active=TRUE` rows). Maintained via the Orphan Fix modal; the
   highest-priority lookup so admins can override anything below.
2. **Exact roster match** -- if `rawName` already appears in any
   dept's roster cell (after the `"Name, ext1, ext2"` parse), it
   passes through unchanged.
3. **Paren-strip ambiguity-free match** -- strip `\(.*?\)` from
   `rawName`, then check whether exactly one roster entry has the
   same stripped form. Match = rewrite to canonical; >1 match or 0
   match = pass through unchanged.

Implemented in `apps-script/cdr-report/buildDQEHistoricalData.js`
(`canonicalizeAgentName` + `loadRosterCanonicalNames_`). The alias
sheet read is best-effort: a missing or empty sheet leaves the
build's behavior byte-identical to pre-OrphanFix.

## Aggregation rules (Department Dashboard)

For a date range with one or more rows per agent:

| Column | Rule |
|---|---|
| Total Unique | Sum across rows |
| Total Rung | Sum across rows |
| Total Missed | Sum across rows |
| Total Answered | Sum across rows |
| TTT | Sum across rows |
| ATT | **Simple mean** of stored per-row ATT values. **Not** weighted (`TTT / Answered`). |
| Avg Abd Wait | Simple mean of stored per-row values |
| CSR Avg Abd Wait | Simple mean of stored per-row values |
| Days Active | Count of distinct dates the agent has a row in range |

**Exception days (#81) come out before any of these rules run.** A date in
the admin's `Exception Days` sheet is removed from every windowed figure --
counts as well as rates and means -- by `applyExceptionDays_` (DQE rows) and
`readQcdGrid_` (queue rows); an all-department day is also a non-working day
for comparison windows and per-workday averages, like a holiday, and a
one-department day is one for THAT department's (PE-5: `computePriorWindow_` /
`countWorkingDays_` take the department). Operator
State #81 has the full rule; the per-call reports still count the day (phase 2).

### Why ATT is a simple mean and not `TTT / Answered`

For single-row date ranges, the dashboard must match the existing DQE
Report's stored ATT exactly — managers are used to those numbers and a
1:1 swap needs to look identical. The source's stored ATT is sometimes
computed with a denominator other than `Total Answered` (see
[known-issues.md](known-issues.md)), so a weighted dashboard formula
would silently disagree with the source.

For multi-row ranges, simple mean is also what the abd-wait columns do
— consistent across all "average" columns in the table.

If we ever fix the source ATT to truly equal `TTT / Answered`, we can
switch the dashboard to weighted without managers noticing a change.

### Why Individual / Performance Reports use weighted ATT

The Individual Report and Performance Report compute ATT as
`sum(att * answered) / sum(answered)` across days in range, NOT the
simple mean above. Two reasons:

1. **Matches the legacy reports each migrated from.** Both were
   weighted in the DQE Report spreadsheet — switching to simple mean
   would have visibly changed manager-facing numbers on the same data.
2. **Days with answered=0 contribute 0 to both numerator and
   denominator**, so unanswered/abandoned days don't drag the ATT
   down. Useful for agents who routinely have low-activity days
   (sick leave, training, etc.).

The **Overview tile's ATT is also weighted** (CompanyOverview.gs
accumulates `attAvg * answered`), so the tile and the adjacent My-Dept
table can disagree slightly on the same dept/day. Documented as
intended (RPT-6, owner ruling): the tile belongs to the weighted
rollup family, the table to the INV-05 simple-mean family.

If you ever consolidate ATT semantics across all dashboard surfaces,
you'll need to either also fix the main table (and accept managers
seeing different numbers) or accept that the two surfaces serve
slightly different reading semantics. Document any change in
`known-issues.md` and bump every cache prefix
(`summary:`, `individual:`, `insights:`, `companyOverview:`).

### Totals row

Per-row aggregates above; the totals row uses the same methods:

- Sum columns sum the rows in the table.
- Mean columns (ATT, Avg Abd Wait, CSR Avg Abd Wait) take a simple mean
  of the NONZERO per-agent rows displayed (`avgNonzero_`; introduced in the summary cache's v11 bump — current prefix summary:v29).
  Idle roster agents — whose value is 0 for the range — are excluded
  from both numerator and denominator, so they don't drag the dept
  averages (owner decision, F-29 follow-up). This is the same skip-zero
  method the per-agent accumulators use when averaging one agent's days.

## Dashboard scope semantics

Scope controls how rows are matched to a department. Three scopes
exist internally:

| Scope | Rule |
|---|---|
| **Roster** (production) | Include rows where `Agent Name ∈ dept_roster_names` |
| **Queue** | Include rows where `row.queueExtensions ∩ dept_queue_extensions ≠ ∅` |
| **Both** | Union of the two |

`dept_queue_extensions` is the effective queue-ext set for the dept
(`getDeptQueueExts_` in Data.gs: the Dept Config / constant override
when set, else derived from the dept's roster agents' col-D values
across all history).

**The user-facing scope toggle was retired in the redesign cleanup
(commit 53d0560)** after the Phase D parallel-run validation. The
production scope was then flipped back to `roster`: the
shared-queue-overlap match proved to be mostly false positives in
production (agents who never actually handled the dept's calls), and
genuine cross-dept assist is rare. Both public RPCs now lock scope
to `roster` -- `getDepartmentSummary` (commit 80e17da, My Dept agent
table) and `getMissedCallsReport` (commit 77441a7, per-agent missed
timelines). So those surfaces list ONLY the dept's roster agents;
queue-only floaters no longer appear there (no `QUEUE` Source chip in
the My-Dept table in practice). **The Missed report's queue-only
ABANDONED section is preserved separately** -- queue-sentinel rows
are always included by `computeMissedCallsReport_` regardless of
scope (INV-23). The Individual Report still surfaces floaters in a
dedicated picker group (INV-53) -- it is the LAST report that does:
the Performance / Compare Ranges reports were retired into Insights,
which is roster-only since its v15 bump -- and floaters remain in the
Diagnostics panel under "Agents matched only via queue". The internal `scope`
parameter on `computeSummary_` is preserved (`Digest.gs` also passes
`'roster'`); the floater-exclusion contract is scope-independent, so
historical roster-only numbers equal a `both` response filtered to
`matchedViaRoster=true` rows.

## Auth and access

- **Admins**: resolved at request time via `Config.gs::getAdminEmails_()`,
  which reads the `ADMIN_EMAILS` Script Property (comma-separated emails)
  and falls back to the `ADMIN_EMAILS_FALLBACK` constant in
  `apps-script/department-dashboard/Config.gs` if unset. Bypass the
  manager dept check; can pick any department from the admin dropdown.
  Adding an admin is a Script-Property edit, no redeploy.
- **Managers**: rows in the `Access Control` sheet (`Email | Department |
  Notes | Role | Agent Name`). One row per (manager, department). A manager
  email on MULTIPLE rows is a **multi-department manager**: `resolveUser_`
  UNIONS the rows into `departments` (Tier C / F13) and the first row is the
  landing dept -- no admin grant is needed for cross-dept access. A
  Department cell of `ALL` (or `*`) makes an **all-departments manager**
  (`allDepts:true`: every dept's data, no admin surfaces). A dept with
  Overview sub-queues also grants its one-level children (INV-38). The admin
  Access Control editor (`saveAccessControlRow`) writes these rows
  REPLACE-ALL by email. Role `agent` + Agent Name is the fourth role (the
  separate agent app, `AGENT_ROLE_ENABLED`). (DOC-2: this entry used to say
  only the first row was honored and to grant admin instead -- the pre-Tier-C
  model.)
- **Everyone else**: gets the access-denied page.

Access-control lookups are cached for 60 seconds (`AUTH_CACHE_TTL_SECONDS`).
Adding a new manager to the sheet is reflected within 60 seconds without
a redeploy.

## File and function naming

- `.gs` files: PascalCase by concern (`Code.gs`, `Auth.gs`, `Data.gs`,
  `Setup.gs`, `Config.gs`, `Diagnostics.gs`). One file per concern.
- `.html` files in the dashboard: lowercase by role (`dashboard.html`,
  `styles.html`, `script.html`, `access_denied.html`).
- **Trailing-underscore convention**: any function meant to be private
  (i.e., not callable from `google.script.run`) ends in `_`. Apps Script
  enforces this. See [known-issues.md](known-issues.md) "Dashboard
  design rules".
- Constants: `UPPER_SNAKE_CASE` (`ADMIN_EMAILS`, `CACHE_TTL_SECONDS`,
  `ROSTER`, `HISTORICAL_COLS`).

## Dashboard chrome

### Header freshness pill

Small badge in `.header-meta` ("Data through Mon May 19 · 14h ago")
populated by `setFreshnessPill_` once `getLatestDataDates` (plural)
returns. The plural variant returns `{dqe, qcd, latest}` -- the
pill renders against `latest` (the MAX) so it doesn't go stale
when one source updates without the other. Computes age from
end-of-day on that date. Past 36h the pill picks up the
`.is-stale` class and tints warm orange. Hidden on fetch failure
/ empty data so the header doesn't show a misleading fallback.
Updates only on page load (not live). Tunable in
`setFreshnessPill_` if 36h becomes too noisy in practice. The
singular `getLatestDataDate` still drives the My Department
From/To default (which must snap to DQE specifically).

## Per-report semantics

### Individual / Peer Comparison Report

- **Mode** is chosen by the picker, not the user: 1 selected agent =
  Individual; 2+ = Peer Comparison.
- **Team avg denominator** = count of roster agents with *any* call
  activity in the selected range. Zero-call roster members are
  excluded so they don't dilute the per-agent baseline (INV-27).
- **`TEAM_AVG_EXCLUDES` config** (`Config.gs`) is a per-dept map of
  agent names removed from BOTH numerator and denominator of the team
  avg. Used for managers on the roster who take only a token number
  of calls. Current entry: `'CSR': ['Robin Choudhury']`. Match is
  exact on the roster name. The map is only the default: change the list
  per department in Admin → Dept Config (INV-54), no deploy needed.
- **Trend window**: range itself when selected range > 366 days OR
  equals a full calendar year (Jan 1 - Dec 31); else
  `first-of-month(end - 12 months)` to `end`. Performance Report
  uses the same logic so the two reports' 12-mo trends align.
- **Insights** are objects `{ type, text }` where `type ∈
  {positive, negative, neutral}`. The UI renders a colored circular
  marker before the text (blue ↑ / orange ↓ / grey •). Direction
  encoding doubles up color + arrow shape for CVD users. ATT
  comparisons are always neutral by policy — longer can mean
  thorough service or slow handling, depends on context.
- **Direct calls section (IRD-1)** sits under the queue charts and never
  joins their figures: a call to someone's own line is not a queue call.
  Busy (it rang while they were on another call) is its own count, outside
  the rate: `answered / (answered + missed)`. Rules: `docs/per-call-capture.md`.

### Performance Report

- **Treats the user's selection AS the team** — the team total = sum
  over the SELECTED agents only, not the full roster. To get
  full-dept totals, select the full roster from the picker.
- **`TEAM_AVG_EXCLUDES` does NOT apply.** If you don't want a
  manager's calls in the totals, just don't select them.
- **Prior period = same duration ending one day before current
  start** (INV-28). A 31-day current window compares against the
  immediately-preceding 31 days, NOT against the previous calendar
  month. So "Last Month" preset for Dec (31 days) compares against
  Oct 31 - Nov 30 (31 days). Surfaced in the form's inline hint +
  the results header. A "Compare with..." form control lets the
  user override the auto-computed prior with a custom range.
- **Delta semantics**:
  - Volume metrics (Rung / Missed / Answered / TTT): relative
    percent change `((curr - prev) / prev) * 100`. `0 -> 0` returns
    `0`; `0 -> nonzero` returns `+100`.
  - % Answered: ABSOLUTE point difference `(curr_pct - prev_pct)`.
    Multiplying a percentage by a percentage reads as confusing.
  - ATT: relative percent change of the weighted average.
- **Delta valence (UI coloring)**:
  - Rung / Answered / % Answered: above = blue (positive)
  - Missed: above = orange (negative)
  - TTT / ATT: always neutral grey

### Compare Ranges

- **Per-dept authorization** (INV-32). Same model as the Individual
  and Performance Reports: managers can only request their own dept;
  admins can pick any dept. Previously admin-only; opened to managers
  for year-over-year and month-over-month comparisons within their
  own dept.
- **Agent-centric**: like Individual / Performance, the user's
  selection IS the team. No `TEAM_AVG_EXCLUDES` filter applies.
- **Two arbitrary periods**: P1 (baseline) and P2 (comparison).
  Periods may overlap, may be different lengths, do not have to be
  adjacent. Deltas computed as P2 vs P1.
- **Length-mismatch handling** (INV-35): if
  `max(wd1,wd2) / min(wd1,wd2) >= 1.2` where `wdN` is the count of
  **working days** in each period (shared `countWorkingDays_`: weekends,
  company holidays and the department's exception days are left out), the server
  emits `meta.lengthMismatch=true`. The client renders a
  length-mismatch banner, per-tile "per day" captions on volume +
  time KPIs, and a `P1/day` + `P2/day` pair in the CSV export.
- **Agent classification** (left-border color on each card):
  votes across 4 valenced metrics (rung up = +1, missed up = -1,
  answered up = +1, % answered up = +1). Score >= 2 = improved
  (blue), <= -2 = regressed (orange), else mixed (grey).
- **Quiet agents** (no metric moved beyond a noise floor) collapse
  into a `<details>` below the main grid; image-export + print
  force them open so captures are complete.
- **Improvement score** (used for sorting + the per-card "vs Team"
  badge): `rungDeltaPct - missedDeltaPct + answeredDeltaPct + 5 *
  pctDeltaPts`. The 5x scaling for percentage points is a
  judgment call to align magnitude with relative volume changes.

### QCD Report

- **Per-dept authorization** (INV-32 model): managers see their own
  dept's QCD report; admins pick any from the dropdown. Same gate
  used by Individual / Performance / Compare Ranges.
- **Dept ↔ queue mapping** lives in `Config.gs::DEPT_QCD_QUEUES`.
  `QCD Historical Data` col D holds `A_Q_*`-style queue names; the
  dashboard's dept labels (`CSR` / `Sales` / `Power`) only resolve
  through this map. Unmapped depts render an empty modal with a
  hint; see [`known-issues.md`](known-issues.md) → "QCD Report
  engine" for onboarding details.
  **Careful with the word "raw" here:** col D's spellings are the
  **QCD-CANONICAL** names, which are NOT the same space as the **raw**
  phone-system names `inbound_calls.entry_queue` captures (CSR's main
  queue is `A_Q_CustomerSuccess` in col D but `A_Q_CSR` in Raw Data, and
  brand-prefixed queues like `UDC_A_Q_Main` exist in the raw space).
  Bridging the two is what the Dept Config "Inbound queue aliases"
  column is for — see [`known-issues.md`](known-issues.md) → "Two
  queue-name spaces".
  **There is a THIRD upstream name space, and it is not a queue name at
  all:** `inbound_calls.final_dept` carries the phone system's ORG-CHART
  label (`Customer Success`, `Inside Sales - Power Mobility`, `Patient
  Intake - Supplies`), which in this install matches no dashboard dept
  header either. It is bridged by the Dept Config **"Final dept labels"**
  column, and it feeds exactly ONE thing — attributing an answered-then-
  abandoned-ON-HOLD call to a dept. Don't confuse it with the queue
  aliases: a queue name goes in one column, an org-chart label in the
  other, and mixing them silently breaks the attribution arm that reads
  it. See [`known-issues.md`](known-issues.md) → "QCD Abandoned vs
  inbound_calls abandons".
- **Source filter**: only rows where `Call Source === 'Total Calls'`
  are summed. Other sources (`CSR`, `Ad-campaign`, `New Call
  Menu`, `Non-CSR (internal)`) are sub-counts that would
  double-count if added alongside the daily roll-up.
- **Aggregation across dept queues**:
  - `Total Calls`, `Total Answered`, `Abandoned`, `Violations`: sum
    across the dept's mapped queues in range.
  - `Longest Wait`: **MAX** across all days in range (worst
    observed). Avg per-day would dilute the operationally useful
    "this was the worst" signal.
  - `Avg Answer`: answered-volume-WEIGHTED mean
    (`sum(avgAnswer × answered) / sum(answered)`; RPT-8 — diverges from
    the legacy `buildTable4` day-mean, flagged for owner ratification;
    code is spec meanwhile).
- **Per-queue breakdown table**: one row per queue in
  `DEPT_QCD_QUEUES[dept]` (preserves config order), plus a bolded
  "Department total" tfoot row. Each row carries its own
  Total Calls / Answered / Abandoned / Abandoned % / Longest /
  Avg / Violations.
- **Trend chart**: 12-month monthly buckets rolled up across all
  dept queues. Trend-window resolution matches IR/PR (range
  itself when > 366 days OR a full calendar year, else
  first-of-month(end - 12 months) → end).
- **Overview tile chips**: when QCD data exists for a dept, an abandoned %
  chip (+ "N aban" when non-zero) renders for the CARD window (QD-2; Yesterday
  = the latest QCD day), warn-tinted when P >= the 4% abandon standard
  (the pipeline's violation threshold). The "X viol MTD" chip always renders,
  tiered 0 green / 1-3 amber (`--caution`) / 4+ red (QD-3), over the month of
  the latest QCD date (QO-1 -- it is a tile; Insights' "Violations (MTD)" tile is instead
  month-to-date THROUGH THE WINDOW END, D-8, the R12-24 rule the
  all-departments queue report already follows). Visible to
  everyone -- managers see all depts' chips on Overview, same as
  the rest of the cross-dept landing.
- **My Department "Yesterday's QCD"**: tile row under the agent
  table showing the dept's most-recent QCD day. Auto-refreshes
  with the rest of the page. Hidden when the dept has no QCD
  mapping or no recent rows.

### Low Answer Rate Alerts (admin-only)

- **Admin-only at the server boundary** (INV-32). All public
  callables in `Alerts.gs` call `assertAdmin_` first.
- **Sheet-driven config** (INV-34): thresholds + extra recipients
  live in the `Alert Config` sheet; per-fire results live in
  `Alert Log`. Both idempotently created by `setup()`.
- **Recipients per dept** = dept managers from Access Control ∪
  Extra Recipients (from Alert Config), with `ADMIN_EMAILS`
  always cc'd. Deduped; managers first.
- **Status enum** (used in UI + log Sent column): `sent` /
  `would-send` (dry-run / preview) / `above-threshold` (healthy)
  / `no-data` / `no-recipients` / `skipped` (inactive) / `error`
  / `test-sent` (a Notifications test send to the requesting admin,
  Step 5a -- never counted by drift or History).
- **Notifications (Step 5a, `Notifications.gs`)**: the modal shows each
  rule as the sentence it enforces, with History (the last 20 workdays:
  would the rule AS IT STANDS have fired, beside the Alert Log's real
  outcome -- one DQE window read via `alertRowsForRange_`) and Test send.
  **Stricter-only manager layer:** the threshold applied is
  `notifyStricterOf_(admin, manager)` -- for a "below X%" rule the HIGHER
  value; `NOTIFY_STRICTER_` names the direction per field, and a new
  manager-settable field must be added there (the save check and the
  run-time clamp both read it). Inert until `NOTIFY_MANAGER_EDIT` is on
  (Operator State #77).
- **Coaching gates (Step 5b)**: the three gates are company defaults;
  `coachingEffectiveGates_(dept)` layers the dept's admin overrides
  (`COACHING_DEPT_RULES`) and then the manager layer (stricter only, the
  `coach*` fields of `NOTIFY_STRICTER_`). Every flag carries the `gates` it
  was judged under. The manager email is HELD for admins:
  `coachingManagerRecipients_` is the one release seam. **CO-1:** a dept may
  set `flatRatePct` instead -- a flat answer-% floor replacing the ratio and
  points-behind gates (missed rings still apply); it is admin-only, outside
  the manager layer, and `coachingGatesText_` / `coachingGateSentence_` word it.
- **Alert reasons (Step 5c, `AlertReasons.gs`)**: ride `runAlertsCore_`
  (same date, claim, log) after the answer-rate rules; a reason row carries
  `reason` and is excluded from the dept counts, drift and History. Admins
  only while trialled. The callbacks reason reuses the callback ENGINE with
  a business-day window (`obCallbackListEpisodes_`'s optional `windowDays`);
  a day not loaded yet is `skipped`, never a miss.
- **Daily trigger** (`runDailyAlerts_`) skips Saturdays + Sundays
  (INV-33). Holiday handling shipped in E8 (commit 319eca7): the
  `Skip Dates` column on `Alert Config` (col F) takes comma-separated
  ISO dates and `YYYY-MM-DD..YYYY-MM-DD` ranges, honored on the
  daily-trigger path only (manual sends bypass it). See INV-33 / INV-34.
- **DASHBOARD_URL Script Property** is consulted by
  `sendAlertEmail_` to build the "Open Dashboard" link. Unset =
  emails still send, just without the link button.

## Cache key versioning

Each report file uses its own versioned cache key prefix. Bump the
version any time the response shape or aggregation rules change so
stale caches invalidate on deploy.

INV-30 (`docs/invariants.md`) is the canonical current-version list. This
table mirrors it; if the two ever diverge, INV-30 wins. Both are checked
against the code by `cache-version-sync.test.js`, whose `SPECS` list is the
complete set of prefixes.

| Source file | Cache prefix | Current version |
|---|---|---|
| `Data.gs` (main table) | `summary:vN:` | `v29` |
| `Data.gs` (latest-date snap for default From/To) | `latestDate:vN:` | `v1` |
| `Data.gs` (multi-source latest dates for freshness pill) | `latestDates:vN:` | `v2` |
| `IndividualReport.gs` | `individual:vN:` | `v16` |
| `Util.gs` (`computeActiveAgentsInRange_` -- the active-in-range subset the agent pickers share) | `individual_active:vN:` | `v3` |
| `PerformanceReport.gs` | `performance:vN:` | RETIRED (Performance Report deleted; Insights is the replacement) |
| `CompareRangesReport.gs` | `compareRanges:vN:` | RETIRED (Compare Ranges deleted; Insights custom-prior + vs-Prior chart replace it) |
| `MissedCallsReport.gs` | `missed:vN:` | `v18` |
| `CompanyOverview.gs` | `companyOverview:vN` | `v32` |
| `QCDReport.gs` | `qcd:vN:` | RETIRED (QCD modal deleted; `qcdAll:` remains) |
| `InboundReport.gs` | `inbound:vN:` | `v19` |
| `InsightsReport.gs` | `insights:vN:` | `v32` |
| `QCDReport.gs` (all-departments daily report) | `qcdAll:vN:` | `v6` |
| `InboundReport.gs` (weekday×hour abandon heatmap) | `inboundHeatmap:vN:` | `v5` |
| `DirectCallReport.gs` | `directCall:vN:` | `v10` |
| `OutboundReport.gs` | `outboundReport:vN:` | `v12` |
| `OutboundReport.gs` (CE-3 direct lines) | `outboundDirect:vN:` | `v6` |
| `CompanyOverview.gs` (YTD trend chart series) | `overviewChartYtd:vN:` | `v5` |
| `AgentHome.gs` (agent app, window KPIs) | `agentHome:vN:` | `v2` |
| `AgentHome.gs` (agent app, 12-month history) | `agentHist:vN:` | `v1` |
| `Data.gs` (derived dept queue-ext set, R45) | `deptExts:vN:` | `v1` |
| `NeonRead.gs` (derived agent/ext pairs) | `neonAgentExts:vN:` | `v1` |

Operational (non-report) keys, versioned the same way and tracked by the same
test: `orphanFix:init:v2` (OrphanFix.gs) and `deptConfig:init:v1`
(DeptConfig.gs) -- admin-modal init blobs busted on every write;
`presence:v1` (SystemHealth.gs) -- the live-presence map; `mailThrottle:v1`
(Config.gs) -- the per-user report-email throttle; `escSchema:v2`
(Escalations.gs) -- the escalations DDL memo.

`Alerts.gs` holds no cached compute — preview / send always re-reads
the source sheet for the chosen date.

If you change ATT or % Answered semantics anywhere, bump every
downstream prefix — they share helpers (`formatSecondsHms_`,
`parseHmsDisplay_`) and a behavior change can leak across.
