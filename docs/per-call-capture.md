# Per-call capture — inbound, outbound, direct and journeys

The F8c split of CLAUDE.md's Common Gotchas. Thirteen bullets describing ONE
subsystem moved here: the Neon per-call tables (`inbound_calls`,
`outbound_calls`, `direct_call_history`), the reports over them, the call-path
journey drill, Caller Lookup, the abandon heatmap, and the CSR transfer detail.
They are grouped rather than kept in CLAUDE.md because none of them bites work
outside this subsystem — the three that DO stayed behind, in the index bullet
that points here.

**This file is authoritative; the CLAUDE.md index is a finding aid.** Open the
entry before you rely on it — a summary cannot carry the exceptions.
`tests/unit/claude-md-split.test.js` fails the build if a heading here has no
index entry, or an index entry no heading.

Writers: `cdr-import/inboundCalls.js`, `cdr-import/outboundCalls.js`,
`cdr-import/directCallMetrics.js`, `cdr-report/inboundCallsExport.js`,
`cdr-report/outboundCallsExport.js`, `cdr-report/insuranceNumbers.js`.
Readers: `InboundReport.gs`, `OutboundReport.gs`, `DirectCallReport.gs`,
`CallerLookup.gs`, and `Data.gs::computeCsrTransferRange_`.

### Inbound-call capture

