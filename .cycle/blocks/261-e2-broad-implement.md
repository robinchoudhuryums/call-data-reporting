---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (expansion batch only)
New capabilities (G/ST):
- G4 — Caller Lookup states the journey-retention horizon (payload + page), and the INV-69 sweep now recognizes a row-level `.journey` read, the shape that let Caller Lookup slip past it
- ST2 (first slice) — a reader-contract registry: every report entry point that caps a window or reads per-call data declares its cap, exception-day handling, admin include switch, journey-horizon handling and cache tier, and one suite checks each declaration against the code
Files modified:
- apps-script/department-dashboard/CallerLookup.gs (meta.journeyHeldFrom), script-10-escalations.html (the horizon note)
- tests/unit/caller-lookup.test.js (G4; NeonRetention.gs loaded), tests/unit/neon-retention.test.js (the widened RH-1 sweep; #79 named in OutboundReport's reason), tests/unit/reader-contracts.test.js (NEW -- ST2), tests/README.md (the new suite)
- docs/fix-history.md (G4, ST2), docs/module-dependencies.md (regenerated)

CHANGES:
G4 | CallerLookup.gs, script-10-escalations.html | `getCallerLookup` sets `meta.journeyHeldFrom = neonJourneyHeldFromIso_(null)` when a prune is armed or has run AND the window's `from` is before it (best-effort, no read depends on it; both the Neon and the sheet-fallback paths carry it). The call list adds "Call paths are kept for a limited time: calls before <date> show only where they started and ended, not each step between." -- so an old call's short card reads as "path aged out", not "path was simple".
G4 | tests/unit/neon-retention.test.js | The RH-1 reader sweep's pattern gains `\b(r|row|rec|call)\.journey\b`; CallerLookup now passes because it discloses (it was invisible before). OutboundReport's allow-list reason names the #79 probe too (`obMixBucket_` is part of `probeOutboundCallMix`).
ST2 | tests/unit/reader-contracts.test.js | `CONTRACTS`: 34 entry points across the DQE reports, the Overview and queue reports, the agent app, the per-call reports and the admin per-call pages. Values: cap = report | own:<CONST> | none:<reason>; exceptions = applied | marked | delegated:<where> | none:<reason>; include = honoured | not read; journey = none | disclosed | omitted:<reason>; cache = 6h | 6h+degraded | own:<CONST> | delegated:<where> | none. "Reachable" = the entry plus every same-file function it calls, transitively. Checks are two-way where the opposite claim is testable (marked vs applied, none vs applied/marked, include, journey none vs read, 6h vs degraded, cache none). Four tests: completeness (a public function whose reach caps a window, names a per-call table or reads the journey must declare a contract unless it is an editor tool by name: probe / sample / score / run / diagnose / backfill), staleness, every contract matches, and a self-test that an overstated contract is caught.
Tests | caller-lookup.test.js | G4: the REAL getCallerLookup names the horizon when its window reaches before it, not when it is inside, not when no prune is armed; the client note's wiring.
Bite-checks: G4 server (the test AND the widened sweep both go red), G4 client; ST2 mismatch (removing setExceptionIncludeFromReq_ from the picker init fails its "honoured" contract) and ST2 completeness (a new public function naming inbound_calls with no contract fails). Each restored.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,261 tests, 3,260 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; claude-md-split green (the new suite is in tests/README.md); `npm run ci:ui` (CI=true) -- see the STATE entry for the result. No failures met on the way.
Regression scenarios: Caller Lookup on a number with calls older than the journey horizon (NEON_RETENTION armed) -- NOT APPLICABLE here (live deployment).

REGRESSION RISKS:
- G4: the note shows whenever the window reaches before the horizon, even when the matched calls are all newer (a disclosure, not a count).
- ST2: the registry reads code by same-file reach -- a promise kept in another file must be declared `delegated:`; the first slice does not check read SOURCES or the verdict span.

INVARIANTS AT RISK:
- INV-69 — extended (the sweep sees row-level journey reads; one more reader discloses).
- INV-62 — Caller Lookup's payload gains a date only; no hash or number.
None violated.

REFLECT:
- G4: (a) NO (new capability). (b) NO.
- ST2: (a) NO (new capability, test-only). (b) NO.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-8 | TransferRetries.gs getTransferRetries: the admin case list neither leaves out nor marks an exception day, where #81 / EXC-2 says a call-level view marks one (declared `none:` in the registry so the gap is visible) | → next audit
- FO-261-9 | the admin "include exception days" switch is not read by the Outbound report and its drills, the all-department queue report, the department-day abandons drill or the report emails (the registry records each as `not read`) | → decision (owner: is the include view meant only for My Department / IR / Insights / Missed / Inbound / Direct, or should these honour it too)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made. /sync-docs may want CLAUDE.md's C2 note ("what enforces this?") to point a new report RPC at tests/unit/reader-contracts.test.js.
---END BROAD SCAN IMPLEMENTATION SUMMARY---
