---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented:
- F42 (filed RC-1) — the Direct Calls report never caches a "no data in range" payload at the 6 h tier
- F44 (filed RC-2) — an outside direct call with no dial-in number recorded counts as "not split", never "their direct line" (report + agent panel); `via` / `dial_in` read through to_jsonb
- F45 (filed RC-3) — the Inbound report's cache key carries the DIAL_IN_LABELS suffix
- F43 (filed RC-4) — the Inbound report, its insurer daily drill and the heatmap know the per-call data's last loaded day: the 10-minute tier while a window reaches past it, and the report says "loaded through X"
- F12 (filed RC-5) — Caller Lookup's earlier-outbound history reads only pre-capture dates and flags its 1000-row cap
- F46 (filed RC-6) — the Inbound breakdowns read one row past their 50-row cap and say when a table was cut
- F15 (filed RC-7, owner ruling 2026-11-25) — the agent-day view shows insurer labels to managers, as the Missed section does
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/DirectCallReport.gs (RC-1 guard, RC-2 SQL, directCall:v8), AgentDay.gs (RC-2 viaClass, RC-7 insurerOk), InboundReport.gs (RC-3 key, RC-4 TTL + dataThrough + note, RC-6 cap), CallerLookup.gs (RC-5)
- apps-script/department-dashboard/script-9-inbound-direct.html (RC-2 "not split" sentence), script-10-escalations.html (RC-5 caption)
- tests/unit/direct-call-report.test.js, direct-calls-capture.test.js, gate-cache-anchors.test.js, caller-lookup.test.js, inbound-xfer-abandon.test.js, agent-day.test.js, agent-day-labels.test.js (manager test rewritten to the ruling), direct-fallback.test.js (version token)
- docs/fix-history.md (RC-1..7), docs/per-call-capture.md ("Who was on the other end"), docs/invariants.md (INV-30 directCall:v8), docs/module-dependencies.md (regenerated), and the directCall:v8 token in architecture.md, conventions.md, known-issues.md, operator-state.md, per-call-capture.md, direct-extension-metrics-design.md

Fix codes: scan F42 / F44 / F45 / F43 / F12 / F46 / F15 are filed as RC-1..RC-7 (bare `F#` collides with the Neon family).

CHANGES:
F42 / RC-1 | DirectCallReport.gs | `!data.meta.noDataInRange` joins D1's never-cache guard.
F44 / RC-2 | DirectCallReport.gs, AgentDay.gs, script-9 | The split's SQL reads `via` / `dial_in` through `CROSS JOIN LATERAL (SELECT to_jsonb(c)->>'via' ..., to_jsonb(c)->>'dial_in' ...) j` (and the main-line CTE through to_jsonb) and files a blank dial-in as `unsplit` before the `line` default; `viaClass` returns null (not 'line') with no dial-in, so the panel labels it "Outside caller" and counts it unsplit; the page's sentence reads "came before the split was recorded, or carry no dial-in number". Cache prefix directCall:v7 -> v8 (INV-30).
F45 / RC-3 | InboundReport.gs | `getInboundReport`'s key + `dcDialInLabelsTag_()` ('' while unset -> existing keys unchanged).
F43 / RC-4 | InboundReport.gs | The report SQL adds `'dataThrough', (SELECT MAX(call_date)::text FROM inbound_calls)`; the insurer daily drill and the heatmap add the same as a second column of the statement they already run; all three cache through new `inboundCacheTtlFor_(through, to)`: DEGRADED_CACHE_TTL_SECONDS while `through` < min(to, the latest DQE date), else the 6 h tier (an unreadable through keeps 6 h). The report's notes add "Inbound calls are loaded through X, so the days after it in this window are not in these figures yet."
F12 / RC-5 | CallerLookup.gs, script-10 | A guarded `SELECT MIN(call_date) FROM outbound_calls` gives the capture start; the history read adds `AND d.call_date < ?` (when known), reads `CALLER_LOOKUP_HISTORY_MAX_ + 1` rows, keeps the newest 1000 and sets `meta.historyTruncated` / `historyBefore`; the page adds "Only the newest N day-level outbound summaries before X are shown — earlier ones exist."
F46 / RC-6 | InboundReport.gs | The four breakdown sub-queries read `INBOUND_TOP_N + 1`; a table past the cap is sorted by calls, cut to 50, flagged in `meta.topTruncated`, and named in the notes (page, CSV, email).
F15 / RC-7 | AgentDay.gs | `insurerOk = isAdmin || role === 'manager'` drives the insurer fetch and the label context only; `agentDayLabelContext_`'s third argument is that gate. The day view's direct list and every other admin gate are unchanged; the Inbound report keeps its vetting gate.
Tests | (per finding) | RC-1: a no-data payload is not cached and the landed day is read (REAL getDirectCallReport). RC-2: the SQL's unsplit clause precedes the line default, the LATERAL to_jsonb read, no bare columns; the panel labels a no-dial-in call plainly and counts 2 unsplit. RC-3/RC-4: inboundCacheTtlFor_'s six cases; the key suffix and all three puts (source pins). RC-4/RC-6: REAL computeInboundReport_ -- 51 dial-in rows cut to 50 with the smallest dropped, flagged and noted; a window past dataThrough noted; LIMIT 51 read. RC-5: REAL getCallerLookup -- the pre-capture clause + bound start, LIMIT 1001, the flag; the client caption. RC-7: the label context opens / shuts by the gate; getAgentDay's gate derivation (source); the manager end-to-end test now expects the insurer join and labels, and no direct list. Bite-checked RC-1, RC-2 (panel), RC-4 (TTL), RC-5, RC-6.

