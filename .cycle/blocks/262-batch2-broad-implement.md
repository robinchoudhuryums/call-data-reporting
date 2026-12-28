---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F3 -> CNH-1 + CNH-2 | a stored "number dialed in" is shown only when proven not the caller's own number; the hand-over repair covers both country-code forms and rows with no stored hash, records each run, and a Health row counts what is still stored
- F4 (the outbound half) -> CNH-3 | a call an employee places and hands to a colleague is the placer's outbound call, in the outbound capture and in the Direct build
- F51 -> CNH-4 | the QCD-vs-DQE and work-window census tabs keep no caller number
- F53 -> CNH-5 | the transfer-chain preview prints a caller cell's shape only
- F24 -> CNH-6 | the direct-line report import writes a name as text, never as a formula

NOT implemented (needs the owner):
- F4, the inbound half | the inbound capture still records a placed-and-handed-over call as an answered inbound call. Whether it should is the open question in Operator State #104 (FO-262-14).

New capabilities (G/ST): None

Files modified:
- apps-script/department-dashboard/Util.gs
- apps-script/department-dashboard/CallerLookup.gs
- apps-script/department-dashboard/OutboundReport.gs
- apps-script/department-dashboard/InboundReport.gs
- apps-script/department-dashboard/DirectCallReport.gs
- apps-script/department-dashboard/SystemHealth.gs
- apps-script/department-dashboard/script-9-inbound-direct.html
- apps-script/cdr-import/directCallMetrics.js
- apps-script/cdr-import/inboundCalls.js
- apps-script/cdr-import/outboundCalls.js
- apps-script/cdr-import/qcdDqeDiagnostic.js
- apps-script/cdr-import/directDialReport.js
- apps-script/cdr-import/propRegistry.js
- apps-script/cdr-import/buildDQEHistoricalData.js + apps-script/cdr-report/buildDQEHistoricalData.js (the INV-16 pair: the build-ledger rule version)
- tests/unit/dial-in-guard.test.js (new, 22 tests), tests/unit/outbound-handover.test.js (new, 12 tests)
- tests/unit/direct-call-metrics.test.js, inbound-xfer-abandon.test.js, qcd-dqe-diagnostic.test.js, inbound-calls.test.js, direct-dial-report.test.js (tests added)
- tests/unit/build-ledger.test.js, history-status.test.js, direct-call-report.test.js, direct-fallback.test.js, outbound-fallback.test.js, system-health.test.js (fixtures and pins updated)
- tests/unit/snapshots/ch4-payloads.json (regenerated: the new Health row), tests/README.md
- docs/operator-state.md (#104, #66), docs/per-call-capture.md, docs/invariants.md (INV-62, INV-30), docs/fix-history.md (CNH-1..6), docs/known-issues.md, docs/conventions.md, docs/architecture.md, docs/direct-extension-metrics-design.md (cache versions), docs/module-dependencies.md, CLAUDE.md

CHANGES:
F3 / CNH-1 | Util.gs | New shared guard: `dialInVerdict_` / `dialInShown_`. A stored dial-in is hashed in both country-code forms and compared with the party hash stored on the same row. `line` = show (a DIAL_IN_LABELS key, or a hash that is not the number's own); `party` = the caller's own number; `unknown` = no stored hash, or no HMAC_SECRET in the dashboard project; `none` = blank or under 10 digits. Only `line` is shown.
F3 / CNH-1 | CallerLookup.gs, InboundReport.gs (journey fallback), OutboundReport.gs | The call journey and the callback drill rows take their "dialed" value through the guard. Both Neon reads and both sheet fallbacks hand the caller hash to the shaper; it is never copied out.
F3 / CNH-1 | InboundReport.gs | "By advertised line" and the line x insurer cut: a row whose number may not be shown folds into `(none)` (counts add, average wait re-weighted) before labels are applied; the "list was cut" flag is judged on what the query returned. `inbound:v19`.
F3 / CNH-1 | DirectCallReport.gs, script-9-inbound-direct.html | The split read returns guarded rows: an unrepaired hand-over row reads `colleague` (what the repair stores) and carries no number; a number nothing proves is still counted "their direct line" but not listed, with `meta.lineNumbersWithheld` and a line in the CSV saying how many. `directCall:v10`.
F3 / CNH-2 | cdr-import/directCallMetrics.js, propRegistry.js | The repair also tests an 11-digit dial-in against its ten-digit form. Rows with no stored party hash are counted when nothing else proves their number a company line (`unproven`); `repairDialInHandOvers` leaves them and `repairUnprovenDialIns()` (new) clears them. Every applying run writes `DIALIN_REPAIR_LAST` / `DIALIN_REPAIR_LAST_RESULT` (counts only).
F3 / CNH-2 | SystemHealth.gs | Health row "Caller numbers stored as dial-ins" (`dialin-party`, Neon section): one bounded read per table, the readers' own verdict, counts and call dates only. Warns while rows remain or when HMAC_SECRET is unset.
F4 / CNH-3 | cdr-import/inboundCalls.js | New shared rule `icPlacedHandOverCutoff_` / `icPlacedHandOverRoots_`: the call BEGINS with a dial to an outside number, every Incoming leg starts after a dial to its own caller's number, and no other call transferred into it.
F4 / CNH-3 | cdr-import/outboundCalls.js, directCallMetrics.js | The outbound capture keeps such a call as the placer's (only the legs before the hand-over count toward connected, talk and attempts); the Direct build credits it as the placer's outbound call. The colleague's inbound direct call is unchanged.
F4 / CNH-3 | buildDQEHistoricalData.js (both copies), SystemHealth.gs | Not retroactive, so the build-ledger rule version is 2 and the dashboard's rule list names it (outputs Outbound, Direct, DirectCalls).
F51 / CNH-4 | cdr-import/qcdDqeDiagnostic.js | Both tab writers reduce phone-shaped caller and callee fields to their shape, as the log already did. Call ids and Call_Legs row numbers are untouched.
F53 / CNH-5 | cdr-import/inboundCalls.js | `icChainCallerInfo_` (now top-level and tested): the fall-through prints "(N-digit number)", "(anonymous)" or "(text, N chars)".
F24 / CNH-6 | cdr-import/directDialReport.js | `ddrSafeCellText_` puts the apostrophe back on a name starting with = + - or @ before it is written to the owner's tab.
(test fix) | tests/unit/history-status.test.js | Two H1 tests compared against a fixed date and failed on any other day; they now use the day the tab was published.

TEST RESULTS: passed. `TZ=America/Chicago node --test`: 3,599 tests, 3,598 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean; `npm run ci:ui` all stages passed. 28 bite checks, all biting. One real defect was caught on the way: the first version of the CNH-3 rule also matched a transfer's continuation (the OBX-1 fixture went red), which is why the rule requires the call to begin with the dial. Not walked, because they need a deployed project: S38, S46, S60, S67, S70 and the live Health page. The SQL added to two Neon reads has not run against real Postgres.

REGRESSION RISKS:
- The guard fails closed. A real company line is NOT shown where the row has no stored caller hash (an anonymous caller) or where the dashboard project has no HMAC_SECRET. In the second case every unlabelled dial-in disappears from every report; the new Health row says so.
- The two changed Neon reads (Direct split, Health probe) are untested against real Postgres. A failed Direct split read degrades to "split unavailable" as before; a failed Health probe reads "probe failed".
- CNH-3 puts a placed-and-handed-over call in `outbound_calls` while the inbound capture still stores it in `inbound_calls` under the same call id. A reader that assumes the two tables are disjoint is now wrong for these calls.
- After the dashboard deploy the Health `rule-register` row will warn and list every recorded date as built on rule v1 for Outbound / Direct. That is the ledger working as designed, but it is a standing warning until dates are re-imported or age out.
- `runOutboundVettingCheck` / `runDirectVettingCheck` compare against sheet-side counts that may not count the placer's dial; a date with hand-overs could show a small mismatch (FO-262-15).
- `repairUnprovenDialIns()` cannot tell a caller's number from a real line only anonymous callers dialed, and clears both. It is a separate run and #104 says so.
- Inbound "by advertised line": an extension-length stored value, formerly its own row, now folds into `(none)`.

INVARIANTS AT RISK: None broken. INV-62 is strengthened (its entry now names the guard and its test). Checked: INV-16 (pair in sync), INV-30 (two versions bumped, every doc table updated), INV-56 (30 s statement bounds, no connection properties), INV-58 (both sheet fallbacks go through the same guarded shapers), INV-60 (the caller-hash column is read by its existing position), INV-63 (the columns read directly are base columns), INV-44 (no new Pipeline Health step), INV-01 (the Health row only reads).

NET SCORE: 2 − 3 = −1
(Production fixes: CNH-1, a caller's number shown to managers on unrepaired rows; CNH-3, a real call missing from Outbound and Direct. CNH-2 / 4 / 5 / 6 are hardening. New failure modes, all documented: the guard hides a legitimate line when it has no proof; a hand-over call is in both tables until the owner rules; `repairUnprovenDialIns()` can clear a real line.)

OPERATOR ACTIONS / DEPLOY:
- Confirm `HMAC_SECRET` is set in the DASHBOARD project to cdr-import's value (#17). Without it every unlabelled dial-in is hidden; the Health row `dialin-party` warns. | BLOCKS DEPLOY: N
- Deploy the dashboard, then read Health -> Neon -> "Caller numbers stored as dial-ins". | BLOCKS DEPLOY: N
- Push cdr-import, then run `previewDialInHandOvers()`, take a Neon backup, run `repairDialInHandOvers()` (#104). Re-run it even if you ran it before this push: it now also catches the 11-digit form. | BLOCKS DEPLOY: N
- Decide whether to run `repairUnprovenDialIns()` (read #104 first). | BLOCKS DEPLOY: N
- Push cdr-report (its copy of the build file carries the rule version). | BLOCKS DEPLOY: N
- Expect the Health `rule-register` row to list dates built on rule v1 for Outbound / Direct; re-import them (#56) only if the few hand-over calls matter. | BLOCKS DEPLOY: N
- Owner ruling: is a placed-and-handed-over call an inbound record at all (FO-262-14)? | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `clasp push -f` from repo root, then Apps Script editor -> Deploy -> Manage deployments -> pencil -> Version: New version -> Deploy (or `scripts/deploy.sh .`)
- CDR Import: `cd apps-script/cdr-import && clasp push -f`
- CDR DQE Pipeline / CDR Reporting Tools: `cd apps-script/cdr-report && clasp push -f`

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-12 | dashboard DirectCallReport.gs probeDirectLineNumbers, OutboundReport.gs probeOutboundCallMix: both admin probes read stored dial-ins without the guard; the first LOGS numbers, so an unrepaired hand-over number can reach the execution log (the sweep is per file and these files pass it on their report code) | -> next audit
- FO-262-13 | dashboard AgentDay.gs viaClass: an unrepaired hand-over row is labelled "their direct line" on the agent panel's Direct tab (the number is not shipped; clears with the #104 repair) | -> next audit
- FO-262-14 | cdr-import inboundCalls.js: a placed-and-handed-over call is still an answered inbound record, so it is in both tables under one call id | -> decision (owner: keep it as an inbound record, leave it out of the inbound capture, or keep it and mark it)
- FO-262-15 | dashboard runOutboundVettingCheck / runDirectVettingCheck: the sheet-side counts they compare against may not count a hand-over placer's dial, so a date with hand-overs could read a small mismatch after CNH-3 | -> next audit
- FO-262-16 | cdr-import DIALIN_REPAIR_LAST(_RESULT): the repair's record lives in cdr-import's properties, which the dashboard cannot read; H3's run ledger for one-time repairs should take it as its first entry | -> this cycle (H3)
- FO-262-17 | dashboard Util.gs dialInVerdict_: a real line dialed only by anonymous callers is hidden (no stored hash); a per-execution set of numbers proven elsewhere to be company lines would show it | -> next audit

DOCUMENTATION UPDATES NEEDED:
- docs/next-steps.md: the cycle 262 row (Batch 2 done; the inbound half of F4 waits on the owner)
- docs/regression-scenarios.md: S70 (Direct calls split by arrival) and S38 could each gain a line for the guard -- an unrepaired row reads "via a colleague"; the Health row
- (Already done this session: Operator State #104 and #66, per-call-capture.md, INV-62 and INV-30, fix-history CNH-1..6, the cache-version tables, tests/README.md, CLAUDE.md)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
