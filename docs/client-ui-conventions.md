# Client / presentation-layer conventions

<!-- Split out of CLAUDE.md (finding F8). CLAUDE.md was ~372 KB and is loaded
into EVERY session's context; this file holds the full text of one reference
section so the working document stays readable. CLAUDE.md keeps a one-line
index and a pointer here. The text below is the AUTHORITATIVE version --
the index is a finding aid, never a substitute. Keep them in sync;
tests/unit/claude-md-split.test.js fails the build if they drift. -->

The CLIENT-side conventions that were Common Gotchas bullets in CLAUDE.md:
how the Insights page, the Overview page, the density/prefs layer, the `ds-*`
component system and the design tokens are built. **Read this before touching
`script.html`, any `script-*.html` fragment, `styles.html`, or
`dashboard.html`**, and re-run `npm run ci:ui` afterwards.

## The assembled client (#4, Round-16): script.html + the script-*.html fragments

The client used to be ONE ~21K-line script.html. It is now **script.html (a
~45-line ASSEMBLER) + eleven `script-N-<name>.html` fragments** spliced into
one `<script>` element / one IIFE, in include order, by the
template-EVALUATING `include_` (Code.gs). Everything a maintainer needs:

- **One shared scope, exactly as before.** The fragments assemble into the
  same single IIFE, so function hoisting and top-level `const`/`let`
  visibility span fragment boundaries. Handlers may call anything anywhere;
  TOP-LEVEL code (IIFEs, init expressions) should only call into its own or
  EARLIER fragments — the assembled order is the include order in script.html.
- **Fragments are raw JS wrapped in exactly ONE script-tag pair of their
  own** — Apps Script's HTML loader parses every file, so BARE JS fails with
  'Malformed HTML content' (learned in production); `includeJs_` strips the
  wrapper at splice time so one IIFE still results. Inside the wrapper: no
  nested script tags, no template scriptlets (include_ evaluates templates
  now, so a stray scriptlet-open sequence in a fragment would EXECUTE
  server-side at render), and never the literal end-of-script-tag pattern
  (closes the assembled block early — the original html-include-structure
  bug class, now reachable from any fragment).
  `tests/unit/html-include-structure.test.js` enforces all three per fragment,
  pins the include list == the `script-*.html` files on disk (both
  directions — a fragment on disk but not included silently DROPS its
  features), and syntax-checks the assembled body via `node --check`.
- **Adding a fragment** = create the file AND add its include line + map entry
  in script.html (the parity pin fails until you do both). Appending to the
  END of the last fragment is safe — it lands inside the IIFE.
- **`tools/ui-harness/build-harness.js` resolves the nested includes itself**
  (`resolveIncludes_`), so the rendered-UI gate boots the same assembled
  client the real page serves.
- **Deploy note:** `clasp push -f` picks the new files up automatically; no
  web-editor deletion was needed (script.html itself remains, as the
  assembler — INV-17 concerns REMOVED files only).
- The fragment map (name → contents) lives in script.html's header comment —
  that comment is the canonical index; keep it current when fragments change.
- **Boot is guarded per step (CL-18, broad-scan 2026-10-01).** The page
  enters through `bootInit_()` (script-11), never a bare `init()`, and every
  surface init inside `init()` runs as `initStep_('<name>', fn)` (script-2):
  a throwing step is recorded, logged, beaconed (`boot-failure`) and skipped,
  the rest of boot carries on, and `bootFailureNotice_` puts a `role=alert`
  note at the top of the page naming the failed surfaces. A throw outside
  the guarded block hides the Overview skeleton and says the dashboard failed
  to start. **A new surface init goes inside the guarded block as an
  `initStep_` call** -- `client-correctness.test.js` counts them and fails
  on a bare call there.
- **An `'error'` toast with no duration is STICKY (CL-4).** `showToast(msg,
  'error')` stays until its ✕ is clicked, is `role=alert`, and its text is
  selectable; at most three stack. Pass a duration (`showToast(msg, 'error',
  4000)`) only for an INPUT nudge ("pick a date first") -- a failure must stay
  readable. A failure should ALSO land in the surface's own status line when
  it has one; the toast is the fallback, not the record.

These moved because they describe HOW A SURFACE IS BUILT rather than a trap that
bites unrelated work. The client traps that CAN bite you without warning stayed
in CLAUDE.md's Common Gotchas and are NOT repeated here -- `safeChart_`,
`dsConfirm_`, `csvSafeCell_`, the datalabels registration, the OKLCH/datalabels
fillStyle rule, and the `</script>`-in-scriptlet escape. Check those there.

## Insights page

