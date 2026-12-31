# Cutover plan: G1, ST4, ST1, G5, ST5 (planned 2026-12-28)

Owner, 2026-12-28: the RingCentral cutover should happen this week. This block
replaces the "Not batched: G1, ST4" and E2 / E3 lines of `262-scan.md` for these
five items. E1 (ST3, ST2) is unchanged and comes after. Batch names here are
R1-R4 (RingCentral), E2a (ST1, G5) and E3a (ST5): `/broad-implement R1`.

## What the planning read found (each changes the design)

1. **Every RingCentral abandoned call id would be stored as lost.** Run against
   the real code: `classifyAbandonedCell_` and `sanitizeAbandonedCellForNeon_`
   both read the sample id `s-a7860201b44e4z1a...` as a coerced number, because
   it contains `e4`, and return "lost" / `#REBUILD`. An 8x8 id is unaffected.
2. **Converting inside `processNewImport` is not enough.** The per-call and
   Direct catch-ups, the deferred mirror, both per-call backfills, the bulk Neon
   finish, every `diagnose*` / `preview*` tool, the filters, and the dashboard's
   Caller Lookup and Callback worklist read the `Call_Legs_<date>` tab
   themselves. So the TAB must hold converted rows: the export goes to its own
   `RC_Calls_<date>` tab, and the converter writes `Call_Legs_<date>` from it.
   No reader changes, and the untouched export stays for a re-conversion.
3. **Leg numbers carry meaning (A1 is not enough).** `calcQcdReport` counts a
   queue on leg "3", or on leg "1" when the call is internal, and an agent pickup
   on leg "4" or "5". "Hop Id + 1" gives those only by luck. The converter must
   number legs by ROLE.

From RingCentral's published SDK definitions (`@rc-ex/core` 1.8.6; field names
only, not behaviour): a Detailed Call Log leg has a time WITH its zone, an
extension number, results including `Abandoned` and `Answered Elsewhere`, a
`QueueForwarding` delegation type, and the other session's id on a warm transfer.
It has no parent id, no hold time and no separate talk time.
So the API answers several open questions the export cannot, and the converter's
middle step must not depend on which of the two feeds it.

## The API (owner has the Super Admin role since 2026-12-28)

What it is worth to this project, judged from the SDK's definitions. Whether the
live account behaves that way is what R1's `probeRingCentralApi` answers.

| | API part | Why |
|---|---|---|
| **Significant** | Company call log, Detailed view (Read Call Log) | Likely the best SOURCE for R2: extensions, zone-stamped times, `Abandoned` / `Answered Elsewhere`, warm-transfer links; and it can be pulled each night, which ends the manual export (now G1n, in R3) |
| **Significant** | Extension list (Read Accounts) | Queue names, user names and extensions checked against the roster and Dept Config BEFORE the first real day |
| **Significant** | Analytics totals (Analytics) | The independent check R4 needs, read by the dry run instead of retyped from a report |
| Nice to have | Call events (webhooks), presence | A live queue view or same-day figures; a new feature, nothing here needs it |
| Nice to have | Queue membership | Could flag roster drift; the roster sheet stays the source |
| Not needed | Recordings, SMS, any Edit permission | Out of this project's scope; do not grant them |

Source rule for R2: the API if the probe shows queue calls with their agent rings
as legs AND hang-ups before any phone rings; otherwise the export, or the export
plus the API for the part it lacks. The export stays the fallback either way, so
the cutover never waits on an app approval.

## First API report (owner's account, day 2026-12-23; read 2026-12-28)

Sign-in, call log and Analytics totals (24 queues) work. ReadAccounts is still
missing, so every extension printed as "unlisted" and the "0 queue calls" line
means nothing yet. 192 calls, 41 shapes (30 printed).
- MEASURED: start times are UTC (`Z`); `telephonySessionId` and `durationMs` on
  every call; no `transferee` / `transferTarget` that day (no transfer example).
