# call-data-reporting

Source of truth for the call-data reporting stack:

- **Department Dashboard** — a Google Apps Script web app that serves
  per-department managers a polished view of their team's DQE call metrics.
  Replaces the legacy `DQE Report` spreadsheet. Three-page UI: the
  **Overview** page (cross-department snapshot, the default landing),
  the **My Department** page (per-agent detail table with date-range
  controls + the inline Missed Calls report + the expandable **Insights**
  section at the bottom — the deeper lens that absorbed the retired
  Performance / Compare Ranges / QCD reports), and the **Escalations**
  worklist page, toggled via header buttons; the Individual report and
  Agent day modals (plus the admin-vetted Inbound / Direct) overlay any page.
  Outbound has no modal (retired, G3): it lives on My Department, where the
  agent table's direction switch offers Inbound · Outbound · Inbound + outbound
  (the default, one line per agent) · Direct (DV-1), with the Outbound summary
  and Callbacks sections under that table (UX-1) -- rows of the Insights brief
  (released to managers from the Health page, BRF-1).
- **Reference copies** of related Apps Script code from sibling projects
  (CDR Report, CDR Import) that the dashboard depends on. Pulled in
  gradually so changes across projects can be reviewed in one place.
- **Architecture docs** describing how data flows from the upstream CDR
  system through Raw Data, DQE Historical Data, and Neon Postgres, into
  the dashboard.

## Read first

If you're new to this codebase or chasing a bug, start with the docs:

- [`docs/architecture.md`](docs/architecture.md) — data flow across all
  the moving pieces. Look here first to figure out which layer a problem
  belongs to.
- [`docs/known-issues.md`](docs/known-issues.md) — institutional memory.
  Bugs we've fixed, quirks to respect, design rules to preserve. Read
  before changing anything in the source pipeline or the dashboard's
  data layer.
- [`docs/module-dependencies.md`](docs/module-dependencies.md) — the computed
  inter-module dependency map (what depends on what, and the cross-project
  seams). Apps Script's one-global-scope model hides this; regenerate with
  `node scripts/module-deps.mjs --write`.
- [`docs/conventions.md`](docs/conventions.md) — naming, time windows,
  aggregation rules, scope semantics. The "why are TTT and ATT computed
  this way?" reference.

`CLAUDE.md` holds the rules you must follow when changing code. Six of its
reference sections live in their own files (it got too big to read); **each is
still LIVE TRUTH, and CLAUDE.md carries a one-line index for each entry** —
[`docs/invariants.md`](docs/invariants.md) (`INV-01`…`INV-77`),
[`docs/operator-state.md`](docs/operator-state.md) (the numbered operator
checklist), [`docs/regression-scenarios.md`](docs/regression-scenarios.md)
(`S1`…`S82`),
[`docs/client-ui-conventions.md`](docs/client-ui-conventions.md) (client /
presentation layer), [`docs/neon-layer.md`](docs/neon-layer.md) (the Neon
mirror + read-back layer) and
[`docs/per-call-capture.md`](docs/per-call-capture.md) (the inbound /
outbound / direct per-call subsystem). So "see CLAUDE.md INV-54" below means: find the index line
there, read the full entry in `docs/invariants.md`.

## Repository layout

```
call-data-reporting/
├── README.md                       ← this file
├── docs/                           ← architecture / known issues / conventions + CLAUDE.md's split reference sections
├── apps-script/                    ← all Apps Script project sources
│   ├── department-dashboard/       ← the web app this repo deploys (top-level clasp pushes from here)
│   ├── cdr-report/                 ← the CDR Report project (data hub spreadsheet)
│   │   └── (cd in, then `clasp push -f` to deploy that project)
│   ├── cdr-import/                 ← the CDR Import project (CSV ingester)
│   │   └── (cd in, then `clasp push -f` to deploy that project)
│   └── dqe-report/                 ← the LEGACY DQE Report project -- FROZEN (INV-22), kept for reference until decommission
├── tests/                          ← zero-dep Node regression harness (`node --test`); see tests/README.md
├── tools/ui-harness/               ← the rendered-UI gate (`npm run ci:ui`, playwright); see its README.md
├── scripts/                        ← repo tooling (deploy.sh, bite.sh, check-duplicated-files.sh -- the INV-16 guard, module-deps, lint-gas)
├── .github/workflows/              ← CI: the `test`, `lint` and `ui-harness` jobs
├── .cycle/                         ← cycle-workflow state (STATE.md, numbered blocks, estimates) -- not deployed
├── .claude/                        ← Claude Code project settings + commands, incl. the SessionStart INV-16 hook
├── CLAUDE.md                       ← the rules for changing code (index into docs/)
├── package.json                    ← `npm test` → `node --test`; not a deployable package
├── .clasp.example.json             ← template; copy to .clasp.json on first checkout
├── .clasp.json                     ← per-developer, gitignored (scriptId varies per checkout)
├── .claspignore
└── .gitignore
```

Each SIBLING project under `apps-script/` (`cdr-report`, `cdr-import`,
`dqe-report`) has its own gitignored `.clasp.json`, so per-project deploys are
independent. The dashboard is the exception: its `.clasp.json` lives at the
REPO ROOT (with `rootDir` pointing at `apps-script/department-dashboard/`), so
`scripts/deploy.sh .` -- not `apps-script/department-dashboard` -- deploys it. The legacy DQE
Report project (`apps-script/dqe-report/`) is frozen while its spreadsheet
is retired: cleanup deploys only.

## Running tests

A zero-dependency regression harness loads the real `.gs`/`.js` files
into a Node `vm` with mocked Apps Script globals (no `npm install`,
Node ≥ 18):

```bash
node --test          # from the repo root — runs every tests/unit/*.test.js
npm test             # same thing
```

