---BROAD SCAN IMPLEMENTATION SUMMARY---
Findings implemented: TT-1 (owner request 2026-12-11) -- fold the admin brief's Trend row into the Team row; where the team trend and the agents verdict disagree, the TREND's verdict leads the row text and sets its tier (owner ruling)
New capabilities (G/ST): None
Files modified:
- apps-script/department-dashboard/script-8-insights.html
- apps-script/department-dashboard/dashboard.html
- apps-script/department-dashboard/styles.html
- tests/unit/brief-accordion.test.js
- tests/unit/insights-brief.test.js
- tools/ui-harness/drive-smoke.js
- docs/client-ui-conventions.md
- docs/regression-scenarios.md (S61)
- docs/fix-history.md
- tests/README.md

CHANGES:
TT-1 | script-8-insights.html | INS_BRIEF_TARGET_ has no `trend` row; the Team row (`agents`) mounts ['ins-trend-fold', 'ins-agents-fold', 'ins-team-detail']. New PURE insBriefTeamRow_(agentsV, trendV, ts): a judged trend (red/amber/green) leads the text and sets the tier; with a grey trend the agents verdict leads and sets it, a trend judged inside the bands follows, one too short to judge is left out; talk time ends it (insBriefTeamText_). insRenderBrief_ builds the one Team row from it. insBriefToggle_ sets insTrendScope = 'team' when the Team row opens (before the sections open, never saved). Removed MD3's two-row hand-off: INS_TREND_HOSTS_, insTrendOwner_, insTrendAwaySync_, insTrendMoveTo_, insTrendScopeForRow_, insTrendClaim_, insTrendRowTaker_, insTrendOnRowToggle_, the data-trend-claim listener; insBriefRank_ drops the trend key. insTrendHostFold_ / insTrendChartOpen_ kept (the draw gate).
TT-1 | dashboard.html, styles.html | Removed the Agents-fold host + both away notes + the Trends-fold host wrapper, and their CSS. The chart's markup is unchanged inside the Trends fold.
TT-1 | tests + harness | brief-accordion: MD3 hand-off tests replaced by TT-1 tests (target order, nothing of the hand-off left, Team total on open without a saved-scope write); insights-brief: insBriefTeamRow_ priority cases + the render wiring, rank fixtures without `trend`; drive-smoke: the admin Team row opens the Trends fold first, in place, on Team total even when the viewer last chose By agent, By agent still draws inside it, a reopened row is back on Team total; the manager check reads the fold, not the removed host; the F-b step clicks By agent for both roles.
TT-1 | docs | client-ui-conventions (MD3 paragraph + the brief's TT-1 rule), S61 steps, fix-history row, tests/README map.

TEST RESULTS: passed -- npm run ci 3,406 pass / 0 fail (INV-16 in sync, module-deps up to date); npm run lint:gas clean (86 files); CI=true npm run ci:ui all stages passed (the new TT-1 drive-smoke checks PASS). Bite-checked: trend never leading -> "TT-1: the Team row carries the trend" fails; removing the Team-total line -> "TT-1: the Team row opens the chart on Team total" fails.
REGRESSION RISKS: The brief counts one row fewer, so "N things need a look" can drop by one where both rows used to be red/amber (intended). A green trend now paints the Team row green over someone behind (owner's rule); the names still show in the text. Admin-only surface (insBriefActive_); manager / View-as layout unchanged (the Trends fold never left home for them).
INVARIANTS AT RISK: None (INV-37 page model, INV-39/53 untouched; client-only, no payload or cache key change).
NET SCORE: 0 production fixes − 0 new failure modes = 0 (an owner-requested UI change)

OPERATOR ACTIONS / DEPLOY:
- None | BLOCKS DEPLOY: N
Deploy: Department Dashboard: `scripts/deploy.sh .` (or `clasp push -f` from repo root, then Deploy → Manage deployments → New version)

(Not complete in production until blocking operator actions are done AND the deploy step is confirmed.)

FOLLOW-ON ITEMS:
- FO-261-25 | script-8-insights.html insBriefActive_ + dashboard.html #ins-brief data-admin-only + the trend-shading USER.role check + styles.html's headline-hide guard -- releasing the brief accordion to managers (owner: "soon") is four gates moved together, plus S61's manager steps and drive-smoke's manager "no brief" checks | -> decision (owner picks the release; not flipped here)
---END BROAD SCAN IMPLEMENTATION SUMMARY---
