/**
 * Company Overview - cross-dept landing view.
 *
 * Single public entry callable via google.script.run:
 *   getCompanyOverview() -> {
 *     latestDate:       'yyyy-MM-dd' | null,
 *     trendIsoLabels:   ['yyyy-MM-dd', ...]    (30 entries, oldest first)
 *     trendLabels:      ['Apr 21', ...],        (human-readable, x-axis)
 *     depts: [
 *       { name, parent, activeAgents, recentlyActiveCount,
 *         rosterSize, alertedOnLatest,
 *         latest: { rung, missed, answered, pct, pctFormatted,
 *                   attFormatted },
 *         wow:   { curPct, prevPct, deltaPct } | null,
 *         trend: [pct | null, ...]              (per-day % Answered;
 *                                                 null on no-data days
 *                                                 so the chart can gap),
 *       },
 *       ...
 *     ],
 *     companyAggregate: {            // admin only; stripped for managers
 *       rung, missed, answered, pct, pctFormatted, attFormatted,
 *       activeAgents, recentlyActiveCount, rosterSize,
 *       trend: [pct | null, ...],     // 30-day company-wide trend
 *     } | undefined,
 *     pipelineFreshness: {           // admin only; stripped for managers
 *       latestTimestamp: 'yyyy-MM-dd HH:mm' | null,
 *       hoursSinceFresh: number | null,
 *       isStale: boolean,             // true if > OVERVIEW_PIPELINE_STALE_HOURS
 *     } | null | undefined,
 *     orphanNag: {                   // admin only; stripped for managers
 *       activeCount: number,          // orphans whose lastSeen is within
 *                                     // OVERVIEW_ORPHAN_NAG_DAYS
 *       totalCount:  number,          // all orphans regardless of recency
 *       sampleNames: [string, ...],   // up to 3, highest-row-count first
 *     } | null | undefined,
 *     viewerRole: 'admin' | 'manager',
 *     viewerDept: string | null,
 *   }
 *
 * Accessibility: any authenticated user (manager or admin). The
 * legacy DQE Report spreadsheet let managers see other depts' data
 * (read-only), and reinstating that visibility is part of the
 * design intent for this view.
 *
 * Caching: REPORT_CACHE_TTL_SECONDS under `companyOverview:v32` (the
 * COMPANY_OVERVIEW_CACHE_KEY constant below). Cached blob is shared
 * across all users; admin-only fields (`companyAggregate`,
 * `pipelineFreshness`, `orphanNag`) are stripped on serve for
 * non-admins, and viewer-personalized fields (viewerRole/viewerDept)
 * are injected per-request, never cached.
 *
 * Performance notes: one bulk read over the historical sheet (last
 * 30 days' worth of rows are scanned). Roster reads done once per
 * dept upfront. For ~14 depts and ~30 days * ~14 agents per dept,
 * this fits comfortably in a single Apps Script execution.
 */

// v8: dept.wow gains an optional `driver` field describing the
//     per-agent change that most contributed to the WoW shift
//     (Strategic 5 -- "what changed" insight on Overview tiles).
// v9: each dept gains a `qcd` field with the latest day's QCD
//     snapshot (totalCalls / abandonedPct / violations) read from
//     QCD Historical Data. Visible to everyone (no admin gate).
// v9: dept.qcd snapshot field added.
// v10: dept.qcd switched to a dept->queues filter (was strict dept-name match,
//      which never matched because QCD col D holds raw A_Q_* queue names).
//      Also adds dept.qcd.violationsMtd = month-to-date violations sum.
// v11: parent depts auto-include sub-queue queues via queuesForDept_
//      (Sales+PAP, Power+PAK, CSR+Spanish), matching the QCD modal's
//      and My Department's rollup behavior.
// v12: QCD snapshot includes perQueue array for per-queue tile rendering.
// v13: admin-only `pipelineFreshness` + `orphanNag` fields added for
//      the Overview Pipeline Health banner (E1) and Orphan Fix nag
//      (E12-reframed) introduced in the Phase B redesign rollout.
//      Both are stripped for non-admins by personalizeOverview_.
// v15: per-dept QCD snapshots use DIRECT queues only (sub-queue
// separation -- children carry their own tiles; the parent-expansion
// overwrite pass was removed).
// v18 (F-14): MTD violations no longer truncated by the 30-day snapshot
// window filter (see computeQcdSnapshots_).
// v19: each dept carries per-day `trendAbandoned` (QCD abandoned count) +
// `trendAbandonedPct` series aligned to trendIsoLabels, feeding the Overview
// chart's new Abandoned calls / Abandoned % metric views.
// v20: the multi-dept CHART series moved to a 90-day window (`trendChart` /
// `trendChartAbandoned` / `trendChartAbandonedPct` + top-level
// `chartTrendIsoLabels` / `chartTrendLabels`), client-sliced to 30/60/90;
// the 30-day `trend` stays for the card sparklines. Each dept also gains a
// `periods` block (yesterday/last30/ytd) for the card period slider (the DQE
// read is widened to Jan 1 to source YTD). The v19 30-day `trendAbandoned` /
// `trendAbandonedPct` are removed (superseded by the 90-day chart series).
// v21 (R18d): per-dept `dqeSilence` (the queue-lens fallback flag) joined the blob.
// v22 (6b): each dept carries a per-day `trendChartAnswered` series (DQE
// answered COUNT) feeding the chart's new Answered calls metric view.
// v26 (QO-1, broad-scan 2026-10-01): qcd.violationsMtd is month-to-date through
// the LATEST QCD date (the D-8 rule), not through today.
// v27 (Batch E2): each dept tile may carry an `outbound` block (placed /
// connected per card period, from Neon outbound_calls) + the top-level
// `outboundCoverageStart`; stripped for non-admins while OUTBOUND_VETTING_GATE_
// stands (released 2026-12-02, so managers get it) or reporting is paused.
// v28 (Batch F1): each tile outbound period gains `prior` (the INV-28
// preceding window's placed / connected / pct, null when that window starts
// before outbound capture) + the top-level `outboundPriorWindows`.
// v29 (QD-2, owner 2026-10-20): each tile's `qcd` gains `periods` (the
// queue figures for the last 30 / 60 / 90 days and the year to date, the card
// periods), so the abandoned chips follow the card period instead of always
// showing the latest QCD day.
// v30 (OVD-1, owner 2026-11-02): each tile may carry `direct` (the
// direct-line answer rate per card period, from Neon direct_call_history, +
// its prior) and the blob `directCoverageStart` / `directThrough` /
// `directPriorWindows`; admin-only, stripped for everyone else.
// v31 (NUM-4): under QUEUE_SPLIT_SCOPE=dept the card periods take the tile's
// own fail-open verdict (its 30-day span), so a tile is narrowed, or not, as one.
// v32 (MD2, owner 2026-11-20): each dept gains `trendChartAvgAnswerSec` and
// companyAggregate its admin-only twin -- the chart's "Avg answer time" view.
const COMPANY_OVERVIEW_CACHE_KEY = 'companyOverview:v32';

/**
 * The Overview cache key, suffixed with the combined DQE+QCD read source
 * (CORE-3, extended for #3). ONE place so the read, the write, and every bust
 * site (OrphanFix, DeptConfig) target the identical key -- a suffix that the
 * busts didn't mirror would leak stale Overview data after an orphan rename /
 * dept-config save. Defaults to '...:sheet-sheet' when the flags are unset.
 */
