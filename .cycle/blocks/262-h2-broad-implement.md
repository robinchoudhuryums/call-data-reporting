---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- FO-262-7 | with Neon not read at publish time, a mirror failure on record now makes the table owed on the History Status tab (FWO-5)
- FO-262-10 | the one-shot catch-up import republishes the History Status tab (FWO-5)
- FO-261-3 (the "healed" half; H1 showed it) | a daily Direct write that missed Neon is healed by the make-whole step while its Call_Legs tab exists; with the tab gone the Direct counts go to Neon from the sheet (FWO-3)
- FO-262-8 | NOT closed -- guarded, not fixed (see below): the owed rule still has not met live data; H2 bounds what a misjudged date can cost instead of adjusting the rule

New capabilities (G/ST):
- G6 -> FWO-1..4 | "Finish what is owed": CDR Tools -> Finish what is owed… shows a plan, then runs unattended from its own one-shot trigger -- an open bulk queue to its end with no Resume clicks or Continue prompts (a failing date is noted and skipped; three in a row stop it with the queue open), one retry of the dates a bulk run failed on, Pending Archive, the bulk run's Neon copy (a BULK_HOLD_NEON hold is respected), the mirror queue, a re-mirror of archive mirror gaps, and Make a date whole for each date it may fix. It republishes History Status, sends ONE email and logs one `finishOwed` Pipeline Health row. Bulk Export -> "Stop finishing what is owed" ends it.

