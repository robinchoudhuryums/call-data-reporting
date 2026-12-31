# Operator State Checklist

<!-- Split out of CLAUDE.md (finding F8). CLAUDE.md was ~372 KB and is loaded
into EVERY session's context; this file holds the full text of one reference
section so the working document stays readable. CLAUDE.md keeps a one-line
index and a pointer here. The text below is the AUTHORITATIVE version --
the index is a finding aid, never a substitute. Keep them in sync;
tests/unit/claude-md-split.test.js fails the build if they drift. -->

The numbered **Operator State Checklist** items referenced from CLAUDE.md.
These are OPERATOR INPUTS -- Script Properties you set, triggers you install,
sheets you create, migrations you run. Cited elsewhere by number
("Operator State #38"), so the numbering is stable: retire an item in place
rather than renumbering.

Read CLAUDE.md's `## Operator State Checklist` section first -- it carries the
scope note (which properties are deliberately NOT listed) and the
start-at-the-Health-page instruction.

When something looks wrong, before assuming a code bug, check:

1. Did the daily ingest run? Verify the latest date in `DQE Historical Data` (CDR Report sheet). If a DATE-RANGE gap shows on the Overview chart while the sheet AND Neon verifiably hold the rows (parity clean), run the editor diagnostic `probeOverviewChartDates()` (CompanyOverview.gs; admin, read-only; optional `OV_PROBE_FROM`/`OV_PROBE_TO` Script Properties set the range) -- it replays the chart pipeline's per-row filters and logs which one eats the rows (roster-unmatched sample names usually mean an agent-name-variant era; fix via Outlier Fix renames/aliases, R11-C0).
2. Did the dashboard's deployed version include the latest code? Apps
   Script editor → Deploy → Manage deployments → check the timestamp.
    Since Batch E the Health page answers this at a glance: the `build-stamp`
    row renders what scripts/deploy.sh stamped into BuildStamp.gs at push time
    (UTC + git short SHA + branch); "unstamped" means the last push bypassed
    the deploy helper, so no CI gate ran against exactly what went live.
    **The two sibling projects share the INV-16 pair** (neonWrite.js +
    buildDQEHistoricalData.js), so deploying only ONE of them after an INV-16
    edit leaves the other's DQE build on the old rules (F40). deploy.sh warns
    at push time when the other project's last deploy from this checkout
    shipped a different copy, and each sibling stamp carries
    `| <project> inv16 <hash>`; the Health page's `inv16-skew` row compares
    the newest hash each project reported -- `warn` means deploy the other one.
    **All three projects (G4, 2026-10-15):** every deploy.sh stamp also carries
    `| trees d=<hash> i=<hash> r=<hash>` -- a hash of each project's pushed
    code as that checkout held it. The Health page's `deploy-currency` row
    takes the NEWEST deploy (by stamp time) as the stand-in for HEAD and warns
    for any project whose own deployed hash differs from what that deploy saw:
    it is running older code, so deploy it. A project with no code change
    since its last deploy hashes the same, so it never reads as behind for a
    change it did not need. Muted until all three have been pushed with
    deploy.sh and have run once (cdr-import reports on its next import,
    cdr-report on its next DQE build). Commits deployed NOWHERE are invisible
    here -- Manage deployments is still the check for that.
    **The 200-version cap (DEP-5, 2026-11-02).** Apps Script keeps at most
    200 versions per project and every web-app deploy mints one (deploy.sh's
    `clasp deploy -i` and the editor's "New version" alike); at the cap a
    deploy fails with "Cannot create more versions" AFTER the push. Neither
    clasp nor the API can delete a version, so the cleanup is manual: note the
    live deployment's version in Manage deployments, then in **Project
    History** (clock icon) delete the oldest versions -- all but the last ~20,
    with "Bulk delete versions" where the editor offers it (a version an active
    deployment uses cannot be deleted). `scripts/deploy.sh` counts them first
    (`scripts/check-version-limit.mjs`): it warns from 180 (`VERSION_WARN_AT`)
    and refuses at 200 before the gates or the push run, so clean up on the
    warning. Editor-made versions count too but are not checked there.

3. Did the user actually have access? The `Access Control` email match is
   case-INsensitive after trim (`resolveUser_`), so check the Department cell
   (must match a roster header byte-for-byte or be `ALL`) and the Role
   instead; `EMAIL_ALIASES` (#36) can also redirect an address.
4. Is the cache stale? Bump the relevant per-report prefix (see INV-30)
   or wait out the TTL -- up to 6 h for the heavy report aggregations
   (`REPORT_CACHE_TTL_SECONDS`, raised from 30 min in R24; every heavy key
   also carries `reportFreshnessTag_`, so the morning ingest mints new keys
   without waiting), 5 min for the latest-date + freshness pill lookups
   (`CACHE_TTL_SECONDS`). A Dept Config or roster edit is NOT a freshness
   change, so it can lag the full 6 h on the report surfaces (D-4, open).
   **A report that is slow on every load, not just the first, may be too
   large to cache** (CacheService holds ~100 KB per value). The execution
   log says so: Insights writes `[insights-cache] <dept> <window>: N bytes`
   on every cache write and `InsightsReport cache put FAILED ... UNCACHED`
   when one fails (MD4-S; at 90 KB it first sheds the per-agent daily
   series, and By agent then offers Monthly only for that window); the
   Overview warns from 80 KB (`CompanyOverview: cached blob is N bytes`) and
   its YTD chart past 92,000 bytes (`overviewChartTrend: payload is N bytes`).
5. Did the source-pipeline bugs (window inclusion / ATT denominator / leg
   attribution — see `known-issues.md`) get re-introduced? Spot-check Sonia
   2026-03-09: TTT should be `0:15:03`, ATT should be `0:03:01`.
6. After pulling new code that adds sheets, was `setup()` re-run?
   `setup()` requires admin auth (`assertAdmin_()`) — run from the
   Apps Script editor while logged in as an admin listed in
   `ADMIN_EMAILS` Script Property (or `ADMIN_EMAILS_FALLBACK`). It
   creates `Access Control`, `Alert Config`, `Alert Log`,
   `Pipeline Health`, `Digest Config`, `Agent Alias Overrides`,
   `Orphan Fix Log`, `Dept Config`, `Report Usage`, `Queue Report
   Subscribers`, `Company Holidays` (H1), `Dashboard Standards` (H2, which it
   also republishes), `Exception Days` (#81), `Partial Days` (#94) and `Callback Number Log` (#95) -- whichever are missing. Idempotent on re-runs
   (existing data untouched). Without re-running setup() after a
   fresh pull, downstream writers (Pipeline Health appends, Digest
   config reads, Orphan Fix log appends) silently no-op against
   the missing sheet, and the Orphan Fix modal will throw "sheet
   missing -- run setup()" on first write.
7. For alerts AND report-modal new-tab buttons: is the
   `DASHBOARD_URL` Script Property set? THREE consumers now -- the third
   (2026-07) is the **Daily Call Queue Report email's per-dept links**: each
   department's banner line links to `#/dept?dept=<name>`, and with the
   property unset the banner degrades to plain text (no dead link, but no
   route into the app either). The first two, since Phase C
   (commit ce4220a): (a) the "Open Dashboard" link in alert emails
   — without the property, emails still send but omit the link;
   (b) the `↗ Open in new tab` buttons on every report modal —
   without the property, the buttons silently hide via
   `.is-disabled` and the side-by-side comparison flow doesn't
   work. Strongly recommended; set in the dashboard project's
   Script Properties to the deployed `/exec` URL.
8. Are all three trigger types installed? Three independent triggers
   now feed the dashboard's freshness, and each one missing is a
   silent failure:
   - **Daily alerts**: dashboard project → Triggers should list
     `runDailyAlerts_` (or install via the Alerts modal). Without
     it, alerts only fire when an admin clicks "Send alerts".
     **Readiness gate (ENG-3, 2026-09-23):** the 8 AM run assesses the
     previous business day only once DQE data for it exists. Before that it
     records `DEFERRED …` and schedules a one-shot `runDailyAlertsRetry_` an
     hour out. At the 12:00 cutoff it assesses anyway and records `LATE …`
     (the Health `out-alerts` row warns). `ALERTS_RUN_MARKER` holds the last
     assessed date, so a retry never re-alerts. An `EMPTY …` outcome means
     every dept had no data. `WARN … NO ONE to email (…)` (SIG-6) names each
     dept that was below its threshold with no recipient: add a manager in
     Access Control, an Extra Recipient on its rule, or list its ALL manager in
     `ALL_DEPT_NOTIFY_OPT_IN` (#58). A leftover `runDailyAlertsRetry_` trigger is
     normal while a day is deferred, and uninstalling the alert trigger
     removes it too. **B2/ENG-1 (2026-10-12):** reinstalling the daily
     trigger (Alerts modal) no longer deletes a pending retry -- the install
     replaces only the daily trigger, and the same holds for the digest
     cadence triggers and their retries. A `DEFERRED` outcome older than 3 h
     with no newer run means the retry was lost: the Health `out-alerts` /
     `out-digest-<cadence>` row warns "RETRY LOST" -- run the send by hand.
   - **Daily DQE build** is now integrated into cdr-import's
     `processIntegratedHistory` (5th block; INV-16 expanded). Each
     successful daily import now refreshes DQE Historical Data
     alongside CDR / Q Path / QCD / CSR. The bulk-backfill path
     (`bulkHistoricalUpdate`) also builds DQE per-date now, logged
     as `bulkBackfill:DQE`. The cdr-report project's standalone
     `runDailyDQEBuild_` trigger is preserved as a safety net
     during stabilization; **uninstall it once the integrated path
     proves reliable -- a CORRECTNESS step, not just redundancy
     cleanup (R8-E5)**: LockService is per-project, so the trigger
     can fire while cdr-import is mid-way through its chunked Raw
     Data rewrite, read a PARTIAL grid, and write a silently-short
     DQE day that the dup-guard then freezes (and, in inline mirror
     mode, pushes to Neon authoritatively). Narrow window, silent
     failure until a force re-import. Look for `processIntegratedHistory:DQE`
     (or `bulkBackfill:DQE` if a backfill ran) rows in Pipeline
     Health (INV-44) -- present = integrated path working.
     Absent only = either no import ran today OR the DQE block
     specifically failed (the autoImport row will still be
     `success`; check the cdr-import execution log).
   - **Daily + weekly digests**: dashboard project → Triggers should
     list `runDailyDigests_`, `runWeeklyDigests_`, and `runMonthlyDigests_` (or install
     via Alerts modal → Report Subscribers → Install digest triggers).
     Without them, Digest Config rows have no effect.
   - **Who installed it (EN-1, 2026-10-02):** a trigger belongs to the
     account that installed it, and `ScriptApp.getProjectTriggers()` lists
     only the CURRENT account's -- so a trigger another admin installed
     reads "NO trigger installed" on the Health page while it keeps firing.
     The five editor-run installers (`installPipelineWatchTrigger`,
     `installDqeSilenceWatchTrigger`, `installSheetCoverageTrigger`,
     `installNeonRetentionTrigger`, and since F17 `installIngestWatchdogTrigger`)
     now record their installer in
     `TRIGGER_INSTALLERS`, and the Health row for one installed by another
     account reads warn and names them: have that person run the matching
     uninstall, then reinstall as the deploying account.
9. Did the latest push add a new OAuth scope? Open the Apps Script
   editor → Run → any function → grant the new permission. Scope-
   gated calls (trigger install, mail send) otherwise throw
   permission errors at runtime even though the dashboard page
   loads fine. **Since T-7 (2026-09-18) all three live projects declare
   their scopes EXPLICITLY in `appsscript.json`** (dqe-report, frozen, stays
   on auto-detection): the dashboard dropped the unused
   `script.container.ui`, and cdr-report / cdr-import gained explicit lists
   (cdr-report includes `drive.readonly` for the daily PDF export, which
   fetches the sheet's `/export` URL with the script's own token -- a scope
   auto-detection cannot see). **The first push of each after T-7 changes
   the consent set, so re-run one function in each editor and re-consent**;
   until then a trigger run may fail with "Insufficient permissions".
   `manifest-scopes.test.js` derives the required set from the service calls
   in each project and fails when a manifest omits or over-declares one, so a
   new `DriveApp` / `UrlFetchApp` / `MailApp` call needs its manifest edit in
   the same commit. **SEC-7 (broad-scan 2026-10-12): cdr-import now asks for
   `drive.readonly`, not full `drive`** -- its one Drive use, the bulk CSV
   import, only lists and reads files. The first push after it changes the
   consent set: open the cdr-import editor, run any function once, and accept.
   The suite now maps a Drive READ to `drive.readonly` and only a Drive WRITE
   (create / copy / move / trash / share / overwrite) to full `drive`.
10. After adding a sub-queue to `OVERVIEW_PARENT_OF`, verify the
    key matches the `DO NOT EDIT!` column header byte-for-byte
    (case, spaces, and any ` Q` suffix). Mismatches show up as a
    `Logger.log` warning in the project's Stackdriver / execution
    log on every `getCompanyOverview` call; the sub-queue still
    renders as an unrelated top-level dept until the key is
    fixed. Use both spellings as aliases if you're unsure.
11. Pipeline Health sheet: open the dashboard's Alerts modal →
    Pipeline Health section. A long quiet stretch on `autoImport`
    (or on any of the DQE-freshness step names -- `buildDQE`,
    `processIntegratedHistory:DQE`, `bulkBackfill:DQE`; see
    INV-44 for the full list) with rows from 2+ days ago and
    nothing since means the daily ingest or DQE rebuild hasn't
    run. Cross-check with Operator State #1 + #8. An empty sheet
    right after deploy means setup() hasn't been re-run on this
    project. Phase B (commit 9b1f263) adds a Pipeline Health
    banner above the Overview summary line that warns admins
    when no DQE-freshness success has landed in the last 36h --
    same staleness condition without opening the Alerts modal.
    If the banner fires, fall through to this checklist item to
    investigate.
12. Manager digest delivery: if a subscriber says they didn't get
    their digest, check (a) Digest Config row Active=TRUE,
    (b) Cadence is `daily`, `weekly`, or `monthly` (normalized -- other values
    are dropped), (c) digest triggers installed (#8), (d) admin
    inbox for a `notifyDigestFailure_` email if the run threw -- since EN-4
    the "Last runs" line / Health row also read `FAILED (threw): …`, and the
    next SCHEDULED run does not retry that window (it assesses the next one):
    run `resendDailyDigests()` / `resendWeeklyDigests()` / `resendMonthlyDigests()`
    from the editor's Run menu before then (SF-1, below),
    (e) the Alerts modal's Manager-digest "Last runs" line (the
    `DIGEST_LAST_RESULT_<cadence>` Script Properties via
    `getDigestsInit.lastResults`) -- a `FAILED-ALL` entry means every send
    in that run failed AND the run-claim marker was cleared, so the cadence's
    `resend…Digests()` sends the whole window; also check (f) the row's
    Department matches a `DO NOT EDIT!` header exactly (an unknown dept is
    skipped + admin-notified instead of sending an all-zero digest, O-3) and
    (g) it isn't a flagged `duplicateRow` copy (first row wins, O-4).
    RUN-5: a `WARN <iso>: ... the subscriber list came from the Digest Config
    SHEET` entry means `CONFIG_SOURCE=neon` (#25) but Neon was unreachable at
    send time, so the run used the sheet's list -- which is no longer written
    under that setting. Someone removed since the flip may have been mailed
    and someone added may not; check the list, and re-send by hand if needed.
    ENG-6: a cadence with no active subscribers records `IDLE <iso>`, shown
    muted on the Health page, not as a failure (it was `NO-SUBSCRIBERS`).
    ENG-5: the Health page's `out-digest-<cadence>` row now warns
    **INTERRUPTED** when a send started (`DIGEST_STARTED_<cadence>`) after the
    last recorded outcome (`DIGEST_LAST_<cadence>`) and never finished, which
    is the 6-minute-kill signature. Some recipients got theirs and the rest
    did not; the run marker is claimed and who received it is not known, so
    the plain re-send refuses -- `resendDigests({ cadence: '<cadence>', force:
    true })` sends everyone a copy again.
    **WKE-1 (owner 2026-12-29): no scheduled email on a weekend or a company
    holiday.** The daily digest skips such a day; a weekly digest due on a
    holiday Monday, or a monthly one due on a 1st that is a weekend or
    holiday, is HELD: the result reads `HELD <iso>: ... sends on <date>` and a
    one-shot trigger sends it at 8 AM on the next working day, for the same
    week or month. The coaching delivery (#48), the sheet-coverage check (#52),
    the retention failure notice (#57), the pipeline watch (#32) and the mirror
    drain's emails (#22) follow the same calendar. It is only as good as the
    list in #27. What still goes out on any day: an email a PERSON sets off
    (an escalation, a sign-in notice, a page error, an import or repair
    someone ran). Google's own "Summary of failures for Google Apps Script"
    messages are sent by Google; change them per trigger under Triggers →
    edit → Failure notification settings.
    **EGC-3 (2026-12-28): `DEFERRED <iso>: there is no DQE data for <day>,
    although later days have landed`** means one import failed or was skipped
    and a later one worked. Waiting will not fix it: re-import that day (#56).
    Past noon the digest goes out saying "No data on file for <day>". Before,
    it went out with zeros, blamed the roster and recorded `ok`.
    **SF-1 (broad-scan 2026-11-24): the recovery is one editor run.**
    `resendDailyDigests()` / `resendWeeklyDigests()` / `resendMonthlyDigests()`
    (admin, no arguments, re-send-safe) send the cadence's latest window: the
    whole window when nobody received it (skipped, failed, threw), only the
    recipients the run recorded as failed (`DIGEST_FAILED_<cadence>`) when it
    partly went out, and nothing otherwise. A run that loses the script lock
    (`SKIPPED-LOCK`) now RETRIES itself, up to twice, an hour apart
    (`DIGEST_LOCK_RETRY_<cadence>`), and emails the admins only when those run
    out. For an older window use `resendDigests({ cadence, fromIso, toIso })`.
    **G2 (cycle 261 E3): the same recovery has a page** -- Alerts modal →
    "Re-send a missed email" (its result line now stays on screen after the
    table reloads, MFC-9) → Check sends lists each digest cadence, the Daily
    Call Queue Report and the alerts with their last outcome and what a
    re-send would do, then re-sends through the same verbs (a digest to all,
    to its failed recipients, to everyone again with Force, or to chosen
    subscribers -- `resendDigests({ cadence, emails })`, active subscribers
    only; the queue report for a chosen date; the alerts through Run alerts).
    It warns **STALE** past 4 / 9 / 35 days while the trigger
    is installed. The queue report has the same pair (`QUEUE_REPORT_STARTED`
    / `QUEUE_REPORT_LAST`, 4 days).
    (h) **R31/R32 -- every digest cadence is FRESHNESS-GATED.** The 8 AM run
    sends only once the last BUSINESS day on or before the window's end
    (`lastBusinessDayOnOrBeforeIso_`; daily: the previous business day;
    weekly: that week's last workday; monthly: the month's last workday -- O-2,
    so a month ending on a weekend or holiday no longer waits for a day that
    will never land) exists on the active DQE read source; otherwise it records `DEFERRED <date>: DQE data is
    through …` in the same "Last runs" line (warn-tinted in the modal),
    schedules a one-shot retry (`run<Cadence>DigestRetry_`, +60 min) and
    repeats until the 12:00 cutoff, when
    it sends regardless with a "Data not yet available" callout above the
    tiles (the record then reads `ok … sent at the 12:00 cutoff WITHOUT …`).
    So a digest that is "late" before noon is waiting on the import, not
    lost; a digest with blank tiles after noon means the import never landed
    that morning (check #1 / #11). No reinstall needed -- the installed 8 AM
    triggers are unchanged; uninstalling the digest triggers also removes any
    pending retry. A quiet day with fresh data says "No calls recorded" under
    its zero tiles instead of leaving them bare (summary format).
13. `ADMIN_EMAILS` Script Property: if a recently-added admin
    doesn't see admin-only features, verify Project Settings →
    Script Properties → `ADMIN_EMAILS` includes their email
    (comma-separated). Without the property, `getAdminEmails_()`
    falls back to `ADMIN_EMAILS_FALLBACK` in Config.gs (which
    requires a redeploy to change).
14. Insights Queue health shows "No queues mapped" for a dept, OR no Overview QCD chips, OR
    "Queue Call Data" tiles missing on My Department? Confirm the
    dept's effective queue list (`getDeptQcdQueues_(dept)`) lists the
    right `A_Q_*` queue names. Open `QCD Historical Data` col D for
    recent rows to see the canonical values written by the import
    pipeline (the admin **Dept Config** modal auto-discovers these
    and flags unmapped queues). Fastest fix: open the Dept Config
    modal (admin), pick the dept, and add the queue names -- takes
    effect on the next request, no redeploy (INV-54). Alternatively
    add/edit the `DEPT_QCD_QUEUES` constant + redeploy. New depts
    producing QCD data don't surface until they're mapped one of
    these two ways.
    **Since sub-queue Phase 2 this list ALSO drives My Department's
    per-agent NUMBERS, and the failure direction inverted.** The agent
    table narrows each row to the dept's own queues via
    `inboundQueuesForDept_` (QCD Queues UNION Inbound queue aliases), so
    a dept missing ONE of its queues now UNDER-reports -- those calls
    land in no dept at all -- where before an unmapped queue merely meant
    no QCD chips. Only a dept with NO queues mapped fails open to the old
    all-queue figures; a partially-mapped dept looks fine and is quietly
    short. **After deploying Phase 2, spot-check each dept's total
    against a known day** rather than assuming a mapping that was good
    enough for QCD chips is complete.
    NB (R8-1): the QCD Queues field accepts only
    CANONICAL names seen in QCD col D -- a queue missing from the
    Missed report's queue-only card or the Inbound report usually
    needs its RAW phone-system name (e.g. `A_Q_CSR`) added to the
    dept's **"Inbound queue aliases"** field instead (the raw-name
    space; see the two-queue-name-spaces entry in known-issues).

    **Answered-on-hold attribution (2026-07).** The same Dept Config row now
    carries a **`Final Dept Labels`** field: the raw CDR "Departments"
    org-chart strings (`Customer Success`, `Patient Intake - Supplies`, ...)
    that belong to this dept. It feeds ONE thing -- the answered-then-
    abandoned-ON-HOLD carve-out in the Inbound report's dept attribution,
    which matches `inbound_calls.final_dept`. The dept's own name always
    matches without being listed. A label may belong to only one dept -- save
    rejects a duplicate claim. **Verify by re-running
    `runInboundQcdParityCheck`: the `onHold` column should stop reading `0.0`
    on every dept.** Expect a few depts' inbound figures to rise slightly the
    first time; that is the fix landing, not a regression.

    **A label you leave OUT now falls back to the ENTRY QUEUE, so blank is a
    legitimate answer (2026-07).** Originally an unmapped label meant the call
    attributed to no dept at all; it now attributes by `entry_queue`, i.e.
    wherever the call would have counted had nobody answered it. So the field
    is for OVERRIDING entry-queue attribution when the answering agent's dept
    differs from the queue the caller entered -- not a prerequisite for the
    call being counted.

    **The one case where you MUST leave it blank: a label that two depts share.**
    `Field Ops` and `Field Ops Power` carry both `Field Operations (Market
    Activity)` and `Field Operations (Markets)` interchangeably in Raw Data, so
    no mapping is correct for either -- save will refuse to put a shared label
    on both (one-call-one-dept), and putting it on one silently steals the
    other's calls. Because these two queues have no crossover agents, leaving
    both labels unmapped attributes their on-hold abandons by entry queue, which
    is right. If the phone system is ever fixed to emit distinct labels per
    queue, map them then.
15. `TARGET_SS_ID` Script Property in CDR Import: must point at
    the CDR Report spreadsheet ID. Without it, `getTargetSsId_()`
    falls back to a hardcoded ID that may not match your install.
    Set in CDR Import project → Project Settings → Script Properties.
16. Neon Script Properties in CDR Import: `NEON_HOST`, `NEON_DB`,
    `NEON_USER`, `NEON_PASS` must be set in the CDR Import project's
    Script Properties (same values as the CDR Report project).
    Without them, Neon mirror writes from the import pipeline are
    silently skipped (logged as "Neon unreachable").
17. `HMAC_SECRET` Script Property: must be set in the CDR Import,
    CDR Report, AND (since Caller Lookup) the Department Dashboard
    project's Script Properties (same value in all three).
    Used by `writeCDRRowsToNeon` and `hashPhone` (dbHistorical.js,
    reused by the insurance-number sync) to
    HMAC-SHA256 hash phone numbers for PHI protection, and by the
    dashboard's `getCallerLookup` to hash the queried number so it
    matches `inbound_calls.caller_hash`. Without it, CDR Neon mirror
    rows still write (main metric columns) but JSONB name-list fields
    and `call_history_phones` child rows are skipped; the Caller
    Lookup modal renders an "HMAC_SECRET not set" hint
    (meta.configured=false) instead of failing. **The callback worklist
    (#95) depends on it too:** a caller's number is shown only when its HMAC
    equals the call's stored `caller_hash`, so a missing or different secret
    on the dashboard makes every lookup read "Could not be confirmed".
18. Neon Script Properties + scope on the DASHBOARD project (for
    orphan-rename-to-Neon): `NEON_HOST`, `NEON_DB`, `NEON_USER`,
    `NEON_PASS` must also be set on the Department Dashboard project
    (same values), and the `script.external_request` OAuth scope
    (added to `appsscript.json`) must be consented -- after deploying,
    Run any function once in the editor (per #9). Until both are done,
    `applyOrphanRename`'s Neon mirror cleanly no-ops (logs "NEON_HOST
    not set") and the sheet rename still succeeds. This is the only
    place the dashboard WRITES to Neon.
19. `DQE_READ_SOURCE` Script Property (dashboard) -- the F1 Neon
    read-back switch read by `getDqeReadSource_()`. Unset / `sheet`
    (default) = dashboard reads the `DQE Historical Data` sheet as
    always; `neon` flips the cut-over readers (`getLatestDataDate`,
    `getCompanyOverview`, `computeSummary_`, and the IR /
    Insights builders; the `getDeptQueueExts_` derived scan also reads
    Neon via `neonGetAgentExtPairs_`; Missed Calls + the
    `computeActiveAgentsInRange_` picker subset are cut over too as of
    the DAL-cutover phase -- parity pinned by tests/unit/dal-cutover.test.js;
    since CORE-2 the picker subset also survives a trimmed/archived sheet
    on the neon path, the F-35 pattern)
    to read `dqe_history`. **Only flip to `neon` after `compareDqeSources_`
    (NeonRead.gs, editor-run via the `runDqeParityCheck` wrapper -- the Run
    picker hides `_`-suffixed functions) shows parity-clean over a
    representative range AND `dqe_history` is fully backfilled** -- otherwise the read-back serves data that lags the
    sheet.
    **Batch 6 -- the gate contract:** both read-source gates now RETURN a
    structured verdict (`{clean, compared, missingInNeon, extraInNeon,
    mismatches, error}`) instead of only logging, and **`clean` can never be
    true unless rows were actually COMPARED**: a range with zero sheet rows
    logs `PARITY INCONCLUSIVE` and returns `clean:false` with an `error`. That
    hole was REAL on the QCD gate -- `neonFetchQcdGrid_` returns a non-null
    EMPTY grid, so both sides could be empty, all three mismatch counters read
    0, and it printed `CLEAN ... gate PASSED` on no evidence. The in-source
    default range is a FIXED WEEK that ages out of the data, so that was the
    likely first experience of anyone running a gate without setting its
    `*_PARITY_FROM/_TO` properties. **Never flip a read-source flag on a result
    carrying `error` or `compared: 0`** -- the CORE-5/F-5 rule the config gates
    already followed. **Both gates also count ROWS per key (DL-1 / QO-3,
    broad-scan 2026-10-01; verdict field `duplicates`)**: a sheet holding the
    same agent-day (or queue-day) twice used to collapse to one map entry and
    read CLEAN, while the sheet path SUMS both rows -- so the flip would have
    silently halved those figures. Merge DQE duplicates with
    `previewDqeDuplicateMerge` / `repairDqeDuplicateMerge` (cdr-report, #56) and
    force re-import a duplicated QCD date, then re-run. The DQE gate now diffs
    the queue split too (DL-2: a stale Neon `queue_split`, which COALESCE
    preserves, was fetched and never compared). Pinned by qcd-report.test.js + dal-cutover.test.js. Reversible with no redeploy (set back to `sheet`); cut-over
    readers also fall back to the sheet on any Neon error. After a bulk
    rebuild (which defers the DQE->Neon mirror via `skipNeon`), run
    `backfillDQEHistoryUpsert()` (cdr-report) to populate/refresh
    `dqe_history` before relying on the read-back. **Index prerequisite
    (F1; already created in prod — a FRESH Neon would need it again):**
    `CREATE INDEX IF NOT EXISTS idx_dqe_history_call_date ON dqe_history (call_date);`
    and
    `CREATE INDEX IF NOT EXISTS idx_dqe_history_date_agent ON dqe_history (call_date, agent_name);`
    — Postgres has no stored row order; `ORDER BY call_date` at query time
    and the indexes keep the date/agent-filtered readers fast. It is resumable via
    the code-written `DQE_UPSERT_RESUME` cursor (clear it to restart from
    the top; since T-8 it is a fingerprinted JSON `{index,rowCount,key}` and
    a sheet change since the last run restarts from 0 on its own, logged),
    and takes an optional **`DQE_UPSERT_SINCE`** Script Property
    -- a `YYYY-MM-DD` floor that upserts only rows on/after that date, so
    a bulk rebuild of a few recent days doesn't redo the whole history --
    and, since BU-1, **`DQE_UPSERT_UNTIL`**, the matching ceiling (rows
    on/before it), so one re-import batch mirrors only its own dates. An
    unreadable ceiling is ignored and the log says so; one before the floor
    writes nothing. The resume pointer records its window (CTL-3,
    2026-12-28): changing either date part-way starts the new window from the
    top, so no row is left out. Since BU-2 it writes inline literals (INV-68) in 200-row
    commits instead of 37 bound values per row -- the old ~50 rows a minute
    is gone, so a batch usually finishes in one run.
    (`DIRECT_UPSERT_SINCE` is the same knob on the Direct backfill, item
    26.) Unset = full history. The Alerts modal
    shows a **Neon mirror health** line (`computeNeonMirrorHealth_`:
    sheet vs `dqe_history` `MAX(call_date)`) so a stale mirror is
    visible at a glance; a transient outage that left a date
    un-mirrored self-heals on the next import of that date -- the
    dup-guard re-mirrors the existing sheet rows to Neon (F2). The
    Alerts modal ALSO shows a **Neon read-back health** line
    (`computeNeonReadHealth_`, surfacing the durable `NEON_READ_LAST_ERROR`
    streak `recordNeonReadFailure_` writes): a failing Neon read-back
    -- which silently falls back to the sheet, so a sustained outage
    would serve stale data once the sheet ages -- is now visible to
    admins. The line renders only when Neon is configured AND (reads
    are on `neon` OR a failure is on record), warn-tinted with the
    last error + consecutive-failure count, cleared on the next
    successful read. The parity gate `compareDqeSources_` reads the
    optional `DQE_PARITY_FROM` / `DQE_PARITY_TO` Script Properties for
    its range (in-source defaults if unset). A parity-CLEAN run
    SELF-CLEARS those two properties (`clearToolParamsAfterCleanRun_`,
    via the `runDqeParityCheck` wrapper; the execution log says so) --
    set them again before any later run, or it falls back to the aged
    in-source default and reports INCONCLUSIVE.
20. Neon keep-warm (optional; only relevant once `DQE_READ_SOURCE=neon`).
    Toggle from the Alerts modal → **Neon keep-warm** section
    (`NeonKeepWarm.gs`). When enabled it sets `NEON_KEEPWARM_ENABLED=true`
    and installs the `keepNeonWarm_` trigger (every 5 min, gated to a
    weekday window). Tune the window via the `NEON_KEEPWARM_START_HOUR` /
    `NEON_KEEPWARM_END_HOUR` Script Properties (defaults 7 / 13 Central);
    the modal shows the estimated monthly compute-hours so you can size the
    window against your plan's allowance. **Neon's free tier is 100
    compute-hours as of 2026-09** (it was ~190h when the default 7-13
    window was chosen, so that default -- ~132 h/mo -- no longer fits the
    free tier at all; narrow the hours, or treat keep-warm as a paid-plan
    feature). Needs the dashboard `NEON_*` props +
    `script.external_request` + `script.scriptapp` scopes (same as the
    read-back + alerts trigger). If keep-warm shows "unreachable" pings,
    check the `NEON_*` props; pings no-op cleanly when Neon is unconfigured.
    A keep-warm ping failure does NOT pollute the DQE read-back health line
    (it connects via `getDashboardNeonConn_({skipReadHealth:true})`), so a
    warm-ping blip can't show a sticky false "read-back FAILING" while reads
    are still on the sheet -- the warm ping cannot pollute it (F29). Since NEO-3, recording is opt-IN (`{recordReadHealth:true}`, passed only by the three DQE read-back readers) -- non-DQE Neon surfaces (Inbound report/heatmap, Caller Lookup, escalation writes, config readers) neither record nor clear it, so the line is strictly a DQE read-back signal.
    **The per-call surfaces have their own row (SIG-8, 2026-12-28):**
    `percall-read` ("Per-call reads (timed out or failed)", Neon section) counts,
    per surface over the last day, the reads Neon accepted a connection for and
    did not answer (`NEON_PERCALL_READ_FAILS`, engine-written; no error text is
    kept). The page shows its sheet copy and now says "Neon took too long to
    answer" instead of "Neon was unreachable". A one-off is Neon waking up; one
    surface timing out again and again means its query is too heavy for the
    30-second limit at that window -- a shorter range, or an index. Each such
    load costs the viewer up to 30 s, because a fallback is never cached. A
    DOWN connection is not counted here: `neon-conf` and the pings show that.
21. Report cache warming (optional; `CacheWarm.gs`). Toggle from the Alerts
    modal → **Report cache warming** section (`installCacheWarmTrigger` /
    `uninstallCacheWarmTrigger`, both `assertAdmin_`-gated). When enabled it
    installs the `warmReportCaches_` daily trigger (default `CACHE_WARM_HOUR`
    = 9 Central, after the morning ingest), which pre-warms the Overview blob
    + each dept's My Department default-range summary + the all-departments
    Daily Queue Report for YESTERDAY (the exact key its modal pre-loads;
    6h `qcdAll` TTL keeps it hot -- the warm is SKIPPED when the QCD latest
    date is older than yesterday, so a late ingest can't pin an empty report
    for the long TTL) + each dept's AGENT-FREE Insights over TWO
    windows, most-used first (PERF-1): (a) the **dept-page default**
    (`latest..latest`, INV-43) -- since the N1 merge Insights renders INLINE
    on My Department and inherits that page's window, so this is what every
    manager's page load actually requests; and (b) the **launcher window**
    (last 30 days ending yesterday) the Help quick-start chips auto-run.
    Both run LAST under a SHARED 4-min runtime budget so the trigger can't be
    killed mid-warm; unwarmed depts take the cold path and the outcome line
    reports how many were skipped (across both passes). Since Batch 2 (O-4)
    the WHOLE run is budgeted (`CACHE_WARM_TOTAL_BUDGET_MS`, 5 min): the
    per-dept summaries and the qcdAll warm also stop at the budget and the
    outcome line counts them (`N summaries skipped on budget`, `qcdAll skipped
    on budget`), so the run always ends by RECORDING -- and the Health page
    warns STALE when an armed warm has not recorded in 4 days. **Warming only (b)
    was a silent miss** -- the cache key carries the window, so every first
    dept open paid a full cold aggregation while the warm sat unread.
    A 1-day window is NOT cheaper to compute than a 30-day one (both fetch
    the whole 12-month trend range, INV-29), so if the budget is tight,
    ordering is what protects the common path. **Must run in the
    dashboard project** -- CacheService is per-project, so the cdr-import
    ingest can't warm it. "Warm now" (`warmReportCachesNow`, admin) primes on
    demand. Reuses `script.scriptapp`; independent of `DQE_READ_SOURCE`
    (helps the sheet path too). Best-effort: per-dept failures are logged,
    last outcome shown in the modal. The outcome reads `ok`, `PARTIAL` (F31:
    some warms failed -- the Health `out-warm` row warns, so warms that fail
    every morning are seen) or `FAILED-ALL` (nothing warmed).
22. Deferred Neon mirror (optional; `NeonMirror.js`, CDR Import). (WKE-1: on a
    weekend or a `Company Holidays` date the 15-minute drain works but emails
    nobody; its failure rows reach the admins through #32 the next working
    day.) Defaults OFF
    -- the daily import mirrors to Neon inline as before until you opt in.
    To move the mirror off the synchronous import path: (a) run **CDR Tools →
    🔁 Neon Mirror → Install trigger** in the cdr-import project (installs
    `runNeonMirror_`, every 15 min; needs `script.scriptapp`), then (b) set the
    cdr-import Script Property `NEON_MIRROR_MODE=deferred`. The import then
    enqueues each date to the `Neon Mirror Queue` tab and the trigger mirrors
    it shortly after; the daily toast shows `Neon ⏳ queued` and per-type
    outcomes appear as `neonMirror:*` Pipeline Health rows. Verify on one
    import (queue drains, `neonMirror:*` success rows, dashboard data current)
    before relying on it. Reversible: set `NEON_MIRROR_MODE=inline` (or clear).
    Per-date sheet reads are a bounded tail-scan (F-20); if a drained date
    ever logs oddly-slow, the `NEON_MIRROR_TAIL_ROWS` Script Property
    (cdr-import, default 3000) is the window knob. A date that HARD-errors
    (throws -- not Neon-unreachable, which retries forever) is retried at
    bounded per run by `NEON_MIRROR_BUDGET_MS` (Script Property, default
    4 min; the ceiling itself is MEASURED, #70): the drain stops cleanly at the
    budget, leaves the untried dates queued with their attempt counts
    UNCHANGED, and logs a `neonMirror:budget` row naming what was left.
    Without it a multi-day outage grew the queue until one pass exceeded the
    ceiling, after which the run was KILLED at the same point every time and
    the drain could never complete — silently, because a timeout is not a
    throw and so never counted an attempt, never tripped the retry cap and
    never emailed. ONE budget row is normal catch-up; the SAME row run after
    run with the date count not falling means the queue is growing faster
    than it drains (check Neon reachability first, then raise the budget).
    A date is retried at most `NEON_MIRROR_MAX_ATTEMPTS` times (Script Property, default 8),
    then DROPPED with a `neonMirror:gave-up` Pipeline Health failure row +
    one final email -- re-enqueue it (append a row to the Neon Mirror Queue
    tab) after fixing the cause, or run the per-type backfills (IMP-6;
    duplicate-conflict-key rows, the known poison-pill cause, are now
    deduped last-write-wins inside the writers so they no longer throw).
    **Two P-2 rules (Batch 5, 2026-09-17):** (a) a date whose `Call_Legs_*`
    sheet was PRUNED before it drained is a per-TYPE terminal, not a date
    failure -- the Inbound / Outbound step logs a `neonMirror:Inbound|Outbound`
    failure row reading `SOURCE PRUNED … (terminal; not retried)`, the
    sheet-derivable CDR / QCD / DQE steps still complete and dequeue the date,
    and ONE `runNeonMirror_ SOURCE PRUNED` email names the loss at completion
    (re-import the date's source, #56, then the per-type backfill). Before
    P-2 that case threw on every run, hit the retry cap and DROPPED the whole
    date, sheet-derivable mirrors included (IMP-11 had made the loss loud but
    date-wide). (b) A hard error thrown while Neon was UNREACHABLE in the same
    run (`err.neonUnreachable`) leaves the date queued WITHOUT counting an
    attempt or emailing -- an outage is not a poison pill; only a failure
    Neon actually rejected walks a date toward `gave-up`.
    **Step order + no-skip (F12):** `neonMirrorDate_` runs the five types
    **least-recoverable FIRST** -- Inbound, Outbound, then CDR, QCD, DQE --
    and every step is attempted even when an earlier one hard-errors (errors
    are collected and thrown ONCE at the end, so the attempt-counting + retry
    cap above are unchanged). Before F12 the first hard error RETHREW
    immediately, so a CDR-side poison pill meant Inbound/Outbound were never
    attempted across all 8 retries -- and then the gave-up path dropped the
    date, permanently losing the only two types that CANNOT be re-derived
    from a sheet once the ~14-day `Call_Legs` window passes, while the step
    that caused the failure stayed re-derivable forever. Don't reintroduce a
    rethrow inside `step()`, and don't reorder the sheet-derivable types
    ahead of Inbound/Outbound. Pinned by neon-mirror-tail.test.js.
    Once trusted, uninstall the cdr-report `runDailyDQEBuild_` safety-net
    trigger so DQE isn't mirrored both inline and via the queue (harmless but
    redundant). Needs the same `NEON_*` props the inline mirror uses (#16).
23. Ingest-failure watchdog (optional; `IngestWatchdog.gs`, dashboard).
    Defaults OFF. PUSHES the same staleness signal the Overview Pipeline
    Health banner / freshness pill show passively: a weekday-morning
    time trigger (`runIngestWatchdog_`) checks DQE freshness via the
    SAME `computeOverviewPipelineFreshness_` (OVERVIEW_PIPELINE_STALE_HOURS
    = 36h) and emails `getAdminEmails_()` when no fresh DQE build has
    landed -- i.e. the daily import or DQE rebuild silently didn't run.
    Enable by running `installIngestWatchdogTrigger()` from the dashboard
    editor (admin; sets `INGEST_WATCHDOG_ENABLED=true` + installs the
    trigger); `uninstallIngestWatchdogTrigger()` reverses it. Emails ONCE
    per stale episode (re-arms on the next fresh build; OPS-1: the episode
    flag arms only on a CONFIRMED send, so a mail-quota failure retries
    next run instead of silencing the episode), skips weekends AND company
    holidays, credits 24h of staleness allowance per weekend/holiday day
    inside the gap (OPS-7 -- a zero-activity holiday's expected rows:0
    build can't false-alarm the next morning), and records a null freshness
    read as `INCONCLUSIVE` in `INGEST_WATCHDOG_LAST_RESULT` (no false alarm,
    but visible: the Health page's `out-ingestwatch` row paints it
    needs-attention, O-7; `fresh` / `stale (...)` otherwise, and STALE past 4
    days without any record).
    Tunable Script Properties: `INGEST_WATCHDOG_HOUR` (0-23, default 10
    Central) and `INGEST_WATCHDOG_STALE_HOURS` (default 36). Reuses
    `script.scriptapp` + `script.send_mail` (no new scope); best-effort
    (never throws). Complements the passive banner (#11) -- the banner is
    pull, this is push.
24. Escalations notification + activity-trail migration (optional;
    `Escalations.gs`, dashboard; INV-55). **(c, 2a) An admin can permanently
    DELETE an escalation** (mistake / test entry) from its card: row + activity
    trail in one transaction, audited as an `escalations:delete` Report Usage
    row (dept only, no PHI) -- no property, no trigger; managers never see the
    control. The delete also scrubs the escalation out of the Neon backups
    (ESC-D8, #28). **An admin can also MOVE an open escalation to another
    department** from its card (ESC-R1, S50) -- no property; recorded in the
    Activity trail. **And assign ONE escalation to several departments** by
    picking more than one in the create form (ESC-L1, S51): each department
    gets its own LINKED COPY. The `group_id` column is added automatically on
    the first escalation write after the deploy -- no migration to run; until
    then the Overview strip simply shows no "(N linked)" label. On a linked
    card an admin can also **Link department…** (add another dept's copy),
    **Remove <dept>…** (a soft removal with a required reason -- the dept's
    comments stay in the shared thread and its managers can still open it
    read-only under the Removed filter) and **Delete all linked…** (ESC-L2,
    S52). The removal columns are added automatically too. A removed
    department's card offers **Restore <dept>…** (ESC-L3, S53): it returns to
    the state it was in when removed, and the thread keeps both events.
    **Check the Health page's `esc-schema` row after the deploy** (Neon
    section): it confirms the linked-copy columns AND the
    one-copy-per-department index (`idx_escalations_group_dept`) exist. A
    warn on MISSING COLUMNS means every escalation save is failing -- the
    row's hint has the console fix; a warn on a missing INDEX means
    duplicate copies blocked the build -- its hint has the query that finds
    them (ESC-DDL / ESC-U1). (a) **`NOTIFY_ON_NEW_ESCALATION`
    Script Property** -- set to `'true'` to email the dept's managers
    (`lookupDeptManagers_`, Access Control rows; ALL managers only when
    opted in, #58) on every new escalation, and the NEW dept's managers when
    one is moved to them.
    Defaults OFF. The email carries FULL escalation detail (caller / patient /
    Trx / reason) -- a PII surface -- so leave it off until that's signed off.
    Best-effort (never blocks/fails the create); needs `script.send_mail`
    (already present) + `DASHBOARD_URL` for the deep link. (b) **§5 activity
    trail**: the `escalation_activity` table is auto-created by the first
    escalation call, read OR write (no setup() change) -- every call runs the
    schema check, bounded to once per execution and once an hour across
    executions (`escEnsureTableOnce_`, AC-5; DX-12). After deploying, run the admin editor function
    `backfillEscalationActivity()` ONCE to seed `created`/`resolved` rows for
    escalations logged before the trail existed (idempotent, safe to re-run);
    otherwise their Activity timelines render only events that happen post-deploy.
    (c) **Outage snapshot (Batch E, code-side -- nothing to set).** After each
    successful list read, getEscalations stores the OPEN rows in chunked
    `ESC_SNAPSHOT_*` Script Properties (engine-written outcome state -- the
    scope-note class, never set by hand; age-gated refresh, ~30 min). When
    Neon is unreachable the list serves that snapshot READ-ONLY, viewer-
    scoped, with a banner dating it; closed statuses are not in it, and
    every write verb still hard-fails (INV-55 unchanged). It has nothing to
    serve until the FIRST successful read after deploy -- it protects the
    NEXT outage, not the one already in progress. Clearing the properties
    just forfeits the current snapshot until the next read. **Since ESC-S1
    (2026-09-30, owner ask) the open rows' Activity THREADS are stored too**
    (`ESC_SNAPSHOT_ACT_*`, its own ~48KB ceiling beside the rows' ~48KB;
    each entry's text cut at 600 characters; a thread is stored whole or
    not at all), so Activity still opens read-only during an outage, with
    an "Offline copy from …" note. Closed and removed copies' threads are
    not in it.
    **PHI at rest here is ACCEPTED (SEC-6, owner ruling 2026-09-23).** The
    snapshot carries the open rows' patient name / caller / Trx # / reason
    -- and, since ESC-S1 (the owner's own request, 2026-09-30), their
    comments and resolution notes, which can hold PHI the same way --
    so the dashboard project's Script Properties hold PHI in plain text --
    readable by anyone with EDIT access to the Apps Script project (the
    property store is not encrypted separately and is shown in the
    project settings page). The owner ruled this acceptable because the
    store stays inside the organization's Google Workspace tenancy, like the
    CDR Report workbook itself; Apps Script is listed among Google
    Workspace's HIPAA "Included Functionality" (checked 2026-09-23). **The
    one standing condition:** the org's signed Workspace BAA must cover it
    -- if it does NOT, this ruling is void and the
    snapshot must move to a Workspace-covered store (e.g. a restricted
    sheet) or be switched off. Keep the project's editor list to admins,
    and do not copy the property values into tickets, logs or chat. The
    Health page's property inventory lists these KEYS only, never values
    (`system-health.test.js` pins that).

25. `CONFIG_SOURCE` Script Property (dashboard) -- the C2 Dept Config
    read+write source switch read by `getConfigSource_()`. Unset / `sheet`
    (default) = Dept Config is read+written on the `Dept Config` SHEET as
    always (byte-identical to pre-C2). `neon` flips `readDeptConfigRows_` to
    read the Neon `dept_config` table (one `json_agg` fetch, falls back to the
    sheet on any error/unreachable) AND routes `saveDeptConfig`/`removeDeptConfig`
    writes to that table (`neonUpsertDeptConfigRow_` / `neonDeactivateDeptConfig_`;
    list cols stored as the same comma-joined text so `dcParseList_` parity is
    exact). **Only flip to `neon` after `backfillDeptConfigToNeon()` (editor-run,
    admin) copies the sheet rows AND `compareDeptConfigSources()` reports parity
    clean.** ⚠ If the backfill was ever run on code from before 2026-08-05
    (the A-1 fix), re-run BOTH: the old helpers dropped the `Final Dept
    Labels` column (Neon's copy is blank) and the old gate could not see the
    loss. Reversible with no redeploy (set back to `sheet`); to revert
    cleanly after edits were made in Neon, copy them back to the sheet first.
    ⚠ Under `neon`, EVERY reader (the auth-path sub-queue widening included)
    falls back to the SHEET copy on any Neon error, and nothing logs it -- so a
    Neon blip serves whatever the sheet held at backfill time (a removed
    `Overview Parent` edge would re-grant access for the outage). **Since
    S2B-5 (broad-scan 2026-09-23, Batch 11) the modal keeps the sheet in sync
    for you:** a Dept Config save / deactivate under `neon` writes Neon first
    (authoritative -- a Neon failure still fails the save) and then MIRRORS the
    row to the sheet, because the sheet is also what the OTHER projects read
    -- cdr-import's capture-time queue recognition (INV-54's third consumer)
    and cdr-report's `queueOverlapAudit.js` have no Neon config reader. A
    failed mirror does not fail the save; it comes back as a ⚠ warning in the
    modal status ("the Dept Config SHEET copy was not updated") -- re-save the
    dept, or copy the row across by hand. Edits made DIRECTLY in Neon (outside
    the modal) are still not mirrored. Alert + Digest Config (C3, below) have
    no cross-project reader and are not mirrored.
    EGC-7 (2026-12-28): `digest_config` keeps one row per lower-cased address
    and department, and `alert_config` one per department whatever its case --
    a save or a backfill removes an older twin that differs only in case (the
    twin could stay the live one, so a deactivation did not take). Re-run
    `backfillDigestConfigToNeon()` before a flip if it last ran on older code.
    EGC-8: the `dept_config` CREATE / ALTER statements run at most every 6 h
    from the reader, not on every request.
    `dept_config` is created lazily (`CREATE TABLE IF NOT EXISTS`, no setup()
    change). Parity pinned by `tests/unit/dept-config-neon.test.js`. Needs the
    dashboard `NEON_*` props + `script.external_request` scope. (First of the
    config-sheets-to-Neon migration, `docs/ui-infra-roadmap.md` Track C.)
    **C3 extends the SAME flag to Alert Config + Digest Config readers**
    (`readAlertConfig_` / `readDigestConfig_` now pull rows from
    `alert_config` / `digest_config` when `CONFIG_SOURCE=neon`, identical
    parse, sheet fallback on error; backfills `backfillAlertConfigToNeon()` /
    `backfillDigestConfigToNeon()` + parity `compareAlertConfigSources()` /
    `compareDigestConfigSources()`; pinned by `tests/unit/config-neon-c3.test.js`).
    **C3 edit UIs SHIPPED:** the Alerts modal now has admin edit forms for both
    Alert Config (per-dept threshold/recipients/skip-dates, key=department) and
    Digest Config (subscribers, key=(email,department)) -- `saveAlertConfigRow` /
    `removeAlertConfigRow` (Alerts.gs) + `saveDigestConfigRow` /
    `removeDigestConfigRow` (Digest.gs), each writing the ACTIVE source. So C3
    is now flippable: backfill (`backfillAlertConfigToNeon` /
    `backfillDigestConfigToNeon`) -> compare (`compareAlertConfigSources` /
    `compareDigestConfigSources`) clean -> set `CONFIG_SOURCE=neon`. (One flag
    governs Dept + Alert + Digest config sources together.) All three compare gates (Alert, Digest, and -- since CORE-5 -- Dept Config) read Neon DIRECTLY and return `clean:false` + an `error` when Neon is unreachable, so a Neon outage (even against an empty sheet) can never print a false "PARITY CLEAN" (F-5/CORE-5); never flip the flag on a result that carries `error`. Since F42 (2026-10-14) a key that appears twice on either side (a hand-edited duplicate sheet row) fails the gate and is named in `duplicates` -- delete the extra row (the live readers use the FIRST), re-run the backfill, then compare again. Access Control is
    deliberately NOT in this flag -- it stays sheet-backed (auth availability),
    managed by the C1 editor.
26. Direct-call history backfill (cdr-import; only relevant if you want Direct
    history for past dates rather than going-forward-only). The bulk-backfill
    path (`bulkHistoricalUpdate`) now builds `Direct Call History` per date with
    the Neon mirror DEFERRED (`skipNeon`), exactly like DQE. **Since BM-1
    (2026-12-08) the bulk run copies those dates to Neon itself when it
    closes -- counts AND the per-call list (#56, #90)** -- so
    `backfillDirectCallToNeon()` (cdr-import editor) is for repairs, and the
    bulk-complete alert names it only when the run could not queue its dates.
    **To see what changed first (FO-261-16), set `BULK_HOLD_NEON=true`
    (cdr-import) before the bulk run**, then:
    set the DASHBOARD Script Properties `DIRECT_BEFORE_AFTER_FROM` / `_TO` to
    the rebuilt dates (at most 31 days) and run `runDirectBeforeAfterReport`
    (dashboard editor, admin, read-only) -- per date, each department's
    answered / missed / missed while busy / talk / answer rate and calls to
    colleagues / outside numbers before -> after, the (agent, department) rows
    added or dropped, and the five largest per-agent changes. It must run
    while the copy is held (or, on a hand repair, before the backfill);
    afterwards Neon matches the sheet and the before is gone. Without the
    hold, the summary email's per-date Neon rows before -> after stand in
    for it. The DQE twin is `runDqeBeforeAfterReport` (#56); `runBackfillBeforeAfter`
    runs both for one window in one step (BA-3, #56). Tunable Script Properties (cdr-import):
    `DIRECT_UPSERT_RESUME` (the last date fully replaced; clear to re-run from
    the top -- an older index-shaped pointer restarts on its own, DBR-1) and
    `DIRECT_UPSERT_SINCE` (YYYY-MM-DD date floor, so you mirror only the
    recently-rebuilt dates). **Since DBR-1 it REPLACES each date** (DELETE the
    date, insert the sheet's rows, one commit per date), so an agent a rebuild
    dropped no longer lingers in `direct_call_history`; the log names each
    date's stale rows removed. Idempotent (re-run safe); reuses the same `NEON_*`
    props the inline mirror uses (#16). The daily import already mirrors Direct
    inline, so this is ONLY for the bulk path -- and since BM-1 the bulk run
    does it itself when it closes (#56), so this is now for one-off repairs. **It restores the COUNTS only
    (`direct_call_history`), never the per-call list (`direct_calls`, #90)**,
    which comes back only from the date's Call_Legs tab: CDR Tools -> Make a
    date whole (#56), `rebuildDirectCallHeldDates()`, or the retention prune,
    which rebuilds it before the tab goes (PCC-1, #43). It writes Direct history across
    all backfilled dates, and managers read those figures since 2026-12-14
    (#98), so check a few dates against the raw data afterwards.
27. **Keep the coming year in this list: Admin ▾ → Holidays & exception days,
    the Company holidays tab (HOL-1, 2026-12-30).** "Suggest holidays" works
    out the usual dates through the end of next year -- New Year's Day,
    Independence Day, Thanksgiving and the day after (Employee Appreciation
    Day) ticked; Memorial Day, Labor Day and Christmas unticked until the list
    shows the company has taken them before -- and adds only what the admin
    leaves ticked. A fixed date on a weekend moves to the FOLLOWING Monday
    (owner's rule, not the federal Friday; edit the row where you differ).
    The tab adds, edits, switches off and removes rows, refuses a date
    already listed, and names any row whose date no reader can use. The sheet
    is still the list and may be edited by hand: `YYYY-MM-DD` only, since a
    typed `1/1/2027` is ignored. The Health row is amber when the
    list is empty or every date in it has passed, because a holiday that is
    not listed is an ordinary working day and every scheduled email goes out
    on it (WKE-1, #12). Company holidays -- the `Company Holidays` SHEET (dashboard-managed,
    created by `setup()`; H1) is the global "the company is closed" list, and
    the `COMPANY_HOLIDAYS` Script Property is now only its FALLBACK. One range
    per row in column A (`Dates`): a single ISO date (`2026-12-25`), an
    inclusive range (`2026-11-26..2026-11-27`), or a comma list in one cell --
    the same tolerant grammar as the Alert Config Skip Dates cell. `Label` and
    `Notes` are free text; `Active` blank/TRUE counts, FALSE parks a row
    without deleting it. Column A is plain-text pinned at creation so Sheets
    cannot coerce a lone date to a Date value (the reader tolerates a coerced
    cell anyway by formatting it in the SPREADSHEET's tz). **Precedence:** the
    sheet WINS the moment it holds one active range; the property is consulted
    only while the sheet is absent, unreadable, or has no active row --
    EXCEPT that an UNREADABLE sheet (a failed read, retried once) first
    serves its LAST-GOOD copy (`COMPANY_HOLIDAYS_SHEET_COPY`, engine state the
    code writes on every read whose ranges changed and deletes when the sheet
    reads EMPTY; ENG-8), because the property is normally cleared after the
    migration below and a failed read used to treat every holiday as a
    workday for that request. The Health row then reads
    `from sheet-copy+sheet-error`. The two
    are NEVER merged -- a property left set beside a populated sheet is
    ignored, and the Health page's `company-holidays` row (config section)
    warns about it, because team-tools (#68) reads ONLY the sheet and a date
    that lives only in the property would put the two apps on different
    calendars. **Migration from a pre-H1 install:** re-run `setup()` (creates
    the tab), copy every property token into its own row, confirm the Health
    row reads `N ranges from sheet`, then delete the property.
    Feeds: INV-35 working-day counts (Insights length-mismatch, server AND the
    client form hints via `window.__COMPANY_HOLIDAYS__`), the daily alerts +
    daily digest trigger runs (skipped on a holiday, like weekends), the
    previous-business-day walk-back (`prevBusinessDayIso_` -- the Tuesday
    after a Monday holiday assesses / covers Friday), the INV-28 prior window,
    the coaching window, both coverage checks, the ingest-watchdog + freshness
    credit, AND (R11-L) the OVERVIEW CHART AXES -- `trendIsoLabels` +
    `ovWeekdayIsoLabels_` drop weekday holidays like weekends via
    `isCompanyHoliday_`, so a weekday holiday no longer draws a false dip in
    the dept sparklines/arrows + the trend chart (no cache bump; an empty list
    = no dates dropped). Empty on both sources = no holidays = pre-S5 behavior.
    Maintain it yearly (e.g. rows for `2026-01-01`, `2026-05-25`, `2026-07-03`,
    `2026-11-26..2026-11-27`, `2026-12-25`); it is GLOBAL -- per-dept
    exceptions stay in Alert Config Skip Dates. No redeploy needed to edit.
    Pinned by `util.test.js` (precedence, failed-read fallback incl. the
    ENG-8 last-good copy, coerced-cell tz), `setup.test.js` (the text pin) and `system-health.test.js` (the row).
28. Neon backup (optional but recommended; `NeonBackup.gs`, dashboard; trigger handler `runNeonBackup_`).
    Weekly Drive export of the tables with NO sheet fallback --
    `escalations`, `escalation_activity`, `inbound_calls` (incl. journey
    JSON) -- as one-JSON-object-per-line files: a full escalations
    snapshot per run (newest `NEON_BACKUP_KEEP`=8 kept) + monthly
    partition files for the other two (current month rewritten each run --
    NB-1, 2026-12-11: rewritten from what the file already holds for every
    week window whose MD5 still matches Neon's, so only changed weeks are
    downloaded; the outcome says "N of M week window(s) unchanged, not
    re-read"; the file is byte-identical to a full fetch;
    a CLOSED month is rewritten until a run lands >= 3 days after it
    closed, then frozen -- ENG-1, 2026-09-23: before that fix a month froze
    at its last IN-month Saturday and the days after it were never backed
    up. The first run after deploying the fix writes a
    `<table>-<ym>.tail.jsonl` for every older month frozen that way -- the
    rows after the month file's last row, never an overwrite, because
    those months' journeys may already be pruned. RESTORE = the month
    file(s) + its `.tail.jsonl` if present). Enable from the Health modal's **Neon
    backup** section (or `installNeonBackupTrigger()` -- Saturdays at
    `NEON_BACKUP_HOUR`=6 Central); "Back up now" seeds the folder. The
    Drive folder is auto-created ("Dashboard Neon Backups") and its id
    persisted to `NEON_BACKUP_FOLDER_ID` -- ONLY when that property is
    unset (B2/ENG-10, 2026-10-12: a SET id whose folder is unreachable or in
    the Drive trash FAILS the run and names the id, the BU-1 rule for the
    Drive store; it no longer creates a fresh folder or falls back to the
    Sheets workbook, either of which started a second store without the
    closed-month history). Restore the folder from the trash, or run as its
    owner; to change stores ON PURPOSE set `NEON_BACKUP_STORE=sheets`, or
    clear `NEON_BACKUP_FOLDER_ID` if the folder was deleted deliberately.
    The Drive -> Sheets fallback below now applies only while no folder id
    is set. REQUIRES THE NEW
    `https://www.googleapis.com/auth/drive` OAuth scope added to
    appsscript.json -- after deploying, Run any function once in the
    editor to consent (per #9). Fetches use one string_agg round-trip
    per WINDOW (never per-row JDBC); OPS-4: months are fetched in
    ~week-sized windows so no single JDBC string carries a whole month
    of journey rows, and a month over the ~8MB file budget is written
    as `<table>-<ym>.partN.jsonl` files (a parts-month counts as
    closed). OPS-5: when `CONFIG_SOURCE=neon`, the run also snapshots
    the then-Neon-authoritative `dept_config` / `alert_config` /
    `digest_config` as `<table>-latest.jsonl` (skipped while config is
    sheet-backed -- the sheet is the backup then). Last outcome
    surfaces on the Health page (`NEON_BACKUP_LAST_RESULT`).
    **SHEETS FALLBACK (BK-1, 2026-09-28) -- for installs where a Workspace
    policy blocks the `drive` scope** ("You do not have permission to call
    DriveApp.createFolder"). When the Drive folder cannot be opened or
    created, the run writes the SAME files to a standalone workbook,
    "Dashboard Neon Backups" (self-created; id persisted to
    `NEON_BACKUP_SS_ID`), one tab per file plus an `_index` tab
    (`file | written`). Same names, same rotation/finality rules. Each tab
    is sized EXACTLY to its content (the 10M ALLOCATED-cell cap, #62) and a
    line longer than a cell's 50k-char limit continues in the next column;
    a run warns once the workbook passes 80% of the cap. **A FULL workbook
    rolls over (RO-1, 2026-12-16):** Google also refuses writes past a size
    limit that the cell count does not show ("The document cannot be
    modified. Perhaps it has grown too large?" -- each backup cell holds up
    to 45,000 characters). A write that fails that way starts "Dashboard
    Neon Backups 2" (3, ...), makes it `NEON_BACKUP_SS_ID`, and keeps the full
    one READ-ONLY in `NEON_BACKUP_SS_ARCHIVE` (newest first); the outcome
    says `rollover: ...` once. The archives stay part of the store: their
    finished months are skipped (never re-fetched -- their journeys may be
    pruned from Neon) and restore reads them; a rewritten or trashed file's
    newer copy (or tombstone) in the active workbook shadows the archive's.
    **Keep the old workbooks** -- an archive that cannot be opened FAILS the
    run; remove its id from `NEON_BACKUP_SS_ARCHIVE` only if it was deleted on
    purpose. The outcome says
    which store was used (`| store sheets (Drive unavailable: ...)`), and
    the Health section links the workbook. Set `NEON_BACKUP_STORE=sheets`
    to skip the Drive attempt entirely. **Once the workbook exists it STAYS
    the store** while no folder id is set (F15, 2026-10-14): a later run on
    which Drive works no longer creates an empty folder and switches to it
    (which re-fetched every closed month from Neon, lost the journeys
    retention had already nulled, and hid the workbook from restore). To
    move the backup to Drive on purpose, set `NEON_BACKUP_STORE=drive`.
    A restore never creates a store: with none set it refuses. **The workbook holds the same PHI
    as the Drive files** (caller hashes, journeys) -- keep it unshared,
    exactly like the CDR Report workbook. **RESTORE** (either store):
    set `NEON_RESTORE_FILE` to a file name (e.g.
    `escalations-2026-09-27.jsonl`) or a month base
    (`inbound_calls-2026-08` -- picks up its `.partN` + `.tail` files), run
    `restoreNeonBackupFile()` in the editor -- it PREVIEWS (row counts per
    file, refuses an unparseable line) -- then set `NEON_RESTORE_APPLY=true`
    and run it again: `INSERT ... ON CONFLICT DO NOTHING` in 500-row
    batches, so it only fills missing rows and never overwrites; both
    properties clear after an apply. Only the backed-up tables are
    restorable (an allowlist).
    **Three outcome rules (Batch 6, 2026-10-02).** (1) BU-1: when
    `NEON_BACKUP_SS_ID` is set but the workbook will not open, the run FAILS
    and names the id -- it no longer silently creates a fresh, empty
    workbook (which reset the rotation and orphaned the old backups). If the
    workbook was deleted ON PURPOSE, clear `NEON_BACKUP_SS_ID` and run again;
    otherwise restore access to it. (2) BU-3: a run has a 5-minute budget and
    writes the NEWEST months first; a run that stops on the budget records
    `PARTIAL` (Health warns) naming the months not reached, and the next run
    picks them up; it starts with the tables the previous run did not reach
    or left partial (BO-1). **EGC-1 (2026-12-28): the queue ROTATES** -- the
    tables a run did not reach go first next time, in the order they were
    waiting, and the one it left partial goes behind them, so a table big
    enough to use a whole run by itself can no longer keep the others waiting
    for ever (it could, until this fix). The three small config tables
    (`CONFIG_SOURCE=neon`) are written before all of them. A run that keeps
    reading `PARTIAL` week after week still means the backup needs more room:
    run `runNeonBackupNow()` by hand until it reads `ok`.
    Every backup statement has a 30 s query timeout (NTQ-2). (3)
    BU-2: a run whose only problem is a warning (e.g. the workbook past 80%
    of the cell cap) records `WARN`. Both `PARTIAL` and `WARN` hold the
    retention prune (#57), which runs only after an `ok` backup -- clear the
    cause, then "Back up now".
    **A permanent escalation delete also scrubs the backups (ESC-D8,
    2026-10-02).** After the delete commits, every `escalations-*.jsonl`
    snapshot and every `escalation_activity` month / part / tail file is
    rewritten without the deleted rows, in BOTH stores if both exist (a run
    that fell back to Sheets leaves the older Drive files behind). If a store
    cannot be opened, or a CLOSED month has not been finalized yet (rewriting
    it would stamp it final with its last days missing -- the ENG-1 rule), the
    ids wait in `NEON_BACKUP_SCRUB_PENDING`; the next backup run finalizes
    the month from Neon and retries, and `runNeonBackupScrubNow()` (editor)
    retries at once. The Health page's `backup-scrub` row shows how many wait
    and why; it never turns the backup row red. **Archived copies (SIG-2,
    2026-12-28):** after a rollover an older copy of a file can sit in an
    archive behind the newer one, when Sheets refused to delete its tab. The
    scrub now looks at every such unreachable escalation tab in every workbook
    on every run (also half-written `…~writing` tabs), deletes it, and keeps an
    id queued while a tab that names it cannot be deleted. The row then reads
    "deleted rows remain in an archived workbook … `<tab>` in workbook `<id>`":
    open `https://docs.google.com/spreadsheets/d/<id>`, delete that tab by
    hand, then run `runNeonBackupScrubNow()`. Before this fix the row said so
    once and read clean from the next run on, and the ids left the queue -- so
    **if you deleted an escalation after a rollover (`NEON_BACKUP_SS_ARCHIVE`
    is set), look once in each archive workbook for an `escalation…` tab that
    the active workbook also has, and delete it.** A restore leaves out the rows
    of any id still waiting. **What it cannot reach:** Drive keeps a file's
    earlier revisions for 30 days, and the backup workbook keeps its version
    history -- delete those by hand (File -> Version history) if a deleted
    escalation must be gone everywhere at once. A queue past 150 ids counts
    the overflow ("could not be queued") -- those ids must be removed from
    the files by hand. **Two scrub rules (B2, 2026-10-12).** ENG-11: only
    the ACTIVE store (the one backup runs write) can hold back a scrub on an
    unfinalized closed month; a store the backup no longer writes -- the
    Drive files left behind after a switch to Sheets, or the reverse -- is
    scrubbed at once, since no future run would ever finalize it. ENG-12: a
    scrub and a backup run never rewrite the same files at the same time --
    both take a short-lived file lease (CacheService, ~5-10 min); a scrub
    that finds a backup mid-write leaves its ids queued and the backup's own
    scrub step (or `runNeonBackupScrubNow()` afterwards) picks them up.
    **A month written in parts is final only once every part landed (OFB-3,
    broad-scan 2026-11-09).** A month over ~8M characters is written as
    `<table>-<ym>.partN.jsonl` files, and part1's date is what marks a closed
    month final. The parts are now written last-first, part1 last, so a run
    that fails midway leaves the month unstamped and the next run writes it
    again; before, a failure after part1 froze the month with its later parts
    missing while every later run said `ok`. **A month frozen that way before
    this deploy is not detected:** if a closed month's part files look short
    (compare a `restoreNeonBackupFile` preview with the Neon row count), trash
    its `part1` file and run the backup -- it is rewritten in full while Neon
    still holds the month (#57). Pinned by `tests/unit/neon-backup.test.js`.

29. Retired server files must be deleted in the Apps Script WEB EDITOR
    (INV-17: `clasp push -f` never deletes remote files). After deploying
    the consolidation commits, remove `PerformanceReport.gs` and
    `CompareRangesReport.gs` from the Department Dashboard project in the
    web editor -- until then their dead endpoints (`getPerformanceReport`,
    `getCompareRanges`, ...) remain callable (same auth gates as before;
    harmless but stale). Also delete `dbReporting.gs` from the CDR Report
    (cdr-report) project (TOOL-6, broad-scan 2026-10-12). The retired QCD /
    Missed surfaces were in-file edits, so no other files need manual deletion.
    **This is now DETECTED rather than remembered (Batch 4):**
    `scripts/deploy.sh` runs `node scripts/check-remote-orphans.mjs <dir>`
    before every push, which pulls the project into a throwaway temp dir and
    names any remote file with no local counterpart (matching `.gs` against the
    `.js` clasp pull writes). It warns by default and skips cleanly when clasp
    isn't authenticated, or when the pull brings back no code (it then compared
    nothing, STH-4); `STRICT_ORPHANS=1` makes it fatal. Run it standalone
    any time to check whether this item is still open.
30. `QCD_READ_SOURCE` Script Property (dashboard) -- the #3 Neon read-back
    switch for QCD, read by `getQcdReadSource_()` (QCDReport.gs). Unset /
    `sheet` (default) = `computeQcdReport_` reads the whole `QCD Historical
    Data` sheet as always (byte-identical to pre-#3); `neon` flips it to a
    WINDOWED read of `qcd_history` via `neonFetchQcdGrid_` -- a sheet-shaped
    grid adapter (the missedGridsFromDal_ pattern) so the compute loop +
    `computeMtdViolations_` are unchanged, and a one-day all-dept report scans
    ~days of rows per dept instead of all history (the windowed read is
    order-independent, unlike a sheet tail-scan). Reversible with no redeploy
    (set back to `sheet`); every path falls back to the sheet on any Neon
    error/unreachable. Independent of `DQE_READ_SOURCE` (QCD is a separate
    mirror). **Flipping the flag does NOT let you retire the QCD sheet.**
    `QueueReportEmail.gs::queueReportQcdLatestIso_` reads it DELIBERATELY and
    directly (no `getQcdReadSource_` path): it answers "did the import
    finish?", not "what data exists?", and the sheet is what the import
    writes. Trim or delete the sheet and the automated Daily Call Queue
    Report (#31) silently stops sending -- its readiness gate just never
    sees the target date. `DeptConfig.gs::scanQcdQueueNames_` reads it
    directly too (admin queue discovery); that one fails OPEN, saving with a
    warning rather than rejecting every queue name. Both are recorded in
    `cross-file-pins.test.js`'s `QCD_SHEET_ONLY_ALLOWED`, which fails the
    build if a THIRD blind reader appears. SET `QCD_PARITY_FROM`/`QCD_PARITY_TO` before running the gate --
    the in-source default is a fixed week that ages out, and an empty range is
    now reported as INCONCLUSIVE rather than clean (see #19's gate contract).
    Like #19, a parity-CLEAN run SELF-CLEARS the two properties -- set them
    again before any later run.
    **Only flip to `neon` after `runQcdParityCheck` (editor-run
    wrapper for `compareQcdSources_`, QCDReport.gs -- reads the optional
    `QCD_PARITY_FROM`/`QCD_PARITY_TO` Script Properties for its range) reports
    parity-CLEAN over a representative range AND `qcd_history` is fully
    mirrored** (the daily import mirrors QCD authoritatively per-date; a bulk
    QCD backfill is force-mode, so re-import fills gaps). The gate holds
    counts/violations EXACT but IGNORES ±1s diffs on the two duration
    fields (avgAnswer/longestWait), reporting them separately -- write-time
    `Math.round(serial*86400)` and Sheets' display formatter round a
    half-second average to different sides of the boundary,
    deterministically, so that noise is not drift and a re-import can't
    clear it (R5; pinned by qcd-report.test.js). The Health page
    surfaces a **QCD read source** row + a **QCD→Neon mirror** health row
    (`computeQcdMirrorHealth_`, sheet vs `qcd_history` `MAX(call_date)`) so a
    stale mirror is visible before you flip. **Coverage (R-1, fixed): ALL QCD
    surfaces honor the flag now** -- the `computeQcdReport_` consumers
    (Insights Queue health + the all-dept `qcdAll` report) AND the three
    formerly sheet-hardwired readers: the Overview per-dept QCD chips
    (`computeQcdSnapshots_`, windowed neon read = min(sinceIso, mtdStart)..
    today -- exactly its in-loop filter), the My Department Queue Call Data
    snapshot (`computeDeptQcdSnapshot_`, window = range ∪ MTD ∪ a 180-day
    latest-day lookback; a dept whose newest QCD row is older than 180 days
    renders no panel on the neon path -- documented divergence), and the
    freshness pill's QCD component (`neonGetMaxQcdDate_`). Every one falls
    back to the sheet on any Neon miss; on the sheet path all QCD readers now
    share one whole-sheet read per request (`readQcdSheetData_` memo). Needs the
    dashboard `NEON_*` props + `script.external_request` scope; parity pinned
    by `tests/unit/qcd-report.test.js` (incl. the R-1 snapshot/max-date tests). NOTE (NEO-3): QCD reads do NOT feed the
    DQE-only `NEON_READ_LAST_ERROR` read-back health line -- a QCD miss logs
    and falls back silently.
31. Automated **Daily Call Queue Report** email (optional; `QueueReportEmail.gs`,
    dashboard). Emails the all-departments Daily Call Queue Report (the
    `getQcdAllDepartments` company-wide QCD snapshot) for the PREVIOUS WORKDAY,
    once each weekday morning, to an opt-in subscriber list -- but ONLY after
    that day's Raw Data has been imported and processed (the readiness gate:
    `queueReportQcdLatestIso_() >= targetDate`, since QCD is the last historical
    sheet the import writes). Enable from the Alerts modal's **Daily Call Queue
    Report** section (`installQueueReportTrigger` / `uninstallQueueReportTrigger`,
    admin) -- sets `QUEUE_REPORT_ENABLED=true` + installs `runDailyQueueReport_`
    (every 30 min). WHY POLL A WINDOW not a fixed hour: the import finishes at a
    variable time; the trigger polls from `QUEUE_REPORT_WINDOW_START_HOUR`=6
    Central onward (weekdays) and sends ONCE as soon as the data has landed.
    Round-16 (owner): `QUEUE_REPORT_WINDOW_END_HOUR`=12 is CLASSIFICATION,
    not a gate -- data landing after noon still sends the same day (result
    reads "Sent ... (LATE)"; the target rolls at midnight so a stale resend
    is impossible), and the O-7 flag fires once at window end saying the
    poller keeps retrying. Dedupe stays the
    `QUEUE_REPORT_LAST_SENT` Script Property (target ISO); `QUEUE_REPORT_LAST_RESULT`
    surfaces the last outcome in the modal. Round-16 (owner): the send is ONE
    message per day -- subscriber rows marked `Cc` (new 4th sheet column /
    modal checkbox) ride the Cc line, the rest join the To line (intended
    model: a group inbox like departmentleads@ as To + a few Cc inboxes).
    One message means anyone reachable more than one way (two groups, or
    group + direct) gets exactly ONE copy -- Gmail dedupes by Message-ID
    within a mailbox, which N separate sends structurally cannot do. A send
    failure now fails the whole message into the FAILED-ALL retry path
    (safe: nobody received it); legacy 3-column sheets read as all-To. The pure `queueReportGateDecision_`
    (disabled / outside-window / weekend / holiday / already-sent / not-ready /
    ready) is unit-pinned (`tests/unit/queue-report.test.js`); it skips weekends
    + `COMPANY_HOLIDAYS`. Subscribers are the `Queue Report Subscribers` sheet
    (`Email | Active | Notes`; created by setup(), INV-12) managed by the modal's
    admin-gated `saveQueueReportSubscriber` / `removeQueueReportSubscriber`
    (config write path per INV-01: assertAdmin_ + validation + LockService +
    Logger.log audit); "Send me a preview" (`sendQueueReportPreview`) emails the
    active admin regardless of the gate. Every subscriber gets the FULL all-dept
    report (company snapshot, no per-dept slice). Reuses the extracted
    `computeQcdAllDepartments_` (QCDReport.gs -- the pure compute split out of
    `getQcdAllDepartments` so the trigger has no Session user to feed its auth
    gate, the `computeDigestStats_` convention). Needs `script.send_mail` +
    `script.scriptapp` (both present); best-effort (a run failure emails admins
    via `notifyQueueReportFailure_` + records `FAILED` in LAST_RESULT, and the
    next poll retries). **Send reliability (Round-16, O-6 correction):** the report goes out as
    ONE message (every subscriber in To); a send failure fails the whole
    message into the `FAILED-ALL` retry path -- the marker is left unset and
    the next poll retries. (The earlier per-recipient-isolated loop, whose
    partial failures were NOT auto-retried, is gone; this paragraph used to
    describe it.) The single-address preview still throws so the admin sees
    the error. Duplicate subscriber rows (hand-edited sheet) are deduped
    first-row-wins (`duplicateRow` flag + "⚠ duplicate" chip in the modal;
    Remove deletes all copies). A day whose data never lands before the window
    closes is flagged ONCE post-window (`queueReportFlagMissedDay_`:
    `QUEUE_REPORT_LAST_MISSED` property + a `LATE <iso>` LAST_RESULT + one
    admin email; suppressed on fresh installs with no prior send) and, since
    Round 16, the poller KEEPS retrying it. The Health page classifies `LATE`,
    `EMPTY` (D-1: the sheet had the date but the report computed with no
    departments -- not sent, marker not claimed, retried; a genuinely quiet day
    belongs in `COMPANY_HOLIDAYS`) and `NO-SUBSCRIBERS` as needs-attention (O-2
    landed in Batch 2, 2026-09-03); a late SEND reads `Sent ... (LATE ...)` and
    stays green. The gate check's not-ready explanation says the same.
    **INSTALLING THE TRIGGER DOES NOT SUBSCRIBE YOU (O-9).** They are two
    separate actions in the same modal section, and doing only the first is the
    most common way this engine ends up running every weekday and emailing
    nobody. Until O-9 that state was INVISIBLE: a run with an empty recipient
    list wrote `Sent <iso> to 0 subscribers`, claimed the dedupe marker, and
    the Health outcome classifier painted it GREEN (the string matches none of
    its bad-words). It now writes `NO-SUBSCRIBERS <iso> — ...`, which the
    classifier flags, and it does NOT claim the marker — so adding yourself at
    8 AM still gets you that morning's report on the next poll instead of
    tomorrow's. The modal also says it up front: with the trigger installed and
    zero ACTIVE Queue Report rows, the trigger-status line turns warn-tinted and
    reads "Installed, but NO ONE is subscribed".
    **Fastest answer when it has not arrived: Alerts → Daily Call Queue Report
    → "Why hasn't it sent?"** (also the first entry in the O-11 dev overlay,
    Ctrl/Cmd+Alt+D — same call, no need to open the modal)
    (`runQueueReportGateCheck`, admin-gated,
    READ-ONLY — sends nothing, writes no property, never touches the marker).
    It evaluates the REAL gate against the real clock, properties and sheet and
    reports every input beside the decision: target date, how far QCD data
    reaches, the already-sent marker, active subscriber count, installed/enabled,
    the window, and — the question that always follows — the NEXT window date
    and which day THAT run will target (not the day you just imported). It
    exists because every non-send path in `runDailyQueueReport_` returns
    SILENTLY: `disabled` / `outside-window` / `weekend` / `holiday` /
    `already-sent` / `not-ready` write nothing anywhere, and the trigger entry
    point is `_`-suffixed so the editor Run picker hides it too — so each
    hypothesis used to cost a day to test.
    **Two timing facts that explain most "it never came" reports, and are not
    faults:** (a) the window is 6 AM–noon Central on WEEKDAYS, so an import
    finished Friday afternoon sends nothing until Monday; (b) a run targets the
    PREVIOUS BUSINESS DAY, so Monday's run sends FRIDAY's data — the Thursday
    file imported on Friday afternoon is a MISSED day and is never auto-retried.
    Deliver a missed day with "Send to subscribers…" on the report itself.
    **Longer triage:** (1) Alerts modal → "Send me a preview" — proves the compose + send path and the data independently of the
    gate; if THAT fails the problem is data or mail scope, not the schedule.
    (2) The Report Subscribers table — is there a row with the **Queue Report**
    chip, your address, Active = Yes, and no "⚠ duplicate"? A row on the
    **Digest** side is a different subscription and does not feed this.
    (3) The "Last run:" line, which decodes as: blank = the trigger has not had
    a weekday-morning window yet (install after noon → first run is the next
    weekday); `NO-SUBSCRIBERS` = case (2); `MISSED <iso>` = the window closed
    before the import finished; `EXCEPTION-DAY <iso>` = the day is an
    all-department exception day, so there is no report to send (#81, EXD-3); `FAILED` / `FAILED-ALL` = a send or compute
    error, details in the admin email; `Sent <iso> to N subscribers` with N ≥ 1
    = it really did send, so check spam/filters. (4) Health page → the
    `trg-queuereport` row for the installed-vs-`QUEUE_REPORT_ENABLED` mismatch
    and the `Queue Report Subscribers` sheet row (a missing sheet reads as zero
    subscribers; `setup()` creates it, Operator State #6).
    Reversible: uninstall clears the flag + removes the
    trigger. Readiness reads the QCD SHEET max date (the authoritative import
    output) even when QCD reads are flipped to Neon -- so a lagging deferred
    mirror can't gate the send, though an extreme mirror lag could make the
    emailed report (which reads per `QCD_READ_SOURCE`) trail the sheet by a day.
    The send + the admin "Send me a preview" both compute through the shared
    `qcdAllDeptCachedData_` (QCDReport.gs), so a preview reuses the 6h-TTL
    `qcdAll` cache the web report warms (and warms it for the next web open)
    instead of paying the full cold all-departments compute each time.
    **Manual sends from the report modal (QV-4/5):** "Email me this report"
    (`sendQcdAllDeptEmail`, any signed-in viewer, caller-only, displayed
    range) never touches this engine's state; the admin-only "Send to
    subscribers…" (`sendQcdAllDeptToSubscribers`, single-day) CLAIMS
    `QUEUE_REPORT_LAST_SENT` when it delivers the gate's current target day
    (so the poll can't double-blast). **MFC-9 (2026-12-24): on that same
    condition -- the target day, delivered -- it also records the outcome**
    (`Sent <date> to N subscribers (manual send by <admin>)`), so a morning
    the engine recorded as LATE / FAILED-ALL / NO-SUBSCRIBERS stops showing as
    failed on Health and in the re-send console once an admin has sent it. A
    manual send of any OTHER date still writes nothing to
    `QUEUE_REPORT_LAST_RESULT`: that row is about the target day. **R18c closed the
    reverse direction:** the blast REFUSES an already-sent day unless
    `force:true` -- the confirm dialog reads `lastSent` fresh
    (`getQueueReportInit`), warns "ALREADY sent today" with the danger tone
    and a "Send a second copy" button, and passes force only when it warned;
    an unforced send that races a claim in between is refused server-side
    with a re-open message instead of double-notifying. The marker records
    only the CURRENT target day, so a repeat blast of an OLDER date has no
    record to refuse from -- the un-warned dialog says so
    ("repeat sends of an older day are not tracked").
    **R43 -- the compute budget and the PARTIAL outcome.** The all-departments
    compute calls `computeQcdReport_` up to three times PER DEPT, and each of
    those falls back to its own sheet scan when Neon is unreachable; that run
    measured 730s+ during an outage, past the ~6-minute ceiling whose kill skips
    catch blocks, so the execution vanished leaving no payload, no failure row
    and no status. It now stops itself at `QCD_ALLDEPT_BUDGET_MS` (optional
    Script Property, **default 4 min**) on a DEPT BOUNDARY -- never mid-dept,
    which would corrupt the company grand totals that accumulate per dept --
    and marks the payload partial. **You will see this as a
    `PARTIAL <iso> ...` outcome on the Health page's "Queue report -- last
    outcome" row (amber).** Nothing was sent, the day was NOT claimed, and the
    next poll retries. **Diagnose in this order:** (1) is Neon reachable? an
    outage is the usual cause and the fix is the outage, not the budget;
    (2) has the dept count grown? each new mapped dept adds up to three
    computes; (3) only then consider raising the budget -- and note the ceiling
    is ~6 min TOTAL, with the verdict block, `JSON.stringify` and the cache put
    still to run after the loop, so raising it past ~5 min just restores the
    vanishing-run failure it exists to prevent. A partial is also never cached
    (it would pin an incomplete report for the 6h TTL) and the web view shows it
    with an explicit "This report is incomplete" note.
32. Pipeline-failure watchdog (optional; `PipelineWatch.gs`, dashboard).
    Defaults OFF. (WKE-1: it does nothing on a weekend or company holiday; its
    watermark stays, so the next working day's first run emails everything
    since.) PUSHES the explicit Pipeline Health FAILURE signal that the
    System Health page ("Recent pipeline step failures") + the Overview
    Pipeline Health banner show passively: an hourly time trigger
    (`runPipelineWatch_`) scans the last `PIPELINE_WATCH_SCAN_ROWS` (=300)
    Pipeline Health rows for `status=failure` newer than a stored epoch-ms
    watermark (`PIPELINE_WATCH_LAST_TS`) and emails `getAdminEmails_()` a
    BATCHED digest of the new failures (`:DQE` / `:QCD:neon` mirror errors, a
    `buildDQE` throw, `neonMirror:gave-up`, ...). Complements the ingest-failure
    watchdog (#23): that one pushes STALENESS (no fresh DQE build at all), this
    one pushes explicit FAILURE rows (a step ran and errored). The FIRST run
    establishes a SILENT baseline (never blasts the historical backlog); each
    failure alerts at most once (the watermark advances past every examined
    row); a failed send leaves the watermark un-advanced so the same failures
    retry next run (the OPS-1 "arm only on a confirmed send" discipline).
    **EN-6 (2026-10-02):** each run also re-reads the 2 hours BEFORE the
    watermark and alerts on any failure row in it not already emailed
    (`PIPELINE_WATCH_SEEN`, a pruned `timestamp|step` list) -- a row written
    by a slow run with an earlier timestamp than one already scanned used to
    be skipped forever. The first run after this deploy only seeds that list
    (no re-send of rows already alerted). Failure rows whose timestamp cannot
    be parsed are now counted in the email instead of dropped.
    **Two failure kinds are shown on the Health page but NOT emailed
    (broad-scan 2026-10-12, Batch 4; `pipelineWatchQuietFailure_`):** an
    `inboundExport` / `outboundExport` row tagged "Neon unreachable (expected;
    copy kept)" (TOOL-2, owner -- the capture's own rows already report the
    outage; any untagged export failure still emails, #49/#50), and a
    `bulkBackfill:paused` row (PIPE-2 -- a paused or stopped bulk run's
    processed dates are absent from the QCD / CSR / CDR / Q Path sheets until
    its final archive; the operator is at the pause alert, and a completed run
    logs a success row that clears the Health row).
    Enable by running `installPipelineWatchTrigger()` from the dashboard editor
    (admin; sets `PIPELINE_WATCH_ENABLED=true` + installs the trigger);
    `uninstallPipelineWatchTrigger()` reverses it. Tunable Script Property:
    `PIPELINE_WATCH_SCAN_ROWS` (default 300). Reuses `script.scriptapp` +
    `script.send_mail` (no new scope); best-effort (never throws). Surfaces on
    the Health page as a trigger service row + a "Pipeline watch -- last run"
    outcome. The pure `pipelineWatchScan_` is pinned by
    `tests/unit/pipeline-watch.test.js`, and (O-6) a tail read that comes back
    CLIPPED above the watermark widens x4 (bounded, the F-20 pattern; pure
    predicate `pipelineWatchTailClipped_`) so a >300-row retry storm can't
    permanently silence evicted failure rows. **Piggybacked ping (Gap #3):**
    `runPipelineWatch_` ALSO dispatches `escPendingReviewPing_` (Escalations.gs)
    on every hourly run, BEFORE its own early returns -- a COUNT-ONLY, PII-free
    admin email when new `pending_review` escalation submissions have appeared
    (the designed external writer INSERTs directly into Neon, so no dashboard
    event would fire at submission time; this poll is the push complement to
    the worklist's "N awaiting review" chip). Gated by its OWN
    `NOTIFY_PENDING_REVIEW` Script Property ('true' to enable; default OFF --
    and it only runs at all while the PipelineWatch trigger is installed).
    **H3 (2026-09): NO external writer exists yet** -- team-tools has no Neon
    connection and no escalations writer (INV-55) -- so leave the flag unset
    until one ships; enabled early it only baselines and never emails. OPS-1 watermark
    (`ESC_REVIEW_PING_WATERMARK`): first run baselines silently, later runs
    email once per new batch and advance only on a confirmed send. The email
    carries count + dept names ONLY (never caller/patient/reason), so it
    composes safely with `NOTIFY_ON_NEW_ESCALATION` (the full-detail PII
    surface) staying off. Pinned by tests/unit/escalations-hardening.test.js.
    **R7 (G-1) aux signals:** each hourly run ALSO folds in two
    property-backed alerts (pure `pipelineWatchAuxDecide_`, pinned by
    pipeline-watch.test.js): a NeonBackup run whose `NEON_BACKUP_LAST_RESULT`
    isn't ok-prefixed (incl. 'skipped — unreachable'; once per run timestamp
    via `PIPELINE_WATCH_BACKUP_MARK`, re-arms on an ok run) and a Neon
    read-back failure streak (`NEON_READ_LAST_ERROR` count >=
    `PIPELINE_WATCH_READBACK_MIN_STREAK`=3; once per streak via
    `PIPELINE_WATCH_READBACK_MARK`, re-arms when the property clears). Both
    markers advance ONLY on a confirmed send (OPS-1); alerts fold into the
    failure digest or send standalone on the scan's early-return paths.
    They fire only while the PipelineWatch trigger is installed.
33. `DIAL_IN_LABELS` Script Property (dashboard; optional, R5) -- names the
    MAIN dial-in lines in the Inbound report's "By advertised line" table.
    Comma-separated `number = Label` pairs (e.g. `18668646332 = Main CSR
    Line, 19722281820 = Intake Line`); keys are digit-normalized, malformed
    tokens dropped silently (the Skip Dates grammar discipline), edits need
    no redeploy. Precedence per line: this map > the derived dominant
    first-rung agent (`inbound_calls.first_agent` -- populates going
    forward / on re-import) > the raw number. Agents' direct DIDs usually
    need no entry; only the shared/IVR main lines do.

34. `UI_FLAGS` Script Property (dashboard; optional, R7/G-3) -- admin
    UI-surface toggles. Comma-separated keys from the CURATED
    `Config.gs::UI_FLAG_SURFACES` registry (dept-team-strip,
    dept-queue-tiles, dept-missed-section, dept-qcd-side, dept-team-rings
    -- R17b, the Team Rings Data side card -- ov-user-table,
    ins-heatmap, ins-queue-health, report-headlines -- R11-M, the answer-first
    summary banners); each listed key HIDES that surface for
    ALL viewers (presentation-only -- data/endpoints/caches unchanged) while
    it's being fixed or investigated. Managed from the Health page's
    **"UI surface toggles"** editor (`getUiFlags`/`saveUiFlags`,
    SystemHealth.gs -- assertAdmin_ + registry validation + LockService +
    Logger audit; empty set deletes the property); unknown keys are silently
    dropped (`uiFlagsSanitize_`, the Skip Dates grammar discipline).
    Injected as `window.__UI_FLAGS__` (renderDashboard_) -> stamped on
    `body[data-ui-flags]` -> enumerated `!important` CSS rules in
    styles.html (which beat the render paths' inline display), plus fetch
    gates so hidden sections don't still call the server. Changes apply on
    each viewer's NEXT page load -- no redeploy. Adding a surface = registry
    key + CSS rule + optional fetch gate.
35. Neon coverage check (optional but recommended; `NeonCoverage.gs`,
    dashboard; R7/G-2). Editor-run `runNeonCoverageCheck()` (admin,
    READ-ONLY) reconciles per-date row counts sheet-vs-Neon over
    `NEON_COVERAGE_DAYS` (default 30, ending yesterday) for `dqe_history`,
    `qcd_history`, `call_history_dept`, `direct_call_history` -- findings
    per date: missing-in-neon / count-mismatch / extra-in-neon (phantoms --
    reclassified as informational `sheetTrimmed`, NOT a GAPS finding, when
    that table's read source is `neon` (B-2): a trimmed sheet is the
    retirement end state there; missing-in-neon and count-mismatch stay
    findings in both modes),
    each emailed with its runbook fix (force re-import /
    `backfillDQEHistoryUpsert` / `backfillCDRHistory` /
    `backfillDirectCallToNeon`); a sheet date cell NO reader can key (OD-6,
    Batch 5) is tallied as its own probe error naming
    `previewHistoricalDateColumns()` -- never as an extra-in-neon phantom, whose
    remedy (force re-import) would be the wrong one -- and flags zero-row WEEKDAYS on the two
    no-sheet-primary per-call tables, `inbound_calls` AND `outbound_calls`
    (holiday-aware, each floored at its own capture-start MIN(call_date);
    an outbound_calls table that doesn't exist yet -- the Option B capture
    not deployed -- is a clean skip, not a probe error; days past the
    ~14-day Call_Legs retention are unrecoverable FROM THE SHEETS, IMP-11 --
    recoverable in practice by re-importing those dates' source CSVs with
    `importBulkCSVsFromDrive` (cdr-import; its status is stated at the end of
    this item) to recreate the
    `Call_Legs_*` sheets, then re-running the backfill; do it in small batches, since
    restoring a wide window at once strains the workbook's cell ceiling. The
    true horizon is the CSV ARCHIVE's retention -- with no archive, the
    original claim holds).
    Outcome in `NEON_COVERAGE_LAST(_RESULT)` ('ok clean' / 'GAPS n
    finding(s)' / 'FAILED*', plus a ` | clock-bound: <table> d1,d2` suffix
    naming the zero-row weekdays of the no-sheet tables, O-6), surfaced as
    the Health page's "Neon coverage -- last check" row. The email lists the
    no-sheet tables FIRST so the 40-line cap can no longer cut the perishable
    findings (the 2026-09-02 email lost all of them). Only `relation "…" does
    not exist` is the clean not-created skip (O-5); a missing COLUMN is a
    probe error. Complements the MAX(call_date)-only mirror-health
    lines (#19/#30): those catch a LAGGING mirror; this catches INTERIOR
    gaps and count drift. Run after deploys that touched mirrors, or when
    a journey drill reports a 'date-gap'. It never writes -- remediation is
    always the existing idempotent re-import/backfill paths.
    **R36:** the window is also overridable per call -- `runNeonCoverageCheckFullYear()`
    (366 days) and `runNeonCoverageCheckQuarter()` (90 days) run it from the
    editor without touching `NEON_COVERAGE_DAYS`, whose store is past the
    settings page's display cap (#53).
    **G3 (cycle 261 E1) -- the always-on cross-store view.** The Health
    page's `percall-ledger` row (Neon section) lines the four per-call stores
    (`inbound_calls`, `outbound_calls`, `direct_calls`, `direct_call_history`)
    up against EACH OTHER for every workday of the last 30 days ending at the
    latest DQE date, each floored at its own capture start and skipping
    company holidays. "X empty" on a day the others hold is a write that
    missed (the F1 shape -- `direct_calls` is the one this check covers and
    nothing else did); "no per-call data at all" is a missing import. The hint
    names each store's backfill. It reads on every Health load (four small
    count queries on the shared connection); this check stays the deep,
    per-date sheet-vs-Neon reconciliation.
    **The Drive CSV importer's status (`importBulkCSVsFromDrive`, cdr-import;
    the one place that states it).** The code is finished and unit-tested, and
    the project's manifest already asks for the scope it needs
    (`drive.readonly`, #9). It has NO menu item on purpose: run it from the
    script editor with the CDR Import spreadsheet open (it asks for a Drive
    folder id there; files need `YYYY-MM-DD` in the name). Not proven live
    here: no run is on record, and the Workspace policy that blocks the full
    `drive` scope (#28) may or may not block `drive.readonly` -- a blocked run
    says "Could not access folder" and writes nothing. For dates that arrive
    as one multi-day 8x8 export, the split tool in CDR Tools -> Bulk Export
    (#56) is the usual route and needs no Drive access.
36. `EMAIL_ALIASES` Script Property (dashboard; optional, Tier C) -- maps
    sign-in alias addresses to a canonical identity so several Workspace
    addresses that route to one person resolve to the SAME role + departments.
    Comma/newline-separated `alias@x = canonical@x` pairs (tolerant grammar
    like `DIAL_IN_LABELS` / `COMPANY_HOLIDAYS`: a token missing `=`, with a
    non-email side, or mapping an address to itself is silently dropped;
    never throws). `resolveUser_` canonicalizes BEFORE the admin/manager
    lookup, so an alias inherits the canonical user's access and the returned
    identity is canonical. Unset = no aliasing. Gmail dot-normalization does
    NOT cover `john.doe`→`john` (different local parts), so the map is
    explicit. No redeploy to edit (memoized per request on the raw value).
    Also note (Tier C, same feature area, no property): a manager with
    MULTIPLE `Access Control` rows (same email, different dept) is a
    multi-department manager -- they get the header dept selector for their
    assigned subset; see the "Role model" gotcha. If a manager who should
    see several depts sees only one, check for a stale 60s auth cache or
    that all their rows share the exact same email.
    **S2B-6 (2026-09-23):** the Access Control editor now stores a row typed
    under an ALIAS address as its CANONICAL address (the save status says
    "Stored as ..."), because sign-in canonicalizes before the lookup and an
    alias-keyed row never matched. A row hand-typed into the SHEET under an
    alias still never matches -- use the canonical address there.
    **S2B-1 (2026-09-23):** manager and agent rows for one address are now
    edited independently -- saving or removing an agent entry never touches
    the same address's manager rows (manager rows still win at sign-in).
37. `ANSWER_TARGETS` + `DEPT_ANSWER_TARGETS` + `TRANSFER_TIERS` Script
    Properties (dashboard; optional, R12-25 + R23) -- the admin-tunable
    DISPLAY standards. `ANSWER_TARGETS`: tolerant `key=value` pairs
    (`global=80, band=10, direct=75`; keys from
    `Config.gs::ANSWER_TARGET_SURFACES` plus `band` = the amber width in
    points below the target, 0-50; unknown keys + out-of-range values
    silently dropped by `parseAnswerTargets_`). Unset = the seeds: global
    80% (owner 2026-08, was 92) with a 10-pt amber band. **G2:** the
    Display standards section lists which depts have a target of their own
    and which are "On the company default", and the Insights brief's top
    line carries a **Default 80% target** label for a dept with no own
    target -- under the default a red pill is the default's verdict, not one
    you chose for that dept, so set its target here before reading it as a
    signal.
    `DEPT_ANSWER_TARGETS`: per-dept overrides as `Dept=target/band` pairs
    (`CSR=92/2`), layered over the `DEPT_ANSWER_TARGET_SEED` (CSR 92/2) --
    read via `getAnswerStandardFor_(dept)`, which every dept-context
    answer judgment resolves through. `TRANSFER_TIERS`: the CSR Transfer-%
    cut points, on the tile AND every Transfer % cell (`deep=25, light=30,
    amber=32` since AC-5, owner 2026-11-04; <=deep deeper-green, <light
    light-green, light..amber INCLUSIVE amber, above amber red -- one client
    rule, `xferTier_`). **A saved `TRANSFER_TIERS` property wins over the new
    default:** if the Standards editor shows `amber 35` (saved before AC-5),
    set it to 32 there. Answer tints are
    THREE-tier (green at/above target, amber within the band, red past it)
    across the dashboard, agent app, emails, and digest verdicts --
    display/tone layer ONLY, so no cache bump; injected as
    `window.__ANSWER_TARGETS__` + `window.__STANDARDS__` (agent app:
    `window.__ANSWER_STD__`, server-resolved for the agent's dept) at
    render, so viewers pick a change up on their NEXT page load (emails at
    their next send). Edit from the Alerts modal's **"Display standards"**
    section (`saveAnswerTargets` -- assertAdmin_ + loud validation +
    LockService + Logger audit; property-only, no sheet write); the Help
    modal's "The color-coding standards" topic renders the LIVE values for
    every user. Deliberately NOT covered: the 4% abandon threshold (baked
    into written QCD Violations history, INV-50; shown read-only in the
    reference) and the per-dept ALERT thresholds (Alert Config, INV-34).
    Pinned by `tests/unit/answer-targets.test.js` + the R23 fallback pin in
    `cross-file-pins.test.js`.
    **H2 (2026-09-17) -- the resolution is PUBLISHED for team-tools.** The
    `Dashboard Standards` sheet (setup()-managed) holds one row per roster
    dept plus a `*` global row: `Department | Answer Target | Amber Band |
    Team Avg Excludes | Published At | Published By`, each the value
    `getAnswerStandardFor_(dept)` / `getTeamAvgExcludes_(dept)` resolves to
    right now. It is rewritten by `setup()`, by the Alerts modal's Display
    standards save, and by the Dept Config modal's save/remove (the three
    admin write paths that can change an input); the dashboard NEVER reads
    it. team-tools reads it (#68) so its Metrics tint the same answer rate
    against the same target/band and exclude the same names from its team
    benchmark. **Edit standards from the Alerts modal, never the editor** --
    a hand-set `ANSWER_TARGETS` / `DEPT_ANSWER_TARGETS` property is not
    republished until the next modal save or `setup()`; the Health page's
    `dashboard-standards` row (config section) reads `STALE` in that window,
    `sheet is empty` on an install that has never published, and `not
    published` before `setup()` has created the sheet. A failed publish
    never fails the save that triggered it (best-effort, logged, and the
    row shows the drift).
    - **Per-department targets are now expected (UX-2, owner 2026-10-13).**
      The Insights brief's top line is coloured by this standard, and under
      the default 80% / 10 most departments read red every month (the first
      `probeBriefThresholds` run, #76: Power, Resupply, Manual Mobility,
      Eligibility, Service, Billing and PAP all 12 months). The owner chose to
      set a `DEPT_ANSWER_TARGETS` entry per department to match each team's
      routing rather than leave the top line uncoloured. Pick each value from
      that department's own recent rates (the probe's monthly series), and
      re-check after a routing change. The My Department table's tint uses
      the same standard, so it improves too.
38. **Diagnosing "a queue's inbound calls are missing" (F1/F1b runbook).**
    A queue whose raw name `icIsQueueName_` doesn't recognize gets
    `entry_queue = NULL` and attributes to NO dept. **Do NOT probe with
    `SELECT count(*) FROM inbound_calls WHERE entry_queue IS NULL AND
    disposition='abandoned'`** -- that count unions THREE causes and only one
    is a bug (measured at 9353 here, of which the real miss was tens of
    calls). `abandon_stage='queue'` implies `entry_queue` is non-NULL, so
    every NULL-entry abandon is either `'direct'` (caller dialed a DID, no
    queue -- legitimate), `'ivr'` from a genuine auto-attendant give-up
    (legitimate; R5 recorded this bucket at ~25% of calls), or `'ivr'` from an
    UNRECOGNIZED queue -- the bug, which lands in `'ivr'` precisely because a
    queue leg carries no `Departments` value (R5's own direct-vs-ivr
    discriminator). The DISCRIMINATING probe is a journey leg-name histogram,
    because `journey` stores RAW leg names even when `entry_queue` is NULL:
    ```sql
    SELECT ev->>'kind' AS kind, ev->>'name' AS leg_name,
           count(DISTINCT c.call_id) AS calls, max(c.call_date) AS last_seen
    FROM inbound_calls c
    CROSS JOIN LATERAL jsonb_array_elements(c.journey::jsonb) AS ev
    WHERE c.disposition='abandoned' AND c.entry_queue IS NULL
      AND c.abandon_stage='ivr' AND c.journey LIKE '[%'
    GROUP BY 1,2 ORDER BY calls DESC LIMIT 40;
    ```
    Read it against `DQE_EXCLUDED_AGENTS` (cdr-import/buildDQEHistoricalData.js)
    -- that list already enumerates every queue AND pseudo-agent/IVR-node name
    in this install, so it classifies the output for you: a real queue name
    there is a miss; an IVR prompt / brand intro / ad-routing name
    (`Introduction - New`, `Universal Dialysis Center`, `PAP Advt`, ...) is
    not. PERSON names in the `'ivr'` bucket are expected on rows imported
    before the R5 direct-split went live (`abandon_stage='direct'` first
    appears 2026-07-17 here) -- they heal on re-import, not a bug. Rows
    predating the journey extension carry `journey = NULL` and CANNOT be
    diagnosed this way. **Remedy:** for a brand-prefixed `*_A_Q_*` name the
    F1b pattern already covers it; anything else goes in the dept's Dept
    Config "Inbound queue aliases" field (no redeploy). Then re-import any
    affected dates still inside the ~14-day `Call_Legs` window to heal their
    `entry_queue`; an older date needs its SOURCE re-imported first (item
    #56), then the same re-import -- operator time, not lost data. **A recognized queue still
    needs ATTRIBUTION:** `UDC_A_Q_Main` / `UUC_A_Q_Main` belong to separate
    brands with no dashboard dept, so they now surface in the discovery panel
    as unattributed until an owner maps them to a dept (or one is created).

39. **Sub-queue access widening (verify who gained what BEFORE deploying).**
    Since sub-queue Phase 0 a manager assigned to a PARENT department can also
    reach its one-level sub-queues, via the Overview parent map
    (`OVERVIEW_PARENT_OF` + Dept Config `Overview Parent`). This is the first
    time that map affects authorization rather than tile layout -- see INV-38.

    **It takes effect on deploy with NO admin edit**, because the shipped
    constant already contains `PAP -> Sales`, `PAP Q -> Sales`,
    `Spanish -> CSR`, `PAK -> Power`. So the moment this deploys: every Sales
    manager can see PAP, every CSR manager can see Spanish, every Power manager
    can see PAK -- agent-level data included.

    **CONFIRMED BY THE OWNER (2026-07), so this is no longer a question:**
    *"Managers of parent dept should have access to child queue data (including
    agents in that queue)."* All seeded pairings are intended, agent-level data
    included. Do NOT re-open this on the next read; if a FUTURE pairing should
    not confer access, that is a new decision about that pairing, not a
    reconsideration of the rule.

    The knob, if a specific pairing ever needs revoking: clear that dept's
    `Overview Parent` cell in Dept Config. Note it will also stop nesting on the
    Overview tile grid -- one cell, two meanings, which is the trade-off of
    reusing the existing map. Splitting them would need a second map in code.

    **When NOT to use this map: two INDEPENDENT queues that merely share a
    manager.** The `Overview Parent` cell does four things at once -- nests the
    Overview tile, turns on the My Department combined view + per-dept
    subtotals, folds the child's queues into the parent's QCD rollup
    (`queuesForDept_`), and confers access. If all you need is the last one, use
    **multiple `Access Control` rows with the same email** instead (Tier C
    multi-department manager -- the Access Control admin modal's dept picker is
    a multi-select). That grants per-dept data access with no relationship
    implied: both depts stay independent tiles, neither appears in the other's
    My Department table, and nothing is rolled up. Using the parent map here would
    misrepresent the relationship in every rollup, not just the tile grid.

    **`Field Ops Power` is settled (owner, 2026-07) and is deliberately NOT in
    the parent map:** *"Field Ops Power isn't necessarily a child queue in the
    same way as the other child queues and should still be represented as a
    separate queue, but the same manager(s) should be able to see both Field Ops
    and Field Ops Power data."* So the action for this pair is TWO ACCESS
    CONTROL ROWS per shared manager, not a Dept Config edit. Do not "finish" the
    parent map by adding it. (Related, and also settled: the two
    `Field Operations (...)` labels stay UNMAPPED in Final Dept Labels -- see
    item 14.)

    Admins and all-departments managers are unaffected (they already hold every
    dept). A department with no children is unaffected -- 11 of 14 here.

40. **Per-queue split backfill -- cheap inside the 14-day window, an operator
    job outside it (do this right after deploying sub-queue Phase 1).**

    The DQE per-queue breakdown (col AI / `dqe_history.queue_split`) is computed
    from `Call_Legs_*`, and `DeleteOldSheets.js` prunes those sheets at **14
    days** (#43). The per-leg queue identity exists nowhere else in the
    workbook, so:

    > **A date whose `Call_Legs_*` tab still exists is a force re-import away
    > from being split. A date past the prune needs its SOURCE re-imported
    > first (item #56), then the same force re-import.**

    **Owner correction (2026-09-16):** this item previously said such a date
    could NEVER be split and that no backfill or re-import would recover it.
    That was wrong. The 14 days bound what the CDR Import workbook can HOLD at
    once, not what is available to re-import — so a missed date costs operator
    time, not the data. Until a date is rebuilt, Phase 2 correctly falls back to
    all-queue figures for it and says so in the UI.

    The urgency is real but it is COST, not permanence: in-window is one force
    re-import per date, out-of-window adds a source re-import to each.

    **Order matters.** Deploy `cdr-import` and `cdr-report` FIRST, let one build
    run, then force a re-import for each surviving date (the normal force
    re-import path -- the build rewrites that date's rows with the split). Only
    then deploy the dashboard, though deploying it early is harmless: every row
    fails open to the rollup until splits exist.

    **Verify:** `DQE Historical Data` should be 35 columns wide with JSON in col
    AI (e.g. `{"A_Q_CSR":{"u":5,...}}`), and `dqe_history` should have a
    `queue_split` column. The build widens the sheet itself -- Sheets does not
    auto-expand columns -- so a 34-wide sheet after a successful build means the
    build did not actually run against it.

    **No new Script Property or trigger.** This item exists because nothing in
    the code will tell you that you missed a date: the dashboard looks correct
    while quietly serving all-queue numbers for every date you did not reach.

41. **"A department's totals changed after a re-import" -- the queue-split
    attribution audit.**

    Expected after sub-queue Phase 2: a dept that shares agents with another
    dept SHOULD drop, because it stopped counting the other dept's calls. What
    is NOT expected is volume vanishing from every dept at once.

    Phase 2 fails OPEN on an unmapped DEPARTMENT (it keeps the all-queue
    rollup), but **NOT on an unmapped QUEUE inside an otherwise-mapped dept** --
    those calls are narrowed out of that dept and land nowhere. From the
    dashboard the two look identical: a number went down.

    **A quiet window is not a mapping fault (QSV-1, 2026-12-24).** When none
    of a department's roster rows in a window carry one of its queues, the
    narrowing used to be dropped for that window ("mapping mismatch") and the
    department shown its agents' ALL-QUEUE figures. For a small sub-queue that
    is simply a day its own queue was silent, and a one-day view -- My
    Department's default, the daily alert and digest, the agent-day header --
    hit it often. The window now keeps its zeros when two things hold: every
    queue name seen on those rows is mapped to SOME department, and the
    department's mapping matched a roster row in the last four weeks. **So an
    unmapped queue name now costs more than its own volume:** while one
    appears on a department's rows, that department's quiet days still fall
    back to all-queue figures. Keep the Health page's `queue-unmapped` row
    clear (this audit names the queue and the row to edit). `meta.queueSplitQuiet`
    on the My Department payload marks a window kept at zero this way;
    `meta.queueSplitFellOpen` still marks one shown as all-queue.

    **A renamed queue (QSV-2).** Each window a report shows -- the selected
    one, the prior one, each trend month -- is judged on its own. If a raw
    queue name changes (a phone-system cutover) and only the NEW name is
    listed, earlier periods show all-queue figures rather than zero. The page
    then says so (QSV-5): a note under the date controls on My Department,
    the Individual Report and Insights names the earlier period (and any trend
    months) counted over all queues, and tells an admin where to fix it. The
    right fix is still to keep the OLD name in "Inbound queue aliases" beside
    the new one: then both periods narrow, the comparison is like for like,
    and the note goes away.

    **Run `auditQueueSplitAttribution()`** (dashboard project, editor,
    admin-gated, read-only; optional `QUEUE_SPLIT_AUDIT_DATE` = YYYY-MM-DD,
    default = the latest date in DQE Historical Data). It prints every queue in
    that date's split, which dept claims it, each dept's narrowed totals, and a
    reconciliation ending in one of two verdicts:

    - *"Every queue is claimed by exactly one dept, so no volume was dropped"* --
      the de-duplication worked; the fall is the fix.
    - *"CLAIMED BY NO DEPT"* rows plus a dropped rung/answered tally -- that is
      the missing volume. It also names the depts whose roster agents worked the
      orphan queue, which is almost always the row that needs editing.

    **Fix:** add the RAW queue name exactly as printed to that dept's
    **Inbound queue aliases** in Dept Config (the QCD Queues field takes only
    CANONICAL names seen in QCD col D, which is why a raw name like `A_Q_CSR`
    or `A_Q_Intake` belongs in the aliases column). No redeploy; effective on
    the next request.

    It also flags a queue claimed by TWO depts (double-counted) and a dept whose
    mapped names appear nowhere in the split (a raw-vs-canonical mismatch).

    **When the audit reconciles but a specific agent's number still looks
    wrong**, drop to `sampleQueueSplitCallIds()` (**cdr-import** project,
    editor, read-only, writes nothing). Col AI stores per-queue COUNTS, not call
    ids, so "CSR answered 269 on A_Q_CSR" cannot be checked against the phone
    system without re-deriving the legs — this lists the ids per agent per
    queue so they can be pulled up individually.

    Optional Script Properties, all in the **cdr-import** project:
    `SAMPLE_AGENT` (one agent, exact name as it appears in DQE col C),
    `SAMPLE_QUEUE` (one raw queue name, e.g. `Backup CSR`), `SAMPLE_MAX_IDS`
    (ids printed per agent+queue, default 25).

    **It verifies itself, and the verdict is the part to read.** For every agent
    it recomputes the split through the REAL `dqeQueueSplitForAgent_` and
    compares against what col AI actually stored; only agents marked `OK` can be
    sampled with confidence. `MISMATCH` prints both figures and means either the
    tool's parse drifted from the build's or the sheet is stale relative to Raw
    Data. **Scope trap:** it reads the `Raw Data` tab, which holds only the MOST
    RECENTLY IMPORTED date — to sample an older date, re-import it first, and
    its `Call_Legs` source must still exist (pruned at 14 days).
    **G5 (cycle 261 E1) -- the standing signal.** This audit is editor-run, so
    the Health page's `queue-unmapped` row (Config section) does its first
    step every load: over the last 14 days of per-queue split it lists each
    RAW queue name that no department claims (`inboundQueuesForDept_`, matched
    as the narrowing matches), with its rings and days. Warn = a queue whose
    calls `QUEUE_SPLIT_SCOPE=dept` leaves out of every department; fix it in
    Dept Config's "Inbound queue aliases" (#14), then run this audit for the
    date's full picture. It reads through the active DQE source (#19).

42. **`QUEUE_SPLIT_SCOPE` — the per-dept queue-narrowing switch (dashboard
    project). Default `off`.**

    **Production state: `dept`** — set on purpose by the owner some time
    before 2026-10-20 (confirmed that day). So the live numbers are the
    narrowed ones described below. One consequence worth knowing: an agent on
    two rosters who worked none of a department's queues in the window gets
    no My Department row there and is listed under "roster agents with no
    data" instead (IDLE-1, the summary cache's v24).

    Values: `dept` (narrow each agent-day to the department's own queues, the
    sub-queue Phase 2 behavior) | anything else, including unset, = `off` (every
    figure is the all-queue rollup). A typo'd value is treated as `off`, never
    as on.

    **Why it defaults off, and why that is not timidity.** The narrowing is
    applied by `applyQueueSplitToRows_`, which is called from exactly ONE place
    — `computeSummary_`. So it reached the My Department agent table and the
    manager digests, while the Company Overview, Insights, the Individual
    Report, the Missed Calls report and the low-answer-rate ALERT engine all
    continued reporting all-queue figures for the same department and window.
    That left two live definitions of "a department's calls" on screen at once:
    a manager comparing the Overview tile against the My Department totals saw
    two different answer rates with nothing explaining the gap, and the alert
    threshold was evaluated on a different number than the dashboard displayed.
    For an internal reporting tool whose entire value is being believed, one
    consistent definition beats a more accurate definition applied to a
    minority of surfaces.

    **The ship list is COMPLETE (adoption round, 2026-08-15).** Every DQE
    reader now routes through the shared narrowing: the Missed Calls report
    (counts AND the K..AC timeline, rebuilt from the split's per-queue `mt`),
    the Individual Report, Insights, the Company Overview (tiles, 90-day and
    YTD trends — the company HERO stays all-queue on purpose: company-wide,
    every call counts exactly once), the low-answer-rate Alerts engine (the
    threshold now fires on the number the dashboard displays), the manager
    digests (via computeSummary_), the agent app (KPIs, trend, missed
    list, history), and -- since F29 (2026-10-14; it shipped after this list)
    -- the Agent Day view's header + missed rings and the My Department
    inline panel's day strip, narrowed to the row's own dept (its combined-view
    group, else the page's dept, when the viewer owns it). Deliberately NOT narrowed: `computeActiveAgentsInRange_`
    (the IR/Insights agent-picker grouping — inclusion, not figures) and the
    DQE-silence watchdog's day read (#44 — with narrowing on, "my roster
    rang zero times on MY OWN queues while they took calls" is exactly the
    blind-spot signal it exists to catch).

    **Flip checklist:** (1) run `auditQueueSplitAttribution()` (#41) and fix
    any unmapped raw queue names it reports (Dept Config → "Inbound queue
    aliases", #14); (2) set `QUEUE_SPLIT_SCOPE=dept` (Script Property, no
    redeploy); (3) spot-check a crossover agent's dept — CSR vs Spanish is
    the canonical pair: the agent's calls should PARTITION between the two
    views instead of appearing in full in both, and the Overview tile, the
    My Department table, Insights, and the agent's own app should all agree.

    **What changes when you flip it.** ON: each department sees only its own
    queues' calls, so a crossover agent (one on two departments' rosters, e.g.
    CSR + Spanish) no longer contributes their other department's calls to
    both. OFF: that over-count returns on the three parent depts (Sales / CSR /
    Power) and the My Department chip says so in as many words. **It is a
    large effect, not a rounding one** -- measured 2026-09-01, the agents on
    Spanish's roster worked `A_Q_CSR`=116 calls against `A_Q_Spanish`=17 in
    the same window, so Spanish's OFF-mode figures run roughly **8.6x** its
    real volume; 14 crossable agents span 6 department pairs. CSR/Spanish is
    the canonical pair to spot-check. Reversible
    either way with no redeploy — the scope is part of the `summary:v29` cache
    key — and since the adoption round, of EVERY narrowed surface's cache key
    (missed / individual / insights / companyOverview / overviewChartYtd /
    agentHome / agentHist carry the scope suffix, the CORE-3 pattern) — so a
    flip cannot serve the other mode's payload anywhere for the TTL.

    **Prerequisite for it to do anything at all:** the Phase 1 pipeline must
    have populated DQE col AI (`Queue Split`) for the dates being read, and the
    department's queue names must be mapped so the RAW names in the split match
    (Dept Config → "Inbound queue aliases"; see #14 and #41). If they do not
    match, the reader now keeps the all-queue rollup and says "queue mapping
    mismatch" rather than reporting the department as zero — but that is a
    fail-safe, not a substitute for mapping the queues.

    Verify with `auditQueueSplitAttribution()` (#41) before and after a flip.

    **Two diagnostics, two different questions -- don't substitute one for the
    other.** `auditQueueSplitAttribution()` (#41) asks *is a raw queue name
    mapped to no department* (a configuration fault that silently drops
    calls). `queueOverlapAudit()` (cdr-report, CDR Tools -> 🔍 Diagnostics ->
    "Queue Overlap Audit", read-only) asks *does one CALL get counted by two departments, and
    by how much* -- it reports cross-queue call overlap, parent/sub-queue
    summation, which queues each roster actually worked, and the crossover
    agents. It is what sizes the paragraph above.

    **SETTLED (2026-09-01) -- the Daily Call Queue Report's per-queue figures
    are NOT double-counted, so do not re-investigate that.** QCD counters key
    on mutually exclusive RAW queue names, and the overlap audit found ZERO
    calls appearing in both CSR's and Spanish's queues: CSR's `418` +
    `A_Q_Spanish`'s `18` = `436` is exact. The double-count this item is about
    is a DQE per-agent effect (a row is keyed (date, agent) with no queue
    dimension, INV-10) and does not reach the QCD queue counters.

43. **The `Call_Legs_*` retention prune (`DeleteOldSheets.js`, cdr-import) —
    install `runRetentionPrune_` via the CDR Tools menu ("🗑️ Retention
    Prune → Install trigger (daily)", ~3 AM) and REMOVE any pre-existing hand-made
    trigger on `deleteOldCDRSheets` so it doesn't run twice.** The ~14-day
    per-day-sheet retention it enforces is load-bearing well beyond disk
    hygiene: the inbound/outbound journey backfills, the per-queue split
    backfill window (#40), and the deferred mirror's pruned-sheet detection
    all assume it runs — and when auditing "how far back can X be rebuilt",
    this trigger's cadence IS the answer. **Since P11 the DASHBOARD reads
    these tabs too** (the callback worklist's number lookup, #95, by the
    `Call_Legs_<date>` name and the raw column layout): it is why a number
    can be shown for about two weeks only, and a rename of the tab prefix or
    a moved raw column is now a two-project edit (`callback-worklist.test.js`). Since R27 (2026-08) that answer is
    exact year-round: the prune compared fractional days between LOCAL
    midnights, so a window spanning the November fall-back transition pruned
    a day early and the effective retention was 13 days for ~2 weeks each
    autumn. It now compares whole calendar days via `Date.UTC`. Since the C-3 fix (2026-08) each
    run logs a `retentionPrune` Pipeline Health row (success + deleted
    count, or failure), so a broken prune surfaces on the Health page's
    "Recent pipeline step failures" and via the PipelineWatch push; a long
    silence on that step means the trigger is NOT installed. Proof-of-life:
    the most recent `retentionPrune` row's timestamp.
    **Batch E:** the dashboard surfaces this window on the Health page --
    `legs-horizon` (which day-sheets survive) and
    `retention-risk` (which surviving dates `inbound_calls`/`outbound_calls`
    are missing, each with its ~last recoverable day). **Both read the CDR
    IMPORT workbook, where the tabs are, through `CDR_IMPORT_SS_ID` (#95;
    BRS-8, 2026-12-18)** -- they used to read the dashboard's own workbook,
    find no tabs and say "no sheets" in a muted row. With the property unset,
    or the workbook unopenable, both rows now WARN "not checked" and say
    which; "no Call_Legs_* sheets found" is kept for a workbook that was read
    and holds none. The deadline phrasing
    uses `NC_RETENTION_DAYS_` (NeonCoverage.gs), a dashboard-side MIRROR of
    this file's `RETENTION_CUTOFF_DAYS` -- an INV-06-style sync obligation:
    change the prune window and change the mirror in the same commit. A
    drifted mirror only mis-dates the warning; recoverability itself is
    derived from which sheets actually survive.

    P-2 (Batch 5): a queued deferred-mirror date whose sheet the prune already
    removed no longer parks at the retry cap -- its Inbound/Outbound mirror is a
    per-type terminal and ONE `SOURCE PRUNED` email names it (#22).

    **Recovery holds (ING-5, broad-scan Batch 8).** A `Call_Legs_*` tab
    recreated to RECOVER an over-age date is, by definition, older than the
    cutoff, and the prune used to delete it again the next night. It now skips
    any tab held in the `RETENTION_HOLD` Script Property (cdr-import; tab name
    -> hold-until, dropped once expired) and the run's Pipeline Health row
    names the held count. `importBulkCSVsFromDrive` holds every tab it creates
    for `RETENTION_RECOVERY_HOLD_DAYS` (3); **a tab recreated BY HAND needs
    `holdCallLegsForRecovery()` run from the editor** right after, or the
    first prune removes it. Rebuild / backfill the date inside the hold. The
    importer also re-fills an EMPTY leftover tab from an earlier failed import
    and removes a tab its own failed write created. Since IG-1 (broad-scan
    2026-10-01) it holds each tab the moment it is imported (and re-holds one a
    re-run skips), stops at the bulk time budget, and reports a per-file failure
    instead of "Could not access folder" -- re-run to continue.

    **Only the EXACT importer name is pruned (TOOL-4, broad-scan 2026-10-12).**
    The tab-name pattern is anchored (`^Call_Legs_YYYY-MM-DD$`), so a suffixed
    copy -- "Call_Legs_2026-09-01 (2)", what Sheets names a duplicated recovery
    tab -- is never aged as that date and deleted with the original; it is kept
    (a name the prune does not understand is not acted on). Delete such copies
    by hand once you are done with them.

    **Never-imported tabs are KEPT (PIPE-2, broad-scan 2026-10-01).** The prune
    used to be age-only, so a tab the import never landed (stalled pending loop,
    future-dated tab, lost hold) was deleted with its day never in history. An
    over-age tab is now deleted only when PROVEN imported -- its name is in the
    `lastSheets` memo or its date is in DQE / QCD Historical Data -- and every
    other one is kept and named in the `retentionPrune` row ("KEPT N
    never-imported"). **To clear one:** import it (Manual Processing for that
    date) or delete the tab by hand. If the history check itself fails, nothing
    unproven is deleted and the row is a FAILURE. Its companion on the import
    side: a date that fails to import is retried on at most 3 runs (one email),
    then PARKED with an `autoImport:parked` failure row -- the
    `PENDING_IMPORT_FAILURES` ledger (cdr-import) holds the attempts; it clears
    itself once the tab is processed or deleted, and a `success` row on the same
    step says no parked date remains. The pending window now ends at TODAY, so a
    future-dated tab can no longer hide the real ones.

    **Imported but still OWED is kept too (F9, broad-scan 2026-10-14).** A date
    in history whose per-call capture is still owed -- queued in the `Neon
    Mirror Queue` tab (deferred mode, an outage outlasting the window) or held
    in the `PENDING_IMPORT_FAILURES` catch-up ledger -- keeps its tab, named in
    the row ("KEPT N still owed a per-call capture"). It clears on its own once
    the drain or the catch-up finishes the date; a PARKED ledger date stays
    until you fix it (above) or delete the tab. A failed read of either list
    keeps the tab and fails the row, like the history check. **A date still
    queued or failed in the bulk run's Neon copy (`BULK_NEON_PENDING`, #56) is
    owed the same way (BRS-2)** -- that copy reads the tab -- and a split tab
    waiting on it says so in the row; a queue that cannot be read keeps the
    tab and fails the row.

    **And a last check right before the delete (OFB-4, broad-scan 2026-11-09).**
    Three things can fail inside an import that otherwise succeeded -- so the
    tab was remembered and nothing was queued: the DQE build (while QCD
    wrote), the Direct Call History build, and the per-call capture on a
    Neon-unreachable day in the default inline mode. A tab that has passed
    every check above is now looked at once more: DQE must hold the date, or
    Pipeline Health must show its newest DQE build for that date as a success
    (a rows:0 success is a day with nothing to build); Direct is rebuilt from
    the tab if its sheet lacks the date -- or, since PCC-1 (2026-11-24), if
    Neon lacks the date's `direct_call_history` rows, or holds counts with
    calls on them but no `direct_calls` row (the per-call Direct list, whose
    ONLY source is this tab); the per-call backfill is run for the
    date if Neon lacks it. The tab is deleted only when all three are whole,
    else it is kept and named in the row with what it owes ("KEPT N still owed
    something built from the tab"). **To clear one:** CDR Tools -> Make a date
    whole for that date (#56), or delete the tab by hand if the date is not
    wanted. While Neon is down every over-age tab is kept (one probe a run,
    no failed backfill per tab), so a long outage grows the import workbook --
    the price of not losing per-call history that exists nowhere else. The
    check runs under the import's script lock; with an import running, or
    past ~2.5 minutes of checks, the remaining tabs wait a night ("wait for
    the next run's last-chance check"). It adds an `inboundBackfill` /
    `outboundBackfill` row most nights, which is normal. Pinned by
    `tests/unit/retention-prune.test.js`.
    **Split tabs (SPL-1 / FO-261-14):** a `Call_Legs_*` tab the multi-day
    split wrote (recorded in `SPLIT_TABS_CREATED`) is judged by the split's own
    rule once its 30-day hold ends -- deleted when the build ledger (#96) shows
    a DQE rebuild after the split, otherwise kept and named ("KEPT N split
    tab(s) not yet rebuilt") -- and skips the F9 / OFB-4 checks, so the prune
    never writes an old date's per-call capture to Neon (owner option a).
44. **DQE-silence watchdog (`DqeSilenceWatch.gs`, dashboard) — the
    cross-check born from the Field Ops Power blind spot. Enable it.**
    Defaults OFF like every flag-gated engine: editor-run
    `installDqeSilenceWatchTrigger()` (admin) sets
    `DQE_SILENCE_WATCH_ENABLED` + installs a daily trigger (handler `runDqeSilenceWatch_`) at the hour named
    by `DQE_SILENCE_HOUR` (0-23, default 11 Central -- after the ingest AND
    the DQE build, so moving it EARLIER makes every run assess an
    incomplete day); `uninstallDqeSilenceWatchTrigger()` reverses both. Each weekday run
    assesses the PREVIOUS business day (holiday-aware): a department whose
    mapped queues (`getDeptQcdQueues_`, INV-54) show QCD 'Total Calls'
    volume while ZERO DQE rows match its roster (exact names, INV-04 — the
    same predicate the My Department table lives by) grows a silence
    STREAK; one email per episode to `getAdminEmails_()` once BOTH
    thresholds pass — `DQE_SILENCE_MIN_DAYS` (default 2) consecutive silent
    days AND `DQE_SILENCE_MIN_CALLS` (default 5) CUMULATIVE queue calls, so
    a 1-2-call/day dept (Denials) still alerts within a few days instead of
    never crossing a per-day bar. Recovery (any DQE row) ends the episode
    and re-arms. Why it exists: on 2026-06-17 the phone system dropped the
    `A_Q_FieldOps_Power` token from the caller-ID column the DQE build keys
    queue recognition on; per-agent data for Field Ops Power + Denials
    vanished silently for TWO MONTHS while QCD kept flowing, and nothing
    cross-checked the two. The DQE read goes through the DAL
    (`getDqeReadSource_`-aware), the QCD read through `readQcdGrid_`;
    an unreadable source is INCONCLUSIVE (state untouched, never a false
    alarm). **SIG-5 (2026-12-28): that day is read again on the next run**,
    before the run's own day (`DQE_SILENCE_RECHECK`, engine-written, at most 5
    days and none older than 14). It used to be skipped for good. If the day is
    still unreadable once a later one can be read, it is given up on and named:
    the outcome leads `WARN — …` for that one run. Health page: the `trg-dqesilence` readiness row + the
    `out-dqesilence` outcome row (`DQE_SILENCE_WATCH_LAST_RESULT`,
    prefix-coded `ok` / `SILENT n dept(s)` / `INCONCLUSIVE …` (O-7:
    needs-attention, not green) / `ERROR`; B2/ENG-2, 2026-10-12: a dept still
    dark after its one alert keeps the row `SILENT (already alerted) …`
    naming it, rather than returning to `ok` while nothing changed). Spot-check any time
    with `runDqeSilenceCheckNow()` (admin; assesses now, no email). State
    lives in `DQE_SILENCE_STREAKS` (engine-written; clearing it just resets
    open episodes). Pinned by `tests/unit/dqe-silence-watch.test.js`. The
    Overview tile's companion surface is the per-dept `dqeSilence`
    queue-lens badge (since `companyOverview` v28) — the PULL view to this
    engine's PUSH, same detector shape over the trailing 7 chart days.

45. **Sign-in notifications (`notifyLoginEvent_`, Auth.gs/doGet) — ON by
    default; set `LOGIN_NOTIFY_ENABLED=false` to silence.** Emails
    `getAdminEmails_()` on the FIRST sighting of any address at doGet —
    granted or DENIED — and again when that address's outcome class changes
    (denied → manager after an Access Control grant; a dept reassignment; a
    revocation; the key is `admin` / `manager:<depts>` / `denied`). Repeat
    visits with an unchanged outcome are silent — it is a who-showed-up
    signal, not a page-view log. Expect a burst on rollout day: every
    existing user's first post-deploy visit is a first sighting. State:
    `LOGIN_NOTIFY_SEEN` Script Property (JSON, engine-written; capped at
    ~300 addresses. At the cap the OLDEST entry is evicted and the new
    address is RECORDED, so a new address costs exactly ONE mail and known
    addresses keep change-detection. It previously notified WITHOUT
    recording, which made every visit a fresh "first sighting" and emailed
    without limit — and MailApp's daily quota is shared with alerts,
    digests and the queue report, so that "extra signal" was paid for by
    the channel carrying the real signal. Accepted trade-off of eviction: a
    long-dormant address pushed out by churn re-notifies once as a first
    sighting. Clearing the property just re-arms first-sighting mails). Best-effort inside doGet's try/catch — can never block a render.
    A denied-attempt mail includes the grant runbook (Access Control row, or
    `EMAIL_ALIASES` for an alias address, #36). Pinned by
    `tests/unit/login-notify.test.js`.

46. **`AGENT_ROLE_ENABLED` — the agent-role resolution switch (Phase A of
    docs/agent-role-plan.md; default OFF).** Unset (or anything but `true`),
    an Access Control row whose Role is `agent` resolves to role `none` —
    exactly the pre-agent behavior, so the deployed code is dark until you
    flip it. Set to `true` and `resolveUser_` resolves agent rows to the
    fail-closed agent identity (`agentDept`/`agentName` only; the per-dept
    and no-dept gates -- `assertDeptAccess_`, `escAssertRowAccess_`,
    `assertManagerOrAdmin_` -- refuse it by ALLOWLIST, and since A-1 the
    Inbound / Direct / Outbound resolvers go through `assertManagerOrAdmin_`
    too, so no resolver denylists on `role === 'none'` any more). **Since Phase B an agent
    with the flag on lands on the "My Performance" app** (agent.html — own
    numbers + team aggregates; rank line ships hidden). **Go-live for the
    CSR pilot:** deploy → add the CSR agent rows in the Access modal's
    Agents section (email + dept + roster-name picker) → set
    `AGENT_ROLE_ENABLED=true`. Sign-in notifications (#45) will confirm each
    agent's first visit; `agentHome` rows land in Report Usage. **Staged rows
    get NO welcome email** (F1, 2026-10-14): an agent row saved while the flag
    is off is staged silently and the modal says so; the welcome email
    (#58) goes only to a new grant that can actually sign in. **Since G3
    (2026-10-15) the deferred address waits on a pending list** (the
    `AGENT_WELCOME_PENDING` Script Property, engine state -- don't hand-edit
    it): the Access modal's Agents section shows "N staged agents have no
    welcome email yet" and tags each row "welcome pending". After you set
    the flag, reopen Admin ▸ Access and press **Send N welcomes**
    (`sendPendingAgentWelcomes`, admin-gated; at most 40 a click, the rest
    stay listed; a failed send stays listed; an address whose agent row is
    gone is dropped). It refuses while the flag is off,
    `ACCESS_WELCOME_EMAIL=false` or `DASHBOARD_URL` is unset, so nothing
    leaves the list unsent; **Clear the list without sending** is the opt
    out. Nothing sends on the flip by itself -- the flag is a hand-set
    property, so the send is always your click. Rows staged BEFORE this
    deploy are not on the list (the pre-F1 code had already emailed them);
    to queue one, remove it and add it again while the flag is off.
    Prereqs for a working agent row: the
    Access Control row needs Department + Role=`agent` + Agent Name matching
    that dept's `DO NOT EDIT!` roster entry EXACTLY (the editor validates
    this; hand-edited sheet rows are not validated until touched by the
    editor). Manager rows on the same email win over agent rows. Sign-in
    notifications (#45) key agents as `agent:<dept>`, so grants/moves email
    the admins like any other outcome change. Pilot team: CSR (owner,
    2026-08-14). Pinned by `tests/unit/agent-role.test.js`.

47. **`NEON_EGRESS_BUDGET_MB` (dashboard) -- arms the Health page's Neon
    read-volume gauge.** OPTIONAL, and the gauge works without it: the
    "Neon read volume (month to date)" row always reports MB + read count
    for the current UTC month, but stays MUTED until you declare a budget,
    then reads ok/warn at 80%. Set it to your Neon plan's monthly
    public-transfer allowance. **Why it exists:** the allowance was
    exhausted mid-month with managers live (2026-08-18) and the Neon-only
    surfaces -- Escalations, Inbound + heatmap, Direct, Caller Lookup,
    journey drills, agent wait chips -- fell to their "unavailable" states
    until the month rolled over, with no warning: every probe on the Health
    page reported Neon as REACHABLE throughout, because a Neon that has
    spent its allowance IS reachable. **Read it as a FLOOR, not a meter.**
    `neonNoteEgress_` (NeonRead.gs) counts the payload bytes this project
    pulls at EVERY Neon read (OD-3, Batch 6: the monthly backup, the coverage
    check, escalations, the Missed enrich, the inbound audits and the
    config-source reads included -- `neon-egress-coverage.test.js` fails on
    an unmetered `executeQuery`; before OD-3 only the 14 bulk report fetches
    were counted, so a backup month ranked `dqe` while the backup was what
    tripped the cap -- expect the gauge to read HIGHER from the first backup
    after that deploy and re-tune the budget on a month of honest figures);
    wire framing and TLS overhead are not in it, and the counter is a
    deliberately lock-free read-modify-write (the presence-map discipline)
    so concurrent executions can lose an increment. Over budget is proof of
    a problem; under budget is NOT proof of headroom. The counters live in
    the `NEON_EGRESS_MTD` Script Property, reset themselves on the 1st
    (UTC), and are code-written -- you never set that one. **Per-surface
    attribution (EA-1):** every `neonNoteEgress_` callsite passes a surface
    label ('dqe', 'inbound', 'heatmap', 'qcd', ...), so the Health row now
    appends "top: <surface> N MB, ..." -- read THAT ranking before picking
    an egress-reduction lever; the biggest lever depends on which reader is
    spending. Distinct labels cap at 24 (overflow folds into `other`); a
    counter stored before this shipped upgrades in place, with earlier
    reads that month left unattributed. **A SECOND counter lives in the
    cdr-report project** (`cdrNoteEgress_`, `neonEgress.js`), under the SAME
    `NEON_EGRESS_MTD` key in that project's own store -- Script Properties are
    per-project, so the Health page structurally CANNOT see it. Read that one
    from CDR Tools -> 🔍 Diagnostics -> "Neon Read Volume (this project)"
    (`showNeonEgress()`); the real month-to-date total is the SUM of the two.
    Why it matters: when the allowance blew a second time the dashboard
    counter read ~196 MB against a 5 GB cap -- about 4% of the overage -- and
    the rest was in projects nothing was watching, including the two daily
    per-call export triggers (#49/#50) that `json_agg` a whole window each run.
    **A THIRD counter lives in cdr-import (EG-1, 2026-12-11)**, same key, same
    shape, its own store: CDR Tools -> 🔁 Neon Mirror -> "Neon read volume
    (this project)". It counts reads only (mirror writes are not egress) --
    the shared neonWrite.js id lookup on every daily mirror, the bulk run's
    key lists, the backfills' date lists, the insurer hash list, the
    date-whole ledger. The month's total is the SUM of all three projects;
    `cdr-egress-metering.test.js` fails on an unmetered reader in either
    sibling project. General levers if it climbs: the
    6 h report TTL plus the `reportFreshnessTag_` key suffix (#19) --
    every cached serve is a Neon fetch avoided -- then payload-shape
    slimming (json_build_object -> array) and SQL-side rollups on whatever
    the ranking names.

48. **`COACHING_DELIVERY_ENABLED` — the weekly coaching delivery engine
    (F-e).** Install/arm from Admin ▾ → Coaching → "Install weekly trigger"
    (sets the flag + a Monday 8 AM Central trigger for `runCoachingDelivery_`;
    Uninstall removes both). Each armed run recomputes the coaching flags,
    upserts them into Neon `coaching_flags` (one OPEN card per (dept, agent);
    a continuing flag refreshes metrics + times_flagged, never duplicates;
    recovered agents are reported but NEVER auto-closed — the coach decides),
    and emails **admins only** (owner ruling — managers are not copied until
    release) and only when there are NEW flags (MailApp quota is shared, B3).
    A run whose admin email OR a held manager email did not send records
    `NOTIFY-FAILED` (RUN-2); its note says how many flags were really kept
    pending for the next run (RUN-6: as many as fit one Script Property --
    the rest are on the worklist only).
    **First armed run emails one larger batch** — every currently-qualifying
    agent lands as NEW; consider "Run now" (dsConfirm-gated, full run) to see
    it land before trusting the schedule. Outcomes in
    `COACHING_DELIVERY_LAST`/`_LAST_RESULT` (OPS-8 prefix-coded: `ok …` /
    `skipped (…)` / `ERROR: …`); the Health page's trg-coaching/out-coaching
    rows track install-vs-flag mismatches like every flag-gated engine. A
    `skipped (Neon unreachable)` run persisted nothing and sent nothing —
    flags are re-derived from DQE history on the next run, so nothing is
    lost. The worklist itself (Admin ▾ → Coaching) works without the engine
    armed; it just stays empty until a delivery or "Run now" populates it.
    Release path (owner-gated): swap the `assertAdmin_` gates in
    `getCoachingWorklist`/`updateCoachingFlagStatus`, un-hide the menu item,
    widen the email recipients — all surfaces were built so release is
    gate-swapping, not rebuilding. Pinned by `tests/unit/coaching.test.js`.
    - **Step 5b (2026-10-16): release prep.** Each department can carry its
      own gates (`COACHING_DEPT_RULES`, set in the worklist's "Gates by
      department" -- a blank box keeps the company default), and the #77
      manager layer can make a dept's gates stricter. Flags now close as
      **Met / Rotated / Dismissed** (older `resolved` rows read as Met). Each
      weekly run also sends, per department with NEW flags, the email its
      managers will get -- **held for admins**: `coachingManagerRecipients_`
      is the ONE place that decides who receives it, and it returns the
      admins until release. "Email me the manager version" previews it.

    **CO-1 (2026-11-05):** the Gates by department cards save one at a time
    (a busy button, a status beside it) or together with **Save all changes**
    (`saveCoachingDeptRules`: every department validated first, one locked
    write, so a bad value saves nothing). A department may use a **flat
    answer %** gate instead of the team-relative pair -- flag anyone under
    that share of their rings, plus the missed-rings gate (`flatRatePct` in
    `COACHING_DEPT_RULES`); the manager layer does not apply to the floor.
    **SF-4 (cycle 261):** the trigger and "Run now" stamp
    `COACHING_DELIVERY_STARTED`; the Health row compares it with
    `COACHING_DELIVERY_LAST`, so a run killed at the execution ceiling reads
    INTERRUPTED instead of leaving last week's ok green.
49. **Inbound Calls tab export trigger — the heatmap's sheet fallback stays
    fresh only if this runs.** The abandon heatmap degrades to the
    `Inbound Calls` tab when Neon is unreachable
    (`InboundReport.gs::inboundHeatmapSheetFallback_`), and that tab is a COPY
    of Neon refreshed by `exportInboundCalls` — so an outage shows data only
    through the last export run. Install the daily refresh from the CDR
    Report spreadsheet: CDR Tools → "📥 Inbound Calls Tab" →
    "Install daily export" (runs `runInboundCallsExport_` at 9 AM script-TZ: incremental
    export + retention prune, one `inboundExport` Pipeline Health row per
    run). **Broad-scan 2026-10-12, Batch 4:** (a) TOOL-2 (owner): a run that
    cannot CONNECT to Neon logs a failure row tagged "Neon unreachable
    (expected; copy kept)", which the Pipeline-failure watchdog (#32) does not
    email -- every OTHER export failure (a SQL error, the cell cap) still
    emails, and the Health page shows both. (b) TOOL-1: the incremental run
    also re-reads every OLDER date whose `inbound_calls` rows changed since the
    previous run (`updated_at` past the engine-written
    `INBOUND_EXPORT_WATERMARK`; newest first -- the first 10 always, then as
    many as fit in a 4-minute budget (XDR-1; it was 10 a run), the rest held
    in `INBOUND_EXPORT_PENDING`; the run's Pipeline Health note says how many
    it re-exported and names what is left) -- a parked-then-fixed date, a force
    re-import of an older day, the PC-1 rewrite (#72) and the BF-1 backfill now
    reach this copy by themselves (both bump `updated_at` since this batch; a
    rewrite run BEFORE this deploy still needs the one-time re-export below).
    Clearing the watermark just re-baselines. (c) TOOL-3: fresh rows are
    APPENDED first and the old copy of those dates removed after, so a failed
    write (e.g. at the cell cap, #62) leaves the previous copy in place.
    **One-time after deploying the schema
    extension** (cols 16–17, Call Start / Is Internal): run
    `exportInboundCalls('<capture-start-ISO>', '<today-ISO>')` once from the
    editor (CTL-1, 2026-12-28: the export reads a week at a time, oldest
    first, and halves the piece when a read hits the 30 s limit, so a long
    range is safe; the log names each piece done, and if the run is cut short,
    run it again from the day after the last one named)
    so historical rows gain the two new columns — until then old rows
    have blank Call Start and fall out of the fallback heatmap (same rule as
    Neon's pre-extension null `call_start` rows). Retention: the prune keeps
    `INBOUND_EXPORT_KEEP_DAYS` days (Script Property, default 400) so the
    tab and the fallback's tail read stay bounded. The fallback itself needs
    no flag — it fires only when the Neon read fails, never caches, and the
    panel caption discloses "data through <date>".
    **The tab also carries the call-path drill's fallback (cols 18–22:
    Journey / Origin Agent / Origin Dept / Related Call Id / Related Call
    Kind)** — `getCallJourney`'s inbound arm degrades to it through
    `inboundCallJourneySheetFallback_`, same two-arm auth (the F-4 gate
    reads the DQE sheet, so it survives the outage); the outbound arm degrades
    to the Outbound Calls tab the same way (`outboundCallJourneySheetFallback_`,
    #50 -- DOC-7: this item used to say it had none). The Journey column is the tab's only
    HEAVY one (0.2–6 KB/cell), so a row is written with its journey only
    when its date is within `INBOUND_EXPORT_JOURNEY_DAYS` (Script Property,
    default 90) **at the time it is exported**. Nothing blanks it afterwards:
    the daily export writes yesterday's rows with their journey and they
    keep it for the tab's whole retention, so in steady state the tab holds a
    journey for every kept row -- a blank cell means the row was written by a
    seed, a long backfill or a changed-date re-export when it was already
    older than the window (the drill then serves the entry→final summary,
    disclosed in the overlay caption). This item used to say rows older than
    90 days have a blank cell; that is true only of those three cases (scan
    F53). **What that window does NOT bound
    (OFB-5, broad-scan 2026-11-09):** the tab's share of the 10M-cell cap
    (#62). Cells are rows x columns whether or not they hold anything, and --
    per the above -- the window bounds what a seed or re-export of OLD dates
    writes, not the bytes a year of daily exports accumulates; the cell cost is
    set by `INBOUND_EXPORT_KEEP_DAYS` alone -- calls a day x workdays kept x
    24 columns -- and the same holds for the Outbound tab at 12 columns (#50).
    The export now drops the EMPTY columns right of its headers on every run
    (a new tab is 26 wide; a column holding anything is left alone), and the
    Health page's two "Outage copy" rows show each tab's cells and percent of
    the cap. If those rows grow toward the cap, lower the keep days: the
    prune then removes the oldest rows on the next run.
    **The copy is watched, and repairs its own order (OFB-1 / OFB-2).** The
    Health page (Sheets section) has a row per tab: the date the copy runs
    through, how many workdays that is behind the daily data (one is the
    normal morning gap; two warns), whether its rows are out of date order,
    and the last `inboundExport` / `outboundExport` run -- "no run in the last
    250 entries" means the daily export is not installed. Order matters
    because the outage readers read from the bottom and stop early when an
    older date sits below a newer one. A run that fails after appending an
    older date now still sorts, and a no-argument run re-sorts an
    out-of-order tab BEFORE it connects -- so CDR Tools -> Inbound Calls Tab
    -> Refresh now repairs the order even while Neon is down. A failed run
    also keeps its place: the older dates it had not reached stay in
    `INBOUND_EXPORT_PENDING` and the next run starts there.
    **Deploy order matters on a fresh/empty tab:** push the 24-col export
    BEFORE installing the trigger or running the seed, or the first run
    writes narrower rows whose new cells stay blank until a manual
    re-export of those dates.
    **The tab also carries the DIRECT-LINE callback figures' fallback (cols
    23–24: First Agent / First Ring Sec, FO-2).** When Neon is unreachable,
    `getOutboundDirectCallbacks` / `getOutboundDirectRepeats` read this tab
    and the Outbound Calls tab (#50). **One-time after deploying FO-1/FO-2,
    in this order:** (1) push cdr-import -- its next capture adds
    `inbound_calls.first_ring_seconds` and fills it for the dates it writes
    (older rows stay NULL = "ring unknown", which the misdial filter keeps in
    the rate); then, from the cdr-import editor, run
    `previewFirstRingBackfill()`, take a Neon backup (dashboard: Admin ->
    Health -> Back up now) and run `backfillFirstRingFromJourney()` (BF-1),
    which derives the ring for older rows from their stored journey -- the
    first journey leg naming the line owner, whose length on an unanswered leg
    is exactly what the capture computes. Rows it cannot decide (no journey,
    no leg naming the owner, an answered leg) stay NULL; it only ever writes
    NULL rows, so it is safe to re-run, and a run cut short by the time budget
    continues where it left off. Read its log: it says how many it derived,
    how many of those are misdials, and how many stay unknown; (2) push cdr-report and run
    `exportInboundCalls('<earliest-date-you-want-covered>', '<today-ISO>')`
    once from the editor, so existing rows gain the two cells -- until then
    the fallback names the line rung only from the first re-exported date, and
    says so (`fallbackCoverageStart`); (3) push the dashboard. Every reader
    takes the ring through `to_jsonb(c) ->> 'first_ring_seconds'`, so a
    different order degrades to "ring unknown" rather than failing. The two
    columns are ~+9% on this tab's width; team-tools reads the tab by header
    name (#68), so appending them changes nothing there. Pinned by
    `tests/unit/inbound-export.test.js` + `tests/unit/heatmap-fallback.test.js`
    + `tests/unit/journey-fallback.test.js` + `tests/unit/outbound-fallback.test.js`.

50. **Outbound Calls tab export trigger — the keystone of the Neon-outage
    story.** `outbound_calls` had no sheet primary, so an outage took THREE
    surfaces fully dark at once: the Outbound report, the call-path drill's
    OUTBOUND arm (`getCallJourney({kind:'outbound'})`) and Caller Lookup's
    per-call outbound section. `cdr-report/outboundCallsExport.js` mirrors the
    table into an "Outbound Calls" tab and those three now degrade to it.
    Install the daily refresh from the CDR Report spreadsheet: CDR Tools →
    "📤 Outbound Calls Tab" → "Install daily export" (runs
    `runOutboundCallsExport_` at 9 AM script-TZ: incremental export +
    retention prune, one `outboundExport` Pipeline Health row per run; a
    not-yet-created `outbound_calls` table is a clean `no-table` skip, not a
    failure -- but a check that could not be READ is one, CTL-6; it used to be
    logged as the same clean skip). The three Batch 4 rules of #49 apply here too: a Neon-down
    failure is tagged and not emailed (TOOL-2), changed older dates are
    re-read (`OUTBOUND_EXPORT_WATERMARK` / `OUTBOUND_EXPORT_PENDING`, TOOL-1),
    and the write appends before it removes (TOOL-3).
    **One-time seed:** run `exportOutboundCalls('<capture-start-ISO>',
    '<today-ISO>')` once from the editor (read in weeks like #49's, CTL-1) so
    the tab covers history rather than only the last 30 days (the no-arg seed window). Do this while Neon
    is REACHABLE — the export reads Neon, so it cannot be run to escape an
    outage already in progress; the copy is a standing insurance policy, not
    a recovery tool.
    Retention: the prune keeps `OUTBOUND_EXPORT_KEEP_DAYS` days (Script
    Property, default 400); the heavy `journey` column is written only for a
    row whose date is within `OUTBOUND_EXPORT_JOURNEY_DAYS` (default 90) when
    it is exported, and kept thereafter -- so only a seed, a long backfill or
    a re-export of an old date leaves it blank, and a path drill on such a row
    renders the summary rather than the timeline (the Inbound tab's cols
    18–22 rule, #49). Column order is a CONTRACT — the
    dashboard readers index this tab BY POSITION, so append any future column
    at the END, never between. The watch, the self-repairing sort, the
    per-date progress and the cell-cap sizing are the Inbound tab's, word for
    word (#49, OFB-1 / OFB-2 / OFB-5): this tab is the larger of the two by
    rows, so its Health row is the one to watch against the cap.
    The fallbacks themselves need no flag: they fire only when the Neon read
    fails, are never cached, and disclose `fallbackSource`/`fallbackThrough`.
    The journey drill's outbound arm additionally RE-DERIVES its two-arm
    entitlement from the Inbound tab's related-call columns (21–22), so a
    manager's reach during an outage is exactly what it is on the live path —
    never widened. Pinned by `tests/unit/outbound-fallback.test.js`,
    `tests/unit/journey-fallback.test.js` and `tests/unit/caller-lookup.test.js`.

51. **`AGENT_EMAIL_DOMAINS` (optional) — widens where an Individual Report may
    be emailed.** The IR Export menu's "Email to agent…" resolves the
    recipient server-side: an agent's registered `Access Control` address is
    always preferred (EGC-4, 2026-12-28: also when the row is under ANOTHER
    department, for an agent on both rosters -- unless their rows name two
    different addresses), and a TYPED address (only possible for an agent with no
    row) must be on the SENDER's own email domain. Set this property to a
    comma/space-separated list of extra domains (`@other.com, third.com` —
    the `@` is optional) if staff work under more than one company domain.
    Unset = sender's domain only, which is correct for a single-domain
    Workspace. It never widens WHO may send (that is `assertDeptAccess_` plus
    roster membership) — only which addresses a typed one may use.
    **The recorded-address path is the one to prefer:** adding an
    `Access Control` row (Role=`agent`, Agent Name = the exact roster
    spelling) for an agent removes the typing step entirely and with it the
    only mis-delivery risk the domain gate cannot catch. Rows are readable by
    this feature whether or not `AGENT_ROLE_ENABLED` (#46) is on — a row is a
    recorded address, not a grant of the agent app. Pinned by
    `tests/unit/ir-send-to-agent.test.js`.

52. **Sheet coverage check — the interior-gap detector for the historical
    sheets.** `runSheetCoverageCheck()` (SheetCoverage.gs, dashboard editor,
    admin-gated, READ-ONLY) walks a window (`SHEET_COVERAGE_DAYS`, default 30,
    ending yesterday) and flags BUSINESS DAYS with zero rows in each
    dashboard-read historical sheet — `DQE Historical Data`, `QCD Historical
    Data`, `Direct Call History` — holiday-aware (`COMPANY_HOLIDAYS`) and
    floored at each sheet's own earliest date.
    **Why it exists:** every other signal watches the trailing edge or one
    dept. If the import skips a Tuesday and Wednesday's run succeeds,
    freshness goes green and Tuesday is gone — permanently, silently, and
    every report covering that window averages over a day that is not there.
    #35's Neon check can't see it either: it compares the two sides, so a date
    missing from BOTH produces no finding.
    **It opens no Neon connection**, so it works during an outage — which is
    exactly when a missed import is most likely and least likely to be
    noticed. Run it monthly, and after any known import trouble.
    Outcome is OPS-8 prefix-coded in `SHEET_COVERAGE_LAST` /
    `SHEET_COVERAGE_LAST_RESULT` (`CLEAN` / `GAPS n` / `FAILED-READ n` when a
    sheet READ threw -- O-12: a read error is reported as such, never as a
    MISSING sheet) and rendered as the Health page's "Sheet
    coverage — last check" row; admins are emailed ONLY when there is a
    finding. A gap's fix is per sheet (force re-import the date; for Direct,
    `runDirectCallBuild()`), and each finding names it.
    **Weekly trigger (recommended):** `installSheetCoverageTrigger()` from the
    dashboard editor arms `runSheetCoverageWeekly_` (Mondays ~7 AM script-TZ)
    and sets `SHEET_COVERAGE_ENABLED=true`; `uninstallSheetCoverageTrigger()`
    removes both. A check nobody remembers to run is not a control, and the
    gap it finds is by definition one that produced no other signal --
    a clean week is SILENT (admins are emailed only on a finding), so arming
    it costs nothing in noise. Like the other flag-gated engines the handler
    NO-OPS on a property read when the flag is off, and the engine is in the
    Health page's trigger-readiness matrix WITH its flag, so
    installed-but-disabled is flagged rather than reported as armed. Pinned by
    `tests/unit/sheet-coverage.test.js`.
53. **Script Properties past the settings page's 50-row display cap.** The
    dashboard store holds ~90 keys and the Apps Script settings page shows only
    the first 50, so a key past the cap cannot be added or edited there. Set or
    clear it from code instead: paste a one-off function into any `.gs` file in
    the web editor, e.g.
    `function setTemp() { PropertiesService.getScriptProperties().setProperties({ DQE_PARITY_FROM: '2026-08-05', DQE_PARITY_TO: '2026-08-12' }); }`,
    Run it once, then DELETE the function so the next deploy does not ship it.
    The complete read view of the store is the Health page's folded "All Script
    Properties (inventory)" section (the `PROP_REGISTRY_` bullet in CLAUDE.md).
    **The two PIPELINE projects have no registry and no inventory view**, so
    their optional diagnostic pins live only in their own file headers. The two
    that nothing else names: `QUEUE_OVERLAP_DATE` (cdr-report
    `queueOverlapAudit.js`) and `TRANSFER_PREVIEW_DATE` (cdr-import
    `inboundCalls.js`) -- each a `M/D/YYYY` date an editor run reads when it
    cannot show a prompt. Clear them after use; a stale pin silently narrows the
    next run to that one day.
    **The store's TOTAL is capped too (PROPS-1):** 500 KB across every key,
    and a full store makes EVERY property write in the project fail --
    the engines' `*_LAST` outcome stamps, the escalation outage snapshot,
    sign-in tracking. The Health page's `props-store` row (config section)
    shows KB used, the percentage, and the three largest key FAMILIES
    (numbered chunks folded, e.g. `ESC_SNAPSHOT_*`), and warns at 80%. The
    two escalation snapshots self-cap at ~48 KB each; if the row warns,
    look first for a large UNRECOGNIZED key in the inventory below it.

54. **Caller Lookup's Neon index is a one-time manual step.** `CallerLookup.gs`
    queries `inbound_calls` by `caller_hash`; the index it expects,
    `CREATE INDEX IF NOT EXISTS idx_inbound_calls_caller_hash ON inbound_calls (caller_hash)`,
    is created in the Neon console by hand (the outbound writer auto-creates its
    own hash index; the inbound writer does not). Without it every lookup is a
    sequential scan -- slow, not wrong.
    **How to read a result (CLR-1 / CLR-2, 2026-12-23).** Every result opens
    with how far the call records reach. A plain grey line ("Call records on
    file through <date>") means they are current. A warning box means the
    list may be short: Neon was unreachable and the tab copies answered
    (they stop where Neon stopped), or recent days are not in the records
    yet. For those days the lookup searches the raw `Call_Legs` tabs and
    lists what it finds first, under "From the raw call data" -- date, time,
    direction, who, talk time; no call path. That search needs
    **`CDR_IMPORT_SS_ID`** on the dashboard project (#95); without it the
    warning says the raw data could not be searched. A day with no raw tab
    held (older than the retention window, #43) cannot be checked from the
    dashboard at all, and the warning counts those days.
55. **The `DO NOT EDIT!` insurance reference block (cols X-AG) has exactly one
    reader, which finds the block from the header row.** (RST-2, 2026-12-29:
    `insuranceBlockStart_` takes the first filled header after the blank
    column that ends the department block, so INSERTING department columns
    before that blank needs no code change; it falls back to column 24.)
    `cdr-report/insuranceNumbers.js::readInsuranceNumberRows_`
    reads ten columns from there (`INSURANCE_BLOCK_START_COL`=24 ..
    `INSURANCE_BLOCK_END_COL`=33 give the width and the fallback) and feeds
    Neon's `insurance_numbers` table via the editor-run `syncInsuranceNumbersToNeon`
    (no trigger, no menu item); the dashboard's insurer labels read Neon only.
    Changing its WIDTH = edit both constants, `clasp push` cdr-report, re-run the
    sync. Every live dept-block reader stops at the FIRST BLANK header from
    column F, so keep at least one blank header column between the last dept
    column and the insurance block; nothing reads column U or any hyperlink on
    the sheet. (Verified across all four projects 2026-09-03 when `Sales MWC`
    took column U -- see docs/known-issues.md "Sales MWC".)
56. **Reprocessing historical dates.** (To see WHICH dates are owed something, and what to run for each, read the `History Status` tab first -- #105.
    To have the chain below run by itself for everything owed, use CDR Tools ->
    Finish what is owed… -- #106; this item is what it does, and what is left
    for a person.) **Start with CDR Tools -> Make a date
    whole… (G1, 2026-10-15)** when a date is MISSING something rather than
    WRONG: it reads a per-date ledger (the Call_Legs tab, the date's rows in
    the six history sheets, its row count in the six Neon tables), runs only
    what is owed -- a NON-force import for missing core sheets (it never
    deletes a history-sheet row that exists; like Manual Export it re-stages
    Raw Data and the two Output sheets with that date, and -- since RB-3,
    when it takes the daily write path instead of the bulk queue -- that
    import also refreshes the date's Direct rows and per-call records from
    the Call_Legs tab under the current rules, as any daily import does),
    then the per-call and Direct / mirror catch-ups -- and shows the ledger
    before and after. A date that ends whole leaves the failed-import ledger (so it
    un-parks a parked date) and is remembered. Without the Call_Legs tab it
    can still re-mirror from the sheets but says which sheets it could not
    rebuild. In deferred mirror mode it queues the mirrors and says so. For
    rows that EXIST but are wrong, use Manual Export (force) as below.
    Otherwise prefer CDR Tools -> Manual Export, one
    date at a time: it force-rebuilds from `Call_Legs_<date>` and mirrors to
    Neon INLINE from the same build (or via the deferred queue), returning a
    toast with counts + the Neon status per date. The bulk path (`bulkHistoricalUpdate`)
    passes `skipNeon` and force-deletes every date in range up front -- fine for
    dozens of dates, not for a handful. **Since BM-1 (2026-12-08) it copies its
    own dates to Neon when it closes**: a background pass (a one-shot
    `runBulkNeonFinish_` trigger, cdr-import) replaces each date's inbound and
    outbound calls, `dqe_history`, `direct_call_history` and -- since FO-261-19
    -- the per-call Direct list `direct_calls` (#90), continues itself
    past its time budget, retries every 15 minutes while Neon is unreachable,
    and emails a per-date summary (Neon rows before -> after, stale rows
    removed, call counts) when the last date is done. Nothing to set or run by
    hand: no `*_UPSERT_SINCE` window, no cdr-report step. A run of more than
    150 dates emails its results in parts ("in progress: 150 more date(s)")
    and one closing email with the total (BRS-1). The copy's outcome is also a
    `bulkNeonCopy` Pipeline Health row, so the Health page's pipeline-failures
    row shows a copy that left failed dates, gave up on an unreachable Neon,
    or STOPPED -- an email titled "Bulk Neon copy stopped" names the cause
    (its queue could not be read or saved); the dates stay queued, and "Finish
    Neon copy for the last bulk run" continues once the cause is fixed. If the
    cause is a queue that cannot be READ, nothing can continue it: delete the
    `BULK_NEON_PENDING*` properties (#53) and re-run those dates. To check a batch with
    the dashboard's `runBackfillBeforeAfter` first, set `BULK_HOLD_NEON=true`
    (cdr-import) BEFORE the run, check, then CDR Tools -> Bulk Export ->
    "Finish Neon copy for the last bulk run" (also the retry for a date the
    summary lists as FAILED). A date that fails the same way on every retry
    is given up with CDR Tools -> Bulk Export -> "Drop failed Neon-copy dates"
    (FO-261-21): it asks first, writes nothing to Neon (the date keeps what
    Neon holds), and releases the date's split tab; re-import the date to fix
    it. A date the company was CLOSED (a holiday rebuilt to nothing after its
    rows were deleted: the `bulkBackfill:DQE` refusal "no agent rows
    produced") keeps its old `dqe_history` rows, because the end-pass never
    clears Neon for a date the sheet holds no rows for. CDR Tools -> Bulk
    Export -> "Clear an empty date from Neon…" (`clearEmptyDqeDateFromNeon`,
    NC-1) deletes them: it refuses while DQE Historical Data holds any row for
    the date, lists Neon's rows and asks first, and rolls back unless it
    deleted exactly those. Add the date to the Company Holidays tab too (#27).
    Remove Split Tabs keeps a tab whose date is still
    waiting for that copy, and so does the nightly prune (BRS-2, #43). The manual backfills below stay for one-off repairs. A bulk date whose DQE or Direct rebuild FAILED is marked ❌ in
    the closing report and logs the failure-only `bulkBackfill:DQE-guard` /
    `:Direct-guard` Pipeline Health step -- re-run that date by Manual Export
    (RB-1); if the final archive fails the run stays OPEN, and Resume Bulk
    Processing (or Process Batch Archive) retries only the archive (RB-7).
    Both read only the `Call_Legs_*` tabs (~14-day retention, #43);
    with the tab gone, recreate it from the provider CSV (exact tab name, then
    `holdCallLegsForRecovery()` so the prune keeps it -- #43) or,
    failing that, Neon holds the only intact copy. BEFORE any `backfill*`
    run: clearing `DQE_UPSERT_RESUME` still forces a from-the-top pass, but
    since Batch 1 (2026-09-03) the four `*_RESUME` pointers -- `DQE_UPSERT_RESUME`,
    `DQE_BACKFILL_RESUME`, `CDR_BACKFILL_RESUME` and `QCD_BACKFILL_RESUME`, all
    cdr-report -- are FINGERPRINTED
    (`{index,rowCount,key}`, plus the upsert's date window, CTL-3) and restart
    from 0 by themselves when the sheet or that window changed underneath them
    (T-8, `nbResumeRead_`). One exception: after changing `CDR_BACKFILL_BEFORE`
    part-way, clear `CDR_BACKFILL_RESUME` / `CDR_PHONES_BACKFILL_RESUME` by hand. **Corollary: hand-setting one
    to a bare row index does NOT resume there** -- the fingerprint fails to parse
    and the pass starts from 0 (2026-09-08: an operator set `CDR_BACKFILL_RESUME`
    to `24600` and the run ignored it). To skip work, use the `*_SINCE` date
    floors instead. An ISO-text col B
    cell (`2026-05-19` shaped) is keyed on its own date instead of a day
    early (I2-9, `parseDateForNeon`). AFTER a `backfillDQEHistory*` run read
    `DQE_UPSERT_LAST` / `DQE_BACKFILL_LAST` (cdr-report Script Properties):
    `OK|PARTIAL <ts> ... cells nulled=N sentineled=M rows-with-loss=R` is
    the T-7 sanitizer-loss tally -- a non-zero figure means coerced cells
    were EXCLUDED from the mirror, so run the sheetRepairs and re-run.
    AFTER a rebuild: the zero-talk signature (a row with `answered > 0` and TTT
    `0:00:00`) is the corruption check that found the Aug 5-13 2026 rows --
    **the bulk run's Neon copy now runs it, and the duplicate check, on every
    date it copies (NCK-1)**: three or more such rows on a date, or an agent
    with more than one row, puts a WARNING under that date in its summary
    email, "with warnings" in the subject and a count in its `bulkNeonCopy`
    Pipeline Health note. The date is copied all the same, so read the warning
    before trusting it: the sheet may be the damaged side. And
    `runDqeParityCheck` over the span should read CLEAN. Same-day duplicate
    `(date, agent)` rows -- which `neonDedupeByKey_` would collapse
    last-write-wins on the Neon side -- are found by `findDqeDuplicateRows`
    (neonbackfill.js) and merged by `repairDqeDuplicateMerge` (sheetRepairs.js,
    with a `preview` twin). Since PC-4 an Orphan Fix rename no longer creates
    them: it skips each day where the target name already has a row and names
    those days (`collisionDates`); merge them deliberately with this tool.
    Re-running the merge is the recovery for one cut short after its sheet
    write: an already-merged group re-blanks AI..AK and re-queues the Neon
    NULLs (PIPE-9). The PST shift (`repairDqeOldPstTimestampShift`) likewise
    heals an AF that lags its already-shifted slots on a re-run (PIPE-10).
    **Uploading several days in a row (ING-4, 2026-09-28):** the upload
    trigger now imports EVERY not-yet-processed `Call_Legs_*` date within 14
    days of the newest, OLDEST FIRST, instead of only the newest sheet -- so
    uploading 09/23 then 09/24 minutes apart no longer skips 09/23 while the
    first import still holds the lock. A skipped upload (lock busy) or a run
    that hits the time budget schedules a one-shot `runPendingImportCatchUp_`
    trigger 2 minutes out that finishes the rest; it deletes itself after it
    runs. A date already in history keeps its history sheets as they are (use
    Manual Export to force a re-import, as above), but the catch-up still runs
    the non-force per-call backfills for it, and keeps it pending while Neon
    is unreachable (PIPE-7). Since F7 (broad-scan 2026-10-14) it also rebuilds
    Direct Call History when that sheet lacks the date (from the Call_Legs tab;
    Raw Data is untouched) and re-mirrors CDR / QCD / DQE to Neon (deferred
    mode: queues the date instead) -- the other steps a run killed after the
    sheet writes never reached. A step that cannot finish keeps the date pending
    under the same ledger and park. Seeing a `runPendingImportCatchUp_` trigger
    in the cdr-import triggers list for a few minutes is normal.
    **TT-1 (cycle 261):** the DQE talk fix for an agent's own outgoing
    answer leg is NOT retroactive and its live shape is unverified -- run
    `previewCallLegShapes` (cdr-import) and read its "DQE talk (TT-1)" line
    first; re-import dates for it only once that line says the fix reaches
    the live data (fix-history TT-1, FO-261-2).
    **Rebuilding WEEKS of past dates from one multi-day export (SPL-1, cycle
    261, owner 2026-12-02).** Import the 8x8 CSV for a week into a scratch
    spreadsheet (File > Import), then CDR Tools > Bulk Export > **"Split a
    multi-day sheet into daily tabs…"**: paste its link, name the tab. It runs
    the CAP-3 column check, puts each call on its earliest leg's date, never
    overwrites a day that already has a tab (it COMPARES it instead -- include
    one recent day on a first run and expect IDENTICAL), and HOLDS BACK a
    weekday at either end with under half a typical weekday's calls (a
    cut-short export -- Bulk Export force-rebuilds, so a partial day would
    replace complete history; type its date to write it anyway). It holds the
    new tabs from the prune for 30 days and offers to queue Bulk Export.
    **If it stops early (SPL-2, 2026-12-04)** -- a "Service Spreadsheets timed
    out" on a big day, or the bulk time budget (`BULK_TIME_LIMIT_MS`, #70) --
    it says which days were written and which were not attempted. Run it
    again on the same sheet: a day it already wrote completely is left alone,
    one it wrote only part-way is rewritten, the rest are written, and Bulk
    Export is offered (for every day, earlier runs' included) only once all
    are written. Each tab is held and recorded the moment it is created, so a
    stopped run leaves nothing for the prune. Rows go in blocks of 5,000 with
    a flush after each. If the timeouts repeat, keep the export in its OWN
    spreadsheet (paste its link) rather than a tab of the CDR Import workbook,
    and split a week at a time.
    **If the bulk run's final archive is killed (BA-2, 2026-12-04)** -- an
    "Exceeded maximum execution time" after the dates are done -- click
    **Resume Bulk Processing** once: the dates already written are skipped
    (only re-mirrored to Neon from the sheets) and the archive finishes.
    Pending Archive is now cleared and the run closed BEFORE the history
    sheets are re-sorted, so a slow sort can no longer leave the archive
    unfinished; a sort the run had no time for is left to the nightly sort
    check (#61) and logged on Health as `historicalSort:<sheet>`.
    **Then, per week:** let Bulk Export finish ("Resume Bulk Processing" if it
    pauses) and read the Neon-copy summary email (BM-1, above), then **"Remove
    split tabs already rebuilt"** -- it deletes a split tab only once the build
    ledger (#96) shows a DQE rebuild after the split AND the date's Neon copy is
    done (a queued or FAILED date keeps its tab; "Drop failed Neon-copy dates"
    releases a date that keeps failing).
    If you skip it, the nightly prune applies the same rule once the 30-day
    hold ends (FO-261-14) and NEVER runs its own per-call catch-up for a split
    tab (the bulk run's Neon copy is what writes a split date's per-call
    records, BM-1 above -- kept on the owner's ruling of 2026-12-28,
    FO-262-58); a split tab not yet rebuilt is kept and named on the prune's
    Pipeline Health row. One week at a time
    keeps the CDR Import workbook's cell space (#62) in bounds; at most 31 days
    per split. **Optional -- see what changed before Neon is overwritten
    (FO-261-15), with `BULK_HOLD_NEON=true` set before the run:** set the
    dashboard Script Properties `DQE_BEFORE_AFTER_FROM` / `_TO` to the
    batch's dates (at most 31 days) and run `runDqeBeforeAfterReport`
    (dashboard editor, admin, read-only). Neon still holds each date's OLD
    figures until the upsert, so it logs per date each department's rung /
    answered / missed / talk / answer rate before -> after, the agents the
    rebuild added or dropped, and the five largest per-agent changes; a date
    the rebuild has NO rows for is flagged (fix it before releasing the copy). It
    MUST run while the copy is held -- afterwards Neon matches the sheet and the
    before is gone (every date then reads "no change", and the log says so).
    The window is kept for a re-run. Its Direct twin,
    `runDirectBeforeAfterReport` (`DIRECT_BEFORE_AFTER_FROM` / `_TO`, #26),
    does the same for `Direct Call History`.
    **One step for both (BA-3):** in the dashboard web editor, type the
    batch's first and last date into `BACKFILL_BA_FROM` / `BACKFILL_BA_TO`
    (top of `runBackfillBeforeAfter`, DirectCallReport.gs) and run
    `runBackfillBeforeAfter` -- it stores the window in all four properties
    and runs both reports into one Execution log (blank = reuse the stored
    window; an invalid pair stores and runs nothing; a deploy resets the two
    lines to blank, the stored window stays).
    Then release the held copy: CDR Tools -> Bulk Export -> "Finish Neon copy
    for the last bulk run". **Check the Overview without waiting for its
    6 h cache (AA-1):** run `probeOverviewAvgAnswer()` (dashboard editor,
    admin, read-only; range = `OV_PROBE_FROM` / `OV_PROBE_TO`, unset = the 60
    days to yesterday). It computes the chart's Avg Answer Time per department
    per date with the chart's own code and lists any date with calls but no
    real value -- blank in every department -- a date archived by the bulk
    path before AA-1 (2026-12-10) that still needs re-importing. (A cell that
    shows a bare day fraction such as `0.000405` is READ since PNA-3,
    2026-12-24 -- 35 seconds -- and is no longer listed; a cell that shows `0`
    holds nothing to recover and still is.) The hand passes -- `backfillDQEHistoryUpsert()`
    (cdr-report; `DQE_UPSERT_SINCE` / `DQE_UPSERT_UNTIL`, BU-1) and
    `backfillDirectCallToNeon` (#26) -- stay for repairs and for a run that
    could not queue its dates. **Where the gains are (2026-12-02):** the per-agent numbers change
    most before 2026-03-09 (the old pipeline) and before mid-September 2026
    (no per-queue split, col AI, #40; the CSR family's earlier start, R49,
    2026-09-16); TT-1 measured 1 of 615 answered calls (FO-261-2), so it is no
    reason on its own to rebuild a date; Direct history is on older rules
    before ~2026-11-09.

57. **Neon storage cap — the phones-write gate, the weekly retention prune,
    and the one-time reclaim runbook (R27, 2026-09).** The free tier is 0.5 GB
    and the project reached 89% of it: `call_history_phones` was ~250 MB (its
    indexes larger than its data) and the two per-call tables grew without
    bound on their `journey` text. Three pieces, all reversible:
    **(a) `CDR_PHONES_MIRROR` (cdr-import AND cdr-report Script Properties)**
    — the `call_history_phones` child write is OFF unless this is exactly
    `on` (`cdrPhonesMirrorEnabled_`, neonWrite.js, both INV-16 copies). The
    deploy itself stops the growth. Nothing manager-facing is lost: the
    table's only reader is Caller Lookup's day-level "Earlier outbound
    activity", which the client hides for any date that has `outbound_calls`
    rows (capture start 2026-07-10); the call-path drill, the Outbound
    report, and per-number dial counts all read `outbound_calls`. Set it to
    `on` to resume (no redeploy). **While it is OFF, a force re-export no
    longer wipes a date's existing children (PIPE-4, broad-scan 2026-10-12,
    owner: the re-attach design):** the authoritative CDR replace copies the
    date's children out keyed on (date, department, agent), deletes them with
    their parents as before and re-attaches them to the re-created parents in
    the same transaction; a child whose agent is no longer on that date is
    dropped, as before. The pre-capture history therefore survives a
    re-export of an old date.
    **(b) `NEON_RETENTION_ENABLED` (dashboard)** — `installNeonRetentionTrigger()`
    from the dashboard editor arms `runNeonRetentionWeekly_` (Sundays ~3 AM
    script-TZ, the day after the Saturday backup) and sets the flag;
    `uninstallNeonRetentionTrigger()` removes both. Each run nulls
    `inbound_calls` / `outbound_calls` journeys older than
    `NEON_RETENTION_JOURNEY_DAYS` (default 90, floor 30), deletes per-call
    rows older than `NEON_RETENTION_CALL_DAYS` (default 400, floor 367 —
    strictly above the coverage checks' 366-day max window, so a pruned date
    can never read as a coverage gap), and deletes `dqe_history` /
    `qcd_history` rows older than `NEON_RETENTION_HISTORY_MONTHS` (default
    25, floor 25 — OD-4, Batch 6: the sheet is the authority for both, but a
    DQE reader on the Neon path asks for MORE than the INV-29 12-month
    window: a 12-month window's trend reaches 12 months before its END and
    its INV-28 prior window ~24 months back, and at 13 months both were
    silently truncated (LM2 trusts a reachable-empty read, so no sheet
    fallback ran); a window ending N months ago still reaches 24+N back --
    the documented limit. Expect the Health page's `neon-storage` floor to
    rise over the following weeks and revisit `NEON_STORAGE_CAP_MB`. A DQE/QCD
    parity gate over a pruned range will report the pruned dates as missing
    on the Neon side, which is expected). It NEVER touches `call_history_phones`,
    `call_history_dept`, `direct_call_history`, escalations or coaching.
    Statements are ctid-batched (5000 rows) under a 4-minute run budget; a
    first-run backlog drains over a few runs and reports `ok ... budget hit`
    (re-run `runNeonRetentionPrune()` by hand to finish sooner). Outcome is
    OPS-8 coded in `NEON_RETENTION_LAST` / `NEON_RETENTION_LAST_RESULT`
    (`ok` / `FAILED` / `skipped`), the Health page's "Neon retention — last
    prune" row reads it, admins are emailed only on FAILED. Closed months of
    the per-call tables are backed up and finalized (#28) before any horizon
    here can reach them -- PROVIDED the backup runs. **ENG-2 (2026-09-23): the
    two per-call tables' steps (`inbound_calls` / `outbound_calls`, which have
    no sheet primary) are HELD unless `NEON_BACKUP_LAST` is within 15 days and
    its result starts `ok`**; the run still prunes `dqe_history` /
    `qcd_history` and records `PARTIAL per-call prune HELD -- <reason>` (the
    Health row warns; no email). Fix the backup (#28), or set
    `NEON_RETENTION_WITHOUT_BACKUP=true` to prune those rows knowing they then
    exist nowhere.
    **(c) `CDR_BACKFILL_BEFORE` (cdr-report)** — an ISO ceiling for
    `backfillCDRHistory`: rows dated at/after it are skipped. The backfill
    ALWAYS writes phone children (it is the refill tool), so the ceiling is
    what keeps a refill from re-creating the post-capture rows.
    **(d) The Health page's "Neon storage by table" row + `NEON_STORAGE_CAP_MB`
    (dashboard, optional).** The row (`neon-storage`, Neon section, the
    live-Neon half of the page) reads `pg_database_size` plus every public
    table's `pg_total_relation_size` (heap + indexes + TOAST) in ONE round
    trip on the page's shared connection and names the five largest, so
    the console gauge stops being a surprise and the storage decision
    (paid tier vs shorter `NEON_RETENTION_*` horizons) has its inputs on
    the page. Unset, it is informational (muted). Set `NEON_STORAGE_CAP_MB`
    to the plan's allowance (the free tier is 512) and it warns at 80% --
    at 100% every Neon WRITE fails while every read still says "reachable" -- the
    capture failure rows then name the database's refusal (NR-1).
    Two things to know when reading it: it is a FLOOR (the console figure
    also counts Neon's history retention, which no query inside the
    database can see), and a DELETE -- the weekly prune in (b) included --
    does NOT move it, because Postgres returns disk only on TRUNCATE or
    VACUUM FULL (step 5 below); a flat line after a big prune is expected,
    not a prune that failed. Unreachable Neon renders it muted (the mirror
    + retention-risk rows already warn for the outage). Pinned by
    `neon-retention.test.js` (the query + the pure verdict) and
    `system-health.test.js` (the row's four branches).
    **One-time reclaim runbook** (Postgres only returns disk to the pool on
    TRUNCATE or VACUUM FULL, and VACUUM FULL needs free space to copy into,
    so the order matters; run each in the Neon SQL editor and watch the
    storage gauge between steps):
    1. Drop the two never-used indexes: `DROP INDEX IF EXISTS idx_phones_type;
       DROP INDEX IF EXISTS idx_phones_hash;` (done 2026-09-03).
    2. Deploy this PR to all three projects; leave `CDR_PHONES_MIRROR` unset.
    3. Reclaim the table: `TRUNCATE call_history_phones;` (a plain DELETE
       would not return the disk -- Postgres only frees space on TRUNCATE or
       VACUUM FULL). Then in the cdr-report Script Properties set
       `CDR_BACKFILL_BEFORE=2026-07-10`, delete `CDR_PHONES_BACKFILL_RESUME`
       if present, and run **`backfillCDRPhonesOnly()`** from the cdr-report
       editor until it logs "CDR phones refill complete" (resumable; each run
       is bounded at ~4 min and picks up where it stopped). The parents
       (`call_history_dept`) were never truncated, so this re-creates ONLY
       the phone children: one zero-bind json_agg parent lookup per batch
       and inline-literal inserts (R33) -- a few runs for the whole sheet.
       Do NOT use `backfillCDRHistory()` for this: it re-upserts every parent
       with 21 bound params per row and took five minutes per 50 rows
       before its phone path was rerouted; it remains the tool for repairing
       the PARENT rows' JSONB name lists. If a batch logs fewer "parents
       found" than parent rows, some sheet rows have NO `call_history_dept`
       row (a day the CDR mirror skipped): run **`backfillCDRMissingParents()`**
       (R34) -- it scans the whole sheet, upserts only the parentless rows
       and re-creates their phone children (ceiling-gated), and logs the gap
       dates; a clean sheet writes nothing. (The 30-day coverage window,
       `NEON_COVERAGE_DAYS`, will not show a gap older than that -- raise it
       to 366 to see one.) A `COUNT MISMATCH  sheet N vs neon N+1` on a date
       AFTER that pass is a stale-name phantom (the sheet's agent was renamed;
       Neon kept the old-name row): `previewNeonExtraRows()` lists the Neon
       rows whose key the sheet lacks on the sheet's dates
       (`call_history_dept` + `dqe_history`), `pruneNeonExtraRows()` deletes
       them (children first; capped at 2000 rows -- a bigger count means the
       sheet read is wrong, and it refuses). Then delete `CDR_BACKFILL_BEFORE`.
    4. Arm the prune: `installNeonRetentionTrigger()`, then run
       `runNeonRetentionPrune()` once by hand and re-run until the result
       stops saying `budget hit`.
    5. On a quiet evening, `VACUUM FULL inbound_calls; VACUUM FULL
       outbound_calls;` (each takes an exclusive lock for the copy; the
       dashboard's per-call readers fall back to the sheet tabs meanwhile).
    6. Watch the Neon storage gauge for a week; the weekly `ok pruned N` row
       on the Health page is the ongoing proof of life. If the gauge still
       trends up, the remaining growth is `call_history_dept` /
       `direct_call_history` (small, unpruned by design) — revisit the
       horizons before the plan upgrade.
    **RH-1 (cycle 261):** `journeyDays` is also a READ horizon -- past it the
    stored `journey` is gone, and the readers that use it (the Inbound
    report's transfer figures, Transfer retries, the partial-day suggestions,
    Caller Lookup) start at or name `neonJourneyHeldFromIso_`'s date; INV-69's
    sweep fails a new journey reader that does not.

58. **`EMAIL_BCC` + `ACCESS_WELCOME_EMAIL` + `ALL_DEPT_NOTIFY_OPT_IN`
    (dashboard) — the admin copy of every app email, the new-grant welcome
    email (R28, 2026-09), and which ALL managers get dept-manager email
    (EML-1, 2026-09-30).**
    **Admin copy.** Every dashboard email (alerts, digests, the Daily Call
    Queue Report, report exports and to-agent sends, escalation notices,
    coaching, the watchdogs, client-issue reports, sign-in notices, the
    welcome below) goes through `Config.gs::sendAppEmail_`, which sends
    `getAdminEmails_()[0]` a SEPARATE copy -- subject `[Copy] <original>`,
    To the admin only, opening with "Sent to: … · cc: …" -- unless the
    address already received the email. **It is not a BCC (EML-2, owner
    2026-09-30):** the app sends AS the admin ("Execute as: Me"), and a BCC
    to the sender's own mailbox lands in Sent and never the inbox, while a
    message To the admin does. A failed copy is logged and never fails the
    real send; the quota cost is the same one recipient a BCC cost. Set
    `EMAIL_BCC` (name kept for compatibility) to a comma-separated list to
    copy other addresses instead, or `none` to turn copies off. A
    malformed entry is DROPPED rather than handed to MailApp, which would
    fail the whole message (ENG-6). The Health page's `email-bcc` row names
    what was dropped, and if nothing valid remains the default first-admin
    copy applies. The cdr-report DCTR (the one report email with no admin
    recipient) sends the same `[Copy]` to `NEON_WRITE_CONFIG.alertEmail`
    (`sendReportAdminCopy_`); the Daily Queue Report already CCs the admin.
    **`ALL_DEPT_NOTIFY_OPT_IN`** (comma-separated addresses; unset = nobody):
    an Access Control row whose Department is `ALL`/`*` sees every dept, but
    receives the dept-manager emails -- the low-answer-rate alerts and the
    new-escalation notice, both resolved by `Alerts.gs::lookupDeptManagers_`
    -- ONLY when their address is listed here (EML-1, reversing B-5's
    default). The list only filters ALL rows; it never adds a recipient.
    Pinned by `tests/unit/alert-recipients.test.js` and
    `tests/unit/app-email.test.js`, whose sweep fails on any dashboard .gs
    that calls `MailApp.sendEmail` directly. **Every admin notice renders in
    the house style (R29):** the sender passes a `notice:` spec and
    `sendAppEmail_` builds the HTML alternative through EmailKit v2 (dark
    header band with a severity stripe + glyph, status tiles, numbered
    steps, callout, monospace block, CTA into the relevant admin page); the
    plain-text `body` stays as the client fallback. The report / alert /
    digest emails carry the same banded header (R30, owner ruling: one look
    across the family); the Daily Call Queue Report keeps its own pinned
    shell. Nothing to configure; `DASHBOARD_URL` unset just drops the CTA
    button.
    **Welcome email.** `saveAccessControlRow` (the Access modal) busts the
    auth cache, so a grant is live on the person's next page load; and when
    the address had NO prior Access Control row it emails them the
    `DASHBOARD_URL` with their scope (best-effort; the save never fails on a
    send error). Re-grants and edits are silent. Needs `DASHBOARD_URL` (#7);
    `ACCESS_WELCOME_EMAIL=false` disables it. The denied-sign-in notice to
    admins (#45) is unchanged -- it is what tells you someone is waiting.

59. **`HR_BACKUP_SS_ID` (cdr-report) — the repair-backup workbook, and how to
    restore from it (roadmap 1b, 2026-09).** Every `repair*` apply in
    `cdr-report/sheetRepairs.js` that rewrites 500+ cells (`HR_BACKUP_MIN_CELLS_`)
    first copies the sheet, as it stands, into ONE standing backup workbook
    named "CDR Report -- repair backups", as a tab `<sheet>|<yyyyMMdd-HHmm>|<label>`
    (a same-minute re-run gets a `-2` suffix). The workbook is created on the
    first such apply via `SpreadsheetApp.create` and its id stored here; you
    never set it by hand. If the property points at a deleted workbook the next
    apply creates a fresh one and re-stores the id. The newest 6 tabs per SOURCE
    sheet are kept (`HR_BACKUP_KEEP_`, CRT-5: the DQE repair chain is five
    applies, so the pre-chain original survives the whole chain; ~6.6M of the
    backup workbook's 10M cells; older ones deleted via `deleteSheet`, so no
    Drive scope; since CR-4 the old tabs are pruned to 5 BEFORE the copy, so
    the workbook never briefly holds 7). Previews never back up, and neither
    does a slot repair that finds nothing coerced. Every DQE apply also
    re-checks the row identity (row count + date/agent columns, plus -- CR-2 --
    a checksum of the columns it rewrites) AFTER the snapshot and right before
    its first write (CR-1), and ABORTS if the sheet changed since it was read
    (CRT-7: the daily build runs in another project) -- re-run it outside the
    build window. The slot repair writes K-AC and AF as two groups, so its
    abort message names any group already written (CR-3; those writes passed
    their own re-check and are correct). The apply log names the tab and
    the workbook URL. **Why a separate workbook:** a DQE copy is ~1.1M cells and
    the CDR Report workbook is already large, so in-workbook copies could reach
    the 10M-cell cap; the backup workbook holds its own.
    **Restore:** open the backup workbook, right-click the tab -> "Copy to" ->
    the CDR Report spreadsheet, then in CDR Report select ALL of the copied tab
    (Ctrl+A), copy, select cell A1 of the damaged sheet, and Paste -- or, for a
    partial rollback, paste only the affected column range. Re-run the
    relevant `preview*` afterwards and, if the sheet feeds Neon, the matching
    re-mirror (`backfillDQEHistoryUpsert()` for DQE). Delete the copied tab from
    CDR Report when done. Pinned by `tests/unit/sheet-repairs-backup.test.js`.
    **Capacity (F30, cycle 261):** the backup workbook has its own 10M-cell cap
    and every snapshot is a WHOLE-GRID copy, so a full set of DQE snapshots is
    6 × DQE's allocated grid. The dashboard Health page's `repair-backup-cells`
    row (Sheets section) forecasts that from DQE's grid -- it cannot open the
    backup workbook -- and warns from 80%. Past 100% the next bulk repair's
    snapshot fails and the apply refuses (safe, but blocking). Levers: trim
    DQE's empty grid (#62), or clear `HR_BACKUP_SS_ID` so the next apply
    creates a fresh workbook (the old one stays in Drive until you delete it).

60. **After-hours capture (roadmap Batch 3, 2026-09) — verifying the deploy,
    and the backfill, cheapest inside the Call_Legs window.** The daily build now
    writes two additive DQE columns, `AJ After-Hrs Answered` / `AK After-Hrs
    TTT (sec)` (INV-10), over the 3:00–3:30 PM PST half hour after the work
    window (INV-06). Deploy BOTH `cdr-report` and `cdr-import` (the INV-16
    pair) — whichever project builds DQE that day must carry it, or the day is
    written 35 wide with the pair blank. The dashboard push carries only
    constants (`HISTORICAL_COLS`, `DASHBOARD_AFTER_HOURS_WINDOW`); no surface
    reads the pair yet.
    **Verify after the first post-deploy build:** (a) `DQE Historical Data` is
    37 columns and row 1 reads `After-Hrs Answered` / `After-Hrs TTT (sec)` in
    AJ/AK (the writer widens and labels once; an existing AJ header is never
    overwritten); (b) that date's rows carry NUMERIC AJ/AK — `0`/`0` is a
    valid capture ("nothing after hours"), a BLANK is not; (c) in Neon,
    `SELECT count(*) FILTER (WHERE after_hours_answered IS NOT NULL), count(*)
    FROM dqe_history WHERE call_date = '<date>'` — the two counts match (the
    mirror self-upgrades the table with `ADD COLUMN IF NOT EXISTS` on its
    first write; if the first count is 0 the columns exist but the mirror ran
    before the push — the next build heals it, or re-mirror the date).
    **Backfill (one-time, do it the week of the deploy):** the pair can only
    be computed while a date's `Call_Legs_*` tab still exists (#43 prunes at
    ~14 days), so force re-import each surviving date — Manual Export per date
    (A pruned date is not lost -- re-import its source first, item #56 --
    but that is a per-date operator job, so do the surviving dates now.)
    (#56), which rebuilds DQE and mirrors inline. Older dates stay NULL
    forever; that is the documented "never captured" state, distinct from 0.
    Do NOT reach for `backfillDQEHistoryUpsert` here: it re-mirrors the SHEET,
    whose old rows have no pair, and the upsert's COALESCE keeps NULL as NULL.
    A `repairDqeDuplicateMerge` on a captured date CLEARS its AI..AK (a merged
    row cannot carry either) — re-import the date afterwards if it is still
    inside the window. Pinned by `tests/unit/pipeline-build.test.js` (Batch 3
    block), `neon-write-mapping.test.js`, `neon-backfill-resume.test.js`,
    `sheet-repairs-merge.test.js`, `cross-file-pins.test.js`.


61. **Nightly historical sort check (roadmap Batch 4 / date-column plan Phase 2,
    2026-09) — `HISTORICAL_SORT_ENABLED` in the CDR REPORT project, its trigger,
    and what the Health row means.** Every night at ~3 AM script-TZ
    `runHistoricalSortCheck_` (`cdr-report/sheetRepairs.js`) reads each of the
    five historical sheets' date column (DQE col B; QCD / CDR / CSR Transfer /
    Q Path col C) and asks the census's question — single-typed AND in date
    order AND no TZ split — then: CLEAN → a `historicalSort:<DQE|QCD|CDR|CSR|QPath>`
    `success` row (most nights, every sheet); single-typed but out of order →
    sorts on the date column, re-checks, `success` row "sorted -- N
    inversion(s)"; MIXED-TYPE / TZ-SPLIT / UNPARSED → REFUSED, `failure` row —
    a sort cannot fix those (Sheets orders numbers-then-text and the result
    LOOKS sorted) — and so is an all-TEXT column (`UNSORTED+TEXT-TYPED`, DD-7:
    single-typed but Sheets sorts text LEXICALLY, '10/1' before '9/1'); run
    `previewHistoricalDateColumns()` and the matching
    repair (Phase 1's `repairDqeDateNormalize` for a text/Date era split on
    DQE). **Install:** CDR Report → CDR Tools → ⏰ Nightly Historical Sort
    Check → Install — creates the trigger AND sets the flag (Uninstall clears
    both); Preview is read-only (no rows, no sort); Run now is the real run. A
    trigger with the flag off is a visible no-op (the flag is this project's,
    not the dashboard's registry). **The dashboard Health page's
    `historical-sort` row** (Pipeline section) reads the latest row per sheet
    in the scanned window: muted "no rows" = not installed / disabled /
    scrolled out; ok = none needed sorting; warn "needed sorting" = a writer
    appended out of order (ONE night after a reprocess, #56, is expected —
    every night is a writer regressing: find the writer, not the sort); warn
    "stale" (F29) = no run recorded for over two days -- a stopped trigger, the
    flag off, or a killed run (the check runs every night, so silence is the
    signal); warn
    "could not fix" = refused or threw → the repair above; muted "deferred" = a
    backfill `*_RESUME` pointer INTO THAT SHEET is set (CRT-6: only the
    indexed sheet waits; the others are still checked). The check defers so a
    nightly sort cannot reset a multi-run backfill's T-8 fingerprint, and it
    resumes when the backfill clears its pointer. A pointer older than 3 days
    turns into a `STALE-POINTER` failure: an abandoned backfill. Re-run it to
    completion or delete the property. Pointers written before CRT-6 carry no
    age and never go stale; re-running the backfill once stamps them.
    **CR-5 (2026-10-02):** every sheet is also skipped (a `success` row,
    "skipped -- the cdr-import bulk chain is running") while cdr-import's bulk
    chain holds its run: `processBulkQueue` puts a `cdrImport.bulkInProgress`
    DeveloperMetadata marker on the CDR Report workbook and removes it when the
    invocation ends (a pause included), because its force path deletes rows by
    position and a sort in between would delete other dates. A marker older
    than 45 minutes is a killed run's leftover and is ignored. **F28 (cycle
    261):** a marker that cannot be READ fails closed -- every sheet is skipped
    with a `failure` row, "BULK-MARKER-UNREADABLE", and re-checked on the next
    run. **PIPE-5
    (2026-10-12):** a force Manual Export raises the same marker for its run
    (its force-delete has the same read-then-delete window), and the
    STANDALONE DQE build (cdr-report's daily trigger, `runDailyDQEBuild_`)
    skips its post-write sort while the marker is fresh -- the nightly check
    orders the sheet later. The bulk path (`processBatchArchive`) now logs
    its own post-write sort failure under the same step name, so the next
    clean nightly run supersedes it; until the check is installed such a row
    stays flagged in "Recent pipeline step failures", which is correct — the
    sheet IS out of order. No 1b snapshot before a sort (whole rows move, no
    cell is lost). Pinned by `tests/unit/historical-sort.test.js` +
    `system-health.test.js`.

62. **Workbook cell space — the 10M cap, the Health row, and the CDR Tools
    trim (R47, 2026-09).** Google counts a spreadsheet's **allocated grid**
    (`getMaxRows() × getMaxColumns()` on every tab) against a hard
    **10,000,000-cell** limit, **not** the cells that hold data. An empty
    12,607×291 tab costs the same as a full one. Nothing measured this until
    the CDR Report workbook reached 9,983,599 of 10,000,000 and the daily
    import's Direct Call History write failed with *"This action would
    increase the number of cells in the workbook above the limit of 10000000
    cells"* — an outage with no prior warning, where **36.7% of the entire
    cap was one tab**, `QCDR Output`, holding a 49×24 report.
    **The signal:** the dashboard Health page's `workbook-cells` row (Sheets
    section) totals the allocated grid, names the tab with the most
    reclaimable space, and warns at
    `SystemHealth.gs::WORKBOOK_CELL_WARN_PCT_` (80%). It reads sheet metadata
    only — no cell reads, no Neon — so it renders in the page's fast half
    during an outage. At 100% every WRITE to the workbook fails and the error
    names the workbook, not the step, so the failing step is misleading.
    **The tool:** CDR Report → CDR Tools → **🧮 Workbook Cell Space**
    (`cdr-report/sheetSpace.js`): *Audit* lists every tab biggest-first;
    *Preview trim* shows what would be freed and changes nothing; *APPLY
    trim* shrinks the grids vetted in `SHEET_SPACE_TARGETS_`; *Conditional-
    format ranges…* dumps a tab's rule ranges. **Take a File → Make a copy
    first** — a grid trim is not covered by the #59 repair-backup workbook,
    which only snapshots `repair*` cell rewrites.
    **Three rules before trimming any NEW tab.** (1) A **named range** past
    the keep bounds is a hard refusal, not a warning: truncating one silently
    changes what every reader sees (the roster ranges on `DO NOT EDIT!` run
    to row 1000 over 47 used rows, so that tab must keep all 1000). (2) A
    **writer's reach is not derivable from the grid** — `updateQcdrOutputSheet`
    clears `getRange(2, 10, max(agents + 20, 100), 15)` however few agents
    exist, so trimming `QCDR Output` to its 49 used rows would convert a
    space outage into a daily-import outage. That is why every entry in
    `SHEET_SPACE_TARGETS_` is hand-set with a comment naming what it clears,
    and why a new tab needs its writers read first. (3) Protections,
    conditional formatting and charts shrink harmlessly with the grid, so
    they are reported and never block; formula references from elsewhere in
    the workbook are **not** detectable from code — check them with
    `createTextFinder(tabName).matchFormulaText(true)` before a first trim,
    because a `#REF!` is silent and no probe here would catch it.
    **Vetted 2026-09-14** (both clean on named ranges, formula references,
    protections and charts): `QCDR Output` → 200×30, frees 3,662,637;
    `Daily Queue Report` → 400×20, frees 641,844 (its 13 conditional-format
    rules all sit inside rows 1–93, cols C–G). `Raw Data`'s spare rows are
    deliberate headroom — the importer `clearContents` then writes one day's
    legs into a fixed range, so a busier day needs them. **The two export
    tabs (`Inbound Calls`, `Outbound Calls`) are not trim targets** -- they
    grow by rows every day, so their size is set by their keep days, and
    their exporter keeps the grid column-tight itself (#49, OFB-5). Pinned by
    `tests/unit/sheet-space.test.js` + `system-health.test.js`.

63. **Outbound report — the RELEASE runbook (6c).**
    **RELEASED 2026-12-02 (owner).** The vetting run read `ok parity`: 1,162
    abandons on both sides for 2026-11-18..2026-12-01 (every department,
    exception days included), 8 called-back + 8 not-called-back samples
    re-verified. The release commit set `OUTBOUND_VETTING_GATE_` to `false` and
    dropped `data-admin-only` + `display:none` from `#dept-dir-switch`,
    `#ins-ob-fold` and `#ins-cb-fold` together (`#ov-cbdept-fold` stays
    admin-only; the Direct button was held back then and released 2026-12-14, #98). Owner option (a): the callback worklist
    (#95) did NOT ride along -- its manager entry point is a later commit.
    **Still owed after the deploy: step 5, walk S46's post-release half.** The
    steps below are kept as the record of how it was released.
    The report is
    feature-complete: server, client, sheet fallback, tests and a vetting
    instrument all shipped. Of its five original phases only phase 4, the
    manager un-gate, was never done — so "enhancing Outbound" is not a build,
    it is this checklist. **It lived only in `.cycle/STATE.md` until 6c**,
    which is the "step that exists only in the operator's head" class: session
    state is not a runbook, and the next person to ask "why can't managers see
    this?" would have had to reconstruct it.
    1. **Backfill first (recommended).** `backfillOutboundCalls` (cdr-import,
       editor-run) fills `outbound_calls` from the surviving `Call_Legs_*`
       sheets. Do this while Neon is reachable. Without it the vetting window
       may be thin enough to read INCONCLUSIVE for the wrong reason.
    2. **Vet.** Set `OUTBOUND_VETTING_FROM` / `_TO` (and optionally `_DEPT`,
       `_SAMPLE`) then run `runOutboundVettingCheck` (dashboard editor,
       admin-gated, read-only). It does two things: a LIVE two-code-path
       parity check that the report's abandon denominator equals the Inbound
       report's own `kpis.abandoned` for the same scope, and a per-sample
       re-verification of individual callback verdicts, logging the call ids
       so you can eyeball them in Caller Lookup. The parity leg must run on
       the LIVE Neon report: if the outbound compute was served from the
       sheet copy (Neon unreachable) the run reads `FAILED (outbound served
       from the sheet copy …)` -- re-run when Neon is back (PCR-9).
       **GCA-1 (2026-11-10): any run between CBX-1 (2026-11-02) and this fix
       read `MISMATCH ... do NOT un-gate` for a company window holding a CSR
       or Spanish abandon, or an exception day -- that was the tool comparing
       two different populations, not the reports disagreeing. It now compares
       every abandon on both sides (`callback.abandonedTotalAll`).
       **SIG-3 (2026-12-28): both sides now leave exception days (#81) OUT,
       as the two reports do.** From EXC-3 (cycle 260) until this fix the tool
       put them back on the Inbound side only, so a window holding an
       exception day with abandons read MISMATCH again. Re-run it before
       reading anything into an older MISMATCH.**
    3. **Read the verdict literally.** Release ONLY on `ok parity`.
       **INCONCLUSIVE is not a pass** — a window with zero abandons reports it
       by construction, so widen the window and re-run. FAILED and MISMATCH
       are stops. A clean run self-clears its window props
       (`clearToolParamsAfterCleanRun_`), so set them again per run.
       Every run (and a throw) is recorded in `OUTBOUND_VETTING_LAST` /
       `_LAST_RESULT`; the Health page's **Release readiness** row for the
       outbound views reads it (ST4) -- "ready to release" means a run read
       `ok parity` within the last 30 days.
    4. **Release — every piece in ONE commit.** There is no Outbound modal
       any more (G3, owner 2026-10-08: managers get the My Department
       version). Flip `OutboundReport.gs::OUTBOUND_VETTING_GATE_` to `false`
       AND remove `data-admin-only` + `style="display:none;"` from
       `#dept-dir-switch` (the My Department direction switch -- the Batch D
       three-way switch, one toggle from Step 3, four views since DV-1; its
       **Direct** button KEEPS its own `data-admin-only`, because the Direct
       Calls report is vetted separately), `#ins-ob-fold` (the Outbound summary, Batch E) and
       `#ins-cb-fold` (the Callbacks section, Batch G1) -- both under the
       outbound agent table since UX-1 -- in
       `dashboard.html`. The Overview tiles' outbound line needs no edit:
       `personalizeOverview_` stops stripping it the moment the gate flips (it
       reads the same switch). The Overview's **Callbacks by department**
       (`#ov-cbdept-fold`, G2) is admin-only FOREVER and is NOT part of this
       release -- and since GCA-5 the server enforces that: `getOutboundReport`
       strips `callbackByDept` for every non-admin, so an all-departments
       manager's company view does not carry it. The per-dept manager path underneath was kept intact the whole
       time, so nothing else changes. `cross-file-pins.test.js` ("6c: the
       outbound vetting gate and the My Department outbound surfaces are
       released TOGETHER") FAILS on any half alone — a visible surface over a
       throwing server reads as a broken app, a released server behind hidden
       surfaces reaches nobody — and fails if the retired modal comes back.
       **The Callback worklist (#95) is NOT part of this release.** Its menu
       item stays admin-only; after the flip a manager can reach its LIST
       endpoint (the same callers the Callbacks section lists) but no number
       until `CALLBACK_NUMBERS_MANAGERS` is `true`. Giving managers the page
       is its own commit: a manager entry point, then the switch.
    5. **Verify.** Deploy, then walk **Regression Scenario S46** — it covers
       both the pre-release state (manager sees no outbound surface, the
       `#/report/outbound` link is a plain My Department landing, console call
       refused) and the post-release one (the switch and both folds for the
       manager's own dept, trackable-only callback denominator,
       roster-filtered agent table, no caller identity in the drill).
       `drive-callbacks.js`, `drive-deptoutbound.js` and `drive-outbound-e.js`
       assert every surface RENDERS on each `npm run ci:ui` run, so a broken
       renderer is caught before this point, not by a manager.
    **Ruled out, do not revive without a fresh owner ruling:** per-dept
    company cards for Outbound. Crossover agents hold multiple roster homes,
    so per-dept agent cards would double-count or misattribute; the company
    view is deliberately ONE FLAT TABLE (Option C, owner 2026-08-20) and the
    rejection is recorded in three places including the render site.
    `sendOutboundReportEmail` (OutboundReport.gs) exists since the owner's
    2026-09-15 six-point Outbound round, gated exactly like the report
    (the vetting gate + `outboundResolveRequest_`), so the email cannot
    reach a manager before the report does.

64. **Outbound answer quality — the MEASUREMENT step (`probeOutboundAnswerQuality`).**
    **CONCLUDED 2026-09-23 (see #71): no voicemail threshold will be set** --
    labelled calls showed no stored field separates a person from a machine.
    The probe stays as a research tool; the "before any threshold" framing
    below is the historical record.
    A read-only, admin-gated, editor-run probe. It answers one question with
    data and sets nothing: **is the ring distribution on connected outbound
    calls bimodal?** Run it before anyone sets a voicemail threshold — it is
    step 1 of [`docs/outbound-callback-dept-plan.md`](outbound-callback-dept-plan.md)
    Part 2, and steps 2-3 there are not safe to start without its output.
    - **Why it exists.** `connected` counts a voicemail pickup as a connect,
      because the far end genuinely answers — structural in the CDR, and no
      new capture column fixes it. So the callback tile over-counts callers
      reached by however much voicemail there is (renamed "Callbacks
      connected" and disclosed as an upper bound, 2026-09-23 -- #71 has why
      no classifier followed). The one unused discriminator already
      stored is `ring_seconds` on a connected call: voicemail answers only
      after the handset rang out to the carrier's no-answer timeout, a
      near-constant per destination, so the distribution SHOULD show a broad
      low cluster (people) plus a tight spike (machines).
    - **Run it.** Optionally set `OUTBOUND_PROBE_FROM` / `OUTBOUND_PROBE_TO`
      (default: the 28 days ending yesterday in script TZ — wider than the
      vetting check's 14, because a distribution needs more mass than a
      parity count). Company-wide by design: a carrier timeout is a property
      of the destination, not of a department. Run
      `probeOutboundAnswerQuality` from the dashboard editor and read the
      returned object / the `[outbound-probe]` log line.
    - **Read the verdict literally**, the Operator State #19 / #63 contract
      again. `ok bimodal` carries measured `suggested` values. **INCONCLUSIVE
      is a RESULT, not a retry prompt** — it means the data does not support
      a threshold, and its hint says which of the six gates refused (sample
      size, no candidate above the 12 s floor, flat, too wide, too small a
      share, or not bimodal). Only "only N single-attempt connected calls"
      argues for widening the window; the rest argue for NOT building the
      classifier. `FAILED` is Neon. **Never set `OUTBOUND_VM_RING_SEC` or
      flip `OUTBOUND_ANSWER_QUALITY` off the back of an INCONCLUSIVE or
      FAILED run.** A clean run self-clears its window props, so set them
      again per run.
    - **Two independent estimates, and you want them to agree.** The FWHM
      spike gives one; the per-callee repeat check (the same callee answering
      at the SAME ring length repeatedly, which is voicemail with high
      confidence) gives another, reported as `repeat.modalRingSec` +
      `agreesWithSpike` and spelled AGREES / DISAGREES in the verdict. A
      DISAGREES still verdicts `ok` — it is disclosure, not a downgrade —
      but it is the strongest reason on offer to widen the window and look
      again before setting anything.
    - **⚠ It measures SINGLE-ATTEMPT calls only, and that is not a
      limitation to remove.** In `cdr-import/outboundCalls.js`, `connected`
      is true when ANY external leg had Talk>0 Answered, while
      `ring_seconds` is measured on the FIRST leg alone. On a multi-attempt
      call those are two different dials, so their combination is not a fact
      about either. The all-attempts histogram is reported beside it and the
      by-attempts split is one of the five measurements — if the in-band
      share climbs with attempts, that is the plan's "a 3rd-attempt connect
      is likelier voicemail" showing up in the data.
    - **An INCONCLUSIVE run still carries a cross-tab, and it is NOT a
      measurement.** The first live run refused, so the joint query never ran
      and the output held two marginal distributions with no way to ask the
      question that actually decides this (a 31 s ring with 35 s talk is
      voicemail with high confidence; a 31 s ring with 240 s talk is a human
      who took a while). A refusal now emits an `exploratory` block cut at the
      OBSERVED peak — labelled as exploratory, naming which gate refused, and
      with **no `suggested` block and no `band`**, so nothing in it can be
      lifted into a Script Property. A refusal that never reached the FWHM
      edges at all (too few rows, nothing above the floor) still gets NO cut:
      cutting at nothing is worse than not cutting.
    - **The talk trough is sought BETWEEN TWO HUMPS, wherever it sits** — not
      below the mode. The live distribution peaks at 5 s and dips at 20 s with
      a second hump at 35–40 s, and the first version answered
      "mode-at-floor", a wrong answer dressed as a refusal. It scores splits
      by SEPARATION (the shorter of the two humps, minus the dip) so the
      winner is the split with real mass on both sides rather than the
      emptiest bucket in the tail.
    - **PHI:** aggregates only. No hash, phone number or call id is selected,
      logged or returned; the repeat check counts GROUPS and never identifies
      one. Both queries are egress-metered under the `outbound-probe` label.
    - `OUTBOUND_PROBE_FROM` / `OUTBOUND_PROBE_TO` are registered `tool` keys
      (`PROP_REGISTRY_`). Pinned by `tests/unit/outbound-report.test.js`
      (the two pure detectors gate by gate, the read-only contract, the
      bind order, and the refusal paths).
    - **FIRST LIVE RUN, 2026-09-18 -- INCONCLUSIVE, and RE-RUNNING WILL NOT
      CHANGE IT.** `2026-08-21..2026-09-17`, all depts, 62,732 single-attempt
      connects. Refused on ONE gate, share: the peak holds 7.7% against the
      8.0% floor. The feature is otherwise strong (31 s peak, 3,022 calls,
      baseline 330, **ratio 9.16**, FWHM 2 s), so this is a near miss on a
      real timeout, not a flat distribution. Do not widen the window or scope
      hoping to clear 8% -- the mass is MULTI-MODAL (bumps at 21 s, 26-27 s
      and 30-31 s = several carriers' voicemail delays), so a one-peak test
      cannot reach it; the whole 20-32 s band is ~22% of connects. The fix is
      a BAND-summing probe, a code change: see "Step 1 RESULTS" in
      `docs/outbound-callback-dept-plan.md`. **One number DID measure and is
      safe to cite:** `OUTBOUND_MIN_TALK_SEC` = 20 s, a real trough between
      humps at 5 s and 35 s (`suggestedIsMeasured: true`). It still cannot be
      set alone -- the classifier needs a ring band too. Also disclosed:
      `agreesWithSpike: false` (9,812 repeat-callee groups peak at 0 s, not
      31 s), which points at #65's instant-connect problem rather than at
      voicemail.
    - **SHIPPED since that run (2026-09-21/22) -- the fields a re-run adds.**
      (1) **The band fallback**, `obProbeRingBand_`: consulted ONLY when the
      spike refuses as `spike-too-small` or `too-wide` (the multi-modal
      signatures); a passing spike still wins. Read `bandScan` in the output.
      (2) **`band-impure` is the gate that matters**: summing a 13 s band
      counts the baseline traffic inside it as voicemail, so on the 09-18
      histogram ~31% of what a threshold flags would be a human -- a ~69%
      PRECISION CEILING. (3) **`suggestedBasis`** carries `basis` (peak/band)
      and `expectedPrecisionCeiling` BESIDE `suggested`, never inside it --
      `suggested` is copied key-for-key into Script Properties. (4) **The
      repeat-callee check now also runs with the instant population
      excluded** (`modalRingSecNoInstant` / `agreesWithSpikeNoInstant`),
      because 40.6% of connects at <= 1 s swamps every repeat group's mode;
      the result line names both readings. (5) `window.anchoredToData` says
      whether an unset window was anchored to `max(call_date)` or fell back
      to the calendar. **None of this makes a threshold settable: #71's
      ground truth found a voicemail at 8 s, so the ring method also has a
      RECALL ceiling no probe can measure.**

65. **The instant-connect diagnostic (`probeOutboundInstantConnects`).**
    Read-only, admin-gated, editor-run. Companion to #64 and it shares that
    item's `OUTBOUND_PROBE_FROM` / `_TO` window deliberately (it does NOT
    self-clear them — #64 owns that), so both probes read one window.
    - **What it chases.** #64's first live run found **40.6% of connected
      single-attempt outbound calls recording a ring of 0–1 s** — 17,197 at
      exactly zero, with no NULL rings among them. Nobody answers in under a
      second, so for four calls in ten `ring_seconds` measures nothing, which
      caps any ring-based voicemail classifier at ~60% of the population
      however the threshold is set. Part 2 of the callback plan stays parked
      until this has an answer.
    - **Already ruled out, so nobody re-derives it:** the "we measured the
      agent's leg" hypothesis. `first = extLegs[0]` in
      `cdr-import/outboundCalls.js` is the first EXTERNAL Outgoing leg, so the
      ring is start→connected on the leg to the callee by construction. Nor is
      it multi-attempt: 66,207 of 66,215 connects are single-attempt.
    - **How it decides.** The `journey` blob stores every leg's own `secs`,
      `talk` and `hold`, so the external leg's ring is DERIVABLE as
      `secs − talk − hold` — independently of the CONNECTED timestamp that
      `ring_seconds` came from. It samples the instant rows AND a control
      group that provably rang (≥ 17 s), because a derived ring only means
      something next to what the same derivation produces on calls that did
      ring.
    - **Read the verdict literally.** `connected-timestamp` = the stored
      timestamp is wrong and the ring is RECOVERABLE from data already kept
      (a capture fix; the classifier gets its full population back).
      `carrier-instant` = the calls genuinely connect instantly (early media
      / auto-answer), `ring_seconds` is truthful, and a classifier must
      EXCLUDE them and disclose the smaller reachable population.
      **`mixed` is a REFUSAL, not a middling answer** — both causes present,
      needing opposite fixes, so split the population further before choosing.
    - **Three supporting cuts**, each killing a different explanation:
      per-agent concentration (few agents = a device or softphone setting;
      spread = the trunk — judged against the EVEN-SPREAD baseline, since a
      top-5 share is meaningless on a six-agent roster, and the actionable
      list is ranked by RATE while the measure uses VOLUME), per-day rate (a
      step change on one date = a config change), and the per-bucket talk
      profile (instant rows that talk like everyone else are real calls being
      mis-timed, not junk).
    - **PHI:** aggregates and derived seconds only. The journey blob is
      PHI-safe at capture; nothing from it is echoed. Both queries
      egress-metered under `outbound-instant`. Pinned by
      `tests/unit/outbound-report.test.js`.
    - **FIXED 2026-09-18 -- re-run it; the first live run could not verdict.**
      That run returned `verdict: 'no-journeys'` with `sampled: 0` and
      `noExternalLeg: 300` on BOTH groups. `probeOutboundJourneyShape()` then
      measured the cause, and it was not the suspected one. The standing
      hypothesis was P-11: a callee carrying a carrier CNAM takes the masking
      branch and becomes initials or `(external caller)`, which the marker
      misses. **Measured, that is wrong** -- across 600 sampled rows the
      counts were `extNumber: 0`, `extCaller: 0`, `initials: 0`. None of the
      three name shapes exists at all.
      The real cause is one level up: `icBuildJourney_` derives every event's
      name from **CALLEE_NAME**, and an outbound dial carries the number in
      **CALLEE** with CALLEE_NAME blank. So the phone-shaped branch never
      fires, the P-11 branch is gated on `name &&` and never fires either, and
      the leg falls through to `'(unknown)'`. Every outbound external leg is
      named `(unknown)`, by construction -- the rung group was 100%
      `unknown`, 600 of 600 events. `nullMatchNoSecs: 0` on both groups rules
      out the missing-`secs` branch, and the query already carries
      `AND journey IS NOT NULL`, so the no-match was the whole story.
      **The fix is in `obInstantDerivedRing_`** (reader-side, so it works on
      existing history): `(external number)` stays the first and authoritative
      marker, and behind it sits the measured fallback -- the first
      `unknown`-CLASS event. The answer key endorsed it at 100% coverage, a
      median 27 s derived ring and every value a real ring, while the same
      marker read a median 1 s on the instant group. By CLASS, not position:
      `obJourneyNameClass_` scores a queue event as `queue` whatever its name,
      so the 12% of instant rows that passed through a queue skip it instead
      of measuring hold music (a bare first-event fallback would have
      measured the music). Pinned by four tests in `outbound-report.test.js`.
    - **RESOLVED 2026-09-21 by a second shape run, and the answer is
      `carrier-instant`.** The intervening `probeOutboundInstantConnects` run
      verdicted `connected-timestamp` (instant median 68 s, 99.3% real rings)
      and that verdict is WRONG -- an artifact of the reader picking the wrong
      leg, not a property of the calls. What changed was the CAPTURE, not the
      data and not the query: **P-11 shipped 2026-09-17**, adding the
      `icBuildJourney_` branch that names a CALLEE-external leg with its
      MASKED CNAM. Before it, that leg had no branch that fired and fell
      through to `'(unknown)'`. The two runs straddle that date, so:
      - 09-18 run (mostly pre-P-11 rows): `initials` 0 events; the external
        leg was the first `'(unknown)'`, deriving 1 s on instant.
      - 09-21 run (post-P-11 rows): `initials` exactly 300 of 300 rows; the
        external leg is masked, and the leftover `'(unknown)'` is the OTHER
        leg, whose `secs - talk - hold` is a residual, not a ring -- the 66-68 s
        both tools then reported.
      **The answer key settles the marker beyond doubt.** On the rung group
      (stored ring >= 17 s) `initials` covers 300/300 at a median **27 s with
      100% real rings**; on the instant group (stored ring <= 1 s) the same
      marker reads a median **1 s with a 0% real-ring share**. A marker that
      tracks the stored column at both ends, to the second, is measuring the
      external leg. Under the 20% `OB_INSTANT_CARRIER_SHARE_` gate, 0% is
      `carrier-instant`: **these calls genuinely connect instantly,
      `ring_seconds` is truthful, and a voicemail classifier must EXCLUDE them
      and disclose the ~60% reachable population.**
      So the original reading was right, the talk-profile cut (instant rows
      talk the longest) was pointing the right way all along, and the
      `connected-timestamp` detour was self-inflicted.
      `obInstantDerivedRing_` now prefers the masked leg (`initials`, or
      `'(external caller)'` when the mask declined) and keeps the
      first-`'(unknown)'` rule as the PRE-P-11 fallback, so both eras of
      stored history resolve correctly. Re-run #65 to see the verdict move
      back; pinned by the era tests in `outbound-report.test.js`.
    - **The lesson worth keeping, because it cost four exchanges:** a reader
      keyed on a journey NAME is keyed on a capture convention, and this repo
      changes those. When a marker and its own recommending diagnostic
      disagree across two runs, check whether the CAPTURE moved between them
      before auditing either implementation -- the code, the SQL and the
      deployment were all identical here and all three were checked first.
    - **Capture-side follow-on, recorded but NOT done** (`icBuildJourney_`,
      cdr-import/inboundCalls.js): the journey does not carry the external
      leg's identity, only a name that happens to be blank for it. Labelling
      a leg whose CALLEE is external as `(external number)` when it has no
      CNAM would make the authoritative marker correct and retire the
      fallback -- but it is a WRITER change (forward-only, so history still
      needs the fallback) in a function INBOUND shares, whose journeys render
      in the call-path drill and Caller Lookup. Worth doing deliberately, not
      as part of a probe fix.
    - **What the run DID establish**, as a hypothesis carrying no license to
      set anything: 40.5% instant share (confirming the 40.6% above), FLAT on
      all 18 days, and spread across all 161 agents (`concentrated: false`,
      top-5 10.3% vs a 3.1% even baseline) -- systemic, not a few handsets.
      Talk medians fall monotonically as ring rises (**104 s** at 0-1 s ring,
      64 s at 2-16 s, 36 s at 17-32 s), so instant-ring rows talk the LONGEST.
      That argues for a mis-recorded CONNECTED timestamp on real conversations
      and AGAINST reading them as drops -- but recoverable-vs-permanent is
      exactly what this probe exists to decide, and it could not until the
      lookup was fixed. It since has been: see CLOSED below.
    - **CLOSED 2026-09-21, post-deploy, by the probe ITSELF.** Everything
      above the era fix was inference from the shape run; this is
      `probeOutboundInstantConnects` verdicting on the full population, with
      the era-aware marker live. `carrier-instant`, window 2026-08-24..09-20,
      all departments, **66,042 connected single-attempt calls, 26,804 instant
      (40.6%)**. The two sampled groups separate perfectly and in opposite
      directions: instant = 300 sampled, `noExternalLeg` **0**, median derived
      ring **1 s**, real-ring share **0%**; rung (stored ring >= 17 s) = 300
      sampled, `noExternalLeg` **0**, median derived **27 s**, real-ring share
      **100%**. `noExternalLeg: 0` on BOTH groups is the era fix working --
      the 09-18 run read 300 misses on the same rows.
      **All three supporting cuts agree, and each kills a different
      alternative.** (a) TALK PROFILE, the strongest corroboration: medians
      fall as ring rises -- **105 s** at 0-1 s, 65 s at 2-16 s, 36 s at
      17-32 s, 38 s past that. Instant rows hold the LONGEST conversations, so
      they are real calls, not answering-machine drops (a drop would be the
      shortest bucket). (b) PER DAY: the instant share sits in 39.3-42.7% on
      every one of the 19 business days -- no step change, so no config-change
      date to find. The window's business days are all present (28 calendar
      days minus 8 weekend days minus Labor Day 09-07 = 19), so no gap is
      skewing it. (c) CONCENTRATION: `concentrated: false` across 168 agents.
      Do NOT over-read its `top` list -- the five agents shown at 89-100%
      instant rates have only 28-40 calls each against a ~393-call per-agent
      average, so those rates are low-volume noise, not a handset setting; the
      measure that matters is the top-5 VOLUME share, 9.9% against a 3.0% even
      baseline, which the detector correctly judged un-concentrated.
    - **What this OBLIGES of any voicemail classifier built on #64.** These
      calls genuinely connect instantly (early media / auto-answer);
      `ring_seconds` is TRUTHFUL and simply cannot discriminate them. So a
      classifier must (1) EXCLUDE the instant population rather than
      threshold it, and (2) DISCLOSE that its reachable population is the
      ~59% remainder -- a coverage figure on the surface, not a footnote.
      **⚠ It establishes that the stored ring is TRUTHFUL, never that a person
      answered.** Later ground truth (#71) found voicemail reached at 8 s and
      a call-screening service that connects fast and then takes a message --
      so the instant population may be substantially machines, and "carrier-
      instant" must not be read as "human-instant".
      **#64's measured voicemail band (20-32 s, multi-modal at 21 / 26-27 /
      30-31 s) was measured over ALL connects**, so its ~22% share is over a
      denominator that now shrinks by 40.6%; re-derive that share over the
      reachable remainder before sizing anything on it, rather than carrying
      the old number forward.

66. **The QCD-vs-DQE reconciliation diagnostic (`diagnoseQcdVsDqe`).**
    Read-only, editor- or menu-run from **cdr-import** (CDR Tools → 🔍 Diagnostics →
    "QCD vs DQE diagnostic (pick date)…"), file `apps-script/cdr-import/qcdDqeDiagnostic.js`.
    - **The question it answers.** A dept's QCD "Queue Calls" answered and the
      dashboard's per-agent answered sum are computed from the SAME raw legs
      and keyed on the SAME person (the callee), yet they differ — for CSR on
      2026-09-14, 414 (Call Menu 369 + Misc 9 + Internal 36) against a 380
      CSR-roster subtotal. The whole gap is *which legs each side admits*, and
      this tool classifies every leg against both rule sets and names, per leg,
      the gate that decided it. Background: docs/known-issues.md "CSR Queue
      Calls vs the per-agent answered sum".
    - **Run it on a date whose `Call_Legs_*` tab still exists** (~14-day
      retention; an older date can be re-imported first, item #56). Blank date = the most recent one. Second prompt is the
      dashboard dept column to cross-tab against (default CSR).
    - **Read the VERDICT line first.** The tool is a fifth hand-mirror of
      `calcQcdReport`, which is this repo's recurring defect class, so it
      reconciles itself before reporting: its per-leg row 35/36/37 col-D tally
      must equal the real `calcQcdReport` run on the same grid -- in TOTAL and,
      since DD-5 (Batch 7), PER AGENT (the real function re-run on each
      agent's legs alone, busiest-first, capped at 60 with the remainder
      reported as unchecked; two agents misclassified in compensating
      directions used to pass) -- AND its
      per-agent DQE recomputation must equal the already-written
      `DQE Historical Data` rows for that date. Either check failing yields
      **INCONCLUSIVE — the gap analysis below it is then meaningless and the
      mirror is what needs fixing, not the pipeline.** That refusal has fired
      for real once: the day after R49 deployed (2026-09-17) the DQE mirror
      still floored at 6:30 while the stored rows floored the CSR family at
      6:00, and it read five agents exactly +2 — the ten early calls it was
      flooring out. The mirror now takes its floor from the build's own
      `dqeWindowStartForQueue_` (never a copy), cross-file-pins fails on a
      bare `DQE_WINDOW_START` in it, and its suite drives the REAL build
      against the mirror — source pins on copied text could not see a rule
      the build had GAINED. If it reads INCONCLUSIVE with a uniform per-agent
      offset again, suspect a new per-agent rule in the build first.
    - **What the report shows** (execution log + a `QCD-DQE Diagnostic` tab it
      creates in the workbook it was run from — the only sheet it writes;
      it sets no Script Properties and touches no data sheet): the two
      reconciliations; per-agent QCD Call Menu / Misc / Internal against DQE
      answered, recomputed and stored; a tally of which DQE gate dropped each
      CSR-block leg (`no-queue-token`, `callforking-callee`, `no-agent-name`,
      `excluded-agent`, `outside-dqe-window`, `not-flagged-answered`); the
      mirror-image count of DQE-answered legs the CSR block does not count,
      by queue; and up to 500 rows of leg detail with the deciding fields
      (caller, caller-ID col W, direction, status, start/end). **A phone-shaped
      caller field is written as its SHAPE** ("(11-digit number)") on the tab
      as in the log (CNH-4): the tab outlives the ~14-day Call_Legs window, so
      it must not keep a number its source no longer holds. Each row names its
      Call_Legs sheet row -- read the caller there while that tab exists.
    - **Read the PARENT JOIN line second.** Two disjoint leg sets over the same
      agents leave one question: same calls seen on different legs, or different
      calls? The tool keys every leg by its CALL and reports whether each
      CSR-block leg's call also carries a DQE-counted leg for the same agent, a
      different agent, or nobody. **Only the `nobody` bucket can be an
      under-credited call** — a leg-count difference and an under-credited agent
      are different findings, and the line states which one you have.
    - **First live run (2026-09-14):** verdict `ok`, and **0 of 414** CSR-block
      legs were also counted by DQE — all 414 failed `no-queue-token`, while
      DQE's 397 were `A_Q_CSR` 327 + `A_Q_Intake` 52 + `A_Q_Spanish` 17 +
      `Backup CSR` 1. The dashboard's CSR 380 is exactly the first, third and
      fourth of those, and its Spanish 17 the second — which also confirms
      `QUEUE_SPLIT_SCOPE=dept` is attributing the col-AI split correctly.
      Details: docs/known-issues.md "CSR Queue Calls vs the per-agent answered
      sum".
    - **Runs 2-3 (same date) CLOSED the question.** Parent join: 396 sameAgent /
      0 otherAgent / 18 nobody -- so 396 of 414 are a second VIEW of calls
      already counted. The 18 cross-referenced to 12 legs starting 6:03-6:29 AM
      PST (inside QCD's 6:00 floor, outside DQE's 6:30 one), 4 internal calls
      rung straight to the agent from another extension, and 2 in-window
      external calls with no queue leg (direct-DID shape). None is a lost call:
      396 + 12 + 6 = 414. The tool assigns each one a cause and tallies them,
      WINDOW FIRST -- an early internal call is out of window for the same
      reason every early call is. Details: docs/known-issues.md "CSR Queue Calls
      vs the per-agent answered sum".
    - **`no-queue-token` is the finding to expect and the one that matters.**
      The DQE build admits a leg only if col W carries an `A_Q_*` /
      `Backup CSR` token, or CALLER reads `CallQueue (ext)` (the R18e
      fallback, which this tool applies too). An internal transfer's caller is
      the transferring party, so those legs are invisible to every per-agent
      surface while QCD counts them. Whether they SHOULD be credited is an
      owner ruling, not a bug on its face — and changing the gate moves every
      dept's numbers, needs each date past the `Call_Legs` window re-imported
      from its source before it can be backfilled (item #56), and is
      an INV-16 two-file edit plus the dataFilters + DQEdrilldown mirrors.
    - Pinned by `tests/unit/qcd-dqe-diagnostic.test.js` (one shared fixture
      drives the real `calcQcdReport` and the mirror; no expected numbers are
      hardcoded).

67. **Work-window edge census (`runWorkWindowCensus` / `probeWorkWindowEdges`).**
    Read-only, cdr-import → CDR Tools → 🔍 Diagnostics → "Work-window edge census", file
    `apps-script/cdr-import/qcdDqeDiagnostic.js`. Writes only its own
    `Work Window Census` tab; sets no Script Properties.
    - **Why it exists.** It is the PRE-FLIGHT for widening the work window for
      the CSR queue family (owner ruling 2026-09-16: CSRs — including the
      Spanish queue, whose members are all CSRs — are expected on the phones
      from 8:00 AM CST / 6:00 AM PST, half an hour before INV-06's floor).
      **It does NOT exist to decide the change** — the owner ruled the accurate
      number is wanted whichever way the answer rate moves. It exists because
      the change keys on a LIST OF RAW QUEUE NAMES, and this repo's signature
      failure is a queue whose raw name is on no list (R18e: a queue stopped
      prepending its name to col W and two departments lost two months of
      per-agent history with no error anywhere; B-1: the raw-vs-canonical
      bridge is admin-populated and nothing verifies it is complete). Widening
      three queues and silently missing a fourth is that shape exactly.
    - **Read the "LEGS WITH NO QUEUE NAME" verdict first.** A leg with no queue
      name is USUALLY not a queue leg at all — internal, outbound, direct dial.
      Measured 2026-09-16: that is ~85% of a day's grid, so the section splits
      by shape and only two are FINDINGS, both meaning a leg reached an agent
      THROUGH a queue whose name the build cannot resolve:
      `queue-caller-ext-unresolved` (the R18e incident exactly — CALLER reads
      `CallQueue (ext)` but that ext named no queue today) and
      `queue-ext-bare-caller` (a bare extension that IS a known queue, a form
      the build's fallback does not cover). Anything there belonging to a
      CSR-family queue must join the widened set BEFORE the change ships, or
      its early legs stay silently on the old window. A zero verdict says the
      queue-name list is COMPLETE for the dates scanned; **a NON-ZERO verdict
      BLOCKS the window change** until each extension is named, because a
      queue the build cannot see cannot be on any list.
    - **Then "WHICH QUEUE LOST ITS NAME — by extension".** The verdict alone
      cannot name the queue: the caller field on these legs is a PHONE NUMBER,
      so the only identifying token is the extension inside `CallQueue (ext)`
      (or the bare extension itself). That section rolls the finding legs up
      per extension — legs, answered, missed, which buckets they fall in, and
      a sample of the agents who took them — so the extension can be looked up
      in the phone system and the queue named. **Sampling the caller ID
      instead is useless here and was the census's own first mistake.**
    - **First live run, and how it RESOLVED (8 dates, 113,357 legs,
      2026-09-16).** The run reported 146 legs on ONE extension — 782 — in
      `queue-caller-ext-unresolved` (132 `window`, 8 `pre-6am`, 4 `early`,
      2 `late`), and zero in `queue-ext-bare-caller`. That held the window
      change for a day. Then the by-extension section named who took them:
      `Sunil Kurian` and `Rajesh Patel`, and BOTH are on
      `DQE_EXCLUDED_AGENTS` — pseudo-agents the build drops at the gate
      AFTER the queue check. So every one of those legs was discarded either
      way and the lost queue name cost nobody any credit; the list was
      complete all along. **Two lessons are now built into the tool:** the
      agent sample is what resolved it (the caller field is a phone number),
      and the verdict counts only legs that WOULD HAVE COUNTED — a lost name
      on a leg the next gate drops is not a loss, and reporting it as one is
      how this census blocked a correct change. Read "Would have counted"
      before anything else; a 0 there is a clean run however large "Legs" is.
      **The residual check, if you want it:** the exclusion is matched on the
      CANONICALIZED name, so an `Agent Alias Overrides` row rewriting either
      name to a roster agent would change this conclusion. Nothing suggests
      one exists.
    - **The change it was pre-flighting has SHIPPED (R49).** The CSR family
      (`A_Q_CSR` / `A_Q_Intake` / `Backup CSR` / `A_Q_Spanish`) now floors at
      6:00 AM PST in `buildDQEHistoricalData.js`, per queue and symmetric on
      answered and missed; INV-06 has the contract and the three pinned
      copies. **It is not retroactive**: a stored DQE row keeps the numbers it
      was built with until that date is rebuilt. Backfill is a force re-import
      per date inside the 14-day `Call_Legs_*` window, and a source re-import
      first for anything older (#56) — the same runbook as the queue split
      (#40) and AJ/AK (#60), so do all three on a date in one pass. Until a
      date is rebuilt its CSR-family answer rate reads ~0.1 pt high and its
      early answered calls are missing entirely.
    - CSR-family early traffic (6:00–6:30) is
      `A_Q_CSR` 87 rung / 13 missed / 74 answered and `A_Q_Intake` 12/0/12;
      `A_Q_Spanish` and `Backup CSR` had NONE. Widening moves the family's
      answer rate 91.15% → 91.03%. The per-queue design is what keeps that
      small: a GLOBAL widening would cost `A_Q_Resupply` 6 pts and
      `A_Q_BackUp_FieldOps` 16 pts, on queues that genuinely are not staffed
      then (their early legs are 48/49 and 7/7 MISSED).
    - **The evening half-hour is measured and thin.** Across the same 8 dates
      the 3:00–3:30 PM PST bucket holds ~7 answered queue legs in total, and
      AJ/AK carries 2 answered across 143 captured agent-days. A reader would
      print 0 on most days — build it for principle if wanted, not for volume.
    - **Then the per-queue edge table.** Five buckets per queue —
      `pre-6am` / `early` (6:00–6:30 PST) / `window` (INV-06) / `late`
      (3:00–3:30 PST, the AJ/AK half hour) / `after` — with rung, missed,
      answered and raw leg talk (NOT the INV-08 own-talk TTT), plus the answer
      rate with and without the early edge. It also answers a business
      question worth knowing independently: whether any OTHER dept has early
      traffic, i.e. whether "nobody is expected before 8:30 CST" holds.
    - **AJ/AK sizing.** The last section measures the existing after-hours
      capture over the scanned dates. AJ counts ANSWERED legs only and no
      missed figure is stored at all, which is already the shape the owner
      asked for on the evening half hour (credit the answer, never penalise the
      miss) — so that ask needs a READER, not a pipeline change. Blank AJ means
      pre-Batch-3 and NOT zero; the census counts the two separately.
    - **Budget.** Stops on a DATE boundary once `QDD_CENSUS_BUDGET_MS_` (4 min)
      is spent and marks the report `partial` — a half-scanned date would skew
      every per-queue figure it touched. Pass `{dates:[...]}` to scope it.
    - Pinned by `tests/unit/qcd-dqe-diagnostic.test.js`.

68. **External readers of the CDR Report workbook (team-tools).** The CSR
    team's other app, `team-tools` (a separate repo, one Apps Script project
    deployed to the whole team), reads this workbook READ-ONLY through its
    `CDR_SS_ID` Script Property: `DQE Historical Data` (cols 2-10 by fixed
    position, full-sheet scans at 34 columns wide -- the appended AI/AJ/AK
    columns are invisible to it), `CSR Transfer Historical Data` (by header
    name), `Agent Alias Overrides` (positional: Old / Canonical / Active),
    `Inbound Calls` (by header name, the #49 export tab), since H1
    `Company Holidays` (by header name: `Dates` / `Label` / `Active`, the #27
    grammar) -- so its Metrics "previous workday" and every business-day walk
    sit on the SAME calendar as this dashboard instead of a weekends-only rule
    or a hard-coded US-federal list -- and since H2 `Dashboard Standards` (by
    header name: `Department` / `Answer Target` / `Amber Band` / `Team Avg
    Excludes`; its own dept row, else the `*` row), so it tints the same
    answer rate against the same target + band and subtracts the same names
    from its team benchmark. H2 also aligned the rate FORMULA: both apps
    compute Answer % as `answered / (answered + missed)`. Nothing in this
    repo's tests knows that reader exists (cross-file-pins covers this repo's
    own mirrors only), so **any of the following is a TWO-REPO change, and
    team-tools' CI is the only thing that can notice on its side**: renaming
    one of those tabs or a `Company Holidays` header, moving a DQE column
    below AH, changing the holiday grammar, trimming or archiving rows out of
    `DQE Historical Data` (team-tools has no Neon path and would silently lose
    history), or retiring the Inbound Calls export. Rules it does NOT mirror
    and does not need to: the work window (it consumes windowed aggregates),
    `DQE_EXCLUDED_AGENTS` (those names never get rows). Known semantic
    divergences at the time of writing, tracked in team-tools: its Answer %
    divides by rung where this dashboard divides by answered+missed; its
    warn threshold is a single constant where this dashboard has per-dept
    `ANSWER_TARGETS`; it does not apply `TEAM_AVG_EXCLUDES` -- ALL THREE
    CLOSED by H2 (2026-09-17) via the published `Dashboard Standards` tab
    (#37). A new rate rule or standard on this side is not done until that
    tab carries it and team-tools' reader consumes it.

69. **`ANSWER_RATE_FORMULA` -- the ONE answer-rate formula for every server
    surface (DD-2, broad-scan 2026-09-17), and the probe that shows what a flip
    moves.** Two formulas were live: the My Department table, the agent app and
    team-tools (H2) compute Answer % as `answered / (answered + missed)`; IR,
    Insights, the Overview tiles/trends/WoW drivers, the low-answer-rate Alerts
    and the Digest computed `answered / rung`. The build flags a window leg
    Missed or Answered INDEPENDENTLY, so `rung` can exceed `answered + missed`
    and the two rates differ -- an alert could fire on a rate the manager's
    table did not show. Every server surface now routes through
    `Config.gs::answerRatePct_`, whose denominator is this property:
    - unset / `rung` (DEFAULT): `answered / rung` -- the deploy changes NO
      number.
    - `answerable`: `answered / (answered + missed)` -- the H2 standard, so IR,
      Insights, Overview, Alerts and the Digest agree with the table, the
      agent app and team-tools.
    Runbook: (1) deploy; (2) run `probeAnswerRateFormulas()` (Diagnostics.gs,
    editor, admin) -- per dept it prints rung / answered / missed / the
    "neither" legs, both rates, the gap in points, the worst per-agent gap, the
    display standard and whether the standard verdict FLIPS; window from
    `ANSWER_RATE_PROBE_FROM` / `_TO` (ISO) or the 30 days ending yesterday;
    read-only, the params are not cleared; (3) if a dept's gap exceeds its
    alert band, re-tune that Alert Config threshold first; (4) set
    `ANSWER_RATE_FORMULA=answerable` -- no redeploy; every rate-carrying cache
    (individual / insights / companyOverview / overviewChartYtd) carries an
    `rf-<formula>` suffix, so the flip cannot serve the other formula's payload
    for the TTL. Reversible by clearing the property. Memoized per execution.
    Pinned by `tests/unit/answer-rate-formula.test.js` (the switch, the probe,
    and a tripwire that fails on any bare `answered / rung` outside the helper).
    - **FIRST LIVE RUN, 2026-09-18 -- the flip is SAFE and changes NO number.**
      `2026-08-19..2026-09-17`, all 16 depts on the sheet source: largest dept
      gap **0.0 pts**, no standard verdict flips, worst per-agent gap 0.2 pts
      (Sales). So step (3) above had nothing to re-tune. **Adopt `answerable`
      for CONSISTENCY, not correction** -- it aligns the dashboard with
      team-tools by construction instead of by coincidence.
    - **Why the two agreed, and why that is not a reason to skip the flip.**
      `rung` equalled `answered + missed` on every leg but ONE (a single Sales
      leg, reported in the probe's `neither` column). That equality is
      **EMPIRICAL, not structural**: `rung` is `windowLegs.length`, while
      `answered` / `missed` are set from two INDEPENDENT CDR columns
      (`=== 'Answered'` / `=== 'Missed'`, buildDQEHistoricalData.js ~781), so
      nothing guarantees a leg carries exactly one. If a third disposition
      ever appears in the feed, `answered / rung` silently dilutes every rate
      downward while `answerable` stays correct -- which is the strongest
      argument for the flip. **Re-run this probe after any feed change**, and
      treat a non-trivial `neither` column as the signal.
    - **The H2 "91.7 beside a 92" drift was ROUNDING, not the denominator**
      (CLAUDE.md's team-tools bullet is corrected accordingly). The two
      denominators agree to within 0.007 pts here. The run demonstrates the
      real mechanism in its own table: Sales prints 28.9 under `rung` and 29.0
      under `answerable`, which reads as a tenth of a point, but the values are
      28.949 and 28.956 -- they straddle 28.95 and round apart. A whole-percent
      surface beside a one-decimal one manufactures exactly that gap with no
      difference underneath.
70. **Execution ceiling + the cdr-import time budgets (P-3, Batch 5,
    2026-09-17) -- and the cdr-import Script Property registry.** The repo
    carried two beliefs about the per-execution ceiling (30 min in the bulk /
    inbound-backfill comments, 6 min in the dashboard docs and an OBSERVED
    kill). A wrong budget is not a tuning problem: a run killed at the ceiling
    dies PAST its catch blocks, so the bulk pause never fires and the in-flight
    date's failure row is never written. MEASURE it once per account: in the
    CDR Import editor, run **`installExecCeilingProbeTrigger`** (off the CDR
    Tools menu since 2026-10-05 -- measured, see below), which installs a one-shot time trigger that runs `runExecCeilingProbe_` in ~1 min
    (a TRIGGER, the ceiling the daily import lives under) and sleeps in 10 s
    steps writing `EXEC_CEILING_PROBE_LAST_MS` until the platform kills it (or
    40 min pass); ~45 min later **`readExecCeilingProbe`** says
    `KILLED at ~N s` with a recommended budget (ceiling minus ~2 min for the
    in-flight date + the final archive), `ABOVE-MAX`, `RUNNING` or `NO-DATA`.
    Then set the cdr-import Script Properties `BULK_TIME_LIMIT_MS` (the bulk
    per-click budget, default 15 min) and `IC_BACKFILL_TIME_LIMIT_MS` (the
    inbound / outbound backfill budget, default 15 min) -- both bounded to
    1-40 min, no redeploy.
    **MEASURED 2026-09-21: KILLED at ~1794 s (~30 min), recommending 1680000
    (28 min) for both budgets.** So the 30-min family of comments (the bulk
    budget's, the inbound backfill's) is CONFIRMED and the "~6 min" family is
    WRONG for a trigger -- including the rationale that sat beside
    `NEON_MIRROR_BUDGET_MS`, now corrected in place. The 4-min mirror budget
    itself was NOT raised: its job is keeping a frequent trigger short, which
    the ceiling never bounded, so changing it is a separate decision with its
    own reasoning. Re-measure only on an account-type change; the number is
    per-account and not derivable from code.
    A NOTE ON THE OBSERVED 6-MIN KILL that seeded the wrong belief: it was
    not the trigger ceiling, so it had another cause, and the open
    hanging-Neon-connect problem (the `connectTimeout` prohibition in Common
    Gotchas) is the obvious suspect -- unproven, and worth remembering before
    anyone reads a future ~6 min kill as "the ceiling". If the ceiling ever
    reads ~6 min on some account, the deferred mirror's
    `NEON_MIRROR_BUDGET_MS` (default ~4 min, #22) is already right. Nothing
    else changes: a kill mid-date is recoverable either way (`bulkIndex`
    advances only after a date completes, so Resume re-runs the in-flight
    date, and since P-1 the non-destructive Raw Data / output-sheet writes
    precede the five-sheet delete). The probe's three `EXEC_CEILING_PROBE_*`
    keys are engine-written. **Registry:** every Script Property this project
    reads or writes is registered in `propRegistry.js::CDR_IMPORT_PROP_REGISTRY_`
    (operator / engine / tool), enforced two ways by
    `tests/unit/cdr-import-prop-registry.test.js` -- adding one means
    registering it in the same commit -- and the editor-run
    `listCdrImportScriptProperties()` prints the live store's keys classified
    with UNRECOGNIZED first (a typo of a real key), values never shown.
    cdr-report has the same: `cdr-report/propRegistry.js::CDR_REPORT_PROP_REGISTRY_`
    (the backfill `*_RESUME` pointers and `*_LAST` tallies are engine keys --
    clearing a pointer restarts that backfill from 0), pinned by
    `tests/unit/cdr-report-prop-registry.test.js` (which also sweeps the
    `nbResumeRead_` / `nbResumeWrite_` key arguments), listed by
    `listCdrReportScriptProperties()`.

71. **The answer-quality review sample (`sampleOutboundCallsForReview`).**
    **CONCLUDED 2026-09-23: no classifier will be built from stored call
    data.** 53 owner labels showed voicemail share RISING with ring but never
    splitting, with most voicemail in the 0-1 s band where ring says nothing;
    only audio can tell a person from a machine. `OUTBOUND_VM_RING_SEC` /
    `OUTBOUND_ANSWER_QUALITY` stay unset, and the reporting instead DEFINES
    "Connected" everywhere (`OB_CONNECTED_DEF_`). The sampler, scorer and
    probes stay as the owner's ongoing RESEARCH tools -- **their figures are
    never shown in any report** (owner ruling). The runbook below stands for
    that research use.
    Read-only, admin-gated, editor-run from the DASHBOARD project. The GROUND
    TRUTH step for the voicemail classifier (#64) -- run it BEFORE setting
    `OUTBOUND_VM_RING_SEC` or anything else in that family.
    - **Why it exists.** Everything #64 and #65 establish is UNLABELLED
      inference from timing: rings cluster at 21 / 26-27 / 30-31 s and we
      INTERPRET those clusters as carrier voicemail timeouts. Nobody has
      confirmed that one 31 s-ring connect went to voicemail. Two facts make a
      labelled check worth more than another histogram: the only independent
      signal in #64 DISAGREED (its repeat-callee modal ring is 0 s, not 31 s),
      and the band's measured purity caps precision near 69%, which is a
      judgement about how the number will be read rather than something a
      distribution can settle.
    - **Window: the SAME `OUTBOUND_PROBE_FROM` / `_TO` as #64 and #65**, on
      purpose -- a sample from a different window validates a different
      population. It does NOT self-clear those params; #64 owns that.
      **Unset, all four tools now end their window at the LATEST DATE THE DATA
      HOLDS** (`obProbeAnchorDate_`, a `max(call_date)` probe) rather than at
      yesterday, so a window no longer carries a silent tail of empty days
      when an import has not run. **The anchor is CAPPED at yesterday and that
      cap is load-bearing:** `max(call_date)` becomes TODAY the moment a
      mid-day import lands a partial day, and measuring a partial day is
      exactly the P16 bug. So the anchor can only ever pull the window
      EARLIER. A date you typed is never moved.
    - **Size: per stratum, and deliberately UNEVEN.** C (in-band) 20,
      **B2 (the 12-19 s shoulder) 12**, A (instant) 8, B and D 5, E 4 -- 54
      calls, not a uniform 60. C and B2 decide things (the band's interior and
      its LEFT EDGE), A and B measure how much voicemail the ring CANNOT see
      (the recall ceiling), and E is the one data-integrity control -- a
      handful there confirms `connected` means what it should. **The ring bands TILE with no gap, and that is
      enforced** -- the first version left 12-19 s in no stratum at all, and
      the first two labelled voicemails rang 18 s and 22 s, so one of them
      could never have been drawn. At n=12 the C share carries roughly a +/-13 pt
      Wilson interval and at n=20 about +/-10, against a decision of "mostly
      machines vs a coin flip", so the listening budget goes where it changes
      the answer. `OUTBOUND_REVIEW_N`, if set, overrides every stratum with
      one uniform count (capped at 40) -- the escape hatch for a bigger run.
    - **HOW TO RUN IT.** (1) Run `sampleOutboundCallsForReview()`. It writes a
      **Review <stamp>** tab into a standing workbook it creates itself
      (`OB_REVIEW_SS_ID`; the result line carries the URL) -- there is no
      copy-paste out of the execution log. (2) In that tab, find each call in
      the phone system by **AGENT + DATE + TIME**, listen, and pick a Label
      from the dropdown (human / voicemail / ivr / no-answer / unclear). The
      recording carries the automated greeting and the agent's own message, so
      this is an observation, not a judgement call. Partial progress is fine.
      (3) Run **`scoreOutboundReviewSample()`**. It joins the hidden key,
      tallies per stratum, and returns the verdict -- no manual join or pivot.
      Pass a tab name to score an older run; the default is the newest.
    - **PARTIAL LABELLING YIELDS PARTIAL FINDINGS, so score early and often.**
      Each finding stands on its OWN stratum: the recall ceiling needs only
      `A-instant` + `B-human` (>= 6 labelled), the shoulder only `B2`, the
      control only `E`. Stratum C's 8-row minimum gates the VERDICT and
      nothing else. **Suggested order, which gets the most decision-relevant
      answer for the least listening:** A + B first (13 rows -> does immediate
      voicemail exist? that caps the whole method regardless of C), then B2
      (12 rows -> is the band's left edge too high?), then C (20 rows -> is
      the band precise?). A fully blank sheet correctly reports nothing.
    - **⚠ LABEL THE TERMINAL OUTCOME, not what the call passed through (owner
      labels, 2026-09-22).** One call can be several things in sequence: a
      live row hit a Google call-screening prompt, went unanswered, and then
      took a voicemail -- all on ONE leg. Without a convention two listeners
      label that differently and the tally moves. The rule: **what did the
      call ultimately amount to?** That row is `voicemail`. Reaching voicemail
      and NOT leaving a message is also `voicemail` (a machine answered).
      `ivr` is only for a call that ENDED at a menu or auto-attendant without
      reaching a person or a mailbox.
    - **TWO measures come back, and they answer different questions.**
      `voicemailShare` is what a voicemail THRESHOLD claims, so it drives the
      verdict. `notReachedShare` = voicemail + ivr is what the `reached` KPI
      cares about, and it is what the RECALL ceiling is measured on -- an
      auto-attendant is just as invisible to a ring threshold as voicemail is,
      and just as much a miss. The first live round returned 2 `ivr` rows in
      12, which a voicemail-only measure would have counted as neither.
      `no-answer` and `unclear` are folded into NEITHER measure, by design.
    - **⚠ THE POOLED RATE IS NOT A POPULATION RATE.** The sample deliberately
      over-weights C and B2 relative to how often those rings actually occur,
      so "N of 54 did not reach a person" is NOT the company's not-reached
      rate and must never be quoted as one. Per-band shares are the readable
      output; converting them to a population figure needs each band's row
      count as a weight, which the scorer does not yet carry.
    - **⚠ THE KEY TAB IS FOR THE SCORER, NOT FOR YOU.** Each run also writes a
      HIDDEN **Key <stamp>** tab naming every row's ring stratum -- the
      hypothesis under test. Nothing in the workflow requires a human to open
      it, which is what makes the blinding hold; hiding the tab is only a
      speed bump. A worksheet row that said "31 s ring" would contaminate the
      label and the exercise would confirm itself, which is also why ring and
      talk are absent from the worksheet and why tokens are assigned after a
      shuffle. If you do read it, re-sample rather than labelling from a
      peeked key. Deleting a key tab makes its run unscorable.
    - **Read the VERDICT, and note what each one obliges.** `VALIDATED` --
      stratum C's voicemail share has its 95% Wilson LOWER bound above 60%, so
      the band identifies voicemail well enough to threshold on; its measured
      precision is what the surface must DISCLOSE, and the classifier must
      still EXCLUDE the instant population (#65). `REFUTED` -- the upper bound
      is under 50%, so `ring_seconds` cannot carry this classifier here and
      Part 1's callback table needs `connected` RELABELLED rather than
      reclassified. `INCONCLUSIVE` -- the interval spans both, or under 8 C
      rows are labelled: label more of C (raise `OUTBOUND_REVIEW_N` and
      re-sample), never pick an end -- **but only when the scorer says more
      listening CAN settle it** (`stratumC.rowsToDecide` /
      `settleableByListening`). Near the bars it cannot: the owner's 13-of-20
      (65%) would need ~350 rows, and a share between 50% and 60% never clears
      either bar. Then the share IS the answer. **A point estimate is not the
      test** -- a 14-of-20 run reads 70% and still refuses, because the
      interval reaches down to the coin flip.
    - **The scorer also compares TALK time by label** (`talkByLabel`,
      `talkSeparation`; connected rows only, machine = voicemail + ivr). It
      searches every `a <= talk <= b` window for the best balanced accuracy
      and calls it separating at 85%. The search is IN-SAMPLE, so read it
      asymmetrically: a fail is final, a pass only earns a fresh sample.
    - **The TALK run -- that fresh sample (2026-09-23).** Run
      **`sampleOutboundCallsForReviewByTalk()`** instead of the ring sampler:
      same blinded worksheet, workbook, window and labels, but ~46 connected
      calls drawn in six TALK bands weighted toward the rule's edges (8-30 s,
      where a person who hangs up fast would be called a machine; 61-120 s,
      where short conversations meet long messages). Label as usual, then run
      `scoreOutboundReviewSample()` -- it recognises a talk run by its
      stratum ids and scores ONLY the pre-registered rule
      (`OB_REVIEW_TALK_RULE_` = talk 8-79 s -> machine, fixed before this run
      and pinned against edits): machine answers caught and people kept, each
      with its interval, `validated` only if BOTH lower bounds clear 70%. The
      refitted best window is shown as `exploratoryRefit` only -- never quote
      it as the result. The sample over-weights the edges, so its rates are
      FLOORS for the population's. Research only: a pass changes no report
      without an owner ruling.
    - **⚠ A voicemail-heavy 0-11 s band is the RESULT THAT MATTERS MOST, and it
      is not a failure.** A confirmed voicemail rang **8 s** (an agent left a
      message, then sat on a silent line ~2 min). There are TWO kinds of
      voicemail: timeout (rings out, forwards after ~18-31 s -- what the band
      catches) and IMMEDIATE (phone off / DND / forwarded, reached in
      call-setup time), and the second is indistinguishable from a human
      answer by ring. So the scorer reports `IMMEDIATE VOICEMAIL EXISTS` with
      its interval and does NOT downgrade the verdict: the band can still be
      precise while `reached` stays OVER-COUNTED by a population no ring
      threshold can see. **On that finding, do not enable `strict` --
      `disclose` must say `reached` is an upper bound.** A and B are
      measurements, not controls; `E-unconnected` is the only control left.
    - **A voicemail-heavy 12-19 s SHOULDER means the band starts too high.**
      The scorer says so explicitly and does NOT downgrade the verdict: that
      is a finding about where the left edge belongs, not evidence that
      stratum C is uninterpretable. Widen the band down before setting a
      threshold -- a known voicemail rang at 18 s.
    - **A FAILED CONTROL downgrades a validation, and that is the one result
      worth reading twice.** If stratum A comes back mostly NOT human, #65's
      carrier-instant conclusion is wrong and nothing here is interpretable
      until that is resolved; same for B (a short ring with real talk time
      should be a person). The scorer flips `validated` to `inconclusive` and
      says so rather than letting stratum C outvote a broken premise.
    - **A THIN warning means a stratum returned well under its request** --
      judged per stratum against its own `want`, since 4 of 4 in a control is
      complete while 4 of 20 in C is not a decision. Widen
      `OUTBOUND_PROBE_FROM`/`_TO` before drawing anything from that stratum.
    - **Blanks and invented labels are never folded into a bucket.** The
      scorer reports `unlabelled` and `unrecognisedLabels` separately, because
      counting a blank as "not voicemail" would bias the one share the audit
      measures, in the direction of refusing the band.
    - **`OB_REVIEW_RECORDING_URL` (optional) turns every row into a link.**
      A recording is addressed by the phone system's OWN id (8x8:
      `https://admin.8x8.com/recordings/details/<uuid>?region=USA`) and we do
      NOT store that id -- `outbound_calls.call_id` is the CDR's Call ID,
      which in this feed is a NUMERIC epoch-millis-shaped value (the same id
      space as the DQE AD/AE columns, which is exactly why those coerce
      through the thousands-separator bug). **So a per-recording DEEP link is
      not derivable from captured data.** What is derivable is a pre-filtered
      SEARCH url, and only you know that console's parameter scheme -- so set
      this property to a template and the worksheet renders it per row.
      Placeholders: `{date}` `{time}` `{agent}` `{ext}`, each URI-encoded;
      e.g. `https://admin.8x8.com/recordings?date={date}&ext={ext}`. Unset,
      the column stays blank and you search by agent + time as before. Two
      rules: it must start with `http://` or `https://` (anything else is
      refused rather than rendered half-built), and it renders as a BARE URL
      -- never a `=HYPERLINK()` formula, which `sheetSafeCell_` would
      neutralise into visible text. **`{callid}` is deliberately NOT
      supported:** it would mean selecting `call_id`, trading this tool's
      no-call-id property for a link that cannot resolve anyway.
    - **Workbook housekeeping:** newest 6 runs kept per prefix, oldest pruned
      (the `HR_BACKUP_KEEP_` pattern). It is a SEPARATE spreadsheet on
      purpose -- review artifacts do not belong in the CDR Report workbook,
      whose ALLOCATED grid counts against the 10M-cell cap (#62) and whose
      tabs the pipeline reads. `OB_REVIEW_SS_ID` self-populates; clear it to
      start a fresh workbook.
    - **PHI: none.** A recording is locatable by agent + time, so no phone
      number, `callee_hash` or `call_id` is selected, logged or returned --
      the same aggregates-only discipline as every other probe here, which
      this tool was expected to have to break and does not. Internal-staff and
      duration data (agent, department, ring/talk) does leave. Pinned by
      `tests/unit/outbound-report.test.js`.
    - **It is an INV-01 carve-out** (the only one that writes no production
      sheet): admin-gated, insert-only, into its own workbook. A new
      review-artifact writer should copy that shape rather than widen any
      other carve-out.
    - **It infers nothing and sets nothing.** The labels are the listener's;
      the tool only draws the sample and withholds the key.

72. **Per-call agent-name rewrite (PC-1 / PC-2, broad-scan 2026-10-01;
    cdr-import CDR Tools → 🪪 Per-call Agent Names).** The per-call capture writers now store the
    ROSTER-canonical agent name (the same INV-24 rule the DQE build applies:
    alias override, exact roster match, else a UNIQUE strip/flatten paren
    match; ambiguous and unknown names stay as captured). Rows captured BEFORE
    the deploy still hold the raw feed name -- a nickname agent ("Roman Robin
    Paulose" for roster "Roman (Robin) Paulose") reads "Unrostered" in the
    Outbound report and matches nothing in Agent Day / the agent app until
    they are rewritten. One-time, after deploying cdr-import:
    - **Preview first:** CDR Tools -> 🪪 Per-call Agent Names -> "Preview rewrite (read-only)"
      (`previewPerCallAgentNameRewrite`). Read-only; the execution log lists
      every raw -> canonical pair per column (`outbound_calls.agent_name`,
      `inbound_calls.first_agent` / `origin_agent`) and per journey table,
      with row counts. Only names that would CHANGE are listed.
    - **Back up:** dashboard Health page -> "Back up now"
      (`runNeonBackupNow`, #28) -- both tables are in the backup set.
    - **Apply:** "Rewrite in Neon"
      (`rewritePerCallAgentNames`). Bound `UPDATE ... WHERE col = raw` per
      pair; journey entries are rewritten in place by name, NEVER a
      `kind:'queue'` entry. Idempotent, so a run that stops at the
      `IC_BACKFILL_TIME_LIMIT_MS` budget (#70; `stoppedAtBudget: true` in the
      log) is simply re-run. Each apply run is recorded in the `Run Ledger`
      (#107), so Health can say how the last one ended.
    - **Re-run after** adding an `Agent Alias Overrides` row or fixing a
      roster spelling: capture only applies the rule going forward. The
      `Inbound Calls` / `Outbound Calls` export tabs pick up the rewritten
      dates by themselves (TOOL-1, broad-scan 2026-10-12: the rewrite bumps
      `updated_at`, and each daily export re-reads the changed older dates,
      newest first, for up to 4 minutes a run (XDR-1; it was 10 dates a run) --
      a history-wide rewrite reaches the whole ~400-day tab over a few runs
      instead of several weeks; for an immediate refresh run
      `exportInboundCalls('<from>', '<to>')` / `exportOutboundCalls(...)` once).
      A rewrite run BEFORE the Batch 4 deploy did not bump `updated_at`, so
      re-export those dates once by hand (#49 / #50).

73. **QCD violation-flag repair (QO-2, owner ruling 2026-10-02; cdr-report).**
    A QCD violation is now an abandoned rate of **4.00% or more** (it was
    `> 4%` in the pipeline writers, so an exactly-4.00% day read red beside a
    Violations count of 0). New rows are written right from the cdr-import
    deploy on; rows already in `QCD Historical Data` keep the flag they were
    written with until this repair runs. One-time, after deploying cdr-report:
    - **Preview:** run `previewQcdViolationFlags()` in the cdr-report editor.
      Read-only; it lists the exactly-4.00% rows dated on or after
      `QCD_VIOL_GTE_FROM_ISO_` (2026-08-01, the month the 4% rule took effect)
      and how many already carry the flag. Earlier rows are the 5% era and are
      never touched.
    - **Apply:** `repairQcdViolationFlags()`. It follows the bulk-apply
      contract (fingerprint -> snapshot when 500+ cells -> re-verify -> write,
      #59), sets col L to 1 on those rows only, and upserts every in-scope
      row's `qcd_history.violations` in Neon. If it reports Neon unreachable,
      run it again later: it is idempotent, and a re-run re-mirrors without
      rewriting the sheet. Each apply run is recorded in the `Run Ledger` (#107).
    - Cached reports pick up the change within 6 h (the freshness anchor), or
      at once after a cache bust. If the switch to 4% actually happened
      mid-August, change `QCD_VIOL_GTE_FROM_ISO_` before running -- rows
      between Aug 1 and the real switch day were written under the 5% rule.

74. **Outbound source probe (Batch C, owner plan 2026-10; dashboard).**
    `probeOutboundSourceAgreement()`, editor-run in the dashboard project,
    admin-only and read-only. It compares the day-level outbound counts in the
    `CDR Historical Data` sheet (`OB External Total`) with the per-call
    `outbound_calls` table in Neon, per agent per day, and its verdict decides
    where the My Department outbound view (Batch D) reads from.
    - **Run it once** after a normal import day; the default window is the 28
      days ending at the latest captured date. To pin a window, set
      `OUTBOUND_SOURCE_FROM` / `OUTBOUND_SOURCE_TO` (cleared again on a clean
      run). It never reaches before 2026-07-10, when outbound capture began,
      and is capped at 92 days.
    - **`ok CLEAN`** -- placed counts agree (95% of agent-days within a call or
      5%, company totals within 3%). Batch D may read PLACED from the sheet.
      Durations and connects are still NOT interchangeable: the sheet sums leg
      duration (ring included) and counts legs of 20 s or more, while Neon
      stores talk time and talk > 0. The log prints all of them side by side.
    - **`MISMATCH`** -- Batch D reads Neon (with the Outbound Calls tab as the
      fallback). The log lists the largest agent-day differences and any
      agent-days on one side only; one-sided days usually mean an agent-name
      difference -- run the #72 rewrite, then re-run this.
    - **`INCONCLUSIVE`** -- too little data, or too many dates present on one
      side only (an import that skipped the Neon mirror, or a sheet date never
      built: fix those first, #35 / #52). Never choose a source on this, or on
      `FAILED` (Neon unreachable or no sheet).
    - **The first live run (2026-10-06) is VOID** -- it read Neon as 0 on every
      date while `outbound_calls` held ~3,800 named rows a day. That was a probe
      bug (a column aliased like its subquery, so `json_agg` returned bare
      numbers), fixed and swept in `cross-file-pins.test.js`. Re-run after the
      deploy that carries the fix; a malformed Neon row now reads `FAILED`,
      never zeros.

75. **Internal-call wait: before vs after (WS-1, 2026-10-12; cdr-import).**
    On an internal call (an agent dialing a queue), `wait_seconds` now starts
    at the requester's QUEUE leg, not the earliest leg under the call id. A
    warm transfer can file a colleague's earlier leg under the same id, and its
    whole conversation used to count as queue wait. `call_start` / `call_date`
    are unchanged, and so is every customer (external) call.
    `previewInternalWaitStart` is the read-only check. Run it from CDR Tools →
    🔍 Diagnostics → **Internal-call wait: before vs after** (pick a date, or
    all dates). It rebuilds each surviving `Call_Legs_*` date with the current
    code and logs the old and new wait side by side. It writes nothing.
    - **Before re-importing**, after the cdr-import push: run **all dates**.
      Expect `SUSPECT 0` and `External records … changed 0`. Any other value
      is a bug: stop and report the lines. `CHANGED` rows list the largest cuts
      first. For each one, check that "after starts at" names the requester's
      leg into the queue and "before started at" names someone else's leg.
      Spot-check one against the raw legs on that `Call_Legs_*` tab.
    - **To make it stick**, Manual Export the dates you want corrected. Only
      dates still inside the ~14-day window can be re-imported. Stored rows
      keep the old value until then.
    - **After a re-import**, run that date again. "Neon has" should now read
      `(NEW)` on every CHANGED row. `(old)` means the re-import did not reach
      Neon (check the date's `:Inbound` Pipeline Health row); `neither` is worth
      reporting.
    - Customers are never named in the log: an external party prints as
      `(external party)` / `(external number)`. Times are PST, as `call_start`
      stores them. Pinned by `tests/unit/inbound-calls.test.js` (WS-1).
    - **FIRST RUN, 2026-10-14 (all dates: the 9 surviving `Call_Legs_*` tabs,
      2026-09-30..2026-10-12): CLEAN, nothing to re-import.** 1,516 internal
      records, UNCHANGED 1,516 / CHANGED 0 / SUSPECT 0; 9,110 external records,
      0 changed. On every one the requester's queue leg was also the earliest
      leg (to the second), so every stored internal wait in the window is
      already right and no Manual Export is needed. The shape WS-1 fixes (a
      colleague's leg starting earlier under the same id) was last seen in
      the 2026-08-21 sample; new imports apply the rule automatically. Re-run
      only if an internal call's wait looks wrong.

76. **Brief-threshold probe (UX-2, 2026-10-13; dashboard).** The UX-2 ruling
    colours an Insights brief row only where a standard exists. Three rows
    have none yet -- share of answered, queue wait, and the 12-month answer
    rate -- and the owner asked to see what NORMAL looks like before picking
    one. `probeBriefThresholds()` (Diagnostics.gs) is that check: editor-run,
    admin-gated, READ-ONLY. Window: `BRIEF_PROBE_FROM` / `_TO` (ISO), else the
    12 whole months ending last month; the params are never cleared. DQE rows
    come through the DAL (Neon when `DQE_READ_SOURCE=neon`, else the sheet;
    `QUEUE_SPLIT_SCOPE=dept` is honoured), queue rows through `readQcdGrid_`.
    It logs three tables (the return value carries the same data as JSON):
    - **1. Share of answered**, per dept, the MEDIAN month: qualifying agents
      (5+ days worked, 5+ rung; managers in `getTeamAvgExcludes_` left out,
      INV-26; months with fewer than 5 such agents skipped), the equal share,
      the share's standard deviation in points, the widest gap, and the
      per-day-worked view (answered per day the agent took calls) as a
      coefficient of variation, with how many agents sit beyond 1 and 2
      standard deviations and the most extreme agent-month. Read the per-day
      columns, not the raw share: raw share punishes part-timers and leave.
    - **2. Queue wait**, per mapped queue ("Total Calls" rows, INV-50): calls,
      median calls/day, volume-weighted avg answer and its ratio to the
      company average, longest wait, how often a month runs 1.25x / 1.5x its
      OWN prior-3-month median, and how jumpy its daily avg answer is. Then
      three Spearman rank correlations of volume against those -- the
      evidence for whether a company-wide comparison penalises small or big
      queues (|r| under ~0.3 = little relationship).
    - **3. Monthly answer rate**, per dept (every roster agent, the active
      `ANSWER_RATE_FORMULA`): the monthly series, the change vs the month
      before and vs the average of the 3 before, how often each reaches
      2 / 3 / 5 points, the dept's amber band for scale, and pooled p50 / p90
      / p95 across depts -- where a colour scale could saturate.
    Nothing it prints changes a number anywhere; bring the log back and the
    thresholds are picked from it. Pinned by
    `tests/unit/brief-thresholds-probe.test.js`.
    - **FIRST RUN, 2026-10-13 (12 months to 2026-09-30, sheet source, queue
      split on).** The thresholds it led to are recorded in docs/next-steps.md
      "UX-2 RULED": share of answered stays uncoloured; queue wait is amber at
      1.5x its own prior-3-month median (5+ calls a day); the trend is amber at
      8 and red at 12 points below the prior-3-month average. Re-run it before
      changing any of them, or if a brief row colours far more or less often
      than expected.

77. **The alert MANAGER LAYER (Step 5a, 2026-10-16; dashboard).** A
    department's manager may make their own low-answer-rate alert STRICTER
    (a higher threshold) than the admin's -- never looser; window length,
    schedule and recipients stay admin-only. It is BUILT BUT OFF:
    - `NOTIFY_MANAGER_EDIT` -- the release switch, `true` = on. Flip it from
      the Notifications modal (Admin > Alerts > Manager layer); unset = off.
      While off: managers' Settings show no alert section, the server refuses
      their reads and saves, and stored values do NOT apply to any send --
      the run uses the admin's threshold alone.
    - `NOTIFY_MANAGER_RULES` -- the stored values (JSON, one entry per dept,
      written by `saveNotifyManagerRule`, never by hand). An admin can set a
      value from the modal to try the layer before releasing it.
    Once on, every daily run applies the stricter of the two values; the
    Alert Log's Threshold column holds the applied one and the Notes name a
    manager-set value. Raising your own threshold past a manager's simply
    wins. Turning the switch off again restores the admin-only behaviour at
    the next run (managers' values stay stored). Walk S63 before releasing.
    Since Step 5b the same layer carries the three COACHING gates
    (`coachRatioPct` higher, `coachBehindPts` lower, `coachMinMissed` lower --
    each flags more agents), clamped against the dept's admin gates (#48).
    Pinned by `tests/unit/notifications.test.js` and `drive-notify.js`.

78. **Alert REASONS (Step 5c, 2026-10-16; dashboard) -- admin trial.** Two
    more reasons the daily alert run checks per department, set in Admin >
    Alerts > "More alert reasons" (stored in `ALERT_REASON_RULES`, written
    only by `saveAlertReasonRule`):
    - **Agent below X% on each of the last N workdays** (N 2..20). Every one
      of those days must have answerable calls and sit below X; managers in
      the dept's team-average exclusions are left out. An individual's rate
      is bounded by how many rings they share, so pick X from History, not by
      feel -- a floor near 50% fires on almost everyone.
    - **Callers not called back within a business day**: the previous
      workday's callers who could not get through, with no dial from the
      department's own team (and no successful call in) by the end of the
      assessed day; fires at the configured caller count. Needs Neon (the
      6c-vetted callback data); unreachable or not-yet-loaded days log
      `skipped`, never a false miss.
    Both email the ADMINS ONLY while trialled. Rows land in the Alert Log
    with Triggered By `reason:<kind>:<runner>` and the statuses `sent` /
    `would-send` / `quiet` / `skipped` / `error`; the drift chip and History
    ignore them, and the Health outcome line counts them separately
    ("reasons: N checked, M fired"). Preview shows them. Clear a reason by
    saving its boxes blank. Pinned by `tests/unit/alert-reasons.test.js` and
    `drive-notify.js`; walk S65. **Since RUN-1 / RUN-2 / RUN-4 (2026-11-10):**
    the callbacks reason is judged against the calls actually loaded, so a
    caller who tried again on the assessed day is a MISS (it used to make the
    whole department read "cannot be judged yet", and that caller was then
    never counted); only per-call data not loaded through the assessed day
    leaves it unjudged, and the note says what is loaded. A reason that could
    not be checked (Neon unreachable, calls not loaded) leads the run's
    Health outcome `INCONCLUSIVE` with "N not checked". The daily trigger
    marks the date run and, while a reason rule exists, records an interim
    `INCONCLUSIVE ... the alert reasons had not finished` outcome BEFORE the
    reasons start: if you see that line on the Health page, the department
    alerts WERE sent and the run stopped inside the reasons -- do not re-send
    the alerts; check Neon. Pinned by `tests/unit/engine-runs.test.js`.
79. **Outbound call mix -- `probeOutboundCallMix` (2026-10-21; dashboard,
    editor-run, read-only).** Answers "are these agents' outbound calls
    really customers?" The capture already drops extension-to-extension
    dials (it keeps only calls to a 10+ digit number), so what can still
    inflate an agent's placed count is a dial to a COMPANY line, a call
    forwarded to a COLLEAGUE, the agent's leg of an INBOUND call split under
    its own root, a MISDIAL and a REDIAL. The tool sorts each call into the
    first of: company line (the number is one of the last 90 days' inbound
    dial-in numbers or a `DIAL_IN_LABELS` key, matched through the capture's
    own HMAC -- needs `HMAC_SECRET` on the dashboard, #18) / colleague (a
    roster name in the call's path) / inbound twin (an inbound call from the
    same number within 2 minutes) / misdial (unconnected, rang under 8 s) /
    redial (more than one attempt, or the same number again within 10
    minutes) / external. Set `OUTBOUND_MIX_AGENTS` to a comma list of exact
    roster names (unset = the window's top 10 diallers); the window is
    `OUTBOUND_PROBE_FROM` / `_TO` (default the 28 days to the latest data).
    Run it from the editor and read the log (the first live run, 2026-10-21,
    failed with "Invalid argument": a `?` inside a SQL regex literal, which
    Apps Script's JDBC counts as a parameter -- fixed; re-run after the
    dashboard push): one line per agent with the
    bucket counts, then up to 5 sample call ids per non-external bucket --
    paste one into the phone portal to see the number dialled, or use the
    agent panel's "↳ path" on that day. A high colleague / company-line
    share is internal traffic counted as outbound; a high misdial / redial
    share is real dialling that the placed count overstates. The tool
    writes nothing. Pinned by `tests/unit/outbound-call-mix.test.js`.
80. **Direct-call re-import sizing -- `diagnoseDirectCallCounting` (D0 / D2,
    2026-10-21; cdr-import, editor-run, read-only).** D2 changed what the
    Direct build counts: every roster extension (not just the first), one
    call per ROOT call (not one per leg), coworker dials logged Internal
    credited to the caller as internal outbound (only a dial to an
    extension -- DC-D2b), anonymous inbound rings
    kept, dials to an unrostered extension counted internal. It is NOT
    retroactive -- a date built before the cdr-import deploy keeps the old
    counts until it is re-imported -- so this tool tells you, for the day
    currently in `Raw Data`, how much a re-import of a pre-D2 date like it
    changes: `internalDial`, `secondExtIn` / `secondExtOut`, `anonymousIn`,
    `sameRootIn` / `sameRootOut` (extra legs now folded into one call),
    `unrosteredOut`, each with its share of the day's in-window events, the
    top agents and sample call ids to look up in Raw Data. It also logs
    what EVERY Internal leg from an agent reaches -- how many are dials to
    an extension (counted) and how many are not, then a roster agent / the
    caller's own extension / an unrostered extension / an outside number /
    blank or a name, the share that talked, and the top callees and
    contexts (numbers masked; an outside number's name is dropped).
    **History (DC-D2b):** the first D2 build counted EVERY Internal leg as a
    dial -- on 2026-10-20 3694 legs, 90% of the day's outbound, 92.5% of
    them `CallRecording` legs (1.1% talked). Since the DC-D2b cdr-import push
    only a dial to an extension counts (`dcIsInternalDial_`): 282 on
    2026-10-20, 7.4% of outbound. The CDR writes a call's `CallRecording`
    row under the SAME call id as the call it records, so the breakdown
    tallies one row per LEG (call id + callee + context); the build was
    never affected (events are keyed per call). **Repair the
    dates built between the D2 deploy (2026-10-21) and that push:** their
    OB-internal counts are inflated ~10x. For the date in `Raw Data`, run
    `runDirectCallBuild()` (it deletes and rewrites that date's Direct rows,
    sheet + Neon -- "that date" is the day MOST Raw Data rows are on, RB-2, so
    a carry-over leg from the day before no longer picks the day); for any
    other, Manual Export it (#56). Pipeline Health's
    `directBuild` rows name the dates built. Run the tool after an import on
    three or four days. **Then decide the re-import of older dates:** shares
    under ~1% are not worth one; otherwise re-import the dates the Direct
    Calls report is read over (CDR Tools -> Manual Export per date, #56 --
    the Direct block rebuilds the date's `Direct Call History` rows and its
    Neon mirror). Until then a window spanning the deploy date mixes the two
    rule sets, and its vs-prior chips compare them. Writes nothing. Pinned
    by `tests/unit/direct-call-metrics.test.js` (the D2 and D0 blocks).

81. **Exception days -- the `Exception Days` sheet (owner 2026-10-22).** A
    day whose call data is REAL but unfair to judge by -- the 09/21/26 8x8
    outage is the case that asked for it. **Add one from Admin ▾ → Holidays
    & exception days** (date, a reason every report shows, All departments or a pick);
    re-run `setup()` once after the deploy so the sheet exists (it is also
    created on the first save). What it does: every windowed figure leaves the
    day out -- COUNTS as well as rates and averages, so a screen's numbers
    still add up -- on My Department (its Missed Calls section included),
    Insights, the Individual Report, the agent app, the Overview tiles + trend, digests
    and the all-department queue report; each says so in a note ("1 exception
    day left out (Mon Sep 21: 8x8 outage) — N calls not counted"). The day bars draw it
    striped and gray at its real height, off the scale and the target line;
    the Overview trend bridges its lines across it under a hatched band.
    Comparison windows and per-workday averages treat an ALL-department day
    like a holiday; daily alerts log it `skipped` ("Exception day ... -- not
    assessed"); alert reasons and coaching do not count it as a workday. A
    ONE-department day leaves that department's figures and its OWN queues
    (`getDeptQcdQueues_`) only; the company line keeps it. Since PE-5 (owner
    ruling 2026-11-25) it is also a non-working day for THAT department's
    comparison windows and workday counts (the E5 chips, IR's previous period,
    Insights' prior and length flag, the queue MTD per-workday figures), so a
    department's comparison holds the same number of days its figures count.
    **An admin can
    compare:** the note's "Include them" switch re-asks the same report with
    the day counted (admins only -- a manager's request is ignored
    server-side, and View-as hides it). **Timing:** a save busts the list's
    cache, and the list's hash is part of `reportFreshnessTag_`, so every
    report re-keys at once (others' open tabs pick it up on their next
    load). Removing a day puts it back the same way. **Phase 2 (EXC-2,
    2026-11-06):** the per-call report TOTALS leave it out too -- the Inbound
    and Direct Calls reports (current + prior window, each with the note; a
    Direct company view drops a one-department day from that department's
    card only), the Overview tiles' outbound and direct lines, My Department's
    outbound table and Team Direct Calls card -- and an exception day is not a
    Direct "missing workday". Caller Lookup, the call path drill and Agent Day
    (with its strip) list what HAPPENED, so they keep every call and mark the
    day ("Exception day (reason) -- left out of report figures"). **Phase 3
    (EXC-3, 2026-11-12):** the callback figures leave it out too -- Callbacks
    by department on the Overview, the callback summary on My Department /
    Insights, the direct-line callbacks and repeat unreturned callers, and
    their drill lists. The rule is the Inbound report's: a department view
    drops its own days and the all-department ones, the company view only
    all-department days (so a one-department day stays in the company callback
    table -- that department's row there then differs from its own view). A
    caller counts by the day they FIRST hung up: a caller who hung up on an
    exception day is left out even if they tried again later, and a callback
    PLACED on an exception day still counts for the caller it answers. The
    abandon heatmap and its cell lists leave the day out (one clicked day
    still lists every call on it), as does the Inbound report's insurer daily
    drill; and the five report emails (My Department, Inbound, Insights,
    Outbound, an agent's Individual Report) carry the note in their own text.
    The callback, direct-line and Overview sections say which days THEIR
    figures leave out ("... These callback figures exclude it."); the heatmap
    and the insurer drill follow the admin "Include them" switch, and since
    FO-261-9 (2026-12-01) so do the outbound report, its callback /
    direct-line sections and drills, and the department-day abandons drill
    -- everywhere EXCEPT on the Overview, which has no switch. Since FO-261-13
    (2026-12-03) the all-department queue report follows it too: its page
    note names every day left out of the window (a one-department day "...
    — Sales only"), that department's section heading carries an "N exception
    day(s)" mark, a day only the month-to-date / prior-month band reaches is
    named under the band, and the CSV and print carry the note. The report
    emails never include them (an email has no admin view to compare; the
    subscriber queue email shares the report's cache helper, which never
    reads the switch). Cached reports re-key on deploy (`inbound:v19`,
    `inboundHeatmap:v5`, `outboundReport:v12`, `outboundDirect:v6`). **Still
    not covered:** the callbacks alert reason's own miss list (#78 -- it
    already skips the day as a workday), the Outbound report's
    activity table, team-tools' reads of the workbook (#68 -- it would read the
    `Exception Days` tab with the same rules), and anomaly-suggested days. A failed sheet read serves the last-good copy in
    `EXCEPTION_DAYS_SHEET_COPY` (engine state, never set by hand). Pinned by
    `tests/unit/exception-days.test.js`; cross-file-pins fails a DQE reader
    that applies the queue split without the exception step. **The engines
    (EXD-1..5, 2026-11-10):** when the previous business day is an
    ALL-department exception day the Daily Call Queue Report is not sent and
    the poll records `EXCEPTION-DAY <iso>` once (a normal outcome on the
    Health page; the sent-marker is not claimed, so removing the day sends
    the report on the next poll); a preview or manual send of that day says
    why. A digest whose whole window was left out says "Exception day left
    out" with the reason, not the roster / queue-mapping note. The alert
    rule's History shows the day as `exception day` and leaves it out of
    both counts. The "Include them" switch did NOT work before EXD-2 (it
    resolved no user and stayed off for everyone); it does now, and each
    save / remove audit row names the admin. Pinned by
    `tests/unit/exception-days-engines.test.js`; phase 3 by
    `tests/unit/exception-days-rest.test.js` and `heatmap-fallback.test.js`.

82. **Transfer hand-overs counted as outbound -- the OBX-1 rule and
    `diagnoseOutboundTransfers` (cdr-import, owner 2026-10-23 / 26).** 8x8
    writes a warm transfer as a NEW call: the employee holding the customer
    dials a queue or a colleague, talks to them, merges and drops off, and the
    customer reappears in that new call as an `Outgoing` leg from the receiving
    rep. That call has no `Incoming` leg, so the outbound capture used to count
    it as the rep dialing out (agent panel Outbound tab, Agent Day, Caller
    Lookup, Callbacks, every outbound count on `outbound_calls`; the Direct
    Calls report was never affected -- its build drops queue calls). **Since
    OBX-1 the capture leaves out any call another call names in its Transfer To
    Call ID column (col P)** -- `Parent Call ID` only joins a call's own queue
    legs, and a queue leg naming its own call is ignored. An outbound call an
    agent handed to a colleague keeps the ORIGINAL agent's call; only the
    continuation goes. First measurement (9 days to 2026-10-22): 1,491 of
    36,391 captured outbound calls (4.1%), 99.7% of them also the customer's
    number live on the source call. **Not retroactive:** dates still in
    `Call_Legs_*` (~14 days) rebuild with `backfillOutboundCalls(from, to,
    true)`; older stored dates keep their continuations. The import log says
    how many it left out ("left out N transfer continuation(s)").
    **`diagnoseOutboundTransfers()` / `diagnoseOutboundTransfersAllDates()`**
    (read-only; call ids and agent names only, never a number) reports per
    date and in total what the rule removes (inbound vs outbound chain, by
    agent) and sorts every call whose number was live on another call WITHOUT
    a transfer link -- still counted -- by shape: **untracked hand-over** (an
    Internal consult leg between this agent and an employee on the other call:
    a merge 8x8 did not record as a transfer), **redial** (the same agent's
    earlier call to the number had just ended -- a dropped call re-dialled;
    the owner's first samples), **duplicate dial** (the same agent's other
    outbound call to the number still live: one dial, two call ids), **crossing
    call** (the customer calling IN as the agent dials out), **colleague on
    the same number** (OBX-2: a DIFFERENT employee's outbound call to the
    number still live -- two departments calling the same insurer or
    facility, one on hold), **other**, with the gap after the other call and
    sample ids for each, and how many of each went to an INSURER's line (a
    hash join to Neon `insurance_numbers`; the first log line says "insurer
    flag: OFF -- <why>" when `HMAC_SECRET` or Neon is missing). **Settled
    (owner, 2026-10-26, OBX-2): the number-live-only calls are GENUINE calls
    and stay counted** -- second run, 9 days: 797 (2.2%) = 519 redials, 203
    "other" (the owner's samples: two departments calling the same insurer /
    facility), 38 crossing calls, 36 duplicate dials, 1 untracked hand-over.
    **Never turn the number-live test into a capture rule:** a shared business
    line overlaps with itself by chance, and only the Transfer To link marks a
    call 8x8 created for the rep. Pinned by
    `tests/unit/outbound-transfers.test.js`.
83. **Direct calls credited by extension AND name -- DCA-1 and
    `diagnoseDirectCallAttribution` (cdr-import, owner 2026-10-27).** Former
    employees stay on `DO NOT EDIT!` with their old extension (owner: long-term
    data), and 8x8 gives the extension to someone else, so the Direct Call
    Report used to credit the new person's direct calls to the one who left
    (the build looked up the extension only). **Since DCA-1 the build credits a
    leg only when the name 8x8 put on that side of it** (CALLEE_NAME when the
    agent is called, CALLER_NAME when they call) **is the roster name on that
    extension** -- through the DQE canonicalizer, so a nickname variant or an
    Outlier Fix alias still matches -- or another roster cell listing the same
    extension; a leg naming **somebody else is credited to no one** (logged by
    the build: "credited to NO ONE"). **A blank or non-person name** (N/A, a
    queue, voicemail, a number) **kept the extension-only rule at first** --
    superseded by DCA-2 and DCA-3 below. **Not
    retroactive:** rebuild the dates still in `Call_Legs_*` (~14 days) with a
    re-import or `runDirectCallBuild`, and older dates by re-importing their
    source (#56). **`diagnoseDirectCallAttribution(date)` /
    `diagnoseDirectCallAttribution('all')`** (read-only, held `Call_Legs_*`
    tabs; employee names and call ids only, never a number) logs per date and
    in total how many agent-side legs' names match / are blank / are another
    roster cell / are somebody else; each "somebody else" with its extension,
    the roster name it used to go to, the 8x8 name, a count and sample call
    ids; every extension listed in more than one roster cell; the blank-name
    legs on extensions that also showed somebody else (**the case to decide**);
    and the Direct report rows that change, before -> since DCA-1. A "somebody
    else" line naming a CURRENT employee under a spelling the canonicalizer
    does not join is a missing alias: add it in Outlier Fix, then rebuild.
    Pinned by `tests/unit/direct-call-metrics.test.js`.
    **DCA-2 (owner 2026-11-04, "should match with name also"; from a Direct
    view showing three former employees with calls):** a blank or non-person
    name is now credited by extension ONLY when that extension showed its
    roster person's OWN name on another leg the same day; otherwise it is
    credited to no one. So a former employee's reassigned extension lends
    them nothing even when 8x8 leaves the name blank. Still not retroactive.
    **`diagnoseDirectCallAttributionAllDates()`** is the Run-picker entry for
    `'all'`; its log adds "no name and unconfirmed that day" (with extension,
    roster name and sample call ids). **`rebuildDirectCallHeldDates(fromIso)`**
    (#90) rebuilds every held date with today's rules; dates older than the
    held `Call_Legs_*` tabs keep the old credit until their source is
    re-imported (#56).
    **DCA-3 / DCA-4 / DCA-5 (owner 2026-11-05, from the first all-dates run:
    3,067 legs on reassigned extensions credited to no one, a current
    employee's calls lost, Spanish agents on the Spanish row).** **DCA-3:** a
    leg naming a roster person whose cell does not list that extension is now
    credited to THAT person (a reassigned extension, kind `named`; an
    extension no cell lists, `namedUnlisted` -- extension-length numbers
    only, never an outside caller's caller-ID name or a queue), and a
    blank-name leg on an extension that named exactly ONE roster person that
    day follows them (`blankNamed`); a name nobody on the roster has is still
    credited to no one. No roster edit is needed for a reassigned extension;
    a SPELLING variant of a current employee still needs an Outlier Fix
    alias. **DCA-4:** the non-person filter matched "Parker" as call park, so
    Parker (Picasso) Roychowdhury's legs all read blank and DCA-2 dropped
    them; its words now match whole, and a name the roster knows is a person
    whatever it contains. **DCA-5:** a person on the Spanish AND CSR rosters
    is credited to their CSR row (`DC_DEPT_PREFER_`; add a pair there for
    another such rule). The diagnostic gains a REASSIGNED section (extension,
    the cell it is listed under, 8x8's name, who it went to). Not
    retroactive: **run `rebuildDirectCallHeldDates()` again after the push**,
    then `diagnoseDirectCallAttributionAllDates()` to see the new split.

    **A new hire on a former employee's extension is on the orphan list
    (DCA-6, owner 2026-11-11).** When 8x8 names someone on a roster extension
    who is on NO roster, their direct calls are credited to no one (DCA-1
    above) -- and the orphan check only read DQE Historical Data, which holds
    queue calls, so a new hire who takes no queue calls was never listed and
    nobody was told. Each Direct build now names them at the end of its
    Pipeline Health note (`| unrostered=[[name, ext, roster name on that ext,
    calls], ...]`, up to 20, busiest first), and the dashboard folds them
    into the orphan list: **Admin ▾ → Outlier Fix** shows the person with
    "Direct line 1234 — the roster lists it for <former employee>", and the
    Overview's orphan banner counts them. **To clear one:** New Assignment…
    → pick the department (their own extension is pre-filled) → Add to
    roster. The former employee keeps the extension in their cell; calls go
    to whichever of the two 8x8 names. If the name is a misspelling of
    someone already on a roster, map it to that name instead. They drop off
    the list at once; their direct calls are credited from the next import,
    and for the held days after `rebuildDirectCallHeldDates()` (#90). Days
    imported before the push are not covered: the note is written by each
    day's import (the held-days rebuild does not write it), so a person
    appears from the first import after the push on which they take a direct
    call. Needs the cdr-import push AND the dashboard deploy.

    **A person on an extension NO roster lists is listed too -- and "Not an
    agent" dismisses the ones who are not agents (DCA-7, owner 2026-11-11).**
    A new hire given a NEW extension is on no roster cell at all, so DCA-6
    could not see them. The same note now also carries every person 8x8 names
    on an extension-length number that no roster cell lists (third element
    empty; up to 100, busiest first, after the up-to-20 roster-extension
    names -- and when it leaves some off it ends with `["+","","",<count>]`,
    which the modal states; the Alerts modal's Pipeline Health panel shows
    the list as a count). Nothing about credit changes. **The catch: that
    set is every colleague the roster does not track**, not only new hires,
    and the import cannot tell them apart -- so expect a long list after the
    first import. Work it once, in **Admin ▾ → Outlier Fix**: these people
    sit at the END of the list, noted "no roster lists this extension". (1)
    Add each call-taking agent with New Assignment… (their extension is
    pre-filled). (2) Click **Not an agent** on the others, or **Mark all as
    not agents** once only non-agents remain. Marked names leave the list
    and the Overview banner, and are kept under "Not an agent (N)" with a
    Restore link. After that, a new name is a real signal. The list is the
    `ORPHAN_IGNORE_NAMES` Script Property (a JSON array, ~8.5 KB -- a few
    hundred names; each change is an `ignore` / `unignore` row in the Orphan
    Fix Log). **It hides only this kind of entry:** a marked name that shows
    up in DQE Historical Data, or on an extension the roster lists for
    someone else, is listed again. The Overview banner counts unmarked
    people and says how many are of this kind. A shared phone that shows a
    label such as a room name is listed like a person -- mark it Not an
    agent. Needs the cdr-import push AND the dashboard
    deploy. Pinned by `tests/unit/orphan-direct-line.test.js`.

84. **Transfers and consults to a person on the caller's journey -- IXT-1 and
    `diagnosePersonTransfers` (cdr-import, owner 2026-10-27).** Caller Lookup
    (and every journey drill) used to stop at the agent who answered when that
    agent transferred or consulted a COLLEAGUE: 8x8 logs each attempt as a
    separate internal call, which the inbound capture dropped (R11-N covers a
    transfer into a QUEUE only). **Since IXT-1 the capture appends, journey
    only:** the call named in Transfer To Call ID -- the consult as its own
    event and the colleague taking the caller (the call now "ends" when they
    hang up) -- and, **keyed on the answering agent's extension**, every other
    internal dial they placed while live on the call, whoever it rang, each
    its own event (no answer / voicemail, or an answered consult), only when
    they were on exactly one captured call then. The call's disposition,
    department, wait and every count are unchanged (the added events are
    `transfer:true`, which every metric reader skips). Recording legs no
    longer show as "(unknown)" rows. **Not retroactive:** rebuild the held
    dates with `backfillInboundCallsForce()` (a bare `backfillInboundCalls()`
    skips every date already mirrored), then re-run the Inbound
    Calls tab export (#49). **`diagnosePersonTransfers(date)` /
    `diagnosePersonTransfersAllDates()`** (read-only, the held `Call_Legs_*` tabs;
    run bare from the Run picker it reads the LATEST date only;
    call ids only) logs per date how many captured calls gain an event:
    linked transfers, timing-only attempts with the calls getting 1 / 2 / 3+
    of them, ambiguous skips (the agent on two captured calls at once), and
    internal dials left out because the same internal call also reached an
    outside number. Pinned by `tests/unit/inbound-calls.test.js`,
    `agent-home.test.js` and `client-correctness.test.js`.

    **OXT-1 (owner 2026-10-27) -- the OUTBOUND twin.** The same pass now runs
    on captured outbound calls: the call named in Transfer To Call ID (the
    continuation OBX-1 drops, #82) adds the consult and the colleague taking
    over the call; internal dials from the dialling agent's extension while
    CONNECTED to the outside party add attempts / consults. Connected, talk,
    ring and attempts never move. **Both directions now check across each
    other:** an agent live on an inbound AND an outbound call at once gets an
    internal dial attached to NEITHER, and a transfer target named by one call
    of each is claimed by neither. **Not retroactive:**
    `backfillOutboundCallsForce()`, then the Outbound Calls tab export
    (#50). `diagnosePersonTransfers` now logs BOTH directions per date, plus
    "agent on an inbound AND an outbound call at once" and **how long the call
    had been connected when each timing-only attempt came** (<2m / 2-10m /
    10-30m / 30m+). Read that last line before trusting outbound timing
    attempts: outbound calls to insurers often sit on long holds, and an
    attempt 30 minutes in is likelier to be about something else. If the
    30m+ share is large and the samples show unrelated calls, say so -- the
    timing half can be limited without touching the linked half. Pinned by
    `outbound-calls.test.js`, `outbound-call-mix.test.js`,
    `outbound-report.test.js`.

85. **Is "hung up on hold" really a hang-up? -- `diagnoseHoldHangups`
    (HOH-0, cdr-import, read-only, owner 2026-10-28).** A captured call is
    flagged "hung up on hold" (Caller Lookup's chip, the Inbound report's
    on-hold figures and the transfer-abandon counts) when ANY of the caller's
    legs carries 8x8's Caller Disconnect On Hold. The owner's 10/19 call was
    flagged although the caller then talked to CSR for 4:26 -- the flag and the
    only hold sat on the TRANSFERRING agent's leg. Run
    **`diagnoseHoldHangupsAllDates()`** (or `diagnoseHoldHangups('YYYY-MM-DD')`;
    bare = the latest held date) and read the TOTAL line: every flagged outside
    call is sorted by where its last flagged leg sits -- the call's LAST leg (a
    real hang-up on hold), someone ANSWERED after it (the transfer side
    effect), or the call went on unanswered (the caller hung up in the next
    step) -- with the dispositions and call-id samples for Caller Lookup.
    Writes nothing; call ids only. Its result decides HOH-1 (count only a
    final-leg hang-up, and mark it on that leg's row), which moves reported
    figures and so waits on the owner. Pinned by `inbound-calls.test.js`.
    **HOH-0b (2026-10-29): the first run is VOID** -- it read 135 of 135
    flags as `final`, the owner's own 10/19 counter-example included, because
    a WARM transfer carries on under the call the transferring leg names in
    Transfer To Call ID (col P), which a Parent-Call-ID group cannot see. The
    pass now follows col P (chained, 3 hops) and counts the colleague's
    hand-over leg to the caller's number there; a colleague-to-colleague
    consult leg never counts. The line also gives, per flag, whether the
    flagged leg itself named a Transfer To call and ended with Cause =
    Transfer, and how many classes were decided through the link. Re-run it
    after the cdr-import push before reading anything into the split.

86. **Transfers that came back -- `diagnoseTransferBounces` (XB-0, cdr-import,
    read-only, owner 2026-10-28).** A caller answered in one department, moved
    to another, then returned to the first (the owner's 10/22 call: Sales ->
    CSR -> Sales). Run **`diagnoseTransferBouncesAllDates()`** (or
    `diagnoseTransferBounces('YYYY-MM-DD')`; bare = the latest held date) over
    the held `Call_Legs_*` tabs. Per date and in TOTAL: calls moved to another
    department after being answered, how many CAME BACK (sent back by the
    other department / came back before anyone there answered), the top
    department trios and the agents who sent the caller out first, call-id
    samples, and the steps it could not place. A queue counts only through its
    Dept Config row (QCD Queues + Inbound queue aliases), so a queue listed
    under "queues not placed" needs a row there to be counted; an agent on two
    rosters and a consult that ended with the first agent are deliberately
    skipped (owner proposal, to confirm). Writes nothing; employee / queue
    names and call ids only. Its result shapes XB-1 (a stored record + a
    report). Pinned by `transfer-filter.test.js`.
    **XB-0b (2026-10-29): the first run found 3 bounces in 338 moves, but
    skipped 676 two-roster answerer steps, 495 unknown answerers and 212
    unmapped-queue steps, so 3 was a floor.** An agent on two rosters is now
    placed by the queue that just rang them when it is one of theirs, else
    kept in the department the call is already in (which can never make a
    move), else skipped; the line adds both placements and the number of
    CALLS with any step still skipped, and the log lists the answerers on no
    roster by name (a 7+-digit one as "(a number)"). Still owner-side: a Dept
    Config row (or an owner call) for each "queue not placed" -- the
    sub-queues A_Q_PAP / A_Q_Spanish / A_Q_PAK ride only the dashboard's seed
    constants, which cdr-import cannot read -- then re-run.
    **XB-0c (2026-10-29, owner: "PAP is a part of Sales"; "MWC is Sales"):**
    a sub-queue folds into the department its Dept Config row names as
    Overview Parent (one level, as INV-38 nests it), so Sales <-> PAP is no
    move and a Sales + PAP agent is one department -- which needs ACTIVE Dept
    Config rows for PAP (Overview Parent Sales), Spanish (CSR) and PAK
    (Power) with their queue, matching the seeds so no dashboard figure moves;
    A_Q_Sales_MWC goes in Sales' "Inbound queue aliases". The sister-brand
    main lines (UDC_A_Q_Main, UUC_A_Q_Main) and A_Q_AfterHours are entry
    queues, ignored and counted (`TF_BOUNCE_ENTRY_QUEUES_`). The log's first
    lines say which sub-queues were folded. **CLN-5 (2026-11-09):** an answer
    by "(external number)", "(caller)" or a bare number is an outside party,
    ignored and counted on its own ("answered by an outside party"), never an
    "answerer not on the roster". **Seeing the rows:** in Admin ▾ → Dept
    Config a row whose Source reads "default" is the dashboard's built-in
    setting and NOT a sheet row -- cdr-import cannot read it. **Save all
    defaults as sheet rows** (DCD-1, the bar under the table) writes every
    such row at once with the values already in force, through the single
    Save's validation; a row you deactivated on purpose is left alone.

87. **Is the "N." step a real leg? -- `diagnoseOutsideNumberLegs` (NX-0,
    cdr-import, read-only, owner 2026-10-29).** The path's "N." bubble was a
    leg to an OUTSIDE number whose name cell was N/A (the initials mask made
    "N/A" an initial; NX-1 now labels it "(caller)" when the number is the
    caller's own, else "(external number)" -- for newly captured / re-imported
    dates). The owner suspects an 8x8 artifact. Run
    **`diagnoseOutsideNumberLegsAllDates()`** (or one date) and read the TOTAL
    line: every leg to an outside number on a captured outside call, sorted
    into a second record of the agent's own answer (it overlaps their
    Incoming answer leg: an artifact), a leg spanning a warm transfer to the
    call's end while the next agent talks inside it (an artifact -- its talk
    counts the next agent's too, the owner's 10/22 call 1783985355961), the
    only record of that talk, or a different outside number (a real forward).
    The line also says how many sit on a transfer-target call, share a SIP id
    with another leg, and -- what matters for any figure -- how many calls
    count as answered ONLY through such a leg and how many take their final
    department from it. Writes nothing; call ids only. Its result decides
    whether the capture should drop the artifact legs from the path (and from
    the answered / department tests), which moves figures and waits on the
    owner. Pinned by `inbound-calls.test.js`.
    **First run (2026-10-30, 8 dates): 284 legs, all Outgoing -- 12
    duplicates, 16 carriers, 42 other numbers, and 214 the ONLY record of talk
    with the caller (189 calls count as answered only through one).** The
    owner's sample of that last group (1783985223405) read as CLICK-TO-DIAL:
    no wait, a 1-second leg, then the same agent's 1:55 outbound call to the
    number 5 s later -- 8x8 rings the agent's phone with the customer's number
    as caller id before dialling out. **NX-0b** (same run, a second line per
    date + `NX-0b TOTAL`) tests every such leg: click-to-dial (no menu or
    queue, then that agent's outbound call to the number within 2 minutes),
    no menu or queue and no outbound call after, or after a real inbound call;
    plus the gap and the leg's own talk. Re-run
    `diagnoseOutsideNumberLegsAllDates` after the cdr-import push.
    **NX-2 (2026-10-30, the ROOT CAUSE, owner's raw legs for 1783985220389):
    an ordinary OUTBOUND call -- Alan's 1-second Outgoing leg to the customer --
    whose 8x8 CallRecording leg is marked Incoming "from" the customer's
    number.** NX-0b's "no outbound call after" group (157) is that, and its
    click-to-dial group was a short attempt and a redial. Both captures now
    test direction with `icIsCallerIncoming_` (Incoming AND not a recording
    leg): the inbound capture stops filing these calls (~26 a day, ~2% of
    inbound, nearly all "answered" in 1-5 s) and the outbound capture's Gate 1
    stops dropping them. **Not retroactive: after the cdr-import push, re-run
    `backfillInboundCalls(from, to, true)` and `backfillOutboundCalls(from, to,
    true)` over the held dates** (the IXT-1 / OBX-1 step, #84 / #82), then
    the export triggers (#49 / #50) refresh the sheet copies.

88. **Escalation comments missing from their thread -- `previewEscalationCommentGaps`
    then `backfillEscalationCommentGaps` (ESC-C2, dashboard, editor-run,
    admin-only, owner 2026-11-02).** Until ESC-C1, a comment given when
    RESOLVING was saved only on the escalation row, never in its Activity
    thread -- a pending card shows only the thread, so after a reopen the
    resolver's comment was hidden, and the next resolve's comment overwrote it
    (those overwritten ones are gone for good). **Once, after the dashboard
    deploy:** run `previewEscalationCommentGaps()` (read-only; logs each
    escalation's id, department, status, resolver and the comment's LENGTH --
    never its text) and, after reviewing it, `backfillEscalationCommentGaps()`:
    it adds each saved comment to its thread as a Comment by the resolver
    (the creator when it was never resolved), timed just before the resolve.
    Idempotent -- a re-run adds nothing, and the preview then reads 0. Also
    since ESC-C3 each card shows its latest three comments, and since ESC-C4
    deleting ONE linked copy keeps that copy's comments in the shared thread
    (tagged with its department). Pinned by `escalations-hardening.test.js`.

89. **Transfers RETRIED inside one department -- `diagnoseTransferRetries`
    (TR-0, cdr-import, read-only, owner 2026-11-02).** The check for incorrect
    transfer rejections: an agent on a call tries a person in ANOTHER
    department, gets no answer, then tries someone else in that same
    department on the same call (CSR -> Power rep #1 declines -> Power rep #2).
    Run **`diagnoseTransferRetriesAllDates()`** (or one date) after the
    cdr-import push and read the TOTAL line, then: how the first attempt ended
    (quick decline = rang 8 s or less, rang out, voicemail), the ring-time
    buckets, how the retry went and how soon, sender -> tried department
    pairs, who did not answer first, the 8x8 Cause / Last Leg Disposition
    census of those first attempts, and call-id samples for Caller Lookup.
    It reads the same person-transfer events the capture stores (IXT-1 /
    OXT-1, #84), so it sees only what those see; sub-queues fold into their
    parent (#86). Employee names and call ids only; writes nothing. Its
    numbers decide whether an admin list of these calls (TR-1) is built.
    Pinned by `transfer-filter.test.js`.
    **TR-1 (built 2026-11-02, owner: "build now"):** the same reading is on the
    dashboard as **Admin ▾ → Transfer retries** (`TransferRetries.gs`,
    admin-only, read-only, Neon-only -- an unreachable Neon reads "unavailable"):
    dates (Last 7 / 30 days, up to 92 days), a department-tried filter, the
    summary, the people most often not answering first, and each call with its
    path chip. The rule is MIRRORED from cdr-import and pinned by
    `transfer-retries.test.js`'s parity test -- **retune the 8-second decline
    line in BOTH `TF_RETRY_QUICK_SECS_` (transferFilter.js) and `TR_QUICK_SECS_`
    (TransferRetries.gs)** once the TR-0 census says where it belongs. It reads
    only what the capture stored: calls before IXT-1 / OXT-1, or not re-imported
    since, show no retries. No property, trigger or migration.
    **TR-2 (2026-11-04, from the first all-dates census -- 61 retries over 10
    days, 49 of them CSR -> Power):** the 8 s line stays, but ring time now
    decides BEFORE voicemail. 20 first attempts rang 8 s or less and were all
    labelled voicemail, because a person who declines often sends the call
    straight there; "voicemail" now means a ring that ran out to it (~12-17 s
    here). 8x8's Cause ("Redirected" on both 3 s and 15 s voicemails) cannot
    tell them apart. Both copies changed together; after the cdr-import push a
    re-run should read about 20 quick declines and 37 voicemails where the
    first run read 1 and 56.
    **P3 (2026-11-13, owner: "the most important case"): ANSWERED, THEN
    REDIRECTED.** A second list, the modal's default view: the first person
    tried in another department ANSWERED and talked, and the sender then went
    to a colleague of theirs on the same call ("a CSR calls Power, agent X
    answers and they discuss, then the CSR has to call agent Y, and Y takes
    the transfer"). Each row shows who answered the caller, when and on which
    queue, how long they had been on the call first, how long X talked, how
    the try to Y went, and who in that department took the caller (a
    hand-over) -- "No one in <dept>" when nobody did. The summary ranks who is
    most often the X, with their average talk and how often a colleague then
    took the call. It is kept apart from the retry list (`redirects` beside
    `cases`), so no retry figure moved; the retry rows gained the same
    sender detail. Before P3 these calls were not listed at all: the rule
    needed an UNANSWERED first attempt, and the SQL prefilter read only
    journeys holding a missed ring. The read is wider now (a transfer event
    AND a missed ring OR an answered consult), so expect a larger
    `transfer-retries` line in the Neon read-volume ranking (#47). Both copies
    changed together (parity-pinned); `diagnoseTransferRetries` logs the
    redirect count on its TOTAL line plus who answered first and who took the
    call. Same limits as TR-1: only what IXT-1 / OXT-1 stored, about 90 days
    of journeys, and a hand-over is only seen when 8x8 linked the transfer
    (#84) -- an unlinked one reads "No one". **After the dashboard deploy,
    push cdr-import too** (the diagnostic is the editor-run twin). The modal
    prints every time in Central (`trWhen_` -> `clCstTime_`, the journey
    drill's shift); the stored values and the editor-run diagnostic's log
    stay Pacific.
    **P10 (2026-11-16, owner plan 2026-11-13): WAS THE PERSON FREE?** "Not
    answered first" gains a **Free or on a call** column for the first
    attempt, and the ranking counts "While free" and "While on a call" apart.
    A person-transfer attempt is its own internal call, so the per-call direct
    list (`direct_calls`, #90) already holds it as an inbound internal direct
    call to the person tried, with `missed_free` / `missed_busy` and who the
    blocking call was with (`busy_with`). The journey event carries NO call id
    for it, so the two are matched on **date + person + time** (the attempt's
    time inside the record's ring, give or take `TR_AVAIL_SLACK_SECS_` = 3 s),
    and never against a record that names a different caller than the sender
    (`trAvailMatch_`). A row shows Free / On a call ONLY on a confident match;
    everything else reads "Not known" with the reason on hover, and the line
    under the summary counts each: no direct-call records for that date (the
    per-call list starts at AC-6 and holds ~14 days before it, #90 -- older
    retries are never known), no record found, more than one fits, or the
    record disagrees (it says answered). "On a call" is the direct list's own
    rule: on another call at EVERY ring (CAP-4), busy from answer (S2C-5) to
    5 s after it ends (the wrap-up tail).
    **The match rate was NOT measured before this shipped** (it needs
    production data): after the deploy run **`probeTransferRetryAvailability()`**
    (dashboard editor, admin, read-only, last 30 days, all departments) and
    read the VERDICT -- GOOD (90%+ of first attempts on covered dates
    matched), PARTIAL, POOR, or INCONCLUSIVE (under 20 such attempts). It
    logs the time offsets of the matches, how many named the sender, call-id
    samples of each not-matched kind, and what a 30 s allowance would add --
    the evidence for retuning the 3 s line or the name rule. On PARTIAL /
    POOR treat the column as a sample, not a count, and send the log back.
    One extra metered read per run (`transfer-retries`, a few KB: only the
    cases' own date + person pairs); a failed read costs the column, never
    the list. Employee names only -- no hash, extension or number is
    selected. Dashboard-only: `trRetriesOfJourney_` is untouched, so the
    cdr-import parity stands and `diagnoseTransferRetries` prints no
    availability. No property, trigger or migration. Pinned by
    `transfer-retries.test.js` and `drive-admin.js`.
    **PNA-2 / PNA-4 (2026-12-24).** (1) The list used to miss every call whose
    stored path had been rewritten in SQL -- which is what `rewritePerCallAgentNames`
    (#72) and the ring backfill (#49) do: they store the path in Postgres's own
    JSON text, spaced differently from the capture's. After a name fix, the
    renamed agent's calls dropped out of the cases and the counts with nothing
    said. The filter now accepts both texts; expect counts for past windows to
    RISE if a rewrite has run inside the 90-day horizon. (2) A call on an
    exception day (#81) stays listed -- this page lists calls -- and is marked
    with an "Exception day" chip, with one line in the summary saying how many.
90. **The per-call DIRECT list -- `direct_calls` and the agent panel's Direct
    tab (AC-6, cdr-import + dashboard, owner 2026-11-04).** Every call to or
    from a person's own line (the queues left out): colleagues by roster name,
    an internal extension nobody rosters by its 8x8 name, an outside party only
    as an HMAC hash (the inbound_calls `caller_hash` rule) -- never a number or
    a caller's name. Written by the daily direct build into Neon
    `direct_calls` (auto-created), each date replaced whole in the SAME
    transaction as `direct_call_history`, so the list and the day's counts
    cannot disagree; it uses `HMAC_SECRET` (#17). The bulk-backfill path
    defers Neon (`skipNeon`); since FO-261-19 its BM-1 end-pass (#56) rebuilds
    each bulk date's list from the date's `Call_Legs` tab with the counts, so a
    re-import batch needs no `rebuildDirectCallHeldDates()` run (a date whose
    tab is already gone keeps its old list, and the summary email says so). **After the cdr-import
    push, run `rebuildDirectCallHeldDates()` once** (cdr-import editor): it
    reruns the direct build for every held `Call_Legs_*` date (~14 days) --
    filling the list AND applying the current direct-credit rules (DCA-1..5, #83; since CAP-1 / CAP-4 / CAP-6, 2026-11-09, also the recording-leg rule, the ring-by-ring busy test and the dial-in reading -- run it once after that push) to those dates -- and logs a
    resume date if it hits its 4.5-minute budget
    (`rebuildDirectCallHeldDates("2026-10-28")`). Older dates show only the
    outside callers who rang the person's line (from `inbound_calls`), with a
    note, until their source is re-imported (#56). The dashboard serves it
    from `getAgentDay` to admins and, since the 2026-12-14 release (#98), to a
    manager for their own department's agents (not while direct reporting is
    paused, #99); the hash is never selected and an outside party is a label. Since
    IRD-1 (2026-12-29) the Individual Report's Direct calls section reads it too
    (one agent: time of day, colleagues, each call). Since P10 Transfer retries reads it as well
    (the inbound internal rows of the people tried first, to say whether each
    was free or on a call, #89). Joins the Neon backup (#28, monthly files),
    the restore list and the retention prune (#57, the per-call horizon).
    Pinned by `tests/unit/direct-calls-capture.test.js`. **ADT-2 (owner
    2026-11-06):** a ring missed while the person was on another call stores
    `busy_with` -- who that call was with: a colleague's roster name, "a queue
    call", "an outside caller" / "an outside number", never a number
    (idempotent ADD COLUMN) -- and the Direct tab carries a summary over the
    day's rows (to / from their line, colleagues each way, who the busy calls
    were with, work vs after hours). Same steps: push cdr-import, then
    `rebuildDirectCallHeldDates()`; dates not rebuilt read "Missed (on another
    call)" with no name.
    **PCC-1 (cycle 261):** a date is now OWED while `direct_calls` lacks it
    (`dcNeonDirectOwed_`): the pending catch-up rebuilds it from the tab, the
    retention prune keeps the tab, and Make a date whole counts it -- so a
    Direct write that missed Neon is retried before day 15, not lost.
    Each `rebuildDirectCallHeldDates()` run is recorded in the `Run Ledger` (#107).

91. **`diagnoseDirectDialIn(dateIso)` / `diagnoseDirectDialInAllDates()` --
    did an outside caller dial the agent's OWN number? (DID-0, cdr-import,
    read-only, owner 2026-11-06).** For every outside call the Direct report
    credits to a person (the same events, DCA-1..5 credit), the call's legs
    say how it got there: **straight** (the first leg rang that person),
    **menu** (a phone-menu / auto-attendant node rang first -- a leg with no
    Departments value that is not a queue, a person or a recording) or
    **colleague** (another person's leg rang first: a transfer or forward),
    plus the call's **dial-in number** (col Q, the company number dialed).
    Logs per date; then **by number dialed** -- straight / menu / colleague,
    who it rang, and a verdict: *main line* (at least half came through a
    menu), *direct line of <agent>* (`DC_DID_MIN_CALLS_`=3+ arrived straight
    and `DC_DID_OWNER_SHARE_`=80% of them rang one person) or *unclear*; then
    **by agent** -- via their own direct line / another number dialed
    straight / a menu / a colleague / no dial-in, with their line(s) and
    sample call ids to check in Raw Data. Dial-in numbers are company numbers
    (stored plain in `inbound_calls`); the caller's number is never read or
    logged. A tab with no Departments column is flagged (menu cannot be told
    from a person there). Read its numbers BEFORE anything changes in the
    reports: it decides whether the Direct report can split outside callers
    by "their direct line" vs "a main line".

92. **Outside direct calls split by how the caller arrived -- their direct line
    or a main line (DID-1..3, owner 2026-11-06; admins, and managers for their
    own department since #98).** cdr-import now
    stores, on each outside inbound row of Neon `direct_calls`, `via`
    (straight / menu / colleague -- #91's rule) and `dial_in` (the COMPANY
    number dialed, never the caller's; two idempotent ADD COLUMNs). The Direct
    Calls report (`directCall:v10`; its CSV also lists each person's direct-line numbers, DID-4), the Team Direct Calls card and the agent
    panel's Direct tab call a call **"their direct line"** only when it arrived
    straight on a number that is NOT a main line; a menu step (the caller typed
    the extension -- no menu option routes to one person), or any call on a
    main line, is **"a main line"**. Main lines = the `DIAL_IN_LABELS` keys
    (#33) plus every number seen with a menu step in the last 120 days. Steps:
    (1) push cdr-import; (2) run `rebuildDirectCallHeldDates()` once -- the
    held ~14 days gain the split (NOT retroactive past that; older dates show as
    "before the split" in the report's tooltip and CSV, or re-import per #56);
    (3) check `DIAL_IN_LABELS` lists every main line -- 19722281820,
    18668646332, 18667759594 (PAP Sales), 18083540680, 18883645897 as of
    2026-11-06 -- because a main line whose calls all route straight (no menu
    step, e.g. a line ringing one person's extension directly) is only known to
    be a main line from that list; (4) push the dashboard and walk S70.

93. **The `Other` roster column -- a home for people who belong to no
    call-handling team (P5, owner 2026-11-13).** Add a column to `DO NOT
    EDIT!` whose header reads exactly `Other` (matched byte-for-byte; the
    name is `Config.gs::CUSTODIAL_DEPTS`), directly after the last
    department column, and list the administrative and leadership people who
    have call records there, in the usual `Name, ext1, ext2` form. **Keep at
    least one BLANK header column between it and the insurance block** (cols
    X-AG, #55): every roster reader stops at the first blank header, and with
    16 departments in F..U the new column is V, leaving W as that blank -- a
    further department would need the insurance block moved first (#55).
    What it does: the pipeline canonicalizes those names (INV-24), they leave
    the Outlier Fix list, and their direct calls are credited to `Other`
    instead of to nobody. What the dashboard does NOT do with it: no Overview
    tile or chart line and no share of the company aggregate
    (`OVERVIEW_HIDDEN_DEPTS`), no coaching flags or gate row, no cache
    warming. It stays a department by name everywhere else -- an admin can
    open My Department and the reports for it, and it appears in the
    department pickers (Access Control, Alerts, Exception days, Transfer
    retries, the Direct and Outbound company views). Not retroactive for the
    per-call tables: `direct_calls` rows already stored keep their old
    credit until `rebuildDirectCallHeldDates()` (#90) or a re-import (#56).
    The `Dashboard Standards` sheet gains an `Other` row on the next publish
    (#37); team-tools can ignore it. Pinned by `custodial-dept.test.js`.
    **Giving a team its own department** (for example, people listed under
    Sales or Field Ops who are really another team): a person's department is
    the roster column their name is in, and nothing else. (1) INSERT a column
    in `DO NOT EDIT!` directly after the last department column -- insert, do
    not type into the blank one: one blank header must stay before the
    insurance block (#55). (2) Give it the team's name and MOVE the
    `Name, ext` cells there; a name left in both columns counts in both.
    (3) Dept Config: map the team's own queue(s) if it has any; with none, its
    people show their all-queue numbers. (4) Access Control: a row per manager
    who should see it. Do NOT use `Overview Parent` for this: that makes it a
    sub-queue and adds it back into the parent. (5) Alerts, digests and
    exception settings are per department: add rows if wanted. What moves at
    once, for all dates: every per-agent queue figure and the outbound
    figures. What does not: stored direct calls keep the department they were
    credited to until `rebuildDirectCallHeldDates()` (#90; only the dates
    still held), and a department's QUEUE totals, which count the queue's
    calls whoever took them.

94. **Partial days -- a day an agent was on the phones for only part of it
    (P7, owner 2026-11-16).** Admin ▾ → Partial days writes the `Partial
    Days` sheet (`Date | Agent | Credit | Reason | Added By | Added At`;
    `setup()` creates it, Date column plain text). One row per (date,
    agent); Credit is one of 0, 0.25, 0.5, 0.75 (`PARTIAL_DAY_CREDITS_`) and
    Reason one of a fixed list (`PARTIAL_DAY_REASONS_`: Partial shift,
    Training, Meeting, Leave, Other) -- no free text, so the sheet cannot
    collect personal detail. Only an admin can add or remove a mark.
    **The rule (owner: "pace while present"):** a marked day counts as its
    credit in the DIVISOR of a per-day figure and nowhere else. Call
    counts, totals, answer rates, talk time and every team TOTAL are
    exactly what they were; only "ans/day" (My Department, the agent app's
    rank) and outbound "/ day" change, plus the two team per-agent-day
    benchmarks, where a teammate's partial day is credited the same way.
    A day with no calls was never a day in the divisor, so a full absence
    needs no mark. An agent with less than one credited day in the window
    shows a dash instead of a pace (`PARTIAL_DAY_MIN_CREDITED_`). Beside
    every changed figure the row says so: "19.75 of 22 workdays, 2
    partial", with the marked dates and shares on hover. **Who sees what:**
    managers see the attendance line and the dates; agents see the line on
    their own numbers only; the REASON is shown in the admin editor and
    nowhere else (it is not in any report payload, nor in the cache tag).
    **What to know before relying on it:** (1) a mark takes effect within
    about 5 minutes (the list's cache; the mark re-keys every cached report,
    no redeploy); (2) the agent name must be the roster spelling -- the
    editor only offers roster names; (3) calls handled on a credit-0 day
    stay in the count (calls are never removed), so mark 0 only for a day
    the few calls should not earn any day's credit; (4) outbound "/ day"
    credits a mark only on a day the agent placed a call; (5) if the sheet
    cannot be read, that run treats every day as whole rather than failing
    the report.
    **Suggestions (P9, 2026-11-16).** The editor's "Find likely partial
    days" looks back 90 days (`PARTIAL_SUGGEST_DAYS_`, about as long as the
    per-call journeys are kept) for the department chosen in the form. For
    each roster agent and workday it takes the first and last call time
    from the per-call tables in Neon -- every leg on an inbound call, every
    outbound call, every direct call -- and lists the days whose span is
    well short of that agent's OWN usual span (their median day), with the
    share the span implies: under an eighth of usual "Not a day (0)", then a
    quarter, half, three quarters; within an eighth of usual is not listed.
    It only suggests. **Use** puts the day in the form, where the admin
    still picks the reason and presses Save; **Whole day** dismisses it;
    **Mark all shown (N)** marks every day on screen at once -- each with
    its own suggested share, all with the one reason chosen in the form --
    after asking first with the count and the reason (`savePartialDays`:
    all-or-nothing, one lock; any of them can be removed afterwards).
    Not judged, and named under the list: an agent with fewer than 5
    workdays of calls in the look-back, or whose usual span is under 4 hours
    (a manager, a part-timer). Never suggested: a weekend, a company
    holiday, an exception day, or a day that already has a row. Things to
    know: (1) it needs Neon -- when the call-level tables cannot be reached
    the editor says so and suggests nothing. The sheet copies are NOT used,
    on purpose: on the `Inbound Calls` tab the agent names exist only inside
    the heavy call-path column (tens of megabytes for 90 days), and what
    could be read cheaply -- outbound calls and the first agent rung -- sees
    only a slice of each day, which would suggest partial days that were
    not; (2) a dismissal is stored in the same sheet as a row with Credit
    1 and the reason "Reviewed: whole day" -- it is NOT a mark, changes no
    figure, and is listed apart under "Reviewed as whole days", where Remove
    lets the day be suggested again; do not hand-edit its credit unless you
    mean to mark the day; (3) the span is first call to last call, so a
    quiet agent who took an early and a late call looks like a full day,
    and an agent on a long off-phone task mid-day is not caught; (4) times
    are shown in Central; (5) the read is aggregated in the database (one
    row per agent-day comes back, never a call) and counted on the Health
    page's Neon read gauge as `partialSuggest`; (6) the line under the list
    ends with how long the read took ("read in 12 s"; also in the execution
    log) -- it expands every inbound call path in the look-back and stops at
    a 90-second limit, so if that figure is large, or Find fails on the
    biggest department, that is the number to bring back: the read can be
    narrowed, but not without knowing which part is slow. Pinned by
    `partial-day-suggestions.test.js`; rendered in `drive-admin.js`.
    **The Individual Report and Insights (P8, 2026-11-16).** Every place
    those two compare an agent's call VOLUME with the team now compares per
    credited day instead of per window (the server's day counts come from
    `agentDaysBlock_`, Util.gs) -- which changes those comparisons
    for everyone, marks or not, because a day with no calls is not a day: an
    agent who was out for a week is no longer "40% below the team". The
    places: the Individual Report's three count tiles (the big number is
    still the window total; under it "24.8 / day" against "Team 20.1 / day")
    and its two volume sentences; on Insights the above / below team chip,
    the Answered and Missed bars on each card (the number beside the bar is
    still the total), the Gap vs team chart for a count metric, and the
    call-share benchmark, which is now each agent's share of the days worked
    rather than a flat equal share. The team figure is calls per credited
    agent-day over the same people as before (active roster agents, the
    department's team-average excludes left out). Rates -- % answered, avg
    talk -- are compared exactly as before, and no count, total or share of
    the department moves. **An agent's own "vs prior period" on counts is
    per credited day too (owner 2026-11-16):** the Individual Report's prior
    row on a count tile reads "Prior 22.9 / day", and on Insights each
    card's change badges for answered, missed, rung and total talk time, and
    the improved / regressed classification behind the "Improving" pill and
    the regressors sort, compare the agent's credited days in the two windows
    -- so time off in one window is not a drop (since MD1 only "Improving"
    is ever shown). The DEPARTMENT's
    own vs-prior figures (team totals) are not re-based. Where a window has
    under one credited day for the agent, the totals are compared as before.
    **Agents on the team-average exclusion list** (a manager on the roster)
    are not measured against the team on Insights: their card says "exempt"
    in place of the above / below team chip and carries no team markers,
    the Gap vs team chart leaves them out and names them under the chart,
    and the % Ans marker on every card is the same manager-excluded team the
    count bars use (it had read the department rate). Under one
    credited day an agent has no per-day figure and the comparison is left
    blank rather than shown as a large number. Both report caches were
    re-versioned (now `individual:v16`, `insights:v32`), so the change shows on
    the first load after the deploy. Pinned by `team-per-day.test.js`;
    rendered checks in `drive-smoke.js` (the tiles) and
    `drive-deptoutbound.js` (the Insights surfaces).
    **Not yet done -- the CSR team app (team-tools, a separate repo; #68).**
    It does not read this sheet, so any per-day pace it shows still counts
    a partial day as a whole one. The matching change, to make there:
    read the `Partial Days` tab of this workbook (a sixth tab on #68's
    list), columns A-C only (Date as an ISO string or a date in the
    spreadsheet's timezone, Agent exact-match, Credit a number with
    0 <= credit < 1; skip any other row -- that includes the Credit-1
    "Reviewed: whole day" rows P9 writes); for each agent, credited days =
    the sum over their days with any ring of (the mark's credit, else 1);
    divide by that instead of the day count; show a dash below 1 credited
    day; show the "N of M workdays, K partial" line beside the figure; and
    never read or show column D. If the team app shows no per-day figure,
    there is nothing to change. Until it is done, a rename or column move
    on this tab is a one-repo edit. Pinned by `partial-days.test.js`;
    rendered checks in `drive-admin.js` and `drive-deptoutbound.js`.
95. **The callback worklist and its phone numbers (P11, owner decision
    2026-11-17) -- Admin ▾ → Callback worklist, `CDR_IMPORT_SS_ID`,
    `CALLBACK_NUMBERS_MANAGERS`, the `Callback Number Log` sheet,
    `probeCallbackNumberLookup`.** (`CDR_IMPORT_SS_ID` is also what the Health
    page's two `Call_Legs` retention rows read the tabs through -- #43,
    BRS-8 -- so set it even if the worklist is not in use; Caller Lookup
    reads the same tabs for days the call records lack, #54, CLR-2.) The callers who hung up in a queue over the
    last 14 days and have NOT been called back (late call-backs and callers
    who got through later are left out), pending ones first by days left,
    then the missed ones newest first. It is the ONE page in the dashboard
    where a caller's phone number can be shown; everywhere else a caller is a
    hash. The owner approved it on five terms, all enforced on the server
    (`CallbackWorklist.gs`):
    **(1) Who.** Admins. A manager only for their OWN department(s) -- a
    multi-department manager for each of theirs, and an all-departments
    manager (Access Control department `ALL`) for EVERY department, company
    view included, because the shared outbound resolver gives that role the
    admin-style scope on every outbound surface (F24, cycle 261: decide
    before the #63 release whether that breadth is wanted here) -- only while
    `CALLBACK_NUMBERS_MANAGERS` is exactly `true` (default: unset = off; flip
    it with the page's "Allow managers" button, which asks first), AND only
    once the outbound views are released to managers (#63) -- until then a
    manager reaches no callback surface at all, so the switch alone shows
    them nothing. **There is no manager entry point in the client yet.** The
    #63 release shipped 2026-12-02 WITHOUT it (owner option (a): the outbound
    views first, the worklist page for managers as its own commit -- a menu
    entry, then `CALLBACK_NUMBERS_MANAGERS`). Since the release a manager's
    `getCallbackWorklist` call is answered for their own dept (the callers,
    no numbers until the switch); nothing in the client links to it yet.
    **Readiness (ST4):** the Health page's Release readiness row checks
    every term below that the code can see -- the #63 release,
    `CDR_IMPORT_SS_ID`, `HMAC_SECRET`, the log sheet, and the last
    `probeCallbackNumberLookup` verdict (recorded in `CALLBACK_PROBE_LAST` /
    `_LAST_RESULT`, which must read GOOD) -- and warns if the switch is on
    while one fails.
    **(2) Where.** This page only. A number is never written to Neon, a
    sheet, the cache, a Script Property, an email or a log; the client keeps
    it in one table cell, clears it when the window closes or reloads, and
    hides it on paper.
    **(3) How much.** One call per click (`revealCallbackNumber`); the list
    never carries a number; `CBW_REVEAL_CAP_` = 40 lookups per person per
    hour, failed ones included, and a count that cannot be kept shows
    nothing.
    **(4) Audit.** Every lookup appends a row to `Callback Number Log`
    (Timestamp, User, Role, Department, Call Date, Call ID, Result) BEFORE
    the reply -- `shown`, `not shown: <why>`, or `refused: not on the
    worklist` -- and never the number. If the row cannot be written the
    number is not returned. Review the sheet whenever you want to know who
    looked up what; nothing trims it.
    **(5) Scope.** The call must be, at that moment, a try of a caller nobody
    has called back in a department the user may see (re-derived per
    request), and its day's raw tab must still exist (about 14 days, #43) --
    older rows read "No longer held".
    **Where the number comes from:** the `Call_Legs_<date>` tab of the CDR
    IMPORT workbook, the only place raw numbers are held. Set
    **`CDR_IMPORT_SS_ID`** on the DASHBOARD project to that workbook's id
    (the part of its URL between `/d/` and `/edit`; set it per #53), and make
    sure the deploying account can open it. The outside numbers on the call's
    incoming legs are the candidates, and the one shown is the candidate
    whose HMAC equals the call's stored `caller_hash` -- so `HMAC_SECRET`
    (#17) must be set on the dashboard and match cdr-import, and Neon must be
    reachable. No match shows "Could not be confirmed", never a guess.
    **After deploying: run `setup()` (creates `Callback Number Log`; the
    first lookup creates it too), set `CDR_IMPORT_SS_ID`, then run
    `probeCallbackNumberLookup()`** (dashboard editor, admin, read-only): it
    walks every department's worklist, looks each number up the way the page
    does, and logs COUNTS ONLY -- GOOD (95%+ of the calls whose tab exists
    were found and confirmed), PARTIAL, POOR, INCONCLUSIVE (under 10 such
    calls) or NOT CONFIGURED, with call-id samples of each failure. It shows
    nothing to anyone, so it writes no audit row. A POOR with everything
    "not confirmed" is a wrong or missing `HMAC_SECRET`. Each lookup costs
    two Neon reads (the list, then one hash) and a few seconds.
    **First live run (2026-11-18): GOOD, 51 of 51 found and confirmed -- but
    6 min 23 s, about 7.5 s a call.** P11-S1 answered that: a lookup now asks
    Sheets to SEARCH the day tab's two id columns (a text finder) instead of
    pulling both columns, and reads the call's legs as one block instead of
    one read per leg; the check itself reads the stored hashes once and each
    day's id columns once, and logs how long it took. A search that finds
    nothing falls back to the old scan, so the worst case is the old speed,
    never a different answer. Each click logs `revealCallbackNumber: list
    check N ms, lookup + audit N ms, <state>` (Executions) -- if a click is
    still slow, that line says which half. A change to
    cdr-import's raw column layout (`IC_COL`) or to how it picks the caller
    is a two-project edit: `callback-worklist.test.js` fails on a moved
    column and on a hashed number that is not among the candidates.
    Rendered checks in `drive-admin.js`; S74.

96. **The build ledger -- which code rebuilt each date (ST3, cycle 261, owner
    option B 2026-12-01).** cdr-import appends a row to the `Build Ledger` tab
    of the CDR Report workbook each time it REBUILDS a date's output:
    `Date | Output | Built At | Rules Version | Rows | Build Stamp`, Output one
    of DQE / Direct / Inbound / Outbound / CDR / QCD / CSR / DirectCalls
    (cdr-report's `runDailyDQEBuild_` writes DQE rows too; CDR / QCD / CSR from
    the daily blocks and, on the bulk path, one row per date the batch archive
    wrote; DirectCalls when the per-call `direct_calls` list is rebuilt,
    `rebuildDirectCallHeldDates()` included -- FO-261-12). The tab is created on first use, six columns wide,
    every cell plain text; nobody edits it, and it grows by a few rows a day.
    A no-op (the date already built) writes nothing. A failure to write a
    ledger row never fails the import -- the date is simply not recorded.
    The Health page's `rule-register` row (Pipeline section) reads it:
    **muted** until the first import after the cdr-import deploy; **ok** when
    every recorded date is on the current rules; **warn** naming each rule
    (with its id from `IMPORT_RULE_CHANGES_`, SystemHealth.gs) and the dates
    still built under an older version. **To bring a listed date up to date,
    re-import it (#56): CDR Tools -> Make a date whole, or Manual Export.**
    Inside the ~14-day `Call_Legs_*` window that is a plain re-import; an
    older date needs its source re-imported first. Dates built before the
    ledger began have no row: the row says so in one sentence instead of
    listing years of history -- re-import any of them you need on the current
    rules. **A DQE date AFTER the day the ledger began (its earliest write)
    with no DQE row is named (BRS-9, 2026-12-18):** it was built since, so
    its ledger write did not land, or the project that built it was not yet
    on the ledger code. The row turns **warn** ("N DQE date(s) with no ledger
    row -- ..."); re-import each to record it. **Developer rule:** a change to the DQE, Direct or per-call capture
    rules that does not rewrite past dates bumps `BUILD_LEDGER_RULES_VERSION_`
    (`buildDQEHistoricalData.js`, BOTH copies) and adds an
    `IMPORT_RULE_CHANGES_` entry with that version; `build-ledger.test.js`
    fails when they disagree. Then deploy cdr-import AND cdr-report, so both
    writers stamp the new version. Q Path is the one history sheet not
    tracked: it has no reader (INV-52).

    **Rules version 4 = PNA-1 (2026-12-24), outputs CSR and QCD.** CSR Transfer
    and the queue report's CSR rows now match a person to the `csr_team` list by
    their ROSTER name, however 8x8 spelled it. A date built before this push
    differs only if a CSR-team agent whose feed name is not their roster name
    took calls that day: that agent has no CSR Transfer row for it, and their
    calls sit on the non-CSR side of the QCD CSR rows. The `rule-register`
    Health row names the dates still on version 3 or lower; re-import the ones
    that matter (#56). Nothing changes for an agent 8x8 spells as the roster does.
97. **`diagnoseQueueSplitTalk` -- would the per-queue split's talk move if it
    followed the ANSWER? (F41-0, cycle 261, owner 2026-12-02; cdr-import,
    read-only.)** CDR Tools > Diagnostics (read-only) > "Queue split: talk if
    it followed the answer (F41)", or run it from the editor. Today the split
    (DQE col AI) gives a call's talk to the queue of the agent's EARLIEST leg
    on it, while "answered" counts on the queue that connected -- so an
    overflow call (Spanish rang, CSR answered) puts the talk on Spanish and
    the answer on CSR (scan F41). The tool runs every Call_Legs tab this
    workbook still holds (about 14 days, newest first, within the bulk time
    budget, #70) through the DQE build's own read-only probe mode, which
    writes nothing, and logs:
    - **VERDICT:** how many talk-bearing calls would move to another queue,
      and how many minutes of talk, out of the total;
    - **per queue:** answered, talk minutes and average talk time today and
      under the alternative, and the calls moving out and in;
    - **sample call ids** to check by hand (Caller Lookup or the raw tab).
    Read it before deciding F41: a change is a DQE build edit (both INV-16
    copies) and is NOT retroactive, so decide BEFORE a long backfill (#56).
    **F41 CLOSED 2026-12-02 (owner): keep the earliest-queue rule.** The first
    run (7 workdays, 2026-11-18..11-30, 17 queues) read **0 of 3,773**
    talk-bearing calls (0 of 16,503 min) would move: no agent was rung by two
    different queues on the same call, so the alternative is identical on
    live data. Re-run it only if queue overflow is reconfigured to re-ring
    the same agents.
    Only `talk` / `n` would move; unique calls stay on the earliest leg's
    queue, so each call is still counted once.


98. **Direct Calls data for managers -- the RELEASE runbook (DRL-1, owner
    2026-12-10; dashboard).** **RELEASED 2026-12-14** on a clean `ok parity`
    (1549 agent-days, 2026-11-30..2026-12-10): `DIRECT_VETTING_GATE_`
    (DirectCallReport.gs) is `false`, the same shape as the outbound release
    (#63). The steps below stay as the record, and as the runbook should the
    switch ever be set back to `true` (that re-holds both server gates; the
    release pieces in step 4 would have to be reverted with it).
    **Scope (owner):** a manager, for their own department(s), gets the
    Direct Calls data on My Department -- the direction switch's **Direct**
    button and the agent table's Direct view, the **Team Direct Calls** panel,
    the **their line / main line** split of outside calls (DID-2), and the
    agent panel's per-call **Direct calls** tab (AC-6; an outside party is a
    label, never a number or hash). **Not in it:** the Overview tile's
    direct-line row (OVD-1 strips it for every non-admin, switch or not) and
    the Reports menu's Direct Calls modal (that menu is admin-only; managers
    get the My Department version, as with Outbound G3 -- giving them the
    modal too is an addition to the release commit, not a separate switch).
    Both server gates read the switch: the report's resolver
    (`directCallResolveRequest_`) and `getAgentDay`'s per-call list.
    1. **Pick a window with per-call rows.** `direct_calls` exists from AC-6
       (2026-11-04) on, and a date the bulk path rebuilt has them once its
       Neon copy finished (BM-1, #56). `backfillDirectCallToNeon` (#26)
       restores the COUNTS only, never the per-call rows.
    2. **Vet.** Optionally set `DIRECT_VETTING_FROM` / `_TO` (default: the 14
       days ending yesterday; at most 31), `DIRECT_VETTING_DEPT` ('' = every
       department), `DIRECT_VETTING_SAMPLE` (default 6), then run
       `runDirectVettingCheck` (dashboard editor, admin, read-only). It checks:
       **A** the Direct Call History sheet (the primary) equals Neon
       `direct_call_history` on every figure of every agent-day; **B** those
       totals equal a recount from the per-call `direct_calls` rows (what the
       agent panel lists must add up to what the report shows), and no ring
       counted "missed while free" names a call the person was busy with;
       **C** the live report (exception days included, like the stored rows)
       equals the stored totals, and its their-line / main-line split adds up
       to its outside-call figures; **D** it logs sample busy / free /
       answered rings with their call ids.
    3. **Read the verdict literally -- release ONLY on `ok parity`.**
       - `MISMATCH sheet vs Neon`: Neon is behind the sheet for those dates --
         re-import them (#56; the bulk run copies its own dates) and re-run.
       - `MISMATCH Neon vs per-call recount`: re-import those dates (the
         counts and the per-call rows are written in one transaction, so a
         gap means the date was copied by counts only). If it persists on a
         freshly re-imported date, stop: that is a capture bug.
       - `MISMATCH report vs stored` / `split vs outside calls`: a report bug
         -- stop, do not release.
       - `INCONCLUSIVE`: no calls, an unreadable split, or dates with calls
         but no per-call rows -- re-import those dates or narrow the window.
         Never a pass. `FAILED`: Neon down or the report served from the
         sheet copy -- re-run when Neon is back.
       Check a few logged samples by eye (the call id in Raw Data or the
       agent panel's Direct tab; a busy ring should overlap the call it names).
       Every run is recorded in `DIRECT_VETTING_LAST` / `_LAST_RESULT`; the
       Health page's Release readiness row **"Direct Calls data for
       managers"** reads "ready to release" on an `ok parity` within 30 days.
       A clean run clears its window properties.
    4. **Release -- every piece in ONE commit.** Set `DIRECT_VETTING_GATE_` to
       `false`; in `dashboard.html` drop `data-admin-only` (and
       `style="display:none;"`) from the `data-dir-pick="direct"` button,
       `#dept-team-direct` and the Direct "under construction" note beside the
       switch (`.dept-dir-paused[data-paused-text="direct"]`, #99); make `tdcActive_` (script-5-dept) admin OR
       manager, View-as included; make the agent panel's `showDirect`
       (script-10-escalations) `!!meta.directSource` (the server decides);
       drop `meta.vetting`. `cross-file-pins.test.js` ("DRL-1: ... released
       TOGETHER") fails on any half. Then update the pins that describe the
       held state -- `direct-call-report.test.js` ("admin-only while
       vetted"), `direct-vetting.test.js` (the held-switch test),
       `direct-calls-capture.test.js` / `client-dead-ends.test.js` (the
       `showDirect` line), `brief-accordion.test.js` (DV-1 / TDC-1 markup),
       `team-direct-card.test.js` (P4), `drive-deptoutbound.js` (the manager
       half) -- and Regression Scenarios S67 / S70's manager lines.
    5. **Verify.** Deploy, then as a test manager (or View-as): the Direct
       button, the Team Direct Calls panel and the agent panel's Direct tab
       show for their own department only; another department is refused;
       the Overview tiles carry no direct-line row.
99. **Pausing outbound / direct call reporting for managers -- "under
    construction" (RP-1, owner 2026-12-11; dashboard).** Health page →
    **"Paused for managers (under construction)"**: tick **Outbound call
    reporting** and / or **Direct call reporting**, optionally type a one-line
    note (e.g. "Moving to RingCentral -- back in a few weeks."), Save. Stored as
    `REPORTS_PAUSED` (comma list) + `REPORTS_PAUSED_NOTE`; unset = nothing
    paused, so the deploy changes nothing. **What a pause does:** for every
    NON-admin the server refuses the data (every outbound read goes through
    `outboundResolveRequest_`; the Direct Calls report through
    `directCallResolveRequest_`; the Overview strips the tiles' outbound row;
    the agent panel leaves the calls out; the called-back list's callback path
    stops) and each place a manager would have seen it shows "<report> is under
    construction. <note or 'It will be back soon.'>": My Department's Outbound
    and Inbound + outbound buttons hide (the table shows inbound) with the note
    beside the switch; the Insights Outbound and Callbacks sections; the
    Overview tile's Outbound row; the agent panel's Outbound tab, its outbound
    figures and the day strip; the day quick view; for Direct, the Team Direct
    Calls panel, the Direct button, the agent panel's Direct tab and the
    Individual Report's Direct calls section. **Admins
    keep the real figures**; View-as shows the manager page. (Since MFC-8,
    2026-12-24, a View-as opened right after Save shows the new state; no
    reload is needed for your own preview.) Managers pick a
    change up on their next page load (an already-open tab gets the refusal as
    its error on its next outbound read). **Direct since the #98 release
    (2026-12-14):** a direct pause now shows managers the note beside the
    switch (`.dept-dir-paused[data-paused-text="direct"]`, no longer
    admin-only; cross-file-pins checks it with the rest) and the Team Direct
    Calls panel's note, and the server refuses the data. Not a vetting gate: a failed property read means nothing
    paused (the release switches stay the fail-closed gates). Emails are not
    affected (no digest or alert carries outbound or direct figures; the admin
    trial's "callers not called back" reason is admin-only). Pinned by
    `report-pauses.test.js`; walk S75 after turning a pause on or off.
100. **Releasing the Insights brief to managers (BRF-1, owner 2026-12-11;
    dashboard).** The ranked brief (the UX-2 accordion under the team cards)
    is an ADMIN trial until Health page → **"Released to managers"** →
    tick **Insights brief** → Save. Stored as `INSIGHTS_BRIEF_MANAGERS=true`;
    unset (or anything else) = admin-only, so the deploy changes nothing.
    **What release does (presentation only -- the Insights payload is the same
    for every role, so the server refuses nothing):** managers get the brief
    in place of the Insights headline banner, its sections ride in the rows
    and start collapsed on each load (their saved fold layout returns only if
    the brief is withdrawn), the 12-month answer-rate chart shades points off
    their 3-month average, and the "Default target" chip tells them an admin
    can set a target. An admin's **View as** then previews the brief too
    (before release it hides it). Managers pick a change up on their next page
    load; your own View-as shows it at once (MFC-8 -- it used to need a
    reload); untick + Save withdraws it the same way, no redeploy. A failed
    property read keeps it admin-only. Pinned by `brief-release.test.js` +
    `drive-brief-release.js`; walk S61 (the View-as step) after turning it on.

101. **`probeDirectLineNumbers` -- why a person shows MORE THAN ONE number in
    the Direct report's "Direct line numbers (calls)" (DLN-1, owner
    2026-12-15; dashboard, admin, editor-run, READ-ONLY).** Most people own
    one DID, so a second number in that DID-4 list is usually a counting
    question, not a second DID. The probe re-applies the report's own "their
    direct line" rule (#92: straight, a dial-in recorded, not a
    `DIAL_IN_LABELS` key, not seen with a menu step in 120 days) to every
    outside work-window call in Neon `direct_calls` -- so its numbers are the
    CSV's -- and labels each number of a person with two or more, first match
    wins: **shared-line** (it reached two or more people with nobody taking
    most of its calls: a company line ringing straight -- add it to
    `DIAL_IN_LABELS`, #33, and its calls then count as "a main line"; NEVER
    add someone's own DID, which would move their own calls to "a main
    line". DLN-4: a personal DID that colleagues cover now and then has a
    dominant owner and is not shared); **someone-else** (it
    mostly reached another, named person, 2x their calls: that person's line
    reaching this one -- 8x8 forwarding leaves no colleague leg, so the import
    reads it as straight; check that person's forwarding); **own** (their
    busiest remaining number); **changed** (their other number, used on days
    that do not overlap the own one: a number change, both right); **second**
    (overlapping days: a second DID, or one routed to the other -- check the
    8x8 admin portal). Window: `DIRECT_NUMBERS_FROM` / `_TO`, default the 90
    days to the latest `direct_calls` date (never past yesterday). Logs the
    `DIAL_IN_LABELS` candidates first, then every multi-number person with
    each number's calls, dates, cause and 3 sample call ids for Raw Data.
    Only calls captured since DID-1 carry a dial-in (older ones are
    `unsplit` and never listed). Numbers shown are company lines, never a
    caller's (INV-62). Changes nothing; pinned by `direct-line-numbers.test.js`,
    incl. a drift pin on the report's own rule. A failure reads `FAILED at
    <step> (<message>)` (DLN-2): `connect` / `latest-date read` / `calls
    query` / `calls fetch` are Neon, `window` is a bad `DIRECT_NUMBERS_FROM` /
    `_TO`. Live runs on 2026-12-15/16 read "Invalid argument" at the calls
    read; the step's unguarded `setQueryTimeout(120)` is now try/caught
    (DLN-3) and a refusal is logged and returned as `timeoutRefused`. If a run
    shows `timeoutRefused`, the platform rejects that bound -- report it, since
    the connection wrapper asks every dashboard read for the same 120 s. The
    2026-12-16 run did (`timeoutRefused: Invalid argument`), which is what
    #103 measures. Read its single-call numbers with care: most of the
    "changed" / "second" entries that run listed were one call each on
    numbers that do not look like company DIDs (toll-free, 10-digit, 3-digit),
    so check a sample call's dial-in column before treating one as a DID.

102. **The monthly direct-line report import (DDR-1, owner 2026-12-09;
    cdr-import, CDR Tools -> Reports -> "Direct-line calls: add a
    month…").** Download the dashboard's Direct Calls report CSV for ONE
    calendar month (All departments), import it into a scratch spreadsheet,
    then run the menu item from that spreadsheet. Per person it writes
    IB ext answered + IB ext missed (free) + IB ext missed (busy) -- every
    OUTSIDE call that rang their extension, whichever way it arrived (their
    own number, a main line, or a colleague) -- into that month's column of
    the report tab (names in col A from row 2, months in row 1; a missing
    month column is added at the end). The report spreadsheet and tab are
    remembered in `DIRECT_DIAL_REPORT_DEST`. It refuses a CSV missing one of
    those columns or spanning two months; a part month, a "Data runs
    through" line or "Workdays with no data" is shown first and written only
    on a Yes; formula cells and "Total…" rows are never written; a person
    with calls who is not on the list is added only on a Yes. The CSV is the
    dashboard's (`script-9-inbound-direct.html`), so its labels are pinned
    from this side by `direct-dial-report.test.js`. Push cdr-import from main
    so the menu item stays.

103. **`probeNeonQueryTimeout` -- the largest statement timeout the platform
    accepts (NTQ-1, owner 2026-12-16; dashboard, admin, editor-run,
    READ-ONLY).** #101's live run logged `setQueryTimeout(120) refused:
    Invalid argument`. Every connection wrapper (`neonTimedConn_`,
    cdr-report's `cdrTimedConn_`) and nearly every other timeout call
    try/catches `setQueryTimeout`, so a value over the platform's limit is
    dropped SILENTLY and that statement runs unbounded until the execution
    ceiling (#70), whose kill skips the fallbacks. The probe tries a range of
    values on a real Neon statement, plain and prepared, narrows to the exact
    largest accepted value, runs `SELECT 1` at it, and lists every configured
    timeout in the three projects with `OVER` or `ok` against it (the
    dashboard's live, the sibling projects' pinned to their source by
    `neon-timeout-probe.test.js`). Run it once from the editor and send the
    first log line: `OK` / `CHECK` (a refusal below an accepted value, or the
    limit did not run -- read the per-value lines) / `INCONCLUSIVE` / `FAILED`.
    Nothing is changed by it.
    **Result (2026-12-16): the limit is 30 s**, plain and prepared alike
    (31 s refused). NTQ-2 then set every timeout in the three projects to at
    most 30 and made both wrappers CLAMP a larger request; four calls that
    asked for more WITHOUT a try/catch had been failing on every run -- NC-1's
    delete (#56), the Outlier Fix Neon rename mirror, the duplicate merge's
    Neon clean-up (cdr-report) and `probeOutboundCallMix` (#79). After pushing
    all three projects, re-run the probe: it should list 0 OVER. A batch
    statement that now times out at 30 s shows on the Health page as that
    job's failure; there is no longer bound to raise it to.

104. **A caller's own number stored as the "number dialed in" -- the
    hand-over repair (DID-5, owner 2026-12-16; cdr-import, editor-run).** When
    an employee CALLS an outside party and hands them to a colleague, 8x8 writes
    the hand-over leg with the outside party as caller and that party's OWN
    number in col Q (Dial-In Number). Until DID-5 both captures took it as the
    company line dialed: `direct_calls` stored it as `dial_in` with
    via=`straight` (so the Direct report counted a colleague's hand-over as
    "their direct line", and `probeDirectLineNumbers`, #101, listed the outside
    number as one of the person's lines), and `inbound_calls` stored it as
    `dial_in_number` -- either way a caller's number in plain text, which
    INV-62 forbids. The capture now skips a col Q equal to any leg's caller (and
    one under 10 digits, an extension) and reads such a call as
    via=`colleague`. **Steps after pushing cdr-import:** (1) run
    `previewDialInHandOvers()` -- read-only; it logs, per table, how many rows
    hold a caller's number as the dial-in and how many an extension-length one
    (counts only, never a number); (2) take a Neon backup (dashboard: Admin ->
    Health -> Back up now, #28); (3) run `repairDialInHandOvers()` -- on
    `direct_calls` it sets via=`colleague` and clears `dial_in`, on
    `inbound_calls` it clears `dial_in_number`; extension-length values are
    cleared on both. It proves each row by its OWN stored party hash (the
    dial-in hashed as `+<digits>` and `+1<digits>` must equal `other_hash` /
    `caller_hash`), never by reading a number back; idempotent, and it says so
    if it stops at the time budget (run it again). It bumps `updated_at`, so
    the cdr-report Inbound Calls tab picks the dates up on its next export
    (#49) -- until then that tab still shows the old value; (4) re-run
    `probeDirectLineNumbers` (#101): the single-call odd numbers should be gone.
    Re-imports (#56) and `rebuildDirectCallHeldDates()` (#90) write the fixed
    reading on their own.
    **Until the repair runs, the reports hide these rows (CNH-1, cycle 262).**
    A stored dial-in is never shown on trust: the dashboard applies the
    repair's own proof at read time (`Util.gs::dialInShown_` -- the number
    hashed in both country-code forms against the caller hash stored on the
    same row) and shows it only when that proves it is NOT the caller's. A
    hand-over row reads "via a colleague" on the Direct report, exactly as
    the repair would store it; its number is in no payload, CSV or email.
    The guard FAILS CLOSED: a row with no stored caller hash, or a dashboard
    project with no `HMAC_SECRET` (#17), shows no unlabelled dial-in at all
    (`DIAL_IN_LABELS` lines, #33, always show). On the Direct CSV a line
    "Direct-line numbers not listed" counts numbers that are counted but
    could not be proven. **The Health row "Caller numbers stored as
    dial-ins" (`dialin-party`, Neon section) counts what is still stored** --
    rows and call dates, never a number -- and is the way to tell whether
    the repair is still owed. It reads OK at zero.
    **What the repair now covers (CNH-2):** an 11-digit dial-in is also tested
    against the hash of its ten-digit form (the caller cell and col Q do not
    always agree on the country code -- that pairing used to be missed). A
    row with NO stored caller hash cannot be proven either way: the preview
    and the repair COUNT those whose number nothing else proves is a company
    line (`unproven`) and leave them; **`repairUnprovenDialIns()`** clears
    them. Run it deliberately -- it cannot tell a caller's number from a real
    line that only anonymous callers ever dialed, and clears both (such a
    call then reads `unsplit` on the Direct report; a re-import of the date,
    #56, restores a real line). Every applying run records itself in the
    cdr-import properties `DIALIN_REPAIR_LAST` / `DIALIN_REPAIR_LAST_RESULT`
    (`OK:` / `PARTIAL:` / `FAILED:`, counts only; `listCdrImportScriptProperties()`
    shows them) and in the `Run Ledger` (#107), which Health reads. **Not cleared by any of this:** Neon backups taken before the
    repair (#28) and the `Inbound Calls` export tab until its next export.
    **The placer's outbound call (CNH-3):** such a call used to be dropped
    from Outbound and from the placer's Direct figures, because its hand-over
    leg made the whole call read as inbound. The outbound capture and the
    Direct build now share one rule for the shape
    (`inboundCalls.js::icPlacedHandOverCutoff_`: the call BEGINS with a dial to
    an outside number, every Incoming leg is that same number, and no other
    call transferred into it) and credit the placer an outbound call, with
    only their own talk. Not retroactive -- build-ledger rule **v2** (#96):
    the Health `rule-register` row names the dates built before it; re-import
    them (#56) if the handful of calls matters.
    **The inbound record is kept and MARKED (CNH-7, owner ruling 2026-12-22).**
    The colleague did take a live call, so the call stays in `inbound_calls`
    -- the call path, Caller Lookup and the agent-day view still show it --
    but it is not a call a customer placed. The capture marks it in columns
    that already exist: `is_internal` = TRUE (every inbound figure already
    leaves those rows out: the Inbound report, the heatmap, the callback and
    direct-line figures), `origin_agent` / `origin_dept` = who PLACED it, and
    `related_call_id` = its OWN call id with `related_call_kind` = `outbound`
    (the placer's outbound record of the same call). That self-link is the
    mark (`Util.gs::isPlacedHandOverRow_`); the call path reads "Placed by
    <name>, then handed over" with a link to the outbound record, and the
    agent's day lists it as "Outside party, via <name>". Its disposition,
    first agent, wait and caller hash do not move. So the same call id is in
    BOTH tables by design -- never join the two assuming they are disjoint.
    One side effect to know: a hand-over the colleague did NOT answer no
    longer counts as an unreturned direct-line call. Not retroactive --
    build-ledger rule **v3** (output Inbound); a re-import (#56) or
    `backfillInboundCalls(.., true)` inside the Call_Legs window writes the
    mark, and the `Inbound Calls` export tab follows on its next export (#49).

105. **The `History Status` tab -- what each date holds and is still owed
    (HST-1, cdr-import; Health row `history-owed`).** Correcting history
    used to mean opening every tool to learn where a date stood: the bulk
    queue, Pending Archive, the bulk run's Neon copy, the mirror queue, the
    failed-import ledger, the export tabs' pending lists. cdr-import now
    publishes ONE view of all of it into the `History Status` tab of the CDR
    Report workbook: a row per date for the last 30 days, plus every date on
    one of those lists and every `Call_Legs_*` tab held. Per date: the source
    tab, the six history sheets (`yes` / `—`), the seven Neon tables' row
    counts (`?` = not counted, `n/a` = Neon not configured), the import-rules
    version the Build Ledger recorded (#96), the lists the date is on, the
    **Owed** codes, **Needs** (`you` = a person has to act, `auto` = it is
    clearing on its own) and the **Next action** in words. Row 1 holds the
    publish time, whether Neon was checked and the two totals.
    **Where to look:** the dashboard's Health page, row "History: dates owed
    something" -- it names the first dates that need a person and what to run
    for each; the tab has the rest.
    **Reading Owed.** `list:<name>` = the date is on that pending list
    (`bulk-queue`, `pending-archive`, `bulk-neon(queued|held|failed|stalled)`,
    `mirror-queue`, `import-retry(n/3)`, `import-parked`, `bulk-failed`,
    `inbound-export`, `outbound-export`). `import` = a tab nothing was built
    from. `sheet:<CDR|QPath|QCD|CSR|DQE|Direct>` = that history sheet lacks the
    date AND there is evidence it should hold it (a failed build on record;
    calls in QCD with no DQE build on record; DQE rows with no Direct build on
    record). `neon:<table>` = the table holds no row for a date its source
    holds (for the per-call tables, which have no sheet behind them: only
    with evidence of calls -- queue calls that day for `inbound_calls`, ten or
    more ANSWERED queue calls for `outbound_calls` -- and on a weekday, unless
    the capture is on record as failed). **Owed is narrower than missing on purpose:** a weekend with a tab
    has no CDR / CSR / DQE / Direct rows and is not owed them, and a date with
    no tab and nothing in any sheet is an EMPTY day, which the sheet coverage
    check (#52) owns -- not this view.
    **What it newly shows.** A bulk Neon copy held by `BULK_HOLD_NEON` (#56)
    used to log nothing anywhere: it now reads `bulk-neon(held)`, Needs `you`.
    The dates a bulk run closed as failed (❌) used to exist only in its
    closing alert: they are kept in the `BULK_FAILED_DATES` property and shown
    as `bulk-failed` until a newer DQE build for the date is on record. A
    daily Direct write that missed Neon shows as `neon:direct_call_history` /
    `neon:direct_calls`. An older changed date an export run left for its next
    run shows as `inbound-export` / `outbound-export` (cdr-report's
    `inboundExport` / `outboundExport` Pipeline Health note now names them --
    push cdr-report for that part).
    **When it is published:** the nightly retention prune (#43 -- the
    guaranteed daily refresh, so install that trigger), after each daily
    import, when a bulk run closes, when the bulk Neon copy ends, and on
    demand from **CDR Import → CDR Tools → Refresh History Status**. A publish
    never fails the path it rides on; the Health row warns when the tab is
    more than 3 days old.
    **Limits.** It is a VIEW: it repairs nothing (#106 does, from a fresh
    read of its own), and nothing reads the tab back to decide a write. With Neon unreachable at publish time the seven Neon
    columns read `?` and no Neon gap is judged until the next publish (the row
    says so). A Neon zero older than 365 days is not judged (the retention
    prune, #57, may have removed it). Per-date build outcomes come from the
    newest 6,000 Pipeline Health rows; a date older than that is not judged on
    a missing row. The Rules column is informational -- the `rule-register`
    Health row (#96) stays the authority on dates built under older rules.
    The tab is rewritten whole on each publish and kept trimmed to its own
    size (#62), so do not keep notes in it.
106. **"Finish what is owed" -- one action that works through History Status
    (FWO-1..5, cycle 262 Expansion H2 / G6; cdr-import `finishOwed.js`).**
    **CDR Import → CDR Tools → Finish what is owed…** reads what every date
    is owed (the #105 judgement, rebuilt on the spot), shows what it is about
    to do, and on OK runs in the background from its own one-shot trigger,
    rescheduling itself until nothing it may do is left. One email when it
    ends; the `History Status` tab is republished then.
    **What it does, in order.**
    (1) **An open bulk queue**, to its end and through its archive -- no
    "Resume Bulk Processing" clicks and no "Continue?" prompts. A date that
    fails is noted (`BULK_FAILED_DATES`, shown as `bulk-failed`) and skipped.
    **Three failing dates in a row stop it with the queue open**: a cause
    that fails every date would otherwise delete each date's rows in turn.
    The same rule stops a bulk run you click through by hand (FWO-6): the
    alert names the last failed date and how many are left, and Resume Bulk
    Processing goes on from there with the count starting again.
    (2) **Once, the dates a bulk run closed as failed**, while their
    `Call_Legs` tabs are still held -- the same force rebuild they were queued
    for. A date that fails again stays listed for you.
    (3) **Pending Archive** rows no open bulk run owns.
    (4) **The bulk run's Neon copy** (#56), retrying once the dates it had set
    aside as failed. **`BULK_HOLD_NEON` is respected**: a held copy is named
    in the email and left for you -- an unattended run never releases it.
    (5) **The deferred Neon mirror queue** (#22).
    (6) **Archive mirror gaps**: a `processBatchArchive:CDR:neon` / `:QCD:neon`
    failure row newer than that step's last success and no older than 45
    days -- every date in its span that the sheet holds is re-mirrored from
    the sheet, and a `success` row under the same step closes the gap.
    Nothing did this before; the dates used to wait for someone to run #35.
    (7) **Make a date whole** (#56) for each date History Status says can be
    fixed that way -- the tab is held, or only sheet-sourced Neon tables are
    missing. This is what heals a daily Direct write that missed Neon while
    its tab exists. With the tab gone, the Direct COUNTS go to Neon from the
    sheet through the bulk run's Neon copy (the per-call list cannot be
    rebuilt without the tab).
    Then the Neon copy and the mirror queue once more, for what (7) queued.
    **What it will not do.** It never deletes or force-rebuilds a date nobody
    queued: make-whole only fills what is missing, and the one force rebuild
    is step (2). It does not touch a date still in the failed-import ledger
    (the daily catch-up retries it; a parked one needs its tab fixed), nor
    make a `bulk-failed` date "whole" -- that would bless old rows the rebuild
    never replaced. It makes at most 30 dates whole per run, and tries a date
    **at most twice for the same owed codes** (`FINISH_OWED_TRIED`); after
    that the date is listed in the email as "tried here" and left to you.
    **Read that list the first few times.** The rule that decides what a date
    is owed has not met every real shape of data yet (FO-262-8). A date that
    stays listed after two tries is either a real gap whose source is gone or
    a date the rule misjudges -- if it is in fact complete, report it so the
    rule can be corrected. The cost of a misjudged date is two bounded,
    non-destructive attempts, never a loop.
    **When it stops by itself** (email subject "STOPPED -- needs you", and a
    `finishOwed` failure row on Pipeline Health, so the Health page's
    pipeline-failures row and the failure watchdog #32 both carry it): the
    failing streak in (1); a final archive that failed twice; three runs in a
    row that did not reach their end (the execution ceiling, #70 -- lower
    `BULK_TIME_LIMIT_MS`); 60 runs or 24 hours; the script lock never free
    for two hours. The queue and every list are left as they were, and
    running "Finish what is owed…" again continues. Neon unreachable is not a
    stop: after one 20-minute wait the Neon steps are skipped and said so.
    **Stopping it yourself:** CDR Tools → Bulk Export → **Stop finishing what
    is owed**. A run in flight stops before its next date and emails what it
    did; between runs it closes at once. Nothing already done is undone, and
    an open bulk queue stays open for Resume or for the next "Finish…".
    **It yields to the daily import.** Each run holds the script lock for
    minutes at a time; a daily import that finds it held schedules its
    one-shot catch-up (ING-4), and while that catch-up is waiting the run
    pauses before its next date and waits 8 minutes (up to six times in a
    row) so the import goes first. The email says how often it waited.
    **Safety net:** every run first schedules a fallback trigger 45 minutes
    out, so a run the platform kills is continued rather than lost. Its state
    is engine state (`FINISH_OWED_STATE`, `FINISH_OWED_STOP`,
    `FINISH_OWED_TRIED`); do not set these by hand -- deleting
    `FINISH_OWED_TRIED` lets tried-out dates be tried again.
    **It replaces no tool.** Resume Bulk Processing, Process Batch Archive,
    Finish Neon copy, the mirror's Run now and Make a date whole all work as
    before and can take turns with it on the same queue. Walk Regression
    Scenario S77 after the push. Pinned by `tests/unit/finish-owed.test.js`.
107. **The `Run Ledger` tab -- which one-time repairs were run, and how they
    ended (RLG-1 / RLG-2, cycle 262 Expansion H3 / G3).** A one-time repair is
    run by hand once after a push, and until now nothing recorded that it
    ran: each project keeps its own Script Properties, and the dashboard
    cannot read another project's. cdr-import and cdr-report now append one
    row per APPLY run to the **`Run Ledger`** tab of the CDR Report workbook
    (`runLedger.js`, one identical file in both projects): Ran At (UTC) |
    Project | Tool | Outcome | Rows | Notes | Build Stamp. A preview / dry run
    records nothing. The tab is created on first use, kept to its seven
    columns and to its newest ~2,000 rows; do not keep notes in it.
    **What records:** `repairDialInHandOvers` / `repairUnprovenDialIns`
    (#104), `rewritePerCallAgentNames` (#72), `rebuildDirectCallHeldDates`
    (#90) -- cdr-import; `repairQcdViolationFlags` (#73) and the five DQE
    sheet repairs (`repairDqeSlotTimestamps`, `repairDqeAbandonedIds`,
    `repairDqeOldPstTimestampShift`, `repairDqeDuplicateMerge`,
    `repairDqeDateNormalize`) -- cdr-report; and every "Finish what is owed"
    session (#106), which records `started` when you click OK and `done` /
    `stopped` / `STOPPED` when it ends.
    **Outcomes:** `ok`; `partial` (it stopped at its time budget -- run it
    again); `no-op` (it returned without doing anything, e.g. a sheet it
    needs was missing); `FAILED` (it threw; the Notes hold the message).
    Notes carry counts and dates only: anything shaped like a phone number, a
    call id or a hash is blanked before it is written.
    **On the Health page (pipeline section):**
    - **"One-time repairs: last runs"** (`run-ledger`) watches the four the
      gap named -- #104, #72, #73, #90. OK when each has a clean last run;
      muted when some have no run on record (not a fault: a repair run BEFORE
      the push that added the ledger is simply not there, and the row says so
      rather than guess); WARN when a repair's LAST run was `FAILED` or
      `partial`, naming it. The hint lists each repair's last run and
      result, plus any other tool on record. **It shows the last run only.**
      Whether a repair must be run again after a later push is in its own
      item (#72: after a new alias override; #90: after a push that changes
      direct credit; #104: once, then never unless Health `dialin-party`
      counts rows again).
    - **"Finish what is owed: last run"** (`finish-owed`): running (a start
      with no end yet), finished, stopped by request, or WARN when it stopped
      needing you -- and WARN "stalled" when a start is more than 26 hours
      old with no end after it. A session ends itself within 24 hours and
      records its end, so that state means its closing run never happened;
      use Bulk Export -> Stop finishing what is owed, then start it again.
    **First entries:** after the push, run whichever of the four repairs its
    item says is still owed; the row moves from "no run on record yet" as
    each lands. `DIALIN_REPAIR_LAST(_RESULT)` in cdr-import's properties is
    still written (#104), but the ledger is now the record to read.
    **Two read-only tools sit beside it** (cdr-import, CDR Tools ->
    Diagnostics; both print dates and counts only and write nothing):
    - **"Dates a bulk archive wrote (CSR check)…"**
      (`listBulkArchivedCsrDates`, HPR-1): the dates whose CSR Transfer rows
      were last written by a bulk archive before a date you give -- the day
      you pushed BRS-7. Before that push a bulk archive could store a CSR
      agent's transfer count short, with no error; these are the dates worth
      re-importing (#56) if those figures matter. It reads the Build Ledger
      (#96), so it cannot see dates archived before the ledger recorded CSR
      rows, nor a bulk run of a single date.
    - **"Placed-and-handed-over calls per held tab"**
      (`countPlacedHandOvers`, HPR-2): how many such calls each held
      `Call_Legs` tab holds -- what import rules v2 / v3 (#104, CNH-3 / CNH-7)
      would file differently, to judge whether re-importing an older date for
      them is worth the run.
    Pinned by `tests/unit/run-ledger.test.js` and
    `tests/unit/history-probes.test.js`; Regression Scenario S78.

108. **RingCentral: receiving an export, and the API check (cutover batch R1,
    2026-12-28).** CDR Tools -> RingCentral, in cdr-import. Nothing here imports
    into the dashboard; the converter comes later
    (`.cycle/blocks/262-cutover-plan.md`).
    - **"Describe this export (read-only)"** (`diagnoseRingCentralExport`): File ->
      Import the Call Records export as a new sheet, stay on that tab, run it.
      It prints each kind of call with a count and the seconds of one example,
      the queue names recognized, and the company-side names it does not know.
      No number, call id or caller's name is printed; look over the "matching
      neither" list before sharing the text.
    - **"Keep this export (raw)…"** (`keepRingCentralExport`): files the same tab
      as one `RC_Calls_<date>` tab per finished day, as plain text. It refuses an
      export set to a zone ahead of Central when that puts a call in the future,
      and cells it cannot read; it cannot see every wrong zone, so check the
      report's time zone (Central Time, not a fixed UTC offset) and that each day
      is whole. It never overwrites a kept day. The prune (#43) leaves
      these tabs alone, so they count toward the workbook's cells (#62) until a
      later batch retires them. **From the first RingCentral day until the
      converter is live, do this for every day** -- it is what makes a late
      converter cost nothing.
    - **"Check API access (read-only)…"** (`probeRingCentralApi`): signs in, then
      reports names and extensions that differ from the roster, one day's call
      shapes, how many queue calls ended with no user on any leg, and whether
      RingCentral's totals are readable. It writes nothing and signs out. Users
      are counted by status, and a NotActivated user's name is checked against the
      roster before go-live. Sister-company calls (an extension RingCentral names
      `UDC…`) are left out and counted; fax-error calls are summed up as how many
      callers and how many numbers, never which.
    - **"Find test calls by date (read-only)…"** (`findRingCentralTestCalls`):
      reads the last N days (default 30, at most 60) and says, for each staged
      call the converter needs, FOUND with its dates or MISSING. Make only the
      MISSING ones. Hold hang-ups cannot be checked: the call log has no hold time.
    - **"Try the converter on a day (read-only)…"** (`previewRingCentralDay`,
      R2a): reads one day's call log, converts it in memory and prints counts:
      converted, left out (sister-company, fax, rejected), NOT converted by
      reason, per queue offered / answered / hung up, per person rung / answered
      / missed, and how the rows are written. It writes nothing. Staff and queue
      names are printed, never a caller. Look at "read as phone menus": a real
      department queue listed there is not recognized by this project yet.
      Figures are for the WHOLE day, so they are not the dashboard's work-hours
      figures. The call log cannot split ringing from talking, so talk time
      includes the ringing until the export's seconds are joined in.
    - **"How 8x8 writes a day (read-only)…"** (`describe8x8Day`): the same "how
      the rows are written" list for a real `Call_Legs_<date>` tab. Paste it back
      once: it settles assumptions A11-A13 of the migration plan (Section 8).
    **Set-up for the API check, once** (labels re-checked 2026-12-28 against
    RingCentral's guides through search; the live console was not seen):
    1. Sign in at developers.ringcentral.com with your own RingCentral admin
       login. If the console refuses you, your role lacks "Developer Portal
       Access": turn it on for the role in the Admin Portal.
    2. Console / Apps -> Create App -> REST API App. Auth: "JWT auth flow".
       Security: "This app is private and will only be callable using
       credentials from the same RingCentral account".
    3. App permissions: Read Accounts, Read Call Log, Analytics, and nothing
       else. Pick all three now: forum answers say a production app's
       permissions could not be added to later. If Analytics is refused or asks
       for a reason, go on without it: only the totals check (R4) uses it.
    4. Copy the PRODUCTION Client ID and Client Secret. The probe talks to
       platform.ringcentral.com only; sandbox values fail to sign in. If the app
       shows sandbox values only, it has to be moved ("graduated") to production
       first, which issues a NEW id and secret.
    5. Your name (top right) -> Credentials -> Create JWT: Production, "Only
       specific apps of my choice", add the Client ID from step 4. Copy the JWT
       at once; it may not be shown again.
    6. CDR Import workbook -> Extensions -> Apps Script -> Project Settings ->
       Script Properties: `RC_CLIENT_ID`, `RC_CLIENT_SECRET`, `RC_JWT`. Paste
       them nowhere else: the JWT signs in as you.
    7. Reload the workbook, then CDR Tools -> RingCentral -> Check API access.
    The app permission alone is not enough: the user behind the JWT also needs
    the matching role permissions (company call log, read extensions), which
    Super Admin should have. To cut access off, delete the JWT in the console.
    **Reading a failure:** SIGN-IN FAILED: sandbox values, values from two
    different apps, or a JWT not allowed for this app. "not readable -- HTTP 403
    InsufficientPermissions": the app lacks the permission it names. A 403 on the call log with
    the app permission present: the user's role.
    Pinned by `tests/unit/ringcentral-export.test.js`; Regression Scenario S81.
