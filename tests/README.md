# Regression test harness

**Fixture timezone (R46 / roadmap 1a).** `makeFakeSpreadsheet` DEFAULTS to the
live spreadsheet zone, `America/Mexico_City`, while the shim's script zone is
`America/Chicago` -- one hour apart from March to November. Leave it that way:
a date-cell writer or reader that confuses the two midnights fails on a SUMMER
fixture date and passes on a winter one, so date fixtures should sit between
March and October. Pass `timeZone: 'America/Chicago'` only with a
`// same-tz: <reason>` on the line (`cross-file-pins` enforces both rules).

**Host timezone (the OTHER TZ rule -- run the suite the way CI does).** The
note above is about the two zones the fixtures MODEL. This one is about the
zone the PROCESS runs in. Several suites assume process TZ == script TZ, which
is always true in Apps Script and is why `ci.yml` pins `TZ=America/Chicago`.
That assumption is deliberate: roadmap 1a rejected a UTC matrix leg because it
fails pins for the wrong reason. Measured across the offset range 2026-09-14:

| Host TZ | Result |
| --- | --- |
| `America/Chicago`, `UTC`, `Europe/London` | green |
| `America/Los_Angeles` | 3 failures (re-measured 2026-10-15) |
| `Asia/Tokyo`, `Pacific/Kiritimati` | 13-19 failures |

Every one of those failures is a fixture building `new Date(y, m-1, d)` and
comparing it against script-TZ-formatted output. None is a product defect. A
new assertion should not add to them: where a pin needs an exact calendar day
out of a `new Date(s)` parse, feed it an ABSOLUTE instant (a trailing `Z` or an
explicit offset) so the host cannot move it, and assert shape only on a bare
date string -- see the Batch 4 bare-number pin in `neon-write-mapping.test.js`.
`scripts/deploy.sh` runs its gate under `TZ=America/Chicago` for the same
reason: a red gate blocks the `clasp push` entirely, so the developer's locale
must not be what decides whether a deploy is allowed. **HT-1 (broad-scan
2026-10-01): `npm test` and `npm run ci` pin it too** (`TZ=${CI_TZ:-America/Chicago}`,
the same `CI_TZ` override deploy.sh honours), so the npm entry points are green
on any host; a bare `node --test` still runs in the host zone, which is how the
table above is measured. The R38 `force-delete-rows` pins (added after that
measurement) were red on a UTC host until their fixtures moved to NOON.

Node-based unit tests for the **Department Dashboard** Apps Script
code. Zero dependencies — uses Node's built-in `node:test` + `node:assert`
(Node ≥ 18; developed on Node 22). No `npm install` needed.

```bash
node --test          # from the repo root — runs everything under tests/
npm test             # same thing
node --test tests/unit/dept-config.test.js   # one file
```

A run prints a TAP summary; a non-zero exit code means a failure (wire it
into CI / a pre-push hook the same way `scripts/check-duplicated-files.sh`
is wired).

## Why a harness at all

The `.gs` files run in Google's Apps Script V8 runtime against globals
that don't exist in Node (`SpreadsheetApp`, `CacheService`, `Session`,
`Utilities`, …). Historically this repo had **no tests** — verification
was "deploy + manually walk the Regression Scenarios" (now in
`docs/regression-scenarios.md`, indexed from CLAUDE.md).

This harness loads the *real* production `.gs` files into a Node `vm`
context with mocked Apps Script globals, so the pure-logic functions
(parsing, date math, aggregation rules, validation, the config-override
accessors) can be exercised directly and regressions caught before a
deploy. It is **not** a full Apps Script emulator — see Limitations.

## Layout