function overviewCacheKey_() {
  var tag = (typeof readSourceCacheTag_ === 'function') ? readSourceCacheTag_() : 'sheet-sheet';
  // Adoption round: + the queue-split scope. Same CORE-3 reasoning as the
  // read-source tag, and in the SAME single helper so every bust site
  // (OrphanFix x2, DeptConfig) inherits the suffix with no edit of its own.
  var qs = (typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off';
  // R24 (6h TTL): + the latest-data date, so the morning ingest mints a new
  // key within getLatestDataDate's 5-min tier instead of waiting out the TTL.
  var fresh = (typeof reportFreshnessTag_ === 'function') ? reportFreshnessTag_() : 'na';
  var rf = (typeof answerRateCacheTag_ === 'function') ? answerRateCacheTag_() : 'rf-rung';   // DD-2
  // DATA-1 (broad-scan 2026-10-12): + every dept's roster (DL-5's all-dept
  // hash, the same one the YTD chart on this page carries). The freshness tag
  // does not move on a `DO NOT EDIT!` edit, so a hire or removal left the
  // tiles' "X of Y agents" and per-dept rollups stale for the TTL while the
  // chart beside them updated. In this ONE helper, so every bust site inherits it.
  var rh = (typeof rosterAllDeptsHash_ === 'function') ? rosterAllDeptsHash_() : 'na';
  // F4 (broad-scan 2026-10-14): + the latest QCD date. The tiles' queue chips
  // (computeQcdSnapshots_) EMBED queue data, and the DQE freshness tag above
  // does not move when a date's QCD lands or is force re-imported on its own
  // -- DATA-6 anchored summary + insights this way and missed this key. In
  // this ONE helper, so every bust site inherits it.
  var qf = (typeof qcdFreshnessTag_ === 'function') ? qcdFreshnessTag_() : 'na';
  return COMPANY_OVERVIEW_CACHE_KEY + ':' + tag + ':' + qs + ':' + fresh + ':' + rf + ':' + rh + ':q' + qf;
}

// Chart-range slider (hybrid). The multi-dept chart ships a 90-day series
// (client-sliced to 30/60/90) kept SEPARATE from the 30-day sparkline / "X of
// Y active" data so those stay unchanged; YTD is fetched on demand via
// getOverviewChartTrend (below), never in the shared blob (100KB cap).
var OV_CHART_TREND_DAYS = 90;
// v2 (6b): the YTD payload's per-dept block gained `trendAnswered` alongside
// trend / trendAbandoned / trendAbandonedPct -- its own prefix, because this
// payload is cached separately from the Overview blob.
// v4 (NUM-4): the dept lines take the tile's fail-open verdict (see v31 above).
// v5 (MD2): each dept gains `trendAvgAnswerSec`; `company` its admin-only twin.
var OVERVIEW_CHART_TREND_CACHE_PREFIX = 'overviewChartYtd:v5';

// F6: CacheService's documented per-value ceiling, and the tripwire below it.
// The Overview blob is the biggest cached payload in the app and its
// put-failure mode is silent (log-only) + expensive (every request recomputes),
// so its size is logged on every put and warned about well before the cliff.
var OVERVIEW_CACHE_MAX_BYTES = 100 * 1024;
var OVERVIEW_CACHE_WARN_BYTES = 80 * 1024;

/**
 * Weekday-only ISO labels (skips Sat/Sun AND weekday COMPANY_HOLIDAYS, S5) from
 * fromIso..toIso inclusive -- the same axis convention as the 30-day trend.
 * Shared by the 90-day payload chart series and the on-demand YTD endpoint.
 */
function ovWeekdayIsoLabels_(fromIso, toIso) {
  var out = [];
  var f = parseIsoNoon_(fromIso), t = parseIsoNoon_(toIso);
  if (!f || !t) return out;
  for (var ms = f.getTime(); ms <= t.getTime(); ms += 86400000) {
    var d = new Date(ms);
    var dow = parseInt(Utilities.formatDate(d, TZ, 'u'), 10);
    if (dow === 6 || dow === 7) continue;
    var iso = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    if (isCompanyHoliday_(iso)) continue;   // S5: weekday holidays are no-data too (see the 30-day loop)
    out.push(iso);
  }
  return out;
}

/** 'MMM d' display labels for a weekday ISO list. */
function ovTrendDisplayLabels_(isoLabels) {
  return isoLabels.map(function (iso) {
    var p = iso.split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return Utilities.formatDate(d, TZ, 'MMM d');
  });
}

/**
 * One dept's chart series (answered % + answered COUNT + abandoned count +
 * abandoned %) aligned
 * to `labels`, from a DQE per-day {rung,answered} map and a QCD per-day
 * {totalCalls,abandoned} map. Null on days with no rows (weekday gaps / unmapped
 * QCD). Shared by getCompanyOverview (90-day) and getOverviewChartTrend (YTD).
 */
function ovDeptChartSeries_(labels, dqeDaily, qcdDaily) {
  dqeDaily = dqeDaily || {}; qcdDaily = qcdDaily || {};
  return {
    trend: labels.map(function (iso) {
      var d = dqeDaily[iso];
      // DD-2: one formula; null (a line break) when the active denominator is 0.
      return (d && answerRateDenom_(d.answered, d.missed, d.rung) > 0)
        ? round1_(answerRatePct_(d.answered, d.missed, d.rung)) : null;
    }),
    // 6b (owner 2026-09-14): answered VOLUME, the same dqeDaily map the rate
    // above already reads -- no extra scan. Null on a day with no DQE rows so
    // a weekday gap breaks the line instead of drawing a false zero (the rule
    // every series here follows). A day that HAS rows and zero answered is a
    // real 0 and renders as one.
    trendAnswered: labels.map(function (iso) {
      var d = dqeDaily[iso];
      return d ? (Number(d.answered) || 0) : null;
    }),
    trendAbandoned: labels.map(function (iso) {
      var q = qcdDaily[iso];
      return q ? q.abandoned : null;
    }),
    trendAbandonedPct: labels.map(function (iso) {
      var q = qcdDaily[iso];
      return (q && q.totalCalls > 0) ? round1_((q.abandoned / q.totalCalls) * 100) : null;
    }),
    // MD2 (owner 2026-11-20): average time to ANSWER an answered queue call,
    // whole seconds, weighted by answered calls (ovAvgAnswerSec_). Null on a
    // day with no answered queue calls -- a line break, never a zero.
    trendAvgAnswerSec: labels.map(function (iso) { return ovAvgAnswerSec_(qcdDaily[iso]); }),
  };
}

/**
 * MD2: one day's answered-weighted average answer time in whole seconds, from
 * the `aaSum` / `aaN` pair computeQcdSnapshots_ accumulates (the RPT-8 rule
 * the queue report uses: sum(avg * answered) / sum(answered)), or null when
 * the day has no answered queue calls.
 */
function ovAvgAnswerSec_(q) {
  return (q && Number(q.aaN) > 0) ? Math.round(Number(q.aaSum) / Number(q.aaN)) : null;
}

/**
 * R18d: per-dept DQE-silence detector for the tile's queue-lens fallback.
 * Over the trailing `days` ISO labels: DQE rings sum 0 while QCD calls > 0
 * means the dept's AGENT view is blind while its QUEUE keeps working -- the
 * Field Ops Power failure shape (a phone-system caller-ID rename starved the
 * pipeline's queue recognizer for two months with nothing red anywhere).
 * Returns null when healthy, else { days, qcdCalls, qcdAbandoned, qcdPct }.
 * Pure; pinned by tests/unit/overview-dqe-silence.test.js.
 */
function ovDqeSilence_(labels, dqeDaily, qcdDaily, days) {
  dqeDaily = dqeDaily || {}; qcdDaily = qcdDaily || {};
  var win = labels.slice(-Math.max(1, days || 7));
  var rung = 0, calls = 0, abandoned = 0;
  win.forEach(function (iso) {
    var d = dqeDaily[iso];
    if (d) rung += Number(d.rung) || 0;
    var q = qcdDaily[iso];
    if (q) { calls += Number(q.totalCalls) || 0; abandoned += Number(q.abandoned) || 0; }
  });
  if (rung > 0 || calls === 0) return null;
  return {
    days: win.length,
    qcdCalls: calls,
    qcdAbandoned: abandoned,
    qcdPct: round1_(calls > 0 ? (abandoned / calls) * 100 : 0),
  };
}

// Pipeline freshness threshold (hours). If the most recent successful
// DQE-freshness Pipeline Health row is older than this many hours, the
// Overview banner picks up the .is-stale variant and warns admins.
// Matches the header freshness pill's 36h threshold so the two
// surfaces agree on what "stale" means.
const OVERVIEW_PIPELINE_STALE_HOURS = 36;

// LM1: how many recent Pipeline Health rows computeOverviewPipelineFreshness_
// scans for the latest DQE-freshness success. This was hardcoded to 40 -- too
// tight: the deferred Neon mirror (NeonMirror.js) can append up to 4
// `neonMirror:*` FAILURE rows every 15 min per queued date during a retry
// storm (~16/hr), which evicts the morning's DQE success row from a 40-row
// window within a couple hours even though the DQE SHEET build is healthy.
// When no DQE row is found, freshness resolves to {hoursSinceFresh:null,
// isStale:true} -> the ingest watchdog false-alarms (and OPS-1 then suppresses
// a later real episode) AND the Overview pipeline banner falsely warns. A
// genuine outage keeps the DQE row visible (nothing new is appended when the
// pipeline is down), so widening the window strictly reduces false positives
// without missing a real stall. 250 covers ~2+ weeks of normal logging
// (~7-15 rows/day) and a moderate storm; readPipelineHealth_ is one bounded
// range read (cheap, and this field is cached inside getCompanyOverview).
const OVERVIEW_PIPELINE_FRESHNESS_SCAN_ROWS = 250;

// Orphan nag window (days). An orphan is "active" if its lastSeen in
// DQE Historical Data is within this many days of today. Active
// orphans are the ones likely produced by recent CDR imports, so
// they're the most useful to surface to admins for triage.
const OVERVIEW_ORPHAN_NAG_DAYS = 7;

// Window (in days) over which we consider an agent "recently
// active". Used as the denominator for the "X of Y agents" caption
// on each tile -- ex-employees who are kept on the roster sheet for
// historical-data preservation should fall out of this count. Tied
// to the same trend window we already scan, so it costs nothing
// extra to compute.
const OVERVIEW_RECENT_ACTIVE_DAYS = 30;

/**
 * Parent->children dept relationships (the SEED default beneath the Dept
 * Config sheet's `Overview Parent` column -- read it through
 * getOverviewParentMap_, never this constant; INV-54).
 *
 * NOT Overview-only any more (INV-38, DOC-7). An edge here:
 *   - nests the child's tile under the parent on the Overview;
 *   - GRANTS ACCESS: resolveUser_ widens a manager of the parent to the
 *     child one level, agent-level data included (owner ruling 2026-07,
 *     Operator State #39) -- adding an edge gives every parent manager the
 *     child's data with no Access Control edit;
 *   - shapes rollups: the child's queues fold into the parent's QCD snapshot
 *     (queuesForDept_) and inbound union, and My Department shows the
 *     combined view.
 * Two depts that merely share a manager want multiple Access Control rows
 * instead (the Field Ops / Field Ops Power ruling). Alerts and Digests are
 * NOT widened. The child's dept name must match the DO NOT EDIT! column
 * header exactly.
 */
const OVERVIEW_PARENT_OF = Object.freeze({
  // Sub-queue names appear here verbatim as they're written in the
  // DO NOT EDIT! sheet's column headers. Aliases (e.g. "PAP" vs
  // "PAP Q") are tolerated -- only the matching key takes effect.
  'PAP':     'Sales',
  'PAP Q':   'Sales',
  'Spanish': 'CSR',
  'PAK':     'Power',
});

/**
 * Departments excluded from the Company Overview entirely. Still
 * accessible elsewhere; this just hides them from the cross-dept
 * landing view (e.g. "CSR Backup" is a coverage queue, not a
 * department worth surfacing at a glance).
 */
// P5: 'Other' is the custodial roster column (Config.gs::CUSTODIAL_DEPTS). It
// is spelled out here rather than concatenated: a top-level reference to a
// const in another file depends on file load order. custodial-dept.test.js
// fails if a custodial department is missing from this list.
const OVERVIEW_HIDDEN_DEPTS = Object.freeze(['CSR Backup', 'Sales MWC', 'Other']);

/** PURE. Does this dept count toward the COMPANY aggregate? (Not hidden.) */
function ovDeptVisibleForCompany_(dept) {
  return OVERVIEW_HIDDEN_DEPTS.indexOf(dept) === -1;
}

function getCompanyOverview(req) {
  // CH-4 (Batch 15): the stages are the ov*_ helpers below, called in the
  // order the single function ran them; each takes its inputs explicitly.
  // The payload is pinned byte for byte by tests/unit/ch4-split-snapshot.test.js.
  const viewer = ovResolveViewer_(req);
  const realUser = viewer.realUser;
  const user = viewer.user;

  const cache = CacheService.getScriptCache();
  // CORE-3 (extended for #3): the Overview blob embeds BOTH the DQE aggregate
  // AND the per-dept QCD chips, so key it by the combined read source -- a flip
  // of EITHER DQE_READ_SOURCE or QCD_READ_SOURCE can't serve a cross-source
  // blob. The write (below) + every bust site (OrphanFix, DeptConfig) use this
  // SAME suffixed key via overviewCacheKey_().
  const ovCacheKey = overviewCacheKey_();
  const cached = cache.get(ovCacheKey);
  // R19: landing telemetry. The client's 5-min auto-refresh + banner Retry
  // pass auto:true and are NOT logged, so 'overview' rows in Report Usage
  // mean deliberate visits (Overview is the default landing, so this is the
  // per-session "who showed up" row). One log site covers every return path
  // below; cache-warm traffic is already suppressed via REPORT_USAGE_SUPPRESS_.
  // Telemetry records the REAL caller: under view-as `user` is a synthetic
  // manager carrying the admin's email, which filed the admin as a manager
  // in the Health page's per-user rollup. The dept column keeps the scope
  // that was viewed (matches the YTD endpoint, UI-3).
  if (!(req && req.auto)) logReportUsage_('overview', user.department || '(all)', realUser, !!cached);
  if (cached) if (typeof noteReportCache_ === 'function') noteReportCache_('hit');   // DL-9 (a corrupt entry recomputes and may then also write)
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      return personalizeOverview_(parsed, user);
    } catch (e) { /* recompute */ }
  }

  const latestDate = getLatestDataDate();
  if (!latestDate) {
    return personalizeOverview_(
      { latestDate: null, trendIsoLabels: [], trendLabels: [], depts: [] }, user);
  }

  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
  // F-35: hard-require the DQE sheet only when it IS the read source (see
  // the report readers). The Neon fallback below (sheetFetchDqeRows_) does
  // its own missing-sheet handling and returns [] -- an empty-but-rendered
  // Overview -- instead of the driver-free empty payload here.
  const ovDqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const ovNeonCapable = (ovDqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function');
  if (!ovNeonCapable) {
    if (!sheet) return personalizeOverview_(
      { latestDate: null, trendIsoLabels: [], trendLabels: [], depts: [] }, user);
    if (sheet.getLastRow() < 2) return personalizeOverview_(
      { latestDate: latestDate, trendIsoLabels: [], trendLabels: [], depts: [] }, user);
  }
  const ssTZ = ss.getSpreadsheetTimeZone();

  const w = ovWindows_(latestDate);
  const trendIsoLabels = w.trendIsoLabels, chartTrendIsoLabels = w.chartTrendIsoLabels;

  // Load every dept's roster up front. Build a name->dept lookup so
  // we can attribute each row to the right dept(s) in O(1) inside
  // the bulk scan.  Agents on multiple rosters count in each.
  const allDepts = getAllDepartments_();

  // Merged child->parent map (OVERVIEW_PARENT_OF constant + any
  // admin-authored Dept Config overrides, via DeptConfig.gs). Used
  // both for the misconfig check here and the per-dept `parent` field
  // in ovFormatDept_.
  const overviewParentMap = getOverviewParentMap_();

  // Surface parent-map misconfigurations early: if a key doesn't
  // match any real dept header, the sub-queue silently renders as a
  // standalone top-level tile with no warning. A Logger entry shows
  // up in the project's execution log and is grep-able when something
  // looks off.
  Object.keys(overviewParentMap).forEach(function (childKey) {
    if (allDepts.indexOf(childKey) === -1) {
      Logger.log(
        'Overview parent map: key "%s" -> parent "%s" does not match any '
        + 'DO NOT EDIT! column header. The sub-queue nesting will not apply '
        + '(the dept either does not exist or is named differently in the '
        + 'roster sheet).',
        childKey, overviewParentMap[childKey]
      );
    }
  });

  const rosters = ovLoadRosters_(allDepts);
  const rosterByDept = rosters.rosterByDept;
  const deptsForAgent = rosters.deptsForAgent;
  const companyRosterUnion = rosters.companyRosterUnion;

  const dqeRows = ovReadDqeRows_(ovNeonCapable, w.readFromIso, latestDate);
  const company = ovAccumulateCompany_(dqeRows, w, latestDate, companyRosterUnion);
  const deptStats = ovAccumulateDeptStats_(dqeRows, allDepts, deptsForAgent, w.trendStartIso, latestDate);
  const periods = ovAccumulatePeriods_(dqeRows, allDepts, deptsForAgent, w, latestDate);
  // Batch E2: the tiles' outbound line, read ONCE here so it rides the cached
  // blob (the 5-min auto-refresh never reaches Neon). Best-effort: null when
  // Neon is unreachable/unconfigured, and the tiles then show no line.
  // OVD-1: + the direct-line answer rate, read on the SAME connection.
  const tileLines = ovReadTileLines_(allDepts, deptsForAgent, w, latestDate);
  const outbound = tileLines.outbound;
  const direct = tileLines.direct;

  // Format per-dept output. Hidden depts (OVERVIEW_HIDDEN_DEPTS)
  // are skipped entirely; sub-queues get a `parent` reference and
  // are slotted right after their parent in the output order.
  // Top-level depts sorted by latest-day rung desc so busier
  // teams surface first; children sorted alphabetically inside
  // their parent group (their volumes vary too much to use rung
  // for sub-ordering meaningfully).
  const alertedSet = computeAlertedDeptsForDate_(latestDate, ssTZ);
  // Per-dept QCD snapshot read once for all depts; cheap (one extra
  // sheet read of QCD Historical Data, scoped to the last 30 days).
  // Returns dept -> { latestDate, totalCalls, abandonedPct,
  // violations } or null if no QCD rows for that dept in window.
  // computeQcdSnapshots_ scanned with the 90-day chart window so its per-dept
  // `daily` map covers the full chart series (the tile-chip latest/MTD fields
  // are date-gated and unaffected by the wider window).
  const qcdSnapshotsByDept = computeQcdSnapshots_(allDepts, w.chartTrendStartIso, ssTZ,
    { periodFromIso: w.ytdStartIso });   // QD-2: + the card-period queue figures
  // The company-wide per-day QCD map that came back alongside the per-dept
  // snapshots, for the chart's Company line. `{}` when the QCD read failed --
  // the series then goes all-null and the line simply does not draw.
  const companyQcdDaily = qcdSnapshotsByDept._companyDaily || {};
  const tileCtx = { deptStats: deptStats, trendIsoLabels: trendIsoLabels, chartTrendIsoLabels: chartTrendIsoLabels,
    qcdSnapshotsByDept: qcdSnapshotsByDept, deptChartDaily: periods.deptChartDaily, overviewParentMap: overviewParentMap,
    rosterByDept: rosterByDept, alertedSet: alertedSet, latestDate: latestDate, deptPeriodAcc: periods.deptPeriodAcc,
    outboundByDept: outbound ? outbound.byDept : null, directByDept: direct ? direct.byDept : null, window: w };
  const allFormatted = allDepts
    .filter(function (d) { return OVERVIEW_HIDDEN_DEPTS.indexOf(d) === -1; })
    .map(function (d) { return ovFormatDept_(d, tileCtx); });
  const depts = ovOrderDepts_(allFormatted);
  const companyAggregate = ovCompanyAggregate_(company, companyRosterUnion, w, companyQcdDaily);

  const result = {
    latestDate:       latestDate,
    trendIsoLabels:   trendIsoLabels,
    trendLabels:      w.trendLabels,
    // 90-day chart axis (client slices to 30/60/90; YTD fetched on demand).
    chartTrendIsoLabels: chartTrendIsoLabels,
    chartTrendLabels:    w.chartTrendLabels,
    // #81: the exception days on this chart's axis (absent when none) -- the
    // client bridges each line across them and shades the day.
    exceptionDays:    ovExceptionDays_(w.chartTrendStartIso, latestDate),
    depts:            depts,
    companyAggregate: companyAggregate,
    // Admin-only surface fields (stripped by personalizeOverview_ for
    // managers). Computed lazily inside try/catch so a Pipeline Health
    // sheet outage or a slow orphan scan never blocks the Overview.
    pipelineFreshness: computeOverviewPipelineFreshness_(),
    orphanNag:         computeOverviewOrphanNag_(Object.keys(deptsForAgent)),   // DATA-6: rosters already loaded
    unmappedQcd:       computeOverviewUnmappedQcd_(),
    // viewerRole and viewerDept are NOT cached; personalizeOverview_
    // injects them per-request so a payload warmed by user A still
    // serves user B's identity correctly.
  };
  // Batch E2: present only when the outbound read succeeded, so a payload
  // without Neon is unchanged (the CH-4 goldens pin that shape).
  if (outbound) {
    result.outboundCoverageStart = outbound.coverageStart;
    result.outboundPriorWindows = outbound.priorWindows;   // Batch F1: the chips' hover windows
  }
  // OVD-1: likewise only when the direct read succeeded (admin-only, stripped below).
  if (direct) {
    result.directCoverageStart = direct.coverageStart;
    result.directThrough = direct.through;
    result.directPriorWindows = direct.priorWindows;
  }

  ovCacheOverview_(cache, ovCacheKey, result, dqeRows, depts);

  return personalizeOverview_(result, user);
}

/** CH-4: Overview stage -- the caller and the effective (view-as) viewer. */
function ovResolveViewer_(req) {
  const email = Session.getActiveUser().getEmail();
  const realUser = resolveUser_(email);
  // Phase A (agent role): allowlist -- the Overview is an all-dept surface
  // with no dept pin, so the shared assertDeptAccess_ wall never runs here.
  assertManagerOrAdmin_(realUser);

  // View-as (admin-only preview): an admin may request the MANAGER-personalized
  // Overview for a department to see exactly what that manager sees. SAFE --
  // admins are entitled to all data, so this only HIDES admin-only fields
  // (companyAggregate / pipelineFreshness / orphanNag / unmappedQcd, stripped
  // by personalizeOverview_) and sets viewerRole='manager'. Non-admin callers
  // and unknown depts are ignored (no privilege change). All personalization
  // below runs against this effective user.
  let user = realUser;
  const viewAsDept = req && String(req.viewAsDept || '').trim();
  if (realUser.role === 'admin' && viewAsDept
      && getAllDepartments_().indexOf(viewAsDept) !== -1) {
    user = { email: realUser.email, role: 'manager', department: viewAsDept, departments: [viewAsDept] };
  }
  return { realUser: realUser, user: user };
}

/** CH-4: Overview stage -- the 30-day tile axis, the 90-day chart axis, YTD and the card-period starts. */
function ovWindows_(latestDate) {
  // 30-day window ending on latestDate (inclusive).
  const latestDateObj = parseIsoNoon_(latestDate);
  const trendDays = 30;
  const trendStart = new Date(latestDateObj.getTime() - (trendDays - 1) * 86400000);
  const trendStartIso = Utilities.formatDate(trendStart, TZ, 'yyyy-MM-dd');

  const trendIsoLabels = [];
  for (let i = 0; i < trendDays; i++) {
    const d = new Date(trendStart.getTime() + i * 86400000);
    // Skip Saturdays + Sundays. The work window is weekdays only, so a
    // weekend point is always 0/no-data and renders as a sawtooth dip in
    // every chart that consumes this axis (per-dept card sparklines, the
    // company sparkline, and the multi-dept overview chart). 'u' = ISO day
    // (1=Mon..7=Sun) in the script TZ. The Neon/sheet FETCH range below
    // stays the full calendar window so all weekday rows are captured.
    const dow = parseInt(Utilities.formatDate(d, TZ, 'u'), 10);
    if (dow === 6 || dow === 7) continue;
    const iso = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    // S5: a WEEKDAY company holiday (COMPANY_HOLIDAYS) is a zero/no-data day
    // just like a weekend, so drop it from the axis too -- otherwise it draws a
    // false dip in every chart on this axis. Unset property = no holidays =
    // pre-change behavior (so no cache-version bump, the S5/INV-54 precedent).
    if (isCompanyHoliday_(iso)) continue;
    trendIsoLabels.push(iso);
  }
  const trendLabels = trendIsoLabels.map(function (iso) {
    const p = iso.split('-');
    const d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    return Utilities.formatDate(d, TZ, 'MMM d');
  });

  // 90-day CHART window (client-sliced to 30/60/90). Separate axis from the
  // 30-day trendIsoLabels above so the card sparklines + active-count stay
  // 30-day. YTD start (for the card period slider) too. The DQE read below is
  // widened to cover the earliest of these so no extra read is needed.
  const chartTrendStart = new Date(latestDateObj.getTime() - (OV_CHART_TREND_DAYS - 1) * 86400000);
  const chartTrendStartIso = Utilities.formatDate(chartTrendStart, TZ, 'yyyy-MM-dd');
  const chartTrendIsoLabels = ovWeekdayIsoLabels_(chartTrendStartIso, latestDate);
  const chartTrendLabels = ovTrendDisplayLabels_(chartTrendIsoLabels);
  const ytdStartIso = Utilities.formatDate(
    new Date(latestDateObj.getFullYear(), 0, 1), TZ, 'yyyy-MM-dd');
  const readFromIso = [ytdStartIso, chartTrendStartIso].sort()[0];
  // R50: the card Window selector offers 60 and 90 days too, so its option set
  // matches the chart's range control (they were built apart and diverged --
  // the chart could show 90 days while the cards could not). These cost NO
  // extra read: the DQE fetch above already spans readFromIso, which is never
  // later than the 90-day chart start, so the rows are in memory either way.
  // Derived from the SAME arithmetic as the 30- and 90-day starts rather than
  // restated, so a change to one window shape cannot leave these behind.
  const periodStartIso_ = function (days) {
    return Utilities.formatDate(
      new Date(latestDateObj.getTime() - (days - 1) * 86400000), TZ, 'yyyy-MM-dd');
  };
  const last60StartIso = periodStartIso_(60);
  const last90StartIso = periodStartIso_(OV_CHART_TREND_DAYS);
  return { trendStartIso: trendStartIso, trendIsoLabels: trendIsoLabels, trendLabels: trendLabels,
           chartTrendStartIso: chartTrendStartIso, chartTrendIsoLabels: chartTrendIsoLabels,
           chartTrendLabels: chartTrendLabels, ytdStartIso: ytdStartIso, readFromIso: readFromIso,
           last60StartIso: last60StartIso, last90StartIso: last90StartIso };
}

/** CH-4: Overview stage -- every dept roster, the agent -> depts lookup, and the visible-roster union. */
function ovLoadRosters_(allDepts) {
  const rosterByDept = {};
  const deptsForAgent = {};
  allDepts.forEach(function (d) {
    const roster = getRosterForDepartment_(d);
    rosterByDept[d] = roster;
    roster.names.forEach(function (name) {
      if (!deptsForAgent[name]) deptsForAgent[name] = [];
      deptsForAgent[name].push(d);
    });
  });

  // On-roster, non-hidden-dept population. The company aggregate's
  // volume AND its active/recently-active counts are both scoped to
  // this set so the admin hero's numerator and denominator are drawn
  // from the same population (and the hero reconciles with the sum of
  // the visible dept tiles). Built before the scan so the loop can gate
  // accumulation directly. (Also reused below for rosterSize.)
  const companyRosterUnion = {};
  allDepts.forEach(function (d) {
    if (OVERVIEW_HIDDEN_DEPTS.indexOf(d) !== -1) return;
    rosterByDept[d].names.forEach(function (n) { companyRosterUnion[n] = true; });
  });
  return { rosterByDept: rosterByDept, deptsForAgent: deptsForAgent, companyRosterUnion: companyRosterUnion };
}

