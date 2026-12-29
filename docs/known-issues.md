# Known issues and quirks

Institutional memory for things that have bitten us, or that *will* bite if
not respected. Add to this file whenever you discover something non-obvious
or fix a subtle bug — future-you will thank you.

Entries are ordered roughly by severity / how often they trip people up.

---

## Source pipeline: `buildDQEHistoricalData.js` (CDR Report project)

### Bug 1: TTT included calls outside the work window

**Status:** Fixed (see `apps-script/cdr-report/buildDQEHistoricalData.js`).

**Symptom:** An agent's `Total Answered` in `DQE Historical Data` would
exclude a call (e.g., one that started at 15:01 PST = 17:01 CST, outside the
6:30 AM – 3:00 PM PST work window), but the same agent's `TTT` would
include that call's talk time. The two columns silently disagreed.

**Cause:** Pass 3's TTT/ATT loop iterated `legs` (all-day legs for the
agent), while `totalAnswered` was computed from `windowLegs` (the
in-window subset). Two different denominators.

**Fix:** Iterate `windowLegs` for the TTT/ATT computation too.

### Bug 2: ATT denominator was the all-hours unique-parent count

**Status:** Fixed.

**Symptom:** For an agent with 5 in-window answered calls but 6 unique
answered parent calls across the full day, source ATT was stored as
`TTT / 6` instead of `TTT / 5`. The dashboard's weighted-ATT formula
(`TTT / Answered`) then disagreed with the source's stored ATT by a small
but consistent amount.

**Cause:** Same loop as Bug 1. `talkTimes.length` (the count used as the
ATT denominator) was the count of unique answered parents the agent had
*across all hours*, not Total Answered.

**Fix:** Same as Bug 1 — once the loop is windowed, the count matches
Total Answered.

### Bug 3: TTT misattributed another agent's talk time

**Status:** Fixed.

**Symptom:** When two agents both had legs on the same parent call (e.g.,
a transfer scenario), the agent whose leg was *shorter* would still get
attributed the *longer* leg's talk time. Real case: call
`1762242119044` on 2026-03-09, Sonia's own leg was 0:01:01 but TTT
attributed 0:01:58 (the other agent's leg).

**Cause:** Pass 3 summed `parent.talkSec` per parent call, where
`parent.talkSec` is `Math.max(...legs.map(l => l.talkSec))` — the
longest leg of *any* agent on that parent. This is a max-of-all-agents,
not per-agent.

**Fix:** New `findAgentTalkOnParent(parentCallId, agentName)` helper
walks `parent.legs` and returns the longest leg where
`leg.calleeName === agentName`. Each parent leg now also stores its
`calleeName` (added in Pass 1).

**Subtle gotcha for future readers:** Queue-leg rows (where caller_id
matches `A_Q_*`) have talk_time = 0. The agent's actual talk time lives
on a *parent-level* leg with the agent's name in col L. Don't try to
shortcut this by reading talk_time off the queue leg — you'll get TTT = 0
for everyone.

### Roster-driven name canonicalization (paren-variant fix)

**Status:** Fixed in `buildDQEHistoricalData.js`.

**Symptom:** ~100+ employees have parenthesized nicknames in their
roster name (e.g. `Roman (Robin) Paulose`). The upstream CDR feed
occasionally writes the same person's leg without the parenthetical
(`Roman Paulose`) or with a different one (`Roman (Bob) Paulose`).
Pre-fix, the variants produced split
daily rows for the same agent in `DQE Historical Data` and one of
them silently dropped out of the dashboard's roster join (INV-04
requires exact match).

**Fix:** At the start of every build, `loadRosterCanonicalNames_`
reads the `DO NOT EDIT!` sheet (same spreadsheet as Raw Data) and
builds two lookups: a Set of all canonical names plus a
`strippedForm -> [canonical, ...]` map. The agent-read loop calls
`canonicalizeAgentName(rawName)`:

1. If `rawName` exactly matches a roster entry → no-op.
2. Else compute `stripParens_(rawName)` (drop `\([^)]*\)` segments).
3. If exactly one roster entry has the same stripped form → use it.
4. Otherwise (zero or >1 match) → write raw, same as before.

Soft coupling: the pipeline now reads a sheet whose schema is owned
by the dashboard. If the roster cell format changes
(`"Name, ext1, ..."` → something else), update
`loadRosterCanonicalNames_` and `Data.gs`'s `parseRosterCell_` in
lockstep.

**Historical rows** written before this fix keep their old names; no
backfill ran. Either edit the stray cells manually or accept the
small noise.

**Why we didn't use a static alias map:** wouldn't scale to 100+
paren employees; would require code edits per new hire. The roster
is already the canonical source of "who works here" so deriving
canonicalization rules from it is robust to new hires.

### REP-3: CSR Avg Abd Wait (AH) excluded no-ring abandons

**Status:** Fixed going FORWARD (owner ruling; both
`buildDQEHistoricalData.js` copies, INV-16); rows built before the fix
keep the old rung-only semantics until rebuilt.

**Symptom:** the dept-wide `Avg Abd Wait` (AG) includes ALL abandoned
parents — including callers who hung up before any agent rang — but
`CSR Avg Abd Wait` (AH) was built only from `queueLegs` (agent RINGS),
so no-ring abandons on CSR queues (statistically the longest waits)
never entered it. AH systematically read LOW relative to AG's
population.

**Fix:** after the rung-leg scan, abandoned parents are also attributed
by their own parent legs' `calleeName` queue identifiers (the same
attribution the Pass-4 queue-sentinel producer uses); those on
`DQE_CSR_QUEUES` join `csrAbanIds`. Pinned by
`tests/unit/pipeline-build.test.js` (REP-3 test). Expect AH to read
somewhat HIGHER from the fix's deploy date onward — that's the
correction, not a regression.

### IMP-8: queue-name regex truncated `&`-names and matched embedded tokens

**Status:** Fixed (both `buildDQEHistoricalData.js` copies, INV-16).

**Symptom:** the Pass-2/Pass-4 queue regex `(A_Q_\w+|Backup CSR)`
stopped at `&` (`A_Q_Eligibility_MM&R` → a truncated `A_Q_Eligibility_MM`
sentinel that no Dept Config mapping matches) and matched MID-TOKEN
(`UDC_A_Q_Main` → a phantom `A_Q_Main` attribution).

**Fix:** `(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)` — `&` allowed in the
tail, and a non-word boundary required before `A_Q_` so embedded tokens
simply don't match (capturing the full prefixed token was NOT an
option: INV-23 sentinel consumers require names STARTING with `A_Q_`).
Pinned by `tests/unit/pipeline-build.test.js` (IMP-8 test).

**⚠ The DQE and INBOUND recognizers diverge ON PURPOSE — do not "harmonize"
them.** DQE must NOT capture a brand-prefixed token (`UDC_A_Q_Main` yields no
match here, by design, because an INV-23 sentinel name must START with `A_Q_`).
The inbound capture MUST capture it verbatim, since F1b, because
`inbound_calls.entry_queue` is matched by exact name against the Dept Config
lists — nothing there requires an `A_Q_` prefix. Making either regex "match the
other one" breaks the other subsystem: widen DQE and you get phantom
`A_Q_Main` sentinels; re-anchor inbound and brand-prefixed queues go invisible
again (F1b).

---

## AD/AE/AF positional pairing (Missed report / journey drill)

**Status:** Fixed going FORWARD (F-2, both `buildDQEHistoricalData.js`
copies); historical rows keep the old values until rebuilt.

