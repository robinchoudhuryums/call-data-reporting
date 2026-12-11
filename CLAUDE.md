# CLAUDE.md

Project-level guidance for Claude (and any new engineer) working in this repo.
Pair with the longer docs in [`docs/`](docs/) for full context.

## What this project is

A multi-spreadsheet Google Apps Script stack that ingests call detail records
(CDR) from a telephony provider, aggregates them into per-agent per-day
metrics ("DQE"), and serves them to ~14 department managers via a web app.
The **Department Dashboard** web app has replaced the legacy DQE Report
spreadsheet (migration complete: 4 reports + low-answer-rate alerts ported);
legacy `apps-script/dqe-report/` is kept frozen for reference until the
spreadsheet is decommissioned.

- **Owner / admin**: Robin Choudhury (`robin.choudhury@universalmedsupply.com`)
- **Domain**: Universal Med Supply (Google Workspace)
- **Lifecycle**: active development; small internal user base (<20)

## Read first

### This file's split-out sections — LIVE TRUTH, not archive

CLAUDE.md reached ~372 KB and is injected into **every** session's context, so
six reference sections were moved into `docs/` (finding F8 and its
follow-ons -- the list below). Each still has a
one-line index here; **the file is authoritative, the index is a finding aid.**
Open the entry before you rely on it — a summary cannot carry the exceptions.
`tests/unit/claude-md-split.test.js` fails the build if an index and its file
drift apart, and caps this file's size.

- [`docs/invariants.md`](docs/invariants.md) — the **Invariant Library** in full
  (`INV-01`…`INV-75`). Indexed under Cycle Workflow Config → Invariant Library.
  This is what the INVARIANT CHECK step reads.
- [`docs/operator-state.md`](docs/operator-state.md) — the **Operator State
  Checklist** in full (Script Properties, triggers, sheets, migrations).
  Cited across the repo BY NUMBER, e.g. "Operator State #38", so
  the numbering is stable — retire an item in place rather than renumbering.
- [`docs/regression-scenarios.md`](docs/regression-scenarios.md) — the
  **Regression Scenarios** (numbered `S#`) with steps + expected results. Walk
  every one whose Subsystem overlaps a file you changed.
- [`docs/client-ui-conventions.md`](docs/client-ui-conventions.md) — how the
  Insights + Overview pages, the density/prefs layer, the `ds-*` components and
  the design tokens are built. **Read before touching `script.html` /
  `styles.html` / `dashboard.html`**, then re-run `npm run ci:ui`. The client
  traps that bite unrelated work stayed in Common Gotchas below.
- [`docs/neon-layer.md`](docs/neon-layer.md) — the **Neon mirror + read-back
  layer**: the connection contract, the six write-discipline rules, the
  flag-gated DQE read-back + its parity gate, outage mode's three degradation
  tiers, keep-warm and the deferred mirror. **Read before touching any Neon
  writer or reader, or adding a DQE reader.** Indexed in Common Gotchas.
- [`docs/per-call-capture.md`](docs/per-call-capture.md) — the **per-call
  capture subsystem**: the `inbound_calls` / `outbound_calls` /
  `direct_call_history` writers, the reports over them, the journey drill,
  Caller Lookup, the abandon heatmap, the CSR transfer detail. **Read before
  touching any of those writers or readers.** Indexed in Common Gotchas.

### For deeper context, in priority order

- [`docs/architecture.md`](docs/architecture.md) — data flow across CDR
  Import, CDR Report, Department Dashboard, Neon Postgres. Read this first
  when chasing a bug to figure out which layer is involved.
