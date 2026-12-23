---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- CLR-1 (owner report 2026-12-23; not a scan finding) — Caller Lookup showed a list drawn from frozen tab copies as a number's whole history. Every result now says how far the call records reach, warns when they are short, and names the newest entry "Last contact on record".
New capabilities (G/ST):
- CLR-2 (owner request, same report) — for the days the call records lack, Caller Lookup searches the raw Call_Legs tabs for the number and lists what it finds first, marked as raw call data.
Files modified:
- apps-script/department-dashboard/CallerLookup.gs
- apps-script/department-dashboard/script-10-escalations.html
- apps-script/department-dashboard/dashboard.html
- apps-script/department-dashboard/styles.html
- tests/unit/caller-lookup.test.js
- tools/ui-harness/build-harness.js
- tools/ui-harness/drive-admin.js
- docs/per-call-capture.md, docs/operator-state.md (#54, #95), docs/regression-scenarios.md (S79), docs/fix-history.md, docs/module-dependencies.md (regenerated), tests/README.md, CLAUDE.md (index lines only)

CHANGES:
CLR-1 | CallerLookup.gs | New `clNeonCoverage_` (one metered statement per table, 30 s timeout: the newest `call_date`, and which held dates have any row), `clCoverageMeta_` (pure) and `clFinishCoverage_`. Every reply — live path and sheet fallback — carries `meta.recordsThrough` {inbound, outbound}, `meta.dataThrough` (the newest imported day, read from the DQE SHEET, never from Neon) and `meta.recordsBehind` {from, to} (the dates between the records and the newest imported day, capped at the range asked for; null when current). A table that cannot be read is "unknown", never "has nothing".
CLR-1 | script-10-escalations.html, dashboard.html, styles.html | New pure `clCoverageNote_` and `clLastContact_`. The result opens with "Last contact on record: <day> (inbound / outbound)" and a coverage note: one quiet line when the records are current; a warning box (role=alert) when the list comes from the tab copies, when days are not in the records yet, when days could not be reached, or when the raw data could not be searched. The sheet-fallback mark the server always sent is now read. An empty result is titled "No calls found in what could be searched" when coverage is short and repeats the coverage lines. The "Call data unavailable" text and the form's hint were reworded.
CLR-2 | CallerLookup.gs | New `clRawContext_` (the raw tabs held inside the range, via the existing `cbwOpenImport_` / `CDR_IMPORT_SS_ID`), `callerLookupRawSection_`, `clRawCallsFromGrid_` (pure), `clRawDigitForms_`, `clRawStart_`, `clRawDate_`, `clRawSeconds_`, `CL_RAW_COL_`. For each held date with NO per-call row for a direction, the tab is read three columns wide (caller, caller name, callee) and only a tab that names the number is read in full; 20 s budget, 31 tabs at most, days not reached are named in `meta.raw.unreached`. `rawCalls` entries carry callDate, callStart, dir, answered, talkSeconds, people (staff names only), legs — never a number, a caller's name or a call id. A call is judged and labelled by its own date. With Neon unreachable and no tab copy, the raw tabs alone can now answer (`meta.recordsUnavailable`) instead of "unavailable".
CLR-2 | script-10-escalations.html | New `clRawHtml_`: a "From the raw call data — not yet in the call records" group, listed before the record cards; the title counts "N from the raw call data".
CLR-1, CLR-2 | tests/unit/caller-lookup.test.js | +10 tests (28 total): the coverage rule; live path; fallback; the raw reading (queue zero-talk legs, placed-and-handed-over calls, recording legs, staff names only, no number / caller name / call id); column and time parity with cdr-import's `IC_COL` / `icParseTs_`; only uncovered dates are opened; no-Neon-no-tabs; the budget; a throwing tab; the screen's note and last-contact rule. Two older source pins updated for the reworded lines.
CLR-1, CLR-2 | tools/ui-harness/build-harness.js, drive-admin.js | `getCallerLookup` mock with three cases and six rendered-page checks on the Caller Lookup modal.

TEST RESULTS: passed — `TZ=America/Chicago node --test`: 3,672 tests, 3,671 pass, 0 fail, 1 skipped (by design). INV-16 guard in sync; module-deps up to date; `npm run lint:gas` clean (93 files, 3 projects); `npm run ci:ui` all stages passed. Bite checks: 54 of 54 mutations turn the named test red. Regression Scenarios: NOT walked — S79 (new) and the Caller Lookup part of S38 need the deployed dashboard; nothing here has run in Apps Script.
REGRESSION RISKS:
- Every lookup now opens the CDR Import workbook (when `CDR_IMPORT_SS_ID` is set), scans the DQE date column once and runs two more Neon statements. The raw search is capped at 20 s, but the workbook open is not bounded; lookup time on the live project is unmeasured.
- The raw reading is an approximation of the capture (direction from the earliest leg naming the number; answered only with talk time). It can differ from the record the capture later writes for the same call. It is labelled as raw data and is replaced by the record once the date is copied.
- With Neon unreachable and no tab copy, a lookup that used to say "Call data unavailable" now shows raw-data results under a warning. Intended.
- `getCallerLookup`'s reply gained `rawCalls` and five `meta` fields; its only consumer is the Caller Lookup modal. `callerLookupSheetFallback_` gained three parameters; its only caller is `getCallerLookup`.
INVARIANTS AT RISK: None. Checked: INV-01 (no write added), INV-56 (no connection properties; 30 s statement timeout), INV-58 (fallback still disclosed and never cached — and now shown), INV-62 and the Caller Lookup privacy model (number matched in memory; no number, hash, caller name or call id in a raw call — pinned), INV-02 (raw cells read as display values), the OD-3 egress sweep (both new reads metered as `caller-lookup`).
NET SCORE: 1 − 1 = 0 (CLR-1 fired in production this month: YES, new failure mode: NO. CLR-2 is new capability, so (a) NO; (b) YES — the raw reading can misread a call, and the lookup now depends on a second workbook; both documented.)

OPERATOR ACTIONS / DEPLOY:
- Confirm `CDR_IMPORT_SS_ID` is set on the dashboard project (Operator State #95). Without it the warning still appears but the raw call data is not searched, and the screen says so. | BLOCKS DEPLOY: N
- After the deploy, walk S79 once — in particular compare one raw-data call's time and person with the raw tab's own rows. | BLOCKS DEPLOY: N
Deploy: Department Dashboard — `scripts/deploy.sh . <dashboard-deployment-id>` (or `clasp push -f` from the repo root, then Apps Script editor → Deploy → Manage deployments → pencil → Version: New version → Deploy). No cdr-import or cdr-report push is needed for this change (the H2 / H3 pushes are still owed separately).

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-30 | cdr-import inboundCalls.js / outboundCalls.js: the per-call records still have no sheet primary — when the Neon write fails, nothing durable holds the capture's own record (journey, queue path) until the date is copied later; CLR-2 is a plain reading, not that record | → roadmap
- FO-262-31 | dashboard, the other Neon-fallback surfaces (Outbound report, callbacks, heatmap, agent-day, journey drill): each prints the tab copy's "through" date, but none was checked for whether it warns when that date is well behind the newest imported day, as Caller Lookup now does | → next audit
- FO-262-32 | dashboard CallerLookup.gs: lookup time with the workbook open and the raw search is unmeasured on the live project; if slow, the coverage read could go first and the workbook be opened only when something is behind | → next audit
- FO-262-33 | dashboard CallerLookup.gs `clRawCallsFromGrid_`: the raw reading has no parity test against the capture's own record for the same legs (direction / answered / first agent); only the column map and time parsing are pinned | → next audit

DOCUMENTATION UPDATES NEEDED:
- None beyond what this session wrote (per-call-capture.md Caller Lookup section, operator-state #54 and #95, S79, fix-history CLR-1 / CLR-2, tests/README.md, CLAUDE.md index). Still open from earlier sessions: the items listed in the H3 block.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
