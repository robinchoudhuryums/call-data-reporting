---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F44 (SIG-1) — a single Skip Date saved from the Alerts modal was not honoured (Sheets turned it into a Date cell).
- F6 (SIG-2) — the backup scrub could report clean while a deleted escalation's text stayed in an archived backup workbook.
- F48 (SIG-3) — `runOutboundVettingCheck` reported a false MISMATCH when its window held an exception day with abandons.
- F58 (SIG-4) — the live smoke check passed a partial all-departments payload.
- F59 (SIG-5) — a day the silence watchdog read as INCONCLUSIVE was never re-assessed.
- F17 (SIG-6) — a department below its threshold that emailed nobody sat under an `ok` run.
- F18 (SIG-7) — alert reasons counted a `no-data` result as checked.
- F57 (SIG-8) — a per-call statement timeout was invisible, and the caption called it "unreachable".
- F47 (SIG-9) — the Health "setup()-managed sheets" row checked 12 of 15 sheets.
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/Alerts.gs
- apps-script/department-dashboard/Setup.gs
- apps-script/department-dashboard/NeonBackup.gs
- apps-script/department-dashboard/OutboundReport.gs
- apps-script/department-dashboard/SmokeCheck.gs
- apps-script/department-dashboard/DqeSilenceWatch.gs
- apps-script/department-dashboard/NeonRead.gs
- apps-script/department-dashboard/InboundReport.gs
- apps-script/department-dashboard/DirectCallReport.gs
- apps-script/department-dashboard/CallerLookup.gs
- apps-script/department-dashboard/SystemHealth.gs
- apps-script/department-dashboard/Config.gs
- apps-script/department-dashboard/script-1-core.html, script-3-overview.html, script-5-dept.html, script-8-insights.html, script-9-inbound-direct.html, script-10-escalations.html
- tools/ui-harness/build-harness.js, drive-admin.js
- tests/unit/status-signals.test.js (new), neon-backup.test.js, dqe-silence-watch.test.js, outbound-report.test.js, caller-lookup.test.js, brief-accordion.test.js, system-health.test.js, ch4-split-snapshot.test.js, snapshots/ch4-payloads.json
- docs/fix-history.md, docs/operator-state.md (#8, #20, #28, #44, #63), docs/per-call-capture.md, docs/neon-layer.md, docs/invariants.md (INV-34, INV-58), docs/client-ui-conventions.md, docs/regression-scenarios.md (S20, S21, S45, S79), docs/module-dependencies.md (regenerated), tests/README.md, CLAUDE.md

CHANGES:
F44 | Alerts.gs, Setup.gs | `alertSkipDatesCell_` reads a Date (or serial) cell back as ISO in the spreadsheet's timezone, inside the one sheet reader the run, the modal and the Neon backfill share. Saving formats that one cell as plain text before the value lands; a new row is written in place (growing a full grid) instead of appended. A fresh `setup()` pins the column.
F6 | NeonBackup.gs | The workbook chain gains `superseded(match)`: every tab physically present that no file name resolves to (shadowed, tombstoned, unindexed, or a half-written `~writing` tab). The scrub deletes each escalation one on every run; one Sheets refuses to delete that names a queued id, or cannot be read, keeps the ids queued and is named with its workbook. The per-object `staleArchive()` list it replaces is removed.
F48 | OutboundReport.gs | The "include exception days" override on the Inbound side is removed; both sides are computed as their reports serve them.
F58 | SmokeCheck.gs | `meta.partial` fails the `qcd-alldept` check, saying how many departments were reached; tested before the empty-list error that blamed queue mappings.
F59 | DqeSilenceWatch.gs, Config.gs | Unreadable days wait in `DQE_SILENCE_RECHECK` (at most 5, none older than 14 days) and are read before the run's own day. `dqeSilencePlan_` splits the days read into assess / waiting / lost; `dqeSilenceAssessDays_` applies the existing core in date order. A day still unreadable once a later one is readable is given up on by name (`WARN`).
F17 | Alerts.gs | `alertsOutcomeString_` leads `WARN`, naming the departments and how to add a recipient. Errors, log failures, LATE and EMPTY still lead.
F18 | Alerts.gs | `no-data` reasons are counted as "not assessed" rather than checked. The run's lead is unchanged (a quiet weekday in a small department reads this way).
F57 | NeonRead.gs, Config.gs, the seven per-call readers, SystemHealth.gs, six client fragments | `perCallReadFailed_` counts each failed read per surface (kind only, no error text) in `NEON_PERCALL_READ_FAILS`; a new Health row `percall-read` names the surfaces for a day. Payloads carry `meta.fallbackReason` (`timeout` / `error`, absent when Neon was down) and every caption takes its reason from `neonWhy_`.
F47 | SystemHealth.gs | `Exception Days`, `Partial Days` and `Callback Number Log` added; the test compares the row with `Setup.gs`'s own list.

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,737 tests, 3,736 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean; `npm run ci:ui` all stages passed (one new rendered check). The Health golden was regenerated: the diff is the new `percall-read` row and the three added fixture sheets (with the cell counts and callback-release hint that follow from them). Bite checks: 36 of 36 mutations turn the named test red (two tests were strengthened after a first pass of 34). Regression Scenarios: NOT walked — S20, S21, S45 and S79 gained steps and need the deployed dashboard; nothing here has run in Apps Script.
REGRESSION RISKS:
- F6: the queue drains all-or-nothing, so one archived tab Sheets never lets go of keeps EVERY queued id waiting until it is deleted by hand (FO-262-48). Before, it drained wrongly.
- F6: the scrub deletes unreachable escalation tabs even when they do not name a queued id. No reader of the store can reach them, and the store had already tried to delete them.
- F17: Health's "Daily alerts" row stays amber on every day a department without a recipient is below its threshold. That is the intent; expect it for departments with only an ALL manager not listed in `ALL_DEPT_NOTIFY_OPT_IN`.
- F59: a run after unreadable days reads up to six days instead of one (two reads each).
- F57: each failed per-call read writes one Script Property.
- F48: an older MISMATCH from this tool may have been false; re-run before reading anything into it.
INVARIANTS AT RISK: None broken. Touched and re-checked: INV-01 (no new public write; `saveAlertConfigRow` keeps its gate, validation and lock), INV-33 / INV-34 (trigger-only skip semantics and the 6-column schema unchanged), INV-44 (no new step name), INV-56 (no connection property), INV-58 (fallbacks still disclosed and never cached; a reason field added), INV-59 (the connect memo is unchanged, and a timeout does not trip it), INV-61 (the callback engine is untouched), INV-62 (the failure record holds no hash, number or error text), INV-12 (still fifteen sheets).
NET SCORE: 0 − 1 = −1 (none of the nine can be confirmed from the code as having fired this month, so all count NO. New failure mode, YES: F6 — a tab Sheets never deletes now holds the whole queue; documented in Operator State #28.)

OPERATOR ACTIONS / DEPLOY:
- If `NEON_BACKUP_SS_ARCHIVE` is set and an escalation was deleted since that rollover: open each archived backup workbook once and delete any `escalation…` tab the active workbook also has. The old scrub may already have dropped those ids from its queue, so the fixed one will not look for them by id (it does sweep such tabs whenever it next runs with an id queued). | BLOCKS DEPLOY: N
- After the deploy, run `runLiveSmoke()`. If the all-departments check now fails as PARTIAL, that is a real slow read (Operator State #31), not a new fault. | BLOCKS DEPLOY: N
- Check Health → "Daily alerts — last run" the next morning: an amber row names departments whose alert has no recipient. | BLOCKS DEPLOY: N
- Walk the new steps in S20, S21, S45 and S79. | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-47 | OutboundReport.gs / InboundReport.gs / DirectCallReport.gs / CallerLookup.gs per-call readers: a surface that keeps timing out still costs every viewer up to 30 s per load, because a fallback is never cached. Choice: remember a timeout for a few minutes and go straight to the sheet copy, or keep trying Neon on each load | → decision
- FO-262-48 | NeonBackup.gs `nbScrubPending_`: the queue drains all-or-nothing, so one tab that cannot be deleted holds every queued id (cap 150, then new deletes are counted as "could not be queued"); ids found nowhere could leave on their own | → next audit
- FO-262-49 | Alerts.gs `saveAlertConfigRow` / Util.gs `parseSkipDateRanges_`: a skip date in another format (`12/25/2026`) saves without a word and is ignored; the parser drops malformed tokens by design and the editor does not say so | → next audit
- FO-262-50 | DqeSilenceWatch.gs `runDqeSilenceCheckNow`: an inconclusive spot check returns no date and no reason | → next audit

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote. Still pending from Batch 4: docs/invariants.md INV-16 does not list the `csrNameKeyer_` pair the guard compares (one line, for /sync-docs).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