- [`docs/module-dependencies.md`](docs/module-dependencies.md) — the
  **inter-module dependency map**: which dashboard `.gs` files are reachable
  from which, and the cross-project seams. Apps Script's single global scope
  hides this (no imports to read), so it is COMPUTED — regenerate with
  `node scripts/module-deps.mjs --write` after adding or renaming a `.gs`
  (CI's `test` job runs `--check`, T-3).
  Read it before touching `Config.gs` / `Util.gs` / `Auth.gs` / `NeonRead.gs` /
  `Data.gs`, which most of the project depends on (the generated table has
  today's shares).
- [`docs/known-issues.md`](docs/known-issues.md) — institutional memory.
  Fixed bugs, design rules, drift risks. Read before changing the source
  pipeline or the dashboard's data layer.
- [`docs/conventions.md`](docs/conventions.md) — time windows, aggregation
  rules, naming conventions, scope semantics.
- [`docs/next-steps.md`](docs/next-steps.md) — the **sequenced roadmap**:
  what is queued, in which batch, and why in that order. Read before starting
  new work; `.cycle/STATE.md` carries the per-session state.
- [`docs/fix-history.md`](docs/fix-history.md) — the **historical fix log**:
  what each short fix code (`F-2`, `IMP-7`, `CORE-3`, `RPT-1`, `OPS-7`,
  `NEO-1`, the bare-`F#` Neon family, …) fixed, with a pointer to the live
  rule it produced. **CLAUDE.md plus its six split files above are the
  current-invariants / live truth; fix-history is the "why" archive.** Read
  fix-history when you hit a
  code in a comment and want the backstory — not to learn a current rule. It
  also flags the three collisions that trip everyone up (dashed `F-#` vs
  bare `F#`; `S#` = Regression Scenario vs inline batch-step; roadmap
  "Batch N" vs a broad-scan's "Batch N") and
  lists codes that live in the code but never made it into CLAUDE.md
  (`CORE-7`, `OPS-8`, `NEO-5`, `NEO-6`).
- [`README.md`](README.md) — clasp setup + deploy flow.

## Key commands

```bash
# Department Dashboard (web app) deploy
clasp push -f                                # from repo root
# Then in the Apps Script editor:
# Deploy → Manage deployments → pencil → Version: New version → Deploy

# Sibling project deploys
cd apps-script/cdr-report  && clasp push -f
cd apps-script/cdr-import  && clasp push -f
cd apps-script/dqe-report  && clasp push -f   # frozen — cleanup deploys only

# INV-16 guard: verify the duplicated files (neonWrite.js,
# buildDQEHistoricalData.js) are byte-identical across cdr-report/
# and cdr-import/, that both copies of each pair EXIST (F-56), and
# that the sanitizeAbandonedCellForNeon_ AND sanitizeSlotCellForNeon_
# functions are each identical across neonbackfill.js / NeonMirror.js
# (F-24 / F-51 -- the guard checks BOTH; earlier doc text understated
# it as abandoned-only, R8-E6), plus simulateSplitCol2 /
# parseDurationDecimal across dataFilters.js / autoImport.js (compared
# on CODE -- one copy is nested, so indentation/blank lines are
# normalized away), plus ST2's rawGridDay_ / rawGridDayIso_ day rule
# across queueOverlapAudit.js / autoImport.js. Non-zero exit on drift.
# Also runs automatically as a non-blocking SessionStart hook
# (.claude/settings.json).
bash scripts/check-duplicated-files.sh

# H3 (ported from team-tools): the UNDECLARED-IDENTIFIER net. Lints each Apps
# Script project as ONE concatenation -- the one global scope the platform
# loads -- so a name that reads fine and throws ReferenceError at runtime is
# caught statically (no selective-load suite or shape pin can see it). Needs
# eslint (`npm ci`,
# a devDependency -- `npm run ci` stays zero-dep); with eslint absent it SKIPS
# and exits 0, EXCEPT under CI=true, where absence FAILS (the F-9 rule). Runs
# in CI as the `lint` job. Its zero-dep twin, the duplicate-top-level-name pin
# in cross-file-pins.test.js, catches the other half (a name declared TWICE in
# one project -- the onOpen collision).
npm run lint:gas

# H3 (ported from team-tools): BITE-CHECK a pin -- mutate a committed file,
# run `node --test`, assert the named test goes red, restore the file. A pin
# that has never been shown to bite has never been shown to work. Refuses a
# file with uncommitted changes (it ends in `git checkout -- <file>`).
#   scripts/bite.sh "<label>" <file> "<python mutation on s>" "<test-name substring>"

# Unit tests (regression harness). Zero deps -- Node's built-in test
# runner loads the real .gs/.js files into a vm with mocked Apps Script
# globals (dashboard + the sibling cdr-report / cdr-import projects).
# Non-zero exit on failure. ~180 suites pin the invariants, the report
# builders, the pipeline build, the Neon writers/readers, and every
# flag-gated engine -- THE SUITE-BY-SUITE COVERAGE MAP LIVES IN
# tests/README.md (its designated home; this block stopped enumerating
# suites in the 2026-08-20 trim pass -- keep it that way. Map completeness
# is ENFORCED: claude-md-split.test.js fails on an unlisted suite).
# Three rules that bite here:
# - HARNESS STRICTNESS (F-5/F-6): the fake sheet ENFORCES getMaxColumns (a
#   getRange past it THROWS, the REP-10 class -- set `_maxColumns` when a
#   test needs a narrow sheet on purpose) and RECORDS setNumberFormat calls
#   (sheet._numberFormats), so the widen-before-write and plain-text
#   coercion protections are test-enforceable; never loosen the fake to
#   make a fixture fit. Batch 11 extended it: setValues is shape-strict, the
#   cache / property / trigger quotas throw, formatDate refuses an unmodelled
#   token (harness-strictness.test.js pins each).
# - html-include-structure: styles.html / script.html are Apps Script
#   INCLUDES whose wrapping <style>/<script> must enclose the WHOLE file --
#   content appended to the END lands OUTSIDE the tag and renders as
#   visible page text (shipped once; the rendered-UI gate structurally
#   cannot see it). The suite also pins the ASSEMBLED client (script.html
#   splices the script-N-*.html fragments into ONE IIFE): per-fragment
#   purity, include-list<->disk parity, node --check of the assembled
#   body -- see docs/client-ui-conventions.md "The assembled client".
# - PAYLOAD GOLDENS (CH-4): getSystemHealth + getCompanyOverview are pinned
#   byte-for-byte by ch4-split-snapshot.test.js; an INTENDED payload change
#   (a new Health row, a new Overview field) regenerates the golden with
#   UPDATE_SNAPSHOTS=1 under TZ=America/Chicago, and its diff is the review.
node --test          # from repo root (or: npm test)

# CI: .github/workflows/ci.yml runs THREE jobs on push-to-main + every PR --
# `test` (`node --test` + the INV-16 guard + the module-deps `--check`, T-3;
# = `npm run ci` locally), `lint` (`npm run lint:gas`, H3) and `ui-harness`
# (the rendered-UI gate; = `npm run ci:ui`, see below).

# Deploy helper: push AND roll a project's web-app deployment to a new
# version in one step (avoids the manual "Manage deployments -> New
# version" stale-deploy footgun, Operator State #2). The deployment id
# comes from `clasp deployments` in that dir (one-time lookup).
# TST-7: it GATES the push on `npm run ci` (tests + the INV-16 guard), `npm run
# lint:gas` AND `npm run ci:ui` -- the same three jobs ci.yml runs -- with
# CI=1 set, so a MISSING eslint / playwright FAILS the gate (T-5; it used to
# skip); DEPLOY_SKIP_CI=1 skips all three (emergencies only).
# Both gate commands run under TZ=America/Chicago (CI_TZ overrides), matching
# ci.yml: parts of the harness assume process TZ == script TZ, and a red gate
# blocks the push entirely, so the developer's locale must not decide whether
# a deploy is allowed. tests/README.md has the per-zone measurements.
# Batch 4: it also runs the REMOTE-ORPHAN check first -- `clasp push -f` never
# deletes remote files (INV-17), so a file removed from the repo stays live and
# callable until deleted by hand in the web editor. The check pulls the project
# into a temp dir and lists remote files with no local counterpart. It WARNS by
# default (an orphan is no reason to block an urgent fix) and skips cleanly when
# clasp can't authenticate; STRICT_ORPHANS=1 makes it fatal. E3: a dashboard
# push also STAMPS BuildStamp.gs (UTC + git sha + branch; the committed
# placeholder is trap-restored after) -- the Health page's build-stamp row
# renders it, and a bare `clasp push -f` ships "unstamped", which is itself
# the finding. DEP-5: a run that rolls a deployment also counts the project's
# versions first (Apps Script caps them at 200; cleanup is manual, Operator
# State #2) -- warn from 180, refuse at 200, before the gates. SPEED-3/4: a
# sibling deploy skips ci:ui (it drives only dashboard code; deploy-tooling
# pins that), and a gate passed at a clean commit is not re-run for it
# (gitignored .last-gated; REGATE=1 forces). Standalone:
#   node scripts/check-remote-orphans.mjs <project-dir>
#   node scripts/check-version-limit.mjs <project-dir>
scripts/deploy.sh .                      <dashboard-deployment-id>
scripts/deploy.sh apps-script/cdr-report     # no id -- not a web app; the push IS the deploy
scripts/deploy.sh apps-script/cdr-import     # no id -- ditto (triggers/menus run pushed code)
# (dashboard: write the id ONCE to a gitignored `.deployment-id` at repo root and
# omit the argument; with neither, it just `clasp push -f`s + manual version bump.
# Re-running on an already-deployed clean HEAD is a fast no-op via the gitignored
# `.last-deployed` marker -- a redundant deploy would re-stamp and false-fire the
# update notice -- FORCE=1 overrides.)

# Still manual (NOT unit-covered): the deferred mirror's sheet-derived
# payload re-derivation (NeonMirror.js) and anything UI/live -- verify
# via deploy + smoke-test against the Regression Scenarios in the
# Cycle Workflow Config below. The neonWrite writers themselves are
# unit-pinned (chunking + field mappings).

# Rendered-UI gate (F7). Boots the REAL client (dashboard.html + script.html
# + styles.html) in headless Chromium against payloads computed by the REAL
# server code -- the only automated check on ~20K lines of script.html.
# SEPARATE from `npm run ci` on purpose: that suite is zero-dep, this needs
# playwright.
npm run ci:ui                # gen payloads -> build admin+manager -> assert
# One-time: cd tools/ui-harness && npm init -y && npm i playwright@1.62.1
# (the Chart.js / datalabels / html2canvas-pro bundles are COMMITTED under
# tools/ui-harness/vendor/, version-pinned to dashboard.html's CDN tags by
# tests/unit/ui-harness-vendor.test.js, incl. an F-11 sha256 byte pin).
# With playwright absent it SKIPS
# with a message and exits 0, so it is safe to run anywhere -- EXCEPT under
# CI=true, where absence FAILS (F-9: a workflow refactor that loses the
# install step must not turn the gate silently green); chromium-path.js
# globs the Playwright browser revision, so CHROMIUM_PATH is rarely needed.
# NINETEEN ASSERTING drivers gate it, twenty runs (drive-smoke as two role
# shards, SPEED-2) (`tools/ui-harness/ci.mjs`; one line each
# in tools/ui-harness/README.md "Asserting drivers" -- the per-driver list
# lives there, not here; SPEED-1: they run 4 at a time, UI_HARNESS_JOBS). Two pins ride on them: `cross-file-pins.test.js`
# fails when a `kind:'modal'` route in script-4-nav.html is neither driven by
# an asserting driver nor listed in its DRIVER_MODAL_EXEMPT with a reason
# (F1), and the agent app's teammate-name privacy is asserted at the rendered
# page by build-agent.js + drive-agent.js. drive.js / drive-insights.js /
# drive-phase3.js emit screenshots for a human and are deliberately NOT in the
# gate. Runs in CI as the `ui-harness` job and is BLOCKING. Re-run it
# after touching script.html or any script-*.html fragment, styles.html,
# dashboard.html, agent.html / agentApp.html, or any payload shape.
```

## Common Gotchas

A few things that have bitten us repeatedly. See `docs/known-issues.md` for full detail.

> The bullets below are **live rules**. Where a bullet cites a fix code
> (`F-2`, `IMP-7`, `CORE-3`, `RPT-1`, `OPS-7`, `NEO-1`, bare `F#`, …), that
> code's backstory + a family index live in [`docs/fix-history.md`](docs/fix-history.md)
> — follow a rule from here, look up a code's history there.
>
> **How to write one (this section is the file's main growth surface).**
> CLAUDE.md is injected into EVERY session's context, so size is a real and
> recurring cost (`claude-md-split` caps it at 200 KB and warns past 90%; the
> regrowth history is under F8 / T-6 / C2 in fix-history). Three habits keep
> it flat:
>
> 1. **One bullet states a RULE and the trap it prevents. The incident that
>    taught it goes to `docs/fix-history.md` under its fix code**, with a
>    pointer left behind. The test for a sentence is: *does a developer need
>    this in context to avoid breaking something, or does it explain how we
>    learned it?* Measurements, eliminated hypotheses, "before the fix it
>    did X", and commit archaeology are all the second kind.
> 2. **Write the bullet ONCE, at the END of a phased rollout.** Amending the
>    same bullet per phase is what produced the biggest ones here.
> 3. **A rule enforced by a test needs one line, not three paragraphs** —
>    name the test and let it carry the detail. A rule that CAN be enforced
>    by a test usually should be: prose could not keep the "all DQE readers
>    are cut over" claim true (B-2), and a tripwire could. **Corollary (C2):
>    when a new convention is WRITTEN, answer "what enforces this?" in the
>    same commit and name the enforcement in the bullet.** "None — prose
>    only" is an acceptable answer; an unanswered question is not.
>    **What enforces C2 itself:** only its testable half. `claude-md-split`
>    fails when this file names a test / script / driver / `docs/` file that
>    does NOT exist — a doc advertising a guarantee that was renamed away is
>    worse than one admitting a rule is prose-only. The other half ("does THIS
>    claim have a test?") is deliberately NOT mechanized (a bullet-level check
>    was measured and caught none of the known gaps -- C2 in fix-history).
>    Answering C2 stays a human step.
>
> `tests/unit/claude-md-split.test.js` enforces this with a per-bullet
> ratchet: every bullet stays under 4 KB (the once-grandfathered oversize five
> have all been trimmed under it -- keep them there).
>
> **The 2026-09-18 pass added a fourth habit: when a bullet FAMILY describes
> one subsystem, split the family, not the bullets.** The Neon layer became
> [`docs/neon-layer.md`](docs/neon-layer.md) that way, with the two rules that
> bite from outside it left inline; an index that re-tells its own doc is
> compressed to one-liners the same way (F8d in fix-history).

- **Spreadsheet TZ ≠ script TZ**. The CDR Report spreadsheet is on
  `America/Mexico_City`; the script is on `America/Chicago`. Duration cells
  (TTT, ATT, AvgAbdWait, CSRAvgAbdWait) get a phantom +36:36 offset if you
  read them via `getValue()`. **Always use `getDisplayValues()`** for those
  columns and parse the H:MM:SS string directly. **The write-side twin (R46):
  a date-only cell must be written at midnight in the SPREADSHEET's TZ**
  (`dateAtSheetMidnight_`, buildDQEHistoricalData.js) -- `setValues` converts
  a Date in the spreadsheet TZ, so `new Date(y, m-1, d)` (script-TZ midnight)
  lands as 23:00 of the PREVIOUS day from March to November, every
  spreadsheet-TZ reader keys the row a day early, and the census still reads
  CLEAN (the display parses as a valid date). `repairDqeDateNormalize()`
  re-anchors that shape and `previewHistoricalDateColumns()` flags it as
  TZ-SPLIT (R46 in fix-history). Pinned by
  `historical-date-columns.test.js` + `pipeline-build.test.js` on a Mexico
  City fixture (the fake sheet renders Dates in the spreadsheet TZ).
- **Comma-joined ID/time cells coerce to Numbers unless plain-text
  formatted.** Three column groups in `DQE Historical Data` store
  comma-joined values: **K-AC** (half-hour slot missed-times, e.g.
  `"10:23:33,10:08:41"`) and **AD/AE/AF** (cols 30-32 -- abandoned parent
  IDs / missed-leg IDs / missed-leg times, e.g.
  `"1762242202191,1762242165529"`). Without plain-text (`@`) format, Sheets
  coerces these on write/paste: a SLOT cell with a single timestamp becomes a
  1899-epoch time serial; a multi-value AD/AF cell becomes a single Number
  (the comma read as a thousands group) that loses precision past 2^53 and
  re-renders with thousands separators, which downstream then mis-splits on.
  **Single-value AD/AF cells survive**
  (< 2^53); **multi-value cells are genuinely lost.** Protections + recovery:
  (1) `buildDQEHistoricalData.js` plain-texts cols 4 / 11-29 / 30-32 before
  every write AND re-formats the EXACT write range, so rows that spill past the
  prior `getMaxRows()` when the sheet auto-expands are protected too (INV-16,
  both copies; the last recurrence vector is in fix-history under T-6).
  (2) Old corrupted rows: `repairDqeSlotTimestamps()` (K-AC **+ AF**, TZ-safe
  serial recovery -- AF holds the same comma-joined H:MM:SS time strings as the
  slots and coerces identically, so it's recovered HERE, not by the ID repair)
  and `repairDqeAbandonedIds()` (**AD-AE only** -- abandoned parent/leg IDs) in
  `cdr-report/sheetRepairs.js` -- each has a `preview*` dry-run; both recover
  the lossless single-value cells. `repairDqeAbandonedIds` marks UNRECOVERABLE
  multi-value cells with the **`#REBUILD` sentinel**
  (`Config.gs::DQE_ABANDONED_LOST_SENTINEL`) so "corrupted -- rebuild" is never
  mistaken for a genuinely-empty "0 abandoned". (3) Read side:
  `neonbackfill.js::sanitizeAbandonedCellForNeon_` (write to Neon, **AD/AE
  only** -- the numeric ID columns) and `Util.gs::classifyAbandonedCell_`
  (Missed report + Diagnostics) recognize the
  sentinel + the coerced shapes, recover lossless single values, and EXCLUDE
  lost cells from counts (never split into fake IDs). **AF (write to Neon) goes
  through `sanitizeSlotCellForNeon_` instead** (M3): AF is a comma-joined
  H:MM:SS TIMES column that coerces like the K-AC slots, so the slot sanitizer
  recovers a `"12/30/1899 10:23:33"` date-render to `"10:23:33"` where the ID
  sanitizer would mirror it verbatim; routed at the call sites in
  `neonbackfill.js` + `NeonMirror.js` (`sanitizeSlotCellForNeon_(r[31]) || null`)
  and the dup-guard re-mirror (`remirrorExistingDqeDate_`, both INV-16 copies).
  The Missed report flags
  them via `meta.abandonedDetailLost` / `abandonedDetailLostDates` and the
  headline shows an "abandoned detail unavailable -- rebuild" note.
  **Accuracy scope:** AD/AE/AF feed ONLY the Missed Calls report's
  abandoned-call detail (+ its Neon mirror), NOT the per-agent
  Rung/Missed/Answered/TTT/ATT or AvgAbdWait columns. **Runbook when a row
  shows `#REBUILD` / "abandoned detail unavailable":** `preview...` ->
  `repair...` (recovers lossless, marks lost) -> rebuild those dates from Raw
  Data via `buildDQEHistoricalData` where it still exists ->
  `backfillDQEHistoryUpsert()` (`ON CONFLICT DO UPDATE`) to re-mirror.
  **Copy-paste of old rows re-introduces this** -- see README "Extending
  history backwards". **The same coercion class hits DATE-shaped strings
  written via setValues**: Sheets coerces an "M/D/YYYY" string cell to a
  Date value, so a later `getValues()` + `String()` comparison never
  matches the original string (F-3 / F-10 in fix-history). New writer-side
  date comparisons must compare ISO-NORMALIZED DISPLAY values, never
  `String(getValues())` -- cdr-import's `historyDateKey_` / `historyCellIso_`
  (P-12, Batch 5) ARE that rule for the history sheets, keyed in the
  SPREADSHEET's TZ; reuse them, never a second `toDateString`.
- **DQE cols AD/AE/AF are POSITIONALLY PAIRED (lockstep contract).**
  The Missed Calls report pairs `AF[i]` (abandoned missed-ring time) with
  `AD[i]` (its parent call id) to hang a parent id on each 🚨 timestamp --
  the pairing behind the "↳ path" journey drill. Since the F-2 fix,
  `buildDQEHistoricalData` (both INV-16 copies) emits all three columns
  from ONE chronologically-sorted missed-leg list (one entry per missed
  leg on an abandoned parent; a re-rung parent appears once per ring);
  abandoned parents with no pairable missed leg are APPENDED to AD after
  the paired section with no AE/AF partner, so AD's id SET -- which feeds
  the dept-wide unique-abandoned counts -- is unchanged. Read side dedups
  ids, so AD duplicates are safe. **Historical rows built before the fix
  keep the old (potentially mispaired) values until rebuilt** -- see
  docs/known-issues.md "AD/AE/AF positional pairing" for the rebuild
  runbook. Don't re-introduce Set-dedup or differently-sourced lists on
  any of the three columns; `tests/unit/pipeline-build.test.js` pins the
  lockstep.
- **PST→CST stored-timestamp era split (separate from coercion).** Rows BEFORE
  2026-03-09 came from the old pipeline, which stored the slot (K-AC) and
  abandoned-time (AF) H:MM:SS strings in **PST** -- 2h behind the CST column
  headers and the current pipeline (which adds `DQE_PST_TO_CST`=7200s via
  `pstToCSTStr`). The bucket COLUMN was already correct in old rows; only the
  stored time-of-day value is 2h behind. `repairDqeOldPstTimestampShift()`
  (+ `previewDqeOldPstTimestampShift()`, `cdr-report/sheetRepairs.js`) shifts
  those cells +2h -- **date-gated (Date < 2026-03-09) AND per-row
  PST-window-validated** (only shifts cells whose times sit in the PST window
  for their column; skips rows already in CST), so it's re-run safe and won't
  double-shift a pre-cutoff row that was already rebuilt in CST. Run it AFTER
  the coercion repairs above (so cells are clean text first), then
  `backfillDQEHistoryUpsert()` if the Neon mirror is consumed. Until run, the
  Missed Calls report mis-buckets / drops old-date missed calls -- it buckets
  by PARSING the stored time against the 8 AM-5 PM CST range
  (`MissedCallsReport.gs`), so a PST value reads ~2h early. Durations
  (TTT/ATT/AvgAbdWait), counts, and the Date are TZ-independent and untouched.
- **Bulk sheet repairs snapshot first (1b).** Every `repair*` apply in
  `cdr-report/sheetRepairs.js` that rewrites 500+ cells copies the sheet into
  the standing repair-backup workbook BEFORE its first write
  (`hrBackupBeforeApply_`; `HR_BACKUP_SS_ID` self-populates, newest 6 tabs per
  sheet kept; Operator State #59 has the restore). Previews never back up. A
  new bulk apply must call it -- the source pin in
  `tests/unit/sheet-repairs-backup.test.js` fails when one of the applies
  writes before it. **And re-verifies before it writes (CRT-7):** the daily
  build runs in another project, so a DQE apply fingerprints row identity
  plus a checksum of the columns it rewrites (`hrRowFingerprint_`, CR-2)
  before reading and calls `hrReverifyRows_` AFTER the snapshot and right
  before its first write (CR-1), aborting if anything moved -- the order is
  pinned in `sheet-repairs-backup.test.js` for all five applies.
- **A dated sheet read is bounded by a min/max SPAN, not a tail scan -- and the
  discriminator is whether that sheet is date-ORDERED.** Two dashboard readers
  answer a windowed question against a years-deep sheet, and both do it the same
  way: scan the DATE COLUMN alone, find the FIRST and LAST row in the window,
  then read only that row span at full width -- `computeCsrTransferRange_`
  (Data.gs, R25b) and `sheetFetchDqeRows_` (NeonRead.gs, R26b). A span is correct
  whatever the row order is: an out-of-order row merely WIDENS it and can never
  fall outside it, which is why **the per-row date filter always stays** -- the
  span bounds the read, it does not replace the filter. A TAIL scan is the trap:
  `DQE Historical Data` and `CSR Transfer Historical Data` are NOT reliably
  date-ordered: the daily path appends at `getLastRow()+1`, and only DQE
  re-sorts itself after each write (col B is single-typed since Phase 1; the
  Phase 2 nightly check re-sorts every sheet, but that is a compensating
  control, not a guarantee until Phase 3) -- so a backfill of older dates can
  still sit after newer rows and a tail scan stops early and silently drops
  them -- quietly wrong numbers, strictly worse than being slow. **The one legitimate tail scan is
  `nmReadDateRowsTail_` (F-20, NeonMirror.js)**, and its warrant is NOT that its
  sheets are ordered -- it reads DQE / QCD / CDR Historical Data, and none of
  those reliably is. It WIDENS until the date's block is provably complete, and
  a date's rows are contiguous because a force re-import deletes then re-appends.
  So: a completeness check -> a tail scan is fine; ordering alone is never the
  warrant. New windowed readers over a dated sheet must not add a third
  rediscovery.
  ENFORCED by out-of-order + full-scan-equivalence tests in
  `dal-cutover.test.js` (R26b) and `csr-transfer-detail.test.js` (R25b); the
  `[dqe-read]` log lines say whether a slow read is the scan or the open (R26c).
  **The DAL-bypassing readers are span-bounded too (R41), via ONE shared
  `Data.gs::dqeWindowRowSpan_`** -- now just `computeActiveAgentsInRange_`,
  Alerts and the OrphanFix orphan scan (DATA-6), whose narrow reads (8 cols / their own memo) would get DEARER on the
  shared full-width one; `computeSummary_`, IndividualReport and
  InsightsReport moved to the memoized `sheetFetchDqeRows_` (DATA-5,
  broad-scan 2026-09-23 Batches 9-10).
  **The trap that makes it more than find-and-replace:** four readers
  (`computeSummary_`, IR, Insights, `computeActiveAgentsInRange_`) ALSO
  derive `deptQueueExts` from that grid, and that needs every ext a roster
  agent EVER used -- feed it the span and the set silently shrinks, changing
  which floaters are recognized while every existing test stays green. So each
  concern takes its own read: `deptQueueExtsFromSheet_` (whole sheet, cols
  C..D since CLN-1) plus the full-width span. Pinned by `dqe-span-readers.test.js`.
  R42 folded `sheetFetchDqeRows_`'s own copy in too, so there is now exactly
  ONE span implementation and a bug in it fails pins in BOTH suites.
- **A span bounds a dated read's WIDTH; only a per-execution MEMO bounds the
  COUNT (R40/R44).** Both DAL primitives -- `sheetFetchDqeRows_` and, since
  D-4 (Batch 6), `neonFetchDqeRows_` -- are DEPT-INDEPENDENT, so every dept
  asking the same question for the same window re-read the same span (or
  re-issued the same json_agg). Both memoize per EXECUTION in
  `DQE_SHEET_ROWS_MEMO_`, keyed by SOURCE + `(from, to, includeMissedDetail)`
  (the Neon key also carries the split + agent filter), FIFO-capped at
  `DQE_SHEET_ROWS_MEMO_MAX_`; a failed Neon read is never memoized. **It returns a SHALLOW CLONE per call, and
  that is load-bearing:** six readers hand the result straight to
  `applyQueueSplitToRows_`, which rewrites rows IN PLACE, so an un-cloned memo
  leaks dept A's narrowing into dept B. Shallow suffices only because `slots`
  is always ASSIGNED, never index-mutated -- deep-clone it if that changes.
  **R44: the two whole-sheet grids a span CANNOT bound are read once per
  EXECUTION** -- `dqeDateColumnIso_` (the date column, returned ISO-normalized;
  shared by `sheetScanDqeDateBounds_` AND every `dqeWindowRowSpan_` call) and
  `dqeExtGrid_` (the cols-C..D ext slice, shared by both ext derivations).
  Both grids are DEPT-INDEPENDENT, so a combined sub-queue view was re-reading
  identical bytes per dept (measurements: R44 in fix-history). Read-counts
  pinned in `dqe-span-readers.test.js`; both join `DQE_EXEC_MEMOS`. Making these
  sheets genuinely date-ordered -- which would replace the span scan with a
  binary search -- is a separate staged project:
  [`docs/date-column-normalization-plan.md`](docs/date-column-normalization-plan.md).
- **The five historical sheets are re-checked for date order NIGHTLY, and the
  check is "single-typed AND ordered AND no TZ split", never just ordered
  (Batch 4 / Phase 2).** `runHistoricalSortCheck_` (cdr-report/sheetRepairs.js,
  flag `HISTORICAL_SORT_ENABLED`, installed from CDR Tools) runs the census
  scan per sheet and SORTS only a single-typed DATE/serial column that is out
  of order; a MIXED-TYPE / TZ-SPLIT / UNPARSED column is REFUSED with a
  failure row, because Sheets sorts numbers-then-text and the result LOOKS
  sorted while being wrong -- and so is an all-TEXT one (DD-7, Batch 5:
  single-typed, but a text sort is lexical). Outcome = `historicalSort:<sheet>` Pipeline Health rows
  (INV-44) -> the Health page's `historical-sort` row; a sheet that needs
  sorting EVERY night is a writer appending out of order, not a job to tune.
  It DEFERS a sheet while a backfill `*_RESUME` pointer into THAT sheet is set
  (a sort resets the T-8 fingerprints; CRT-6 -- a >3-day pointer fails). Two traps: (1) never `console.warn` a sheet-sort failure
  -- the bulk path's did, and a CSR / Q Path left unsorted was seen nowhere;
  it now logs a failure row under the same step name. (2) `parseDateForNeon`
  refuses a BARE NUMBER (a serial under a numeric format used to read as the
  year 45726), so a new sheet reader must not add its own copy of that guard.
  The harness MODELS `Range.sort` (numbers/Dates, then text, blanks last;
  `_sortCalls`, `_sortError`) -- a test that reads rows by index after a
  sorting writer must filter by key. Pinned by `historical-sort.test.js`,
  `system-health.test.js`, `historical-date-columns.test.js` (the per-instant
  TZ memo); Operator State #61.
- **`clasp push -f` does NOT delete remote files** that are absent locally.
  Removing files from an Apps Script project requires manual deletion in
  the web editor -- `scripts/check-remote-orphans.mjs` (wired into
  `deploy.sh`, Operator State #29) DETECTS the leftovers but cannot remove
  them.
- **Public write paths are admin-only — INV-01 carries the AUTHORITATIVE
  carve-out list** (OrphanFix.gs incl. the `addOrphanToRoster` New-hire flow /
  `setup()` / DeptConfig.gs / the Access Control editor in Auth.gs / the
  Alert+Digest config editors / the Exception Days (#81) and Partial Days (#94)
  editors / the append-only `logReportUsage_` telemetry and the #95 Callback
  Number Log audit row; Escalations, INV-55, is the per-dept NEON write path). All start
  with `assertAdmin_()` except those two appends and the row-dept-gated
  Escalations verbs. Every other
  public-callable function is read-only; helpers that touch
  spreadsheet state end in `_` so Apps Script blocks them from RPC.
  Belt-and-suspenders against the "Execute as: Me" model letting any
  visitor reach through Robin's permissions. The `OrphanFix.gs`
  carve-out (a data-mutation path) additionally has input-validation
  (no queue-sentinel names, length cap, must-be-on-some-roster for
  the canonical destination, and -- R8-B2 -- must-NOT-be-on-any-roster
  for the alias/rename SOURCE name, since the pipeline's aliasMap wins
  over the exact-roster match and would silently reroute a live
  agent's future builds; de-roster first for deliberate merges),
  `LockService` serialization (NB:
  LockService is PER-SCRIPT-PROJECT -- it serializes concurrent
  dashboard requests but canNOT serialize against the cdr-import /
  cdr-report daily builds, which run in other projects; F-22
  mitigation: `renameHistoricalAgent_` RE-VERIFIES the agent column +
  row count immediately before writing and aborts with a retry
  message if either changed since its snapshot, so a concurrent
  build can no longer be overwritten with a stale column -- a
  mitigation, not a serialization), and
  `Orphan Fix Log` audit trail. `DeptConfig.gs` is a config (not
  data-mutation) path: `assertAdmin_()` + save-time validation +
  `LockService` + an Updated By/At stamp on the row. **Do not add
  new public write functions without `assertAdmin_()` at minimum;
  data-mutation paths need all four mitigations; config/creation
  paths need at least the admin gate.** The dashboard's NON-spreadsheet
  (Neon) write paths are: Escalations (INV-55, per-dept-gated; its
  `deleteEscalation` is ADMIN-gated -- row + activity trail in one
  transaction, audited as an `escalations:delete` usage row with no PHI, then
  scrubbed out of the Neon backups (ESC-D8, #28) --
  as are the move / link / remove / restore department verbs),
  the admin-gated Coaching worklist (`Coaching.gs` -- delivery upsert +
  `updateCoachingFlagStatus`, the full data-mutation set), and
  `applyOrphanRename`'s best-effort `dqe_history` rename mirror
  (`renameAgentInNeon_`). **One public write is NON-admin and writes no
  sheet:** the Step 5 manager layer (`Notifications.gs::saveNotifyManagerRule`,
  a Script Property) -- INV-55-shaped (dept gate + validation + lock + usage
  row), stricter-only, and refused for managers while `NOTIFY_MANAGER_EDIT` is
  off (INV-01 entry, Operator State #77). The mirror is
  admin-gated (rides inside `applyOrphanRename`), conflict-safe
  (skips `(call_date, toName)` collisions rather than violating
  `uq_dqe_history`), and never throws (a Neon failure leaves the
  authoritative sheet rename intact). Needs the dashboard-project
  `NEON_*` Script Properties + `script.external_request` scope
  (Operator State #18); no-ops cleanly when unset. **A review-artifact write goes to a SEPARATE
  standing workbook, never a production tab** -- `sampleOutboundCallsForReview`
  (INV-01, Operator State #71) self-creates one under `OB_REVIEW_SS_ID`, the
  `HR_BACKUP_SS_ID` pattern: admin-gated, insert-only, and it keeps the CDR
  Report workbook's tabs and its ALLOCATED cell budget (#62) untouched.
- **Roster cells embed extensions**: `DO NOT EDIT!` cells follow
  `"Name, ext1, ext2"`. Take everything before the first comma as the name;
  digit-only tokens after are queue extensions.
- **Agent-name match at the dashboard layer is exact** — no case folding,
  no whitespace normalization. The pipeline canonicalizes paren variants
  to roster names before writing, so downstream code can rely on exact
  match against the roster.
- **Pipeline canonicalizes paren variants via the roster.**
  `buildDQEHistoricalData` reads `DO NOT EDIT!` at the start of every
  build; if an incoming CDR row's agent name matches exactly one roster
  entry under EITHER of two paren normalizations, the pipeline rewrites
  it to the canonical roster form. Roster canonical: `Roman (Robin)
  Paulose`. **Two feed variants both canonicalize** (each roster name is
  registered in `strippedMap` under BOTH keys):
  (1) the **STRIP** key drops the whole parenthetical (`dqeStripParens_`)
  -> `Roman Paulose`, so a nickname-OMITTED incoming `Roman Paulose` (or
  a different parenthetical `Roman (Bob) Paulose`) matches; (2) the
  **FLATTEN** key drops only the parens and keeps the words
  (`dqeFlattenParens_`) -> `Roman Robin Paulose`, so a nickname-
  UN-PARENTHESIZED incoming `Roman Robin Paulose` matches too -- **this
  is the ~90% orphan case, and it now canonicalizes** (it previously did
  NOT, because stripping the whole parenthetical left the extra word in
  place). `canonicalizeAgentName` unions the candidates from both the
  incoming name's strip + flatten forms and rewrites ONLY on a UNIQUE
  roster match. A no-paren roster name yields strip === flatten (one
  key; per-key dedup stops a false >1). Ambiguous (>1 match) and unknown
  (0 matches) names are written as-is. Soft coupling: the pipeline now
  depends on the dashboard's roster sheet schema — see
  `loadRosterCanonicalNames_` in the pipeline. Admin-curated
  overrides in the `Agent Alias Overrides` sheet (see INV-46) take
  precedence over both the paren-strip and the exact-roster match;
  the dashboard's Orphan Fix modal writes there. Aliases with
  `Active=FALSE` are skipped by the pipeline.
- **ATT semantics differ between the main dashboard and the per-agent
  reports.** Main dashboard table uses the SIMPLE MEAN of stored per-row
  ATT values (INV-05); the Individual and Insights
  reports (and the retired Performance + Compare Ranges reports before
  them) use a
  WEIGHTED average (`sum(att * answered) / sum(answered)`)
  so days where the agent didn't answer any calls don't drag the ATT
  down. Intentional — matches the legacy reports they migrated from.
  **The OVERVIEW tile's ATT is ALSO weighted** (`attAvg * answered`
  accumulation in CompanyOverview.gs), so the Overview tile and the
  My-Dept table can disagree slightly on the same dept/day — documented
  as intended (RPT-6, owner ruling): the tile is a rollup (reports
  family), the table is the row-level view (INV-05 family).
- **`TEAM_AVG_EXCLUDES` in `Config.gs`** lists per-dept agent names to
  subtract from BOTH numerator and denominator of the Individual
  Report's team-average. Used for managers who are on the roster but
  take only a token number of calls (default seed
  `'CSR': ['Robin Choudhury']`). Match is exact on the roster name.
  **Scope (owner ruling, R18): the exclusion applies to PER-AGENT AVERAGES
  AND BENCHMARKS only -- manager volume stays in dept TOTALS and RATES.**
  Consumers are the IR team-average, the My Department team "ans/day"
  (`summary:v29`, answered per agent per day), the Team Outbound per-day
  figure (`deptOutbound:v2`, Batch D), and, since R18, Insights via
  `meta.teamAvgBasis` (the gap-vs-team baseline, the call-share equal-share
  benchmark, the behind-team classification); Insights' `teamStats`,
  `rosterAgentCount`, trends and dept rates deliberately keep every agent.
  Read the effective list via `getTeamAvgExcludes_(dept)`
  (DeptConfig.gs) -- the constant is now the seed default beneath the
  admin-authored `Dept Config` sheet (INV-54), which can override it
  per dept without a redeploy. Since Phase E (commit 94bbca9), the Individual Report renders an
  "EXCLUDED FROM TEAM AVG" pill (`.ir-excluded-pill`) next to the
  agent's name on cards where the new `excludedFromTeamAvg` field is
  true, so the exclusion is visible to managers reading the report.
- **Per-dept config maps are sheet-overridable — read them via
  accessors, never the constants.** `DEPT_QCD_QUEUES`,
  `OVERVIEW_PARENT_OF`, `TEAM_AVG_EXCLUDES`, and
  `DEPT_QUEUE_EXT_OVERRIDES` are now SEED DEFAULTS layered under the
  admin-authored `Dept Config` sheet (INV-54). Always read through
  `getDeptQcdQueues_` / `getOverviewParentMap_` / `getTeamAvgExcludes_`
  / `getDeptQueueExtsOverride_` (DeptConfig.gs -- plus
  `getInboundQueueAliases_` and `getFinalDeptLabels_`, the two
  raw-upstream-name bridges that have no constant behind them, plus
  `getAllFinalDeptLabels_`, the UNION of every dept's final-dept labels
  that gates the on-hold arm's entry-queue fallback -- it must keep
  failing OPEN, since an empty union degrades attribution to the entry
  queue while a partial one would double-count) so a sheet override
  takes effect; never index the frozen constant directly in new code.
  The accessors fall through to the constant when no Active sheet row
  exists, so behavior is unchanged on installs that haven't re-run
  `setup()`. Override semantics: for a dept with an Active row, each
  NON-EMPTY field overrides that dept's constant; an EMPTY field falls
  back. Consumers already rewired: `queuesForDept_` (QCDReport.gs),
  `computeQcdSnapshots_` + the Overview parent map (CompanyOverview.gs),
  the IR team-avg reads (IndividualReport.gs), `getDeptQueueExts_`
  (Data.gs).
- **The Performance Report is RETIRED into Insights (PR->Insights
  consolidation).** What still binds: the INV-28 comparison window is the
  immediately-preceding same-workday-count window (R24; NOT "previous
  calendar month"), carried by the agent-card delta badges + the emails;
  `deltaBlock_` lives in Util.gs; legacy `#/report/performance` links land on
  the Insights region; the `performance:` cache prefix is an orphan and
  `cdr.pr.prefs.v1` is swept on boot (`sweepOrphanPrefs_`); the **Absolute**
  chart basis was hidden in R16g and DELETED in MD4. `PerformanceReport.gs` was deleted locally and must be removed in the
  web editor (INV-17). The frozen-literal test in insights-report.test.js pins
  the inherited semantics; the surface detail is in
  `docs/client-ui-conventions.md`.
- **`neonWrite.js` is duplicated** between `apps-script/cdr-report/` and
  `apps-script/cdr-import/`. Currently byte-identical. Any change to one
  is a two-file edit; `diff` before editing. `neonWrite.js` self-contains
  `parseDateForNeon`, `normalizeDuration`, and `writeCDRRowsToNeon` with
  its CDR field-parsing helpers (`cdrTimeToSeconds_`, `cdrHashPhone_`,
  `cdrLooksLikePhone_`, `cdrParseNameFieldJson_`, `cdrParsePhoneField_`)
  so they travel with the duplication.
- **DQE col AI (`Queue Split`) is the per-queue breakdown -- ADDITIVE, and
  backfilling it past ~14 days is an operator job.** Sub-queue Phase 1 appended col 35
  (`HISTORICAL_COLS.QUEUE_SPLIT`): JSON keyed by RAW queue name,
  `{"A_Q_CSR":{u,r,m,a,t,n,mt}}`, produced by the pure `dqeQueueSplitForAgent_`.
  Cols A-AH keep their ALL-QUEUE meaning as the rollup, so nothing that existed
  before reads differently -- `tests/unit/queue-split.test.js` pins A..AH
  byte-identical, and the split's computation is try/catch-wrapped so a defect
  in it can never cost a day of history (it just leaves AI blank). Three states,
  NOT interchangeable: `''` = never computed (pre-Phase-1 row, INV-23 sentinel,
  or a throw), `'{}'` = computed with nothing in the work window, JSON = the
  split -- so ask "is this DATE split-aware?" (any agent row with a non-empty
  AI), never row-by-row, or every sentinel reads as pre-Phase-1. It SUMS BACK to
  the rollup: leg-level figures partition by each leg's own queue, parent-level
  ones (unique, talk) go to the queue of that parent's EARLIEST leg, so an
  overflow call that rang the agent through two queues is not counted twice.
  **The per-leg queue identity exists ONLY in `Call_Legs_*`, which #43 prunes at
  14 days -- so splitting a date is cheap inside that window and an operator job
  outside it** (owner correction 2026-09-16: the 14 days bound what the workbook
  HOLDS, not what is recoverable; an older date's source can be re-imported,
  Operator State #56). Rebuild promptly; nothing is lost for good. Two traps: it embeds
  comma-joined times, so col 35 is plain-texted like AD-AF / K-AC; and Sheets
  does NOT auto-expand columns, so the writer WIDENS a narrower sheet first
  (`DQE_WRITE_WIDTH`, 37 since Batch 3; a getRange past `getMaxColumns` throws
  -- REP-10). Mirrored
  to `dqe_history.queue_split` via an idempotent ADD COLUMN. Only the
  NON-authoritative upsert (`backfillDQEHistoryUpsert`) COALESCEs, so a
  sheet-sourced NULL can't erase a stored split there -- which is why the
  duplicate merge, which BLANKS AI..AK on purpose, NULLs the Neon twin itself
  (CRT-2, `sheet-repairs-merge.test.js`); every authoritative per-date writer
  deletes the date first, so Neon simply matches the sheet (F10).
  **The pipeline always WRITES this column; whether any dashboard surface USES
  it is a separate switch** -- `QUEUE_SPLIT_SCOPE`, default `off` (Operator
  State #42). So keep deploying and backfilling the split on its own urgency
  (the 14-day window closes regardless); the reader gate does not slow that
  down, and turning the gate on later costs nothing extra.
- **The work-window FLOOR is per QUEUE, the ceiling is not (R49).** The CSR
  family -- `DQE_EARLY_QUEUES` = `A_Q_CSR` / `A_Q_Intake` / `Backup CSR` /
  `A_Q_Spanish` -- starts at 6:00 AM PST (8:00 CST); every other queue keeps
  INV-06's 6:30. One helper owns it, `dqeWindowStartForQueue_`, called from the
  `windowLegs` filter, so every figure downstream (E/F/G/H, TTT/ATT, the K..AC
  slots, the AI split) inherits it and nothing recomputes a window. Four rules:
  (1) PER QUEUE, never per dept -- several of these agents are on two rosters,
  so a dept rule would credit them for a queue that is not staffed at 6:00;
  (2) SYMMETRIC -- the early half hour counts answered AND missed, by owner
  ruling, because a one-sided rate is not a rate; (3) the EVENING edge is
  deliberately NOT widened (cols AJ/AK already store the 3:00-3:30 PST answers
  with no missed figure, which is the asked-for shape -- it needs a READER, not
  a window change); (4) `DQE_EARLY_QUEUES` is NOT `DQE_CSR_QUEUES`, which
  attributes CSR Avg Abd Wait -- merging them moves a stored duration on every
  row, and cross-file-pins fails if the two lists ever match. The floor and its
  QUEUE LIST are mirrored in `DQEdrilldown.js`, `DASHBOARD_EARLY_WINDOW` and
  `INBOUND_WORK_WINDOW_PST.earlyStart` (Config.gs, PC-9); all are pinned, and the drill's is pinned BEHAVIOURALLY
  (`dqe-drilldown-parity.test.js`) because a constant the drill never consults
  buys nothing. **`qcdDqeDiagnostic.js` is the FIFTH mirror and takes the
  floor from `dqeWindowStartForQueue_` itself** -- it shipped flat and read
  INCONCLUSIVE the day after R49 deployed; cross-file-pins now fails on a bare
  `DQE_WINDOW_START` floor there, and `qcd-dqe-diagnostic.test.js` drives the
  REAL build against the mirror (source pins on copied text cannot see a rule
  the build GAINED). **`queueSplitSample.js` is the SIXTH** (P-5): same
  helper, same R18e ext fallback, same pin, and `queue-split-sample.test.js`
  drives it against the REAL build too. NOT retroactive: a stored row keeps
  its old numbers until the date is rebuilt (Operator State #67). The manager dashboard's work-window
  pill still shows 8:30 for everyone -- a known 30-minute understatement for
  the CSR family; the agent app states the early floor (CL-8).

- **DQE cols AJ/AK (`After-Hrs Answered` / `After-Hrs TTT (sec)`) capture the
  half hour AFTER the work window -- ADDITIVE, capture-only, on AI's 14-day
  clock (Batch 3).** `HISTORICAL_COLS.AFTER_HOURS_ANSWERED`=36 /
  `AFTER_HOURS_TTT_SEC`=37, from `afterHoursLegs` (`startPST ∈
  [DQE_WINDOW_END, DQE_AFTER_HOURS_END)`, 3:00-3:30 PM PST, half-open and
  DISJOINT from `windowLegs`, so no in-window figure can move) with the SAME
  own-talk rule as TTT (`talkForLegs`, INV-08). Three rules: (1) AK is INTEGER
  SECONDS, not H:MM:SS -- no reader exists yet, and an integer cell sidesteps
  the INV-02 duration trap. (2) NULL and 0 are DIFFERENT facts: an agent or
  sentinel row with nothing after hours writes numeric `0`/`0`; a blank (a
  pre-Batch-3 row, or a duplicate-merge, which clears AI..AK together) mirrors
  as NULL to the nullable-int `dqe_history` pair (idempotent ADD COLUMN, the
  non-authoritative upsert COALESCEs, binds via `NULLIF(?, '')::int`) -- a future reader must
  keep them apart. (3) `DQE_WRITE_WIDTH`=37: the writer widens first (REP-10),
  labels the two headers ONCE (only while AJ's header is blank), and every
  full-width reader clamps to `getMaxColumns()` with a 37 ceiling -- a ceiling
  left at 35 mirrors NULL on every row with no error, and COALESCE then keeps
  the stale value forever (`cross-file-pins` R8-D1 Batch 3 derives every
  ceiling from Config.gs). `DQE_AFTER_HOURS_END` joins the INV-06 pin family
  with its display mirror `DASHBOARD_AFTER_HOURS_WINDOW`. One refactor trap
  caught on the way in: the queue-split call sits in a try/catch, so a rename
  that unbinds anything it reads blanks AI SILENTLY -- `queue-split.test.js`
  fails on it. **Backfill = force re-import; a date whose `Call_Legs_*` tab
  has been pruned needs its source re-imported first** (Operator State #60). Pinned by `pipeline-build.test.js`
  (Batch 3 block), `neon-write-mapping.test.js`, `neon-backfill-resume.test.js`,
  `sheet-repairs-merge.test.js`.
- **The Extraction Sidebar mirrors the pipeline's QCD rules BY HAND -- a THIRD
  duplication, and it has already drifted.** `cdr-report/dataFilters.js`
  (CDR Tools -> Trace a Cell -> Extraction Sidebar: "which raw CDR rows produced this
  cell?") re-implements `cdr-import/autoImport.js`'s raw-CSV time decoding
  (`simulateSplitCol2` / `parseDurationDecimal`, now guarded by
  `check-duplicated-files.sh` -- compared on CODE, since dataFilters' copies are
  nested) AND ~50 of its per-row QCD rules, which are structurally different
  code and cannot be diffed. **A pipeline rule change is a TWO-file edit here
  too** (it has drifted once already -- R20 in fix-history). The R20 row-40
  threshold is pinned by
  `cross-file-pins.test.js` ("R20 row-40"), and since Batch C the row rules
  are pinned BEHAVIORALLY by `qcd-sidebar-parity.test.js` (one shared fixture
  drives both implementations; sidebar row count must equal the pipeline's
  cell value) -- with two honest exclusions: cols F and G (a MAX and a MEAN,
  which no row set can equal -- so the row-36/row-40 col-G STATUS gates,
  which had drifted, are pinned by cross-file-pins instead, DD-6) and
  window-edge shapes beyond the fixed row-35 one. Row 34 was RULED (2026-08-20) the "CSR Total Calls" SUM
  row: the sidebar now refuses it like every total row (parity-pinned), and
  the read-only `previewRow34Overlap` (cdr-import, editor-run) measures
  the latent 35+37 double-count -- see docs/known-issues.md "QCDR Output
  row 34". Still diff
  both files when you touch either; the suite tells you WHICH cell drifted.
  (`DQEdrilldown.js` is a FOURTH such mirror -- next bullet.)
- **The DQE Drill-Down sidebar is a FOURTH hand-mirrored rule set, and it has
  drifted three times.** `cdr-report/DQEdrilldown.js` ("which Raw Data rows
  produced this DQE cell?") does NOT call the build: it re-implements the
  parent-leg tree, INV-08 own-talk attribution (its own
  `findAgentTalkOnParent`), INV-24 canonicalization (its own `canonicalize_`),
  the INV-06 window, a TTT/ATT summary and the K..AC slot narrowing (VT-2). Structurally different code, so
  `check-duplicated-files.sh` cannot diff it and `cross-file-pins` cannot
  tokenize it. Every drift so far has been the same shape -- the verification
  tool contradicting the build during exactly the investigation it exists to
  serve (F24, R8-D4, F-13 -- backstories in fix-history). **A change to the
  build's per-agent rules is a two-file edit here.** Pinned BEHAVIORALLY by
  `tests/unit/dqe-drilldown-parity.test.js`: one fixture drives the real build
  AND the real drill, and the drill's Found-N must reconcile with the DQE cell.
- **`hashPhone` (`cdr-report/dbHistorical.js`) and `cdrHashPhone_` (the
  INV-16-duplicated `neonWrite.js`) must agree, and they are DIFFERENT
  functions in different files** -- so the INV-16 guard, which pairs
  same-named files, does not cover them. They hash the insurer reference table
  and the mirrored call rows respectively; if they diverge, nothing joins and
  every insurer silently renders "(unlabeled)" -- no error, no count gap, the
  label just never appears. Pinned by `tests/unit/insurance-numbers.test.js`
  (same input, same 64-char hex, same null handling).
- **A caller's phone number leaves the server in ONE place:
  `CallbackWorklist.gs::revealCallbackNumber` (P11, owner decision 2026-11-17;
  Operator State #95).** Everywhere else a caller is a hash -- never add a
  number to another payload, a cache, a sheet, Neon, an email, an export or a
  log line. That one reply is gated (admin; a manager only behind
  `CALLBACK_NUMBERS_MANAGERS` + the #63 release), one call per request under an
  hourly cap, re-checked against the live worklist, proven against the stored
  `caller_hash`, and logged to `Callback Number Log` BEFORE it is sent.
  ENFORCED by `callback-worklist.test.js` and `drive-admin.js`.
- **`buildDQEHistoricalData.js` is also duplicated** between
  `apps-script/cdr-report/` and `apps-script/cdr-import/`. Same INV-16
  byte-identical discipline as `neonWrite.js`. cdr-import calls it
  inline as the 5th sheet write inside `processIntegratedHistory` so
  DQE Historical Data refreshes alongside CDR / Q Path / QCD / CSR in
  one run; cdr-report keeps its standalone `runDailyDQEBuild_` trigger
  as a safety net while the integrated path stabilizes. `diff` the two
  copies before editing either. Side note:
  `logPipelineHealthWithFallback_` in `cdr-import/autoImport.js` has
  an `openById` fallback when `ss` is null;
  `logPipelineHealth_` in `cdr-import/buildDQEHistoricalData.js`
  silently returns when `ss` is null. The rename avoids the prior
  shadowing conflict so each function's behavior is preserved.
- **Per-call capture -- the inbound / outbound / direct / journey subsystem --
  lives in [`docs/per-call-capture.md`](docs/per-call-capture.md). READ IT
  before touching `cdr-import/inboundCalls.js` / `outboundCalls.js` /
  `directCallMetrics.js`, the dashboard's `InboundReport.gs` /
  `OutboundReport.gs` / `DirectCallReport.gs` / `CallerLookup.gs`, or the
  `Inbound Calls` / `Outbound Calls` / `Direct Call History` export tabs.**
  Fourteen bullets moved there in the F8c split (+ the 6d agent-day view,
  + P9's reader of these tables)
  because they describe how ONE subsystem is built rather than a trap that
  bites unrelated work; the file is authoritative, this is the index:
  Inbound-call capture · Internal-transfer journey enrichment (R11-N) ·
  A CDR root is a leg tree · Caller Lookup · Per-call journey drill-through ·
  Insurer labels and the Inbound report gate · QCD vs inbound abandons ·
  Dept attribution contract · Outbound-call capture · Outbound report ·
  Temporal abandon heatmap · Direct-extension call metrics ·
  CSR transfer detail · Agent-day interaction view (6d) · Transfer filter ·
  Partial-day suggestions (P9).
  **Three rules stayed HERE, because each bites from OUTSIDE that subsystem:**
  (1) **⚠ The DQE and INBOUND queue-name recognizers diverge ON PURPOSE -- do
  not "harmonize" them.** The DQE regex
  (`(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)`, IMP-8) deliberately does NOT capture
  a brand-prefixed token, because an INV-23 sentinel name must START with
  `A_Q_`; the inbound capture MUST capture it verbatim, because `entry_queue`
  is matched by EXACT name against the Dept Config lists. Widening DQE gives
  you phantom `A_Q_Main` sentinels; re-anchoring inbound makes brand-prefixed
  queues invisible (and the blindness is self-concealing -- Operator State #38
  is the runbook). Two subsystems, two rules.
  (2) **⚠ The QCD-vs-inbound abandon gap is SETTLED** -- read
  `docs/known-issues.md` "QCD Abandoned vs inbound_calls abandons" BEFORE
  re-investigating; the eliminated explanations all look plausible again from a
  standing start. QCD's Abandoned applies a minimum QUEUE-WAIT threshold and
  the inbound capture applies none, and QCD is work-window-scoped where the
  capture is not, so the two are several-fold apart and must never be shown
  side by side without saying so.
  (3) **`wait_seconds` is WHOLE-CALL elapsed time from IVR pickup, NOT queue
  wait** (external calls; an internal-origin record's wait starts at the
  requester's queue leg, WS-1) -- the IVR runs on nearly every call here, so a near-instant queue
  abandon still stores tens of seconds. Never compare it to a queue threshold
  or read it as "time waiting for an agent"; the per-leg `secs` inside
  `journey` is where a real queue wait is derivable.
- **Date-range presets NEVER include today, and the rule lives in ONE place.**
  `datePresetRange_` (script-1-core) is the single resolver behind every
  "Quick select" dropdown (IR, Insights, Inbound, Direct, the Overview's
  Callbacks by department, the all-dept Queue report) AND the My Department chips. Every OPEN-ENDED preset (`yesterday` / `last7` /
  `thisWeek` / `thisMonth` / `last30` / `last3Months` / `last12Months`) ends
  YESTERDAY: today's ingest has not landed while a manager is looking (the
  pipeline builds the PREVIOUS day), so including today tacks an empty day
  onto the window -- dragging every rate and average toward zero and making
  the last chart point dive. Fixed windows (`lastWeek`/`lastMonth`/`lastYear`)
  already excluded it. The ONE exception is the Queue report's explicit
  `today`, which the user picked by name. Degenerate edges CLAMP rather than
  invert (a "This month" on the 1st, "This week" on a Monday -> that single
  day), since the server rejects from > to. Seven surfaces once mirrored it by
  hand and drifted (C1-3 in fix-history); ENFORCED by
  `tests/unit/date-presets.test.js`, whose tripwire fails if any fragment
  computes preset dates locally again.
- **team-tools is an EXTERNAL READER of this workbook, and its answer rate
  must mean what ours means (H2) -- and since DD-2 every SERVER surface reads
  ONE formula, `Config.gs::answerRatePct_`, switched by `ANSWER_RATE_FORMULA`
  (Operator State #69; `answer-rate-formula.test.js` fails on a bare
  `answered / rung`).** The CSR team app (a separate repo) reads
  `DQE Historical Data` and tints the same per-agent rate the manager sees
  here, so a formula or standard is a TWO-REPO edit. The H2 standard is
  `answered / (answered + missed)`, rounded to a WHOLE percent as the Answer %
  cell prints it -- what team-tools, the My Department table and the agent app
  compute; the SERVER surfaces (IR, Insights, Overview, Alerts, Digest) join
  it only once `ANSWER_RATE_FORMULA=answerable` is set, and the DEFAULT is
  `rung` (DX-7) -- **and ROUNDING, not the denominator, is
  what actually drifts** (the measurement and why the flip is still worth
  making: DD-2 follow-up in fix-history, Operator State #69);
  the tint is three-tier against `getAnswerStandardFor_(dept)` (target +
  amber band, Operator State #37); and team-average benchmarks subtract
  `getTeamAvgExcludes_(dept)` (INV-26) while dept totals keep everyone. Those
  three inputs live in Script Properties + seeds + the Dept Config sheet,
  none of which team-tools can see, so the dashboard PUBLISHES its
  resolution: `publishDashboardStandards_` (Util.gs) rewrites the
  `Dashboard Standards` sheet (one row per roster dept + a `*` global row)
  from the three admin write paths that can change an input -- `setup()`,
  `saveAnswerTargets`, the Dept Config save/remove -- all INV-01 carve-outs,
  so no new public write; the dashboard itself never reads that sheet.
  Best-effort: a failed publish never fails the save, and the Health page's
  `dashboard-standards` row (config section) reads STALE / empty / not
  published by comparing the sheet to the live resolution. Two rules that
  follow: edit standards from the Alerts modal, not the editor (a hand-set
  property is not republished until the next save or `setup()`); and a
  change to the rate formula, the standard's shape or the excludes rule is
  not done until team-tools' mirror (its `cdrAnswerPct_` + `Dashboard
  Standards` reader) moves with it -- Operator State #68 lists every tab it
  reads. Pinned by `answer-targets.test.js` (the pure rows), `setup.test.js`
  (publish + the text pin) and `system-health.test.js` (the row).
- **Emailing an Individual Report TO the agent it is about (owner ruling
  2026-09).** The IR Export menu's "Email to agent…" sends the rendered
  report to its subject instead of the manager mailing it to themselves and
  forwarding. Enabled only when exactly ONE agent is on screen. **The client
  supplies an agent NAME, never a trusted destination** -- every gate is
  re-derived server-side in `irResolveAgentRecipient_`: (1) `assertDeptAccess_`
  on the agent's dept PLUS exact-INV-04 roster membership, so a crafted name
  reaches nobody; (2) the agent's REGISTERED `Access Control` address wins
  whenever one exists (a differing typed address is refused, not ignored) --
  `irRegisteredAgentEmail_`, also surfaced as `meta.agentEmail` so the client
  can skip asking; (3) a typed address (only for an agent with no row) must be
  on the SENDER's own domain or one listed in the optional
  `AGENT_EMAIL_DOMAINS` Script Property. The client's job is CONSENT -- a
  `dsConfirm_` naming agent and recipient before the send (or, for an agent
  with no row, a single `dsPrompt_` that collects AND confirms with inline
  validation), which is what catches a typo the domain gate cannot. **AC-2:
  the server also refuses unless the request's `agents` list is exactly that
  agent, and writes the agent's figures into the email ITSELF
  (`irAgentEmailFigures_`, same IR builder, the request's window); the PNG is
  a supplement it cannot inspect.** Sends are Logger-audited plus a
  `individual:to-agent` usage row (the INV-01 append-only carve-out); the
  agent's copy names the sender. Pinned by `tests/unit/ir-send-to-agent.test.js`.
- **Client / presentation-layer conventions live in
  [`docs/client-ui-conventions.md`](docs/client-ui-conventions.md) — READ IT
  before touching `script.html`, `styles.html`, or `dashboard.html`**, and
  re-run `npm run ci:ui` afterwards. Fifteen bullets moved there in the F8/F8b
  splits (+ seven KDD bullets in DX-6, indexed in Key Design Decisions, + three
  in the 2026-11-11 sync: the per-row prior-period chips (E5), the missed-card
  ordering + severity tiers, the threshold-drift chip (E10, `DRIFT_*` in
  `Alerts.gs`)) because they describe how a SURFACE IS BUILT rather than a trap that
  bites unrelated work; the full text is authoritative there, this is the index:
  Insights absorbed the Performance Report AND Compare Ranges (both retired,
  incl. the ONE trend chart with its Team total / By agent switch (MD3),
  Queue health's own trend chart (MD4, QH1-QH4), the gap bars + IR drill-through) · Insights header dates (DELETED in M4 -- the dept
  controls row is the page's single date authority; `insSyncToDeptWindow_`),
  trend-at-bottom, the INSIGHTS REGION (the M1 merge + N1: the whole ex-page
  renders open-inline on My Department, generating with it) · Insights per-section FOLDS (replaced the
  Simple/Detailed density mode; incl. the C3 draw-on-open chart trap) ·
  the Insights ranked brief (UX-2, admin trial until BRF-1's switch: pure colour rules,
  `--caution`, the Agents fold) ·
  Insights Phase 2 (saved views, share link, calendar trend,
  summary email) · the guided onboarding tour · the Insights floating admin A/B
  remote · the anti-intimidation layer (answer-first headlines, quick-start
  chips, the metric glossary, benchmark tints) · per-report client prefs in
  localStorage (every `cdr.*` key) · CSS design-token conventions (`--bad` vs
  `--warn`, `--r: 2px`, mono letter-spacing) · the `ds-*` shared component
  layer and its conflict register · the Pass-2 design additions · report SWR
  and the D1b keep-last-good store · the Overview stacked-sticky layout · the
  Overview trend-chart conventions (hues, sub-queue dashing, the holiday-aware
  axis, spotlight/pin -- P28: pins/Alt-hides survive rebuilds incl. the 5-min
  auto-refresh -- trend arrows, axis zoom) · the top-tab ROUTER (Phase C:
  every tab/menu item's `data-route`+id pair, `__DASHBOARD_URL__` -- NEVER
  `window.location` inside the Apps Script iframe -- deep links + state-in-URL
  via `SHARE_STATE_`, the F11 non-admin no-op, browser Back/Forward via
  `google.script.history`, CL-23) · the client ACCESSIBILITY +
  PRINT contract (keyboard parity, the ARIA shapes, the focus ring, the
  on-fill tokens, what never reaches paper; KBF: focus return + popovers +
  `aria-pressed`; NPS: named charts, tier words, modal print, phone widths) · what survives a reload and what
  Refresh drops (CCX: dept-page deep links wait for the latest-date read).
  **The client traps that CAN bite you without warning stayed HERE** and are
  not repeated there: `safeChart_`, `dsConfirm_`, `csvSafeCell_`, the
  datalabels registration, the OKLCH/datalabels fillStyle rule, and the
  `</script>`-in-scriptlet escape.
- **Team-Insights volume gating on a length mismatch.**
  `Util.gs::buildTeamInsights_` takes an optional `opts.excludeVolume`;
  Insights (`computeInsights_`) passes (and the retired Compare Ranges
  passed) `{ excludeVolume: lengthMismatch }` so a different-length comparison
  DROPS the raw cumulative-volume insights (answered / missed COUNTS --
  apples-to-oranges across unequal windows) while keeping the
  length-independent ones (answer rate %, avg talk time per-call).
  Separately, the Insights at-a-glance HEADLINE
  tone is neutralized (no green/orange "On track"/"Watch" banner -- falls
  back to neutral) when the two windows differ by more than 7 days, so a
  shaky comparison doesn't read as a false alarm (the sentences still
  render). NOTE: these change `teamInsights` output without an INV-30 cache
  bump -- the cache key already encodes the prior window (so the result is
  deterministic per key); the only effect is a ≤6 h stale callout on
  mismatched windows right after deploy.
- **Chart.js CDN-failure fallback (`safeChart_`).** Every chart is created
  through `safeChart_(target, config)` (script-1-core), NOT `new Chart(...)`
  directly. It's a transparent pass-through when `Chart` is defined (common
  path provably unchanged); only when the global is missing (blocked/failed
  CDN, SRI mismatch) does `chartUnavailable_` hide the canvas and insert an
  idempotent inline `.ds-note.ds-chart-unavailable` note -- so KPIs/tables
  still render and the failure is explained, not a silent throw. Scoped to
  the CDN-absent case only (it does NOT try/catch per-chart render errors).
  Any new chart callsite must route through `safeChart_` -- ENFORCED (S8):
  `html-include-structure.test.js` pins it as the ONLY `new Chart(` callsite.
- **App-styled confirm dialog (`dsConfirm_`), not `window.confirm`.**
  `dsConfirm_(opts)` (script-1-core) is a Promise-based, token-themed
  confirmation dialog that replaces the browser-native `window.confirm`
  (which renders in the Sheets/browser chrome style, incongruent with the
  app). It's layered above every modal + toast (z-index in styles.html),
  supports Enter/Escape/backdrop, a `danger` tone for destructive actions,
  and either `message` (plain, auto-escaped) or `messageHtml` (caller MUST
  escape dynamic values). Wired in the **Outlier Fix** modal
  (rename / add-to-roster / deactivate-alias / mark-all-not-agents) and the **Daily Call Queue
  Report subscriber blast** (QV-5/R18c -- which also shows the tone-varying
  pattern: neutral normally, `danger` when re-sending an already-sent day);
  the remaining legacy `window.confirm` callsites can adopt it incrementally.
  New confirmation
  UI should use `dsConfirm_` rather than adding another `window.confirm`.
  **`dsPrompt_` is its sibling for dialogs that need a VALUE** (same shell,
  same focus-return + Enter-follows-focus + Tab-trap rules, resolves the
  trimmed string or null): it takes a `validate(v)` callback that runs on
  submit and clears as the user types, so a bad value is corrected IN PLACE
  -- the thing `window.prompt` structurally cannot do, since it discards what
  was typed and leaves the caller to reject it afterwards with a toast.
  Native `prompt()` is now ENFORCED out of the client
  (`html-include-structure.test.js`); the 11 legacy `window.confirm` callsites
  remain the documented incremental backlog, which is why that pin covers the
  prompt family only. That backlog is now a RATCHET, not a promise -- the same
  suite pins the count and fails if it RISES (a new native confirm instead of
  `dsConfirm_`) or if it falls without the cap being lowered in the same
  commit, so the number cannot drift from the prose again.
- **CacheService key length cap (250 chars).** Apps Script silently
  rejects cache keys longer than 250 characters, surfacing as an
  error on `cache.get`. The Individual / Insights reports
  include the selected agent list in their cache
  key, which overflows on big rosters (Sales is the canonical
  trigger). `Data.gs::hashAgents_` MD5-hashes the sorted agent
  list to a 32-char hex digest so the compound key stays bounded
  regardless of selection size. Never concatenate raw agent names
  into a cache key — always go through `hashAgents_`. **The other
  CacheService limit is the ~100 KB PER-VALUE cap, and the Overview
  blob is the only payload near it (F6).** `CompanyOverview.gs` measures
  the serialized length on every put, logs a warning past
  `OVERVIEW_CACHE_WARN_BYTES` (80 KB) and, on a failed put, says
  explicitly that the Overview is now UNCACHED so every request pays
  the full compute (`OVERVIEW_CACHE_MAX_BYTES` = 100 KB documents the
  cap; it is not enforced). The blob is about half the cap at today's
  dept count (the measurement and per-block estimates: F6 in fix-history),
  so this is instrumentation, not
  a live risk, and it is LOG-only: nothing surfaces on the Health
  page. **Insights is measured too (MD4-S):** every cache write logs
  `[insights-cache] <dept> <window>: N bytes`, and its one optional block
  (the per-agent daily series) is shed at 90 KB (`insFitForCache_`,
  `insights-report.test.js`).
- **CSV exports must neutralize formula injection.** Agent names
  originate from the external CDR feed and flow into client-side
  CSV downloads, so they're untrusted input to a spreadsheet app
  (Excel / Sheets treat a cell starting with `= + - @` / tab / CR
  as a formula). `script-1-core::csvSafeCell_` prefixes a single
  quote on such cells while preserving legitimate signed numbers,
  percentages, `pts`, durations (`H:MM:SS`), and thousands
  separators (so server-computed numerics aren't mangled).
  Any new TABULAR cell writer must call `csvSafeCell_` before the RFC-4180
  quote-escaping -- CSV or not: the IR copy-as-TSV button (E-3) feeds the
  same spreadsheet paste target. ENFORCED (S8):
  `tests/unit/html-include-structure.test.js` pins the routing for all
  eight current writers (`exportTableCsv_`/`csvEscape`, `deptGridToTsv_`,
  `insDownloadCsv_`, `inboundDownloadCsv_`, `directCallDownloadCsv_`,
  `outboundDownloadCsv_`, `qcdAllDeptCsv_`, the E-3 TSV handler).
- **Chart.js v4 + chartjs-plugin-datalabels needs explicit
  registration.** v4 dropped the auto-register-on-script-tag
  behavior the plugin relied on, and the plugin itself defaults
  to `display: false` since v1.0.0. Both `Chart.register(ChartDataLabels)`
  AND `Chart.defaults.plugins.datalabels.display = true` must run at
  module load (see the `registerChartDataLabels_` IIFE in
  script-1-core). Per-chart `display: false` (Missed Calls radar,
  Overview multi-line trend) still wins via the normal options
  override. Use the boolean form for `display`; the function form
  (`display: function (ctx) {...}`) returned false unpredictably on
  mixed bar+line charts in this plugin version. **A per-report "Show
  data labels" toggle** (checkbox `<report>-show-datalabels`, off by
  default, the `datalabels.display` read straight from `.checked`) is
  wired on IR / Insights (two there since MD4: the Trends chart and the
  Queue health chart); each persists it in its prefs blob
  (the retired QCD modal's standalone `cdr.qcd.datalabels` key is swept
  on boot by `sweepOrphanPrefs_`).
  The Overview multi-dept overlay + the Missed Calls radar intentionally
  have NO toggle (10+ overlaid lines / dense buckets make labels
  unreadable) and keep `display: false`.
- **OKLCH colors break datalabels silently.** Modern browsers
  resolve `var(--paper)` etc. to `oklch(...)` strings, which
  chartjs-plugin-datalabels can't parse for `fillStyle` — labels
  render with an empty fill (invisible). `refreshChartTheme()` in
  script-1-core paints each CSS custom property onto a 1×1 canvas via
  `colorToCanvasRgb_()` and reads back the canonical `rgba(...)` form
  so the plugin always receives a parseable color. Don't pass raw
  `getComputedStyle(...).getPropertyValue('--foo')` strings to chart
  options — always go through `THEME.*`. **R12-2 caveat: the fillStyle
  READBACK alone does NOT canonicalize non-legacy colors** — modern
  browsers serialize an oklch/oklab/color() fillStyle back VERBATIM,
  which silently defeated the whole mechanism for the oklch tokens
  (accent/good/warn + softs) and rendered every R11-L trend arrow
  gray via `parseColorRgb_`'s fallback. `colorToCanvasRgb_` now detects
  a non-`#hex`/`rgb()` readback and resolves it via a painted-pixel
  `getImageData` (which always yields a real RGB triple). Any future
  color plumbing must not regress to bare fillStyle readback.
- **Recently-active denominator.** The Overview tile caption "X of Y
  agents" uses `recentlyActiveCount` (any rung / answered / missed
  activity in the last `OVERVIEW_RECENT_ACTIVE_DAYS` = 30 days), NOT
  full roster size. Ex-employees who are kept on the `DO NOT EDIT!`
  sheet for historical-data preservation fall out of this count
  naturally. The hover tooltip on the caption shows all three
  numbers (today's active, recent active, full roster) so the
  denominator choice is transparent.
- **Apps Script projects share one global scope across all .gs
  files.** Multiple top-level `function onOpen()` (or any other
  same-named global) declarations silently override each other --
  the last-loaded file's definition wins. If a project needs more
  than one menu, build them all from one `onOpen` (see
  `cdr-report/CDR Tools menu.js`, which also holds the DQE drill-down's item).
  ENFORCED (H3): `cross-file-pins.test.js` fails on a top-level name declared
  in two files of the same project, and `npm run lint:gas` fails on a name
  declared in none (the ReferenceError class no selective-load suite sees).
- **`<?!= JSON.stringify(x) ?>` is not script-tag safe.** Apps
  Script's force-print scriptlet doesn't HTML-escape, and
  `JSON.stringify` does not escape `</script>` inside string
  values. Do the escape SERVER-SIDE in `.gs` so the troublesome
  pattern never appears in the `.html` template file -- not even
  in comments. The HTML parser closes a `<script>` block on the
  literal end-of-script-tag pattern wherever it appears
  (including inside JS line comments inside the same script
  block, which is how an earlier inline-replace bug bit us).
  Canonical pattern: `tmpl.userJson = JSON.stringify(obj).replace(/</g, '\\u003c')`
  in `Code.gs::renderDashboard_`, then `window.__USER__ = <?!= userJson ?>;`
  in `dashboard.html`.
- **Every dashboard email is sent through `sendAppEmail_` (Config.gs), never
  `MailApp.sendEmail` directly -- it sends the first admin a COPY by default
  (R28, owner ruling: a wrong recipient or a silent non-send must be seen the
  day it happens) as a SEPARATE `[Copy]` message To them, never a BCC (EML-2:
  the app sends AS the admin, and a BCC to the sender's own mailbox lands in
  Sent only), skips an address already in to/cc, and honors `EMAIL_BCC`
  (override list; `none` disables). A new send site that calls MailApp
  directly fails `app-email.test.js`'s sweep, and a USER-triggered report
  email must call `assertReportEmailThrottle_` first (SEC-2: a per-user cap,
  since the quota is shared with every engine -- same suite's second sweep). **A plain-text admin notice
  passes a `notice:` spec (R29)** -- sendAppEmail_ renders it through
  `EmailKit.gs::ekNoticeHtml_` (banded shell, tiles, steps, callout, mono)
  as the HTML alternative, keeping `body` as the fallback; senders never
  call the kit directly (the suites load files selectively -- use
  `appEsc_` / `appDashUrl_` from Config.gs inside a spec). **The family is
  UNIFORM (R30, owner ruling): every `ekShellHtml_` caller passes `band`**
  (the dark header) -- only the Daily Call Queue Report keeps its own pinned
  local shell. ENFORCED: `email-kit-v2.test.js` sweeps every `body:` sender
  for a spec and every shell caller for `band`. Operator State #58.
- **Admin emails are resolved at request time.** Membership checks
  and admin recipient lookups go through `Config.gs::getAdminEmails_()`,
  which reads the `ADMIN_EMAILS` Script Property (comma-separated
  emails) on every call and falls back to the `ADMIN_EMAILS_FALLBACK`
  constant if unset. Adding an admin is a Script Property edit; no
  redeploy. The `access_denied` template's mailto contact is
  `getAdminEmails_()[0]` (resolved at request time, so the Script
  Property's value wins there too). The old `ADMIN_EMAILS_DISPLAY`
  constant was dead code and was REMOVED (F-30). **Never read a
  constant for membership checks**; always go through
  `getAdminEmails_()`.
- **Script Properties are REGISTERED — adding one means registering it in
  `Config.gs::PROP_REGISTRY_` in the same commit (cdr-import and cdr-report
  each have their own `propRegistry.js`, pinned two ways by
  `cdr-import-prop-registry.test.js` / `cdr-report-prop-registry.test.js`;
  `listCdrImportScriptProperties()` / `listCdrReportScriptProperties()` are
  their inventories).** The dashboard store holds
  ~100 keys, past the settings page's 50-row display cap, so the Health page's
  folded "All Script Properties (inventory)" section is the complete view: it
  classifies the LIVE store against the registry (operator config / engine
  state / diagnostic tool params) and warn-flags UNRECOGNIZED keys — retired
  leftovers, manual one-offs, or an operator TYPO of a real key (deliberate:
  a misspelled `DQE_READ_SOURCE` surfaces instead of silently defaulting).
  Property VALUES never reach the payload (the store holds
  `NEON_PASS`/`HMAC_SECRET`). The parity/vetting tools SELF-CLEAR their
  window params (`DQE_PARITY_*`, `QCD_PARITY_*`, `INBOUND_QCD_PARITY_*`,
  `OUTBOUND_VETTING_*`) via `clearToolParamsAfterCleanRun_` on a CLEAN
  verdict only — MISMATCH/INCONCLUSIVE keeps them so the fix-and-re-run loop
  re-compares the same window. ENFORCED both ways by
  `tests/unit/prop-registry.test.js`: every code-referenced key (literal,
  resolvable constant, or composed prefix) must be registered and every registry
  entry must still be referenced; `system-health.test.js` pins that the Health
  payload stays value-free.
- **Role model + the all-departments manager (`allDepts`).** Four roles
  (`admin`|`manager`|`agent`|`none`; `Auth.gs::resolveUser_` -- `agent`
  has its OWN bullet below). A manager is
  looked up in the `Access Control` sheet and pinned to ONE department --
  **EXCEPT** when the Department cell is the sentinel `ALL` (or `*`,
  case-insensitive, `isAllDeptsSentinel_`): that grants an
  **all-departments manager** -- `role:'manager'` with a new
  `allDepts:true` flag, `department:null`, `departments:getAllDepartments_()`.
  It sees EVERY department's non-admin data (like an admin for data breadth)
  but NOT admin surfaces. **Design invariant (fail-safe):** it stays
  `role:'manager'`, so every admin-SURFACE check (`assertAdmin_`,
  `data-admin-only`, `personalizeOverview_`'s admin-field strip) keeps
  excluding it automatically; only DATA-BREADTH gates opt it in. Server:
  `assertDeptAccess_` lets `allDepts` managers (like admins) reach any
  existing dept while single-dept managers stay pinned (`!user.allDepts`);
  `personalizeOverview_` keeps all WoW drivers for them (they see every
  dept) but still strips the 4 admin-only fields; `getEscalations` /
  `getEscalationsInit` give them all-dept escalation scope (create stays
  `assertAdmin_`); `Code.gs` ships `allDepts` + the full dept list in the
  client user envelope. Client: `isAllDeptViewer_()` (=
  `role==='admin' || USER.allDepts`) gates DATA-BREADTH only -- the header
  dept selector, `getRequestedDept`, `ovViewerDept_`, Overview point/tile
  routing + spotlight, the escalations dept picker. Admin-surface checks
  stay `role==='admin'`. Crucially each widened check evaluates identically
  for admin (true) and a normal manager (false), so existing roles have
  ZERO behavior change and a missed widening degrades the new role to a
  single-dept manager (least privilege). **A missed widening is the recurring
  defect here** (four found and closed -- R-3 / R8-4, fix-history). Pinned by
  `tests/unit/escalations-hardening.test.js`. **Grant it** by setting an Access
  Control row's Department cell to `ALL` (Access Control admin modal or the
  sheet; `saveAccessControlRow` accepts + canonicalizes the sentinel) --
  no Script Property / scope. Pinned by
  `tests/unit/access-control-editor.test.js`. **If you add a new
  `role==='admin'` check, decide: is it an admin SURFACE (keep it) or DATA
  BREADTH (use `isAllDeptViewer_()` / `user.allDepts`)?**
- **MULTI-DEPARTMENT manager (Tier C).** A manager may hold MORE THAN ONE
  `Access Control` row (same email, different dept). `resolveUser_` now
  UNIONS them into `departments` (F13); `department` is the first
  (default landing), `allDepts`
  stays FALSE (they see only their assigned depts, not every dept). The
  security gates accept a list: `assertDeptAccess_` + `escAssertRowAccess_`
  + the (latent, admin-only) `inbound`/`direct`/`getCallJourney` pins check
  `dept ∈ user.departments`; a single-dept manager's `departments` is a
  one-element list, so those are byte-equivalent to the old `!== department`
  check (least privilege preserved). `getEscalations` scopes a multi-dept
  manager to `department IN (...)` (all their depts by default, or a chosen
  one); `personalizeOverview_` keeps WoW drivers for all their depts. Client:
  a NEW `canPickDept_()` (= `isAllDeptViewer_() || manager with
  departments.length>1`) gates ONLY the dept-SWITCH surfaces (header selector
  population, `getRequestedDept`, `ovViewerDept_`); the Overview cross-dept
  routing/spotlight stay `isAllDeptViewer_()`-gated (a multi-dept manager
  switches via the selector; the server rejects any non-assigned dept
  regardless). `Code.gs` ships `departments` when `length>1`. The editor's
  `saveAccessControlRow` is a REPLACE-ALL by email (accepts `departments[]`
  OR the legacy single `department`; ALL/* is exclusive), and
  `getAccessControlInit` returns a grouped `managers` list; the modal's dept
  picker is a multi-select. Multiple managers per dept already worked
  (different emails, one row each). Pinned by
  `tests/unit/access-control-editor.test.js` +
  `escalations-hardening.test.js`.
- **Multi-row access vs. an `Overview Parent` edge -- pick by whether the two
  depts are actually related (owner ruling 2026-07).** Both give a manager a
  second dept's data, and they are NOT interchangeable. **Multiple Access
  Control rows** confer per-dept data access and nothing else: the depts stay
  independent top-level tiles, no sub-queue switcher, no combined view, no
  rollup. **An `Overview Parent` cell** declares a genuine parent/child
  sub-queue -- it nests the tile, turns on the combined view + per-dept
  subtotals, folds the child's queues into the parent's QCD rollup
  (`queuesForDept_`), AND confers access (INV-38). So for two INDEPENDENT
  queues that merely share a manager, use the rows; reaching for the parent
  map would misrepresent the relationship in every rollup. `Field Ops` /
  `Field Ops Power` is exactly this case and is deliberately NOT in the parent
  map -- the owner ruled they are separate queues whose managers should see
  both. NB Alerts + Digests follow neither mechanism (their own per-dept
  config rows), so shared-manager email needs a row per dept there too --
  and an ALL-sentinel row receives dept-manager email (alerts, new
  escalations) ONLY when listed in `ALL_DEPT_NOTIFY_OPT_IN` (EML-1).
- **ALIAS EMAILS (Tier C).** The optional `EMAIL_ALIASES` Script Property
  (comma/newline-separated `alias@x = canonical@x` pairs, tolerant grammar
  like `DIAL_IN_LABELS`) lets several sign-in addresses resolve to ONE
  identity: `resolveUser_` canonicalizes the address (via
  `canonicalizeEmail_`, memoized on the raw property, ≤5 hops to break a
  mis-entered loop) BEFORE the admin/manager lookup, so an alias inherits
  the canonical user's role + departments, and the returned `email` is the
  canonical identity. Unset = pre-Tier-C behavior. Note Gmail dot-normalization
  does NOT cover `john.doe`→`john` (different local parts), so the map is
  explicit + admin-curated (Operator State #36).
- **AGENT role (the FOURTH role) — own numbers + team aggregates, in a
  SEPARATE app.** An `Access Control` row with Role=`agent` + Agent Name
  (exact roster spelling, INV-04; the modal's picker enforces it) resolves —
  ONLY when `AGENT_ROLE_ENABLED='true'`, Operator State #46 — to a
  FAIL-CLOSED shape: `department:null`, `departments:[]`, identity solely in
  `agentDept`/`agentName`, which no pre-agent gate reads. The deny wall is
  ALLOWLISTS, not role-none denylists: `assertDeptAccess_` +
  `escAssertRowAccess_` admit exactly admin|manager (the old checks passed
  unrecognized roles UNPINNED), and `assertManagerOrAdmin_` (Util.gs) guards
  the no-dept-argument surfaces (Overview, YTD trend, all-dept QCD + its
  email, escalations init/badge, getCallJourney) and -- A-1 -- the Inbound /
  Direct / Outbound report resolvers. **A new public endpoint
  must pick its gate from that set — never a bare `role === 'none'` check.**
  Agents deliberately CAN reach `getLatestDataDate(s)` + `reportClientIssue`.
  `doGet` routes agents to `agent.html`/`agentApp.html` (small separate
  template sharing styles.html — NOT the manager client with surfaces
  hidden; `agentApp.html` is named to stay OUT of the `script-*.html`
  fragment glob). Server: `AgentHome.gs` — `getAgentHome` (window KPIs
  reconcile with the manager table via the SAME computeSummary_, INV-05 ATT;
  ordinal-only rank, client-hidden via `AGENT_RANK_SHOW_`; missed
  timestamps + capture-bounded ring/wait via the inbound_calls journey join,
  never guessed) and `getAgentHistory` (12-month INV-29 window, monthly
  INV-25 WEIGHTED ATT — the labeled exception to the reconciliation rule).
  Payloads NEVER carry a teammate identity — pinned in agent-home.test.js
  AND at the rendered page by drive-agent.js (with build-agent.js, blocking
  ci:ui stages). Admin view-as: `?agentPreview=<dept>||<name>` (the Access
  modal's Preview link). Full design + phase history:
  [`docs/agent-role-plan.md`](docs/agent-role-plan.md).
- **Alert Log captures every outcome of every run** -- `sent`,
  `would-send`, `above-threshold`, `no-data`, `no-recipients`,
  `skipped`, `error`, a Notifications test send's `test-sent`
  (Triggered By `test:<admin>`) and the Step 5c reasons' rows (Triggered By
  `reason:<kind>:<runner>`, plus status `quiet`) -- drift and History skip
  both. Preview rows (from the modal's **Preview**
  button) are marked by a `preview:` prefix on the Triggered By
  column and use the `would-send` status (real fires use `sent`).
  Filter on `triggeredBy NOT LIKE 'preview:%'` to scope to real
  runs. The `Sent` boolean is `TRUE` only for `sent` outcomes. A failed
  append marks its rows `logFailed` and the outcome `FAILED-LOG` (ENG-7,
  INV-34). Each run's
  outcome (a throw included) also lands in `ALERTS_LAST(_RESULT)` for the
  Health page's `out-alerts` row, as each digest cadence's does in
  `out-digest-<cadence>` (O-5).
- **Header freshness pill goes amber (`--stale`) past 36h.** The "Data through
  Mon May 19 · 14h ago" badge in `.header-meta` computes hours
  since end-of-day on the most recent date returned by
  `getLatestDataDates` (plural) -- which scans both DQE Historical
  Data and QCD Historical Data and returns the MAX, so the pill
  stays fresh during periods where one source updates without
  the other (e.g. integrated import refreshes QCD before the
  cdr-report safety-net trigger refreshes DQE, or vice versa).
  Past 36h adds the `.is-stale` class and tints AMBER (`--stale`, owner
  2026-09 -- its own token, since `--warn` read as red) -- measured
  with a **WEEKEND/HOLIDAY CREDIT** (24h per non-business day in the gap,
  `freshnessNonBusinessCredit_`), or Friday's data reads as stale every
  Monday morning at ~57h while being the most recent WORKDAY. The Overview
  pipeline banner applies the same credit to the same threshold (it reuses
  `ingestWatchdogNonBusinessCredit_`, which had this from the start --
  OPS-7; the two display surfaces never adopted it). Change one, change
  both: freshness-weekend.test.js pins the banner behaviorally and the
  pill by source tripwire (its staleness lives in the assembled-client
  IIFE, where the rendered gate cannot tell right from wrong-on-Mondays).
  Tunable in `setFreshnessPill_` if 36h becomes too noisy. The dates are
  RE-READ every 5 min while the tab is visible (`refreshLatestDates_`,
  B3/CL-1) so an overnight tab's pill and clamps catch up. Pill
  is hidden until the server returns the latest date so the
  header doesn't show a stale fallback. **Role-tiered prominence
  (owner note):** non-admins get `.freshness-pill--subtle` (quiet
  inline text, no box) -- the loud boxed chip is admin-only; the
  `.is-stale` warn tint still wins for BOTH roles, since stale
  data changes how anyone reads the numbers. The single-source
  `getLatestDataDate` is kept for the My Department From/To
  default (which must snap to DQE specifically -- the agent
  table draws from DQE). **Both read ONE date-column scan, not
  two (F9; the cold-cache backstory + R12-26's dqeEarliest MIN live in
  fix-history):** `Data.gs::sheetScanDqeDateBounds_()` yields
  `{min, max, rows}` from one read, memoized per EXECUTION in
  `DQE_DATE_BOUNDS_MEMO_` (the `DEPT_CONFIG_ROWS_MEMO_` discipline) --
  deliberately NOT cached across requests, so each caller keeps its own
  R8-C2 negative-cache semantics. **Date cells resolve through `rowDateIso_`,
  which memoizes its Date branch per execution (R27)** -- the per-row
  `Utilities.formatDate` was the whole cost of that scan (R27 in fix-history),
  so a new dated-sheet reader must route through it rather than format per
  row (data-parsing.test.js pins the memo).
  **Test-side trap:** a suite that swaps the DQE fixture must reset EVERY
  per-execution DQE memo in its `install()` or it serves the previous test's
  data -- silently, as a wrong number rather than an error. There are now four
  (`DQE_DATE_BOUNDS_MEMO_`, `DQE_SHEET_ROWS_MEMO_`, plus R44's
  `DQE_DATE_COL_MEMO_` / `DQE_EXT_GRID_MEMO_`) and they reset TOGETHER:
  their scope is identical, so no suite legitimately resets only half.
  ENFORCED by cross-file-pins' "R40: a suite resetting one per-execution DQE
  memo resets the whole family" (R40 in fix-history). A third memo over this
  sheet joins `DQE_EXEC_MEMOS`. Since F39 the harness itself restores every
  `var *MEMO*` global on each `h.call` (`h.inExecution` scopes a multi-call
  memo test -- tests/README.md rule 3).
- **Count badges must be idempotent, not append-only (F10).**
  `escApplyBadge_(counts)` (script-2-chrome) updates the escalations nav badge
  IN PLACE, REMOVES it at zero, and hides + empties the Overview strip;
  `escLoad_` calls `loadEscBadge_()` on every list load (every mutation
  reloads the list, so the badge follows every change) and `applyViewAs_`
  calls it on every preview enter/exit so the strip re-scopes (C1-4).
  **It fetches `getEscalationsBadge()` fresh rather than deriving
  from the list's `meta.statusCounts`** -- the list can be filtered
  to one dept (admin pick / view-as) while the badge is viewer-FULL
  scope, so deriving it would undercount. Any new count badge should
  follow this shape; `drive-smoke.js` pins that the badge never
  duplicates across reloads.
- **QCD Historical Data col D holds raw queue names, NOT dept
  names.** Real values are queue identifiers like
  `A_Q_CustomerSuccess` (CSR's queue in this install) /
  `A_Q_Sales` / `Backup CSR` / etc. -- the canonical spellings
  vary per install, so always check col D in recent rows to see
  what the import pipeline actually wrote.
  The legacy `dqe-report/DQEdashboard.js::buildTable4`
  filters with `r.callQueue === ctx.deptName` and looks like a
  reference -- it's misleading; live values don't match dashboard
  dept headers. To filter QCD rows for a dashboard dept, read the
  effective queue list via `getDeptQcdQueues_(dept)` (DeptConfig.gs)
  -- NOT the raw `Config.gs::DEPT_QCD_QUEUES[dept]` constant, which
  is now only the seed default beneath the admin-authored `Dept
  Config` sheet (INV-54). A dept with no effective queues renders the
  "No queues mapped" hint in Insights Queue health and no Overview QCD
  chips. New depts producing QCD data require either a `Dept Config`
  row (no redeploy, via the admin Dept Config modal) or a
  `DEPT_QCD_QUEUES` constant entry before the dashboard surfaces them.
- **`uniqueParentCalls` (DQE col E) is window-scoped.** Computed from
  `windowLegs` (same 6:30 AM – 3:00 PM PST work window as
  Rung/Missed/Answered). Changed from all-day scope to maintain
  consistency across all agent-level counts.
- **Shared utility functions live in `Util.gs`.** `assertAdmin_`,
  `formatSecondsHms_`, `generateMonthList_`, `round1_`,
  `escapeHtmlServer_`, `buildTeamInsights_`,
  `computeActiveAgentsInRange_`, `assertDeptAccess_` (the shared
  none/manager/admin per-dept report authorization gate, used by every
  per-dept report endpoint), `computeTrendStartDate_` (the INV-29 shared
  trend-window helper), `logReportUsage_` (the INV-01 telemetry
  carve-out), and -- since S5 -- the holiday layer
  (`parseSkipDateRanges_` / `isDateInSkipRanges_` moved here from
  Alerts.gs, plus `getCompanyHolidayRanges_` / `isCompanyHoliday_` /
  `prevBusinessDayIso_` reading the `Company Holidays` SHEET first
  then its last-good copy on a failed read (ENG-8), and the
  `COMPANY_HOLIDAYS` Script Property only as the final fallback --
  H1: the sheet WINS once it holds one active range, never a union,
  so the external reader that only sees the sheet (team-tools,
  Operator State #68) cannot be shown a calendar the dashboard is
  not using; `util.test.js` pins the precedence, the failed-read
  fallback and the spreadsheet-tz handling of a coerced Dates cell)
  were consolidated from their
  original host files (Alerts.gs, IndividualReport.gs,
  PerformanceReport.gs). `classifyAbandonedCell_` (the read-side guard
  that excludes coerced/lost abandoned AD/AF cells from the Missed Calls
  report's counts -- see the number-coercion gotcha above) also lives
  here. `readSourceCacheTag_` (the combined DQE+QCD read-source cache-key
  suffix -- `getDqeReadSource_()` + `getQcdReadSource_()` joined as
  `<dqe>-<qcd>`; consumed by the QCD-embedding caches per INV-30's CORE-3
  note) lives here too. Put new shared helpers here; the implicit
  cross-file dependencies via Apps Script's global scope are now
  explicit in one file.
- **CDN scripts carry SRI integrity hashes.** `dashboard.html`
  loads Chart.js, chartjs-plugin-datalabels, and html2canvas-pro
  (the maintained fork -- plain html2canvas 1.4.1 can't parse the
  oklch() tokens the Phase A redesign serves, which silently broke
  every copy/email/print export; the fork keeps the `html2canvas`
  global) with
  `integrity="sha384-..."` + `crossorigin="anonymous"`. When
  upgrading a library version, recompute the hash:
  `curl -s <URL> | openssl dgst -sha384 -binary | openssl base64 -A`.
  A mismatched hash blocks the script from loading entirely.
  **EXCEPTION (intentional):** the `chartjs-plugin-datalabels` tag
  currently has **NO** `integrity` -- its prior bare-package-URL +
  hash combo was failing the SRI check, so the browser silently
  blocked the plugin and data labels didn't work on ANY chart. It's
  now pinned to the explicit `/dist/chartjs-plugin-datalabels.min.js`
  with SRI omitted (Option A). To restore SRI, recompute the hash for
  that exact file and add `integrity` + `crossorigin` back.
- **`TARGET_SS_ID` in CDR Import is read from Script Properties**,
  not hardcoded. `getTargetSsId_()` reads it on every call and
  falls back to a hardcoded ID if unset. Set `TARGET_SS_ID` in
  the CDR Import project's Script Properties to point at the CDR
  Report spreadsheet.
- **The Neon mirror + read-back layer lives in
  [`docs/neon-layer.md`](docs/neon-layer.md). READ IT before touching
  `neonWrite.js` / `NeonMirror.js` / `NeonRead.gs` / `NeonKeepWarm.gs`, any
  `Jdbc.getConnection` callsite, or any DQE reader.** Eight bullets moved
  there in the 2026-09-18 split because they describe how ONE subsystem is
  built rather than a trap that bites unrelated work; the file is
  authoritative, this is the index: the probed-connection contract
  (`getReachableNeonConn_`, and the dashboard's per-execution down-memo) ·
  the six WRITE-DISCIPLINE rules (the per-run phone-hash memo, inline-literal
  size-packed VALUES committed ONCE, one probed connection per writer,
  authoritative per-date replace and which callers may NOT pass it, the
  `CDR_PHONES_MIRROR` gate, DDL in autocommit before the transaction) · the
  flag-gated DQE READ-BACK (`DQE_READ_SOURCE`, the `json_agg` rule, the
  LM2 reachable-but-empty semantics, the parity GATE) · OUTAGE mode and its
  three degradation tiers, plus the R43 all-dept budget and what
  `meta.partial` obliges a consumer to do · keep-warm · the deferred mirror
  (`NEON_MIRROR_MODE`) · the bulk rebuild's `skipNeon` + its BM-1
  end-pass (the run mirrors its own dates) · the daily toast's mirror-status segment.
  **Two rules stayed HERE, because each bites from OUTSIDE that subsystem:**
  (1) **NEVER put `connectTimeout` / `socketTimeout` / `loginTimeout` on a
  Neon JDBC URL.** Apps Script's JDBC service REJECTS them ("The following
  connection properties are unsupported: …"), so instead of bounding a hang
  they make EVERY connection fail instantly, in every project at once
  (incident: docs/known-issues.md). Bound STATEMENTS with
  `stmt.setQueryTimeout(seconds)` instead -- the platform supports that.
  `cross-file-pins.test.js` pins their ABSENCE across all five builders and
  sweeps for unlisted `Jdbc.getConnection` callsites. **The hanging-connect
  problem is therefore still OPEN**: a connect that hangs can burn the
  execution ceiling (#70), whose kill SKIPS catch blocks, so none of the
  designed fallbacks run.
  (2) **ALL DQE readers are cut over to the DAL, and a NEW DQE reader must be
  cut over in the SAME commit** -- an uncut one is invisible until the sheet
  ages out from under it, and prose could not keep that claim true (B-2, the
  silently-dead alerts): `cross-file-pins.test.js` fails CI if a dashboard
  `.gs` references `SHEETS.HISTORICAL` without `neonFetchDqeRows_`, unless it
  is on the documented `DQE_SHEET_ONLY_ALLOWED` list. **#81: the same reader
  must call `applyExceptionDays_` beside its `applyQueueSplitToRows_`** (queue
  data: `readQcdGrid_` filters; `{raw:true}` only on the listed readers) --
  cross-file-pins' #81 sweep fails it otherwise (Operator State #81).
- **Force-path data-loss guard convention (M2 generalized).** A FORCE
  re-import DELETES a date's rows for EVERY historical sheet (CDR / QPath /
  QCD / CSR / DQE) before rebuilding (`processNewImport`'s `if (force)`
  block). If a rebuild then produces ZERO rows for a sheet, that date's data
  for it is GONE silently -- the `if (count > 0)` write blocks have no else.
  **The rule: a force-path writer that produces fewer rows than it deleted
  must SURFACE it, never silently return.** Two implementations: (a) the
  authoritative DQE source THROWS -- `buildDQEHistoricalData`'s
  `refuseIfForce_` (M2), gated on `opts.force`, routing into the daily
  caller's `:DQE` failure row + `notifyDqeBuildFailure_` email; (b) the other
  dashboard-read force-path writer, QCD, uses the lighter shared
  `guardForceRebuildLoss_(targetSS, step, dateObj, force, wroteCount)`
  (autoImport.js): on `force && wroteCount===0` it logs a `<step>` FAILURE
  Pipeline Health row (no throw, so the already-written sheets stand), which
  the System Health **"Recent pipeline step failures"** row + the Alerts
  Pipeline Health panel both surface. **QCD and CSR Transfer are both
  guarded** (S2-2), on BOTH paths: the daily
  writes (`processIntegratedHistory:QCD`/`:CSR`) and, since P8, the bulk
  queue (`bulkBackfill:QCD`/`:CSR`, counted at `queueToPendingArchive`).
  **P26: every guard -- `refuseIfForce_`'s `opts.force` included -- fires
  only when force AND that sheet's date rows were ACTUALLY deleted** (the
  caller's per-sheet `forceDeleted` capture; for QCD, only when those rows
  carried a call -- WK-1, `qcdDateRowsWithCalls_`, so a weekend's 48 zero rows
  never alarm), so an always-force Manual
  Export of a first-time light day is a legitimate rows:0, never a false
  "data may be lost" alarm. **CDR is guarded too (CR-9: its live reader is
  cdr-report's Custom Report Builder); Q Path has NO reader and is left
  unguarded on purpose** (INV-52 lists every reader).
  **When a historical sheet gains its
  first reader, add its force-path guard in the same commit** --
  the guard list is keyed on "is this sheet read", and that property
  changes over time. A NON-force empty rebuild is a legitimate no-op (F5) and
  is never flagged. New force-path writers that delete-then-rebuild must call
  one of these. The delete itself (`deleteHistoricalRowsForDate`) reads only
  the date column and removes matching rows as contiguous BLOCKS, re-padded
  to the prior `getMaxRows` (R38; `force-delete-rows.test.js` pins the match,
  count and post-state) -- never rewrite the whole sheet again. **P-3/I-6/P-1 (ordering):** `processNewImport` runs every
  delete-independent step -- source validation ("Source sheet empty." throw),
  the three compute stages (`calculateMetricsInMemory` / `calcQcdReport` /
  `calcCsrReport`), the Raw Data staging rewrite and both output-sheet writes
  -- BEFORE the force-delete, so any of them throwing is a no-op
  (`csr-transfer.test.js` pins the order); so does PIPE-3's tab-date check
  (`assertSourceDateMatchesTab_`: the tab's date must be the source's most
  common call date, or nothing is deleted or written). New force-path
  writers must keep source validation and every delete-independent write ahead of
  any delete. Pinned by `csr-transfer.test.js` (the helper) + `pipeline-build.test.js` (M2).
  **RB (2026-11-09):** the QCD guard counts rows that CARRY A CALL (its
  engine always emits 48 rows); the CSR header-order refusal runs before the
  delete and keeps the date's rows; a bulk date whose DQE / Direct rebuild
  failed returns `PARTIAL` and logs the failure-only `bulkBackfill:DQE-guard`
  / `:Direct-guard` step (`rebuild-report-truth.test.js`). **CAP-3:** before
  all of it, `assertSourceLayout_` refuses a source whose columns moved
  (presence rules on cols C / F / X / Z; `capture-rules.test.js`).
- **System Health "Recent pipeline step failures" is the single trustworthy
  pipeline signal.** `SystemHealth.gs::getSystemHealth` scans the last
  `HEALTH_PIPELINE_SCAN_ROWS`=250 Pipeline Health rows -- never NARROWER
  than the Overview banner's window (LM1), and its OK text states the window
  measured. It flags a step ONLY when its MOST RECENT outcome is `failure`
  (failed-then-recovered is not flagged -- the OPS-8/M1 rule). The
  FAILURE-ONLY names (INV-44 lists them; `HEALTH_FAILURE_ONLY_STEPS_`) never
  log a success row, so a failure older than `HEALTH_FAILURE_ONLY_MAX_AGE_MS_`
  (4 days) is named in the hint, not flagged (O-3/C2-5; a recurring one stays
  red). The engine outcome rows (`*_LAST`) also warn STALE when an ARMED engine
  has not recorded past its allowance (O-4) -- a killed run records nothing.
  This page is the PULL view; the **Pipeline-failure watchdog**
  (`PipelineWatch.gs`, #32) PUSHES the same failure rows to admins by email
  (except the two quiet kinds #32 names).
  Four other sections share the page, each with its own operator
  item: **"Report usage (last 30 days)"** (`computeReportUsageSummary_`; a
  bounded tail read, cap 5000); **`SmokeCheck.gs::runLiveSmoke`** (editor-run,
  admin-gated sweep of seven live READ PATHS -- sheet, latest date, summary,
  Missed, Insights, all-dept QCD, Neon; it emails admins + stamps
  `SMOKE_LAST*`, no data writes; **run it after every deploy**, then walk the client-side
  Regression Scenarios by hand); **`runNeonCoverageCheck`** (NeonCoverage.gs,
  Op State #35; a not-yet-created table is a clean SKIP via
  `ncMissingTableError_`); **`runSheetCoverageCheck`** (SheetCoverage.gs, Op
  State #52). The watchdog and those three tools store
  an OPS-8 prefix-coded outcome in their `*_LAST(_RESULT)` properties, classified
  by the ONE table `healthOutcomeIsBad_` / `HEALTH_BAD_PREFIXES_` (O-9: a new
  bad prefix goes there, nowhere else). Pinned by `system-health.test.js` /
  `smoke-check.test.js` / `neon-coverage.test.js` / `sheet-coverage.test.js`. **Four CAPACITY rows sit
  alongside them** -- Neon read volume MTD (`NEON_EGRESS_BUDGET_MB`, #47),
  email quota, Neon STORAGE by table (`NEON_STORAGE_CAP_MB`, #57) and the
  Script Properties store's 500 KB quota (`props-store`, PROPS-1, #53) --
  because all four fail SILENTLY and look healthy to every other probe. Both
  Neon figures are FLOORS (#47 / #57 say why), and a DELETE never moves the
  storage one (#57 has the reclaim runbook). Each ranks its top
  spenders: EVERY dashboard Neon read is metered with a surface label
  (`neonNoteEgress_`; OD-3 sweep `neon-egress-coverage.test.js` + the EA-1
  label pin; unlabeled folds into `other`); `neonStorageVerdict_` names the
  top 5 tables (neon-retention.test.js). Every other row is described in its Operator State item
  (`build-stamp` / `deploy-currency` #2, `retention-risk` #40/#43, `workbook-cells` #62,
  `backup-scrub` #28, `fallback-inbound` / `fallback-outbound` #49/#50, `queue-unmapped` #41,
  `percall-ledger` #35, `rule-register` #96, the Release readiness section #63/#95, ...).
  **Install readiness: a trigger being
  installed does NOT mean its engine runs.** Eight engines gate their handler
  BODY on an `*_ENABLED` Script Property (`NEON_KEEPWARM`, `INGEST_WATCHDOG`,
  `PIPELINE_WATCH`, `QUEUE_REPORT`, `DQE_SILENCE_WATCH`, `COACHING_DELIVERY`,
  `SHEET_COVERAGE`, `NEON_RETENTION`), so a trigger installed with the flag off
  fires on schedule and returns immediately. `svc()` takes an optional
  `flagProp` and flags
  BOTH mismatch directions ("installed but DISABLED -- every run is a no-op" /
  "NO trigger installed but flag=true -- it never runs"), plus a single
  `trg-readiness` verdict row ("N armed, K need attention"). A new
  flag-gated engine must pass its `flagProp` to `svc()` or it inherits the
  old blind spot.
- **Client-error beacon + usage-telemetry scope (R19).** Uncaught client
  errors (`window` error/unhandledrejection listeners in script-1-core,
  installed for EVERY signed-in user — the dev overlay's capture is
  admin-only and page-local) and the top-level load failures
  (Overview / My Department / Insights / Escalations init + list, the boot
  latest-date read) report to
  `SystemHealth.gs::reportClientIssue`, which emails the admins
  immediately. Bounded at BOTH ends — client: once per error signature per
  session, max 6/session, and `reportClientIssue_` must never throw;
  server: one email per signature per 30 min + `CLIENT_ISSUE_WINDOW_CAP_`
  (=15) emails per FIXED 6 h CacheService window (stamped at its first email; counters expire with it, ENG-5) and `CLIENT_ISSUE_USER_CAP_`
  (=5) per signed-in user per 6h (AC-6), with throttled reports
  still Logger.logged. Its check-then-count runs inside `withQuotaGuardLock_`
  (Config.gs, HDN-2), as does `assertReportEmailThrottle_` -- a new
  count-based guard goes inside it too (`app-email.test.js`,
  `system-health.test.js`). Public but INV-01-clean (email + cache only, no
  sheet write). **A new top-level page loader's failure handler should call
  `reportClientIssue_('load-failure', ...)`** — drill/panel fetches with
  their own visible error states should not (noise). Usage-telemetry scope
  rules: `overview` rows mean DELIBERATE landings (the 5-min auto-refresh
  and the banner Retry pass `auto:true` and are not logged); `escalations`
  rows mean page ENTRY (only setPage's `escLoad_(true)` passes the
  `pageView` flag — filter/refresh/post-mutation reloads don't). The Health
  page's usage section carries a collapsed "User activity (last 30 days)"
  per-user rollup (`REPORT_USAGE_USER_CAP_`=40, busiest-first, top-3 report
  digest, role as of last-seen row). **Live presence (rollout timing):**
  both clients (script-1-core + agentApp) heartbeat
  `SystemHealth.gs::recordPresence` on load and every ~2.5 min while the
  tab is VISIBLE; the map lives ONLY in CacheService (`presence:v1`, prune
  15 min, "active" ≤ ~6 min, cap 100 -- lossy no-lock read-modify-write,
  next beat heals) and renders as the Health page's FIRST section, "Active
  now", so the admin can time a redeploy around live sessions. Any
  signed-in role beats (agents included; role `none` rejected -- the
  reportClientIssue gate class). A new client surface needs no wiring --
  the beat reads `data-page`; harness mocks live in build-harness.js AND
  build-agent.js. Pinned by system-health.test.js. **The beat's return also
  carries the serving deployment's E3 build stamp**: both clients compare it
  to the load-time `window.__BUILD_STAMP__` and on mismatch show a one-time
  dismissible `.update-notice` ("new version -- refresh when convenient") --
  a redeploy under an open tab surfaces within one beat, never a forced
  reload. Suppressed when either side is empty, so it detects only
  deploy.sh-stamped deploys (consecutive bare `clasp push` deploys are
  indistinguishable -- both ship the placeholder). ENFORCED:
  html-include-structure.test.js pins the 4-piece wiring (both template
  injections + both success handlers); system-health.test.js pins the stamp
  return.
## Key Design Decisions

- **Web app deploys as "Execute as: Me"** with **"Access: Anyone within
  domain"**. The script runs with the deployer's spreadsheet permissions,
  so managers never get direct access to CDR Report. Read-only safety
  relies on the trailing-underscore convention plus auth re-resolution
  inside every public function (`getLatestDataDate`/`getLatestDataDates` carry a signed-in gate since CORE-1/DEEP-1 -- the F-28 commit message had claimed that gate without implementing it).
  **Pages are served `XFrameOptionsMode.DEFAULT` (SEC-5, owner: nothing
  embeds the app)** -- ALLOWALL let any site frame it for a signed-in admin
  (clickjacking the write paths); re-enable only for a real embedding use
  case. Pinned by `cross-file-pins.test.js`. **Every DQE/QCD report RPC caps
  its client window (SEC-1, `assertReportRangeCap_`: 731 days, 366 for the
  agent app)** -- an uncapped `from` defeated the cache and read all history
  (the R24 transfer-cap class); a new report RPC joins the cross-file-pins list
  and declares its contract in `reader-contracts.test.js` (ST2: cap, exception days,
  include switch, journey horizon, cache tier -- its completeness test fails otherwise).
- **`SPREADSHEET_ID` lives in Script Properties**, not in code. Lets dev
  and prod copies of the dashboard run from the same source without
  edits.
- **Per-project gitignored `.clasp.json`**. Each developer keeps their own
  `scriptId` locally; pulls never conflict on it. Template at
  `.clasp.example.json`.
- **CacheService tiers**: 6 h (`REPORT_CACHE_TTL_SECONDS` -- R24: raised
  from 30 min when the Neon monthly TRANSFER cap blew; every cached serve is
  a Neon fetch avoided) on the heavy per-(dept,range) aggregations (My
  Department `summary`, `companyOverview`, `individual`, `individual_active`,
  `insights`, `missed`, `direct`, `inbound`). Safe at 6 h because every one
  of those keys now carries `reportFreshnessTag_()` (Util.gs -- the latest
  DQE date, itself on the 5-min tier), so the morning ingest MINTS NEW KEYS
  within minutes instead of waiting out the TTL; a new heavy report key MUST
  join that tag or it inherits the stale-morning bug the tag exists to
  prevent -- every 6 h key carries an anchor
  (the tag, `neonAgentExts:v1` included, or a documented equivalent like
  `agentHist:v1`'s embedded latest date; the B1-B5 late-joiner story is in fix-history), ENFORCED (S3):
  cache-version-sync's ANCHOR_SPECS classifies every prefix and fails when
  a tag-anchored file stops calling `reportFreshnessTag_()`. A key that
  EMBEDS queue data (`summary`, `insights`, `companyOverview`,
  `overviewChartYtd`) also carries `':q' + qcdFreshnessTag_()` (DATA-6, F4)
  and skips its put on `qcdSnapshotReadFailed_()` (ST1: cache-version-sync). **6 h (`QCD_ALLDEPT_CACHE_TTL_SECONDS`,
  CacheService's max) on the all-departments Daily Queue Report
  (`qcdAll:`)** -- keyed on the latest QCD date (`qcdAllFreshnessAnchor_`,
  D-1) and never caching an EMPTY payload, so a pre-ingest request cannot pin
  a blank report; a mid-day force re-import's corrections can still lag up to
  6h (the anchor moves only when the latest date does; the CacheWarm warm is
  freshness-guarded); 5 min (`CACHE_TTL_SECONDS`) on the freshness-sensitive
  `latestDate` / `latestDates` lookups so the morning ingest surfaces
  promptly; 60 sec on auth lookups (`AUTH_CACHE_TTL_SECONDS`); **10 min
  (`DEGRADED_CACHE_TTL_SECONDS`, GCA) for a payload right to SERVE but known
  short** (a failed Neon side-read, per-call tables behind the DQE anchor) --
  never uncached (`gate-cache-anchors.test.js`). The tradeoff
  of the 6 h tier: ad-hoc admin corrections (orphan renames, DQE rebuilds,
  a mid-day force re-import) can lag up to 6 h in cached views not
  explicitly busted on write (Orphan Fix + Dept Config save bust their own
  init blobs and the Overview key ONLY -- `summary`/`missed`/`insights`/
  `individual`/`qcdAll` carry no config dimension, so a queue-mapping edit
  reaches those surfaces when the freshness tag moves or the TTL expires;
  the freshness tag busts only when the LATEST date moves or the #81 exception-day list changes). Each report file owns its own versioned
  cache prefix; bump the relevant version on any aggregation-rule change
  (cache-version-sync's S2 sweep fails on an unregistered prefix). See INV-30 for current versions. **Admin-modal init blobs are
  cached too (Batch 1):** the Outlier Fix + Dept Config init payloads
  (`orphanFix:init:v2` in OrphanFix.gs, `deptConfig:init:v1` in DeptConfig.gs)
  each scan sheets / Neon on every open, so they cache under
  `REPORT_CACHE_TTL_SECONDS` and are busted on EVERY write via
  `bustOrphanFixCache_()` / `dcBustCaches_()` -- admin-only surfaces, so the
  shared script cache is safe (no per-viewer personalization).
  **`deptExts:v1` (R45) rides the same tier for a NON-report value** -- the
  derived per-dept queue-ext set, the all-history scan a windowed span cannot
  bound. Its key carries the freshness tag AND a `hashAgents_` of the dept
  ROSTER, because the tag does not move when the roster is edited and a stale
  ext set silently changes which floaters are recognized (INV-53). Only the
  SET is cached; the grid is ~64k cells, past the per-value cap. For the same
  reason every report key that lists roster agents carries the roster hash as
  a SUFFIX (the CORE-3 pattern, no version bump; D-7, DL-5, DATA-1/2/3/10),
  and a combined `summary` hashes EVERY dept it shows (`rosterSetHash_` /
  `rosterAllDeptsHash_`, Data.gs; pinned per key by `cache-key.test.js`).
- **Sub-queue combined view on My Department (Phase 1).** A parent dept
  (Sales / CSR / Power) always renders the COMBINED table, grouped per dept,
  with each group's heading row as its collapse toggle; the three-way scope
  switcher it replaced is retired (control, collapse state and per-sub-queue
  missed-calls button: `docs/client-ui-conventions.md`). Depts with no
  sub-queues get no control and no behavior change. **The client no longer sends `subScope`, but the SERVER
  still honors it** -- it drives the CSV's Department column and the combined
  default -- so don't "restore" it or hardcode that default in a second
  place. `subScope` is a cache-key
  dimension (`summary:v29`); `cdr.dept.subscope` is swept on boot (`sweepOrphanPrefs_`).
  **Combined means grouped, never merged:**
  rows carry `dept`, each dept gets a `subq-group-head` subheader and its OWN
  subtotal row from `deptGroups`, and the grand total is labelled -- so the
  familiar own-dept figure stays on screen and every number reconciles against
  that dept's own view. Team averages / benchmark tints stay PER-DEPT.
  **CROSSOVER AGENTS are the one exception to "every number reconciles"
  (sub-queue Phase 0).** A DQE row is keyed on (date, agent) with NO queue
  dimension, so an agent on TWO depts' rosters is returned by BOTH depts'
  `computeSummary_` calls carrying the SAME whole-day figures -- two rows,
  counted TWICE in the grand total.
  `combineSummaries_` now SUBTRACTS each repeat appearance whose figures
  MATCH the first (a correction pass over the untouched accumulation, so a
  no-crossover combine is byte-identical BY CONSTRUCTION; L7: a
  changeover-mixed repeat with DIFFERENT figures is left summed -- fail
  open; NUM-7: a repeat that differs only by a one-dept exception day is
  still dropped) and ships `totals.crossoverAgentCount`. Per-dept subtotals
  stay UN-deduped on purpose -- each must still equal that dept's own view --
  so **the grand total can now be LESS than the sum of the subtotals**, and
  both the totals-row caption and the CSV total row say why (an unexplained
  shortfall would read as a bug). The three DURATION means are deliberately NOT
  deduped (a mean weighting one agent twice stays in range).
  Server side is `combineSummaries_` calling `computeSummary_` once per
  dept: every INV-02/04/05/23/53 + S35 + E5 rule inside that function is
  untouched, and its duration means are weighted by each dept's NON-ZERO
  count for that duration (D-3; never a mean of means). **`qcd` is the PRIMARY dept's only** -- `queuesForDept_`
  already rolls sub-queue queues into a parent's QCD snapshot, so merging
  it would double-count. **Phase 3:** the missed section shows ONE
  dept and does NOT merge (a parent's queue-only abandoned section already
  covers its sub-queues' queues -- merging would double-count, the
  QCD-snapshot trap); Escalations needed no change (`getEscalations` scopes
  by the Phase-0-widened `user.departments`).
  **The CLIENT side -- the relationship bar, grouped rows and subtotals,
  the IR/Insights picker groups, the combined CSV, the missed section's
  scope -- is in
  [`docs/client-ui-conventions.md`](docs/client-ui-conventions.md); read it
  before touching `script.html`.** Three of its rules are load-bearing
  server-side: a CHILD dept gets an upward pointer only (one level);
  **one report run is ONE department** (`subqPickerScope_` REFUSES a
  selection spanning depts -- the team average is per-dept, INV-25/27; fed
  by `computeSubQueuePickerGroups_`, deliberately separate from
  `computeActiveAgentsInRange_` so its pinned `{agents, floaters}` shape
  and INV-53 gate stay untouched); and the combined CSV's leading
  `Department` column appears ONLY when more than one dept is shown, so a
  single-dept export stays byte-identical. Insights' report body is NOT
  scope-switched (`.cycle/blocks/61-*`). See also
  [`docs/sub-queue-split-plan.md`](docs/sub-queue-split-plan.md).
- **Queue-split narrowing (Phase 2) is GATED OFF by default (S2-0).**
  `applyQueueSplitToRows_` (Data.gs) narrows each source row to the dept's
  OWN queues -- matched case-insensitively against `inboundQueuesForDept_`,
  the raw-name union -- BEFORE `computeSummary_`'s aggregation loop, so E5,
  INV-53, diagnostics and the totals inherit it unchanged. **Read the gate
  before reasoning about any dept's numbers:** the narrowing runs only when
  the `QUEUE_SPLIT_SCOPE` Script Property is `dept` (unset/anything else =
  `off`, the default). Every DQE reader narrows through this ONE helper --
  Missed (counts + the K..AC timeline via per-queue `mt`), IR, Insights,
  Overview (tiles/trends; the company HERO stays all-queue on purpose),
  Alerts, digests, the agent app -- so the flip is one property per
  Operator State #42's checklist (audit first); the gate lives INSIDE the
  function so adopters inherit it, and the scope joins every narrowed
  surface's cache key as a suffix (the CORE-3 pattern) so a flip can't
  serve the other mode's payload for the TTL. It **FAILS OPEN four ways**
  (showing a dept ZERO calls is worse than too many): no mapped queues, a
  row with no split, unparseable JSON -- and (B-1, assessed per WINDOW,
  never per row, over the dept's ROSTER rows only so every caller reaches
  the same verdict -- DATA-1, `queue-split.test.js`) a whole window whose
  mapped queues match NONE of the splits' RAW queue names, which is a CONFIGURATION fault (the
  canonical-vs-raw name bridge is the admin-populated "Inbound queue
  aliases" column, and nothing verifies it is complete -- fix-history B-1
  has the mechanism; a reader whose fetch spans more than it shows names
  the verdict's span, `verdictFromIso` -- the Overview tile (NUM-4), My
  Department, IR, Insights, the agent app (VS-1), `manager-numbers.test.js`). A PARTIAL mismatch keeps its narrowing and reports
  the dropped queue (`meta.queueSplitUnmatched`); each row carries
  `queueScoped`. `avgAbdWait`/`csrAvgAbdWait` are NOT narrowed (the
  pipeline stamps one per-DAY value on every row), nor are the AD-derived
  abandoned-call counts (ids carry no queue identity; L6 drops only the
  ambiguous AF↔AD pairings so a narrowed ring never drills a wrong call). **Phase 2 INVERTS the
  Phase 0 rule:** a `queueScoped` row is never de-duplicated -- two
  narrowed rows PARTITION the agent's day, so summing is correct and
  subtracting would under-count -- EXCEPT against a dept whose whole window
  fell open (B-1) or that has no mapped queues (NUM-8): that row is the
  all-queue superset, so the narrowed slice is subtracted (DATA-8,
  `queue-split.test.js`, `manager-numbers.test.js`). The relationship bar + `subqSplitChip_`
  are HIDDEN (Round-16 owner; `SUBQ_BAR_HIDDEN_`); the B-1 mismatch signal
  is `auditQueueSplitAttribution()` (Operator State #41).
- **Scope is locked to `roster` (Phase 14/15 roster-only flip).** Both public
  RPCs hardcode `scope = 'roster'` -- `Data.gs::getDepartmentSummary` (the My
  Department agent table) and `MissedCallsReport.gs::getMissedCallsReport` (the
  per-agent missed-call timelines) -- so both list ONLY the dept's
  `DO NOT EDIT!` roster agents and QUEUE-chipped floaters never appear there.
  **The reason matters if you are tempted to widen it back:** in production the
  shared-queue-overlap match proved to be mostly FALSE POSITIVES (agents who
  never actually handled the dept's calls), and genuine cross-dept assist is
  rare. The `roster | queue | both` segmented control that once exposed this
  was retired in the redesign cleanup. **The Missed
  report's queue-only ABANDONED section is scope-independent** --
  queue-sentinel rows bypass roster matching entirely (INV-23), so
  genuinely-abandoned no-ring queue calls still surface; since R6
  a sentinel is included when its queue NAME is in the dept's queue
  set (case-insensitive) -- NOT via shared-extension overlap, which
  leaked other depts' queues onto the card. Since the R8-1 name-space
  fix that set is the INBOUND union
  (`inboundQueuesForDept_` = `queuesForDept_` + the Dept Config
  "Inbound queue aliases" column): sentinel names are RAW
  phone-system queue names (e.g. `A_Q_CSR`), not QCD-canonical ones
  (`A_Q_CustomerSuccess`), so matching `queuesForDept_` alone
  silently dropped every sentinel whose raw name differs from its
  canonical name -- CSR's main queue. A dept with no mapped queues
  (or no queue-only abandons on its own queues in range) renders no
  card; if a queue that used to appear goes missing, map its RAW
  name in Dept Config's "Inbound queue aliases" field (Operator
  State #14 -- the QCD Queues field only accepts canonical names
  seen in QCD col D). **The internal
  `computeSummary_(dept, from, to, scope)` arg is preserved** --
  `Digest.gs::computeDigestStats_` also passes `'roster'`, and
  a caller wanting the legacy floater-inclusive view can still
  pass `'both'`. `scope` is in every cache key, so the flip can't
  serve stale rows.
- **DQE Report Legacy is FROZEN and the migration is COMPLETE.** All four
  legacy reports (Individual / Performance / Compare Ranges / Missed
  Calls) plus the Low Answer Rate Alerts engine are in the dashboard.
  Awaiting decommission of the spreadsheet; meanwhile accepts only
  cleanup deletions.
- **Multi-page architecture: Overview + My Department + Escalations.**
  The dashboard is one HTML doc with top-level `<section>` pages toggled
  by `body[data-page="overview|dept|escalations"]` (the `.page`
  CSS shows only the active one). **Overview is the default landing** for
  every page load; **My Department** is the per-dept agent table;
  **Escalations** (`#/escalations`) is an interactive worklist; **Insights**
  (`#/report/insights`) is an open-inline REGION at the bottom of My
  Department (`#dept-insights-region`, M1 merge + N1 -- renders and
  GENERATES with the dept page via `deptInsightsEnsureLive_`, never on the
  Overview landing; `setPage('insights')` maps there; since R17b it sits
  INSIDE `.dept-layout`'s main column so the two sticky side panels (Queue
  Call Data + Team Rings Data) ride the whole page;
  see docs/insights-merge-plan.md). `setPage(name)` swaps the page, the header kicker/title, and triggers
  that page's load (Overview -> `ovLoad_`; Escalations ->
  `escEnsureInit_`+`escLoad_`). Modals (Help,
  Settings, Individual, Alerts, Orphan Fix, Dept Config) overlay any page;
  there is no standalone Missed Calls modal -- **the My Department page's
  inline missed section IS the Missed Calls report.**
  **Insights has no setup-form step:** it generates WITH the dept page --
  an agent-free whole-dept run (INV-45) over the dept controls' window (the
  page's single date authority -- `insSyncToDeptWindow_` converges the open
  region on date/dept changes; date prefs are gone) -- and editing is the
  dept controls + the "Comparison & agents" popover. The form survives
  HIDDEN as the failure / empty-roster fallback only (`insShowForm`) --
  see docs/insights-merge-plan.md.
  Overview auto-refreshes silently every 5 minutes while active and VISIBLE
  (a hidden tab parks the tick and refreshes on return, B3/CL-3), re-fetching
  from the server cache. **A dept-TILE click SOLOS that dept's line on the
  30-day trend chart; it does NOT navigate** --
  `chartSpotlightTogglePin_(ovChartInstance, dept, additive)`, the same pin-set
  model the chart legend uses (Shift/Cmd/Ctrl-click ADDS to the pinned set; a
  plain click on the lone pinned tile releases it). Pinned tiles carry
  `.ov-tile-soloed`, synced by `ovSyncTilePins_` **guarded to
  `chart === ovChartInstance`** so the QCD chart that reuses these helpers
  isn't cross-contaminated. Navigation to My Department is via a chart POINT
  click (`ovHandlePointClick_` -> `ovRouteToDept_(dept, iso)`; admins, or a
  manager on their own dept's line) or the dept-selector dropdown.
  **`refresh()` only writes the header title when `data-page === 'dept'`**
  so it can't clobber the Overview / Escalations / Insights titles.
- **Sub-queue nesting (NO LONGER Overview-only — see INV-38).**
  `OVERVIEW_PARENT_OF` + the Dept Config `Overview Parent` override shape the
  Overview tile grid AND, since sub-queue Phase 0, manager ACCESS:
  `resolveUser_` expands a manager's assigned depts with their **one-level**
  sub-queues, so a `Sales` manager reaches `PAP` without an Access Control row.
  `user.departments` is the EFFECTIVE list (assigned ∪ children) that every gate
  reads — `assertDeptAccess_`, `escAssertRowAccess_`, `getEscalations` scoping,
  `personalizeOverview_`, and the client selector via `canPickDept_`;
  `user.assignedDepartments` keeps the raw assignment and `user.department` (the
  landing dept) is still the assigned one. **The read side re-validates
  independently of `saveDeptConfig`** — the sheet is hand-editable, Neon is
  backfillable, and the constant is code — dropping self-parent edges, edges
  naming a non-existent dept, and any cyclic edge; it FAILS CLOSED (an
  unreadable map returns the assigned list unchanged). A dept with no children
  is untouched -- every dept but the three seeded parents. **Owner ruling (2026-07): the widening
  is intended** — a parent dept's managers get their child queues' data,
  agent-level included (Operator State #39), so don't treat the seeded
  `PAP`/`Spanish`/`PAK` edges as an accidental grant. **Alerts and Digests are deliberately
  NOT expanded** — they're per-dept subscriptions an admin configured on
  purpose. `OVERVIEW_HIDDEN_DEPTS` is still Overview-only. Adding a sub-queue means: (1) it
  already appears as its own dept everywhere else (it's a real
  column in `DO NOT EDIT!`), and (2) add a row to
  `OVERVIEW_PARENT_OF` keyed on the column-header text
  byte-for-byte. The hero block shows parent + all its children
  together when the viewer is a parent, so the relationship stays
  visible even when the parent is spotlighted.
- **Admin-only Overview surfaces.** `getCompanyOverview()` always
  computes the company-wide aggregate plus admin-only operational
  fields (`pipelineFreshness`, `orphanNag`, `unmappedQcd`) and caches
  them in the shared blob, but `personalizeOverview_` strips all four
  (`companyAggregate`, `pipelineFreshness`, `orphanNag`, `unmappedQcd`)
  on serve for non-admins -- and, while `OUTBOUND_VETTING_GATE_` stands, the
  tiles' outbound line too (`dept.outbound`, `outboundCoverageStart`,
  `outboundPriorWindows`; INV-39) and, with NO release switch, the tiles'
  direct-line row (`dept.direct`, `directCoverageStart`, `directThrough`,
  `directPriorWindows`; OVD-1) -- keeping only the Company chart LINE, copied
  by allowlist into `companyTrendLine` (Step 2 #6). Viewer-personalized fields (`viewerRole`,
  `viewerDept`) are injected per-request so a payload warmed by
  user A still personalizes correctly for user B. Adding a new
  admin-only Overview field means adding it to the strip list
  inside `personalizeOverview_`. **There are now TWO Overview payloads
  carrying admin-only data, with two strips** -- `getOverviewChartTrend`
  (the YTD chart series) is manager-reachable with its own shared cache,
  so it computes once and strips on serve via `ovStripChartTrend_`, on
  every return path. A field added to THAT payload is not covered by
  `personalizeOverview_`; pick the strip that matches the endpoint
  (INV-39 carries both).
- **View-as-Manager (admin preview).** Admins get a "View as"
  control in the header (`initViewAs_`, built only for admins; it
  carries NO `data-admin-only` so it stays visible to switch back).
  Selecting a dept enters a manager preview: `getCompanyOverview(req)`
  honors `req.viewAsDept` — when the caller is an admin and the dept
  is real, it personalizes the payload as a SYNTHETIC manager of that
  dept (reusing `personalizeOverview_`, so `companyAggregate` /
  `pipelineFreshness` / `orphanNag` / `unmappedQcd` are genuinely
  stripped and `viewerRole='manager'`). SAFE — admins are entitled to
  all data, so this only HIDES; non-admin callers + unknown depts are
  ignored (no escalation). Client-side, `body[data-view-as="manager"]`
  drives a single CSS rule that hides every `[data-admin-only]`
  surface (nav tabs, buttons, the three Overview banners), pins +
  disables the dept selector, and tints the control warn so the admin
  knows they're previewing. Since R9-5 the ESCALATIONS page is scoped
  too: `escLoad_` pins the request dept to `viewAsDept_` and hides the
  dept filter while previewing (exiting view-as restores the filter +
  reloads) -- real managers were always pinned SERVER-side in
  `getEscalations`, so this closes the admin-preview parity gap only. The per-viewer Overview SWR cache
  (`cdr.ov.cache.v1`) is BYPASSED while previewing so a manager
  payload never lands under the admin's cache key. No INV-30 bump —
  personalization is post-cache (same as the existing per-viewer
  strip). It's a VISUAL preview: report endpoints still authorize the
  real admin (entitled), so the admin isn't locked out of clicking
  through; the point is to see the manager's layout/content. **Admin-only DETAIL
  inside a shared view** (the exception-day include switch, a raw call-id chip,
  the agent panel's Direct tab) gates on `isAdminView_()` (script-2-chrome: admin
  AND not previewing), never on `USER.role` -- or the preview shows what no
  manager sees (VP-1/VP-2; `client-dead-ends.test.js`).
- **My Department table, Overview banners + shared chrome live in
  [`docs/client-ui-conventions.md`](docs/client-ui-conventions.md) "Moved from
  CLAUDE.md (DX-6)" -- read it before touching those surfaces.** Seven KDD
  bullets moved there verbatim (they describe how a CLIENT surface is built):
  the Overview admin-only banners (Phase B) · the agent-table column model ·
  the Source column + roster-only totals (Phase D) · the Phase E UI surfaces
  (E2/E3/E4/E9) · the My Department export (one grid, CSV + TSV) · draggable
  modals · the Help FAB. The server rules inside them stay pinned where they
  were: INV-39 (the admin-field strip), INV-53 (floaters out of every total),
  INV-06 (the work-window pill mirrors the pipeline constants).
- **Floater-awareness in the agent reports (INV-53 expansion, Phase D+1).**
  The agent-level reports extend the Phase D My Department contract (the
  Performance and Compare Ranges reports carried it too, until both were
  retired; IR and Insights are what remain).
  `Util.gs::computeActiveAgentsInRange_` returns `{agents, floaters}` -- NOT
  the bare `string[]` its name suggests -- with floaters carrying `sourceHomes`
  (the agent's other-dept roster homes, via `buildDeptsByAgent_`); each report's
  init endpoint surfaces `activeFloaters` alongside `activeAgents`. The shared
  picker builder `irBuildAgentListHtml_` renders a third collapsed `<details>`
  group, "Floaters (queue-only)", under Active / No-activity, entries tagged
  with `.ir-agent-floater-chip`. The per-card chip reuses `sourceChipHtml_` (the
  My Dept Source-column helper) but renders **only** when
  `matchedViaQueue && !matchedViaRoster` -- roster agents stay implicit.
  **Security: dropping the roster-only input gate does NOT relax data access.**
  An off-dept name renders only if its rows had queue-overlap with the dept's
  queue extensions (the same path My Dept uses to surface floaters); a crafted
  name with no queue connection produces no rows and falls out of the
  `visibleAgents` filter. **Two implementation details that look like bugs if
  you don't know them:** each report pre-populates `agentMatchedViaRoster` for
  selected roster members BEFORE the row scan, so a zero-call roster pick still
  renders its card; and `sourceHomes` is built lazily, only when the selection
  contains at least one floater. INV-53 is the underlying contract; INV-26 is
  the separate `TEAM_AVG_EXCLUDES` path, which composes with the floater gate
  in IR.

## Operator State Checklist

> **Scope note:** this checklist covers OPERATOR INPUTS — Script Properties you
> set, triggers you install, sheets you create, migrations you run. The code
> also reads back a family of properties it WRITES ITSELF as outcome state
> (`*_LAST`, `*_LAST_RESULT`, `INGEST_WATCHDOG_ALERTED`, `PIPELINE_WATCH_*_MARK`,
> `DIGEST_RUN_MARKER_*`, `QUEUE_REPORT_LAST_SENT`, `CRB_DIAG_COL`, …). Those are
> deliberately NOT listed as items: you never set them, the Health page reads
> them, and clearing one just re-arms its engine. Don't file them as
> undocumented operator state. The COMPLETE classified view of the live store
> (the settings page caps at 50 rows) is the Health page's folded "All Script
> Properties (inventory)" section, backed by `Config.gs::PROP_REGISTRY_` —
> see the registry bullet in Common Gotchas (cdr-import: #70's lister).

The numbered items now live in full in
[`docs/operator-state.md`](docs/operator-state.md) (F8 split). Cited elsewhere
BY NUMBER ("Operator State #38"), so the numbering is stable — retire an item in
place rather than renumbering. **Read the full item before acting on it**; the
index below only tells you which one to open.

When something looks wrong, before assuming a code bug, check:
(**Start at the admin Health view** — Admin ▾ dropdown → Health, route `#/admin/health`,
`SystemHealth.gs` — which renders most of the items below as a live
status table with remediation hints; fall through to the numbered
items for anything it flags or doesn't cover.)

1. Did the daily ingest run? (+ `probeOverviewChartDates()` when a date gap shows despite parity-clean data)
2. Does the deployed VERSION include the latest push? (Manage deployments -> timestamp; the Health `deploy-currency` row flags a project left on older code, G4)
3. Did the user actually have access? (the email match is case-INsensitive -- check the Department cell + Role, and `EMAIL_ALIASES`)
4. Is the cache stale? (per-report prefix, INV-30; 6 h reports w/ freshness tag / 5 min freshness)
5. Were the source-pipeline bugs re-introduced? (spot-check Sonia 2026-03-09: TTT `0:15:03`, ATT `0:03:01`)
6. Was `setup()` re-run after a pull that adds sheets? (admin-gated, idempotent, fifteen sheets -- and it REPUBLISHES the Dashboard Standards sheet, #37)
7. Is `DASHBOARD_URL` set? (alert-email links + every report's "Open in new tab")
8. Are all three trigger families installed? (daily alerts / the integrated DQE build / daily+weekly+monthly digests)
9. Did the latest push add an OAuth SCOPE? (Run any function once in the editor to consent)
10. Does a new `OVERVIEW_PARENT_OF` key match the roster column header byte-for-byte?
11. Pipeline Health sheet -- a long quiet stretch on `autoImport` or any DQE-freshness step
12. Manager digest not delivered -- the eight things to check (incl. the R31 daily freshness gate: `DEFERRED` before noon is waiting on the import, not lost)
13. `ADMIN_EMAILS` Script Property (a new admin who sees no admin features)
14. A dept shows "No queues mapped" / no QCD chips -- map its queues in Dept Config; the same list narrows per-agent numbers under `QUEUE_SPLIT_SCOPE=dept` (#42)
15. `TARGET_SS_ID` in CDR Import must point at the CDR Report spreadsheet
16. `NEON_*` Script Properties in CDR Import (without them, mirror writes silently skip)
17. `HMAC_SECRET` must match across cdr-import, cdr-report AND the dashboard
18. `NEON_*` + `script.external_request` on the DASHBOARD project (orphan-rename-to-Neon)
19. `DQE_READ_SOURCE` -- the DQE read-back switch, its parity GATE, and the gate contract (never flip on `error` or `compared: 0`)
20. Neon keep-warm (optional; only matters once DQE reads are on neon)
21. Report cache warming (optional; `CacheWarm.gs`, must run in the dashboard project)
22. Deferred Neon mirror (optional; `NEON_MIRROR_MODE=deferred` + the mirror trigger, retry cap, step order)
23. Ingest-failure watchdog (optional; PUSHES the staleness signal the banner shows passively)
24. Escalations notification flag + the one-time `backfillEscalationActivity()`
25. `CONFIG_SOURCE` -- Dept + Alert + Digest config source switch (backfill -> compare -> flip)
26. Direct-call history to Neon -- a bulk run copies its own dates since BM-1 (#56); `backfillDirectCallToNeon` is for repairs
27. Company holidays -- the `Company Holidays` SHEET is the source since H1, the `COMPANY_HOLIDAYS` property only its fallback; maintain it yearly (team-tools reads the same tab, #68)
28. Neon backup (optional but recommended; Drive, or the Sheets-workbook fallback when policy blocks the `drive` scope; `restoreNeonBackupFile()`)
29. Retired server files must be deleted in the WEB EDITOR (INV-17) -- now DETECTED by `check-remote-orphans.mjs`
30. `QCD_READ_SOURCE` -- the QCD read-back switch; set `QCD_PARITY_FROM/_TO` before running the gate
31. Automated Daily Call Queue Report email (optional; polls a morning window for readiness)
32. Pipeline-failure watchdog (optional; PUSHES Pipeline Health failures, + the pending-review ping and two aux signals)
33. `DIAL_IN_LABELS` -- names the main dial-in lines in the Inbound report
34. `UI_FLAGS` -- admin toggles that HIDE a UI surface for all viewers
35. Neon coverage check -- per-date sheet-vs-Neon reconciliation + zero-row weekday gaps
36. `EMAIL_ALIASES` -- alias sign-in addresses resolving to one identity (+ the multi-dept manager note)
37. `ANSWER_TARGETS` / `DEPT_ANSWER_TARGETS` / `TRANSFER_TIERS` -- the admin-tunable DISPLAY standards, and the `Dashboard Standards` sheet they publish for team-tools (H2)
38. Diagnosing "a queue's inbound calls are missing" -- the F1/F1b runbook, incl. the ANTI-pattern probe
39. Sub-queue ACCESS widening -- who gains what on deploy, with no admin edit (INV-38)
40. Per-queue split backfill -- cheap inside the 14-day `Call_Legs_*` window, an operator job outside it; nothing is lost for good
41. A dept's totals changed after a re-import -- `auditQueueSplitAttribution()` separates a working de-dup from a queue mapped to no dept
42. `QUEUE_SPLIT_SCOPE` -- the per-dept queue-narrowing switch (default `off`), its flip checklist, and what each mode makes the numbers mean -- `dept` in production (owner, confirmed 2026-10-20)
43. The `Call_Legs_*` retention prune -- install `runRetentionPrune_` and remove any hand-made `deleteOldCDRSheets` trigger; the ~14-day window rests on it; a tab goes only once DQE, Direct and the per-call capture are whole (OFB-4)
44. DQE-silence watchdog -- the queue-active-agents-dark cross-check; `installDqeSilenceWatchTrigger()`, with thresholds + episode semantics in the item
45. Sign-in notifications -- first-sighting + outcome-change emails to admins (incl. DENIED attempts); ON by default, `LOGIN_NOTIFY_ENABLED=false` silences
46. `AGENT_ROLE_ENABLED` -- the agent-role resolution switch (default OFF; when set, an Access Control `agent` row opens the separate agent app -- off, agents get access-denied)
47. `NEON_EGRESS_BUDGET_MB` -- arms the Health page's Neon read-volume gauge with a threshold; the figure is a FLOOR, so under-budget is not headroom
48. `COACHING_DELIVERY_ENABLED` -- the weekly coaching delivery engine (F-e); arm it from Admin ▾ → Coaching; per-dept gates (`COACHING_DEPT_RULES`); the manager email is HELD for admins (Step 5b)
49. Inbound Calls tab export trigger -- keeps the heatmap's and the direct-line callbacks' SHEET FALLBACK fresh, plus the one-time re-exports and the BF-1 ring backfill from stored journeys
50. Outbound Calls tab export trigger -- the keystone that took the Outbound report, the journey drill and Caller Lookup out of Neon-only; seed it while Neon is reachable; both copies are watched on Health and re-sort themselves (#49, OFB-1/2)
51. `AGENT_EMAIL_DOMAINS` (optional) -- extra domains a TYPED agent address may use for an emailed Individual Report; prefer adding the agent to Access Control
52. Sheet coverage check -- business days with ZERO rows in a dashboard-read sheet, the interior gap every other signal misses; needs no Neon, so it works mid-outage
53. Script Properties past the settings page's 50-row cap -- set or clear one from a TEMPORARY editor-run function; the Health inventory is the complete read view
54. Caller Lookup's one-time Neon index (`idx_inbound_calls_caller_hash`) -- create it in the Neon console; nothing auto-creates it
55. The `DO NOT EDIT!` insurance block (cols X-AG) is read by ONE fixed-column reader -- moving it means two constants, a push and a re-sync
56. Reprocessing historical dates -- CDR Tools -> Make a date whole for a date MISSING something (G1), Manual Export per date over the bulk path, the bulk run's own Neon copy (BM-1; `BULK_HOLD_NEON` to check first), the zero-talk post-rebuild scan and the duplicate-merge repair
57. Neon storage cap -- the `CDR_PHONES_MIRROR` write gate, the weekly `NEON_RETENTION_ENABLED` prune, `NEON_STORAGE_CAP_MB`, and the one-time reclaim runbook
58. `EMAIL_BCC` / `ACCESS_WELCOME_EMAIL` / `ALL_DEPT_NOTIFY_OPT_IN` -- the admin-copy rule on every dashboard email, the welcome email a brand-new Access Control grant sends, and which ALL managers get dept-manager email
59. `HR_BACKUP_SS_ID` (cdr-report) -- the repair-backup workbook every bulk `repair*` apply snapshots into first, and the restore procedure
60. After-hours capture (DQE cols AJ/AK) -- verify the 37-wide sheet + Neon columns after the push, then backfill by force re-import; NULL and 0 are different facts
61. Nightly historical sort check -- `HISTORICAL_SORT_ENABLED` (cdr-report) + its ~3 AM trigger, and how to read the Health page’s `historical-sort` row
62. Workbook cell space -- Google counts the ALLOCATED grid against the 10M-cell cap; the `workbook-cells` Health row and the CDR Tools trim, whose refusals matter
63. Outbound report RELEASE runbook (6c) -- RELEASED 2026-12-02 on a clean `ok parity`; the steps (backfill, `runOutboundVettingCheck`, the one-commit flip) stay as the record; walk S46 after the deploy
64. Outbound answer quality -- `probeOutboundAnswerQuality`; CONCLUDED 2026-09-23 (no threshold will be set, #71), kept as a research tool; INCONCLUSIVE is a result, never a reason to guess
65. Outbound INSTANT connects -- `probeOutboundInstantConnects`, the #64 follow-up separating a wrong CONNECTED timestamp from genuinely instant connects
66. QCD vs DQE reconciliation -- `diagnoseQcdVsDqe` (cdr-import), the read-only tool that names the gate which dropped each leg; read its VERDICT first
67. Work-window edge census -- `runWorkWindowCensus` (cdr-import), the read-only PRE-FLIGHT for a window change; read "Would have counted", never the raw leg count
68. External READERS of the CDR Report workbook -- the five tabs team-tools reads; a rename, column move, retention trim or grammar change on one is a TWO-REPO edit
69. `ANSWER_RATE_FORMULA` -- the ONE answer-rate formula for every server surface (DD-2); run `probeAnswerRateFormulas()` before setting it
70. Execution ceiling + the cdr-import time budgets -- measure the ceiling ONCE with the probe, then set `BULK_TIME_LIMIT_MS` / `IC_BACKFILL_TIME_LIMIT_MS`
71. The answer-quality review sample -- CONCLUDED 2026-09-23: no stored field tells a person from a machine; now research-only, its figures never shown in reporting; blinded worksheet, do NOT open the key until every row is labelled
72. Per-call agent-name rewrite (PC-1) -- capture now stores the roster-canonical name; run the cdr-import preview, back up Neon, then the rewrite once after deploy, and again after a new alias override
73. QCD violation-flag repair (QO-2) -- a violation is 4.00% or more; run `previewQcdViolationFlags` then `repairQcdViolationFlags` (cdr-report) once after deploy; dated from 2026-08-01, re-run if Neon was unreachable
74. Outbound source probe (Batch C) -- `probeOutboundSourceAgreement` (dashboard) compares the CDR Historical sheet's placed counts with Neon `outbound_calls`; its verdict picks Batch D's source, never on INCONCLUSIVE/FAILED
75. Internal-call wait, before vs after (WS-1) -- `previewInternalWaitStart` (cdr-import, read-only) logs each internal call's old and new wait; expect SUSPECT 0 and 0 external changes; first run (2026-10-14) clean with 0 changed, so nothing to re-import
76. Brief-threshold probe (UX-2) -- `probeBriefThresholds` (dashboard, read-only) logs what normal looks like for share of answered, queue wait and the monthly answer-rate swing, before any of those brief rows gets a colour
77. `NOTIFY_MANAGER_EDIT` / `NOTIFY_MANAGER_RULES` -- the alert + coaching manager layer (Steps 5a/5b): off by default; while off, managers see nothing and stored values do not apply; flip it from the Notifications modal only once the owner releases it
78. `ALERT_REASON_RULES` -- the admin-trial alert reasons (Step 5c): an agent below X% on each of N workdays, callers not called back within a business day; admins-only email, `reason:` Alert Log rows
79. `probeOutboundCallMix` / `OUTBOUND_MIX_AGENTS` -- read-only: sorts agents' outbound calls into company line / colleague / inbound twin / misdial / redial / external, with sample call ids
80. `diagnoseDirectCallCounting` (cdr-import) -- read-only: sizes what re-importing a pre-D2 date changes (D2 is not retroactive), then re-import per #56
81. Exception days -- the `Exception Days` sheet (Admin ▾ → Exception days): a day left out of every windowed figure (counts too) and named on every report; admin-only include switch; team-tools still counts it
82. Warm-transfer continuations are NOT outbound calls (OBX-1; not retroactive) + `diagnoseOutboundTransfers` (cdr-import, read-only); the number-live test is never a rule (OBX-2)
83. Direct calls are credited to the person 8x8 names on the leg (DCA-1..5; not retroactive) + `diagnoseDirectCallAttribution` (cdr-import, read-only); a reassigned or unlisted extension lands on the orphan list (DCA-6, DCA-7)
84. Transfers / consults to a PERSON on the caller's journey (IXT-1 inbound, OXT-1 outbound; journey-only, not retroactive) + `diagnosePersonTransfers` (cdr-import, read-only)
85. `diagnoseHoldHangups` (HOH-0, cdr-import, read-only): is a "hung up on hold" flag a real hang-up (the call's last leg) or a transfer side effect (someone answered after it)?
86. `diagnoseTransferBounces` (XB-0, cdr-import, read-only): calls sent to another department after being answered that CAME BACK, by department trio and first sender
87. `diagnoseOutsideNumberLegs` (NX-0, cdr-import, read-only) + NX-2: a CallRecording leg 8x8 marks Incoming is not a caller, so short outbound calls stop reading as inbound (not retroactive; re-run both backfills)
88. Escalation comments missing from their thread (ESC-C2): `previewEscalationCommentGaps` then `backfillEscalationCommentGaps` (dashboard, admin, once after deploy); resolve comments now go into the thread (ESC-C1)
89. Transfer retries -- `diagnoseTransferRetries` (TR-0, cdr-import, read-only) and Admin ▾ → Transfer retries (TR-1, same rule, parity-pinned): an agent tried one person in another department, then another; P3's "answered, then redirected" list; P10's free / on-a-call column (`probeTransferRetryAvailability`)
90. The per-call direct list (AC-6): Neon `direct_calls` behind the agent panel's admin-only Direct tab; run `rebuildDirectCallHeldDates()` (cdr-import) after each cdr-import push that changes direct credit -- it re-applies DCA-1..5 (#83) to the held dates
91. `diagnoseDirectDialIn` (DID-0, cdr-import, read-only): did an outside caller dial the agent's OWN number, or a main line routed through a phone menu (or a colleague)? Per number dialed and per agent, with sample call ids
92. Outside direct calls split by how they arrived (DID-1..3, admin-only): cdr-import stores `via` + `dial_in` on `direct_calls`; push cdr-import, run `rebuildDirectCallHeldDates()`, and keep `DIAL_IN_LABELS` listing every main line
93. The `Other` roster column (P5): a home for people in no call-handling team (`CUSTODIAL_DEPTS`); header exactly `Other`, one blank column kept before the insurance block; off the Overview, coaching and cache warming, a department by name everywhere else
94. Partial days -- the `Partial Days` sheet (Admin ▾ → Partial days): a marked day counts as its share in the DIVISOR of per-day figures only (My Department, IR, Insights; `creditedDays_`); counts and rates never change; the editor suggests likely days (P9); team-tools' matching change is PLANNED, not built
95. The callback worklist (P11) -- Admin ▾ → Callback worklist: the ONE page a caller's phone number can be shown, one call per click, logged to `Callback Number Log` first; set `CDR_IMPORT_SS_ID`, run `setup()` then `probeCallbackNumberLookup()`; managers need `CALLBACK_NUMBERS_MANAGERS` + the #63 release
96. The build ledger (ST3) -- the `Build Ledger` tab cdr-import writes per rebuilt date + output; the Health `rule-register` row names dates still on an older import rule; re-import them (#56); a new non-retroactive rule bumps `BUILD_LEDGER_RULES_VERSION_` + `IMPORT_RULE_CHANGES_`
97. `diagnoseQueueSplitTalk` (F41-0, cdr-import, read-only): how much of the per-queue split's talk would move if it followed the answering queue; runs the held Call_Legs tabs through the build's own probe mode -- F41 CLOSED 2026-12-02: 0 of 3,773 calls would move, the earliest-queue rule stays
98. Direct Calls data for managers (DRL-1) -- HELD behind `DIRECT_VETTING_GATE_`; run `runDirectVettingCheck` (dashboard, read-only) and release only on `ok parity`, in ONE commit with the My Department surfaces (cross-file-pins); the Overview tile row stays admin-only
99. Pausing outbound / direct call reporting for managers (RP-1) -- Health → "Paused for managers": managers see "under construction" where the data was and the server refuses it; admins keep the figures; unset = nothing paused
100. Releasing the Insights brief to managers (BRF-1) -- Health → "Released to managers" sets `INSIGHTS_BRIEF_MANAGERS`; presentation only, View-as follows it; unset = admin trial

## Cycle Workflow Config

### Test Command
node --test

(Zero-dep Node `node:test` suites under `tests/unit/`, run from the
repo root -- `tests/README.md` is the suite-by-suite coverage map.
NOT yet covered: the deferred mirror's sheet-derived payload
re-derivation (NeonMirror.js) and anything UI/live -- the manual
Regression Scenarios remain the verification of record there, so walk
the scenarios that overlap a change in addition to running
`node --test`.)

### Health Dimensions
Data Accuracy (DQE), Access Control Integrity, Source Pipeline Reliability, Migration Progress, Cross-Project Consistency, Documentation Freshness, Performance & Cache Effectiveness, Error Surfacing & Observability, Manager-Facing UI Polish, Deployment Hygiene, Code Health

### Subsystems
Department Dashboard:
  apps-script/department-dashboard/Auth.gs, apps-script/department-dashboard/Code.gs, apps-script/department-dashboard/Coaching.gs, apps-script/department-dashboard/AgentHome.gs, apps-script/department-dashboard/AgentDay.gs, apps-script/department-dashboard/agent.html, apps-script/department-dashboard/agentApp.html, apps-script/department-dashboard/Config.gs, apps-script/department-dashboard/BuildStamp.gs, apps-script/department-dashboard/Data.gs, apps-script/department-dashboard/DayQuickView.gs, apps-script/department-dashboard/Diagnostics.gs, apps-script/department-dashboard/Setup.gs, apps-script/department-dashboard/Util.gs, apps-script/department-dashboard/NeonRead.gs, apps-script/department-dashboard/NeonKeepWarm.gs, apps-script/department-dashboard/CacheWarm.gs, apps-script/department-dashboard/IngestWatchdog.gs, apps-script/department-dashboard/PipelineWatch.gs, apps-script/department-dashboard/DqeSilenceWatch.gs, apps-script/department-dashboard/NeonBackup.gs, apps-script/department-dashboard/NeonCoverage.gs, apps-script/department-dashboard/NeonRetention.gs, apps-script/department-dashboard/SheetCoverage.gs, apps-script/department-dashboard/SystemHealth.gs, apps-script/department-dashboard/SmokeCheck.gs, apps-script/department-dashboard/MissedCallsReport.gs, apps-script/department-dashboard/IndividualReport.gs, apps-script/department-dashboard/InsightsReport.gs, apps-script/department-dashboard/InboundReport.gs, apps-script/department-dashboard/DirectCallReport.gs, apps-script/department-dashboard/OutboundReport.gs, apps-script/department-dashboard/CallerLookup.gs, apps-script/department-dashboard/TransferRetries.gs, apps-script/department-dashboard/CallbackWorklist.gs, apps-script/department-dashboard/Alerts.gs, apps-script/department-dashboard/Notifications.gs, apps-script/department-dashboard/AlertReasons.gs, apps-script/department-dashboard/CompanyOverview.gs, apps-script/department-dashboard/Digest.gs, apps-script/department-dashboard/EmailKit.gs, apps-script/department-dashboard/DeptSummaryEmail.gs, apps-script/department-dashboard/QueueReportEmail.gs, apps-script/department-dashboard/OrphanFix.gs, apps-script/department-dashboard/QCDReport.gs, apps-script/department-dashboard/DeptConfig.gs, apps-script/department-dashboard/Escalations.gs, apps-script/department-dashboard/ExceptionDays.gs, apps-script/department-dashboard/PartialDays.gs, apps-script/department-dashboard/access_denied.html, apps-script/department-dashboard/dashboard.html, apps-script/department-dashboard/script.html, apps-script/department-dashboard/script-1-core.html, apps-script/department-dashboard/script-2-chrome.html, apps-script/department-dashboard/script-3-overview.html, apps-script/department-dashboard/script-4-nav.html, apps-script/department-dashboard/script-5-dept.html, apps-script/department-dashboard/script-6-ir.html, apps-script/department-dashboard/script-7-admin.html, apps-script/department-dashboard/script-8-insights.html, apps-script/department-dashboard/script-9-inbound-direct.html, apps-script/department-dashboard/script-10-escalations.html, apps-script/department-dashboard/script-11-qcd-boot.html, apps-script/department-dashboard/styles.html, apps-script/department-dashboard/appsscript.json

CDR DQE Pipeline:
  apps-script/cdr-report/buildDQEHistoricalData.js, apps-script/cdr-report/DQEdrilldown.js, apps-script/cdr-report/DQEDrilldownSidebar.html, apps-script/cdr-report/dataFilters.js, apps-script/cdr-report/CDR Tools menu.js, apps-script/cdr-report/appsscript.json

CDR Reporting Tools:
  apps-script/cdr-report/dashboardCDR.js, apps-script/cdr-report/dbHistorical.js, apps-script/cdr-report/emailDailyReport.js, apps-script/cdr-report/neonbackfill.js, apps-script/cdr-report/neonEgress.js, apps-script/cdr-report/queueOverlapAudit.js, apps-script/cdr-report/neonWrite.js, apps-script/cdr-report/buildStamp.js, apps-script/cdr-report/inboundCallsExport.js, apps-script/cdr-report/outboundCallsExport.js, apps-script/cdr-report/insuranceNumbers.js, apps-script/cdr-report/sheetRepairs.js, apps-script/cdr-report/sheetSpace.js, apps-script/cdr-report/propRegistry.js

CDR Import:
  apps-script/cdr-import/AbandonedFilter.js, apps-script/cdr-import/AbandonedFilterDialog.html, apps-script/cdr-import/bulkNeonFinish.js, apps-script/cdr-import/CDR Tools.js, apps-script/cdr-import/DeleteOldSheets.js, apps-script/cdr-import/autoImport.js, apps-script/cdr-import/buildDQEHistoricalData.js, apps-script/cdr-import/importBulkCSVsFromDrive.js, apps-script/cdr-import/splitMultiDay.js, apps-script/cdr-import/inboundCalls.js, apps-script/cdr-import/outboundCalls.js, apps-script/cdr-import/NeonMirror.js, apps-script/cdr-import/directCallMetrics.js, apps-script/cdr-import/queueSplitSample.js, apps-script/cdr-import/queueSplitTalkProbe.js, apps-script/cdr-import/qcdDqeDiagnostic.js, apps-script/cdr-import/transferFilter.js, apps-script/cdr-import/TransferShapesDialog.html, apps-script/cdr-import/execCeilingProbe.js, apps-script/cdr-import/propRegistry.js, apps-script/cdr-import/neonWrite.js, apps-script/cdr-import/buildStamp.js, apps-script/cdr-import/appsscript.json

DQE Report Legacy:
  apps-script/dqe-report/DQEdashboard.js, apps-script/dqe-report/FAQGuide.html, apps-script/dqe-report/IndividualReport.js, apps-script/dqe-report/IndividualReportModal.html, apps-script/dqe-report/MissedCallsReport.js, apps-script/dqe-report/MissedReportModal.html, apps-script/dqe-report/MultiCompModal.html, apps-script/dqe-report/MultiComparisonTool.js, apps-script/dqe-report/SingleRangeReport.js, apps-script/dqe-report/SingleReportModal.html, apps-script/dqe-report/menu DQE Tools.js, apps-script/dqe-report/sendManualAlert.js, apps-script/dqe-report/showFAQ.js, apps-script/dqe-report/appsscript.json

### Invariant Library
Full text: [`docs/invariants.md`](docs/invariants.md) (F8 split) — one entry per
line, `INV-NN | rule | Subsystem: ...`. **The entry is authoritative; the index
below is a finding aid.** Several invariants carry exceptions and version
history that a one-line summary cannot hold, so open the entry before relying
on one (INV-30's cache-version table above all).

INV-01 | Public (RPC-callable) functions never write a spreadsheet except the admin-gated carve-outs (OrphanFix / setup / DeptConfig / Access Control / Alert+Digest config / answer targets / Queue Report subscribers / the Alert Log / the Coaching worklist close / Exception Days (#81) / Partial Days (#94), a Neon write / the outbound review worksheet, a SEPARATE workbook) plus the append-only Report Usage telemetry and the Callback Number Log audit row (#95); `_`-suffixed helpers are RPC-unreachable | Subsystem: Department Dashboard
INV-02 | Duration columns (TTT/ATT/AvgAbdWait/CSRAvgAbdWait) are read via `getDisplayValues()`, never `getValue()` -- spreadsheet-vs-script TZ | Subsystem: Department Dashboard
INV-03 | `DO NOT EDIT!` roster cell format `"Name, ext1, ext2"` -- name is everything before the first comma; digit-only tokens after are extensions | Subsystem: Department Dashboard
INV-04 | Agent-name match (DQE col C <-> roster) is EXACT: case- and whitespace-sensitive, no alias normalization at the dashboard layer | Subsystem: Department Dashboard
INV-05 | Dashboard per-agent ATT is the SIMPLE MEAN of stored ATT values, not TTT/Answered weighted | Subsystem: Department Dashboard
INV-06 | Work window is 6:30 AM-3:00 PM PST (8:30 AM-5:00 PM CST) -- EXCEPT the CSR queue family, which floors half an hour earlier (R49); the pipeline constants are the source of truth and every mirror must agree (dashboard display, inbound query strings, the DQE drill-down's own copy, and the early floor's own three copies incl. its QUEUE LIST) -- pinned by `cross-file-pins.test.js` | Subsystem: CDR DQE Pipeline + Department Dashboard
INV-07 | The TTT/ATT loop iterates `windowLegs`, not all-day `legs`, so it shares Answered's denominator | Subsystem: CDR DQE Pipeline
INV-08 | TTT attribution uses each agent's OWN `leg.talkSec` via `findAgentTalkOnParent`, never `parent.talkSec` | Subsystem: CDR DQE Pipeline
INV-09 | The Data.gs cache key is versioned (`summary:vN:`); bump on any aggregation-rule change | Subsystem: Department Dashboard
INV-10 | `HISTORICAL_COLS` must match the real DQE Historical Data column positions (full map in the entry) | Subsystem: Department Dashboard
INV-11 | ROSTER layout pins: HEADER_ROW=1, DATA_START_ROW=2, DEPT_FIRST_COL=6 | Subsystem: Department Dashboard
INV-12 | `setup()` is idempotent and admin-gated; it creates the fifteen dashboard-managed sheets if missing (incl. `Company Holidays`, H1, `Dashboard Standards`, H2 -- which it also republishes -- `Exception Days`, #81, `Partial Days`, #94, and `Callback Number Log`, #95) and never overwrites rows | Subsystem: Department Dashboard
INV-13 | Deployed as "Execute as: Me" + "Anyone within domain" -- the deployer's permissions back the script | Subsystem: Department Dashboard
INV-14 | `SPREADSHEET_ID` comes from Script Properties, never hardcoded | Subsystem: Department Dashboard
INV-15 | Per-project `.clasp.json` files are gitignored at any depth; scriptIds stay out of the repo | Subsystem: operational/cross-cutting
INV-16 | `neonWrite.js` AND `buildDQEHistoricalData.js` are duplicated cdr-report<->cdr-import and must stay BYTE-IDENTICAL; also the `opts.skipNeon` / `opts.expectedDate` contract. Enforced by `scripts/check-duplicated-files.sh` | Subsystem: CDR Reporting Tools / CDR Import / CDR DQE Pipeline
INV-17 | `clasp push -f` never deletes remote files absent locally -- removal is a manual web-editor step | Subsystem: operational/cross-cutting
INV-18 | The missed-calls chart range is 8:00 AM-5:00 PM CST in 18 half-hour buckets | Subsystem: Department Dashboard
INV-19 | `DQE_EXCLUDED_AGENTS` is the canonical pseudo-agent exclusion list -- additions go upstream | Subsystem: CDR DQE Pipeline
INV-20 | Slot columns K-AC already hold CST (PST->CST applied at write) -- downstream must NOT re-convert | Subsystem: CDR DQE Pipeline / Department Dashboard
INV-21 | `parentMap` builds from rows with parentId `'N/A'`/`''`; each parent leg's `calleeName` must be captured | Subsystem: CDR DQE Pipeline
INV-22 | DQE Report Legacy is FROZEN -- deletions and minimal menu cleanups only | Subsystem: DQE Report Legacy
INV-23 | Queue-sentinel rows (agent name holds a queue id) carry queue-only abandoned data; per-agent consumers must filter them out, the Missed report reads them deliberately | Subsystem: CDR DQE Pipeline / Department Dashboard
INV-24 | The pipeline canonicalizes agent names against the roster under TWO paren normalizations (strip + flatten), rewriting only on a UNIQUE match; admin alias overrides win | Subsystem: CDR DQE Pipeline
INV-25 | IR + Insights compute ATT WEIGHTED by answered; the main dashboard table does not (INV-05) | Subsystem: Department Dashboard
INV-26 | `TEAM_AVG_EXCLUDES` removes named agents from BOTH sides of the IR team average; composes with the INV-53 floater gate | Subsystem: Department Dashboard
INV-27 | The IR team-avg denominator counts only roster members with ANY activity in range | Subsystem: Department Dashboard
INV-28 | The auto-adjacent prior period is the immediately-preceding window of the same WORKING-DAY count (R24; a Monday compares to Friday, never Sunday), NOT the previous calendar month; one shared `computePriorWindow_` / `resolveComparisonWindow_` | Subsystem: Department Dashboard
INV-29 | The 12-month trend window rule, with one shared `computeTrendStartDate_` so IR / Insights / QCD trends align | Subsystem: Department Dashboard
INV-30 | Every report owns a VERSIONED cache prefix -- bump on any aggregation-rule change. Current versions, their bump history, and the read-source key suffixes are all in the entry | Subsystem: Department Dashboard
INV-31 | The `script.send_mail` scope backs every export / alert / digest / queue-report / failure-notify path | Subsystem: Department Dashboard (+ CDR Import / CDR DQE Pipeline for the notify-failure paths)
INV-32 | Alerts is admin-only at the SERVER boundary -- `assertAdmin_` on every callable in Alerts.gs | Subsystem: Department Dashboard
INV-33 | Daily alerts skip weekend + company-holiday RUNS and assess the previous BUSINESS day; per-dept Skip Dates are trigger-only | Subsystem: Department Dashboard
INV-34 | `Alert Config` / `Alert Log` schemas, plus the invalid-threshold / unknown-dept / duplicate-row flag contract | Subsystem: Department Dashboard
INV-35 | The length-mismatch flag trips at 1.2x counted in WORKING days (weekends AND company holidays excluded) | Subsystem: Department Dashboard
INV-36 | Cache keys that embed an agent selection MUST hash through `hashAgents_` -- CacheService silently rejects keys over 250 chars | Subsystem: Department Dashboard
INV-37 | Multi-PAGE app toggled by `body[data-page=...]`; `setPage()` owns the swap; `refresh()` writes the header title only on the dept page | Subsystem: Department Dashboard
INV-38 | `OVERVIEW_PARENT_OF` (+ the Dept Config `Overview Parent` override) is NO LONGER Overview-only: since sub-queue Phase 0 it ALSO expands a manager's dept ACCESS one level (`resolveUser_` widening, fail-closed) and shapes rollups; keys must match roster column headers byte-for-byte | Subsystem: Department Dashboard
INV-39 | Admin-only Overview fields are STRIPPED on serve by `personalizeOverview_` (deep-clone, fail-closed); a new admin-only field must join the strip list | Subsystem: Department Dashboard
INV-40 | The "X of Y agents" denominator is `recentlyActiveCount` (30-day activity), not roster size | Subsystem: Department Dashboard
INV-41 | datalabels needs explicit `Chart.register` + `display=true` at load; use the boolean `display` form. Also the missed-chart Bars/Radar contract and the animation-defaults rule | Subsystem: Department Dashboard
INV-42 | Chart colors resolve through `THEME.*` / `colorToCanvasRgb_` -- raw OKLCH tokens make datalabels render invisible | Subsystem: Department Dashboard
INV-43 | The My Department From/To default snaps to the most-recent DQE date | Subsystem: Department Dashboard
INV-44 | `Pipeline Health` schema + the full Step-name vocabulary; a `rows:0` DQE success is a NO-OP, not freshness | Subsystem: Department Dashboard (+ CDR Import / CDR DQE Pipeline for the writers)
INV-45 | `Digest Config` schema, the three cadences, the run-claim marker + failure semantics, and the two formats | Subsystem: Department Dashboard
INV-46 | `Agent Alias Overrides` schema -- the dashboard writes it, the pipeline reads it (cross-project soft coupling) | Subsystem: Department Dashboard + CDR DQE Pipeline
INV-47 | `Orphan Fix Log` schema + its action vocabulary | Subsystem: Department Dashboard
INV-48 | `dept.wow.driver` attaches only past 1.5 pts, narrates by dominance, and is stripped per-dept for non-admins | Subsystem: Department Dashboard
INV-49 | IR accepts explicit `priorFrom`/`priorTo` or `priorMode:'prevPeriod'` (resolved SERVER-side); the prior window joins the cache key | Subsystem: Department Dashboard
INV-50 | `QCD Historical Data` schema -- col D is a raw QUEUE name, not a dept; only the `Total Calls` source is summed | Subsystem: Department Dashboard + CDR Import
INV-51 | The QCD modal is RETIRED; still live are the `queuesForDept_` rollup, the Overview chips, My-Dept's snapshot, and the all-departments report | Subsystem: Department Dashboard
INV-52 | `CDR` / `Q Path` / `CSR Transfer` historical schemas -- written by cdr-import, read by legacy, mirrored to Neon | Subsystem: CDR Import (writer) / DQE Report Legacy (reader)
INV-53 | Queue-only FLOATERS are excluded from every dept-level total and team average across all reports | Subsystem: Department Dashboard
INV-54 | `Dept Config` schema + the sheet-overrides-constant accessor semantics; THREE cross-project consumers, one of them capture-time queue recognition | Subsystem: Department Dashboard
INV-55 | Escalations is the FIRST public PER-DEPT (non-admin) write path -- INV-01's four mitigations with the admin gate swapped for a row-level dept gate | Subsystem: Department Dashboard
INV-56 | Neon JDBC URLs carry NO connection properties; bound statements with `setQueryTimeout` instead | Subsystem: Department Dashboard + CDR Import + CDR Reporting Tools
INV-57 | A CDR root is a leg TREE: internal-origin figures scope to the ORIGINATOR's legs | Subsystem: CDR Import
INV-58 | A Neon-read surface with a sheet copy falls back through the SAME shaper, discloses `fallbackSource`, is never cached | Subsystem: Department Dashboard
INV-59 | A hard Neon connect failure is memoized PER EXECUTION in a plain var, never in CacheService | Subsystem: Department Dashboard
INV-60 | `Inbound Calls` export columns are APPEND-ONLY (readers address them by position) | Subsystem: CDR Reporting Tools + Department Dashboard
INV-61 | Both callback sources (Neon and the sheet fallback) feed ONE episode engine; the sheet adapter mirrors the SQL clause by clause | Subsystem: Department Dashboard
INV-62 | No caller hash or number leaves the server on a callback / direct-line path (the P11 reveal is the one number exception) | Subsystem: Department Dashboard
INV-63 | A column ANOTHER project adds is read through `to_jsonb`; missing = NULL = unknown, never 0 or a misdial | Subsystem: Department Dashboard + CDR Import
INV-64 | A misdial is a first ring STRICTLY under `OUTBOUND_BRIEF_RING_SEC_`; out of every rate; two mirrors equal it | Subsystem: Department Dashboard + CDR Import
INV-65 | Every report window is clamped to its OWN source's latest data date at that report's run chokepoint | Subsystem: Department Dashboard
INV-66 | A correction is never rendered in the error tone; a status element shared between tones restores its own | Subsystem: Department Dashboard
INV-67 | A windowed read over a dated sheet is bounded by a min/max SPAN with the row filter kept; a tail scan needs a completeness check | Subsystem: Department Dashboard + CDR Import
INV-68 | Daily Neon writers: inline size-packed literals, the bound insert as fallback, inline == bound pinned | Subsystem: CDR Import + CDR Reporting Tools
INV-69 | A Neon retention floor must exceed the longest dashboard read window over that table | Subsystem: Department Dashboard
INV-70 | A digest send waits for its window's data on the ACTIVE read source; one retry that replaces, never stacks | Subsystem: Department Dashboard
INV-71 | The force-path date delete reads only the date column and removes contiguous blocks; it never rewrites a whole historical sheet | Subsystem: CDR Import
INV-72 | A REMOVED escalation copy is read-only to every per-copy write verb; the shared-field edit and delete-all reach it on purpose | Subsystem: Department Dashboard
INV-73 | A linked escalation group holds at most ONE copy per department, enforced by the link / move verbs AND a partial unique index (which also covers removed rows) | Subsystem: Department Dashboard
INV-74 | A linked group's thread is readable only through a copy the viewer can access -- live and in the offline snapshot | Subsystem: Department Dashboard
INV-75 | ALL-manager dept email is opt-in; the admin copy is a separate [Copy] message, never a BCC | Subsystem: Department Dashboard + CDR Reporting Tools

### Policy Configuration
Policy threshold: 6/10
Consecutive cycles: 2

### Regression Scenarios
Full steps + expected results: [`docs/regression-scenarios.md`](docs/regression-scenarios.md)
(F8 split). Walk every scenario whose Subsystem overlaps a file you changed.
The index below is titles only.

S1 | Manager loads own-dept dashboard | Subsystem: Department Dashboard
S2 | Admin switches departments | Subsystem: Department Dashboard
S3 | Unmapped user gets access-denied | Subsystem: Department Dashboard
S4 | Missed Calls report (My Department inline section) renders for a known date | Subsystem: Department Dashboard
S5 | Daily DQE aggregation completes for a typical day | Subsystem: CDR DQE Pipeline
S6 | Source column + roster-only totals (post-Phase D) | Subsystem: Department Dashboard
S7 | Source pipeline numbers match dashboard | Subsystem: CDR DQE Pipeline → Department Dashboard
S8 | New manager visible within 60s of being added to Access Control | Subsystem: Department Dashboard
S9 | clasp push from sibling subdir deploys only that project | Subsystem: operational
S10 | setup() is safely re-runnable | Subsystem: Department Dashboard
S11 | Individual Report renders for one agent with monthly trend | Subsystem: Department Dashboard
S12 | Individual Report peer comparison with shared legend | Subsystem: Department Dashboard
S13 | Individual Report agent picker active/inactive grouping | Subsystem: Department Dashboard
S14 | Insights team rollup: current vs prior deltas + PR-absorbed views | Subsystem: Department Dashboard
S15 | Pipeline canonicalizes paren-variant agent names | Subsystem: CDR DQE Pipeline
S16 | Export menu captures all chart tabs | Subsystem: Department Dashboard
S17 | RETIRED (Compare Ranges deleted -- CR->Insights consolidation). Per-dept gating for the replacement is covered by S37's console negative test; the custom-prior round-trip by S19. | Subsystem: Department Dashboard
S18 | Insights length-mismatch surfaces per-day (ex-Compare Ranges, INV-35) | Subsystem: Department Dashboard
S19 | Insights custom prior range round-trip (ex-Compare Ranges) | Subsystem: Department Dashboard
S20 | Alerts preview + send flow | Subsystem: Department Dashboard
S21 | Alerts daily trigger install/uninstall | Subsystem: Department Dashboard
S22 | setup() creates all dashboard-managed sheets idempotently | Subsystem: Department Dashboard
S23 | Overview is the default landing + tile click solos the trend line | Subsystem: Department Dashboard
S24 | Sub-queue nests under parent hero on Overview | Subsystem: Department Dashboard
S25 | Company aggregate visibility is admin-only | Subsystem: Department Dashboard
S26 | Big-roster reports complete without cache-key error | Subsystem: Department Dashboard
S27 | RETIRED (duplicate of S17; Compare Ranges deleted -- CR->Insights consolidation). | Subsystem: Department Dashboard
S28 | Pipeline Health logs autoImport + integrated DQE outcomes | Subsystem: Department Dashboard + CDR Import + CDR DQE Pipeline
S29 | Manager Digest install + preview flow | Subsystem: Department Dashboard
S30 | Header freshness pill renders and goes stale | Subsystem: Department Dashboard
S31 | Orphan Fix end-to-end (admin) | Subsystem: Department Dashboard + CDR DQE Pipeline
S32 | Queue data end-to-end (Insights Queue health + retained QCD surfaces) | Subsystem: Department Dashboard + CDR Import
S33 | Pipeline Health per-output rows | Subsystem: CDR Import + Department Dashboard
S34 | Integrated DQE build runs inside autoImport | Subsystem: CDR Import + CDR DQE Pipeline + Department Dashboard
S35 | Phase D totals parity (roster-only floater exclusion) | Subsystem: Department Dashboard
S36 | Dept Config modal: auto-discovery, validation, override round-trip | Subsystem: Department Dashboard
S37 | Insights report end-to-end (comparison modes + CR-ported analytics) | Subsystem: Department Dashboard
S38 | Inbound capture -> Inbound report -> insurer labeling end-to-end | Subsystem: Department Dashboard + CDR Import + CDR Reporting Tools
S39 | Keyboard-only walk of the primary drill paths (F13) | Subsystem: Department Dashboard
S40 | Escalation overdue count agrees with the flagged cards (F3) | Subsystem: Department Dashboard
S41 | Theme × mode sweep (perceptual) | Subsystem: Department Dashboard
S42 | Narrow-viewport trend band (perceptual) | Subsystem: Department Dashboard
S43 | Combined-view CSV export | Subsystem: Department Dashboard
S44 | CSR transfer detail renders and reconciles | Subsystem: Department Dashboard
S45 | Admin deletes a mistaken escalation (2a) | Subsystem: Department Dashboard
S46 | Outbound reaches a manager on My Department (the 6c release) | Subsystem: Department Dashboard
S47 | Agent-day view: fidelity degrades honestly across the three horizons | Subsystem: Department Dashboard
S48 | Outbound callbacks by department (CB-1, on the Overview since G2) | Subsystem: Department Dashboard
S49 | Transfer abandons land on the target dept (S2C-2, S2C-6) | Subsystem: Department Dashboard
S50 | Admin moves an escalation to another department (ESC-R1) | Subsystem: Department Dashboard
S51 | One escalation assigned to several departments -- linked copies (ESC-L1) | Subsystem: Department Dashboard
S52 | Linked escalation: shared thread, edit sync, link, remove, delete-all (ESC-L2) | Subsystem: Department Dashboard
S53 | Restore a removed department; the thread while Neon is down (ESC-L3, ESC-S1) | Subsystem: Department Dashboard
S54 | Browser Back / Forward walk the dashboard's views (CL-23) | Subsystem: Department Dashboard
S55 | Abandoned-filter dialog matches the per-queue menu items (AF-1) | Subsystem: CDR Import
S56 | Inline agent panel on My Department (Batch B) | Subsystem: Department Dashboard
S57 | My Department inbound + outbound together (Batch D; four views since DV-1) | Subsystem: Department Dashboard
S58 | Outbound on the Overview tiles and under the outbound table (Batches E/F, UX-1) | Subsystem: Department Dashboard
S59 | Callbacks under the outbound table on My Department (Batch G1, UX-1) | Subsystem: Department Dashboard
S60 | Direct-line callbacks and repeat unreturned callers (CE-3) | Subsystem: Department Dashboard
S61 | Insights ranked brief as an accordion, and one-line sections (UX-2, Step 3) | Subsystem: Department Dashboard
S62 | Team cards: linked day bars and the day quick view (Step 4, QV-1) | Subsystem: Department Dashboard
S63 | Notifications: sentence rules, history, test send, the manager layer (Step 5a) | Subsystem: Department Dashboard
S64 | Coaching release prep: per-dept gates, Met / Rotated / Dismissed, the held manager email (Step 5b) | Subsystem: Department Dashboard
S65 | Alert reasons: an agent below a threshold over N workdays; callers not called back (Step 5c) | Subsystem: Department Dashboard
S66 | Queue figures follow their period: My Department queue chips, Overview abandoned chips, Insights idle agents (QD-1, QD-2, IDLE-2) | Subsystem: Department Dashboard
S67 | Direct Calls report covers only days that exist: the clamp, missing workdays, the int / ext split (D1) | Subsystem: Department Dashboard
S68 | Exception days: one outage day left out everywhere, said everywhere, and an admin can put it back (#81) | Subsystem: Department Dashboard
S69 | Transfer retries: the admin list of transfers tried again in the same department (TR-1) | Subsystem: Department Dashboard
S70 | Direct calls split by how the outside caller arrived: their direct line vs a main line (DID-2, DID-3) | Subsystem: Department Dashboard + CDR Import
S71 | Links and reloads keep what the user asked for: a digest link loads once, escalation drafts survive, Refresh re-reads every section (CCX) | Subsystem: Department Dashboard
S72 | Paper, a phone, dark mode and a screen reader: print with a modal open, modals at phone width, tier words, named charts (NPS) | Subsystem: Department Dashboard
S73 | Partial days: an admin marks a part day, the per-day pace changes and says why, nothing else moves (P7) | Subsystem: Department Dashboard
S74 | Callback worklist: one caller's number at a time, logged first, gone when the window closes (P11) | Subsystem: Department Dashboard
S75 | Outbound / direct reporting paused for managers: "under construction" in place of the data (RP-1) | Subsystem: Department Dashboard

### Frozen Subsystems
- DQE Report Legacy — manager-facing reports in `apps-script/dqe-report/`. Frozen because migration to Department Dashboard is complete: Individual Report, Performance Report, Compare Ranges, Missed Calls Report, and Low Answer Rate Alerts all live in the dashboard. Replacement: Department Dashboard. Awaiting decommission of the legacy spreadsheet. Unfreeze only if a bug is found in legacy that affects production decisions before the spreadsheet is retired.

### Deploy Command
Department Dashboard: `clasp push -f` from repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy
CDR DQE Pipeline: `cd apps-script/cdr-report && clasp push -f`
CDR Reporting Tools: `cd apps-script/cdr-report && clasp push -f` (same Apps Script project as CDR DQE Pipeline)
CDR Import: `cd apps-script/cdr-import && clasp push -f`
DQE Report Legacy: `cd apps-script/dqe-report && clasp push -f` (frozen — cleanup deploys only)