/** CH-4: Overview stage -- the DQE read (Neon when capable, the sheet otherwise or on fallback). */
function ovReadDqeRows_(ovNeonCapable, readFromIso, latestDate) {
  // F1 cutover #2: source the trend-window DQE rows from Neon when
  // DQE_READ_SOURCE=neon, else the sheet. Both fetchers return the same
  // normalized per-(date,agent) shape (durations already in seconds), so
  // the aggregation loop below is source-agnostic. Neon falls back to the
  // sheet on empty/error so a Neon hiccup can't blank the Overview.
  // Default 'sheet' => behavior identical to pre-cutover: sheetFetchDqeRows_
  // reads the same whole-sheet range and filters [trendStart, latest],
  // which equals the old ">= trendStart" filter since latest is the max date.
  // (Cache note: the Overview key IS source-suffixed via overviewCacheKey_()
  // -- CORE-3 extended for the #3 QCD read-back -- so a DQE_READ_SOURCE OR
  // QCD_READ_SOURCE flip can never serve the prior source's blob. The bust
  // sites, OrphanFix + DeptConfig, use the same suffixed key.)
  let dqeRows;
  let effectiveSource = 'sheet';
  const _tRead = Date.now();
  if (ovNeonCapable) {
    dqeRows = neonFetchDqeRows_(readFromIso, latestDate);
    if (!neonDqeRowsUsable_(dqeRows)) {   // LM2: reachable-empty is trusted; only unreachable falls back
      Logger.log('getCompanyOverview: neon returned no rows; falling back to sheet.');
      dqeRows = (typeof sheetFetchDqeRows_ === 'function')
        ? sheetFetchDqeRows_(readFromIso, latestDate) : [];
    } else {
      effectiveSource = 'neon';
    }
  } else {
    dqeRows = (typeof sheetFetchDqeRows_ === 'function')
      ? sheetFetchDqeRows_(readFromIso, latestDate) : [];
  }
  if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('getCompanyOverview', effectiveSource, _tRead, dqeRows.length);
  // #81: ALL-department exception days leave the shared rows here (the
  // company hero + its trend line read them directly); a dept-scoped day
  // leaves that dept's tile in queueSplitNarrowedCopy_.
  if (typeof applyExceptionDays_ === 'function') applyExceptionDays_(dqeRows, null);
  return dqeRows;
}

/**
 * #81: the exception days in [from, to] as { date, depts, reason } -- absent
 * (undefined) when there are none or an admin includes them, so a payload
 * without them is byte-identical to before. Unaffected by the viewer: a
 * day's reason and department names are not admin data.
 */
function ovExceptionDays_(from, to) {
  if (typeof getExceptionDays_ !== 'function' || exceptionIncludeOn_() || !from || !to) return undefined;
  const list = getExceptionDays_().filter(function (d) { return d.date >= from && d.date <= to; })
    .map(function (d) { return { date: d.date, depts: d.depts.slice(), reason: d.reason }; });
  return list.length ? list : undefined;
}

/** CH-4: Overview stage -- the company aggregate pass (each row once, on-roster visible depts only). */
function ovAccumulateCompany_(dqeRows, w, latestDate, companyRosterUnion) {
  const trendStartIso = w.trendStartIso, chartTrendStartIso = w.chartTrendStartIso;
  // Company-wide aggregator for latestDate. Computed unconditionally
  // (cost is identical whether we use it or not); admin-only on serve
  // via personalizeOverview_. Unlike the per-dept aggregator, this
  // counts each row ONCE regardless of which roster(s) the agent
  // belongs to -- so total company volume isn't inflated by floaters
  // on multiple rosters. companyTrendByDate is the per-day series
  // used for the aggregate tile's sparkline.
  const companyLatest = {
    rung: 0, missed: 0, answered: 0, att_sum: 0, activeAgents: {},
  };
  const companyRecentlyActive = {};
  const companyTrendByDate = {};

  // Queue-split adoption: the COMPANY aggregate stays un-narrowed by design --
  // company-wide, every call belongs to exactly one company and each row is
  // counted once, so the all-queue rollup IS the correct company number. Only
  // the PER-DEPT attribution below narrows (that is where a crossover agent's
  // other-dept calls double-counted). The two passes therefore split.
  // S2A-2 (broad-scan 2026-09-23, Batch 9): companyTrendByDate ALSO feeds the
  // chart's 90-day Company line (trendChart below), but this loop skipped every
  // row older than the 30-day trendStartIso -- so on the 60/90-day views the
  // Company line was null for all but its last 30 days. The per-DAY series now
  // spans the chart window; everything else here (the recent-active set, the
  // latest-day tile) keeps its own 30-day / latest-day gate unchanged.
  const companyFloorIso = [trendStartIso, chartTrendStartIso].sort()[0];
  for (let i = 0; i < dqeRows.length; i++) {
    const row = dqeRows[i];
    const dateIso = row.dateIso;
    if (!dateIso || dateIso < companyFloorIso) continue;
    const agent = row.agent;
    if (!agent) continue;
    if (/^A_Q_/.test(agent) || agent === 'Backup CSR') continue;

    const rung     = Number(row.totalRung)     || 0;
    const missed   = Number(row.totalMissed)   || 0;
    const answered = Number(row.totalAnswered) || 0;
    const attAvg   = Number(row.attSec)        || 0;   // already parsed to seconds
    const attTotal = answered > 0 ? attAvg * answered : 0;

    // Company aggregate: count this row once on latestDate before
    // any per-dept attribution. Scoped to companyRosterUnion (on-roster,
    // non-hidden depts) so the hero's volume, % Answered, sparkline, and
    // active-count caption all share one population -- an off-roster or
    // hidden-dept-only agent's volume would otherwise inflate the hero
    // without appearing on any visible dept tile or in the active count.
    // companyTrendByDate accumulates the per-day series for the
    // aggregate tile's sparkline.
    const hadActivity = rung > 0 || answered > 0 || missed > 0;
    if (companyRosterUnion[agent]) {
      let cTrend = companyTrendByDate[dateIso];
      if (!cTrend) {
        cTrend = { rung: 0, answered: 0, missed: 0 };   // DD-2: missed feeds the rate
        companyTrendByDate[dateIso] = cTrend;
      }
      cTrend.rung     += rung;
      cTrend.answered += answered;
      cTrend.missed   += missed;
      if (dateIso === latestDate) {
        companyLatest.rung     += rung;
        companyLatest.missed   += missed;
        companyLatest.answered += answered;
        companyLatest.att_sum  += attTotal;
        if (hadActivity) companyLatest.activeAgents[agent] = true;
      }
      if (hadActivity && dateIso >= trendStartIso) companyRecentlyActive[agent] = true;   // S2A-2: stays 30-day
    }
  }
  return { companyLatest: companyLatest, companyRecentlyActive: companyRecentlyActive, companyTrendByDate: companyTrendByDate };
}

/** CH-4: Overview stage -- the per-dept 30-day pass (each dept narrowed to its own queues). */
function ovAccumulateDeptStats_(dqeRows, allDepts, deptsForAgent, trendStartIso, latestDate) {
  // Per-dept aggregators. trendByDate keyed on ISO day; latestDay
  // is the same shape but only for latestDate. recentlyActiveAgents
  // captures anyone with ANY activity in the trend window -- used
  // as the denominator for the "X of Y agents" caption so ex-
  // employees still on the roster sheet (kept for historical-data
  // preservation) don't dilute the count.
  const deptStats = {};
  allDepts.forEach(function (d) {
    deptStats[d] = {
      latestDay: { rung: 0, missed: 0, answered: 0, att_sum: 0, activeAgents: {} },
      trendByDate: {},  // iso -> { rung, answered }
      recentlyActiveAgents: {},
      // Per-agent per-day series used by computeWowDriver_ to
      // explain which agent contributed most to the dept's WoW
      // delta. Keyed agent -> iso -> { rung, answered, missed }.
      // Only populated for non-sentinel real agents.
      agentTrendByDate: {},
    };
  });

  // Per-dept attribution. Each dept accumulates from ITS OWN (possibly
  // narrowed) view of the rows: queueSplitNarrowedCopy_ clones before
  // narrowing because this array is shared across the 14 depts -- dept A's
  // narrowing must not leak into dept B's pass. Off = the same row objects,
  // no clones, byte-identical accumulation to the old single loop.
  allDepts.forEach(function (d) {
    let deptRows = [];
    for (let i = 0; i < dqeRows.length; i++) {
      const r = dqeRows[i];
      if (!r.agent || !r.dateIso || r.dateIso < trendStartIso) continue;
      const od = deptsForAgent[r.agent];
      if (!od || od.indexOf(d) === -1) continue;
      deptRows.push(r);
    }
    // QSV-1: these ARE every roster row from trendStartIso on, so a quiet
    // 30 days is judged from them and never read again.
    deptRows = queueSplitNarrowedCopy_(deptRows, d, { evidenceSpan: { from: trendStartIso, to: '9999-12-31' } }).rows;
    const stats = deptStats[d];
    deptRows.forEach(function (row) {
      const dateIso = row.dateIso;
      const agent = row.agent;
      const rung     = Number(row.totalRung)     || 0;
      const missed   = Number(row.totalMissed)   || 0;
      const answered = Number(row.totalAnswered) || 0;
      const attAvg   = Number(row.attSec)        || 0;
      const attTotal = answered > 0 ? attAvg * answered : 0;
      const hadActivity = rung > 0 || answered > 0 || missed > 0;

      let trendDay = stats.trendByDate[dateIso];
      if (!trendDay) {
        trendDay = { rung: 0, answered: 0, missed: 0 };   // DD-2
        stats.trendByDate[dateIso] = trendDay;
      }
      trendDay.rung     += rung;
      trendDay.answered += answered;
      trendDay.missed   += missed;
      if (hadActivity) stats.recentlyActiveAgents[agent] = true;

      // Per-agent per-day breakdown -- only kept inside the trend
      // window we already scan, so cost is bounded at ~14 depts ×
      // ~14 agents × 30 days = a few thousand small objects.
      let agentBuckets = stats.agentTrendByDate[agent];
      if (!agentBuckets) {
        agentBuckets = {};
        stats.agentTrendByDate[agent] = agentBuckets;
      }
      let agentDay = agentBuckets[dateIso];
      if (!agentDay) {
        agentDay = { rung: 0, answered: 0, missed: 0 };
        agentBuckets[dateIso] = agentDay;
      }
      agentDay.rung     += rung;
      agentDay.answered += answered;
      agentDay.missed   += missed;

      if (dateIso === latestDate) {
        const ld = stats.latestDay;
        ld.rung     += rung;
        ld.missed   += missed;
        ld.answered += answered;
        ld.att_sum  += attTotal;
        if (hadActivity) ld.activeAgents[agent] = true;
      }
    });
  });
  return deptStats;
}

/** CH-4: Overview stage -- card period sums + the 90-day chart daily map, per dept. */
function ovAccumulatePeriods_(dqeRows, allDepts, deptsForAgent, w, latestDate) {
  const readFromIso = w.readFromIso, ytdStartIso = w.ytdStartIso, last90StartIso = w.last90StartIso,
    last60StartIso = w.last60StartIso, trendStartIso = w.trendStartIso, chartTrendStartIso = w.chartTrendStartIso;
  // ── Card period aggregates + 90-day chart series ────────────────────
  // Isolated pass over the SAME dqeRows (already read back to readFromIso).
  // Kept SEPARATE from the main loop above so that loop's 30-day gate -- and
  // every existing output (sparklines, company aggregate, WoW, recentlyActive)
  // -- is untouched. Builds: per-dept period SUMS (yesterday/last30/ytd) for
  // the card slider, and a per-dept per-day {rung,answered} map over the 90-day
  // chart window for the chart's answered series.
  const deptPeriodAcc = {};
  const deptChartDaily = {};
  allDepts.forEach(function (d) {
    deptPeriodAcc[d] = {
      yesterday: { rung: 0, missed: 0, answered: 0, att_sum: 0 },
      last30:    { rung: 0, missed: 0, answered: 0, att_sum: 0 },
      last60:    { rung: 0, missed: 0, answered: 0, att_sum: 0 },   // R50
      last90:    { rung: 0, missed: 0, answered: 0, att_sum: 0 },   // R50
      ytd:       { rung: 0, missed: 0, answered: 0, att_sum: 0 },
    };
    deptChartDaily[d] = {};
  });
  // L3: iterate PER DEPT (like the main pass above and the YTD endpoint's
  // B-3 pass) so each dept's slice can be narrowed to its own queues --
  // under QUEUE_SPLIT_SCOPE=dept the periods row + the 30/60/90 chart used
  // to stay all-queue while the tiles / sparklines / YTD narrowed, so the
  // SAME day showed different numbers across surfaces of one card
  // (Operator State #42 claims the whole Overview narrows). Flag off =
  // queueSplitNarrowedCopy_ is a passthrough (same rows, no clones), and a
  // per-(row, dept) accumulation is arithmetically identical to the old
  // per-row owners.forEach -- byte-identical output.
  allDepts.forEach(function (d) {
    let pRows = [];
    for (let pi = 0; pi < dqeRows.length; pi++) {
      const pr = dqeRows[pi];
      if (!pr.dateIso || pr.dateIso < readFromIso) continue;
      const pAgent = pr.agent;
      if (!pAgent || /^A_Q_/.test(pAgent) || pAgent === 'Backup CSR') continue;
      const owners = deptsForAgent[pAgent];
      if (!owners || owners.indexOf(d) === -1) continue;
      pRows.push(pr);
    }
    // NUM-4: the verdict is the TILE's -- the 30-day pass above reads rows
    // from trendStartIso only, so this wider pass takes its fail-open verdict
    // from the same span. Assessed over the whole year, one tile could show a
    // day narrowed here and un-narrowed there (a queue renamed mid-year).
    pRows = queueSplitNarrowedCopy_(pRows, d, { verdictFromIso: trendStartIso,
      evidenceSpan: { from: readFromIso, to: '9999-12-31' } }).rows;   // QSV-1: every roster row of the read
    const pa = deptPeriodAcc[d];
    const cd = deptChartDaily[d];
    for (let ri = 0; ri < pRows.length; ri++) {
      const pr = pRows[ri];
      const pDate = pr.dateIso;
      const pRung     = Number(pr.totalRung)     || 0;
      const pMissed   = Number(pr.totalMissed)   || 0;
      const pAnswered = Number(pr.totalAnswered) || 0;
      const pAttTotal = pAnswered > 0 ? (Number(pr.attSec) || 0) * pAnswered : 0;
      if (pa) {
        const bump = function (b) { b.rung += pRung; b.missed += pMissed; b.answered += pAnswered; b.att_sum += pAttTotal; };
        if (pDate >= ytdStartIso)      bump(pa.ytd);
        if (pDate >= last90StartIso)   bump(pa.last90);   // R50
        if (pDate >= last60StartIso)   bump(pa.last60);   // R50
        if (pDate >= trendStartIso)    bump(pa.last30);
        if (pDate === latestDate)      bump(pa.yesterday);
      }
      if (pDate >= chartTrendStartIso) {
        let cday = cd[pDate];
        if (!cday) { cday = { rung: 0, answered: 0, missed: 0 }; cd[pDate] = cday; }   // DD-2
        cday.rung     += pRung;
        cday.answered += pAnswered;
        cday.missed   += pMissed;
      }
    }
  });
  return { deptPeriodAcc: deptPeriodAcc, deptChartDaily: deptChartDaily };
}

/** CH-4: Overview -- one card-period block (yesterday / last30 / 60 / 90 / ytd). */
function ovFmtPeriod_(b) {
  const pct = answerRatePct_(b.answered, b.missed, b.rung);   // DD-2
  const att = b.answered > 0 ? b.att_sum / b.answered : 0;
  return {
    rung: b.rung, missed: b.missed, answered: b.answered,
    pct: round1_(pct), pctFormatted: pct.toFixed(1) + '%',
    attFormatted: formatSecondsHms_(att),
  };
}

/**
 * QD-2 (owner 2026-10-20): a dept's queue figures for each multi-day card
 * period -- the same windows as the tile's Rung / Ans / Miss (ovAccumulatePeriods_:
 * last 30 / 60 / 90 days ending on the latest DQE date, and the year to date),
 * capped at that date so the two halves of a card describe the same days. The
 * Yesterday view keeps the latest-QCD-day snapshot itself. A period with no
 * queue rows is null (the client then shows no abandoned chip rather than a
 * false 0.00%).
 */
function ovQcdPeriods_(queueDaily, w, latestDate) {
  const starts = { last30: w.trendStartIso, last60: w.last60StartIso,
                   last90: w.last90StartIso, ytd: w.ytdStartIso };
  const out = {};
  Object.keys(starts).forEach(function (k) {
    const from = starts[k];
    const tot = [0, 0, 0];
    const perQueue = [];
    Object.keys(queueDaily).sort().forEach(function (q) {
      const qt = [0, 0, 0];
      let seen = false;
      Object.keys(queueDaily[q]).forEach(function (iso) {
        if (iso < from || iso > latestDate) return;
        const v = queueDaily[q][iso];
        qt[0] += v[0]; qt[1] += v[1]; qt[2] += v[2]; seen = true;
      });
      if (!seen) return;
      tot[0] += qt[0]; tot[1] += qt[1]; tot[2] += qt[2];
      const qPct = qt[0] > 0 ? (qt[1] / qt[0]) * 100 : 0;
      perQueue.push({ queue: q, totalCalls: qt[0], abandoned: qt[1],
        abandonedPct: round1_(qPct), abandonedPctStr: qPct.toFixed(2) + '%', violations: qt[2] });
    });
    if (!perQueue.length) { out[k] = null; return; }
    const pct = tot[0] > 0 ? (tot[1] / tot[0]) * 100 : 0;
    // perQueue only for a multi-queue dept: the tile lists queues only then,
    // and a single queue's row would repeat the totals (the F6 size budget).
    out[k] = { from: from, to: latestDate, totalCalls: tot[0], abandoned: tot[1],
      abandonedPct: round1_(pct), abandonedPctStr: pct.toFixed(2) + '%', violations: tot[2] };
    if (perQueue.length > 1) out[k].perQueue = perQueue;
  });
  return out;
}

