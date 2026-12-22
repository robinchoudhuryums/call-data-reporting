# Cycle State — resume note

## Current
Cycle: 262
Phase: implement
Scope: broad (/broad-scan, whole codebase)
Test Command: node --test
Subsystem cycles since last Seams audit: 0
Updated: 2026-12-22
(Cycle seeded 2026-10-13 at the /sync-commands to claude-workflow-tools
v1.43.0: the new CYCLE OPEN step increments this field, and the blocks are
numbered by session up to 258, so the next audit opens cycle 259. The Seams
counter starts at 0 here because no earlier count was kept.)

## Open follow-on items
(One line each: ID | where -- what | -> disposition. Rule: the FOLLOW-ON IDS step of the implement commands, since the 2026-11-23 command sync. Older follow-ons are still prose inside the entries below and carry no IDs.)
- FO-261-1 | Data.gs computeSummary_ (+ IR / Insights): the prior / trend window still takes the CURRENT window's queue-split verdict, so a mapping that changed mid-span narrows the prior to zero; a per-window verdict needs one pass per window | confirmed as F8 (Cycle 262)
- FO-261-3 | cdr-import autoImport.js processIntegratedHistory block 6: a daily Direct write that misses Neon is still not put in the pending ledger; the retention prune (day 15) is the backstop since PCC-1, so with no prune trigger (#43) nothing catches it | -> this cycle (H2 heals it; H1 now shows it as owed on the History Status tab)
- FO-261-4 | script-6-ir.html resolveComparisonWindow_ 'prevPeriod' preview: the client mirror of computePriorWindow_ reads all-department exception days only, so the hint can differ by a day from the server's PE-5 window on a one-department day (the request sends priorMode; results are right) | -> this cycle (Batch 5)
- FO-261-8 | TransferRetries.gs getTransferRetries: the admin case list neither leaves out nor marks an exception day (EXC-2 says a call-level view marks one) | confirmed as F33 (Cycle 262)
- FO-261-17 | cdr-report neonbackfill.js: `backfillDQEHistory` (DO NOTHING) and `backfillQCDHistory` still bind every value per row; the INV-68 inline switch would speed them up | -> this cycle (Batch 7)
- FO-261-24 | NeonBackup.gs NB-1: a month written as parts (> 8 MB) still re-downloads every window each run; reuse could split parts by window too | -> this cycle (Batch 6b)
- FO-261-26 | tools/ui-harness drive-brief-release.js: the fixture dept has its own answer target, so the "Default target" chip never renders in the harness; its manager wording is pinned by brief-release.test.js only | -> this cycle (Batch 8)
- FO-261-18 | cdr-report backfillDQEHistoryUpsert: the resume pointer is not keyed on the DQE_UPSERT_SINCE/UNTIL window, so a window change mid-run resumes at the old index (documented only) | confirmed as F35 (Cycle 262)
- FO-262-4 | cdr-import, Build Ledger: nothing lists which dates the bulk archive wrote before BRS-7 (short CSR third-queue counts possible); the ledger's CSR rows written in one batch (many dates within a minute) identify them -- a read-only lister | -> this cycle (Expansion H3)
- FO-262-5 | cdr-import autoImport.js processBatchArchive: the CDR "Text" columns (FGH / NOP / UVW) come from the raw value, so a lone numeric token Sheets coerced is archived as a Number | -> next audit
- FO-262-6 | dashboard SystemHealth.gs healthRuleRegisterRow_: the hint's "Dates before <first> were built before the ledger began" uses the earliest recorded call date, not the ledger's first write (`began`, which BRS-9 now computes) | -> next audit
- FO-262-7 | cdr-import historyStatus.js hsOwed_: the `:neon` Pipeline Health outcomes are parsed but not used; with Neon unreachable no Neon gap is judged, though a logged mirror failure could still say one is owed | -> this cycle (H2)
- FO-262-8 | cdr-import historyStatus.js: the owed rule has not met real data; the first published tab may list dates that are fine (a `direct_calls` list never written for older dates, a per-call zero on a real working day) -- read it and adjust the evidence rule before H2 acts on the list unattended | -> this cycle (H2, first step)
- FO-262-9 | cdr-import historyStatus.js: a date wrongly listed has no dismiss; it stays until it leaves the 30-day window | -> next audit
- FO-262-10 | cdr-import autoImport.js: the catch-up trigger path (pending imports finished by the one-shot trigger) does not republish the History Status tab; the nightly prune does | -> this cycle (H2)
- FO-262-11 | cdr-import autoImport.js daily QCD write: a `-guard` failure row appears to be logged before the same run's success row, so a newest-wins reader (hsParseHealth_ included) would not see it | -> next audit
- FO-262-12 | dashboard DirectCallReport.gs probeDirectLineNumbers, OutboundReport.gs probeOutboundCallMix: both admin probes read stored dial-ins without the CNH-1 guard; the first LOGS numbers, so an unrepaired hand-over number can reach the execution log | -> next audit
- FO-262-13 | dashboard AgentDay.gs viaClass: an unrepaired hand-over row is labelled "their direct line" on the agent panel's Direct tab (number not shipped; clears with the #104 repair) | -> next audit
- FO-262-14 | cdr-import inboundCalls.js: a placed-and-handed-over call is still an answered inbound record, so it is in both tables under one call id (the inbound half of scan F4) | -> decision (owner: keep it as an inbound record, leave it out of the inbound capture, or keep it and mark it)
- FO-262-15 | dashboard runOutboundVettingCheck / runDirectVettingCheck: the sheet-side counts they compare against may not count a hand-over placer's dial, so a date with hand-overs could read a small mismatch after CNH-3 | -> next audit
- FO-262-16 | cdr-import DIALIN_REPAIR_LAST(_RESULT): the repair's record lives in cdr-import's properties, which the dashboard cannot read; H3's run ledger should take it as its first entry | -> this cycle (H3)
- FO-262-17 | dashboard Util.gs dialInVerdict_: a real line dialed only by anonymous callers is hidden (no stored hash); a set of numbers proven elsewhere to be company lines would show it | -> next audit

## OPEN NOW (read this first)
- **2026-12-22 -- Cycle 262 Batch 2 IMPLEMENTED (block `.cycle/blocks/262-batch2-broad-implement.md`).** F3 / F4 (outbound half) / F51 / F53 / F24 -> **CNH-1..6**. CNH-1 (dashboard): a stored dial-in is shown only through `Util.gs::dialInShown_` -- the #104 repair's own proof against the row's party hash, failing closed with no hash or no HMAC_SECRET -- on the journey, the callback drill, Inbound's line cuts (`inbound:v19`) and the Direct report's line numbers (`directCall:v10`, `meta.lineNumbersWithheld`). CNH-2: the repair tests both country-code forms, counts hash-less rows (`repairUnprovenDialIns()` clears them), records each run in `DIALIN_REPAIR_LAST(_RESULT)`; Health row `dialin-party`. CNH-3 (cdr-import): one rule, `icPlacedHandOverCutoff_` / `icPlacedHandOverRoots_`, makes a placed-and-handed-over call the placer's outbound call in the outbound capture AND the Direct build; build-ledger rule v2. CNH-4 / 5 / 6: diagnostic tabs, the chain preview and the direct-line report name. 3,599 tests / 0 fail; INV-16, module-deps, lint:gas, ci:ui green; 28 bite checks. A first CNH-3 rule matched a transfer continuation -- the OBX-1 fixture caught it. Also fixed: two H1 tests that depended on the day they were written. Not walked: S38 / S46 / S60 / S67 / S70 and the live Health page; the two changed Neon reads have not met real Postgres.
  **Where I left off:** committed + pushed on claude/sharp-hamilton-ndyn4t; no PR (not asked). **Not done: the inbound half of F4** -- it needs the owner's ruling (FO-262-14). Owner-side: confirm HMAC_SECRET on the dashboard project, deploy the dashboard and read the `dialin-party` Health row; push cdr-import and re-run the #104 preview + repair (it now catches the 11-digit form); push cdr-report; expect the `rule-register` row to list dates on rule v1. Still wanted from the owner before H2: the first live History Status tab read for dates listed that are in fact fine (FO-262-8). Next in the plan: **H2**, then H3.
- **2026-12-18 -- Cycle 262 Expansion H1 IMPLEMENTED (block `.cycle/blocks/262-h1-broad-implement.md`).** G2 -> **HST-1**. cdr-import publishes a `History Status` tab in the CDR Report workbook (new file `historyStatus.js`): a row per date for the last 30 days plus any date on a pending list -- Call_Legs tab, six history sheets, seven Neon tables, rule version per output, what is owed, who acts (`you` / `auto`), the next action. Republished by the nightly prune, a completed daily import (when time is left), a bulk run's close, the bulk Neon copy's finish / stop / give-up, and CDR Tools -> Refresh History Status. Failed bulk dates are kept in a new `BULK_FAILED_DATES` property (they used to exist only in the closing alert). cdr-report's export success rows name the older dates still to export. Dashboard: Health row `history-owed` (pipeline section). FO-262-2 closed; FO-261-3 is now SHOWN (H2 heals it). Operator State #105. 3555 tests / 0 fail; INV-16, module-deps, lint:gas, ci:ui green; 16 bite checks. Not walked: S5 / S28 / S33 / S34 and the live Health page; the tab has never been published against real data (FO-262-8).
  **Where I left off:** committed + pushed on claude/sharp-hamilton-ndyn4t; no PR (not asked). Owner-side: push cdr-import and cdr-report, deploy the dashboard, run CDR Tools -> Refresh History Status once and read the tab for dates listed that are in fact fine (that reading is H2's first input). Docs synced the same day (`/sync-docs`: architecture.md gained the History Status section + the missing cdr-import files, next-steps.md the cycle 262 row, README a pointer, S76 added, S37 brought in line with CA-2, CLAUDE.md 183.2 -> 182.7 KB). Next in the plan: **Batch 2**, then **H2**.
- **2026-12-18 -- Cycle 262 Batch 1b IMPLEMENTED (block `.cycle/blocks/262-batch1b-broad-implement.md`).** F52 / F64 / F34 / FO-262-1 -> **BRS-7..10**. BRS-7 (cdr-import): the bulk archive reads every count from the stored value (`pendingCount_`), the queue write resets formats on its range, the final clear takes formats too. BRS-8 (dashboard): the two Call_Legs Health rows read the CDR Import workbook through `CDR_IMPORT_SS_ID` (`ncCallLegsHorizon_`) and warn "not checked" when it is unset / unopenable. BRS-9: the rule-register row names DQE dates after the ledger's first write with no DQE ledger row. BRS-10: split-tab removal refuses on an unreadable bulk Neon queue. 3514 tests / 0 fail; INV-16, module-deps, lint:gas, ci:ui all green; 9 bite checks. Not walked: S5 / S28 / S33 / S34 and the live Health page.
  **Where I left off:** committed + pushed on claude/sharp-hamilton-ndyn4t; no PR (not asked). Owner-side: push cdr-import before the next bulk run; deploy the dashboard and read the "Call_Legs retention horizon" row (set `CDR_IMPORT_SS_ID` if it says not set; the retention-risk row's first real output is new information). Dates bulk-archived before this push may hold short CSR counts (FO-262-4 would list them). Next in the plan: **Expansion H1**, then Batch 2.
- **2026-12-18 -- Cycle 262 Batch 1 IMPLEMENTED (block `.cycle/blocks/262-batch1-broad-implement.md`; scan `.cycle/blocks/262-scan.md` + addendum `262-scan-2.md`, both gitignored, this checkout only -- the plan they hold is repeated below).** cdr-import. Scans F1/F5/F11/F25/F19/F20 -> **BRS-1..6** (filed under a family code because those bare ids already mean other things in the files): the bulk run's Neon copy stores its queue across several properties, emails results in parts of 150 dates, stops with an email when its queue cannot be read or saved, and logs a `bulkNeonCopy` Pipeline Health row for every outcome (BRS-1); the nightly prune keeps the Call_Legs tab of a date that copy still needs (BRS-2); the per-call writers log a failure-only `perCall:roster` row when the roster / alias read failed (BRS-3); the no-HMAC_SECRET force-backfill guard refuses when it cannot check what is mirrored (BRS-4); "Finish Neon copy" reads under the lock (BRS-5); "Clear an empty date" refuses without the DQE sheet (BRS-6). 3504 tests green, lint + INV-16 + module-deps clean, eight bite checks. Same session: the scan's unverified leads and unread ranges were finished (12 leads closed, findings **F52-F64**, gaps **G6-G7**) and the plan was revised to bring the history-correction work into this cycle and fold in the open follow-ons.
  **Where I left off:** committed + pushed on claude/sharp-hamilton-ndyn4t; no PR (not asked). Owner-side: push cdr-import before the next bulk run, then "Finish Neon copy for the last bulk run" to pick up anything the last long run left queued; deploy the dashboard (one Health list entry). Next in the plan: **Batch 1b**, then **H1**.

## Cycle 262 plan (authoritative copy; replaces the plan in `262-scan.md`)
One line per batch; findings F1-F51 are described in `262-scan.md`, F52-F64 here.
- **Batch 1 -- DONE** (F1, F5, F11, F25, F19, F20 = BRS-1..6).
- **Batch 1b -- DONE** (F52, F64, F34, FO-262-1 = BRS-7..10).
- **Batch 2 -- DONE** (F3, F4's outbound half, F51, F53, F24 = CNH-1..6). F4's inbound half waits on the owner (FO-262-14).
- **Batch 3 -- queue-split verdict** (~9-10 h): F2 (incl. the day quick view), F8, F38, F50.
- **Batch 4 -- pipeline names and averages** (~6-8 h): F49, F55, F39, F33.
- **Batch 5 -- manager-facing client** (~11-13 h): F40 (owner picks), F7, F41, F9, F10, F46, F43, F42, F23, F60, FO-261-4.
- **Batch 6 -- status signals** (~9-10 h): F44, F6, F48, F58, F59, F57, F17, F18, F47.
- **Batch 6b -- engines and config** (~9-10 h): F15, FO-261-24, F16, F12, F45, F56, F61, F62.
- **Batch 7 -- cdr-report tools** (~9-10 h): F13, FO-261-17, F35, F21, F36, F14, F22.
- **Batch 8 -- harness and CI** (~9-10 h, after 1-7): F29, F30, F63, FO-261-26, F32, F31.
- **Batch 9 -- documentation** (~6-7 h, last): F26, F27, F28, F54.
- **Deferred:** F37 (owner decision).
- **Expansion H1 -- DONE** (G2 = HST-1; FO-262-2 closed). Was: history correction: see what is owed: G2 = one `History Status` tab published by cdr-import (per date: tab held, six sheets, seven Neon tables, rule version, what is owed, next action) + a `history-owed` Health row; covers the bulk queue (held too, FO-262-2), the mirror queue, the catch-up ledger, export pending, failed bulk dates, a missed daily Direct write (FO-261-3).
- **Expansion H2 -- history correction: one action finishes it** (~10-12 h; after H1): G6 = "Finish what is owed" (menu + one-shot trigger): a headless bulk continue with no Resume clicks or Continue prompts, then archive, Neon copy, mirror queue, re-mirror after an archive mirror gap, make-whole per fixable date; republish status; one email.
- **Expansion H3 -- history correction: checks and records** (~9 h; after H2): G7 = zero-talk + duplicate checks inside the Neon copy's summary, export tabs drained under a time budget; G3 = run ledger for one-time repairs on Health. Also FO-262-4 (list the dates the bulk archive wrote before BRS-7).
- **Expansion E1** (~9-11 h; after Batch 2): ST3, ST2. **E2** (~7 h; after Batch 3): ST1, G5. **E3** (~3 h; after Batch 9): ST5.
- **Not batched:** G1, ST4 (RingCentral cutover -> /roadmap); G4 (team-tools repo).
- **Suggested order:** (1, 1b, H1, 2 done) -> H2 -> H3 -> Batches 3-9 -> E1-E3.

New findings from the 2026-12-18 addendum (the only durable copy of their text):
- **F52** (Medium) cdr-import autoImport.js processBatchArchive: CSR Transfer (and CDR / Q Path / QCD) counts are read from the DISPLAY text; Pending Archive is cleared with clearContent, which keeps old cell formats, so a count landing in a time-formatted cell reads NaN -> 0 and the row is recomputed from it. Bulk path only. Reproduced in the harness.
- **F53** (Low) cdr-import inboundCalls.js previewInternalTransferChains: a 6-9 digit or non-numeric caller cell is logged (first 24 chars) despite "never printed".
- **F54** (Low) docs/architecture.md + the CDR Tools.js menu comment say the Drive bulk importer is "pending Drive auth"; other docs say usable from the editor.
- **F55** (Low-Med) dashboard TransferRetries.gs trFetchJourneyRows_: the `LIKE '%"transfer":true%'` prefilter misses journeys re-serialised by rewritePerCallAgentNames (jsonb text has a space after the colon), so those calls vanish from the page. Reproduced on Postgres 16.
- **F56** (Low) dashboard OutboundReport.gs probeOutboundCallMix: NULL callee hashes share one lag partition, so unrelated calls read as redials.
- **F57** (Low) dashboard per-call readers: a statement timeout falls back uncached, is not recorded where Health can see it, and the caption says "Neon is unreachable".
- **F58** (Low-Med) dashboard SmokeCheck.gs: the all-department check passes a `meta.partial` payload (`ok 7/7`). Reproduced.
- **F59** (Low) dashboard DqeSilenceWatch.gs: an INCONCLUSIVE day is never re-assessed (the run only looks at the previous business day) though the message says it will be.
- **F60** (Low, latent) dashboard script-3-overview.html: the saved Overview snapshot is painted outside a try, is not version-keyed and never expires.
- **F61** (Low, latent) dashboard Digest.gs under CONFIG_SOURCE=neon: a mixed-case address gains a second row on its first edit; which row wins depends on collation. alert_config not checked.
- **F62** (Low) dashboard DeptConfig.gs under CONFIG_SOURCE=neon: CREATE + ALTER run on every execution that reads Dept Config.
- **F63** (Low) tools/ui-harness: no asserting driver proves it ran a minimum number of checks.
- **F64** (Medium) dashboard SystemHealth.gs `legs-horizon` + `retention-risk`: both look for Call_Legs tabs in the CDR Report workbook (`openSpreadsheet_()`); the tabs live in the CDR Import workbook (`CDR_IMPORT_SS_ID`), so both rows read "no Call_Legs sheets" in the muted tone. Needs the owner to confirm what the row shows today.

Owner questions open: F64 (fixed as BRS-8; still worth hearing what the row showed before and shows after the deploy); whether a Direct pause should hide the direct-line callback sections; whether every DIAL_IN_LABELS key is 11 digits; how the daily Call_Legs tab arrives (whole, or inserted then filled); F40; F4 / #104; F37; F28's split-date comment.

## Carried from Cycle 261 (still live as last recorded; detail in `.cycle/HISTORY.md`)
- The owner's year-long re-import was in progress on 2026-12-17 when Neon reached its storage cap (NR-1); the reclaim runbook is Operator State #57.
- #104 (DID-5): `previewDialInHandOvers` / `repairDialInHandOvers` once after the cdr-import push; open ruling: is a hand-over an inbound record at all (blocks F4's inbound half).
- RO-1 / BO-1: the Sheets-store backup rolled to a new workbook; Drive is still blocked by policy.
- Deploys of all three projects for the December owner rounds, and the walks those entries name, as last recorded in HISTORY.

## Carried from Cycle 260 (still live; detail in `.cycle/HISTORY.md`)

- Dashboard deploy + walks still owed for the QH round (S32's QH + FO-260-3 steps, S61) and the MD round (S61, S25, S14 / S37, S32; the MD2 / MD4 size log lines).
- Earlier owner items: P11-S1's "Took N s" timing, S74, the partial-day read time, the team-tools change (#94), sign-off on the P4 card form, the `Other` column + `rebuildDirectCallHeldDates()`.
- 6c Outbound release to managers (#63), Batch 5 (end the timezone split) and Phase 3 remain the roadmap's open items.