Non-zero exit on failure. Coverage spans the date/duration parsing,
cache-key hashing, the Dept Config override accessors, the
`computeSummary_` aggregator, the Individual report builder + the
Insights consolidation-freeze (the retired Performance / Compare Ranges
semantics pinned as literals), the pipeline's name canonicalization,
and the end-to-end `buildDQEHistoricalData` build. See
[`tests/README.md`](tests/README.md) for the design, how to add a test,
and the current coverage map. A
`cache-version-sync` test also fails the suite if the docs / inline
comments drift from the code's cache-key versions (INV-30).

## Deploying the Department Dashboard

The web app is deployed from the standalone "Department Dashboard" Apps
Script project (not container-bound to any spreadsheet). Source is pushed
via clasp from this repo.

**One-time setup (from Cloud Shell or any machine with Node):**

```bash
npm install -g @google/clasp
clasp login --no-localhost   # --no-localhost if you're in Cloud Shell

# Create your local .clasp.json from the template. It's gitignored so
# your scriptId stays per-checkout and doesn't conflict on pulls.
cp .clasp.example.json .clasp.json
# Edit .clasp.json -> set scriptId to your Apps Script project's ID
# (Project Settings -> IDs -> Script ID)
```

**Each push:**

```bash
git pull
clasp push -f
# Then in the Apps Script editor: Deploy -> Manage deployments
# -> pencil -> Version: New version -> Deploy
```

To skip the manual "New version" step (a recurring stale-deploy footgun —
`clasp push` alone does NOT update what the live `/exec` URL serves), use
the helper, which pushes *and* rolls the deployment forward in one shot:

```bash
# dashboard deployment id: one-time lookup via `clasp deployments` at repo root --
# use the VERSIONED web-app deployment's id, not the @HEAD one. Write it once to
# a gitignored .deployment-id file at repo root and never type it again:
#   echo 'AKfycb...' > .deployment-id
scripts/deploy.sh .                          # repo root = dashboard (id from .deployment-id)
scripts/deploy.sh apps-script/cdr-report     # no id -- not a web app; the push IS the deploy
scripts/deploy.sh apps-script/cdr-import     # no id -- ditto (triggers/menus run pushed code)
# (dashboard with NO id anywhere: just `clasp push -f` + manual version bump)
```

Re-running the helper on a commit it already fully deployed (clean tree) is a
fast no-op — it tracks the last-deployed SHA per project in a gitignored
`.last-deployed` file, because a redundant deploy mints a pointless version
and re-stamps the build, which makes every open tab show the "new version —
refresh" notice for identical code. `FORCE=1 scripts/deploy.sh .` overrides.

The helper also stamps the pushed build (S6): the dashboard's stamp renders
on the Health page, and the sibling projects' stamps ride the `autoImport` /
`buildDQE` success rows in Pipeline Health — a note reading "unstamped"
means the last push bypassed the helper and its CI gates.

Those gates are the same three jobs CI runs, and the helper runs all three
with `CI=1` before it pushes anything: `npm run ci` (the zero-dep suite + the
INV-16 duplication guard + the module-deps check), `npm run lint:gas` and
`npm run ci:ui` (the rendered-UI gate). `CI=1` is deliberate — it makes a
MISSING tool fail the gate rather than skip it, so a fresh clone needs
`npm ci` and a playwright install (`cd tools/ui-harness && npm i playwright@1.62.1`)
before it can deploy. `DEPLOY_SKIP_CI=1 scripts/deploy.sh …` skips all three,
for emergencies only.

Three things keep those gates quick without checking less (SPEED-1..4):
- the rendered-UI drivers run four at a time (`UI_HARNESS_JOBS`, default 4;
  `1` = one after another) -- about 4 minutes instead of 15;
