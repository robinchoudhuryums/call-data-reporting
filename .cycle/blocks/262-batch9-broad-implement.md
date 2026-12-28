---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F26 (RDX-1) — the docs, code comments and some on-screen text still called the released Outbound (2026-12-02) and Direct (2026-12-14) data admin-only.
- F27 (RDX-2) — Help, S37 and two docs still described comparison choices Insights lost with CA-2.
- F28 (RDX-3) — the roadmap and README were behind the code, and three notes said split dates' per-call data is never written to Neon although the bulk run's Neon copy writes it. The notes now state the facts; the rule itself is FO-262-58.
- F54 (RDX-4) — the Drive CSV importer's status was described three different ways. It is now stated once, in Operator State #35.
New capabilities (G/ST): None
Files modified:
- docs: CLAUDE.md, README.md, docs/architecture.md, client-ui-conventions.md, direct-extension-metrics-design.md, fix-history.md, invariants.md, next-steps.md, operator-state.md, per-call-capture.md, regression-scenarios.md
- dashboard, on-screen text: dashboard.html (Help, two tooltips, the Direct window's note), script-10-escalations.html (one tour step)
- dashboard, comments only: AgentDay.gs, AlertReasons.gs, CompanyOverview.gs, DayQuickView.gs, DirectCallReport.gs, InboundReport.gs, OutboundReport.gs, script-2-chrome.html, script-3-overview.html, script-4-nav.html, script-5-dept.html, script-8-insights.html, script-9-inbound-direct.html, styles.html
- cdr-import, comments only: CDR Tools.js, DeleteOldSheets.js, inboundCalls.js, splitMultiDay.js
- tests/unit/brief-accordion.test.js

CHANGES:
F26 | the docs above, the dashboard's file headers and comments | Each passage says who sees the data now, with the release date and the Operator State item (#63, #98), and that an admin can pause it (#99). Still admin-only and still described so: the Inbound report, the Overview's Callbacks by department, the tiles' direct-line row, the Reports-menu Direct window, the day bars and their pop-up.
F26 | dashboard.html, script-10-escalations.html | The Reports tooltip, the Direct item's tooltip, a Help sentence, the Direct window's note and the tour step no longer call Direct / Outbound "admin-vetted"; they point managers to My Department.
F26 | docs/regression-scenarios.md | S46, S56-S60, S62 and S74: the manager lines describe the released app (S74 with the refusal text a manager now gets).
F26 | brief-accordion.test.js | A pin asked for the admin-only marker on the direction switch and had passed since the release only because an old COMMENT inside the switch still held the word. It now reads the markup without comments and requires the marker's absence; shown to bite.
F27 | dashboard.html Help, regression-scenarios.md S37, client-ui-conventions.md, README.md | Insights compares with the period just before, same number of working days, and offers no choice; the Individual Report is where a year-ago or chosen period lives. README's share-link and digest-link paragraphs match what the links carry (CA-2, MFC-5).
F28 | docs/next-steps.md, README.md | The roadmap's cycle 262 row and its "What is open" section are current, with the owner steps in order and the open decisions; README says S1-S80.
F28 | splitMultiDay.js, DeleteOldSheets.js, operator-state.md #56 | The nightly prune never writes a split date's per-call records; the bulk run's own Neon copy does, since 2026-12-08.
F54 | operator-state.md #35; architecture.md, per-call-capture.md, CDR Tools.js, inboundCalls.js point to it | Finished and unit-tested, scope already in the manifest, no menu item on purpose, run from the editor, no live run on record.

TEST RESULTS: passed — 3,780 tests, 3,779 pass, 0 fail, 1 skipped (as before). The first run failed one test, the pin above (caused by this session; corrected). INV-16 guard, module-deps check and lint:gas clean. ci:ui: all stages passed. Regression Scenarios: NOT APPLICABLE — no behaviour changed; the changed text was not looked at in a live deployment.
REGRESSION RISKS:
- None to behaviour: every .gs / .js change is a comment, and the HTML changes are comments, tooltips, Help and tour text.
- The scenario lines were rewritten from the code, not from walking them; the first person to walk S57-S60 as a manager should treat a mismatch as a question about the line too.
INVARIANTS AT RISK: None. INV-30's text changed (three "admin-only while vetted" notes); no cache version or rule did.
NET SCORE: 2 − 0 = 2 (F26 and F27: managers were reading wrong on-screen text; F28 and F54 are records only)

OPERATOR ACTIONS / DEPLOY:
- Decide FO-262-58 (below) | BLOCKS DEPLOY: N
- Still pending from earlier batches: push cdr-report + cdr-import together, deploy the dashboard, then the list in docs/next-steps.md "What is open" | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh .` (the Help and tour text). CDR Import: `cd apps-script/cdr-import && clasp push -f` (comments only here; earlier batches need it anyway)

(Not complete in production until blocking operator actions are done AND
the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-262-58 | cdr-import bulkNeonFinish.js: split dates — the owner chose on 2026-12-02 (SPL-1, option a) not to write old dates' per-call data to Neon; the bulk run's Neon copy (BM-1, owner request 2026-12-08) writes it for every date it rebuilt, split dates included. Choice: keep it written, or leave split dates' per-call records out of the copy | → decision
- FO-262-59 | dashboard script-10-escalations.html adOutboundIdHtml_: it asks for the admin ROLE, not isAdminView_(), so in a View-as preview the agent panel's outbound rows keep a "↳ path" button a real manager does not get (the call id itself is hidden) | → next audit
- FO-262-60 | tests/unit: pins that search raw HTML or source also match comments, which is how the admin-only pin above stayed green after the release. Find the others and strip comments first | → next audit
- FO-262-61 | nothing fails when a released surface is still described as admin-only; ST5 (E3), the generated released / admin-only table, is the lasting guard | → roadmap

DOCUMENTATION UPDATES NEEDED (left from earlier cycle 262 blocks, outside F26-F28 / F54):
- docs/invariants.md INV-16: name the `csrNameKeyer_` pair; consider an invariant for the Run Ledger
- docs/regression-scenarios.md S38, S47, S56, S70: the dial-in guard and "handed over" wording
- docs/operator-state.md: #56 point to #106; #72, #73, #90, #104 mention the Run Ledger
- docs/known-issues.md: an entry for the manual history-correction chain
- docs/sub-queue-split-plan.md: a pointer to QSV-1
---END BROAD SCAN IMPLEMENTATION SUMMARY---