/** CH-4: Overview stage -- one dept tile (latest, WoW, QCD chip, sparkline, chart series, periods). */
function ovFormatDept_(d, c) {
  const deptStats = c.deptStats, trendIsoLabels = c.trendIsoLabels, chartTrendIsoLabels = c.chartTrendIsoLabels,
    qcdSnapshotsByDept = c.qcdSnapshotsByDept, deptChartDaily = c.deptChartDaily, overviewParentMap = c.overviewParentMap,
    rosterByDept = c.rosterByDept, alertedSet = c.alertedSet, latestDate = c.latestDate, deptPeriodAcc = c.deptPeriodAcc;
  const stats = deptStats[d];
  const ld = stats.latestDay;
  const pct = answerRatePct_(ld.answered, ld.missed, ld.rung);   // DD-2
  const att = ld.answered > 0 ? ld.att_sum / ld.answered : 0;
  // 30-day sparkline series (answered %) -- card sparklines only.
  const trend = trendIsoLabels.map(function (iso) {
    const day = stats.trendByDate[iso];
    if (!day || answerRateDenom_(day.answered, day.missed, day.rung) <= 0) return null;
    return round1_(answerRatePct_(day.answered, day.missed, day.rung));
  });
  // 90-day CHART series (client-sliced to 30/60/90): answered % from the
  // per-day DQE map + abandoned count/% from the QCD snapshot's `daily` map,
  // both aligned to chartTrendIsoLabels. Null on gap days / QCD-unmapped depts.
  const snap = qcdSnapshotsByDept[d] || null;
  const qcdDaily = (snap && snap.daily) || {};
  const chartSeries = ovDeptChartSeries_(chartTrendIsoLabels, deptChartDaily[d], qcdDaily);
  // R18d: DQE-silence flag for the tile's LABELED queue-lens fallback --
  // computed while snap.daily is still here. Visible to every viewer (it is
  // queue-level data the tile's QCD chips already show); the client must
  // render it as an explicitly DIFFERENT lens, never feed these numbers
  // into the DQE tiles -- QCD counts CALLS with an abandon-threshold
  // semantic, DQE counts RINGS, and the two are not the same species.
  const dqeSilence = ovDqeSilence_(chartTrendIsoLabels, deptChartDaily[d], qcdDaily, 7);
  if (snap) delete snap.daily;   // don't ship the raw per-day map on the tile chip
  // QD-2: the tile's queue chips follow the CARD period, like its Rung / Ans /
  // Miss. `snap` itself stays the latest QCD day (the Yesterday view, and what
  // every other reader of it expects).
  if (snap) {
    if (snap.queueDaily && c.window) snap.periods = ovQcdPeriods_(snap.queueDaily, c.window, latestDate);
    delete snap.queueDaily;
  }
  const tile = {
    name: d,
    parent: overviewParentMap[d] || null,
    activeAgents: Object.keys(ld.activeAgents).length,
    // "Recently active" = anyone with any call activity in the
    // last OVERVIEW_RECENT_ACTIVE_DAYS days. Used as the
    // denominator in tile captions; ex-employees who are kept on
    // the roster sheet for historical-data preservation fall out
    // of this count naturally.
    recentlyActiveCount: Object.keys(stats.recentlyActiveAgents).length,
    rosterSize: rosterByDept[d].names.length,
    alertedOnLatest: !!alertedSet[d],
    latest: {
      rung:           ld.rung,
      missed:         ld.missed,
      answered:       ld.answered,
      pct:            round1_(pct),
      pctFormatted:   pct.toFixed(1) + '%',
      attFormatted:   formatSecondsHms_(att),
    },
    wow: computeWowDelta_(stats, latestDate),
    // R18d: null when healthy; { days, qcdCalls, qcdAbandoned, qcdPct }
    // when the agent view has been dark for the trailing window while the
    // queue kept taking calls.
    dqeSilence: dqeSilence,
    // QCD snapshot from the most recent date in the trend window.
    // Visible to everyone (no admin gate) -- managers see the same
    // QCD numbers their own dept's full report shows.
    qcd: snap,
    trend: trend,                                     // 30-day sparkline
    trendChart: chartSeries.trend,                    // 90-day chart (answered %)
    trendChartAnswered: chartSeries.trendAnswered,    // 90-day chart (answered count, 6b)
    trendChartAbandoned: chartSeries.trendAbandoned,  // 90-day chart (abandoned count)
    trendChartAbandonedPct: chartSeries.trendAbandonedPct,
    trendChartAvgAnswerSec: chartSeries.trendAvgAnswerSec,   // MD2: avg answer time (queue), seconds
    // Card period slider (Yesterday / Last 30 / 60 / 90 / YTD -- R50 added
    // the middle two so this set covers the chart's range control). `latest`
    // above stays the Yesterday view for back-compat; the client picks a
    // block here.
    periods: {
      yesterday: ovFmtPeriod_(deptPeriodAcc[d].yesterday),
      last30:    ovFmtPeriod_(deptPeriodAcc[d].last30),
      last60:    ovFmtPeriod_(deptPeriodAcc[d].last60),
      last90:    ovFmtPeriod_(deptPeriodAcc[d].last90),
      ytd:       ovFmtPeriod_(deptPeriodAcc[d].ytd),
    },
  };
  // Batch E2: the outbound line, per card period. Absent (not null) when the
  // read failed, so the client's "render only when present" needs no flag.
  if (c.outboundByDept) tile.outbound = c.outboundByDept[d] || ovOutboundEmpty_();
  // OVD-1: the direct-line answer rate, per card period; absent likewise.
  if (c.directByDept) tile.direct = c.directByDept[d] || ovDirectEmpty_();
  return tile;
}

// ── Batch E2: outbound line on the dept tiles ───────────────────────────────
// One grouped Neon read of outbound_calls over the Overview's existing read
// window, bucketed per agent into the SAME five card periods the inbound stats
// use, then attributed to depts through the SAME deptsForAgent roster map (an
// agent on two rosters counts in both, like the DQE tiles). Dept TOTALS, so
// TEAM_AVG_EXCLUDES does not apply (INV-26 scopes it to per-agent averages).
// "Connected" is the outbound_calls.connected column -- the definition the
// Outbound report and the Team Outbound panel read (OB_CONNECTED_DEF_).
// Released to managers 2026-12-02; personalizeOverview_ strips it for a
// non-admin only while OUTBOUND_VETTING_GATE_ holds or reporting is paused. No sheet fallback on purpose: the Outbound Calls tab
// tail for a YTD window is far heavier than the line is worth, and the
// tiles stay honest by simply omitting it.
var OV_OUTBOUND_PERIODS_ = ['yesterday', 'last30', 'last60', 'last90', 'ytd'];

/** PURE. The zero block a dept with no outbound calls carries. */
function ovOutboundEmpty_() {
  const out = {};
  OV_OUTBOUND_PERIODS_.forEach(function (k) { out[k] = { placed: 0, connected: 0, pct: null, partial: false, prior: null }; });
  return out;
}

/**
 * PURE. Batch F1: each card period's PRIOR window -- the immediately-preceding
 * window of the same working-day count (INV-28, the one shared
 * computePriorWindow_, so the chips compare what the inbound E5 chips
 * compare). Empty when Data.gs is not loaded: no prior, no chips.
 */
function ovOutboundPriorWindows_(w, latestDate) {
  const out = {};
  if (typeof computePriorWindow_ !== 'function') return out;
  const starts = ovOutboundPeriodStarts_(w, latestDate);
  OV_OUTBOUND_PERIODS_.forEach(function (k) { out[k] = computePriorWindow_(starts[k], latestDate); });
  return out;
}

/** PURE. Each card period's first day (the same starts ovAccumulatePeriods_ uses). */
function ovOutboundPeriodStarts_(w, latestDate) {
  return { yesterday: latestDate, last30: w.trendStartIso, last60: w.last60StartIso,
           last90: w.last90StartIso, ytd: w.ytdStartIso };
}

/**
 * EXC-2 (#81 phase 2): the one-department exception days in [from, to] as
 * { iso: [dept, ...] } -- the Overview's outbound line is grouped per AGENT and
 * attributed to depts afterwards, so a day scoped to some departments cannot
 * be a WHERE clause; it is grouped out separately and dropped per owner in the
 * shape. {} when there are none (or an admin includes them, or Util.gs is not
 * loaded), which keeps the SQL exactly what it was.
 */
function ovScopedExceptionDays_(from, to) {
  const out = {};
  if (typeof getExceptionDays_ !== 'function' || typeof exceptionIncludeOn_ !== 'function' || exceptionIncludeOn_()) return out;
  try {
    getExceptionDays_().forEach(function (d) {
      if (d.depts.length && d.date >= from && d.date <= to && /^\d{4}-\d{2}-\d{2}$/.test(d.date)) out[d.date] = d.depts.slice();
    });
  } catch (e) { return {}; }
  return out;
}

/** PURE. The first date the outbound read covers: the earliest card period or prior window. */
function ovOutboundReadFrom_(w, priorWindows) {
  let lo = w.readFromIso;
  const pw = priorWindows || {};
  OV_OUTBOUND_PERIODS_.forEach(function (k) { if (pw[k] && pw[k].from < lo) lo = pw[k].from; });
  return lo;
}

/** EXC-2: the all-department exception days as a clause on call_date ('' when none). */
function ovAllDeptExceptionSql_(from, to) {
  return (typeof exceptionNotInSql_ === 'function') ? exceptionNotInSql_('call_date', from, to, null) : '';
}

/** PURE. The grouped SQL. Every date is an internal validated ISO string. */
function ovOutboundSql_(w, latestDate, priorWindows, scopedDays) {
  const starts = ovOutboundPeriodStarts_(w, latestDate);
  const pw = priorWindows || {};
  let lo = w.readFromIso;
  const cols = OV_OUTBOUND_PERIODS_.map(function (k) {
    const cond = k === 'yesterday' ? "call_date = '" + latestDate + "'::date"
      : "call_date >= '" + starts[k] + "'::date";
    let sel = 'count(*) FILTER (WHERE ' + cond + ') AS p_' + k + ', '
      + 'count(*) FILTER (WHERE ' + cond + ' AND connected) AS c_' + k;
    // Batch F1: the prior window's counts, in the SAME grouped pass.
    if (pw[k]) {
      const pcond = "call_date BETWEEN '" + pw[k].from + "'::date AND '" + pw[k].to + "'::date";
      sel += ', count(*) FILTER (WHERE ' + pcond + ') AS pp_' + k
        + ', count(*) FILTER (WHERE ' + pcond + ' AND connected) AS pc_' + k;
      if (pw[k].from < lo) lo = pw[k].from;
    }
    return sel;
  }).join(', ');
  // EXC-2 (#81): an all-department exception day leaves the read; a scoped
  // one is grouped out (`xd`) so the shape can drop it for its departments.
  const scopedIsos = Object.keys(scopedDays || {}).sort();
  const xd = scopedIsos.length
    ? ", CASE WHEN call_date IN (" + scopedIsos.map(function (d) { return "'" + d + "'::date"; }).join(', ')
      + ') THEN call_date::text END AS xd'
    : '';
  return "SELECT json_build_object('agents', (SELECT COALESCE(json_agg(t), '[]') FROM ("
    + 'SELECT agent_name AS agent' + xd + ', ' + cols + ' FROM outbound_calls '
    + "WHERE call_date BETWEEN '" + lo + "'::date AND '" + latestDate + "'::date"
    + ovAllDeptExceptionSql_(lo, latestDate) + ' '
    + 'GROUP BY agent_name' + (xd ? ', 2' : '') + ') t), '
    + "'coverageStart', (SELECT MIN(call_date)::text FROM outbound_calls))::text AS j";
}

/**
 * PURE. Per-agent period counts -> per-dept blocks. `partial` marks a period
 * that starts before capture began (outbound_calls has no rows before its
 * coverage start, so a YTD figure there is "since <coverageStart>").
 */
function ovOutboundShape_(raw, allDepts, deptsForAgent, w, latestDate, priorWindows, scopedDays) {
  const starts = ovOutboundPeriodStarts_(w, latestDate);
  const cov = (raw && raw.coverageStart) || null;
  const pw = priorWindows || {};
  // Batch F1: a prior window is comparable only when it starts ON or AFTER
  // capture began -- before that, outbound_calls simply has no rows and the
  // chip would compare against an empty period.
  const priorOk = {};
  OV_OUTBOUND_PERIODS_.forEach(function (k) { priorOk[k] = !!(cov && pw[k] && pw[k].from >= cov); });
  const byDept = {};
  const priorAcc = {};
  allDepts.forEach(function (d) {
    byDept[d] = ovOutboundEmpty_();
    priorAcc[d] = {};
    OV_OUTBOUND_PERIODS_.forEach(function (k) { priorAcc[d][k] = { placed: 0, connected: 0 }; });
  });
  ((raw && raw.agents) || []).forEach(function (a) {
    const owners = deptsForAgent[a.agent];
    if (!owners) return;   // off-roster: no dept to attribute it to
    // EXC-2: an `xd` row is one scoped exception day's calls -- not for its depts.
    const skip = (a.xd && scopedDays && scopedDays[a.xd]) || null;
    owners.forEach(function (d) {
      if (skip && skip.indexOf(d) !== -1) return;
      const b = byDept[d];
      if (!b) return;
      OV_OUTBOUND_PERIODS_.forEach(function (k) {
        b[k].placed += Number(a['p_' + k]) || 0;
        b[k].connected += Number(a['c_' + k]) || 0;
        priorAcc[d][k].placed += Number(a['pp_' + k]) || 0;
        priorAcc[d][k].connected += Number(a['pc_' + k]) || 0;
      });
    });
  });
  Object.keys(byDept).forEach(function (d) {
    OV_OUTBOUND_PERIODS_.forEach(function (k) {
      const p = byDept[d][k];
      p.pct = p.placed ? round1_(p.connected / p.placed * 100) : null;
      p.partial = !!(cov && starts[k] < cov);
      const q = priorAcc[d][k];
      p.prior = priorOk[k]
        ? { placed: q.placed, connected: q.connected, pct: q.placed ? round1_(q.connected / q.placed * 100) : null }
        : null;
    });
  });
  return { byDept: byDept, coverageStart: cov, priorWindows: pw };
}

/**
 * Best-effort Neon read; null when Neon is unconfigured, unreachable or the
 * read throws. OVD-1: `shared` is a connection the caller opened (and will
 * close); without it the read opens and closes its own.
 */
function ovReadOutboundByDept_(allDepts, deptsForAgent, w, latestDate, shared) {
  if (!shared && typeof getDashboardNeonConn_ !== 'function') return null;
  let conn = null;
  try {
    conn = shared || getDashboardNeonConn_();
    if (!conn) return null;
    const stmt = conn.createStatement();
    const priorWindows = ovOutboundPriorWindows_(w, latestDate);
    const scopedDays = ovScopedExceptionDays_(ovOutboundReadFrom_(w, priorWindows), latestDate);   // EXC-2
    const rs = stmt.executeQuery(ovOutboundSql_(w, latestDate, priorWindows, scopedDays));
    const json = rs.next() ? rs.getString('j') : null;
    rs.close(); stmt.close();
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'overviewOutbound');
    if (!json) return null;
    return ovOutboundShape_(JSON.parse(json), allDepts, deptsForAgent, w, latestDate, priorWindows, scopedDays);
  } catch (e) {
    Logger.log('Overview outbound read failed (tiles render without the line): '
      + (e && e.message ? e.message : e));
    return null;
  } finally {
    if (conn && !shared) { try { conn.close(); } catch (ce) { /* closed */ } }
  }
}

// ── OVD-1: direct-line answer rate on the dept tiles ────────────────────────
// Owner 2026-11-02 (from the approved mock): the tile's split bar shows how
// often the department's people answered calls to their OWN lines (not the
// queues) -- answered / (answered + missed while free); a ring while already
// on another call is shown but left out of the rate, the Direct Calls
// report's rule (directCallAnswerRate_). From Neon direct_call_history, which
// carries the agent's roster department per row, so a dept is a GROUP BY
// department (no roster map). The SAME five card periods and INV-28 prior
// windows as the outbound line. Admin-only with no release switch
// (unlike the Direct Calls report, #98): personalizeOverview_ strips it for
// everyone else. No sheet fallback (the
// outbound line's rule): without Neon the tiles simply show no direct line.

/** PURE. The zero block a dept with no direct-line calls carries. */
function ovDirectEmpty_() {
  const out = {};
  OV_OUTBOUND_PERIODS_.forEach(function (k) {
    out[k] = { answered: 0, missedFree: 0, missedBusy: 0, rate: null, partial: false, prior: null };
  });
  return out;
}

/** PURE. answered / (answered + missed while free), 0-100 to one place; null with nothing to rate. */
function ovDirectRate_(answered, missedFree) {
  const d = (Number(answered) || 0) + (Number(missedFree) || 0);
  return d > 0 ? round1_((Number(answered) || 0) / d * 100) : null;
}