```
tests/
  harness/
    formatDate.js   Intl-based shim for Utilities.formatDate (IANA-tz aware).
                    A Java-pattern TOKENIZER (HT-4): quoted literals honoured,
                    an unmodelled letter THROWS rather than passing through.
    fakeSheet.js    in-memory SpreadsheetApp fakes; supports a separate
                    { values, displays } grid so duration columns can
                    model getValue() ≠ getDisplayValue() (INV-02).
                    STRICT on purpose (F-5/F-6): getRange past
                    getMaxColumns THROWS like real Sheets (the REP-10
                    class -- set `_maxColumns` when a test wants a narrow
                    sheet), and setNumberFormat RECORDS onto
                    sheet._numberFormats so the plain-text coercion
                    protections are assertable. setValues is SHAPE-strict
                    (HT-2: rows x cols must match the range, every row, with
                    Sheets' own messages -- `assertSetValuesShape` is exported
                    for a suite's own range double) and a write updates a
                    fixture's display grid. Never loosen the fake to make a
                    fixture fit -- widen the fixture. Range.createTextFinder is
                    modelled (P11-S1): it searches DISPLAY text, substring and
                    case-insensitive unless matchEntireCell / matchCase say
                    otherwise, an entire-cell match does not trim, and each
                    findAll is counted on sheet._finderCalls.
    fixtures.js     DQE-row + DO NOT EDIT! roster grid builders
    shim.js         mock Apps Script globals + a `state` handle to drive them.
                    Models the platform LIMITS (HT-3/HT-5): cache keys > 250
                    chars and values > 100 KB throw (state.cacheLimitHits);
                    properties > 9 KB / a store > 500 KB throw; triggers are a
                    live set (state.triggers, 20-trigger cap); the script lock
                    has real held state (state.lockHeld, hasLock()).
    loadGas.js      loads .gs files into one vm context (shared global scope)
  unit/                       (the directory is canonical; every suite is
                               named somewhere in this map — ENFORCED by
                               claude-md-split.test.js, which fails on an
                               unlisted tests/unit/*.test.js — with full
                               rows for the representative examples and a
                               compact roll for the rest)
    util.test.js              Util.gs: formatting, month lists, insights, assertAdmin_
    data-parsing.test.js      Data.gs: rowDateIso_, parseExtensions_, parseHmsDisplay_, getDeptQueueExts_
    cache-key.test.js         Data.gs: hashAgents_ (INV-36)
    qcd-violation-rule.test.js QO-2: a QCD violation is 4.00% OR MORE -- cdr-import's qcdViolationFlag_ (integers, both writers) and cdr-report's date-gated repairQcdViolationFlags (preview, apply, idempotent Neon re-mirror)
    diagnostics-tools.test.js Diagnostics.gs: CH-1 -- the editor-run tools are public (the Run dropdown hides `_` names) and each refuses a non-admin before reading
    harness-strictness.test.js  the fakes' platform limits themselves (HT-2/3/4/5): setValues shape + display update, cache caps, formatDate tokens, triggers / lock / property limits; STH-1: an empty range, a duplicate tab name and an unknown workbook id throw; STH-2: fakeJdbc.js's 30 s statement limit, a swallowed refusal failing the file, and the sweep for no-op timeout doubles -- loosening a fake fails here
    deploy-tooling.test.js    scripts/: deploy.sh dir normalization + one dirtiness flag + STRICT_DEPLOY (DEP-2/3), the orphan check's placeholder shapes (DEP-4), bite.sh's EXIT trap (an earlier scan's DEP-1), CI on Node 22 (HT-6); broad-scan 2026-10-12: the sanitized build-stamp branch + copy-restoring trap (DEP-2) and the pinned playwright version everywhere (DEP-1); DEP-5: the version-limit check -- every clasp output shape, warn from 180, refuse at 200, never block on an unreadable count, and run before the gates and the push; SPEED-1..4: ci.mjs builds first then runs every asserting driver concurrently (drive-smoke as admin + manager shards, every drive-*.js on disk listed), the ci:ui skip for a sibling deploy and the harness-loads-only-dashboard warrant behind it, and the once-per-commit gate marker (run for real in a scratch repo: clean commit / zone / tools only, dirt or a new commit re-runs, records only after the gate passes); STH-3: a UI driver passes on its check count, not exit 0 (check-floor.js, a minimum on every STAGES entry, no skip recorded as a pass); STH-4: an empty clasp pull is SKIPPED, never clean, and the CI token is read-only with every job time-boxed; STH-7: the rendered-UI gate runs on a pinned day (tools/ui-harness/clock.js, in Node and first in every built page); STH-5: the lint job runs the F38 bite test
    workbook-memo.test.js     Config.gs: DL-7 per-execution openSpreadsheet_ + roster-block memo (one open + one roster read per execution, fresh objects, the appendRosterEntry_ bust, the harness execution boundary)
    dept-config.test.js       DeptConfig.gs: INV-54 override accessors + validators; CLN-6 the modal's "default" source note; DCD-1 Save all defaults (the plan, active rows written with the in-force values, an inactive row left alone, a refused row reported, one publish, admin-only)
    compute-summary.test.js   Data.gs: computeSummary_ — INV-02/04/05/23/53, S35 parity, E5 prior-window, summary v24 idle rows (an all-zero agent gets no My Department row, from the build or the queue split),
    individual-report.test.js IndividualReport.gs: INV-25 weighted ATT, INV-53 floaters, INV-26 exclude, auth
    individual-direct.test.js IndividualDirect.gs (IRD-1): gates, roster-only names, totals / trend fold, Neon vs sheet, what is not covered is said, no number leaves; client notes, default dates, preset restore (IRV)
    canonicalization.test.js  cdr-report/cdr-import buildDQEHistoricalData.js: INV-24/INV-46 + INV-16 cross-project
    pipeline-build.test.js    buildDQEHistoricalData end-to-end: INV-07 window legs, INV-08 TTT attribution, INV-20 PST→CST slots, INV-21 parentMap, dup guard
    digest-wow.test.js        Digest.gs: WoW "driver" narrative (#11) reusing INV-48 — gain/drop drivers, threshold, narrative HTML + escaping
    missed-report.test.js     MissedCallsReport.gs: RPT-1 slot-less abandoned parents + lost-detail flag, RPT-2 per-second FIFO parent-id pairing
    ingest-watchdog.test.js   IngestWatchdog.gs: OPS-1 confirmed-send episode arming, OPS-7 holiday skip + non-business-day staleness credit
    ...                       + 105 more (this file is the coverage map —
                              CLAUDE.md's Key-commands block deliberately
                              stopped enumerating suites in the 2026-08-20
                              trim pass): dal-cutover parity (+ the R40
                              per-execution sheet-DAL row memo: hit parity,
                              per-caller row ownership, key separation,
                              bounded retention), dqe-span-readers (CLN-1: the ext grid reads cols C..D only; R41: the
                              five readers that bypassed the DAL now share
                              dqeWindowRowSpan_ -- out-of-order/backfill rows,
                              span-vs-full-scan equivalence, the ALL-HISTORY
                              ext derivation that a naive span would shrink,
                              and the wide-read count), escalations
                              hardening (incl. ESC-C1..C4: a resolve-time
                              comment enters the thread before "resolved",
                              the gap preview / backfill share one predicate
                              behind the admin gate, the card's latest-three
                              comments SQL + renderer, the snapshot not storing
                              them, a single linked-copy delete moving its
                              comments to a survivor; ESC-R1: admin-only move of a
                              pending/in-progress escalation, the reassigned
                              trail row, the new-dept notice, and Edit no
                              longer writing the dept; ESC-L1: linked copies --
                              one row per dept sharing a group_id in one
                              commit, one email per manager set, the Move
                              guard, the badge's missing-column fallback;
                              ESC-L2: the group thread + its gate, edit sync,
                              link / soft-remove / delete-all-linked, every
                              write verb refusing a removed copy; ESC-L3:
                              restore to the prior status, Link/Move pointing
                              at Restore; ESC-G1: the source sweep that every
                              public write verb refuses a removed copy or is
                              a reasoned exemption; ESC-DDL/ESC-U1: the logged
                              column migration, the partial unique
                              (group_id, department) index, escSchemaVerdict_;
                              ESC-DDL2: every ADD COLUMN is in
                              ESC_REQUIRED_COLUMNS_),
                              neon-write chunking/mapping (incl.
                              IMP-4/5/6 replace/dedupe pins), qcd/insights
                              freezes, cache-version-sync (doc↔code
                              cache-pin drift), heatmap drill,
                              system-health (HDN-2 / F32: the client-issue beacon reserves its slot under the lock BEFORE the email goes out and does not hold the lock across the send; a failed send has still used its slot. OFB-2: the two Outage copy rows -- through-date, workdays behind the daily data, out-of-order, the last export run, cells against the cap, sheet-only; incl. the neon-storage row's
                              four branches: shared-conn read, unreachable
                              -> muted, throw -> warn, absent/fast/unconfigured
                              -> no row; PROPS-1: the Script Properties
                              500 KB store row -- UTF-8 bytes, chunk families,
                              80% warn, value-free; ESC-DDL: the esc-schema
                              row on the shared conn; G4: deploy-currency --
                              the stamp parser, newest-deploy-as-HEAD verdict,
                              deploy.sh's project_tree_hash_) + smoke-check, queue-report,
                              pipeline-watch, missed-slice,
                              inbound-qcd-parity, journey-fallback (the
                              call-path drill's sheet fallback: source
                              parity, both auth arms, miss reasons),
                              neon-conn-memo (the per-execution
                              unreachable memo; DL-3: the factory's
                              statement-timeout wrapper + its
                              forwarded-method sweep), inbound-calls /
                              outbound-calls (the two per-call captures:
                              builder gates + authoritative/P-1/hash pins,
                              NR-1: a refused write's reason reaches the
                              backfill FAILED entry + the daily failure row,
                              phone-shaped runs masked,
                              BRS-4: without HMAC_SECRET a force backfill that
                              cannot tell what is mirrored writes nothing,
                              plus the shared-leg-tree scoping: originator-
                              scoped `answered`, the abandon-leg fallback,
                              and the queue-leg originator identity;
                              NX-2: an outbound call whose CallRecording
                              leg 8x8 marks Incoming is outbound, not
                              inbound -- on the owner's 10/19 legs -- and a
                              real inbound call keeps its record;
                              IXT-1: transfers / consults to a PERSON on
                              the owner's 10/26 legs -- the Transfer To
                              link (consult up to the hand-over, the
                              colleague taking the caller), timing-only
                              attempts keyed on the answering agent's
                              extension (each callee its own event), the
                              ambiguous / outside-number / queue / late /
                              self-link exclusions, journey-only fields
                              unchanged, recording legs gone, the
                              diagnostic's fold; OXT-1: the same pass on an
                              outbound call -- the continuation's consult +
                              hand-over to the number dialled, attempts only
                              while connected, connected / talk / ring /
                              attempts unchanged, the time-since-connect
                              buckets, an agent on an inbound AND an outbound
                              call at once attached to neither (both
                              builders), a target named by one call of each
                              claimed by neither, a target named only by an
                              inbound call left alone, the OBX diagnostics'
                              keepTransferTargets build untouched; HOH-0: the
                              hung-up-on-hold diagnostic on the owner's 10/19
                              call -- the flag on the transferring agent's leg
                              then an answer is answeredAfter, the last
                              flagged leg decides, unanswered continuations,
                              no number in the line; HOH-0b: a warm transfer
                              followed through col P to the colleague's
                              hand-over (answeredAfter via the link), a
                              consult-only continuation stays final, chained
                              links without looping; NX-1 / NX-0 / NX-0b:
                              the "(caller)" / "(external number)" labels,
                              the outside-number legs sorted (duplicate,
                              carrier, alone, other number) and the alone
                              ones tested for click-to-dial; QF-1: a
                              queue listed before the agent it rang in the
                              same second, a stable partition inside one
                              second only),
                              ringcentral-calls (cutover batch R2a, NOT WIRED:
                              the call-log converter on the leg shapes of two
                              real days, then its rows through the REAL DQE,
                              QCD, inbound, outbound, direct and CDR Output
                              engines against hand counts; every unproven shape
                              refused by name; the two read-only menu tools),
                              ringcentral-export (cutover batch R1: a text call
                              id holding "e4" is kept by all three id readers,
                              the raw export is filed per day and never taken
                              for a Call_Legs tab, the export and API reports
                              print no caller and no credential),
                              ringcentral-adapter (the RingCentral cutover's
                              NOT-YET-WIRED Call Records -> 8x8 Raw Data
                              converter: its layout agrees with IC_COL /
                              DQE_C / MAX_COLS, columns found by header name,
                              Central -> Pacific wall time, the 8x8 cell
                              formats, the summary row skipped, bad cells
                              reported never guessed, the A1-A10 assumption
                              mappings, and that converted rows pass the
                              import's CAP-3 layout and PIPE-3 day checks;
                              docs/ringcentral-migration-plan.md),
                              abandoned-filter (AF-1: the "Filter abandoned
                              calls…" dialog -- every preset leaves EXACTLY its
                              old item's rows, the OLD engine run against a
                              recording fake filter, no-queue-name legs
                              included as it includes them; the generated
                              FORMULA evaluated by an independent Sheets-rules
                              evaluator on every dialog shape and window edge;
                              the on-tab check (afRunCheck_) end to end, CLEAN
                              / MISMATCH / INCONCLUSIVE; validation, the page's
                              server calls and no HTML injection),
                              callback-worklist (P11: the one page a caller's phone number can be shown on -- the list carries no number and leaves out callers handled late; a number is returned for one LISTED call only, proven against the stored caller_hash (wrong hash / no secret / no stored hash show nothing), with the audit row written first and an unlogged number never returned; who may ask (admins; managers only released + switched on + own department; the switch itself admin-only); the 40-an-hour per-person cap that fails closed; the candidates rule (incoming legs' outside numbers, never a recording leg) and its PARITY with cdr-import's buildInboundCallRecords_ + IC_COL + cdrHashPhone_; the read-only feasibility check logging counts only; setup() creating the log sheet; a source sweep that the client block and the server file store, export and log no number; P11-S1: a lookup SEARCHES the id columns (two finder calls) and reads the legs in one block, falls back to the trimming scan when the search finds nothing or throws, never matches a substring, binds the call id as a parameter, and the feasibility check reads the hashes once and each day's columns once),
                              status-signals (SIG-1/3/4/6/7/8/9, cycle 262 Batch
                              6: a lone skip date read as a Date cell and saved
                              as text, the same exception days on both sides of
                              the outbound vetting parity, a PARTIAL payload
                              failing the smoke check, no-recipients and
                              unassessed reasons in the alerts outcome, each
                              per-call reader's timeout recorded and captioned,
                              the Health sheets row against setup()'s own list;
                              SIG-2 is in neon-backup, SIG-5 in dqe-silence-watch)
                              manager-client-fixes (MFC-1..11, cycle 262 Batch 5:
                              the removed "Mark resolved" checkbox, the hidden
                              form row, the card-level escalation error line,
                              "Open report" by viewer, the brief dropped on a
                              failed run, the region toggle, the session flags
                              after a Health save, the kept re-send result, the
                              Overview snapshot's build / age / safe-paint
                              guards, and the IR comparison preview against
                              the SERVER's computePriorWindow_ per department)
                              transfer-retries (PNA-2: the journey prefilter admits both stored texts -- compact and jsonb's -- by a LIKE emulation; PNA-4: exception-day marks and their count over every case; TR-1: the dashboard's Transfer retries list -- PARITY with cdr-import's tfRetriesOfJourney_ over one journey corpus (and the same decline line), the sub-queue fold, newest-first cases filtered by the TRIED department with the callee + pair tallies and no number, the admin gate / date checks / 92-day cap / unknown department, one metered read of both tables prefiltered to journeys with a transfer and a missed ring, Neon down reading unavailable), transfer-filter (TR-0: a transfer retried in P3 (2026-11-13): the corpus gains six answered-then-redirected journeys, so the parity test covers the new `redirects` list in both copies; who took the call (the second person, the first after all, or nobody), a retry and a redirect on one call with the retry read as before, an outbound call's sender, the payload's separate list + ranking + department filter, the cdr-import fold's separate counts and TOTAL line, and the widened SQL prefilter. P10 (2026-11-16): the availability match (`trAvailMatch_`: the ring holds the attempt's time within 3 s, a record naming another caller is never ours, the sender's own beats an unnamed one, a tie is ambiguous, an answered record is a conflict), the per-case states with a date holding no record told apart from a ring not found, the ranking's free / on-a-call counts taken before the list cap with the payload unchanged when nothing is attached, the direct-call read (the cases' own date + person pairs, inbound internal, no hash or number, read-only), a failed read never costing the list, and the read-only check's gate, window and verdicts.
                              the same department -- one case per call per
                              department, an own-dept colleague / the same
                              person twice / an answered first attempt is no
                              retry, the quick-decline line and ring buckets,
                              sub-queue folding, the outbound sender, unknown
                              names skipped and counted, the grid pass with
                              its Cause / Last Leg Disposition census and no
                              number anywhere; XB-0: transfers that came back (CLN-5: an outside-party answer is ignored, not unrostered),
                              on the owner's 10/22 Sales -> CSR -> Sales call
                              -- sender / returner, a consult or a stayed
                              transfer is no bounce, came back unanswered,
                              two-roster agents and unmapped queues skipped
                              and counted, a hand-over IS a step, XB-0b's
                              two-roster placement (the ringing queue, else
                              the current department) and off-roster names
                              never a number, the
                              canonicalizer and case-insensitive queues, the
                              fold and the grid pass; the read-only transfer-shape
                              probe: queue vs direct transfers, the customer
                              link by the capture's own concurrency index,
                              queue deliveries never read as employees, the
                              R49 window, possible blind transfers, and a
                              report that prints no customer data; plus its
                              one-page dialog -- the structured payload, which
                              lists every call rather than a sample, the
                              page's own combining of a multi-tab range, the
                              server functions end to end against fake
                              workbooks, and the page's calls / no HTML
                              injection),
                              cdr-tools-menus (both pipeline projects' CDR Tools
                              menus: every item names a defined, public
                              function -- a typo'd string is invisible to lint;
                              the top level stays grouped; one menu per project;
                              cdr-import's retired tools stay editor-runnable;
                              cdr-report labels other surfaces quote stay put),
                              percall-agent-canon (PC-1: the ONE INV-24
                              canonicalizer shared by the DQE build and
                              the capture writers, capture-time rewrite
                              of agent names but never queue / masked /
                              IVR journey nodes, and the editor-run Neon
                              rewrite -- preview writes nothing, apply
                              binds exactly the mapped pairs),
                              sheet-space (R47: the workbook 10M-cell
                              cap -- the planner REFUSES rather than
                              truncating a named range, the vetted per-tab
                              bounds clear each tab's WIDEST WRITER reach
                              rather than its used range, and the Health
                              verdict's 80% threshold + most-reclaimable
                              callout; the deleteRows/deleteColumns call
                              itself is not harness-modelled),
                              sheet-repairs-merge,
                              manifest-scopes (T-7: each project's
                              appsscript.json declares EXACTLY the OAuth
                              scopes its service calls need -- derived from
                              the source, so a new DriveApp call without a
                              manifest edit fails here, not in production;
                              SEC-7: Drive READS map to drive.readonly and only
                              write methods require full drive;
                              dqe-report stays on auto-detection, frozen),
                              queue-split-sample (P-5: the SIXTH mirror of the
                              build's queueLegs gate driven against the REAL
                              build -- the early-family floor counts, the same
                              minute on a non-early queue does not, the R18e
                              ext-recovered leg lands, every agent reads OK,
                              and the self-check BITES on a flat floor),
                              sheet-repairs-backup (roadmap 1b: every bulk
                              repair apply snapshots the sheet into the
                              standing backup workbook BEFORE its first write
                              -- threshold, once-created workbook + stored id,
                              dated|label tab naming + same-minute suffix,
                              per-source prune, stale-id recreate, the
                              pre-repair values in the tab, previews and small
                              applies never back up, plus a source pin that
                              all five applies call it before writing),
                              historical-date-columns (Phase 0/0b: the
                              read-only date-column census over all five
                              historical sheets -- MIXED TYPE is detected
                              separately from disorder, because a mixed column
                              that has been sorted reads as non-decreasing
                              while being wrong; 0b adds per-type ISO ranges
                              and a per-type number-format histogram, with the
                              format read best-effort; Phase 1 pins the
                              text->Date repair: SHEET-TZ-midnight construction
                              (R46 -- on a Mexico City fixture against the
                              Chicago script TZ, the re-anchoring of the
                              shifted script-midnight shape, the census's
                              TZ-SPLIT flag, and the fake's spreadsheet-TZ
                              display rendering), idempotence, whole-run
                              refusal on a stray cell, no number-format writes
                              -- the writer side of Phase 1 is pinned in
                              pipeline-build; Batch 4 adds the per-instant
                              TZ-SPLIT memo pin and the shared-resolver
                              bare-serial refusal),
                              historical-sort (Phase 2 / roadmap Batch 4: the
                              nightly check-and-sort over the five historical
                              sheets -- flag-gated handler, one Pipeline
                              Health row per sheet under historicalSort:<label>,
                              a single-typed out-of-order sheet is sorted on
                              its own date column + re-checked + reported, a
                              MIXED-TYPE / TZ-SPLIT column is REFUSED with a
                              failure row and never sorted, the preview writes
                              nothing, a backfill *_RESUME pointer defers the
                              run without a read, a thrown check or sort costs
                              that sheet only, install arms the flag +
                              trigger and uninstall clears both; source pins
                              for the CDR Tools menu wiring and the bulk
                              path's sort-failure row under the same step
                              family -- the harness MODELS Range.sort since
                              this batch),
                              cache-warm-budget (the
                              O-4 whole-run budget), neon-backfill-resume
                              (T-8 fingerprinted resume pointers, tied to
                              the date window since CTL-3; CTL-2: the
                              fill-only backfills inline == bound and never
                              DO UPDATE; BU-1 the
                              DQE_UPSERT_UNTIL ceiling, the refusal when it
                              precedes the floor; BU-2 the inline write ==
                              the bound fallback value for value, 200-row
                              commits packed by size; + the
                              T-7 sanitizer-loss tally + the R33 zero-bind
                              phones-only refill, the R34 missing-parents
                              pass, the R35 inline parent upsert, the R37
                              stale-phantom prune), dept-config-neon /
                              raw-grid-day (ST2: rawGridDay_, the ONE
                              majority-date / stray rule -- ING-7 shape, ties,
                              undated rows -- and the sweep that every
                              stray-aware reader uses it),
                              parity-day (ST5: the shared day in
                              tests/harness/parityDay.js drives the build,
                              the drill, the split sample and the overlap
                              audit, which must all agree -- abandoned
                              columns, sentinel, two-queue call, a stray
                              sorted first),
                              dqe-before-after (FO-261-15: the re-import
                              backfill's per-date before/after report --
                              department totals, added / dropped agents, the
                              largest changes, new / gone dates, the window and
                              reachability refusals, read-only; FO-261-16: its
                              Direct twin over Direct Call History vs Neon
                              direct_call_history, per (agent, department) row,
                              incl. the Neon read's column mapping; BA-3: the
                              one-step runBackfillBeforeAfter stores one window
                              for both and runs both, blank reuses, an invalid
                              window or a non-admin runs nothing; FO-261-20:
                              no number reaches the logger, which Apps Script
                              would print as "609.0"),
                              config-neon-c3, parity-gate (ST3: parityGate_,
                              the one verdict every key-by-key flip gate
                              reaches -- duplicates, `compared`, empty =
                              INCONCLUSIVE -- plus the compare*Sources sweep),
                              caller-lookup (QF-1: both shapers list a queue
                              before its same-second first ring, and the
                              capture and display copies of that rule agree;
                              CLR-1: recordsThrough / recordsBehind on the
                              live path and the fallback, the screen's
                              coverage note and "last contact on record";
                              CLR-2: the raw Call_Legs read -- only dates with
                              no per-call row, judged by the call's own date,
                              no number / caller name / call id in a raw call,
                              column + time parity with cdr-import's IC_COL),
                              answer-targets
                              (R12-25/R23 display standards),
                              access-control-editor, neon-coverage
                              (BRS-8: the Call_Legs horizon is read from the
                              CDR Import workbook; unset / unopened are
                              said, never an empty list),
                              no-weekend-email (WKE-1: scheduled emails are
                              skipped or HELD to the next working day on a
                              weekend / company holiday; the sweep over every
                              engine that emails; cdr-import's quiet drain),
                              digest-freshness-gate (EGC-3: a missing day with later days on file defers, then sends naming the hole; R31/R32: every cadence
                              sends only once its window's last day exists
                              on the DQE source -- DEFERRED + one-shot retry
                              until the noon cutoff, which sends with the
                              callout; quiet-day note on the summary),
                              email-kit-v2 (R29: the notice family -- the
                              banded shell, tiles/steps/list/mono, the
                              `notice:` render hook, and the sweep that every
                              plain-text sender is styled),
                              app-email (HDN-2 / F32: the report-email throttle checks and records under the script lock and releases it, even on a refusal; a busy lock or one this execution already holds never blocks the send and is never released from under its holder. R28: the sendAppEmail_ chokepoint --
                              EML-2's separate [Copy] message To the admin
                              (never a BCC), EMAIL_BCC override/none, dedup,
                              a failed copy never failing the send, both
                              signatures, and the sweep that no .gs sends
                              mail directly; ENG-6: a malformed EMAIL_BCC
                              entry is dropped, never sent; the cdr-report
                              DCTR copy, sendReportAdminCopy_),
                              alerts-readiness (ENG-3: the daily alerts'
                              DQE-readiness gate -- DEFERRED + one-shot retry
                              until noon, a LATE outcome past it, the run
                              marker that stops a retry re-alerting, EMPTY
                              when every dept had no data),
                              neon-retention (R27: the storage-cap prune --
                              floored horizons above the coverage window,
                              the six ctid-batched steps, budget/skip/error
                              isolation, the flag-gated weekly handler; plus
                              the Health page's storage-by-table reading --
                              one json round trip over the public tables,
                              largest first -- and its pure verdict:
                              informational without NEON_STORAGE_CAP_MB,
                              warn at 80% with it, top 5 named; ENG-2: the
                              per-call steps HELD -- PARTIAL, not ok --
                              without a clean backup in 15 days, unless
                              NEON_RETENTION_WITHOUT_BACKUP=true),
                              neon-backup (EGC-1: the table queue rotates over
                              simulated runs, config tables first; EGC-2: a month
                              in parts reuses its unchanged windows; RO-1: a full Sheets workbook rolls
                              over to a new one and stays readable as an
                              archive; BO-1: a table the previous run
                              did not reach goes first; ENG-1: the closed-month rule,
                              driven through the REAL runNeonBackup_ over
                              an in-memory Drive -- a month is rewritten
                              until a run lands >= 3 days after it closed,
                              then frozen; a pre-fix month too old to
                              rewrite losslessly gets a .tail.jsonl of the
                              rows after its last row, never an overwrite;
                              NB-1: a week window whose MD5 in Neon matches
                              the existing file's text is kept, not
                              downloaded again -- only changed weeks are
                              fetched, the file stays byte-identical to a
                              full fetch, ENG-1 still holds with reuse on,
                              and a parts month, a timestamptz table or a
                              mismatched file is never reused),
                              ch4-split-snapshot (CH-4: getSystemHealth +
                              getCompanyOverview payloads pinned BYTE FOR
                              BYTE against tests/unit/snapshots/ch4-payloads.json
                              -- taken from the pre-split code -- across
                              seven Health states (every part, Neon down,
                              every probe throwing) and nine Overview
                              scenarios; the Overview half compares in
                              America/Chicago only; an intended change
                              regenerates it with UPDATE_SNAPSHOTS=1;
                              CH4_SNAP_FILE points a run at another golden,
                              e.g. a one-off UTC copy taken before a refactor; OFB-3: a multi-part month is written last part first, so a run that fails midway never stamps it final),
                              neon-backup-scrub (ESC-D8: a permanent
                              escalation delete rewrites every snapshot +
                              activity file without the deleted rows, in
                              both stores; an unreachable store or a closed
                              month not yet final QUEUES the id (never
                              stamps the month final short), the next
                              backup run retries and stays ok; the queue
                              cap; restore skips queued ids; the delete
                              calls it after commit + lock release),
                              html-include-structure (the whole-file
                              tag-wrap trap + the assembled-client pins),
                              queue-split (cols A..AH byte-identical +
                              the Phase-2 reader's four fail-open paths +
                              the S2-0 gate + the Phase-0 de-dup
                              inversion; QSV-1: a quiet window keeps its
                              narrowing only when every name seen is claimed
                              and the mapping is live -- in hand or by one
                              cached 28-day read; QSV-2: one verdict per
                              shown window, months for the rest, everything
                              rolled back with the shown one), subqueue-access, claude-md-split,
                              the two NEON-DOWN SHEET FALLBACKS
                              (heatmap-fallback: the mirrored bucketing +
                              two-arm dept attribution; direct-fallback:
                              source parity between the Neon path and the
                              sheet, which is the PRIMARY there),
                              first-ring-backfill (BF-1: the one-off
                              backfill of first_ring_seconds from the stored
                              journey -- the first leg naming the line
                              owner, unknown stays NULL, NULL-only writes,
                              date chunks, preview never writes),
                              inbound-email (SB-5e: the Inbound report
                              email shows the rang-out / voicemail part, one
                              EmailKit split bar whose cells are each part's
                              share, on hold / unanswered transfers labelled
                              as not parts, the stages company-wide only),
                              hold-hangup-label (HOH-1: an answered call's
                              chip reads "Hung up while on hold with
                              <agent>", the capture's holdHangup stamp
                              else the last answer by a person names the
                              step, only that path row is marked),
                              inbound-export (the "Inbound Calls" tab's
                              cols 16-17 + coercion guards feeding that
                              fallback, and FO-2's First Agent / First Ring
                              Sec at 23-24, the ring read via to_jsonb; OFB-1: a failed run still sorts, an out-of-order tab is re-sorted before the connect, per-date PENDING progress, on both tabs; OFB-5: empty columns right of the headers are dropped, a used one kept; CTL-1: a window is read a week at a time, oldest first, halved after a timeout, and a stopped run resumes; CTL-6: a failed table check is a failure, not "no table"), freshness-weekend (the OPS-7
                              weekend/holiday staleness credit the header
                              pill and Overview banner never had)
                              (index↔file sync + the size/bullet ratchets),
                              setup (INV-12), alert-recipients (EML-1: ALL managers opt-in only), answer-rate-formula (DD-2: the ANSWER_RATE_FORMULA switch, answerRatePct_, the probe, the bare-formula tripwire), insights-brief (UX-2: the ranked brief's pure colour rules lifted from script-8, the ranking, BR-4's one Team row (agents verdict + talk time, both sections mounted), TT-1's trend folded into it (a judged trend leads the text and sets the tier over the agents verdict), the --caution token sites, the admin-only container, and the server queue-wait verdict through the real QCD monthly buckets; G2: the default-target label + answerStdFor_'s isDefault + the Answer targets coverage split; G3: the pending-welcome bar wording; MD1: the Team row is amber when anyone is behind and green otherwise with the direction of change never read, the card pill shows only an improvement, the Agents head counts behind + on track, and a sweep that no visible "slipping" is left in the client), agent-day-labels (Step 2 1b: the agent panel's From / To labels -- a staff name only when exactly on a roster, the insurer join admin-only and best-effort, the dial-in line label, masked outside legs never named, the callback cue's latest-earlier-visible rule, and no number hash ever SELECTed), insights-partial-month (Step 1: a part-covered trend month on COUNT charts -- workday span, holidays, the data-end cut, a mid-month first month, the pace, the dashed/hollow/'(to date)' chart bits, and that rates never get marked), day-bars (Step 4: the team cards' day bars -- totals.daily over the roster agents only, opt-in for the My Department request, its per-agent map never serialized, the combined view's grand daily dropping every crossover repeat the totals drop so the bars sum to the tile, qcd.range.daily own-queue only with the weighted avg answer, and the client's workday / weekly bucketing; QV-1: the day quick view's card figures from the bars' own day sums with their tints, its gate being the day bars' own, the outbound column and the agent-day drill's outbound half behind obAllowed_, day bars only, two single-day reads, the store cleared on Refresh, and a modal never marked data-admin-only; QV-4: a week / month bar opens its first workday and the per-day model steps by day (no weekend or holiday, an exception day its own stop); QV-3: the loading states -- skeletons on a fresh open, frost when stepping relabelled for the day on screen, none for a held day, every outcome lifting the busy flag; QV-1b: the neighbour prefetch -- after the open day settles, the two neighbours only, through the same stores, the outbound days in the pop-up's own store -- since QV-2 both neighbours in ONE getDayQuickView request through one per-day store), day-quick-view (QV-2: getDayQuickView, the day quick view's ONE request -- the dept gate up front, ISO / deduped / at most 3 dates, the SEC-1 cap, each part the existing endpoint for exactly one day with the exception flag, outbound only when asked, a failing part reported per day while the others return, the inner usage rows suppressed with ONE dayView row and none for a prefetch, the suppress switch restored), brief-release (BRF-1, #100: who sees the Insights brief -- admins always, managers and View-as only once INSIGHTS_BRIEF_MANAGERS is on; the fail-closed reader, the admin-only locked Health switch, the envelope flag to admins + managers, the four client gates moving together (no data-admin-only, the headline hide rule, the trend shading), and the Default-target chip's manager wording), brief-accordion (QH1-QH4: the queue chart stacked above its table, where a violation date lands on the chart (the exact day, or its month with a day count), which queues fold into the "no calls" row and which leave the chart, the default view following the window and what counts as a saved choice; MD4: Queue health's own trend chart -- the dropdown without "Queue:" entries, the column-heading buttons, the row highlight, the view rules, the prefs self-heal, the document-level card handlers, By agent's daily points; MD3: the ONE trend chart -- the By agent reference line, the prefs carry-over, the markup; TT-1: no Trend row -- the Team row mounts the Trends fold first and opens it on Team total without writing the saved scope, and the two-row hand-off (second host, notes, claims) is gone; Step 3: the brief accordion's mount / restore / fold-store rules and its placement, the Outbound + Callbacks rows following obAllowed_ not the direction switch; DV-1: the four saved views (in / out / both / direct, else 'both'), the segmented picker, the agent panel's tbody per view, the Direct button's own admin gate; TDC-1: ONE getDirectCallReport shared by the Team Direct Calls panel and the Direct view, no lazy fold, skeleton + Retry; AT-1: the explainer in the table ⓘ with state notes kept visible; IC-1..IC-4: every "How this is counted" an ⓘ reading a hidden source at show time with its live ids inside, the side-by-side list buttons, the scope line in the tooltip and the Neon note kept, the Direct lines chevron, the brief rows' slide on a user toggle only; the Callbacks + Direct lines PRELOAD timing and one-fetch-per-window, and the agent panel's prefetch store -- join, sync serve, failure not kept, cap), alert-reasons (Step 5c: the admin-only alert reasons -- an agent below X% on EVERY one of N workdays (a day off or one good day clears them, TEAM_AVG_EXCLUDES out), one window read, the callbacks reason judging the previous workday's callers through the assessed day with the engine's own window, unavailable / partial days SKIPPED never fired, admins-only email with no caller number, `reason:<kind>:` log tags the drift chip and History skip, the outcome string's separate reasons segment, skip dates, and the admin-only rule save), notifications (Step 5a: the Notifications page -- the stricter-only rule and its run-time clamp, the manager layer inert and refused while NOTIFY_MANAGER_EDIT is off, a manager tightening only their own dept under the lock with a usage row, the engine logging and emailing the APPLIED threshold, the would-have-fired history's one window read + real-outcome join, the admin-only test send, the client sentence and the release flag reaching the envelope; Step 5b: per-dept coaching gates over the defaults, the coaching manager fields clamped stricter-only and saved all-or-nothing, flags judged under the dept's applied gates, the manager email preview + its held-for-admins recipients, and the Met / Rotated / Dismissed buttons; CO-1: the flat answer-% gate's save, sentence and team-mode clear, and Save all validating every department before one locked write), brief-thresholds-probe (UX-2: probeBriefThresholds' share / queue-wait / rate-swing maths, its window, the Total-Calls filter and the read-only run, Operator State #76), outbound-call-mix (owner 2026-10-21: probeOutboundCallMix's first-match buckets -- company line by the capture's own HMAC, a roster colleague in the path, the inbound twin, misdial, redial, external -- the capped samples, the agent list, bound agents, the read-only metered run, Operator State #79; OXT-1: a colleague appended from another call is not "colleague", nor the Agent Day To label), exception-days (#81: the Exception Days sheet reader -- ISO / spreadsheet-tz dates, ALL/blank/* departments, Active=FALSE parked -- its cache and last-good copy, the empty-list cache tag that leaves every key unchanged, applyExceptionDays_ removing in place with roster-only volume and one-department days scoped, computeSummary_'s meta.exceptionDays + totals.dailyExcluded, the admin-only include switch, the working-day walks and prior window, readQcdGrid_'s filter with displays/dates aligned and opts.raw, and the editor's admin gate, validation, one-row-per-date upsert, sheetSafeCell_, usage row and cache bust; alert-reasons + coaching carry the engine skips), exception-days-per-call (EXC-2, #81 phase 2: exceptionNotInSql_ -- '' with no exception day, all- vs one-department days, the company view's per-row department form, the include switch, SQL escaping -- the Inbound report's current + prior + transfer-tally clauses, the Direct Calls report's figure / DID-2 queries and its sheet fallback, an exception day not a "missing workday", the Overview outbound line's xd grouping and per-owner drop, the Overview direct line, My Department outbound's agents-under-one-dept rule with its SQL / sheet twins, and the call-level MARKS on Caller Lookup and the call path drill), outbound-transfers (owner 2026-10-23/26, OBX-1: on the owner's own 10/22 legs the capture leaves the warm-transfer continuation out (a call named in another call's Transfer To Call ID, a call's own queue leg ignored) and an outbound chain keeps only the original agent's call; diagnoseOutboundTransfers re-includes them, finds the number live on another call within the concurrent slack, and sorts the number-live-only calls into untracked hand-over (consult leg) / redial / duplicate dial / crossing call with the gap, a genuine callback left alone, whole numbers in the log, no number in the summary; OBX-2: a different employee's live outbound call to the same number is "colleague on the same number" (one that had just ended stays "other"), the injected insurer lookup flags B-only calls in the +digits hash space with per-kind counts and no number in rows or summary, a throwing lookup degrades to false, and ocInsurerLookup_ turns itself OFF with the reason when HMAC_SECRET or Neon is missing, Operator State #82),
                              client-correctness (broad-scan 2026-10-01 Batch 7: THEME keys exist (CL-1), per-day Insights deltas on unequal windows (CL-2), AC/DC save status survives the reload (CL-15), share/digest links carry their window into the dept controls (CL-17), the per-step boot guard (CL-18), sticky error toasts (CL-4), the heatmap error state (CL-6), View-as gates (CL-16), agent-app presets never anchor on today (CL-14), the IR Generate release (CL-7), the share-link copy (CL-5), the partial subscriber save (CL-22); Batch 8: escalation focus restore (CL-3, rendered in drive-admin), the remove/restore-dept in-flight guard (CL-21), the agent-app tabs pattern + history guard (CL-13, rendered in drive-agent), null-safe escapeHtml + the escaped alert status (CL-12), the #/dev hash via google.script.url (CL-19), the deleted dead helpers (CL-10), the qcd-hero-sub font + lang="en" (CL-8 / CL-11); broad-scan 2026-10-12 Batch 9: the agent app's use-strict position (CL-7), its live regions (UI-2), the inbound drill + agent-panel tab keys (UI-1, the panel rendered in drive-agentpanel), the agent app's last-good window + custom clamp + history Retry (CL-6, rendered in drive-agent); IXT-1: the Caller Lookup journey rows' consult / took-the-caller / voicemail labels, the chain skipping the consult, the end line at the hand-over's end),
                              client-lifecycle (broad-scan 2026-10-12 Batch 3, ids B3/CL-n: the latest data dates re-read while the tab is visible without moving the on-screen dates (CL-1), the agent panel's cached-day sequence claim (CL-2), the hidden-tab Overview auto-refresh park (CL-3), the no-ring prefetch signature checks (CL-4), the dept Export button + Insights busy flag released on a failed capture (CL-9), IR close/open invalidating an in-flight run (CL-10), the subscriber-only Alerts reload (CL-11), the Dept Config send-time dept + edit lock (CL-12), the stashed idle label on overlapping Update / Generate runs (CL-13), the IR focus-return chain (CL-14, rendered in drive-agentpanel), the Health UI-toggle token + kept ticks + visible load error (CL-15); out-of-order responses driven through a queued fake google.script.run; CL-5's month clamp lives in date-presets),
                              outbound-home (broad-scan 2026-10-12 Batch 3b, UX-1: the Outbound summary + Callbacks (+ Direct lines) sit under the outbound agent table and outside the Insights results, read the PAGE window via obSectionWindow_ rather than Insights' last result, no duplicate agent table, and the own-group label when the table above holds sub-queues; rendered in drive-outbound-e + drive-callbacks),
                              client-dead-ends (Batch 4 source pins: the refuse helpers, the Overview Retry block, the init date-snap guard, the SWR/last-good gates, the mutation in-flight guard, the admin-init Retry; Batch 9 pins: the group-head keypress, srtApply_'s aria-sort, the no-role=button-on-tr sweep, the tour / chart-tips focus traps, the named dialogs + live notices, the global :focus-visible ring + no-outline:none sweep, the on-fill tokens, the print hides, the markup-level a11y fixes; DK-1: the dark-mode date-picker icon is never inverted -- color-scheme: dark already lightens it; CA-1 / CA-2: every Insights run is agent-free against the preceding period, no saved/shared selection or comparison comes back, no comparison control),
                              exec-ceiling-probe (P-3: the measured execution ceiling's pure verdict + the two property-tunable, bounded time budgets),
                              reader-contracts (cycle 261 E2, ST2 first slice: the READER-CONTRACT REGISTRY -- every report entry point that caps a window or reads per-call data / the stored journey declares its cap, exception-day handling, the admin include switch, its journey-horizon handling and its cache tier; the code reachable from it in its own file is checked against each line, a new uncontracted entry point and a contract for a removed one both fail, and a self-test shows the checker catches an overstated contract),
                              build-ledger (cycle 261 E3, ST3: the per-date BUILD LEDGER -- recordBuildLedger_ creates the `Build Ledger` tab trimmed to six plain-text columns, appends one row per rebuilt (date, output) and grows a full grid before writing, refuses an impossible date or unknown output, never throws, opens the target workbook for the per-call writers; the four hooks -- a DQE build records once and a dup-guard re-run records nothing, Direct only when it wrote rows, inbound / outbound only after a Neon write, with the expected or single derived date; the Health register -- the latest row per (date, output) decides, only a rule's own outputs are listed, the baseline lists nothing, the row's muted / ok / warn states; the pin: BUILD_LEDGER_RULES_VERSION_ equals the newest IMPORT_RULE_CHANGES_ version, versions contiguous from 1, outputs and tab name shared; FO-261-12: a daily QCD write records its date (an empty CSR rebuild nothing), the bulk batch archive one row per date per sheet it wrote with the right count and never a deduped date, and a committed direct_calls rebuild DirectCalls, a quiet day included; BRS-9 (cycle 262): a DQE date after the ledger's first write with no DQE ledger row is named and turns the row to warn -- the earliest WRITE, not the earliest date, is the ledger's start, and with no DQE reader in scope nothing is claimed),
                              release-readiness (cycle 261 E4, ST4: the Health page's Release readiness section -- one row per held manager surface (#63 outbound views, #98 Direct Calls data, #77 alert layer, #48 coaching, #95 callback numbers); ok = released and sound or held and ready, muted = held with the next step, warn = a switch on while a precondition fails; outbound ready only on a recent ok parity, vetting irrelevant once released; coaching ready only after a clean armed run; every #95 term checked and the callback switch on before #63 warns; the section reads the recorded verdicts, the trigger map and the log sheet and never runs a probe or writes),
                              split-multi-day (cycle 261 SPL-1: the multi-day 8x8 sheet split into daily Call_Legs tabs -- each call on its EARLIEST leg's date (out-of-order rows included), undated rows counted and left out; a weekday at either END under half the median weekday held back (weekends and mid-week never), written only when typed in; numbers keep their value and every other cell its displayed text; a day whose tab exists is compared (identical / differing cell / missing / extra) and never overwritten; the CAP-3 layout refusal; a sheet in another spreadsheet read by its link and only read; 30-day prune holds and SPLIT_TABS_CREATED recorded; Bulk Export queued for exactly the written dates, never over a queue in progress; the cleanup removes a split tab only after a DQE ledger row later than the split, clears its hold, never touches other tabs, and removes nothing with no ledger; FO-261-14: the nightly prune applies that rule to a split tab once its hold ends -- removed when rebuilt, kept and named when not or with no ledger, never the per-call / Direct catch-up or the owed-capture read -- while an ordinary over-age tab keeps the OFB-4 last check; SPL-2: a write that times out stops the run with the days not attempted named, the tab already written held and recorded and no Bulk Export offered; the re-run leaves its complete tab alone, queues it with the rest, rewrites its own part-written tab and only compares one it did not write; rows written in blocks with a flush each; the time budget stops after the first day; the shared tab write returns a failed outcome instead of throwing; BRS-2: the nightly prune keeps a tab still queued for the bulk Neon copy and fails the row when that queue cannot be read; BRS-10 (cycle 262): the hand-run split-tab removal keeps a tab still queued for the bulk Neon copy and removes NOTHING when that queue cannot be read),
                              direct-dial-report (DDR-1: one month of the dashboard's Direct Calls CSV, dumped into a scratch spreadsheet, becomes one column of the owner's report -- per agent IB ext answered + IB ext missed (free) + IB ext missed (busy); columns found by header name (a moved column still reads, a missing one refused); an agent listed twice summed; the month from the period line, asked when the header was pasted alone; two months refused; part of a month, a clamped end, missing workdays and a one-department CSV shown first and written only on Yes; month headers read in every shape incl. a typed "Jan 26" Sheets made a date; a new month column appended with a plain-text header; a formula cell and a Total row never written; 0 for a listed agent only from an all-departments CSV; an off-list agent with calls offered and added below the list; the report spreadsheet remembered in DIRECT_DIAL_REPORT_DEST; a fit pin that the dashboard's Direct Calls CSV still writes every line and column it reads, Operator State #102),
                              queue-split-talk-probe (cycle 261 F41-0: the DQE build's read-only probe mode returns each agent's in-window legs + own talk per call and writes nothing -- not the DQE sheet (its duplicate guard skipped for an already-built date), not Pipeline Health, not the ledger, not Neon; the comparison moves an overflow call's talk to the answering queue, keeps an unanswered call's, and aggregates per queue; diagnoseQueueSplitTalk end to end over a held Call_Legs tab, writing nothing),
                              rebuild-report-truth (broad-scan 2026-11-09 Batch 1, the RB family: RB-1 a bulk date whose DQE rebuild failed is reported ❌ and logged under the failure-only `bulkBackfill:DQE-guard` step, driven through the real processBulkQueue + buildDQEHistoricalData; RB-7 the honest completion tally, the bulk run kept open when the final archive fails, and the standalone archive clearing the Health row; RB-5 a resumed batch archive re-mirrors already-archived dates from the SHEET rows, with the gap row on an unreachable Neon; RB-2 runDirectCallBuild builds the day most rows are on, so a D-1 carry-over first row no longer overwrites D-1; RB-3 Make a date whole writes through the daily path, never the Pending Archive queue; RB-4 the QCD force-loss guard counts rows that carry a call, against the real calcQcdReport's 48-row output; RB-6 a reordered CSR header keeps the date's existing rows because the check runs before the force-delete; WK-1 a date whose existing QCD rows carry no call (a weekend) does not arm the QCD loss guard, counted before the delete, and an unreadable count keeps it armed; BA-1 the batch archive rebuilds Month / Week from the row's date, so a Month cell Sheets coerced to a Date never reaches Neon's varchar(20) month_year or the history sheets; BA-2 Pending Archive is cleared and a finished run closed BEFORE the history sheets are sorted, the bulk queue sorts only after closing its run, and a spent deadline starts no sort and logs a historicalSort:<label> failure row per sheet; BRS-7 (cycle 262): every bulk archive COUNT comes from the stored value -- a CSR / CDR / QCD count under a leftover duration, date, thousands or percent format still archives, a Date goes back to its serial in the sheet TZ -- and the queue write resets formats on its exact range first while the archive's clear takes formats with the content),
                              capture-rules (broad-scan 2026-11-09 Batch 2, the CAP family: CAP-1 an outbound call whose CallRecording leg is marked Incoming stays a Direct outbound call, with inboundCalls.js loaded so the shared icIsCallerIncoming_ test is the one that runs; CAP-4 a missed direct call is missed_busy only when every ring of its root call found the agent busy; CAP-6 the dial-in reading uses the build's own non-enumerable resolveLeg; CAP-2 a roster or alias read that throws is retried once, then the day builds and logs the failure-only `buildDQE:roster` step, through the real buildDQEHistoricalData; CAP-7 a throwing post-write sort leaves the rows, the mirror and the success row in place under a failure-only `buildDQE:sort` row; CAP-3 sourceLayoutProblem_'s presence rules and the refusal before the Raw Data rewrite and the force-delete; CAP-5 a per-call backfill stopped by an unreachable Neon logs failure while a time-budget stop stays a success; F40 (cycle 261) the CDR Historical metrics engine credits an agent by roster name and by every roster extension; BRS-3 a failed roster / alias read in the per-call writers logs one failure-only `perCall:roster` row per execution),
                              same-day-any-window (ST1, cycle 262: one day's
                              figure is the same read alone or inside any
                              longer window, on every DQE reader, from the
                              sheet and the Neon branch, against figures taken
                              from the fixture -- queues renamed and call ids
                              changing format mid-window, quiet days, a
                              crossover agent, exception days; the UNMAPPED
                              rename is pinned as the one flagged exception;
                              a new DQE reader fails until it is driven or
                              exempt with a reason),
                              work-window-pill (G5: the My Department work
                              window per department -- standard / early / both
                              from the mapped queues, the viewer's own
                              departments only; WWP-2: it is the table's ⓘ
                              text, the pill is gone),
                              manager-numbers (QSV-5: the mixed-basis signal on My Department / IR / Insights and the note's wording; QSV-1..3, cycle 262: the quiet-day repro through getDepartmentSummary -- a day alone equals the day inside a week; the prior window's own verdict across a renamed queue; the picker's Active group on narrowed figures, both read sources -- plus broad-scan 2026-11-09 Batch 3, the NUM family: NUM-1 CSR transfer figures leave out exception days; NUM-2 the Insights key separates an agent-free run from a whole-roster pick; NUM-3 a department's callback figures match its Callbacks-by-department row -- the engine sees other teams' attempts, obEpMineOnly_ keeps the dept's own episodes, SQL + sheet twin; NUM-4 one Overview tile takes one queue-split verdict, verdictFromIso; NUM-5 the Transfer retries filter folds a sub-queue; NUM-6 the Overview note when the latest day is an exception day, the client functions run in a vm; NUM-7 / NUM-8 the combined view's crossover de-dup with a one-dept exception day and with an unmapped sub-queue; NUM-9 the outbound-only agent day; NUM-10 the Direct tab's ordered read and its summary bound),
                              company-holidays-editor (HOL-1: the suggested dates over 30 years -- a weekend New Year's / July 4 / Christmas to the FOLLOWING Monday, Thanksgiving's pair -- what comes ticked and what is already listed; the editor's admin gate, all-or-nothing add, text-pinned dates, row + dates check before any change, unreadable rows named, the older property list flagged),
                              exception-days-engines (broad-scan 2026-11-09 Batch 4, the EXD family: EXD-1 a sweep that every excMarkText_ use in markup is escaped; EXD-2 the admin include switch through the REAL resolver, end to end on My Department, the no-bare-resolveUser_ sweep and the editor's audit rows; EXD-3 the queue report poll's EXCEPTION-DAY outcome, its preview / manual wording and the digest's exception-day note; EXD-4 the agent-low reason's no-data day and duplicate-row fold, and the rule History's exception-day verdict with its client rendering; EXD-5 reportSig_ and the outbound view key carry the include switch),
                              exception-days-rest (broad-scan cycle 260 expansion E1 / G1, EXC-3: an episode whose FIRST attempt fell on an exception day leaves the callback figures and the per-day series while a dial placed on that day still answers an earlier caller; a one-department day leaves that department's view and not the company's; the raw counts drop the day in the SQL and in the sheet twin while the event rows keep it for the engine; the direct-line figures in both sources; source pins for the insurer daily drill and the two drill lists (the alert reason's shared fetcher stays unfiltered); the email note's wording against the client's, its escaping, and its presence in the five report emails; the client's part-of-page note and the include switch on the three inbound drill calls -- the heatmap's own cases are in heatmap-fallback; FO-261-9: the outbound report, its drills and the department-day abandons drill read the admin include switch before their cache key, excReqPage_ sends it everywhere but the Overview with excPageKey_ on every memo key, emails and the queue report stay excluded),
                              panel-direct-tab (follow-up plan 2026-11-13, P1 + P2: the agent panel Direct list's pure helpers run as written -- a call placed to an outside number leaves the list, the direction and outcome-group filter, a stable sort with missing values last either way; the "instant" ring helper; source pins for the Direction wording, the tab and quick-view counts, the neutral Call ID chip rule and its two neutral callers, the yellow busy segment at every draw site while the soft red keeps its other meanings, the Missed Calls strip without the date, the pinned Transfer retries header, and Outlier Fix's batch Not-an-agent path with its chunk held at or under the server's cap),
                              team-direct-card (follow-up plan 2026-11-13, P4: the Team Direct Calls card's state functions run as written against a fake DOM -- the loader before the first window is known and from the page's own request, the last figures kept under a frost while a new range or a Refresh loads, never another department's figures, an error never dressed with old figures, a failed page load stopping the wait, a non-admin never armed -- plus pins for the refresh() arm / onError disarm wiring, the side-column rule that stops Team Rings collapsing under the card, the fixed-column table, and the one-headline one-bar card form; and the P4 follow-ons: whole percents computed from the counts, the Direct view keeping its rows on the card's rule, Team Rings and Team Outbound frosting with the page without the pre-paint clearing it, and the per-panel fold control with a garbled or blocked store),
                              custodial-dept (follow-up plan 2026-11-13, P5: the custodial roster column `Other` -- an exact-match list, every entry hidden from the Overview and out of the company aggregate, the hidden list spelled out rather than concatenated across files, the coaching scan and gates list never reading it, and cache warming skipping it in every phase),
                              partial-days (follow-up plan 2026-11-13, P7: the Partial Days list -- a row needs an ISO date, an agent and a credit below 1; the cache tag empty with no marks and blind to the reason; creditedDays_ and the dash below one credited day; computeSummary_ crediting the divisor while every count, total and rate stays put, the team pair crediting teammates, the combined view's crossover subtraction on credited days; outbound / day through the SQL and its sheet twin; the agent app's own line with no dated marks; the editor's admin gate, validation, one row per date + agent, usage row and cache bust; setup() creating the sheet),
                              team-per-day (follow-up plan 2026-11-13, P8: the Individual Report and Insights compare volume with the team per credited day -- IR cards' days + perDay and teamAvg.perDay over credited agent-days, nothing that existed moving, a marked day credited for the agent and the team, the team-average excludes out of the agent-days, null under one credited day, the volume sentences per day worked, the empty shapes; Insights cards' days and teamAvgBasis.agentDays; the client's pure helpers run as written -- perDayOf_, the days line, insTeamPerDay_, the per-day chip and IR badge -- and the wiring of each surface with its window fallback; an agent's own vs-prior per credited day -- IR priorDays + priorPerDay, Insights daysPrior with the delta blocks untouched, creditedPair_ / creditedDeltaPct_, the classifier fed by the card -- and the exempt wiring: no team chip, markers or gap bar, one team basis for the % marker),
                              partial-day-suggestions (follow-up plan 2026-11-13, P9: suggestions of likely partial days -- the share a span implies against the agent's own MEDIAN day, the history and usual-day floors, a day with any row never suggested, weekends / exception days out, the cap; getPartialDaySuggestions admin-only and read-only, the three sources merged per agent-day, names bound as one JSON parameter and never SQL text, the journey guard, a missing direct-call table tolerated, an unreachable database reported not guessed, both reads metered; dismissPartialDaySuggestion's gate and validation, a dismissal as a Credit-1 row that moves no figure and no cache key, a mark left alone, un-dismiss and mark-in-place; the client's open-suggestions filter and summary line; mark-all: savePartialDays' gate, all-or-nothing validation, in-place update of a reviewed or marked day, and the client asking before ONE request),
                              engine-runs (broad-scan 2026-11-09 Batch 5, the RUN family: RUN-1 the callbacks alert reason over the REAL episode engine with only the SQL fetch faked -- a repeat caller is a miss once the calls are loaded, an unloaded day stays unjudged; RUN-2 an unchecked reason makes the run INCONCLUSIVE; RUN-4 the run marker and interim outcome land before the reasons, through the real core run and the daily trigger; RUN-5 the digest's WARN when its subscriber list fell back to the sheet under CONFIG_SOURCE=neon; RUN-7 the queue report claim is released only by its owner. The coaching halves of RUN-2 / RUN-6 are in coaching.test.js, RUN-3 in qcd-report.test.js, RUN-8 in smoke-check.test.js),
                              gate-cache-anchors (broad-scan 2026-11-09 Batch 6, the GCA family, + the Batch 5 follow-ons RUN-9..11: GCA-3 the Overview blob's ten-minute tier when Neon is configured and the tile-line read came back short; GCA-6 a daily alert run that sent drops the Overview blob; GCA-8 the three over-size cache skips are logged, with the all-department report driven; RUN-10 the Alert Config / Dept Config sheet-fallback flags under CONFIG_SOURCE=neon and the WARN outcome; RUN-11 the queue report claim released under the script lock. Beside their fixtures: GCA-1 / GCA-2 / GCA-5 in outbound-report.test.js -- the vetting check's like-for-like population, the outbound cache tier, the by-department strip; GCA-4 in inbound-qcd-parity.test.js; GCA-7 in direct-fallback.test.js; RUN-9 in engine-runs.test.js; RUN-10's Health row in system-health.test.js. The harness records each cache put's TTL in state.cacheTtls),
                              client-reloads (broad-scan 2026-11-09 Batch 8, the CCX family: CCX-1 escalation drafts captured before the list is emptied, restored after the render with their form re-opened and Save re-armed, a just-saved field not carried, a superseded load keeping them; CCX-2 the deep-link gate -- a dept-page link waits for the latest-date read, the boot does not load the page twice, a read that never answers stops holding it, the dept and window primed before the swap, one Insights roster request per (dept, window) in flight; CCX-3 Refresh dropping the five newer section stores plus the tripwire for a new one; CCX-4 a partly-failed quick-view day served but not kept, with a Retry; CCX-5 the null Team Direct Calls reply, the activity error's reason, the exception-day removal guard, the agent Home Retry; CCX-6 the Callbacks Retry; CCX-7 the Health backup probe failure; CCX-8 link dates dropped by pair when not real dates in order, and the inert group rows' cursor),
                              keyboard-focus (broad-scan 2026-11-10 Batch 9, the KBF family: KBF-2 `returnFocusTo_` run against fake elements -- the opener, else its menu's trigger, else the page title -- and a sweep that no `closeModal` calls `btn.focus()`; KBF-4 `popoverClose_` returning focus only while it is still inside, and both edit popovers routed through the helpers; KBF-1 `inClosedFold` on a fake fold chain plus the trap's selector list; KBF-3 the half-hour picker's wiring with UD-4's `tabindex=-1` links still in place; KBF-5 `aria-pressed` written wherever the four chip groups write their selected class; KBF-6 `glossMakeFocusable_` on plain / sortable / nested labels and every `.side-hint-i` carrying `.gloss` + `tabindex`),
                              names-print-narrow (broad-scan 2026-11-10 Batch 10, the NPS family: NPS-1 the print hook run against fake modals -- the top open modal marked and unmarked, Help over a report, no modal, the scripted prints left alone -- plus the print rules that hide the page behind and un-cap the panel; NPS-2 the 820 px table-scroller rule and the phone padding placed AFTER the rules it overrides; NPS-3 a sweep that every `<canvas>` is a named image, the three My Department tables named and scoped; NPS-4 a sweep that every `-status` / `-error` / `-loading` / `-loader` element in dashboard.html is a live region; NPS-5 the stylesheet's generated tier words equal to the script's, the pass adding no text to the page, the clip not absolutely positioned, and `applyBenchTierTitle_` on fake tinted cells -- a title once, a changed tier followed, a builder's own title kept; NPS-6 the on-fill tokens in the light, dark and print blocks and a sweep that no `.ob-seg-*` rule hardcodes its text colour),
                              orphan-sister-company (OF-1: a name seen ONLY on a sister company's queue ext 782 / UDC_A_Q_Main is left off the Outlier Fix list and the Overview nag; one also seen on our queue -- another day or the same row -- or with no extension stays; on an unlisted direct extension they stay off, on one our roster lists they are listed; the init's `sisterHidden` count + queue label; the `orphanFix:init:v2` key),
                              orphan-direct-line (DCA-6: a new hire on a former employee's extension reaches the orphan check -- the REAL Direct build's note parsed by the REAL dashboard reader, the tag equal on both sides, the three Direct success rows ending with it; the newest row per date winning so a re-import clears it; other steps / failures / old dates / bad tails skipped; computeOrphans_ listing a direct-line-only person with her own extension, dropping her once rostered or aliased, merging with a queue orphan, and surviving an empty DQE window or a missing Pipeline Health sheet; the modal's note + pre-filled extension and the nag's ranking; DCA-7: a person on an extension NO roster lists named by the real build with nobody's credit moved, the two kinds capped apart and a cut list saying how many it left off, those people listed last and flagged, and `setOrphanIgnored` -- admin gate, validation, the Orphan Fix Log row, restore, a full list refusing -- hiding only that kind of entry),
                              pending-imports (ING-4: every unprocessed Call_Legs sheet imported oldest-first, the ALREADY-IN-HISTORY memo, the out-of-budget + lock-skip one-shot catch-up, PIPE-7: the per-call catch-up for an already-imported date and its pending-while-Neon-is-down ledger; G1: makeDateWhole's per-date ledger, what it owes, the non-force ignoreLastSheets import, the un-park on whole, the tab-gone report),
                              cdr-import-prop-registry / cdr-report-prop-registry (the sibling projects' Script Property registries, swept two ways like prop-registry),
                              cdr-report-neon-timeout (CR-6: getNeonConn()'s statement-timeout wrapper + the forwarded-method sweep; the dashboard twin is in neon-conn-memo, DL-3),
                              neon-egress-coverage (OD-3: every dashboard Neon read is metered by neonNoteEgress_ or is a listed scalar probe),
                              agent-role / agent-home (the deny wall +
                              the no-teammate-identity payload pin; Batch 9:
                              the wait-join cut-off date in meta, SEC-4, and
                              agentWorkWindow_, CL-8; G3: the staged-agent
                              pending-welcome list and its bulk send; IXT-1:
                              the wait join skips transfer:true events),
                              company-overview (getCompanyOverview
                              end-to-end: crossover partition, no
                              cross-dept leak, all-queue hero invariance),
                              trend-window, qcd-report (F-15/F-36; CLN-2 the slowest-dept budget projection, CLN-3 stubs restored never deleted),
                              neon-mirror tail/IMP-11,
                              qcd-sidebar-parity (PNA-1: the roster-canonical
                              csr_team key -- variant spellings give the same
                              QCD output and the same sidebar rows, the two
                              keyer copies are byte-identical; the Extraction Sidebar and
                              calcQcdReport driven from ONE fixture — the
                              behavioral F1 guard; loads BOTH sibling
                              projects in separate harnesses; + the row-34
                              total-row refusal and the previewRow34Overlap
                              probe pinned against the pipeline's own cells),
                              qcd-dqe-diagnostic (the QCD-vs-DQE
                              reconciliation tool: the SAME one-fixture
                              discipline -- the real calcQcdReport and the
                              tool's mirror must agree on rows 35/36/37
                              col D -- plus source pins on the two pieces
                              copied out of buildDQEHistoricalData, the
                              gate-attribution order (the queue gate is
                              named ahead of the window gate, or an
                              operator is sent to the wrong place), and
                              that every CSR-block leg is attributed
                              exactly once, and the PARENT JOIN that separates
                              a leg-count difference from an under-credited
                              agent -- sameAgent / otherAgent / nobody, with
                              the root-leg `N/A` keying pinned, since keying it
                              blank would manufacture an under-crediting
                              finding out of every root leg), the orphan
                              cross-reference (Raw Data identity fields, the
                              sibling legs on the same call -- a ring tree is a
                              gate question, no siblings is a dangling
                              reference -- and that an orphan never lists
                              ITSELF as its own sibling, which would report a
                              dangling call as connected), and the log PHI
                              shaping, and the no-DQE-leg CAUSE tally (window
                              before direction, or a deliberate work-window
                              decision reads as a content finding). Its fixture
                              models the real shared-call-id shape -- giving
                              each leg its own call id once hid a live
                              sibling-matching bug. Also the WORK-WINDOW EDGE
                              CENSUS (Op State #67): half-open bucket
                              boundaries, per-queue rung/missed/answered, the
                              cross-day merge, and -- the reason it exists --
                              that a leg with no queue name is SPLIT by whether
                              it is a finding -- ~85% of a grid is simply not a
                              queue leg, and reporting that as one number buried
                              the two shapes that mean a queue-delivered leg
                              lost its name,
                              escalations-snapshot (the E2 outage cache, incl. the ESC-S1 offline threads),
                              coaching (gates + the F-e delivery: diff/txn/
                              email gating/race-safe close; CO-1: the flat answer-% gate; CO-2: the email flag table),
                              outbound-report (OXT-1: the ring probes skip
                              appended transfer events; the Batch G callback report:
                              vetting gate, SQL property pins, roster
                              attribution, getOutboundUncalled, and
                              probeOutboundAnswerQuality -- the two pure
                              detectors gate by gate, with most of the
                              effort on the REFUSALS: a probe that only
                              knows how to say yes carries no information --
                              and probeOutboundInstantConnects, whose pins
                              guard the DANGEROUS DEFAULTS: a missing
                              journey must read as null not zero, zero
                              samples must not read as "genuinely instant",
                              and the mixed case must refuse rather than
                              average two opposite remedies; the multi-modal
                              BAND fallback and its band-impure precision
                              gate; and the Step 1b review audit --
                              sampleOutboundCallsForReview's BLINDING (no
                              ring/talk on the worksheet, tokens assigned
                              after the shuffle, pinned against a
                              deterministic shuffle), the ring bands TILING
                              0..inf with no gap, no caller identity emitted,
                              and scoreOutboundReviewSample's Wilson-interval
                              verdict, partial findings on partial labels,
                              and voicemail+ivr as NOT-REACHED, rows-to-
                              decide (it says when listening CANNOT settle
                              a share) and the talk-time comparison (header-
                              located key columns, connected rows only);
                              the "Connected" DEFINITION on every outbound
                              surface with no audit figure in it; the TALK
                              run -- the pre-registered rule pinned against
                              edits, talk strata tiling 1..inf, the rule
                              verdict naming both failure modes, and a talk
                              run scored ONLY by the rule, never the refit;
                              plus SOURCE
                              pins on SQL the mocked connection never runs),
                              outbound-fallback also pins Batch D's
                              getDeptOutboundSummary: the same rows as the
                              Outbound report on both the Neon and sheet
                              paths, ob_days parity, the 6c gate, no cache
                              on a fallback, team per-day excludes,
                              per-dept groups,
                              outbound-source-probe (Batch C:
                              probeOutboundSourceAgreement -- the verdict
                              PRE-REGISTERED on placed counts only, duration
                              and connected reported but never voted; too
                              few agent-days or too many one-sided dates is
                              INCONCLUSIVE, a name difference is MISMATCH;
                              the span-bounded, display-valued sheet read
                              with its per-row date filter; the bound,
                              labelled, PHI-free Neon read; admin-first and
                              read-only),
                              overview-direct (OVD-1: the Overview tiles'
                              direct-line answer rate -- one grouped read of
                              direct_call_history by department over the five
                              card periods + INV-28 priors, on the SAME
                              connection as the outbound read and failing on
                              its own; busy rings out of the rate; unknown
                              depts dropped; stripped for every non-admin
                              whatever the outbound gate says; the client row
                              owns the tile's bar),
                              overview-outbound (Batch E2: the Overview
                              tiles' outbound line -- one grouped read over
                              the SAME five card periods and read window,
                              roster-attributed, served from the cached blob
                              so the auto-refresh never reaches Neon,
                              stripped for managers / View-as / all-dept
                              managers while the 6c gate stands and released
                              without mutating the shared blob; no Neon =
                              no field and an otherwise identical payload;
                              Batch F: each period's INV-28 prior window in
                              the SAME read, null before capture, stripped
                              with the line, and the client chip RUN for
                              real -- valence, noise muting, the thin-window
                              rate rule, never on totals; FO-3: the ONE client
                              store for getDeptOutboundSummary -- the only
                              sender, in-flight sharing, async replay, no held
                              failure, cleared by Refresh),
                              dashboard-cdr-helpers + dashboard-cdr-core
                              (CTL-4: a stale CRB_DIAG_COL never stops the
                              report; generateCustomReportCore_ end-to-end via a
                              LOCAL recording fake — deliberately not a
                              loosening of the shared strict harness; caught
                              the T-7 panel-clear clipping bug),
                              abandoned-classify (classifyAbandonedCell_,
                              the read-side coercion guard),
                              batch2-helpers, logger-format,
                              call-journey-entitlement (the F-4 gate),
                              config-editor-c3 (the C3 config editors),
                              cross-file-pins (the cross-project literal
                              pins: R20 row-40, JDBC timeout-param absence,
                              the B-2/S4 DQE-reader tripwire, the S1 INV-06
                              window cross-pin, the SB client brief-ring
                              fallback = the server's),
                              csr-transfer (computeCsrTransferRange_ +
                              guardForceRebuildLoss_ + the bulk-flow
                              harness), dept-summary-email,
                              digest-insights, dqe-silence-watch (episode
                              streaks + the OPS-1 confirmed-send rule),
                              direct-call-metrics / direct-call-backfill (DID-5: a hand-over's col Q -- the outside party's own number -- is never a dial-in, and the stored-row repair matches each row's own party hash; ADT-3: both direct writers' DDL before the transaction, P-9; DBR-1: the backfill replaces each date -- DELETE + upsert, one commit per date, stale rows counted, a failed date rolls back alone, the date pointer + its legacy-index restart) /
                              bulk-neon-finish (BM-1: the bulk close queues its dates + schedules the pass, BULK_HOLD_NEON holds them, inbound -> outbound -> DQE authoritative -> Direct replace per date with before -> after + stale counts, the budget reschedule, the unreachable retry + give-up email, a failed date set aside and retried from the menu, the INV-67 span read, the callers + the split-tab guard; FO-261-19: the per-call direct_calls list rebuilt from the Call_Legs tab in the Direct transaction, a compute refusal fails the date but keeps the counts replace; FO-261-21: "Drop failed Neon-copy dates" drops only the failed set, asks first, No keeps them, busy lock changes nothing; FO-261-22: the end-pass logs one finished string, no "1.0"; BRS-1: 365 dates copy to the end with the state split across properties, part emails every 150 dates, an unreadable or unsaveable queue stops with an email and a failure row, the `bulkNeonCopy` Health rows; BRS-5: the menu run reads the queue under the lock; BRS-6: clearing an empty date refuses without the DQE sheet) /
                              dial-in-guard (CNH-1 / CNH-2, cycle 262 Batch 2, scan F3: a stored "number dialed in" is shown only when proven not the caller's own number -- the guard's verdicts in both country-code forms, that it FAILS CLOSED with no stored hash or no HMAC_SECRET, hash parity with cdr-import's cdrHashPhone_; the journey, the callback drill, Inbound "by advertised line" (fold into (none), re-weighted wait, the cut still flagged) and the Direct report's `lineNumbers` (an unrepaired hand-over reads `colleague`, an unproven number is counted but withheld); the Health row `dialin-party` -- counts and dates, never a number; and two sweeps: a dashboard file that reads a stored dial-in applies the guard, and every `dialIn:` written into a payload comes through it)
                              outbound-handover (CNH-3, cycle 262 Batch 2, scan F4: a call an employee PLACES and hands to a colleague is the placer's outbound call -- one fixture per shape through BOTH the outbound capture and the Direct build: the hand-over (kept, only the legs before it count), and what must stay inbound: a caller answered on the agent's Outgoing talk leg, a different or anonymous Incoming caller, a dial after the caller arrived, a transfer's continuation, a call another call transferred into; CNH-7: the inbound record kept and MARKED -- internal, the placer as origin, a self-link to its outbound record, nothing else moved -- and how the dashboard reads and words the mark; the build-ledger rules v2 / v3)
                              history-status (HST-1, cycle 262 H1 / G2: the `History Status` tab -- the owed rule (a whole date and a weekend that built nothing owe nothing; a tab nothing was built from; a missing sheet only with evidence -- a failed build on record, QCD calls with no DQE build, DQE with no Direct build; a Neon table with no row for a date its sheet holds, an unread count never judged, nothing past the retention floor; FO-261-3: a daily Direct write that missed Neon; per-call capture only with evidence of calls; each pending list named and covering what it is about to write), the next action and who it waits on (FO-262-2: a HELD bulk Neon copy needs a person, a queued one clears on its own, a stalled one needs a person; a retrying import is not yet a person's; no tab = re-import the source), the Pipeline Health parse (newest per date + output, -guard folded, :neon apart), the export-pending phrase cdr-report writes and cdr-import reads back, the row window + cap, the bulk run's failed dates kept / cleared / capped / dropped on a newer DQE build, the wiring pins (bulk close, archive close, daily import, nightly prune, the Neon copy's three exits, the menu item), the publish end to end (plain text, trimmed grid, Neon unreachable / unconfigured / one table uncountable, an unreadable list SAID, never throws, metered), the cross-project pins (sheets + tables = Make a date whole's; tab name, format and column names = the dashboard's), and the dashboard `history-owed` Health row's verdicts -- needs action / ok / stale / unknown layout / unread list / muted with no tab) /
                              finish-owed (FWO-1..5, cycle 262 H2 / G6: "Finish what is owed" -- the bulk run's headless core `bulkQueueRun_` (no UI: a failing date is noted and skipped; three failing dates in a row stop it with the queue OPEN -- the UI run too since FWO-6, with Resume as the person's decision to go on; the streak resets on a rebuilt date, ignores a missing tab, is queue state (`bulkFailStreak`) across pauses and starts from zero on a new queue; pause-on-request; a caller that holds the lock), the archive with no UI and as the standalone archive, `bulkNeonContinue_` (the hold switch is RESPECTED, failed dates retried only when asked), `nmDrainQueue_` under a held lock, `hsFinishRoute_` (what the run may do for a date -- nothing for a bulk-failed / parked / listed date, only sheet-sourced tables without the tab), FO-262-7's mirror-failure evidence when Neon was not read, the archive mirror-gap parser and its success-row close, the plan + Cancel / OK / already-running / nothing-to-do / no-trigger starts, then the session itself: one lock per run, the bulk queue to its end, pause + reschedule, the failing streak and a twice-failed archive ending it with the queue open, the ONE retry of failed dates whose tabs are held, Pending Archive, the Neon copy (held / unreachable / long), the mirror queue, make-whole oldest first with the two-tries-per-owed-codes ledger and the thirty-a-session cap, the fallback trigger set before any work, three killed runs / sixty runs / a day / an unexpected error / a lock never free each ending in an email + a `finishOwed` failure row, Stop between runs and in flight, the closing email, and FO-262-10's catch-up republish),
                              run-ledger (RLG-1 / RLG-2, cycle 262 H3 / G3: the `Run Ledger` tab -- the writer is ONE file byte for byte in cdr-import and cdr-report; a row is plain text in a tab created on first use and kept to its columns and its row cap; each project's `runLedgerHome_`; a write never throws; notes blank anything number- or hash-shaped and a result is summarised by its numbers only; the wrapper's ok / partial / no-op / FAILED-and-rethrown; every sheet-repair apply and the three cdr-import repairs record while previews do not; the dashboard reader agrees on layout, vocabulary and tool names; the `run-ledger` row's muted / ok / warn rules by LAST run; the `finish-owed` row's running / finished / stopped / STALLED; rows two projects wrote read end to end),
                              history-probes (HPR-1 / HPR-2, cycle 262 H3: `listBulkArchivedCsrDates` -- a date is listed when its latest CSR ledger row sits in a batch of several dates, a long archive is one batch, the cut-off, what the report says it cannot see; `countPlacedHandOvers` -- the build's own detector per held tab; both print dates and counts only and call nothing that writes),
                              neon-clear-date (NC-1: "Clear an empty date from Neon…" refuses while the sheet holds a row for the date, previews Neon's rows and deletes nothing on No, deletes only that date in one committed transaction bounded by setQueryTimeout, rolls back on a count mismatch or a throw; bad date / cancel / busy lock / unreachable / editor run clear nothing; the menu item) /
                              direct-call-report (DID-0: the dial-in diagnostic -- straight / menu / colleague, the number verdicts; DID-1: the capture stores via + dial_in, no reading without the Departments column; ADT-2: a missed_busy ring names who the blocking call was with, never a number; DID-2: the report's their-line / main-line split, folded per (agent, dept), a failed read never costs the report; the direct-extension
                              family: busy carve-out engine, the R39
                              block delete, resumable upsert -- R39 inline
                              literals decoded from the SQL, inline == bound
                              parity, size packing + oversize fallback --
                              report + R11-M priors + DC-1 fallback
                              siblings; D1 coverage clamp + missing
                              workdays, the D1b int/ext split, D0's
                              diagnose counters and D2's counting rules --
                              root-keyed events, every roster ext,
                              Internal dials, anonymous callers; DCA-1:
                              an extension AND the leg's own name -- a
                              former employee's extension named for its
                              new owner credits no one (or the roster
                              cell that names them), a blank / label name
                              keeps the extension rule, nickname variants
                              still match, busy follows the person, the
                              step 0 diagnostic's day fold / shared exts /
                              contested blank legs / changed rows, whole
                              numbers and no phone number),
                              heatmap-cell-drill (the R16h dow+slot pair
                              contract), inbound-window-scope (the
                              INBOUND_WORK_WINDOW_PST sweep + its two
                              deliberate exemptions),
                              login-notify (P14 store-after-confirmed-send),
                              orphan-rename-race (the F-22 re-verify),
                              orphan-rename-neon (EGC-5: a failed alias write after the rename is audited and mirrored; S2B-3/S2B-4: the audit row
                              lands BEFORE the Neon mirror, the Neon outcome
                              as its own neon-rename row, and the Neon-only
                              retry of a failed mirror),
                              orphan-roster-add (the New-hire flow),
                              direct-vetting (DRL-1, owner 2026-12-10, RELEASED 2026-12-14: the release switch DIRECT_VETTING_GATE_ released -- a manager pinned to their own department, and set back to held, refused with the vetting message; runDirectVettingCheck's verdict: ok parity only when the Direct Call History sheet, Neon direct_call_history, a recount from the per-call direct_calls rows and the live report all agree and the their-line / main-line split adds up to the outside calls; a row on one side counts as zeros; talk allows half a second per call; a date with calls and no per-call rows, no calls, or an unreadable split is INCONCLUSIVE; a ring missed while free naming a busy call is a MISMATCH; a sheet-served report FAILS; the verdict recorded for Release readiness, the window cleared only on a clean run; admin-only and read-only; the release-together pin is in cross-file-pins),
                              direct-line-numbers (DLN-1, owner 2026-12-15, Operator State #101: probeDirectLineNumbers -- the report's own their-direct-line rule clause by clause with a drift pin on directCallViaRows_'s main-line CTE + CASE, one number per person not listed, a number reaching 3+ people or two with nobody dominant a shared line and a DIAL_IN_LABELS candidate, one that mostly reaches someone else named as theirs, the person's own other number a change when its dates do not overlap and a second DID when they do, merged rows, the window, admin-gated read-only metered run, Neon down a FAILED line; DLN-2: no array slice in the calls query, samples from a row_number() filter, a failure names its step; DLN-3: a refused setQueryTimeout is logged + returned as timeoutRefused, never fatal, and the calls step is split into query / fetch; DLN-4: a personal DID colleagues cover is the owner's, never a shared line or a DIAL_IN_LABELS candidate) / neon-timeout-probe (NTQ-1: probeNeonQueryTimeout -- the exact ceiling found by candidates then halving, all / none / a non-ceiling shape, the verdict line and the OVER list, only SELECT 1 at the limit, Neon down a FAILED line, the sibling-project values pinned to their source; NTQ-2: no setQueryTimeout literal or *_TIMEOUT_S_ constant over 30 in the four projects, and both connection wrappers clamp a larger request to 30 instead of dropping it),
                              report-pauses (RP-1, owner 2026-12-11: the admin's "under construction" pause for outbound / direct reporting -- nothing set = nothing paused; a pause applies to every non-admin and never to an admin; every outbound read and the Direct Calls report refuse a paused manager with the note (Direct's release switch speaks first); the Overview tiles lose their outbound row only for a manager; the agent panel drops outbound before it is counted; the editor is admin-only, keeps known keys only and deletes the property when empty; the page receives the setting and a View-as preview counts as paused; each manager surface shows the note instead of fetching),
                              direct-calls-capture (ADT-2: the Direct tab summary -- every row, busy out of the rate, colleagues each way, who the busy calls were with, the whole day past the list cap; DID-3: the Direct tab's via labels, main lines included, read through to_jsonb; AC-6: the per-call direct
                              list -- cdr-import emits one record per direct call
                              from the SAME events as the daily counts, colleagues
                              by roster name, an outside party only as a number the
                              writer hashes; the stored row never holds the number;
                              written in the counts' transaction; the dashboard
                              serves it from its first date and falls back to the
                              outside callers in inbound_calls before that;
                              admin-only, the hash never selected),
                              agent-day (QSV-4: one department across the whole
                              reply -- mark, cue, usage row, meta -- and the
                              request never widens access; 6d: the agent-day interaction view --
                              the three-tier horizon decided by what CAME
                              BACK rather than the calendar, the journey-LIKE
                              superset that only an exact INV-04 match may
                              narrow, the roster-derived auth incl. crossover
                              homes and the admin-only unrostered case, and
                              the subset DISCLOSURE against the daily total;
                              Batch B: the inline panel's day strip --
                              active = a ring or an outbound call, the 31
                              most recent with the total beside them,
                              NULL outbound on an uncaptured day, the
                              shared auth + SEC-1 cap, no Neon query for a
                              pre-capture window),
                              overview-dqe-silence, overview-qcd-snapshot
                              (computeQcdSnapshots_ + the L4 prior-window
                              read; MD2: the answered-weighted avg-answer
                              pair on both grid shapes), overview-chart-answered (6b: the
                              Overview chart's answered-COUNT series --
                              the null-vs-real-zero convention, plus the
                              source pins tying the two payloads, the two
                              cache prefixes, the range slice, the metric
                              registry and the tab button to one name;
                              MD2: the Avg answer time view -- the weighted
                              series, its admin-only company line on both
                              payloads, the m:ss helpers),
                              qcd-alldept-order (6a: in-app Daily Call
                              Queue Report section order -- own dept
                              pinned, then the email's worst-first
                              comparator; the TRIPWIRE that the table and
                              the CSV share one helper, and the
                              cross-file pin on the email's comparator), prop-registry (the two-way Script
                              Property sweep: unregistered key / dead
                              registry entry both fail, + the tool-param
                              self-clear pins), report-usage (the INV-01
                              telemetry carve-out + usage rollup),
                              ui-harness-vendor (the committed vendor
                              bundles' version + F-11 sha256 pins),
                              outbound-fallback (the Outbound report's
                              Neon-down sheet fallback: SOURCE PARITY
                              between the Neon blob and the export tabs
                              through the shared outboundShapeReport_ and
                              the one episode engine -- the event rows'
                              sheet-side mirror, company view included --
                              the never-cache rule and all three failure
                              branches; FO-2: the direct-line figures'
                              Neon-vs-sheet parity, misdials out, the
                              repeat list's detail from the tab, a tab not
                              yet widened staying unavailable),
                              outbound-episodes (CE-1: the contact-EPISODE
                              engine both sources share -- attempts join an
                              open episode within the window of the last
                              one, an own-team dial (the team's family) or
                              the caller getting through closes it, another
                              team's dial never does, own > got through >
                              other > pending > none partition the episodes,
                              a dial closing its own team's episode is
                              consumed, delay from the FIRST attempt, the
                              raw abandon counts, the series, and the
                              per-dept table's rows / total / mapped-only
                              headline; CE-2: the deciding dial each episode
                              records, events past the window never moving
                              an outcome, and the late tags -- first dial /
                              family-queue got-through after the deadline,
                              within the horizon, own vs another team;
                              CE-3: direct-line attempts carrying their line
                              owner's team, an answered call to a family
                              person's line as got-through, the Sales
                              voicemail box, after hours, the by-person /
                              by-team split and the counts; DL-R1: the next
                              work open, the after-hours median from it, and
                              the by-department / line-owner breakdown),
                              inbound-xfer-abandon (S2C-2: a caller who hung
                              up during an UNANSWERED transfer -- on hold or
                              in the target queue -- counts for the transfer
                              TARGET, only when the caller's call ended by
                              the time the attempt did (journey end times):
                              total/answered never move, the company
                              view gains the blind ones, the unique
                              inbound-kind link rule via the PK join, and the
                              sample tool's matching tally; plus S2C-6, the
                              SEPARATE "Transfers not answered" tally --
                              internal attempts into the dept's queues,
                              abandoned after MORE than 60 s of own queue
                              time, linked or not, its own fields only),
                              outbound-callback-dept (CBX-1: the company view leaves CSR and its Spanish sub-queue out of the total, the headline block and the series while their rows stay, flagged, and the shared / unmapped queues stay in; a department view unchanged; CB-1 on CE-1's
                              episodes: the per-dept callback table -- the
                              five outcomes partition the episodes on every
                              row and the total, a same-second tie broken
                              by call_id, a parent row holds its sub-queues'
                              episodes and its agents are own for them, a
                              double-mapped queue in both rows, unmapped
                              queues in their own row and out of the
                              headline, a no-queue hang-up counted apart,
                              the named tallies, entry-queue-only
                              attribution for abandons, no hash in the SQL's
                              output, and Neon-vs-sheet parity against
                              hand-derived event rows),
                              answered-bar (summary v24: the bar cell draws a
                              muted dash for a row with no calls instead of an
                              empty full-width track; a row with calls keeps
                              its tally / proportional track),
                              date-presets (the SHARED preset resolver: no
                              open-ended preset includes today, the
                              degenerate month/week-start clamps, and a
                              tripwire that fails if a resolver computes its
                              own dates again),
                              window-clamp (R30: the SHARED window clamp --
                              no report runs past the latest data date, a
                              wholly future window collapses to latest..latest
                              without inverting, a null latest leaves the
                              window alone, plus tripwires that every report's
                              RUN chokepoint clamps against its OWN source and
                              that the per-call surfaces stay unclamped),
                              sheet-coverage (R25: the interior-gap detector
                              -- weekends/holidays/pre-start dates are not
                              gaps, a missing sheet reads distinctly, and it
                              opens no Neon connection),
                              csr-transfer-detail (R25: the headline stays
                              byte-identical, per-agent rows SUM to it,
                              destination labels come from the sheet header,
                              and transfers outside the 11 fixed columns are
                              disclosed),
                              ir-send-to-agent (the three server-side gates
                              on emailing an Individual Report to its
                              subject: dept+roster, registered-address
                              preference, domain allowlist),
                              retention-prune (the destructive Call_Legs_*
                              prune: non-Call_Legs tabs are untouchable, the
                              14-day cutoff is exclusive, P18 fails LOUDLY
                              rather than reporting 0, the Pipeline Health
                              row is accurate -- plus a CHARACTERIZATION of
                              the DST fall-back early deletion; OFB-4: the last-chance check before a delete -- a failed DQE build, a failed Direct or per-call catch-up keeps and names the tab, a rows:0 DQE success does not, Neon probed once, a busy lock waits a night),
                              dqe-drilldown-parity (the FOURTH hand-mirrored
                              rule set: one fixture drives the real build AND
                              the real drill sidebar, and the drill's Found-N
                              must reconcile with the DQE cell -- catches all
                              three historical drifts, F24 / R8-D4 / F-13),
                              neon-keepwarm (the COST gate: one observable --
                              did this invocation open a connection? -- across
                              the flag, the weekday check, the half-open hour
                              window, and a typo'd hour property that must
                              NARROW to the default rather than widen to
                              24/7; plus the NEO-3 skipReadHealth contract),
                              queue-overlap-audit (CTL-7: the roster block ends
                              at the first blank header; the read-only diagnostic
                              behind "does one CALL get counted by two
                              queues?": cross-queue overlap detection, the
                              REP-4 N/A-parent guard, the Dept Config parent
                              map + summation overlap, roster->queues-worked,
                              crossover agents -- plus a PARITY test driving
                              the real build and the diagnostic from one grid,
                              and the CARRY-OVER regression: the first version
                              picked the MAXIMUM date and analysed only rows
                              matching it, which on a real day selected the
                              handful of legs that crossed midnight, 19 of
                              ~1000, then reported a confident "no overlap"
                              from 2% of the data),
                              cdr-egress-metering (the cdr-report Neon read
                              meter: accumulation, UTC-month reset, surface
                              capping, the never-throws contract, a frozen
                              record reported as stale rather than current --
                              plus the COVERAGE tripwire that every Neon
                              reader in that project meters or is allowlisted,
                              which is what the dashboard-only gauge lacked;
                              EG-1: cdr-import's own copy of the meter, the
                              same tripwire over cdr-import's readers, the
                              two meters' code kept identical, and the
                              shared neonWrite.js id lookup metered in both
                              copies),
                              insurance-numbers (HDN-6 / F54: the table is created before the transaction opens and the replace runs inside it; the insurer-label reference
                              table: every punctuation variant canonicalizes
                              to one form, REP-7's 10-digit country-code fix,
                              the PHI contract that only hash+label reach
                              Neon, and cross-PROJECT hash equivalence between
                              hashPhone and cdrHashPhone_ -- a divergence
                              there silently unlabels every insurer)
```

