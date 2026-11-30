---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F5 (filed SF-1) — a digest run that loses the script lock retries its window; argument-free, admin-gated `resendDailyDigests()` / `resendWeeklyDigests()` / `resendMonthlyDigests()` (+ `resendDigests(req)`) are the recovery every message now names
- F33 (filed SF-2) — the digests and the Daily Call Queue Report name the exception days their figures leave out
- F32 (filed SF-3) — the "callers not called back" alert reason skips exception days, as agent-low does
- F6 (filed SF-4) — coaching delivery runs its schema step before the project-wide lock and stamps its start, so a killed run reads INTERRUPTED on Health
- F34 (filed SF-5) — the daily alerts trigger emails the admins the departments whose alert errored
- F35 (filed SF-6) — coaching claims a failed send's pending batch under the lock, so two overlapping runs cannot both email it
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/Digest.gs, QueueReportEmail.gs, AlertReasons.gs, Coaching.gs, Alerts.gs, SystemHealth.gs, Config.gs (PROP_REGISTRY_)
- tests/unit/digest-freshness-gate.test.js, queue-report.test.js, exception-days-rest.test.js, alert-reasons.test.js, coaching.test.js, alerts-readiness.test.js
- docs/fix-history.md (SF-1..6), docs/operator-state.md (#12), docs/module-dependencies.md (regenerated)

Fix codes: scan F5 / F33 / F32 / F6 / F34 / F35 are filed as SF-1..SF-6 (bare `F#` collides with the Neon family).

CHANGES:
F5 / SF-1 | Digest.gs | `sendDigestsForCadence_` returns `{ outcome, attempted, sent, failures, window }` (skipped-lock / no-window / already-sent / sent) and no longer emails on a lock skip; new `runOpts.manual` (no marker read / write) and `runOpts.onlyEmails`; a partly failed run records `DIGEST_FAILED_<cadence>` = { toIso, emails }. `digestGatedAttempt_` schedules the one-shot retry on a lock skip (`DIGEST_LOCK_RETRY_MAX_` = 2 per window, counter `DIGEST_LOCK_RETRY_<cadence>`) and emails the admins only when the retries run out. New `resendDailyDigests` / `resendWeeklyDigests` / `resendMonthlyDigests` / `resendDigests(req)`: admin-gated; a window nobody received goes out whole (claiming the marker); a claimed window goes only to the recorded failed recipients; otherwise refused unless `force`. Every recovery text (run records, the failure email) names the re-send functions, never a `_` function.
F5 / SF-1 | Config.gs | `DIGEST_LOCK_RETRY_` / `DIGEST_FAILED_` registered as engine prefixes.
F33 / SF-2 | Digest.gs, QueueReportEmail.gs | The digest shell gets `ekExceptionNoteRow_(exceptionDaysNoteFor_(from, to, dept))` before the core rows (both formats; the zero-tile callout stays); the queue report's local shell gets a muted row from `exceptionNoteText_(exceptionDaysNoteFor_(targetIso, targetIso, null, true))` -- company view, a one-department day named with its departments.
F32 / SF-3 | AlertReasons.gs | The callbacks reason: an exception day for the dept is logged `skipped` ("Exception day ... -- not assessed"); the two-workday walk uses `metricsOffDayFn_(dept)`.
F6 / SF-4 | Coaching.gs, SystemHealth.gs, Config.gs | `coachingEnsureTable_` runs before `tryLock` (closes the connection and rethrows on failure, as before); `runCoachingDelivery_` and `runCoachingDeliveryNow` stamp `COACHING_DELIVERY_STARTED`; the error path also stamps `COACHING_DELIVERY_LAST`; the Health `out-coaching` row carries the START prop (the ENG-5 INTERRUPTED rule); the F3 comment corrected.
F34 / SF-5 | Alerts.gs | New `alertsNotifyDeptErrors_(dateIso, results)` on the trigger path after the outcome is recorded: department `error` rows (reason rows excluded) -> one admin email with the failed departments, those sent, and the re-send note.
F35 / SF-6 | Coaching.gs | `COACHING_NOTIFY_PENDING` is read AND deleted right after the commit, before the lock is released; the send uses the claimed copy; a failed send re-parks the whole batch (unchanged); the post-send delete is gone.
Tests | digest-freshness-gate.test.js | SF-1: lock skip -> retry 1, retry 2, then give up with one admin email naming resendDailyDigests and no hidden function; the next free run sends and clears the counter; a partial failure records only the failed recipient, the re-send reaches only them and leaves the marker, a second re-send is refused, force re-sends everyone; a window nobody received goes out whole; non-admins refused. SF-2: a digest names an exception day. Bite-checked (retry branch disabled -> red).
Tests | queue-report.test.js, exception-days-rest.test.js | SF-2: the queue report names a one-department day (company view, escaped reason) and adds nothing when none; both senders on the pin list.
Tests | alert-reasons.test.js | SF-3: an exception day is not judged; a dept exception day on the previous workday moves the judged callers back a day. Bite-checked both halves.
Tests | coaching.test.js | SF-4: the DDL never runs under the lock; START is stamped before the run and an error still stamps LAST; the Health row carries the START prop. SF-6: the pending batch is gone from the property before its email is sent. Bite-checked both (DDL under the lock; no claim delete).
Tests | alerts-readiness.test.js | SF-5: one admin email for a department error, reason rows not counted, nothing on a clean run. Bite-checked.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,221 tests, 3,220 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`. `npm run ci:ui` NOT run: no client file changed and no payload a client reads changed.
Regression scenarios: S20 / S21 (alerts), S29 (digests), S64 (coaching), S65 (alert reasons), S68 (exception days) -- NOT APPLICABLE here (they need the live deployment and the triggers); walk after the deploy.

REGRESSION RISKS:
- SF-1: a lock-retry fires an hour later and may land after noon -- it still sends (fresh data), unlike a freshness deferral, which is intended.
- SF-1: `resendDigests({ force: true })` re-sends everyone by design; the plain re-send refuses that case.
- SF-2: a digest whose tiles are zero because of an exception day now shows the general note AND the existing zero-tile callout (mild repetition, both true).
- SF-6: a run killed between claiming the pending batch and its send loses that re-email (the flags are on the worklist).

INVARIANTS AT RISK:
- INV-01 — `resendDigests` and the three wrappers are public but admin-gated and write no spreadsheet (Script Properties only).
- INV-45 — the run-claim marker semantics are unchanged for trigger runs; manual re-sends neither read nor write it except a whole-window send, which claims it as a trigger run would.
- INV-75 — no new recipient path: the new emails go to `getAdminEmails_()` through `sendAppEmail_`.
None violated.

REFLECT:
- SF-1: (a) fired this month? NO evidence (needs lock contention at the digest hour). (b) new failure mode? NO.
- SF-2: (a) NO evidence for November (exception days exist; no digest / queue window known to cover one this month). (b) NO.
- SF-3: (a) NO (needs the callbacks reason configured and an exception day). (b) NO.
- SF-4: (a) NO. (b) NO.
- SF-5: (a) NO evidence. (b) NO.
- SF-6: (a) NO. (b) YES (Low) -- a kill between the claim and the send loses the carried re-email.
Tally: 0 production fixes − 1 new failure mode = −1.

NET SCORE: 0 − 1 = −1

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. The new re-send functions appear in the editor's Run menu as resendDailyDigests / resendWeeklyDigests / resendMonthlyDigests. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
None

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (fix-history SF-1..6, Operator State #12). /sync-docs may want #48 to mention COACHING_DELIVERY_STARTED and the regression scenario S29 to walk a re-send.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