/** PURE. The grouped SQL. Every date is an internal validated ISO string. */
function ovDirectSql_(w, latestDate, priorWindows) {
  const starts = ovOutboundPeriodStarts_(w, latestDate);
  const pw = priorWindows || {};
  const A = 'ib_int_answered+ib_ext_answered', MF = 'ib_int_missed_free+ib_ext_missed_free',
        MB = 'ib_int_missed_busy+ib_ext_missed_busy';
  const agg = function (expr, cond, as) { return 'COALESCE(sum(' + expr + ') FILTER (WHERE ' + cond + '), 0) AS ' + as; };
  let lo = w.readFromIso;
  const cols = OV_OUTBOUND_PERIODS_.map(function (k) {
    const cond = k === 'yesterday' ? "call_date = '" + latestDate + "'::date" : "call_date >= '" + starts[k] + "'::date";
    let sel = agg(A, cond, 'da_' + k) + ', ' + agg(MF, cond, 'dmf_' + k) + ', ' + agg(MB, cond, 'dmb_' + k);
    if (pw[k]) {
      const pcond = "call_date BETWEEN '" + pw[k].from + "'::date AND '" + pw[k].to + "'::date";
      sel += ', ' + agg(A, pcond, 'pda_' + k) + ', ' + agg(MF, pcond, 'pdmf_' + k);
      if (pw[k].from < lo) lo = pw[k].from;
    }
    return sel;
  }).join(', ');
  // EXC-2 (#81): rows carry their department, so a one-department exception
  // day leaves that department's rows only (an all-department day leaves all).
  const exc = (typeof exceptionNotInSql_ === 'function')
    ? exceptionNotInSql_('call_date', lo, latestDate, null, 'department') : '';
  return "SELECT json_build_object('depts', (SELECT COALESCE(json_agg(t), '[]') FROM ("
    + 'SELECT department AS dept, ' + cols + ' FROM direct_call_history '
    + "WHERE call_date BETWEEN '" + lo + "'::date AND '" + latestDate + "'::date" + exc + ' '
    + 'GROUP BY department) t), '
    + "'coverageStart', (SELECT MIN(call_date)::text FROM direct_call_history), "
    + "'through', (SELECT MAX(call_date)::text FROM direct_call_history))::text AS j";
}

/**
 * PURE. Per-dept period sums -> the tile blocks. `partial` marks a period that
 * starts before capture began; a prior is kept only when its window starts on
 * or after capture (the outbound line's F1 rule). A department the roster does
 * not know is dropped.
 */
function ovDirectShape_(raw, allDepts, w, latestDate, priorWindows) {
  const starts = ovOutboundPeriodStarts_(w, latestDate);
  const cov = (raw && raw.coverageStart) || null;
  const pw = priorWindows || {};
  const byDept = {};
  allDepts.forEach(function (d) { byDept[d] = ovDirectEmpty_(); });
  ((raw && raw.depts) || []).forEach(function (r) {
    const b = byDept[r.dept];
    if (!b) return;
    OV_OUTBOUND_PERIODS_.forEach(function (k) {
      const p = b[k];
      p.answered += Number(r['da_' + k]) || 0;
      p.missedFree += Number(r['dmf_' + k]) || 0;
      p.missedBusy += Number(r['dmb_' + k]) || 0;
      if (cov && pw[k] && pw[k].from >= cov) {
        const pa = Number(r['pda_' + k]) || 0, pm = Number(r['pdmf_' + k]) || 0;
        p.prior = { answered: pa, missedFree: pm, rate: ovDirectRate_(pa, pm) };
      }
    });
  });
  Object.keys(byDept).forEach(function (d) {
    OV_OUTBOUND_PERIODS_.forEach(function (k) {
      const p = byDept[d][k];
      p.rate = ovDirectRate_(p.answered, p.missedFree);
      p.partial = !!(cov && starts[k] < cov);
      // A covered prior window with no calls is a real zero, not "no data".
      if (!p.prior && cov && pw[k] && pw[k].from >= cov) p.prior = { answered: 0, missedFree: 0, rate: null };
    });
  });
  return { byDept: byDept, coverageStart: cov, through: (raw && raw.through) || null, priorWindows: pw };
}

/** Best-effort Neon read on the caller's connection; null when the read throws or returns nothing. */
function ovReadDirectByDept_(allDepts, w, latestDate, conn) {
  if (!conn) return null;
  try {
    const stmt = conn.createStatement();
    const priorWindows = ovOutboundPriorWindows_(w, latestDate);
    const rs = stmt.executeQuery(ovDirectSql_(w, latestDate, priorWindows));
    const json = rs.next() ? rs.getString('j') : null;
    rs.close(); stmt.close();
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'overviewDirect');
    if (!json) return null;
    return ovDirectShape_(JSON.parse(json), allDepts, w, latestDate, priorWindows);
  } catch (e) {
    Logger.log('Overview direct-line read failed (tiles render without it): ' + (e && e.message ? e.message : e));
    return null;
  }
}

/**
 * OVD-1: both tile lines on ONE Neon connection (one connect per Overview
 * compute, which the cached blob then serves). Each read fails on its own: a
 * broken direct read never costs the outbound line, or the reverse.
 */
// GCA-3: set when Neon is CONFIGURED and the tile-line read still came back
// short (unreachable, or either read failed). The blob is then correct to
// serve but missing its outbound / direct lines, and ovCacheOverview_ holds it
// for DEGRADED_CACHE_TTL_SECONDS instead of pinning it for 6 h after Neon is
// back. An install with no Neon never sets it (there is no line to wait for).
var OV_TILE_LINES_FAILED_ = false;
function ovTileLinesFailed_() { return OV_TILE_LINES_FAILED_ === true; }
function ovReadTileLines_(allDepts, deptsForAgent, w, latestDate) {
  const none = { outbound: null, direct: null };
  OV_TILE_LINES_FAILED_ = false;
  if (typeof getDashboardNeonConn_ !== 'function') return none;
  let configured = false;
  try { configured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST'); } catch (pe) { configured = false; }
  let conn = null;
  try {
    conn = getDashboardNeonConn_();
    if (!conn) { OV_TILE_LINES_FAILED_ = configured; return none; }
    const lines = { outbound: ovReadOutboundByDept_(allDepts, deptsForAgent, w, latestDate, conn),
                    direct: ovReadDirectByDept_(allDepts, w, latestDate, conn) };
    if (lines.outbound === null || lines.direct === null) OV_TILE_LINES_FAILED_ = configured;
    return lines;
  } catch (e) {
    Logger.log('Overview tile-line read failed: ' + (e && e.message ? e.message : e));
    OV_TILE_LINES_FAILED_ = configured;
    return none;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* closed */ } }
  }
}

/** CH-4: Overview stage -- tile order: top-level by latest rung, children after their parent, orphans surfaced. */
function ovOrderDepts_(allFormatted) {

  const topLevel = allFormatted
    .filter(function (d) { return !d.parent; })
    .sort(function (a, b) { return b.latest.rung - a.latest.rung; });
  const childrenByParent = {};
  allFormatted.forEach(function (d) {
    if (!d.parent) return;
    (childrenByParent[d.parent] = childrenByParent[d.parent] || []).push(d);
  });
  Object.keys(childrenByParent).forEach(function (parent) {
    childrenByParent[parent].sort(function (a, b) {
      return a.name.localeCompare(b.name);
    });
  });

  const depts = [];
  const flushed_ = {};
  topLevel.forEach(function (p) {
    depts.push(p);
    flushed_[p.name] = true;
    (childrenByParent[p.name] || []).forEach(function (c) { depts.push(c); });
  });
  // RPT-5: a dept whose configured parent isn't a RENDERED top-level dept
  // (parent is hidden via OVERVIEW_HIDDEN_DEPTS, a typo'd non-dept string
  // in the constant, or a constant-level cycle) used to vanish entirely --
  // excluded from topLevel (it has a parent) AND never flushed (its parent
  // isn't in topLevel). Surface such orphans as top-level tiles with a log
  // line so the misconfig is visible instead of silently hiding a dept.
  Object.keys(childrenByParent).forEach(function (parent) {
    if (flushed_[parent]) return;
    childrenByParent[parent].forEach(function (c) {
      Logger.log('getCompanyOverview: dept "%s" has parent "%s" which is not a rendered '
        + 'top-level dept (hidden / typo / cycle) -- rendering it as top-level instead.',
        c.name, parent);
      c.parent = null;   // don't claim a nesting the grid can't draw
      depts.push(c);
    });
  });
  return depts;
}

/** CH-4: Overview stage -- the admin-only company aggregate (stripped for non-admins, INV-39). */
function ovCompanyAggregate_(company, companyRosterUnion, w, companyQcdDaily) {
  const companyLatest = company.companyLatest, companyRecentlyActive = company.companyRecentlyActive,
    companyTrendByDate = company.companyTrendByDate, trendIsoLabels = w.trendIsoLabels,
    chartTrendIsoLabels = w.chartTrendIsoLabels;
  // Company-wide aggregate for latestDate. Total roster size is the
  // union of agent names across all non-hidden depts (companyRosterUnion,
  // built before the scan loop above; dedupes floaters who appear on
  // multiple rosters). The scan already gated company accumulation on
  // that same union, so the active / recently-active sets are inherently
  // scoped to the on-roster, non-hidden population that feeds rosterSize
  // -- the "X of Y agents active" caption can't exceed 100%, and the
  // numerator/denominator share one population. The filter below is a
  // belt-and-suspenders no-op kept for defensiveness.
  const activeAgentsFiltered = {};
  Object.keys(companyLatest.activeAgents).forEach(function (a) {
    if (companyRosterUnion[a]) activeAgentsFiltered[a] = true;
  });
  const recentlyActiveFiltered = {};
  Object.keys(companyRecentlyActive).forEach(function (a) {
    if (companyRosterUnion[a]) recentlyActiveFiltered[a] = true;
  });
  const cPct = answerRatePct_(companyLatest.answered, companyLatest.missed, companyLatest.rung);   // DD-2
  const cAtt = companyLatest.answered > 0
    ? companyLatest.att_sum / companyLatest.answered : 0;
  // Company trend series in the same shape as per-dept trend
  // (per-ISO-day % Answered, null on no-data days). Reused for the
  // aggregate tile's sparkline.
  const companyTrend = trendIsoLabels.map(function (iso) {
    const day = companyTrendByDate[iso];
    if (!day || answerRateDenom_(day.answered, day.missed, day.rung) <= 0) return null;
    return round1_(answerRatePct_(day.answered, day.missed, day.rung));
  });

  const companyAggregate = {
    rung:         companyLatest.rung,
    missed:       companyLatest.missed,
    answered:     companyLatest.answered,
    pct:          round1_(cPct),
    pctFormatted: cPct.toFixed(1) + '%',
    attFormatted: formatSecondsHms_(cAtt),
    // Both counts drawn from the same on-roster, non-hidden-dept
    // population that rosterSize uses, so the tile's "X of Y" caption
    // is internally consistent.
    activeAgents:        Object.keys(activeAgentsFiltered).length,
    recentlyActiveCount: Object.keys(recentlyActiveFiltered).length,
    rosterSize:          Object.keys(companyRosterUnion).length,
    trend:               companyTrend,
    // The chart's COMPANY reference line (owner request 2026-09-18), on the
    // 90-day chart axis, for the two PERCENTAGE metric views only -- a company
    // "answered calls" line would just be the visual sum of the dept lines,
    // while a company RATE is the thing no dept line can show you.
    //
    // Both are VOLUME-WEIGHTED, which is the whole point: a mean of dept
    // percentages would let a five-call queue swing the company number as hard
    // as CSR. `companyTrendByDate` already counts each (date, agent) row ONCE
    // regardless of how many rosters claim the agent, so the rate arm needs no
    // de-duplication of its own; the abandon arm is accumulated once per QCD
    // queue row (see computeQcdSnapshots_).
    //
    // Rides INSIDE companyAggregate deliberately: personalizeOverview_ deletes
    // that whole object for non-admins, so the INV-39 gate covers these two
    // without a new strip-list entry to forget.
    trendChart: chartTrendIsoLabels.map(function (iso) {
      const day = companyTrendByDate[iso];
      // DD-2: one formula, and a null (line break) when the denominator is 0 --
      // the same no-data rule every other series on this axis follows.
      return (day && answerRateDenom_(day.answered, day.missed, day.rung) > 0)
        ? round1_(answerRatePct_(day.answered, day.missed, day.rung)) : null;
    }),
    trendChartAbandonedPct: chartTrendIsoLabels.map(function (iso) {
      const q = companyQcdDaily[iso];
      return (q && q.totalCalls > 0) ? round1_((q.abandoned / q.totalCalls) * 100) : null;
    }),
    // MD2 (owner 2026-11-20): the company avg-answer-time line is ADMIN-ONLY.
    // It is deliberately NOT named in personalizeOverview_'s companyTrendLine
    // allowlist, so a manager's payload never carries it.
    trendChartAvgAnswerSec: chartTrendIsoLabels.map(function (iso) { return ovAvgAnswerSec_(companyQcdDaily[iso]); }),
  };
  return companyAggregate;
}

/** CH-4: Overview stage -- the shared-blob cache put, skipped for every degraded shape. */
function ovCacheOverview_(cache, ovCacheKey, result, dqeRows, depts) {
  if (typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_()) {
    // R8-C4: config read errored -> QCD snapshots / parent map may be
    // constant-only this request; don't pin the shared blob for the TTL.
    Logger.log('getCompanyOverview: Dept Config read errored -- skipping cache put.');
  } else if (typeof qcdSnapshotReadFailed_ === 'function' && qcdSnapshotReadFailed_()) {
    // D-5: the QCD snapshot read threw and the payload carries a partial /
    // empty snapshot map -- serve it, never pin it.
    Logger.log('getCompanyOverview: QCD snapshot read errored -- skipping cache put (degraded QCD must not pin).');
  } else if (dqeRows.length === 0) {
    // L2 (the B-3 argument, ported from getOverviewChartTrend): latestDate is
    // non-null here (the null case early-returns above), so the read window
    // contains that date's rows by construction -- an EMPTY dqeRows is the
    // OUTAGE shape (Neon unusable AND the sheet read failed/empty/trimmed),
    // not a legitimate quiet window. Caching it pinned an all-zero Overview
    // (every tile 0/0, null trends) for EVERY viewer for the 6h TTL.
    Logger.log('getCompanyOverview: empty DQE read despite a known latest date -- '
      + 'skipping cache put (outage empty must not pin).');
  } else {
    // F6: MEASURE the blob. CacheService caps a value at ~100 KB, and when the
    // put fails this endpoint degrades to a full recompute (a 90-day DQE read +
    // QCD scans) on EVERY request from EVERY viewer, including each open
    // dashboard's 5-minute auto-refresh -- a silent performance cliff whose only
    // symptom was a log line nobody greps for. Measured 2026-07: ~27 KB at 14
    // depts (~1.9 KB/dept), so the cap is ~50+ depts away -- this is a tripwire,
    // not a live risk. Logging the size on every put also means the trend is
    // visible in the Executions panel BEFORE it becomes a cliff.
    const json = JSON.stringify(result);
    if (json.length >= OVERVIEW_CACHE_WARN_BYTES) {
      Logger.log('CompanyOverview: cached blob is %s bytes (%s%% of the ~%s cap, %s depts) '
        + '-- approaching the CacheService limit; past it every request recomputes. '
        + 'Split a field out to its own key (the getOverviewChartTrend precedent).',
        json.length, Math.round(json.length / OVERVIEW_CACHE_MAX_BYTES * 100),
        OVERVIEW_CACHE_MAX_BYTES, depts.length);
    }
    // GCA-3: a blob missing its Neon tile lines is held briefly, never pinned.
    const ovTtl = ovTileLinesFailed_() ? DEGRADED_CACHE_TTL_SECONDS : REPORT_CACHE_TTL_SECONDS;
    if (ovTtl !== REPORT_CACHE_TTL_SECONDS) {
      Logger.log('getCompanyOverview: the outbound / direct tile-line read failed -- cached for ' + ovTtl
        + ' s, not the 6 h tier, so the lines return soon after Neon does.');
    }
    try { cache.put(ovCacheKey, json, ovTtl); if (typeof noteReportCache_ === 'function') noteReportCache_('write'); }   // DL-9
    catch (e) {
      Logger.log('CompanyOverview cache put FAILED at %s bytes (%s depts): %s '
        + '-- the Overview is now UNCACHED: every request pays the full compute. '
        + 'This is the ~%s-byte CacheService cap if the size is near it.',
        json.length, depts.length, e, OVERVIEW_CACHE_MAX_BYTES);
    }
  }
}

/**
 * On-demand YTD chart series for the Overview chart-range slider's YTD button.
 * Returns ONLY the per-dept trend series (answered % + abandoned count/%) over
 * the year-to-date window -- NOT the full Overview payload -- so the big YTD
 * series never rides the shared companyOverview blob (100KB cap). Cached
 * separately with a size guard. Visible to any signed-in user (the Overview
 * dept lines are, too). All depts (no admin-only fields), so no personalize.
 *
 *  -> { available, latestDate, trendIsoLabels, trendLabels,
 *       depts: [{ name, parent, trend, trendAnswered, trendAbandoned,
 *                 trendAbandonedPct }] }
 */