- MEASURED: 71 of 192 are voice-log calls ending "Fax Receipt Error" (shapes #1,
  #3). They need a rule before any total is built.
- MEASURED: phone rings appear as their own `PstnToSip` legs with times and an
  outcome (No Answer 20s, Stopped 3s, Call connected). "IP Phone Offline" legs
  last 0s: a device that is not connected, so NOT a missed ring.
- MEASURED: hang-ups are kept, incl. calls with only the main leg (#10, 5s) and
  calls Missed with no phone leg (#23, #24, #28).
- LIKELY, needs the extension list: 0s Accepted legs = phone menu; back-to-back
  legs = queue to queue; the never-rung calls in the line above = queue abandons.
- MEASURED: a call from an internal extension to a full number that comes back
  in (`SipToPstnMetered` leg inside an Inbound record: #5, #8, #11, #12, #15-#20,
  #30) is one record holding both sides; it must not count twice.
- OPEN: `FindMe` legs connected to a full number (#6, #13: 9 calls). Whose number?

## Second API report (day 2026-12-22; all three permissions now read)

The account ALSO carries a sister company's calls: the owner says 2026-12-23 is
sister-company data and 2026-12-22 is ours. So the first report's findings hold
for how RingCentral records a call, not for our volumes.
- NEW RULE for R2: drop sister-company calls BEFORE conversion, by queue / user /
  Site (`UDC_*` = Universal Dialysis Center; OrphanFix's sister queue list), and
  COUNT what was dropped. The owner has to name its queues, users and numbers. A
  call matching neither side is kept and named, never dropped silently.
- MEASURED: 12 enabled users, 11 not on the roster; 272 roster names with no
  user. The agents are not set up as ENABLED users. GAP in the check: extensions
  that are NotActivated / Disabled / Unassigned are skipped without a count.
  Print a count per status (first item of R2).
- MEASURED: 88 of 138 are "Fax Receipt Error" (82 with only the main leg, ~47s).
- MEASURED: 11 of 11 inbound calls a person answered were answered on a `FindMe`
  leg to an outside number; the RingCentral phones were offline. Credit goes to
  the leg's `extension` user, not to the outside number.
- MEASURED: "Accepted" does NOT mean answered. A menu or queue leg is Accepted
  with nobody on it (#4, #10: 8 calls ended in the menu). Answered = a USER phone
  leg (`PstnToSip` or `FindMe`) with "Call connected".
- MEASURED: one ring = one leg PER DEVICE, so count rings per user, not per leg;
  the phone starts ringing 7-8s after the queue leg starts. "Stopped" can be the
  caller hanging up (ring ends with the call) or the queue moving on (#14).
- CORRECTION to the first report's OPEN / LIKELY lines: menu = `MENU` legs.
  Queue legs CAN be followed by a menu and a second queue in one call.
- The report's "NO user on any leg" line is not a count of queue hang-ups: all 14
  were fax errors or calls that ended in a menu. Count Missed ones only (R2).
- STILL NEEDED from staged calls: an agent answering on a RingCentral phone, a
  hang-up in the queue before any ring, a blind and a warm transfer, hold.
- Analytics' 24 queues include the sister company's; R4 must compare ours only.

## Owner's answers (2026-12-28)

- 8x8 still carries all real calls. RingCentral profiles exist for employees and
  are not in use yet; the few answered calls are the people doing the migration.
  So volumes, fax share and forwarding seen so far say nothing about go-live.
- `UDC*` = sister company. The IVR Intro queues, IVR Introduction and Hawaii IVR
  Introduction are OURS (not recognized by the project yet: they are menus built
  as queues, so R2 treats them as a routing step, not a department queue).
- The API check now counts users by status, checks NotActivated names, leaves out
  `UDC*` calls and sums up fax calls; `findRingCentralTestCalls` says which staged
  calls already exist and when. (Closes the per-status GAP noted above.)

## Blocked on the owner (R2 cannot start without the first two)

- The staged calls (migration plan section 6; calls 1, 2, 3, 4 and 9 matter
  most), then both R1 reports for that day: "Check API access" and "Describe
  this export". Neither prints a caller's number.
- The queue names and user names as set up in RingCentral. Same spelling as 8x8
  and the roster means no remapping.
- Before the 8x8 account closes: download every 8x8 call-detail export that may
  still be needed. A date whose tab is pruned can only be rebuilt from its 8x8
  export (Operator State #56).
- The API app and its three values (Operator State #108).

## Batches, in order

### R1 -- Safe to receive RingCentral data | DONE 2026-12-28 | do first
- G1a | Read a number-shaped cell only when the WHOLE cell is a number, in all
  three copies (Util.gs, NeonMirror.js, neonbackfill.js); pins with real-shaped
  ids, alone and comma-joined, beside the existing 8x8 cases | S
- G1b | Import the export into `RC_Calls_<date>`, from CSV or a pasted tab: never
  taken for a `Call_Legs` tab, never pruned while unconverted, zone and day
  checked | M
- G1c | `diagnoseRingCentralExport` (read-only): each distinct call SHAPE and its
  count (hops, types, responses, results, segments used), plus queue names not
  recognized and user names not on the roster. No caller name, number or call id
  is printed, so its log can be pasted into a chat | M
- G1m | `probeRingCentralApi` (read-only, added 2026-12-28): sign in, check names
  and extensions, describe a day's call log, test the Analytics permission | M
- Deploy: cdr-import + cdr-report together (paired files), then the dashboard.

### E2a -- Figures that agree across the cutover | needs nothing | while calls are staged
- ST1 | "Same day, any window": for every DQE reader, a day read alone equals
  that day inside a longer window; includes windows that span a queue rename and
  a changed call-id format, which is what the cutover produces | M
- G5 | The work-window pill states the selected department's own start (8:00 for
  the CSR family), from its mapped queues; both starts when a view mixes them | S
- Deploy: dashboard.

### R2 -- The converter builds the real call tree | needs the staged-call export
- SPLIT 2026-12-31. **R2a DONE** (block `262-r2a-broad-implement.md`): G1d, G1e,
  G1f and G1g for every shape the two real days proved. **R2b, after the staged
  calls**: transfers, colleague calls, voicemail, hold, the export's ring / talk /
  hold seconds (FO-262-70), and FO-262-69, 71, 73. G1n in R3 changes: the API pull
  cannot replace the export, which alone has the seconds.
- Owner, 2026-12-31: real calls move from 8x8 "in the next week or two".
- G1d | Hops -> one neutral list of events -> the 8x8 tree: a main call with legs
  numbered by role, one satellite row per agent ring (Parent Call ID, queue name
  in Caller ID, `CallQueue (ext)` caller). The queue leg carries the queue wait,
  not the whole call (the 60-second abandon rule reads it) | L
- G1e | Extensions by name from the roster, where the export has only full
  numbers | S
- G1f | Each staged call is a fixture run through the REAL DQE, QCD, CSR,
  inbound, outbound and Direct engines, against the hand-counted answers | M
- G1g | Unknown shapes are named problems, never guesses. Fields with no source
  (hold hang-up, IVR path, department label) stay empty and are listed | S
- Not wired at the end of R2. Deploy: none needed.

### R3 -- Switch it on | needs R2
- G1h | `RC_Calls_<date>` -> `Call_Legs_<date>` -> the normal import, behind a
  registered Script Property (default off). Any converter problem refuses the day
  before anything is deleted or written | M
- G1n | Nightly API pull into `RC_Calls_<date>`, if the probe passes: same tab, same
  converter, export by hand as the fallback | M
- G1i | The switch-over day: RingCentral rows are added to that date's 8x8 rows,
  so one date can hold both systems | S
- G1j | Build-rules version + its Health entry, so converted dates are
  tellable from 8x8 ones; retention keeps an export until its date is whole | S
- G1k | Settings checklist as Operator State items: queue names (each one mapped in
  Dept Config BEFORE the first import under it: FO-262-62), Dept Config,
  roster extensions, `csr_team`, `DIAL_IN_LABELS`, excluded pseudo-agents, the two
  dial-in numbers written into the QCD rules | S
- Deploy: cdr-import + cdr-report together, then the dashboard.

### R4 -- Prove a day before managers see it (ST4) | needs R3; before the switch is left on
- ST4 | `runRingCentralDryRun(date)`: converts a day and runs every engine WITHOUT
  writing, then compares per agent (answered, missed, talk time) and per queue
  (offered, abandoned) with RingCentral's own totals for that day (Analytics API;
  the Users / Queues reports by hand if it is not readable). The verdict is `ok parity` / MISMATCH / INCONCLUSIVE, kept in the Run
  Ledger | L
- Changed from the scan's wording: the same call never exists in both systems, so
  an 8x8-vs-RingCentral diff is impossible. RingCentral's own totals are the
  independent check.
- The DQE build writes as it computes, so a dry run needs an in-memory sheet
  passed to it; the build itself (two identical copies) is not restructured.

### E3a -- Release table | after the cutover
- ST5 | `docs/release-status.md`, generated from the gate constants with
  `--write` / `--check` like the module map, checked by CI; closes FO-262-61.
  Property-driven switches are listed as "set on Health", since the repo cannot
  see their live value | S-M

## If cutover day comes before R4 is clean

Nothing is lost by waiting: export each RingCentral day, keep the `RC_Calls`
tabs, leave the switch off and import them once R4 reads clean. Until then the
dashboard stops at the last 8x8 day and the missing-import alerts fire. Manual
exports must be taken within RingCentral's own retention, which is unconfirmed.
