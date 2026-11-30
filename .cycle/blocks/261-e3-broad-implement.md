---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: None (expansion batch only)
New capabilities (G/ST):
- G2 — a "Re-send a missed email" console in the Alerts modal: each digest cadence, the Daily Call Queue Report and the alerts with their last outcome and what a re-send would do, re-sending through the existing verbs; digests can also go to chosen subscribers
- ST3 — NOT implemented: stopped before writing code because it is more complex than the scan's estimate and needs a design decision (FO-261-10, details under FOLLOW-ON ITEMS)
Files modified:
- apps-script/department-dashboard/Alerts.gs (getSendRecoveryInit), Digest.gs (resendDigests `emails`), dashboard.html (the console section), script-7-admin.html (alResend* functions + listeners in initAlerts)
- tests/unit/digest-freshness-gate.test.js (G2)
- docs/operator-state.md (#12), docs/fix-history.md (G2), docs/module-dependencies.md (regenerated)

CHANGES:
G2 | Alerts.gs | `getSendRecoveryInit()` (admin, READ-ONLY): per digest cadence its current window (`digestWindowFor_`), whether the run-claim marker covers it, the recipients its run recorded as failed, its last outcome, and its ACTIVE subscribers (lowercased, duplicates skipped); the alerts' last outcome and assessed-through date; the queue report's last outcome and last-sent date; a suggested date (`prevBusinessDayIso_`).
G2 | Digest.gs | `resendDigests(req)` takes `emails`: every address must be an active subscriber of that cadence (otherwise the call throws and NOBODY is emailed); the send is manual (`onlyEmails`), so the marker is untouched. The existing window rules are unchanged when `emails` is absent.
G2 | dashboard.html, script-7-admin.html | A section after "Run alerts": a "Check sends" button (the read loads on demand, so opening the modal costs nothing new and the UI-gate mocks are untouched), a queue-report date, and a table. Pure `alResendDigestPlan_` says per cadence what a re-send does (all subscribers / the failed ones / everyone a second copy / nobody subscribes); "Re-send…" confirms with that sentence (the danger tone for a second copy) and calls `resendDigests`; "To chosen…" collects subscriber addresses through `dsPrompt_` with in-place validation; the queue report row confirms (danger when the date was already sent) and calls `sendQcdAllDeptToSubscribers({ date, force: true })`; the alerts row points at Run alerts rather than copying it.
Tests | digest-freshness-gate.test.js | Chosen recipients: only the chosen subscriber (case/space-insensitive), the marker left alone, a stranger refused with nobody emailed. getSendRecoveryInit: active subscribers only, claimed / failed / last outcome per cadence, the alerts and queue report fields, read-only (no property written), admin-only. Client: the plan's four outcomes and wording, the three verbs wired, the danger tone on a second copy.
Bite-checks: 4 mutations, each turns its test red and is restored -- the stranger refusal, the chosen-only send, the active-subscriber filter, the plan's not-sent branch.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,264 tests, 3,263 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) -- see the STATE entry for the result. No failures met on the way (two edit anchors matched twice and were re-anchored before any write).
Regression scenarios: S29 (digests), S20 (alerts), the queue report's subscriber send -- NOT APPLICABLE here (live deployment); after the deploy, open Alerts → Re-send a missed email → Check sends.

REGRESSION RISKS:
- G2: an admin can now send a digest "To chosen…" while the window is unclaimed; the morning trigger may still send the whole window later (the chosen send is manual by design, so nobody is skipped).
- G2: "Send…" on the queue report always passes force (the confirm states when the date was already sent), matching the existing subscriber-blast dialog.

INVARIANTS AT RISK:
- INV-01 — `getSendRecoveryInit` is admin-gated and writes nothing; the sends are the existing admin verbs.
- INV-45 — the digest run-claim marker semantics are unchanged; a chosen send never claims it.
- INV-75 — no new recipient path: chosen recipients must already subscribe.
None violated.

REFLECT:
- G2: (a) NO (new capability). (b) NO.
- ST3: not implemented.
Tally: 0 production fixes − 0 new failure modes = 0.

NET SCORE: 0 − 0 = 0

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-10 | ST3 (the "rule changed -- dates still on the old rule" Health register) -- stopped before code. What I found: nothing records which BUILD produced a given date. The only trace is the `autoImport` success row in Pipeline Health (the tab name + `| build: <stamp>`), which needs a full-sheet scan and is lost on an unstamped push, and a rule's effective date is its DEPLOY date, which the code cannot know. Options: (A) a code registry of non-retroactive rules (TT-1, VT-1, D2, DCA, OBX, NX-2 ...) plus each rule's deploy date entered after deploying, compared with each date's last successful build time from Pipeline Health; (B) a per-date BUILD LEDGER sheet written by cdr-import on every import (date, built at, build stamp, a rules version), so Health can say exactly which dates predate each rule -- needs a cdr-import deploy, and dates built before it read "unknown"; (C) a static Health list of the non-retroactive rules with "re-import dates before <deploy date>" and no per-date tracking. Recommendation: B | → decision (owner: A, B or C)

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (Operator State #12, fix-history G2, the regenerated module map).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