- a `cdr-import` / `cdr-report` deploy skips `ci:ui`, which drives only
  dashboard code -- none of what those deploys ship (a test fails if the
  harness ever loads a sibling's code);
- a gate that passed at a CLEAN commit is recorded in the gitignored
  `.last-gated`, so deploying a second project from the same commit skips it.
  Any uncommitted or untracked file, a new commit, a different `CI_TZ` or tool
  version runs it again; `REGATE=1` forces a re-run.

The helper accepts the project dir in any spelling (`.`, `./`, an absolute
path) and normalizes it, so the right build stamp is always written (DEP-2).
It WARNS when the tree is dirty (uncommitted or untracked files -- `clasp push`
ships both, and the stamp says `+dirty`) or the branch is not `main`;
`STRICT_DEPLOY=1` turns either warning into a refusal (DEP-3).

**One-time, in the Apps Script project:**

- Project Settings -> Script Properties -> add `SPREADSHEET_ID`
  pointing at the CDR Report spreadsheet's ID (from its URL).
- Run the `setup` function once to create the dashboard-managed
  sheets: `Access Control`, `Alert Config`, `Alert Log`,
  `Pipeline Health`, `Digest Config`, `Agent Alias Overrides`,
  `Orphan Fix Log`, `Dept Config`, `Report Usage`,
  `Queue Report Subscribers`, `Company Holidays` (the H1 closure
  calendar every business-day rule reads) and `Dashboard Standards`
  (the H2 published answer target / band / team-avg excludes that the
  external team-tools reader consumes) and `Exception Days` (#81: days
  every report leaves out, edited from Admin ▾ → Holidays & exception days) and
  `Partial Days` (P7: part days that count as a share in per-day
  figures, edited from Admin ▾ → Partial days) and `Callback Number Log`
  (P11: who asked the callback worklist for a caller's phone number,
  never the number) —
  fifteen total, created only if
  missing; `setup()` also REPUBLISHES Dashboard Standards on every run.
  Requires admin auth — run from the Apps Script editor while
  logged in as an admin listed in `ADMIN_EMAILS` Script Property
  (or `ADMIN_EMAILS_FALLBACK`).
  Safe to re-run later (idempotent; existing data untouched) —
  re-run after pulling new code that introduces additional
  sheets so downstream writers (Pipeline Health appends, Digest
  reads, Orphan Fix log) don't silently no-op against missing
  sheets.
- Populate the `Access Control` sheet with one row per manager
  (Email | Department | Notes | Role | Agent Name -- Role/Agent Name are for
  the agent role, `AGENT_ROLE_ENABLED`). A manager is pinned to that one
  department. Two ways to widen that:
  - **Several rows with the SAME email**, one per department, grants a
    **multi-department manager** (Tier C) — the rows are unioned into
    `user.departments`, the first is the landing dept, and a header
    department selector appears once they hold more than one. Use this
    when one person runs two *independent* queues (e.g. `Field Ops` and
    `Field Ops Power`). It confers data access only, per department, with
    no relationship implied between them — so no Overview tile nesting
    and no combined view. Do **not** reach for a Dept Config
    `Overview Parent` cell for this: that declares a genuine parent/child
    sub-queue and changes tile layout and rollups as well as access.
  - Set **Department to `ALL`** (or `*`) instead to grant an
    **all-departments manager** — sees every department's data but no
    admin-only surfaces.
  Note that alerts and digests do **not** follow Access Control: they are
  driven by their own per-department `Alert Config` / `Digest Config`
  rows, so a manager who should be emailed about two departments needs a
  row per department there too.
- Add yourself to the admin list. Two options:
  - **Preferred:** Project Settings → Script Properties → add
    `ADMIN_EMAILS` set to a comma-separated list of admin emails.
    Read at request time via `Config.gs::getAdminEmails_()`; adding
    a new admin is a one-click edit, no redeploy.
  - **Fallback:** edit `ADMIN_EMAILS_FALLBACK` in
    `apps-script/department-dashboard/Config.gs` and redeploy.
    Used only when the Script Property is unset.
- Deploy as Web app: **Execute as: Me**, **Who has access: Anyone within
  [your domain]**.
- After any push that adds a new OAuth scope to `appsscript.json` (e.g.
  `script.scriptapp` for the alerts trigger, `script.send_mail` for
  email exports, `script.external_request` for the orphan-rename-to-Neon
  mirror), open the Apps Script editor and Run → any function
  once to trigger the re-auth consent prompt. Scope-gated calls
  otherwise throw permission errors at runtime even though the
  dashboard page loads fine.

**Optional (manager digest emails):**

- Populate the `Digest Config` sheet (created by `setup()`) with one
  row per subscriber:
  Email | Department | Cadence (`daily`, `weekly`, or `monthly`) |
  Active (TRUE/FALSE) | Notes | Format (`summary` default, or
  `insights` for the Insights-report digest: team rollup deltas + a
  per-agent delta table vs the cadence-appropriate prior window).
- In the deployed dashboard, open Alerts (admin-only) → **Report
  Subscribers** (the unified Digest + Daily Call Queue Report
  subscriber table) → **Install digest triggers**. Daily fires
  weekday mornings for the previous day; weekly fires Monday morning
  for the prior Mon&ndash;Fri window; monthly fires on the 1st for
  the prior calendar month. Nothing is sent on a weekend or a date in
  `Company Holidays`: a weekly or monthly digest due then goes out on
  the next working day, for the same period.
- When `DASHBOARD_URL` is set, every digest's button deep-links into
  the **Insights report on that department and window** (it runs
  by itself). The page always compares with the preceding period of the
  same number of workdays, so a monthly digest, which compares with the
  calendar month before, can show slightly different changes.

**Optional (orphan fix):**

- When the CDR feed produces an agent name that doesn't match any
  roster entry (typos, marriages, hyphenations, exotic spellings),
  the row appears in `DQE Historical Data` but doesn't show up
  under any dept. Surface these via the dashboard's
  **Outlier Fix** entry under the header nav's **Admin** dropdown
  (admin-only).
- For each orphan, pick a canonical name from the roster dropdown
  and click Apply. The action: (1) bulk-renames every row in
  `DQE Historical Data` where Agent Name == orphan, (2) adds the
  mapping to the `Agent Alias Overrides` sheet so the next CDR
  build keeps the mapping, (3) appends a row to `Orphan Fix Log`,
  and (4) best-effort mirrors the rename into Neon's `dqe_history`
  so it isn't lost once aged rows drop from the sheet.
- The modal requires the `Agent Alias Overrides` and `Orphan Fix
  Log` sheets to exist — created by `setup()`. Run `setup()` after
  pulling this code if those sheets are missing in your
  spreadsheet.
- **For the Neon mirror (step 4) to do anything**, set
  `NEON_HOST` / `NEON_DB` / `NEON_USER` / `NEON_PASS` Script
  Properties on the **Department Dashboard** project (same values
  as the import/report projects) and consent the
  `script.external_request` scope (Run → any function once after
  deploy). Without them, the rename still updates the sheet and
  just logs "NEON_HOST not set" for the Neon step. Conflicts (a
  row already under the canonical name on the same day) are skipped
  and reported, not destroyed.
- Admin-only at the server boundary. See CLAUDE.md INV-01 for the
  full security model around the carve-out.

**Optional (Dept Config):**

- The **Dept Config** entry under the header nav's **Admin**
  dropdown (admin-only) edits the
  per-dept maps that used to require a code change + redeploy:
  QCD queues, Overview sub-queue nesting (parent), team-average
  exclusions, and queue-extension overrides. Saved rows live in the
  `Dept Config` sheet (created by `setup()`) and take effect on the
  next request, no redeploy. A save busts the Overview and the admin
  init blobs at once; the per-(dept, range) report caches (6 h) pick it
  up when the freshness tag moves with the next ingest or the TTL expires.
- Blank fields fall back to the built-in `Config.gs` defaults
  (`DEPT_QCD_QUEUES`, `OVERVIEW_PARENT_OF`, `TEAM_AVG_EXCLUDES`,
  `DEPT_QUEUE_EXT_OVERRIDES`); a non-empty field overrides that
  dept's default. See CLAUDE.md INV-54 for the full override
  semantics + accessor contract.
- The modal auto-discovers queue names from `QCD Historical Data`
  col D (last 180 days) and surfaces **unmapped** queues first so
  you can see what still needs a dept. Saves are validated: queue
  names must exist in the data, Overview parents must be real depts
  with no nesting cycle, team-avg excludes must be on the dept
  roster, and queue-ext overrides must be digits.
- Requires `setup()` to have created the `Dept Config` sheet; until
  then the accessors fall through to the constants (so behavior is
  unchanged) and the modal's Save throws "Dept Config sheet missing
  — run setup()".

**Optional (Escalations):**

- The **Escalations** tab in the header nav lets dept managers view and
  **resolve** escalation calls for their own department; an **admin**
  logs new escalations (via `+ New escalation`) and can view any
  department or "All departments". Fields: Date & Time, Caller/Relation,
  Patient Name, Trx #, Area (optional), and Reason. To mark one resolved
  a manager must enter a resolution note (what action was taken —
  enforced); Comments are optional.
- **Neon-backed**, not a sheet — the `escalations` table is created
  automatically on first write. Requires the dashboard project's
  `NEON_*` Script Properties + the `script.external_request` scope (the
  same ones the F1 read-back / Inbound report use). With Neon unset the
  tab renders an "unavailable" state and writes are refused; there is no
  sheet fallback. During a Neon OUTAGE the tab shows a read-only offline
  copy of the open escalations and their Activity threads, as of the last
  successful load (operator note #24(c)).
- **Admin tools:** an escalation can be assigned to SEVERAL departments --
  each gets a linked copy it works itself, and all of them share one
  Activity thread. An admin can move an escalation to another department,
  link another department, remove one (kept in the thread, read-only for
  that department) or restore it, and delete one copy or every linked copy.
  See regression scenarios S50-S53.
- **Security:** this is the first per-dept (non-admin) write path —
  managers can only touch their own department's escalations (the
  department is read from the stored row, never trusted from the
  request); `createEscalation` is admin-only. See CLAUDE.md INV-55.
- **Phase 2:** the review queue (Approve / Reject of `pending_review`
  rows) is built; the external *team-tools* writer that would INSERT
  those rows is designed but NOT built yet (H3) — Neon is the shared
  substrate, so no new cross-app plumbing is needed when it is.

**Optional (QCD Report):**

- (The standalone QCD Report modal is RETIRED — QCD→Insights consolidation.)
  Queue data now lives in the **Insights** report's Queue health section
  (per-dept gated) and the company-wide **Daily Call Queue Report** on the
  Overview page; both read `QCD Historical Data`, written daily by the
  import pipeline. The dept ↔ queue mapping below still applies to all of it.
- **The dept ↔ queue mapping is admin-editable without a redeploy.**
  Each dashboard dept maps to one or more raw queue names
  (e.g. `A_Q_CustomerSuccess`, `A_Q_Sales`) — the values in
  `QCD Historical Data` col D. Canonical spellings vary per
  install (this one's CSR queue is `A_Q_CustomerSuccess`).
  **Preferred:** open the **Dept Config** tab (admin-only), which
  auto-discovers the queue names from col D and flags unmapped ones;
  pick the dept and add its queues — takes effect on the next
  request, no redeploy (see "Optional (Dept Config)" below and
  CLAUDE.md INV-54). The `Config.gs::DEPT_QCD_QUEUES` constant
  remains the seed default beneath the sheet.
- A dept with no mapped queues (neither a `Dept Config` row nor a
  `DEPT_QCD_QUEUES` entry) renders an empty modal with a "No queues
  mapped" hint and no Overview QCD chips. New depts producing QCD
  rows won't show up until mapped one of those two ways.
- **Sub-queue rollup** is automatic via `OVERVIEW_PARENT_OF`
  (CompanyOverview.gs): viewing a parent dept's QCD report
  auto-includes its children's queues. Current parents are
  Sales (rolls up PAP), Power (rolls up PAK), and CSR (rolls
  up Spanish). Each child dept still has its own
  `DEPT_QCD_QUEUES` entry so the child's own modal works.
- After QCD data flows, the Overview page's per-dept tiles gain
  an "Aban N (P%)" chip (warn-tinted at/over the 4% standard) and a
  "X viol MTD" badge when month-to-date violations are > 0. The
  My Department page shows a "Yesterday's QCD" tile row below
  the agent table.

**Optional (Inbound report + insurer labeling):**

- The daily import captures ONE record per distinct inbound call
  (disposition, abandon stage, abandoned-on-hold, wait/hold seconds,
  dial-in line, queue journey) into Neon's `inbound_calls` table
  (`cdr-import/inboundCalls.js`; phone numbers HMAC-hashed, Anonymous
  callers carry a null hash). Requires `HMAC_SECRET` + `NEON_*` Script
  Properties in the **CDR Import** project; skipped cleanly when
  unset.
- The **Inbound** tab (`#/report/inbound`) reads that table directly
  from the dashboard project (needs the dashboard's `NEON_*` props +
  `script.external_request` scope, same as the F1 read-back). It is
  per-dept gated like the other reports: managers see their own
  department's slice (calls attributed by entry queue through the same
  dept → queue map QCD uses; an answered call abandoned on hold
  belongs to the answering department), while admins can also pick
  "All departments" — the only view that includes the unattributable
  "Abandoned in IVR" bucket. Clicking an insurer row expands its
  daily volume / abandon-rate trend. It renders an "unavailable"
  state when Neon is unreachable — there is no sheet fallback for
  this report.
- **Insurer labels:** maintain the insurance block in `DO NOT EDIT!`
  cols X–AG (header row = insurer name, rows below = that insurer's
  published numbers incl. country code), then run
  `syncInsuranceNumbersToNeon` from the **CDR Report** editor. Re-run
  it after every edit to the block — the By-insurer tables list LABELED
  insurers only (the "(unlabeled)" catch-all row was removed in round 4
  as misleading: it was every non-insurer caller), so an unsynced
  number's calls simply don't appear there until synced. Only the HMAC
  hash + label reach Neon.
- **Dial-in line labels:** the "By advertised line (dial-in)" table
  labels each line by precedence: the `DIAL_IN_LABELS` dashboard
  Script Property when it names the number (comma-separated
  `number = Label` pairs, e.g. `18668646332 = Main CSR Line`;
  digit-normalized, no redeploy to edit) → the line's dominant
  first-rung agent (from the `first_agent` column the capture stamps
  per call — populates going forward and on re-import/backfill) → the
  raw number. Maintain the property for the handful of main lines;
  agents' direct DIDs label themselves from the data.
- **History:** run `backfillInboundCalls` from the **CDR Import**
  editor (repeat until the log says "complete") to fill
  `inbound_calls` from the per-day `Call_Legs_*` sheets that still
  exist. Optionally run `exportInboundCalls` from the **CDR Report**
  editor (schedulable) to keep the "Inbound Calls" tab as a durable,
  pivot-friendly copy of the Neon table.

**Optional (alerts):**

- Populate the `Alert Config` sheet with one row per dept that should
  receive low-answer-rate alerts:
  Department | Threshold % | Extra Recipients (comma-separated) |
  Active (TRUE/FALSE) | Notes | Skip Dates.
- **Skip Dates (col F, optional)** accepts comma-separated
  `YYYY-MM-DD` dates and inclusive ranges via `..` (e.g.
  `2026-12-25, 2026-12-31..2026-01-01`). Honored by the daily
  trigger only -- manual sends from the dashboard's Alerts modal
  always fire, so an admin can still force-send after a holiday
  review. Malformed tokens are silently dropped (parser is
  intentionally tolerant). Pre-E8 sheets keep their 5-col header
  row; data still flows because the reader indexes col F by
  position. To add the header label `Skip Dates` to F1 on an
  existing sheet, paste it in manually -- `setup()` won't add
  columns to existing sheets (per CLAUDE.md INV-22).
- Project Settings -> Script Properties -> add `DASHBOARD_URL`
  pointing at the deployed web app's URL. **Strongly recommended
  since Phase C** — two consumers depend on it: (a) the "Open
  Dashboard" link in alert emails (without it, emails still send
  but omit the link), and (b) the `↗ Open in new tab` buttons on
  every report modal (without it, the buttons silently hide and
  the side-by-side-comparison flow doesn't work). The deep-link
  hash routes (see below) only work when this is set.
- Install the daily trigger: open the dashboard as an admin, click
  Alerts → Install daily trigger (8 AM). The trigger calls
  `runDailyAlerts_` for the previous day, skipping Saturdays and
  Sundays automatically.
- Once the trigger has been running for ~10 weekdays, each rule card in
  the Notifications (Alerts) modal gains a **Last 30 assessed days** chip
  summarizing recent trigger outcomes (E10). Warn-tinted chip =
  threshold firing chronically (alert fatigue likely); muted =
  threshold sits well below actual performance and may be too
  loose; sage = healthy mix. Hover for the specific fired-count +
  mean answer rate. Tunable in `Alerts.gs` (`DRIFT_*` constants).

**Optional (Neon read-back + keep-warm):**

- The dashboard reads DQE from the `DQE Historical Data` sheet by
  default. To read from Neon's `dqe_history` instead, set the
  `DQE_READ_SOURCE` Script Property to `neon` (anything else / unset =
  `sheet`). Cut-over readers (`getLatestDataDate`, `getCompanyOverview`,
  `computeSummary_`, and the Individual / Insights builders)
  fall back to the sheet on any Neon null/error, so the flip is reversible
  with no redeploy. Needs the `NEON_*` props + `script.external_request`
  scope (same as the orphan-rename mirror).
- The Alerts modal (admin) shows a **Neon mirror health** line comparing the
  DQE sheet's latest date against `dqe_history`'s `MAX(call_date)`, so a stale
  mirror (e.g. a transient Neon outage that left a date un-mirrored) is
  visible at a glance. Such a gap self-heals on the next import of that date
  — the dup-guard re-mirrors the existing sheet rows. (Hidden when `NEON_*`
  isn't configured.)
- **Before flipping**, run the parity gate from the Apps Script editor
  (Department Dashboard project): set the `DQE_PARITY_FROM` /
  `DQE_PARITY_TO` Script Properties to a range fully inside the mirrored
  history (in-source defaults apply if unset), then Run
  **`runDqeParityCheck`** (the editor's Run picker hides `_`-suffixed
  functions, so use this non-underscore wrapper; admin-gated). A
  "PARITY CLEAN" log with missing-in-neon = 0 AND missing-in-sheet = 0 =
  safe to cut over (missing-in-sheet rows are Neon phantoms — force
  re-import those dates first). Create the two indexes first so the Neon reads stay
  fast:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_dqe_history_call_date ON dqe_history (call_date);
  CREATE INDEX IF NOT EXISTS idx_dqe_history_date_agent ON dqe_history (call_date, agent_name);
  ```
  Each cut-over reader logs `[dqe-read] <label> source=<neon|sheet>
  rows=<n> ms=<elapsed>` so you can compare read cost in the Executions
  panel.
- **The full flip runbook (Batch 9, one place to follow — every code
  prerequisite is shipped, incl. R-1's QCD-surface coverage):**
  1. Deploy the latest Department Dashboard + cdr-import + cdr-report.
  2. Create the two `dqe_history` indexes above (one-time SQL).
  3. Run `backfillDQEHistoryUpsert()` (cdr-report editor) so re-calculated
     sheet rows overwrite any stale `dqe_history` rows.
  4. Run **`runDqeParityCheck`** until PARITY CLEAN with missing-in-neon = 0
     AND missing-in-sheet = 0 (phantoms → force re-import those dates).
  5. Set `DQE_READ_SOURCE=neon` (dashboard Script Properties). Watch the
     Alerts modal's **Neon read-back health** line + the `[dqe-read]`
     timings for a day or two; optionally enable keep-warm (below).
  6. For QCD: run **`runQcdParityCheck`** (range via `QCD_PARITY_FROM/_TO`)
     until clean, confirm the Health page's **QCD→Neon mirror** row is
     current, then set `QCD_READ_SOURCE=neon`. All QCD surfaces honor the
     flag (Insights Queue health, the all-dept report, Overview chips,
     My-Dept panel, freshness pill — Operator State #30).
  7. For config sheets: `backfillDeptConfigToNeon` / `backfillAlertConfigToNeon`
     / `backfillDigestConfigToNeon`, then the three `compare*ConfigSources`
     gates clean (never flip on a result carrying `error`), then
     `CONFIG_SOURCE=neon` (one flag covers all three; Operator State #25).
  8. Everything is reversible with no redeploy: clear the property to fall
     back to the sheet. Do NOT trim the sheets' history until the flags
     have soaked (the sheet is the error fallback).
- **Keep-warm (optional):** Neon's free tier suspends the compute after
  ~5 min idle, so the first DQE read of a lull pays a cold-start penalty.
  In the dashboard, open Alerts (admin) → **Neon keep-warm** → **Enable**
  to install a trigger that pings Neon every 5 min during a weekday
  business-hours window (default 7 AM–1 PM Central, ~132 compute-hrs/mo —
  under the ~190h free allowance). Tune via the `NEON_KEEPWARM_START_HOUR`
  / `NEON_KEEPWARM_END_HOUR` Script Properties; the modal surfaces the
  estimated monthly hours + last-ping outcome. Needs the
  `script.scriptapp` + `script.external_request` scopes. Reversible —
  Disable removes the trigger and clears the flag. Only matters once
  `DQE_READ_SOURCE=neon`.

**Optional (deferred Neon mirror):**

- By default the daily import mirrors CDR / QCD / DQE / Inbound to Neon
  **inline** inside `processIntegratedHistory` — the Neon write is the
  dominant cost of the run. To move it off the synchronous import path
  (so a slow or cold Neon can't push the import toward the Apps Script
  execution ceiling), set the **CDR Import** project's
  `NEON_MIRROR_MODE` Script Property to `deferred` (unset / `inline` =
  the original behavior, unchanged).
- First install the trigger: in the CDR Import project, **CDR Tools →
  🔁 Neon Mirror → Install trigger** (installs `runNeonMirror_`, every 15
  min; needs the `script.scriptapp` scope — grant on first run). In
  `deferred` mode the import writes only the sheets and enqueues each
  date to a `Neon Mirror Queue` tab in the CDR Report spreadsheet; the
  trigger drains the queue minutes later by re-deriving each payload
  from the Historical Data sheets and upserting via the same writers
  (idempotent, so retries are safe; Neon-unreachable dates retry
  indefinitely, but a date that HARD-errors is retried at most
  `NEON_MIRROR_MAX_ATTEMPTS` (default 8) times then parked with a
  `neonMirror:gave-up` row + one final email — a date whose
  `Call_Legs_*` sheet was pruned before it drained fails the same way,
  since its `inbound_calls` rows cannot be re-derived until that date's
  source is re-imported -- Operator State #56). The daily toast shows
  `Neon ⏳ queued`; per-type outcomes land as `neonMirror:*` Pipeline
  Health rows.
- Validate on one import before relying on it: confirm the queue drains,
  `neonMirror:*` rows show `success`, and the dashboard data is current.
  Reversible with no redeploy — set `NEON_MIRROR_MODE=inline` (or clear
  it). Once trusted, uninstall the CDR Report `runDailyDQEBuild_`
  safety-net trigger so DQE isn't mirrored both inline and via the
  queue (harmless but redundant). Needs the same `NEON_*` props the
  inline mirror uses. See CLAUDE.md Operator State #22 + the
  "Deferred Neon mirror" gotcha for the full contract.

## Deep links

Phase C (commit ce4220a) added URL hash routing so a page, a report or an
admin tool can be linked to directly. Append one of these fragments to
the deployed web-app URL to land on that view (the list mirrors `ROUTES` in
`script-4-nav.html`; the retired reports keep their old fragments under
"Legacy" below so an old bookmark still lands somewhere useful):

- `#/overview` — Overview page (default landing)
- `#/dept` — My Department page
- `#/escalations` — Escalations (managers + admins; view/resolve a dept's
  escalation calls, admins log new ones; Neon-backed)
- `#/report/missed` — Missed Calls report (lives inline on the My
  Department page; the deep link opens that page and scrolls to it)
- `#/report/individual` — Individual Report (queue figures and trends for one
  or more agents, and their direct calls over the same period)
- `#/report/insights` — Insights (period comparison: team rollup + per-agent
  delta cards; lives as an expandable section on the My Department page —
  the deep link opens that page, expands it, and scrolls to it)
- `#/report/inbound` — Inbound Report (admin-only menu item; Neon-backed)
- `#/report/direct` — Direct Call Report (an admin-only menu item; since
  2026-12-14 managers read the same figures for their own department on My
  Department, Operator State #98; Neon-backed, falling back to the Direct Call
  History sheet (DC-1); a window ends at the last imported day and names any
  missing workday, D1)
- `#/report/agent-day` — Agent Day (one agent's calls on one day; admins and
  the manager of that agent's roster department)
- `#/admin/alerts` — Notifications (the low-answer-rate alert rules, digests
  and standards; admin-only)
- `#/admin/orphan-fix` — Outlier Fix (admin-only)
- `#/admin/dept-config` — Dept Config (admin-only)
- `#/admin/access-control` — manager Access editor (admin-only)
- `#/admin/health` — System Health status page (admin-only)
- `#/admin/coaching` — the Coaching worklist (admin-only until released; the
  weekly coaching email links here)
- `#/admin/exception-days` — Exception days (admin-only; Operator State #81)
- `#/admin/transfer-retries` — Transfer retries (admin-only; Operator State #89)
- `#/admin/caller-lookup` — Caller Lookup (admin-only): trace every
  inbound call from one phone number — outcome, wait/hold, and the
  leg-by-leg journey for calls captured since the journey extension.
  Requires `HMAC_SECRET` on the dashboard project (same value as CDR
  Import / CDR Report) plus the `NEON_*` properties.

**Legacy fragments** — these reports were retired; each still resolves:

- `#/report/performance` — Performance Report → lands on Insights
- `#/report/compare` — Compare Ranges → lands on Insights
- `#/report/qcd` — the QCD modal → lands on Insights Queue health
- `#/report/outbound` — the Outbound report modal (G3) → lands on My
  Department with the Callbacks section open (the agent table on its default
  Inbound + outbound view); open to managers for their own department since
  2026-12-02 (Operator State #63)

Each report view (the Insights page and each report modal) also
carries a small `↗` button — clicking it opens the same view in a
new browser tab so
you can OS-tile two windows side-by-side for comparison. Requires
the `DASHBOARD_URL` Script Property to be set (see Alerts setup
above); the button silently hides when unset.

For the Individual Report, the `↗` button also serializes the
modal's **current form state** — dates, compare mode, custom prior
window, and agent selection — into the link as `#/route?from=...&
agents=a|b` (an Insights link carries its department and dates only: it always
covers the whole department against the preceding period), so the new tab (or a pasted link) restores the exact
form primed for a one-click Generate. Generation is intentionally
not auto-triggered (the agent roster loads asynchronously). The
simpler forms (QCD / Missed / Inbound) still deep-link to the modal
with their localStorage-restored state.

## Plain-English layer (anti-intimidation)

Four client-only affordances lower the barrier for managers who find
the reports intimidating; none add server endpoints or cache bumps:

- **Guided tour** — a short spotlight walkthrough of the main areas
  (Overview, freshness pill, My Department, Escalations, Reports,
  Help) runs automatically the first time a user visits and is always
  replayable from **Settings → Take the tour** or the Help modal's
  **▶ Take the tour** button. Skips any step whose target isn't
  visible (e.g. admin-only tabs).
- **Question launcher** — the Help modal opens with four plain-English
  question chips ("How is my team doing lately?", "When did we miss
  calls?", "Is one of my agents struggling or improving?", "Are
  callers giving up before we answer?"). Three route into Insights
  (rollup tiles / per-agent cards / Queue health) and one into the My
  Department missed section; clicking one closes Help, then
  auto-generates, scrolls to, and briefly spotlights the section that
  answers the question. (They previously rendered pinned atop every
  page; moved into Help for screen space.)
- **Metric glossary** — one central dictionary in `script.html`
  (`METRIC_GLOSSARY_`) applies hover/tap definitions to table headers
  and KPI labels everywhere (dotted underline = definition available).
  Add new metric terms to the dictionary, not as inline `title=`
  attributes, so definitions stay consistent across reports.
- **Benchmark tints** — the two real company-wide standards tint KPI
  values and abandon-% cells consistently across reports
  (`script.html::benchValueCls_`): the answer-rate target (R23: seed 80%
  with a 10-pt amber band, CSR 92/2 -- green at/above, amber within the
  band, red past it; per-dept overrides,
  admin-tunable via the Op State #37 Script Properties — Alerts modal
  → "Display standards" — with per-surface overrides for the Direct
  / Inbound reports) and the FIXED 4% abandoned-% violation threshold
  from the QCD rule. Dept-specific alert thresholds intentionally stay
  with the Alerts engine.

Every report's results also open with an "At a glance" block of 2–3
plain sentences (`reportHeadline_` + per-report composers).

## DQE Historical Data freshness

The dashboard reads from `DQE Historical Data`; three paths
keep it fresh, in order of preference:

1. **Integrated daily path (primary)** — cdr-import's
   `processIntegratedHistory` now builds DQE inline as the 5th
   historical sheet write, alongside CDR / Q Path / QCD / CSR.
   Every successful daily import (whether triggered by onChange
   or `runManualExport`) refreshes DQE in one run. Telemetry
   row: `processIntegratedHistory:DQE` in Pipeline Health. If a
   date is already in the sheet but its Neon mirror previously
   failed (transient outage), a later non-force re-import
   re-mirrors the existing rows so `dqe_history` self-heals.
2. **Bulk historical backfill path** — `bulkHistoricalUpdate`
   in cdr-import builds DQE per-date for the requested range,
   writing Raw Data per date (the bulk path runs force-mode, so every
   date in the range rebuilds). Telemetry row: `bulkBackfill:DQE`. The bulk path
   **defers the per-date DQE→Neon mirror** (`skipNeon`) so the
   sheet rebuild isn't slowed by Neon's JDBC latency — since BM-1
   the bulk run then copies its own dates to Neon in the background
   (DQE, Direct, inbound / outbound calls; a per-date summary email
   follows; `BULK_HOLD_NEON=true` holds it for a before/after check —
   Operator State #56). **`backfillDQEHistoryUpsert()`** (CDR Report
   project; resumable via `DQE_UPSERT_RESUME`) stays for repairs. Tip: rebuild in ~10-date ranges so the final
   batch-archive step stays well under the execution ceiling (measure it
   once with the probe and set `BULK_TIME_LIMIT_MS` -- Operator State #70).
3. **Standalone safety-net trigger (transitional)** — the
   cdr-report project's `runDailyDQEBuild_` time trigger
   (originally the only DQE refresh mechanism) is preserved
   while the integrated path stabilizes. Telemetry row:
   `buildDQE`. Install via CDR Report spreadsheet's **CDR
   Tools** menu → **⏰ Daily DQE Build Trigger** →
   **Install (runs at 7 AM)**, or run `installDQEBuildTrigger`
   from the editor. The Run dropdown will prompt for the
   `script.scriptapp` and `script.send_mail` permissions if
   they haven't been granted yet. Skips Saturdays/Sundays;
   emails `NEON_WRITE_CONFIG.alertEmail` on failure. Uninstall
   via the same menu (or `uninstallDQEBuildTrigger`) once a
   week's worth of `processIntegratedHistory:DQE` rows appear
   consistently in Pipeline Health.

INV-16 keeps the two `buildDQEHistoricalData.js` copies
(cdr-import + cdr-report) byte-identical -- any edit to one is
a two-file edit.

**What is a date missing?** cdr-import publishes a `History Status` tab in
the CDR Report workbook -- one row per recent date with what it holds, what it
is still owed and what to run next -- and the dashboard's Health page reads it
(the "History: dates owed something" row). Start there before re-importing
anything; Operator State #105 describes every column, #56 the re-import
itself. **CDR Tools -> Finish what is owed…** then does what it can of that
list by itself -- an open bulk run, its archive, the Neon copy, the mirror
queue, the dates it can make whole -- and emails what is left for you (#106).
Which one-time repairs were run, and how each ended, is in the `Run Ledger`
tab of the same workbook, also read by the Health page (#107).

**Extending history backwards (older pre-pipeline data).** The trend
charts only reach as far back as `DQE Historical Data` does. To extend
them with older rows you already have in another spreadsheet (same
columns), **copy-paste those rows directly into `DQE Historical Data`** —
do NOT run a build for those dates (`buildDQEHistoricalData` recomputes
from `Raw Data`, which no longer exists that far back). Before relying on
the older numbers, run **`runHistoricalBackfillCheck`** from the
Department Dashboard editor (edit `OLD_SS_ID` / `OLD_SHEET` inside it) —
it diffs the old sheet against the current one over the overlapping
`(date, agent)` rows and logs what % match exactly, so you can quantify
any calculation drift first. Pasting is sufficient on the default
sheet read source; only if `DQE_READ_SOURCE=neon` do you also run
`backfillDQEHistoryUpsert()` once to mirror the pasted rows into Neon.

**Watch for cell coercion when pasting.** The comma-joined columns —
the half-hour slot missed-times (K–AC), the abandoned missed-leg times
(AF), and the abandoned IDs (AD/AE) — get mangled into Numbers if the
destination cells aren't plain text (a multi-value cell like
`1762242202191,1762242165529` collapses to one rounded number and loses
the second value). Paste as **values**, keep those columns formatted as
plain text, then run `previewDqeSlotTimestampRepair()` (recovers the
time-of-day columns K–AC **and** AF) and `previewDqeAbandonedIdRepair()`
(recovers the ID columns AD/AE) from the CDR Report editor to spot any
coercion; apply the matching `repair…()` and re-run
`backfillDQEHistoryUpsert()` if you're on the Neon read source. See
CLAUDE.md's number-coercion gotcha for the full mechanism.

**Two more classes a paste introduces.** (1) Pasted date cells land as
TEXT ("M/D/YYYY"), and a col B that mixes text and real Dates cannot be
sorted chronologically (Sheets orders numbers-then-text) — run
`previewHistoricalDateColumns()` (the census) and, when it reports
MIXED-TYPE on DQE, `repairDqeDateNormalize()` from the CDR Report editor
(it converts the text cells to sheet-midnight Dates, snapshots first, then
sorts). (2) Pasted rows sit at the bottom regardless of date; the nightly
historical sort check (Operator State #61) re-orders a single-typed sheet
on its next run, or run it now from CDR Tools → ⏰ Nightly Historical Sort
Check. Every dashboard reader is span-bounded and tolerates disorder in the
meantime.

## Working on sibling Apps Script projects

`apps-script/cdr-report/` and `apps-script/cdr-import/` are full clasp
projects pulled from their live Apps Script counterparts (Phase R3
complete). Each has its own gitignored `.clasp.json`. To deploy a fix
to one of them:

```bash
cd apps-script/cdr-report          # or cdr-import
clasp pull                          # if you suspect the live project drifted
# ... edit files ...
clasp push -f
```

The `cd` matters: clasp looks at the nearest `.clasp.json` walking up
from the current directory. Running `clasp push` from the repo root
pushes the dashboard project, not the sibling.

**First-time setup for a sibling project** (e.g., after a fresh clone of
this repo): each subfolder needs a `.clasp.json` with the project's
scriptId. The file is gitignored on purpose. Either ask the maintainer
for the scriptId, or look it up in the live project's Apps Script
**Project Settings → IDs → Script ID** and write your own:

```bash
cd apps-script/cdr-report
cat > .clasp.json <<'EOF'
{ "scriptId": "<paste-scriptId-here>" }
EOF
clasp pull
```