TEST RESULTS: passed -- `node --test` (TZ=America/Chicago) 3,227 tests, 3,226 pass, 0 fail, 1 skipped; `check-duplicated-files.sh` clean; `npm run lint:gas` clean; `module-deps.mjs --check` up to date after `--write`; `npm run ci:ui` (CI=true) all stages passed (the container's Playwright 1.63.0 symlinked into the gitignored tools/ui-harness/node_modules; CHROMIUM_PATH=/opt/pw-browsers/chromium). One test failed on the first full run -- agent-day-labels "end to end (manager): no insurer read at all" -- because it pinned the rule RC-7 reverses (owner ruling); rewritten to the new rule.
Regression scenarios: S38 (Inbound), S47 / S56 (agent day / panel), S67 / S70 (Direct), Caller Lookup -- NOT APPLICABLE here (they need the live deployment); walk after the deploy.

REGRESSION RISKS:
- RC-2: before cdr-import's DID-1 columns exist, the split now reads every call as "not split" (viaAvailable true) instead of "split unavailable" -- both say the same thing in different words. The main-line CTE's to_jsonb over 120 days of direct_calls is a wider row read than the bare column (direct_calls rows are small).
- RC-4: one extra MAX(call_date) per Inbound read (three readers); a lagging per-call import keeps those keys on the 10-minute tier until it lands (the intent), costing more Neon reads in that window (#47).
- RC-5: one extra MIN(call_date) read per Caller Lookup; when outbound_calls cannot be read the history read is as before (no pre-capture clause).
- RC-7: managers now see insurer NAMES on the agent-day view (owner ruling); no hash or number is added (INV-62).

INVARIANTS AT RISK:
- INV-62 — insurer labels are admin-entered names, compared by hash in SQL and never selected; unchanged.
- INV-63 — strengthened: RC-2 reads cdr-import's columns through to_jsonb and treats NULL as unknown.
- INV-30 — directCall bumped to v8; the Inbound additions ride inbound:v18 (bumped in Batch 3, not yet deployed).
- INV-58 — the sheet fallbacks are untouched (they carry no dataThrough; they are never cached).
None violated.

REFLECT:
- RC-1: (a) NO evidence (needs a Direct read before the day's rows land). (b) NO.
- RC-2: (a) YES, likely -- calls with no dial-in recorded occur on ordinary days (DID-0 counts `noDialIn` per date), and each was credited "their direct line" in the admin-only Direct report and panel. (b) NO.
- RC-3: (a) NO (needs a DIAL_IN_LABELS edit). (b) NO.
- RC-4: (a) NO evidence (needs an inbound write to lag or fail). (b) NO.
- RC-5: (a) NO evidence (admin tool; needs a busy line). (b) NO.
- RC-6: (a) NO evidence (needs > 50 rows in a breakdown). (b) NO.
- RC-7: (a) NO -- a policy alignment by owner ruling, not a defect firing. (b) NO.
Tally: 1 production fix − 0 new failure modes = 1.

NET SCORE: 1 − 0 = 1

OPERATOR ACTIONS / DEPLOY:
- None beyond the deploy. | BLOCKS DEPLOY: N
Deploy:
- Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)
(Not complete in production until the dashboard deploy is confirmed.)

FOLLOW-ON ITEMS:
None

DOCUMENTATION UPDATES NEEDED:
- None beyond those made (fix-history RC-1..7, per-call-capture.md, INV-30, the directCall:v8 tokens, the regenerated module map).
---END BROAD SCAN IMPLEMENTATION SUMMARY---
