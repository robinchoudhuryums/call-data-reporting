---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (expansion batch only)
New capabilities (G/ST):
- ST4 — Release readiness on the Health page: one row per held manager surface (the 6c outbound views #63, the alert manager layer #77, coaching #48, callback numbers #95) saying which preconditions hold; the two release checks (`runOutboundVettingCheck`, `probeCallbackNumberLookup`) now record their verdicts so the rows can read them
Files modified:
- apps-script/department-dashboard/SystemHealth.gs (RELEASE_*_MAX_AGE_DAYS_, releaseReadinessRows_, healthReleaseRows_ + its call), Util.gs (releaseRecordOutcome_), OutboundReport.gs (runOutboundVettingCheck wrapper; the body is now outboundVettingCheckRun_), CallbackWorklist.gs (probeCallbackNumberLookup wrapper; the body is now callbackNumberLookupProbe_), Config.gs (four PROP_REGISTRY_ engine entries), script-9-inbound-direct.html (the section title)
- tests/unit/release-readiness.test.js (NEW), outbound-report.test.js + callback-worklist.test.js (the recorders), tests/unit/snapshots/ch4-payloads.json (the new section), tests/README.md
- docs/operator-state.md (#63 step 2, #95), docs/fix-history.md (ST4), docs/module-dependencies.md (regenerated)

CHANGES:
ST4 | OutboundReport.gs, CallbackWorklist.gs, Util.gs, Config.gs | Each tool keeps its public name as a thin wrapper: `assertAdmin_()` FIRST (a refused caller writes nothing), run the unchanged body, record `<KEY>_LAST` (ISO) + `<KEY>_LAST_RESULT` (the verdict line, 500 chars) through `releaseRecordOutcome_` (best-effort), and record `ERROR: ...` before re-throwing a throw. Keys: `OUTBOUND_VETTING_LAST(_RESULT)` (not touched by the tool's own self-clear, which deletes an explicit window-key list) and `CALLBACK_PROBE_LAST(_RESULT)`, registered as engine state.
ST4 | SystemHealth.gs | Pure `releaseReadinessRows_(state)`: outbound -- Neon configured, a vetting run recorded, reading `ok parity`, within 30 days (none of it once released); alert layer -- the daily alerts trigger installed (+ "walk S63"); coaching -- always held (a code release), ready after an armed engine with its trigger and a clean (`ok`) last run; callback numbers -- #63 released, `CDR_IMPORT_SS_ID`, `HMAC_SECRET`, the log sheet, the last lookup check GOOD (within 30 days while still off). ok = released and sound or held and ready; muted = held, value names the next step, hint lists all and the operator item; warn = the switch is on while one fails. `healthReleaseRows_` (fast half, after the outcome rows so the trigger map is filled) only READS: properties, the trigger map, `OUTBOUND_VETTING_GATE_`, the log sheet's presence.
ST4 | script-9-inbound-direct.html | `HEALTH_SECTIONS_.release` = "Release readiness (held manager surfaces)".
Tests | release-readiness.test.js (5), outbound-report.test.js + callback-worklist.test.js (1 each) | The four rows held / ready / released / warn; ok parity vs MISMATCH / INCONCLUSIVE / FAILED / ERROR / stale; vetting irrelevant once released; coaching's armed-and-clean rule; each #95 term; the callback switch on before #63 warns; the section reads recorded state and never probes or writes; the recorders write on every run and throw, and nothing for a refused caller.
Bite-checks: 5 mutations, each turns its test red and is restored -- the ok-parity rule, the warn-when-on rule, the callback's #63 term, the wrapper's admin-first gate, the probe's recording.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,291 tests, 3,290 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) all stages passed (re-run on the clean commit, since the bite-checks overlapped the first run). Failures met on the way, all from this session: the five CH-4 Health goldens (the intended new section -- regenerated, additions only); the prop-registry reverse check until the Health reader referenced the four new keys by name.
Regression scenarios: S20 / S29-adjacent Health page reading, S46 (the 6c release), S63, S64, S74 -- NOT APPLICABLE here (live deployment); after the deploy, open Admin > Health > Release readiness, then run runOutboundVettingCheck once and see its row pick up the verdict.

REGRESSION RISKS:
- ST4: `runOutboundVettingCheck` / `probeCallbackNumberLookup` now write two Script Properties per run (admin-only; the store's 500 KB quota is watched by the props-store row, #53).
- ST4: the rows judge only what the code can see -- the S63 walk, the #63 one-commit flip and the #48 gate swap stay manual, and the hints say so.

INVARIANTS AT RISK:
- INV-01 — the recorders write Script Properties, not a sheet, and only after the admin gate; the Health rows read only.
- INV-44 / OPS-8 — the new `*_LAST_RESULT` values are verdict lines, read by these rows only (not by `healthOutcomeIsBad_`).
None violated.

REFLECT:
- ST4: (a) NO (new capability). (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy (the rows read "no run recorded" until each tool is run once after it). | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- None

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #63 / #95, fix-history ST4, tests/README.md, the regenerated module map). /sync-docs may want CLAUDE.md's System Health bullet to name the Release readiness section.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