function getOverviewChartTrend(req) {
  const realUser = resolveUser_(Session.getActiveUser().getEmail());
  assertManagerOrAdmin_(realUser);   // Phase A: all-dept surface, no dept pin below
  // UI-3: honor view-as exactly as getCompanyOverview does. The client always
  // sent `viewAsDept`, and this endpoint ignored it -- so an admin previewing
  // a manager still got the admin-only Company line. Only ever NARROWS (a
  // synthetic manager); non-admins and unknown depts keep their real role.
  // The cache is shared and the strip runs on serve, so no key change.
  let user = realUser;
  const viewAsDept = req && String(req.viewAsDept || '').trim();
  if (realUser.role === 'admin' && viewAsDept
      && getAllDepartments_().indexOf(viewAsDept) !== -1) {
    user = { email: realUser.email, role: 'manager', department: viewAsDept, departments: [viewAsDept] };
  }

  const latestDate = getLatestDataDate();
  if (!latestDate) return { available: false };

  const cache = CacheService.getScriptCache();
  const tag = (typeof readSourceCacheTag_ === 'function') ? readSourceCacheTag_() : 'sheet-sheet';
  // #81: + the exception-day tag ('' while there is none; this key embeds the
  // date instead of reportFreshnessTag_, so it rides here explicitly).
  const cacheKey = OVERVIEW_CHART_TREND_CACHE_PREFIX + ':' + latestDate + ((typeof exceptionDaysTag_ === 'function') ? exceptionDaysTag_() : '') + ':' + tag + ':' + ((typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off')
                 + ':' + ((typeof answerRateCacheTag_ === 'function') ? answerRateCacheTag_() : 'rf-rung')   // DD-2
                 // DL-5: + every dept's roster -- each dept line is its roster's
                 // agents, and a roster edit does not move latestDate.
                 + ':' + ((typeof rosterAllDeptsHash_ === 'function') ? rosterAllDeptsHash_() : 'na')
                 // F4: + the latest QCD date -- the abandoned series and the
                 // company abandoned line are queue data (the DATA-6 anchor).
                 + ':q' + ((typeof qcdFreshnessTag_ === 'function') ? qcdFreshnessTag_() : 'na');
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const hit = JSON.parse(cached);
      logReportUsage_('overviewChartYtd', '(all)', realUser, true);   // B-8
      return ovStripChartTrend_(hit, user);
    } catch (e) { /* recompute */ }
  }

  const ss = openSpreadsheet_();
  const ssTZ = ss.getSpreadsheetTimeZone();
  const latestDateObj = parseIsoNoon_(latestDate);
  const ytdStartIso = Utilities.formatDate(new Date(latestDateObj.getFullYear(), 0, 1), TZ, 'yyyy-MM-dd');
  const labels = ovWeekdayIsoLabels_(ytdStartIso, latestDate);
  const displayLabels = ovTrendDisplayLabels_(labels);

  // Roster attribution (agent -> dept[]), same as getCompanyOverview.
  const allDepts = getAllDepartments_();
  const overviewParentMap = getOverviewParentMap_();
  const deptsForAgent = {};
  allDepts.forEach(function (d) {
    getRosterForDepartment_(d).names.forEach(function (n) {
      (deptsForAgent[n] = deptsForAgent[n] || []).push(d);
    });
  });

  // DQE read [ytdStart, latest] -> per-dept per-day {rung, answered}.
  let dqeRows;
  const dqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  if (dqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function') {
    dqeRows = neonFetchDqeRows_(ytdStartIso, latestDate);
    if (typeof neonDqeRowsUsable_ === 'function' && !neonDqeRowsUsable_(dqeRows)) {
      dqeRows = (typeof sheetFetchDqeRows_ === 'function') ? sheetFetchDqeRows_(ytdStartIso, latestDate) : [];
    }
  } else {
    dqeRows = (typeof sheetFetchDqeRows_ === 'function') ? sheetFetchDqeRows_(ytdStartIso, latestDate) : [];
  }
  // #81: all-department exception days leave the shared rows (the company
  // line); a dept-scoped one leaves that dept's line in queueSplitNarrowedCopy_.
  if (typeof applyExceptionDays_ === 'function') applyExceptionDays_(dqeRows, null);
  const deptDaily = {};
  // Queue-split adoption: per-dept narrowing over the SHARED row array, so
  // the YTD chart agrees with the tiles and the dept table (clone-per-dept
  // via queueSplitNarrowedCopy_; off = same rows, no clones).
  // NUM-4: with the tile's own fail-open verdict (its 30-day span), so a
  // dept's year line and its tile are narrowed, or not, together.
  const tileVerdictFromIso = ovWindows_(latestDate).trendStartIso;
  allDepts.forEach(function (d) {
    deptDaily[d] = {};
    let deptRows = [];
    for (let i = 0; i < dqeRows.length; i++) {
      const r = dqeRows[i];
      if (!r.dateIso || r.dateIso < ytdStartIso || !r.agent) continue;
      const owners = deptsForAgent[r.agent];
      if (!owners || owners.indexOf(d) === -1) continue;
      deptRows.push(r);
    }
    deptRows = queueSplitNarrowedCopy_(deptRows, d, { verdictFromIso: tileVerdictFromIso,
      evidenceSpan: { from: ytdStartIso, to: '9999-12-31' } }).rows;   // QSV-1: every roster row of the read
    const cd = deptDaily[d];
    deptRows.forEach(function (r) {
      const iso = r.dateIso;
      let day = cd[iso];
      if (!day) { day = { rung: 0, answered: 0, missed: 0 }; cd[iso] = day; }   // DD-2
      day.rung += Number(r.totalRung) || 0;
      day.answered += Number(r.totalAnswered) || 0;
      day.missed += Number(r.totalMissed) || 0;
    });
  });

  // QCD per-day (abandoned) over the YTD window (reuses the snapshot's `daily`).
  const qcdSnaps = computeQcdSnapshots_(allDepts, ytdStartIso, ssTZ);

  // The chart's COMPANY reference line over the YTD window. Accumulated in its
  // OWN pass so each (date, agent) row counts ONCE -- summing `deptDaily`
  // would double-count every agent who sits on two rosters. Read from the
  // UN-narrowed rows on purpose: the company figure stays all-queue under
  // QUEUE_SPLIT_SCOPE=dept, matching the hero, while the dept lines narrow.
  const companyDailyYtd = {};
  for (let ci = 0; ci < dqeRows.length; ci++) {
    const cr = dqeRows[ci];
    if (!cr.dateIso || cr.dateIso < ytdStartIso || !cr.agent) continue;
    const cOwners = deptsForAgent[cr.agent];
    if (!cOwners || !cOwners.some(ovDeptVisibleForCompany_)) continue;
    let cDay = companyDailyYtd[cr.dateIso];
    if (!cDay) { cDay = { rung: 0, answered: 0, missed: 0 }; companyDailyYtd[cr.dateIso] = cDay; }
    cDay.rung     += Number(cr.totalRung)     || 0;
    cDay.answered += Number(cr.totalAnswered) || 0;
    cDay.missed   += Number(cr.totalMissed)   || 0;
  }
  const companyQcdYtd = qcdSnaps._companyDaily || {};

  const depts = allDepts
    .filter(function (d) { return OVERVIEW_HIDDEN_DEPTS.indexOf(d) === -1; })
    .map(function (d) {
      const snap = qcdSnaps[d] || null;
      const series = ovDeptChartSeries_(labels, deptDaily[d], (snap && snap.daily) || {});
      return { name: d, parent: overviewParentMap[d] || null,
               trend: series.trend, trendAnswered: series.trendAnswered,
               trendAbandoned: series.trendAbandoned, trendAbandonedPct: series.trendAbandonedPct,
               trendAvgAnswerSec: series.trendAvgAnswerSec };   // MD2
    });

  const data = {
    available: true, latestDate: latestDate,
    trendIsoLabels: labels, trendLabels: displayLabels, depts: depts,
    exceptionDays: ovExceptionDays_(labels[0], latestDate),   // #81 (absent when none)
    // The LINE series reach managers too since Step 2 #6 (2026-10-16), by the
    // allowlist in ovStripChartTrend_ below -- the same
    // compute-once / personalize-post-cache split personalizeOverview_ uses,
    // so one warmed blob serves both roles.
    company: {
      trend: labels.map(function (iso) {
        const day = companyDailyYtd[iso];
        return (day && answerRateDenom_(day.answered, day.missed, day.rung) > 0)
          ? round1_(answerRatePct_(day.answered, day.missed, day.rung)) : null;
      }),
      trendAbandonedPct: labels.map(function (iso) {
        const q = companyQcdYtd[iso];
        return (q && q.totalCalls > 0) ? round1_((q.abandoned / q.totalCalls) * 100) : null;
      }),
      // MD2: ADMIN-ONLY -- not in ovStripChartTrend_'s allowlist.
      trendAvgAnswerSec: labels.map(function (iso) { return ovAvgAnswerSec_(companyQcdYtd[iso]); }),
    },
  };
  const json = JSON.stringify(data);
  // B-3: the R8-C1/R8-C4 cache-put discipline the sibling endpoints follow.
  // (a) A Dept Config read error this execution means the QCD queue maps fed
  // to computeQcdSnapshots_ may be constant-only -- don't pin that for the
  // TTL (mirrors getCompanyOverview's guard above). (b) latestDate is
  // non-null, so the YTD window contains at least that date's rows by
  // construction -- an EMPTY dqeRows here is the outage shape (Neon
  // unusable AND the sheet read failed/empty), not a legitimate quiet
  // window; caching it would serve an all-null trend to every viewer for
  // the TTL (6h since R24) with no meta flag distinguishing it from real data.
  const configDegraded = (typeof deptConfigReadFailed_ === 'function') && deptConfigReadFailed_();
  const qcdDegraded = (typeof qcdSnapshotReadFailed_ === 'function') && qcdSnapshotReadFailed_();   // D-5
  const outageEmpty = dqeRows.length === 0;
  if (configDegraded || qcdDegraded || outageEmpty) {
    Logger.log('overviewChartTrend: skipping cache put (%s) -- degraded payload must not pin.',
      configDegraded ? 'Dept Config read errored' : (qcdDegraded ? 'QCD snapshot read errored' : 'empty DQE read despite a known latest date'));
    logReportUsage_('overviewChartYtd', '(all)', realUser, false);   // B-8
    return ovStripChartTrend_(data, user);
  }
  // Size guard: skip caching an oversized blob (CacheService ~100KB cap) rather
  // than silently failing the put; the YTD fetch is on-demand + rare, so an
  // uncached recompute is acceptable on a very large install.
  if (json.length <= 92000) {
    try { cache.put(cacheKey, json, REPORT_CACHE_TTL_SECONDS); }
    catch (e) { Logger.log('overviewChartTrend cache put failed: %s', e); }
  } else {
    // GCA-8: said, not silent -- past this size every YTD request recomputes.
    Logger.log('overviewChartTrend: payload is ' + json.length + ' bytes, over the 92000-byte cache guard -- '
      + 'NOT cached; every YTD chart request recomputes until it shrinks.');
  }
  logReportUsage_('overviewChartYtd', '(all)', realUser, false);   // B-8
  return ovStripChartTrend_(data, user);
}

/**
 * INV-39 for the YTD chart payload: the company reference line is admin-only,
 * exactly as `companyAggregate` is on the main Overview, and this endpoint is
 * manager-or-admin with a SHARED cache -- so the strip happens on serve, never
 * on compute. Fails CLOSED: anything but a resolved admin loses the field.
 */
function ovStripChartTrend_(payload, user) {
  if (!payload || !payload.company) return payload;
  if (user && user.role === 'admin') return payload;
  // Step 2 #6 (owner ruling 2026-10-16): non-admins keep the Company LINE --
  // the two chart series, by ALLOWLIST, so a field added to `company` later
  // stays admin-only until it is named here. Everything else still goes.
  const out = JSON.parse(JSON.stringify(payload));
  const c = out.company || {};
  out.company = {
    trend: Array.isArray(c.trend) ? c.trend : [],
    trendAbandonedPct: Array.isArray(c.trendAbandonedPct) ? c.trendAbandonedPct : [],
  };
  return out;
}

/**
 * Scans the most recent Pipeline Health entries for the latest
 * `success` row whose step participates in DQE freshness
 * (`buildDQE`, `processIntegratedHistory:DQE`, `bulkBackfill:DQE` --
 * per INV-44). Returns a small summary describing when that row
 * landed and whether the gap to "now" exceeds OVERVIEW_PIPELINE_STALE_HOURS.
 *
 * Best-effort: any failure (missing sheet, parse error, etc.)
 * returns null so the Overview still renders. Admin-only on serve
 * via personalizeOverview_.
 */
function computeOverviewPipelineFreshness_() {
  try {
    const rows = readPipelineHealth_(OVERVIEW_PIPELINE_FRESHNESS_SCAN_ROWS);   // LM1: widened from 40
    if (!rows || !rows.length) return null;
    const dqeSteps = {
      'buildDQE':                       true,
      'processIntegratedHistory:DQE':   true,
      'bulkBackfill:DQE':               true,
    };
    let latestTs = null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.status !== 'success') continue;
      if (!dqeSteps[r.step]) continue;
      // F5: a rows:0 "success" (a no-op build -- date already in history, or
      // no new data) is NOT evidence that fresh DQE data landed. Require a
      // positive row count so a no-op re-import can't reset the staleness clock.
      if (!(Number(r.rows) > 0)) continue;
      // B2/ENG-13 (broad-scan 2026-10-12): a build of an OLD date -- a bulk
      // backfill, or a Manual Export of a historical day -- is not fresh data
      // landing. It used to reset the clock, so the banner went green while the
      // daily ingest was dead (and the header pill, which reads the latest DQE
      // date, stayed amber). Count a row only when the date it built (its note)
      // is within OVERVIEW_FRESH_BUILD_MAX_LAG_DAYS_ of when it ran; a note
      // with no date keeps the old behaviour.
      if (!ovPipelineRowIsFreshBuild_(r)) continue;
      // r.timestamp is 'yyyy-MM-dd HH:mm' in script TZ; parse via
      // Utilities to honor that TZ instead of letting Date treat it
      // as local-machine time.
      const ts = parsePipelineHealthTimestamp_(r.timestamp);
      if (!ts) continue;
      if (!latestTs || ts.getTime() > latestTs.getTime()) latestTs = ts;
    }
    if (!latestTs) {
      return {
        latestTimestamp: null,
        latestStep:      null,
        hoursSinceFresh: null,
        isStale:         true,
      };
    }
    return ovFreshnessAt_(latestTs, Date.now());
  } catch (e) {
    Logger.log('computeOverviewPipelineFreshness_ failed: %s', e);
    return null;
  }
}

// B2/ENG-13: how far behind its run a DQE build's date may be and still count
// as fresh ingest -- a Monday build of Friday is 3 days, a post-holiday build 4;
// a backfill is weeks or months.
var OVERVIEW_FRESH_BUILD_MAX_LAG_DAYS_ = 5;
var OV_MONTHS_ = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

/**
 * PURE (B2/ENG-13). The ISO date a DQE Pipeline Health row BUILT, from its
 * note: `callDate=M/D/YYYY` (buildDQE) or a leading `Date.toDateString()`
 * (`Mon Sep 21 2026`, the integrated + bulk paths). null when absent.
 */
function ovPipelineNoteDateIso_(notes) {
  var n = String(notes || '');
  var pad = function (x) { return (x < 10 ? '0' : '') + x; };
  var m = /callDate=(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(n);
  if (m) return m[3] + '-' + pad(+m[1]) + '-' + pad(+m[2]);
  m = /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}) (\d{4})/.exec(n);
  if (m) return m[3] + '-' + pad(OV_MONTHS_[m[1]]) + '-' + pad(+m[2]);
  return null;
}

/** PURE (B2/ENG-13). False only when the row names a built date too far behind its own timestamp. */
function ovPipelineRowIsFreshBuild_(r) {
  var built = ovPipelineNoteDateIso_(r && r.notes);
  var ran = String((r && r.timestamp) || '').slice(0, 10);
  if (!built || !/^\d{4}-\d{2}-\d{2}$/.test(ran)) return true;
  var days = (Date.UTC(+ran.slice(0, 4), +ran.slice(5, 7) - 1, +ran.slice(8, 10))
            - Date.UTC(+built.slice(0, 4), +built.slice(5, 7) - 1, +built.slice(8, 10))) / 86400000;
  return days <= OVERVIEW_FRESH_BUILD_MAX_LAG_DAYS_;
}

/** The freshness verdict for a latest-DQE-build instant, measured at nowMs. */
function ovFreshnessAt_(latestTs, nowMs) {
  const hoursSinceFresh = (nowMs - latestTs.getTime()) / 3600000;
  // Weekend/holiday credit (OPS-7 parity): 24h allowance per non-business
  // day in the gap, so Friday's build does not read as stale on Monday
  // morning. IngestWatchdog.gs has always applied this to the SAME
  // threshold; this banner and the header pill did not, so both false-warned
  // every Monday on current data. Reuses the watchdog's helper (one Apps
  // Script global scope); typeof-guarded like every other cross-file call.
  const nonBusinessCredit = (typeof ingestWatchdogNonBusinessCredit_ === 'function')
    ? ingestWatchdogNonBusinessCredit_(hoursSinceFresh) : 0;
  return {
    latestTimestamp: Utilities.formatDate(latestTs, TZ, 'yyyy-MM-dd HH:mm'),
    hoursSinceFresh: Math.round(hoursSinceFresh * 10) / 10,
    isStale:         (hoursSinceFresh - nonBusinessCredit) > OVERVIEW_PIPELINE_STALE_HOURS,
  };
}

/**
 * DATA-7 (broad-scan 2026-09-23): re-age the cached freshness verdict at
 * SERVE time. The Overview blob lives up to 6 h under a key anchored on the
 * latest DQE DATE -- which is exactly what does NOT move when the pipeline
 * stops -- so a blob cached while fresh kept `isStale:false` for the rest of
 * its TTL and the banner stayed silent through the first hours of an outage.
 * Recomputed from the stored timestamp: no sheet read, a fresh object (the
 * cached blob is never mutated). A null timestamp (no DQE build found) was
 * already stale and stays so.
 */
function ovReageFreshness_(pf, nowMs) {
  if (!pf || !pf.latestTimestamp) return pf;
  try {
    const ts = parsePipelineHealthTimestamp_(pf.latestTimestamp);
    return ts ? ovFreshnessAt_(ts, nowMs || Date.now()) : pf;
  } catch (e) { return pf; }
}

function parsePipelineHealthTimestamp_(s) {
  // 'yyyy-MM-dd HH:mm' -> Date in script TZ. Use a manual parse so
  // we don't depend on the JS engine treating the string as local.
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(s || '');
  if (!m) return null;
  const iso = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':00';
  // Interpret the wall-clock values in the script TZ via
  // Utilities.parseDate, which resolves the correct offset (incl. DST)
  // for the given date -- we don't roll our own offset math or rely on
  // the JS engine treating the bare string as local.
  try {
    return Utilities.parseDate(iso, TZ, "yyyy-MM-dd'T'HH:mm:ss");
  } catch (e) {
    return null;
  }
}

/**
 * Counts orphan agent names whose lastSeen date in DQE Historical
 * Data is within OVERVIEW_ORPHAN_NAG_DAYS of today. Reuses
 * computeOrphans_ (OrphanFix.gs) for the underlying scan -- safe to
 * call from here because computeOrphans_ has no admin assertion
 * (it's gated by its public caller getOrphanFixInit, which does).
 *
 * Best-effort: returns null on failure so a slow scan or missing
 * sheet doesn't block Overview rendering. Admin-only on serve via
 * personalizeOverview_.
 */
