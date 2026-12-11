---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: none from the scan; two owner-requested Neon-usage changes (2026-12-11), recorded as NB-1 and EG-1
New capabilities (G/ST): None
  - NB-1 — the weekly Neon backup re-downloads only the week windows that changed
  - EG-1 — cdr-import meters its own Neon reads (the last unmetered project)
Files modified: apps-script/department-dashboard/NeonBackup.gs; apps-script/cdr-import/neonEgress.js (new); apps-script/cdr-import/CDR Tools.js; apps-script/cdr-import/propRegistry.js; apps-script/cdr-import/neonWrite.js + apps-script/cdr-report/neonWrite.js (INV-16 pair); apps-script/cdr-import/autoImport.js; apps-script/cdr-import/bulkNeonFinish.js; apps-script/cdr-import/directCallMetrics.js; apps-script/cdr-import/inboundCalls.js; apps-script/cdr-import/outboundCalls.js; apps-script/cdr-report/neonEgress.js (wording); tests/unit/neon-backup.test.js; tests/unit/cdr-egress-metering.test.js; tests/README.md; docs/operator-state.md (#28, #47); docs/fix-history.md; docs/module-dependencies.md (regenerated)

CHANGES:
NB-1 | NeonBackup.gs | nbFetchMonthChunks_ takes the month's existing SINGLE file text (nbPriorMonthText_, date tables only), splits it at the week bounds (nbSplitPriorWindows_, binary search on each line's date; null on any doubt), and for each window first asks Neon for md5 of the SAME string_agg the fetch returns. A match keeps the window's file text (nbMd5Hex_ over UTF-8); a mismatch fetches as before. The month file stays byte-identical to a full fetch, so restore, ENG-1 finality, OFB-3 parts, tails and the ok/PARTIAL prefix are unchanged. Outcome gains ", N of M week window(s) unchanged, not re-read" only when N > 0. Parts months and escalation_activity (timestamptz) are never compared.
EG-1 | cdr-import/neonEgress.js (+ menu, registry) | cdr-report's meter copied with the same shape, key (NEON_EGRESS_MTD) and function names; viewer at CDR Tools -> Neon Mirror -> "Neon read volume (this project)". NEON_EGRESS_MTD registered as engine state.
EG-1 | neonWrite.js (both copies) + 5 cdr-import readers | Every cdr-import Neon reader meters: the call_history_dept id lookup ('mirror:cdr-id-lookup', typeof-guarded so the INV-16 line works in both projects; it left cdr-report's allowlist), bulk key lists, backfill date lists, ring backfill, PC-1 distinct, internal-wait preview, insurer hashes, ledger counts, direct owed-check.

TEST RESULTS: npm run ci 3,399 pass / 0 fail, INV-16 guard in sync, module-deps up to date after regeneration; npm run lint:gas clean (86 files). No client files changed (ci:ui not needed). Bite-checked: corrupting the reused text (2 fail) and reusing without the MD5 check (6 fail) both turn neon-backup red; removing two outboundCalls meters turns the cdr-import coverage tripwire red.
REGRESSION RISKS: NB-1 adds one tiny md5 round trip per week window of a month that has a file; a changed window costs hash + fetch (Neon compute, negligible egress). If Postgres md5 and Apps Script's MD5 ever disagree (non-UTF8 database), nothing is reused and the run behaves as before. EG-1 adds a Script Properties read+write per metered read (best-effort, never throws).
INVARIANTS AT RISK: INV-16 (neonWrite.js edited in both copies; guard passes). None otherwise.
NET SCORE: 0 production fixes − 0 new failure modes = 0 (both are new capability / cost reduction)

OPERATOR ACTIONS / DEPLOY:
- None | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `clasp push -f` from repo root, then Deploy → Manage deployments → New version (or scripts/deploy.sh .)
Deploy: CDR Import: `cd apps-script/cdr-import && clasp push -f`
Deploy: CDR Reporting Tools: `cd apps-script/cdr-report && clasp push -f` (neonWrite.js pair + meter wording)

FOLLOW-ON ITEMS:
- FO-261-24 | NeonBackup.gs NB-1: a month written as parts (> 8 MB) still re-downloads every window each run; reuse could split parts by window too | -> next audit

DOCUMENTATION UPDATES NEEDED:
- None (operator-state #28/#47, fix-history, tests/README updated in this change)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
