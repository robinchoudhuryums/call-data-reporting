---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F7 (filed PE-1) — an impossible calendar day (2026-11-31) is refused by both editors and the row parsers, and is never inlined into SQL as `'...'::date`
- F9 (filed PE-2) — the IR / Insights agent picker leaves exception days out; the #81 sweep gains a FUNCTION-level check keyed on the DQE row reads
- F8 (filed PE-3) — the team ans/day, the combined grand total and the team outbound /day are a dash below one credited agent-day, as each agent's figure is
- F10 (filed PE-4) — the Exception Days / Partial Days editors name the sheet rows whose date cannot be read
- F11 (filed PE-5, owner ruling 2026-11-25) — a one-department exception day also shortens that department's comparison window and workday counts
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/Util.gs (isCalendarIsoDate_, unreadableDateRow_, exceptionDayFromRow_, exceptionNotInSql_, partialMarkedDatesIn_, countWorkingDays_ dept, computeActiveAgentsInRange_ + individual_active:v3)
- apps-script/department-dashboard/Data.gs (computePriorWindow_ dept; E5 prior, emptySummary_, computeDeptQcdSnapshot_ pass dept; team + grand ansPerDay floor; summary:v29)
- apps-script/department-dashboard/ExceptionDays.gs, PartialDays.gs (calendar check in five verbs; `unreadable` on both inits)
- apps-script/department-dashboard/IndividualReport.gs (prevPeriod dept; individual:v16), InsightsReport.gs (prior + INV-35 counts dept; insights:v32), OutboundReport.gs (team obPerDay floor; deptOutbound:v2)
- apps-script/department-dashboard/dashboard.html (exc-unreadable / pd-unreadable notes), script-7-admin.html (dayEditorUnreadableNote_)
- apps-script/department-dashboard/CacheWarm.gs, OrphanFix.gs, script-8-insights.html (version tokens in comments)
- tests/unit/exception-days.test.js, partial-days.test.js, cross-file-pins.test.js, compute-summary.test.js / outbound-fallback.test.js / subqueue-access.test.js (version tokens)
- docs/fix-history.md (PE-1..5), docs/invariants.md (INV-28, INV-30, INV-35), docs/operator-state.md (#81), docs/conventions.md, docs/module-dependencies.md (regenerated), and the version tokens/tables in CLAUDE.md, architecture.md, conventions.md, known-issues.md, client-ui-conventions.md, operator-state.md, per-call-capture.md

Fix codes: scan F7 / F9 / F8 / F10 / F11 are filed as PE-1..PE-5 (bare `F#` collides with the Neon family).

CHANGES:
F7 / PE-1 | Util.gs, ExceptionDays.gs, PartialDays.gs | New PURE `isCalendarIsoDate_` (calendar arithmetic with the Gregorian leap rule -- no Date, so a test that mocks Date cannot break it) replaces the regex in `exceptionDayFromRow_` (and so `partialDayFromRow_`) and the `isNaN(new Date(...))` test in `saveExceptionDay`, `savePartialDay`, `savePartialDays`, `dismissPartialDaySuggestion`; `exceptionNotInSql_` and `partialMarkedDatesIn_` re-check before inlining (a cached / last-good list may predate the parser).
F9 / PE-2 | Util.gs | `computeActiveAgentsInRange_` runs `applyExceptionDays_(rows, dept)` on the Neon rows and on the sheet span (now collected as row objects first); `individual_active:v2` -> v3.
F9 / PE-2 | cross-file-pins.test.js | New "#81 / F9" test: every top-level dashboard function that calls `neonFetchDqeRows_` / `sheetFetchDqeRows_` / `dqeWindowRowSpan_` must call `applyExceptionDays_` / `exceptionDayFor_` / `queueSplitNarrowedCopy_` in that same function, or be listed in `EXCEPTION_DAYS_FN_ALLOWED` with its reason (9 entries: fetch helpers whose callers apply it, probes, the watchdog, the parity gate, orphan detection); a listed function that no longer reads DQE rows fails as stale.
F8 / PE-3 | Data.gs, OutboundReport.gs | `computeSummary_` totals.ansPerDay, `combineSummaries_` grand.ansPerDay and `deptObTotals_` obPerDay go through `perCreditedDay_` (null below PARTIAL_DAY_MIN_CREDITED_); the numerator/denominator pairs still ride along. summary:v28 -> v29, deptOutbound:v1 -> v2.
F10 / PE-4 | Util.gs, ExceptionDays.gs, PartialDays.gs, dashboard.html, script-7-admin.html | `unreadableDateRow_(cell, sheetRow, tz)` -> `{row, value}` for a non-blank date cell the parser rejects; `readExceptionDayRows_` / `readPartialDayRows_` collect them and both inits add `unreadable` only when non-empty; the editors show "N rows in the X sheet have a date this app cannot read, so they are not applied anywhere: row 3 ("9/22/2026") ... Type the date as YYYY-MM-DD (for example 2026-09-21), or delete the row." (textContent, first five rows named). ISO stays the only accepted format.
F11 / PE-5 | Util.gs, Data.gs, IndividualReport.gs, InsightsReport.gs | `countWorkingDays_(from, to, dept)` and `computePriorWindow_(from, to, dept)`: with a dept, `exceptionDayFor_(iso, dept)` (all-department days AND that department's own); without, unchanged. Passed by the E5 prior + `emptySummary_`, `computeDeptQcdSnapshot_`'s MTD workday counts, IR `prevPeriod`, Insights' auto prior and both INV-35 counts. individual:v15 -> v16, insights:v31 -> v32 (summary rides v29). Company, QCD all-department and per-call callers unchanged.
Tests | exception-days.test.js | F11 (count per dept / company, prior windows for Alpha vs Beta vs none, a window holding the day, computeSummary_'s meta.priorFrom, source pins for IR / Insights); F9 (an agent active only on an all-department day is not listed; another department's day leaves the picker alone); F7 (the validator's cases incl. leap years, the parser, the editor, a cached impossible day dropped from the SQL); F10 (row numbers + values, parked row still named, no field when clean, the client wiring).
Tests | partial-days.test.js | F8 (team, combined grand total and outbound: dash at 0.5, a figure at 1); F7 (all three partial verbs, the parser, a cached impossible day out of partialMarkedDatesIn_); F10 (row numbers, blank rows ignored, no field when clean).
Bite-checks: 12 mutations, each turns its test red and is restored -- F7 parser / SQL / editor, F8 team / grand / outbound, F9 behavioural (and the sweep separately), F10 both inits, F11 prior / count / E5 call.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,235 tests, 3,234 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) -- see the STATE entry for the result (run with the container's Playwright symlinked into the gitignored tools/ui-harness/node_modules, CHROMIUM_PATH=/opt/pw-browsers/chromium). Two failures on the first full run, both caused by this session and fixed: a stale `deptOutbound:v1` comment token (cache-version-sync), and EXD-3, whose test mocks `Date` without `Date.UTC` -- the first validator used a Date round-trip and threw there; rewritten as calendar arithmetic.
Regression scenarios: S68 (exception days), S73 (partial days), S11 / S14 / S37 (IR / Insights comparisons), S57 (My Department team pace) -- NOT APPLICABLE here (they need the live deployment); walk after the deploy.

REGRESSION RISKS:
- PE-2: the IR / Insights init calls do not send the admin's "include exception days" flag, so with the include view on, an agent active ONLY on an exception day is missing from the picker while the report body would count that day (FO-261-5).
- PE-5: the IR client's "Compare with" preview hint mirrors the prior window with all-department days only, so on a window touching a one-department day it can preview a range one day off the one the server uses (the request sends priorMode; the results are right) (FO-261-4).
- PE-5: a combined (parent) My Department view's per-dept prior windows can now differ by a day when only one of its departments has an exception day; each dept's chips compare against its own prior, as intended.
- PE-3: the team ans/day pill now hides (no figure) below one credited agent-day instead of showing an inflated number.
- Five cache prefixes miss cold for the first loads after deploy (expected).

INVARIANTS AT RISK:
- INV-01 — no new write: the editors' inits gain a read-only `unreadable` field; the verbs only validate more strictly.
- INV-28 / INV-35 — extended (a department's one-department exception days count as non-working for its own comparisons), by owner ruling; company callers unchanged.
- INV-30 — summary v29, individual v16, insights v32, individual_active v3, deptOutbound v2; cache-version-sync green.
- INV-53 — the picker's floater gate is untouched (rows are removed before classification, same classifier).
None violated.

REFLECT:
- PE-1 (F7): (a) NO -- needs a hand-typed impossible date (the date picker cannot produce one). (b) NO.
- PE-2 (F9): (a) NO evidence -- the only known exception day (09/21) predates November's windows, and an agent active only that day is unlikely. (b) YES (Low) -- the include-view picker gap above (FO-261-5).
- PE-3 (F8): (a) NO evidence (needs a window whose only active agents are marked under one day in total). (b) NO.
- PE-4 (F10): (a) NO evidence. (b) NO.
- PE-5 (F11): (a) NO evidence -- no one-department exception day is known in production. (b) NO.
Tally: 0 production fixes − 1 new failure mode = −1.

NET SCORE: 0 − 1 = −1

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-4 | script-6-ir.html: resolveComparisonWindow_ 'prevPeriod' preview — the client mirror of computePriorWindow_ reads all-department exception days only (`__EXCEPTION_DAYS__`), so its hint can differ by a day from the server's PE-5 window on a one-department day | → next audit
- FO-261-5 | IndividualReport.gs / InsightsReport.gs init + script-6-ir / script-8-insights init calls — the picker init ignores the admin's "include exception days" switch (no flag sent, no setExceptionIncludeFromReq_), so the include view's picker omits an agent active only on an exception day | → this cycle (fits Batch 7 beside F16)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (fix-history PE-1..5, INV-28 / INV-30 / INV-35, Operator State #81, conventions, the version tokens and tables, the regenerated module map).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