function computeOverviewOrphanNag_(rosterNames) {
  try {
    const orphans = computeOrphans_(rosterNames ? { rosterNames: rosterNames } : undefined);
    if (!orphans || !orphans.length) {
      return { activeCount: 0, totalCount: 0, unlistedCount: 0, sampleNames: [] };
    }
    const cutoff = new Date(Date.now() - OVERVIEW_ORPHAN_NAG_DAYS * 86400000);
    const cutoffIso = Utilities.formatDate(cutoff, TZ, 'yyyy-MM-dd');
    const active = orphans.filter(function (o) {
      return o.lastSeen && o.lastSeen >= cutoffIso;
    });
    return {
      activeCount: active.length,
      totalCount:  orphans.length,
      // DCA-7: how many of the active ones are known only from an extension
      // no roster lists -- the banner words those apart (many are simply
      // staff the roster does not track, until marked "Not an agent").
      unlistedCount: active.filter(function (o) { return o.directUnlisted && !o.rows; }).length,
      // Surface up to 3 names so the banner can be specific without
      // wrapping. Sorted by row count desc so the highest-impact
      // orphans show first.
      sampleNames: active
        .slice()
        // DCA-6: a direct-line-only person has no DQE rows; rank by both.
        .sort(function (a, b) { return (b.rows + (b.directCalls || 0)) - (a.rows + (a.directCalls || 0)); })
        .slice(0, 3)
        .map(function (o) { return o.name; }),
    };
  } catch (e) {
    Logger.log('computeOverviewOrphanNag_ failed: %s', e);
    return null;
  }
}

/**
 * Admin-only Overview nag (F onboarding): QCD queues SEEN in the data but
 * mapped to NO department -- their calls never surface in any dept's QCD
 * report until an admin assigns them in Dept Config. Reuses the real
 * discovery (`discoverQueues_` -> the 180-day QCD scan + the effective
 * per-dept map), so it invents no mapping. Best-effort (null on any error);
 * stripped for non-admins by personalizeOverview_. Returns up to 3 sample
 * queue names (busiest first -- discoverQueues_ already sorts unmapped-first
 * then by rows).
 */
function computeOverviewUnmappedQcd_() {
  try {
    const discovered = discoverQueues_(getAllDepartments_());
    const unmapped = (discovered || []).filter(function (q) { return !q.mappedTo; });
    return {
      count:       unmapped.length,
      sampleNames: unmapped.slice(0, 3).map(function (q) { return q.queue; }),
    };
  } catch (e) {
    Logger.log('computeOverviewUnmappedQcd_ failed: %s', e);
    return null;
  }
}

/**
 * Personalize a cached Overview blob for a specific viewer. Strips
 * the admin-only companyAggregate field for non-admins and stamps
 * the viewer's role + dept onto the response.
 *
 * Deep-clones via JSON round-trip so any future personalize step
 * that mutates nested fields (e.g. `out.depts[i].foo = bar`) can't
 * leak into the cached blob or into another viewer's response.
 * Payload is small (~14 depts plus light metadata), so the
 * round-trip cost is negligible.
 */
function personalizeOverview_(blob, user) {
  let out;
  try {
    out = JSON.parse(JSON.stringify(blob || {}));
  } catch (e) {
    // Cached blob unexpectedly contains a non-serializable value
    // (should be impossible for this plain-data blob). FAIL CLOSED:
    // do NOT fall back to a shallow copy. The non-admin strip below
    // mutates nested dept objects (`delete d.wow.driver`), and a
    // shallow copy shares those nested references with the cached
    // blob -- so the strip would leak across viewers and corrupt the
    // shared cache. Admins see everything anyway, so a shallow copy is
    // safe for them; non-admins get a minimal driver-free view rather
    // than risk the leak.
    Logger.log('personalizeOverview_ deep clone failed: %s', e);
    if (user.role === 'admin') {
      out = {};
      for (const k in blob) {
        if (Object.prototype.hasOwnProperty.call(blob, k)) out[k] = blob[k];
      }
      out.viewerRole = user.role;
      out.viewerDept = user.department || null;
      if (out.pipelineFreshness) out.pipelineFreshness = ovReageFreshness_(out.pipelineFreshness);
      return out;
    }
    return {
      latestDate:     (blob && blob.latestDate) || null,
      trendIsoLabels: (blob && blob.trendIsoLabels) || [],
      trendLabels:    (blob && blob.trendLabels) || [],
      depts:          [],
      viewerRole:     user.role,
      viewerDept:     user.department || null,
    };
  }
  if (user.role === 'admin' && out.pipelineFreshness) {
    out.pipelineFreshness = ovReageFreshness_(out.pipelineFreshness);   // DATA-7
  }
  if (user.role !== 'admin') {
    // Step 2 #6 (owner ruling 2026-10-16): managers get the Company TREND LINE
    // -- the two chart series and nothing else -- so the Overview chart can
    // open with Company + their own dept highlighted. The aggregate FIGURES
    // (rung / answered / rates / tiles) in companyAggregate stay admin-only.
    // An ALLOWLIST copy, never a pass-through: a field added to
    // companyAggregate later stays stripped until it is named here.
    const caLine = out.companyAggregate;
    delete out.companyAggregate;
    if (caLine && (Array.isArray(caLine.trendChart) || Array.isArray(caLine.trendChartAbandonedPct))) {
      out.companyTrendLine = {
        trendChart: Array.isArray(caLine.trendChart) ? caLine.trendChart : [],
        trendChartAbandonedPct: Array.isArray(caLine.trendChartAbandonedPct) ? caLine.trendChartAbandonedPct : [],
      };
    }
    delete out.pipelineFreshness;
    delete out.orphanNag;
    delete out.unmappedQcd;
    // Batch E2: the tiles' outbound line follows the Outbound report's release
    // switch (6c, RELEASED 2026-12-02: managers keep it). FAIL CLOSED: OutboundReport.gs absent = still gated.
    // RP-1 (#99): and while the admin has outbound reporting paused -- the
    // tile then shows its "under construction" row (script-3-overview).
    if (typeof OUTBOUND_VETTING_GATE_ === 'undefined' || OUTBOUND_VETTING_GATE_
        || (typeof reportPausedFor_ === 'function' && reportPausedFor_('outbound', user))) {
      delete out.outboundCoverageStart;
      if (Array.isArray(out.depts)) out.depts.forEach(function (d) { if (d) delete d.outbound; });
      delete out.outboundPriorWindows;   // Batch F1
    }
    // OVD-1: the tiles' direct-line answer rate is admin-only and has NO release
    // switch -- unlike the Direct Calls report itself, released 2026-12-14
    // (Operator State #98). Every non-admin loses it.
    delete out.directCoverageStart;
    delete out.directThrough;
    delete out.directPriorWindows;
    if (Array.isArray(out.depts)) out.depts.forEach(function (d) { if (d) delete d.direct; });
    // INV-48: managers see the WoW "driver" (a named individual agent +
    // delta) only for their OWN dept; admins see drivers for all depts.
    // The dept aggregate tiles stay cross-dept-visible by design, but the
    // per-agent attribution is stripped from other depts' tiles so a
    // manager can't see which named individual drove another team's shift.
    // #1: an all-departments manager sees every dept's data, so it keeps all
    // drivers (only single-dept managers are restricted here).
    // Tier C: a multi-dept manager keeps drivers for ALL their assigned depts.
    // `departments` is a one-element list for single-dept managers, so this is
    // unchanged for them.
    if (Array.isArray(out.depts) && !user.allDepts) {
      var mine = (user.departments && user.departments.length) ? user.departments : (user.department ? [user.department] : []);
      out.depts.forEach(function (d) {
        if (d && d.wow && d.wow.driver && mine.indexOf(d.name) === -1) {
          delete d.wow.driver;
        }
      });
    }
  }
  out.viewerRole = user.role;
  out.viewerDept = user.department || null;
  out.viewerAllDepts = !!user.allDepts;
  return out;
}

/**
 * Week-over-week delta on % Answered. Compares the 7-day window
 * ending on latestDate against the 7 days immediately preceding it.
 * Returns null if either window has no rung activity (insufficient
 * data to compute a delta).
 *
 * When the WoW delta is "notable" (|deltaPct| >= WOW_DRIVER_THRESHOLD),
 * also attaches a `driver` field describing the single agent whose
 * activity change most explains the dept's shift. The driver is
 * narrative-only: see computeWowDriver_ for the selection rule.
 */
const WOW_DRIVER_THRESHOLD = 1.5;   // percentage points
// Minimum net-calls a candidate agent must explain (the driver `score`:
// answered-delta minus missed-delta, or the inverse on a drop) before the
// "what changed" driver surfaces. Stops trivial one-/two-call wiggles
// ("Agent X +1 call") from cluttering the Overview queue cards / digest.
const WOW_DRIVER_MIN_DELTA = 5;     // net calls

function computeWowDelta_(stats, latestDate) {
  const latestObj = parseIsoNoon_(latestDate);
  const curIsoSet  = {};
  const prevIsoSet = {};
  const cur  = { rung: 0, answered: 0, missed: 0 };   // DD-2
  const prev = { rung: 0, answered: 0, missed: 0 };
  for (let i = 0; i < 7; i++) {
    const isoCur = Utilities.formatDate(
      new Date(latestObj.getTime() - i * 86400000), TZ, 'yyyy-MM-dd');
    const isoPrev = Utilities.formatDate(
      new Date(latestObj.getTime() - (i + 7) * 86400000), TZ, 'yyyy-MM-dd');
    curIsoSet[isoCur]   = true;
    prevIsoSet[isoPrev] = true;
    const dC = stats.trendByDate[isoCur];
    if (dC) { cur.rung += dC.rung; cur.answered += dC.answered; cur.missed += (dC.missed || 0); }
    const dP = stats.trendByDate[isoPrev];
    if (dP) { prev.rung += dP.rung; prev.answered += dP.answered; prev.missed += (dP.missed || 0); }
  }
  if (cur.rung === 0 || prev.rung === 0) return null;
  const curPct  = answerRatePct_(cur.answered,  cur.missed,  cur.rung);    // DD-2
  const prevPct = answerRatePct_(prev.answered, prev.missed, prev.rung);
  const deltaPct = curPct - prevPct;
  const out = {
    curPct:   round1_(curPct),
    prevPct:  round1_(prevPct),
    deltaPct: round1_(deltaPct),
  };
  if (Math.abs(deltaPct) >= WOW_DRIVER_THRESHOLD) {
    const driver = computeWowDriver_(stats, curIsoSet, prevIsoSet, deltaPct);
    if (driver) out.driver = driver;
  }
  return out;
}

/**
 * Picks the agent whose net activity change most "explains" the
 * dept's WoW shift. Score per agent:
 *   if dept WoW is positive (answer-rate went UP):
 *     score = (cur.answered - prev.answered) - (cur.missed - prev.missed)
 *   if dept WoW is negative:
 *     score = (cur.missed - prev.missed) - (cur.answered - prev.answered)
 *
 * I.e. when the dept is improving we surface the biggest answered-
 * delta (positive contributor); when regressing we surface the
 * biggest missed-delta (biggest contributor to the slide). The
 * agent with the largest score is the driver.
 *
 * Returns null if no agent meets a minimum activity bar (need at
 * least 3 events in EITHER window to avoid one-call outliers) AND a
 * minimum net contribution (score >= WOW_DRIVER_MIN_DELTA) so a
 * trivial "+1 call" change never surfaces as the driver.
 */
function computeWowDriver_(stats, curIsoSet, prevIsoSet, deltaPct) {
  const isPositive = deltaPct > 0;
  let bestAgent = null;
  let bestScore = 0;
  let bestData  = null;
  Object.keys(stats.agentTrendByDate).forEach(function (agent) {
    const buckets = stats.agentTrendByDate[agent];
    const cur  = { answered: 0, missed: 0, total: 0 };
    const prev = { answered: 0, missed: 0, total: 0 };
    Object.keys(buckets).forEach(function (iso) {
      const b = buckets[iso];
      if (curIsoSet[iso]) {
        cur.answered += b.answered; cur.missed += b.missed;
        cur.total    += b.answered + b.missed;
      } else if (prevIsoSet[iso]) {
        prev.answered += b.answered; prev.missed += b.missed;
        prev.total    += b.answered + b.missed;
      }
    });
    if (cur.total < 3 && prev.total < 3) return;   // too quiet to attribute
    const ansDelta = cur.answered - prev.answered;
    const missDelta = cur.missed  - prev.missed;
    const score = isPositive ? (ansDelta - missDelta) : (missDelta - ansDelta);
    if (score > bestScore) {
      bestScore = score;
      bestAgent = agent;
      bestData = {
        answeredDelta: ansDelta,
        missedDelta:   missDelta,
        curAnswered:   cur.answered,
        curMissed:     cur.missed,
        prevAnswered:  prev.answered,
        prevMissed:    prev.missed,
      };
    }
  });
  // Require a meaningful net contribution (WOW_DRIVER_MIN_DELTA), not just
  // any positive score, so a +1/+2-call agent never surfaces as the driver.
  if (!bestAgent || bestScore < WOW_DRIVER_MIN_DELTA) return null;
  // Pick the narrative based on which delta dominates. RPT-7: the
  // dominance check runs on BOTH directions -- an improving dept whose
  // driver score came from a missed-call DROP (answered flat) now reads
  // "missed N fewer calls" instead of "answered +0". On the positive
  // side the missed delta must actually be a drop (a dominant missed
  // INCREASE on a net-positive score still narrates via answered);
  // ties fall back to 'answered' on both sides.
  const useMissedNarrative =
    Math.abs(bestData.missedDelta) > Math.abs(bestData.answeredDelta)
    && (isPositive ? bestData.missedDelta < 0 : true);
  return {
    agent:    bestAgent,
    metric:   useMissedNarrative ? 'missed' : 'answered',
    delta:    useMissedNarrative ? bestData.missedDelta : bestData.answeredDelta,
    cur:      useMissedNarrative ? bestData.curMissed   : bestData.curAnswered,
    prev:     useMissedNarrative ? bestData.prevMissed  : bestData.prevAnswered,
    positive: isPositive,
  };
}

/**
 * Reads the Alert Log and returns a set { dept: true } of depts that
 * triggered a "sent" alert on `latestDate`. Read window is the last
 * 200 log rows -- comfortably wider than any single day's worth of
 * dept alerts. Safe no-op if the Alert Log sheet is missing.
 */
/**
 * Reads QCD Historical Data and returns one snapshot per dept,
 * aggregated across the dept's mapped queues. Two parts per dept:
 *   - Latest day's totals (sum across the dept's queues for the
 *     most recent date that has Total Calls rows for any of them).
 *   - Month-to-date violations count (sum across the dept's
 *     queues, from the 1st of the current month through latest).
 *
 * QCD col D holds raw A_Q_* queue names (not dept names), so we
 * route through DEPT_QCD_QUEUES from Config.gs. Depts that aren't
 * in the mapping return absent (no Overview QCD caption).
 *
 * Safe no-op if the sheet is missing.
 */