Files modified:
- apps-script/cdr-import/finishOwed.js (new)
- apps-script/cdr-import/autoImport.js
- apps-script/cdr-import/bulkNeonFinish.js
- apps-script/cdr-import/NeonMirror.js
- apps-script/cdr-import/historyStatus.js
- apps-script/cdr-import/CDR Tools.js
- apps-script/cdr-import/propRegistry.js
- apps-script/department-dashboard/SystemHealth.gs (one hint sentence)
- tests/unit/finish-owed.test.js (new, 34 tests)
- tests/unit/history-status.test.js (the real build's `dates` output; slice anchor)
- tests/unit/historical-sort.test.js, tests/unit/pending-imports.test.js (slice anchors -> bulkQueueRun_)
- tests/unit/cdr-tools-menus.test.js (top-level items 3 -> 4, deliberately)
- tests/README.md
- docs/operator-state.md (#106 new; #105 points to it)
- docs/regression-scenarios.md (S77 new)
- docs/invariants.md (INV-44: `finishOwed`; the success row under `processBatchArchive:*:neon`)
- docs/fix-history.md (FWO-1..5)
- docs/architecture.md, README.md, docs/next-steps.md
- docs/module-dependencies.md (regenerated)
- CLAUDE.md (Operator State index 106, S77, subsystem list; nine index lines shortened so the file did not grow: 183,136 -> 183,151 bytes)

CHANGES:
G6 / FWO-1 | cdr-import/autoImport.js | `processBulkQueue`'s body is now `bulkQueueRun_(io)`; `processBulkQueue` is its UI wrapper and asks the same questions as before. With no `io` the run is headless: a date that throws is noted (`BULK_FAILED_DATES`) and skipped, and `BULK_HEADLESS_MAX_FAIL_STREAK_` (3) failing dates in a row -- a throw or a "not fully rebuilt" -- stop it with the queue open and a `bulkBackfill:paused` failure row. A rebuilt date resets the streak, a missing tab does not, and the count carries across pauses. New `io` hooks: `shouldPause`, `callerHoldsLock`. Every exit returns `{ state, ... }`. Toasts are guarded (a trigger run has no UI). `processBatchArchive` resolves the UI best-effort (it called `getUi()` unconditionally, so it could not run from a trigger at all) and takes `opts.standalone`.
G6 / FWO-1 | cdr-import/finishOwed.js (new) | The session: `finishWhatIsOwed` (plan, confirm, start), `runFinishOwed_` (trigger body, one script lock per run), `stopFinishOwed`. Steps in order: bulk, retry, archive, neon, mirror, gaps, whole, neon2, mirror2, report. State in `FINISH_OWED_STATE` (trimmed to fit one property value). Every run sets a 45-minute fallback trigger before any work, so a run the platform kills is continued. It ends itself -- with an email and a `finishOwed` failure row -- after three runs in a row that did not reach their end, 60 runs, 24 hours, a lock never free for two hours, or an unexpected error. It yields to the daily import: while the import's catch-up trigger is waiting for the lock, the run pauses before its next date and waits 8 minutes (at most six times in a row).
G6 / FWO-2 | cdr-import/bulkNeonFinish.js, NeonMirror.js | `bulkNeonContinue_`: the Neon copy for a caller that already holds the lock; it RESPECTS `BULK_HOLD_NEON` (the menu item releases it; an unattended run must not) and retries failed dates only when asked. `nmDrainQueue_`: the mirror-queue drain without the lock; `runNeonMirror_` is its locked wrapper.
G6 / FWO-3 | cdr-import/historyStatus.js, finishOwed.js | `historyStatusBuild_` also returns its per-date judgement as data (`dates`: owed codes, needs, action, route). `hsFinishRoute_` (pure) says what the run may do for a date: nothing for a date on the bulk queue, in Pending Archive, bulk-failed, parked or retrying, in the Neon copy or the mirror queue; make-whole when the tab is held or only sheet-sourced Neon tables are missing; the Direct counts through the Neon copy when the tab is gone. The run decides from a fresh build, never from the published tab. It makes at most 30 dates whole per session, oldest first, and a date at most twice for the same owed codes (`FINISH_OWED_TRIED`); the email marks such dates "tried here" and asks for misjudged ones to be reported.
G6 / FWO-4 | cdr-import/finishOwed.js | Archive mirror gaps: `processBatchArchive:CDR:neon` / `:QCD:neon` failure rows newer than the step's last success and no older than 45 days. Every date in the row's span that the sheet holds is re-mirrored from the sheet; when all went through, ONE success row under the same step closes the gap (for the Health page and for the next run). Skipped when NEON_HOST is unset; no success row when Neon went away part-way.
FO-262-7 / FWO-5 | cdr-import/historyStatus.js | `hsOwed_`: when Neon was not read, a `:neon` failure row at least as new as the output's own latest build makes `call_history_dept` / `qcd_history` / `direct_call_history` owed. Once Neon is read the counts decide, as before.
FO-262-10 / FWO-5 | cdr-import/autoImport.js | `runPendingImportCatchUp_` republishes History Status when it has time left in its budget.
G6 | cdr-import/CDR Tools.js, propRegistry.js | Menu: "Finish what is owed…" (top level), "Stop finishing what is owed" (Bulk Export). Properties registered: `FINISH_OWED_STATE`, `FINISH_OWED_STOP`, `FINISH_OWED_TRIED`.
G6 | department-dashboard/SystemHealth.gs | The `history-owed` row's hint, when dates need a person, names the new action (Operator State #106). No payload shape change; the CH-4 golden is unchanged.

TEST RESULTS: passed -- `TZ=America/Chicago node --test`: 3,640 tests, 3,639 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; `module-deps --check` up to date (regenerated); `npm run lint:gas` clean (90 files, 3 projects); `npm run ci:ui` all stages passed. Bite checks: 64 of 64 mutations turn their named test red (two needed a correction first -- a mistyped test name in the runner, and one guard the route test did not yet distinguish; a case was added). NOT walked (they need the deployed projects): Regression Scenarios S5 / S28 / S33 / S34, S76 and the new S77. Nothing here has run in Apps Script: the trigger-context behaviour (no UI, the lock, the one-shot triggers) is modelled by the harness, not observed.

REGRESSION RISKS:
- `processBulkQueue` is now a wrapper. Its alerts, prompts and queue properties are unchanged and the existing bulk suites pass through it; the "Time Limit" alert gained one sentence. It now returns an object where it returned nothing.
- `processBatchArchive` shows its three alerts only when a UI exists AND the run is not silent. With a UI nothing changes.
- `runNeonMirror_` returns the drain's summary where it returned nothing.
- History Status can list MORE dates during a Neon outage (FWO-5). That is the point, but the `history-owed` Health row will read warn where it read ok.
- A success row can now appear under `processBatchArchive:CDR:neon` / `:QCD:neon`, which the Health page lists as failure-only. The Health reader takes the newest outcome per step, so it reads as recovered; INV-44 says so.
- A long unattended run holds the script lock for minutes at a time. The yield rule covers the daily import; the mirror drain and the Neon copy reschedule themselves when they find the lock held.
- The run can stop a bulk queue on three failing dates that the UI run would have continued through. The queue stays open and nothing is lost; a person may be surprised that it stopped.

INVARIANTS AT RISK:
- INV-44 (Pipeline Health vocabulary): one new step, `finishOwed`, and a success row under two names that were failure-only. Documented in the entry; `system-health.test.js`'s check that the entry names every failure-only step still passes.
- INV-71 / the force-path guards: unchanged. The retry step re-runs the bulk path's force rebuild for dates a person already queued, through the same guarded code.
- INV-16: neither duplicated file was touched; the guard passes.
- INV-62: the closing email carries dates, counts, list names and the import's own error messages -- the same text the bulk run's alert and Pipeline Health already carry. No caller number or hash is read by this code.
- None of the dashboard invariants is touched (one hint string).

NET SCORE: 0 − 1 = −1
(G6 and the FO items are new capability or have not yet met production: the History Status tab has never been published live, so none of these would have fired this month. New failure mode, documented: an unattended run now force-rebuilds queued dates and holds the script lock in long stretches with nobody watching. It is bounded -- the three-in-a-row stop, the yield to the daily import, the fallback trigger, the run / age limits -- but it did not exist before.)

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import (new file `finishOwed.js`; nothing to delete in the web editor) | BLOCKS DEPLOY: N
- Deploy the dashboard for the Health hint sentence (cosmetic) | BLOCKS DEPLOY: N
- First use: run CDR Tools -> Refresh History Status, read the tab, then CDR Tools -> Finish what is owed… and READ THE PLAN before OK. After the first run, read the email's "tried here" dates and report any that are in fact complete (FO-262-8) | BLOCKS DEPLOY: N
- If the first run ends "runs in a row did not reach their end": the trigger execution ceiling is shorter than `BULK_TIME_LIMIT_MS` (default 15 min) plus the archive -- lower `BULK_TIME_LIMIT_MS` (Operator State #70) | BLOCKS DEPLOY: N
- Walk Regression Scenario S77 after the push | BLOCKS DEPLOY: N
- Still open from Batch 2 / CNH-7 (unchanged): confirm `HMAC_SECRET` on the dashboard project; re-run the #104 preview + repair; push cdr-report
Deploy:
- CDR Import: `cd apps-script/cdr-import && clasp push -f` (or `scripts/deploy.sh apps-script/cdr-import`)
- Department Dashboard: `clasp push -f` from repo root, then Deploy -> Manage deployments -> pencil -> Version: New version -> Deploy (or `scripts/deploy.sh .`)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-8 | cdr-import historyStatus.js: the owed rule has still not met live data. H2 bounds the cost of a misjudged date (two tries, 30 a session, the plan dialog, the "tried here" list) instead of adjusting the rule | → decision (the owner reads the first live tab and the first "tried here" list and says which listed dates are in fact complete; the rule is adjusted from that)
- FO-262-20 | cdr-import historyStatus.js hsOwed_ / finishOwed.js: a DAILY mirror that failed over rows Neon already holds (a re-import whose mirror was skipped) leaves a stale non-zero count. The zero rule does not see it, FWO-5 counts it only while Neon is unread, and FWO-4 heals archive gaps only. The daily `:neon` failure rows could be healed the same way (re-mirror, then a success row) | → next audit
- FO-262-21 | cdr-import historyStatus.js hsParseHealth_: DQE's mirror failure row (`buildDQE:neon`) carries no date tag the parser reads, so FWO-5 cannot use it | → next audit
- FO-262-22 | cdr-import historyStatus.js hsNextAction_: the Next action column still names the single tools where "Finish what is owed…" now does the same thing; the strings are pinned and read by the Health hint, so this is a wording pass across both projects | → next audit
- FO-262-23 | cdr-import finishOwed.js: a session in flight, or one that stalled, is visible only in cdr-import's properties and triggers; the dashboard cannot read them. H3's run ledger should carry it (with FO-262-16) | → this cycle (H3)
- FO-262-24 | cdr-import autoImport.js processBulkQueue (the UI run): it still continues through "not fully rebuilt" dates with no stop, as before; only the headless run has the three-in-a-row rule | → decision (should the UI run stop too, or keep asking nothing for a PARTIAL date?)

DOCUMENTATION UPDATES NEEDED:
- docs/operator-state.md #56 (re-processing): its body still describes the manual chain step by step; add a pointer that #106 runs it (the CLAUDE.md index line already says so)
- docs/known-issues.md: no entry yet for "history correction was a manual chain" -> H1 / H2; add one if that file is to carry the backstory (fix-history has it)
- Still open from Batch 2: Regression Scenarios S70 / S38 / S47 / S56 could gain a line each for the dial-in guard and the "handed over" wording
- Otherwise done in this session: Operator State #106, S77, INV-44, fix-history FWO-1..5, architecture.md, README.md, next-steps.md, tests/README.md, CLAUDE.md index
---END BROAD SCAN IMPLEMENTATION SUMMARY---
