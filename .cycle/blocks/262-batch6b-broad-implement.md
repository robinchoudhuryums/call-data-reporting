---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F15 (EGC-1) — one large table could use the whole backup budget every run and starve the tables behind it.
- FO-261-24 (EGC-2) — a month written as parts (over 8 MB) was downloaded whole on every backup run.
- F16 (EGC-3) — the digest's freshness gate passed when a LATER date existed but the reported day was missing.
- F12 (EGC-4) — "Email to agent" missed an address registered under the agent's other department.
- F45 (EGC-5) — an orphan rename could complete with no Orphan Fix Log row.
- F56 (EGC-6) — `probeOutboundCallMix` classed unrelated calls as redials when the callee hash is NULL.
- F61 (EGC-7) — a mixed-case digest address backfilled to Neon gained a second row on its first edit; `alert_config` shared the shape.
- F62 (EGC-8) — under `CONFIG_SOURCE=neon`, every request that read Dept Config ran DDL first.
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/NeonBackup.gs
- apps-script/department-dashboard/Digest.gs
- apps-script/department-dashboard/IndividualReport.gs
- apps-script/department-dashboard/OrphanFix.gs
- apps-script/department-dashboard/script-7-admin.html
- apps-script/department-dashboard/OutboundReport.gs
- apps-script/department-dashboard/Alerts.gs
- apps-script/department-dashboard/DeptConfig.gs
- tests/unit/neon-backup.test.js, digest-freshness-gate.test.js, ir-send-to-agent.test.js, orphan-rename-neon.test.js, outbound-call-mix.test.js, config-neon-c3.test.js, dept-config-neon.test.js, cache-version-sync.test.js, cross-file-pins.test.js
- docs/fix-history.md, docs/operator-state.md (#12, #25, #28, #51), docs/regression-scenarios.md (S29, S31), docs/invariants.md (INV-70), docs/module-dependencies.md (regenerated), tests/README.md

CHANGES:
F15 | NeonBackup.gs | `nbMonthlyOrder_` rotates the queue: tables the last run did not reach, in the order they were waiting; then the one it left partial; then the rest. A table a capped record does not name counts as unreached. The three config tables are written before the monthly ones.
FO-261-24 | NeonBackup.gs | `nbPriorMonthText_` returns a parts month as its parts joined in order, so unchanged week windows are not re-read from Neon. The write order (part1 last) is untouched, and a window is still reused only when its MD5 matches.
F16 | Digest.gs | New `digestDayLanded_`: when a later date exists, the window's last business day is looked up on the source the digest reads (Neon, else the sheet). A missing day defers, then is sent at noon with "No data on file for <day>" wording. The preview asks the same question. A lookup that throws keeps the old answer.
F12 | IndividualReport.gs | `irRegisteredAgentEmail_`: the department's own row wins; otherwise another department's agent row is used, if the agent is on this roster and those rows agree on one address.
F45 | OrphanFix.gs, script-7-admin.html | The alias write is caught: the audit row records "ALIAS NOT ADDED", the Neon mirror and cache bust still run, and the response carries `aliasError`, which the modal shows in amber. With nothing changed at all it is still an error.
F56 | OutboundReport.gs | `prev_gap` is NULL for a call with no callee hash.
F61 | Digest.gs, Alerts.gs | Every writer stores a lower-cased address, then deletes a twin that differs only in case (after the upsert). `alert_config` gets the same one-row rule per department. The backfills take the first of a duplicated key, as the readers do; the digest reader lists the lower-case row first.
F62 | DeptConfig.gs | `ensureDeptConfigTableOnce_`: a 6-hour cache flag, set only after the DDL succeeded and removed by a failed read. The writers still run the DDL.

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,749 tests, 3,748 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean; `npm run ci:ui` all stages passed. Bite checks: 30 of 30 mutations turn the named test red, with an unmutated control green for each of the seven suites. Regression Scenarios: NOT walked — S29 and S31 gained a step and need the deployed dashboard; nothing here has run in Apps Script.
REGRESSION RISKS:
- F16: a weekday the company was closed but which is not in Company Holidays has no data and later days do, so its digest now waits until noon and says an import failed. Before, it went out at once with zeros and a note about the roster. Listing the day in Company Holidays avoids both.
- F16: a digest that needs the lookup reads one extra day of DQE rows.
- F12: a manager who used to be asked to type an address for a two-roster agent now sends to the registered one, and a different typed address is refused.
- F45: a rename with a failed alias now returns success with a warning instead of an error.
- F61: saving a digest or alert row deletes its case twin in Neon; only rows that differ in case alone are touched.
- F62: a column added to `dept_config` in code needs the flag's version bumped, or it can wait up to 6 h (a read that fails for want of it clears the flag).
INVARIANTS AT RISK: None broken. Touched and re-checked: INV-01 (same gates, validation and lock on every write path), INV-47 (action vocabulary unchanged; a rename whose alias failed logs `rename`), INV-54 (Dept Config accessors and fallback unchanged), INV-45 (digest schema unchanged), INV-70 (the gate, its retry and its cutoff are unchanged; "data exists" now means the day itself — the entry says so), INV-04 (names still match exactly), INV-30 (the new cache flag is registered as a non-report exception), INV-67 (the day lookup goes through the shared readers).
NET SCORE: 0 − 0 = 0 (none of the eight can be confirmed from the code as having fired this month: F61 and F62 need `CONFIG_SOURCE=neon`, F15 a run that spends its whole budget on one table. No new failure mode.)

OPERATOR ACTIONS / DEPLOY:
- If Health → "Neon backup — last run" reads `PARTIAL`, run `runNeonBackupNow()` until it reads `ok`; tables that were starved are reached first. | BLOCKS DEPLOY: N
- Only if you plan to set `CONFIG_SOURCE=neon`: re-run `backfillDigestConfigToNeon()` and `backfillAlertConfigToNeon()` after the deploy, then the two compare tools. | BLOCKS DEPLOY: N
- Walk the new steps in S29 and S31. | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-51 | Alerts.gs `alertsGatedAttempt_`: the daily alerts use the same "latest date is not earlier" test the digest had, so a missing day with a later one on file is assessed at once (the run then reads `EMPTY`, so it is visible, but nothing waits or names the hole); `digestDayLanded_` would fit | → next audit
- FO-262-52 | NeonBackup.gs step 5: the escalation scrub runs after the monthly tables, so while every weekly run ends on its budget it reads "scrub not reached" each time; the scrub after a delete and `runNeonBackupScrubNow()` still work | → next audit
- FO-262-53 | NeonBackup.gs `nbRecord_` / `nbMonthlyOrder_`: a run that records no tables (Neon unreachable, a whole-run failure) overwrites the outcome the queue order is read from, so the next run starts from the usual order again | → next audit

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote. Still pending from Batch 4: docs/invariants.md INV-16 does not list the `csrNameKeyer_` pair the guard compares (one line, for /sync-docs).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
