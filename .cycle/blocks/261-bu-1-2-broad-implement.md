---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: BU-1 -- `DQE_UPSERT_UNTIL`, an end-date ceiling for cdr-report's `backfillDQEHistoryUpsert` beside the existing `DQE_UPSERT_SINCE` floor; BU-2 -- the same upsert writes inline literals (INV-68) through neonWrite.js's DQE head / tail / tuple instead of 37 bound values per row (owner request 2026-12-07: the first re-import batch mirrored ~50 rows a minute)
New capabilities (G/ST): None
Files modified: apps-script/cdr-report/neonbackfill.js, apps-script/cdr-report/propRegistry.js, tests/unit/neon-backfill-resume.test.js, docs/operator-state.md, docs/fix-history.md, docs/neon-layer.md, tests/README.md, .cycle/STATE.md

CHANGES:
BU-1 | neonbackfill.js, propRegistry.js | `DQE_UPSERT_UNTIL` (YYYY-MM-DD) skips rows after it -- a skip, never a stop, since the sheet is not reliably date-ordered (INV-67); an unreadable value is ignored and logged; a ceiling before the floor writes nothing and says so; the start log names the ceiling. Registered as a `tool` property.
BU-2 | neonbackfill.js | The hand-built bound INSERT ... ON CONFLICT is replaced by `neonInsertInline_(conn, DQE_INSERT_HEAD_, DQE_INSERT_TAIL_, batch, dqeInlineTuple_, dqeBoundInsert_)` -- the identical SQL (COALESCE on queue_split and the after-hours pair) from the INV-16 neonWrite.js, with the bound insert as the oversize-row fallback. BATCH_SIZE 50 -> 200 (now only the commit + resume unit; statements are packed by size). CRT-4 lost-cell keep, T-8 resume pointer and the time limit unchanged.
BU-1/2 | neon-backfill-resume.test.js | The fake connection decodes inline VALUES back into per-row values so every existing assertion still reads; new tests: window, ceiling alone, unreadable / inverted ceiling, inline == bound value for value, 200-row commits packed by size. Bite-checked: ceiling dropped, refusal dropped, batch back to 50, tuple drift in neonWrite.js -- all BITE.
Docs | operator-state (DQE_UPSERT_* paragraph, #56), fix-history (BU-1/BU-2 row), neon-layer (INV-68 paragraph), tests/README | Described the ceiling, the window-change rule and the speedup.

TEST RESULTS: passed -- 3,340 pass / 1 skipped / 0 fail (TZ=America/Chicago); lint:gas clean; INV-16 guard clean; module-deps up to date. No Regression Scenario covers the cdr-report backfill tools (S28/S33/S34 are the import path, untouched).
REGRESSION RISKS: (1) A partial run's resume pointer is keyed on the sheet fingerprint, not the window -- changing SINCE/UNTIL mid-run resumes at the old index under the new window (pre-existing for SINCE; documented in operator-state, FO-261-18). (2) Inline statements are larger per round trip; packing stays under NEON_INLINE_STMT_CHARS_ (30000) as on the daily writers.
INVARIANTS AT RISK: None -- INV-16 (neonWrite.js untouched, guard clean), INV-67 (ceiling skips, never stops), INV-68 (now one more writer on it, inline == bound pinned).
NET SCORE: 2 production fixes (both slowed the batch the owner is running now) − 0 new failure modes = 2

OPERATOR ACTIONS / DEPLOY:
- Per re-import batch, set cdr-report Script Properties `DQE_UPSERT_SINCE` / `DQE_UPSERT_UNTIL` to the batch's first / last date, then run `backfillDQEHistoryUpsert()`; clear both when every batch is done | BLOCKS DEPLOY: N
- Change the window only after a run reports finished (or delete `DQE_UPSERT_RESUME` first) | BLOCKS DEPLOY: N
Deploy: CDR Reporting Tools: `scripts/deploy.sh apps-script/cdr-report` (or `cd apps-script/cdr-report && clasp push -f`)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-17 | cdr-report neonbackfill.js: `backfillDQEHistory` (the DO NOTHING variant) and `backfillQCDHistory` still bind every value per row; the same INV-68 switch would speed them up | → next audit
- FO-261-18 | cdr-report neonbackfill.js backfillDQEHistoryUpsert: the resume pointer is not keyed on the SINCE/UNTIL window, so changing the window mid-run resumes at the old index (documented only) | → next audit

DOCUMENTATION UPDATES NEEDED:
None (done in this commit)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