- **The Insights report ABSORBED BOTH the Performance Report AND
  Compare Ranges (each RETIRED)** -- the report-consolidation thesis
  landed: Individual + Insights are the two agent reports.
  **CR's views in Insights:** the arbitrary two-window comparison is GONE
  since CA-2 (2026-12-15) -- Insights always compares with the preceding
  same-workday window (INV-28), IR keeps its own choice; the explicit
  prior values = hover tooltips on every card delta badge
  (`insDeltaBadge_` third arg); the length-mismatch banner/per-day
  columns were already shared (INV-35). (CR's per-agent P1-vs-P2
  grouped bars briefly lived on as a third "vs Prior" cards-chart
  basis, RETIRED by owner note post-conversion -- the 3-way
  sub-selector read as confusing. The whole basis selector is gone since
  MD4: the Agents chart is Gap vs team only.) Deliberately NOT carried over:
  floater cards (Insights is roster-only, insights v15 -- floaters
  proved to be false positives in prod; IR still surfaces them).
  Legacy `#/report/compare` deep links land on Insights (page
  repoint); `CompareRangesReport.gs` was deleted (the shared
  `deltaClassify_` / `deltaImprovementScore_` / `deltaIsQuiet_` /
  `crFormatSecondsShort_` client helpers were re-homed to a shared
  block in script.html -- Insights consumes all four).
  `InsightsReport.gs` = PR's team rollup + CR-style
  per-agent delta cards + the 12-mo trend, against the auto-adjacent INV-28
  window (since CA-2 the only comparison; an explicit priorFrom/priorTo is
  still honored by the server, and nothing on the page sends one). The old live parity test became the
  consolidation-FREEZE test (insights-report.test.js): it pins the
  inherited INV-25/28/29 semantics as fixture literals -- if it breaks,
  Insights has diverged from what managers were promised at the PR
  fold-in. PR's three views all live here now: the ds-kpi rollup
  tiles, the share-of-answered donut (`insRenderShareChart_`), and the
  Volume & Efficiency stacked bars -- which were the per-agent Chart view's
  **Absolute** basis until MD4 (F-c) DELETED it: hidden since R16g because
  the agent table on the same page carries those volumes, it was dead code,
  so the renderer, the `#ins-cards-chart-mode` sub-toggle, the
  `insCardsChartMode` state and its prefs field are all gone. The Agents
  section's chart is the gap bars, with its metric selector. **MD3 (owner 2026-11-20): ONE trend chart,
  "Team total / By agent".** The per-agent "Trend" basis that used to be a
  third option here (R11-E4) is now a SCOPE of the Trends fold's chart
  (`#ins-trend-scope`, `insTrendScope` = `team` | `agent`, saved as
  `trendScope`), drawn on the same canvas and chart instance. **Team total**
  is the team line with every metric, Monthly / Daily and Line / Calendar.
  **By agent** (`insRenderTrendByAgent_`) is one line per active agent, for
  Answered / Missed / % Answered (`#ins-trend-agent-metric`,
  `trendAgentMetric`): MONTHLY over the 12-month axis (`trendData.labels`,
  each card's `trendMonthly`) or, since MD4 (F-b), DAILY over the selected
  window (`trendDaily.labels`, each card's `trendDays` -- compact
  `[rung, answered, missed, pct]` tuples, null on a day with no row; PURE
  `insTrendAgentPoint_` reads either). The server ships `trendDays` only for
  a window of up to `meta.agentDailyMaxDays` (45) days of data -- agents x
  days x ~15 bytes would otherwise crowd the ~100 KB cache value -- and past
  it the Daily button is DISABLED with a reason, never hidden. The same
  series is also the payload's one OPTIONAL block (MD4-S): when the whole
  serialized report reaches 90 KB the server sheds it before caching
  (`insFitForCache_`, `meta.agentDailyDropped` -- the button then says the
  report is too large, not that the window is too long), and every cache
  write logs its size (`[insights-cache] ...`, `insCacheSizeLine_`). The Monthly /
  Daily switch is the SAME one Team total uses (`insTrendView`;
  `insTrendViewSync_` owns its state for both scopes); the Calendar stays
  Team total only. Each view carries a dashed neutral REFERENCE (PURE
  `insTrendAgentRef_`): the team's own monthly rate for % Answered, and for a
  count the average per agent shown who was active that month, leaving out
  team-average-excluded managers (INV-26) -- the team TOTAL would dwarf
  every agent line on a shared axis. It keeps the Overview `chartSpotlight*`
  model (legend hover-dim, click-pin/solo, Shift/Cmd/Ctrl add, Alt-hide; the
  reference is exempt) and a point click drills into that agent's IR; the
  controls that belong to Team total hide (`insTrendScopeSync_`), and the
  switch itself hides when there are no agents to plot. The Agents fold
  keeps ONLY the gap bars: its basis sub-toggle was hidden by MD3 and
  DELETED by MD4 (F-c), with the Absolute renderer and the A/B Basis row. A
  prefs blob saved on the old Trend basis carries over as By agent with its
  metric (PURE `insTrendPrefsFrom_`). **Where the chart sits:**
  `#ins-trend-wrap` is ONE element and it never leaves the Trends fold
  (TT-1, owner 2026-12-11 -- MD3's two-row hand-off, with its second host in
  the Agents fold and its "show it here" notes, went with the brief's Trend
  row). In the brief accordion the whole Trends fold rides FIRST in the Team
  row, and opening that row sets the scope to Team total (`insBriefToggle_`,
  before the sections open so the draw-on-open draws it); setting it never
  SAVES it -- the saved scope belongs to the switch. With no brief (a
  manager, View-as) the fold sits at home and `insRenderBrief_` restores the
  viewer's saved scope. Trap: every draw-on-open gate asks about the fold
  HOLDING the chart (`insTrendChartOpen_` / `insTrendHostFold_`), never
  `insFoldOpen_('trend')` by name. Pinned by `brief-accordion.test.js` (the
  MD3 / TT-1 blocks) and `drive-smoke.js` (both roles). **The donut shows TRUE dept shares
  (R11-E6):** slices divide by `meta.answeredDeptTotal` (the whole dept's
  answered, all active roster agents, current window) and the unselected
  agents fold into a muted "Other agents" slice, so an agent's share is
  identical whether the report runs for the whole dept or a subset (it was
  previously a share of only the selected agents' answered). **IR hover-prefetch:** resting the pointer ~300ms on an
  agent card fires that agent's `getIndividualReport` (the drill's
  exact request shape) and seeds the D1b keep-last-good store, so the
  click-drill SWR-paints instantly -- one intent-gated speculative call
  per (dept, window, agent) per session, never a preload-all (quota +
  contention); prefetches count in Report Usage telemetry (the
  signature must match exactly, so no marker param is possible). Insights also carries a
  **Queue health** section (`queueHealth` in the response, rendered
  by `insRenderQueueHealth_`): queue-level tiles + per-queue rows with
  violation dates for the same window + prior window, computed by the
  SAME `computeQcdReport_` the retired QCD modal used (null/hidden when
  unmapped or the QCD sheet is missing; `{error:true}` -> a small
  "unavailable" note on a genuine compute failure, F8) -- the consolidation path
  toward Insights replacing QCD for day-to-day use, with the QCD
  Report remaining the deep dive (per-queue charts, daily series).
  **Phase 2 parity (heatmap + agent-free run, commit c7b6b06):** Insights
  now also renders the temporal abandon **heatmap** (`#ins-heatmap`,
  admin-only, reusing `getInboundHeatmap`) as a Queue-health companion,
  and can be generated **agent-free** -- an EMPTY agent selection defaults
  to the full dept roster (the digest pattern, INV-45; floaters excluded)
  via the shared `resolveInsightsAgents_` used by BOTH `getInsightsReport`
  and `sendInsightsReportEmail`, so a manager can open Insights as a queue
  / dept dashboard without first picking agents. The non-empty path is
  byte-equivalent to the dedup loop it replaced; the only remaining throw
  is a genuinely empty roster. Client: Generate is enabled whenever the
  roster is non-empty (`insUpdateGenerate` counts `.ir-agent-cb`, not
  `:checked`), and the picker hint advertises the whole-department view.
  **No cache bump** -- `meta.agents` already carried the resolved selection,
  so agent-free is byte-identical to explicitly selecting the whole roster
  (deterministic per `hashAgents_` key; no bump was needed for it). The QCD
  tab/modal/`getQcdReport`/`getQcdReportInit`/`sendQcdReportEmail` were
  RETIRED after the parallel run (the QCD->Insights consolidation):
  `#/report/qcd` deep-links repoint to Insights, the "abandons"
  quick-start chip (Help modal since R10-1) opens Insights, and the per-dept `qcd:` cache prefix is
  gone. KEPT: `computeQcdReport_` (Insights Queue health + snapshots),
  `getQcdAllDepartments` (`qcdAll:`), and the two snapshot paths. An
  UNMAPPED dept now renders its "no queues mapped" hint (+ admin Dept
  Config CTA) in Insights Queue health (`queueHealth.unmapped`, v18);
  the Insights by-queue chart gained the retired chart's violation-day
  warn markers + legend spotlight.
  **Chart consolidation (seq #1, the insights v7 bump):** the 12-mo team-trend
  chart and the queue-health abandoned-% chart are ONE tabbed chart
  (`insRenderTrendChart_` on `ins-trend-chart`). **Since R11-C3 the metric
  sub-tabs + the per-queue metric select + the calendar's cell-metric
  segment are consolidated into ONE `#ins-trend-metric` dropdown** (owner:
  "too many selectors"): Answered / % Answered / Missed / Call volume
  (rung) / Avg talk time (ADMIN-only -- the `data-admin-metric` option is
  REMOVED at init for non-admins, since `<option>` can't use the
  data-admin-only reveal). **MD4 (owner 2026-11-20): the queue metrics LEFT
  this dropdown -- "Trends = people, Queue health = queues".** The per-queue
  series (Abandoned % / Total calls / Violations / Avg answer time / Longest
  wait; `INS_QUEUE_METRICS_`, state `insQueueMetric`, still saved as
  `queueMetric`) is the Queue health section's OWN chart
  (`insRenderQhChart_` on `#ins-qh-chart`, ABOVE the per-queue table in
  `.ins-qh-cols` since QH1, drawn fold-gated and measure-guarded by
  `insDrawQhChart_`).
  Its metric comes from `#ins-qh-chart-metric` OR from the table's three
  column-heading BUTTONS (`.ins-qh-th-btn`, `aria-pressed` on the charted
  one, marked by underline as well as colour; the Abandoned count has no
  series so its heading stays a label). Views: Monthly / Daily / Calendar
  (`insQhChartView`, saved as `qhChartView`; PURE `insQhResolveView_` --
  Calendar is Abandoned % only, Daily needs a daily series; an unavailable
  view is disabled with a reason). Hovering OR focusing a table row
  (`tr.ins-qh-row[data-queue]`) highlights that queue's line through the
  shared `chartSpotlightApply_` / `chartSpotlightClear_` (`insQhHighlight_`;
  a pinned queue wins). The legend spotlight, the violation-day markers, the
  point drill and the partial-month marking are the ones the queue view
  always had. **The two calendars share ONE renderer:**
  `insRenderTrendCalendar_(data, { queue: true })` draws into
  `#ins-qh-calendar` with its own month position (`INS_CAL_STATE_.queue`),
  and the eligibility helpers take the scope as an argument
  (`insCalendarEligible_(data, queue)`), never from `insActiveTrendMetric`.
  A prefs blob saved on a "Queue:" Trend entry SELF-HEALS once (PURE
  `insQhHealFromPrefs_`): the Trend metric falls back to Answered, the
  healed prefs are saved, and Queue health opens on that metric. Pinned by
  `brief-accordion.test.js` (the MD4 block) and `drive-smoke.js`.
  **QH1-QH4 (owner 2026-11-24) -- the chart and its table.** (QH1) The chart
  card is STACKED above the table card and both are `flex: 1 1 100%`, at
  every viewport: beside the two sticky side panels the pair shared ~1,000 px,
  so the chart was cramped and the table scrolled sideways. The canvas is
  240 px tall. Do not put them side by side again without measuring the
  table's `scrollWidth`. (QH2) A violation date MARKS its day on the chart:
  hover or keyboard focus on a `.ins-viol-date` chip marks that one day, and
  hover or focus on the `.ins-viol-label` (a tab stop, the F79 rule) marks
  every day in the list (`insQhMark_`, delegated on the document like the
  row highlight). Daily = a ring on that
  queue's point + a dashed guide; Monthly = the month's point with a note
  "N violation days" counted from the queue's whole list (the view never
  switches on hover); Calendar = `.is-viol-mark` outlines the day cells of the
  month on screen. The marks are drawn by an inline chart plugin
  (`INS_QH_MARK_PLUGIN_`, reads `chart.$qhMarks`), so they survive redraws and
  take their colours from `THEME.*`; the x position comes from PURE
  `insQhMarkPoints_` -- the daily labels ARE ISO dates, and the month keys are
  read back from the axis labels themselves (`insTrendLabelToRange_`), so a
  mark can only land where the axis shows that month. The other queues dim
  through the row highlight's spotlight, and a pinned queue still wins. The
  chip's click is unchanged (the Daily breakdown jump). (QH3) Queues with
  ZERO calls in the selected period (PURE `insQhEmptyQueues_`; never all of
  them) are built as usual, marked `.ins-qh-empty`, placed last, and hidden
  behind ONE row (`.ins-qh-empty-head`, text from PURE `insQhEmptyLabel_`,
  which NAMES them). Open / closed is the class `is-empty-open` on the tbody,
  which survives a re-render; the hide rule is `!important` because a detail
  row's own show / hide is an inline `display`. On the chart a queue is left
  off only when it has no calls anywhere in the span ON SCREEN (PURE
  `insQhChartQueues_`, judged on the Total calls series for that view), and
  colours stay keyed to the full queue list. (QH4) Until someone clicks a
  view, the WINDOW picks it: PURE `insQhAutoView_` -- Daily at 45 days or
  less when a daily series exists, Monthly otherwise. A click sets
  `insQhViewPicked` (saved as `qhViewPicked`) and wins from then on. Every
  blob saved before QH4 carries `qhChartView: 'monthly'` whether or not it
  was chosen, so PURE `insQhPickedFromPrefs_` reads an old Monthly as "no
  choice" and an old Daily / Calendar as a choice. The view-button handler
  must not early-return on `next === insQhChartView` alone -- the view on
  screen may be the automatic one. The Daily axis TICKS read "Oct 26"
  (`isoDateShort_`, FO-260-3) while the labels under them stay ISO dates --
  the point drill and the violation marks read the label, so shorten the
  tick, never the label. Pinned by `brief-accordion.test.js` (the
  QH block) and `drive-smoke.js` (`qhPass`).
  **The two TIME metrics (P6) are
  SECONDS** in `queueHealth.trend.metrics.avgAnswer` / `.longestWait`, with
  `null` where a day or month has none (a gap in the line, never a dip to
  zero): `fmtVal` and the y axis print m:ss (`insSecsLabel_`), the axis steps
  by a clock-friendly amount (`insTimeAxisStep_`), they are line-only (no
  calendar), and they are never marked as partial-month counts -- an average
  or a maximum is not understated by a part month. The daily values arrive
  as compact arrays (`dailyAnswerTimes` in QCDReport.gs), not as fields on
  the per-day rows, which ship per queue per day. Plus a **Monthly/Daily**
  toggle (`insTrendView`), hidden in Calendar mode. Daily for the team metrics reads the
  `trendDaily` response field (daily answered/missed/rung/%/ATT over the selected
  window); Daily for the queue tab reads `queueHealth.trend.daily*`.
  `queueHealth` now ALWAYS-separates sub-queues (children shown as
  their own lines/rows + tagged `subDept`, EXCLUDED from the own-only
  dept total) -- the old `ins-qh-include-sub` toggle + the
  `queueHealthOwnOnly` request flag are retired (mirrors the QCD
  report's seq-#5 separation). The Queue health section keeps its
  tiles + per-queue detail table. **Trend-point drill:** clicking a
  data point on ANY tab of the consolidated chart re-runs Insights
  scoped to that bucket -- a month on Monthly, a single day on Daily
  (`insTrendPointDrill_`: requires an actual point hit, Overview-chart
  convention; syncs the form dates, always against the preceding period since CA-2, goes
  through `runInsReport`; monthly 'MMM, yy' labels are parsed
  client-side, team-daily 'MM-DD' labels re-derive their year from the
  selected window). **Violation-date drill:** in the Queue health
  per-queue expand, violation dates render as chips that open the
  collapsed Daily breakdown, scroll to, and flash that day's row
  (`insJumpToDailyRow_`; daily rows carry `data-date`). Per-agent classification
  / improvement score / quiet thresholds are the SHARED
  `deltaClassify_` / `deltaImprovementScore_` / `deltaIsQuiet_`
  helpers in script.html (CR delegated to the same ones). **All
  classification inputs are PER-WORKING-DAY-adjusted first**
  (`insPerDayMetrics_`, owner note): the volume metrics
  (rung/missed/answered/ttt) have their deltaPct recomputed on
  per-working-day values using `meta.currentWorkDays`/`priorWorkDays`
  (INV-35's `countWorkingDays_`, holidays excluded), so a shorter or
  holiday-bearing window can't classify an agent as down on raw
  counts alone; rates (pct/att) and equal-workday comparisons are
  unchanged, and the card DELTA BADGES keep showing raw window totals
  -- only the trend pill / triage / quiet / improver-sort / headline /
  CSV classification columns consume the adjusted values.
  **Per-agent cards (seq #3, redesigned in the post-deploy pass):** each
  card leads with **% Ans / Answered / Missed** as CSS bars **vs the TEAM
  AVERAGE** (a marker on each track) + the agent's value in a right-aligned column beside each track (moved off the bar in #3 so it never overlaps the team marker)
  (`insBuildCard_` builds them; the team average per metric is computed in
  `insRenderAgentCards_` as team-total / `meta.rosterAgentCount`, except
  `pct` which is the team rate). Rung / ATT / TTT moved into a collapsible
  `<details>`. The toolbar has a **Cards⇄Chart** toggle (`insCardsView`):
  Chart view (`insRenderCardsChart_` on `ins-cards-chart`) renders each
  agent's **gap vs the team average** as diverging bars (colored by
  favourability -- Missed is inverse), value as a datalabel, **click a bar
  to drill into IR**. Both views persist in `cdr.ins.prefs`; single-agent
  reports force Cards view. **IR drill-through (`irDrillToAgent_`; on My Department it is the inline agent panel's "Individual report" button since Batch B):**
  Insights is a full PAGE (modal->page conversion,
  docs/insights-page-plan.md), so the IR modal simply OVERLAYS it -- the
  rendered report stays put behind the overlay, nothing is hidden or
  re-shown. The drill detects its origin via `data-page === 'insights'`,
  opens IR, and reveals a **"Back to Insights"** button
  (`ir-back-to-insights-btn`) while HIDING IR's generic "« Back"
  (`ir-back-btn`, the return-to-setup-form button) for the drill's
  duration -- two Back buttons side by side read as redundant, and during
  a drill "back" means Insights; IR `closeModal`'s `irCameFromInsights_`
  branch restores the buttons, and ANY close (Back / X / Escape) reveals
  the intact page -- instant, no re-generate (the server cache
  `insights:v32` already makes a fresh re-generate fast too).
  **Insights has no agent pick and no comparison choice (CA-1 owner
  2026-12-14, CA-2 owner 2026-12-15; they RETIRED the in-results
  "Comparison & agents" popover, then its brief successor, a Compare to
  select):** Insights always covers the WHOLE department -- every
  `runInsReport` sends `agents: []` (the INV-45 agent-free run) and never
  reads the hidden roster list -- against the immediately-preceding
  same-workday window (INV-28; `#ins-compare-mode` stays `prevPeriod`, so
  `insResolvePriorRange_` returns null and the server picks the window).
  Nothing hidden can change either: prefs no longer save `agents` /
  `compareMode` / `priorFrom` / `priorTo` (an old blob's are ignored and
  dropped on the next save), a shared link carries dates only (its agent
  callback is a no-op), and the fallback form's comparison row is `hidden`.
  Narrowing to agents or another comparison is the Individual Report's job.
  The "Comparing against…" line states the window. Pinned by client-dead-ends
  "CA-1 / CA-2" and `drive-brief-release.js`.
  The popover expands DIRECTLY beneath its button, above the headline
  banner -- `reportHeadline_`'s insertion-anchor loop skips
  `.ir-edit-popover` siblings (like `status`/`ir-loader`/`empty-state`)
  so the headline lands AFTER the popover in DOM order (owner note: it
  previously wedged between the header and the popover). The results
  date line labels the window so it doesn't read as arbitrary: it
  appends "last 30 days" when the range matches the 30-day cold-load
  fallback window (`insSetDefaultDates`; the quick-start chip no longer
  forces it -- 2b) and always appends the workday count ("· N workdays",
  `insWorkdaysLabel_` -- server `meta.currentWorkDays` preferred, client
  `workingDaysBetween_` fallback); the compare line appends the PRIOR
  window's workdays likewise. The team
  rollup tiles dropped Total Rung / Total TTT; Queue health dropped Longest
  wait (decluttered to two labeled groups: Department rollup + Queue health
  -- both card sets since HIDDEN entirely, R16e/R17b: the sticky Team Rings
  Data panel, panel 1's tiles and the queue table carry their figures; see
  the R17 bullet).
  The rollup's rate tile is labeled **"% Answered (rings)"** (owner note):
  it's answered ÷ rung, and rung counts RINGS -- one call can ring several
  agents -- so it's ring-level, not share-of-unique-calls; the glossary
  carries a matching `'% answered (rings)'` entry (plain + rich).
- **Insights window controls, trend-at-bottom, and the Insights<->My-Department
  hand-off.** (1) **Window controls (Round-16 Phase 2 -- superseded the I4
  period slider):** see the Round-16 section's "Insights header = the My
  Department controls pattern" bullet; the WHOLE results header (title +
  toolbar + the From/To controls row) is the page's sticky strip, mirroring
  the My Department controls row -- both pin via `position:sticky; top:0` on
  an opaque strip (styles.html R9-1/R11-B9 block) with the Phase 3
  elevation-on-stuck shadow. The **12-mo team-trend
  chart lives at the BOTTOM in its own "Trends" section** (now a Round-16
  FOLD; drawn on open) -- it's the one view the window controls don't govern
  (always ~12 months); the share tally stays deferred inside Team-detail
  (`insRenderDeferredCharts_` is share-only now). NB since MD4 the
  by-queue metrics are NOT in the `#ins-trend-metric` dropdown -- they are
  the Queue health section's own chart (see the MD4 note above).
  (2) **Hand-off (the department is the shared global
  selector, so only DATES are carried):** `handoffToInsights_(from,to,scroll)`
  (a parametrized `launcherOpenInsights_`) and `handoffToMyDept_(from,to,{missed})`
  (mirrors `launcherOpenMissed_`; `missed:true` arms `deptMissedScrollPending_`).
  Round-16: the LENS SWITCHER (see its bullet below) is the visible route in
  both directions -- the `#dept-insights-strip` teaser strip that used to
  render beside `renderDeptTeamStrip_` is RETIRED with its `.dis-*` CSS
  (the team strip itself is unchanged: "% Answered (rings)" labeling, the
  R10-5 Avg answer + CSR Transfer % tiles, R11-C1 delta chips --
  summary:v29). Insights' Queue-health **"See missed calls ->"** drill
  (-> `handoffToMyDept_`) is wired in `initInsightsReport`. **R9-3 shared date window (client-only, no
  server/cache change; SUPERSEDED the Batch-E "Use these dates" offer
  chip):** the hand-off buttons carry a window only when you explicitly
  cross over; the plain NAV-TAB path now SILENTLY converges --
  `adoptSharedWindow_(page)` (called from `setPage`'s `dept`/`insights`
  branches) compared the two pages' last-rendered windows
  (`pageActiveWindow_`, recorded WITH a timestamp) and, when the OTHER page's window was the more
  RECENT one and differs from this page's inputs, rewrites the entered
  page's date inputs and re-runs (dept: the setPage refresh branch;
  Insights: `runInsReport`, or the first-entry pending auto-run just reads
  the rewritten inputs). Newest explicit choice wins wherever it was made,
  so the two pages feel like one top-line date strip (owner feedback,
  post-deploy R9). The `.dsync-chip` markup/CSS,
  `maybeShowDateSyncChip_`/`applyDateSync_`, and the dismissal memo are
  all retired. **DOC-6: this whole shared-window store is retired too** --
  `adoptSharedWindow_` went in M2 and `pageActiveWindow_` in N1, because
  Insights now renders INLINE on My Department and takes that page's window
  (`insSyncToDeptWindow_`); there is no second page window to converge. **#5 Option A hover-prefetch (client-only):** the cross-page
  hand-offs that land on My Department -- the Insights **"My Department ->"**
  button + Queue-health **"See missed calls ->"** link (delegated ~300ms
  hover intent on `#insights-page`) -- warm My Department's summary
  for the target window via `prefetchDeptSummary_` (one `getDepartmentSummary`
  call, `req={department,from,to}`, seeded into the D1b store under the
  `'summary'` key so `refresh()`'s SWR paints instantly on click). Guards
  mirrored the IR hover-prefetch: one fetch per signature per session,
  skipped when the store was already warm, best-effort. **DOC-6: RETIRED in
  N1 with its last callers** (`prefetchDeptSummary_` and its once-per-
  signature memo are gone, script-5-dept notes it) -- the Insights region
  now loads with the dept page, so there is no hop left to pre-warm. ONLY the My-Department direction
  is prefetched -- the Insights direction's request signature (agents +
  compare mode + resolved prior window) isn't reliably known at hover time,
  so it's intentionally left cold (a sig miss would just waste the call).
  Like the IR prefetch, a warmed summary is a real endpoint call, so Report
  Usage telemetry counts it. (3) **Chart->Missed drill-down slice
  (Phase 1):** `MissedCallsReport.gs::getMissedCallsSlice` -- a read-only RPC
  (auth identical to `getMissedCallsReport`: signed-in + `assertDeptAccess_`)
  returning the SAME per-call Missed detail `computeMissedCallsReport_`
  produces, narrowed IN MEMORY by `{isoDow, hourStart, hourEnd (CST), agent,
  queue}` (pure `missedSliceFilter_` + `missedSliceValidateFilter_` +
  TZ-safe `missedSliceIsoDow_`; `missedReportDataCached_` shares the section's
  `missed:v18` cache). It is the **DQE missed-ring lens** the heatmap cell
  drill + Queue-health hand-off will surface as a SEPARATE, LABELED lens: the
  three drill surfaces count DIFFERENT things and DON'T reconcile (heatmap =
  `inbound_calls` abandons, Queue health = `qcd_history` roll-up, missed bar =
  `dqe_history` rings -- the parked QCD-vs-inbound discrepancy). **Owner
  rulings: two labeled lenses (never silently swap the count) + an in-place
  overlay.** Phase-1 limit: the `queue` filter narrows the queue-only section
  only (agent rings aren't queue-tagged). **ALL FOUR PHASES ARE SHIPPED**
  (R8-E6 doc fix -- this bullet previously claimed the endpoint was
  dormant): Phase 2's bucket-detail journey chips were already present
  (`parentIdBadge` emits `.pid-journey`); Phase 3 is the Queue-health
  per-queue "↳ no-ring abandons (DQE missed lens)" in-place drill
  (`insQhMissedDrill_`, served instantly by the `insQhNoRingGate_`
  whole-window prefetch); Phase 4 is the heatmap cell drill's TWO labeled
  lenses (`heatCellToggleDrill_`: inbound abandons + DQE missed rings via
  `missedSliceHm_` slot geometry; shared renderer `missedSliceListHtml_`).
  The full design + owner rulings live in
  **`docs/insights-drilldown-spec.md`**. Pinned by
  `tests/unit/missed-slice.test.js`.
- **(RETIRED, Round-16) Insights Simple/Detailed density toggle (D1-D3)** --
  the mode is replaced by the per-section FOLDS (see the Round-16 section's
  bullet, which carries the live rules: fold state, role seeds, the density
  pref migration, and the C3 lesson re-expressed as draw-on-open). Kept
  here: the **C3 chart trap itself is timeless** -- never render-then-hide
  a chart (`insDrawTrendChart_` gives up after 30 hidden frames); build on
  expand instead. Companion D2/D3 pieces STILL LIVE: the edit
  popover's **Advanced options** fold is gone with the popover (CA-1); a
  first-run intro card
  (`#ins-intro-card`, localStorage `cdr.ins.intro.v1` -- since R7/I-3 it
  shows ONCE, period: the first render auto-marks it seen, no click
  required; the dismiss button still hides it immediately); the #6 all-clear
  headline line (renders only when NO agent is behind team AND
  |team pct delta| <= `INS_ALLCLEAR_MAX_PTS_`=1.5 pts); and the #7
  small-sample guard (`INS_SMALL_SAMPLE_PER_AGENT_`=10 avg answerable
  calls/agent -- a note + muted delta pills, display-only, never hides
  data).
- **Insights density Phase 2 (#8/#9/#10) — saved views, share link,
  calendar trend, summary email.** All presentation/plumbing on existing
  contracts. (#8) The results header's **Views** menu (`#ins-views-btn`)
  holds PERSONAL named saved views (localStorage
  `cdr.ins.views.v1:<email>`, max 12; snapshot = the SHARE_STATE_
  provider's state: dates/compare/custom-prior/agents (''=whole dept)/
  Simple-Detailed — NOT the department) + **Copy share link**, which
  reuses the existing `#/report/insights?…` deep-link machinery
  (`encodeShareParams_`), so an opened link runs the normal auth+fetch
  path and can never grant an unentitled dept. The Insights SHARE_STATE_
  provider is WRAPPED to carry a `view=simple|detailed` param
  (density restores from links/views). Applying a view re-checks the
  already-rendered picker directly (the pending-selection hook only
  fires on a roster render); a view with no agents param UNCHECKS all
  (agent-free semantics preserved). (#10) The trend chart gains
  a **Line ⇄ Calendar** renderer toggle (`insTrendRender` in prefs):
  Calendar is a Mon–Fri day-grid second
  RENDERER of the same `trendDaily` series (no server change), cells
  colored by the existing benchmarks (Answer % vs the dept answer standard, R23;
  Missed / Call volume / Answered as intensity ramps) with the number
  in-cell, per-day
  click-drill via the shared `insDrillToRange_` (extracted from the
  trend-point drill); eligible for 14–366-day windows
  (`INS_CALENDAR_MIN/MAX_DAYS_` — the MM-DD daily labels must stay
  unambiguous), Detailed-only by construction (the whole trend hides in
  Simple). **Calendar v2 (R7/I-1):** one MONTH renders per view with
  ‹ › month pagination (`insCalMonth_`, defaults to the MOST RECENT
  month, resets on window change — the old all-weeks render CLIPPED
  past month 1 inside the fixed-height chart wrap, which calendar mode
  now also releases via `.ir-chart-wrap--cal`); an **'Abandoned %'**
  cell rendering (dept-total daily abandoned % from
  `queueHealth.dailySeries`, colored on the abandon standard (4%)) makes the
  queue Abandoned % metric calendar-eligible too (since MD4 that calendar is
  the Queue health chart's Calendar view); and the
  Line⇄Calendar toggle stays VISIBLE but disabled with a reason
  tooltip (`insCalendarIneligibleReason_`) on ineligible metrics/windows
  instead of vanishing (the discoverability fix — it used to hide
  entirely, which read as "the calendar view is gone"). **Since R11-C3
  the calendar has NO metric selector of its own** — the cell metric is
  DERIVED from the ONE `#ins-trend-metric` dropdown
  (`insActiveTrendMetric` → ans/pct/missed/vol; the QUEUE calendar is always
  abd; a muted `.ins-cal-metric-lbl` label names it in the
  toolbar; the old per-calendar segment + the `insCalMetric` pref are
  vestigial). Calendar-capable metrics: Answered / % Answered / Missed
  / Call volume, and queue Abandoned % in Queue health; ATT and the count queue metrics
  stay line-only (`insCalendarEligible_`). The Monthly/Daily toggle
  hides while Calendar is active (a calendar is inherently daily), and
  the calendar's day-drill + month-nav clicks are wired DIRECTLY on the
  rendered nodes each render (belt-and-braces after the delegated
  handler missed on some paths — the reported day-click no-op).
  **R16g: a calendar day-click JUMPS to the Daily breakdown instead of
  reloading the region for that one date** (the reload left the page's two
  halves on conflicting windows). `insCalJumpToDaily_` opens the Queue-health
  fold + the daily `<details>`, expands the date's day group
  (`insJumpToDailyRow_`), and inserts the per-DATE drill row
  (`insQhDayDetail_` → `getMissedCallsSlice` with from=to=the date, no
  dow/hour filter — every missed ring + queue abandon for the day, rendered
  by the heatmap drill's `missedSliceListHtml_` so the 🚨 + "↳ path" chips
  ride the existing `.pid-journey` handler). The detail row joins the day
  group's open/close (the `insQhDayToggle_` selector covers all three row
  kinds). Falls back to the old single-day reload ONLY when the daily table
  can't take the jump (no QCD daily rows / date outside the series).
  **R16h: the trend LINE chart's point-drill joins it** — a point that
  resolves to ONE day (`range.from === range.to`, i.e. Daily mode) jumps like
  the calendar; a MONTHLY point spans a month the day drill cannot represent,
  so it keeps the re-run. **R16h also gives the drill TWO labeled lenses**,
  the heatmap-cell-drill shape: DQE missed RINGS (time · agent · path) beside
  inbound ABANDONS (wait/hold seconds · entry→final queue · stage · path).
  They answer different questions from different sources and are not expected
  to reconcile. **R16i: BOTH lenses are manager-reachable.** The abandons lens
  calls `getDeptDayAbandons` (Inbound&nbsp;Report.gs) — one date, one required
  and access-checked dept, no company view, the call list only — NOT the
  admin-gated `getInboundHeatmapCell`. The two share `inboundAbandonList_`, so
  the AUTH decision lives in each public function while the DEFINITION (what
  counts as an abandon, which hours, which dept, the 200 cap) lives in one
  place. The payload carries `meta.reconcileNote`, rendered by
  `heatCellDetailHtml_` whenever present: this list sits directly beneath a
  QCD-sourced abandoned count and the two differ by definition, so the
  explanation ships WITH the data rather than being opt-in per call site —
  since R17e as a hover-ⓘ on the lens heading (the `side-hint-i` pattern),
  not a text box. The same R17e pass made the abandons lens render
  CHRONOLOGICALLY (a display-only re-sort after the newest-N cap, so the
  truncation note stays true) and gave each lens in the daily-breakdown
  detail row its own bordered card surface. R17f adds two row treatments:
  the missed-rings lens groups CONSECUTIVE same-parentId rings as a
  connected run (warm rail + tint, id badge once, "rang N×" on the first
  row — the R17a agent-card grouping applied to this lens; adjacency is the
  key on purpose, a same-id ring later in the list is a re-rung call), and
  the abandons lens carries a stage TICK per row (`.hd-stage`: warm = in
  queue, accent = on hold, muted = IVR) — redundant with the facts text on
  purpose (colorblind-safe).
  **R17h consolidates the family.** The missed chart's HOUR-BUCKET drill
  (`makeMissedBucketDetail_`, My Department) was the last surface on its own
  private markup; it now renders through `missedSliceListHtml_` too, so all
  four drills — bucket, per-queue, day, heatmap-cell — share one visual
  language (date treatment, the R17f run grouping, the "↳ path" chips). Its
  panel header keeps the bucket identity and the shared head carries the
  count + lens note, so neither repeats the other; `.bucket-detail-list` /
  `.bucket-detail-empty` / the bucket-scoped `.ring-*` rules are RETIRED (the
  queue-only list keeps its own `.queue-only-list .ring-*`).
  **The renderer gained a SPARSE mode in the same pass, and it is not
  cosmetic:** a date header exists to stop the date repeating per row, so in
  a slice averaging under 1.5 rings per date (the bucket and heatmap-cell
  drills — one half-hour across many dates) every header served a single row
  at ~3x the vertical cost, in the shortest panels on the page. Under that
  ratio the list goes flat with a compact `.heat-drill-inline-date` chip.
  Dense slices never trip it by construction (the day drill is ONE date; the
  per-queue drill spans a window), so their appearance is unchanged.
- **Missed-slice CROSS-LINKS (R17h, Option B).** The five missed/abandoned
  lists are slices of the same rings, so each raises two questions the page
  can answer without a fetch: a drill row's AGENT NAME (`.ms-agent-link`)
  jumps to that agent's card in the Missed section
  (`data-agent-card` anchor → `missedAgentCardEl_` → `deptMissedJumpToAgent_`,
  which opens the whole `<details>` chain then spotlights), and an agent
  card's RING TIME (`.ms-bucket-link`, carrying `m.bucket`) opens the
  dept-wide hour-bucket drill for that half-hour — `show`, never `toggle`, so
  clicking a ring can't close the bucket it meant to open. Both are wired on
  the existing `document`-delegated chain ahead of the id-chip handlers, with
  `stopPropagation` so neither also toggles a `<details>` it sits inside.
  Two rules worth keeping: the agent link renders ONLY when the card exists
  (queue-sentinel rows, off-section agents and the Inbound report's own
  heatmap drill all degrade to plain text rather than a dead click), and
  `missedAgentCardEl_` matches the attribute by ITERATION, not a
  `[data-agent-card="…"]` selector — agent names are external CDR text and a
  quote would break the selector string (the `csvSafeCell_` lesson).
  **Both are link-styled `<button>`s kept OUT of the tab order (`tabindex="-1"`,
  UD-4):** a day slice runs to hundreds of rings and that many tab stops would
  bury the page's real controls -- but a bare span was mouse-only, so a button
  (announced, virtual-cursor-activatable, programmatically focusable) with no
  sequential tab stop is the shape; nothing becomes keyboard-unreachable, since
  both destinations are themselves in the tab order. `qsSpotlight_` accepts an
  element as well as an id for this (agent cards are keyed by name, which
  makes a poor id fragment).
- **"These rings are one call" has ONE definition:
  `groupConsecutiveByCall_` (script-1-core.html), R17i.** Consecutive entries
  sharing a `parentId` on the same `date`; returns runs (`{start, end,
  length, isRun}`) covering the input exactly, and renders nothing itself.
  The rule used to be written twice — `missedAgentsHtml_` and
  `missedSliceListHtml_` — with nothing making the copies agree; change the
  key in one place and the two surfaces silently disagree about what one call
  IS while both still look right. Pinned by
  `tests/unit/call-grouping.test.js`, which lifts the function out of the
  fragment by brace-matching and exercises it directly (the first unit
  coverage of client-fragment logic; the rendered-UI gate can only see THAT
  grouping happened, not that both surfaces used the same rule) and also
  asserts both call sites still call it. **Two properties are load-bearing:**
  adjacency is part of the rule (a re-rung parent later in the list is its
  own event, not a group spanning the rings between), and a ring with no
  `parentId` never groups (in DQE only abandoned rings carry an id, so
  grouping on null would fuse unrelated rings into one "call").
  **The RENDERINGS stay deliberately different and must not be "unified":**
  the agent card has no visible "rang N×" caption (owner, R17a: hover only)
  and puts the siren + id badge on the LAST ring, while the lens shows the
  count and puts them on the FIRST row. The two also consume different
  sequences, so the runs mean different things — a card iterates ONE agent's
  rings (a run is that agent rung repeatedly), while a lens iterates a slice
  sorted chronologically ACROSS agents (`missedSliceFilter_`), so a run there
  can span agents. That is exactly why the helper returns runs and lets each
  caller phrase them.
  **R17d/R18: the Calendar is available at EVERY window length, for EVERY
  calendar-capable metric.** The 14–366-day span rule is gone. R17d dropped it
  for the TEAM metrics and left it on the QUEUE metric only because
  `queueHealth.dailySeries` is window-scoped and no year-scoped queue series
  existed; R18 (item 8) added `queueHealth.ytdDailySeries` — a dept-total daily
  series accumulated inside `QCDReport.gs`'s EXISTING 12-month trend pass (no
  extra read, no second query) and passed through `computeInsights_` — so the
  queue metric now takes the same two-way route: window-fills-a-calendar →
  `queueHealth.dailySeries`, else the YTD series. `insCalendarUsesYtd_`,
  `insCalendarEligible_`, `insCalendarIneligibleReason_`, the trend header and
  `insRenderTrendCalendar_` all branch on `insActiveTrendMetric === 'queues'`
  to pick the queue pair over the team pair; the queue header derives its span
  from the series' own first/last row rather than `trendYtd.from/.to`, since
  QCD history need not start the same day the DQE history does. The remaining
  ineligible reasons are ATT (line-only), a non-abandoned-% queue metric
  (line-only), and genuinely having under two days of data.
  For the TEAM metrics a window that can't fill a calendar
  falls back to `trendYtd` — the server's Jan-1-to-end-date daily series
  (since `insights` v25), roster-gated and accumulated inside the existing 12-month
  trend pass, so it costs no extra read. `insCalendarUsesYtd_` is the single
  decision (window fills a calendar → use `trendDaily`; else → YTD if it has
  more than one day), and `insCalendarEligible_` / `insRenderTrendCalendar_`
  / the trend header all read it, so they cannot disagree about which series
  is on screen. In YTD mode the month list, the month-reset key and the
  in-window cell gate ALL come from `trendYtd.from/.to` — driving any of them
  from `meta` would blank most of the year. **The grid MUST stay captioned**
  (`.ins-cal-ytd-note`, which names the SELECTED window since the header
  already names the YTD span): cells that describe the year sitting under a
  page scoped to one day read as that day's data, which is the misreading the
  old refuse-to-render gate avoided by showing nothing. **The day-drill's
  out-of-window branch moves the DEPT controls**, not just `ins-from`/`ins-to`
  — under YTD most clicks land outside the window, and rewriting the Insights
  window alone re-creates the split-range state R16g removed. It sets
  `from-date`/`to-date` + calls `refresh()`, and a one-shot `insCalDayPending_`
  re-lands on the Daily breakdown after the cascaded Insights render (read and
  cleared unconditionally, the `insScrollPending_` leak discipline). (#9→R16c) the separate **Email summary** is RETIRED —
  `sendInsightsReportEmail` sends ONE consolidated email (a legacy
  `style` param is ignored): takeaway + rollup tiles + the behind-team
  block (`insEmailBehindBlock_` — answer rate below the team average, min
  `INSIGHTS_EMAIL_MIN_CALLS_`=10 answerable calls — a PLAIN DEFINITION,
  deliberately not a replica of the client tier classifier) + the
  per-agent table filtered to agents WITH activity (the legend counts the
  hidden). NB the manager DIGEST's insights format reuses
  `insEmailReportRows_`, so it inherits both; same auth,
  same compute, same caller-recipient as the full email.
- **Guided onboarding tour is client-only (#5).** A self-built
  coachmark walkthrough (no dependency): `initTour_` / `startTour_`
  in script.html + `.tour-*` styles. Spotlight = a `#tour-highlight`
  box with a huge `box-shadow` that dims everything else (click-through;
  only the `#tour-tip` card is interactive); reduced-motion aware.
  Steps (`tourAllSteps_`) anchor to stable IDs (`#page-title`,
  `#freshness-pill`, `#ov-trend-chart`, `#ov-period-bar`,
  `#my-dept-btn`, `#escalations-btn`,
  `#reports-menu-btn`, `#help-fab` -- the `#ov-launcher` step folded
  into the Help closing step when R10-1 moved the quick-start chips
  into the Help modal; the Insights step folded into the My Department
  step when Round-16b retired the top-nav Insights tab) and `tourVisibleSteps_` drops any
  target that's missing or hidden (so admin-only/not-yet-rendered
  elements are skipped gracefully -- e.g. the freshness pill before
  data loads, or -- since Batch F added the `#ov-trend-chart` /
  `#ov-period-bar` steps, both inside the data-gated `#ov-body` -- those
  two on a cold first load before the Overview payload reveals the body;
  they always show on replay + warm loads, the established freshness-pill
  pattern). The nav-button step bodies also describe the newer per-page
  surfaces they open (My Department's team strip + range Queue tiles +
  inline Missed report; Insights' header date controls + the R9-3 shared
  date window) since those live off the Overview landing and can't be their
  own visible steps. Auto-runs ONCE for first-time visitors (localStorage
  `cdr.tour.done`, gated to the Overview landing, and -- 2b -- to the
  Overview SETTLING: `onOverviewSettled_` fires once on the first cache
  paint, success or failure of `ovLoad_`, replacing a fixed 1.2 s timer
  that started the tour over a skeleton on a slow first load) and
  is always replayable from **Settings -> "Take the tour"** (`#tour-replay-btn`
  lives in the Settings modal, dashboard.html; the replay handler closes the
  SETTINGS modal via its own close button -- the F-42 focus-trap discipline --
  before starting the tour, C-2) **and, since R10-1, from the Help modal's
  `#help-tour-btn`** (same close-then-start discipline; the tour's closing
  step always pointed users at Help, so the button now exists there).
  **Focus (C2-11):** the tip is a `role="dialog" aria-modal="true"`, so it
  TRAPS Tab (`trapFocus_($('tour-tip'))`) and starts on **Next** rather than
  Skip, `tourFinish_` releases the trap and returns focus to whatever opened
  the tour (`tourOpener_`, falling back to `#page-title` -- the Settings
  replay button has closed its own modal by then), and `tourShow_` moves
  focus off **Back** when step 1 hides it. The document-level `tourKey_`
  shortcut maps Enter to Next ONLY when focus is not already on a tip button;
  a focused button fires natively, and handling Enter in both places stepped
  the tour twice per keypress. No server endpoint / cache bump -- part of
  the same client-only anti-intimidation layer below.
- **Insights floating admin A/B remote is client-only (R11-J).** A small
  collapsible fixed card (`#ins-ab-panel`, bottom-right above the Help FAB)
  for live A/B testing of the Insights view toggles -- Agents Cards/Chart,
  the trend chart's Scope Team/Agent (MD3), Trends Line/Calendar, and the
  trend Metric select (the Basis row went with the basis sub-toggle, MD4).
  It's a REMOTE, not a parallel state: each button FORWARDS a `.click()` to the
  real segmented control (`ins-cards-view-toggle` /
  `ins-trend-scope` / `ins-trend-render-toggle`) and the select mirrors `#ins-trend-metric`, so all
  existing state/prefs/render wiring fires ONCE; `insSyncAbPanel_` (called from
  `insApplyCardsView_` + `insRenderTrendChart_`) reflects live state +
  calendar-eligibility back onto it. Admin-gated via `data-admin-only`; it lives
  INSIDE `#insights-page`, so it auto-hides on every other page and during
  view-as-manager; hidden ≤900px. It changes ONLY the admin's own view (their
  `cdr.ins.prefs`), never another user's -- it is not a way to set a global
  default. No server endpoint / cache bump.
- **Anti-intimidation layer is client-only; keep it that way.** Four
  pieces, all in script.html/styles.html with no server endpoints or
  cache bumps: (1) **answer-first headlines** -- every report's results
  open with 2-3 plain sentences via `reportHeadline_` + per-report
  `*Headline_` composers (each guards its no-data case). **R11-M: a
  per-user Settings toggle ("Show report summary banners", localStorage
  `cdr.headlines`) hides ALL `.report-headline` banners via `body.headlines-off`
  for users who find the tone distracting; the `report-headlines` UI flag is
  the admin-global equivalent.** The headline is
  a STATUS-TONED banner (redesign): a composer may return
  `{sentences, tone}` instead of a bare array, where `tone` comes from
  `headlineTone_` using ONLY the two company standards -- the ANSWER TARGET
  (R23: seed 80% + a 10-pt amber band, CSR 92/2; admin-tunable via the
  Op State #37 properties, resolved per dept) and the fixed
  4% abandon threshold (answer >= target -> green "On track"; answer <
  target OR abandon >=5% -> orange "Watch");
  absent metric / bare-array return -> neutral "At a glance". Wired for
  Insights (team answer rate) + Inbound (abandon/answer);
  Missed + comparison-mode stay neutral. **EXCEPTION (IR1): the Individual
  Report (single agent) uses `irHeadlineTone_` instead -- PEER-AWARE:
  agent >=92% -> "On track"; below 92% but AT/ABOVE the team avg -> NEUTRAL
  (owner ruling: beating a struggling team isn't "Watch"); below the team
  avg -> "Watch". So an above-team agent under 92% no longer reads red.**
  `.report-headline.is-good`/
  `.is-warn` tint the box + badge. (2) **Quick-start
  question launcher** (`initOverviewLauncher_`) -- the four question
  chips live in the HELP MODAL's `.help-quickstart` strip since R10-1
  (`#help-launcher`, injected from the one `launcherRowHtml_` builder;
  clicking a chip closes Help via its own close button -- the F-42
  focus-trap discipline -- then navigates). They previously rendered
  pinned atop all three pages; the owner moved them for screen space.
  Three chips route into Insights ("team lately" ->
  the rollup tiles, "abandons" -> Queue health, "agents struggling or
  improving" -> the per-agent cards -- REPOINTED from the Individual
  Report's primed setup form, owner note; IR stays reachable via the
  Reports menu + card drills); each landing scrolls to and briefly
  SPOTLIGHTS its section (`qsSpotlight_` + `.qs-spotlight` accent-ring
  pulse, reduced-motion aware, consumed one-shot via `insScrollPending_`
  at the end of `insRenderReport_`). Insights auto-runs via the one-shot
  `insLauncherAutoRun_` flag consumed in `insRenderAgentList` (the
  race-free post-roster point); the Missed chip sets the page dates to
  the latest DQE date, opens the dept page, and arms the one-shot
  `deptMissedScrollPending_` scroll+spotlight (the standalone Missed
  Calls modal is retired -- the inline section is the report). (3) **Metric glossary** -- `METRIC_GLOSSARY_` is the ONE
  place metric definitions live; `initMetricGlossary_`'s debounced
  MutationObserver applies them as `title=` to `th` + KPI-label
  elements + adds `.gloss` (which renders a circled-`i` `::after`
  indicator that FADES IN on hover/focus only -- not always-on -- via
  opacity so revealing it never shifts the label). A styled,
  ACCENT-BORDERED popover (`initGlossTooltip_` -> `.ds-tooltip`, border
  `var(--accent)`) replaces the unstyleable native `title=` tooltip on
  hover: one shared element, positioned via event delegation, reads the
  def from `title` and stashes it in `data-gloss` while shown to suppress
  the native popover (restored on leave -- the applier skips `data-gloss`
  elements so it can't re-add the title mid-hover). High-value terms
  (% answered / abandoned % / ATT / violations / TTT) get a RICH variant
  from `METRIC_GLOSSARY_RICH_` -- a bold title + def + an optional
  92%/5% benchmark chip -- stored on `data-gloss-rich` and rendered via
  innerHTML (dev constants only); `show()` prefers it + toggles
  `.ds-tooltip--rich`, else falls back to the plain-text `title`.
  Non-`.gloss` native `title=` tooltips (header buttons etc.) stay native.
  Add new terms to `METRIC_GLOSSARY_` (and a rich entry to
  `METRIC_GLOSSARY_RICH_` if it's a standards metric), NOT as inline
  `title=` in render code (the applier never clobbers an existing title,
  so per-callsite titles would shadow the dict). The one exception is an
  element the applier cannot reach (it matches `th` + KPI labels only): a
  chip or inline outcome word then takes its `title=` from ONE shared
  constant, never per-callsite text -- `OB_CONNECTED_DEF_` (script-1-core)
  is that constant for outbound "Connected", feeding both the glossary keys
  and the Caller Lookup / agent-day / call-path chips (pinned in
  `outbound-report.test.js`). (4)
  **Benchmark tints** -- `benchValueCls_(label, formatted, symmetric,
  surface?)` applies the ONLY two company-wide standards: the answer-rate
  TARGET (-> `.bm-target` sage at/above; `.bm-watch` amber within the band
  below; `.bm-bad` red past it -- R23 three-tier, resolved per dept via
  `answerStdFor_`; ADMIN-TUNABLE via the
  `ANSWER_TARGETS` Script Property -- Alerts modal "Answer-rate
  standards", Op State #37 -- with per-surface overrides `direct` /
  `inbound` for the two reports whose answer rates are different call
  populations; read through `answerTarget_(surface)` client-side /
  `getAnswerTargets_()` server-side, NEVER a literal 92) and the FIXED
  4% abandon threshold (-> `.bm-over` warn; baked into the QCD
  Violations history written at import, INV-50 -- never tunable) on KPI tile
  values (IR/Insights/Inbound) + inbound abandon-% cells. Default
  is BINARY (highlight only the notable direction -- tables, IR tiles).
  The `symmetric` flag (passed `true` by the ds-kpi tiles -- `dsKpiTile_`,
  `inboundKpiTile_`; the retired Compare Ranges' `crTeamTile_` was the
  third) tints BOTH sides of the SAME 92%/5%
  standard, so a below-target answer rate reads orange "watch" and a
  healthy abandon rate reads green instead of plain black. Still no
  invented thresholds (only %-formatted answer/abandon values tint;
  counts/durations stay neutral); dept-specific alert thresholds stay
  with the Alerts engine. The bm-* tint wins on `.ds-kpi__value`/`__foot`
  via the two-class overrides in `styles.html` (the ds-* layer lands
  after `.bm-target`/`.bm-over`).
- **Deep-linking to a specific department: `#/dept?dept=<name>`.** The Daily
  Call Queue Report email hangs this on each department's banner line so a
  recipient lands on THAT dept's My Department page. **It is not a security
  boundary and must not be read as one** -- `assertDeptAccess_` gates every
  report endpoint server-side and rejects a dept outside `user.departments`
  whatever the client sends. What the client's `SHARE_STATE_['/dept']` provider
  adds is graceful failure: a dept the viewer does not hold is IGNORED and they
  land on their own, rather than being shown a server error for a link they were
  emailed -- and the queue report's subscriber list is not the Access Control
  roster, so that case is expected rather than exceptional. Matching is EXACT
  (INV-04); the dept is `encodeURIComponent`-ed because names carry spaces and
  `&` (`Eligibility MM&R` would truncate otherwise). A single-dept manager has
  no selector, so it is a no-op for them either way.
- **The sub-queue scope SWITCHER is retired; the group header is the control.**
  A parent dept's My Department table is always the combined view, grouped per
  dept, and each group's heading row toggles its agent rows. Collapsing KEEPS
  the department's subtotal on screen -- that is the whole point of the
  disclosure, and it is what made the tabs redundant: "<dept> only" is the
  combined view with the sub-queue collapsed. The tabs cost a server round trip
  per view to show the same thing, and put the reader in a mode they had to
  track. Default is EXPANDED (nothing hidden on open); state persists per parent
  in `cdr.dept.subqcollapse`. The client no longer sends `subScope`; the server
  still honors it. A sub-queue's group header also carries the ONLY route to its
  own missed calls (Phase 3 cannot merge that section without double-counting
  queue abandons) -- the button re-scopes the section and the scope note offers
  the way back. `cdr.dept.subscope` is an orphan key, swept on load by
  `sweepOrphanPrefs_()` (#5, Round-16) -- read-before-remove, so the steady
  state stays write-free (the objection that previously kept it in place).
- **A control whose only state is a class is a control with NO state, and a
  driver that asserts the class cannot tell the difference.** The retired tabs
  carried `is-active` while `.segmented` only styles `.active`, so they had no
  visual selected state for three phases -- unnoticed because a standing
  explanation banner had been doing that job by accident, and it was removed in
  favour of per-tab `title` tooltips. Assert a control's state by its RENDERED
  effect, never by a class name: `drive-subqueue.js` reads the group header's
  COMPUTED `cursor`, and the aggregate-row check measures rendered `font-size`.
- **The DEV OVERLAY is a presentation layer, and its admin check is cosmetic
  (O-11).** `#dev-overlay` is an admin-only diagnostics panel — captured client
  errors, `google.script.run` timings/failures, app state, and a registry of
  admin-gated server diagnostics. Toggle: **Ctrl/Cmd+Alt+D** (Chrome reserves
  Ctrl+Shift+D) or the `#/dev` hash; persisted in `cdr.dev.overlay`.
  **The security rule that must not erode:** a localStorage flag is not
  authentication — anyone can set one — so the `role === 'admin'` check only
  keeps the panel out of a manager's way. Every diagnostic it invokes keeps its
  own `assertAdmin_()`, and the panel renders only what the server already sent
  THIS viewer. Never move an authorization decision into it, and never add a
  `DEV_DIAGNOSTICS_` entry pointing at a callable that is not admin-gated
  server-side. Entries carry `writes: true` when the diagnostic has a side
  effect (`runLiveSmoke` / `runNeonCoverageCheck` both email admins and stamp
  outcome properties) — those confirm before running.
  **App state is identifiers and flags ONLY, never a payload:** the Overview
  blob alone is ~27 KB, and re-rendering data the viewer is already looking at
  costs memory and screenshare exposure for nothing.
  **Why it exists:** two production bugs survived because the client records
  nothing — the dept selector threw `ReferenceError: prLastRoster is not
  defined` on every admin click, and CSS after `</st` + `yle>` rendered as
  visible text. Before this the client had ZERO `window.onerror` handlers and
  one `console.error` in ~20K lines.
  **The RPC probe is the risky part.** `google.script.run` is a getter that
  returns a FRESH, STATEFUL runner per access (it holds the handlers set on
  it), so the probe must re-invoke the original accessor every time — capturing
  one runner at install leaks chain A's handlers into chain B, which shipped in
  the first draft and was caught by `drive-devoverlay.js`. Comparing two reads
  for identity does NOT detect it (a new Proxy is minted either way); the check
  has to be behavioural. The whole install is try/caught and any doubt leaves
  `google.script.run` untouched — instrumentation is worth zero failed RPCs.
- **The keep-last-good (SWR) store is MULTI-SLOT, and that is the point.**
  `reportLastGoodWrite_` / `reportLastGoodRead_` (script.html) keep up to
  `REPORT_LASTGOOD_SLOTS_` (=4) signature-keyed entries per report, most-recent
  first. It was ONE slot, which made every A/B toggle a full server round trip:
  flipping the My Department sub-queue scope back and forth -- or two date
  ranges -- overwrote the other side's entry every time, so the return trip
  always missed. Correctness was never at risk (a signature mismatch is a MISS,
  never a wrong payload); it was purely slow, which is the kind of thing no
  assertion watches. Bounded on purpose: a big-roster summary payload is tens
  of KB against a ~5 MB localStorage budget shared with every other `cdr.*`
  key, so eviction is least-recently-WRITTEN and a quota error falls back to
  keeping only the newest entry. It also adopts the pre-multi-slot
  `{sig, at, data}` shape as a single entry rather than discarding a usable
  payload written by an older session. `drive-subqueue.js` asserts the store
  holds both scopes with DISTINCT signatures.
- **Per-report client prefs in localStorage.** Each report persists its
  own form state under `cdr.ir.prefs.v1:<email>` (via `irPrefsKey_()`, L3)
  and `cdr.ins.prefs.v2:<email>` (via `insPrefsKey_()`). **BOTH keys are
  PER-USER** (the `reportLastGoodKey_` pattern) -- their blobs store the
  agent selection, which must not restore for a different viewer on a shared
  machine; pre-per-user blobs under the bare `cdr.ins.prefs.v2` AND the bare
  `cdr.ir.prefs.v1` (IR was per-user'd later, L3) are orphans. The
  retired Performance / Compare Ranges reports' `cdr.pr.prefs.v1` /
  `cdr.cr.prefs.v1` are orphans too. **All six documented orphan keys are now
  deleted on load by `sweepOrphanPrefs_()`** (script.html, #5 Round-16; called
  first in `init()`, read-before-remove so a clean store costs no writes) --
  add a newly-orphaned exact key THERE, and never list a key that is still
  read as a migration fallback (the superseded `cdr.ov.cardperiod` /
  `cdr.ov.tableperiod.v1` stay un-swept for exactly that reason).
  Bump the trailing version when the prefs schema
  changes; older saved blobs are silently dropped if JSON parsing
  fails. The chrome layer also writes `dash-mode` (light/dark toggle),
  `dash-theme.v1` (warm / cool / clinical paper theme), and
  `cdr.charts.tooltips` (R11-G global chart hover-card on/off, Settings
  → "Show chart hover cards"), and `cdr.headlines` (R11-M report summary-banner
  on/off, Settings → "Show report summary banners" — `off` adds
  `body.headlines-off`, whose CSS hides every `.report-headline`; the
  `report-headlines` UI flag is the admin-global equivalent), plus the
  R12 view prefs: `cdr.ov.axiszoom` (Overview chart Full⇄Fit; default
  `fit`, R12-8b), `cdr.ins.abpanel` (the admin A/B VIEWS card's
  open/collapsed state; default collapsed, R12-11), `cdr.ov.window`
  (R12-19: the ONE Overview window driving cards + agent table --
  superseded `cdr.ov.cardperiod`/`cdr.ov.tableperiod.v1`, migrated
  table-pref-first), `cdr.dept.rowdensity` (R12-16 compact rows),
  `cdr.dept.trp.period` (R18 item 1 — the Team Rings panel's
  Range/Yesterday/MTD period; default `range`),
  `cdr.dept.side.collapsed` (P4 follow-on — a JSON list of the My Department
  side panels the viewer folded to their header; garbled or blocked storage
  reads as "none folded" and the control still works for the session), and
  `cdr.dev.overlay` (O-11 dev overlay open/closed; ADMIN-ONLY and read only
  after the role check — it is a display preference, never an entitlement,
  and a manager setting it by hand gets nothing) — the theme
  picker re-reads these on every render so no cache bump is needed when
  palette tokens change. Default for first-time visitors
  (no `dash-theme.v1` value) is `cool` since the Phase A redesign
  rollout (commit 99e7253); explicit saved values, including `'warm'`,
  are preserved untouched. The `:root` tokens in `styles.html` remain
  the warm palette as the fallback for returning explicit-warm users
  (whose body carries no `data-theme` attribute). The Overview also
  stale-while-revalidate-caches its last successful payload under
  `cdr.ov.cache.v1:<email>:<role>` (Phase 5 / decision C6) — keyed per
  VIEWER so a cached blob never paints for a different user on a shared
  machine, and only the already-personalized payload the client received
  is stored (the server strips admin-only fields per-viewer first, INV-39).
  `ovLoad_` paints it instantly then revalidates; best-effort (any
  storage/parse error falls back to the normal fetch, and the live fetch
  always runs). **MFC-10: the snapshot stores the build stamp and its write
  time, and is painted only by the build that wrote it, within 7 days
  (`ovCacheUsable_`); `ovPaintCached_` drops one whose paint throws and falls
  through to the ordinary load.** So a payload-shape change needs no key bump
  on a `deploy.sh` deploy -- the stamp moves; a bare `clasp push` ships no
  stamp, and there the try is the only guard.
- **`hidden` does not hide an element whose class sets `display` (MFC-2).**
  There is no global `[hidden] { display: none }` rule, so the attribute loses
  to any class rule -- `.ir-row { display: grid }` drew the Insights "Compare
  against" row CA-2 had marked hidden. A class that sets `display` and is ever
  used with `hidden` needs its own `.cls[hidden] { display: none; }` (as
  `.ir-row`, `.dtf-rest`, `.dept-team-strip`, `.coaching-gate-field` have).
  What enforces this: nothing -- prose only (FO-262-42 is the sweep).
- **A row action's failure goes where it can be seen (MFC-3).** On the
  Escalations worklist `escRowError_(id, msg)` writes to the card's inner
  `.esc-row-error` span only while that span is on screen; inside a folded
  block (or with no span at all) the message goes to the card's
  `.esc-card-error` line, which every card carries outside every fold. A new
  card action reports through `escRowError_` and needs nothing else.
- **A "this came from the sheet copy" caption takes its reason from
  `neonWhy_(meta, past)` (script-1-core, SIG-8)**, never a typed "Neon is
  unreachable": the payload's `fallbackReason` says whether Neon was down, took
  too long, or failed the read. `status-signals.test.js` fails on a hard-coded
  one in the four report fragments; the emailed copy uses the server twin
  `perCallFallbackWhy_`.
- **`window.__EXCEPTION_DAYS_DEPT__` (MFC-11)** is `{ dept: [iso] }` for the
  viewer's own departments: the one-department exception days, beside the
  all-department `__EXCEPTION_DAYS__`. `isCompanyHolidayIso_(iso, holidaysOnly,
  dept)` reads it only when a department is passed -- today by the IR
  comparison preview (`irRunDept_`), mirroring the server's
  `computePriorWindow_(from, to, dept)`.
- **The diagonal wave, and where a spotlight has to stop scrolling (R18b,
  owner).** Two small motion/geometry rules that are easy to reimplement
  wrongly. (1) `waveIn_(container, selector)` (script-1-core) staggers a grid
  so it arrives top-left → bottom-right. The rank is MEASURED from each
  element's own position inside the container, never derived from its index:
  the callers' grids reflow with the viewport, so an index diagonal is right
  at one width and meaningless at another. It skips entirely under
  `prefers-reduced-motion`, caps the stagger at `WAVE_MAX_STEPS_` so a big
  grid still feels prompt, and the `.wave-in` class uses `both` fill and is
  removed on `animationend` — an element whose animation never runs must
  still end visible, and a re-open must not inherit a stale delay. Callers:
  the per-agent missed cards on expand, and the abandon heatmap on render.
  (2) The per-agent missed cards live in `#dept-missed-agents-fold`, CLOSED by
  default (`cdr.dept.missedagents`) with the agent COUNT on the summary — a
  collapsed section that doesn't say how much it hides gives no reason to open
  it. The cross-link spotlight still reaches a card inside it, because
  `deptMissedJumpToAgent_` opens the whole `<details>` chain first. (3)
  `qsSpotlight_` scrolls through `scrollFullyIntoView_`, not
  `scrollIntoView({block:'start'})` — that put the target's top at the
  VIEWPORT top, i.e. underneath the pinned controls strip, so the very card it
  was drawing attention to was the part that got covered. The helper measures
  the sticky inset from each candidate's resolved `top` + height (not its
  current position: the scroll being computed is the one that pins it),
  scrolls the minimum distance that clears it, and never pushes the top back
  under the strip when the element is taller than the space.
- **The Overview DQE-silence badge is a LABELED different lens, never a
  substitution (R18d).** When the server ships `dqeSilence` on a dept
  (since `companyOverview` v28 — zero DQE rings over the trailing 7 chart days while
  the mapped queues show QCD volume, the Field Ops Power blind-spot shape),
  `ovBuildDqeSilenceNote_` renders a warn-railed block on the grid tile AND
  inside the sub-queue card's expanded detail (+ a compact ⚠ on the collapsed
  strip — a child dept can go dark too, and Spanish/PAK only render as strips).
  The design rule that must survive any restyle: these are QCD numbers —
  CALLS with an abandon-threshold semantic — and the tile's normal stats count
  RINGS, so the fallback must stay visibly a different lens with its own
  labels ("queue calls", "abandoned %"). Feeding the QCD figures into the
  Rung/Ans/Miss/answer-% slots to make the tile "look alive" would show a
  number that silently changed species — the exact misread the R12-4 no-data
  dash exists to prevent, one level worse. The quiet R12-4 note still covers
  "no data in this window yet"; the silence badge is its loud upgrade for
  "queue working, agents dark". The PUSH twin is the DQE-silence watchdog
  (Operator State #44) — same detector shape, emailed.
- **A light/dark flip must REBUILD every chart that is on screen
  (`repaintLiveCharts_`, script-1-core).** Chart.js bakes `THEME.*` into a
  chart at CONSTRUCTION, so `refreshChartTheme()` alone changes nothing
  already mounted — the `dash-mode-change` listener has to re-invoke each
  visible builder from its cached payload. This covered the Overview chart
  ALONE until R18 (item 4a), which left every dept-page chart painting the
  light palette on a dark background after a toggle. The symptom is
  deliberately narrow and easy to misfile as a CSS bug: only the gap chart's
  ZERO gridline is drawn in `THEME.ink`, so under a stale light theme it is
  near-black on a near-black canvas and vanishes while the `THEME.line`
  gridlines around it stay visible. **It reproduces on the TOGGLE path only** —
  loading straight into dark builds correctly, so a check that only ever loads
  one mode cannot see it. Two rules for adding a chart to the repaint set:
  guard on the renderer EXISTING (fragments load independently) and on the
  container being visible (`offsetParent !== null`) — rebuilding inside a
  `display:none` container renders at zero size, the C3 draw-on-open trap —
  and wrap each surface in its own try/catch so one stale chart can't block
  the rest. MODAL charts stay out: they rebuild on reopen. `drive-smoke`
  asserts both halves (every on-screen dept chart gets a NEW Chart.js
  instance id, and comes back carrying dark tokens) by reading
  `Chart.getChart(canvas).config._config.options` — note the RAW config, not
  `chart.options`, whose scriptable color resolvers throw without a render
  context.
- **CSS design-token conventions (post-redesign Phase A).** The
  dashboard's design system is centralized in `styles.html :root`;
  three conventions established by commit 99e7253 are worth respecting:
  (1) **`--bad` is for hard errors; `--warn` is for warnings.**
  `--bad` / `--bad-soft` are the deeper red for irrecoverable failure
  states (validation errors, fetch failures, access-denied UI). Only
  `.status-error` currently uses them. `--warn` / `--warn-soft` stay
  the default for negative-valence-but-not-fatal cases (low answer
  rate threshold, abandoned % warning, missed-delta orange,
  regression deltas). Reach for `--bad` deliberately when adding new
  error-state UI; don't blanket-replace existing `--warn` usage.
  **`--stale` / `--stale-soft` (owner 2026-09) is a THIRD semantic: amber
  (hue ~80), for "this data is old" -- the freshness pill past 36h. `--warn`
  sits at hue ~30 and reads as red-orange, i.e. as an error; staleness is a
  caution about age, not a fault. Defined at all five sites `--warn` is
  (light, light-oklch, dark, dark-oklch, the export override) --
  html-include-structure pins that count, so a token defined in one block
  and missing from another cannot ship.
  (2) **`--r: 2px` is the canonical border-radius token.** New UI
  should use `var(--r)` for squared-off corners. Exceptions are
  intentional: `999px` pills/badges, `50%` avatars/dots, skeleton
  blocks (`.skeleton-line` 4px / `.skeleton-tile` 8px), and
  print-mode `border-radius: 0 !important` overrides. Five
  pre-Phase-A 6px / 8px callsites (alerts modal tables, QCD
  modal tables + view toggle, toast) were swept to `var(--r)`
  in the redesign cleanup commit (53d0560); bulk `2px`
  hardcodes (56 callsites) are visually identical to the token
  and intentionally left untouched. Email markup in `Alerts.gs`
  + `Digest.gs` keeps hardcoded radii because mail clients
  don't honor CSS custom properties.
  (3) **Uppercase mono kickers/eyebrows/labels use
  `letter-spacing: 0.18em`.** Mono numerics (blocks with
  `font-variant-numeric: tabular-nums`) use `letter-spacing: 0`.
  Swept across 47 selectors in commit 99e7253; new mono+uppercase
  selectors should match.
  *Copies outside this project:* the two cdr-import CDR Tools dialogs
  (`TransferShapesDialog.html`, `AbandonedFilterDialog.html`) carry a
  hand-copied light-palette token block, since they cannot include
  `styles.html`. A token change here is NOT inherited there; nothing
  enforces it.
  *INV-42 follow-on:* `--bad` / `--bad-soft` are CSS-only — not yet
  mirrored into the JS `THEME` object or `refreshChartTheme()` in
  `script.html`. If a future phase surfaces error states in chart
  colors (Pipeline Health banner, etc.), extend `THEME` with
  `.bad` / `.badSoft` and resolve them via `colorToCanvasRgb_('--bad')`
  or chartjs-plugin-datalabels will silently render empty fills
  on the OKLCH path.
- **`ds-*` shared component layer (Phase 1 redesign — additive).** A
  canonical, token-driven component set lives at the END of
  `styles.html` (`.ds-kicker`, `.ds-section`, `.ds-chip`/`.ds-delta`,
  `.ds-kpi`, `.ds-card`/`.ds-card--rail`, `.ds-table`/`.ds-bar`,
  `.ds-banner`, `.ds-toolbar`/`.ds-seg`, `.ds-modal`) plus
  `.is-good`/`.is-warn`/`.is-bad` status helpers and additive tokens
  (`--r-sm`/`--r-lg`/`--r-pill`, `--shadow-1/2/modal`, `--ease`/`--dur-*`).
  It lands ALONGSIDE the legacy per-report dialects (`ir-`/`pr-`/`al-`/
  `ins-`/`cl-`/`of-`); reports migrate onto it one at a time. **Hard
  rules from the plan's conflict register (`docs/design-update-plan.md`):**
  (1) **`--r` STAYS 2px** — `ds-*` rounded corners use `--r-lg`/`--r-sm`/
  `--r-pill`, NEVER `var(--r)` (which is still the canonical 2px squared
  token); (2) status color is driven by the existing BINARY
  `benchValueCls_` (92% / 5%), NOT the design's invented 85%/8% bands;
  (3) dark mode is inherited via tokens — keep `body[data-mode="dark"]`,
  do NOT add the design's `[data-theme="dark"]` selector. Migrated so
  far: (a) the rollup KPI tile is the shared `dsKpiTile_` → `.ds-kpi`
  (Insights rollup; also the retired Performance Report's — first
  cross-report `ds-*` component, the consolidation thesis; old
  `prKpiTile_` retired); (b) the
  **Individual Report** KPI tile (`irKpiTile`) → `.ds-kpi` via the
  `.ds-kpi--ir` density modifier + the extension sub-elements
  `.ds-kpi__value-row`/`__share`/`__compare`/`__team`/`__prior`/`__spark--inline`
  (the inline share tag + "Team X" average marker + vs-prior row the base
  tile lacked); (c) the **per-agent cards** in Insights (`insBuildCard_`)
  AND (until its retirement) Compare Ranges → `.ds-card--rail`, the classification
  stripe driven by an inline `--status` (improved=accent / regressed=warn /
  mixed=muted, floater=warn); (d) in Insights, the queue-health per-queue
  table (`.ds-table` inside a `.ds-card`). The Insights length-mismatch
  caveat is now an INLINE `.ins-length-flag` next to the compare line (warn
  glyph + hover tooltip, `insLengthFlagHtml_`), NOT a standalone banner;
  (Compare Ranges' `.ds-banner is-warn` died with it). The now-dead `.ir-kpi-*`
  tile / `.ins-card-*` / `.cr-card-*` dialect CSS was swept (kept
  `.ir-kpi-grid` container + `.ir-spark-svg`). The shared `reportHeadline_`
  is intentionally NOT migrated (every report uses it). Report consolidation
  (Part 3) and the nav restructure (Part 6) are parked product decisions,
  not built.
- **Pass-2 design additions (all client-only, additive, reduced-motion
  aware).** Five small `ds-*`/helper pieces from the Pass-2 review
  (`docs/design-update-pass2-review.md`) -- no server compute / cache /
  metric change: (1) **B1 change-flash** -- `dsFlashChanged_(root, scopeId)`
  + `DS_PREV_VALUES_` snapshot `[data-flash-key]` node text per scope and add
  a one-shot `.ds-flash` ONLY on a real change (`hasOwnProperty` guard -> never
  on first paint); wired at the end of `ovRender_` (scope `overview`, so the
  SWR cache->live swap pulses only what moved) and the My-Department
  `render()` (scope `dept:<dept>`, keyed on the answered/missed bar cell). (2)
  **A1 Insights triage** -- whenever more than one card is shown,
  `insRenderAgentCards_` stable-partitions a COPY of `sortedMain` (never
  `insLastData.agentData`, so the Cards<->Chart toggle is unaffected) by
  direction-of-change into "Needs attention" (regressed) / "Mixed" /
  "Improving" tier headers (`insTriageHeader_`, full-width grid items, tones
  warn/muted/good) -- a header renders before each NON-EMPTY tier + an A2 rail
  legend (`insTriageLegend_`); the existing quiet `<details>` stays the bottom
  tier. (Phase 15 made this ALWAYS-ON; it previously rendered the grouping
  only when at least one agent was regressed, so a healthy cohort showed a
  flat ungrouped grid.) (3) **Loaders** -- `dsRingsHtml_` (`.ds-loader--rings`) in
  Caller Lookup's `cl-loading` state; the honest single `.ds-loader--staged`
  bar (one label, no faked stages) on the Overview boot pane. (4) **Overview
  retry** -- a "Retry now" button on the `ovSetRefreshWarn_` banner re-runs
  `ovLoad_(true)`. (5) **Card-entrance motion** -- `.ds-card--rail` fade+rise
  (`ds-card-in`) + status-rail grow-in (`ds-rail-grow`). Deferred from Pass-2:
  count-up, segment-slide, skeleton crossfade, C2 chart-slot spark, D2
  (permission tone). D1b (reports keep-last-good) SHIPPED since -- and
  gained an SWR layer (see the perceived-speed bullet below).
- **Report SWR (stale-while-revalidate) rides the D1b keep-last-good
  store.** `reportLastGoodWrite_/Read_` persist the LAST successful payload
  per (user, report) in localStorage, signature-matched via `reportSig_`
  (agents sorted). Two consumers: (1) `reportFailFallback_` -- on a failed
  fetch, repaint last-good + a warn "couldn't refresh" note (D1b); (2)
  `reportSwrPaint_` -- on a NEW request whose signature matches the stored
  one, paint it IMMEDIATELY with a `status-loading` "Showing your previous
  result for this exact selection — refreshing now…" note, while the live
  fetch always continues behind it. THE INDICATOR CONTRACT: every wired
  repaint path clears its results-status line (IR's renderer clears
  their own; Inbound + Insights use a repaint wrapper that clears
  `*-results-status`), so the note can never outlive the response it
  announced -- live success wipes it, failure swaps it for the D1b warn.
  Wired on: IR (main Generate; the edit-popover path keeps its own
  "Refreshing report…" status), Insights (which also gained the D1b store
  itself here), Inbound, and the My Department table (`refresh()` --
  its SWR paint passes `{swr:true}` to `onData` to skip the missed-section
  fetch so that section isn't fetched twice; the live pass triggers it
  once; a live-fetch FAILURE after an SWR paint keeps the painted table
  under a "couldn't refresh" error instead of wiping it to empty --
  `onError(err, hadSwrPaint)`). `reportSwrPaint_` calls its repaint
  function as `repaintFn(data, {swr:true})` so renderers can skip
  side-fetches on the pre-paint: Insights + Inbound skip their
  `loadAbandonHeatmap_` call (the live repaint fetches the heatmap once).
  Signature matching means a changed dept/range/selection never
  paints another request's stale shape -- those take the normal skeleton
  path. The Overview has its own separate SWR (`cdr.ov.cache.v1` +
  `ovSetCachedIndicator_`). A bounded ring of `REPORT_LASTGOOD_SLOTS_` (= 4)
  entries per report (the D1b store above) keeps localStorage bounded. New report run functions should wire
  all three pieces (write + SWR + fail-fallback) together.

## Overview page **A served payload that is NOT good is never STORED (C2-3):** Inbound
  with `meta.available === false` and Insights whose `queueHealth.error` is
  set render (the empty state / the unavailable note) but skip
  `reportLastGoodWrite_`, so the last REAL report stays the SWR pre-paint and
  the fail-fallback.
- **Dead-end rules (broad-scan Batch 4, 2026-09-17; source-pinned by
  `tests/unit/client-dead-ends.test.js`).** A page that stops telling the
  truth is a bug even when nothing throws. The rules, each with its helper:
  (1) every validation early-return in `runInsReport` / `runIrReport` goes
  through `insRefuse_` / `irRefuse_`, which clear the launcher / drill loader
  and land the message where the user is looking (results status when results
  are up, the form otherwise) -- never a direct `*SetFormError` from an early
  return; the IR edit popover runs the same `subqPickerScope_` one-dept gate
  as the form. (2) An Overview hard error is `ovShowLoadError_` (a `.ds-note`
  + Retry beside the hidden skeleton, reset by `ovClearLoadError_` on the next
  load) -- never text written into `#ov-loading`; an empty `depts` renders
  `ovEmptyStateHtml_`. (3) `datesTouched_` (script-2) is set by every
  user-driven window write (typed dates, preset chips, the chart-point deep
  link) and the async init latest-date snap yields to it; `ovRouteToDept_`
  sets the window BEFORE dispatching the selector change so one fetch
  carries the clicked day. (4) `ovRenderTiles_` re-syncs the chart's solo
  markers itself, so every tile re-render keeps them. (5) The My Department
  SWR pre-paint (`opts.swr`) never re-enables Refresh; a dept switch hides
  the Transfer detail with the other side panels. (6) A row-invoked mutation
  verb (no button element to disable) takes the `mutationBusy_(key)` /
  `mutationDone_(key)` in-flight guard, released on BOTH handlers. (7) An
  admin modal's init failure renders through `adminInitError_(elId, err,
  retryFn)` (escaped message + Retry that restores the loader markup) --
  never `loader.textContent = 'Error: …'`. (8) A `getLatestDataDates` failure
  is toasted and beaconed before the today-range fallback. New surfaces of
  the same shape adopt the helper, not the pattern it replaced.
- **Request lifecycle rules (broad-scan 2026-10-12 Batch 3, pinned in
  `client-lifecycle.test.js`).** (1) A value read at BOOT that the server can
  change during the day is re-read: the latest data dates go through
  `refreshLatestDates_` every 5 min while the tab is visible (and on
  return), feeding every `clampInputsToLatest_` and the pill -- but only the
  boot call (`applyLatestDates_(dates, true)`) may write the date inputs.
  (2) A path that renders from a CACHE claims the same sequence token as the
  fetch path (`AP_.seq++` in `apSelectDay_`), or an older in-flight fetch
  paints over it. (3) Closing a modal claims its report token
  (`reportReqSeq_.ir++` on IR close and open) and cancels a pending auto-run.
  (4) A busy button stashes its idle label ONCE (`dataset.idleLabel`) --
  reading `innerHTML` at run time captures the spinner when runs overlap.
  (5) A write's response handler names what was SENT (capture it before the
  call), never a global it reads at response time, and the controls that
  would change the target are locked in flight (`dcSetBusy_`). (6) A shared
  capture-failure handler releases every busy trigger it can reach,
  `#dept-export-btn` and `insExportBusy_` included. (7) Focus on close goes
  to the first SHOWN element of opener → launcher → `#page-title`
  (`irFocusAfterClose_`); a hidden launcher drops focus to `<body>`. (8) A
  section reload after a write re-reads only that section
  (`alReloadSubscribers_`, the `alCfgApplySection_` rule) and keeps the
  user's unsaved edits elsewhere (the Health UI toggles' dirty flag).
  (9) Auto-refresh timers do nothing in a hidden tab.
- **The Window selector and the chart's range control are ONE option set now
  (R50).** Window (`#ov-period-bar`) drives the dept CARDS and the agent table
  below; Chart (`#ov-chart-range`) drives the trend. They were built apart and
  their option sets diverged -- the chart could show 90 days while the cards
  offered only Yesterday / 30 / YTD, so a manager looking at a 90-day trend had
  no way to ask the cards the same question. Window now offers
  **Yesterday / 30 / 60 / 90 / YTD**, a superset of the chart's
  **30 / 60 / 90 / YTD**.
  **The sync is ONE-WAY, Window → Chart.** Picking a window moves the chart to
  the matching range via `OV_CARD_PERIODS_[p].chartRange`; `Yesterday` maps to
  `null` and leaves the chart alone, because a single day has no trend to draw.
  The reverse is deliberately NOT wired: `ovRenderUserTable_` re-FETCHES per
  window, so a chart→window sync would turn every look at a longer trend into a
  server round-trip. Both paths go through **`ovApplyChartRange_`**, the single
  owner of a range change -- a second copy would have to reproduce YTD's
  on-demand fetch, and dropping it would leave a YTD window charting 90 days.
  Server side, `periods` carries a bucket per option, each an INCLUSIVE N-day
  window ending on the latest date (`last60` = latest-59d..latest). The 60/90
  buckets cost NO extra read -- the DQE fetch already spans the 90-day chart
  window. **A client option with no server bucket falls back to `latest` (ONE
  day) in `ovPeriodStats_`** -- a plausible-looking number, not an error -- so
  `overview-chart-answered.test.js` pins the two sets equal (and the markup's
  buttons against both), and `company-overview.test.js` drives the window
  BOUNDARIES end-to-end. Payload shape changed, so a `companyOverview` bump (v28 then).
  **The tile's QUEUE chips follow the same Window (QD-2, the Overview cache's v29 bump).**
  `ovQcdForPeriod_` (script-3-overview) is the one place that picks them:
  Yesterday reads the latest-QCD-day snapshot (`dept.qcd`), every other window
  reads `dept.qcd.periods[key]` (same boundaries as the DQE buckets, capped at
  the latest DQE date), and a null block means no queue rows in that window --
  no abandoned chip, never a false 0.00%. The abandoned %, "N aban", per-queue
  and Viol chips and the sub-queue strip's Abd all route through it and name
  their window in a tooltip; "viol MTD" stays month-to-date. drive-outbound-e's
  QD-2 checks walk Yesterday / 30 days / YTD.

- **Overview layout: stacked full-width sticky chart + 4-wide grid
  (Pass 3b P2).** The Overview page was restructured from a
  side-by-side grid+rail into a STACK: the 30-day trend chart is a
  **full-width sticky-top band** (`.ov-trend-col`, `position:sticky;
  top:8px; z-index:5`, floated above the grid via CSS `order:-1` so
  the `dashboard.html` markup order is unchanged; **collapsible since
  R11-B5** -- `#ov-trend-collapse-btn` folds the chart + controls to a slim
  strip so the dept cards take the screen, persisted per user in
  `cdr.ov.trendcollapsed`, chart re-measured on expand), and the dept-tile
  grid is **full-width below, 4-wide** (`.ov-dept-grid`
  `repeat(4,minmax(0,1fr))`, responsive 4→2→1). The retired side-rail
  was an intentional `#8` decision; it's safe to retire because the
  tile-hover→line-spotlight link works by **dept-name lookup**
  (`ovSpotlightDept_` matches `ds._deptName`), NOT DOM proximity, so
  the stack preserves it. Sub-queue **children render as compact cards**
  beneath the parent tile inside the `.ov-dept-group` cell
  (`ovBuildSubqCard_`: a strip with name + Ans % + WoW arrow, Abd %,
  violations and alert markers), each **expanding in place on click into a
  near-full card** (`.ov-subq-detail`, `ovToggleSubqCard_` -- DOC-6: the
  older chip + separate full-tile design is gone). The cards sit in the group cell, NOT inside the
  parent card — parent DQE metrics are independent, NOT a roll-up of
  children, so nesting them in would falsely imply aggregation. Chips
  carry `data-dept` so hovering one spotlights the child's chart line
  like a full tile; the expanded full tile keeps the admin route-to-dept
  click. (Superseded the earlier P1-hybrid "indented full child tiles".)
  The pinned band uses a moderate 340px height
  (`.ov-trend-col .ir-chart-wrap`) and un-sticks on short viewports
  (`@media (max-height:640px)`); the condense-on-scroll polish was
  intentionally skipped.
- **Overview trend chart conventions (Phase B).** Multi-dept overlay
  on the Overview page (`ov-trend-chart`): parent depts get solid
  2.2px lines with hue assigned from `IR_CHART_COLORS` in payload
  order; sub-queue children get dashed 1.4px lines (`borderDash:
  [4, 3]`) inheriting their parent's hue via the `colorByDept` map
  built up front in `ovRenderChart_` (so the parent → child color
  inheritance works even if children precede parents in the
  `depts` array). **The chart shows sub-queues BY DEFAULT now
  (`ovShowSubQueues_` defaults `true`) so they behave like other dept
  queues while staying visually linked (dashed + parent hue); the
  `sub-queues` checkbox (`#ov-subq-toggle`, `checked` by default) lets
  the user declutter to top-level depts only, re-rendering from
  `ovLastData`. Grid children are dense expand-to-tile chips (see the
  Overview layout bullet above).** A faint dashed 92% baseline (color
  `THEME.muted`) is drawn at `order: 99` so dept lines stay on
  top; the tooltip is filtered to hide the baseline from per-line
  hover. Fills are intentionally suppressed on this overlaid
  chart -- the soft-area gradient via `irGradientFill_` is
  reserved for single-series IR / PR trend tabs where it reads
  cleanly without 10+ overlapping fills competing. **The trend axis
  skips weekends AND weekday company holidays** -- `trendIsoLabels`
  (built server-side in `CompanyOverview.gs`, plus the shared
  `ovWeekdayIsoLabels_` for the 90-day / YTD chart series) drops Sat/Sun
  AND any `COMPANY_HOLIDAYS` weekday (S5, R11-L via `isCompanyHoliday_`)
  because the weekday-only work window makes them always-no-data, which
  otherwise rendered a sawtooth dip in every chart consuming the axis
  (per-dept card sparklines/arrows, the company sparkline, this chart).
  The Neon/sheet FETCH range stays the full calendar window so no
  weekday row is lost. Unset `COMPANY_HOLIDAYS` = no holidays dropped =
  pre-R11-L behavior (no cache bump, the S5 precedent). **Overview
  dept-grid tiles show a GOAL-GAP MINI LINE CHART (Round-16, replacing
  the R11-L trend arrow)** -- `irSparklineGoal_(vals, color, {goal, band})`
  draws the 30-day % answered series on the same honest 70-100% grown
  band, a dashed line at `answerTarget_('global')`, and fills the area
  BETWEEN the line and the goal (good-tinted above, warn below), so the
  amount of warn fill IS the amount of missed goal. The svg stretches
  full-width (`preserveAspectRatio="none"` + `vector-effect:
  non-scaling-stroke` on every stroke -- the default aspect-preserve
  letterboxed a 70x22 viewBox to ~89px centered; the end dot is a
  zero-length round-cap stroke so the stretch can't lozenge it). Colors
  ride THEME (INV-42). `irTrendArrow_` (the R11-L least-squares slope
  arrow it replaced) is kept in script-6-ir but currently uncalled.
  Sparklines STAY on the roomier
  surfaces (hero tile, company aggregate, expanded sub-queue card) but
  are now HONEST-SCALED there too -- `irSparkline_(vals, color, {band:[70,100]})`
  uses the same grown fixed band + gap-connects nulls (a no-data day no
  longer plots a 0% crash); omitting `opts` keeps the legacy auto-scale
  for count/duration sparks (IR/Insights KPI tiles). **Interactivity (shared `chartSpotlight*` helpers in
  `script.html`):** hovering a legend item dims the others
  (transient preview); clicking one PINS/isolates it (persistent
  dim of the rest -- click again or another to release/switch);
  `skipLabel` keeps the 92% baseline out of the dimming. Hovering a
  dept TILE spotlights that dept's line (`ovSpotlightDept_`, no-ops
  while a pin is active); clicking a POINT deep-links into that
  dept + date's My Department view (`ovHandlePointClick_` ->
  `ovRouteToDept_(dept, iso)`; admins, or a manager clicking their
  own dept's line). **THE COMPANY AGGREGATE LINE
  (owner request 2026-09-18) is a REFERENCE series, not a 15th department.**
  Percentage metrics only -- each registry entry names a `companyField`, and
  only `pct` and `abandonedPct` have one, because a company "answered calls"
  line would just restate the visual sum of the dept lines while a company
  RATE is the one number no dept line can show. It wears neutral ink
  (`THEME.text`) at 3px solid, `order: 0` so it draws in front, and
  deliberately takes NO hue from `IR_CHART_COLORS` -- that ramp carries dept
  IDENTITY and a cycled 15th hue would collide with a real dept. It carries no
  `_deptName`, so the tile-hover spotlight and the point-click deep link both
  skip it (there is no `/dept/Company`), and it joins the spotlight's skip set
  so PINNING A DEPT KEEPS IT VISIBLE -- that comparison is the whole point,
  which is why `chartSpotlightStash_`'s `skipLabel` now takes a LIST
  (`chartSpotSkips_`). It is NOT in the y-axis skip list: a weighted mean
  always sits inside the dept spread, so it can never pin the range, and
  excluding it would leave the axis empty if it were ever the only series.
  **Both figures are VOLUME-WEIGHTED and counted ONCE**, which is the part no
  chart can show you is wrong: the rate arm reuses `companyTrendByDate` (the
  main loop's once-per-(date,agent) map) on the 90-day blob and takes its OWN
  pass on the YTD endpoint, because summing the per-dept maps would
  double-count every crossover agent; the abandon arm is accumulated once per
  QCD QUEUE ROW inside `computeQcdSnapshots_` (returned as `_companyDaily`),
  outside the per-dept fan-out, because a queue listed by two depts and a
  parent rolling up its children would each double-count. It stays all-queue
  under `QUEUE_SPLIT_SCOPE=dept`, matching the hero. **ADMIN-ONLY (INV-39)**,
  by two different mechanisms: on the 90-day blob it rides INSIDE
  `companyAggregate`, which `personalizeOverview_` deletes wholesale (so there
  is no new strip-list entry to forget); the YTD endpoint is
  manager-or-admin with a shared cache, so it computes once and strips on
  serve via `ovStripChartTrend_`, failing closed on every return path
  (cache hit, degraded, fresh). Pinned by `company-overview.test.js`
  (weighting, per-queue dedup, nulls, the strip),
  `overview-chart-answered.test.js` (both payloads, both gates, the client
  treatment) and `drive-smoke.js` (it RENDERS for an admin, is absent for a
  manager, takes no dept hue, and its point sits inside the dept spread).
  **Metric views are a
  registry** (`OV_CHART_METRICS_`, script-3-overview): each entry names the
  per-dept payload field, a `pct`/`count`/`secs` unit, the axis title, an optional
  dashed baseline and a formatter; a tab button's `data-metric` is the
  registry key, and the tab wiring is generic, so a new metric is an entry
  plus a button. Five now: % Answered and **Answered calls (6b)** are DQE
  ring figures; Abandoned calls, Abandoned % and **Avg answer time (MD2)**
  are QCD queue-level —
  different populations, so Abandoned % is not 100 − % Answered and an
  Answered count never reconciles against an Abandoned one (hence the
  "(rings)" / "(queue)" header qualifiers). A count series is null on a day
  with no rows so a weekday gap BREAKS the line; a real 0 renders as 0.
  **Avg answer time (MD2, owner 2026-11-20)** is the time to ANSWER an
  answered queue call -- not talk time -- in whole seconds, weighted by
  answered calls (`ovAvgAnswerSec_` over the `aaSum` / `aaN` pair
  `computeQcdSnapshots_` adds to each day; the queue report's RPT-8 rule),
  from each dept's DIRECT queues like the abandoned views, and null on a day
  with no answered queue calls. Its `secs` unit draws an m:ss axis whose ends
  and ticks snap to one clock-friendly step (`ovFmtSecs_`, `ovSecsStep_`).
  There is NO target line (no answer-time standard exists), and its Company
  line is ADMIN-ONLY: the series rides `companyAggregate` / `company` and is
  on neither non-admin allowlist (INV-39), so a manager's chart draws none.
  Pinned by `overview-chart-answered.test.js`, `overview-qcd-snapshot.test.js`,
  the CH-4 golden and `drive-smoke.js` (both roles).
  An axis-zoom toggle button (`ov-axis-zoom-btn`)
  flips the y-axis between Full (0-100%) and Fit (auto-scale to the
  data range) — **Fit is the DEFAULT since R12-8b** (owner: lines
  cluster at 85-95%, so Full rendered ~80% dead plot); the choice
  persists per user (`cdr.ov.axiszoom`). The same `chartSpotlight*`
  legend spotlight is reused by the QCD multi-queue chart.
  **R11-G auto-zoom-fit on solo (shared, all spotlight charts):**
  `chartSpotlightFitAxis_` auto-fits the y-axis to just the PINNED
  (soloed) series whenever the pin set changes (called from
  `chartSpotlightApplyPins_`); un-solo restores the build-time axis
  stashed by `chartSpotlightStash_` (`_origYAxis`). It reads scalar or
  `{x,y}` data and caps a percent axis at 100. The manual Overview
  Full/Fit toggle was KEPT -- it still fits ALL lines and composes with
  the stash/restore (the stash captures whatever the toggle built).
  **R11-G tooltip behavior (shared `chartTooltipPinFilter_`, set as the
  Chart.js default tooltip `filter` + composed into the Overview-baseline
  / QCD-threshold per-chart filters):** (5a) when a chart has soloed
  series, the hover card shows ONLY those; (5b) a GLOBAL "Show chart
  hover cards" Settings toggle (`cdr.charts.tooltips`, flag
  `CHART_TOOLTIPS_OFF_`) turns the card off across every chart by
  filtering out all items -- live on the next hover, no per-instance
  update, and the hovered point still highlights.

## Sub-queue relationship bar + grouped rows (My Department, Phase 1)

**Round-16 (owner): the relationship BAR is HIDDEN** — the "Combined
view…" banner, the child's upward pointer and the `subqSplitChip_`
"all queues" chip all sit behind `SUBQ_BAR_HIDDEN_` (script-5-dept; the
render code is intact — flip the constant to restore). The grouped table's
own subheaders + subtotals carry the relationship now, and the chip's B-1
mapping-mismatch signal surfaces only via `auditQueueSplitAttribution()`
(Operator State #41). The paragraphs below describe the bar as built, for
whenever it returns.

`#dept-subq-bar` sits above `.agents-table-wrap` and is rendered by
`subqRenderScopeBar_(state)` on every table paint. It renders whenever a
sub-queue relationship exists in either direction. That is the point of the
feature: before it, a parent-dept manager had no way to learn that a sub-queue
existed at all.

- The three-way scope switcher this bar once carried is **retired** — see
  "The sub-queue scope SWITCHER is retired; the group header is the control"
  above for what replaced it and why. The client no longer sends `subScope`;
  the server still accepts it and still owns the default (combined for a
  parent, own otherwise), so nothing here should hardcode that default in a
  second place.
- A CHILD dept renders the upward pointer only. One level, matching the server.
- `subqRowGroups_` returns grouped tbody HTML, or **null** when there is nothing
  to group -- a single-dept payload then takes the unchanged flat path, which is
  what keeps 11 of 14 depts byte-identical.
- Group order follows `meta.deptsShown` (parent first). Sorting stays GLOBAL and
  applies INSIDE each group, so a manager's chosen sort still means what it did.
- `subqSubtotalRowHtml_` renders a dept's own subtotal from `deptGroups`; the
  Source column is blanked (no aggregate). Styled QUIETER than the totals row on
  purpose: a subtotal is a reading aid, the grand total is the answer.

## Sub-queue picker groups (IR + Insights, Phase 2)

`irBuildAgentListHtml_(agents, activeAgents, activeFloaters, subQueueGroups)` --
the shared builder both report pickers use -- renders one collapsed
`<details class="ir-agent-details-subq" data-subq-dept="...">` per sub-queue,
after the Active / No-activity / Floaters groups.

- The group is **not** muted. Inactive and floater groups are de-emphasised
  because you rarely want them; a sub-queue is a department and a first-class
  choice.
- `subqPickerScope_(listEl)` reads the checked boxes and returns
  `{dept, mixed}`. `dept` non-null means the whole selection sits in one
  sub-queue group, so the run targets that department. `mixed:true` means the
  selection spans departments and the caller must REFUSE it -- the team
  average/rollup is per-dept (INV-25/27), so a mixed run would compare agents
  against the wrong team. Both `runInsReport` and the IR generate handler do
  this before building their request.
- The group carries an inline note saying the run will use that department's own
  team average, so the behavior is visible before the click rather than
  surprising afterwards.

## Combined-view CSV + the missed section's scope (Phase 1 follow-up / Phase 3)

`exportTableCsv_` gains a leading **Department** column only when
`meta.deptsShown.length > 1` and `state.deptGroups` exists — so a single-dept
export is byte-identical to before. Rows are emitted per department followed by
that department's own subtotal, then a grand total labelled `All shown`.

**No group-header pseudo-rows.** The on-screen table uses them because a human
reads top-to-bottom; a spreadsheet reader wants a Department COLUMN it can pivot
and filter on, and banner rows break both. The two surfaces differ on purpose.

The download filename gains a `_subs` / `_all` tag from `meta.subScope` so
exporting two scopes of the same dept and range doesn't silently overwrite. The
client no longer sends a scope, so in practice the tag now reflects the server's
default — kept because the server still varies it.

The **missed section** shows ONE dept at a time and never merges, because the
queue-only abandoned section already includes the parent's sub-queue queues via
`queuesForDept_` — merging a child's report in would double-count every queue
abandon and every abandoned-ring chart bucket. **Round-16 (owner): the
group-header "View X's missed calls" button and the `subqMissedScopeNote_`
scope banner are RETIRED** (the button's render is removed; the note hides
behind `SUBQ_BAR_HIDDEN_`) — a child's own missed calls are reached via the
header dept selector; the `subqMissedDeptOverride_` machinery stays inert
behind the removed button.

## Round-16 additions (owner-driven, 2026-08)

- **The manager's default highlight + the Company line (Step 2 #6, owner
  2026-10-16).** A MANAGER's Overview chart opens with the Company line and
  their own dept highlighted and every other line greyed; an all-departments
  manager opens on Company alone; admins (and an admin's View-as preview)
  keep every line. `ovDefaultPins_` (script-3) builds the pin set, applied
  ONCE per page load and never over a carried P28 selection, so a cleared
  selection stays cleared through the 5-minute refresh. The default does NOT
  zoom the y-axis (`chart._spotlightDefaultPins`, read by
  `chartSpotlightFitAxis_`); a tile or legend click replaces it
  (`chartSpotlightTogglePin_` clears the flag) and zooms as before, and a tile
  hover still previews a line, then restores the default. The Company line
  reaches managers as the LINE only: `personalizeOverview_` copies the two
  chart series into `companyTrendLine` by allowlist and still strips
  `companyAggregate`; the YTD payload's `ovStripChartTrend_` keeps
  `company.{trend, trendAbandonedPct}` the same way (INV-39). The line draws
  on the percentage metrics only, so on a count metric a manager's default is
  their own dept alone. Pinned by `overview-chart-answered.test.js` and
  drive-smoke's `ovDefaultPinsPass`.
- **Agent-table volume tally**: agent rows render discrete answered/missed
  blocks at a cohort-shared adaptive unit (`ansTallyUnitFor_`, script-1-core;
  ≤36 blocks for the busiest row, unit disclosed in tooltips + a totals-row
  legend when >1); totals/subtotal rows keep the classic proportional
  `.ans-track` bar (an aggregate at agent scale would be hundreds of blocks).
  The R10-4 pass/fail treatment carries over (`.ans-bar--pass .tly.m` recedes
  translucent). `drive-subqueue.js` pins the agent-tally/subtotal-bar split.
  A row with NO calls (any row type) draws a muted dash (`.ans-idle`) instead
  of either bar -- an empty full-width track read as a broken row; the My
  Department table no longer sends such agents at all (IDLE-1, the summary cache's v24,
  `answered-bar.test.js`). Insights follows the same rule on an agent-free
  run (IDLE-2, the insights v26 bump): no card for an agent with no calls in the
  window, so the quiet group and the small-sample banner no longer count them.
- **Team strip**: Queue calls and Abandoned % carry the vs-prior chip from
  `qcd.rangePrior` like Avg answer (QD-1; abandoned % under 0.25 pts reads
  muted). Non-hero tiles center both axes (the R12-23 treatment); the
  Answered + Queue-calls tiles merged into one "<total> (<ans> / <abd>)"
  split-value tile (`.dts-value--split`; abandoned mutes at zero), the same
  format the QCD side panel's Total Calls tile now uses — one dialect on both
  surfaces. The side panel's MTD view carries delta sub-lines
  (`.dept-qcd-sub`) vs the ENTIRE previous month, per-workday for volume.
- **Day-bar TARGET LINE (option 2, owner 2026-10-21; admin trial).** The two
  cards with a STANDARD -- % Ans (the dept's `answerStdFor_` target) and
  Abandoned % (`ABANDON_STANDARD_`) -- draw their bars on a scale fitted to the
  days AND the target (`dtsScale_`, pure, literals inside) with a dashed line
  at the target (`.dts-target`, in `.dts-plot` beside -- never inside --
  `.dts-bars`, whose children `dtsSelect_` indexes). A target more than twice
  the days' own spread away (at least 5 pts) would squash the bars, so the
  scale then fits the days alone and a tag in the date axis says
  "target 80% ↑" (`.dts-target-off`). A card without a standard keeps the
  min-to-max heights. Pinned by `day-bars.test.js` and `drive-daybars.js`.
- **Team strip LINKED DAY BARS (Step 4, owner 2026-10-16; admin trial).**
  `dtsAttachDayBars_` (script-5, end of `renderDeptTeamStrip_`) appends a
  `.dts-daybars` block to each tile that names its figure with
  `data-dts-metric` (`rate` / `answered` / `qcalls` / `qabd` / `qavg` / `qmax`;
  the CSR Transfer % tile has no per-day source and gets none). **P6 (owner
  2026-11-13): the Longest wait card** (`qmax`) is the longest any caller
  waited in the dept's OWN queues over the range, answered or not (QCD col I;
  `qcd.range.longestWait`, a MAX across queues and days). Its bars read the
  per-day tuple's 6th element and a week / month bar is its longest DAY
  (`dtsSum_`'s `max`, never a sum); the vs-prior chip warns on a rise and
  stays muted under `DTS_MAX_NOISE_SEC_` (15 s). The strip's grid follows its
  card count (`data-cards`, styles.html): four keep the four-up row, five get
  one row from 1360px, six sit as two rows of three -- so a new card never
  wraps alone. Buckets come from the
  PURE `dtsDayBuckets_`: one per WORKDAY (weekends and `isCompanyHolidayIso_`
  dates get no bar; a quiet workday is an empty bar), one per Monday-start
  week past 31 workdays, one per calendar month past 130; count cards read
  per-workday averages on a multi-day bucket. ONE selection is shared by
  every card (`strip.__dts`): hover (pointermove), touch tap-to-hold, and a
  `role="slider"` row per card (focus selects the newest, arrows / Home / End,
  Escape clears); each card's `.dts-readout` names the day and its own value.
  The data rides the SAME payload as the tiles, so a card's bars sum to it
  (weekday-only windows): `totals.daily` ([iso, answered, missed] -- roster
  agents, combined view with every crossover repeat dropped, Data.gs) and
  `qcd.range.daily` ([iso, calls, answered, abandoned, avgAnswerSec] -- own
  queues). Compact tuples on purpose: the summary is cached under the ~100 KB
  per-value cap. No summary-key bump (then v23; additive fields; a payload cached
  before the deploy just draws no bars until the next ingest mints a new key).
  Admin-only: built only when `dtsBarsActive_()` (admin, not View-as) and the
  block carries `data-admin-only`. Pinned by `day-bars.test.js` (server sums,
  crossover days, bucketing) and rendered by `drive-daybars.js`.
- **The DAY QUICK VIEW (QV-1, owner 2026-10-29; admin trial, released WITH
  the day bars).** A mouse click on a DAY bar (touch: a second tap on the held
  day; keyboard: Enter / Space on the slider) opens `#day-qv-modal`
  (`dqvOpen_`, script-5). Its cards come from the page's own day sums
  (`strip.__dts`, PURE `dqvCardFigure_`, tinted `is-bad` / `is-watch` like the
  bars; CSR's Transfer % from `csrTransfer.daily`) with the card's range
  figure under each, so they open instantly and always equal the bar's
  readout. **Then ONE request (QV-2, `getDayQuickView`, DayQuickView.gs)**
  returns the rest: the existing `getDepartmentSummary` /
  `getMissedCallsReport` / (when `obAllowed_()`) `getDeptOutboundSummary` for
  that one day, run in one execution -- every gate, cache key and payload is
  theirs; a failing part comes back in that day's `errors` while the others
  render; the inner usage rows are suppressed and the request logs ONE
  `dayView` row (none for a prefetch). The client keeps one per-DAY store
  (`dqvFetchDays_`: held days replay, in-flight days are joined, failures
  are not kept, cleared by `refresh()`). **QV-1b: once the open day has
  settled, `dqvPrefetch_` asks for BOTH neighbours in one prefetch request**
  -- only those two, only while that day is still on screen -- so an arrow
  step paints at once and queues the next neighbour (one request per step).
  **QV-3: loading states** -- a fresh open shows SKELETONS shaped like what
  arrives (`dqvSkeletonHtml_`: six table rows with the outbound column when
  shown, the 18-slot chart, an agent's KPI tiles), labelled live statuses
  with `aria-busy`, so the pop-up opens near its final size; stepping to a
  day not yet here FROSTS the current content (`dqvBusy_` -> `dsFrostShow_`,
  relabelled for the day now on screen); a held day paints with neither;
  `dqvPaint_` lifts both. The
  agent table is the LB-2 cells condensed (agents with no call that day are
  counted, not listed); a name opens that agent's day beneath it through the
  agent panel's `apPreDay_` store, its outbound half cut when `!obAllowed_()`.
  The missed calls are plain CSS bars (no Chart.js), ring times grouped per
  call (`groupConsecutiveByCall_`) with `parentIdBadge`'s "↳ path", and the
  queue hang-ups. The arrows (and ← / →) step `st.bs`, the bars' own days, so
  a weekend or a company holiday is never a stop and an exception day is (its
  reads carry `includeExceptionDays`, a note says so); the ends disable.
  **QV-4: a week / month bar opens its FIRST workday** (`dqvDayIndex_`), and the
  arrows then step day by day through `strip.__dts.qv` -- the bars' own
  buckets on a daily view, one per workday (exception days their own stop) on
  a weekly / monthly one (`dtsQuickViewDays_`). "Open this day on the page" sets From =
  To = that day and refreshes (the Overview point drill's order). Gate:
  `dqvActive_()` IS `dtsBarsActive_()`; the modal must NOT carry
  `[data-admin-only]` (that rule would un-hide it). Pinned by
  `day-bars.test.js` and `drive-dayqv.js`.
- **Notifications page (Step 5; admin trial).** The Alerts modal (still
  `#alerts-modal`, route `/admin/alerts`) is titled Notifications and renders
  each Alert Config row as a SENTENCE card in `#al-rules` (PURE
  `notifyRuleSentenceHtml_`; the threshold it names is the APPLIED one) with
  Edit / History / Test send / Remove; History folds open under its card and
  re-fetches on every open. "More alert reasons" (`#al-reasons`,
  `alReasonSentenceHtml_`) and the Manager layer switch sit under it; Preview
  rows label a reason row and print a callbacks threshold as "N+ callers".
  The MANAGER's surface is a section of their Settings modal
  (`#settings-notify`, hidden; `notifySettingsOpen_` renders it only when
  `USER.notifyEdit`), never a route. The Coaching modal gains "Gates by
  department" (`coachingGateSentence_`) and Met / Rotated / Dismissed closes.
  CO-1/CO-2: each gate card reports Saving / Saved / its error beside its
  buttons (`coachingCardStatus_`), edited cards are `.is-dirty` and "Save all
  changes" sends them in ONE `saveCoachingDeptRules` call; a reload never
  re-renders over unsaved edits; the worklist row is `coachingRowHtml_`'s
  agent + dept, rate bar with the team marker, and status pill.
  Rendered by `drive-notify.js`; the pure pieces are pinned in
  `notifications.test.js` / `alert-reasons.test.js`.
- **Daily Call Queue Report**: the verdict band + email KPI tiles carry MTD
  sub-lines (`.qcd-mtd-sub`, full-prior-month baseline, per-workday volume);
  queue rows carry the `MTD Ø N/day` pace sub-line (`.qcd-q-sub`) — the EMAIL's
  queue rows too (`qMtdSubEmail` in QueueReportEmail.gs). Both surfaces put
  `/day` on the PRIOR value as well (R16c: a bare "Jun 100" read as a date).
  **R16c/R16d email shape** (owner rounds, pinned by
  `tests/unit/queue-report.test.js`): EVERY queue renders its own data row
  under its section banner — the banner-only collapse for single-queue
  sections is retired, because only queue rows carry the visual tally, so a
  dept without sub-queues had none. All four KPI cards center their content.
  The company card is titled "Daily Company Aban %" and tiers on its OWN
  ladder — value green ≤3% / amber 3–4% / red >4%, and the RED tier also
  tints the card (the Queues-in-viol treatment); the queue-violation line
  (4.00% OR MORE since QO-2, 2026-10-02; it was 5% when this was written)
  still drives everything else, so the two thresholds are deliberately
  different rules. **R18 (owner): the tally unit is EMAIL-WIDE, and the R16d
  per-section unit is RETIRED.** Per-section reasoning was that blocks
  compare within a section and cross-dept magnitude is the Total column's
  job — but bar length is pre-attentive and a caption is not, so nobody
  checks "block ≈ N calls" before comparing two bars. Measured on the
  2026-08-11 email: CSR's 349 calls drew 17 blocks while Sales (50) and Field
  Ops Power (25) each drew 25, so the busiest queue in the company rendered
  as the shortest of the three. One unit restores the only property a tally
  has — length ∝ quantity — and `queue-report.test.js` pins it as a
  MONOTONICITY property over every queue row, not as an arithmetic result.
  The unit comes from `tallyBasisFor_`: scaling to the true maximum fails
  here (a ~349-to-1 day puts nine of twelve queues under one block), so
  leading OUTLIERS — a value more than `TALLY_OUTLIER_RATIO` = 2.5× the next
  one down — are dropped, the largest survivor sets the scale, and the
  dropped rows CLIP at the ceiling with a `»`. Two guards: a broad top is not
  an outlier (349 vs 300 stops the walk, so nothing clips and the squeeze is
  real rather than an artifact), and the walk can never drop more than a
  quarter of the rows or leave fewer than two survivors. The block size and
  the `»` legend are disclosed ONCE, in the table footnote beside the
  sentence that already explains the bars — the per-section banner note was
  what made a changing scale look sanctioned, and the column header is too
  narrow to carry the text without wrapping to two lines.
  **R18b (owner) refined it twice over.** (a) The unit now PREFERS
  2 calls/block: the adaptive basis landed on 5 on a typical day, which is
  coarse where most queues actually live (an 11-call queue and a 13-call one
  drew the same length). The ladder survives as a FALLBACK rather than being
  deleted, because clipping is only honest while it is RARE — once a large
  share of rows sit at the ceiling they all draw the same length and the
  tally ranks nothing — so 2 wins only when it would clip at most a quarter
  of the rows. That test is a STRICT minority with no floor: a report of two
  or three queues may not clip at all, since one of two rows at the ceiling
  is not "rare", it is half the report. (b) The WEB all-departments report
  now shares the same scale (`qcdSectionUnit` in script-11-qcd-boot, computed
  ONCE before the section loop from every queue row the table will draw; the
  per-dept `.qcd-deptrow-unit` note is gone and a single `.qcd-tally-legend`
  sits under the company row). `qcdDailyBarCell_` gained `opts.tallyMax` for
  it — a shared-scale caller MUST clip, since a fine unit is what makes the
  small queues separable and without a ceiling the busiest queue wraps into a
  block of colour that dwarfs the table. Callers with a per-cohort unit pass
  no max and are byte-unchanged. `drive-smoke` asserts the same monotonicity
  property there that `queue-report.test.js` asserts for the email. **The email's block CEILING is 14, not the web's shared 36, and that
  is a LAYOUT constraint**: the email tally is a table of `width="5"` cells
  inside the ~150px Abandoned-% column, and past ~16 blocks the renderer
  shrinks every cell to fit, so blocks stop being uniform ROW TO ROW
  (measured: 20 blocks → 4.09px vs 5px on a 9-block row). The web tally's
  blocks are `flex: 0 0 auto` and wrap instead of shrinking, so it keeps the
  finer 36. Raising the email number without widening the column
  re-introduces the squeeze; `queue-report.test.js` pins the ceiling.
- **In-app Daily Call Queue Report section ORDER (6a, owner 2026-09-14).**
  The owner REVERSED the earlier "worst-first is email-only" ruling: the web
  report now pins the viewer's own section first, then orders every other
  section WORST-FIRST by the emailed report's comparator (section abandoned %
  DESC, tie-broken by RANGE violations DESC, over a parent dept plus its
  nested children summed). Rows WITHIN a section keep their configured queue
  order. Two things make this more than a sort call: it is CLIENT-side
  (`qcdAllDeptSections_`, script-11-qcd-boot), so the server payload stays
  alphabetical and no `qcdAll:` cache bump is needed; and the TABLE and the
  CSV both order through that one helper — the export used to rebuild its own
  grouping and ignore even the pre-6a viewer float, so a downloaded file
  disagreed with the screen it came from. The email keeps its own order (it
  has no viewer to pin for). The name tiebreak is the web's alone, so the
  order does not depend on the payload's ordering; the email reaches the same
  result via a stable sort over an alphabetical list. ENFORCED by
  `qcd-alldept-order.test.js`, including a tripwire on the two call sites and
  a cross-file pin on the email's comparator.
- **Insights Agents section**: the Cards view is HIDDEN for now (owner
  undecided; `#ins-cards-view-toggle` is `display:none` in dashboard.html and
  `insRestorePrefs_` restores only `'chart'`) and the Chart view defaults to
  **Gap vs team** (M3 — since the M1 merge the agent table on the
  SAME page carries the per-agent volumes, so the section shows the
  one view the table can't).
  **R16g hid the Absolute option, MD3 moved Trend into the Trends chart as
  "By agent", and MD4 (F-c) DELETED the sub-toggle and the Absolute renderer**
  -- Gap is the one chart here. The metric selector dropped **Rung**
  (≈ answered + missed, so its gap bars restated the other two; a
  saved `'rung'` pref self-heals to answered; the renderers still accept it
  if fed). All cards code is kept — single-agent reports still
  force cards, and the admin A/B remote's Cards button still reaches the
  hidden view. Un-hiding = remove the `display:none` + widen the pref restore.
- **Insights Daily breakdown**: two modes, decided by how many queues carry
  per-day rows (`insQhDailyMulti_`, ≥2 = MULTI). **MULTI (Round-16b/R16c, the
  parent-with-sub-queues case)**: every date renders ONE clickable "All
  queues" DAY row (dept-total `dailySeries` — the `queuesForDept_` rollup,
  CLASSIC bar per the house tally convention) with its per-queue TALLY rows
  (Queue-health payload order; sub-queues tagged `.ins-daily-q-sub`)
  COLLAPSED beneath (`insQhDayToggle_`; click anywhere on the row, or
  Enter/Space on its inner `.ins-daily-toggle` button -- the F13 discipline
  through the E-8 shape below, so do NOT add a row-level keydown: the native
  button already fires a click and a second handler toggles the day twice per
  keypress). The Queue `<th>` is static markup revealed by
  `.ins-qh-daily--multi` on the `<details>`; rows carry `data-date` +
  `data-queue`, and a violation-date chip click force-opens its day before
  flashing the queue row (`insJumpToDailyRow_`) — no scoping needed, chip
  suppressed. **SINGLE (one-queue depts)**: a violation-date click SCOPES the
  table to that queue's own per-day rows (`qh.perQueue[i].daily`, additive
  payload field) before jumping — the dept-total row showed the PARENT's
  numbers for a sub-queue's date. A scope chip in the `<summary>`
  (`.ins-qh-scope-chip`, ✕ = back to dept total) names the active queue;
  scope resets on every fresh render. Both modes tally, unit computed from
  the DISPLAYED per-queue rows (re-scoping re-normalizes) with a
  `#ins-qh-daily-legend` line when unit>1. **Counts color-code to their
  blocks on the QCD daily surfaces** (`.qcd-daily-bar-cell` scope): abandoned
  `.miss-n` reads bad-red, a zero count carries `is-zero` and mutes
  (`qcdDailyBarCell_` emits the class; the agent table keeps its warn
  pairing). The agent-card `.ins-cbar-*` bars deliberately stay classic
  tracks — their job is position vs the team-average marker, which blocks
  can't carry.
- **Journey overlay**: internal-origin calls show a `.cj-internal-tag` and,
  when `relatedCallId` is present, a `.cj-related` context line whose button
  drills into the originating inbound call's path (delegated document
  listener).
- **`.ir-form-grid` is now DEFINED** (flex + wrap; it was referenced by five
  admin forms but never styled, so their fields stacked full-width). New
  admin form rows should use it rather than inventing another container.
- **Share of answered = TALLY ROWS, not a doughnut**: `insRenderShareChart_`
  (name kept, three call sites) builds `#ins-share-tally` — one grid row per
  agent (name | sage blocks at an `ansTallyUnitFor_` unit | count · share %),
  sorted most-answered first, the R11-E "Other agents" fold as a muted row
  (`.tly.oth`). No Chart.js instance anymore (`insShareChartInstance` is
  gone); still deferred behind the Team-detail `<details>`.
- **Company snapshot carries a pending-escalations line** (`#ov-agg-esc`,
  `ovAggEscRender_` in script-3): filled from the badge fetch's counts
  (`escBadgeLast_`, script-2 — `escApplyBadge_` repaints it on every badge
  refresh, so it follows mutations); zero renders a muted "none pending"
  statement, non-zero gets the overdue warn + an Open-worklist button.
- **My Department team strip frosts on refresh**: a same-dept refresh frosts
  `#dept-team-strip` alongside the agents table (M3 pattern); the SWR
  pre-paint's innerHTML replace destroys the overlay, so
  `renderDeptTeamStrip_` re-frosts when `.ds-frost-host` survives the wipe.
  The missed section's frost was already wired (R7 M-1) and is
  probe-verified working.
- **Goal-gap sparkline everywhere % answered trends render small**: the
  Overview grid tiles, the Company snapshot spark and the expanded
  sub-queue card all draw through `irSparklineGoal_` (dashed
  `answerTarget_('global')` line + good/warn fill between line and goal;
  script-6-ir). The retired hero-tile builder keeps the plain sparkline
  (uncalled). `irSparkline_`'s auto-scaled form stays for count/duration
  KPI sparks (IR/Insights tiles) — no goal exists for those.
- **Icon-only Refresh** on My Department (`#refresh-btn`): the ↻ glyph
  alone via the existing `.btn-icon` class; the label lives in
  `title`/`aria-label`. (R16c: the Insights region's own ↻ is GONE — one
  Refresh serves the whole page, see the R16c bullet.)
- **EmailKit (`EmailKit.gs`) is the outbound-email house style** — the
  Daily Call Queue Report's design language (600px card, kicker/title
  header, tinted KPI tiles, tally tables, bulletproof CTA, quiet footer)
  extracted as a shared layer. Consumers (Round-16, two passes): the
  My Department "Email me this report" export (`sendDepartmentSummaryEmail`
  in DeptSummaryEmail.gs — caller-recipient, rides getDepartmentSummary
  for auth + compute; menu item in the dept Export ▾), the Insights
  "Email report" (`sendInsightsReportEmail` — one consolidated form since
  R16c), the
  MANAGER DIGEST (all cadences + both formats — `sendDigestEmail_`'s
  shell, `digestSummaryHtml_`'s KPI rows, and the insights format now
  renders the SAME `insEmailReportRows_` as the Insights email; the old
  `renderInsightsEmail*`/`digestDeltaHtml_`/`digestHeroHtml_`/
  `digestStatTile_` renderers are retired), the low-answer-rate ALERT
  (`sendAlertEmail_`), the escalation notification (`escNotifyHtml_`),
  the Inbound report email, and the IR snapshot email's wrapper.
  QueueReportEmail.gs deliberately keeps its own pinned local copies.
  Plain-text admin/ops notices (failure emails, watchdogs, the
  pending-review ping) stay plain on purpose. Pinned by
  `tests/unit/dept-summary-email.test.js`, the insights email test's
  EmailKit assertions, and the digest-insights/digest-wow pins.
- **The Insights Simple/Detailed MODE is RETIRED for per-section
  progressive disclosure** (owner decision). Each heavy section is an
  always-present `<details class="ins-fold">` whose collapsed summary
  carries its headline (`insQhFoldSync_` fills Queue health's — e.g.
  "4.8% abandoned · 1,510 queue calls · 1 viol MTD"); Trends is the other
  fold, and since R17e **Team detail (the heatmap + call-share row) is in the
  store too** (`data-fold="detail"`, no `.ins-fold` class — `insFoldsApply_`
  matches on the bare attribute) — it used to keep bare element state, closed
  and forgotten. **Since UX-2 the Agents section is a fold too**
  (`data-fold="agents"`, open by default for everyone, and first in the
  report); every fold head is filled by `insSyncFoldHeads_`, Queue health's
  still through `insQhFoldSync_`. Open state persists per
  user per section (`cdr.ins.folds.v1:<email>`); role seeds the qh/trend
  defaults (admins open, managers collapsed), **`detail` defaults OPEN for
  everyone** (owner R17e; absent in a pre-R17e blob ⇒ treated as open), and
  an old saved density pref migrates once. Draw-on-open: the trend chart renders only while its
  fold is open (the C3 zero-height trap) and the admin heatmap fetches
  on Team-detail expand. The on-track card fold (ex-Simple treatment) is
  universal now. `ds-density-simple`, the toggle, the D3 Simple caption
  and the mode's special cases are all gone; an old share link's
  `view=detailed/simple` param maps onto the fold open-state. NOTE for
  the blank-canvas harness gate: newer Chromium answers
  offsetParent/gBCR for closed-`<details>` content via forced layout, so
  `drive-smoke`'s checker also skips `details:not([open])` canvases.
- **Insights header dates (DELETED — M4)**: the Phase-2 header From/To +
  shared Quick-select row (`#ins-hdr-controls`) was hidden in M2 (the dept
  controls row is the page's single date authority) and DELETED in M4 with
  its wiring (`insInitHeaderDates_`/`insSyncHeaderDates_`) and CSS. The
  canonical `#ins-from/#ins-to` inputs survive in the hidden fallback form
  (what deep links / saved views / `insSyncToDeptWindow_` write);
  `insApplyWindow_` (prior-window validation → picker regroup → prefs →
  runInsReport) survives as the shared re-run tail. The "Comparison &
  agents" popover is RETIRED, and its Compare to successor too (CA-1 / CA-2). The prefs blob no longer
  saves/restores `preset/from/to` (saved VIEWS keep their own dates).
  **R17g finishes the thought:** the results-header date chip
  (`#ins-results-date`) is HIDDEN whenever the report covers the page
  controls' window (the normal case — restating the single authority read
  as a second, possibly-conflicting range), and the workday count moved to
  the sticky controls strip (`#dept-workdays`, filled by
  `updateDeptWorkdays_`: the S5 client mirror on every `refresh()`,
  refined by the server's INV-35 `meta.currentWorkDays` when a same-window
  Insights render lands). The chip SURVIVES warn-tinted
  (`.ins-results-date--scoped`, the `ins-dept-pill--scoped` discipline)
  for the one legitimate divergence — a MONTHLY trend-point drill reruns
  Insights for that month without moving the dept controls (R16h) — so a
  split range is visible, never silent.
  **R18 clamps the To-date to the last day WITH DATA** (`clampDeptToDate_` →
  the shared R30 `clampInputsToLatest_`, script-2-chrome; R18's own
  `clampToLatestData_` was removed as dead code, CL-10), on both entry points — the preset
  chips and a hand-typed date — BEFORE the fetch, so the request already
  carries the corrected window rather than firing twice. This is a NUMBERS
  fix, not a convenience: every per-workday figure divides by the INV-35
  working-day count of the SELECTED window, so "This month" on the 12th with
  data through the 10th counted two empty days and deflated the pace —
  Insights read 273.8/day over 8 workdays where the side panel's MTD tile
  said 365/day over 6. Clamping fixes the divisor at the source instead of
  making each per-day figure separately data-aware. Two rules: it NO-OPS
  while `latestDqeIso_` is still null (the init fetch is async — clamping
  against a null would land everyone on today), and it pulls `From` back with
  `To` so a fully-future window can't invert the range. The correction is
  always stated (`#dept-clamp-note`) — a silently different window would make
  every number right for a range the user did not choose.
- **The INSIGHTS REGION (M1 merge + N1 always-inline,
  docs/insights-merge-plan.md)**: the whole ex-Insights-page lives in
  `<details id="dept-insights-region" open>` at the bottom of the page —
  since R17b INSIDE `.dept-layout > .dept-main` (not a direct `#dept-page`
  child), so the aside's sticky side panels ride the whole page and Insights
  renders at the main-column width; the print path's show-only-the-region
  selectors walk the new chain (styles.html `ins-printing` block) —
  OPEN by default, rendering + GENERATING with the dept page:
  `deptInsightsEnsureLive_` runs on dept entry + every `refresh()`, gated on
  `data-page='dept'` (the Overview landing pays nothing) and on the region
  being open (a manual collapse is respected for the session; the `toggle`
  listener re-ensures on reopen). It wraps `insEnsurePage_` (first call arms
  the INV-45 auto-run), the M2/M3 sync, and `insRearmZeroCharts_` (recreates
  charts created while the page was hidden — the page-switch variant of the
  toggle re-arm).
  `setPage('insights')` still exists and MAPS to the dept page + open+scroll
  region (script-2), so every legacy entry works unchanged: deep links
  (`#/report/insights` + the three retired-report repoints + the Digest
  email links), the quick-start chips, and `handoffToInsights_`.
  `deptInsightsOpen_` runs the
  ensure SYNCHRONOUSLY because a programmatic `details.open=true` fires
  `toggle` async and the handoff/launcher callers write `ins-*` fields right
  after `setPage` returns — ensure-defaults-first is the page-era ordering
  contract. Every inner element id is unchanged incl. `#insights-page`
  (now a plain div; its scoped CSS + existence checks survive). Two sticky
  strips share the page: the dept controls pin at top, the Insights results
  header pins BELOW them at `var(--dept-sticky-h)` (z 59 vs 60; the
  `.is-stuck` shadow intentionally never fires on the offset strip). The
  Insights print path hides `#dept-page > :not(#dept-insights-region)` +
  chrome (the old rule hid `> .container`, which now CONTAINS the region).
  IR drill origin: the Insights call sites pass `{fromInsights:true}` to
  `irDrillToAgent_` — `data-page === 'insights'` no longer exists to read.
  The top-nav Insights TAB stayed retired (Round-16b); `initInsightsReport`
  null-guards it; the UI-harness drivers reach the region via `#my-dept-btn`
  ALONE — since N1 it is open and generating on arrival, so there is no
  switcher to click (`#lens-ins-btn` and the Insights-side "Agent table"
  button `#ins-open-mydept-btn` are both GONE; the Queue-health "See missed
  calls" scroll is the surviving in-page hand-off).
  **PERF-2: the first-init auto-run is deferred ONE TICK** (`setTimeout(0)`
  in `insEnsurePage_`) so the report RPC leaves in PARALLEL with the roster
  load instead of waiting behind it — that is the whole point of the odd-
  looking defer; do not "clean it up" into a straight call, which
  re-serializes two 2–5s Apps Script legs on every dept load. It stands
  down when a launcher/chip run is already armed (`insLauncherAutoRun_`), a
  pending agent selection is queued (`insPendingAgentSelection_`), or the
  dates are blank. **M2 (shipped): the dept controls row is the page's single date
  authority.** The region's own header From/To + Quick-select row
  (`#ins-hdr-controls`) is hidden (wiring inert until M4);
  `insSyncToDeptWindow_` converges an open region on `refresh()` and a stale
  closed region on its next toggle-open (compare-rendered-meta-vs-dept, no
  flag), SKIPPING while a programmatic run is armed so chip/share-link
  windows never race a dept-window run — priority: share link >
  chip/handoff > dept window > prefs > defaults. The collapsed summary
  carries a live headline after each render (`insRegionHeadSync_` →
  `#ins-region-head`: % answered · missed · abandoned % · window; the
  static sub line yields). Open-state is deliberately NOT persisted — since
  N1 open-and-generating IS the default, so persistence could only ever
  remember a COLLAPSE, and a manual collapse is meant to last the session
  only. The region's own Export menu is gone (R16c: one dept Export menu
  with an Insights group). `adoptSharedWindow_` is retired — `pageActiveWindow_` remains
  only to feed the R11-C2 dwell prefetch. The toggle-open path also
  RECREATES the charts from `insLastData` (destroy + create) so a report
  that rendered while the region was collapsed mid-generate isn't left with
  0×0 canvases. **M3 (shipped): scope polish** — the `#ins-dept-pill` LABEL
  (not a second selector; the header dept selector stays the authority)
  states the report's dept, warn-tinted when a sub-queue selection narrowed
  it; the dept leads the collapsed headline; `insSyncToDeptWindow_` also
  converges on a header dept SWITCH (`insLastHeaderDept_`, re-ensure roster
  + agent-free auto-run); both same-page hand-offs became in-page scrolls
  (`qsSpotlight_('dept-missed-section')` / scroll to the table,
  `handoffToMyDept_` kept as the not-rendered fallback); the Agents chart
  is Gap vs team (the only basis since MD4); the fixed A/B
  remote hides while the region is off-screen (IntersectionObserver →
  `.ins-ab-offscreen`). **M4 (shipped): the transition machinery is
  retired** — `handoffToInsights_`, the header-dates row + wiring, the
  ex-hand-off hover-prefetch, the dead router branches (`basePageRoute_`
  insights arm, the effRoute mapping), the `irDrillToAgent_` data-page belt
  and the prefs-blob dates are deleted. **N1 (shipped, post-deploy owner
  feedback): the LENS SWITCHER is REMOVED on both sides** — it read as a
  page toggle; with the region open-inline there is nothing to switch (the
  `.ds-lens-switch` CSS and the whole dwell-prefetch / shared-window-store
  family — `pageActiveWindow_`, `recordPageWindow_`, `armDwellPrefetch_`,
  `insDwellPrefetch_`, `prefetchDeptSummary_` — went with it; the real
  fetch fires up front now). `setPage('insights')` + the
  `/report/insights` route/share-state entries are PERMANENT compat
  surface for deep links + the Digest email links.
- **Export-menu group labels carry a tinted band (owner 2026-09).**
  `.ir-export-group-label` was muted grey on the menu's own background at the
  items' left edge — which is what a DISABLED menu item looks like, so the two
  headings read as unclickable options rather than as headings. They now sit in
  an `--accent-soft` band with `--accent` text, full-bleed across the menu's
  4px padding via a negative margin. Both tokens are theme-aware, so this holds
  in dark mode and the alternate palettes; verified by screenshot in both
  (perceptual, so no assertion owns it). Applies to every `.ir-export-menu`,
  not just My Department's — the Queue report's menu has no group labels today
  and is unaffected.
- **R16c (post-N1 owner notes)**: the Team-detail heatmap + share table sit
  SIDE BY SIDE in `.ins-detail-row` (flex-wrap; managers never get the
  admin-gated heatmap, so the share table takes the full row with zero JS;
  narrow viewports stack). **ONE Export menu + ONE Refresh** on the dept
  controls row: `#dept-export-menu` carries two labeled groups
  (`.ir-export-group-label` — "Agent table" / "Insights", the Insights
  group revealed at menu-open once `insLastData` exists) dispatching to the
  hoisted `insDownloadCsv_`/`insCopyImage_`/`insEmailReport_`/`insPrint_`;
  the region's own ↻/Export are gone, and the dept Refresh's click handler
  adds a SAME-window `runInsReport()` pass (deferred a tick, standing down
  when the convergence sync already fired — the in-flight check is the
  generate button's disabled state). The missed section's loader now covers
  `#dept-missed-detail` too (`deptMissedDetailFrost_` — the queue-only +
  agent-timeline block is a SIBLING the section frost never reached).
  The My Department email renders per-dept SECTIONS on combined payloads
  (heading band + worst-first agents + a `deptGroups` subtotal per dept, no
  Dept column); the Insights email is ONE consolidated form (see the email
  bullet). **R16e (owner round)**: five more. (1) The agent table's Total cell
  reads a bare **"Total"** — the roster/floater/crossover caption moved into
  its `title` (dotted-underline `.agents-total-label.has-note`) and the CSV
  total row still spells it out; the caption is NOT droppable (an unexplained
  subtotal-vs-total shortfall reads as a bug), so `drive-smoke.js` asserts the
  label is bare AND the tooltip survives. (2) The Insights **Views** menu is
  hidden for everyone (markup + wiring inert, the Round-16 removal convention)
  and **"Comparison & agents"** moved into the results title line (since
  CA-2 the popover and its successor are gone). (3) The heatmap
  **cell drill renders BELOW** the heatmap/share row in `#ins-heat-detail`,
  its two lenses side by side ≥900px: a host that sets `data-heat-detail`
  opts out of the shared renderer's in-panel `.ds-heatmap-detail` and writes
  to the named element instead (`heatDetailEl_`), and `renderAbandonHeatmap_`
  RESETS that external panel on every render since the innerHTML swap can no
  longer clear it. The Inbound report sets no attribute and is unchanged. The
  row also STRETCHES — the heatmap grid fills the share table's height via
  `grid-template-rows: auto` + `grid-auto-rows: minmax(26px, 1fr)`, so the
  day rows absorb the slack and the hour-label row doesn't. (4) Daily
  breakdown motion: sub-rows fade+settle through `ins-daily-row-in` on their
  CELLS (a `<tr>` can't animate a display flip) and the `<details>` body gets
  the shared `ins-fold-in`, both reduced-motion-gated; an at/over-standard abandoned
  rate reads bold + `--bad` — the weight has to be restated locally because
  the global `.qcd-rate-over` loses on specificity to `.ans-nums .ans-rate`.
  R16f: the COLLAPSE animates too — closing rows hold `.is-open` through a
  140ms `.is-closing` fade-out before `insQhDayToggle_`'s timer removes them
  (the timer lives on the day row so a rapid re-open cancels it), and closing
  the "Daily breakdown" `<details>` intercepts the summary click to play the
  mirrored `ins-fold-out` before flipping `open` off — a native details close
  is instant, so without the intercept only the open direction animated. Also
  R16f: a tally legend rendered as the last child of a `.ds-card` gets its
  own padding (`.ds-card > .ans-tally-legend`) — flush against the card edge
  the rounded corner + overflow clipped it half off.
  (5) Queue health gained cards: **Avg answer** + **Longest wait** promoted
  out of the muted secondary strip (now empty for the dept total; it still
  serves the per-queue expanded rows), **Transfer %** mirrored from the dept
  strip, and **Queue calls** adopting the strip's "total (answered /
  abandoned)" split + per-workday foot — since R16f as TWO lines
  (`.qh-calls-total` full-size, `.qh-calls-split` 13px beneath; one long
  inline value read disproportionate on a half-width card). Transfer % reads `state.csrTransfer`
  (the DEPT payload, CSR-only) and renders ONLY when both surfaces show the
  same window — a share link or saved view can put Insights on its own, and a
  transfer rate from another range inside this section would be a quiet lie.
  Six cards make the left column a 2-up grid, CENTER-aligned (label, value,
  foot) in a narrower column — scoped to `.ins-qh-left` so the IR / Inbound /
  Direct KPI rows sharing `.ds-kpi` stay left-aligned; the top line centers as
  a group (`justify-content:center`) and wraps its delta badge under the label
  rather than breaking "Abandoned %" mid-phrase. **R16d**: the Queue-health KPI tiles STACK in a left third beside
  the per-queue table (right two-thirds) in `.ins-qh-cols` — same flex-wrap
  discipline; ≤900px stacks the columns and returns the tiles to a
  horizontal grid in one media query (splitting the two left 3-across tiles
  inside a 250px column). ⚠ The wrapper class is `.ins-qh-cols`, NOT
  `.ins-qh-row` — that name is already the queue table's `<tr>` class
  (`insRenderQueueHealth_`'s row builder), and a flex rule on it wrecks the
  table rows.
- **Phase 3 motion** (all reduced-motion-safe): a 160ms fade on the page
  swap (pure CSS — animations restart when display flips), a 180ms
  slide/fade on fold expand (`ins-fold-in`), and elevation-on-stuck for
  the two sticky strips (IntersectionObserver toggles `.is-stuck`; the
  drop shadow only paints while pinned). The fold caret is a SQUARE
  inline-block box — a bare glyph box rotated 90° poked 2px past the
  page edge and tripped the overflow gate.
- **R17 (owner round): same-call grouping + the Team Rings Data panel.**
  (1) On the missed agent cards, CONSECUTIVE timeline entries sharing
  (date, parentId) — one abandoned call that rang the agent repeatedly, the
  F-2 lockstep shape — group under a warm left rail (`.ms-callgroup`, inside
  an `.ms-callgroup-wrap` `<li>` since a `<ul>` can't nest bare); the siren +
  id badge/path drill render ONCE on the last ring and the explainer is the
  group's hover title (no visible caption). Plain missed rings carry no id
  in DQE (identity lives only in Call_Legs at build time), so they stay
  ungrouped — that's the data, not a choice. Pinned by drive-smoke; the
  harness fixture seeds a genuinely ADJACENT re-rung parent (same slot,
  40s apart) because random-slot pairs interleave once sorted and no group
  could ever form.
  (2) **`#dept-team-rings` ("Team Rings Data")** is the SECOND sticky side
  panel, below Queue Call Data in the same aside: the `% Ans (rings)` KPI
  (rings `(ans / miss)` foot + the team-strip prior-window delta), the queue
  `Avg ans time`, and a condensed agent table — short names via
  `trpShortName_` ("Roman P.", parentheticals stripped, FULL name on the
  row's `title`), a per-row mini tally (`ansTallyUnitFor_(rows, 12)` — the
  helper gained an optional maxBlocks cap; all prior callers unchanged),
  Ans/Miss + %, worst-%-first, PER-DEPT mini-groups in a combined view,
  ~10 rows then internal scroll with a sticky thead, row click/Enter jumps
  to + flashes the agent's main-table row. Rendered by
  `renderTeamRingsPanel_` from the SAME dept-summary payload as the table
  (no extra RPC; repaints wherever `renderDeptTeamStrip_` does); hideable
  via the `dept-team-rings` UI flag.
  **R18 (item 1) added a Range / Yesterday / MTD toggle** (`#trp-period`,
  panel 1's control markup, persisted in `cdr.dept.trp.period`).
  **Range is the default and must stay it** — it is the page's own window and
  therefore the only period whose figures reconcile with the agent table
  beside it; defaulting elsewhere would silently break that reconciliation.
  The two fixed periods are windows off `latestDqeIso_` (latest day; month
  start → latest day), deliberately DECOUPLED from the page's dates the way
  panel 1's already are, and the date chip NAMES them (`· MTD` / `· latest
  day`) because an unlabelled span next to a table built from another window
  reads as a bug. They are fetched on demand via `getDepartmentSummary` with
  a different from/to — the same endpoint reuse the Overview mini-table
  does — rather than by widening `computeSummary_`'s read: MTD can sit months
  from the selected window, and paying that on EVERY dept load to serve a
  panel toggle is the wrong trade. Memoized per (dept, from, to) on top of
  the server's 30-min `summary:` cache, and the memo is DROPPED in
  `refresh()` — surviving an explicit Refresh is the one way this panel could
  lie. A pending fetch FROSTS the panel rather than flashing it empty (stale
  numbers under a newly-selected label is the failure to avoid), and a failed
  one falls back to Range with the chip saying so. It REPLACES the Insights
  Department-rollup card row (+ its section title, removed per owner) and
  the Queue-health card column — both hidden with wiring inert (Round-16
  convention); their figures live on in this panel, panel 1's tiles, the
  queue table (now full width) and the team strip. The rollup's deltas +
  sparklines survive in the per-agent cards, the emails and the CSV.
  the Missed-report Bars/Radar toggle is hidden for everyone
  (`missedChartMode_` hardcodes bars); the My Department sub-queue
  relationship bar — the "Combined view…" banner, the child's upward
  pointer AND the `subqSplitChip_` "all queues" flag — is hidden
  (`SUBQ_BAR_HIDDEN_`; the chip's B-1 mapping-mismatch warnings now
  surface only via `auditQueueSplitAttribution()`, Op State #41); the
  group-heading "View X's missed calls" button and the missed-section
  "Per-agent timelines below…" scope banner are gone
  (`drive-subqueue.js` pins all of these hidden); and the My Department
  `#dept-insights-strip` Insights TEASER STRIP is retired outright
  (markup, `renderDeptInsightsStrip_`/`wireDeptInsightsStrip_`, `.dis-*`
  CSS) — the lens switcher is the route to Insights.
- **R17c (owner, post-R17b deploy): side-panel fit + share deltas.** Both
  side panels fit ONE viewport: the explainer text on each became a hover
  `ⓘ` (`.side-hint-i`, title attr — no visible hint), panel 1's side-column
  tiles go two-up with a two-line Total-Calls split (`.dept-qcd-split`,
  side-scoped; the inline snapshot keeps its one-line form) at 15px, the
  Team Rings cards compact (17px value, tighter padding) with **Avg ans
  time as mm:ss** (`0:MM:SS` → `MM:SS`; an hour-reaching value keeps the
  full form), and the condensed table caps at 240px — the aside's
  `overflow:auto` stays only as a safety net. The share-of-answered rows
  carry a NEUTRAL-gray delta vs the EQUAL share (100% ÷ answering agents)
  — rendered ONLY on a whole-department run (no "Other agents" remainder):
  with a subset selected the dept's answering-agent count is unknown and an
  average over the shown agents would mislead, so the deltas hide rather
  than guess; the legend states the baseline and each row's tooltip carries
  the exact math.

- **Top-tab router (Phase C).** (Moved here from CLAUDE.md in the F8b trim
  pass -- LIVE TRUTH, unchanged.) The header nav is a row of tab buttons plus two
  `.header-menu` dropdown groups — **Reports** (Individual, Agent day + the
  admin-only Inbound / Direct items; the Outbound modal is retired, G3) and **Admin** (`#admin-menu-btn`: Alerts, Outlier Fix, Dept
  Config, Access, Health; Caller Lookup stays a top-level admin tab).
  **Every tab AND every menu item carries a `data-route` plus a stable button
  `id`** — that pair is what the per-modal init functions, the deep links, the
  F11 non-admin no-op guard and the Overview nags' programmatic
  `#orphan-fix-btn` / `#dept-config-btn` clicks all bind to, so don't rename or
  drop one when moving an item between the bar and a dropdown. `initRouter`
  tracks `currentRoute` and paints the indicator via `updateTabActiveState_`,
  which lights a dropdown trigger generically whenever one of its items' routes
  is active; `initHeaderMenus_` wires open/close via `aria-controls`. The
  dropdown WRAPPER carries `data-admin-only` so view-as-manager hides the whole
  group. Two click handlers fire per tab (modal-open + the route tracker) and
  don't conflict because `openModal` is idempotent. Escape-key modal close
  doesn't revert the active-tab state — cosmetic; any tab click refreshes it.
  **Browser Back / Forward (CL-23, owner ruling 2026-10-02):** `setRoute_`
  pushes ONE history entry per route change (`google.script.history.push`,
  hash = the route, the page's own query string kept) -- never a duplicate
  (`lastHistoryRoute_`) and never during a Back/Forward; `setChangeHandler`
  routes to the entry's hash via `onHistoryChange_`, which closes any other
  open routed modal through its own close button, then swaps the page or
  opens the target modal (the F11 non-admin no-op applies). While it runs,
  `setRoute_` accepts only its target, so the closed modals' async reverts
  cannot repaint or push. Closing a modal is a navigation (one entry for the
  page under it), so Back after a close reopens it. The API was once noted as
  having "spotty browser behavior", so every call fails quiet -- no API means
  the old in-JS routing, unchanged. `drive-smoke.js`'s history pass drives
  the real handler through a recording mock; the owner walks S54 in two real
  browsers before release. Hashes are still read at init via
  `google.script.url.getLocation`.
  **`window.__DASHBOARD_URL__` is injected by `renderDashboard_` (Code.gs)**
  from the `DASHBOARD_URL` Script Property with the same `<` escape trick as
  `userJson` (empty string when unset). **Never read the deployed URL from
  `window.location`** inside the Apps Script iframe — it resolves to the
  `n-<hash>-script.googleusercontent.com` wrapper, not the user-facing `/exec`
  URL. The `↗ Open in new tab` button (`.modal-open-tab-btn`, `right: 54px`,
  left of the close X) builds `__DASHBOARD_URL__ + '#' + currentRoute`;
  `.is-disabled` hides it when the property is unset.
  **State-in-URL:** for the agent reports (IR / Insights) that button also
  appends form state as a `?from=...&agents=a|b` query on the hash, via the
  `SHARE_STATE_` provider registry (script.html). The deep-link reader splits
  the query off BEFORE the `ROUTES_` lookup and applies it AFTER the modal's
  open-time defaults + prefs restore, with agents landing through each report's
  pending-selection hook; generation is deliberately not auto-triggered (async
  roster load), so the restored form is one Generate click away.
  **Routes:** the report modals (`#/report/individual`, `#/admin/alerts`,
  `#/admin/orphan-fix`); `kind:'page'` routes `#/overview`, `#/dept`,
  `#/escalations`, `#/report/insights` (plus its three legacy repoints
  `#/report/performance` / `#/report/compare` / `#/report/qcd`) and
  `#/report/missed` (which carries `scrollTo: 'dept-missed-section'` and arms
  the one-shot `deptMissedScrollPending_`). **The page branch ALSO applies the
  route's `SHARE_STATE_` query after `setPage`** — that is what keeps the
  Digest.gs email deep links (`#/report/insights?dept=...&from=...&agents=...`)
  working when no header tab carries the route. The `dept` param (F16) goes
  through `shareApplyDeptParam_`, the `#/dept` link's rule: applied only for a
  dept in the viewer's own list, otherwise the viewer stays on their own dept. Unknown / malformed hashes quietly no-op
  onto Overview, and so does a non-admin's deep link to a `data-admin-only`
  route — `initRouter` skips the trigger rather than opening a modal that would
  only surface an "admin-only" server error (F11).
  **A link that lands on the DEPT page waits for the boot latest-date read
  (CCX-2, broad-scan 2026-11-09).** `whenLatestDatesSettled_` (script-2) holds
  the dispatch of a `kind:'page'` route whose page is `dept` or `insights`
  until `getLatestDataDates` answers (or 10 s pass); the link's department and
  window are written to the dept controls BEFORE `setPage`, so the swap's own
  load is the linked view, and `bootRefreshAfterDates_` skips the boot's
  `refresh()` while that load is out. Modals and Escalations still open at
  once. The cost is that such a link shows the Overview skeleton until the
  dates land. Three rules follow: a new dept-page route needs no wiring (the
  gate keys on the route's `page`); nothing on the dispatch path may call
  `refresh()` without checking what is already in flight (`summaryReqKey_`
  names the newest request's dept and window); and `insEnsureRoster` sends one
  request per (dept, window) while that request is out. A link's dates are
  validated before they are written (`shareCleanDateParams_`, CCX-8): a pair
  that is not two real dates in order is dropped, so the page keeps its own
  window. Pinned by `tests/unit/client-reloads.test.js` and, at the rendered
  page, by `drive-smoke.js`'s deep-link pass (no request twice, one report, no
  provisional window).

## What survives a reload, and what Refresh drops (CCX, 2026-11-09)

- **Escalation drafts are carried across the list reload (CCX-1).** Every
  mutation re-renders every card; `escDraftsCapture_` reads the six draft
  textareas (`ESC_DRAFT_FIELDS_`) before the list is emptied and
  `escDraftsRestore_` writes them back after the render, re-opening the form
  they sit in and firing `input` so the list's own handler re-enables Save. An
  action that SAVED a field calls `escDraftsConsumed_(id, [...])` before its
  `escLoad_()`. **A new textarea on a card joins `ESC_DRAFT_FIELDS_`, and a new
  saving action names what it saved**, or the first loses drafts and the second
  re-fills a field that was just submitted.
- **Refresh drops every (dept, window) section store (CCX-3).** `refresh()`
  clears the Team Rings memo, the outbound view, the outbound summary store and
  the day quick view; the Refresh BUTTON's click (not `refresh()`, which also
  runs for a debounced date edit) first calls `refreshClearSectionStores_`,
  which drops Team Direct
  Calls, the Outbound summary section, Callbacks, Direct lines and the agent
  panel's prefetch store -- HELD answers and held errors only: a request
  already out for the window is left to land, because dropping its key sent
  the same request twice (`drive-deptoutbound.js` caught exactly that). A new
  store of the shape `var X_ = { key: null, ...`
  in script-5 or script-8 must be dropped there too -- `client-reloads.test.js`
  fails on one that is not.
- **A failed load is never held as an answer.** The day quick view serves a
  day with a failed part but does not keep it (CCX-4); the Callbacks section
  keeps its error on screen with a Retry rather than refetching on every sync
  (CCX-6); a null Team Direct Calls reply is an error with a Retry (CCX-5).

## Client accessibility + print contract (Batch 9, 2026-09-18)

Twelve cross-cutting rules. Each was a real defect on this client before it was
a rule, each is swept by `tests/unit/client-dead-ends.test.js` (the Batch 9
block) unless noted, and the two behavioural ones are also driven in
`npm run ci:ui`. Read this before adding an interactive surface.

- **Selection lives in an attribute, not only a class (KBF-5).** A group of
  buttons where one is "the selected one" writes `aria-pressed` on every
  write of its selected class -- the date chips, theme chips, Help topics and
  the agent app's window chips kept it in `.active` / `.on` alone, so a
  screen reader heard five identical buttons. `keyboard-focus.test.js` sweeps
  those groups; `ds-seg` groups already carried it.
- **What a mouse can see or open, Tab can reach (KBF-3, KBF-6).** Two
  shapes. A chart's click target is a canvas, so a drill opened from a bar
  needs its own control: the missed-calls half-hour drill has ONE `<select>`
  (`#dept-missed-bucket-pick`, clipped until it has keyboard focus, listing
  only half-hours with rings) rather than a tab stop per ring -- the ring
  times stay `tabindex="-1"` (UD-4). And a label that explains itself on
  hover must be able to take focus: the glossary tagger makes each label it
  tags a tab stop unless it already is one, holds one or sits inside one
  (`glossMakeFocusable_` -- sort headers included, since the sorter only
  gives them theirs once the table has rows), and a hand-written hint needs BOTH `.gloss` (the
  class the tooltip listens for) and `tabindex="0"`. The exception is a chip
  that repeats on every agent card (`.ins-trend-pill`, `.cr-vs-team`): two
  stops per agent would bury the page's controls, and their wording is on
  the chip or in Help.
- **A `<tr>` never carries `role="button"` — the control goes INSIDE the
  cell** (the E-8 rule). The role overrides the implicit `row` role and the
  table stops being a grid for assistive tech, so the row loses its column
  context. Put a real `<button>` in the cell, let it own `aria-expanded` and
  the native Enter/Space, and keep the whole row as the click target by
  bubbling. It shipped twice after the rule was written (the Insights daily
  day row, the Health fold head); the older F13 row-level shape
  (`tr.qcd-expandable` with its own `tabindex` + `aria-expanded`, Insights
  Queue health + the all-dept report) was moved onto a cell
  `button.qcd-expand-toggle` in broad-scan Batch 8 (`drive-f13.js` presses
  Enter and Space on both), and the My Department agent rows' inline-panel
  toggle onto the name cell's `button.ap-row-toggle` (F27, 2026-10-14 -- the
  row has no `tabindex`, and closing sets `aria-expanded="false"` rather than
  removing it), so the pin is a SWEEP over every
  `script-*.html` fragment, not a per-site assertion. **The corollary bites
  on the way in:** once the button is native, a row-level keydown handler
  toggles the same thing twice per keypress — delete it.
- **Anything focusable is keyboard-OPERABLE, and the two must land in the
  same commit.** A `tabindex` + `role="button"` that Enter does not activate
  is worse than a plain div: it advertises an action and then swallows it.
  The sub-queue group header sat that way (the delegated handler was
  click-only); the 41 report sort headers were mouse-only. Both now route
  through their existing one handler — `agentsTbody`'s keydown re-dispatches
  `ghead.click()`, and `srtApply_` wires `tabIndex`, a thead keydown and
  `aria-sort` for every table that sorts through it, so a new report table
  inherits all three. `drive-subqueue.js` presses Enter and Space on a real
  group header; `drive-f13.js` is the S39 walk.
- **A re-render must not drop focus to `<body>` (CL-3, broad-scan
  2026-10-01).** A surface that rebuilds its markup after a mutation destroys
  the control the keyboard user just pressed. Record what was acted on before
  the RPC and put focus back after the render -- the same control if it still
  exists, else its card, else the item now in its place -- and never take
  focus from somewhere the user has since moved. The Escalations worklist
  does this (`escNoteFocusIntent_` / `escRestoreFocus_`); `drive-admin.js`
  asserts focus is back inside the list after a real delete + reload.
- **Tabs are the full WAI-ARIA pattern or plain buttons -- never half
  (CL-13).** `role="tab"` promises arrow-key movement, a roving `tabindex`
  (only the selected tab is in the Tab order) and `role="tabpanel"` panels
  with `aria-labelledby`. The agent app's two tabs carry all of it, and
  `drive-agent.js` presses ArrowRight / Home on them; since UI-1 (broad-scan
  2026-10-12) so do the My Department agent panel's day tabs
  (`drive-agentpanel.js` presses ArrowLeft / End) and the Inbound drill's
  Volume / Abandon % sub-tabs (source-pinned in `client-correctness.test.js`;
  the Inbound report has no driver). All four follow IR's R12-9 handler:
  Left/Right wrap, Home/End jump, selection follows focus.
- **A page's loading and error lines are live regions (UI-2).** An error is
  `role="alert"`, a loading line `role="status" aria-live="polite"`, so a
  screen reader hears the swap the eye sees. The agent page carries both on
  each tab. **Since NPS-4 the manager page's markup is swept:** every element
  in `dashboard.html` whose id ends `-status` / `-error` / `-loading` /
  `-loader` must carry `role="status"` or `role="alert"`
  (`names-print-narrow.test.js`) -- about thirty had neither, so a save, a
  load or a refused form said nothing. Name a new status line that way and
  the sweep holds it.
- **A chart is a named image; a data table is named (NPS-3).** Every
  `<canvas>` carries `role="img"` and an `aria-label` saying what it plots
  (the same sweep fails on one without), and the three My Department tables
  carry an `aria-label` with `scope="col"` on their header cells. Use
  `aria-label`, not `<caption>`, where a visible caption would change the
  layout.
- **A tint is never the only signal (NPS-5).** The benchmark classes
  (`bm-watch` / `bm-bad` / `bm-over`) are colour alone, written by about
  twenty builders as a class string. Each now carries its tier as
  CSS-GENERATED text (`.bm-*::after`, ", below target"): a screen reader
  reads it after the number, while page code, a copied selection and a
  print never see it -- which matters, because some code READS these cells
  (the day quick view's Range line reads `.dts-value`'s text; a first draft
  appended a hidden span and that line would have printed the words). One
  pass on the glossary's observer (`applyBenchTierTitle_`) adds the same
  words as a hover `title`. Green is the unmarked case and stays silent.
  Two rules if you copy the pattern: the clipped box is NOT
  `position:absolute` (the `.sr-only` recipe escapes a sideways-scrolling
  table and widens the whole page -- it did, during this fix), and its ink
  is `transparent`, so the 1px box leaves no dot on screen or in an image.
- **A dialog traps Tab, names itself, and gives focus back.** `role="dialog"`
  / `alertdialog` with `aria-modal` promises a boundary the browser does not
  enforce: use the shared `trapFocus_` / `releaseFocus_`, point
  `aria-labelledby` at the title (and `aria-describedby` at the body where
  there is one), and return focus to the opener on close. The trap wraps at
  the last element its own selector list knows, so that list must hold every
  kind of element the browser tabs to -- a `<details>` fold's `<summary>`
  included -- and must leave out what the browser skips: anything inside a
  CLOSED fold, which is hidden without `display:none`, so `offsetParent`
  alone still counts it (DCA-7: a modal ending in a fold let Tab walk out;
  drive-admin's 25-tab walk over Outlier Fix proves it; the list lives in
  ONE place, `focusablesIn_`, which popovers read too). **"The opener" must
  be something on screen (KBF-2):** eleven modals open from an item in a
  header menu that closed when it was picked, so `btn.focus()` was a no-op
  that left focus on `<body>`. Every closer calls `returnFocusTo_(btn)` --
  the opener, else the trigger of the menu it lives in, else the page title
  -- and `keyboard-focus.test.js` fails on a `closeModal` that calls
  `btn.focus()`. **A popover (a `role="dialog"` that is not a modal) takes
  focus and gives it back too (KBF-4):** `popoverFocusIn_(pop, preferred)`
  on open -- `preferred` only when Tab could reach it -- and
  `popoverClose_(pop, opener)` for every close, which returns focus only
  while it is still inside the popover (a click elsewhere has already moved
  it, and focusing the opener would scroll the page back to it). Two traps
  here:
  a popover with NO focusable child has nothing for the trap to cycle on, so
  give it a real Close control (`.chp-close` on the chart-tips popover); and
  `trapFocus_` releases any trap it finds first, so a dialog opened OVER a
  modal must stash that modal's trap and re-arm it on close
  (`outerTrap` in `initChartHelp_`; Help and the call-path overlay do the
  same, UI-2). Test "is the modal under me still open?" with
  `layerIsShown_`, never `offsetParent` -- every `.modal` is
  `position:fixed`, whose `offsetParent` is always null, so that test said
  "closed" for every open modal and the trap was never re-armed. A layer
  that stashes the trap also restores the modal's scroll lock rather than
  clearing it.
- **A layer over a modal takes Escape through the LAYER STACK, never its own
  bubble-phase listener (UI-1).** Report modals close on a bubble-phase
  `document` keydown, so a layer listening the same way closed itself AND
  the report under it (which then reopened on its empty form, results
  lost). Register the close function with `escapeLayerPush_(close)` on open
  and `escapeLayerRemove_(close)` in close (script-1-core); one
  capture-phase dispatcher closes only the top layer and stops the event.
  The report modals themselves stay the base layer on their own handlers;
  `dsConfirm_` / `dsPrompt_` keep their own capture-phase Escape and win
  while up. Current layers: Help, the chart tips, the "↳ path" overlay.
  A role=menu dropdown needs no registration: `wireMenuKeys_` STOPS the
  Escape that closes an open menu (on the trigger and inside the menu), so
  the IR / all-dept Queue report Export menus no longer close their report
  (`drive-f13.js` presses it both ways).
  Pinned by `html-include-structure.test.js` (the wiring) and
  `drive-admin.js` (Escape on each layer over a real report leaves the
  report open with its trap and scroll lock).
- **Describe an action, never `aria-label` a content-bearing element.** A
  label REPLACES the accessible content, so `aria-label="Isolate X in the
  trend chart"` on an Overview dept tile hid every KPI inside it — the
  percentage, the rung/answered/missed row, the QCD chips, the silence note.
  The tile's own text stays the name; the action moves to
  `aria-describedby="ov-tile-action-desc"` (one shared `.sr-only` node).
  Same reasoning makes a transient notice a live region rather than silent
  markup: `#dept-clamp-note`, `#ov-cached-pill` and `#ov-refresh-warn` are
  `role="status"`.
- **ONE global keyboard focus ring; never `outline: none` on a `:focus`
  rule.** `:focus-visible { outline: 2px solid var(--accent); outline-offset:
  2px }` is the baseline, and it matches keyboard focus only so mouse clicks
  stay clean; per-surface rules still override where a negative offset is
  needed (table rows inside an overflow wrapper). The pattern it replaced —
  `outline: none` plus `box-shadow: 0 0 0 2px var(--accent-soft)` — is a
  hover-grade tint at ~1.1:1 on white, i.e. no indicator at all. The sweep
  fails on ANY `outline: none` declaration in `styles.html`, so the
  regression cannot return quietly.
- **Text ON a `--good` / `--warn` fill reads `--on-good` / `--on-warn`.**
  Both fills are tuned as TEXT colors on dark paper, so they LIGHTEN in dark
  mode (`#5cb494` / `#e08a63`) and a hardcoded `color: #fff` lands at
  ~2.3:1 there. The tokens are white in light mode and dark ink in dark, so
  a filled surface is legible in both without a per-surface dark override —
  the S2-5 date-chip trap, closed at the token instead. Consumers: the
  success/error toasts and the danger confirm button. **Only S41 can verify
  this** (it is a perceptual property), so the walk carries the step.
  **NPS-6 extended the family:** `--on-accent` and `--on-dir-out` for text on
  an `--accent` / `--dir-out` fill (the three filled category segments of
  the split bars hardcoded white). `names-print-narrow.test.js` sweeps every
  `.ob-seg-*` rule: its text colour is an `--on-*` token or `--ink`, never a
  literal. A new fill colour that carries text needs its own on-fill token
  in the light block, the dark block AND the print block.
- **Screen-only chrome never reaches paper.** A plain Ctrl+P on any page
  used to print the Help FAB, the admin A/B remote, the dev overlay, toasts,
  the update notice, the tour, the confirm and tooltip layers and the modal
  backdrop; the two scripted report prints (`ir-printing` / `ins-printing`)
  were the only covered paths. `@media print` now hides that chrome globally
  and makes the sticky strips static, since a fixed or sticky band either
  repeats on every page or covers content. A new floating or sticky surface
  must join that list.
- **Ctrl+P with a modal open prints the MODAL (NPS-1).** A modal is a fixed
  overlay with a capped, scrolling panel, so the browser's own print put the
  page behind it on paper plus the slice of the panel on screen (the Inbound
  report lost 571 px). `beforeprint` marks the top open modal
  (`printModalBegin_`: the one holding the focus trap, so Help over a report
  prints Help) and `body.modal-printing` makes it the document: everything
  else is hidden, the panel and its body lose their cap and their scroll
  boxes, tables go back to tables, the close / open-in-tab / action buttons
  stay off the page. `afterprint` undoes it. The scripted Individual and
  Insights prints set their own body class first and are left alone. No
  modal needs its own Print button for this -- but a new scroll box INSIDE a
  modal whose class does not end in `-wrap` must be un-scrolled here too.
- **A modal's wide table scrolls by itself (NPS-2).** At tablet and phone
  widths a table wider than the panel made the whole modal BODY scroll
  sideways, taking the form fields and buttons with it. Under 820 px the
  four modal table classes (`al-config-table`, `al-log-table`,
  `al-results-table`, `qcd-source-table`) become their own sideways
  scroller (`display: block; overflow-x: auto`), and under 600 px the modal
  gives its side padding back. A new table class used in a modal joins that
  list (`drive-admin.js` measures five modals at 390 and 768 px). The
  phone-padding rule sits AFTER the wide-variant padding rules on purpose:
  same specificity, so the later one wins.

Three markup rules from the same batch, one line each: a dense cross-link
(the missed-list agent-name / ring-time jumps) is a **link-styled `<button>`
with `tabindex="-1"`** — announced and activatable, without adding hundreds
of tab stops to a page whose real controls would then be buried; an
interactive control never sits **inside `<summary>`** (invalid, and it reads
as part of the disclosure — the per-card chart-scope button renders as the
card's first body child and CSS pulls it onto the header row); and an
admin-modal section heading is an **`<h3 class="al-section-title">`**, since
screen readers navigate a long modal by heading and a styled `<div>` offers
nothing to navigate.

- **A config WRITE re-renders its own section, not the whole modal.** The
  admin config modals load one big init payload per open, so the easy thing
  after a save is to call that init again -- which hides the modal body behind
  its spinner and re-fires every unrelated RPC to show one changed row. The
  Alerts config editor is the worked example (2026-09-18, reported from
  production): `saveAlertConfigRow` / `removeAlertConfigRow` return the
  RE-READ section (`alertConfigSection_` -- rows + drift chips + the dept
  picker list) alongside their write outcome, and the client calls
  `alCfgApplySection_(res)` to re-render just the config table, with the busy
  cue on that table (`.al-config-table.is-busy`) rather than the modal-wide
  loader. **The re-read is a convenience, never the write's contract:** it runs
  AFTER the LockService lock is released (it is a read, and holding the lock
  across it would serialize one admin's save behind another's re-read), and if
  it throws, the write still succeeded -- the result carries
  `sectionStale: true` with no section, which is the ONE path back to the full
  reload. What enforces the Alerts half: `config-editor-c3.test.js` (both
  write paths return the section; the picker list is the list the save
  accepts; the `sectionStale` fallback) and `client-dead-ends.test.js`
  (neither write path may reach for `alLoadInit_` directly).
  **Backlog, prose-only:** six post-write callsites still re-run their whole
  init -- Dept Config ×2 (`dcLoadInit_`) and Access Control ×4
  (`acLoadInit_`). Nothing enforces that count, so verify it in the source
  before quoting it; a new config editor should follow the Alerts shape
  rather than adding a seventh.
- **A picker's options come from the SERVER list the write validates
  against, never from the `USER` envelope.** `Code.gs::renderDashboard_`
  ships `departments` as a TRIMMED copy (a single-dept manager gets `[]`), so
  a client-side picker built from `USER.departments` can render EMPTY with no
  way to tell why -- which shipped, and left an admin unable to create a Low
  Answer Rate alert at all. `getAlertsInit` now serves `departments` =
  `getAllDepartments_()`, the same list `saveAlertConfigRow` validates, and
  `alFillDeptSelect_` prefers it with the envelope only as a fallback. A
  picker that still ends up empty says so in its own tooltip instead of
  rendering a lone "- pick -". The rendered gate asserts BOTH halves
  (`drive-admin.js`: the picker offers departments, and they equal the served
  list) -- every pre-existing check passed against a picker with no options,
  because the modal opened, rendered, trapped focus and closed.

## Moved from CLAUDE.md (DX-6, broad-scan 2026-10-01)

These nine bullets were Key Design Decisions in CLAUDE.md. They moved here
VERBATIM when CLAUDE.md passed 90% of its size cap (the last two -- the
multi-page architecture and View-as-Manager -- in the 2026-12-14 sync), because each describes how
a client surface is built (the F8 rule) -- they are still LIVE TRUTH. CLAUDE.md
keeps a one-line index bullet pointing here; the server-side rules they mention
stay pinned by INV-39, INV-53 and INV-06.

- **Overview admin-only banners (Phase B).** Three banners sit above the
  Overview summary line, all sharing one shape: **two layers of gating** --
  the div's `data-admin-only` attribute is cleared at init for admins (the
  `querySelectorAll('[data-admin-only]')` loop in script.html), AND each
  renderer further hides itself when there's nothing to say -- plus a
  **best-effort server helper that returns null on failure**, so a broken
  helper costs the banner, never the Overview.
  (1) **Pipeline Health** (`#ov-pipeline-banner` / `ovRenderPipelineBanner_` /
  `computeOverviewPipelineFreshness_`) fires when no DQE-freshness success row
  (`buildDQE` / `processIntegratedHistory:DQE` / `bulkBackfill:DQE`, per
  INV-44) appears in the last `OVERVIEW_PIPELINE_FRESHNESS_SCAN_ROWS` (=250 --
  **do not shrink it**: at 40 a deferred-mirror retry storm evicted the DQE row
  and false-warned, LM1) Pipeline Health entries, OR the latest is older than
  `OVERVIEW_PIPELINE_STALE_HOURS` (=36h, matching the header freshness pill).
  A `rows:0` DQE-step `success` (a no-op build of an already-in-history date)
  does NOT count as freshness -- the helper requires `rows>0` (F5). Nor does a
  BACKFILL: a row whose note names a built date more than
  `OVERVIEW_FRESH_BUILD_MAX_LAG_DAYS_` (=5) days before its own timestamp is
  skipped (`ovPipelineRowIsFreshBuild_`, B2/ENG-13), so re-importing last
  month cannot reset the clock while today's ingest is down.
  (2) **Orphan Fix nag** (`#ov-orphan-nag` / `ovRenderOrphanNag_` /
  `computeOverviewOrphanNag_`) counts orphans with `lastSeen` inside
  `OVERVIEW_ORPHAN_NAG_DAYS` (=7d), samples up to 3 names by row-count desc,
  and its Open button clicks `#orphan-fix-btn`.
  (3) **Unmapped-queue nag** (`#ov-unmapped-nag` / `ovRenderUnmappedNag_` /
  `computeOverviewUnmappedQcd_`) fires when QCD queues seen in the data map to
  no department; it reuses the Dept Config discovery (`discoverQueues_`, the
  180-day QCD scan + the effective per-dept map, **so it invents no mapping**),
  samples up to 3 queue names busiest-first, and its Open button clicks
  `#dept-config-btn`. Its `unmappedQcd` payload field is admin-only and
  stripped by `personalizeOverview_` (since `companyOverview` v28).
- **The agent table's four views (DV-1, owner 2026-11-02; the Direct view
  released to managers 2026-12-14, DRL-1 / Operator State #98).**
  `#dept-dir-switch` is a segmented group again (`[data-dir-pick]` buttons,
  `aria-pressed`): **Inbound** (the classic table), **Outbound** (the outbound
  table without the inbound columns or Transfer % -- `obViewRender_` with
  `outOnly`), **Inbound + outbound** (the default, LB-2 below) and **Direct**
  (`#agents-dc-table`, `dcViewRender_`: the Direct Calls report's per-agent
  rows -- answered / missed while free / busy and connected / not bars, each
  on its own scale, Ans %, Conn %, average talk in / out; sortable; rows open
  the agent panel). `obDir_` keeps 'in' / 'out' / 'both' from `cdr.dept.direction`
  (DVD-1, owner 2026-12-29: 'direct' lasts for the page load and is never
  saved, so the table never OPENS on it),
  else 'both'; `obSetDir_` is the one place a view changes. `body[data-dir]`
  hides Team Rings on Outbound and Direct (`!important`, since its renderer
  sets inline display). **The Direct view never fetches:** it reads `TDC_`,
  the Team Direct Calls panel's payload, so the panel and the view are ONE
  `getDirectCallReport` per dept + window (pinned in `brief-accordion.test.js`).
  **The Direct button has its own release** (`DIRECT_VETTING_GATE_`, open to
  managers since 2026-12-14, #98), separate from the switch's 6c one, so
  `obEffectiveDir_` drops a stored 'direct' to 'both' unless `tdcActive_()`.
  **DWC-1 (owner 2026-12-29), the one ADMIN-ONLY part of this view:** three more
  columns -- Own dept / Other depts / Outside, the answer rate when free by who
  called, each over its count -- and a line above the table with the pooled
  answer and the days covered. Its own request (`getDirectCallerDepts`,
  `DCW_`), sent only under `isAdminView_()`: never in View as Manager and never
  inside the manager-visible `getDirectCallReport` payload. ▼ marks an agent
  with 5+ answerable calls from each side whose rate for other departments is
  10+ points lower. **AT-1:** the view's standing explainer
  (Connected, the off-roster dialler count, "Export and Copy still produce the
  inbound table", Direct's busy rule) is the `#dqe-table-info` ⓘ beside the
  table title (`obInfoSync_`; since WWP-2 it leads with the work window, so Inbound has
  one too); only state notes (Neon
  down, capture start, a data gap) stay visible over the table. The Step 3 /
  Batch D history follows.
- **"How this is counted" is an ⓘ, not a fold or a paragraph (IC-1..IC-4,
  owner 2026-11-02).** Callbacks and Direct lines on My Department, Callbacks
  by department and Direct lines on the Overview each carry a
  `.ob-howto-tip` ("How this is counted ⓘ") at the right of their button row;
  the ⓘ is the gloss layer's `side-hint-i gloss` with **`data-gloss-src`**
  naming a hidden `.ob-howto-src` block whose markup (a `.ds-tip-title` and a
  `.ds-tip-list` of bullets) the tooltip reads AT SHOW TIME
  (`initGlossTooltip_`, script-4; `ds-tooltip--wide`). The live figures that
  lived in those explainers keep their ids INSIDE the source
  (`#ins-cb-window`, `#ins-cb-scope-note` -- the sub-queue line, `#ins-dl-counts`,
  `#ov-dl-counts`, `#ov-cbdept-notcounted`), so their renderers are unchanged and
  the tooltip is never stale. State notes (Neon down) stay visible. The two
  Callbacks list buttons share one `.ob-list-actions` row (their lists open
  below, in the same order). Direct lines' `.ob-dl-summary` has a turning ▸
  chevron. Hover-only like every gloss tip: keyboard focus shows it too, a
  touch tap does not. Pinned by `brief-accordion.test.js` + `drive-callbacks.js`
  / `drive-cbdept.js`.
- **Brief rows slide (IC-3).** `insBriefApply_(key, animate)` animates the
  row's slot with the Web Animations API (height + padding, `INS_BRIEF_ANIM_MS_`)
  on a USER toggle only (`insBriefToggle_` passes `true`); a rebuild restoring
  open rows, reduced motion, or no `slot.animate` switches at once. Opening
  shows the slot and opens the sections before measuring; closing shuts the
  sections only when the slide ends (`onfinish`), so content does not vanish
  mid-slide; a toggle during a slide cancels it.
- **Outbound columns on the agent table (owner 2026-10, Batch D; one toggle
  since Step 3).** **Step 3 (owner 2026-10-16): inbound and outbound are
  TOGETHER by default** -- the three-way Inbound | Outbound | Both switch is now
  ONE "Show outbound columns" toggle (`[data-ob-cols]`, `aria-pressed`): on =
  the Both table, off = the classic inbound table. `obDir_` is 'both' unless
  `cdr.dept.direction` holds an explicit 'in'; the retired 'out' (and an unset
  key) lands on 'both', so the Outbound-only rendering and its
  `body[data-dir="out"]` rules were unreachable -- TRIMMED 2026-10-21
  (`obViewRender_` draws the Both table only; the Outbound-only description
  in the Batch D text below is history).
  The Outbound summary and Callbacks no longer follow this toggle -- they are
  the Insights brief's own rows (next bullets). Drivers that walk the INBOUND
  table pin `cdr.dept.direction='in'`. The original Batch D text follows.
  `#dept-dir-switch` (released to managers 2026-12-02, Operator State #63; the
  6c pin in `cross-file-pins.test.js` moves it with the gate and the two outbound sections under the table).
  The client's permission IS the switch's visibility (`obAllowed_`), with no
  role check; View-as shows it too since the release, as a manager sees it. Outbound and Both
  render a SEPARATE table, `#agents-ob-table` (`obViewRender_`, script-5), so
  the inbound `COLUMNS` model, its sort and its exports are untouched -- and
  Export / Copy still produce the inbound table (the view's note says so).
  `body[data-dir]` (set by `obViewSync_` at the end of every `render()`) picks
  the table and the side panel in CSS, so a late Team Rings repaint cannot
  reappear over the Outbound view. Outbound: a connected / not-connected tally
  in `--dir-out` violet with the placed total and "N / day" (days with a call),
  Connect %, talk, average talk per connected call, attempts; per-dept groups
  and subtotals on a parent dept. Both: the inbound bar + Answer % and the
  outbound bar + Connect % + talk on ONE row per agent, never added together.
  **LB-2 (owner 2026-10-28; replaced layout B):** ONE line per agent --
  an inbound bar column (`obInCellHtml_`: answered / missed, the R10-4
  lighter missed part on a row that passes its standard) and an outbound bar
  column (`obOutCellHtml_`: connected / rang out / brief ring / not recorded,
  `obOutParts_` over the shared `obPlacedParts_`), EACH ON ITS OWN SCALE (the
  agents' largest rung / largest placed; totals and subtotals full width), the
  two counts beside each bar and the per-day pace under them. A group row over
  the headers names each direction with its colour key and is NOT sticky; the
  header row is -- and since AC-1 it sticks under the dept controls strip at
  >= 1200 px (the wrapper drops `overflow-x` there; narrower keeps S2-3's
  sideways scroll). That offset rule uses CHILD combinators
  (`.agents > thead > tr > th`, ADT-1): the agent panel's call lists are
  tables nested inside `.agents` that scroll in their own box, so a
  descendant selector parked their header partway down the rows. Ans % and Conn % carry the change chips (`obInRateChip_`,
  points, the connect-rate rule); the count changes are in each bar's hover
  text, never a chip; Talk ("Talk · avg", AC-2) shows each direction's total
  with its average per call (`obTalkCellHtml_`) and sorts by their sum
  (`talkAll` -- time on the phone, the one sum that means something). The
  Outbound-only view lists only agents who placed a call (AC-4). Every
  Transfer % cell tints through the one `xferTier_` rule (AC-5: amber 30-32 %
  inclusive, red above). The agent panel's Direct tab
  (`apDirectTableHtml_`, AC-6; managers too since #98) lists the day's direct calls -- outside
  callers labelled by how they reached the agent (their direct line / a main
  line, DID-3), a ring missed while busy naming who that other call was with
  (`busy_with`, never a number) -- under a summary block that counts every
  row of the day (`agentDayDirectSummary_` / `apDirectSummaryHtml_`, ADT-2;
  it sits outside the list's scroll box, colleagues top 5 with "Show all").
  **P2 (owner 2026-11-13):** the list's column is Direction (Incoming /
  Outgoing -- "Called / Called them" was ambiguous). A call the agent PLACED
  to an outside number is an Outbound call (the DO-1 rule): `apDirectListRows_`
  keeps it out of the list, the tab count and the quick view's count, and the
  summary shows it as one "+N to outside numbers — listed under Outbound
  calls" line under a "calls to colleagues" headline; the summary's foot is
  computed from the listed rows. `apDirectFilterHtml_` (Direction, Outcome;
  it sits with the summary, above the scroll box, so ADT-1's header-at-top
  holds) and the sortable headers (`data-ap-dsort`, `aria-sort`, a second
  click reverses, a missing value sorts last either way) read `AP_.dview`,
  which survives day and tab changes; the quick view passes no view and gets
  the plain time-ordered list. Admins get each call's id (`parentIdBadge`
  with no date, so no path button). Pinned by `panel-direct-tab.test.js`
  (the helpers run as written) and `drive-agentpanel.js`. In the dept table every
  header sorts by click and keyboard (`obThHtml_`). Still ONE `<tr>` per
  agent, so the agent panel, subtotals and exports keep their shape.
  `drive-deptoutbound.js` pins the cells, the group row, that every bar adds
  up, the two scales, the chips and the sorts.
  Team Outbound Data (`#dept-team-outbound`) takes Team Rings' place in the
  Outbound view and stacks under it in Both (natural height there; the aside
  scrolls rather than the two overlapping). Rows open the inline agent panel
  (`apTbody_` follows the visible table). The choice persists in
  `cdr.dept.direction`. Rendered-gated by `drive-deptoutbound.js`.
- **Team Direct Calls, the side card (D3, owner 2026-10-21; released to
  managers 2026-12-14, DRL-1 / Operator State #98).**
  **TDC-1 (owner 2026-11-02): a panel like Team Rings / Team Outbound, no longer
  a collapsed fold** -- it loads with the page (`tdcSync_` -> `tdcFetch_`, once
  per dept + window), shows a skeleton while loading (`#tdc-loading`,
  `aria-busy`), an error line with Retry on a failure (`#tdc-error`,
  `#tdc-retry`), a tally per agent (answered / missed / busy) with its legend,
  and rows that open the agent table's Direct view at that agent (`tdcJump_`).
  **P4 (owner 2026-11-13), three rules.** (1) **Busy from the first moment,
  and the last figures stay up.** `refresh()` calls `tdcArm_()` beside
  `deptMissedFrostArm_()` (`TDC_.pending`), so the card is busy from the
  page's own request, before it has a window to ask for; `onError` calls
  `tdcDisarm_()`. While busy `tdcRender_` shows `tdcHeld_()` -- the newest
  good payload (`TDC_.last`) for the SAME department -- under a frost on
  `#tdc-body`; with nothing to keep, or after a department switch, the
  skeleton. `TDC_.data` keeps its meaning (the payload for `TDC_.key`, or
  null), so the Direct view is untouched. An error never shows old figures.
  (2) **The side column with three panels.** `tdcSync_` sets
  `.dept-side--direct` on the aside while the card is active; with it Team
  Rings and Team Outbound are `flex: 0 0 auto` with a 200px scrolling table
  (the Both-view rule), because R18b's shrink-to-fit let Rings collapse to
  nothing and paint over the card below. A fourth panel in this column needs
  the same treatment. (3) **The card form** (`directSummaryHtml_(k, null,
  'card')`): ONE headline (answered of rang, the rate when free at its end),
  ONE bar, a key line (`.tdc-key`: the colours plus the missed and busy
  counts, which also keys the agent tallies), then one labelled block
  (`.tdc-more`: Outside answered, Calls to colleagues, Calls to outside
  numbers). The block size sits in the table header (`#tdc-unit`); the table
  is `table-layout: fixed` so a long name or a four-digit count cannot push
  past the card; a coverage caveat is one quiet line (`.tdc-hint`), the boxed
  note only for "nothing to show". Pinned by `team-direct-card.test.js` and
  `drive-deptoutbound.js`.
  **The follow-ons (same day), four more rules.** (a) **The card prints whole
  percents**, like Team Rings beside it, through `directWholeRate_(answered,
  missedFree)` -- computed from the COUNTS, never by rounding the served
  one-decimal figure (82.45% is 82; rounding 82.5 says 83). The Direct Calls
  report and the Direct view keep one decimal; the exact figure is in the
  card's tooltips. (b) **The Direct view of the agent table follows the
  card's loading rule**: `dcViewRender_` reads `TDC_.data || (busy ?
  tdcHeld_() : null)` and frosts on `TDC_.loading || TDC_.pending`, so its
  rows stay under the frost instead of blanking. (c) **Team Rings and Team
  Outbound are busy with the page.** `refresh()` calls `sideFrostArm_()` on a
  same-department refresh (the table's `__useFrost` condition); the LIVE
  repaint in `onData` (never the SWR pre-paint) and `onError` call
  `sideFrostDisarm_()`. While armed, Team Rings unfrosts only through
  `trpUnfrost_`, so its pre-paint cannot clear the frost early; Team Outbound
  is also frosted while its own request is out (`obViewSync_`). Queue Call
  Data joined the list in P6 (it paints from the same summary). A new side
  panel that paints from the summary joins `SIDE_BUSY_PANELS_`. (d) **Every
  side panel folds to its header**: a `.side-collapse` button
  (`data-side-collapse="<panel id>"`, `aria-expanded`) in each
  `.dept-qcd-header`, wired once for every role by `sideCollapseInit_` (from
  `obViewSync_`); `.is-collapsed` hides every child but the header and sets
  `flex: 0 0 auto`, both `!important` because the renderers set inline
  display and the per-panel flex rules carry an id. Stored in
  `cdr.dept.side.collapsed`; the control is in the print-hidden list. A new
  panel in `.dept-side` gets the button in its header.
  The text below describes the original fold. `#dept-team-direct`, a collapsed `<details>` under Team Outbound in the side
  column: the Direct Calls report's figures for the page's dept and dates,
  through the report's OWN `getDirectCallReport` (released to
  managers 2026-12-14, #98), so the card and the report can never disagree -- answered (missed, busy, int /
  ext), answer % (busy excluded), outbound (int / ext), a per-agent table, the
  D1 coverage note, and a button (`tdcOpenReport_`) that -- MFC-4 -- opens the
  report modal on the same dept and dates, run, for an ADMIN outside View-as
  only; for everyone else it reads "Show in the agent table" and switches the
  agent table to its Direct view on this page (the modal is the admin's, #98,
  and its dept select is locked to a manager's landing dept). LAZY: nothing is fetched until it is opened,
  then once per dept + window (`TDC_.key`, seq-guarded); `tdcSync_` rides
  `obViewSync_`, so it follows every render. Its client
  gate is `tdcActive_` (admin or manager, View-as included, not while paused). Pinned by `drive-deptoutbound.js`.
- **Outbound on the Overview tiles and under the outbound table (owner 2026-10, Batch E; moved by UX-1).**
  Both released to managers 2026-12-02 (#63); the direct-line row below stays
  admin-only. **Tiles (E2):** `ovBuildOutboundLine_`
  (script-3) adds one violet line (`.ov-dir-pill` "Outbound", Placed, Conn +
  connect %) under ATT on every grid tile and expanded sub-queue card, for the
  SAME card window the inbound stats show; a window that starts before outbound
  capture (YTD) adds "since <capture start>". The server strips `dept.outbound`
  for non-admins only while the switch is held or reporting is paused (#99),
  and ships it only when its Neon read worked, so "render when present"
  is the whole client gate. **OVD-1 / OVD-2 (owner 2026-11-02): the tile's direct-line row** --
  `ovBuildOutboundLine_` returns `ovBuildObRow_` (the outbound text + chips)
  + `ovBuildDirectLine_` (a blue "Direct lines" pill, the answer rate with an
  `obRateChip_` points chip, the counts in words, from `dept.direct`). The
  tile draws NO split bar (OVD-2: the owner judged the numbers enough), so
  SB-3's outbound connected bar is gone from the tiles too. Both call sites
  (grid tile + sub-queue card) get both rows. Pinned by
  `overview-direct.test.js` and `drive-outbound-e.js`. **The Outbound summary (E1, moved by UX-1):** the
  `#ins-ob-fold` fold (`insObSync_`, script-8; ids keep their historical
  `ins-*` prefix) sits in `#dept-ob-sections` DIRECTLY UNDER the outbound
  agent table, outside the Insights region (owner 2026-10-12, broad-scan
  Batch 3b). It reads the PAGE's window -- `obSectionWindow_` (script-5):
  the loaded `state.meta` window and its INV-28 prior, the same one the
  table's chips use -- never Insights' last result, so a collapsed Insights
  region cannot leave it empty or stale; `obViewSync_` drives it after every
  dept render. It reads `getDeptOutboundSummary` twice (window + prior, via
  the store the table shares), keeps only the dept's OWN group
  (`insObOwnScope_`: its `deptGroups` subtotal and agents), and renders five
  tiles with `insDeltaBadge_` deltas. It has NO agent table (the outbound
  table above is that); when the table also holds sub-queue agents, its head
  reads "<dept> only · N placed" and a note names the left-out sub-queues and
  the table's total (`insObHeadText_` / `insObOwnScope_`'s `scope`). It
  shows wherever `obAllowed_()` holds -- Step 3 (owner 2026-10-16): no longer
  tied to the outbound COLUMNS toggle; for the admin it is mounted in the
  Insights brief's Outbound ROW (the accordion bullet below) -- so a viewer
  it refuses (outbound paused, #99) never fetches. A prior window that starts before capture shows
  no comparison and says why. A repeat sync of the same windows repaints from
  the last result. The fold persists as `ob` in the Insights folds store and
  is open by default. Rendered-gated by `drive-outbound-e.js` (incl. its
  placement and staying visible with the Insights region collapsed);
  `outbound-home.test.js` pins the markup and the window source.
- **Prior-period chips on outbound (owner 2026-10, Batch F).** The E5
  `wow-chip` dialect, via ONE helper pair in script-5 (`obPriorChip_` /
  `obRateChip_`) shared by the Overview tile line and the My Department
  Outbound / Both rows. Counts mute under `WOW_NOISE_THRESHOLD` (3); the
  connect-rate chip is in points and mutes under `OB_CHIP_RATE_PTS_` (2) or
  when EITHER window placed fewer than `OB_CHIP_MIN_PLACED_` (10) calls.
  Tiles: Placed (up = good) + rate, against the server-shipped `prior`
  (null = no chips, e.g. YTD before a year of capture). Rows: Connected (up =
  good), Not connected (ALWAYS muted: more dialling means more unanswered
  calls, not a regression) and Connect %. The table compares the SAME INV-28
  window as the inbound chips (`state.meta.priorFrom/priorTo`) through a
  second cached `getDeptOutboundSummary` call; an agent with no prior row
  gets no chip (E5's rule), Total / subtotal rows get none, and a prior
  window starting before outbound capture shows none. Pinned by
  `overview-outbound.test.js` (the chip run for real) and both outbound drivers.
- **Callbacks -- the Outbound report moving onto My Department (owner
  2026-10, Batch G1; moved under the outbound table by UX-1).** The
  `#ins-cb-fold` fold (`insCbSync_`, script-8) sits after the Outbound summary
  in `#dept-ob-sections` and carries the retired modal's callback analysis
  for the PAGE's dept + window (`insCbWindow_` reads `obSectionWindow_`): the seven contact-EPISODE tiles
  (CE-1 -- own team, another team, got through and not called back are
  SEPARATE tiles by ruling, never one "called back"; prior deltas on the two
  own-team rates from `callbackPrior`), the "how fast" strip, the daily chart,
  the by-hour strip, the two drill lists (CE-2: "List not-called-back calls"
  grouped by episode with status + late-tag chips, and "List called-back
  calls" with own / another team chips and a "↳ callback path" into the
  outbound call -- each drill has its own stale-drill counter, UI-5), the
  CE-3 "Direct lines" block (a nested lazy `<details>`, `#ins-dl-fold`, shared
  with the Overview section's `#ov-dl-fold` through one prefix-keyed view --
  `obDlView_` / `obDlSync_` / `obDlRender_` / `obDlWire_` in script-9: a
  work / after / all hours table and the department / person table with its
  hours switch since DL-R3, the
  repeat-unreturned-callers drill; it follows
  its host's window and fetches only while open) and CSV / email export. It reads the SAME `getOutboundReport` payload
  the modal did and draws it with the shared renderers aimed at its
  elements -- `outboundCallbackSummaryHtml_` (CB-R1; the tile row it replaced), `outboundRenderDelayStrip_` /
  `outboundRenderHourStrip_` (optional target), `outboundRenderCbChart_` (one
  chart per canvas), `outboundLoadUncalledInto_` (each surface passes its own
  stale-drill counter, UI-5), `outboundDownloadCsv_(data)` and
  `outboundSendEmailFor_` (script-9). **G3 retired the modal**: the legacy
  `#/report/outbound` link lands HERE (`insCbDeepLink_`: switch to Outbound,
  fold open + persisted, then a scroll armed by the first paint that HOLDS
  -- re-scrolling on page resizes until the layout has been quiet
  `INS_CB_SCROLL_QUIET_MS_`, capped at `INS_CB_SCROLL_MAX_MS_`, released by
  any wheel / touch / pointer / key input (FO-3: the sections above it are
  still loading at first paint, and a single scroll could leave the fold off
  screen); a plain My Department landing while the switch is hidden; Step 3: the link
  opens the brief's Callbacks ROW -- `insBriefToggle_('callbacks', true)`, or
  `INS_BRIEF_OPEN_.callbacks` before the brief exists -- and never touches the
  direction switch). It shows wherever `obAllowed_` holds (admins and,
  since 6c, managers; independent of the direction switch) and
  PRELOADS (Step 3 #8, owner 2026-10-16) -- ONLY while My Department is the
  page (`insCbOnDeptPage_`: the dept page also renders under the Overview
  landing, which must fetch nothing for it; entering the page re-syncs via
  `deptInsightsEnsureLive_`): a closed section fetches once the
  page has settled -- `INS_CB_PREFETCH_MS_` after the last sync, so a burst of
  date / dept changes sends one request (`INS_CB_.loadingKey` joins one already
  out) -- and its head + brief row answer before it is opened; opening it
  fetches at once if nothing is held. One fetch per dept + window, a reopen
  repaints from the held payload (the chart is drawn only while open -- the C3
  trap: a preloaded paint skips it, the open re-runs the render), and a new
  window orphans an in-flight fetch and drill. The nested Direct lines block
  preloads with it (`obDlSync_(prefix, req, { prefetchMs })`; the Overview's
  `#ov-dl-fold` passes no option and stays lazy). Pinned behaviourally by
  `brief-accordion.test.js`. For a parent dept the figures include its sub-queues'
  abandoned callers (as the modal's dept view did) and a note says so. The
  coverage note's "Adjust range" moves the My Department From date. The fold
  persists as `cb` in the Insights folds store. Rendered-gated by
  `drive-callbacks.js` (incl. the deep link for an admin and for a manager).
- **Callbacks by department on the Overview (owner 2026-10-08, Batch G2).**
  The Outbound report's company-view table ("who calls back whose abandoned
  callers", CB-1) as `#ov-cbdept-fold`, a collapsed section at the bottom of
  the Overview. **Admin-only FOREVER** -- `data-admin-only` + display:none
  (revealed by the admin loop, hidden by the View-as rule) and `ovCbDeptSync_`
  refuses a non-admin -- and deliberately NOT in the 6c release pair: a
  manager's page is one department. **Lazy:** it reads `getOutboundReport`
  (department `''`, the company view) only while OPEN, for its own window
  (Last 7 days / Last 30 days / Last 3 months via `datePresetRange_`, so it
  ends yesterday), once per window; `ovLoad_` -- the landing and the 5-minute
  auto-refresh -- never calls it (cross-file-pins "G2"). It shows the company
  callback summary (CB-R1, next bullet) above the table, both drawn by the
  shared renderers; the phone-menu and person's-line hang-ups and the unmapped
  queues are said in `#ov-cbdept-notcounted` inside the "How this is counted" ⓘ (IC-4, below), and
  so are the callers on CSR's and Spanish's queues, which the company figures leave out (CBX-1:
  their rows carry `excludedFromTotal`, render with a `.ob-cbdept-excl` asterisk, and a
  `tr.ob-cbdept-excl-row` under the total names them):
  `outboundCallbackSummaryHtml_` and `outboundRenderCbDept_(t, meta, view)` with
  an Overview VIEW (`obCbDeptView_('ov-cbdept')`: its own element prefix, sort
  and last payload, so sorting one surface never reorders the other). The
  column definitions are ONE list (`OB_CBDEPT_COLS_` / `obCbDeptTheadHtml_`)
  that builds both tables' header row. The CSV is the company report in the
  section's on-screen order (`outboundDownloadCsv_(data, sort)`). Rendered-gated
  by `drive-cbdept.js`.
- **Callback summaries: the unreturned callers first, one bar that adds up
  (CB-R1 / CB-R2 / DL-R2, owner 2026-10-28).** The Callbacks figures (Overview
  `#ov-cbdept-kpis`, the Insights fold `#ins-cb-kpis`) and Direct lines
  (`#ov-dl-sum`, `#ins-dl-sum`) render through ONE family of renderers in
  script-9: `obOutcomeBarHtml_` + `obOutcomeLegendHtml_` inside
  `outboundCallbackSummaryHtml_` / `outboundDirectSummaryHtml_`. Rules: the
  headline is the NOT-called-back count (`.ob-sum-num`, `--warn`); every
  segment of a bar is a share of the SAME base (the callers who hung up), so
  own / another team / got through / pending / not called back sum to it --
  never put a figure on a different base into the bar (a rate of connected
  callbacks, a median) -- those go on the quality line below it; Direct lines
  splits own into "by the person" and "by their team", the after-hours
  median counted from the next work open (DL-R1). **DL-R3 (owner 2026-11-02)
  draws Direct lines in the Agent Call Metrics row shape** (`.ob-dl-cmp`):
  the summary is one row per hours group (work / after / all) -- callers,
  ONE bar (`obDlBarCellHtml_`, the LB-2 `lb-cell` with "called back / not"
  beside it), the two rates, the median -- and the department table uses the
  same cells with bar length = callers, plus an All / Work / After hours
  switch (`obDlSetHours_`) that rebuilds each row's figure cells IN PLACE
  from its `work` / `after` sub-figures, so open departments and person
  lists survive a switch; the footer bar is always full width. A table this
  wide inside the brief needs the grid item's `min-width: 0`
  (`.ins-brief-list > .ins-brief-item`), or it grows the row under the
  sticky side panels; drive-callbacks measures it. The CE-1 ruling still holds: own team, another team and got
  through stay separate segments. The Overview department table sorts most
  not called back first (`OB_CBDEPT_DEFAULT_SORT_`), and a row with any opens
  "List the N callers nobody called back" (`getOutboundUncalled` for that
  department and the section window, a per-BUTTON sequence so two rows can
  load at once). The Direct lines table (`obDlTableHtml_` + the delegated
  `obDlWireTable_`) nests people under their department; a person with
  unreturned callers loads `getOutboundDirectRepeats({owner, minAttempts:1})`.
  Explanations sit in a closed `<details class="ob-howto">`.
  Managers have it for their own department since 2026-12-02; the Overview
  department table stays ADMIN-ONLY. Pinned
  by `drive-callbacks.js` and `drive-cbdept.js`.
- **Split summaries everywhere a total has parts (SB-1..SB-6, owner
  2026-10-28).** The callback rule above, generalised: where several counts
  add up EXACTLY to one total, draw ONE bar of them (`obSplitSummaryHtml_`,
  or `obSplitMiniHtml_` for a side card, both in script-9 on
  `obOutcomeBarHtml_` + `obOutcomeLegendHtml_`) and put every figure on
  another base -- a rate that leaves something out, an average, attempts
  that count redials, a flag that sits inside another part -- on the line
  underneath, labelled. Live on: Agent Day outbound (SB-1, modal + panel),
  the Direct Calls report and the Team Direct Calls card (SB-2), the
  Outbound summary and the Team Outbound panel (SB-3; the Overview tiles
  carry no bar since OVD-2), the Inbound report (SB-5) and the CSR Transfer
  detail (SB-6). Segment colours are generic (`ob-seg-good` handled,
  `-bad` lost, `-soft` a softer loss, `-unk` not known, `-cat1..5` +
  `-hatch` for destinations, `-tf-*` the R23 transfer tiers). Three rules:
  (1) never put a NEAR partition in a bar -- DQE rung is close to
  answered + missed but not equal, so those surfaces keep their tiles;
  (2) a remainder the parts do not explain is drawn grey (`unk`), never
  absorbed into a named part; (3) a vs-prior chip rides on the figure it
  compares (a legend entry's `deltaHtml`, or the quality line). The rang-out
  label's seconds come from the payload's `briefRingSec`, else
  `OB_BRIEF_RING_SEC_DEFAULT_` (pinned to the server's by cross-file-pins).
  The Inbound report EMAIL follows the same split (SB-5e,
  `ekSplitBarHtml_`, the email-safe form). Queue calls (answered /
  abandoned) was prototyped and SKIPPED by the owner (2026-10-28): the Queue
  report already draws those bars, and on My Department it would repeat the
  Abandoned % card. Rendered-gated by drive-admin (Agent Day, Inbound, Direct),
  drive-agentpanel, drive-deptoutbound and drive-outbound-e.
- **Escalation card actions are ONE row (QF-2, owner 2026-10-28).** Start
  (solid) first, then the admin edits (Edit, Move) as quiet outline buttons,
  then the admin verbs pushed right (`escAdminActionsHtml_`: Restore / Link
  department / Remove / Delete / Delete all linked -- Delete as muted text that
  turns `--bad` on hover). Every action button carries a `title`. Inline-form
  toggles (Move, Link department) have no ellipsis; the verbs that confirm or
  ask for a reason keep it. The move / link forms sit directly under the row
  and the "Resolve / comment" disclosure after them. `.btn-ghost` (the QUIET
  button: outline, no fill) is a GLOBAL rule next to `.btn-secondary` -- it had
  no rule at all, so every ghost button (these, the coaching worklist's
  Dismissed, the tour's Skip / Back) rendered as the solid default and
  Delete's muted text sat on black. Pinned by drive-admin.js (QF-2).
- **Agent rows open the inline agent panel (owner 2026-10, Batch B).** A
  click / Enter / Space anywhere on a `tr[data-agent]` toggles a panel `<tr>`
  (`#ap-panel`, `apToggleFromRow_` in script-10) directly below it: the agent's
  days in the loaded window (`getAgentDayStrip`: the server picks the 31 most
  recent and sends them newest first; the strip DRAWS them oldest first, left to
  right, scrolled to the selected newest day -- Step 1, owner 2026-10-16 --
  with a "most recent 31 of N" note) and the selected day's Agent Day view with
  Inbound / Outbound / Missed-rings tabs. The Individual Report the row used to
  open directly is the panel's first button (`irDrillToAgent_`, same window).
  ONE agent at a time; Escape or Collapse close it and return focus to the row;
  a drag-select inside a row is not a click. Every `render()` wipes the tbody,
  so `apReattach_` (end of `render()`) re-inserts the SAME node under the
  agent's row, re-opens it on a changed window, and closes it when the agent
  is gone (dept switch, a collapsed sub-queue group). **DDS-2 (owner
  2026-12-29): a day box has the same lines in every view** -- "Q: n ans ·
  n miss" (queue rings; the % in the corner is their rate), "D: n ans ·
  n miss" (calls to the agent's own line in work hours, adding up to their
  row in the Direct view), then the outbound count. A day that only rang while
  busy reads "D: n busy"; a day the import missed, or paused, "D: –", never 0.
  **DCH-1:** the card is `.gloss` with `data-gloss-rich` (`apDayTipHtml_`): one
  row per line of the card, that day's numbers plus what they count; the plain
  `title` stays for touch and print. A new figure on the card gets a row there.
  The hover text splits D into colleagues and outside callers. From a Direct
  row the day opens on its Direct calls tab. The inner `.ap` is
  sticky-left, sized to `.agents-table-wrap` by JS and `contain: inline-size`,
  so it never widens the table (QF-3: it is framed as a TRAY of the open row --
  the row's 3px accent rail continues down its left edge, a 1px accent line
  closes its right, a faint accent tint -- on `.ap`, so the right edge stays in
  view; drive-agentpanel.js pins it); its CSS is scoped under `.agents` AFTER the
  table's rules so `.agents td`'s right-align and the sticky thead do not bleed
  into the nested call tables. Exports read `state.rows`, never the DOM.
  Each strip box shows the day's inbound answer rate top-right (`apDayRateHtml_`:
  the Answer % column's formula and `answerTierCls_` dept-standard tint).
  Rendered-gated by `drive-agentpanel.js`; the keyboard path by `drive-f13.js`.
  **The panel SLIDES (owner 2026-10-21):** `.ap-clip` animates
  `grid-template-rows` 0fr <-> 1fr (`apAnimateOpen_` / `apAnimateClose_`,
  `AP_ANIM_MS_`), clipped ONLY while it moves -- an `overflow: hidden`
  ancestor would break the settled `.ap`'s sticky-left. A closing panel is
  detached at once (id removed, `inert`) and leaves the DOM when the slide
  ends, so every caller still sees `#ap-panel` gone immediately; reduced
  motion skips both. **Admins see each OUTBOUND call's id** (copy button +
  an outbound "↳ path", `adOutboundIdHtml_` over `parentIdBadge(id, date,
  'outbound')`) on the panel's Outbound tab and the Agent Day cards -- an
  audit aid for "who did this call reach" (phone portal) and "did a
  coworker take it" (the path). Managers get no column.
  **PREFETCH (Step 3 #8, owner 2026-10-16):** resting the pointer on a row of
  either agent table, or tabbing to its button, loads that agent's strip and
  newest day after `AP_PRE_DELAY_MS_`, and the panel reads through the SAME
  store (`apPreFetch_` / `apPreStrip_` / `apPreDay_`): a request already out is
  joined, never sent twice; a failed one is never kept, so the open retries;
  keys carry the window and the dept (F29); the newest `AP_PRE_MAX_` entries
  are kept for the page load. Pinned by `brief-accordion.test.js` and
  `drive-agentpanel.js` (hover sends one strip + one day; the click sends none).
  **Call DIRECTION has its own hue** (owner 2026-10): inbound = `--accent`
  (already "inbound" on Caller Lookup's chip), outbound = `--dir-out`, a
  violet no status token uses, so neither direction reads as good/bad. Both
  show as the pill on the tile-row label (`.ad-dir--in/--out`), a top stripe
  on that row's tiles (`.ad-kpi-row--in/--out`, the modal too), the dot +
  selected colour on the panel tabs (`.ap-tab--in/--out`) and the strip's
  outbound line. `--dir-out(-soft)` must be defined at every site `--accent`
  is (light, oklch, dark x2, print) -- pinned in `html-include-structure.test.js`.
- **Agent table column model (My Department).** The table is rendered
  from the client `COLUMNS` array (script.html) against a matching static
  `<thead>` in `dashboard.html` (1:1 by position; the Overview mini-table
  `ov-user-table` shares `COLUMNS` and must keep its own thead in sync).
  Columns: Agent · Source · **Answered / Missed** (`type:'bar'`; since
  Round-16 AGENT rows render a VOLUME-PROPORTIONAL TALLY — sage answered +
  red missed blocks, one block per cohort-adaptive unit via
  `ansTallyUnitFor_` (≤36 blocks for the busiest row; a >1 unit is disclosed
  in tooltips + a totals-row legend) — while totals/subtotal rows keep the
  classic proportional bar; there is no separate Rung / Missed / Answered /
  **Total calls** column; built by
  `answeredBarHtml_`, carries the E5 WoW chips inline on the answered/missed
  counts and the rung total as a muted "(N)", followed (owner 2026-10,
  `ansPerDayHtml_`) by "· N.N ans/day" -- answered per day WITH RINGS on an
  agent row, answered per AGENT per day on a total/subtotal row (the team pair
  `ansPerDayAnswered`/`ansPerDayAgentDays`; floaters and team-average excludes
  out; since P7 the divisor is CREDITED days -- see "Partial days on the
  client"). The bar no longer prints an inline answer rate: the Answer % column
  beside it is the same figure. Sorts by answered VOLUME (`totalAnswered`,
  owner 2026-09 -- the rate sort lives on Answer %; both keys idle-sink in
  `sortRows`). **The CSV still emits a numeric Total calls column** spliced
  after the bar in `exportTableCsv_`) · **Answer %** (a `type:'pct'`
  cell = answered/(answered+missed), the R23 dept-standard tint, always visible so the
  rate the bar folds in is readable without decoding it; the `answerRate`
  sort key and the default landing) · **Transfer %** (owner 2026-10-22,
  `type:'xfer'`, CSR only: each agent's rate from `state.csrTransfer.agents` --
  the Transfer % tile's own rows -- joined by exact roster name in
  `deptApplyTransfer_`; the totals row and CSR's own subtotal carry the tile's
  headline; an agent with no transfer row shows a dash, never 0%, and sinks
  in either sort direction; tints are the tile's tiers via `xferTierCls_`. The
  cells carry `.col-xfer` and show only on a table marked `.has-xfer`, so every
  other dept's table, the Overview mini table and every non-CSR export stay
  byte-identical; the combined table (LB-2) adds the same figure as its last column) · Unique ·
  TTT · ATT · Avg Abd Wait · CSR Avg Abd Wait. The Ans / day COLUMN is gone
  (owner 2026-10; the figure lives in the bar cell, since summary v23), but the
  CSV/TSV keeps an "Ans / day" column right after Answer %. The five `hideable:true`
  columns (Source / Unique / TTT / Avg Abd Wait / CSR Avg Abd Wait) FOLD
  AWAY by default behind the **"Show all columns"** toggle
  (`#dept-cols-toggle`, persisted in `cdr.dept.cols`, applied via the
  `hide-extra` class + `.col-extra` cells through the shared `cellClass_`
  helper); the Overview mini-table carries `hide-extra` permanently
  (glance view). Default sort is `answerRate` ascending (worst answer rate
  first; idle/no-activity agents always sink to the bottom regardless of
  direction). **The Overview mini-table is header-sortable too**, with its OWN
  sort state (`ovUserSort_`, same worst-first default,
  `ovRenderUserRows_`/`ovOnUserSort_`); `sortRows` is parametrized
  `(rows, sortKey, sortDir)` so both tables share it, and each table's Total
  row renders from `totals` (never part of the sort).
  CSV export (`exportTableCsv_`) emits ALL columns regardless of the toggle
  and renders the bar as `answered / missed (rate%)` text + the Answer %
  column via `pctCell`. **In a sub-queue COMBINED view it also prepends a
  `Department` column and emits per-dept subtotals + an `All shown` grand
  total** (single-dept exports are byte-identical to before) -- see CLAUDE.md's
  sub-queue combined-view decision, and S43. `drive-subqueue.js` is the
  ONLY automated coverage of any CSV writer in this repo (both shapes, asserted
  from real Blob bytes); S43 remains the manual walk over the rest.
- **Source column + roster-only totals (Phase D).** The agent table's
  Source column (between Agent and the Answered/Missed bar) renders one of
  three chips per row: **ROSTER** (accent-soft), **BOTH** (good-soft, rostered
  AND matched via shared-queue extensions), **QUEUE** (warn-soft, queue-only
  floaters) -- the QUEUE chip suffixing the floater's `sourceHomes` as a dept
  list, e.g. `QUEUE · Sales, Power`, or bare `QUEUE` when on no roster.
  **In practice the QUEUE chip never renders HERE**, because
  `getDepartmentSummary` locks scope to `roster` (see the decision above), so
  `queueOnlyAgentCount` is 0 and the "N floaters excluded" caption stays
  hidden. The chip helpers and the `sourceHomes` machinery are NOT dead
  code -- they serve the IR picker's floater group (INV-53) and Diagnostics,
  which is why the whole path is still documented.
  `sourceHomes` is built lazily server-side by `Data.gs::buildDeptsByAgent_`
  (only when at least one queue-only row exists) and iterates every dept
  including `OVERVIEW_HIDDEN_DEPTS` in `getAllDepartments_` alphabetical
  order, so the array is stable; client `sourceChipHtml_` / `sourceChipCsv_`
  array-check defensively and fall back to bare `QUEUE` if it's missing.
  **The totals row sums only `matchedViaRoster=true` rows** -- queue-only
  floaters never factor into dept averages -- and the totals object carries
  `rosterAgentCount` + `queueOnlyAgentCount`, driving a
  'Total (roster only · N floaters excluded)' caption when the latter is
  non-zero ('Total (roster only)' in the CSV). **The totals row is a pinned
  `<tbody class="agents-totals">` ABOVE the data rows, not a `<tfoot>`** -- a
  real tfoot always renders at the bottom; the element ids `agents-tfoot` /
  `ov-user-tfoot` were kept so the JS is unchanged. INV-04 (exact agent-name
  match) and INV-23 (queue-sentinel `A_Q_*` rows skipped) both hold. See
  INV-53 for the floater-exclusion contract across all dept-level aggregations.
- **Phase E UI surfaces** (the `E#` codes appear in code comments across
  script.html / styles.html / Code.gs / IndividualReport.gs / Data.gs, so
  they stay attached to their affordance). Four client surfaces, each with a
  data dependency worth knowing: (**E2**) the **work window**, in the ⓘ
  beside the agent table's title (`workWindowText_`, shown first in
  `obInfoSync_` on Inbound and Inbound + outbound; the Direct view states its
  own fixed window) -- a pill across the top of the page until WWP-2 (owner
  2026-12-29). It reads `window.__WORK_WINDOW__`, injected by
  `renderDashboard_` from `Config.gs::DASHBOARD_WORK_WINDOW` -- the dashboard's
  read-only mirror of cdr-import's pipeline constants, so **changing those
  constants requires syncing this one** (INV-06). Since G5 the window belongs to
  the SELECTED department: the payload (`workWindowPayload_`, InboundReport.gs)
  also carries the CSR family's earlier window (R49) and, in `byDept`, which
  departments are on it (`early`) or on both (`both`, with the early queue
  names); every table paint re-reads it. A
  department absent from `byDept` is standard, so a failed config read shows
  the standard window, never nothing. (**E3**) the `.diagnostics`
  block's severity chip: `.diag-severity-warn` for 1-5 issues,
  `.diag-severity-bad` for >5, off the same
  `rosterWithNoData.length + queueOnlyMatched.length` total the collapsible
  reads. Since IDLE-1 `rosterWithNoData` also holds roster agents who have
  rows but no calls, so with `QUEUE_SPLIT_SCOPE=dept` (on in production) it
  counts each agent on two rosters who worked only the other department's
  queues -- a higher count on a parent dept after that deploy is expected. (**E4**) the **EXCLUDED FROM TEAM AVG pill** (`.ir-excluded-pill`) on
  IR agent cards, from the `excludedFromTeamAvg` field on each `summaryData`
  row (INV-26). (**E9**) the **QCD days-to-violation forecast**
  (`#qcd-forecast`): a 7-day linear regression on `dailySeries.abandonedPct`
  (INV-51) projecting when the 4% threshold crosses, hidden in three healthy
  states -- currentY >= 4 (already over), slope <= 0.01 (flat / improving), or
  a projected crossing more than 7 days out. The three later Phase E items
  each have their own home: **E5** per-row WoW chips (CLAUDE.md's "Per-row
  prior-period chips" gotcha), **E8** alert Skip Dates (INV-33 / INV-34),
  **E10** threshold drift (its own CLAUDE.md gotcha bullet).
- **My Department export: ONE grid, two serialisations.** The agent table's
  "Export ▾" menu (R9-2: the Insights-toolbar dropdown convention replaced the
  old one-click download icon; the wrap keeps the `#csv-export-btn` id so the
  hidden-until-data gating is unchanged, and it sits horizontally beside
  Refresh in `.control-btn-row`) offers **Download CSV** and **Copy for
  spreadsheet**, both rendering the current view (scope, date range, sort
  order) client-side with no server round-trip. Both read `deptTableGrid_`,
  which returns RAW cells plus the combined-view Department column and
  subtotal rows -- **a new column must be added there, not per format**, or
  the file and the clipboard drift. The clipboard copy is TAB-separated
  (`deptGridToTsv_`), because a spreadsheet PASTE splits on tabs and comma
  text lands in a single column; the downloaded file stays real CSV. Cells go
  through `csvSafeCell_` in BOTH (the injection rule's "CSV or not" clause --
  the paste target is a spreadsheet), and the TSV additionally FLATTENS any
  tab/newline inside a cell, since a paste has no quoting convention to escape
  into and one stray tab shifts every column after it silently. ENFORCED:
  `html-include-structure.test.js` pins both writers' `csvSafeCell_` routing,
  and `drive-subqueue.js` asserts the real clipboard bytes (tab-separated,
  every row carrying the header's column count, same row set as the CSV).
- **The Insights ranked brief (UX-2, owner 2026-10-13; an ACCORDION since
  Step 3).** `#ins-brief` sits on My Department directly UNDER the team cards
  (`#dept-team-strip`) and ABOVE the agent table (Step 3, owner 2026-10-16;
  it used to open the Insights region): a top line and one row per section, most
  urgent first (`insBriefRank_`: red, amber, fade, green, grey; ties Queue ->
  Team -> Outbound -> Callbacks -> Trend). **Each row is a
  disclosure button** (`aria-expanded` / `aria-controls`) that opens ITS
  section in place beneath it: the section's EXISTING element is MOVED into
  the row's `.ins-brief-slot` (`insBriefMountAll_`, a hidden
  `[data-ins-home]` placeholder marks its home) and moved back
  (`insBriefUnmountAll_`) at the top of every `insRenderBrief_` -- so ids,
  renderers and draw-on-open listeners are unchanged, and View-as / a manager
  get every section back at home (`insBriefRestoreFolds_` re-applies their
  saved fold state). In the slot the section's own `<summary>` is hidden (the
  row is its header). Open / closed is per PAGE LOAD (`INS_BRIEF_OPEN_`):
  every section starts collapsed and nothing the accordion does writes the
  per-user fold store (`insFoldSet_` / `insFoldsApply_` skip a mounted
  section). A jump into a section (an agent chip, a calendar day, the
  Callbacks deep link) goes through `insOpenSection_`, which opens the ROW
  when the section is mounted -- setting the section's own `open` would leave
  it inside a hidden slot. Outbound and Callbacks are their own grey rows
  (`obAllowed_`), quoting their section heads; those fill in after the brief
  is drawn, so `insBriefRowFromHead_` updates the row TEXT in place (a rebuild
  would take the focus off a row just opened). **The report is LIVE when its
  region is open OR the brief shows it (`insReportLive_`)**: the page ensure
  (`deptInsightsEnsureLive_`), the window sync (`insSyncToDeptWindow_`) and
  the dept Refresh re-run all read it, so a collapsed region at the bottom can
  never freeze the brief on an old window (it did, 2026-10-21). **RG-1 (owner
  2026-12-14): while the brief shows, the region's own header is gone.** The
  two things in it with no other home -- `#ins-subhead` (the compare /
  "Showing" lines) --
  are MOVED onto the brief's `.ins-brief-tools` line (`insBriefMountTools_`,
  the same placeholder mount, key `_tools`), so their ids and listeners are
  unchanged; the rest (the region `<summary>`, the results header, the Team
  insights callout, the empty Team zone label, the region's exception note --
  the page's `#dept-exc-note` names the day for the same window) is hidden by
  CSS under `#dept-insights-region.ins-region--brief` (`insBriefRegionSync_`).
  The image export takes that class off its clone, so it still captures the
  whole report. drive-brief-release pins the layout and the popover's
  focus return. **Exports put
  the brief's sections back home:** Copy image moves them to their
  `[data-ins-home]` placeholders inside the html2canvas CLONE
  (`insBriefHomeIn_`, the live page untouched) and snapshots their canvases
  too; Print unmounts them for the print and remounts after. drive-smoke pins
  all three. The colour rules are PURE,
  self-contained functions in script-8 (`insBriefTopTier_` / `insBriefQueue_`
  / `insBriefAgents_` / `insBriefTrend_` / `insTrendShade_`) lifted by
  `insights-brief.test.js` -- keep their thresholds as literals inside them,
  or the extraction breaks. **Owner 2026-10-28:** Queue health's worst
  queue with 1-3 violation days is `fade` (a lighter green, "Mostly on
  track", never counted as "needs a look"), 4+ is amber; a manager on the
  dept's team-average exclusion list is never the agent the Team detail text
  quotes (`insBriefTopShare_` skips `insIsExempt_`); and a run for another
  dept or window frosts the brief ("Loading <dept>…", `insBriefLoading_`,
  `data-brief-dept`) until the next render or a failure lifts it
  (drive-crossstate pins it with a held reply, `__HARNESS__.delay`). **MD1
  (owner 2026-11-20): "slipping" is REMOVED from every surface.** The Team
  row is amber when any judged agent is behind the team and green otherwise
  -- `insBriefAgents_(rows)` no longer reads the direction of change, so the
  row has no red tier for now and an agent on par with the team is never
  named; the Agents head reads "N behind the team · N on track"; and
  `insTrendPill_` renders "▲ Improving" or nothing (no "Slipping", no
  "Steady"). The classification itself (`improved` / `regressed` / `mixed`)
  is still computed: the "Biggest regressors" sort reads it. Do not put the
  word, or a count of it, back on a surface without an owner ruling;
  `insights-brief.test.js` sweeps the client for it. **BR-4
  (owner 2026-10-29):** Agents and Team detail are ONE row, key `agents`,
  label "Team": the Agents tier, text "<agents verdict> · talk time <ATT> per
  call" (PURE `insBriefTeamText_`); it mounts BOTH sections, the agent cards
  then the team detail (`INS_BRIEF_TARGET_` entries carry an `ids` list, and
  mount / unmount / apply / restore / `insOpenSection_` walk it); in the slot
  the second section's `<summary>` stays as a plain, non-clickable
  sub-heading. **A handler for anything inside a section must be bound on
  the section itself or on the DOCUMENT, never on `#insights-page` (MD4
  F-a):** `#ins-brief` sits outside that element, so a listener delegated
  there never sees a click in a section the brief is holding -- the agent
  card's "open Individual Report" link did nothing for the admin until it
  moved to the document (`insInSection_` keeps it to Insights' own markup;
  `brief-accordion.test.js` fails on a `page.addEventListener`). **TT-1
  (owner 2026-12-11): there is no Trend row -- it is folded into the Team
  row.** The row mounts the Trends fold, then the agent cards, then the team
  detail, and its text and tier come from PURE `insBriefTeamRow_`: where the
  team TREND and the agents verdict disagree, the TREND wins -- a judged
  trend (red / amber / green, `insBriefTrend_`'s 12 / 8-point bands) leads
  the text and sets the tier; with no trend signal (grey) the agents verdict
  leads and sets it, a trend judged inside the bands follows it, and one too
  short to judge is left out. Talk time per call ends the text either way
  (`insBriefTeamText_`). So the brief counts the Team row once in "N things
  need a look", where two rows used to count separately.
  The queue-wait verdict is server-side
  (`queueHealth.perQueue[].wait`, InsightsReport.gs). Each tier renders as an
  ICON (Step 1, owner 2026-10-16: `insBriefTierIconHtml_` -- green thumbs-up,
  amber exclamation mark, red the same mark in red since 2026-12-29, grey
  circle-with-dash), aria-hidden, with
  its word (On track / Watch / Needs attention / No signal) kept in `.sr-only`
  and the `title`, so colour is never the only carrier; red uses `--warn`, amber the
  new `--caution` (same values as `--stale`, defined at every `--stale`
  site). **Who sees it (BRF-1, owner 2026-12-11, Operator State #100):**
  admins always; managers -- and an admin in View-as -- only once
  `INSIGHTS_BRIEF_MANAGERS` is on (the envelope's `briefManagers`, sent to
  admins and managers). ONE rule decides, PURE `insBriefShownFor_` behind
  `insBriefActive_()`, and every gate reads it: `insRenderBrief_`, the
  report-live check, and the trend-point shading; the container carries no
  `data-admin-only`. While the brief shows, `#insights-results.ins-has-brief`
  hides `#ins-headline` -- with no role or View-as guard, because
  `insRenderBrief_` drops the class whenever the brief is not shown. The
  "Default target" chip's hover text follows `isAdminView_()` (an admin is
  sent to Alerts, a manager to an admin; `insBriefTargetNoteTitle_`). The Agents section is now a fold
  (`data-fold="agents"`, open by default) and leads the report, followed by
  Queue health, Team detail and Trend; every fold head is filled by
  `insSyncFoldHeads_` for every role. drive-smoke asserts the admin brief,
  its placement, collapsed-on-load, a row opening its section in place (chart
  drawn, focus kept) and closing it, the manager and View-as absence (every
  section back home) and the manager order; `brief-accordion.test.js` pins the
  mount / restore / store rules.
- **Draggable / resizable modals.** All modals can be
  repositioned via header drag and resized via a bottom-right
  corner handle. Position and size reset on close so the next
  open starts centered at default size. Disabled below 768px
  viewport width (mobile). (Insights left this set when it became
  a page -- docs/insights-page-plan.md.)
- **Universal Help FAB.** A floating circled-`?` button (`#help-fab`,
  `z-index:150`) stays above report modals so Help is always one click
  away; it opens the SAME `#help-modal` as the header `?`. Because all
  modals share `z-index:100` and stack by DOM order, `#help-modal` is
  lifted to `z-index:200` so Help opened from the FAB while a report
  modal is already open renders ABOVE it (and the FAB tucks itself away
  while Help is open). Hide-able via the Settings toggle
  `#help-fab-toggle` (localStorage `cdr.help.fab` = `off`); the header
  `?` stays as the always-present fallback. Per-report client prefs +
  this key live in localStorage (see the per-report prefs note above).
  The modal content is a **two-pane reference** (`.help-layout`): a
  folder-tree nav (`<details>` categories of `.help-link` topics) + a
  single-topic content panel (`.help-topic` sections), wired by
  `initHelpNav_` with a title+body search box. Since R10-1 a
  `.help-quickstart` strip sits between the modal header and the
  two-pane layout: the four quick-start question chips
  (`#help-launcher`, injected by `initOverviewLauncher_`) + the
  `#help-tour-btn` tour replay -- both close Help via its own close
  button before acting (the F-42 focus-trap discipline). Add a topic = a nav
  `.help-link[data-topic=KEY]` + a `<section id="help-topic-KEY">`; all
  static markup in `dashboard.html`, no server endpoint.

- **Multi-page architecture: Overview + My Department + Escalations.**
  The dashboard is one HTML doc with top-level `<section>` pages toggled
  by `body[data-page="overview|dept|escalations"]` (the `.page`
  CSS shows only the active one). **Overview is the default landing** for
  every page load; **My Department** is the per-dept agent table;
  **Escalations** (`#/escalations`) is an interactive worklist; **Insights**
  (`#/report/insights`) is an open-inline REGION at the bottom of My
  Department (`#dept-insights-region`, M1 merge + N1 -- renders and
  GENERATES with the dept page via `deptInsightsEnsureLive_`, never on the
  Overview landing; `setPage('insights')` maps there; since R17b it sits
  INSIDE `.dept-layout`'s main column so the two sticky side panels (Queue
  Call Data + Team Rings Data) ride the whole page;
  see docs/insights-merge-plan.md). `setPage(name)` swaps the page, the header kicker/title, and triggers
  that page's load (Overview -> `ovLoad_`; Escalations ->
  `escEnsureInit_`+`escLoad_`). Modals (Help,
  Settings, Individual, Alerts, Orphan Fix, Dept Config) overlay any page;
  there is no standalone Missed Calls modal -- **the My Department page's
  inline missed section IS the Missed Calls report.**
  **Insights has no setup-form step:** it generates WITH the dept page --
  an agent-free whole-dept run (INV-45) over the dept controls' window (the
  page's single date authority -- `insSyncToDeptWindow_` converges the open
  region on date/dept changes; date prefs are gone) -- and editing is the
  dept controls alone (CA-1 / CA-2: no agent pick, no comparison choice). The form survives
  HIDDEN as the failure / empty-roster fallback only (`insShowForm`) --
  see docs/insights-merge-plan.md.
  Overview auto-refreshes silently every 5 minutes while active and VISIBLE
  (a hidden tab parks the tick and refreshes on return, B3/CL-3), re-fetching
  from the server cache. **A dept-TILE click SOLOS that dept's line on the
  30-day trend chart; it does NOT navigate** --
  `chartSpotlightTogglePin_(ovChartInstance, dept, additive)`, the same pin-set
  model the chart legend uses (Shift/Cmd/Ctrl-click ADDS to the pinned set; a
  plain click on the lone pinned tile releases it). Pinned tiles carry
  `.ov-tile-soloed`, synced by `ovSyncTilePins_` **guarded to
  `chart === ovChartInstance`** so the QCD chart that reuses these helpers
  isn't cross-contaminated. Navigation to My Department is via a chart POINT
  click (`ovHandlePointClick_` -> `ovRouteToDept_(dept, iso)`; admins, or a
  manager on their own dept's line) or the dept-selector dropdown.
  **`refresh()` only writes the header title when `data-page === 'dept'`**
  so it can't clobber the Overview / Escalations / Insights titles.
- **View-as-Manager (admin preview).** Admins get a "View as"
  control in the header (`initViewAs_`, built only for admins; it
  carries NO `data-admin-only` so it stays visible to switch back).
  Selecting a dept enters a manager preview: `getCompanyOverview(req)`
  honors `req.viewAsDept` — when the caller is an admin and the dept
  is real, it personalizes the payload as a SYNTHETIC manager of that
  dept (reusing `personalizeOverview_`, so `companyAggregate` /
  `pipelineFreshness` / `orphanNag` / `unmappedQcd` are genuinely
  stripped and `viewerRole='manager'`). SAFE — admins are entitled to
  all data, so this only HIDES; non-admin callers + unknown depts are
  ignored (no escalation). Client-side, `body[data-view-as="manager"]`
  drives a single CSS rule that hides every `[data-admin-only]`
  surface (nav tabs, buttons, the three Overview banners), pins +
  disables the dept selector, and tints the control warn so the admin
  knows they're previewing. Since R9-5 the ESCALATIONS page is scoped
  too: `escLoad_` pins the request dept to `viewAsDept_` and hides the
  dept filter while previewing (exiting view-as restores the filter +
  reloads) -- real managers were always pinned SERVER-side in
  `getEscalations`, so this closes the admin-preview parity gap only. The per-viewer Overview SWR cache
  (`cdr.ov.cache.v1`) is BYPASSED while previewing so a manager
  payload never lands under the admin's cache key. No INV-30 bump —
  personalization is post-cache (same as the existing per-viewer
  strip). It's a VISUAL preview: report endpoints still authorize the
  real admin (entitled), so the admin isn't locked out of clicking
  through; the point is to see the manager's layout/content. **Admin-only DETAIL
  inside a shared view** (the exception-day include switch, a raw call-id chip,
  the agent panel's Direct tab) gates on `isAdminView_()` (script-2-chrome: admin
  AND not previewing), never on `USER.role` -- or the preview shows what no
  manager sees (VP-1/VP-2; `client-dead-ends.test.js`).

## Moved from CLAUDE.md (docs sync, 2026-11-11)

These three bullets were Common Gotchas in CLAUDE.md. They moved here VERBATIM
when CLAUDE.md passed 90% of its size cap again, because each describes how a
surface is built (the F8 rule) -- they are still LIVE TRUTH. CLAUDE.md's
client-conventions index bullet names all three. The server-side pieces they
mention (`computeSummary_`'s prior accumulator in `Data.gs`, the `DRIFT_*`
constants and `computeThresholdDrift_` in `Alerts.gs`) are unchanged.

- **Per-row prior-period chips (E5, commit bb77168).** The My
  Department agent table renders an inline delta chip after the
  Rung / Missed / Answered values comparing the selected window
  to the INV-28 prior window immediately preceding it (R24:
  same working-day count). Three pieces of behavior worth knowing:
  (1) **Valence map** lives in `script-5-dept::WOW_PRIOR_KEYS`:
  rung↑ / answered↑ render `wow-chip-good` (sage); missed↑
  renders `wow-chip-warn` (orange); decreases flip the color so
  a missed-call drop is green and an answered-call drop is
  orange. (2) **Noise threshold** `WOW_NOISE_THRESHOLD = 3`
  applies the muted variant to any |delta| under 3 calls (and to
  zero deltas) regardless of valence -- day-to-day noise stays
  visually quiet. Hover title carries the prior window dates +
  raw prior value + numeric delta from `state.meta.priorFrom` /
  `state.meta.priorTo` (server-populated). (3) **Server side**
  `Data.gs::computeSummary_` widens its single Raw Data scan
  range to `[priorFrom, to]` and uses a sibling `priorAcc`
  dictionary keyed by agent so the existing user-window
  accumulator stays untouched; each row carries `priorRung` /
  `priorMissed` / `priorAnswered` / `priorHasData`. Agents with
  prior-only activity (no rows in the user window) are silently
  dropped -- no card exists to render a chip on. CSV export
  bypasses `fmtCell` via `exportTableCsv_` (using `csvEscape` /
  `sourceChipCsv_`) so the chip markup is
  intentionally NOT in CSVs; raw current-window values only.
  Floaters get chips too -- the chip is a per-agent comparison,
  independent of the INV-53 team-avg floater-exclusion gate.
- **Missed-card ordering + severity tiers (Phase 15, commit
  77441a7).** `missedAgentsHtml_` (the builder for the per-agent
  missed-call cards in the My Department missed section -- the
  standalone Missed Calls modal it also served is RETIRED; the
  inline section is the Missed Calls report now) sorts agents
  **most-missed first** (stable tiebreak by name) and tags each
  card with a cohort-RELATIVE severity tier: **Most missed** (warn
  left-rail + chip), **Moderate** (neutral), **Fewest** (sage).
  Cutoffs are tertiles of the missed totals among the agents shown
  (`missedQuantile_`), NOT an absolute standard -- there is no
  company benchmark for per-agent missed counts. Tiering is GATED
  OFF for low-signal cohorts (fewer than 3 agents, or a max total
  under 3 missed) so a 1-missed agent is never branded worst; in
  that case cards render sorted but untiered. Styles
  (`.agent-tier`, `.agent-card--tier-*`) live in `styles.html`.
  **Agent-scoped chart (R11-C4):** each card carries a "■ chart"
  button (`.agent-scope-btn`; rendered AFTER `</summary>` and pulled onto
  the header row by CSS -- UD-5) that rebuckets the 18-slot
  hour-of-day chart above from THAT agent's own timeline entries
  (pure client rebucket via `missedTimeBucketIdx_` -- the times are
  already in the payload, no fetch); a toolbar chip
  (`#dept-missed-scope-chip`) names the active scope with an ✕
  clear. The bucket drill panel stays DEPT-WIDE by design;
  scope resets on every fresh fetch (`deptMissedRender_`).
- **Threshold-drift surface (E10, commit b3a5a51).** The Notifications
  (Alerts) modal renders a "Last 30 assessed days" chip on each rule card,
  summarizing the most-recent daily-trigger entries from the
  Alert Log. Five tunable constants near the top of `Alerts.gs`:
  `DRIFT_LOOKBACK_ENTRIES` (=30; per-dept window size),
  `DRIFT_MIN_TOTAL_TO_ASSESS` (=10; below this the chip renders
  the muted 'cold' / dash variant -- not enough signal),
  `DRIFT_CHRONIC_FIRE_RATIO` (=0.80; `fired/total` at or above
  flags 'chronic' = warn-tinted), `DRIFT_LENIENT_HEADROOM_PTS`
  (=10; `fired === 0` AND `meanRate >= threshold + 10pts` flags
  'lenient' = muted, informational), `DRIFT_LOG_SCAN_CAP` (=2000;
  caps the Alert Log read so a runaway log can't blow the script
  budget -- ~125 days of history at all 16 roster depts × 1
  trigger/day; ~143 at the 14 Overview-visible ones).
  Server-side `computeThresholdDrift_` filters to `triggeredBy
  === 'daily-trigger'` rows AND drops anything whose Triggered
  By starts with `preview:`, so manual sends from the UI +
  previews don't pollute the signal. It also counts only
  ASSESSED days (status `sent` / `above-threshold`) toward
  `total` -- `no-data` / `skipped` / `no-recipients` / `error`
  days aren't fire-vs-not decisions, so they don't dilute the
  `fired/total` chronic ratio or the `DRIFT_MIN_TOTAL_TO_ASSESS`
  gate (F5). **Self-warming:** a fresh
  install renders every chip as `cold` until each dept has
  >= `DRIFT_MIN_TOTAL_TO_ASSESS` daily-trigger entries logged
  (~10 weekdays after the trigger goes live). **Best-effort:**
  the helper is wrapped in a try/catch inside
  `alertConfigSection_` (the shared rows + drift + dept-list builder that
  `getAlertsInit` and both config write paths read; since Step 5 it also
  carries the manager layer and the reason rules, each best-effort)
  so a missing or corrupt Alert Log returns an empty drift map
  and the rule cards still render -- each chip just shows a dash. Admin-only via the
  existing modal gating (`assertAdmin_` in `getAlertsInit`);
  no separate gate needed.

## Call ID chip, busy colour, instant ring (P1, owner 2026-11-13)

- **The Call ID chip's warn tint means ABANDONED.** `parentIdBadge(id, date,
  kind, opts)` (script-5-dept) was built for abandoned timestamps and was
  always red; it now adds `.parent-id--neutral` when `kind === 'outbound'` or
  `opts.neutral` is set. A NEW caller showing an id for a call that was not
  abandoned (a transfer, a direct call, a connected outbound call) passes one
  of those; the abandoned callers pass neither and keep the tint.
- **"Missed while on another call" is `.ob-seg-busy` / `.tly.mb` (light
  yellow, `--caution`), never `.ob-seg-soft`.** The soft red stays for "rang
  out or voicemail", "ringing a person's line" and "brief ring"; a new bar
  showing a busy miss uses `cls: 'busy'`.
- **A connected outbound call that rang 0-1 s reads "instant"**
  (`apOutboundRingHtml_`, the agent panel's Outbound list). The stored 0 is
  real (Operator State #65); an unanswered call keeps its ring time and an
  unknown ring stays "–".
- The Missed Calls strip carries no "Range:" (the heading has it); the
  Transfer retries case table scrolls in `.tr-cases-wrap` with a pinned header
  (`overflow: clip` on the table, the R10-9 rule).
- Outlier Fix: an unlisted-extension row is tickable with nothing mapped
  (`ofRowReady_` kind `ignore`); "Apply selected" sends those names through
  `ofIgnoreNames_` (chunks of `OF_IGNORE_CHUNK_`, at or under the server's
  per-call cap) before the renames and roster adds, and the dialog is
  destructive-toned only when a rename or roster add is in the batch.
- Pinned by `panel-direct-tab.test.js`, `drive-agentpanel.js`, `drive-admin.js`.
- **Transfer retries has two lists behind one switch (P3).** `#tr-views`
  (`aria-pressed`, `trSetView_`, `TR_STATE_.view`, default `redirect`) shows
  `#tr-view-redirect` (answered, then redirected) or `#tr-view-missed` (the
  original retry list); both come in one payload, so switching never
  re-fetches, and the choice survives a re-run. `trSenderHtml_` renders who
  answered the caller (time, queue, time on the call first) in both tables.
  Each table sits in its own `.tr-cases-wrap` with the pinned header.
  **Every time the modal prints is Central**: stored journey times are
  Pacific, and `trWhen_` runs them through `clCstTime_`, the journey drill's
  own shift (owner 2026-11-13 -- it printed them as stored). A new time
  print in this modal goes through `trWhen_`; `transfer-retries.test.js`
  fails on one that does not. Pinned by `drive-admin.js`.
  **Free or on a call (P10).** A retry's `first.avail` is `{ state, with? }`
  -- `free`, `busy`, or a reason it is not known (`noDay` / `noRow` /
  `ambiguous` / `conflict`); `trAvailHtml_` prints Free, "On a call" (the
  light-yellow busy colour, `.tr-avail--busy`) with whom, or a visible "Not
  known" whose `title` is the reason (`TR_AVAIL_WHY_`). The column and the
  ranking's "While free" / "While on a call" are `.tr-avail-col`, shown only
  while `#tr-view-missed` carries `.tr-has-avail` (at least one attempt
  known), so a window with nothing known looks as it did; `#tr-avail-note`
  (`trAvailNote_`) states the match rate and why the rest are not known.
  Never guess a state on the client: no `avail`, no cell text.

## The callback worklist on the client (P11, owner 2026-11-17)

The one page a caller's phone number can appear on (`#callback-worklist-modal`,
Admin ▾ → Callback worklist, route `/admin/callbacks`; server rules: Operator
State #95). The client's whole job is to NOT keep the number:

- The list (`getCallbackWorklist`) never carries one. "Show number"
  (`cbwReveal_`) asks for ONE call and writes the reply into that row's
  `.cbw-phone` cell as `.cbw-num` + "logged"; a reply that is not `ok` prints
  its reason (`CBW_WHY_`), and a refused request leaves the button with the
  server's message under it.
- `cbwClear_` empties the table and bumps `CBW_STATE_.seq` on every reload AND
  in `closeModal`, so a number never outlives the open window and a reply
  still in flight lands nowhere.
- Never put a number in `localStorage` / `sessionStorage`, a `title`, an
  export, the clipboard, a share link or the client-error beacon. `.cbw-num`
  is hidden under `@media print`.
- The managers' switch (`#cbw-mgr`) renders only when the payload carries
  `managersMayReveal` (the server sends it to admins alone); turning it ON is
  a danger-toned `dsConfirm_`, turning it off is immediate.
- There is no manager entry point yet (Operator State #95).

Pinned by `callback-worklist.test.js` (a source sweep of the block) and
`drive-admin.js`.

## Exception days on the client (#81, owner 2026-10-22)

The server leaves an exception day out of every figure; the client's job is to
SAY so, draw the day distinctly, and give an admin a way to compare. Server
rules: Operator State #81.

- **The note.** `excRenderNote_(el, list, withToggle, fixed)` /
  `excNoteUpsert_(hostId, list)` (script-1-core) render one `.exc-note` from a
  payload's `meta.exceptionDays` (`[{date, reason, rung, ...}]`): "1 exception
  day left out (Mon Sep 21: 8x8 outage) — N calls not counted. Every figure
  here excludes it." Hosts: `#dept-exc-note` (My Department, with the switch),
  `#insights-results` / `#individual-results` (upserted as the first child),
  `#inbound-body` / `#direct-call-body` (EXC-2), `#ov-exc-note` under the
  Overview trend (`fixed`: a surface the switch does
  not reach, so it never claims the days are INCLUDED). The agent app renders its own
  (`renderExceptions`, agentApp.html: "Not counted: ..."). An empty list hides
  the note -- never a blank box.
- **The mark (EXC-2).** The call-level views list what happened, so they keep
  every call and MARK an exception day instead: `excMarkChipHtml_` (a striped
  "Exception day" chip on Caller Lookup cards), `excMarkNoteHtml_` (the call
  path drill and the agent panel's day), `#ad-exc-note` (Agent Day), and
  `.ap-day.is-exception` on the strip -- from the server's `exceptionDay`.
- **The part-of-page note (EXC-3).** A section with its own window or its
  own rule says which days ITS figures leave out: `excPartHtml_(list, what)` /
  `excPartText_(list, what)` (script-1-core), where `what` carries the verb
  ("These callback figures exclude", "This list excludes"). Used by the
  callback summary (`outboundCallbackSummaryHtml_`), the three callback drill
  lists, the direct-lines note and the Overview's Callbacks by department
  (which has its own date range). It is `.ds-note.exc-part-note`, deliberately
  NOT `.exc-note` -- that class is the page-level note the switch repaints.
  These sections do not follow the include switch, so their note is how an
  admin who has switched it on learns the callbacks still leave the day out.
  The heatmap, its cell drill and the insurer daily drill DO follow it (their
  calls go through `excReq_`) and sit under their report's own note.
- **A second page note: a comparison on mixed bases (QSV-5, owner
  2026-12-24).** Under `QUEUE_SPLIT_SCOPE=dept` a report counts a
  department's OWN queues, but an earlier period can still be counted over
  ALL queues when its raw queue names are not mapped to the department (a
  renamed queue whose old name was never added, QSV-2). The change figures
  then compare unlike things, and the page says so in a `.ds-note.qs-basis-note`
  (caution edge, `role="status"`): `#dept-qs-note` under My Department's
  exception-day note, and `qsBasisNoteUpsert_` under the exception-day note of
  `individual-results` / `insights-results`. ONE wording function,
  `qsBasisNoteText_({ depts, prior, months, admin })` (script-1-core, pure):
  the earlier period by date, the department(s) by name, the trend months when
  there are any, and -- only on `isAdminView_()` -- where to fix it. The
  server decides: `meta.queueSplitPriorFellOpen` (+ `...Depts` in a combined
  view) on My Department, `meta.queueSplitAllQueue = { prior, months }` on the
  Individual Report and Insights, both from `Data.gs::qsMixedBasis_`. No note
  when the SHOWN window itself fell open (everything is all-queue together),
  and none for a quiet-window zero. The Insights copy is hidden while the
  brief shows, like the exception-day note there (the page's own note covers
  the comparison; the trend-month sentence is then not on screen). Pinned by
  `manager-numbers.test.js` (rule, payloads, wording) and `drive-exceptions.js`
  (rendered, both roles).
- **The admin switch.** The note's `[data-exc-toggle]` button carries
  `data-admin-only`, so View-as hides it; the server ignores a non-admin's
  `includeExceptionDays` anyway (`setExceptionIncludeFromReq_`). It flips
  `EXC_INCLUDE_` and re-runs `refresh()` (+ Insights when generated). Every
  report RPC goes through `excReq_(req)`, which adds the flag only while it is
  on -- a NEW report call that skips `excReq_` silently ignores the switch.
  Included, the note reads "Exception days are INCLUDED in these figures
  (admin view)".
- **Day bars.** `totals.dailyExcluded` (and `qcd.range.dailyExcluded`) carry the
  day's real figures. The bars insert it as an `excluded` bucket drawn
  `.dts-bar.is-excluded` (gray diagonal stripes, never tinted), at its real
  height clamped to the card -- but it is NOT in `nums`, so it never sets the
  scale, the average or the target line; its readout begins "Excluded
  (reason) · ". It is not a workday for the workday bucketing.
- **Overview trend.** `ovBridgeExceptions_` nulls the day's points and joins the
  neighbours (`_bridged`, no hit radius, filtered out of the tooltip); the
  `ovExceptionBand` plugin hatches the day's column from
  `options.plugins.ovExceptionBand.idx`. A per-dept line bridges its own
  department's days; the company line only all-department days. (The owner's
  "hollow gray point" became the band: a point at the real value would sit on a
  line that no longer passes through it.)
- Pinned by `drive-callbacks.js` (the callback summary's part note) and
  `drive-exceptions.js` (note, switch, bars, band, 360 px, manager),
  `drive-admin.js` (the editor), `drive-smoke.js` (IR note), `drive-agent.js`.

## Partial days on the client (P7, owner 2026-11-16)

The server credits a marked day as its share in the DIVISOR of a per-day
figure (Operator State #94: rule, credits, who may mark). The client's job is
to SAY so beside the figure, never to recompute it.

- **The attendance line.** `attendanceText_(credited, partial, workdays)`
  (script-1-core, pure) prints "19.75 of 22 workdays, 2 partial";
  `attendanceHtml_` wraps it with the marked dates and shares as its title
  (`attMarksTitle_`, at most 12 dates) and returns `''` when no mark applied
  -- so a row with no partial day is byte-identical to before. Workdays come
  from the window on screen (`attWindowWorkdays_`), holidays and weekends out.
- **Where it shows.** Under the inbound bar's "ans/day" and the outbound
  bar's "/ day" on every My Department view (`.lb-attend`; NOT `.lb-att`,
  which is the avg-talk `<small>`), inside `ansPerDayHtml_`'s classic cell
  (`.ans-att`), and on the agent app's own KPIs (`#agent-attendance`,
  `.agent-att`, the agent's own row only). Team rows show no line: their
  divisor is agent-days (`ansPerDayAgentDays`, now possibly fractional).
- **The dash.** `ansPerDay` / `obPerDay` arrive `null` when the agent has
  less than one credited day; the cell prints "–" WITH the attendance line,
  so the dash is explained. Never divide client-side to fill it in.
- **The reason never reaches a report payload.** Rows carry `daysCredited`,
  `partialDays` and `partialMarks` (`[[iso, credit]]`) only; the agent app
  gets no dated marks at all. The reason exists in `getPartialDaysInit`
  (admin) and the editor's table.
- **The editor** (`#partial-days-modal`, route `/admin/partial-days`,
  script-7-admin `initPartialDays_` / `pdEditor*_`): date, department (only
  to narrow the agent list), agent (roster names), share and reason are all
  `<select>`s or a date input -- no free text. Save validates in place
  (`#pd-status`); Remove goes through `dsConfirm_` in danger tone.
- **Suggestions in the editor (P9).** A second block under the marks:
  `#pd-suggest-btn` calls `getPartialDaySuggestions({department})` for the
  form's department (`pdSuggestLoad_`); `#pd-suggest-tbody` lists the open
  ones. **A suggestion is never a mark.** `pdSuggestUse_` only fills the
  form and moves focus to the reason -- it must never call the server
  (`partial-day-suggestions.test.js` fails if it does); the admin's own Save
  marks the day. "Whole day" calls `dismissPartialDaySuggestion`, whose row
  comes back in the init's `reviewed` list (`#pd-reviewed`, a `<details>`).
  `pdSuggestOpen_(suggestions, data)` is the one filter: a suggestion whose
  (date, agent) is in `data.days` or `data.reviewed` is gone, so every
  save / dismiss / remove re-renders the list from the server's own state
  with no second request. Removing a REVIEW goes through `dsConfirm_`
  without the danger tone (no figure changes); removing a mark keeps it.
  The status line under the list (`pdSuggestSummary_`) names the agents who
  could not be judged -- a silent omission would read as "nothing to flag" --
  says "Nothing left to look at" (every day found has been dealt with) apart
  from "Nothing stands out" (none was found), and ends with how long the
  read took (`readMs`). Each row is one line: the date cell shows the
  weekday form with the full date as its `title` and the row's
  `data-pd-date`; on a phone the table is its own sideways scroller (the
  F81 rule for modal tables), so the dialog never scrolls sideways.
  **Mark all shown** (`#pd-suggest-all`, `pdSuggestMarkAll_`) is offered
  only while a suggestion is on screen, always asks first through
  `dsConfirm_` (the count and the one reason), and sends ONE
  `savePartialDays` with each day's own share.
- **Not yet:** the CSV, which still exports the per-day figure without the
  line.
- **An agent's own vs-prior, per credited day (owner 2026-11-16).**
  `creditedPair_(days, daysPrior)` (script-1-core, pure) is the agent's
  credited days in the two windows, or null when either has under one (or
  the payload predates the field). With a pair: `insDeltaBadge_(…, pair)`
  compares a count or a talk-time total per day worked and marks the badge
  `data-basis="worked"`; `insMetricPerDay_(…, pair)` divides by the same
  days; `insPerDayMetrics_(metrics, meta, card)` feeds the improved /
  regressed classification from the card's own days. Without one, every
  window rule stands. The team's own tiles and rollup never get a pair. On
  the IR the prior row of a count tile is `irPriorRow_` over
  `priorPerDay` / `perDay` ("Prior 22.9 / day"), falling back to the totals.
- **Exempt agents on Insights (R18 follow-through).** `insIsExempt_(card)`
  (on the dept's team-average exclusion list): the card shows
  `.ins-share-exempt` in place of the team chip and no `.ins-cbar-team`
  markers; the Gap vs team chart drops them (`canvas[data-exempt]`, and the
  chart's bottom title names them -- never a silent omission); the Trend
  basis still draws their line. The % Ans marker on every card reads
  `meta.teamAvgBasis.pct`, the count bars' own team.
- **The Individual Report and Insights (P8).** Every agent-vs-team VOLUME
  comparison is per credited day; the count on screen stays the window
  total. Shared helpers (script-1-core, all pure): `perDayOf_(count, days)`
  -- a number, `null` under one credited day, `undefined` when the payload
  has no `days` block, which is each surface's cue to keep its old window
  comparison (a payload cached before P8, a hand-built fixture);
  `attDaysText_` / `attDaysHtml_` ("21 days with calls", or the attendance
  text when a day is marked); `perDayText_` (one decimal, a dash for none).
  - *IR tiles* (script-6-ir `volTile`): the three count tiles get their own
    `.ds-kpi__perday` line ("24.8 / day") above the compare row, whose
    marker reads "Team 20.1 / day" (`.ds-kpi__team--tight` -- looser tracking
    let the ellipsis eat the figure) and whose badge is `irPerDayBadge_` (a
    plain "-" under one credited day, never "-100%"). The card title says
    "vs Team Avg, per day worked" and carries the days (`.ir-days`). The two
    rate tiles are untouched.
  - *Insights cards* (`insBuildCard_`): the chip reads "24.8 vs 20.1
    ans/day" (`insVsTeamBadge_(a, t, true)`; no chip under one credited
    day); the Answered / Missed bars carry `data-perday="1"`, draw fill and
    team marker on a per-day scale and keep the total in `.ins-cbar-val`;
    `.ins-card-att` shows the attendance only on a card with a marked day.
    The team pace is `insTeamPerDay_(meta)` -- the R18 baseline
    (`meta.teamAvgBasis`) over its `agentDays`. **The % Ans bar's marker
    still reads the dept rate from `teamStats`**, as before.
  - *Gap vs team chart*: per day for a count metric when EVERY card has
    days (`canvas[data-basis="per-day"]`), labels to one decimal, a muted
    zero bar and a dash for an agent under one credited day; `grace: '10%'`
    keeps the end labels inside the plot.
  - *Share of answered calls*: the ▲▼ compares each row with that agent's
    share of the DAYS WORKED (`#ins-share-tally[data-benchmark="days"]`),
    still after the share held by excluded managers; identical days give
    the old equal share, and a payload without days falls back to it
    (`data-benchmark="equal"`).
  - Pinned by `team-per-day.test.js`; rendered by `drive-smoke.js` (IR
    tiles) and `drive-deptoutbound.js` (the four Insights surfaces).
- Pinned by `partial-days.test.js`; rendered by `drive-admin.js` (the editor)
  and `drive-deptoutbound.js` (the row line and its title as a manager).

## The Individual Report's Direct calls section (IRD-1)

- `#ir-direct`, under the queue charts; `irRenderReport` calls `irDirectLoad_`,
  which asks once per report (a cached paint and its fresh twin share a request)
  and paints `loading` / `ok` / `error` / `paused` into `data-state`. Only an
  `ok` section prints or is exported.
- Its charts live in `irDirectCharts_`, NOT `irChartInstances`: the label
  toggle destroys and redraws that list. The shared agent legend must walk both,
  so it uses `irAllCharts_()`.
- Stack order is answered, BUSY, missed. Green beside red is the pair a
  colour-blind reader confuses; busy between them keeps every edge readable. The
  fills are the app's `.ob-seg-*` outcome colours, read from the page.
- Its column headers carry their own definitions (`IR_DIRECT_TIPS_`): the shared
  glossary's "Missed" and "% answered" describe queue rings.
- The image exports leave out the closed lists and the buttons; the copy mailed
  to the AGENT also leaves out the table naming their colleagues.
- Same pass (IRV-1..4): the % answered goal line is the department's own
  standard; the default dates are month-to-date of the latest DATA date; a named
  range is worked out again on each visit and refreshes the agent groups; a
  tile's team figure wraps instead of being cut.
- Pinned by `individual-direct.test.js`; rendered by `drive-smoke.js` (admin).