**Inbound-call capture is Neon-only and rides the daily import.**
`cdr-import/inboundCalls.js::writeInboundCallsToNeon` runs at the end of
`processIntegratedHistory`, building ONE record per distinct inbound call
from Raw Data (caller HMAC hash via `cdrHashPhone_` -- null for Anonymous;
dial-in line; disposition + abandon stage; abandoned-on-hold + hold/wait
seconds; queue journey) and upserting to Neon `inbound_calls`
(`ON CONFLICT (call_date, call_id) DO UPDATE` -- re-imports refresh). Each
record carries `call_start` ('HH:MM:SS' in raw PST -- clients shift +2h to
CST via `clCstTime_`, the INV-18 convention) and `journey` (a JSON text
column: the ordered leg-by-leg path, capped at `IC_JOURNEY_MAX_EVENTS`=40;
callee names that look like phone numbers are MASKED so no raw number lands
in Neon). Timelines append a synthetic "Call ended" row at last-leg
start+duration so a long abandoned wait doesn't read as an early
disconnect. The writer's idempotent `ALTER TABLE ... ADD COLUMN
IF NOT EXISTS` upgrades pre-extension tables in place, and the insert chunks SIZE-AWARE via
`icChunkTuplesByChars_` (30K/statement; journey rows vary ~0.2-6KB and a
fixed row count overran the JDBC cap). **There is NO sheet primary for this data** -- the
"Inbound Calls" tab (`cdr-report/inboundCallsExport.js::exportInboundCalls`)
is a fallback COPY of Neon, not a source. History: editor-run `backfillInboundCalls`
(cdr-import) reaches at most the ~14-day `Call_Legs_*` retention window --
beyond it a date's `Call_Legs_*` tab must first be recreated from the source
CSV archive with `importBulkCSVsFromDrive` (editor-run, no menu item;
Operator State #35 has its status), and
with no such archive the pruned dates are unrecoverable.
**Queue-name recognition is config-fed AND brand-prefix aware (F1/F1b) -- do
NOT re-hardcode it.** `icIsQueueName_` decides what counts as a queue leg and
feeds `entry_queue` / `final_queue` / `num_queues` / `abandon_stage`. A name
it fails to recognize yields `entry_queue = NULL`, which makes the call
attributable to NO dept (`inboundDeptPredicate_` matches on `entry_queue`) --
invisible in every dept's Inbound report and heatmap, AND invisible to the
panels that would report it (the blindness is self-concealing; F1 has the
mechanism). Two sources feed it, and the pattern arm alone still matches
(strictly additive): (1) the PATTERN -- `A_Q_` at string start **or after an
underscore** (the `_` alternative is F1b -- do NOT re-anchor it), plus an
exact `Backup CSR` -- keep that arm
EXACT, since widening it the way the DQE regex does would make "Jane Backup
CSR" a queue (IMP-1 pins it false); (2) the `Dept Config` SHEET via
`icLoadConfiguredQueueNames_` (QCD Queues + Inbound Queue Aliases, incl. the
RAW side of a `raw=canonical` pair), so a new queue is an admin edit rather
than a code change. Digit-only tokens are rejected (extensions, not queue
names); inactive rows contribute nothing. Both writers load the set BEFORE
the record builder, and one `icResetConfigMemos_()` clears every Dept-Config
memo (the row cache feeds both the F1 set and the canonical-name map, so
clearing one alone serves a stale read). `buildInboundCallRecords_` stays
PURE -- `IC_KNOWN_QUEUE_NAMES_` is a module global, `null` = pattern-only.
**⚠ The DQE and INBOUND recognizers diverge ON PURPOSE -- do not "harmonize"
them.** The DQE regex (`(?:^|[^\w&])(A_Q_[\w&]+|Backup CSR)`, IMP-8)
deliberately does NOT capture a brand-prefixed token, because an INV-23
sentinel name must START with `A_Q_`. The inbound capture MUST capture it
verbatim, because `entry_queue` is matched by EXACT name against the Dept
Config lists. Widening DQE gives you phantom `A_Q_Main` sentinels;
re-anchoring inbound makes brand-prefixed queues invisible again. Two
subsystems, two rules. **Diagnosing a suspected miss:** `entry_queue IS NULL`
is NOT by itself a signal -- see Operator State #38 for the runbook.


**Agent names are stored ROSTER-canonical (PC-1/PC-2, broad-scan 2026-10-01).**
Both capture writers run `icCanonicalizeRecordAgents_` over `firstAgent` /
`originAgent` / `agentName` and every non-queue journey entry, through the SAME
`canonicalizeAgentNameWith_` the DQE build uses (INV-24: alias override, exact,
then a UNIQUE strip/flatten match; ambiguous and unknown stay as captured). The
roster + `Agent Alias Overrides` are read once per execution
(`icAgentCanonicalizer_`); a failed read is the identity, never a failed
capture. Rows captured before the deploy are rewritten by the editor-run
`rewritePerCallAgentNames` -- Operator State #72. `origin_agent` is also never
taken from a leg whose caller is an EXTERNAL number (PC-7). A run with
`HMAC_SECRET` unset writes NULL caller hashes, so the step's Pipeline Health
row is now a `failure` naming it (PC-10, Operator State #17), not a success --
and since F8 (broad-scan 2026-10-14) so is every path that drains through the
backfills: the `inboundBackfill` / `outboundBackfill` summary row and the
deferred drain's `neonMirror:Inbound` / `:Outbound` step (the date still
completes there -- a retry cannot add hashes). `outbound-calls.test.js`,
`neon-mirror-tail.test.js`.
A FORCE `backfillInboundCalls` / `backfillOutboundCalls` with the secret unset
REFUSES every already-mirrored date (a FAILED entry, which also keeps a
deferred-mirror date queued) instead of replacing its stored hashes with NULL,
and still writes a date Neon has never seen (PIPE-15, `outbound-calls.test.js`).
**A daily run killed after the sheet writes still gets its per-call capture
(PIPE-7, owner option A).** The catch-up's retry of such a date returns
"already in history"; it now runs the NON-force `backfillInboundCalls` /
`backfillOutboundCalls` for that one date (each skips a date Neon already
holds), and keeps the date pending -- through the import-failure ledger and its
park -- while Neon is unreachable, instead of remembering it with no per-call
rows. Since F7 it also restores the other post-sheet steps (Direct Call
History, the CDR / QCD / DQE mirrors -- Operator State #56), and since F9 the
retention prune keeps a date's tab while its capture is still owed (#43).
`pending-imports.test.js`, `retention-prune.test.js`.

### Internal-transfer journey enrichment (R11-N)

> **Transfers and consults to a PERSON (IXT-1, Operator State #84).** R11-N
> follows a transfer into a QUEUE; `icPersonTransferEnrich_` adds the rest,
> journey-only. (1) The call named in the captured call's **Transfer To Call
> ID** (col P, a call naming itself ignored): the consult with the colleague
> (`consult:true`, talk up to the hand-over) and the colleague's leg with the
> caller (`handover:true`). (2) **Keyed on the CALLER:** every other internal
> DIAL (both ends bare extensions) from the answering agent's extension while
> they were live on the call (+/- the concurrent slack), whoever it rang, each
> its own event -- `missed` (+ `voicemail`) or an answered consult -- only when
> the agent was on exactly ONE captured call then; a group with an Incoming
> leg, a queue leg (R11-N's) or, for timing, an outside number is left out.
> Every added event carries `transfer:true`, which the journey-end / queue-wait
> SQL, Agent Day's role and the agent app's wait join all skip -- so no figure
> moves. The ONE place they count is Agent Day's "Transferred" (moved on): the
> hand-over does, a consult or a missed attempt does not (the agent still had
> the caller; `agentDayTransferredOn_`, agent-day.test.js). Every surface that
> draws a journey shows them -- Caller Lookup AND the "↳ path" drill (missed
> rings, abandons, the agent-day rows) share `clChainHtml_` / `clJourneyRowHtml_`
> and the same `callerLookupShapeCall_` payload, the sheet fallback included.
> Recording legs (`CallRecording (...)`) are no longer journey steps. Not
> retroactive (`backfillInboundCalls(.., true)` + the Inbound Calls export).
>
> **OXT-1 -- the same pass on OUTBOUND calls** (`buildOutboundCallRecords_`
> calls `icPersonTransferEnrich_` with `handoverNumber` = the number dialled):
> the Transfer To continuation OBX-1 drops gives the consult + hand-over, and
> attempts count only while the agent is CONNECTED to the outside party.
> connected / talk / ring / attempts never move. **Both captures check across
> each other** (`otherBusy` / `otherSources`): an agent live on an inbound AND
> an outbound call at once gets an internal dial attached to neither, and a
> target named by one call of each is claimed by neither. Outbound journey
> readers skip the added events too: `agentDayInternalCallee_` (the Agent Day
> "To" label + the call-mix probe's colleague bucket) and the ring probes
> (`obJourneyOwnEvents_`). Not retroactive (`backfillOutboundCalls(.., true)`
> + the Outbound Calls export).

**Internal-transfer journey enrichment (R11-N) -- inbound capture.**
When an agent answers an inbound call and transfers the caller to a queue
where they then abandon, `buildInboundCallRecords_` cross-references that
internal leg group to the answering agent's concurrent captured inbound call
and, ONLY on a UNIQUE match, APPENDS one
synthetic `{kind:queue, abandoned:true, transfer:true}` event to that call's
journey. Strictly JOURNEY-ONLY (disposition/counts/queues NEVER touched);
an ambiguous match is left as-is -- it never guesses. Idempotent on
re-import; no widening is warranted (R11-N5). **Round-17 (owner) REVERSED
the Round-16 drop: a matched internal group is ALSO written as its own
record**, linked by `related_call_id` and PREFIXED with the reconstructed
origin hop (origin queue -> answering agent, events flagged
`origin:true`/`transfer:true`, rendered "before transfer"). The abandon
belongs to the RECEIVING dept, whose Missed report renders a path button
off the DQE queue-only sentinel (wait > 60s, no internal/external
distinction) -- dropping the record made that button resolve
`not-captured`, so the better the matcher worked the more reliably that
dept's drill failed. Still metric-safe (every metric query excludes
is_internal). **Round-17b: an internal-origin record also carries
`origin_agent` / `origin_dept`** (the employee who PLACED it + the raw CDR
org label, read from the CALLER columns of the earliest QUEUE leg -- see
the shared-leg-tree bullet below for why that leg and not `legs[0]`;
`firstAgent` derives from the CALLEE name, which on these groups is the
queue, so it is null). Without it the receiving dept's drill said only "an
internal call abandoned in your queue"; with it the manager sees the
abandon was a colleague's assist request, not a lost customer. NULL on
every externally-originated row; phone-shaped caller names are never
stored (the firstAgent PHI guard), and since S2C-1 (2026-09-23) neither is the
NAME on a leg whose CALLEE is an external number -- the agent's own Outgoing
talk leg on an answered queue call carries the CALLER's CNAM there (with the
agent's Departments value), so first_agent had stored customers' raw names.
Rows captured before the fix keep them until re-captured (`backfillInboundCalls`
with `force` over the surviving `Call_Legs_*` window). **Step 4 (owner ruling) links the assist
to the requester's concurrent OUTBOUND call** -- `related_call_kind`
('inbound' | 'outbound'; NULL reads as inbound) says which table
`related_call_id` points at, and `getCallJourney({kind:'outbound'})` serves
it. That is the first surface where one dept sees another dept's customer
call, so access is a SERVER-RE-DERIVED capability, never the client's claim:
a manager reaches outbound call O only if an internal record links to it AND
that record passes the unchanged F-4 gate on their own dept. Full ruling +
what is disclosed: docs/known-issues.md. Editor diagnostics
`previewInternalTransferPaths` / `previewInternalTransferChains` scope it
(editor-run since the 2026-10-05 menu tidy -- R11-N is closed --
with the `TRANSFER_PREVIEW_DATE` property; R11-N4), and
`previewOutboundAssistLinks` validates the Step-4 link by running the REAL
record builder over a Call_Legs sheet (never a parallel implementation --
the chain diagnostic's hand-written rule is what once "resolved" a
temporally impossible chain). Pinned by
`tests/unit/inbound-calls.test.js`. **Who the agent is on the answered call
(S2C-1, 2026-09-28):** normally the CALLEE of an Incoming answered leg, but on
~4% of answered calls (22 of 583 on 2026-09-24, owner's `previewCallLegShapes`
run) the agent appears ONLY on their own Outgoing talk leg -- CALLEE = the
customer's number and CALLEE_NAME = the customer's CNAM, the agent's extension
in CALLER. `icAnswerLegAgent_` reads CALLER (and CALLER_NAME, never the CNAM)
for that shape, so both matchers see those agents; uniqueness is counted per
CALL (`icDistinctRoots_`), because one call can index the same agent twice (a
ring leg and a talk leg) and that is not an ambiguity. Not retroactive: a date
re-links on its next import or force re-import within the `Call_Legs_*` window.

### A CDR root is a leg tree

**A CDR root is a leg TREE, not a call -- scope every internal-origin
derivation to the ORIGINATOR.** A warm transfer puts two people's legs under
one root (owner's 2026-08-21 sample: Margie's leg into `A_Q_FieldOps` and
Marie's Outgoing leg to the customer share root `1783983008517`). Three
rules in `buildInboundCallRecords_`, all internal-origin-ONLY -- external
inbound records are unchanged, since every leg there descends from the one
incoming caller: (1) **`answered` counts only talk legs that pass
`icLegFromOriginator_`** (caller EXT or caller NAME matches the requester --
the name arm is what recognizes the queue-fronted delivery leg, whose CALLER
renders `CallQueue (144)`; an external Outgoing leg never qualifies, since
the party answering an internal queue call is always an internal extension).
A sibling's customer leg used to mark a genuinely-abandoned assist
`answered`, shrinking the one population the path drill serves. (2) The
abandon leg **PREFERS** an originator leg but falls back to any, so a
fan-out leg carrying the flag can never cost an abandon (`abandonLeg` is
only consulted when nothing answered, which makes the fallback safe).
(3) The requester -- `origin_agent` / `origin_dept` and the ext the
related-call match keys on -- comes from the **earliest QUEUE leg, not
`legs[0]`**: a colleague's leg can start first. TIMING fields
(`call_start` / `call_date`) still key on `legs[0]` by design; this changes
identity, not the record's clock. **The ANSWER-side fields read the
requester's legs (P22 + PIPE-13):** `abandoned_on_hold`, `hold_seconds`,
`final_dept` and the wait's END point (the first answered talk leg) all scope
to the legs `icLegFromOriginator_` passes, falling back to every leg when none
matches -- a sibling's earlier answer under a merged root used to supply both
`final_dept` and the wait's end. **The wait's START is the requester's queue
leg (WS-1)**, not `legs[0]`: a colleague's leg can begin minutes earlier, and
its whole conversation used to count as queue wait. `previewInternalWaitStart`
prints the old and new wait side by side (Operator State #75). **The same root is
ALSO captured in `outbound_calls`** -- its gate is no-Incoming + an answered
external Outgoing leg, which a merged tree satisfies -- so one id can name a
row in both tables and the Outbound report counts that leg as the answering
agent's activity. `previewOutboundAssistLinks` counts the overlap and the
drill's abandon population on every run rather than leaving it to be
eyeballed (measured 2026-08-24: 6 of 28 outbound links, all in the answered
noise, none among the 12 abandons). Pinned by
`tests/unit/inbound-calls.test.js`.

### Caller Lookup

**Caller Lookup** (`CallerLookup.gs`, route `#/admin/caller-lookup`,
admin-only) is the FULL communication history: the entered number is
normalized to `+<digits>`, HMAC-hashed with the dashboard's `HMAC_SECRET`
(must match cdr-import's -- cross-project hash parity pinned by
`tests/unit/caller-lookup.test.js`), bound as a prepared-statement param, and
NEVER stored/logged/cached. The same candidate hashes query
`inbound_calls.caller_hash`, `outbound_calls.callee_hash` (per-call outbound,
see the outbound bullet) and `call_history_phones.phone_hash` (day-level
aggregates, rendered as "Earlier outbound activity" ONLY for dates the
per-call capture doesn't cover -- day-level is the ceiling there). Each
section is independently best-effort: a missing `outbound_calls` table
flags `meta.outboundAvailable=false`; the inbound results stand.
**Neon-down degrades to the SHEET FALLBACK** (`callerLookupSheetFallback_`):
both export tabs carry the hash the lookup keys on (`Inbound Calls` col 4,
`Outbound Calls` col 3), so the per-call history reconstructs from the
sheets with no raw number stored anywhere, shaped by the same
`callerLookupShapeCall_`/`...Outbound_`. The day-level "Earlier outbound
activity" has NO sheet primary and reports `historyAvailable:false`.

**Every reply says how far it reaches (CLR-1), and the raw tabs answer for
the days the records lack (CLR-2; owner report 2026-12-23).** The tab copies
are made FROM Neon, so with Neon unavailable they freeze where it stopped --
the fallback is a second copy of the same gap, not a second source. So:
`meta.recordsThrough` gives each table's newest date and `meta.recordsBehind`
the dates between that and the newest imported day (capped at the range asked
for), on the live path (`clNeonCoverage_`, one metered statement per table)
and the fallback alike; the client's `clCoverageNote_` prints them, warns
whenever the list may be short, and names the newest entry "Last contact on
record". Then, for each date in the range that has a raw `Call_Legs_<date>`
tab (the CDR Import workbook, `CDR_IMPORT_SS_ID`) and NO per-call row for a
direction, `callerLookupRawSection_` searches that tab for the number and
returns `rawCalls`. Four rules: (1) a raw call carries a date, a time, a
direction, answered-or-not, talk time and STAFF names -- never a number, a
caller's name or a call id (a name beside an outside number is the caller's
own and is never read); (2) a date is searched for a direction only when that
table has no row at all for it, so a raw call cannot repeat a listed record --
an unread coverage (null) is "unknown", never "lacks", and searches nothing;
(3) a call is judged and labelled by its OWN date (its earliest leg's), not
the tab it sits in; (4) it is a plain reading of the legs, NOT the capture's
record -- direction from the earliest leg naming the number, answered only
with talk time, no journey -- and the screen says so. A change to `IC_COL` or
`icParseTs_` in cdr-import is a two-project edit here too (`CL_RAW_COL_`,
`clRawStart_` / `clRawDate_`; parity-pinned by `caller-lookup.test.js`).

> **The one place a number is shown (P11, Operator State #95).** The callback
> worklist reads a caller's number back out of the day's `Call_Legs_<date>` tab
> in the CDR Import workbook -- one call per request, admin-gated, logged
> first -- and shows it only when its HMAC equals that call's stored
> `caller_hash`. So `caller_hash` is also what PROVES a shown number: a change
> to how the capture picks or normalizes the caller (`icExternalNumber_`, the
> `IC_COL` layout, `cdrHashPhone_`) is a two-project edit, pinned by
> `callback-worklist.test.js`.

### Per-call journey drill-through

> **Two read-only call-path diagnostics (owner 2026-10-28).**
> `diagnoseHoldHangups` (HOH-0, Operator State #85) asks whether a
> `abandoned_on_hold` flag is a real hang-up -- it is set when ANY caller leg
> carries Caller Disconnect On Hold, including the transferring agent's leg in a
> transfer. `diagnoseTransferBounces` (XB-0, #86, in `transferFilter.js`) reads
> the stored journeys as department stints and counts calls that came back to
> the department that first answered them. Neither changes a figure; both size
> a decision first. **A warm transfer leaves the caller's call tree** (HOH-0b):
> it continues under the call the transferring leg names in Transfer To Call
> ID (col P), so any reader asking "what happened after this leg" must follow
> col P, not just the Parent-Call-ID group -- the first HOH-0 run did not and
> read every flag as a hang-up. (It made no difference in the end: the re-run
> found the flag on the call's last leg in 149 of 149 cases, so HOH-1 changed
> only the wording and stamps the step `holdHangup` in the journey.)
>
> **Journey names for an outside-number leg (NX-1).** A leg whose callee is an
> outside number reads "(caller)" when it is the caller's own number (the
> agent's leg to the caller, which 8x8 records beside the answer leg and
> across a warm transfer -- `diagnoseOutsideNumberLegs`, #87, sizes whether
> it is ever more than that), the masked CNAM for another named number, and
> "(external number)" for a blank one. The old "N." was "N/A" put through the
> initials mask.
>
> **A recording leg is not a caller (NX-2).** 8x8 marks its CallRecording leg
> Incoming with the FAR END's number as caller -- on outbound calls too. "Does
> this group have an Incoming leg?" (the inbound capture's `incoming`, the
> outbound capture's Gate 1, the busy / cross-reference indexes) must use
> `icIsCallerIncoming_`, never a bare Direction test, or a short outbound call
> reads as an inbound call answered in a second and vanishes from outbound.
> The Direct engine's own "is this an inbound call?" index joined the rule in
> CAP-1 (2026-11-09): with the bare test such a call left Direct altogether.
> `capture-rules.test.js` pins that no bare group test remains there.

> **Queue before its first ring (QF-1, owner 2026-10-28).** A queue and the
> first agent it rings often start in the same second, and 8x8 can give the
> ring the lower leg id, so the time-then-leg-id sort listed the ring ahead of
> its queue. Within one second, queue events now go first -- a stable
> partition, nothing else moves -- at capture (`icQueueFirstWithinSecond_`)
> AND in both display shapers (`CallerLookup.gs::clQueueFirstWithinSecond_`,
> run by `callerLookupShapeCall_` / `callerLookupShapeOutbound_`), so every
> journey already stored reads right without a rebuild. Two copies in two
> projects: `caller-lookup.test.js` pins that they agree.

**Per-call journey drill-through (inbound capture).**
`InboundReport.gs::getCallJourney({callId, date, department})` returns ONE
call's journey for the "↳ path" affordance on abandoned rings in the Missed
views. **INTERNAL-ORIGIN queue calls (an
employee dials another dept's queue; no Incoming leg) are captured as
`is_internal` rows for THIS drill only** -- every metric query excludes
them (pinned both ways); since Round-17 a uniquely-matched R11-N transfer
group is BOTH enriched onto the caller's journey AND written as its own
origin-prefixed record, and a standalone internal record carries
`related_call_id` when uniquely nested in the originator's concurrent
answered inbound call (the path drill links the two). Unlike the full Inbound report it is
manager-reachable for the manager's OWN dept: managers are pinned to their
dept AND the query is scoped by `inboundDeptPredicate_`. **The entitlement is
enforced SERVER-side (F-4):** the exact-`(call_date, call_id)` fallback --
needed because `inbound_calls` stores RAW queue names that can miss the
scoped predicate -- is gated for managers by `callIdInDeptMissedReport_`,
which requires the id to appear as an abandoned parent id in that manager's
OWN dept's Missed report for the date (admins ungated; fail-closed on error).
A miss carries a `reason` (`before-capture` -- with `minDate` -- / `date-gap`
/ `not-captured`, R7/M-2) probed only when the unscoped lookup was entitled
to run, so a gate-closed manager learns nothing. **Neon-down degrades to
the `Inbound Calls` tab (cols 18-22, journey/origin/related --
`inboundCallJourneySheetFallback_`)**: same shaper, BOTH auth arms
re-derived (the F-4 gate reads the DQE sheet, so it survives the outage),
disclosed via `fallbackSource`/`fallbackThrough` + an overlay caption, a
`fallback-gap` reason for dates past the copy's ceiling -- and, like the Neon
path, a miss REASON only for a caller entitled to the unscoped lookup (SEC-7:
the fallback used to classify before auth, an existence oracle), with NO
`insurer` on the call (the Neon row has none; the label is the admin-gated
Inbound report's); a journey cell is
written only for a row within `INBOUND_EXPORT_JOURNEY_DAYS` (=90, Op State
#49) when it is exported and is kept after that, so a blank one (a seed or a
re-export of an old date) renders the summary; the OUTBOUND arm falls back to the
`Outbound Calls` tab (Op State #50) with its two-arm entitlement
RE-DERIVED from the Inbound tab's related-call columns, never trusted.
Pinned by
journey-fallback.test.js. The journey carries no
caller identity; the client reuses the Caller Lookup renderers
(`clChainHtml_` / `clJourneyRowHtml_`) in a `#call-journey-overlay`.


**The related-call link is an entitlement arm (PC-5).** A manager may drill an
OUTBOUND call when an internal record links to it (`related_call_id`), and a
blank-dept fallback request is no longer refused before the link check (PC-8);
both the Neon path (`inboundLinkEntitled_`) and the sheet fallback (cols
16/20/21) re-derive it server-side.

### Insurer labels and the Inbound report gate

**Insurer labels, and the Inbound report's TEMPORARY admin-only gate.**
Insurer labels come from `insurance_numbers`, synced by the editor-run
`syncInsuranceNumbersToNeon` (`cdr-report/insuranceNumbers.js`) from the
insurance block in `DO NOT EDIT!` cols X-AG. Re-run it after editing that
block or new numbers stay unlabeled in the Inbound report
(`InboundReport.gs`, route `#/report/inbound`), which reads Neon directly and
renders an "unavailable" state -- intentionally NOT cached -- when Neon is
unreachable. `getInboundInsurerDaily` binds the insurer label as a
prepared-statement parameter; it is admin-entered free text, never inline it
into SQL. The report is **TEMPORARILY admin-only** while vetted; the per-dept
manager path is kept intact in `inboundResolveRequest_`, so restoring manager
access is a one-line gate removal + un-hiding the `data-admin-only` tab.
**Vetting tool: `runInboundQcdParityCheck`** (editor-run, admin-gated,
read-only; `INBOUND_QCD_PARITY_FROM/_TO/_DEPT` props) joins the two lenses
per dept/day and lists the window's UNATTRIBUTED raw entry-queues (fix: the
Dept Config "Inbound queue aliases" column; inbound-qcd-parity.test.js).
Run it, populate aliases, re-run -- BEFORE any un-gating decision.

### QCD vs inbound abandons

**⚠ The QCD-vs-inbound abandon gap is SETTLED -- read `docs/known-issues.md`
"QCD Abandoned vs inbound_calls abandons" before re-investigating** -- the
eliminated explanations all look plausible again from a standing start, and
the measurements behind the three LIVE RULES live there:
(1) **QCD's Abandoned applies a minimum QUEUE-WAIT threshold and the inbound
capture applies NONE.** Inbound answers "did this
caller hang up without reaching a human?", QCD answers "did this caller wait
past the threshold and give up?". Both are correct; they are several-fold
apart and must never be shown side by side without saying so -- that caption
is the prerequisite for un-gating.
(2) **`wait_seconds` is WHOLE-CALL elapsed time from IVR pickup
(`abandonLeg.stop - firstLeg.start`), NOT queue wait.** That is for external
calls; an internal-origin record's wait starts at the requester's queue leg
(WS-1, above). The IVR runs on
nearly every call here, so a near-instant queue abandon still stores tens of
seconds. Never
compare it to a queue threshold or read it as "time waiting for an agent";
the per-leg `secs` inside `journey` is where a real queue wait is derivable.
It feeds the heatmap cell drill's "wait/hold" label, which is misleading for
the same reason (open follow-on).
(3) **QCD is work-window-scoped and the inbound capture is NOT.**
`buildInboundCallRecords_` captures around the clock while QCD's Abandoned
counts only 6:30 AM-3:00 PM PST, so any comparison must scope the inbound
side to `INBOUND_WORK_WINDOW_PST` (Config.gs -- the THIRD copy of the window,
INV-06 sync obligation; text `HH:MM:SS` in raw PST so it compares to
`call_start` with no conversion, NULL `call_start` counting as in-window).
**Out-of-window calls are RESEARCH data, never a dept metric (owner
ruling)** -- report them separately, never in a dept total. Scoped surfaces:
`compareInboundVsQcdAbandons_`, the whole `computeInboundReport_` payload
(`inbound:v19`), and `getInboundInsurerDaily` (so the drill reconciles with
the byInsurer row it hangs off). Two deliberate NON-scopings: `coverageStart`
(answers "when did capture begin", not a dept metric) and **the abandon
HEATMAP, already bounded by its own 8 AM-5 PM CST band -- the INV-18
convention, 30 min wider at the start on purpose. Do NOT add the work-window
clause on top of it.** `tests/unit/inbound-window-scope.test.js` pins both
exemptions plus a count-based guard that every `FROM inbound_calls c`
sub-select carries the window.


**The CSR family floors at 06:00 here too (PC-9, owner ruling).** The window
start is per ENTRY queue: `inboundWindowStartSql_` emits a CASE over
`inboundEarlyQueueSet_` -- `DASHBOARD_EARLY_WINDOW.queues` plus the CANONICAL
side of any Dept Config `raw=canonical` pair for them, since capture rewrites
`entry_queue` (R8-N) -- and the sheet fallbacks use its JS twin
`inboundWindowStartFor_`. Every other queue keeps 06:30. Pinned by
`cross-file-pins.test.js` (R49 block) and `inbound-window-scope.test.js`.

### Dept attribution contract

**Dept attribution contract (inbound capture):** a call belongs to the
dept whose effective queue list (`queuesForDept_`, same map as QCD) contains
its ENTRY queue -- one call = one dept; overflow stays with the entry
queue's dept -- EXCEPT an
answered call abandoned ON HOLD, which attributes by `final_dept` (the
answering agent owned it). `final_dept` carries the raw CDR ORG-CHART label
(`Customer Success`, `Inside Sales`, ...), which in this install matches no
dashboard dept header, so that arm is driven by the Dept Config **`Final Dept
Labels`** column (INV-54, col 11) via `getFinalDeptLabels_`, which ALWAYS
prepends the dept's own name. **Adding a label is a Dept Config edit, no
redeploy.** **A label mapped to NO dept falls back to the ENTRY QUEUE** --
the two arms are exclusive on the on-hold flag, so without the fallback an
unmapped label attributes the call to NOBODY. The fallback gates on
`getAllFinalDeptLabels_()`, the UNION across every dept, NOT this dept's
list: a label mapped to dept A must not ALSO fall back to entry-queue dept B,
or both count the call. It fails OPEN (unreadable config ⇒ empty union ⇒
everything falls back to the entry queue -- degraded attribution, never lost
or double-counted calls). **This is what makes an AMBIGUOUS label safe to
leave unmapped, which is the only correct handling for one:** `Field Ops` and
`Field Ops Power` carry both `Field Operations (Market Activity)` and `Field
Operations (Markets)` INTERCHANGEABLY, so no label→dept entry is right for
either -- and those two depts have no crossover agents, so the entry queue
attributes their on-hold abandons correctly with nothing mapped. Leave a
shared label out of BOTH rows. Admins can additionally pick "All
departments" -- the only view including the "Abandoned in IVR" bucket, since
IVR abandons never reached a queue at all.
**Transfer abandons count for the TARGET (S2C-2, owner rulings 2026-09-28).**
A caller who hung up during a transfer the receiving dept never answered
counts in THAT dept's "Abandoned on hold" tile -- matching QCD and the Missed
report, which already charge an unanswered transfer to the receiving queue.
Two shapes, both from the capture's own link (exactly ONE internal-origin
record with `related_call_id` = this call, kind inbound, NOT answered; its
`entry_queue` is the target): the caller was ON HOLD (a warm transfer), or
that transfer record itself ABANDONED -- the caller was put through to the
target queue and hung up there (first called "blind"; the owner's 2026-09-28
sample showed these callers were usually held first, the hang-up just not
flagged as on hold, so the tool and tile say "hung up in the target queue").
**And the CALLER must have hung up** (owner's sample, 2026-09-28): a transfer
record also "abandons" when its caller -- the AGENT, on a warm-transfer consult
-- gives up on the target queue and goes back to the customer, which is not a
caller abandon. So one counts only when the customer's call ENDED no later than
the transfer attempt did (+ `XFER_CALLER_END_SLACK_SEC_` = 30s); both ends are
max(`t` + `secs`) over each record's OWN journey events (`inboundJourneyEndSql_`
/ `xferJourneyEndSec_`, the synthetic `transfer:true` events excluded; no
journey = not counted). `inboundXferTallySql_` drives from the few internal records and joins back to
the customer call by primary key (a per-answered-row lookup would scan each
day once per call). ONLY the on-hold tile moves (`kpis.onHoldTransferIn/Out`,
the tile foot names both): the call stays in the answering dept's total and
answered counts, because its agent did answer it, and a count added to
"Abandoned" with no call in "total" would bend the abandon rate. An on-hold
one leaves the answering dept (unless the target is one of its own queues); a
target-queue one was never counted anywhere, so it is ADDED to the target even when
that is the answering dept's own queue, and the company view gains the
target-queue ones ("N hung up in a transfer target queue"). Two unanswered transfers on one call count
nowhere new (unique-link-only, like the matcher). The CDR cannot tell a
transfer from a consult ("let me ask Sales"); both are the ruling's case.
**Checking it:** `sampleTransferAbandons()` (dashboard editor, admin,
read-only; `XFER_SAMPLE_FROM/_TO`, default the last 10 days) logs the counted
calls by shape and route, the not-counted neighbours (target answered,
ambiguous, on-hold to the same dept, not abandoned and not on hold, and the
caller STAYED on the line), and up to 25 calls with BOTH call ids and both end
times -- open `Call_Legs_<date>` in the CDR Import
spreadsheet and search each id. Pinned by `inbound-xfer-abandon.test.js`,
and the SQL was run against Postgres 16 on a fixture (both shapes) before it
shipped.

**"Transfers not answered" is a SEPARATE tile, counted QCD's way (S2C-6,
owner ruling 2026-09-28; the key is `inbound:v19` today).** CSRs are told to drop a transfer
attempt after ~2 minutes on hold when the target never answers, and QCD counts
that dropped attempt as an abandon for the TARGET queue. "Abandoned on hold"
above deliberately does not (it counts callers who hung up), so the attempts
get their own figure, `kpis.xferUnanswered` (+ `xferUnansweredLinked`, the
share tied to a customer call; the tile foot names it). The rule,
`inboundXferUnansweredSql_`: every INTERNAL record (`is_internal`) whose
entry queue is one of the dept's (case-insensitive; company view = every
queue), `disposition = 'abandoned'` (QCD has no missed state, so a missed
attempt is not counted), work-window scoped, with a queue wait STRICTLY more
than 60 s (QCD's `waitDec > time1Min`). **Linked or not**: a colleague asking
for help counts exactly as a transfer of a customer does, as in QCD. The wait
is the record's OWN queue time -- max `secs` over its journey `kind:'queue'`
events, the synthetic `transfer:true` ones excluded (`inboundQueueWaitSql_` /
`xferQueueWaitSec_`) -- with `wait_seconds` only as the fallback, since an
internal call has no IVR but its first leg can be a colleague's on a shared
tree. **The two tiles overlap by design**: a transfer the caller hung
up on is one caller lost AND one attempt unanswered. The figure still will
not equal QCD's (different feed, QCD's window edges are start > 6:30 AND end
< 3:00, and the settled QCD-vs-inbound gap in known-issues applies). The
sample tool's last section lists the counted attempts by queue and dept, and
names the ones under the threshold, missed, or with no queue time. Pinned by
`inbound-xfer-abandon.test.js`; the SQL was run against Postgres 16 on a
fixture (unlinked, exactly-60 s, synthetic-event and out-of-window cases).

### Outbound-call capture

> **Transfer continuations are left out (OBX-1, Operator State #82).** A warm
> transfer that ends with the customer merged into a NEW call has no `Incoming`
> leg, so it passed the no-Incoming gate as the receiving rep's outbound call.
> `buildOutboundCallRecords_` now skips any call another call names in its
> **Transfer To Call ID** (col P; a queue leg naming its own call is ignored),
> so an outbound call handed to a colleague keeps only the original agent's
> call. `opts.keepTransferTargets` re-includes them for the diagnostic only.
> The inbound side's `outboundBusy` index deliberately still counts them -- the
> agent WAS on the phone. Not retroactive (`backfillOutboundCalls(.., true)`).
> **The number-live signal is NOT a rule (OBX-2, owner-checked):** a call whose
> customer number was live on another call but has no Transfer To link is a
> real dial -- a redial, two employees calling the same insurer, a crossing
> call -- and stays counted.

> **A call an employee places and hands to a colleague (CNH-3, Operator
> State #104).** 8x8 writes the hand-over leg with the DIALED party as an
> Incoming caller (and that party's own number in col Q -- DID-5). Three
> engines met that one shape and disagreed: the outbound capture dropped the
> whole call at its no-Incoming gate, the Direct build filed the placer's dial
> as "own talk on an inbound call" (and lost it), and the inbound capture
> recorded an answered inbound call nobody placed. ONE rule now names the
> shape -- `inboundCalls.js::icPlacedHandOverCutoff_` / `icPlacedHandOverRoots_`:
> the group BEGINS with an Outgoing leg to an outside number (recording legs
> aside), every caller-Incoming leg starts after a dial to its own caller's
> number, and no other call names the group in Transfer To Call ID. The
> outbound capture keeps the placer's dial (only the legs before the
> hand-over count toward connected / talk / attempts) and the Direct build
> credits it as their outbound call; the colleague's inbound direct call is
> unchanged (`via = colleague`). **The inbound capture keeps the call and MARKS
> it (CNH-7, owner ruling 2026-12-22)** -- `icMarkPlacedHandOvers_`, applied
> after every other pass: `is_internal` = TRUE (so every inbound metric query,
> which already excludes internal rows, leaves it out), `origin_agent` /
> `origin_dept` = the PLACER, and `related_call_id` = its OWN id with
> `related_call_kind` = `outbound`. That self-link is how a reader tells a
> hand-over from an internal REQUEST (`Util.gs::isPlacedHandOverRow_`); nothing
> else on the record moves. So such a call is in `inbound_calls` AND
> `outbound_calls` under one call id BY DESIGN -- a reader that joins the two by
> id must not assume they are disjoint. A view that shows the row says "handed
> over by <placer>", never "internal request". Not retroactive (build-ledger
> rules v2 outbound side, v3 inbound side). Pinned on one fixture through all
> three engines by `outbound-handover.test.js`.

**Outbound-call capture is Neon-only and rides the daily import (Option
B -- the per-call outbound twin of the inbound capture).**
`cdr-import/outboundCalls.js::writeOutboundCallsToNeon` runs right after
the inbound block in `processIntegratedHistory` (reusing the same Raw
Data display rows), building ONE record per distinct OUTBOUND external
call and upserting to Neon `outbound_calls` (`ON CONFLICT (call_date,
call_id) DO UPDATE`; authoritative per-date replace + the P-1
`expectedDateIso` stray-record guard, since -- like inbound_calls --
there is NO sheet primary). A leg group is outbound when it has NO
caller-Incoming leg (`icIsCallerIncoming_`, NX-2: 8x8's CallRecording leg
is not one; an answered inbound queue call carries the agent's own
'Outgoing' talk leg, so direction alone would misfile it) -- OR is a call
an employee placed and then handed to a colleague (CNH-3, below) -- AND
has at least one Direction='Outgoing' leg to an external (>=10-digit)
number AND no other call names it in Transfer To Call ID (OBX-1, the note
above).
Captures: `callee_hash` (HMAC of the canonical `+<digits>` form via
`cdrHashPhone_` -- the SAME hash space as `inbound_calls.caller_hash` /
`call_history_phones` / `insurance_numbers`), the dialing agent (name +
ext + raw CDR Departments label), `connected` (Talk>0 Answered external
leg -- the CDR can't distinguish no-answer / voicemail / busy on the
unconnected side, matching the Direct report's activity-only outbound
semantics; **and on the CONNECTED side it cannot distinguish a person from
voicemail, an IVR or a call-screening service either** -- every disposition
field reads identically, verified against labelled calls 2026-09-22, so
`connected` means "something answered", never "reached the caller"; see
`outbound-callback-dept-plan.md` GROUND TRUTH), talk/ring seconds (ring on
the attempt that CONNECTED -- its START to its CONNECTED, PIPE-12; an
unconnected call measures attempt 1's start -> stop), attempts, `call_start` (raw PST
'HH:MM:SS'; clients shift +2h to CST via `clCstTime_`, the INV-18
convention), and the masked leg-by-leg journey (a phone-shaped callee
name renders '(external number)', and -- P-11, Batch 5 -- a leg whose CALLEE
NUMBER is external carries that party's CNAM as INITIALS, the IMP-12 rule;
internal callees keep their names; no raw number or external name in Neon).
**How an OUTBOUND external leg is NAMED changed with P-11 (2026-09-17), and
stored history carries both eras.** A phone-SHAPED `CALLEE_NAME` renders
`'(external number)'` -- never observed on outbound (0 of 1200 sampled events).
What varies is the leg that carries the callee's CNAM:
- **Post-P-11**: the CALLEE-external branch fires and the leg is MASKED to
  initials (or `'(external caller)'` when the mask declines). Measured
  2026-09-21: `initials` on exactly 300 of 300 sampled rows, both groups.
- **Pre-P-11**: that branch did not exist, so the leg fell through to
  `'(unknown)'`. Measured 2026-09-18 on the same query: `initials` 0 events,
  600 of 600 `'(unknown)'`.
**So a reader keyed on a journey NAME is keyed on a capture convention, and
this one moved.** `obInstantDerivedRing_` (OutboundReport.gs) is the one such
reader: it prefers the masked leg and keeps the first-`'(unknown)'` rule as the
pre-P-11 fallback, so both eras resolve. Getting that order wrong is not a
subtle error -- on a post-P-11 row the leftover `'(unknown)'` leg is the OTHER
leg, whose `secs - talk - hold` is a residual, and reading it flipped Operator
State #65's verdict from `carrier-instant` to `connected-timestamp`. Pinned
both ways by the era tests in `outbound-report.test.js`. The writer
auto-creates the table AND `idx_outbound_calls_callee_hash` (no operator
console step). Best-effort + isolated: failures log a
`processIntegratedHistory:Outbound` Pipeline Health row + email (the F9
no-sheet-primary rationale) and never affect the import. Deferred mode
(`NEON_MIRROR_MODE=deferred`) drains it as `neonMirror:Outbound` via
`mirrorOutboundForDate_` (same unreachable-stays-queued / pruned-sheet-
throws rules as inbound). History: editor-run `backfillOutboundCalls`
(cdr-import) fills from surviving `Call_Legs_*` sheets -- **run it once
right after deploying this capture** to grab the ~14-day retention
window; earlier dates are covered only by the day-level
`call_history_phones` aggregates. Without `HMAC_SECRET`, rows write
with NULL `callee_hash` and heal on re-import. Consumers: the
Caller Lookup communication history (above) and the Outbound report
(next bullet). Pinned by `tests/unit/outbound-calls.test.js`.

### Outbound report

**The My Department outbound view (Batch D) is this report's per-agent half.**
`getDeptOutboundSummary` reads the SAME per-agent SQL (`outboundAgentsSel_`,
now shared) and the SAME sheet fallback (`obAgentsFromGrid_` over the
Outbound Calls tab), shapes through the same `outboundShapeReport_` (roster
attribution, PC-12 scope) and resolves through the same gate
(`outboundResolveRequest_`), but skips the callback queries -- so a My
Department row always equals that agent's row in the report for the same dept
and dates. Both paths now also return `ob_days` (days with at least one call;
`obPerDay` = placed per such day). Cached as `deptOutbound:v2:` (freshness tag
+ roster hash; fallback payloads never cached). It does NOT read the CDR
Historical sheet: its duration is leg duration and its "answered" is >= 20 s,
so talk time and connects need the per-call table whatever Batch C's probe
(Operator State #74) says. Pinned in `outbound-fallback.test.js`.

**Batch E puts the same figures in two more places, both open to managers since 6c (2026-12-02).**
The **Outbound summary** under My Department's outbound table (UX-1 moved it
out of Insights) calls `getDeptOutboundSummary` for the page's window and its
INV-28 prior window, so it adds no SQL of its own. The **Overview
tiles' outbound line** is the one new read. `ovReadOutboundByDept_`
(CompanyOverview.gs) runs ONE grouped query over the Overview's existing read
window: per agent, `count(*) FILTER` placed and connected for each of the five
card periods (Yesterday / 30 / 60 / 90 / YTD, the same starts as the inbound
stats). It attributes through the same `deptsForAgent` roster map as the DQE
tiles, so an agent on two rosters counts in both and an off-roster dialler in
none. These are dept TOTALS, so `TEAM_AVG_EXCLUDES` does not apply. The result
rides the cached `companyOverview:v32` blob, so the 5-minute auto-refresh never
reaches Neon. The read is metered as `overviewOutbound`. It has NO sheet
fallback, on purpose: a YTD tail of the Outbound Calls tab costs far more than
the line is worth. A failed read omits the field, the tiles show no line, and
the blob still caches. A period that starts before `coverageStart` is flagged
`partial`. `personalizeOverview_` strips `dept.outbound` and
`outboundCoverageStart` for every non-admin while `OUTBOUND_VETTING_GATE_`
stands, and fails closed when OutboundReport.gs is not loaded. Pinned in
`overview-outbound.test.js` and the 6c pin.

**OVD-1 (owner 2026-11-02) adds the tiles' direct-line answer rate on the SAME
connection** (`ovReadTileLines_` opens one, `ovReadOutboundByDept_` and
`ovReadDirectByDept_` each run one statement and fail on their own).
`ovDirectSql_` groups `direct_call_history` BY DEPARTMENT -- that table carries
the agent's roster department per row, so no roster map -- summing answered,
missed while free and missed while busy for the five card periods and each
period's INV-28 prior (`ovOutboundPriorWindows_`), plus `coverageStart` and
`through`. The rate is answered ÷ (answered + missed while free), the Direct
Calls report's rule; busy rings are shown, not rated. A prior is kept only
when its window starts on or after capture. Metered as `overviewDirect`, no
sheet fallback, `companyOverview:v32`. It is ADMIN-ONLY, with no
release switch -- unlike the Direct Calls report, released 2026-12-14 (#98): `personalizeOverview_` strips `dept.direct`,
`directCoverageStart`, `directThrough` and `directPriorWindows` for every
non-admin, whatever `OUTBOUND_VETTING_GATE_` says. Exception days (#81) are not
applied, matching the outbound line and the Direct Calls report. Pinned in
`overview-direct.test.js`.

**Batch F adds prior-period chips to both.** The Overview's grouped read gains
`pp_<period>` / `pc_<period>` FILTER columns for each card period's INV-28
prior window (`ovOutboundPriorWindows_` -> the shared `computePriorWindow_`),
widening the read's lower bound to the earliest prior start -- still ONE
statement, still metered `overviewOutbound`. Each period's `prior` is null
when its window starts before `coverageStart` (comparing against an
uncaptured period would read as pure growth); `outboundPriorWindows` carries
the windows for the hover text and is stripped with the line (companyOverview:v32).
My Department needs no server change: it calls `getDeptOutboundSummary` a
second time for the summary's own `meta.priorFrom/priorTo`.

**Outbound report (`OutboundReport.gs`) --
"did we call back the ones who abandoned?" + per-agent outbound activity.**
Since G3 (owner 2026-10-08) it has no modal: `getOutboundReport` feeds the My
Department Callbacks section (under the outbound table since UX-1) and the Overview's Callbacks by department,
the per-agent half rides `getDeptOutboundSummary`, and the legacy route
`#/report/outbound` lands on the Callbacks fold. RELEASED to managers for
their own department(s) 2026-12-02 (`OUTBOUND_VETTING_GATE_` false, Operator
State #63; refused while paused, #99); `callbackByDept` stays admin-only. Two CONTRACT rules, both test-enforced
(`tests/unit/outbound-report.test.js`): (1) the raw abandon count is exactly
the Inbound report's Abandoned population for the same scope --
it reuses `inboundDeptPredicate_` + `inboundWindowClause_` + the
is_internal exclusion verbatim (`outboundAbandonWhere_`), so the two
reports can never disagree on what an abandon is. In a DEPARTMENT view that
count is `callback.abandonedTotal`; in the COMPANY view `abandonedTotal`
leaves out the CBX-1 excluded departments' callers, and the whole population
is `callback.abandonedTotalAll` (GCA-1). Exception days (#81) are left out of
both (EXC-2, EXC-3), so `runOutboundVettingCheck` compares each side exactly as
its report serves it (SIG-3); (2) agents attribute by
ROSTER dept (exact INV-04 match via `buildDeptsByAgent_`), NEVER the raw
CDR org label in `outbound_calls.department` -- the SQL never reads that
column. **Since CE-1 (owner 2026-10-09) the callback figures count contact
EPISODES** -- docs/next-steps.md "Callback episodes + direct lines" has the
rulings and the live measurements behind them. The population is the
QUEUE-REACHED trackable abandons: anonymous callers cannot be called back,
and a phone-menu hang-up or a hang-up on a person's line reached no queue, so
no team owns it -- both are counted (`phoneMenuAbandons` /
`directLineAbandons`, company view) and never enter a rate. One episode is one
caller trying to reach one TEAM (the dept whose OWN queue list holds the entry
queue, `obCallbackDeptMap_().ownersOf`); later attempts join it while it is
open and within `OUTBOUND_CALLBACK_WINDOW_DAYS` (=3) of the previous one. It
closes on an own-team dial (a dialer on the roster of the team's FAMILY -- the
team, its one-level parent and children) or an answered inbound call from the
caller on a family queue ("got through"); another team's dial does NOT close
it. Outcomes, in precedence: `own` > `gotThrough` > `other` > `pending`
(INCLUSIVE of the last attempt + 3, PCR-3 -- judged against the LOADED calls,
`min(cbThrough, yesterday)`, never the clock alone: an ingest that lags holds
an episode open for the days not loaded, disclosed as `callback.dataThrough` /
`dataLagging`, B1/PC-2) > `none`,
partitioning `episodes`; every rate divides by `episodes`. **The window has
EDGES and the rules run across them (B1/PC-1):** attempts from `from - 3` are
swept so an in-window retry of an episode opened before the window JOINS it
(and is not counted), and attempts up to 3 days past `to` join but never open
a COUNTED episode (with none to join they open a hidden one that only consumes
its own team's dial, F30) -- so one-day views add up to the week, outcomes
included. Every fetcher reads through ONE span
helper (`obEpReadSpan_`); the trailing read is one window deep, a documented
bound. A dial that closes
its own team's episode is CONSUMED and never counts as "another team" for the
caller's other open episodes. Delay runs from the FIRST attempt. **ONE pure
engine** (`obCallbackEpisodes_`) serves both sources: the Neon path fetches
EVENT rows (`obCallbackEventsSql_` -- every abandon counted, the trackable
queue attempts, the dials to those callers through `to + 3`, their answered
queue calls), callers keyed by a per-request integer `dense_rank` so no hash
leaves the database, and the sheet fallback builds the same rows from the two
export tabs. Pinned by `outbound-episodes.test.js`. **A DEPARTMENT view reads
its callers' attempts on EVERY queue (NUM-3)**: the dept predicate is a `mine`
column, not a WHERE -- counts and caller keys are the dept's own, the engine
sees the other teams' episodes (so their own dials are consumed there, exactly
as in the company view), and `obEpMineOnly_` keeps the dept's episodes
afterwards. Narrowing the read instead makes a dept's figures disagree with
its row in Callbacks by department (`manager-numbers.test.js`).
**Callbacks by department is an admin surface, stripped SERVER-side (GCA-5)**:
the company payload is one shared cache entry and an all-departments manager
reaches the company view once the gate is released, so `getOutboundReport`
nulls `callbackByDept` on serve for everyone but an admin
(`obStripForViewer_`, fresh or cached) -- the client hiding it is not the gate.
**The three outbound keys are anchored on the latest DQE date but read the
per-call tables (GCA-2)**: a payload computed before the day's capture landed
(its own through-date is before the anchor) is cached for
`DEGRADED_CACHE_TTL_SECONDS` (10 min), not 6 h (`obCacheTtlFor_`).
**A parent dept's inbound/outbound/missed scope rolls in its one-level
children's raw inbound aliases AND final-dept labels** (PCR-1/PCR-2,
`inboundQueuesForDept_` / `inboundDeptFinalLabels_`, the same
`{includeChildren:false}` opt-out as `queuesForDept_`). **"Connected" = the far end ANSWERED -- a person, a voicemail
greeting or a phone menu, which the CDR reports identically** (a labelled
listening audit, 2026-09-23, found no stored field that separates them). Owner
ruling: the word stays "Connected" but is DEFINED on every surface through one
client constant, `OB_CONNECTED_DEF_` (glossary tooltips, the Caller Lookup /
agent-day chips, the call-path head); the callback tile is "Callbacks
connected", disclosed as an UPPER BOUND on callers reached; and the audit's
figures never appear in reporting. Pinned in `outbound-report.test.js`. **Company view is the FLAT table by
owner ruling (Option C, 2026-08-20)**: crossover agents have multiple
roster homes, so per-dept cards would double-count or misattribute --
don't "upgrade" without a new ruling. **A PARENT dept's view covers its
sub-queues (PC-12, owner ruling 2026-10-02):** the agent table holds the
parent's AND its one-level sub-queues' rosters (`outboundScopeDepts_` -- the
same child map the callback denominator rolls in, so table and denominator
cannot disagree), each row tagged `scopeDept` (the parent wins for an agent on
both rosters, so nobody is counted twice) and rendered GROUPED per dept with a
subtotal heading; a single-dept view is unchanged. **The per-dept CALLBACK table (CB-1,
2026-09-28, rebuilt on episodes by CE-1) does not contradict that ruling**: its
row axis is the ABANDON's entry queue through its OWNER dept(s) (one queue,
one or more depts -- never an agent's homes); a parent's row holds its
sub-queues' episodes; the agent only decides the episode's outcome. Company
view only (`callbackByDept`, null on a dept view; `obEpByDept_`), so a
double-mapped queue is in both rows and each dept gets a real median;
unmapped queues get their own row and are LEFT OUT of the headline
(`total.mappedOwnPct` -- no team can own a callback on a queue mapped to
none); the TOTAL counts each episode once (never the rows' sum). A same-second
dial tie is broken by `call_id` on both paths. The five-outcome partition is
pinned on every row and the total (`outbound-callback-dept.test.js`); S48 is
the walk. **Since G2 (2026-10-08) its
home is the Overview** (an admin-only, lazy section; the modal's copy went with
the modal in G3) -- see docs/client-ui-conventions.md. **The two drill lists (CE-2, 2026-10-09)** run the SAME event fetch + engine
as the tiles, then ONE detail query for exactly the inbound calls they show
(incl. `dial_in_number`, our line, labelled from `DIAL_IN_LABELS`); no hash,
number or caller key reaches the client. `getOutboundUncalled` = the episodes
ending `none` / `pending`, GROUPED by episode (newest first, whole episodes up
to a 200-attempt cap): status (still inside the window with N days left |
missed) and two LATE tags read `OUTBOUND_LATE_HORIZON_DAYS` (=14) past the
deadline (`obEpLateTags_`: "called back late, day N, own / another team",
"got through later") -- tags only, the engine's window expiry keeps those
events from ever deciding an outcome. `getOutboundCalledBack` = the episodes
a dial decided (`own` / `other`): the dialer and their roster team, the delay
from the first attempt, connected or not, and the deciding dial's call id
(`ep.dial`) for a "↳ callback path" into the OUTBOUND call
(`data-journey-kind="outbound"` on the shared `.pid-journey` chip). A manager's
drill of that dial is entitled by a THIRD server-re-derived arm
(`outboundJourneyCallbackEntitled_`, B1/PC-3): the dial went to a caller who
abandoned one of the manager's dept queues within the callback window before
it -- before it to the second, not just on or before its date (F32). It applies only once `OUTBOUND_VETTING_GATE_` is released, and it is
Neon-only (the list itself is), so the sheet fallback keeps refusing. Rows show
the call id + copy for admins (`parentIdBadge`: managers get the path chip
alone, the owner-round-4 rule) -- the phone provider's portal shows the
number the dashboard never stores. **Direct lines (CE-3, 2026-10-09)** -- the question this report was built
for -- are a SEPARATE, lazy, separately cached endpoint
(`getOutboundDirectCallbacks`, `outboundDirect:v6`: dept + window + freshness
tag + roster hash) so the Callbacks figures never pay for it. Population:
external calls whose first leg rang a PERSON (no entry queue, `first_agent`
set) and that nobody answered, `missed` (rang out / that person's voicemail --
indistinguishable in the CDR) or `abandoned`; ALL hours, split by the FIRST
attempt into work hours and after hours (outside 06:30-15:00 PST, weekends,
company holidays -- `obDirectIsAfterHours_`). The team is the line owner's
roster home(s) (`obDirectHomesOf_`), plus the ONE shared mailbox
(`OB_DIRECT_SHARED_LINES_`: `Sales Voicemails` -> Sales, owner 2026-10-09; a
constant, flagged as voicemail by name); a dept view narrows to its line
owners IN SQL (`obDirectScopeNames_`). The SAME episode engine: attempt rows
carry their team + owner, an answered call to a family person's line (or a
family queue) is "got through", and own-team callbacks split into "by the
person whose line was tried" and "by their team". `getOutboundDirectRepeats`
is the repeat-unreturned-callers list (owner ruling: 2+ unanswered attempts
in the window, no callback): first / last attempt, the lines tried, the team,
voicemail, CE-2's late tags, every attempt's detail. **By department and
line owner (DL-R1, owner 2026-10-28):** the payload's `byDept` groups the
episodes by team and, inside each, by the line the caller tried FIRST
(`obDirectEpOwner_`), on the same five-outcome base as the bars (an owner on
two rosters is under both, so rows do not sum to the total; no roster team ->
the "No roster team" row); `getOutboundDirectRepeats({owner, minAttempts:1})`
lists that person's unreturned callers (exact owner match, any attempt count).
After hours, the callback median is ALSO given from the next work-window open
(`after.medianFromOpenSec`, `obNextWorkOpenOrd_`: weekends + company holidays
skipped), since from the call it measured the night. **Misdials (FO-1, owner
2026-10-09):** a call whose ring to the line owner lasted under
`OUTBOUND_BRIEF_RING_SEC_` (8 s, strict -- the outbound brief-ring line) is
COUNTED (`counts.misdials`) and kept OUT of the episodes and every rate. The
ring is `inbound_calls.first_ring_seconds`, captured by cdr-import
(`icFirstRingSec_`: start -> connect when the leg was answered, start -> stop
otherwise -- the outbound `ring_seconds` rule); rows captured before it read
NULL = unknown and stay in, until the one-off `backfillFirstRingFromJourney()`
(BF-1, cdr-import, preview first) derives them from the stored journey: the
`secs` of the first non-queue journey leg naming the line owner (verbatim or
through the capture's canonicalizer), which on an unanswered leg equals the
capture's start -> stop. It writes NULL rows only, leaves an answered or
length-less leg unknown, and reads just the events' name / kind / secs out of
Neon (`first-ring-backfill.test.js`). Only APPLY adds the column: the preview
runs no `ALTER TABLE` (an ACCESS EXCLUSIVE lock on `inbound_calls`), asking
`information_schema` instead and counting every row NULL when it is missing
(PIPE-14). Every reader takes the column through
`to_jsonb(c) ->> 'first_ring_seconds'`, so a dashboard or export deployed
before cdr-import has added it reads NULL instead of failing (pinned).
**Sheet fallback (FO-2):** the Inbound Calls export carries First Agent / First
Ring Sec at cols 23-24, and when Neon is unreachable both endpoints read the
two export tabs through `obDirectEventsFromGrids_`, the clause-by-clause twin
of the SQL (parity-pinned in `outbound-fallback.test.js`) -- never cached,
disclosed with `fallbackThrough` and `fallbackCoverageStart` (the first date
whose rows name the line rung: rows exported before FO-2 are blank there and
would read as "no direct calls"). Cached
`outboundReport:v12` + the freshness tag + the roster hash (B1/DATA-3); unavailable payloads uncached.
**The owner's six-point round (2026-09-15) added four data cuts and an
email, all of them landing in the SQL AND the sheet fallback because the two
feed one shaper:** (2) the CONNECTED callback rate (`ownConnectedPct` since
CE-1) promoted beside the raw one over the SAME denominator -- a callback
that rang out is not a save, and burying that in a caption made the softer
number the headline; (3) `delayBuckets`, the time-to-callback DISTRIBUTION
over the shared `OUTBOUND_CALLBACK_BUCKETS_` ladder, because a median hid the
tail and a next-day callback is a courtesy call rather than a recovery --
since CE-1 there is ONE bucketer (`outboundBucketDelays_`), reached through
the episode engine by both sources; (4) the unconnected ring split on
`OUTBOUND_BRIEF_RING_SEC_` (=8) via `outboundClassifyRing_`, a LABELLED
heuristic separating misdials from real attempts -- **the boundary is strict
(`< N` is brief, `= N` is real) and a NULL ring stays UNKNOWN**, surfaced as
the remainder rather than filed into either bucket, so an export column that
stops being written reads as unknowns and not as a pile of misdials; and (6)
`callbackByHour`, the episodes / own-team pair cut by the FIRST attempt's hour --
`daily` answers "are we keeping up", this answers "WHICH abandons fall
through the cracks". The hour strip is deliberately **NOT** the shared
weekday x hour heatmap: `renderAbandonHeatmap_` is hard-wired to abandon rate
with HIGH = bad, and callback rate inverts that polarity, so reusing it would
tint a great hour red. (5) `sendOutboundReportEmail` closes the gap where
Inbound / Individual / Insights all had one -- same resolver (so the vetting
gate and per-dept pinning apply), recomputed server-side so it cannot drift
from the screen, `sendAppEmail_` + a banded `ekShellHtml_` per R28/R30.
**Neon-down degrades to the SHEET FALLBACK** (`outboundSheetFallback_`):
the `Outbound Calls` export tab (Op State #50) + the `Inbound Calls` tab
for the abandons and answered calls, built into the SAME event rows and fed
through the SAME pure `outboundShapeReport_` + episode engine the Neon path
uses -- so source parity is by CONSTRUCTION (outbound-fallback.test.js pins
it over one fixture).
Disclosed via `meta.fallbackSource`/`fallbackThrough`, NEVER cached.
**Vetting tool: `runOutboundVettingCheck`** (editor-run, admin-gated,
read-only; `OUTBOUND_VETTING_FROM/_TO/_DEPT/_SAMPLE` props) -- LIVE
two-code-path parity (rule 1 above, vs `computeInboundReport_`'s own
`kpis.abandoned`) + per-sample verdict re-verification with the call ids
logged for Caller Lookup eyeballing. Its sample leg re-verifies the MATCHING
primitive (does a qualifying dial exist for one abandon), not the CE-1
episode outcome. OPS-8 verdict prefixes; a
zero-abandon window reports INCONCLUSIVE (the Batch-6 gate contract) --
**never un-gate on an INCONCLUSIVE / FAILED / MISMATCH run.**

### Temporal abandon heatmap

**Temporal abandon heatmap (weekday × hour), sourced from
`inbound_calls`.** **NOT work-window-scoped, deliberately** -- it is already
bounded by its own `INBOUND_HEATMAP_WINDOW_START_HOUR`/`_END_HOUR` band
(8 AM-5 PM CST, the INV-18 convention, 30 min WIDER at the start than the
6:30 AM-3:00 PM PST work window on purpose), so nothing out-of-hours reaches
it. Do NOT add `inboundWindowClause_` here the way the report's dept slices
carry it -- that would silently narrow the grid's first column;
`tests/unit/inbound-window-scope.test.js` pins the exemption. `InboundReport.gs::getInboundHeatmap({department,
from, to})` aggregates abandon rate by `ISODOW × hour-slot` in ONE
json_agg round-trip, reusing `inboundResolveRequest_` (so it inherits
the inbound report's **admin-only vetting gate** + per-dept scoping) and
`inboundDeptPredicate_`. Cached `inboundHeatmap:v5`. Rendered by the
SHARED client `renderAbandonHeatmap_` / `loadAbandonHeatmap_` as a
CSS-grid heatmap (no Chart.js dep) in the **Inbound report**
(`#inbound-heatmap`, always, since that report is admin-only), AND the **Insights report**
(`#ins-heatmap`, a Queue-health companion gated by the SAME
`USER.role==='admin'` check in `insRenderReport_` -- part of the
QCD->Insights consolidation parity; managers get the else-branch hide).
Cell color pivots on the 4%
company standard (C2, ABANDON_STANDARD_): ≤4% sage, >4% ramps warm; cells under
`HEAT_MIN_VOLUME_`=3 calls render muted ("low signal"), colors resolve
through `colorToCanvasRgb_` so they're OKLCH/theme-safe (INV-42).
**TZ (the one thing to verify live):** `inbound_calls.call_start` is
stored as raw **PST** 'HH:MM:SS' (the inbound capture does NOT apply the
+2h PST→CST shift the DQE slot pipeline does -- `icIsoTime_` in
cdr-import preserves the raw wall-clock), so the heatmap SQL shifts
`+INBOUND_HEATMAP_CST_SHIFT_HOURS`=2 to align the slot axis with the
dashboard's 8 AM-5 PM CST work-window convention (INV-18). If a
spot-check shows the columns are off, that single constant is the knob.
Pre-extension rows (null `call_start`) carry no time-of-day and are
excluded; the panel hides itself silently on unavailable/unmapped/empty.
**Neon-down degrades to a SHEET FALLBACK, not a blank panel:** the
`Inbound Calls` tab (cols 16-17, Op State #49) is rebucketed with mirrored
SQL semantics incl. the two-arm dept attribution
(`inboundHeatmapSheetFallback_`; pinned by heatmap-fallback.test.js), NEVER
cached, disclosed via `meta.fallbackSource`/`fallbackThrough` + a panel
caption; the cell drill stays Neon-only (fallback cells non-drillable).
**Cell drill:** any cell with at least one abandon is click-to-drill --
`getInboundHeatmapCell({department, from, to, dow, slot})` (InboundReport.gs)
lists that cell's individual abandoned calls (date, CST time, entry->final
queue, stage, wait/hold) into a panel below the legend, each row carrying
the existing "↳ path" journey drill (`.pid-journey` -> `getCallJourney`).
**`dow`+`slot` are OPTIONAL and must be passed TOGETHER (R16h):** omit both
and it answers for the WHOLE `from..to` range instead of one bucket -- how
the Insights Daily-breakdown day drill asks for a single date's abandons
(`from = to = date`). Half a pair THROWS rather than silently widening to
the day (a cell click would over-report ~9x). Everything else is shared
verbatim between the two scopes, so they can never disagree on what an
abandon is; `meta.scope` says which one answered.
Same auth (the admin-only vetting gate via `inboundResolveRequest_`) +
dept predicate + TZ-shift/window/slot math as the heatmap SQL, so the list
always reconciles with the cell's count; `disposition='abandoned'` only;
capped at `INBOUND_HEATMAP_CELL_MAX`=200 newest (meta.truncated);
intentionally UNCACHED (per-cell, cheap; unavailable payloads must not
pin). Pinned by tests/unit/heatmap-cell-drill.test.js. No caller identity
in the response.

### Direct-extension call metrics

> **Own number or main line? (DID-0..3, Operator State #91 / #92.)**
> `diagnoseDirectDialIn` (read-only) measured it: about half the outside calls
> credited to a person dialed their own number, the rest came through a main
> line's menu (the caller typed the extension). Since DID-1 the capture stores
> each outside inbound direct call's `via` (straight / menu / colleague) and
> `dial_in` (the company number) on `direct_calls` -- one shared rule,
> `dcDialInAnnotate_`, for the build and the diagnostic. The Direct Calls
> report (DID-2), the Team Direct Calls card and the agent panel's Direct tab
> (DID-3) call a call "their direct line" only when it arrived straight on a
> number that is not a main line (`DIAL_IN_LABELS` + every number seen with a
> menu step in 120 days). The sheet fallback has no per-call rows, so the
> split is absent there; dates before DID-1 read as "before the split".
>
> **A hand-over's col Q is the outside party's number (DID-5, Operator State
> #104).** On a call an employee placed and handed to a colleague, 8x8 writes
> the hand-over leg with the outside party as caller and their own number in
> col Q. Both captures skip a col Q equal to any leg's caller, or under 10
> digits, so it never becomes `dial_in` / `dial_in_number` (INV-62), and
> `dcDialInAnnotate_` reads the call as via=`colleague`.
>
> **Who a busy miss was with (ADT-2, Operator State #90).** Each occupied
> interval the busy test reads carries a `dcBusyWithLabel_` label from the
> agent's side of that call -- a colleague's roster name, "a queue call", "an
> outside number" / "an outside caller", or "another call" -- so a
> `missed_busy` row stores `busy_with` on `direct_calls`. Never a number. The
> agent panel's Direct tab names it and summarizes the day
> (`agentDayDirectSummary_`, AgentDay.gs).
>
> **The report's OUTBOUND is calls to COLLEAGUES (DO-1, owner 2026-11-05).**
> `getDirectCallReport`'s `obTotal` / `obConnected` / `obTalkSec` / `obAttSec`
> (kpis, prior, per agent, per dept) sum the `ob_int_*` columns only; calls to
> outside numbers ride alongside as `obExt` `{total, connected, talkSec,
> attSec}` (`directCallObExt_`) and render as a small "+N to outside numbers"
> line -- the Outbound view owns them. Storage is unchanged (both halves are
> still captured), the missed-while-busy rule still counts every call, and the
> direct-LINE figures (Overview, Insights) are inbound-only. `directCall:v10`.

> **An extension AND the name on the leg (DCA-1, Operator State #83).**
> Former employees stay on `DO NOT EDIT!` with their old extension, and 8x8
> reassigns extensions, so the build no longer credits a leg by extension
> alone: `dcResolveAgent_` takes the name 8x8 put on the agent's side
> (CALLEE_NAME when the agent is called, CALLER_NAME when they call), runs it
> through the DQE canonicalizer (`dcRosterCanonicalizer_` ->
> `canonicalizeAgentNameWith_`, INV-24) and credits the roster cell on that
> extension with that name -- `dcBuildExtMaps_` now lists EVERY cell per
> extension (`extCands`) -- or NO ONE when it names somebody else. A blank or
> non-person name (`dcPersonName_`: N/A, a queue, voicemail, anything with a
> digit) is credited by extension ONLY when that extension showed its roster
> person's own name on another leg the same day (DCA-2, owner 2026-11-04: a
> one-pass `ownerSeen` set, `confirmBlank`), else to no one. Busy time follows
> the same rule. **DCA-3:** a name the roster has, on an extension that
> person's cell does not list (reassigned, or listed nowhere -- extension-length
> only), is credited to THEM (`maps.nameCells`, `dcCellForName_`), and a blank
> leg on an extension that named exactly one person that day follows them;
> the per-call list names that colleague. **DCA-4:** the non-person filter's
> words match whole ("Parker" is not call park) and a roster name always
> counts as a person. **DCA-5:** a person on two rosters listed in
> `DC_DEPT_PREFER_` (Spanish -> CSR) is credited to the preferred one. Not
> retroactive (`rebuildDirectCallHeldDates`, #90, rebuilds the held dates).
>
> **The per-call list (AC-6, Operator State #90).** With `opts.events` the same
> pass emits one record per direct call per agent -- every hour, flagged
> `inWindow`, outcome answered / missed_free / missed_busy / connected /
> not_connected, the other party as a roster colleague, an unrostered
> extension's 8x8 name, or (outside) a number the writer hashes and drops.
> `buildDirectCallFromRaw_` always asks for them and `writeDirectCallRowsToNeon_`
> replaces the date in Neon `direct_calls` inside the counts' transaction, so
> the list and the day's counts share every rule above. The bulk path's
> `skipNeon` writes no list. The dashboard reads it in `agentDayFetchCapture_`
> (its own best-effort read; never the hash) and `agentDayDirect_` serves it
> as the agent panel's Direct tab (admins, and managers for their own
> department since #98), falling back -- before the
> capture's first date -- to the outside callers in `inbound_calls` (no entry
> queue, `first_agent` = the agent). **A second reader (P10):** Transfer
> retries (`trFetchDirectFor_`) reads the inbound internal rows of the people
> tried first to say whether each was free or on a call -- matched on date +
> person + time, because a journey's person-transfer event carries no call id
> (Operator State #89). A change to `call_start`'s clock, to `ring_sec`, to
> the `missed_free` / `missed_busy` rule or to `other_name` moves that match.

**Direct-extension call metrics are a separate population from the
DQE/QCD queue metrics, with a "busy" carve-out.** `cdr-import/directCallMetrics.js`
(cdr-import-only -- NOT an INV-16 byte-identical duplicated file) computes
per-agent-per-day metrics for DIRECT / individual-extension calls (inbound +
outbound to/from an employee's own extension), as a population DISTINCT from
the department call-queue calls DQE Historical Data / QCD already cover. The
defining rule: an INBOUND direct ring missed BECAUSE the agent was already on
another call (any overlapping leg + a `DIRECT_BUSY_WRAPUP_SEC`=5s tail) lands
in its own `missed_busy` bucket (S2C-5, 2026-09-28: the agent is busy on a call
from its ANSWER -- the leg's Connected time -- to its Stop, not from the
ring's start, so a second call ringing while the first was still ringing is a
real miss, not "busy"; the owner confirmed a ringing extension cannot be
forked two ways at once, and cdr-import's read-only `previewCallLegShapes`
counts any same-start forks to verify it) and is EXCLUDED from the answer rate (but
still counted + surfaced); outbound is activity-only. The pure engine
`computeDirectCallMetrics` is unit-tested (`tests/unit/direct-call-metrics.test.js`).
Persistence: the `Direct Call History` sheet (CDR Report ss, refresh-in-window
-> idempotent) + the Neon `direct_call_history` mirror (PK
`(call_date, department, agent_name)`, `ON CONFLICT DO UPDATE`), both lazily
created -- **no setup() change.** Three build paths (editor-run
`runDirectCallBuild()`; the daily `processIntegratedHistory` 6th block,
best-effort; the bulk backfill with `skipNeon`) share one core
`buildDirectCallFromRaw_(ss, rawDisp, configSheet, opts)`. Two guards on
it: **`opts.expectedDate` (P-4, the F2 class)** makes the build REFUSE
(throw into the caller's Pipeline-Health catch) when the grid's
first-row-derived date disagrees -- a stray carry-over first row would
stamp the whole day as D-1 and the delete-then-rewrite writers would wipe
D-1's correct rows (daily + bulk pass the importer's `dateObj`; the
editor-run build self-derives); **P-5:** `writeDirectCallRowsToNeon_`
runs its authoritative date-DELETE even for an EMPTY row set (matching
`dcWriteSheet_`'s unconditional clear), skipping only when there is no
date at all. The deferred bulk mirror is flushed by the bulk run's own BM-1
end-pass (`bulkNeonFinish.js`, which also rebuilds `direct_calls` from the
Call_Legs tab, FO-261-19); the repair tool is the editor-run
**`backfillDirectCallToNeon()`** (cdr-import-local; resumable via
`DIRECT_UPSERT_RESUME` -- a DATE pointer since DBR-1 -- optional
`DIRECT_UPSERT_SINCE` floor), which since DBR-1 replaces each date the same
authoritative way (DELETE + upsert, one commit per date); the shared
`dcUpsertRows_` holds the upsert SQL for both writers -- since R39 it emits
inline literals through `neonWrite.js`'s `neonInsertInline_` (same project,
so the Direct writer now DEPENDS on that helper family; suites that call it
load `neonWrite.js` too) with the original bound statement kept as
`dcBoundUpsert_`, the oversize-row fallback, and `dcWriteSheet_` deletes the
date's sheet rows as contiguous blocks rather than one `deleteRow` per row
(the R38 rules; `direct-call-backfill.test.js` pins inline == bound,
`direct-call-metrics.test.js` the block delete). Dashboard read
surface: `DirectCallReport.gs::getDirectCallReport({from,to,department?})`
(ONE json_build_object round-trip; answer rate EXCLUDES the busy
carve-out; cached `directCall:v10` (D1: coverage-aware); R11-M `kpisPrior`/`deptsPrior` feed
the client delta chips). **D1 (2026-10-21): the report covers only days that
exist** -- a coverage read first (`max(call_date)` + the dates with rows), the
window CLAMPED to the last date with data (`meta.to`, the asked end in
`meta.requestedTo`), every workday (no weekends / company holidays) with no
row for ANY dept listed (`meta.missingDates`, company-wide on purpose: one
dept with no direct calls on a day is normal), the prior comparison DROPPED
when either window has a gap (`meta.priorSuppressed`), and a clamped or
gappy payload never cached; the sheet fallback applies the same rule from its
own dates (`dcCoverage_` / `dcApplyCoverageMeta_`, shared). Every figure
carries its internal / external split (`kpis.split`, `agents[].split`):
internal = an inbound call whose CDR direction is Internal, an outbound dial
to a ROSTERED extension; external = everything else, including (for now) a
dial to an unrostered extension. **D2 (2026-10-21) changed what the build
counts** -- every roster extension (first beats later), one event per ROOT
call (talk added per leg), Internal coworker dials credited to the caller as
internal outbound (only a dial to an EXTENSION -- never the Call Recording /
Voicemail / CallForking legs the CDR also logs Internal, DC-D2b,
`dcIsInternalDial_`), anonymous inbound rings kept, extension-length callees
internal (`dcOutboundSide_`); an outside call keeps its first leg's side.
**CAP-4 (2026-11-09): a missed event is judged ring by ring.** One event can
hold several rings of the same root call; it is `missed_busy` only when EVERY
ring found the agent on another call (free at any ring and unanswered is a
miss), and `busy_with` names the first ring's call. The old test used one span
from the first ring to the last, so a call taken in the gap between two rings
excused the miss.
NOT retroactive: a date built before the deploy keeps the old counts until it
is re-imported (Operator State #56), so a window spanning the deploy mixes the
two -- which is what **D0** (`diagnoseDirectCallCounting`, Operator State #80)
sizes: an opt-in diagnose pass inside `computeDirectCallMetrics` (never a
copied rule set) counting, per day, what D2 counts differently. **D3:** the same endpoint feeds My Department's Team Direct
Calls card (client-ui-conventions). **RELEASED to managers for
their own department 2026-12-14** by `DIRECT_VETTING_GATE_` (DRL-1): the
report's resolver and the agent panel's per-call list both read it, and it
moves in ONE commit with the My Department surfaces -- the runbook and
the release scope (the Overview tile row is not in it) are Operator State #98. **Neon-down degrades to the SHEET
(DC-1)** -- `Direct Call History` is the PRIMARY (Neon is the mirror), so
`directCallSheetFallback_` re-derives the SAME payload from it via the
shared `directCallShapePayload_` shaper (source parity pinned by
direct-fallback.test.js), uncached, disclosed via `meta.fallbackSource` +
a complete-figures note. Route `#/report/direct`. Company
view renders per-DEPT `<details>` cards (R11-C5; card order = the
R11-B11 impact score); single-dept view keeps the flat table; the CSV
stays flat with its Dept column. See
`docs/direct-extension-metrics-design.md`.


**Direction and "answered" (PC-4).** An `Outgoing` leg placed by the agent on a
call that has an `Incoming` leg is the agent's own talk on that INBOUND call,
credited to it -- never a separate outbound event; and a direct call counts as
answered only with talk > 0. Pinned by `direct-call-metrics.test.js`.

### CSR transfer detail

**CSR transfer detail reads an APPEND-ONLY, never-sorted sheet.**
`CSR Transfer Historical Data` (INV-52) is per-AGENT per-DAY with 11
per-QUEUE transfer-DESTINATION columns (H..R, labels in its own header row
-- read them, never hardcode). `computeCsrTransferRange_` surfaces the
headline tile plus `agents` / `queues` / `daily`. Three rules: (1) cdr-import
APPENDS at `getLastRow()+1` on both the daily and the BULK paths and nothing
ever sorts the sheet, so a backfill of older dates lands after newer rows --
the reader scans the DATE COLUMN then reads only the window's row SPAN at
full width; the export tabs' widening TAIL scan is WRONG here and would
silently drop backfilled rows (pinned by an out-of-order test). (2) Per-agent
rows are deliberately NOT roster-filtered -- the headline sums every row, so
filtering would break the reconciliation. (3) The 11 destination columns are
a FIXED set, so `queueSum`/`queueUnaccounted` DISCLOSE transfers going
anywhere else rather than letting the lists silently disagree with the
headline. `tests/unit/csr-transfer-detail.test.js` pins all three.
**TD-1/TD-2 (client):** every figure in the section carries a chip against
`csrTransfer.prior` (same function, same sheet, matched by exact name), and
the "other tracked queues" key opens the list of those destinations
(`dtfWireRest_`); `drive-deptoutbound.js` asserts both.


### Agent-day interaction view (6d)

**`AgentDay.gs`, route `#/report/agent-day` -- "what did agent X do on day
Y?", call by call.** The question the aggregates cannot answer: My Department
and the Individual Report both say HOW MANY, and nothing walks a manager
through the day itself. `getAgentDay({agentName, date})` returns a DQE-sourced
day header plus the per-call inbound / outbound lists this agent touched.

**THE HORIZON IS THREE TIERS, and the boundary is disclosed, not hidden.** The
14-day `Call_Legs_*` prune is the REBUILD horizon (Operator State #43), NOT the
read horizon -- the assumption that nearly shaped this surface wrongly. Per-call
rows live ~400 days and journeys ~90 (`NEON_RETENTION_DEFAULTS_`), so:
`full` (journeys intact -> every agent who touched a call) ·
`degraded` (journey pruned -> only calls this agent RANG FIRST, via
`first_agent`; outbound stays exact because `agent_name` is a real column) ·
`dqe-only` (no capture rows -> the DQE K-AC/AF missed-ring timestamps, and
nothing else survives). **Owner decision 2026-09-14: 90 days exact then
degrade, NO capture-column schema change** -- the pre-90-day per-leg agent set
is unrecoverable, so the page SAYS so (`meta.tier` + `meta.degradedReason`
-> `adTierNote_`) rather than quietly rendering a short list that reads as "this
agent barely worked".
**The tier is decided by WHAT CAME BACK, never by the calendar** -- the prune is
flag-gated and its horizons are property-tunable, so a calendar guess would
mislabel in both directions; the horizons ride in `meta` only so the client can
EXPLAIN a degrade it is already showing.

**Two rules a future editor will be tempted to break.** (1) The SQL pre-filter
is `journey LIKE '%name%' OR first_agent = ?` and the LIKE half is a SUPERSET
on purpose (cheap, index-free, the `ahWaitJoin_` technique) -- `agentDayKeepRow_`
+ the exact INV-04 `ev.name` match are what narrow it, and dropping either arm
breaks a different thing: without the exact check one agent's name inside
another's puts someone else's call on this page; without the `first_agent` arm
every journey-pruned day renders EMPTY instead of as a disclosed subset.
(2) The day header comes from the **DQE agent-day row via the DAL**, never from
counting the per-call list -- that is what lets the list be a subset without the
header lying, and it makes the figures the SAME ones My Department shows --
including under `QUEUE_SPLIT_SCOPE=dept`, since F29 narrows the DAL rows to the
row's dept the way `computeSummary_` does (the client sends the row's
`data-dept`; the server honours it only for one of the agent's roster homes the
viewer owns). QSV-1 closes the one case where they differed: the header is a
ONE-day read, and a day on which the department's own queue was silent used
to fall open to the agent's all-queue figures there while the longer My
Department window narrowed it to zero (the quiet-window rule lives in
`applyQueueSplitToRows_`). QSV-4: that same department -- `agentDayViewDept_`,
decided once -- is also the one the exception-day mark, the "their own queue"
cue, the usage row and `meta.department` use; before, those kept the agent's
first roster home, so a crossover agent opened from their second department
was narrowed to one and labelled as the other. F33: the DQE read asks for that one agent (and the strip skips
missed detail), except while narrowing is on, which needs the roster's rows.
`agentDayReconcile_` states the gap rather than reconciling it away, and never
claims `exact` on a degraded day even when the numbers coincide.

**Two tile rows (owner 2026-10, Batch A).** INBOUND = the four DQE daily totals
plus Transferred (answered calls with a later leg -- more than a second after
the agent's answer -- that is someone else's, `agentDayTransferredOn_`) and
Hold (the agent's OWN leg hold). Both are journey-derived, so they show only on
a `full` day and read "–" otherwise. OUTBOUND = Placed / Connected ("talk > 0")
/ Talk / Unconnected (the Outbound report's 8 s brief-vs-rang-out split,
`outboundClassifyRing_`) / Attempts, from the outbound capture. It renders only
when `meta.outboundCaptured` -- Neon reachable, some capture rows back, and the
date on or after `AGENT_DAY_OUTBOUND_CAPTURE_START_` (2026-07-10, later than the
inbound capture, so a full inbound day can still be an uncaptured outbound one)
-- and otherwise says "Outbound not captured", never a row of zeros. `counts.talkSec`
stays the two directions' sum; `inboundTalkSec` / `outboundTalkSec` split it.

**The inline agent panel (owner 2026-10, Batch B) is this view's second
entrance.** A click / Enter / Space on a My Department agent row opens it in
the row below (`apToggleFromRow_`, script-10): a strip of the agent's days in
the LOADED window, drawn oldest first and opened on the newest (Step 1), and the selected day's view underneath,
rendered by the SAME helpers as the modal (`adTierNote_` / `adKpiRowsHtml_` /
`adRoleChip_` / `adOutboundOutcomeChip_`). The strip is
`getAgentDayStrip({ agentName, from, to })` -- per-day rung / answered / missed
from the DQE DAL plus ONE grouped `outbound_calls` count query (labelled
`agentDay`; skipped entirely for a window before the outbound capture start),
the same entitlement (`agentDayAuthorize_`, split out of `agentDayResolve_`)
and the SEC-1 window cap. Three rules: (1) a strip day is ACTIVE on a ring or
an outbound call -- a zero-ring DQE row is not a day; (2) at most the 31 MOST
RECENT active days ship, with `totalActiveDays` beside them so the client says
"31 most recent of N" whenever it cut days off; (3) outbound on an uncaptured
day (before 2026-07-10, or Neon down) is NULL, never 0. Not cached and not
usage-logged -- the panel opens on its newest day, and that `getAgentDay` call
logs the `agentDay` row. A one-day window skips the strip. **DDS-2 (owner
2026-12-29):** each day also carries the calls that rang the agent's own line
(answered / missed while free / missed while busy, the first two split by
colleague), from `direct_call_history` for the row's department or its sheet
copy, on the outbound read's connection and behind the Direct release switch
and pause (`agentDayDirectAccess_`, #98 / #99). Such a call makes the day
active; a day that store holds for nobody is NULL. The Individual
Report the row used to open directly is the panel's first button.

**Who called -- own department vs others (DWC-1, owner 2026-12-29, ADMIN
ONLY).** `DirectCallReport.gs::getDirectCallerDepts({ from, to, department })`
splits each agent's incoming work-window direct calls by the caller's ROSTER
department: `own` (shares any roster department with the agent), `other`
(rostered, shares none), `unlisted` (a colleague on no roster column --
counted and shown, never guessed into a side) and `outside`. The rate is the
report's (answered / answered + missed while free; busy beside it). It reads
`direct_calls`, the only store that names the caller, so it starts later than
the daily history, has no sheet copy (an outage reads "unavailable") and says
how many of the window's days it covers. Departments and counts only: no
caller's name, number or hash is returned. A parent and its sub-queue are
DIFFERENT departments here; the cell's hover text lists each one.

**The long view of ONE person -- the Individual Report's Direct calls section
(IRD-1, owner 2026-12-29).** `IndividualDirect.gs::getIndividualDirect({
department, from, to, agents })`, its own request and never cached, so the
release switch and the pause (#98 / #99) are checked each time. Rules:
(1) TWO stores with two start dates. Totals (colleagues / outside, answered /
missed / busy) and the monthly trend come from `direct_call_history`, or its
sheet copy through the same fold (`irDirectFold_`, disclosed). Time of day,
colleagues and the call list come from `direct_calls`, for ONE agent only; it
starts later, is pruned at `callDays` (#57) and has no sheet copy, so an
unreadable list says so and the totals stand. (2) A month no one has rows for
is null, never zero. (3) Only names on the requested roster are read; others
come back in `meta.offRoster` with no figures. A listed person's rows are NOT
narrowed by the row's own department: the report is about the person, so
someone who changed team keeps their history. (4) A call placed to an OUTSIDE
number is an outbound call (P2) and is left out. (5) No number, dial-in, hash or
call id is returned; an outside caller is only how they arrived, worded by the
agent panel's own `agentDayDirect_`. Pinned by `individual-direct.test.js`.

**Who was on the other end -- LABELS only (Step 2 1b, owner 2026-10-16).**
Inbound rows carry `from`, outbound rows `to` and `callback`. No number or
outside name exists in the capture, so a label is: a STAFF member (an internal
call's `origin_agent`, or the colleague an internal dial's journey reached --
named ONLY when the name is exactly a roster name, INV-04, so a masked outside
leg like `A.P.` can never print); the INSURER the number belongs to (a join to
`insurance_numbers`, run for managers and admins -- RC-7, owner ruling
2026-11-25: the Missed section already showed the label to every manager of the
dept, so the day view no longer keeps a stricter gate; the Inbound report keeps
its own vetting gate. The day view's direct-call list follows the Direct Calls
release: managers get it since 2026-12-14, #98); or
"outside" plus the company line it came in on (`DIAL_IN_LABELS`). An outbound
row with no outside number and no colleague is `unknown`, never "internal" (a
row whose number failed to hash looks the same). The CALLBACK cue is the
latest same-day inbound call from the number dialled that came BEFORE the dial,
among those the viewer may see: on the agent's own list, in the agent's dept
queues (`inboundQueuesForDept_`), or any for an admin. Every hash is compared
IN SQL and never selected; each extra read is its own best-effort query, so a
missing table costs the label, never the day. Pinned by
`agent-day-labels.test.js` and drive-agentpanel.

**Auth is server-derived from the ROSTER** (`buildDeptsByAgent_` -> the shared
`assertDeptAccess_`), so it inherits the R-3 allDepts and Tier C multi-dept
fixes. A CROSSOVER agent has several homes and ANY of them entitles (the homes
are tried in turn); an UNROSTERED name has none and is ADMIN-ONLY, because "no
home -> allow" would make the gate bypassable by misspelling an agent. Never
`outbound_calls.department` (the raw CDR org label). This surface exposes
ANSWERED calls, which `callIdInDeptMissedReport_` does not cover -- hence its
own gate. **PHI:** no hash and no number is read, returned or logged; responses
are NOT cached (the Caller Lookup model) and the Neon read is labelled
`agentDay` for the egress ranking. Client lives beside the `cl*` card renderers
in `script-10-escalations.html` and reuses them. Pinned by
`tests/unit/agent-day.test.js`; the modal is opened and driven by
`drive-admin.js` on every `npm run ci:ui`.

A transfer leg in the inbound role is NOT counted again (PC-3): the transferred
call is cross-referenced from its own record, so counting the leg too showed
the call twice. Pinned by `agent-day.test.js`.

### Transfer filter

**In progress -- Phase 0 (the probe) shipped and deployed 2026-10-05.** **A CDR Tools filter that narrows the active `Call_Legs_*` tab to calls
TRANSFERRED to a chosen department** (owner request + rulings, 2026-10-05).
Phase 0 is the read-only probe: CDR Tools -> Diagnostics -> "Transfer shapes
for a dept…" opens ONE dialog (`TransferShapesDialog.html`: a From/To range of
tabs, department and a queue checklist with the Dept Config queues pre-ticked;
a range runs ONE server call per tab, oldest first, and the page combines them
-- the combining block is run by the suite -- so no call reads more than one
~15k-row tab and none nears the execution ceiling (#70); a failed tab is named
and the rest still count, Stop keeps the finished tabs, and a range adds a
per-day table and a Date column; the result renders as
tiles, a link breakdown and a table of EVERY matching call, filterable by link
type -- the plain-text summary to copy is the only part that samples),
and `previewTransferShapes(date, dept, queues?)` is the editor twin
(`cdr-import/transferFilter.js`, both through `tfRunProbe_`), which reports how the rule below classifies a real day with sample call
ids for the owner to check BEFORE any filter is built on it. **The CDR has no
transfer field**, so the rule reads leg shapes: a QUEUE transfer is an internal
party's leg whose callee name is one of the dept's queues (the CSR Transfer
report's caller -> queue rule, one per root); a DIRECT transfer is an internal
party's leg ringing a rostered dept employee. A queue DELIVERING a call (its ext
or `CallQueue (n)` as CALLER) is never an employee -- its CALLER NAME can be the
customer's caller ID. The customer LINK reuses the capture's own concurrency
index (`icBusyIndexes_` / `icConcurrentMatches_`, extracted from
`buildInboundCallRecords_` for exactly this), unique match only; a transfer
under the customer call's own root links as "tree". Rulings the later phases
implement: queue transfers count linked or not (with a linked-only option);
direct transfers default to linked-only (an unlinked one is indistinguishable
from a colleague call), with an allow-unlinked option; whole call shown by
default; no sub-queue folding; whole day by default with a work-window option.
The probe also lists POSSIBLE BLIND transfers (the customer's own legs
re-entering a dept queue, or ringing a dept employee, after someone else
answered) -- whether those belong in the filter is the question Phase 0 asks.
The report prints employees and call ids, never a customer number or caller-ID
name. Pinned by `transfer-filter.test.js`. **Both CDR Tools dialogs**
(`TransferShapesDialog.html`, `AbandonedFilterDialog.html`) **copy the
dashboard's light-palette tokens inline**: cdr-import cannot include
`styles.html`, so a token change there does not reach them. Prose only;
nothing enforces it.

### Partial-day suggestions (P9)

`PartialDays.gs::pdFetchAgentDaySpans_` (Operator State #94) is a READER of all
three per-call tables, outside this subsystem's own files: it takes each roster
agent's first and last call time per day from the `inbound_calls` journey legs
(expanded in SQL with the same `LIKE '[%'` guard as `inboundJourneyEndSql_`,
`transfer:true` events left out), from `outbound_calls.call_start` and from
`direct_calls.call_start`. So three things it depends on: the journey event
fields `name` / `t` / `secs` / `talk`; `call_start` staying an `HH:MM:SS`
Pacific string in all three tables; and the journeys' ~90-day retention, which
is its look-back (`PARTIAL_SUGGEST_DAYS_`). It is aggregated in the database
and returns one row per agent-day. A missing `direct_calls` table is
tolerated; an unreachable database is reported, never guessed around. Pinned
by `partial-day-suggestions.test.js`.

