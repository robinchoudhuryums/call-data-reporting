# Next steps — the sequenced roadmap (as of 2026-12-29; cycle 262's fix batches are merged and deployed -- see "What is open" below)

**What this is.** The one place that says what is queued, in which batch, and
why in that order. Detailed designs stay in their own plan docs (linked); the
per-session state stays in `.cycle/STATE.md`. Update this file when a batch
ships or the order changes — a stale sequence is worse than none.

**How a batch works.** One batch = one cohesive set of PRs + one deploy per
project it touches. Batches are ordered by (1) what protects the next batch,
(2) what has a clock running, (3) what groups into a single deploy. Within a
batch, items are independent unless marked.

## The sequence at a glance

| # | Batch | Items | Projects / deploy | Start when |
|---|---|---|---|---|
| 1 | **Safety nets** — SHIPPED 2026-09-11 (block 186) | 1a harness runs under the live TZ split · 1b snapshot before any bulk repair | 1a none · 1b cdr-report (DEPLOYED 2026-09-14) | done |
| 2 | **Dashboard round** — SHIPPED 2026-09-11 (block 186) | 2a Escalations: admin delete · 2b notes #2+#1 (help chip + tour) | dashboard (DEPLOYED 2026-09-14) | done |
| 3 | **After-hours capture** (note #5) | two additive DQE cols, own PR | cdr-report + cdr-import | **SHIPPED 2026-09-11** (deploy + backfill: Operator State #60) |
| 4 | **Phase 2 nightly check-and-sort** | + Health page row · + TZ-SPLIT predicate (memoized) · + bulk-path sort failures → Pipeline Health | cdr-report + cdr-import + dashboard | **SHIPPED 2026-09-11** (install + flag: Operator State #61) |
| ∥ | **Neon storage decision** | operator decision; Health row "Neon storage by table" **SHIPPED 2026-09-11** (block 189) | dashboard (DEPLOYED 2026-09-14) | any time |
| 6 | **Owner testing round** — IMPLEMENTED 2026-09-15 (6a/6b/6d done; 6c code-complete, RELEASE pending: Operator State #63) | 6a queue worst-first (own dept pinned) · 6b Overview answered volume · 6c Outbound RELEASE not build · 6d agent-day view (90d exact, then degrade) | dashboard | any time; 6a/6b are S |
| 5 | **End the timezone split** (gated) | design spike → migration | all three + the spreadsheet setting | Phase 2 live ≥ 2 weeks AND 1b shipped |
| ∥ | **Escalations: multi-department + reassignment** (owner ask 2026-09-30) — SHIPPED (blocks 207-211) | EML-1/2 email opt-in + admin copy · ESC-R1 move · ESC-L1 linked copies · ESC-L2 shared thread, link/remove, delete-all · ESC-L3 restore · ESC-S1 offline thread | dashboard (+ cdr-report for EML-2) | MERGED #348; dashboard DEPLOYED 2026-09-30 (S50-S53 walk pending); + blocks 212-213 (PROPS-1, ESC-G1, ESC-DDL, ESC-U1) MERGED #349 |
| ∥ | **Broad scan 2026-10-01** — IMPLEMENTED (blocks 214-225) | Batches 1-12: ingest safety · lock discipline · per-call identity · Neon gates + figures · escalations integrity · backups, timeouts + signals · client correctness · client a11y + hardening · cdr-report repair safety · performance · harness strictness + CI · docs + code health; deferred items (AC-2, PC-12, QO-2, ESC-D8, CL-20, CL-23, CH-4, LEG-2, DX-11) need owner rulings | all three | MERGED #351 (2026-10-02); deploy per each block's OPERATOR ACTIONS. Owner rulings on the deferred items: next section's "Rulings round" |
| ∥ | **Rulings round (scan 2026-10-01 deferred items)** — IMPLEMENTED (blocks 226-228) | Batch 13 (QO-2 ≥ 4% violations + history repair · DX-11 · PC-12 sub-queue Outbound rosters · AC-2 server-side agent email) · Batch 14 (ESC-D8 backup scrub on delete · CL-23 browser Back/Forward) · Batch 15 (CH-4 split of getSystemHealth + getCompanyOverview behind payload goldens); CL-20 accepted; LEG-2 waits on the decommission date | dashboard + cdr-import + cdr-report | MERGED #352 (2026-10-02); deploy per blocks 226-228; run Operator State #73 after the cdr-report deploy; walk S54 in two browsers before releasing Back/Forward |
| ∥ | **CDR Import tools** (owner asks 2026-10-05) — SHIPPED | transfer filter Phase 0 (read-only probe + its dialog) · both CDR Tools menus grouped into submenus · AF-1 abandoned-filter dialog + on-tab check | cdr-import + cdr-report (menus) | MERGED #354, #355; cdr-import DEPLOYED 2026-10-05. Next: walk S55, then retire the fourteen per-queue items (AF-1 step 3); transfer filter Phase 1 once the owner confirms the Phase 0 shapes |
| ∥ | **Agent + outbound views** (owner plan 2026-10-07) — IMPLEMENTED (blocks 231-236) | A ans/day + Agent Day tile rows · B inline agent panel · C outbound source probe (Operator State #74) · D Inbound \| Outbound \| Both + Team Outbound · E Overview tile outbound line + Insights Outbound fold · F prior-period chips on the outbound figures | dashboard (DEPLOY pending; walk S56-S58) | done; D-F admin-only until the 6c release (#63) |
| ∥ | **Outbound report → My Department** (owner 2026-10-08: managers get the My Department version, not the modal) — G1, G2, G3 IMPLEMENTED (blocks 237-240) | G1 the Insights Callbacks fold (the modal's callback analysis, shared renderers, lazy) · G2 Callbacks by department → an admin-only, lazy Overview section; S48 rewritten · G3 retire the modal: `#/report/outbound` lands on My Department → Outbound with the fold open, the 6c pin re-pointed, drivers off the modal list, S46 + #63 rewritten | dashboard | done (walk S59, S48, S46's pre-release half); the modal is gone; the 6c release is now the gate + the switch + the two Insights folds (#63) |
| ∥ | **Callback episodes + direct lines** (owner 2026-10-09) — CE-1, CE-2, CE-3 + follow-ons IMPLEMENTED (blocks 241-244) | CE-1 the callback rate counts contact EPISODES, own team and another team kept apart, phone-menu hang-ups out · CE-2 the drill lists (called-back list, call ids, pending + got-through tags) · CE-3 direct-line callbacks (unanswered calls to a person's line, repeat-unreturned-callers list) | dashboard + cdr-import + cdr-report (follow-ons) | done (deploy cdr-import, then cdr-report + re-export, then the dashboard; walk S48, S59, S60); open: managers seeing call ids at 6c |
| ∥ | **Owner plan 2026-10-16** — Steps 1-5 IMPLEMENTED (PRs #371-#376, blocks 259-step1..step5c) | 1 agent-panel order, brief icons, partial trend month · 2 Overview manager default highlight, agent-panel labels + callback cue · 3 brief accordion, inbound + outbound together, preloading · 4 linked day bars · 5a Notifications page + stricter-only manager layer · 5b coaching release prep · 5c two alert reasons | dashboard (DEPLOY pending; walk S56-S65) | done; the manager layer (#77), coaching (#48) and the reasons (#78) stay admin-only until the owner releases them |
| ∥ | **Owner round 2026-10-21** — IMPLEMENTED (block 259-owner-1021) | day-bar target line (option 2) · agent table layout B · `probeOutboundCallMix` (#79) · Direct D1 (coverage clamp + gaps + int/ext, `directCall:v6`) · D0 `diagnoseDirectCallCounting` (#80) · D3 Team Direct Calls card | dashboard + cdr-import (DEPLOY pending; walk S57, S62, S67) | done; **D2 implemented 2026-10-21 (block 259-d2-cleanup)** -- not retroactive: re-import the dates the report is read over, sized by D0 (#80) |
| ∥ | **Exception days + Transfer %** (owner 2026-10-22) — SHIPPED (block 259-exception-days) | the `Exception Days` sheet + editor, one exclusion step beside the queue split, every report names the day, the admin-only include switch · the agent table's Transfer % column | dashboard | done (re-run `setup()`; walk S68, S44); phase 2 report totals SHIPPED (EXC-2, 2026-11-06); callbacks / heatmap / team-tools still count the day, Operator State #81 |
| ∥ | **Outbound / direct / journey attribution** (owner 2026-10-26/27) — SHIPPED (PRs #387, #391-#394) | OBX-1/2 warm-transfer continuations out of outbound (+ `diagnoseOutboundTransfers`) · DCA-1 direct calls credited by extension AND name · IXT-1 / OXT-1 transfers + consults to a person on the journey, inbound and outbound | cdr-import + dashboard | done; NOT retroactive -- re-import / backfill per Operator State #82-#84 |
| ∥ | **Owner rounds 2026-10-28/29** — IMPLEMENTED (blocks 259-qf, 259-diag-hoh0-xb0, 259-cb-dl, 259-sb, 259-lb2, 259-qv1-br4, 259-qv2) | quick fixes · HOH-0 / XB-0 diagnostics (#85, #86) · callbacks + direct lines led by the unreturned callers · split bars · the one-line agent table · the brief fixes + one Team row · the day quick view (one request per day, neighbour prefetch, loading states, week / month bars open their first workday) | dashboard + cdr-import | in the PR after #394; next: HOH-1 / XB-1 once the diagnostic logs arrive; the day bars + quick view stay admin-only until the owner releases them |
| ∥ | **Owner round 2026-11-02** — Batches 1-4 + DEP-5 IMPLEMENTED (blocks 259-dep5, 259-batch1-esc-tr0, 259-batch2-dv1-tdc1, 259-batch3-ic, 259-batch4-tr1) | DEP-5 version-limit check · ESC-C1..C4 escalation comments kept in the thread (+ the #88 backfill) · TR-0 `diagnoseTransferRetries` (#89) · DV-1 four-view agent table · TDC-1 Team Direct Calls panel · AT-1 / IC-1..IC-4 explainers as ⓘ tooltips, the Direct lines chevron, the brief slide · TR-1 Admin ▾ → Transfer retries | dashboard + cdr-import | push both; #88 backfill; TR-0 census (may move the 8 s decline line, #89) |
| ∥ | **Owner round 2026-11-02 (2)** — IMPLEMENTED (block 259-dlr3-ovd1) | CBX-1 CSR + Spanish out of the company callback figures (rows kept, marked) · DL-R3 Direct lines in the Agent Call Metrics row shape with a per-department work / after hours switch (`outboundDirect:v5`) · OVD-1 the direct-line answer rate on the Overview tiles, admin-only (`companyOverview:v30`) · OVD-2 no split bar on the tiles | dashboard | done (deploy the dashboard; walk S48, S58, S60) |
| ∥ | **Owner rounds 2026-11-04/05** — AC batch + DCA-2 + AC-6 SHIPPED (PR #404); DCA-3/4/5 + TD-1/2 + CO-1/2 IMPLEMENTED (blocks 259-dca345, 259-td-co) | AC-1..6 Agent Call Metrics fixes + the Direct tab · DCA-2..5 direct credit follows the person 8x8 names (Parker / call park, Spanish to CSR) · TD-1/2 Transfer detail chips + other destinations · CO-1/2 coaching Save all, flat answer % gate, worklist + email tables | — | cdr-import push + `rebuildDirectCallHeldDates()`; dashboard push |
| ∥ | **Owner round 2026-11-06** — DID-0 + SPEED-1..4 SHIPPED (PRs #407, #408); DID-1..3 IMPLEMENTED (block 259-did); ADT-1 IMPLEMENTED (block 259-adt1); ADT-2 IMPLEMENTED (block 259-adt2) | DID-0 dial-in diagnostic (#91) · SPEED faster deploy gate · DID-1..3 outside direct calls split their direct line / a main line (#92) · **ADT-1** the Direct tab's header row sits mid-table · **ADT-2** a summary block for the Direct tab like the Inbound / Outbound tabs' | cdr-import + dashboard | DID: push cdr-import, `rebuildDirectCallHeldDates()`, walk S70; ADT-1/2: push the dashboard + cdr-import, `rebuildDirectCallHeldDates()`, walk S56 — see "Owner round 2026-11-06 — the agent panel's Direct tab" below |
| ∥ | **RingCentral cutover** (owner 2026-11-09: the phone system moves from 8x8 to RingCentral RingEX) — STEP 1 IMPLEMENTED (merged 2026-12-15, re-checked against main): plan + a not-yet-wired converter | the Call Records export → 8x8 Raw Data converter (`cdr-import/ringCentralAdapter.js`) · staged test calls · the leg-tree synthesis · queue names · cutover | cdr-import (+ config in all three) | **cutover this week (owner 2026-12-28)**: batches R1-R4 in `.cycle/blocks/262-cutover-plan.md`; R1 DONE 2026-12-28 (incl. a read-only API check, Operator State #108), R2a DONE 2026-12-31 (the converter for every proven call shape, not wired), R2b needs the staged test calls; real calls move by about 2027-01-14 (owner); full plan: [`ringcentral-migration-plan.md`](ringcentral-migration-plan.md) |
| ∥ | **Broad scan 2026-10-12** — ALL 11 batches + 3b IMPLEMENTED (blocks 246-258, incl. the WS-1 follow-on, block 255) | 11 batches + 3b; full list in the next section | per batch | dashboard + cdr-report + cdr-import deploys (cdr-import re-consent for SEC-7); only the deferred owner rulings remain |
| ∥ | **Broad scan 2026-11-09 (cycle 260)** — ALL 11 FIX BATCHES IMPLEMENTED + EXPANSION E1 (EXC-3, block 260-e1-exc3: exception days on callbacks, the heatmap, the insurer drill and the report emails) (blocks 260-batch1-rb, 260-batch2-cap, 260-batch3-num, 260-batch4-exd, 260-batch5-run, 260-batch6-gca, 260-batch7-ofb, 260-batch8-ccx, 260-batch9-kbf, 260-batch10-nps, 260-batch11-hdn) | 82 findings in 11 fix batches + 5 expansion batches; Batch 1 = RB-1..7 (rebuild paths that reported success over lost data: the bulk report, the editor-run Direct build, Make a date whole, the QCD force-loss guard, resumed archive mirrors, the CSR header check, bulk bookkeeping). Batch 2 = CAP-1..7 (capture rules: the Direct engine's recording-leg rule, ring-by-ring busy test and dial-in reading; a reported roster-read failure; the source layout check; honest backfill status; a sort error that no longer fails a written build). Batch 3 = NUM-1..10 (numbers on manager screens that disagreed: CSR transfers and exception days, the Insights cache key, a department's callbacks vs its company row, one Overview tile's queue-split verdict, the Transfer retries filter, the exception-day tile note, two combined-view de-dup cases, the outbound-only agent day, the Direct tab's read). Batch 4 = EXD-1..5 (exception days end to end: the escaped reason, the admin include switch that never engaged, the queue report and digest wording, the alert reason's no-data day and the rule History, the client signatures). Batch 5 = RUN-1..8 (the engines' own outcomes: the callbacks alert reason and repeat callers, unchecked reasons and failed held emails turning the outcome bad, the all-department budget's one-off read, the run marker before the reasons, the digest's sheet fallback, the coaching pending payload, the queue report claim, the smoke check). Batch 6 = GCA-1..8 + RUN-9..11 (the release-gate tools compare like for like and refuse an empty window; outbound, Overview and Direct payloads known to be short are cached for ten minutes, not six hours; Callbacks by department stripped server-side; an alert run that sent drops the Overview blob; the Batch 5 follow-ons). Batch 7 = OFB-1..5 (the outage copies stay date-ordered through a failed export and repair themselves with Neon down; a Health row per copy; a backup month in parts is final only once every part landed; the retention prune checks DQE, Direct and the per-call capture before it deletes a source tab; the export tabs drop empty columns and their cell-cap sizing is stated correctly). Batch 8 = CCX-1..8 (escalation drafts survive the list reload; a deep link loads the dept page once, after the latest-date read; Refresh drops every section store; a failed quick-view day, Callbacks load or backup probe is shown with a way to retry; mangled link dates are ignored). Batch 9 = KBF-1..6 (the focus trap knows fold headers; a closing modal returns focus to a visible control; a keyboard path to the half-hour drill; popovers take and return focus; the four chip groups announce the selected chip; hover explanations reachable by Tab). Batch 10 = NPS-1..6 (Ctrl+P with a modal open prints the modal; a modal's wide table scrolls by itself on a phone; charts and the My Department tables are named; 29 status lines are live regions; an amber or red value says its tier in words; dark-mode ink on three filled segments). Batch 11 = HDN-1..7 (the six "unrecoverable" passages corrected; the email throttle and the client-issue caps under a lock; two stale cache versions and the sync test widened to two more docs; STATE's outstanding list pruned; the doc bundle; the insurance sync's DDL before its transaction; two unreferenced definitions removed). What remains of the scan: the deferred owner rulings below and the expansion batches E1-E5 (new capability, not fixes). Deferred to owner rulings: the IR floater rule and Agent Day outbound for managers (both carried), who may tighten another department's alerts, coaching re-flag after a close, the unused OVERVIEW_RECENT_ACTIVE_DAYS constant | cdr-import + cdr-report + dashboard | push cdr-import and cdr-report; deploy the dashboard; `rebuildDirectCallHeldDates()` once; re-run `runOutboundVettingCheck` (#63); look at the two Outage copy rows on Health; open a digest link in a fresh tab and count executions (V6); walk S39's Batch 9 steps by keyboard and S72 (print, phone, dark mode, screen reader); push cdr-report too (Batch 11's insurance sync); then the owner rulings or E1 |
| ∥ | **Owner follow-up plan 2026-11-13 (cycle 260)** — P1–P11 ALL IMPLEMENTED (P1–P5 merged in PR #415; P6–P11 + three follow-on rounds: blocks 260-p6, 260-p7, 260-p8, 260-p9, 260-p9-followon, 260-p9-followon2, 260-p10, 260-p11) | P1–P2 agent-panel Direct tab + Outlier Fix follow-ups · P3 Transfer retries "answered, then redirected" · P4 Team Direct Calls card · P5 the `Other` roster column · P6 answer-time trends (longest wait per day, Avg answer + Longest wait in the Insights trend list) · P7–P9 partial days (the admin sheet and credited days; IR + Insights per credited day; suggestions from call times, Mark all shown, an agent's own vs-prior per credited day) · P10 Transfer retries: was the person free or on a call · P11 the callback worklist with phone numbers (owner privacy decision 2026-11-17) | dashboard only for P6–P11 | **owner-side:** deploy the dashboard, `setup()`, set `CDR_IMPORT_SS_ID`, run `probeCallbackNumberLookup()` (#95) and `probeTransferRetryAvailability()` (#89), walk S69 / S73 / S74; the team-tools matching change for partial days is handed off, not built (#94) |
| ∥ | **Owner plan "MD" 2026-11-20 (cycle 260)** — MD1–MD4 ALL IMPLEMENTED, plus MD4-S (blocks 260-md1 .. 260-md4); MERGED 2026-11-20 (PR #418) | MD1 "slipping" removed from the Insights Team row, Agents heading and cards · MD2 the Overview chart's "Avg answer time" view (admin-only Company line) · MD3 ONE trend chart with a Team total / By agent switch; the brief's Team row opens it By agent · MD4 Queue health's own trend chart linked to its table, the "Queue:" entries out of the Trend dropdown, By agent Daily, the card-link fix inside brief rows, the dead basis switch deleted · MD4-S the Insights payload size logged on every cache write, its daily series shed at 90 KB | dashboard only | **owner-side:** deploy the dashboard; walk S61 (MD1, MD3, MD4), S25 (MD2), S14 / S37 (MD3, MD4), S32 (MD4); read the size lines in the execution log (Operator State #4) |
| ∥ | **Owner plan "QH" 2026-11-24 (cycle 260)** — QH1–QH4 ALL IMPLEMENTED 2026-11-24 (block 260-qh) | QH1 Queue health chart stacked above its table, both full width · QH2 violation dates mark their day on the chart (hover / focus) · QH3 queues with no calls fold into one row and leave the chart · QH4 the chart opens on Daily for windows of 45 days or less | dashboard (DEPLOY pending) | on the branch; walk S32 (the QH steps) and S61 after the deploy |
| ∥ | **Broad scan 2026-11-24 (cycle 261)** — ALL 9 FIX BATCHES + EXPANSIONS E1–E4 IMPLEMENTED (blocks 261-batch1 .. 261-batch9, 261-e1 .. 261-e4, 261-st3, 261-fo-261-9, 261-fo-261-13-15, 261-fo-261-16) | Batches 1-9: live data accuracy (VS-1 verdict span, TT-1 outgoing-answer talk) · per-call completeness (PCC-1..3) · retention horizons (RH-1/2) · sends that fail silently (SF-1..6) · RC-1..7 · PE-1..6 (calendar dates, exception days in the picker, credited-day floors) · VP-1..8 client state + View-as parity · VT-1..7 verification tools + pins · DR-1..3 docs · E1 G5 unmapped-queue + G3 per-call ledger Health rows · E2 G4 Caller Lookup journey horizon + ST2 reader-contract registry · E3 G2 re-send console + ST3 build ledger (`rule-register`, #96) · E4 ST4 Release readiness · FO-261-9 include switch on the outbound views | dashboard + cdr-import + cdr-report (DEPLOY pending) | after deploy: run `runOutboundVettingCheck` / `probeCallbackNumberLookup` once (ST4); 6c RELEASED 2026-12-02 (walk S46 after the deploy); F41 CLOSED (0 of 3,773 calls would move); FO-261-13 / FO-261-15 / FO-261-16 done 2026-12-03 (run `runDqeBeforeAfterReport` and `runDirectBeforeAfterReport` before each backfill upsert, #56 / #26) |
| ∥ | **Owner rounds 2026-12-09..11 (cycle 261)** — SHIPPED (PRs #433-#442) | AA-1 bulk re-import keeps QCD Avg Answer + `probeOverviewAvgAnswer` · DRL-1 Direct Calls release PREP (#98; RELEASED 2026-12-14 on a clean `ok parity`) · RP-1 pause outbound / direct reporting for managers (#99) · OF-1 sister-company staff off the Outlier Fix list · NB-1 smaller weekly Neon backup · EG-1 cdr-import meters its Neon reads · TT-1 the brief's Trend row folded into Team · BRF-1 the Insights brief's manager release switch (#100; RELEASED by the owner 2026-12-11) · DID-4 direct-line numbers in the Direct Calls CSV · HN-1 harness driver fix | dashboard + cdr-import + cdr-report | done |
| ∥ | **Owner rounds 2026-12-14..17** — SHIPPED (PRs #444-#459) | DRL-1 Direct Calls data RELEASED to managers (#98) · RG-1 / CA-1 / CA-2 / DK-1 Insights under the brief: old header and the Compare to control removed, always the preceding period (S18 / S19 retired) · BG-1 the all-department queue report always computes its first department · DLN-1..4 `probeDirectLineNumbers` (#101) · DDR-1 the monthly direct-line report import (#102) · NC-1 clear a confirmed-empty date's DQE rows from Neon · NTQ-1 / NTQ-2 every Neon statement timeout capped at the platform's 30 s (#103) · DID-5 a hand-over's dialed number is the outside party's, never a dial-in (#104) · BO-1 / RO-1 the Neon backup starts with the tables the last run missed, and a full Sheets backup workbook rolls over · NR-1 per-call capture failures name the database's refusal · HN-2 harness: gated drivers ignore network resource errors | dashboard + cdr-import + cdr-report | merged |
| ∥ | **Broad scan 2026-12-18 (cycle 262)** — ALL FIX BATCHES (1, 1b, 2–9, 6b) + EXPANSIONS H1–H3 IMPLEMENTED (blocks `262-*`); E2a (ST1, G5) done; E1, E3 open | findings F1–F64 in 11 fix batches + expansions H1–H3 (history correction, brought into this cycle by the owner) and E1–E3. **BRS-1..10** bulk re-import safety, archive counts, Health retention rows, ledger gaps · **HST-1** the `History Status` tab + `history-owed` row (#105) · **CNH-1..7** a caller's number is never shown as a dial-in, and a placed-and-handed-over call is the placer's outbound call (#104) · **FWO-1..6** "Finish what is owed" (#106) · **RLG-1/2, NCK-1, XDR-1, HPR-1/2** the `Run Ledger`, post-rebuild checks, time-budgeted exports (#107) · **CLR-1/2** Caller Lookup says how far its records reach and reads the raw tabs for the days they lack (#54) · **QSV-1..5** a quiet day is not a queue-mapping fault; one verdict per shown window; a note when a comparison mixes bases (#42) · **PNA-1..4** CSR lists use roster names (not retroactive, #96) · **MFC-1..11** manager-screen controls that said one thing and did another · **SIG-1..9** and **EGC-1..8** status signals, backup, digest, rename and config engines · **CTL-1..7** cdr-report tools · **STH-1..7** stricter test fakes, UI check minimums, the UI gate on a pinned day · **RDX-1..4** this documentation pass. **G5** the work-window line is the selected department's own · **ST1** same day, any window (test). Next: E1 (payload tripwire, call-shape corpus), E3 (a generated released / admin-only table) | cdr-import + cdr-report (together) + dashboard (DEPLOY pending) | the owner-side list and the open decisions are in "What is open" below; the plan itself is in `.cycle/STATE.md` ("Cycle 262 plan") |
| ∥ | **Owner rounds 2026-12-29 (cycle 262)** — IMPLEMENTED (blocks `262-owner-notes-1229`, `262-owner-notes-1229b`, `262-ird`) | WWP-2 the work window moved into the agent table's ⓘ · DDS-2 / DCH-1 queue (Q) and direct (D) lines on every day box, each explained on hover · DVD-1 the agent table never opens on Direct · DWC-1 who-called answer rates (admin) · WKE-1 no scheduled email on a weekend or holiday (INV-77) · CLR-3 Caller Lookup flags missing days in the middle · RST-2 department columns can be inserted in the roster · IRD-1 the Individual Report's Direct calls section, IRV-1..4 its review | dashboard + cdr-import + cdr-report (DEPLOYED 2026-12-30) | deploy all three; check next year's dates in `Company Holidays` (#27); walk S82 |
| ∥ | **Owner round 2026-12-30 (cycle 262)** — IMPLEMENTED (block `262-hol1`) | HOL-1 the company-holiday editor with suggested dates, beside Exception days | dashboard (DEPLOY pending) | walk S83 after the deploy |
| — | **Phase 3 binary-search span** | deferred | — | after 5 has held |
| — | **Follow-ons** | ride along with whichever batch touches the file | — | — |

**What is open (2026-12-29).** **Cycle 262** (the broad scan of 2026-12-18) has
all its fix batches and the history-correction expansions H1-H3 implemented on
main since 2026-12-28; E2a done 2026-12-28; R2a done 2026-12-31; queued next, in
order: R2b, R3, R4 (the RingCentral cutover), E3a, E1 (`.cycle/blocks/262-cutover-plan.md`). The owner
deployed everything through PR #462 on 2026-12-29; the owner rounds of that day
were deployed 2026-12-30. R2b waits for the owner's staged RingCentral calls.

**Owner-side, in order:**
1. For the 2026-12-29 rounds: push cdr-import and cdr-report TOGETHER, then
   deploy the dashboard with `scripts/deploy.sh`; run `runLiveSmoke()`.
2. Run the one-time repairs still owed, previews first: #104 (a caller's number
   stored as a dial-in), then #72, #73, #90 where not yet run. The `Run Ledger`
   (#107) records each from this push on.
3. CDR Tools -> Refresh History Status, read the tab (#105), then "Finish what
   is owed…" (#106) after reading its plan dialog.
4. Read Health `rule-register` (#96), `dialin-party` (#104), `queue-unmapped`
   (#41) and the Neon backup row (#28), and act on what they name.
5. Tell sub-queue managers that one-day figures may drop (QSV-1); walk S76-S80
   and the new steps in S11, S20, S21, S23, S29, S31, S45, S57, S61, S75.

**Owner decisions still open** (`.cycle/STATE.md` has each in full): FO-262-8
which listed history dates are in fact complete · FO-262-26 hold a zero-talk
date out of the Neon copy, or warn and copy · FO-262-43 the monthly digest's
comparison window · FO-262-46 remove the unreachable Insights comparison code ·
FO-262-47 remember a Neon timeout for a few minutes · FO-262-55 the "Run
Diagnostics Only" menu item · FO-262-65 whether past direct calls follow a
person who moves to another roster column · F37 (deferred).

**Roadmap items from cycle 262's follow-ons:**
- **FO-262-30 -- a sheet copy of the per-call capture.** `inbound_calls` /
  `outbound_calls` are written to Neon only; when that write fails, nothing
  durable holds the capture's own record until the date is copied, and Caller
  Lookup's raw-tab reading (CLR-2) is a plain reading, not that record. Not
  scheduled; weigh it against the RingCentral move.
- **FO-262-61 -- a guard on "who can see this" prose.** Carried by E3 (ST5, the
  generated released / admin-only table).
- **FO-262-66 / FO-262-68 -- the Individual Report beyond IRD-1.** One person's
  OUTBOUND calls over a long period, beside the queue and direct figures, and a
  comparison with an earlier period for the direct ones. Not scheduled.

**Before cycle 262:** every owner plan and scan batch in the table
is implemented (cycle 261 included and deployed; the 2026-12-14..17 owner
rounds merged as PRs #444-#459; the 2026-12-09..11 owner
rounds merged as PRs #433-#442, and the Insights brief was released to managers
on 2026-12-11, #100). **Owner note (2026-12-11): the company is moving to
RingCentral, which will likely need the pipeline reworked; outbound / direct
reporting can be paused for managers meanwhile (RP-1, #99), and the proposed
Queue health abandoned-call timestamps list is parked until then.** **6c, the Outbound release to
managers, shipped 2026-12-02** on a clean `ok parity` (Operator State #63; walk
S46 after its deploy); **the Direct Calls data followed on 2026-12-14 (DRL-1)** on a clean
`ok parity` from `runDirectVettingCheck` (Operator State #98; walk S67 / S70's
manager lines after its deploy); the callback worklist's manager entry point is a later,
separate commit (#95, owner option (a)). Two things are not done: **Batch 5**,
ending the timezone split (gated, design spike first); and **Phase 3**,
deferred until Batch 5 has held. Cycle 261's FO-261-13 (the queue report's
exception-day note + include switch) and FO-261-15 / FO-261-16 (`runDqeBeforeAfterReport` and its Direct twin
`runDirectBeforeAfterReport`, the backfill's per-date before/after, #56 / #26)
shipped 2026-12-03; the re-import backfill's own rounds followed through
2026-12-08 (SPL-2 split resume, BA-1..3, BU-1/2, WK-1, DBR-1, and **BM-1: the
bulk run copies its own dates to Neon**, with FO-261-19..22 -- #56); its owner
decisions are all settled (F41 closed 2026-12-02:
0 of 3,773 calls would move, the earliest-queue rule stays, #97). **Beyond cycle 262's plan no next priority is chosen** --
choosing it is the owner's decision.

**Deploy status (2026-09-14).** All three projects are deployed through commit
005a7b1, so Batches 1–4 and the Neon-storage Health row are LIVE. Two things
are NOT covered by that: **R47** (the workbook cell-space tooling, block 190)
still needs a cdr-report + dashboard push, and the Batch 4 nightly sort check
still needs its one-time **install** from CDR Tools — a deploy ships the code,
the flag and trigger are a separate operator step (Operator State #61), and
Batch 5's two-week gate clock starts at that install, not at the deploy.

**Why this order.** 1a is hours of work and is the only item that would have
stopped R46 before it reached the sheet; every later batch writes or reads
dates. 1b must exist before the next bulk cell rewrite — that is Batch 5, and
any future coercion repair. Batch 2 groups the dashboard-only work into one
deploy. Batch 3 has a clock: `Call_Legs` is pruned at 14 days, so every day
before it deploys is a day whose after-hours columns need that date's source
re-imported to fill (Operator State #56 -- operator time, not lost data). Phase 2
fixes an ordering problem the span readers already tolerate, so it waits.
Batch 5 rewrites ~90k date cells across five sheets and needs both the
nightly census (Phase 2) as its gate and the snapshot (1b) as its rollback.

---

## Batch 1 — safety nets (SHIPPED 2026-09-11; `.cycle/blocks/186-*`)

### 1a. Run the unit suite under the live timezone split

**Goal.** Make script-midnight ≠ sheet-midnight the DEFAULT in every fixture,
so a TZ-blind writer or reader fails in CI instead of on the sheet. R46
shipped green because CI pins the process to `America/Chicago` and the fake
spreadsheet also defaults to Chicago — the two midnights coincided in every
fixture that existed.

**Design.**
- `tests/harness/fakeSheet.js`: `makeFakeSpreadsheet` default `timeZone` →
  `'America/Mexico_City'` (the live value). The shim's
  `Session.getScriptTimeZone()` stays `'America/Chicago'`, so the pair is the
  production pair by default.
- Sweep the 28 suites that pass `timeZone: 'America/Chicago'` explicitly:
  drop the argument unless the suite deliberately tests script==sheet parity,
  in which case keep it with a `// same-tz:` reason on the line.
- Fix fixtures that write bare-constructor Dates (`new Date(y, m-1, d)`) into
  a date column: build them through `dateAtSheetMidnight_` or as explicit
  instants. Each such failure is a fixture modelling the wrong thing.
- NOT a CI matrix leg with `TZ=UTC`: the suites legitimately assume process
  TZ == script TZ (the `localIso_` helpers), so a UTC leg fails pins for the
  wrong reason. The fake's default is the right lever.

**Enforcement (C2).** `cross-file-pins.test.js`: (1) the fake's default TZ ≠
the shim's script TZ — nobody may set both to the same zone again; (2) any
`timeZone: 'America/Chicago'` in a suite carries a `same-tz:` comment.

**Acceptance.** Suite green; the R46 mutation "helper → script midnight" fires
from `pipeline-build.test.js` with its local `SS_TZ` constant removed (the
default now carries it). **As built:** all 1,300 tests passed on the flip with
every explicit Chicago argument removed — no fixture had relied on the two
midnights coinciding; the two tripwires live in `cross-file-pins`.

**Size.** M (the fixture sweep). **Deploy.** None.

### 1b. Snapshot before any bulk repair

**Goal.** A repair that rewrites many cells gets a rollback that is not
"Sheets version history on a 32,000-row tab". R46 was recoverable only because
each shifted instant still encoded the true date; the next repair may not be
that lucky.

**Design.**
- `sheetRepairs.js`: `hrBackupBeforeApply_(ss, sheet, label, cellCount)` —
  when `cellCount >= HR_BACKUP_MIN_CELLS_` (500), copy the sheet
  (`sheet.copyTo(backupSs)`) as a tab named `<sheet>|<yyyyMMdd-HHmm>|<label>`
  into ONE standing backup spreadsheet, created on first use via
  `SpreadsheetApp.create` and remembered in the cdr-report Script Property
  `HR_BACKUP_SS_ID` (new Operator State item). Log the backup spreadsheet URL
  + tab name in the apply log with a one-line restore hint.
- Why a separate workbook, not a hidden tab: a DQE copy is ~1.1M cells and
  the CDR Report workbook is already large; three backups in-workbook could
  approach the 10M-cell cap. The backup workbook holds its own cap.
- Prune: keep the newest `HR_BACKUP_KEEP_` (3; 6 since CRT-5) tabs per source sheet via
  `deleteSheet` — no Drive scope needed, so no new OAuth consent.
- Wire into the five apply paths: date normalize, slot timestamps, abandoned
  ids, PST shift, duplicate merge. Previews never back up.
- Harness: model `copyTo`, `SpreadsheetApp.create`, `hideSheet` in the fake
  (modelled, not stubbed — the `clearContent` discipline).

**Enforcement (C2).** `sheet-repairs-merge.test.js` (or a new
`sheet-repairs-backup.test.js`): each apply above the threshold calls the
backup exactly ONCE, BEFORE its first `setValues` (order pin); never on
preview; never below the threshold; prune keeps exactly N.

**Acceptance.** Run `previewDqeSlotTimestampRepair()` live (0 cells → no
backup), then any apply over 500 cells → the backup workbook appears with one
dated tab and the log names it.

**Size.** M. **Deploy.** cdr-report. **Operator.** `HR_BACKUP_SS_ID`
self-populates; Operator State #59 carries the restore procedure. **As built:**
`sheet-repairs-backup.test.js` (8 tests, 5 mutations caught); the fake gained
`copyTo` / `setName` and the shim `SpreadsheetApp.create` + a strict
`openById`.

---

## Batch 2 — dashboard round (SHIPPED 2026-09-11; DEPLOYED 2026-09-14)

### 2a. Escalations: admin delete (owner ask, 2026-09-11)

**Goal.** An admin can delete an escalation that was logged by mistake or for
testing. Managers cannot; a delete is an admin SURFACE, not data breadth, so
the all-departments manager cannot either.

**Design.**
- Server, `Escalations.gs`: `deleteEscalation(req)` — `assertAdmin_()`;
  ONE transaction: `DELETE FROM escalation_activity WHERE escalation_id = ?`
  then `DELETE FROM escalations WHERE id = ?`; commit once; returns
  `{ deleted: 0|1 }` (an unknown id is a no-op, not a throw — idempotent under
  a double click). HARD delete, not `deleted_at`: a soft delete would add a
  predicate to six readers, the badge, the outage snapshot and the digests, to
  preserve rows that by definition have no value.
- Audit that survives the deletion: the activity trail goes with the row, so
  the delete writes a `logReportUsage_('escalations:delete', …)` row (the
  INV-01 append-only carve-out) carrying id, department, status and the
  actor — **never** caller / patient / trx (PHI stays out of the usage sheet)
  — plus a `Logger` line.
- Refresh the E2 outage snapshot (`escSnapshotStore_` from a fresh read) in the
  same call, so a Neon-down read cannot resurrect the row; the badge follows
  the F10 rule (`escLoad_` → `loadEscBadge_`).
- Client, `script-10-escalations.html`: a "Delete…" control on the card's
  action area, rendered only for `USER.role === 'admin'` and carrying
  `data-admin-only` so View-as-Manager hides it. `dsConfirm_` in `danger` tone
  naming the escalation (id, department, occurred date — not the patient), then
  `deleteEscalation({ id })` → toast → `escLoad_()`.

**Enforcement (C2).** `escalations-hardening.test.js`: manager on own dept →
throws; `allDepts` manager → throws; admin → both DELETEs in one transaction,
activity first, one commit; unknown id → `{deleted:0}` without throwing;
the usage row carries no patient field. `drive-admin.js` Escalations stage:
admin build shows the control, manager build does not (rendered visibility),
click opens the confirm and Cancel leaves the card.

**Docs.** INV-01 carve-out list + INV-55 entry gain the admin-gated delete
verb; the CLAUDE.md "Public write paths" bullet gains one clause; new
regression scenario S45 "Admin deletes a mistaken escalation"; Operator State
#24 gets a line.

**Size.** S–M. **Deploy.** dashboard. **As built:** exactly as designed; the
usage row carries department only (not even the id). drive-admin.js walks
open → Cancel → Confirm; drive-smoke.js pins the manager sees no control.

### 2b. Notes #2 + #1 — help chip + tour (owner decisions of 2026-09-10)

- Relabel the chip "How is my team doing?"; DROP its last-30-days override so
  it runs over whatever window is set (it defeated the cache and contradicted
  M4's single-date authority); guard rapid clicks with a `launchSeq_` counter.
- Gate the onboarding tour on `ovLoad_` completing instead of the fixed
  1200 ms timer — no artificial delay, no sample pages.
- Client-only. Pins: `html-include-structure` source pins for the label, the
  absent override and the gate. **Size.** S. **Deploy.** dashboard (shared
  with 2a). **As built:** the chip copies the dept controls' window (the M4
  authority) rather than merely dropping the override; `onOverviewSettled_`
  fires on the first cache paint, success or failure of `ovLoad_`, and the
  tour starts 250 ms after it. No driver clicks a chip or lets the tour
  auto-run (they all set `cdr.tour.done`), so both rest on source pins + the
  manual walk (S23 for the tour; the chip is a Help-modal click).

---

## Batch 3 — after-hours capture (note #5), its own PR

Two ADDITIVE DQE columns, `AJ AFTER_HOURS_ANSWERED` + `AK AFTER_HOURS_TTT`,
over `startPST ∈ [15:00, 15:30)` (a hard 5:30 PM CST cutoff); cols A–AI
untouched (the `queue-split.test.js` byte-identical pin extends to A..AI);
the new constant joins the INV-06 cross-file pin; the writer WIDENS the sheet
before touching col 36+ (REP-10); Neon `ADD COLUMN IF NOT EXISTS` + COALESCE
on every upsert; both INV-16 copies. Display surfaces are a later note — this
batch is capture only, because the capture window closes daily.

**Size.** M. **Deploy.** cdr-report + cdr-import (+ the one-time
`backfill` over whatever `Call_Legs_*` tabs survive on deploy day).

**Status (2026-09-11): SHIPPED**, merged to main in PR #308 (block 187). What landed
beyond the design: AK is integer seconds; NULL-vs-0 is a documented
distinction (nullable Neon ints, `NULLIF` binds, COALESCE upserts); the
duplicate-merge repair clears AI..AK together; every full-width DQE reader's
ceiling is pinned to Config.gs (`cross-file-pins` R8-D1 Batch 3). Operator
State #60 has the deploy verification and the backfill. Display surfaces
remain a later note.

---

## Batch 4 — Phase 2 nightly check-and-sort

Full design: [`date-column-normalization-plan.md`](date-column-normalization-plan.md)
Phase 2. Three additions from the 2026-09-11 work:

- **Health page row.** cdr-report's Script Properties are NOT the dashboard's,
  so the nightly outcome cannot travel as a `*_LAST` property. It travels as
  `historicalSort:<sheet>` Pipeline Health rows (the shared workbook), and the
  Health page renders a `historical-sort` row from the latest one per sheet —
  "five sheets clean", or names the sheet that needed sorting, or a TZ-SPLIT.
  A sort that fires every night is a writer regressing; that belongs where the
  operator already looks.
- **The TZ-SPLIT predicate joins the nightly check, memoized per distinct
  instant.** A sheet has ~600 distinct date instants, not 32k rows; the
  per-row form costs ~49 s on DQE alone (measured 2026-09-11) and must not
  run nightly.
- **The bulk path's swallowed sort failures** (`autoImport.js` `console.warn`)
  become Pipeline Health failure rows under the same step name.

**Size.** M–L. **Deploy.** cdr-report + cdr-import + dashboard.

**Status (2026-09-11): SHIPPED**, merged to main in PR #308 (block 188). As built: the
engine is `runHistoricalSortCheck_` in `sheetRepairs.js` (flag
`HISTORICAL_SORT_ENABLED`, CDR Tools install/uninstall/preview/run-now); it
reuses the census scan (`hdScanOneSheet_`, now with the per-instant TZ memo
and a `skipFormats` option), sorts only a single-typed out-of-order column,
re-checks, and REFUSES mixed / TZ-split / unparsed columns with a failure row;
it defers while any `*_RESUME` pointer is set. The Health page's
`historical-sort` row reads the latest `historicalSort:<sheet>` row per sheet.
The bulk path's sort failure is a Pipeline Health failure row under the same
name. Two follow-ons rode along: `parseDateForNeon` refuses a bare number
(all ~30 callers), and the smoke driver now clicks the Queue Call Data card's
period toggle. The harness models `Range.sort` since this batch.
**Operator:** install from CDR Tools after the cdr-report push (Operator
State #61); Batch 5's gate clock starts at that install.

---

## Batch 6 — owner testing round (2026-09-14; all four implemented 2026-09-15, 6c release pending)

Four items the owner raised after the R47 trim. Each carries the design
decision already made, so nobody re-opens it. Ordered cheapest-first; they are
independent and can ship separately.

**Status 2026-09-15: all four items are IMPLEMENTED** (blocks
`*-batch6a6b-*` and `*-batch6c6d-*`). All are dashboard-only and need a
dashboard deploy. **6c is code-complete but NOT released** — its last step is
an operator gate (`runOutboundVettingCheck` must come back CLEAN) and that
cannot be done from a dev session; the runbook is now Operator State #63.

### 6a. Queue report: worst-first in the app, own dept still pinned — DONE

**Owner decision (2026-09-14) — this REVERSES a prior ruling.** The
`QueueReportEmail.gs` header states "Worst-first ordering is EMAIL-ONLY (the
web report keeps its viewer-float + parent-grouping order; owner ruling)".
The owner has now chosen worst-first in the app too, with the viewer float
KEPT: **own dept pinned first, every other section below it worst-first.**
Update that header comment in the same commit — a stale ruling is worse than
no ruling.

- "Worst" copies the email's comparator exactly: section abandoned % DESC,
  tie-broken by range violations DESC (`QueueReportEmail.gs:700-703`). A
  section = parent + its nested children, summed by `secTotals`.
- Implement CLIENT-side in `qcdAllDeptRender_`
  (`script-11-qcd-boot.html:553-560`), replacing the viewer-float comparator
  with float-then-worst. Server order stays alphabetical, so **no `qcdAll:v6`
  cache bump** — the order is not baked into the payload if the client does
  the sorting. (Moving it server-side WOULD need v7, and would also make the
  email's own sort dead code; don't.)
- **Reconcile the CSV** (`script-11-qcd-boot.html:812-821`): it rebuilds from
  `data.depts` and today ignores the float, so screen and CSV already differ.
  Bring it to the same order.
- Rows WITHIN a section stay in configured queue order, both sides. Don't sort
  them.
- Ride-along worth fixing while in there: the email's alert/preheader offender
  list sorts violations-then-pct (`QueueReportEmail.gs:603`), the REVERSE
  priority of its own table. One of the two is wrong; make them agree.
- Pins: `queue-report.test.js:194` pins the email's worst-first; add the app's.

**Size.** S. **Deploy.** dashboard.

### 6b. Overview chart: answered call volume — DONE

**Owner decision: plain per-dept counts overlay**, consistent with the
existing `abandonedCalls` metric. The busiest queue dominating is the true
picture, not a defect.

The work is small because the number is already computed: `ovDeptChartSeries_`
(`CompanyOverview.gs:163`) reads a per-day `{rung, answered}` map and emits
only the RATE. Four pieces: one series line in that shared builder (feeds the
90-day chart AND the YTD fetch), one payload field beside
`trendChartAbandoned`, one `OV_CHART_METRICS_` entry
(`script-3-overview.html:1422`), one tab button (`dashboard.html:235-239`).

**Cache:** bump `companyOverview:v21` → v22 (INV-30) — the payload shape
changes and the 6 h TTL makes a stale blob sticky.

**Size.** S. **Deploy.** dashboard.

### 6c. Outbound report — RELEASE, not build — CODE DONE, RELEASE PENDING

The report is fully shipped (server, client, sheet fallback, tests, vetting
instrument) and **admin-only behind a hard-coded gate** with the menu item
hidden. Of the original five phases, only **phase 4, the manager un-gate, was
never done**. So "enhancing Outbound" is a release runbook:

1. `backfillOutboundCalls` (recommended first).
2. `runOutboundVettingCheck` — live two-path parity of the abandon population
   vs the Inbound report + per-sample verdict re-verification.
3. On a CLEAN `ok parity` only: remove the admin throw
   (`OutboundReport.gs:85-86`) and un-hide `#outbound-report-btn`
   (`dashboard.html:89-91`). *(Superseded by G3, 2026-10-08: the modal and its
   menu item are retired; the release surfaces are now the My Department
   switch and the two Insights folds -- Operator State #63 step 4.)* **Never un-gate on INCONCLUSIVE / FAILED /
   MISMATCH** — a zero-abandon window is inconclusive by construction.
4. Add the ci:ui driver visit + a regression scenario in the same change.

~~**This runbook currently lives only in `.cycle/STATE.md`**~~ **DONE: it is
Operator State #63**, with the verdict contract spelled out (INCONCLUSIVE is
not a pass) and the two-file release named as one commit.
**Also done (2026-09-15), so the release is a flag flip over tested ground:**
the gate is a named switch `OUTBOUND_VETTING_GATE_` whose two halves
cross-file-pins keeps together; the latent per-dept manager path is now
BEHAVIOURALLY pinned with the switch flipped (it had been unreachable dead
code since it was written); and the modal joined `drive-admin.js`, so it is
rendered-gate covered BEFORE the release rather than after.

**Do NOT revive:** per-dept company cards for Outbound were considered,
deferred, then RULED OUT (crossover agents hold multiple roster homes); the
rejection is a contract in three places incl. the render site. Needs a fresh
ruling.
**Per-dept CALLBACK table — SHIPPED 2026-09-28 (CB-1, `outboundReport:v5`, S48).** A different question from
per-dept AGENT cards: an abandoned call has an unambiguous dept (its entry
queue), a crossover agent does not, so the ruling above does not reach it.
The owner approved planning it on 2026-09-15 — full design in
[`docs/outbound-callback-dept-plan.md`](outbound-callback-dept-plan.md),
together with the OUTBOUND ANSWER-QUALITY work it depends on.
**2026-09-23: the answer-quality half is CONCLUDED, and the table is
UNBLOCKED.** 53 owner labels showed no stored field separates a person from a
voicemail greeting or a phone menu, so no classifier will be built; the
reporting instead DEFINES "Connected" everywhere and calls the callback tile
("Callbacks connected") an upper bound on callers reached, with no audit
figure on any surface (plan: "GROUND TRUTH round 2"; Operator State #71). The
table ranks by called-back, so it does not need a classifier. **It was the
owner-confirmed next piece of work (2026-09-23) and has shipped (CB-1, above)**
-- built from the plan's Part 1 + sequence step 5. The history
below is the record of how that was established.
**Do the answer-quality half first -- but it is BLOCKED as of 2026-09-18,
not merely queued.** Both probes ran live and both returned INCONCLUSIVE, for
two different reasons recorded in full under "Step 1 RESULTS" in
[`docs/outbound-callback-dept-plan.md`](outbound-callback-dept-plan.md):
(1) `probeOutboundAnswerQuality` missed the 8% share gate at 7.7% on a real
31 s timeout (ratio 9.16), and the mass is MULTI-MODAL across 20-32 s (~22%
of connects in total), so **no re-run clears it -- it needs a band-summing
probe rather than a one-peak one**; the min-talk half DID measure at 20 s.
(2) `probeOutboundInstantConnects` could not verdict at all -- zero usable
external legs in 600 sampled rows. **FIXED 2026-09-18, and the fix came with
the answer.** `probeOutboundJourneyShape()` measured the cause. Its
FIRST run (09-18) showed no masked name shape at all (`extNumber: 0`,
`extCaller: 0`, `initials: 0`) and that reading was taken as structural; it
was era-bound. The second run (09-21) showed `initials: 300`. The rule is
ERA-dependent, because `icBuildJourney_` names from CALLEE_NAME, which an
outbound dial leaves blank: masked initials since P-11 (2026-09-17),
`(unknown)` before it. `obInstantDerivedRing_` prefers the
masked leg and keeps the first-`unknown` rule as the pre-P-11 fallback -- the
one-arm version read the wrong leg on post-P-11 rows and flipped the verdict
for a day. **CLOSED 2026-09-21 post-deploy by
`probeOutboundInstantConnects` itself** (not by inference from the shape run):
`carrier-instant` over 66,042 connected single-attempt calls, 26,804 instant
(40.6%), with `noExternalLeg: 0` on both sampled groups. The marker reads a
median 1 s at a **0%** real-ring share on the instant group against 27 s at
**100%** on the rung control, and all three supporting cuts agree -- talk
medians FALL as ring rises (105 / 65 / 36 s), the share is flat on all 19
business days, and it is spread across 168 agents. So **the instant connects
are genuine, `ring_seconds` is truthful, and the classifier must EXCLUDE them
and DISCLOSE the ~59% reachable remainder**; the talk-profile hypothesis was
right all along and the derived ring does not overrule it. Operator State #65
carries the numbers and the low-volume trap in the concentration list.
Only the band-gate half of (1) still blocks the parameter work below. `connected` counts a voicemail pickup
as a reached caller (the far end genuinely answers, so every condition the
flag tests is met), which the six-point round promoted into the "Actually
reached" tile. A single scope-level rate carries that over-count as a
constant; a dept COMPARISON turns it into a ranking that is wrong by
different amounts per dept. **Owner rulings 2026-09-15 (all three closed), plus the OPERATING MODEL that
settles the design:** rank by called-back; sub-queues follow
`queuesForDept_`; separate by the dept's agents. The clarification that made
the third one buildable -- **depts are RESPONSIBLE for their own callbacks,
and an agent from another dept who takes the customer's call EMAILS the
owning dept to make it** -- means the own-dept rate is a strict subset of its
own denominator, so the ">100% is not a rate" objection an earlier draft
raised is WITHDRAWN. Row shape is own / another dept / not called back
(summing to trackable abandons), ranked on the own-dept column; the full
per-dialing-dept matrix is a row EXPAND, since the operating model predicts
the off-diagonal is rare and therefore a SIGNAL (a skipped handoff, or a
queue mapped to the wrong dept). Ranked on the own-dept column (confirmed), and
**time-to-callback is measured from the ABANDON by ruling** -- the customer's
clock, where internal handoff time counts as part of the company's response
rather than an exemption from it. Do not try to net the handoff out.

~~**Observed gap, uncommitted:** Outbound has CSV but no `sendOutboundReportEmail`~~
**SHIPPED 2026-09-15** in the owner's six-point round (block 193), along with
four data cuts: the connected-callback rate promoted to a tile, the
time-to-callback distribution, the unconnected ring split, and callback rate
by abandon hour. `outboundReport:v2` -> `v3`. **Point 1 of that list ("release
it") is the operator gate above and is still pending**; the per-dept CALLBACK
table raised alongside it has since SHIPPED (CB-1, 2026-09-28; see below).

**Size.** S (code) + operator vetting. **Deploy.** dashboard.

### 6d. Agent-day interaction view ("what did agent X do on day Y") — DONE

**The 14-day assumption is WRONG and should not shape the design.** 14 days is
the `Call_Legs_*` day-sheet prune — the REBUILD horizon (Operator State #43),
not the read horizon. Per-call rows are captured out of Raw Data daily into
Neon tables that nothing prunes for 400 days.

**Owner decision (2026-09-14): 90 days exact, then degrade. No capture-column
schema change.** Accepted cost: past 90 days the view shows who the call RANG
FIRST rather than every agent who touched it, and that window can never be
recovered later.

Three tiers, disclose the boundary the way the codebase already does
(`meta.coverageStart` + `coverageNoteUpsert_`, and the
`before-capture`/`date-gap`/`not-captured` reason codes):

| Horizon | Source | Fidelity |
|---|---|---|
| 0–90 days | `inbound_calls.journey` + `outbound_calls` | full leg-by-leg, every agent who touched the call |
| 90–400 days | same rows, `journey` NULLed by the prune | scalars + `first_agent`; outbound stays exact (`agent_name` is a real column) |
| 400 days – 13 months | DQE `K-AC` / `AF` slot timestamps | MISSED rings only |

- **Backbone:** `outbound_calls` (easy half — `agent_name`/`agent_ext` are
  first-class columns) + `inbound_calls` (hard half — no `answered_by`; the
  agent set lives in `journey`). Query one day at a time on the
  `(call_date, …)` PK, one `json_agg` round trip per section.
- **Reuse is high:** `callerLookupShapeCall_` / `...Outbound_` are
  hash-agnostic row shapers, and the `cl*` card renderers
  (`script-10-escalations.html:1322-1500`) are already reused by the dept
  call-path overlay. `getCallJourney` is the row-level drill.
  **Closest precedent is not Caller Lookup but `AgentHome.gs::ahWaitJoin_`**,
  which already matches journey legs by agent name for a window.
- **Auth:** resolve the agent to a dept SERVER-side from the roster
  (`buildDeptsByAgent_`), then run the existing dept gate. Never trust a
  client dept. Use the ROSTER dept, never `outbound_calls.department` (the
  raw CDR org label matches no dashboard header here). Crossover agents have
  two homes — a manager sees the agent only if on THEIR roster; unrostered
  names stay admin-only. This surface exposes ANSWERED calls, which the
  existing `callIdInDeptMissedReport_` entitlement does not cover, so it needs
  its own server-derived gate rather than reusing that one.
- **PHI:** never store/log/cache/return a raw number (hash in memory, bind as
  a param, responses NOT cached — the Caller Lookup model); phone-shaped names
  are already dropped at capture; `ib_list_*`/`ob_list_*` external names are
  initials-only for post-IMP-12 dates and RAW before, so don't render them
  unmasked; cache keys hash the agent name (INV-36); log
  `logReportUsage_` + a LABELLED `neonNoteEgress_`.
- Day header totals come from `direct_call_history` / `call_history_dept`
  (agent-day aggregates, unpruned, always reconcile) — never as the per-call
  list.

**Size.** L. **Deploy.** dashboard.
**SHIPPED 2026-09-15** as `AgentDay.gs` + the `#/report/agent-day` modal (client
beside the `cl*` renderers in script-10). Built as designed above, with two
deliberate departures worth knowing: the day HEADER reads the DQE agent-day row
through the DAL rather than `direct_call_history` / `call_history_dept` — same
"an aggregate that does not degrade" intent, and it additionally reconciles
with My Department by construction; and the tier is decided by WHAT CAME BACK
rather than by the calendar, since the prune is flag-gated and tunable. Full
design notes now live in `docs/per-call-capture.md`; walk S47.

## Callback episodes + direct lines (owner, 2026-10-09)

**Why.** The report was built for customers who say they called a person's
direct line again and again and nobody called back. Measured against live
Neon on 2026-10-09, the shipped callback figures could not answer that:

- **The headline was mostly phone-menu hang-ups.** Of the company's trackable
  abandons over 2026-09-09..10-08, 2,947 hung up in the phone menu before
  reaching a queue (62% inside 20 s) and 753 hung up while a person's line
  rang; only ~370 were queue abandons. All of them sat in the Overview's "Not
  mapped to a department" row (653 of the 7-day 709), and the "% called back
  by the owning department" headline divided by all of them.
- **"Called back by anyone" is close to a coincidence baseline.** 39% of the
  phone-menu hang-ups -- calls no agent ever saw -- still got an outbound call
  within 3 days. CSR's queue abandons were "called back" 36% of the time,
  Sales' 48%. Counting any dialer mostly measures routine contact.
- **Agent names are not the problem.** The first dialers on mapped-queue
  abandons are stored in the roster's own spelling, e.g.
  `Roman (Robin) Paulose`.
- **The direct-line population is invisible.** Calls that rang a person's
  line first, 30 days: 2,968 answered, **4,011 missed**, 906 + 17 abandoned.
  Only `abandoned` enters the callback figures. A missed call has no talk on
  any leg, and its last leg is the person, so voicemail, ring-out and a
  hang-up while ringing are indistinguishable.
  `Sales Voicemails` (204 calls) is the ONE voicemail box in the raw data, an
  account the Sales team created on purpose. It is the exception, not a
  pattern.
- **The Direct report** counts answered / missed-free / missed-busy per
  employee per day, with no caller identity and no per-call rows. It cannot
  carry a callback rate. The per-call `inbound_calls` table can.

**Owner rulings (2026-10-09).**
1. Phone-menu hang-ups are out of the callback rate. They are shown as a
   labelled context count.
2. Own team and another team are both visible, clearly separated and labelled.
   For direct lines the same rule applies to work hours vs after hours.
3. A repeat unreturned caller is 2+ unanswered attempts within 3 days and no
   callback.
4. Repeat attempts count as **contact episodes** (below). Counting every
   abandon is punitive; counting unique callers is too generous.
5. The team-aware refinement applies: a callback by team T is credited to T's
   own open episode for that caller before it can count for anyone else.

### The episode rules (shared by CE-1 and CE-3)

One episode is one caller trying to reach one TEAM. A queue abandon's team is
the department whose OWN queue list holds its entry queue
(`inboundQueuesForDept_(d, {includeChildren:false})`). A queue mapped to no
department belongs to the unmapped team ''.

- **Opens** on an unanswered attempt.
- **Joins:** a later unanswered attempt from the same caller to the same team
  joins it while it is open and within `OUTBOUND_CALLBACK_WINDOW_DAYS` (3) of
  the previous attempt's date.
- **Closes**, at the first of:
  - **own team:** a dial to the caller by a member of the team's family
    (the team, its one-level parent, its one-level children -- the rule the
    per-dept table already used);
  - **got through:** an answered inbound call from the caller on one of the
    family's queues.
- **A dial from another team does NOT close it.** It may be unrelated.
- **Outcome**, in precedence order: `own` > `gotThrough` > `other` (an
  unconsumed other-team dial inside the window) > `pending` (deadline after
  the LOADED calls -- `min(per-call data date, yesterday)`; B1/PC-2 replaced
  "deadline >= today", which turned an ingest lag into "not called back") > `none`.
- **Window edges (B1/PC-1, broad-scan 2026-10-12):** an in-window attempt that
  continues an episode opened before the window joins it and is NOT this
  window's episode (one window of lookback is exact); an attempt after the
  window joins an open episode but never opens one. One-day views add up.
  - The five partition the episodes:
    `own + gotThrough + other + pending + none === episodes`.
  - A dial is CONSUMED when it closes its own team's open episode for that
    caller; a consumed dial is never "another team" for anyone (ruling 5).
- **Delay** runs from the episode's FIRST attempt, the customer's actual wait.
- **Attempts per episode** are reported beside the rate.
- An unconnected own-team dial still closes the episode as called back (the
  agent did their part). Phone tag shows as a low connected rate, never as a
  failure.

The engine is ONE pure function fed raw event rows. The Neon path and the
sheet fallback both build those rows and call it, so the two sources cannot
drift (the outbound-fallback parity suite keeps pinning that).

**Egress note.** The callback block now ships per-call rows instead of
aggregates: callers are integer keys, never hashes, and nothing leaves the
server. That is ~100-200 KB per 30-day window, up from a few KB, still on the
6 h cache tier. Re-check the Health page's Neon read volume (#47) a week after
deploy.

### CE-1 — callback rate on episodes (dashboard) — IMPLEMENTED 2026-10-09 (block 241)

- The engine + its SQL event fetch + the sheet-fallback adapter.
- **Scope:**
  - The episode population is QUEUE-REACHED trackable abandons.
  - Phone-menu hang-ups (no queue reached) and direct-line abandons are
    EXCLUDED and shown as labelled context counts in the company view.
  - `abandonedTotal` keeps its raw meaning, so `runOutboundVettingCheck`'s
    parity with the Inbound report still holds.
- **Surfaces:** every one of them moves to the episode figures:
  - the Insights Callbacks fold: tiles, delay strip, daily chart, hour strip;
  - the Overview Callbacks-by-department table and headline;
  - the report email and the not-called-back list. The list becomes the
    attempts of episodes ending `none` / `pending`, so it agrees with the
    tiles by construction.
- **The headline is "called back by own team"**, computed over mapped queues
  only. "Contacted by another team (may be unrelated)" and "caller got
  through" are separate figures, never folded in.
- **Version + pins:** cache prefix bump (`outboundReport:v8`); harness fixture
  + drive-callbacks / drive-cbdept updated.

### CE-2 — drill lists (dashboard) — IMPLEMENTED 2026-10-09 (block 242)

- **A "called back" list:** dialer, team, delay, connected, and a "↳ path" into
  the outbound call (`getCallJourney` already serves outbound).
- **On the not-called-back list:**
  - the call id is visible with a copy button (the phone provider's portal
    shows the number, which the dashboard never stores), plus the dialed line;
  - each row is marked "still inside the window" / "missed";
  - each row is tagged "caller got through later" / "called back after day 3"
    (tags only; the rate does not move).

### CE-3 — direct-line callbacks (dashboard) — IMPLEMENTED 2026-10-09 (block 243)

- **Population:** external calls whose first leg rang a PERSON (`entry_queue`
  empty, `first_agent` set) and that nobody answered -- `missed` and
  `abandoned`.
- **Ownership:** the team is the line owner's roster department, and the person
  is credited separately (by them / by their team / by anyone).
  `Sales Voicemails` is attributed to Sales and flagged as voicemail by
  name; no general shared-mailbox mapping (owner: it is the only one).
- **Hours:** work hours and after hours are shown as separate, labelled
  figures.
- **Repeat-unreturned-callers list:** episodes with 2+ attempts ending
  `none`, with attempts, lines tried, first/last attempt and call ids.
- **Misdials (owner, 2026-10-09 -- block 244):** a ring to the line owner
  under 8 s (the outbound brief-ring line) is counted and left out of the
  rates; a call with no ring length stays in. The ring is captured at import
  (`inbound_calls.first_ring_seconds`); rows captured before the deploy get it
  from the one-off `backfillFirstRingFromJourney()` (block 245), which derives
  it from the stored journey.
- **Sheet backup (owner, 2026-10-09 -- block 244):** the Inbound Calls export
  gained First Agent / First Ring Sec, and the direct-line figures fall back
  to the two export tabs when Neon is unreachable.
- **Not now (owner, 2026-10-09):** a per-department direct-line table on the
  Overview.
- **As built:** lazy and separately cached (`outboundDirect:v2`), Neon first,
  after hours = outside 06:30-15:00 PST or a weekend / company holiday, own-team
  callbacks split "by the person" (a line the caller tried) / "by their team";
  the block sits in the Insights Callbacks fold AND the Overview's Callbacks
  by department (company view). S60 is the walk.

## Owner round 2026-11-06 — the agent panel's Direct tab (ADT-1 + ADT-2 IMPLEMENTED; dashboard + cdr-import)

The owner's screenshot (2026-11-06): an agent's row expanded on My Department,
Direct calls tab. Both items are admin-only (the Direct tab is). ADT-1 shipped
alone (dashboard CSS); ADT-2 needs a cdr-import push too, for the busy-with
field.

### ADT-1 — the list's header row sits in the middle of the table (bug, S) — IMPLEMENTED 2026-11-06 (block 259-adt1)

**Cause (found 2026-11-06).** AC-1 made the Agent Call Metrics header stick
under the dept controls: `#dept-page .agents thead th { top: var(--dept-sticky-h, 84px); }`
(styles.html, the `@media (min-width: 1200px)` block). The agent panel's call
lists are tables INSIDE the `.agents` table, so the descendant selector also
matches their `thead th`; and those lists scroll in their own box, so their
header sticks 84 px BELOW the top of that box -- the middle of the visible rows.
The Inbound and Outbound tabs share the shape, so they are affected too;
the Direct tab simply has the most rows.
**Fix.** Scope AC-1's rule to the outer table's own header
(`#dept-page .agents > thead > tr > th`) or reset it inside the panel
(`#dept-page .agents .ap thead th { top: 0; }`); keep the panel lists' header
sticky at the top of their own scroll box. **Pin:** a drive-agentpanel
assertion -- scroll the Direct list, the header's top equals the list box's top
(and the same for Inbound / Outbound); a source pin that the AC-1 rule cannot
reach a nested table.

### ADT-2 — a summary block on the Direct tab, like Inbound and Outbound's (M) — IMPLEMENTED 2026-11-06 (block 259-adt2)

Everything below is already in the day's `direct_calls` rows the tab loads
(direction, side, outcome incl. missed while free / while on another call,
ring and talk seconds, the colleague's name, and since DID-1 `via`), so it is
computed from those rows: no new Neon read, no capture change.
- **Calls to their line** -- a split bar of answered / missed while free /
  missed while busy (the outcome is already `missed_busy` when they were on
  another call), the answer rate when free, average ring before answer;
  split from colleagues vs outside callers, and the outside callers by their
  direct line / a main line (DID-2's rule).
- **Calls from their line** -- to colleagues connected / not, with the calls
  to outside numbers as a small line (DO-1's rule: the Outbound tab counts
  those).
- **Colleagues** -- who they called and who called them, per colleague: calls
  each way and connected / answered, sorted by total, top 5 with "show all"
  (the "from the agent to a colleague and vice versa" ask).
- **Talk time** -- total and average, inbound and outbound.
- **Work hours vs after hours** -- one line, since the list carries both.
Built with the shared split-bar renderers the other tabs use, so the three tabs
read alike. **Pins:** a pure summary builder in AgentDay.gs with a unit test
(the counts equal the list's rows), and a drive-agentpanel assertion that the
block's figures equal the rows below it. **Owner ruling (2026-11-06): a call
"missed while on another call" names who that other call was with** -- the
colleague by name, or "an outside caller" / "an outside number" (never a
number). The capture's busy test already finds the overlapping call
(`busyBlocker`); it now has to return it, so this needs a new `direct_calls`
field (e.g. `busy_with`, the other call's id and counterpart label) written by
cdr-import -- not retroactive past the held days (`rebuildDirectCallHeldDates()`).

## Broad scan 2026-10-12 — the batch plan

The scan's full report (findings, ratings, Stage 3) is in the session record;
this is the sequence. IDs are the scan's. Sizes: S < 2 h, M ½–2 days.

| Batch | Theme | Items | Status |
|---|---|---|---|
| 1 | Callback correctness before 6c | PC-1 window edges · PC-2 pending vs loaded calls · PC-3 manager callback-path entitlement · PC-5 unmapped flag · DATA-3 roster hash on `outboundReport` | IMPLEMENTED (block 246) |
| 2 | Green-while-broken + backup integrity | ENG-10 backup folder re-point · ENG-11 scrub queue stall · ENG-12 scrub lock · ENG-2 DQE-silence stays bad · ENG-1 DEFERRED ages out · ENG-13 freshness banner vs backfills | IMPLEMENTED (block 247) |
| 3 | Client correctness | CL-1 stale latest date · CL-9 export button lockout · CL-2 agent-panel day race · CL-10..15, CL-3..5 | IMPLEMENTED (block 248) |
| 3b | One Outbound home on My Department | **UX-1** (owner 2026-10-12): Outbound summary + Callbacks (+ Direct lines) move under the outbound agent table; the summary drops its duplicate agent table and labels its own-group count | IMPLEMENTED (block 249) |
| 4 | Fallback tabs + bulk-path signals | TOOL-1 changed-date re-export · PIPE-2 bulk gap row · TOOL-2 (owner: skip Neon-down only) · TOOL-3/4 · PIPE-4 re-attach (owner) · PIPE-6 | IMPLEMENTED (block 250) |
| 5 | Config, access + cache dimensions | CFG-1 parent-map row rule · PC-4 orphan-rename collisions (owner: skip + warn) · DATA-1/2/4/5/10 · SEC-3/4/5 · ENG-8 | IMPLEMENTED (block 251) |
| 6 | Engine robustness (low) | ENG-3/4/5/6/7/9/14 | IMPLEMENTED (block 252) |
| 7 | Pipeline data rules | PIPE-1 authoritative bulk mirrors · PIPE-3 tab-date check · PIPE-5 (+ the Batch 6 follow-ons) | IMPLEMENTED (block 253) |
| 8 | Repair, per-call + drill edges | PIPE-9..15 · TOOL-5 | IMPLEMENTED (block 254) |
| 9 | Agent app + a11y | UI-1/2 · CL-6/7/8 · **SEC-4 follow-on** (owner 2026-10-12): say on the agent app when the wait-join ceiling (`AH_WAIT_JOIN_MAX_ROWS_`, 3000 rows) cut off older rings -- carry `join.truncated` into the payload and render a note -- instead of older rings silently showing the time only | IMPLEMENTED (block 256) |
| 10 | Cache anchors + combined-view perf | DATA-6/7/8 | IMPLEMENTED (block 257) |
| 11 | Docs, deploy, code health | DOC-1..7 · DEP-1/2 · SEC-7 · TOOL-6 · DATA-9 · **PIPE-7** (owner 2026-10-13, option A): when the import short-circuits a date as "already in history", check Neon for that date's `inbound_calls` / `outbound_calls` rows and, if there are none, run the per-call backfill for that one date -- a daily run killed between the sheet writes and the per-call capture currently never captures that day automatically (cdr-import `processNewImport` / the catch-up) | IMPLEMENTED (block 258) |

**Deferred (owner rulings):** SEC-1 (IR/Insights floater rule) · SEC-2 (Agent
Day outbound for managers -- the open "call ids at 6c" question) · SEC-6
(accepted) · PIPE-8 (operator: Operator State #8).

**UX-2 RULED (owner 2026-10-13, option A on all three) -- BUILT 2026-10-13 as an admin trial (thresholds below).** The
Insights ranked brief + one-line sections (Agents the only section open):
1. **Urgency rule** -- colour a row ONLY where a standard already exists: the
   top line against the dept answer target + its amber band
   (`getAnswerStandardFor_`; default 80/10, CSR 92/2), Queue health against
   `ABANDON_STANDARD_PCT` (4.00%+ over the window = red; under 4% with 4+
   violation days = amber, 1-3 = a lighter green since owner 2026-10-28), Agents against the cards' behind-team tier
   (`INS_PEER_GAP_PTS` 5, `INS_MIN_VOL` 5; behind AND slipping = red, behind
   or slipping-while-on-par = amber). Callbacks, Team detail and the 12-month
   trend stay grey until a standard exists. Tie order Queue -> Agents ->
   Callbacks -> Team detail -> Trend; on a >7-day window mismatch the Agents
   row drops "slipping" (amber at most) -- SUPERSEDED by MD1 (2026-11-20):
   "slipping" is gone from every surface, the Agents row is amber when anyone
   is behind and green otherwise; a row the viewer cannot see is
   omitted, a config gap is a grey row; every row carries its word label.
2. **Visibility** -- admins first (`data-admin-only`, so View-as hides it)
   for ~2 weeks, then release to managers.
3. **Colours** -- red = `--warn`; amber = a NEW caution token (the `--stale`
   amber under its own name, defined at all five token sites).
Options sheet: the "UX-2 Insights Brief: Decisions" doc (owner's artifacts).
**Thresholds for the three rows that had no standard (owner 2026-10-13, from
the first `probeBriefThresholds` run, Operator State #76):**
- **Share of answered** -- stays GREY. One standard deviation flags 1-6 agents
  every month; two cannot fire in a 5-agent team (the most is 2.0) and fired
  7 of 12 months in Billing; answered-per-day-worked varies 45-70% within most
  teams (CSR 24.5%), more roles than effort. Revisit for CSR alone if wanted.
- **Queue wait** -- AMBER when a queue's window avg answer is 1.5x or more of
  its OWN median over the 3 whole months before the window, judged only at
  5+ calls per active day; no red (the 4% abandon rule is the red); longest
  wait is information only. Never against the company average: volume vs avg
  answer r = -0.57, vs longest wait r = +0.53. (`insQueueWaitVerdict_`.)
- **12-month trend** -- the latest WHOLE month vs the average of the 3 before
  it: RED at 12+ points down, AMBER at 8-12 down, GREEN at 8+ up (8 down =
  14% of month-changes, 12 = 8%). The trend chart shades each monthly answer-
  rate point: neutral within 2 points, full colour at 15 (pooled p95).
- **Top line (option 1)** -- the owner sets PER-DEPARTMENT answer targets in
  Alerts -> Answer targets (Operator State #37); under the default 80/10 most
  depts read red every month, likely an artefact of ring-all routing under the
  `rung` formula. No code change.
- Callbacks, outbound connect %, ATT and missed-call counts: no threshold for
  now (owner).
**Built:** `insRenderBrief_` + the pure rules in script-8-insights.html, the
`--caution` token, the Agents fold first and open, one-line fold heads,
`queueHealth.perQueue[].wait` (insights:v25). Release to managers = drop
`data-admin-only` from `#ins-brief` and the admin check in `insRenderBrief_`
+ the trend shading, then walk S61. Pinned by `insights-brief.test.js` and
drive-smoke's UX-2 checks.

**On a wide release, the bottom Insights region should go -- CAREFULLY
(owner 2026-10-21; checked, not done).** With the accordion active
(`insBriefActive_`) all six sections (`INS_BRIEF_TARGET_`) move up into
`#ins-brief`. What stays in `#dept-insights-region` is a shell: the region
summary, the results header (title, dept pill, date pill, "Comparison &
agents"), the compare + "Showing:" lines, the notes, the Team insights
sentences, and an orphan "Team" zone label (dashboard.html, `.ds-zone` before
the hidden rollup row). It is NOT dead: these still depend on it, so each
needs a new home or a ruling before the markup goes:
- **The region's `open` state.** The sync, the page ensure and the dept
  Refresh re-run read `insReportLive_()` (open region OR the admin brief;
  fixed 2026-10-21 -- a collapsed region used to freeze the brief on the old
  window). With the region gone it reduces to "the report is live".
- **The edit popover** (`#ins-edit-selection-btn`) is the only UI for the
  comparison mode, a custom prior range (S19) and the agent selection (S37).
- **The context lines:** the compare line (which prior window), "Showing:",
  and the dept pill (load-bearing for parent depts: the table above is
  combined, Insights runs ONE dept -- M3).
- **Notes the brief does not carry:** the INV-35 length-mismatch warning (S18),
  the small-sample note, the needs-attention chips, the Team insights
  sentences (`#ins-team-insights`), the first-run intro card, and
  `#ins-results-status` (run errors, e.g. the cross-dept refusal).
- **The loading pane and the failure / empty-roster fallback form**
  (`insShowForm`, `launcherShowLoading_` on `insights-form`/`insights-results`).
- **Exports.** Copy image (`insBuildCanvas_`) captures `#insights-results`
  and Print (`body.ins-printing`) shows only `#dept-insights-region`; since
  2026-10-21 both put the brief's sections back home for the export
  (`insBriefHomeIn_` in the clone, `insBriefUnmountAll_` around the print).
  Without the region they need a new capture root.
- **Entry points:** `#/report/insights` deep links, the quick-start chips
  (`launcherOpenInsights_`), `deptInsightsOpen_`'s scroll, the tour's My
  Department step text ("Scroll to the bottom for the Insights section",
  script-10-escalations), the admin A/B remote (`#ins-ab-panel`, inside
  `#insights-page`), the print CSS, and the drivers that open the region
  (drive-smoke, drive-outbound-e -- grep `dept-insights-region`).
- **View-as and managers** keep the home layout until the release, so a
  removal is the release commit itself, never before it.

## Rulings round — the 2026-10-01 scan's deferred items (owner, 2026-10-02)

Nine items were held for an owner ruling. The rulings, and the batches they
became. Sizes: S < 1 h, M 2-4 h.

| Item | Ruling | What it means |
|---|---|---|
| DX-11 | Provider timestamps are Pacific LOCAL (a test call during DST showed a 2 h gap) | The fixed +2 h shift is correct; `conventions.md`'s CDT column is the doc bug. No data change. |
| QO-2 | A violation is **4.00% or more** | The pipeline's two writers move from `>` to `>=`; the dashboard and email already use `>=`. |
| AC-2 | Option B | "Email to agent": the server enforces one agent and writes the key figures from its own data; the image becomes a supplement. |
| ESC-D8 | Option C | A permanent delete also scrubs the escalation out of existing backups. |
| PC-12 | Option A | The parent dept's Outbound agent table includes its sub-queue rosters, grouped per dept. |
| CL-20 | Option A | Accepted while one person edits config; revisit if a second admin starts. |
| CL-23 | Option B | Browser back/forward via `google.script.history`. |
| CH-4 | Split selectively (see Batch 15) | |
| LEG-2 | Option B | Leave the frozen legacy spreadsheet; decommission it. |

### Batch 13 — data rules (cdr-import + cdr-report + dashboard) — IMPLEMENTED 2026-10-02 (block 226; the repair is dated from 2026-08-01 per the owner)
- **QO-2 (M).** `>=` in both `autoImport.js` writers (daily + bulk), compared
  in INTEGERS (`abnd * 25 >= total`) so float rounding can never decide a
  boundary row; pin both writers. History: a date-gated repair (preview +
  apply, the 1b snapshot and CRT-7 re-verify rules) that re-flags ONLY rows
  whose stored counts are exactly 4.00% and whose date is on/after the
  0.05 -> 0.04 switch -- the 5% era keeps its meaning -- then re-mirrors those
  dates' `qcd_history.violations` and bumps `qcdAll` so cached reports move.
  The owner dated the 4% rule to August 2026, so the repair starts 2026-08-01.
- **DX-11 (S).** Fix the CDT column in `conventions.md` to say the source is
  Pacific local time, so the shift is a constant 2 h all year.
- **PC-12 (S-M).** Outbound roster attribution accepts the parent's
  one-level sub-queue rosters (the INV-38 set), grouped per dept like My
  Department's combined view; `outboundReport` version bump.
- **AC-2 (M).** Server-side: refuse a request naming more than one agent;
  compute the agent's headline figures with the IR builder and put them in the
  email text; the client PNG stays an attachment only.

### Batch 14 — escalations + navigation (dashboard) — IMPLEMENTED 2026-10-02 (block 227; S54 two-browser walk before release)
- **ESC-D8 (M).** After a delete's Neon transaction commits, rewrite every
  `escalations-*.jsonl` snapshot and every `escalation_activity` month (and
  tail) file without that id, through the existing store adapter (Drive or the
  Sheets fallback). Best-effort and outside the lock: a failed scrub queues
  the id and the next backup run retries it; a pending scrub shows on the
  Health page. Restore also skips queued ids.
- **CL-23 (M).** Push a history entry on page/route change
  (`google.script.history.push`) and route on back/forward
  (`setChangeHandler`). The router's own note records "spotty browser
  behavior" with this API, so the ui-harness gets a mock + driver check AND
  the owner walks it in two real browsers before release.

### Batch 15 — CH-4, selective split (dashboard) — IMPLEMENTED 2026-10-02 (block 228; pinned by tests/unit/ch4-split-snapshot.test.js)
Split only where the parts are independent and the file changes often:
`getSystemHealth` (977 lines, 17 commits since August -- a list of
independent Health rows) and `getCompanyOverview` (703 lines, 13 commits).
Each goes behind a byte-identical payload snapshot taken BEFORE the split.
Explicitly NOT split: `buildDQEHistoricalData` (INV-16 duplicated, four
hand-mirrored rule sets pinned against it -- highest blast radius, lowest
churn) and the report compute cores (split when a change already touches them).

### LEG-2 — operator
Pick a decommission date for the legacy DQE Report spreadsheet. After it is
retired: delete `apps-script/dqe-report/`, its Subsystems entry and the
Frozen Subsystems note in CLAUDE.md, and the INV-22 entry (retire in place).

## Parallel track — the Neon storage decision (operator)

The free tier has been near its cap twice in a month (89% → reclaim → 84%).
The retention prune and the phones-write gate buy time; the per-call tables
grow with call volume. Decide once: **budget for the paid tier**, or **set
`NEON_RETENTION_*` horizons to what the free tier holds** and accept the
shorter history. Inputs: the per-table size query and the Health page's
retention row (Operator State #57 step 6).

~~Optional code (S, dashboard): a Health page **"Neon storage by table"** row
running `pg_total_relation_size` per table — one round trip, and the gauge
stops being a surprise.~~ **SHIPPED 2026-09-11 (block 189):** the `neon-storage`
row (`neonStorageByTable_` + the pure `neonStorageVerdict_`, NeonRetention.gs)
reads `pg_database_size` + every public table's total size in one round trip
on the Health page's shared connection, names the top 5, and is informational
until `NEON_STORAGE_CAP_MB` is set (warn at 80%). The hint carries the two
readings the operator needs: the Neon console figure includes history
retention the query cannot see (a FLOOR), and a DELETE never moves it (disk
returns only on TRUNCATE / VACUUM FULL). Operator State #57 (d). **Deploy:**
dashboard. The DECISION itself is still the operator's.

---

## Batch 5 — end the timezone split (gated; evaluate first)

The spreadsheet on `America/Mexico_City` and the scripts on `America/Chicago`
have produced four distinct incidents (INV-02 durations, F-8 serials, I2-9
ISO parse, R46 writes), and every new reader or writer must know two rules.
Moving the spreadsheet to Chicago removes the class instead of guarding it.

**Design spike first (no code): the inventory.** Every TZ-dependent site —
`Config.gs::TZ`, the `getSpreadsheetTimeZone()` callers (Data.gs ×5,
NeonRead.gs, Util.gs, MissedCallsReport.gs), `DASHBOARD_WORK_WINDOW` /
`pstToCSTStr` (PST-based, independent of this), INV-02 duration reads (the
phantom +36:36 is an LMT-epoch artifact of the two zones differing; it
disappears when they match, but `getDisplayValues` stays the discipline),
`parseDateForNeon`'s `new Date(s)` fallback, and every `formatDate` with an
explicit zone.

**Migration, if approved.** (1) 1b backups of all five sheets. (2) Change the
spreadsheet setting. Every date cell now DISPLAYS 01:00 of the same day in
summer (Mexico-midnight instants formatted in Chicago) — same calendar day in
both zones, so readers keep working through the window. (3) A generalized
re-anchor (nearest sheet midnight within ±3 h) over the five sheets makes
them whole serials again. (4) Census: CLEAN, no TZ-SPLIT (trivially, one
zone). (5) Duration spot-check: `getValue()` now agrees with the display.

**Gate.** Phase 2 live ≥ 2 weeks with quiet nightly rows, AND 1b shipped.
**Size.** L (spike S). **Deploy.** all three projects + the spreadsheet
setting, in one maintenance window outside the import.

---

## Deferred — Phase 3 binary-search span

Unchanged: needs a sorted-ness stamp every writer maintains plus a B-2-style
tripwire. Revisit only after Batch 5 has held.

---

## Follow-ons (ride along with the batch that touches the file)

- ~~`parseDateForNeon` reads a bare serial ("45726") as the year 45726; the
  census guards it, the resolver does not.~~ DONE in Batch 4 (the resolver
  refuses it; the census's own guard is gone).
- ~~`IndividualReport.gs` keeps its own `activeDays` beside `daysActive`.~~
  DONE 2026-11-09 (CLN-4: renamed `deptStats.deptActiveDays`; no client reads it).
- ~~`drive-smoke.js` never clicks the QCD period toggle, so Range renders on
  source pins only.~~ DONE with Batch 4 (four rendered checks per role).
- ~~The three REPORT modals (inbound / direct / outbound) have no rendered
  coverage (`DRIVER_MODAL_EXEMPT`).~~ STALE, cleared 2026-11-06 (EXC-2):
  drive-admin.js drives Inbound (SB-5) and Direct Calls (D1), Outbound became
  a My Department page (drive-callbacks / drive-deptoutbound), and
  drive-exceptions.js now opens the first two too. `DRIVER_MODAL_EXEMPT` is
  empty and a new cross-file pin fails on an exemption for a driven modal.
- ~~The census's per-instant memo.~~ DONE in Batch 4 (`hdScanOneSheet_`).
- ~~Carried: the qcd-report `delete` leak; `getDeptQueueExts_` reading A–D
  instead of C+D; the all-dept QCD budget being per-run.~~ DONE 2026-11-09
  (CLN-3 restore, CLN-1 C..D read, CLN-2 slowest-dept projection).
- ~~`obInstantDerivedRing_` is mis-keyed (2026-09-18, BLOCKS Part 2).~~ FIXED
  2026-09-21, and the 09-18 fix's REASONING was wrong: it read "no masked name
  shape exists in the blobs at all", which was true only of the era it
  sampled. P-11 shipped 2026-09-17 and made `icBuildJourney_` mask a
  CALLEE-external leg's CNAM to initials, so the two probe runs straddled a
  capture change -- the 09-18 run saw 0 `initials`, the 09-21 run 300. The
  reader now prefers the MASKED leg and keeps the first-`unknown` fallback for
  pre-P-11 rows; `carrier-instant` is confirmed on the post-P-11 answer key
  (rung 27 s / 100% talk, instant 1 s / 0%). Operator State #65 carries both
  runs and the lesson: a reader keyed on a journey NAME is keyed on a capture
  convention, so when a marker and its own recommending diagnostic disagree
  across two runs, check whether the capture moved before auditing either
  implementation.
- **Overview trend chart: the Company line is on the rate and time views only
  (2026-09-18; MD2 2026-11-20).** Delivered for `pct`, `abandonedPct` and, since
  MD2, `avgAnswer`; the two COUNT metrics deliberately have no
  `companyField`, because a company "answered calls" line just restates the
  visual sum of the dept lines. If one is ever wanted anyway, the server side
  is already there (`ovDeptChartSeries_` over the company daily maps) -- it is
  a registry entry plus the count-unit tooltip formatting.
- **The Company line is ADMIN-ONLY (INV-39), by owner-ruled precedent, not by
  request.** The ask did not say who should see it, and every other
  company-aggregate surface is admin-only, so it inherited that. Widening it
  to managers is one line in each of the two payloads (stop nesting it under
  `companyAggregate`; drop the `ovStripChartTrend_` gate) plus flipping the
  `drive-smoke.js` manager assertion -- but it is a data-visibility decision,
  so it needs an owner ruling first.
- **The journey does not carry the external leg's identity (2026-09-18).** The
  capture stores `t / name / kind / secs / talk / hold` and not DIRECTION or
  CALLEE, so the reader recovers the leg by proxy. Labelling a CALLEE-external
  leg `(external number)` when it has no CNAM would retire the proxy, but it
  is a WRITER change in a function INBOUND shares (the call-path drill and
  Caller Lookup render its journeys) and is forward-only, so history keeps the
  fallback regardless. → deliberate, with its own regression walk; unbatched.
- ~~**The answer-quality probe needs a BAND gate, not a peak gate
  (2026-09-18).**~~ DONE 2026-09-21: `obProbeRingBand_` is a SECOND detector
  behind the untouched spike detector, consulted only on the two multi-modal
  refusals (`spike-too-small` / `too-wide`), with a passing spike still
  winning. Building it surfaced the number that decides the work: a 13 s band
  carries the baseline traffic inside its own width, so the live band's
  **precision ceiling is ~69%** — roughly 31% of what a threshold there flags
  is a human who answered slowly. That is now a GATE (`band-impure`) and the
  ceiling travels beside the parameters. Two corrections came with it: the
  scan's "maximises excess, not mass" rationale was false at fixed width (the
  FLOOR and the new `no-trough` shoulder gate are what keep it off the human
  cluster), and the ceiling had to move OUT of the `suggested` block, which an
  operator copies key-for-key into Script Properties. Details in the plan's
  "BLOCKER 1 ADDRESSED".
- ~~**Ground truth before any parameter is set — Step 1b (owner ask,
  2026-09-21).**~~ SHIPPED 2026-09-21: `sampleOutboundCallsForReview()`,
  Operator State #71. A stratified, BLINDED sample (instant / human / in-band
  / above-band / never-connected, 12 per stratum) whose worksheet carries only
  the recording locator — token, date, time, agent — while ring and talk sit
  in a separate key the listener opens AFTER labelling. **Still OPEN, and it
  is the real gate: the listening itself.** Read stratum C; mostly voicemail
  validates the band and its precision ceiling becomes a disclosure, mixed
  means `ring_seconds` cannot carry this classifier here and Part 1 needs
  `connected` RELABELLED instead. **No parameter in this family should be set
  before those labels exist.** The PHI question resolved in the good direction
  — recordings are findable by agent + time, so no caller identity is emitted
  and the aggregates-only convention holds (pinned). **Streamlined 2026-09-22:**
  the worksheet is written into a standing review workbook (no paste out of a
  log), the key is a hidden tab only `scoreOutboundReviewSample()` reads, and
  that scorer does the join / tally / decision rule — testing the Wilson
  INTERVAL, not the point estimate, so 14 of 20 still refuses. Allocation is
  weighted toward stratum C, a failed control downgrades a validation, and all
  four outbound tools now anchor an unset window to `max(call_date)` capped at
  yesterday (the P16 rule).
- ~~**The ring method has a RECALL ceiling, and three decisions hang off it
  (2026-09-22, from owner-labelled calls).**~~ SUPERSEDED 2026-09-23: the
  labelling finished and the classifier was dropped (above), so the
  precedence ruling and `strict` are moot. A voicemail rang 8 s and a
  call-screening service connected fast then took a message, so a ring
  threshold can only ever see TIMEOUT voicemail; immediate voicemail, IVR and
  screening stay inside `reached`, the number managers act on. Open, in order:
  (1) **finish the labelling** -- A+B first, since that measures the ceiling
  regardless of C (Operator State #71); (2) **owner ruling on Step 3
  precedence** -- `voicemail-likely` (ring-only) and `brief` (talk-only)
  overlap for a short-message voicemail, and the model states no order; the
  natural answer is that `voicemail-likely` wins, but it is a decision about
  what the surface says; (3) **`strict` must not ship** while the recall
  ceiling is unmeasured -- `disclose` has to call `reached` an upper bound.
  Unbuilt and only needed if a population figure is wanted: per-band ROW
  COUNTS as weights, since the pooled sample rate is not a population rate.
- ~~**Re-derive the band share over the REACHABLE population; do not carry the
  22% forward (2026-09-21).**~~ MOOT 2026-09-23 (no classifier). That figure is over all connects, and #65
  established that 40.6% of them connect instantly and must be excluded from
  any ring-based classifier. Measure the band's share of the remainder rather
  than reasoning it out — whether instant rows can fall in a 20-32 s band at
  all is a property of the data.
- Escalations Phase 2's EXTERNAL WRITER is designed, unbuilt (H3, 2026-09):
  the review queue, the INSERT contract and the pending-review ping exist on
  this side; team-tools has no Neon connection and no writer. Building it is
  a team-tools change (its first PHI write outside its own stores + a Neon
  dependency + the `external_request` scope) -- an owner decision, not a
  ride-along. Until then `pending_review` rows come only from a hand INSERT.

## Process note

PRs opened from a commit by hand arrive with the title truncated at 70
characters and the commit body as the description. "Create PR" gets a written
title and description (verification, mutation results, operator steps) and
leaves the merge to the owner.