function computeQcdSnapshots_(allDepts, sinceIso, ssTZ, opts) {
  const out = {};
  // QD-2 (owner 2026-10-20): `opts.periodFromIso` (the YTD start) widens the
  // read so each dept also gets a per-queue, per-day map back to that date
  // (`queueDaily`), from which the tile builds its queue figures for the card
  // period. Every existing field keeps its own window and meaning.
  const periodFromIso = (opts && opts.periodFromIso) || '';
  try {
    // R-1: source-aware read (readQcdGrid_, QCDReport.gs) so the Overview
    // QCD chips honor QCD_READ_SOURCE. The existing row filter below keeps
    // only rows >= min(sinceIso, mtdStart), so a Neon window of exactly
    // [min(sinceIso, mtdStart), today] is equivalent to the old whole-sheet
    // scan; the sheet path still reads the whole sheet (unchanged, and now
    // memo-shared with the other QCD readers).
    // D-1: month start + today are script-TZ CALENDAR strings (mtdStartIso_,
    // QCDReport.gs) -- a script-midnight instant formatted in the sheet's
    // zone read as the previous month's last day during US DST.
    const _readTo = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    const _mtdStartWin = mtdStartIso_(_readTo);
    let _readFrom = (sinceIso && sinceIso < _mtdStartWin) ? sinceIso : _mtdStartWin;
    if (periodFromIso && periodFromIso < _readFrom) _readFrom = periodFromIso;   // QD-2
    let grid = (typeof readQcdGrid_ === 'function') ? readQcdGrid_(_readFrom, _readTo) : null;
    if (!grid || grid.missing || grid.empty) {
      if (typeof qcdFlagEmptyIfOutage_ === 'function') qcdFlagEmptyIfOutage_('computeQcdSnapshots_');   // DATA-4
      return out;
    }

    const tz = ssTZ || TZ;
    // QO-1 (broad-scan 2026-10-01): "MTD" is month-to-date through the LATEST
    // QCD DATE in the data, not through today -- the D-8 rule My Department and
    // the emails already follow. Anchored on today, the 1st of every month
    // showed the previous month's latest day beside a green "0 viol MTD".
    // The latest date's month can start before the read window (the 1st, with
    // a 30-day chart window), so re-read from that month's 1st when it does;
    // on the sheet path readQcdGrid_ is the memoized whole sheet, so this is free.
    let qcdLatestIso = '';
    for (let li = 0; li < grid.values.length; li++) {
      const lr = grid.values[li];
      if (String(lr[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim() !== 'Total Calls') continue;
      const ld = rowDateIso_(lr[QCD_HISTORICAL_COLS.DATE - 1], tz);
      if (ld && ld <= _readTo && ld > qcdLatestIso) qcdLatestIso = ld;
    }
    const mtdStart = qcdLatestIso ? mtdStartIso_(qcdLatestIso) : _mtdStartWin;
    if (mtdStart < _readFrom) {
      const wider = readQcdGrid_(mtdStart, _readTo);
      if (wider && !wider.missing && !wider.empty) grid = wider;
    }

    // Build queue -> [depts] lookup from each dept's effective DIRECT
    // queue list (Dept Config sheet overriding the DEPT_QCD_QUEUES
    // constant; see DeptConfig.gs). A queue normally belongs to exactly
    // one dept, but if a queue is (mis)configured into two depts' lists
    // we attribute its rows to BOTH -- matching the per-dept QCD report,
    // which counts a queue for every dept that lists it -- rather than
    // first-write-wins silently dropping the queue from the second
    // dept's Overview tile.
    const queueToDepts = {};
    allDepts.forEach(function (d) {
      getDeptQcdQueues_(d).forEach(function (q) {
        if (!queueToDepts[q]) queueToDepts[q] = [];
        queueToDepts[q].push(d);
      });
    });
    // NOTE (sub-queue separation, v15): each dept's snapshot uses its
    // DIRECT queue list only. The former second pass that overwrote a
    // parent's snapshot with the child-expanded rollup was removed --
    // children render their own nested tiles with their own QCD chips,
    // so the rollup double-displayed the child's numbers on the parent
    // tile. The QCD Report's "Include sub-queues" toggle is now the
    // place to see the combined view.

    const values = grid.values;
    // MD2: the H:MM:SS avg-answer cell is read from the DISPLAY grid (INV-02),
    // which both read sources fill and the exception filter keeps aligned.
    const displays = grid.displays || null;

    // First pass: track the latest date per dept (so we can grab
    // the right "latest day" totals in a second pass).
    const latestDateByDept = {};   // dept -> isoDate
    // Month-to-date cutoff (`mtdStart`, above): the 1st of the latest QCD
    // date's month (QO-1) -- a script-TZ calendar string (D-1; see
    // mtdStartIso_), NOT a script-midnight instant formatted in `tz`, which is
    // the SPREADSHEET's zone and read a day early Mar-Nov.

    // Single pass accumulating both latestDay and MTD violations.
    const acc = {};   // dept -> { latestDay: {date, total, abandoned, violations}, mtdViolations }
    const companyQcdDaily = {};   // iso -> { totalCalls, abandoned, aaSum, aaN }, once per queue row
    for (let i = 0; i < values.length; i++) {
      const r = values[i];
      const source = String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim();
      if (source !== 'Total Calls') continue;
      const queue = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
      const depts = queueToDepts[queue];
      if (!depts || !depts.length) continue;
      const dateIso = rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], tz);
      if (!dateIso) continue;
      // F-14: keep a row if it's inside the snapshot window OR inside the
      // current month. The old single `< sinceIso` filter ran BEFORE the
      // MTD accumulation, so in months longer than the window (e.g. day 31
      // of a 31-day month) the 1st's violations silently dropped from the
      // "X viol MTD" chip while the QCD modal's full-scan MTD kept them.
      // MTD-only rows are OLDER than every in-window row, so they cannot
      // perturb the latest-day max-date tracking below.
      if (dateIso < sinceIso && dateIso < mtdStart && !(periodFromIso && dateIso >= periodFromIso)) continue;

      const totalCalls = Number(r[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1]) || 0;
      const abandoned  = Number(r[QCD_HISTORICAL_COLS.ABANDONED   - 1]) || 0;
      const violations = Number(r[QCD_HISTORICAL_COLS.VIOLATIONS  - 1]) || 0;
      // MD2: the answered-weighted avg-answer pair (RPT-8: a row counts only
      // when it has both an average and answered calls).
      const totalAnswered = Number(r[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
      const avgAnswerSec = (displays && displays[i])
        ? (parseHmsDisplay_(displays[i][QCD_HISTORICAL_COLS.AVG_ANSWER - 1]) || 0) : 0;
      const aaSum = (avgAnswerSec > 0 && totalAnswered > 0) ? avgAnswerSec * totalAnswered : 0;
      const aaN   = aaSum > 0 ? totalAnswered : 0;

      // COMPANY per-day QCD, accumulated ONCE PER QUEUE ROW -- deliberately
      // OUTSIDE the per-dept fan-out below. Summing the per-dept `daily` maps
      // would double-count twice over: a queue (mis)configured into two depts
      // is attributed to both, and a parent's QCD rolls up its sub-queues'
      // queues. Per queue-row there is no such thing. Hidden depts are
      // excluded to match the DQE company aggregate, which is scoped to the
      // non-hidden on-roster union.
      if (dateIso >= sinceIso && depts.some(ovDeptVisibleForCompany_)) {
        let cq = companyQcdDaily[dateIso];
        if (!cq) { cq = { totalCalls: 0, abandoned: 0, aaSum: 0, aaN: 0 }; companyQcdDaily[dateIso] = cq; }
        cq.totalCalls += totalCalls;
        cq.abandoned  += abandoned;
        cq.aaSum += aaSum; cq.aaN += aaN;   // MD2
      }

      depts.forEach(function (dept) {
        let a = acc[dept];
        if (!a) {
          a = {
            latestDate:      '',
            latestTotal:     0,
            latestAbandoned: 0,
            latestViolations: 0,
            mtdViolations:   0,
            perQueue:        {},   // queue -> { totalCalls, abandoned, violations }
            daily:           {},   // iso -> { totalCalls, abandoned, aaSum, aaN } (window rows, summed across queues) -- feeds the Overview chart's Abandoned + avg-answer metrics
            queueDaily:      {},   // QD-2: queue -> iso -> [total, abandoned, violations], rows >= periodFromIso
          };
          acc[dept] = a;
        }

        // MTD violations: rows from the 1st of the latest QCD date's month
        // through that date (QO-1) contribute.
        if (dateIso >= mtdStart && (!qcdLatestIso || dateIso <= qcdLatestIso)) a.mtdViolations += violations;

        // QD-2: the per-queue day map the card-period queue figures are summed from.
        if (periodFromIso && dateIso >= periodFromIso) {
          var qd = a.queueDaily[queue] || (a.queueDaily[queue] = {});
          var qdd = qd[dateIso] || (qd[dateIso] = [0, 0, 0]);
          qdd[0] += totalCalls; qdd[1] += abandoned; qdd[2] += violations;
        }

        // Per-day (in-window) abandoned series for the Overview trend chart's
        // Abandoned calls / Abandoned % metric views. Only window rows
        // (>= sinceIso) count -- MTD-only older rows are excluded from the axis.
        if (dateIso >= sinceIso) {
          var dday = a.daily[dateIso];
          if (!dday) { dday = { totalCalls: 0, abandoned: 0, aaSum: 0, aaN: 0 }; a.daily[dateIso] = dday; }
          dday.totalCalls += totalCalls;
          dday.abandoned  += abandoned;
          dday.aaSum += aaSum; dday.aaN += aaN;   // MD2
        }

        // Latest-day totals: accumulate across queues for the latest
        // date we've seen. If we see a newer date, reset.
        if (dateIso > a.latestDate) {
          a.latestDate = dateIso;
          a.latestTotal = totalCalls;
          a.latestAbandoned = abandoned;
          a.latestViolations = violations;
          a.perQueue = {};
          a.perQueue[queue] = { totalCalls: totalCalls, abandoned: abandoned, violations: violations };
        } else if (dateIso === a.latestDate) {
          a.latestTotal     += totalCalls;
          a.latestAbandoned += abandoned;
          a.latestViolations += violations;
          var pq = a.perQueue[queue];
          if (!pq) { pq = { totalCalls: 0, abandoned: 0, violations: 0 }; a.perQueue[queue] = pq; }
          pq.totalCalls += totalCalls;
          pq.abandoned  += abandoned;
          pq.violations += violations;
        }
      });
    }

    Object.keys(acc).forEach(function (dept) {
      const a = acc[dept];
      if (!a.latestDate) return;
      const pct = a.latestTotal > 0 ? (a.latestAbandoned / a.latestTotal) * 100 : 0;
      var perQueueOut = [];
      Object.keys(a.perQueue).forEach(function (qName) {
        var pq = a.perQueue[qName];
        var qPct = pq.totalCalls > 0 ? (pq.abandoned / pq.totalCalls) * 100 : 0;
        perQueueOut.push({
          queue: qName,
          totalCalls: pq.totalCalls,
          abandoned: pq.abandoned,
          abandonedPct: round1_(qPct),
          abandonedPctStr: qPct.toFixed(2) + '%',
          violations: pq.violations,
        });
      });
      out[dept] = {
        date:             a.latestDate,
        totalCalls:       a.latestTotal,
        abandoned:        a.latestAbandoned,
        abandonedPct:     round1_(pct),
        abandonedPctStr:  pct.toFixed(2) + '%',
        violations:       a.latestViolations,
        violationsMtd:    a.mtdViolations,
        perQueue:         perQueueOut,
        daily:            a.daily,   // consumed by formatDept -> trendAbandoned/Pct; stripped before the tile-chip payload ships
        queueDaily:       a.queueDaily,   // QD-2: consumed by ovQcdPeriods_; stripped before the payload ships
      };
    });
    // The company-wide per-day map, under a `_`-prefixed key so it cannot
    // collide with a dept name (the `records._unparsedDropped` precedent).
    // Every caller looks this object up BY DEPT NAME -- nothing iterates its
    // keys -- so an extra key is safe.
    out._companyDaily = companyQcdDaily;
    // DATA-4: no dept got a snapshot (a trimmed fallback sheet reads as rows
    // outside the window) -- flag it when this execution fell back from Neon.
    if (!Object.keys(out).some(function (k) { return k !== '_companyDaily'; })
        && typeof qcdFlagEmptyIfOutage_ === 'function') {
      qcdFlagEmptyIfOutage_('computeQcdSnapshots_');
    }

  } catch (e) {
    // D-5: mark the execution so the Overview / trend puts skip (see QCDReport.gs).
    if (typeof noteQcdSnapshotReadFailed_ === 'function') noteQcdSnapshotReadFailed_('computeQcdSnapshots_', e);
    else Logger.log('computeQcdSnapshots_ failed: %s', e);
  }
  return out;
}

function computeAlertedDeptsForDate_(latestDate, ssTZ) {
  if (typeof readAlertLog_ !== 'function') return {};
  let log;
  try { log = readAlertLog_(200); } catch (e) { return {}; }
  if (!log || !log.length) return {};
  const tz = ssTZ || TZ;
  const set = {};
  for (let i = 0; i < log.length; i++) {
    const e = log[i];
    if (!e.triggered) continue;
    if (String(e.status || '').toLowerCase() !== 'sent') continue;
    const iso = rowDateIso_(e.dateChecked, tz);
    if (iso === latestDate) set[String(e.department || '').trim()] = true;
  }
  return set;
}

function parseIsoNoon_(iso) {
  const p = iso.split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);
}

/**
 * R11-C0 diagnostic (editor-run, admin-gated, READ-ONLY): why do specific
 * dates render as a GAP on the Overview chart while the parity gate is
 * clean? Both sources verifiably hold the 2026-05-06..26 rows, so the loss
 * must be inside the chart pipeline's own per-row filters. This replays
 * them over OV_PROBE_FROM..OV_PROBE_TO (Script Properties; defaults to the
 * May range) using the ACTIVE read source and logs, per date:
 *   rows fetched | sentinel-skipped | roster-UNMATCHED (with sample names)
 *   | attributed rung total
 * A date whose rows all land in "roster-unmatched" pins the gap on the
 * agent-name -> roster join (INV-04 exact match) and the sample names show
 * exactly which spellings to fix (Outlier Fix / alias). A date with rows
 * but attributed rung 0 pins it on zeroed count columns instead.
 */
function probeOverviewChartDates() {
  assertAdmin_();
  const props = PropertiesService.getScriptProperties();
  const from = props.getProperty('OV_PROBE_FROM') || '2026-05-06';
  const to   = props.getProperty('OV_PROBE_TO')   || '2026-05-26';
  let rows = null, source = 'sheet';
  if (typeof getDqeReadSource_ === 'function' && getDqeReadSource_() === 'neon') {
    rows = neonFetchDqeRows_(from, to);
    source = 'neon';
    if (!(rows && (rows.length || rows._neonReachable))) { rows = null; }
  }
  if (!rows) { rows = sheetFetchDqeRows_(from, to); source = source === 'neon' ? 'neon->sheet-fallback' : 'sheet'; }
  Logger.log('=== probeOverviewChartDates %s..%s | source=%s | rows=%s ===', from, to, source, rows.length);

  const allDepts = getAllDepartments_();
  const deptsForAgent = {};
  allDepts.forEach(function (d) {
    getRosterForDepartment_(d).names.forEach(function (name) {
      if (!deptsForAgent[name]) deptsForAgent[name] = [];
      deptsForAgent[name].push(d);
    });
  });

  const byDate = {};
  rows.forEach(function (r) {
    const iso = r.dateIso;
    if (!iso) return;
    const b = byDate[iso] || (byDate[iso] = { rows: 0, sentinel: 0, unmatched: 0, rung: 0, samples: {} });
    b.rows++;
    const agent = r.agent;
    if (!agent || /^A_Q_/.test(agent) || agent === 'Backup CSR') { b.sentinel++; return; }
    if (!deptsForAgent[agent] || !deptsForAgent[agent].length) {
      b.unmatched++;
      if (Object.keys(b.samples).length < 3) b.samples[agent] = true;
      return;
    }
    b.rung += Number(r.totalRung) || 0;
  });
  Object.keys(byDate).sort().forEach(function (iso) {
    const b = byDate[iso];
    Logger.log('%s | rows=%s sentinel=%s roster-unmatched=%s attributedRung=%s%s',
      iso, b.rows, b.sentinel, b.unmatched, b.rung,
      Object.keys(b.samples).length ? ' | unmatched samples: ' + Object.keys(b.samples).join(', ') : '');
  });
  const isoSet = {};
  rows.forEach(function (r) { if (r.dateIso) isoSet[r.dateIso] = true; });
  Logger.log('Dates with NO rows at all in %s..%s: %s', from, to,
    (function () {
      const missing = [];
      const cur = new Date(Number(from.slice(0,4)), Number(from.slice(5,7)) - 1, Number(from.slice(8,10)), 12);
      const end  = new Date(Number(to.slice(0,4)), Number(to.slice(5,7)) - 1, Number(to.slice(8,10)), 12);
      while (cur <= end) {
        const iso = Utilities.formatDate(cur, TZ, 'yyyy-MM-dd');
        const dow = cur.getDay();
        if (dow !== 0 && dow !== 6 && !isoSet[iso]) missing.push(iso);
        cur.setDate(cur.getDate() + 1);
      }
      return missing.length ? missing.join(', ') : '(none)';
    })());
}

/**
 * AA-1 follow-up (editor-run, admin-gated, READ-ONLY): the Overview chart's
 * "Avg Answer Time" per department per date, computed FRESH by the chart's own
 * code (computeQcdSnapshots_ -> ovAvgAnswerSec_) on the active QCD read source,
 * so the 6 h report cache is never involved. Use it after re-importing dates
 * to confirm their Avg Answer came back before the cache turns over. Range =
 * OV_PROBE_FROM..OV_PROBE_TO (the probeOverviewChartDates properties); unset,
 * the 60 days ending yesterday. A date with calls whose every department
 * reads "--" or "0:00" is still BROKEN on the chart: QCD Historical col J holds
 * 0 or a non-time value there (AA-1) -- re-import it (Operator State #56).
 * "0:00" counts too: a bare day fraction (e.g. "0.000174") parses as a fraction
 * of a SECOND, so the chart plots zero rather than a gap, and no real queue
 * answers in under half a second across every department.
 */
function probeOverviewAvgAnswer() {
  assertAdmin_();
  const props = PropertiesService.getScriptProperties();
  const today = new Date();
  const dayIso = function (offsetDays) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offsetDays, 12);
    return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
  };
  const from = props.getProperty('OV_PROBE_FROM') || dayIso(-60);
  const to   = props.getProperty('OV_PROBE_TO')   || dayIso(-1);
  const ssTZ  = openSpreadsheet_().getSpreadsheetTimeZone();
  const depts = getAllDepartments_();
  const snaps = computeQcdSnapshots_(depts, from, ssTZ);
  const source = (typeof getQcdReadSource_ === 'function') ? getQcdReadSource_() : 'sheet';
  Logger.log('=== probeOverviewAvgAnswer %s..%s | source=%s ===', from, to, source);

  const dateSet = {};
  depts.forEach(function (d) {
    Object.keys((snaps[d] && snaps[d].daily) || {}).forEach(function (iso) {
      if (iso >= from && iso <= to) dateSet[iso] = true;
    });
  });
  const dates = Object.keys(dateSet).sort();
  if (!dates.length) { Logger.log('No queue data in %s..%s.', from, to); return { from: from, to: to, source: source, gaps: [] }; }

  const fmt = function (sec) {
    return sec === null ? '--' : Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  };
  const gaps = [];
  dates.forEach(function (iso) {
    const parts = [];
    let withCalls = 0, blank = 0;
    depts.forEach(function (d) {
      const q = snaps[d] && snaps[d].daily && snaps[d].daily[iso];
      if (!q || !(Number(q.totalCalls) > 0)) return;   // no calls: nothing to plot
      withCalls++;
      const aa = ovAvgAnswerSec_(q);
      if (aa === null || aa === 0) blank++;   // "0:00" = a bare day fraction read as seconds
      parts.push(d + ' ' + fmt(aa));
    });
    const gap = withCalls > 0 && blank === withCalls;
    if (gap) gaps.push(iso);
    Logger.log('%s%s | %s', iso, gap ? '  [NO AVG ANSWER]' : '', parts.join(' | '));
  });
  Logger.log(gaps.length
    ? 'Dates with calls but NO real Avg Answer (blank or 0:00) in any department (' + gaps.length + '): ' + gaps.join(', ')
    : 'Every date with calls has an Avg Answer value.');
  return { from: from, to: to, source: source, gaps: gaps };
}
