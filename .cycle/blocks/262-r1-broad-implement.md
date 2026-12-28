---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (R1 is new capability; G1a corrects a defect that would only fire on RingCentral data)
New capabilities (G/ST): G1 part 1 = R1: G1a text call ids; G1b keep a raw export; G1c describe an export; G1m the read-only API check (added to R1 on 2026-12-28 after the owner got the Super Admin role)
Files modified: apps-script/cdr-import/{ringCentralExport.js (new), ringCentralApi.js (new), autoImport.js, NeonMirror.js, propRegistry.js, CDR Tools.js}, apps-script/cdr-report/neonbackfill.js, apps-script/department-dashboard/Util.gs, tests/unit/ringcentral-export.test.js (new), tests/README.md, CLAUDE.md, docs/{operator-state,regression-scenarios,ringcentral-migration-plan,architecture,next-steps}.md, .cycle/{STATE.md, blocks/262-cutover-plan.md, blocks/262-r1-broad-implement.md}

CHANGES:
G1a | Util.gs, NeonMirror.js, neonbackfill.js | the scientific-notation / decimal test applies only when the WHOLE cell is number-shaped, so "s-a78...4e4z1a..." is kept; every 8x8 coercion shape still reads as lost or recovered
G1b | ringCentralExport.js, autoImport.js, CDR Tools.js | "Keep this export (raw)…" files each finished day as a plain-text RC_Calls_<date> tab; refuses unreadable cells, a missing column and a call later than now (Central); a raw export under a Call_Legs name is refused by the source layout check, however few rows it has
G1c | ringCentralExport.js | "Describe this export (read-only)": call shapes with counts and one example's seconds, queue names recognized, company-side names not recognized; no number, call id or caller name
G1m | ringCentralApi.js, propRegistry.js | "Check API access (read-only)…": JWT sign-in, names / extensions vs roster and Dept Config, one day's Detailed call log as shapes, queue calls with no user on any leg, whether Analytics totals are readable; no write; credentials masked in every message; signs out

TEST RESULTS: passed -- 3,791 pass, 0 fail, 1 skipped; lint:gas clean; INV-16 guard and module-deps clean; ci:ui passed (19 asserting drivers); 10 of 10 bite checks on the new pins go red. S81 and the live halves need the owner: no RingCentral export or account is reachable from here, so the API requests are verified against the SDK's definitions and a stub only.
REGRESSION RISKS: a non-numeric AD/AE cell that merely contains "." or "e<digit>" used to read as lost and is now kept as text; no 8x8 value has that shape. The new layout refusal keys on Call Id + Hop Id + Date-Time headers together, which no 8x8 export has.
INVARIANTS AT RISK: None. INV-16 / the guarded sanitize copies are identical; INV-62 (no caller hash or number on a dashboard path) untouched: the new reports are in cdr-import and print none.
NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- Push cdr-import and cdr-report together (the paired id function), then deploy the dashboard | BLOCKS DEPLOY: N
- Create the RingCentral app + JWT and set RC_CLIENT_ID / RC_CLIENT_SECRET / RC_JWT in cdr-import (Operator State #108) | BLOCKS DEPLOY: N
- Make the staged calls, then run both reports for that day and paste them back | BLOCKS DEPLOY: N (blocks R2)
- From the first RingCentral day: keep every day's export (#108) | BLOCKS DEPLOY: N
Deploy: CDR Import: `cd apps-script/cdr-import && clasp push -f`; CDR Reporting Tools: `cd apps-script/cdr-report && clasp push -f`; Department Dashboard: `scripts/deploy.sh . <deployment id>`

FOLLOW-ON ITEMS:
- None

DOCUMENTATION UPDATES NEEDED:
- None (Operator State #108, S81, the migration plan, the cutover plan and the coverage map were updated in this batch)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