To load a sibling pipeline project instead of the dashboard, pass
`project: 'cdr-report'` (or `'cdr-import'`) to `loadGas` — both share
the byte-identical `buildDQEHistoricalData.js` (INV-16).

## Writing a test

```js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deepEqual } = require('node:assert');   // see "Cross-realm" below
const { loadGas } = require('../harness/loadGas');

// Load the .gs files you need, in dependency order. They share one
// global scope (like Apps Script), so include every file whose
// top-level functions the code under test calls.
const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Data.gs'],
  capture: ['TZ', 'HISTORICAL_COLS'],   // top-level CONSTS you want to read
});

test('my thing', function () {
  assert.equal(h.call('round1_', 3.14159), 3.1);
  deepEqual(h.call('parseExtensions_', '1, 2'), ['1', '2']);
});
```

`h.call(name, ...args)` invokes a loaded function; `h.fn(name)` returns
it; `h.consts.NAME` reads a captured constant; `h.ctx` is the raw context
(to set globals like a stubbed `resolveUser_` or reset a memo); `h.state`
drives the shim (current user email, script properties, cache, the fake
spreadsheet). See `dept-config.test.js` for the fake-spreadsheet pattern.

### Five gotchas the harness imposes

1. **Top-level `const`/`let` are not global properties.** Apps Script's
   flat scope means files see each other's `function` and `var`
   declarations (these attach to the vm global, so `h.call('fn')` works),
   but top-level `const`/`let` are lexically scoped to the script and are
   **not** reachable as `ctx.NAME`. To read a constant, pass its name in
   `capture` and read `h.consts.NAME`.