The dashboard's Missed Calls report pairs `AF[i]` (abandoned missed-ring
time) with `AD[i]` (parent call id) positionally to hang a parent id on
each 🚨 timestamp -- the pairing behind the "↳ path" journey drill
(`getCallJourney` by `(call_date, call_id)`). The pre-fix build did NOT
guarantee that: AD was the unique-abandoned-parents-with-any-leg list
while AF was Set-deduped per-missed-leg times, so the lists diverged
whenever a queue re-rang the same agent on one abandoned parent, an
agent's only leg on an abandoned parent wasn't missed, or two missed
legs shared a timestamp -- and after the first divergence every later
🚨 timestamp carried the WRONG parent id (the drill opened a different
caller's journey).

**The fix:** all three columns now come from ONE chronologically-sorted
missed-leg list (one AD/AE/AF entry per missed leg on an abandoned
parent); abandoned parents with no pairable missed leg are APPENDED to
AD with no AE/AF partner, so AD's id SET -- the dept-wide
unique-abandoned counts -- is unchanged. Pinned by
`tests/unit/pipeline-build.test.js` ("F-2: AD/AE/AF are positionally
paired").

**Runbook for historical rows** (only where journey-drill accuracy on
old dates matters): rebuild the date from Raw Data via
`buildDQEHistoricalData` where Raw Data still exists (or force
re-import), then `backfillDQEHistoryUpsert()` (cdr-report) to refresh
the Neon mirror. Rows that can't be rebuilt keep old pairings -- treat
pre-fix "↳ path" results on old dates as unverified.

**The duplicate-row merge repair honors the pairing since T-1**:
`mergeDqeDuplicateRows_` (sheetRepairs.js) rebuilds AD/AE/AF as ONE
chronologically-sorted paired list + trailing unpaired parent ids --
its earlier per-row concatenation broke the lockstep whenever a source
row carried unpaired AD appends. If the merge was ever APPLIED before
the T-1 fix, those merged rows keep mispaired values until their dates
are rebuilt (same runbook as above). Pinned by
`tests/unit/sheet-repairs-merge.test.js`.

---

## Coerced queue-extension cells (DQE col D) -- detect-only (CR-7, 2026-10-02)

Col D holds an agent's comma-joined queue extensions and coerces like K-AC /
AD-AF: without the `@` format, `"103,108"` becomes the NUMBER `103108`, which
every reader splits on commas into ONE bogus extension -- the real ones drop
out of the dept's ext set and floater recognition (INV-53) shifts with no
error. The writers protect col D today; old rows may not be. Run
`previewDqeQueueExtColumn()` (cdr-report, editor; read-only) to count and date
them. There is deliberately NO automatic repair: `103108` cannot be split back
with certainty (103+108 or 1031+08), so the fix is to rebuild the listed dates
from Raw Data (Operator State #56). A numeric cell of five digits or fewer is
a lossless single extension and reads correctly.

## Sheets auto-coercion of DATE-shaped strings (writer-side)

**Status:** One instance fixed (Direct Call History, F-3); one still
open (`inboundCallsExport.js`, F-10).

Writing an `"M/D/YYYY"` STRING via `setValues` gets auto-coerced by
Sheets into a Date value; a later `getValues()` read returns Date
objects whose `String()` form never equals the original string. Any
writer that "deletes the date's existing rows, then re-appends"
using that comparison silently deletes NOTHING and duplicates the
row set on every run. This is the date-string sibling of the
comma-joined ID/time coercion gotcha in CLAUDE.md.

- **Fixed:** `directCallMetrics.js::dcWriteSheet_` now compares
  ISO-normalized `getDisplayValues()` via `dcDateIso_` (pinned by
  `tests/unit/direct-call-metrics.test.js`). **Repair for existing
  duplicates:** rows duplicated by pre-fix re-imports are NOT
  auto-removed; force re-import each affected date once (the fixed
  delete then removes all stale copies of that date), or delete the
  older duplicates by hand.
- **Fixed (F-10):** `inboundCallsExport.js::exportInboundCalls` -- both
  the refresh-in-window delete and the incremental max-date detection now
  normalize col-A DISPLAY values via `ic_cellDateIso_` (pinned by
  `tests/unit/batch2-helpers.test.js`). **Repair for existing duplicates:**
  rows duplicated by pre-fix runs are NOT auto-removed outside the refresh
  window; run one explicit full-range export --
  `exportInboundCalls('<earliest-affected-iso>', '<today-iso>')` -- and the
  now-working in-range delete replaces the whole polluted window with one
  fresh Neon copy.
- **Rule for new writers:** compare ISO-NORMALIZED DISPLAY values
  (`getDisplayValues()` + a parse), never `String(getValues())`, for
  any date-keyed delete/dedup; or plain-text (`'@'`) the column at
  write time.
- **Fixed (P-8):** the autoImport history-date comparisons
  (`checkHistoryForDate` / `buildHistoryDateSet` /
  `dedupeAlreadyArchived_` / `deleteHistoricalRowsForDate`) parse
  ISO-shaped TEXT cells via `parseHistoryDateCell_` (local-noon
  construction) instead of `new Date("YYYY-MM-DD")`, which is UTC
  midnight = the PREVIOUS Chicago day -- an ISO-typed text cell (the
  README-sanctioned paste-old-rows flow can leave them) made the
  dup-guard report the wrong day and the force-delete silently no-op.
  Pinned by the P-8 test in `tests/unit/csr-transfer.test.js`.
- **Related (F-51):** the DQE sheet->Neon paths (both backfills, the
  deferred mirror, the dup-guard re-mirror) now route the 19 SLOT columns
  through `sanitizeSlotCellForNeon_` (clean cells pass; a coerced cell's
  date render recovers its time part; anything else mirrors as NULL
  instead of garbage). The helper is duplicated across
  cdr-report/neonbackfill.js and cdr-import/NeonMirror.js -- pinned by
  the guard script's function-level check, like
  `sanitizeAbandonedCellForNeon_`.

---

## CSR Transfer ring fan-out over-count (CDR Import project)

**Status:** Fixed in `calcCsrReport` (`apps-script/cdr-import/autoImport.js`).

**Symptom:** Per-agent CSR transfer counts in `CSR Transfer Historical Data`
(Transferred, Trans %, and the 11 per-queue cols) were inflated. E.g. on
2026-06-22, Camila's transfers to the Field Ops queue logged as 22 when the
real figure was a handful — the 22 reflected the number of agents the
destination queue *rang*, not actual calls.

**Cause:** `calcCsrReport` counted transfer **legs**, not distinct calls. A
single transfer to a queue that fans out to N ring-legs emits N Raw Data rows
with the same `caller -> callee`, so each leg was counted. Latent since the
file entered the repo; exposed by a day with wide multi-agent ring queues.

**Fix:** Dedup by **root call id** — `csrRootCallId_(row)` = parent-call id
(col O / idx 14) when present, else call id (col A / idx 0), the same
call-level identity DQE's `uniqueParentCalls` / `inbound_calls` use. The
per-queue accumulator is now a `Set` of root ids; `.size` is the transfer
count. `Total Calls` (col F) was never affected — it's counted independently
from callee talk-legs (`talk > 0`), so it stays the clean baseline.

**Tooling (three pieces):**

- **Retroactive repair (recent dates):** `repairCsrTransferForRawDataDate()` —
  editor-run in **CDR Import**; recomputes with the fixed engine and overwrites
  in place cols E/G/H..R for the date currently in the `Raw Data` sheet (which
  lives in CDR Report). Surgical, idempotent, leaves col F untouched. Only
  works while that date's legs are still in `Raw Data` (Raw Data is pruned).
- **Vet the whole history (B):** `vetCsrTransferHistory(referenceFromIso)` —
  editor-run, **read-only**. Most history can't be exactly recomputed (legs
  pruned ~14 days), so it heuristically flags likely-inflated rows by comparing
  each agent's **trusted reference window** (`Date >= referenceFromIso`, default
  `2026-06-22` — the repaired + post-fix era) against the **suspect era** before
  it. Because the bug was *systematic* (uniform per-queue multiplier), a
  within-agent spike detector would miss it — the reference comparison reveals
  systematic inflation and estimates the fan-out factor. Three signals:
  SYSTEMATIC (suspect median ≥ 1.8× reference median), SPIKE (a single row ≥ 3×
  the reference median), PCT_EXTREME (Trans % > 150%). Writes findings to a
  separate **`CSR Transfer Vet`** diagnostic sheet (never the data sheet) and
  logs a summary. Cannot auto-fix suspect rows (legs gone) — it scopes how
  widespread the inflation is and which agent/queue/dates to inspect.
- **Standing guard (C):** `csrTransferGuardFindings_(csrBatch, opts)` (pure,
  unit-tested in `tests/unit/csr-transfer.test.js`) runs inside the daily
  `processIntegratedHistory` CSR write block. If any written row shows gross
  inflation (Transferred ≥ 10 **and** > 3× Total Calls) it logs a best-effort
  `processIntegratedHistory:CSR-guard` `failure` row to Pipeline Health
  (surfaces in the Alerts modal) **without** failing the import. Deliberately
  conservative — Transferred and Total Calls are different populations, so a
  high Trans % alone is legitimate; only a re-inflation regression trips it.

---

## Spreadsheet vs script timezone mismatch (Mexico City vs Chicago)

**Status:** Worked around in code; underlying setting unchanged.

**Symptom (now fixed):** Every duration column (TTT, ATT, Avg Abd Wait,
CSR Avg Abd Wait) in the dashboard was exactly 36:36 (36 min 36 sec) too
high vs. the source sheet's displayed value.

**Cause:** The CDR Report spreadsheet's timezone is set to "Central Time -
Mexico City" (GMT-06:00 year-round), but `appsscript.json` declares the
script's timezone as `America/Chicago`. When `getValue()` returns a JS
`Date` for a duration-formatted cell, the underlying number is interpreted
through the **spreadsheet's** TZ. The dashboard's `toSeconds_()` then
read `getHours()/getMinutes()/getSeconds()` in the **script's** TZ. The
difference at the 1899-12-30 Sheets epoch between America/Chicago's CST
(-6:00:00) and America/Mexico_City's LMT (-6:36:36) is exactly 36:36 —
the fingerprint we observed.

**Fix:** Dashboard's `computeSummary_` reads `getDisplayValues()` for the
four duration columns and parses the formatted H:MM:SS string via
`parseHmsDisplay_`. Display strings are TZ-agnostic.

**Belt-and-suspenders:** `rowDateIso_(v, tz)` now accepts the spreadsheet's
TZ explicitly. `computeSummary_` pre-fetches it via
`getSpreadsheetTimeZone()`. The date column (col B) is currently stored as
strings so the Date-object path isn't exercised today, but if it ever is,
the right TZ is used.

**If you ever change the spreadsheet's TZ** (e.g., to Central Time -
Chicago to match the script): the dashboard code will still work (display
strings don't care). But formulas elsewhere in the workbook that use
`NOW()`, `TODAY()`, or date arithmetic *will* shift. Check those before
flipping.

---

## `neonWrite.js` duplicated across projects (currently identical)

**Status:** Accepted drift risk; verified byte-identical as of Phase R3 pull.

Both **CDR Import** and **CDR Report** Apps Script projects need
`neonWrite.js` (to write to the Neon `dqe_history` and related tables).
Apps Script has no native cross-project sharing, so the file is
duplicated. If you fix a bug in one copy, **fix it in the other too**.

Currently both copies are identical:

- `apps-script/cdr-report/neonWrite.js`
- `apps-script/cdr-import/neonWrite.js`

Quick check before changing either:

```bash
diff apps-script/cdr-report/neonWrite.js apps-script/cdr-import/neonWrite.js
```

If the diff is empty, you're starting from sync. If non-empty, **reconcile
before adding your change**, otherwise you'll bake the drift in further.

**Mitigation options for the future:**
- Consolidate Neon writes into a single Apps Script Web App / Library and
  have both projects call it. Apps Script Libraries are first-class.
- Or use a sync script in this repo that diffs + copies the canonical
  version into the other location.

For now, treat any change to either copy as a two-file edit.

### IMP-12: external CNAM names are masked to initials in Neon (owner policy)

The `ib_list_*` JSONB name-list fields' EXTERNAL side used to store a
non-phone caller display name (CNAM) raw — often a personal name
(patients, at a med-supply company) — while the same pipeline HMACs
every phone number for PHI. Owner ruling: `cdrParseNameFieldJson_` now
reduces external non-phone display strings to INITIALS
(`cdrMaskExternalName_`: "SMITH JOHN" → "S.J."); phone-shaped entries
keep the hash-only shape, and the INTERNAL side (employee names) plus
the sheet-side raw values are unchanged (accepted policy). Rows written
before the change keep their raw values until the date is re-imported.
Pinned by `tests/unit/neon-write-mapping.test.js` (IMP-12 test).

**P-2 (masking-bypass fix):** the parser splits internal|external on the
`|` separator, but `autoImport.js::join` used to OMIT the separator when
the internal side was empty — so an external-only NOP cell parsed
entirely as INTERNAL and skipped the IMP-12 masking + phone hashing on
its way into Neon (any agent-day whose inbound callers were all-external
wrote raw CNAM strings / numbers into `ib_list_*` JSONB). Two-part fix:
(1) `join` always emits the separator when an external side exists
(external-only cells now render with a leading `|` line sheet-side — the
same separator mixed cells already show); (2) the parser (both INV-16
`neonWrite.js` copies) hashes phone-shaped entries on the INTERNAL side
too — no employee name is phone-shaped, so a raw number can no longer
land in the JSONB from either side. Rows written before the fix heal on
re-import of their date (within the ~14-day Call_Legs retention); for
older dates, `backfillCDRHistory` re-hashes phone-shaped entries, but
raw NAME strings in old external-only cells heal only via re-import or
a one-off SQL cleanup. Pinned by the P-2 tests in
`tests/unit/neon-write-mapping.test.js`.

---

## Batch-E CDR Import fixes (autoImport.js / inboundCalls.js)

### IMP-2: legacy CDR engine now splits comma-joined queue-extension cells

`calculateMetricsInMemory` treated a config col-B cell like `"103,108"`
as ONE token: `queueExtensionSet.has("103")` never matched (queue
remotes leaked into the F/G/H callee-name lists), `exclusions` missed
the individual exts, and the Q-Path dept regex was built as
`/103,108(?!\d)/` (matched nothing). Now split on commas exactly like
`dcBuildExtMaps_` / `buildQueueNameToExts_` (the raw cell is kept too,
harmless); the Q-Path matcher tests each ext and counts a path at most
once per config row.

### IMP-10: inbound timestamps parse as UTC instants

`icParseTs_` built the CDR's PST wall-clock strings as SCRIPT-TZ-local
Dates (America/Chicago), so the spring-forward hour didn't exist and
the fall-back hour was ambiguous — skewed `call_start` / wait / journey
ordering for overnight calls two nights a year. It now parses via
`Date.UTC` and `icIsoDate_` / `icIsoTime_` read UTC getters: pure
wall-clock math, DST-immune (the DQE/Direct pipelines were already pure
string math). Never mix these ms values with real-clock `Date.now()`.

---

## Batch-F polish fixes + accepted deferrals

**Fixed (see the finding IDs in code comments):** OPS-2 (digest lock
narrowed to a run-claim marker; alerts lock wait 15s→2min), OPS-4
(backup months fetched in week windows; oversize months split into
`.partN.jsonl`), OPS-5 (config tables snapshotted once
`CONFIG_SOURCE=neon`), OPS-6 (invalid digest cadence flagged, not
dropped), OPS-9 (duplicate Alert Config dept rows first-row-wins +
flagged), OPS-11 (alerts scan the DQE sheet ONCE per run, memoized
per date), REP-1 (Custom Report Builder diagnostics panel floats right
of wide reports; previous column remembered in `CRB_DIAG_COL`), REP-4
(`'N/A'` parent ids excluded from unique-parent counts), REP-5
(`csr_team` named-range null guard), REP-7 (10-digit insurance numbers
normalized to `+1…` with a log line), REP-9 (slot repair applies each
column group end-to-end, shrinking the partial-apply serial-display
window), REP-10 (neonbackfill reads 34 cols, not 36), CORE-6/8/9,
RPT-4/5/9/10, TST-1/6/7.

**Deferred (accepted, revisit when they bite):**

- **OPS-3** — CacheWarm derives its warmed date keys in the SCRIPT TZ
  while the client derives the same dates browser-locally, so the warm
  silently misses for viewers whose browser date disagrees with
  Central (late-evening or non-Central use). Accepted: the user base
  is Central-office; a cold path is correct, just slower.
- **OPS-10** — the full `auth/drive` scope is broader than NeonBackup's
  single self-created folder needs (`drive.file` would do). Deliberate
  grant documented in NeonBackup.gs; narrowing requires re-consent and
  a live verification that script-created files stay reachable —
  operator's call.
- **REP-6** — the extraction tool (`dataFilters.js`) hardcodes the QCDR
  Output row map, two DNIS literals, and `Steering Number!B51:H51`
  with no drift detection; a layout change silently re-labels which
  filter logic runs. Real fix is a config block + assertions
  (mini-project on an internal verification tool). 2026-09-03: the
  `steeringSet` read from `Steering Number!B51:H51` is now DEAD -- its only
  consumer was the row-34 rule removed 2026-08-20 -- but the range is still
  read on every extraction (T-3).
- **REP-8** — DQE drill-down on a slot column (K–AC) returns the whole
  day's missed set, not the slot's half hour, so "Found N vs
  Dashboard X" can read as a false mismatch. Slot-aware drilling needs
  the slot window threaded through the drill query (admin-only tool).
- **TST-4/TST-5** — [FROZEN: DQE Report Legacy] intentionally skipped
  per the audit ruling; put the time into the S7 legacy decommission
  instead.

---

## Broad-scan Batch 5+6 fixes (2026-07, compact list)

> **Name collision, read this first.** "Batch 5+6" here means the CLIENT
> fix batches `C-1`…`C-9` from an EARLIER 2026-07 scan round. The Round-13
> cycle (also 2026-07) numbered its implementation batches 1-7, and ITS
> "Batch 5 & 6" is a completely different piece of work -- the inbound/QCD
> parity investigation and the read-source flag flips (see
> `.cycle/blocks/57-batch5-batch6-broad-implement.md` and the parity-gate
> rule below). Same words, different rounds; match on the fix codes, not
> the batch number. This is the same hazard `docs/fix-history.md` documents
> for the three `F`-shaped families.

Client (script.html): C-1 single `#ins-trend-header` writer (the range label
renders now), C-2 tour replay closes Settings, C-3 Overview mini-table WoW
tooltips use their own response meta, C-4/C-9 `escCssId_` escapes (not strips)
quotes for attribute selectors + the router deep-link lookups use it, C-5 the
all-dept QCD CSV title line routes through the shared escaper, C-6
`irRenderCharts` restores panel visibility on its empty early-return, C-7 no
double-encoding in the textContent Neon-health lines, C-8 Inbound/Direct
runners carry `reportReqSeq_` stale-response tokens.

Tools: T-1 (see the AD/AE/AF section above), T-2/T-3 null-date poison-row
guards in `backfillCDRHistory`/`backfillQCDHistory` (an unparseable date cell
used to wedge the resumable loop on the same batch forever), T-4
`backfillQCDHistory` abandoned_pct units — **CORRECTED by R8-B1 (2026-07-21):
T-4's unit analysis was INVERTED.** The inline writer stores a FRACTION
(autoImport's `abndPct = abnd/total`, 0..1, mirrored verbatim; Config.gs
ABANDONED_PCT pins "0..1 decimal, NOT percent"), so T-4's percent-units
backfill made the column mixed-unit (backfilled rows 100x the inline ones).
The backfill now normalizes to fraction ('%'-display or bare >1 → /100;
bare <=1 kept). Rows written by the T-4-era backfill do NOT heal on re-run
(the INSERT is DO NOTHING); heal via force re-import of the date or
`UPDATE qcd_history SET abandoned_pct = abandoned_pct/100 WHERE
abandoned_pct > 1`. No dashboard reader consumes the column (pct is
recomputed from abandoned/total), T-6 DQEdrilldown's col-W queue gate uses the IMP-8 boundary regex
(the verification sidebar accepts exactly what the build accepts), T-7
`writeDiagnostics` clears the previous panel's full height, P-7
`queueToPendingArchive` replaces a type's stale queued rows when the run
produced fresh ones (a failed-drain queue no longer beats a corrected
recompute; never deletes without a replacement), P-8 (see the date-coercion
section above).

---

## Source-data quirks (not code bugs)

### "Sales Voicemails" and similar pseudo-agents

Historical data sometimes contains rows where `Agent Name` is a system
entity ("Sales Voicemails", "A_Q_*" queue names, "Normal Call Menu",
etc.) instead of a real person. These won't be in any dept roster and
will appear in the dashboard's `whyNoMatches` diagnostic under
"Agents in historical NOT in ANY roster".

These are correct rejections — don't add them to any dept roster.
`buildDQEHistoricalData.js` has a `DQE_EXCLUDED_AGENTS` allowlist that
*should* drop them upstream; missing entries should be added there, not
worked around downstream.

2026-09-03: a sheet-wide zero-talk scan surfaced three more pseudo-agents
with DQE rows -- `Introduction New` (a spelling drift of the already-excluded
`Introduction - New`), `8x8 Test Queue`, `8x8 Test` -- and they were added
to the list (both INV-16 copies). Still UNRULED and still producing rows:
`RT Phone Transition` (49 rows), `8x8 Billing Test`, `MWC Advt`,
`Dialysis Advt`, `Repair Advt`, `Virtual Office Analytics Access`, and the
brand-prefixed queue names `UDC_A_Q_Dialysis` / `UUC_A_Q_BackUp` (which the
IMP-8 recognizer deliberately does not treat as queues, so they land as
agent rows). The exclusion applies to FUTURE builds only; historical rows
stay as harmless orphans unless a date is rebuilt.

### Blank Date column in QCD Historical Data (observed 2026-07, cause unconfirmed)

Owner-reported incident: rows for 07/03–07/10 were present in
`QCD Historical Data` with all metric columns populated but the **Date
column (col C) blank**, while the sibling CDR / Q Path / CSR / DQE sheets
had normal dates for the same days. Symptoms while the dates were blank:
the My Department QCD side panel, Insights Queue health, the Overview QCD
chips, and `computeMtdViolations_` all silently skipped those rows
(`rowDateIso_` returns `''` for a blank cell), so queue data appeared
"stuck" at the last dated row.

What the code can and can't produce:

- The **daily import cannot produce this**: `processIntegratedHistory`
  writes the SAME `dateObj` value into CDR / Q Path / QCD / CSR in one
  run (autoImport.js), so a QCD-only blank date column doesn't match any
  daily write path.
- The **one code path that can write a blank date** is the bulk Pending
  Archive path: `parsePendingDate()` returns an Invalid Date for an
  unparseable Pending Archive date cell, and `setValues` writes an
  Invalid Date as a blank cell. Only relevant if a bulk archive ran for
  the affected dates.
- Otherwise suspect a sheet-level edit (a cleared or partially-pasted
  column).

Repair: fill the Date cells by hand (M/D/YYYY is fine — the coercion to
a Date value is what the column wants), or force re-import the affected
dates (deletes + rewrites each date's QCD rows). Note the Neon
`qcd_history` mirror takes its date from the same value, so rows
mirrored while blank likely share the gap — a force re-import re-mirrors
them; a hand-fill does not. Report caches serve the old skip for up to
30 min after the fix.

If it recurs after a plain daily import, capture the Pipeline Health
rows for that run and the raw sheet state before repairing — that would
point at a genuine pipeline bug rather than an edit.

### Per-leg attribution issue on `1762242119044` (2026-03-09)

Identified during Bug 3 investigation. Distinct from Bug 3 itself —
this was about the wrong agent's talk time being summed. After the Bug
3 fix, Sonia's row correctly attributes her actual 0:01:01 leg, not the
other agent's 0:01:58.

If you see similar attribution issues on other days, suspect either:
- Bug 3 wasn't actually fixed in the running version (re-check
  `findAgentTalkOnParent` exists and is called from Pass 3)
- An agent's name appears differently between the queue leg and the
  parent leg (data quality issue in the CDR export)

---

### OWNER RULING: `Sales MWC` is a real department, hidden from the Overview (2026-09-03)

`A_Q_Sales_MWC` is a newer/testing Sales queue staffed by one agent
(`Kendra (Keerthana) Ravi`). The Sales manager asked that it NOT roll into
Sales' reporting yet, so it was set up the same way as `CSR Backup`: its own
`DO NOT EDIT!` roster column (`Sales MWC`, col U), a Dept Config row with
**no `Overview Parent`** (so no rollup into Sales, no combined view, and no
access for the Sales manager), and `'Sales MWC'` added to
`OVERVIEW_HIDDEN_DEPTS` (CompanyOverview.gs) so the tile never appears on the
Overview grid. Admins see the department's real figures; Alerts and Digests
never pick it up because they are per-dept subscriptions. Before this, the
agent's 117 DQE rows (Dec 2025 onward) were roster-less orphans invisible to
every manager view.

To graduate the queue later: add the `Overview Parent = Sales` edge in Dept
Config (one edit, no redeploy) and remove the hidden-depts entry. Review
date: when the queue leaves testing.

Two roster facts established while placing the column (verified across all
four projects): every live dept-block reader stops at the FIRST BLANK header
from column F, so the insurance reference block (cols X-AG) stays out of the
roster as long as at least one blank header column separates them; and the
insurance block is read by exactly one function
(`cdr-report/insuranceNumbers.js::readInsuranceNumberRows_`) via the
hard-coded `INSURANCE_BLOCK_START_COL/END_COL` constants -- moving that
block means editing both constants, pushing cdr-report, and re-running
`syncInsuranceNumbersToNeon`. Nothing reads column U or any hyperlink on the
sheet.

### OWNER RULING: the cross-dept outbound journey drill (Step 4, 2026-08-24)

**Decision.** A manager MAY drill the OUTBOUND call that an internal assist
request was placed from, even though that call belongs to ANOTHER department.
Presented with the alternative (metadata only -- "the requester was on a live
call, 5:39 talk" -- with no clickable link and no new entitlement surface), the
owner chose the full drill. Recorded here because it is the FIRST surface where
one dept sees another dept's customer call, and because a future reader will
otherwise reasonably assume it was an oversight.

**Why it is not a hole.** The authorization is a capability the SERVER
re-derives; the client's claim is never trusted (`getOutboundCallJourney_`,
InboundReport.gs). A manager reaches outbound call O only when BOTH hold:

1. some `inbound_calls` row R has `related_call_id = O` with
   `related_call_kind = 'outbound'` AND `is_internal = TRUE` -- i.e. R is an
   internal assist request that the capture layer uniquely matched to O; and
2. R itself passes the UNCHANGED F-4 gate on the manager's own dept
   (`callIdInDeptMissedReport_`): R appears as an abandoned parent in THAT
   dept's Missed report.

So the reachable set is exactly "outbound calls a queue in my dept was asked to
help with" -- never an arbitrary outbound call, never another dept's outbound
activity at large. Admins skip the derivation (already entitled to every dept).
Fails CLOSED on any error, and a refusal returns `reason:'not-entitled'` with
no payload.

**What is disclosed.** The other dept's agent name, their raw CDR org label,
connected/talk outcome, and the masked leg journey. NO caller identity:
`callee_hash` and the write timestamp are dropped by
`callerLookupShapeOutbound_`, and phone-shaped callee names were masked at
capture. A Spanish manager learns "Marie from Field Ops had a live patient call
running when she asked for translation" -- which is the operational point of
the drill.

**The gate mirrors BOTH of getCallJourney's arms.** It originally checked only
the F-4 missed-report fallback, which FALSELY REFUSED a manager who reached the
assist record through the dept-predicate arm and whose id is not an abandoned
parent in their Missed report -- a sub-60s abandon, for instance, emits no DQE
sentinel. The refusal was therefore reachable from the UI as a false negative
on a link the viewer had just been shown. It now runs the predicate query
first and falls back to F-4, in the same order as the inbound drill, so the
outbound call is reachable exactly when the record linking to it is. Pinned
both ways (the predicate arm entitles ALONE, and no link means no access).

**Validation instrument:** `previewOutboundAssistLinks(dateIso)` (cdr-import
editor / CDR Tools, read-only, no Neon so it runs during an outage). It runs
the REAL `buildInboundCallRecords_` over a Call_Legs sheet and reports what
capture would store -- deliberately not a parallel implementation, since the
chain diagnostic's hand-written rule is exactly what produced a temporally
impossible "resolution". Run it on a couple of dates before trusting the link
at volume.

**If this is ever revisited,** the narrower option remains available and cheap:
keep the capture-time link, drop the `kind='outbound'` branch from
`getCallJourney`, and render the metadata inline instead. Pinned by
`tests/unit/heatmap-cell-drill.test.js` (Step 4 block) -- including that no
link means no access however permissive the dept gate is.

### A CDR "root" is a leg tree, not a call (found by the Step-4 validation run, 2026-08-25)

The 2026-08-24 `previewOutboundAssistLinks` run — the validation the Step-4
outbound link was explicitly gated on — produced 185 internal assist records:
28 linked to an OUTBOUND call, 64 to an inbound call, 93 unlinked.

**The link itself held.** The population the drill actually serves is the
abandons (the receiving dept's "path" button hangs off a DQE queue-only
sentinel, wait > 60s). There were 12 abandons; **11 got a requester link**
(7 outbound, 4 inbound), and both halves of the wait>60s subset were covered
3/3. Seven of the 12 abandons were `A_Q_Spanish` — the translation-assist
shape Step 4 was built for, five of them resolved through the new outbound arm.
No OUTBOUND-linked line failed the test the instrument exists for (a requester
who was not on that call at the assist time): `outboundBusy` keys on the
outgoing leg's OWN caller ext, so every temporal claim is leg-backed.

**What it did find: 6 of the 28 outbound targets were themselves assist
records in the same run**, each by a different agent. The mechanism is in the
raw feed, not the matcher — a CDR root is a leg TREE. In the owner's
2026-08-21 warm-transfer sample, root `1783983008517` holds Margie's leg into
`A_Q_FieldOps` AND Marie's Outgoing leg to the customer. That root satisfies
both capture gates at once:

| capture | gate |
|---|---|
| `inbound_calls` (is_internal) | no Incoming leg **+ a queue-callee leg** |
| `outbound_calls` | no Incoming leg **+ an answered external Outgoing leg** |

They are not mutually exclusive, so **one id names a row in both tables**.

Three consequences, all fixed on 2026-08-25 (internal-origin records only —
external inbound is untouched, since every leg there descends from the one
incoming caller):

1. **`answered` was "any talk leg in the tree"**, so a sibling's external
   customer leg marked a genuinely-abandoned assist `answered` — shrinking the
   exact population the drill serves. 170 of the 185 records read `answered`;
   at least the 6 provably-merged trees were affected, and likely more (a
   merged tree whose external leg was *not* answered never surfaces in this
   instrument). Now scoped by `icLegFromOriginator_`: caller EXT or caller
   NAME must match the requester, and an external Outgoing leg never qualifies
   (the party answering an internal queue call is always an internal
   extension). The NAME arm is load-bearing — the queue-fronted delivery leg
   renders CALLER as `CallQueue (144)` with CALLER_NAME still the originator,
   so an ext-only rule would false-negative into phantom abandons.
2. **The abandon leg** is now PREFERRED from the originator (so `abandonStage`
   reads the right leg) with a fallback to any abandoned leg. The fallback is
   what keeps a fan-out leg carrying the flag from downgrading a real abandon
   to `missed`; it is safe because `abandonLeg` is only consulted when nothing
   answered.
3. **The originator identity came from `legs[0]`**, which on a shared tree can
   be a colleague's leg that merely started first — naming the wrong requester
   in the receiving dept's drill and scoping (1) to the wrong person. It now
   comes from the earliest QUEUE leg. Timing fields (`call_start`,
   `call_date`, `wait_seconds`) deliberately still key on `legs[0]`: this
   changed identity, not the record's clock.

`disposition` on an `is_internal` row gates nothing — `getCallJourney` looks
the row up by `(call_date, call_id)` with no disposition filter — so these are
descriptive corrections (what the overlay and the preview say), not metric
ones. Every metric query still excludes `is_internal`.

**Still open, deliberately not changed:** the `outbound_calls` capture also
picks up these merged trees, so the Outbound report counts that leg as the
answering agent's outbound activity. It is a genuine outgoing leg by that
agent, so the count is defensible — but the Outbound report and the internal
assist capture can both claim the same root. `previewOutboundAssistLinks` now
counts the overlap on every run so a rise is visible rather than eyeballed.

Also worth knowing before reading these numbers again: **92% of the internal
assist population is `answered`** — assists that succeeded, which no surface
drills. Against the live Neon transfer ceiling that is ~170 rows/day of write
and storage with no reader. Narrowing the capture to non-answered
internal-origin queue calls is available and reversible, but it changes what
is captured, so it is an owner ruling rather than a fix.

### Apps Script JDBC rejects connection-timeout properties (shipped + reverted, 2026-08-25)

`?connectTimeout=10&socketTimeout=120&loginTimeout=10` was added to every Neon
JDBC URL on 2026-08-24 to stop a hanging connect from burning the 6-minute
execution ceiling. Apps Script's JDBC service does not accept those properties.
It throws:

> The following connection properties are unsupported:
> connectTimeout,socketTimeout,loginTimeout

so `Jdbc.getConnection` failed on EVERY call, in all three projects, from the
moment it deployed. The symptom in production was not an outage banner but a
**slow one**: the fallbacks all worked, so the Daily Call Queue Report still
sent and the Direct report still rendered from its sheet — one
`getQcdAllDepartments` execution ran 314 s while the log filled with
`getDashboardNeonConn_ failed` every ~30 s. Reverted 2026-08-25.

**Why nothing caught it.** The unit shim's `Jdbc` mock accepts any URL, and the
`ci:ui` gate never touches Neon; the validation lives only in Google's runtime.
The tripwire that required the params was inverted to FORBID them, which is the
only part of this a test can hold.

**The underlying problem is still open.** A connect that hangs still burns the
ceiling, and that kill skips catch blocks, so the designed error fallbacks
never run — the class that silently cost a Daily Queue Report day. What IS
supported is statement-level `stmt.setQueryTimeout(seconds)` (already used by
`getReachableNeonConn_`'s 5 s probe); there is no supported connect-level
timeout. Any future attempt needs a platform-supported mechanism — and, given
this, a staged rollout: one project, verified against a live connection, before
all three.

### CallRecording legs, and "the agent was on a call" is not a callee-side question (2026-08-24)

Two raw-feed shapes that made a transfer-abandon look like an unexplained
chain. Both confirmed from an owner leg sample (2026-08-21, exts 279/363).

**1. CallRecording legs.** A recorded call carries an extra Internal leg whose
CALLER is the agent and whose CALLEE is `CallRecording` / `CallRecording (620)`
/ `CallRecording (363)`, Callee Name `N/A`, **Talk = 0**. It is a recording
artifact, not a conversation. Nothing in the codebase references the string,
and nothing should start matching on it: the `talk > 0` conditions already
exclude it everywhere. Do NOT treat its presence as evidence an agent was on a
call, and do NOT treat the agent appearing in the CALLER column as a direction
signal -- on these legs it means nothing.

**2. An agent's concurrent call can be OUTBOUND.** `agentBusy` in
`buildInboundCallRecords_` (and the chain diagnostic's neighborhood scan) index
the CALLEE extension, because a normal inbound ring delivers to the agent as
callee. An agent on an OUTGOING call is therefore invisible to both. The
measured case: Marie (ext 279) was on an Outgoing leg to a patient
(07:14:29-07:20:09) and dialed `A_Q_Spanish` for translation at 07:14:57; the
Spanish agent never answered, so the queue leg abandoned. With only callee-side
evidence this reads as "a transfer whose source we cannot find" -- and the
chain diagnostic's 1-hop rule duly "resolved" it to an unrelated captured
inbound that a DIFFERENT agent was on, purely because that agent rang 279
sixteen minutes LATER (see the temporal guard in
`previewInternalTransferChains`).

**Consequence, and why it is NOT a gap to close:** an assist-during-outbound
abandon has no inbound caller journey to enrich -- nobody handed the agent a
caller. Hop-following cannot fix it at any depth; it is a different population,
not a missing link. The abandon is still captured as an internal-origin record
(Round-17), so the RECEIVING queue keeps its own "path" drill; only the
upstream link is absent, correctly. The diagnostic now reports this shape as
ASSIST-DURING-OUTBOUND rather than as an unresolved chain.

**If you later want the upstream link for these:** it lives in `outbound_calls`
(the agent's outgoing call), not `inbound_calls`. That is a cross-table join
the path drill does not do today -- a design question, not a bug.

## Dashboard design rules to preserve

### No write paths exposed via `google.script.run`

The deploy is **"Execute as: Me"** (the deployer), so any function
callable from the client runs with Robin's spreadsheet permissions. The
safety guarantee is therefore: **no public server function writes to any
sheet**. All helpers that touch spreadsheet state end in `_` (trailing
underscore) so Apps Script blocks them from `google.script.run`.

If you ever need a "save preferences" or "edit roster" feature, do it
through a public function that explicitly checks `resolveUser_(email).role
=== 'admin'` first. Don't loosen the convention.

### `setup()` is idempotent

`setup()` creates the fifteen managed sheets (`Access Control`, `Alert
Config`, `Alert Log`, `Pipeline Health`, `Digest Config`, `Agent Alias
Overrides`, `Orphan Fix Log`, `Dept Config`, `Report Usage`, `Queue Report
Subscribers`, `Company Holidays`, `Dashboard Standards`, `Exception Days`, `Partial Days`, `Callback Number Log`) if they don't exist
(each with a frozen header row). It never overwrites existing rows on any
of them; since OD-8 (2026-09-17) it does HEAL an existing sheet's header row
-- a BLANK header cell (a column appended to the schema after the sheet was
created) is filled from the schema, a non-blank one is never touched
(`healSheetHeaders_`, INV-12). Safe to re-run as many
times as you want. Keep it that way; the alerts engine assumes
`appendAlertLog_` can blindly append without coordinating reads.

### Cache key version bumping

Each report file uses its own versioned cache key prefix. Bump the
version whenever the response shape or aggregation rules change so
stale caches invalidate on deploy.

INV-30 (`docs/invariants.md`, indexed from CLAUDE.md's Cycle Workflow
Config) is the canonical current-version list. This table mirrors it; if
the two ever diverge, INV-30 wins. Bump both at the same time as the code
change -- `tests/unit/cache-version-sync.test.js` extracts the canonical
version from the code's cache-key LITERAL and fails the build on any doc
that disagrees, so a missed bump here is a CI failure, not a silent trap.

| Source file | Cache prefix | Current version |
|---|---|---|
| `Data.gs` (main table) | `summary:vN:` | `v29` |
| `Data.gs` (latest-date snap for default From/To) | `latestDate:vN:` | `v1` |
| `Data.gs` (multi-source latest dates for freshness pill) | `latestDates:vN:` | `v2` |
| `IndividualReport.gs` | `individual:vN:` | `v16` |
| `IndividualReport.gs` (active-in-range subset shared by all three report pickers) | `individual_active:vN:` | `v3` |
| `PerformanceReport.gs` | `performance:vN:` | RETIRED (Performance Report deleted; Insights is the replacement) |
| `CompareRangesReport.gs` | `compareRanges:vN:` | RETIRED (Compare Ranges deleted; Insights custom-prior + vs-Prior chart replace it) |
| `MissedCallsReport.gs` | `missed:vN:` | `v18` |
| `CompanyOverview.gs` | `companyOverview:vN` | `v32` |
| `QCDReport.gs` | `qcd:vN:` | RETIRED (QCD modal deleted; `qcdAll:` remains) |
| `InboundReport.gs` | `inbound:vN:` | `v19` |
| `InsightsReport.gs` | `insights:vN:` | `v32` |
| `QCDReport.gs` (all-departments daily report) | `qcdAll:vN:` | `v6` |
| `InboundReport.gs` (weekday×hour abandon heatmap) | `inboundHeatmap:vN:` | `v5` |
| `DirectCallReport.gs` | `directCall:vN:` | `v10` |

`Alerts.gs` holds no cached compute. Preview/send always re-reads the
DQE Historical Data for the chosen date.

If you change ATT or % Answered semantics anywhere, you almost
certainly need to bump every prefix downstream of it. When in doubt,
bump.

### Chart color re-alphaing goes through canvas (R7/O-1 lesson)

Canvas `fillStyle` normalizes **opaque** colors to a HEX string
(`#rrggbb`) — it returns `rgba(...)` only when alpha < 1. Since
`colorToCanvasRgb_` (INV-42) reads back `fillStyle`, every `THEME.*`
token is HEX in practice. `rgbaWithAlpha_` used to parse only
`rgb()`/`rgba()` and **return the input unchanged** on a miss — a silent
no-op that kept the chart tooltip fully opaque despite the alpha-0.6
setting and flattened the missed-bar volume ramp (every bar the same
solid warn) for weeks. Since R7 it delegates to the canvas-based
`colorWithAlpha_` on a parse miss.

The rule: **never regex-parse a THEME token for re-alphaing** — route
through `colorWithAlpha_`/`rgbaWithAlpha_` (which now handle every
format), and never "return the input unchanged" when a color transform
fails to parse; delegate or fail loudly, because the unchanged-input
path renders plausibly and hides for weeks.

### A compare gate must never print a false PARITY CLEAN

Every "is the mirror safe to read from?" gate in this repo -- the three
`compare*ConfigSources` config gates, `compareDqeSources_` (NeonRead.gs),
`compareQcdSources_` (QCDReport.gs) -- exists to authorize an irreversible-
feeling decision: flipping a `*_READ_SOURCE` / `CONFIG_SOURCE` Script Property
so production serves from Neon instead of the sheet. **A gate that reports
CLEAN having compared NOTHING is worse than no gate**, because it converts
"I have no evidence" into "I have the strongest possible evidence".

This happened. `compareQcdSources_` derived `clean` from three counters
(`missingInNeon`, `extraInNeon`, `mismatches`); with zero comparable rows all
three are 0, so it printed `QCD PARITY CLEAN -- the gate PASSED`. The existing
`!neonGrid` guard did not cover it because `neonFetchQcdGrid_` returns a
non-null EMPTY grid for an empty range, and the in-source default range is a
hardcoded week that ages out of the data -- so an operator running the gate
without setting `QCD_PARITY_FROM`/`_TO` was the likely first victim.

The rule: **a verdict must count what it compared, and an empty comparison
is INCONCLUSIVE, never CLEAN** -- for the two READ-SOURCE gates. Each returns
a structured `{from, to, clean, compared, ...}` from every exit, and the
operator contract (Operator State #19) is `clean:true` AND `compared > 0` --
an `error` or `compared: 0` is a STOP. **The three CONFIG gates differ on
purpose** (F42, 2026-10-14; `configSourceCompare_`, Util.gs): they return
`compared` and `duplicates` too, but a REACHABLE empty-vs-empty pair stays
clean, because both stores then serve the same seed constants and the flip
changes nothing (pinned in `dept-config-neon.test.js`). What F42 closed there
is the duplicate hole: the gates kept the LAST row of a duplicated key while
the live readers serve the FIRST, so two sheet rows for one dept compared
last-vs-last and printed PARITY CLEAN; a key repeated on either side now
fails the gate by name (`config-neon-c3.test.js`, `dept-config-neon.test.js`).

Note `compareDqeSources_` was NOT broken, but only incidentally: its
`extraInNeon` check catches a sheet-empty range because every Neon row reads
as "extra". That protection was emergent, not designed, and would have become
the same false CLEAN the moment the verdict stopped counting extras. It now
has the explicit guard too. Pinned by `qcd-report.test.js` /
`dal-cutover.test.js`.

**Since ST3 (broad-scan 259, E2) the rules live in ONE function,
`parityGate_` (Util.gs)**, and all five gates reach their verdict through it
(the config gates via the `configSourceCompare_` shim, which opts into
`emptyMeans: 'clean'`). Each gate kept only what is its own -- how it reads
each side, which fields it diffs (QCD's ±1 s duration tolerance is its
`diff` callback's `rounding` flag), and its log text. `compared` now means
the same thing everywhere: keys present on BOTH sides. The DQE / QCD gates
used to report the sheet-side key count; a range whose rows are all missing
in Neon still fails as MISMATCH, it just no longer claims those rows were
compared. Every gate also compares the FIRST occurrence of a duplicated
key, which the DQE / QCD gates used to take as the last; either way a
duplicate fails the gate. A NEW `compare*Sources` gate that skips the helper
fails `parity-gate.test.js`'s sweep, which is how each earlier hole got in:
one gate at a time re-learning the same rule.

### CLAUDE.md's split reference files can drift from their index

CLAUDE.md reached ~372 KB -- it is injected into every session's context, so
size is a real cost -- and four reference sections moved into `docs/` with a
one-line index left behind (`docs/invariants.md`, `docs/operator-state.md`,
`docs/regression-scenarios.md`, `docs/client-ui-conventions.md`; finding F8).

That trade buys readability and introduces exactly one new failure mode, which
is silent in the worst direction: **an invariant added to `docs/invariants.md`
but not to the index is invisible to anyone reading CLAUDE.md**, and an index
line for an entry that no longer exists sends a reader looking for nothing.

`tests/unit/claude-md-split.test.js` makes either a CI failure -- it checks IDs
and Subsystem/title strings (never prose; the index line is deliberately a
summary), that all four files are linked from "Read first" specifically, that
operator item numbers stay contiguous from 1 (they are cited BY NUMBER across
the repo), and it **caps CLAUDE.md at 200 KB** so the file cannot regrow
unnoticed the way it did.

Two things to know: the split also silently widened the blast radius of
`cache-version-sync.test.js`, whose hardcoded `DOC_FILES` did not include the
new file holding INV-30 -- the guard would have passed while policing nothing
(fixed in the same change; the list is explicit rather than a `docs/*.md` glob
because `fix-history.md` and the design specs legitimately name past versions).
And **`/setup-cycle` would undo the split**, since it rewrites those sections
with full bodies; the ID checks would still pass, so the size cap is the
backstop.

### Pipeline depends on the dashboard's roster sheet

`buildDQEHistoricalData` (CDR Report project) reads `DO NOT EDIT!` —
the dashboard's roster — for name canonicalization. See
"Roster-driven name canonicalization" above. This is the only
cross-project read; both projects live in the same spreadsheet so the
coupling is layout-level, not deploy-level. If you ever move the
roster to a different spreadsheet, update the pipeline's
`loadRosterCanonicalNames_` to open by ID instead of from the active
spreadsheet.

---

## Low Answer Rate Alerts (Alerts.gs)

### Sheet-driven config, not hardcoded

Unlike the legacy `checkLowAnswerRate.js` which hardcoded a 13-dept
threshold map + recipient map, the new engine reads two sheets:

- `Alert Config` — Department | Threshold % | Extra Recipients |
  Active | Notes | Skip Dates (col F, added in E8 — honored by the
  daily trigger only). One row per dept that should receive alerts.
- `Alert Log` — append-only history of every preview / send /
  skip with timestamp, threshold, observed answer rate,
  recipients, and a status enum.

Both schemas are pinned in `Config.gs` (`ALERT_CONFIG_HEADERS`,
`ALERT_LOG_HEADERS`) and idempotently created by `setup()`.

### Recipient resolution

For each dept, `to:` = dept managers from Access Control ∪ Extra
Recipients (Alert Config), and `cc:` = `ADMIN_EMAILS`. Dedup;
managers first. If neither side yields any address the dept is
skipped with `status: 'no-recipients'` and logged.

### Status enum

`sent` (fired live), `would-send` (preview / dry-run), `above-threshold`
(healthy, no email), `no-data` (zero rung in range), `no-recipients`
(see above), `skipped` (Active=FALSE in Alert Config), `error` (caught
exception with message captured in Notes).

### What gets persisted to Alert Log

Every per-dept outcome of every run — both real and preview — is
appended to the `Alert Log` sheet. Preview rows (from the modal's
**Preview** button) are distinguished by:

- The status column carries the `would-send` enum value (vs. `sent`
  on real runs).
- The Triggered By column is prefixed with `preview:` (e.g.
  `preview:robin.choudhury@…`).

Real-only queries should filter on
`triggeredBy NOT LIKE 'preview:%'`. The `Sent` boolean column is
`TRUE` only for `sent` outcomes; everything else (preview,
above-threshold, no-data, no-recipients, skipped, error) is `FALSE`.

Earlier behavior (`sent` and `error` only; preview rows dropped on
the floor) is no longer the case. Anyone with a saved query / script
against the legacy shape should update it.

### Weekend skip

`runDailyAlerts_` returns early on Saturdays, Sundays and company
holidays so the daily trigger doesn't fire alarmist Sunday alerts
(INV-33; every scheduled email follows the same calendar, INV-77). Manual runs via
the UI ignore this skip — if an admin clicks "Send alerts" on a
Saturday, alerts fire as configured.

### Crash notification

If `runDailyAlerts_` throws (e.g., transient sheet read failure),
the catch block emails ADMIN_EMAILS so a silent trigger crash
doesn't go unnoticed. The notification includes the exception
message + stack and the date being checked.

### Optional Script Properties

- `DASHBOARD_URL` — sets the link target of the "Open Department
  Dashboard" button in alert emails. Unset = emails still send,
  just without the link.

---

## Pipeline Health observability sheet

**Created by** `setup()`. Schema pinned in `Config.gs::PIPELINE_HEALTH_HEADERS`:
`Timestamp | Step | Status | Rows | Duration (ms) | Notes`.

Append-only telemetry of the daily pipeline. `Step` values are
free-form; current writers emit:

- `autoImport` — overall import outcome, from
  `apps-script/cdr-import/autoImport.js::processNewImport`
  (success at the end, failure in the outer catch block).
- `processIntegratedHistory:CDR` / `:QPath` / `:QCD` / `:CSR` /
  `:DQE` / `:Inbound` — one row per output type that produced > 0
  rows (`:Inbound` also logs a `failure` row when the inbound_calls
  Neon mirror is unreachable or errors, since that table has no
  sheet primary to fall back on — F9). Added
  so a partial failure (e.g. CDR + QPath succeed but QCD throws)
  surfaces immediately instead of being hidden inside the outer
  `autoImport` row's Notes count line. If a block fails
  mid-`processIntegratedHistory`, the per-output rows already
  written stay; the outer `autoImport` row logs the failure. The
  `:DQE` row was added when buildDQEHistoricalData was folded into
  the integrated path (INV-16 expanded).
- `bulkBackfill:DQE` — DQE build outcome from cdr-import's
  bulk-historical-backfill path (`bulkHistoricalUpdate` ->
  `processBulkQueue` -> `processNewImport` in silent mode).
  Bulk mode writes Raw Data per-date only when DQE actually
  needs building (`willBuildDQE = !existsInDQE`) and calls
  `buildDQEHistoricalData` inline right after queueing the
  other 4 sheet types to Pending Archive. One row per date in
  the bulk range; a failure on one date is logged and the loop
  continues to the next.
- `buildDQE` — DQE rebuild outcome, from
  `apps-script/cdr-report/buildDQEHistoricalData.js` standalone
  trigger path (`runDailyDQEBuild_`). Still installed as a safety
  net during stabilization of the integrated path; uninstall once
  every recent successful import shows a corresponding
  `processIntegratedHistory:DQE` row.

Every writer wraps every write in try/catch and swallows failures
so pipeline-health logging can never block or fail the pipeline.
The schema is owned by the dashboard but the writers live in two
different Apps Script projects -- each project has its own copy of
the helper (same shape on both sides; INV-44 + INV-52 in
`CLAUDE.md`).

**Reader** is `Alerts.gs::readPipelineHealth_(maxRows)`; the
dashboard's Alerts modal renders the last 20 entries under the
"Pipeline Health" section (admin-only). A long quiet stretch on
either step (rows from 2+ days ago and nothing since) is the
diagnostic for "the daily ingest didn't run" before assuming a
data bug.

---

## Manager Digest engine

**Sheet:** `Digest Config` (`Email | Department | Cadence | Active | Notes | Format`).
Created by `setup()`. Schema pinned in
`Config.gs::DIGEST_CONFIG_HEADERS`. The `Format` column (col F) was
appended at the end of the row -- the Alert Config Skip Dates
precedent -- so pre-existing sheets keep their 5-col header and read
back `format='summary'` until an admin populates F.

**Cadence** is `daily` (sends each weekday morning for the previous
BUSINESS day's data -- Monday's digest covers Friday; weekend runs
skipped), `weekly` (sends Monday 8 AM for
the prior Mon-Fri window), or `monthly` (sends on the 1st, 8 AM,
for the prior calendar month). A weekly or monthly run that falls on a
weekend or company holiday is held to the next working day for the same
window (WKE-1, INV-77). Anything else is treated as inactive.

**Format** is `summary` (the KPI-tile digest + WoW driver callout;
default) or `insights` (the digest-Insights bridge: the SAME
`computeInsights_` the Insights page serves, run over the dept's
full roster -- floaters excluded -- vs a cadence-appropriate prior
window: daily compares to the INV-28 auto-adjacent day, weekly to
the previous Mon-Fri, monthly to the previous calendar month).

**Engine** is `Digest.gs`. Every public callable
(`getDigestsInit`, `sendPreviewDigest`, `installDigestTriggers`,
`uninstallDigestTriggers`) starts with `assertAdmin_`. Trigger
entry points (`runDailyDigests_`, `runWeeklyDigests_`,
`runMonthlyDigests_`) end in `_`
so `google.script.run` can't reach them, but `ScriptApp` dispatch
still calls them by name.

**Trigger lifecycle** is managed via the Alerts modal's
"Manager Digest Subscribers" section. Install / uninstall buttons
wrap `installDigestTriggers` / `uninstallDigestTriggers`. The
per-row "Send preview" button invokes `sendPreviewDigest` --
delivers a sample digest to the active admin's inbox so they can
verify what the subscriber will see (with a yellow "Preview only"
banner). On failure, `notifyDigestFailure_` emails the
`ADMIN_EMAILS` set so a silent trigger crash doesn't go unnoticed.

---

## QCD Abandoned vs inbound_calls abandons: why the two numbers differ (2026-07 investigation)

**Settled.** The two counts are not in conflict; they answer different
questions. Recorded in full because four plausible explanations were
eliminated along the way, and each one will look plausible again to the next
person who notices the gap.

### The measurement

CSR, `2026-07-15`..`2026-07-24` (8 business days), via
`runInboundQcdParityCheck` plus direct Neon probes:

| | inbound_calls (`A_Q_CSR` + `A_Q_Intake`) | QCD (`A_Q_CustomerSuccess`) |
|---|---|---|
| total calls | 2,583 | 2,737 |
| answered | 2,424 | 2,708 |
| abandoned | **113** | **29** |
| missed | 46 | (no such state) |

The totals agree within 5.6%, so both sources are looking at the SAME calls --
this is not a population difference. QCD's model is strictly
`total = answered + abandoned`; it has no third state. All 113 inbound
abandons carry `abandon_stage = 'queue'`.

### The answer: QCD applies a minimum queue-wait threshold; we apply none

On `2026-07-23` QCD reported **0** abandons for `A_Q_CustomerSuccess`;
inbound recorded **10**. Reading those 10 journeys leg-by-leg, their actual
QUEUE waits were 1, 5, 6, 9, 11, 22, 28 and 48 seconds (plus two outliers --
see Backup CSR below). A Raw Data check confirmed zero CSR abandons at or
above 1 minute of queue wait that day. So QCD is CORRECT by its own
definition: it counts callers who waited in a queue past a threshold and gave
up. The observed threshold is above 48s; a 60s setting fits every
observation.

The inbound capture has no threshold and answers a broader question: **did
this caller hang up without ever reaching a human?** Both are legitimate.
Neither is wrong. They must not be presented side by side without saying so.

### `wait_seconds` is WHOLE-CALL elapsed time, not queue wait

This is the trap that made the gap look far worse than it is, and it is easy
to fall into twice. `buildInboundCallRecords_` computes
`waitSeconds = abandonLeg.stop - firstLeg.start` -- measured from **IVR
pickup**, not from queue entry. The IVR (`Introduction` + `Normal Call Menu`)
runs 54-65 seconds on nearly every call here, and one sampled call sat in the
menu for 108s:

```
#10  17s intro + 37s menu = 54s IVR,  then A_Q_CSR queue  1s  -> wait_seconds 55
#3   17s intro + 108s menu = 125s IVR, then A_Q_CSR queue  6s  -> wait_seconds 131
```

Read as queue wait, that says "83% of abandons waited over a minute". Read
correctly, almost all of them waited seconds. **`wait_seconds` is NOT
comparable to QCD's threshold** and must not be used as one. The per-leg
`secs` inside `journey` is where a true queue wait is derivable. Note the
column feeds the heatmap cell drill under a "wait/hold" label, which is
misleading for the same reason -- open follow-on, not yet fixed.

### RETRACTED: "`Backup CSR` overflow is invisible to QCD"

**This claim was wrong and is recorded so it is not repeated.** It rested on
two `2026-07-23` calls that passed through `A_Q_CSR` in 0s and then waited
637s and 497s in `Backup CSR` before abandoning, against a QCD row reporting
`abandoned = 0, longest_wait = 2:42`.

Both calls started at **17:12 and 17:48 PST = 19:12 and 19:48 CST** -- hours
past the 3:00 PM PST / 5:00 PM CST cutoff. QCD excluding them is CORRECT. The
`longest_wait` argument fails for the same reason: QCD would exclude that call
from `longest_wait` too, so the 2:42 proves nothing about queue membership.

What actually remains is one unexplained fact with a plausible benign reading:
`Backup CSR` has no `qcd_history` row in the window (the queue breakdown lists
14 queues and it is not among them), which is what you would expect from an
overflow queue that mostly catches calls when the main queue is unstaffed --
i.e. out of hours. **Do not treat this as a code defect without first
confirming upstream whether the phone system reports queue stats for
`Backup CSR` at all.**

### The work-window scope: QCD is windowed, the inbound capture is not

Found while investigating the above, and the reason it was missed for so long.
`buildInboundCallRecords_` captures every inbound call around the clock. QCD's
Abandoned column only counts calls inside the `DQE_WINDOW_START`..
`DQE_WINDOW_END` work window (6:30 AM - 3:00 PM PST). So every row of the
parity table compared an unwindowed count against a windowed one.

Measured for CSR over `2026-07-15`..`2026-07-24`, bucketing on `call_start`
(raw PST, so it compares directly with no conversion):

| bucket | calls | abandoned | abandon rate |
|---|---|---|---|
| before hours (`< 06:30`) | 70 | 2 | 2.9% |
| **in window** | **2,494** | **102** | **4.1%** |
| after hours (`>= 15:00`) | 19 | 9 | **47%** |

So the window scope accounts for 11 of the 113 (~10%) -- **real but modest;
the wait threshold above is still the dominant mechanism.** In-window inbound
abandons are 102 against QCD's 29, so scoping alone does not close the gap.

Two things worth carrying forward. First, the in-window abandon rate of 4.1%
sits UNDER the (then-)5% company standard (4% since 2026-08), as does QCD's 1.06% -- the two lenses
disagree on magnitude but agree on the verdict, which further de-escalates
this. Second, the **47% after-hours abandon rate on 19 calls** is the useful
finding here: roughly half of out-of-hours callers give up, which is exactly
what an unstaffed queue should look like.

**Owner ruling: out-of-window calls are RESEARCH data, never a dept metric.**
They are tracked and reported separately, never folded into a dept total.
`compareInboundVsQcdAbandons_` scopes its inbound side to
`INBOUND_WORK_WINDOW_PST` (Config.gs) and reports
`outsideWindowAbandoned` / `outsideWindowCalls` as a separate line. Rows with
a NULL `call_start` (pre-extension captures, no time-of-day) count as
IN-window rather than being dropped -- dropping them would silently shrink
historical dates and read as a fixed gap. Pinned by
`tests/unit/inbound-qcd-parity.test.js`.

**Shipped (the inbound v7 bump; this work was v6, and v7 added the unmapped-label fallback below).** `computeInboundReport_` window-scopes its whole
payload from one place -- the clause is appended to the shared `dr`/`priorDr`,
so the KPIs, prior KPIs, all five breakdowns and the daily series inherit it
and a sub-select added later cannot miss it (pinned by a count-based assertion
in `tests/unit/inbound-window-scope.test.js`). `getInboundInsurerDaily` is
scoped identically, since it drills off a `byInsurer` row and would otherwise
fail to reconcile with the count the user clicked.

**Two deliberate exemptions, both pinned:**

- `coverageStart` answers "when did capture begin" -- a data-availability fact,
  not a dept metric. Scoping it would move the reported start to the first
  in-window call and mis-warn on the client's coverage note.
- **The abandon heatmap is already window-bounded** by
  `INBOUND_HEATMAP_WINDOW_START_HOUR`/`_END_HOUR` (8 AM - 5 PM CST), which is
  the INV-18 display convention and 30 minutes WIDER at the start than the work
  window on purpose. Adding the work-window clause on top would silently narrow
  the grid's first column. Don't.

The client surfaces the research block as an "Outside business hours" section
below the heatmap -- muted, captioned as not a department metric, and hidden
entirely when nothing falls outside the window.

### Hypotheses eliminated (do not re-run these)

1. **Overflow / entry-vs-abandon-queue attribution** -- only 6 of 113 CSR
   abandons changed queue (5%). Cannot account for the gap. (It IS the
   mechanism behind the Backup CSR blind spot above, at small volume.)
2. **QCD filtering short abandons, us counting them** -- inverted: it is QCD
   that filters, but by QUEUE wait, and our `wait_seconds` measures something
   else entirely (above).
3. **Queue name-space mismatch** -- `A_Q_CustomerSuccess` does not exist in
   Raw Data; it is the pipeline's canonical rollup of `A_Q_CSR` +
   `A_Q_Intake`, which is exactly what inbound counts. The mapping is
   CORRECT. (`A_Q_Intake` and `Backup CSR` produce no separate QCD rows,
   consistent with a rollup.)
4. **The work-window scope** -- real, but only ~10% of the gap (11 of 113).
   Worth applying for correctness; does NOT explain the discrepancy.
5. **Abandons hidden under a non-`Total Calls` QCD source (INV-50)** -- the
   other sources (`CSR`, `Call Menu`, `Ad-campaign`, `Non-CSR (internal)`,
   `New Call Menu`, `Internal`, `Misc`) sum EXACTLY to the `Total Calls` row
   on both measures: 4,390 calls and 72 abandons. `Total Calls` is a true
   rollup; summing every source would double-count. **INV-50's
   single-source filter is confirmed correct.**

### Unrelated bug found by the same run: the answered-on-hold carve-out has never fired

`inboundDeptPredicate_` attributes an answered-then-abandoned-on-hold call by
`lower(trim(final_dept)) = lower(<dept>)`. The parity check reported
`onHold = 0.0` for every dept on every day -- but 146 such calls exist in the
window. `final_dept` holds the raw CDR ORG-CHART labels (`Customer Success`,
`Inside Sales`, `Patient Care`, `Patient Intake - Supplies`, `Intake -
Service/Repair`, ...) and **not one of them matches a dashboard dept header**
(`CSR`, `Sales`, `Power`, ...). The documented soft coupling has never held in
this install, so all 146 attribute to no dept and are invisible in every
dept's inbound slice. **FIXED (2026-07)** via a `Final Dept Labels` column on the `Dept Config`
sheet (col 11) -- chosen over a Script Property because the mapping is
per-dept, belongs beside `Inbound Queue Aliases` (the other raw-upstream-name
bridge), and is editable in the existing admin modal with no redeploy.
`getFinalDeptLabels_(dept)` returns the mapped labels ALWAYS prepended with the
dept's own name. Save-time validation rejects digit-only tokens and any label
already claimed by another dept, so the one-call-one-dept contract the
entry-queue arm honors is preserved here too.

**Follow-on fix (2026-07): an UNMAPPED label now falls back to the ENTRY
QUEUE** (the inbound v7 / heatmap v2 bumps), so the label map is an OVERRIDE
rather than a prerequisite. The original fix left a real hole: the two arms are
mutually exclusive on the on-hold flag, so an on-hold-answered call whose label
was mapped nowhere had the entry-queue arm explicitly skipped and attributed to
*nobody* -- the same silent-disappearance failure the fix was meant to close,
just relocated from "no dept configured the label" to "this particular label
wasn't configured". It now attributes by `entry_queue`, where the call would
have counted had nobody answered it.

The fallback gates on `getAllFinalDeptLabels_()` -- the UNION across every dept,
**not** the queried dept's list. That distinction is the whole design: a
per-dept list can only answer "is this label mine?", which cannot separate "this
label belongs to another dept" (that dept counts it; no fallback) from "this
label belongs to no dept" (fall back). Gating on the per-dept list instead would
have counted every cross-dept on-hold call twice -- once by label in dept A,
once by entry queue in dept B -- and dept totals would have exceeded the company
total. It fails OPEN: an unreadable config yields an empty union, which makes
every label look unmapped and sends everything to the entry queue. That degrades
attribution without losing calls, and an empty union can never double-count.

**Why this was needed at all: an AMBIGUOUS label has no correct mapping, and
blank had to become a safe answer.** See the Field Ops rows in the table below.

The owner-supplied mapping for this install:

| raw `final_dept` | calls | dept |
|---|---|---|
| `Customer Success` | 70 | CSR |
| `Patient Care` | 14 | CSR |
| `Inside Sales` | 29 | Sales |
| `Inside Sales - Power Mobility` | 5 | Sales |
| `Sales/Account Management` | 2 | Sales |
| `Patient Intake - Supplies` | 7 | Resupply |
| `Patient Intake - Respiratory` | 1 | Resupply (a RETIRED 8x8 queue, mapped until it is removed upstream) |
| `Intake - Power Mobility (Complex)` | 5 | Power |
| `Patient Intake - Power Mobility` | 3 | Power |
| `Intake - Service/Repair` | 4 | Service |
| `Field Operations (Market Activity)` | 4 | **deliberately UNMAPPED** -- shared, see below |
| `Field Operations (Markets)` | 1 | **deliberately UNMAPPED** -- shared, see below |
| *(blank)* | 1 | deliberately unmapped |

**The two `Field Operations (...)` labels are AMBIGUOUS and must stay blank on
both rows.** The owner confirmed while entering this map that Raw Data uses both
strings *interchangeably* for agents in the `Field Ops` queue **and** the `Field
Ops Power` queue -- the label does not identify the queue. So no entry is
correct: mapping a shared label to both depts would attribute one call to two
departments (and save-time validation refuses it outright, per one-call-one-dept),
while mapping it to one silently steals the other's calls. Leaving both unmapped
is now the RIGHT answer rather than a data-losing one, thanks to the entry-queue
fallback above: **these two queues have no crossover agents**, so a call that
entered the `Field Ops` queue was necessarily answered by a `Field Ops` agent and
the entry queue attributes it correctly without the label being consulted.

The durable fix is upstream -- have 8x8 emit a distinct `Departments` label per
queue, the same class of cleanup as the retired `Patient Intake - Respiratory`
queue above. Map them the day that happens; until then, blank is correct and
intentional, so don't "complete" the table by filling those two rows in.

**Verification after entering them:** re-run `runInboundQcdParityCheck` -- the
`onHold` column must stop reading `0.0` on every dept, and the mapped labels
should account for 140 of the 146 (the blank plus the 5 deliberately-unmapped
Field Operations calls are excluded; those 5 now attribute by entry queue, so
they are counted -- just not via a label). Expect a few depts' inbound figures
to RISE the first time: that is the bug being fixed, not a regression.

### Consequence for the un-gating decision

The Inbound + Direct reports stay admin-gated NOT because either number is
wrong, but because a manager comparing the Inbound abandon count against the
Daily Queue Report will see roughly 4x and have no way to know why. Releasing
them needs the report to state that its abandon count has **no minimum-wait
threshold and includes IVR time**. That caption is the cheap prerequisite;
the Backup CSR gap and the `wait_seconds` semantics are the substantive ones.

---

## Two queue-name spaces: raw Raw-Data names vs QCD-canonical names

**Status:** Partly closed. The BRAND-PREFIX class is FIXED (F1b, 2026-07-27 --
see below); the raw-vs-canonical SPELLING class is still live, worked around for
the per-call journey drill and bridged at capture time by R8-N normalization +
the Dept Config alias union for the per-dept Inbound report.

There are **two different spellings for the same queue** in this install:

- **Raw Data leg names** (CALLER_ID col 22 / CALLEE_NAME col 11): the actual
  queue identifiers the phone system emits, e.g. `A_Q_CSR` (ext 103),
  `A_Q_Intake` (ext 108), `A_Q_Spanish`, `Backup CSR`, and the BRAND-PREFIXED
  `UDC_A_Q_Main` / `UUC_A_Q_Main`. `inbound_calls` captures these into
  `entry_queue` / `final_queue` via `icIsQueueName_`, which since F1/F1b matches
  `A_Q_` at string start **or after an underscore**, plus an exact
  `Backup CSR`, plus any name listed in the `Dept Config` sheet's QCD Queues /
  Inbound Queue Aliases columns (`icLoadConfiguredQueueNames_`). It was
  `/^A_Q_/i` alone until 2026-07-27 -- see the F1b entry below.
- **QCD-canonical names** (QCD Historical Data col D / `DEPT_QCD_QUEUES`): the
  names the QCD pipeline writes, e.g. CSR's main queue is `A_Q_CustomerSuccess`
  (NOT `A_Q_CSR`). `queuesForDept_` / `getDeptQcdQueues_` return THESE.

So `inbound_calls.entry_queue = 'A_Q_CSR'` but `queuesForDept_('CSR')` =
`['A_Q_CustomerSuccess', 'A_Q_Intake', 'Backup CSR']` -- the CSR main queue
does **not** match across the two spaces (Intake happens to).

**NOTE on names the capture didn't recognize yet.** `icIsQueueName_` has twice
been taught a queue shape it was missing, and BOTH times the pre-fix rows are
identical in shape: `abandon_stage='ivr'` + `entry_queue=NULL`, attributable to
no dept, healing only via a re-import/`backfillInboundCalls` while the
`Call_Legs_*` sheets survive (~14 days) -- an older date needs its source
re-imported first (Operator State #56); nothing is lost for good.
- **`Backup CSR`** — learned in IMP-1.
- **`UDC_A_Q_Main` / `UUC_A_Q_Main`** — learned in **F1b** (2026-07-27). The
  `/^A_Q_/i` anchor missed every brand prefix. Measured: a journey leg-name
  histogram over abandoned NULL-`entry_queue` calls found `UDC_A_Q_Main` on 38
  abandons in one ~8-week window, still accruing -- while the DQE pipeline had
  listed BOTH names in `DQE_EXCLUDED_AGENTS` all along, so the two pipelines
  disagreed about what a queue is.

The miss is **self-concealing**, which is why it survived so long:
`scanInboundQueueNames_` (the Dept Config "Discovered inbound queues" panel)
and `runInboundQcdParityCheck`'s unattributed list BOTH filter
`COALESCE(entry_queue,'') <> ''`, so a queue that was never recognized has no
row to discover. Diagnose with the journey leg-name histogram in **CLAUDE.md
Operator State #38** — NOT with a bare `entry_queue IS NULL` count, which
unions three causes (measured at 9353 here, of which the real miss was tens of
calls).

**Symptom that surfaced it:** the "↳ path" call-journey drill on abandoned
rings in the Missed Calls / My Department views returned "No inbound-call path
on record" for CSR-entry calls. `getCallJourney` (`InboundReport.gs`) scoped
the lookup with `callJourneyDeptPredicate_` (`entry_queue`/`final_queue` IN
`queuesForDept_(dept)`), which never matched `A_Q_CSR`.

**Fix (journey drill):** `getCallJourney` now falls back to an exact
`(call_date, call_id)` match when the dept-scoped query finds nothing.
For MANAGERS the fallback is server-gated since F-4: `callIdInDeptMissedReport_`
requires the id to appear as an abandoned parent id in the manager's OWN
dept's Missed report for that date (fail-closed on any error; admins
ungated). The old "the call_id is already dept-entitled upstream" claim was
client-trust reasoning and is NOT the entitlement boundary -- the F-4 gate is.
The journey carries no caller identity (no hash/number; phone-like callee
names are masked at capture). Logs when the fallback hits.

**Fix (per-dept Inbound report + journey) — Dept Config alias column.** A new
`Inbound Queue Aliases` column on the `Dept Config` sheet (INV-54, appended at
the end / col 10 so pre-existing 9-col prod sheets keep working) holds the RAW
queue names per dept. `getInboundQueueAliases_` (DeptConfig.gs, sheet-only — no
seed constant) reads it, and `InboundReport.gs::inboundQueuesForDept_` UNIONs it
with `queuesForDept_(dept)`. Since R8-1 the **Missed report's
queue-only SENTINEL attribution** consumes the same union too -- DQE sentinel
rows carry the raw names, so R6's canonical-only match silently dropped CSR's
`A_Q_CSR` no-ring abandons until the union was wired in. BOTH inbound dept predicates now consume that union
(`inboundResolveRequest_` → the report + heatmap; `getCallJourney` → the per-call
path), so a call whose `entry_queue`/`final_queue` is a raw alias (e.g. `A_Q_CSR`)
attributes to the right dept. Admin-curated via the Dept Config modal's "Inbound
queue aliases" field; no redeploy. **To un-gate the per-dept Inbound report:**
populate the aliases for each affected dept (CSR = `A_Q_CSR` etc.), confirm the
slices, then remove the one-line admin gate in `inboundResolveRequest_`. The
parked QCD-vs-inbound abandonment discrepancies are likely the same root cause —
re-check them once aliases are populated.

**Capture-time normalization — IMPLEMENTED (R8-N, 2026-07-21), option 1 of the
two designs previously sketched here.** `inbound_calls.entry_queue`/`final_queue`
are now translated raw → QCD-canonical AT CAPTURE
(`cdr-import/inboundCalls.js::icQueueCanonicalMap_` + `icNormalizeQueue_`,
applied inside `writeInboundCallsToNeon` so the daily import, the deferred
mirror, and `backfillInboundCalls` all normalize), seeded from the SAME
admin-curated Dept Config "Inbound queue aliases" column via a new
backward-compatible **`raw=canonical` pair syntax**:

- `A_Q_CSR` — plain RAW alias: attribution-only via the dashboard union,
  exactly as before.
- `A_Q_CSR=A_Q_CustomerSuccess` — alias + capture-time translation: new
  captures write the canonical name into `entry_queue`/`final_queue`. The
  `=` right side is validated at save against the dept's QCD queues.

Scope decisions: ONLY the two attribution columns are translated — the
journey JSON keeps the raw phone-system names (faithful leg record) and
`num_queues`/`num_transfers` count raw legs. The cross-project read is
best-effort (the INV-46 soft-coupling pattern): any failure yields an empty
map and capture stays raw. The dashboard union (`inboundQueuesForDept_`,
which now takes the RAW side of pair entries) is KEPT as belt-and-suspenders
— it still matches rows captured before normalization and the DQE sentinels
(which remain raw; the R8-1 Missed-report union is unaffected).

**Operator steps to activate:** (1) edit each affected dept's "Inbound queue
aliases" to the pair form (e.g. CSR: `A_Q_CSR=A_Q_CustomerSuccess`); (2)
re-run `backfillInboundCalls` (cdr-import editor) to rewrite rows still
inside the ~14-day Call_Legs retention; (3) older rows keep raw names — the
union covers them, or a one-off SQL
`UPDATE inbound_calls SET entry_queue='A_Q_CustomerSuccess' WHERE
entry_queue='A_Q_CSR'` (repeat per mapping/column) migrates them fully.
Option 2 (store the queue EXTENSION at capture) remains unbuilt — revisit
only if name-pair curation proves burdensome.

---

## QCDR Output row 34: three surfaces, three meanings (found + ruled 2026-08-20; CLOSED 2026-08-21 — latent only)

Found while building the sidebar/pipeline parity suite (`qcd-sidebar-parity.test.js`,
Batch C). Row 34 of the **QCDR Output** sheet (CDR Report ss) — the parent row of
the global-exception block (rows 35–37) — means a different thing to each of the
three surfaces that touch it:

1. **The pipeline computes `r34_abnd1m` / `r34_abnd2m`** (autoImport.js:
   abandons >1min/>2min on `A_Q_CSR`/`A_Q_Intake`, non-steering, 6AM–3PM
   start) — **and writes them nowhere**. Dead counters.
2. **The sheet's row 34 C/D/E** = the `totalRowMap` SUM of rows 35+36+37 —
   which can **double-count**: an internal, status-3 abandon >1min lands in
   both row 35's E (`r35_E_1m`: status 3, any type) and row 37's E
   (`r37_E_1m`: internal, any status), so the sum counts that call twice.
3. **The Extraction Sidebar's row-34 rule** (dataFilters.js) extracts the
   *dead counters'* population — distinct abandons, each once — which matches
   neither the sum nor a refusal (row 34 is absent from the sidebar's
   total-row refusal list, unlike 2, 7, 10, …), so drilling it returns rows
   that do not reconcile with the cell.

The shape suggests row 34 once displayed the `r34` number directly and was later
converted to a total row without retiring the counters or the sidebar rule.

**Owner ruling (2026-08-20): direction (a) — row 34 is the "CSR Total Calls"
row, the SUM of its block (total calls, answered calls, avg ans time, etc.).**
The `totalRowMap` sum is the intended meaning. **Code fix APPLIED
(2026-08-20, same day):** row 34 joined the sidebar's total-row refusal list
and its extraction rule was removed (dataFilters.js); the dead
`r34_abnd1m`/`r34_abnd2m` counters were deleted from the pipeline
(autoImport.js). `qcd-sidebar-parity.test.js` pins the refusal. The known
double-count in the 35+37 sum (an internal, status-3 abandon >1min lands in
both children) is now a property of the RULED definition — surface it to the
owner separately if the total is ever used for a decision; do not "fix" it
unilaterally. **Resolution instrument (owner-requested, 2026-08-20):** the
read-only `previewRow34Overlap` (cdr-import; editor-run since the 2026-10-05
menu tidy, it was CDR Tools → "Preview QCD row-34 overlap") scans every surviving `Call_Legs_*` sheet and counts the
internal+status-3 overlap shape per date, ending with a plain verdict
("provably CLEAN" / "OVERSTATES by N"). Its pure core is behaviorally pinned
to `calcQcdReport`'s own row 35/37 counters (`qcd-sidebar-parity.test.js`).
Run it once after a cdr-import deploy: zero over the ~14-day window ⇒ close
this note as latent-only; non-zero ⇒ the owner rules on adding
`type !== "internal"` to row 35's E predicate (a two-file pipeline+sidebar
edit).

**CLOSED (2026-08-21): the owner ran the probe over all 10 surviving dates
(2026-08-07..08-20, ~139K rows) — E-overlap = 0 and colC-overlap(max) = 0 on
every date.** The internal+status-3 overlap shape does not occur in this
install's traffic (r35/r37 E counts run 0–3/day and never intersect), so row
34's sum has been exactly right all along — matching the owner's
observation that the counts were accurate. Because `cOverlapMax` is a
SUPERSET of the col-C condition, column C is proven clean by the same run.
The double-count remains a LATENT property of the ruled definition: no
predicate change is warranted on a zero measurement. If the phone system
ever starts emitting internal-type status-3 abandons, the probe (editor-run
`previewRow34Overlap`) re-measures in one run — re-open this note only on a
non-zero result.

## QCD Report engine

**Sheet:** `QCD Historical Data` (12 cols), written daily by the
import pipeline (`apps-script/cdr-import/autoImport.js::processIntegratedHistory`
QCD block). Schema pinned in `Config.gs::QCD_HISTORICAL_COLS`:
`Month Year | Week | Date | Call Queue | Call Source | Total Calls
| Total Answered | Abandoned | Longest Wait | Avg Answer |
Abandoned % | Violations`.

**Key trap (don't repeat this mistake).** Col D (`Call Queue`)
holds **raw queue names** like `A_Q_CSR` / `A_Q_Sales` / `Backup
CSR`, NOT dashboard dept names. The legacy
`dqe-report/DQEdashboard.js::buildTable4` filters with
`r.callQueue === ctx.deptName` and reads like a working reference;
it isn't, and copying its pattern produces an empty modal. The
correct route is `Config.gs::DEPT_QCD_QUEUES`, an admin-curated
dept → list-of-queue-names map.

**Engine** is `apps-script/department-dashboard/QCDReport.gs`.
Since the QCD->Insights consolidation, the standalone QCD Report
modal and its endpoints (`getQcdReport` / `getQcdReportInit` /
`sendQcdReportEmail`, per-dept `qcd:` cache prefix) are RETIRED.
What remains public is `getQcdAllDepartments` (the company-wide
daily report, `qcdAll:` cache); `computeQcdReport_` is the shared
internal aggregation consumed by Insights Queue health + the
Overview / My Department snapshots. Queue data for a dept + range
is now read via the Insights report (Queue health section).

**What gets summed.** Only `Call Source === 'Total Calls'` rows.
The other sources (CSR / Ad-campaign / New Call Menu / Non-CSR
(internal)) are sub-counts that would double-count if added
alongside the Total Calls roll-up. Longest Wait is the **MAX**
across days in range; Avg Answer is an **answered-volume-WEIGHTED mean**
(`sum(avgAnswer × answered) / sum(answered)` over in-range rows). NOTE
(RPT-8): this diverges from the legacy `buildTable4` day-mean the docs
previously claimed parity with — flagged for owner ratification; the
code is treated as spec meanwhile (the F-29 precedent).

**UI surfaces** all visible to everyone (no admin gate beyond the
existing per-dept dropdown):

- **Insights → Queue health** (the retired QCD modal's replacement):
  headline tiles + secondary strip, per-queue rows with expandable
  per-call-source detail + violation dates, the collapsed Daily
  breakdown table, and the section's own queue trend chart (MD4: the
  per-queue series moved here from the Trend dropdown's "Queue:"
  entries; violation-day warn markers + legend spotlight unchanged).
- **Overview tile chips**: an abandoned % chip (+ "N aban") for the card
  window whenever QCD data exists (QD-2; warn-tinted when P >= the 4% abandon
  standard), and a "X viol MTD" chip, always shown and tiered 0 green / 1-3
  amber / 4+ red (QD-3), over the month of the latest QCD date (QO-1; Insights'
  Violations (MTD) tile follows the WINDOW END since D-8). Powered by
  `CompanyOverview.gs::computeQcdSnapshots_`.
- **My Department "Yesterday's QCD"**: tile row below the agent
  table showing the dept's most-recent QCD day. Powered by
  `Data.gs::computeDeptQcdSnapshot_` and returned as the new
  `qcd` field on `getDepartmentSummary` (the `summary:` cache prefix
  was bumped when this shipped; see INV-30 (`docs/invariants.md`) for the current
  version).

**Onboarding a new dept.** When a new dept starts producing rows
in `QCD Historical Data`, the dashboard ignores them until the dept
has an EFFECTIVE queue list (`getDeptQcdQueues_`, INV-54). To
onboard (no redeploy -- DOC-12, broad-scan 2026-09-23):

1. Open the admin **Dept Config** modal. Its queue discovery (the
   180-day QCD scan) lists the unmapped `A_Q_*` names seen in col D,
   and the Overview's unmapped-queue nag names the busiest of them.
2. Add those queue names to the dept's **QCD Queues** field and save
   (validation accepts only canonical names actually seen in col D).
   If the dept's RAW phone-system queue name differs from the QCD
   canonical one, also fill **Inbound queue aliases** (Operator
   State #14).
3. The save busts the Overview + Dept Config caches; the other
   6 h report caches pick the mapping up when the freshness tag moves
   or the TTL expires (see the CacheService-tiers design decision).

The `Config.gs::DEPT_QCD_QUEUES` constant is only the SEED default
beneath the sheet -- editing it still works but needs a push + a new
deployment version, and a sheet row overrides it anyway. No manual
cache bump is needed unless the aggregation logic itself changes (in
which case bump `insights:vN` (Queue health), `companyOverview:vN`,
AND `summary:vN` since all three read QCD now).

---

## Orphan Fix engine (the first dashboard write path)

**Sheets:**
- `Agent Alias Overrides` (`Old Name | Canonical Name | Active |
  Added By | Added At | Notes`) -- persistent rename map.
- `Orphan Fix Log` (`Timestamp | Admin | Action | From Name |
  To Name | Affected Rows | Notes`) -- append-only audit trail.

Both created by `setup()`. Schemas pinned in
`Config.gs::AGENT_ALIAS_OVERRIDES_HEADERS` and
`ORPHAN_FIX_LOG_HEADERS`.

**Engine** is `apps-script/department-dashboard/OrphanFix.gs`.
Four admin-only public callables:

- `getOrphanFixInit` -- read-only: orphan list (180-day lookback),
  roster names, current aliases, last 20 fix-log rows.
- `addAgentAlias({ oldName, canonicalName, notes? })` -- forward
  fix only; appends or re-activates an entry in
  `Agent Alias Overrides`. Doesn't touch DQE Historical Data.
- `removeAgentAlias({ oldName })` -- soft-deactivates (Active=FALSE).
- `applyOrphanRename({ fromName, toName, alsoAddAlias?, notes? })`
  -- the **write path**. Bulk-renames every row in DQE Historical
  Data where Agent Name === fromName; with `alsoAddAlias=true`,
  also upserts the alias so the next CDR build keeps the mapping.

**Why this exists.** Before OrphanFix, an admin had to either edit
the roster cell to add the orphan as an alias, or wait for the
orphan to recur and rename rows by hand in the spreadsheet.
Neither scaled. The modal in the dashboard (Admin → Orphan Fix)
surfaces orphans, lets admins map each to a canonical roster name,
and applies the fix end-to-end with audit.

**INV-01 carve-out.** `OrphanFix.gs` holds the dashboard's ONLY
public write functions; the rest of the surface is read-only via
the trailing-underscore convention. The carve-out is documented in
CLAUDE.md's INV-01 (text was widened to spell out the four
mitigations). Don't add new public writes outside `OrphanFix.gs`
without the same belt-and-suspenders:

1. `assertAdmin_()` at the top -- the same gate Alerts and Digest
   use.
2. Input validation: `sanitizeAgentName_` rejects queue sentinels
   (`A_Q_*`, `Backup CSR`), empty strings, oversized values;
   `assertOnSomeRoster_` rejects renames to names that aren't on
   any dept's roster (prevents "rename everything to garbage").
3. `LockService.tryLock` serializes concurrent DASHBOARD callers
   (two admins clicking Apply at once). NB: LockService is
   per-script-project, so it does NOT serialize against the daily
   DQE build -- that runs in the cdr-import / cdr-report projects.
   A force re-import that deletes a date's rows mid-rename would
   shift rows under the rename's read-modify-write. F-22 mitigation:
   `renameHistoricalAgent_` re-verifies the agent column + row count
   immediately before writing and ABORTS with a "retry in a minute"
   error if either changed since its snapshot (no partial write;
   pinned by `tests/unit/orphan-rename-race.test.js`). The unguarded
   window is now just the back-to-back re-read -> write RPCs -- a
   mitigation, not a serialization, so still avoid renaming during
   an active import/rebuild.
4. Every action -- alias add, alias remove, rename, rename+alias
   -- appends to `Orphan Fix Log` BEFORE returning to the client.

**Cross-project soft coupling.** The dashboard writes
`Agent Alias Overrides`; the CDR Report project's
`buildDQEHistoricalData::loadRosterCanonicalNames_` reads it on
every build and folds it into the canonicalization map (priority:
alias > roster-exact > paren-strip). The pipeline-side read is
best-effort -- a missing or empty sheet leaves the build's
behavior byte-identical to pre-OrphanFix.

**Cache invalidation.** `applyOrphanRename` removes the single
fixed-key Overview cache entry (via the `COMPANY_OVERVIEW_CACHE_KEY`
constant -- currently `companyOverview:v32`) on success. Per-(dept,
range) caches (`summary:v29`, `individual:v16`,
etc.) are left to TTL out within the report TTL (6 h since R24; the freshness tag re-keys them when a new data day lands)
(`REPORT_CACHE_TTL_SECONDS`). The Orphan Fix modal tells the user
the Overview updates immediately and other views may lag up to the
cache TTL.

**Error message footgun.** `assertAdmin_` is defined in
`Util.gs` and throws "Alerts are admin-only." Non-admin calls to
OrphanFix surface that same message -- slightly misleading but
correctly rejects the call. Worth noting if you ever see it in a
log entry that has nothing to do with alerts.

## The Field Ops Power caller-ID blind spot (R18e, 2026-06-17 → 2026-08-14)

**What happened.** On 2026-06-17 the provider-side configuration for the
`A_Q_FieldOps_Power` (and, by the same symptom window, `A_Q_Denials`) call
queue stopped prepending the queue's NAME to the Caller-ID column (Raw Data
col W) on agent-ring legs. Working queues stamp
`A_Q_Manual_Mobility,<origin>` there; the broken ones stamped only the
originating extension (`354`). The DQE build's queue recognizer keys on
exactly that column (`callerIdRaw.match(/(?:^|[^\w&])(A_Q_[\w&]+|Backup
CSR)/)`), so every agent leg for those queues failed recognition and was
dropped BEFORE aggregation — no DQE rows, no orphans (the agent names were
fine, the legs never entered the build), nothing red anywhere. QCD is built
from a different source and kept flowing, so queue totals looked healthy for
two months. Diagnosed from two side-by-side sample calls the owner pulled;
the smoking gun was the CSR leg of the SAME broken call carrying
`A_Q_CSR,...` in col W while the FOP leg carried a bare ext — a per-queue
provider setting, not a feed-format change.

**The fix (R18e), and its shape.** The queue identity survives twice in the
same file even when col W is broken: the agent leg's CALLER field still
reads `CallQueue (344)`, and the same day's queue-callee legs map
`344 → A_Q_FieldOps_Power` (CALLEE ext + CALLEE_NAME). The build now makes
one pre-pass building that ext→name map, and falls back to it ONLY when the
col-W regex fails AND the caller is `CallQueue (<ext>)` AND the ext named a
queue elsewhere in the file — so a leg the old code was right to skip is
still skipped, and recognized queues are byte-identical to before (col W
wins when it matches). Both INV-16 copies; pinned with the incident's real
sample-row shapes incl. the unresolvable-ext guard
(`tests/unit/pipeline-build.test.js`, R18e test).

**Repair semantics worth knowing.** Because the fallback reads the RAW data
as it already exists, the surviving `Call_Legs_*` window heals by plain
force re-import — no col-W hand-editing. History older than the ~14-day
retention (#43) heals the same way once that date's source is re-imported
(Operator State #56) — an operator job per date, not a permanent loss; until
then its per-agent figures stay as they were, and QCD queue-level history
for the gap is intact. After a Neon-read cutover,
finish with `backfillDQEHistoryUpsert()`.

**Detection if it recurs.** The DQE-silence watchdog (Operator State #44)
and the Overview queue-lens badge (since companyOverview v28) both exist because
of this incident — the watchdog would have emailed on day 2. The INBOUND
capture's recognizer (`icIsQueueName_`) reads leg NAMES, not col W, and was
unaffected — the two recognizers diverge on purpose (see the CLAUDE.md
bullet); this incident adds a third reason not to "harmonize" them.

**Upstream.** The real fix is the provider portal: the per-queue caller-ID /
display-name setting on FOP + Denials should be compared against a working
queue (Manual Mobility) and restored. With it restored, the fallback goes
dormant as insurance.

## Heatmap sheet fallback: honest limits (2026-08-24)

The abandon heatmap degrades to the `Inbound Calls` tab when its Neon read
fails (`InboundReport.gs::inboundHeatmapSheetFallback_`, Operator State #49).
Three limits are BY CONSTRUCTION, not bugs:

- **It shows only dates exported before the outage.** The tab refreshes FROM
  Neon (`exportInboundCalls`), so during an outage it cannot be topped up —
  and outage days were never captured to Neon at all (`inbound_calls` has no
  sheet primary), so no fallback can show them until the post-recovery
  backfills run. The panel caption discloses "data through <date>".
- **Fallback cells are not drillable.** The cell drill and its "↳ path"
  journey are irreducibly Neon (`getCallJourney`), so the client suppresses
  the drill affordance on `meta.fallbackSource` payloads.
- **The attribution mirror is a hand-kept duplicate** of
  `inboundDeptPredicate_`'s two-arm SQL (the dataFilters-sidebar drift
  class). `tests/unit/heatmap-fallback.test.js` pins the mirror with
  boundary fixtures — change either side only with that suite in hand.

Rows exported before the cols 16–17 schema extension have blank Call Start
and fall out of the fallback (same rule as Neon's pre-extension null
`call_start` rows); the one-time historical re-export in Operator State #49
heals them.

**The Direct Call report's fallback (DC-1) is a different animal:** its
`Direct Call History` sheet is the PRIMARY (Neon is the mirror), so a
fallback serve is complete and current — no "data through" ceiling, and the
client note says so. Both routes shape through the shared
`directCallShapePayload_`, with aggregation parity pinned by
`tests/unit/direct-fallback.test.js` (source-parity fixture). Same
never-cache rule as the heatmap fallback.

---

## CSR Queue Calls vs the per-agent answered sum (MEASURED 2026-09-16 — the two figures are DISJOINT leg sets)

Owner observation: for **2026-09-14** the CSR dept view showed `Queue Calls`
answered **414** while the agent table read **397** (CSR subtotal 380 + Spanish
subtotal 17). `QCDR Output` showed **Call Menu 369 · Misc 9 · Internal 36**. The
initial reading was "the agent sum is missing the Misc calls". It is not.

### What the first live run found

`diagnoseQcdVsDqe` (Operator State #66) on 2026-09-14, 13,894 legs, verdict
`ok` — the mirror reconciled against both the real `calcQcdReport`
(369/9/36) and the stored `DQE Historical Data` rows (397):

```
CSR-block answered legs DQE ALSO counts: 0 of 414
Legs the CSR block counted that DQE does NOT: {"no-queue-token": 414}
Legs DQE counted that the CSR block does NOT, by queue:
  A_Q_CSR 327 · A_Q_Intake 52 · A_Q_Spanish 17 · Backup CSR 1   (= 397)
```

**Zero overlap.** These are not one set missing some of the other's calls —
they are two disjoint sets of LEGS. Every one of the 414 fails DQE's queue
gate; every one of the 397 falls outside the CSR block's status/type
predicates. "Which calls are missing" was the wrong question.

### The dashboard side is fully explained, exactly

- **380** (the CSR subtotal) = 327 `A_Q_CSR` + 52 `A_Q_Intake` + 1 `Backup CSR`
  — CSR's own mapped queues, to the call.
- **17** = the `A_Q_Spanish` answers by those same CSR-roster agents, attributed
  to the Spanish sub-queue.

That identity only holds when `QUEUE_SPLIT_SCOPE` is **`dept`** (Operator State
#42), and it confirms the col-AI queue split is attributing correctly: the same
agents' work is split across the queues they actually worked. The combined
view's 397 is the un-narrowed total. **Read the gate before comparing any dept's
table against a queue figure** — with the gate `off`, CSR's subtotal would read
397 and the Spanish group 0 from these same rows.

### The parent join: 396 same agent, 0 other agent, 18 nobody

Two disjoint leg sets over the same agents left one question — different LEGS of
the same calls, or different calls? The join (every leg keyed by `parentCallId`,
or its own `callId` when it IS the root — the REP-4 `N/A` rule) answered it on
the same date:

```
PARENT JOIN -- of the 414 CSR-block legs, the CALL they belong to also has a
DQE-counted leg for: the SAME agent=396, a DIFFERENT agent=0, NOBODY=18
```

**396 of 414 are a second view of calls already in that agent's numbers.** The
per-agent cross-tab says the same thing independently: the two columns track
within ±2 for ten of eleven agents, and Anne Garcia reads **−1** (DQE counted
one MORE than the CSR block), which a "DQE is missing calls" theory cannot
produce. Margie Ingay carries 11 Internal legs and a delta of +1; Julienne
Inaanuran 5 and a delta of 0. **The Internal and Misc legs are not extra
calls**, and no agent is under-credited by the 414-vs-397 difference. The two
figures are different units and must not be differenced or shown side by side
without saying so — the same rule as "QCD Abandoned vs inbound_calls abandons".

### The 18, resolved (CLOSED) — a window difference plus non-queue calls

The third run cross-referenced them against Raw Data. **All 18 are ROOT legs**
(`parentCell = N/A`), every call id resolves inside the day's own range, and the
start times split them cleanly:

| Cause | Legs | What it is |
| --- | --- | --- |
| starts before the DQE window | 12 | 6:03–6:29 AM PST. Inside QCD's 6:00 floor, outside DQE's 6:30 one (INV-06). |
| internal, direct to the agent | 4 | Another extension rang the agent (callers `347`, `125`, `120`, `172`), no queue involved. |
| in-window, external, no queue leg | 2 | Most likely direct-DID calls — the `Direct Call History` subsystem's territory, not DQE's. |

**None of them is a lost call.** The first group is the work window doing exactly
what it is defined to do; the other two are calls that never reached the agent
through a queue, which is what the per-agent DQE metrics measure. So the whole
414-vs-397 difference is now accounted for: **396 second-view legs + 12 pre-window
+ 6 non-queue = 414.** No agent is under-credited on this date.

The tool now assigns each no-DQE-leg call one of those causes and tallies them,
**window first** — an early internal call is out of window for the same reason
every early call is, and labelling it "internal" would hide a deliberate design
decision behind a content-sounding one.

### Two tool bugs this investigation exposed

1. **Sibling matching keyed on the call id.** Legs of one call SHARE
   `DQE_C.CALL_ID`, so excluding "the orphan itself" by call id dropped every
   sibling: `legsOnCall` read 3–10 while `siblings` read 0, making calls with a
   full ring tree look like dangling references. Now excluded by SHEET ROW, the
   only always-unique per-leg identity here. The unit fixture had hidden it by
   giving every leg its own call id; it now models the shared-id shape.
2. **Call ids are not per-day.** The ids decode as epoch ms to 2026-07-13 on a
   2026-09-14 sheet, which briefly read as a stale reference. It is not — the
   DQE-counted calls occupy the same range (`1783983816232..1783983864149` vs
   the orphans' `1783983815644..1783983852598`). Treat these ids as opaque; do
   not read a date out of them.

### RULED (owner, 2026-09-16): col 1 is the LEG NUMBER, under two names

`DQE_C.LEG_ID` (the DQE build, read as an integer) and `calcQcdReport`'s
`status` (read as a string) are **the same column**, and the owner has confirmed
it holds the **leg number of the call** — which is why the observed values are
small integers.

So QCD's "Call Menu = status 4" means **"the 4th leg of the call"**, and the CSR
block's row predicates are keyed on leg POSITION, not on any call state. That is
the structural reason the CSR block and the DQE build count different legs of
the same call, and why the two figures were measured as disjoint.

**The trap:** the name `status` invites reading those predicates as call states,
so `status !== '4'` looks like "not answered" when it means "not the 4th leg".
Anyone tuning a row 35/36/37 predicate — or adding one — is choosing a leg
position. The predicates are pinned behaviourally by `qcd-sidebar-parity.test.js`
and `qcd-dqe-diagnostic.test.js`; neither pins the MEANING, which is what this
note is for.

### Side observation, unmeasured

The two time parsers disagree on 12-hour input: `simulateSplitCol2` (QCD)
handles an `AM`/`PM` suffix; the DQE build's `displayToTimeSec` does not and
would read `02:50:00 PM` as 2:50 AM. Production numbers imply the feed emits
24-hour times, so this is latent — but a feed format change would silently push
every afternoon leg out of the DQE window while QCD kept counting it.

## Correcting history was a manual chain (2026-10 → 2026-12-23; CLOSED by cycle 262 H1–H3)

**What went wrong, repeatedly.** Rebuilding past dates took a person through a
chain of separate tools: split or recreate the tab, run the bulk queue through
its prompts, archive, copy to Neon, clear a mirror queue, then find the dates
still short of something. Each step had its own signal in its own place, so a
step that stopped (a time limit, Neon unreachable, a tab pruned) left dates half
corrected with nothing saying so. A one-time repair left no trace at all.

**What replaced it.** `History Status` (#105) says per date what is held and what
is owed. "Finish what is owed…" (#106) runs the chain unattended, stops after
three failing dates in a row and emails what is left. The `Run Ledger` (#107)
records each repair. Backstories: HST-1, FWO-1..6, RLG-1/2, NCK-1, BRS-1..10 in
[`fix-history.md`](fix-history.md).

**What is still true.** The leg-level source is a `Call_Legs_*` tab: once pruned,
a date needs its provider export re-imported before anything can rebuild it
(#56). And the owed rule has not yet met live data (FO-262-8): read the first
tab before trusting the list.