2. **Cross-realm values → use the legacy `deepEqual`.** Arrays/objects a
   `.gs` function builds are created with the vm realm's intrinsics, so
   their `[[Prototype]]` differs from the host's. `assert/strict`'s
   `deepStrictEqual` checks the prototype and would fail. Use the
   **legacy** `deepEqual` (`require('node:assert').deepEqual`) for
   structural comparisons of returned arrays/objects; it is
   prototype-agnostic. Primitive comparisons (`assert.equal`, `.match`,
   `.throws`) are fine as-is. (The harness shares the host `Date` into the
   vm so `instanceof Date` works in both directions.)

3. **One `h.call` / `h.fn` invocation = one Apps Script EXECUTION (DL-7).**
   `openSpreadsheet_` and the roster block are memoized per execution, so the
   wrapper calls `resetWorkbookMemos_()` before every entry point -- the same
   boundary the platform draws between two `google.script.run` calls. Swapping
   `h.state.spreadsheet` between two `h.call`s therefore just works. Calling
   one `.gs` function from INSIDE another (or through `h.ctx.fn(...)`, which
   bypasses the wrapper) stays in the same execution and sees the memo -- which
   is the production behaviour. A new dashboard write to `DO NOT EDIT!` must
   call `bustRosterMemo_()` after it, or a read later in the same execution
   serves the pre-write roster (`workbook-memo.test.js` pins the one writer,
   `appendRosterEntry_`).
   **Since F39 (broad-scan 2026-10-14) the boundary resets EVERY per-execution
   memo, not just those two:** the harness finds each top-level `var` whose
   name carries `MEMO` (minus the `*_MAX_` / `*_CAP_` tuning constants) and
   restores its load-time value on every `h.call` / `h.fn` entry -- so a new
   memo needs no hand-written reset in any suite (declare it with `var`; a
   top-level `let` is invisible to the vm context). A test that asserts what a
   memo does WITHIN one execution ("read once", "a failed connect is not
   retried", a seeded memo being served) wraps those calls in
   `h.inExecution(function () { ... })`: one reset at the start, none between
   the calls inside.

4. **`openById` answers only to an id somebody set up (STH-1).** The test's
   main workbook (`h.state.spreadsheet`) opens by its own id (`'fake'` by
   default) or by the configured `SPREADSHEET_ID` / `TARGET_SS_ID`. Register a
   second workbook in `h.state.spreadsheetsById`. Anything else throws
   "Requested entity was not found", as the platform does.

5. **A JDBC double takes its `setQueryTimeout` from `fakeJdbc.js` (STH-2).**
   `queryTimeout()` refuses anything over 30 s, and a refusal nobody claims
   with `takeRefusedTimeouts()` turns the whole test file red, even when the
   code under test caught the throw. A no-op double fails the sweep in
   `harness-strictness.test.js`.

## Limitations (and the roadmap this Phase-1 harness leaves open)

- **Covered so far:**
  - *Pure logic (Phase 1):* Util formatting, date/duration parsing
    (INV-02 root cause, 2-digit-year pivot, serial dates),
    `parseExtensions_` (INV-03), `hashAgents_` (INV-36), the full INV-54
    Dept Config override + validation surface.
  - *Aggregators (Phase 2):* `computeSummary_` (My Department table) —
    INV-02 (display-vs-value durations), INV-04 (exact name match),
    INV-05 (simple-mean ATT), INV-23 (sentinel skip), INV-53 (floater
    exclusion from totals) + S35 roster/both parity, and the E5
    prior-window deltas (the summary:v8 bump at the time; INV-30 tracks
    the current version). The Individual Report —
    INV-25 (answered-weighted ATT, the deliberate contrast to INV-05's
    240-vs-288 case), INV-53 floater fields, INV-26 team-avg exclude via
    a Dept Config override, and the cross-dept auth gate.
  - *Report builders + canonicalization (Phase 3):* the Insights
    consolidation-freeze (insights-report.test.js) — the retired
    Performance / Compare Ranges semantics pinned as fixture literals:
    INV-28 (auto prior = immediately-preceding same-length window),
    INV-25 weighted ATT, INV-29 trend window, INV-53 roster gating, and
    IDLE-2 (an agent-free run drops agents with no calls in the window; an
    explicit pick keeps its card; the email follows the same rule),
    MD4 F-b (each card's capped per-day series, `trendDays`), and MD4-S
    (the payload's size is logged on every cache write; the daily series is
    shed near the cache cap);
    INV-35's working-day math lives in util.test.js
    (`countWorkingDays_`) + the Insights suite. `loadRosterCanonicalNames_`
    (pipeline) — INV-24 paren-strip map + ambiguity, INV-46 alias
    overrides (active/inactive/first-wins), and an INV-16 cross-project
    behavioral equivalence check (cdr-report vs cdr-import).
  - *Pipeline end-to-end (Phase 4):* `buildDQEHistoricalData` driven
    through a Raw Data leg fixture (`DQE_C` schema, parent + queue legs)
    — INV-07 (only in-window legs count), INV-08/INV-21 (TTT sums the
    agent's OWN parent-leg talk via `findAgentTalkOnParent`, not the max
    across legs — a Bob decoy leg proves it), INV-20 (missed-slot
    PST→CST +2h bucketing), the Pass-4 INV-23 **queue-sentinel producer**
    (a no-ring abandoned queue call emits one sentinel row with the
    documented column contract; a rung-abandoned parent stays on the
    agent row), and the same-date duplicate guard. Neon mirror +
    failure-notify are stubbed (live in `neonWrite.js`).
  - *QCD report (qcd-report.test.js):* the F-15 daily date axis (a
    sub-queue-only date appears on the axis; dept total zero-fills,
    the child's per-queue line keeps its numbers) and the F-36
    all-departments grand-total dedup (a double-mapped queue counts
    once company-wide while listing under both dept sections), via
    Dept Config fixtures (parent/child + double-mapped queues).
- *Neon writers (`neonWrite.js`, INV-16 pair):* size-packing under the
  JDBC SQL cap + single-commit discipline (`neon-write-chunking.test.js`)
  AND the field mappings (`neon-write-mapping.test.js` -- a recording fake
  conn decodes the R38 inline-literal tuples and asserts the SQL column
  list + every value's position for the DQE / QCD / CDR writers, incl. the
  no-HMAC NULL-JSONB path; plus the dollar-quote escaping, inline == bound
  parity against the kept `*BoundInsert_` fallbacks, and the oversize-row
  fallback).
- *Force-path row delete (force-delete-rows.test.js):* R38
  `deleteHistoricalRowsForDate` -- Date + text cells match identically,
  split blocks deleted bottom-up, the removed count, untouched rows kept
  in order, the sheet re-padded to its prior capacity, a single
  date-column read.
- *Deferred-mirror tail-scan (neon-mirror-tail.test.js):* the F-20
  `nmReadDateRowsTail_` bounded read -- accepted-window parity with a
  full scan, widening on a top-clipped block, old-date full-scan
  fallback, and the `NEON_MIRROR_TAIL_ROWS` default.
- **Not yet covered:** the deferred mirror's sheet-derived payload
  re-derivation (`NeonMirror.js`'s mirror*ForDate_ field mappings) -- the
  writers it calls AND its tail-read are pinned, but the row-to-payload
  mapping itself is verified via the manual Regression Scenarios
  (`docs/regression-scenarios.md`).
  The INV-29 trend window IS covered (`trend-window.test.js`).
- **Regression Scenarios (`docs/regression-scenarios.md`):** the floater-exclusion contract
  (S35) and the Sonia `0:15:03 / 0:03:01` durations (S7) are now asserted
  as unit tests; the rest remain manual deploy-time checks.
- **No browser/DOM tests** — but PURE client logic is no longer out of
  scope. Anything needing a document, a layout or an event stays with the
  rendered-UI gate (`npm run ci:ui`, headless Chromium). A dependency-free
  helper inside a `script-*.html` fragment, however, can be lifted out and
  unit-tested here: read the fragment, brace-match the `function NAME(...)
  {...}` declaration, and `new Function('return (' + src + ')')()` it.
  `call-grouping.test.js` does this for `groupConsecutiveByCall_` (the
  shared "these rings are one call" rule, R17i) and is the pattern to copy;
  `html-include-structure.test.js` reads the same fragments as text for its
  structural pins. Worth doing whenever a client RULE is shared by more than
  one surface — the UI gate can see THAT something rendered, not that two
  surfaces agreed on the rule behind it.
