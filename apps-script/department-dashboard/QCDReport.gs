/**
 * QCD (Queue Call Detail) Report -- server-side data.
 *
 * Reads the `QCD Historical Data` sheet (one row per dept-name-like
 * callQueue value, per callSource, per day; written by
 * cdr-import/autoImport.js's processIntegratedHistory). Surfaces:
 *
 *   - Dept-level KPI tiles (Total Calls, Answered, Abandoned, Avg
 *     Wait, Violations) aggregated over the selected range from
 *     rows where callSource === 'Total Calls'.
 *   - Per-source breakdown table (one row per callSource: CSR,
 *     Ad-campaign, New Call Menu, Non-CSR (internal), and the
 *     Total Calls roll-up row) nested under the dept aggregate.
 *   - 12-month trend chart (monthly buckets) over the same trend
 *     window the Individual / Performance Reports use.
 *
 * RETIRED AS A STANDALONE REPORT (QCD->Insights consolidation): the
 * QCD tab/modal and its endpoints (getQcdReport / getQcdReportInit /
 * sendQcdReportEmail, cache prefix `qcd:`) were deleted; the Insights
 * report's Queue health section is the replacement (a data-superset --
 * same computeQcdReport_ underneath). `#/report/qcd` deep-links now
 * land on Insights.
 *
 * Still served from this file:
 *   getQcdAllDepartments({ from, to }) -- the company-wide flat daily
 *     report (any signed-in manager/admin), cache `qcdAll:`.
 *   computeQcdReport_ / queuesForDept_ / qcdSubQueueTags_ /
 *     computeMtdViolations_ -- consumed by Insights Queue health,
 *     the Overview tile snapshots (CompanyOverview.gs), and the My
 *     Department snapshot (Data.gs).
 *
 * IMPORTANT: QCD Historical Data's `callQueue` column (col D) carries
 * raw queue names like "A_Q_CustomerSuccess", "A_Q_Sales", "Backup CSR"
 * -- NOT dashboard dept names. To filter QCD rows for a dashboard dept,
 * read the effective list via DeptConfig.gs::getDeptQcdQueues_(dept) (or
 * queuesForDept_ below for the sub-queue rollup) -- NEVER index the
 * Config.gs::DEPT_QCD_QUEUES constant, which is only the seed default
 * beneath the admin-authored Dept Config sheet (INV-54). A dept with no
 * effective queues renders a "No queues mapped" hint (DOC-12).
 */


// All-departments daily report (4b): manager+admin, company-wide flat
// queue table reproducing the legacy emailed "Daily Call Queue Report"
// PDF. Cached per (from, to) under its own prefix so it doesn't collide
// with the per-dept qcd: keys. Bump on any aggregation-shape change.
// v2: queue rows gain bySource (per-call-source breakdown) + violationDates
//     for the expandable per-queue detail in the all-dept report.
// v3: (#3) sub-queue nesting -- `parent` per dept + raw longestWaitSec /
//     avgAnswerSec per queue (so the client computes a combined section
//     total) -- plus roll-up queues (Intake / Backup CSR) excluded as
//     double-counts.
// v4: merge bump -- two branches shipped different shapes under v3
//     (F-36: double-mapped queues counted once in the grand total; #3:
//     sub-queue nesting w/ parent + raw longestWaitSec/avgAnswerSec +
//     roll-up exclusions). The merged payload carries BOTH; the 6h TTL
//     makes a stale-shape blob too sticky to risk.
const QCD_ALLDEPT_CACHE_PREFIX = 'qcdAll:v6';   // v6: the mtd verdict block (MTD vs full prior month)

// #3: queues excluded from the all-dept Daily Call Queue Report because their
// calls are ALREADY counted within another queue (Intake / Backup CSR roll
// into A_Q_CustomerSuccess), so listing them separately double-counts. Matched
// case-insensitively against the QCD Call Queue name. Scoped to this report
// only (the per-dept QCD modal / Insights are unchanged).
const QCD_ALLDEPT_EXCLUDE_QUEUES = ['A_Q_Intake', 'Backup CSR'];

// Source filter: only the "Total Calls" callSource row carries the
// daily aggregate we want; other callSource values are sub-counts
// (CSR / Ad-campaign / etc. -- routing origin breakdowns) that
// would double-count if summed alongside Total Calls. Pin here so
// label-sheet drift doesn't change behavior.
const QCD_TOTAL_CALLS_SOURCE = 'Total Calls';

// All-dept report TTL: 6h (CacheService's max) -- the same figure the
// per-dept REPORT_CACHE_TTL_SECONDS tier has used since R24 (it was 30 min
// when this was written), kept as its own constant. QCD data lands once per day (morning ingest),
// so a warmed yesterday-blob can legitimately serve all day; the trade-off
// is that a rare mid-day force re-import's corrections can lag here up to
// 6h. Paired with the CacheWarm qcdAll warm
// (CacheWarm.gs), which only fires once QCD data for yesterday exists.
const QCD_ALLDEPT_CACHE_TTL_SECONDS = 21600;

/**
 * Returns the list of queue names that belong to `dept`, from the
 * effective per-dept map (getDeptQcdQueues_: the Dept Config sheet over
 * the DEPT_QCD_QUEUES seed, INV-54). When `dept` is a top-level parent
 * per the effective parent map (getOverviewParentMap_), the
 * result also includes every child dept's queues -- so viewing
 * Sales picks up PAP's queues, Power picks up PAK's, CSR picks
 * up Spanish's. Order: parent first, children in parent-map
 * iteration order.
 *
 * Returns [] for unmapped depts (caller renders an empty report
 * with a "No queues mapped" hint).
 *
 * Used by QCDReport.gs (the modal), CompanyOverview.gs's tile
 * snapshot, AND Data.gs's My Department snapshot -- so all three
 * QCD surfaces share the same rollup behavior.
 */
function queuesForDept_(dept, opts) {
  const includeChildren = !(opts && opts.includeChildren === false);
  const seen = {};
  const out = [];
  const add = function (q) {
    if (q && !seen[q]) { seen[q] = true; out.push(q); }
  };
  // Effective queue lists + parent map route through DeptConfig.gs so
  // the admin-authored Dept Config sheet (when present) overrides the
  // DEPT_QCD_QUEUES / OVERVIEW_PARENT_OF constants without a redeploy.
  // Falls straight through to the constants when no sheet row exists.
  getDeptQcdQueues_(dept).forEach(add);

  // Sub-queue rollup: append any child whose parent === this dept.
  // opts.includeChildren=false returns the dept's OWN queues only --
  // the QCD report's "Include sub-queues" toggle and the Overview's
  // parent tiles (children render their own tiles) use it; default
  // unchanged so every existing caller keeps INV-51 rollup semantics.
  if (includeChildren) {
    const parentMap = getOverviewParentMap_();
    Object.keys(parentMap).forEach(function (childDept) {
      if (parentMap[childDept] !== dept) return;
      getDeptQcdQueues_(childDept).forEach(add);
    });
  }
  return out;
}

/** True when at least one dept's Overview parent === dept. */
function deptHasSubQueues_(dept) {
  const parentMap = getOverviewParentMap_();
  return Object.keys(parentMap).some(function (child) { return parentMap[child] === dept; });
}

/**
 * D-1: the ONE month-start resolver for every "current month" figure. Today's
 * date in the SCRIPT TZ as a calendar string, first-of-month. Takes an optional
 * pre-formatted todayIso so callers that already formatted `now` reuse it.
 * Never build a `new Date(y, m, 1)` and format it in another zone (D-1).
 */
function mtdStartIso_(todayIso) {
  const t = todayIso || Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  return String(t).slice(0, 7) + '-01';
}

/**
 * Month-to-date violations count for the dept (sum across its
 * mapped queues, including sub-queue rollup). Used for the
 * "Violations (current month)" KPI tile.
 */
function computeMtdViolations_(dept, values, ssTZ, qOpts, dates, anchorIso) {
  const queues = queuesForDept_(dept, qOpts);
  if (queues.length === 0) return 0;
  const queueSet = {};
  queues.forEach(function (q) { queueSet[q] = true; });
  const tz = ssTZ || TZ;
  // D-1 (broad-scan 2026-09-17): the month start is a CALENDAR string derived
  // from today's date in the SCRIPT TZ -- never `new Date(y, m, 1)` (a
  // script-TZ midnight instant) formatted in the SPREADSHEET TZ. Chicago is
  // CDT (UTC-5) March-November while Mexico City is UTC-6 year-round, so
  // that instant formatted in the sheet's zone read as the LAST day of the
  // previous month and every MTD figure on the sheet path included it. The
  // read-side twin of the R46 write-side rule; `tz` still resolves the ROW
  // dates (a Date cell renders in the spreadsheet's zone). Pinned by
  // overview-qcd-snapshot.test.js (D-1).
  // D-8: `anchorIso` (the window end, when it is in the past) bounds BOTH
  // ends: the month is the anchor's, and days after the anchor are excluded.
  const mtdStart = mtdStartIso_(anchorIso);
  const mtdEnd = anchorIso || null;
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    const source = String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim();
    if (source !== QCD_TOTAL_CALLS_SOURCE) continue;
    const q = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
    if (!queueSet[q]) continue;
    const dateIso = dates ? dates[i] : rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], tz);
    if (!dateIso || dateIso < mtdStart) continue;
    if (mtdEnd && dateIso > mtdEnd) continue;   // D-8
    total += Number(r[QCD_HISTORICAL_COLS.VIOLATIONS - 1]) || 0;
  }
  return total;
}

/**
 * All-departments daily queue report (4b) -- manager+admin, company-wide
 * (opened to managers by owner decision; assertManagerOrAdmin_ below).
 *
 * Reproduces the legacy emailed "Daily Call Queue Report" PDF: one flat
 * table across EVERY mapped department, each dept's own queues listed
 * with Total / Answered / Abandoned / Abandoned % / Longest / Avg ans /
 * Violations, plus a per-dept subtotal and a company grand-total row.
 * Surfaced on the Overview page with CSV + print.
 *
 * Scope: each dept's OWN queues only (queuesForDept_ includeChildren=false)
 * so a child sub-queue appears under its own dept exactly once and there's
 * no parent+child double count. A queue double-mapped across two depts'
 * effective queue lists (the M2 case) intentionally appears under both -- this is
 * a flat per-queue listing, not a de-duped rollup.
 *
 * Everything here is RANGE-scoped (unlike the per-dept report's MTD
 * violations tile) so the flat table is internally consistent: dept
 * subtotals and the grand total are summed from the range-scoped
 * queueBreakdown rows. Depts with zero activity in the range are omitted.
 *
 * getQcdAllDepartments({ from, to, includeExceptionDays? }) -> { meta, dateLabel, depts:[{dept,
 *   totals, queues:[...]}], grandTotals }
 */
function getQcdAllDepartments(req) {
  // Company-wide view, opened to managers (owner decision): any signed-in
  // manager/admin may read it. It's a read-only company snapshot with no
  // per-dept scoping (every manager sees every dept), so the only gate is
  // "not an unmapped visitor". (Was assertAdmin_.)
  const _user = resolveUser_(Session.getActiveUser().getEmail());
  assertManagerOrAdmin_(_user);   // Phase A: every-dept snapshot, no dept pin

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) {
    throw new Error('from/to must be YYYY-MM-DD.');
  }
  if (from > to) throw new Error('from must be on or before to.');
  assertReportRangeCap_(from, to);   // SEC-1
  // FO-261-13 (#81): an admin may include exception days, as on every other
  // report. The cache key already carries exceptionDaysTag_(), whose 'i'
  // marks the included form, so the two never share a blob. The subscriber
  // email reaches qcdAllDeptCachedData_ without this, so it always leaves them out.
  setExceptionIncludeFromReq_(req);

  const tRpc = Date.now();
  const res = qcdAllDeptCachedData_(from, to);
  // RPT-10: the INV-01 telemetry carve-out. 'ALL' because the report has no
  // dept dimension. Logged here (the RPC boundary) with the real cacheHit.
  logReportUsage_('qcdAllDept', 'ALL', _user, res.cacheHit);
  Logger.log('[qcdAll] rpc user=' + (_user && _user.email) + ' window=' + from + '..' + to
    + ' cacheHit=' + res.cacheHit + ' totalMs=' + (Date.now() - tRpc));
  return res.data;
}

/**
 * The cache-checked all-departments QCD compute, shared by the RPC
 * (getQcdAllDepartments) AND the automated email (QueueReportEmail.gs's
 * preview + trigger sends). Batch 1 item 2: the email path used to call the
 * pure computeQcdAllDepartments_ directly, so an admin "Send me a preview"
 * paid the full cold compute (~minutes) even when the web report had just
 * warmed the exact (from,to) blob. Routing both through this helper means the
 * preview reuses the 6h-TTL qcdAll cache -- and, conversely, a preview warms
 * it for the next web open. Returns { data, cacheHit }; NO auth / usage log
 * (those stay with the RPC so a trigger-context send has no Session to feed).
 */
function qcdAllDeptCachedData_(from, to, opts) {
  opts = opts || {};
  const cache = CacheService.getScriptCache();
  // CORE-3 pattern: suffix the (6h-TTL) all-dept key with the active QCD read
  // source so flipping QCD_READ_SOURCE can't serve a cross-source blob for the
  // TTL. (The shorter-TTL report caches that embed QCD -- insights/summary/
  // companyOverview, 6 h -- are parity-gated and self-heal within the TTL.)
  const qcdSrc = (typeof getQcdReadSource_ === 'function') ? getQcdReadSource_() : 'sheet';
  // D-1 / O-1: the key is ANCHORED on the latest QCD date (the S3 stale-morning
  // contract every other 6h key meets via reportFreshnessTag_ -- but that tag
  // is the latest DQE date, the wrong source for a QCD-only report). Without
  // it, any request for yesterday made BEFORE the import landed (an admin
  // preview at 6:15, the modal's pre-load, a manager picking "yesterday")
  // pinned `{depts:[]}` for 6h, and the 06:30 trigger -- whose readiness gate
  // reads the SHEET, not this cache -- mailed every subscriber an empty
  // report and marked the day sent. The anchor mints a new key the moment the
  // import lands; the empty-payload put guard below closes the same-anchor
  // window (Neon lagging the sheet under QCD_READ_SOURCE=neon).
  const tAnchor = Date.now();
  const anchor = qcdAllFreshnessAnchor_();
  const anchorMs = Date.now() - tAnchor;
  // #81: + the exception-day tag ('' while there is none) -- readQcdGrid_
  // leaves those days out, so an edit to the list must re-key the report.
  const cacheKey = QCD_ALLDEPT_CACHE_PREFIX + ':' + from + ':' + to + ':' + qcdSrc + ':' + anchor
    + ((typeof exceptionDaysTag_ === 'function') ? exceptionDaysTag_() : '');
  // opts.fresh (the admin preview): skip the cache READ so the admin verifies
  // a freshly computed report, but still WARM the key for the next web open.
  const tGet = Date.now();
  const cached = opts.fresh ? null : cache.get(cacheKey);
  const getMs = Date.now() - tGet;
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (parsed && parsed.meta) parsed.meta.cacheHit = true;
      Logger.log('[qcdAll] cache HIT key=' + cacheKey + ' anchorMs=' + anchorMs + ' getMs=' + getMs);
      if (typeof noteReportCache_ === 'function') noteReportCache_('hit');   // DL-9
      return { data: parsed, cacheHit: true };
    } catch (e) { /* recompute */ }
  }
  Logger.log('[qcdAll] cache MISS key=' + cacheKey + ' anchorMs=' + anchorMs + ' getMs=' + getMs
    + (opts.fresh ? ' (fresh: read skipped)' : '') + ' -- computing');
  const tCompute = Date.now();
  const data = computeQcdAllDepartments_(from, to);
  const computeMs = Date.now() - tCompute;
  if (data && data.meta && data.meta.timing) {
    data.meta.timing.anchorMs = anchorMs;
    data.meta.timing.cacheGetMs = getMs;
  }
  const json = JSON.stringify(data);
  // R8-C4: a failed Dept Config read means the dept->queue maps may be
  // constant-only this request -- and this cache's 6h TTL makes pinning
  // that especially costly. Serve uncached; the next request re-reads.
  const cfgFailed = (typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_());
  // D-1: an EMPTY payload (no dept had activity in the window) is never
  // cached. computeQcdAllDepartments_ drops depts with zero calls, so a
  // pre-ingest request for a real business day yields depts:[] -- legitimate
  // to SERVE, poison to PIN for 6h. Recomputing an empty window is cheap.
  const empty = !data || !data.depts || !data.depts.length;
  // R43: a PARTIAL payload is never cached either, and for a sharper reason
  // than the empty one -- pinning it would serve an incomplete report to every
  // viewer for the full 6h TTL, with departments silently missing rather than
  // showing zero. Recomputing is the correct cost.
  const partial = !!(data && data.meta && data.meta.partial);
  if (json.length <= 100000 && !cfgFailed && !empty && !partial) {
    const tPut = Date.now();
    try { cache.put(cacheKey, json, QCD_ALLDEPT_CACHE_TTL_SECONDS); if (typeof noteReportCache_ === 'function') noteReportCache_('write'); }   // DL-9
    catch (e) { Logger.log('QCD all-dept cache put failed: %s', e); }
    Logger.log('[qcdAll] computeMs=' + computeMs + ' putMs=' + (Date.now() - tPut)
      + ' bytes=' + json.length + ' key=' + cacheKey);
  } else if (empty) {
    Logger.log('qcdAllDeptCachedData_: no dept rows for ' + from + '..' + to
      + ' -- NOT cached (D-1: an empty, probably pre-ingest payload must not be pinned for the 6h TTL).');
  } else if (partial) {
    Logger.log('qcdAllDeptCachedData_: PARTIAL payload for ' + from + '..' + to
      + ' -- NOT cached (R43: an incomplete report must not be pinned for the 6h TTL).');
  } else if (cfgFailed) {
    Logger.log('qcdAllDeptCachedData_: Dept Config read errored -- skipping cache put.');
  } else {
    // GCA-8: the remaining case is the size guard, and it was silent.
    Logger.log('qcdAllDeptCachedData_: payload for ' + from + '..' + to + ' is ' + json.length
      + ' bytes, over the 100000-byte cache guard -- NOT cached; every request for this window recomputes.');
  }
  return { data: data, cacheHit: false };
}

/**
 * D-1: the qcdAll cache key's freshness anchor -- the latest QCD date, read
 * source-aware (getLatestDataDates honors QCD_READ_SOURCE and is on the 5-min
 * freshness tier). That RPC carries a signed-in gate; the try/catch keeps
 * the anchor independent of it (O-3: a time trigger runs as its installing
 * owner and DOES pass that gate -- CacheWarm relies on exactly that -- but a
 * gate change must never cost the queue report its anchor), and the
 * trigger-safe sheet scan (queueReportQcdLatestIso_, QueueReportEmail.gs)
 * answers on a throw. Two anchors for one blob merely cost a cache miss.
 * 'na' when neither can answer -- the empty-payload guard still holds then.
 */
function qcdAllFreshnessAnchor_() {
  try {
    if (typeof getLatestDataDates === 'function') {
      const d = getLatestDataDates();
      if (d && d.qcd) return String(d.qcd);
    }
  } catch (e) { /* trigger context (no signed-in user) or a read failure */ }
  try {
    if (typeof queueReportQcdLatestIso_ === 'function') {
      return queueReportQcdLatestIso_() || 'na';
    }
  } catch (e2) { /* fall through */ }
  return 'na';
}

// Pure all-departments QCD compute (no auth / cache / usage log), split out so
// the automated Daily Call Queue Report email (QueueReportEmail.gs) can reuse
// the EXACT report compute in a trigger context, which has no Session user to
// feed getQcdAllDepartments' auth gate (the computeDigestStats_ convention).
/**
 * R43: whole-run time budget for the all-departments report.
 *
 * This loop calls computeQcdReport_ up to THREE times per department (range,
 * MTD, prior month) across every mapped dept, and each of those falls back to
 * its own sheet scan when Neon is unreachable. That is the run that measured
 * 730s+ during an outage -- past the 6-minute ceiling, whose kill SKIPS catch
 * blocks, so none of the designed fallbacks run and the execution simply
 * vanishes. A vanished run records nothing: no payload, no failure row, no
 * status. The Daily Call Queue Report lost a day to exactly this.
 *
 * So the loop stops itself first and returns what it has, MARKED PARTIAL. The
 * budget is deliberately well under the ceiling -- everything after the loop
 * (the verdict block, JSON.stringify, the cache put) still has to run.
 *
 * Same shape as NeonMirror's NEON_MIRROR_BUDGET_MS: a default with a
 * Script-Property override, so an operator can widen it without a redeploy.
 */
var QCD_ALLDEPT_BUDGET_MS_DEFAULT = 4 * 60 * 1000;   // 4 min of the ~6 min ceiling

function qcdAllDeptBudgetMs_() {
  var raw = null;
  try { raw = PropertiesService.getScriptProperties().getProperty('QCD_ALLDEPT_BUDGET_MS'); } catch (e) {}
  var n = Number(raw);
  return (isFinite(n) && n > 0) ? n : QCD_ALLDEPT_BUDGET_MS_DEFAULT;
}

function computeQcdAllDepartments_(from, to) {
  const t0 = Date.now();
  const allDepts = getAllDepartments_();
  const depts = [];
  // Parent map for the client to nest sub-queue depts under their parent's
  // banner (#3): Spanish -> CSR, PAK -> Power, PAP -> Sales, etc.
  const parentMap = (typeof getOverviewParentMap_ === 'function') ? getOverviewParentMap_() : {};
  // Case-insensitive exclusion set (Intake / Backup CSR -- double-counts).
  const excludeSet = {};
  QCD_ALLDEPT_EXCLUDE_QUEUES.forEach(function (q) { excludeSet[String(q).toLowerCase()] = true; });

  // Company grand totals (range-scoped; longest = MAX, avg = volume-weighted).
  let gTotal = 0, gAns = 0, gAbnd = 0, gLongest = 0, gAvgWSum = 0, gAvgWN = 0, gViol = 0, gViolMtd = 0;
  // R12-24 (owner): the Viol column shows MONTH-TO-DATE violations (through
  // the range END's month), matching the per-dept dashboard tile. The range
  // `violations` field is KEPT (violation-date expands + tier logic); MTD
  // rides alongside as `violationsMtd` via a second range pass over
  // month-start(to)..to (skipped when the range IS that window).
  const mtdFrom = String(to).slice(0, 8) + '01';
  const gSeenQueues = {};   // F-36: dedupe double-mapped queues in the grand total

  // MTD verdict sub-lines (owner spec, Round-16): the band's MTD figures
  // compare month-start(to)..to against the ENTIRE previous month -- a
  // full-month baseline, NOT the INV-28 same-length window. Percentages are
  // ratios so the unequal lengths don't distort them; Total Calls compares
  // per-WORKDAY averages (countWorkingDays_, INV-35 semantics: weekends AND
  // company holidays excluded) so volume stays comparable too. Company MTD /
  // prior-month totals accumulate under the same F-36 unique-queue dedup and
  // exclusion set as the grand totals, and BEFORE the range-activity skip so
  // a dept quiet today still contributes its earlier-month calls.
  const toP = String(to).split('-');
  const priorEnd = new Date(Number(toP[0]), Number(toP[1]) - 1, 0, 12);  // day 0 = last day of prev month
  const pad2_ = function (n) { return ('0' + n).slice(-2); };
  const priorMonth = priorEnd.getFullYear() + '-' + pad2_(priorEnd.getMonth() + 1);
  const priorFrom = priorMonth + '-01';
  const priorTo = priorMonth + '-' + pad2_(priorEnd.getDate());
  let mTotal = 0, mAns = 0, mAbnd = 0, pTotal = 0, pAns = 0, pAbnd = 0;
  const mSeen = {}, pSeen = {};
  // Step timing (2026-09-03): the report was taking 10+ minutes with nothing
  // in the execution log to say where. Every phase now logs, and the
  // per-dept figures ride the payload as meta.timing so the client can show
  // them without the log.
  const timing = { depts: {}, reportCalls: 0, gridMs: 0 };

  // R43 budget state. `mapped` counts the depts this run INTENDED to compute,
  // so `partial` can say how much is missing rather than just that some is.
  const budgetMs = qcdAllDeptBudgetMs_();
  let budgetHit = false;
  let deptsSkipped = 0;
  let mapped = 0;
  // CLN-2: the slowest department so far. The check below asks whether the
  // NEXT dept could still finish inside the budget, not just whether time is
  // left -- one slow dept started at 3:50 of a 4:00 budget used to run on past
  // the ~6 min ceiling, whose kill skips every catch block. 0 until the first
  // dept finishes.
  let slowestDeptMs = 0;
  // BG-1: the FIRST mapped dept always runs, whatever the clock says -- a
  // partial payload with no department in it serves nobody. The check alone
  // did not guarantee it: setup before the loop (the dept list, the parent
  // map) also counts against the budget, so a slow start skipped every dept.
  let deptsStarted = 0;

  allDepts.forEach(function (dept) {
    // Own queues only -- children listed under their own dept.
    if (queuesForDept_(dept, { includeChildren: false }).length === 0) return;
    mapped++;
    // R43: check BEFORE starting a dept, never mid-dept -- a half-computed
    // department would corrupt the company grand totals it feeds (they
    // accumulate per dept), and those are the figures the verdict band reads.
    // Stopping on a clean dept boundary keeps every number that IS reported
    // exactly as correct as a full run's.
    if (budgetHit || (deptsStarted > 0 && Date.now() - t0 + slowestDeptMs > budgetMs)) {
      budgetHit = true;
      deptsSkipped++;
      return;
    }
    deptsStarted++;
    const tDept = Date.now();
    const readMs0 = QCD_GRID_READ_MS_;   // RUN-3
    const rep = computeQcdReport_(dept, from, to,
                                  /*includeSubQueues=*/ false,
                                  /*separateSubQueues=*/ false,
                                  /*rangeOnly=*/ true);   // perf: only queueBreakdown is used
    const tRange = Date.now();
    timing.reportCalls++;
    const mtdRep = (mtdFrom === from)
      ? rep
      : computeQcdReport_(dept, mtdFrom, to, false, false, true);
    const tMtdDone = Date.now();
    if (mtdFrom !== from) timing.reportCalls++;
    const mtdByQueue = {};
    const mtdCallsByQueue = {}, priorCallsByQueue = {};
    (mtdRep.queueBreakdown || []).forEach(function (r) {
      mtdByQueue[r.queue] = Number(r.violations) || 0;
      mtdCallsByQueue[r.queue] = Number(r.totalCalls) || 0;
    });
    // Month-scope company accumulation (must precede the dTotal===0 skip).
    const priorRep = (priorFrom === from && priorTo === to)
      ? rep
      : computeQcdReport_(dept, priorFrom, priorTo, false, false, true);
    timing.depts[dept] = { rangeMs: tRange - tDept, mtdMs: tMtdDone - tRange, priorMs: Date.now() - tMtdDone };
    // CLN-2, corrected by RUN-3: the projection is the department's COMPUTE
    // time. The first department also pays the one-off grid reads (memoized
    // for every later one); counting them made one slow read project every
    // remaining department as that slow, and the report stopped after one.
    const deptComputeMs = Math.max(0, (Date.now() - tDept) - (QCD_GRID_READ_MS_ - readMs0));
    if (deptComputeMs > slowestDeptMs) slowestDeptMs = deptComputeMs;
    Logger.log('[qcdAll] dept=' + dept + ' rangeMs=' + (tRange - tDept) + ' mtdMs=' + (tMtdDone - tRange)
      + ' priorMs=' + (Date.now() - tMtdDone));
    (mtdRep.queueBreakdown || []).forEach(function (r) {
      if (excludeSet[String(r.queue || '').toLowerCase()] || mSeen[r.queue]) return;
      mSeen[r.queue] = true;
      mTotal += r.totalCalls; mAns += r.totalAnswered; mAbnd += r.abandoned;
    });
    (priorRep.queueBreakdown || []).forEach(function (r) {
      priorCallsByQueue[r.queue] = Number(r.totalCalls) || 0;
      if (excludeSet[String(r.queue || '').toLowerCase()] || pSeen[r.queue]) return;
      pSeen[r.queue] = true;
      pTotal += r.totalCalls; pAns += r.totalAnswered; pAbnd += r.abandoned;
    });
    // #3: drop roll-up queues already counted within another queue.
    const rows = (rep.queueBreakdown || []).filter(function (r) {
      return !excludeSet[String(r.queue || '').toLowerCase()];
    });

    let dTotal = 0, dAns = 0, dAbnd = 0, dLongest = 0, dAvgWSum = 0, dAvgWN = 0, dViol = 0, dViolMtd = 0;
    rows.forEach(function (r) {
      dTotal += r.totalCalls; dAns += r.totalAnswered; dAbnd += r.abandoned;
      if (r.longestWaitSec > dLongest) dLongest = r.longestWaitSec;
      if (r.avgAnswerSec > 0 && r.totalAnswered > 0) {
        dAvgWSum += r.avgAnswerSec * r.totalAnswered;
        dAvgWN   += r.totalAnswered;
      }
      dViol += (Number(r.violations) || 0);
      dViolMtd += (mtdByQueue[r.queue] || 0);
    });
    if (dTotal === 0) return;   // no activity in range: omit (legacy lists active queues)

    const dPct = dTotal > 0 ? (dAbnd / dTotal) * 100 : 0;
    depts.push({
      dept: dept,
      parent: parentMap[dept] || null,   // #3: client nests children under this
      // FO-261-13 (#81): the ONE-department exception days this section's
      // figures leave out (days naming this dept; an all-department day is in
      // meta.exceptionDays and applies to every section). Absent when none.
      exceptionDays: qcdAllExceptionDays_(from, to, dept),
      totals: {
        totalCalls:      dTotal,
        totalAnswered:   dAns,
        abandoned:       dAbnd,
        abandonedPct:    dPct,
        abandonedPctStr: dPct.toFixed(2) + '%',
        longestWait:     formatSecondsHms_(dLongest),
        avgAnswer:       formatSecondsHms_(dAvgWN > 0 ? Math.round(dAvgWSum / dAvgWN) : 0),
        violations:      dViol,
        violationsMtd:   dViolMtd,
      },
      queues: rows.map(function (r) {
        return {
          queue:           r.queue,
          totalCalls:      r.totalCalls,
          totalAnswered:   r.totalAnswered,
          abandoned:       r.abandoned,
          abandonedPct:    r.abandonedPct,
          abandonedPctStr: r.abandonedPctStr,
          longestWait:     r.longestWait,
          avgAnswer:       r.avgAnswer,
          // Raw seconds so the client can compute a combined (parent+children)
          // section total's max-longest / volume-weighted-avg (#3).
          longestWaitSec:  Number(r.longestWaitSec) || 0,
          avgAnswerSec:    Number(r.avgAnswerSec) || 0,
          violations:      r.violations,
          violationsMtd:   mtdByQueue[r.queue] || 0,
          // Round-16 per-queue MTD pace (Option 1): raw window totals for the
          // web table's "MTD Ø N/day vs prior" sub-line + CSV; the client
          // divides by the mtd block's workday counts.
          mtdTotalCalls:   mtdCallsByQueue[r.queue] || 0,
          priorTotalCalls: priorCallsByQueue[r.queue] || 0,
          // Per-queue call-source breakdown (data-driven -- each queue shows
          // its own actual sources) + violation dates, for the expandable
          // per-queue detail in the all-dept report.
          bySource:        r.bySource || [],
          violationDates:  r.violationDates || [],
        };
      }),
    });

    // F-36: a queue (mis)configured into TWO depts' DEPT_QCD_QUEUES lists
    // intentionally appears under BOTH dept sections (per-dept view, the M2
    // Overview decision) -- but the COMPANY grand total must count each
    // queue's calls exactly once, so accumulate from unique queue names
    // rather than summing dept subtotals.
    rows.forEach(function (r) {
      if (gSeenQueues[r.queue]) return;
      gSeenQueues[r.queue] = true;
      gTotal += r.totalCalls; gAns += r.totalAnswered; gAbnd += r.abandoned;
      if (r.longestWaitSec > gLongest) gLongest = r.longestWaitSec;
      if (r.avgAnswerSec > 0 && r.totalAnswered > 0) {
        gAvgWSum += r.avgAnswerSec * r.totalAnswered;
        gAvgWN   += r.totalAnswered;
      }
      gViol += (Number(r.violations) || 0);
      gViolMtd += (mtdByQueue[r.queue] || 0);
    });
  });

  depts.sort(function (a, b) { return a.dept < b.dept ? -1 : (a.dept > b.dept ? 1 : 0); });

  const gPct = gTotal > 0 ? (gAbnd / gTotal) * 100 : 0;
  const grandTotals = {
    totalCalls:      gTotal,
    totalAnswered:   gAns,
    abandoned:       gAbnd,
    abandonedPct:    gPct,
    abandonedPctStr: gPct.toFixed(2) + '%',
    longestWait:     formatSecondsHms_(gLongest),
    avgAnswer:       formatSecondsHms_(gAvgWN > 0 ? Math.round(gAvgWSum / gAvgWN) : 0),
    violations:      gViol,
    violationsMtd:   gViolMtd,
  };

  const parseIso_ = function (iso) {
    const p = iso.split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12);
  };
  const fmt = function (d) { return Utilities.formatDate(d, TZ, 'MMM d, yyyy'); };
  // R11-B4: a single-day range labels as ONE date -- "Jul 20, 2026", not
  // "Jul 20, 2026 - Jul 20, 2026" (feeds the web header AND the email
  // subject; the report defaults to a single day, so this is the usual case).
  const dateLabel = (from === to)
    ? fmt(parseIso_(from))
    : fmt(parseIso_(from)) + ' - ' + fmt(parseIso_(to));

  // MTD verdict block (see the owner-spec comment above the accumulators).
  // Raw both-window values; the clients (web band + email tiles) format and
  // derive deltas, mirroring the E5 prior-value convention.
  const mtd = {
    from: mtdFrom, to: to,
    priorFrom: priorFrom, priorTo: priorTo,
    priorLabel: Utilities.formatDate(priorEnd, TZ, 'MMM'),
    totalCalls: mTotal, answered: mAns, abandoned: mAbnd,
    abandonedPct: mTotal > 0 ? (mAbnd / mTotal) * 100 : 0,
    workdays: countWorkingDays_(mtdFrom, to),
    priorTotalCalls: pTotal, priorAnswered: pAns, priorAbandoned: pAbnd,
    priorAbandonedPct: pTotal > 0 ? (pAbnd / pTotal) * 100 : 0,
    priorWorkdays: countWorkingDays_(priorFrom, priorTo),
    // FO-261-13 (#81): the band's two windows (month to date + the whole
    // prior month) leave exception days out too -- often days the report's
    // own window does not reach, so they are named here, apart from meta's.
    exceptionDays: qcdAllExceptionDays_(priorFrom, to, null),
  };

  timing.totalMs = Date.now() - t0;
  timing.deptCount = depts.length;
  Logger.log('[qcdAll] compute totalMs=' + timing.totalMs + ' depts=' + depts.length
    + ' reportCalls=' + timing.reportCalls + ' (per-dept lines above; grid read timing in [qcd-grid])');
  if (budgetHit) {
    Logger.log('[qcdAll] PARTIAL: budget ' + budgetMs + 'ms exhausted after ' + depts.length
      + ' of ' + mapped + ' mapped dept(s); ' + deptsSkipped + ' skipped. The payload is marked '
      + 'partial -- it is NOT cached and the subscriber email refuses it. Raise '
      + 'QCD_ALLDEPT_BUDGET_MS only if the ~6 min ceiling genuinely has room; the usual cause '
      + 'is Neon being unreachable so every per-dept read falls back to a sheet scan.');
  }
  const data = {
    meta:        { from: from, to: to, cacheHit: false, computeMs: Date.now() - t0, deptCount: depts.length,
                   timing: timing,
                   // R43: an INCOMPLETE run says so, in the payload, so every
                   // consumer can decide for itself. `partial` is the flag the
                   // cache and the subscriber email both refuse on; the counts
                   // are what the web note tells the viewer.
                   partial: budgetHit || undefined,
                   partialDeptsSkipped: budgetHit ? deptsSkipped : undefined,
                   partialDeptsMapped: budgetHit ? mapped : undefined,
                   partialBudgetMs: budgetHit ? budgetMs : undefined,
                   // FO-261-13 (#81): every exception day left out of [from, to]
                   // -- a one-department day named with its departments, as the
                   // subscriber email names it. Absent when none (or included).
                   exceptionDays: qcdAllExceptionDays_(from, to, null) },
    dateLabel:   dateLabel,
    depts:       depts,
    grandTotals: grandTotals,
    mtd:         mtd,
  };

  return data;
}

/**
 * FO-261-13 (#81): the exception-day list for the all-department report --
 * `dept` null = every day left out of [from, to] (a one-department day named
 * with its departments, the withScoped form the subscriber email uses), else
 * only the one-department days naming `dept` (the section's own mark). undefined
 * when there are none or an admin included them, so a payload with no
 * exception day is what it was.
 */
function qcdAllExceptionDays_(from, to, dept) {
  if (dept == null) {
    return (typeof exceptionDaysNoteFor_ === 'function') ? exceptionDaysNoteFor_(from, to, null, true) : undefined;
  }
  let days;
  try { days = exceptionDaysInRange_(from, to, dept); } catch (e) { return undefined; }
  const own = days.filter(function (d) { return d.depts && d.depts.length; })
    .map(function (d) { return { date: d.date, reason: d.reason }; });
  return own.length ? own : undefined;
}

/**
 * Tags for sub-queue separation: which queues are the dept's OWN
 * (vs. inherited from child sub-queues per OVERVIEW_PARENT_OF) and the
 * child dept that owns each inherited queue. Mirrors the logic in
 * Data.gs::computeDeptQcdSnapshot_ so all QCD surfaces tag consistently.
 */
function qcdSubQueueTags_(dept) {
  const ownSet = {};
  queuesForDept_(dept, { includeChildren: false }).forEach(function (q) { ownSet[q] = true; });
  const queueOwner = {};
  const parentMap = (typeof getOverviewParentMap_ === 'function') ? getOverviewParentMap_() : {};
  Object.keys(parentMap).forEach(function (child) {
    if (parentMap[child] !== dept) return;
    getDeptQcdQueues_(child).forEach(function (q) { if (!ownSet[q]) queueOwner[q] = child; });
  });
  return { ownSet: ownSet, queueOwner: queueOwner };
}

// Per-EXECUTION memo of the full QCD Historical Data read (values +
// displays + spreadsheet TZ). getQcdAllDepartments calls computeQcdReport_
// once per mapped dept, and Insights' Queue health calls it twice (current
// + prior window) -- each call used to re-read the WHOLE sheet (2 range
// RPCs), so the all-dept report cost ~2 reads x N depts. One execution =
// one snapshot; Apps Script globals reset per request (the
// DEPT_CONFIG_ROWS_MEMO_ pattern), so this can never serve stale data
// across requests. Tests that reinstall the fake spreadsheet reset it
// (h.ctx.QCD_SHEET_DATA_MEMO_ = null), like the Dept Config memo.
var QCD_SHEET_DATA_MEMO_ = null;

function readQcdSheetData_() {
  if (QCD_SHEET_DATA_MEMO_) return QCD_SHEET_DATA_MEMO_;
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName('QCD Historical Data');
  if (!sheet) {
    QCD_SHEET_DATA_MEMO_ = { missing: true };
    return QCD_SHEET_DATA_MEMO_;
  }
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    QCD_SHEET_DATA_MEMO_ = { empty: true, ssTZ: ss.getSpreadsheetTimeZone() };
    return QCD_SHEET_DATA_MEMO_;
  }
  // Read all 12 cols. Display values for the H:MM:SS time fields
  // (longestWait / avgAnswer); raw values for everything else.
  const range = sheet.getRange(2, 1, lastRow - 1, 12);
  const tRead = Date.now();
  const values = range.getValues();
  const displays = range.getDisplayValues();
  const ssTZ = ss.getSpreadsheetTimeZone();
  const readMs = Date.now() - tRead;
  // PERF (2026-09-03): normalize the date column ONCE per execution. The
  // all-departments report calls computeQcdReport_ up to three times per
  // dept (range / MTD / prior month) and each call walked every row through
  // rowDateIso_ -- which is Utilities.formatDate for a Date cell, one of the
  // slowest calls on the platform -- so a 23k-row sheet paid ~40 full
  // normalizations per request. The memo now carries the ISO date per row;
  // every consumer indexes it instead of re-formatting. Output is identical
  // (pinned in qcd-report.test.js).
  const tNorm = Date.now();
  const dates = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    dates[i] = rowDateIso_(values[i][QCD_HISTORICAL_COLS.DATE - 1], ssTZ);
  }
  Logger.log('[qcd-grid] sheet read rows=' + values.length + ' readMs=' + readMs
    + ' dateNormMs=' + (Date.now() - tNorm));
  QCD_SHEET_DATA_MEMO_ = { values: values, displays: displays, ssTZ: ssTZ, dates: dates };
  return QCD_SHEET_DATA_MEMO_;
}

/**
 * QCD Neon read-back switch (#3), the getDqeReadSource_ pattern. 'neon' only
 * when the Script Property `QCD_READ_SOURCE` is explicitly set; anything else
 * (incl. unset) => 'sheet'. Default 'sheet' keeps the whole-sheet read, so
 * behavior is byte-identical to pre-#3 until flipped -- and every reader
 * falls back to the sheet on any Neon miss, so the flip is reversible with
 * no redeploy. Independent of DQE_READ_SOURCE (QCD is a separate mirror).
 */
function getQcdReadSource_() {
  var v = String(PropertiesService.getScriptProperties()
                   .getProperty('QCD_READ_SOURCE') || 'sheet').toLowerCase().trim();
  return v === 'neon' ? 'neon' : 'sheet';
}

// Per-EXECUTION memo of windowed Neon QCD reads, keyed by 'from|to'. Like the
// QCD_SHEET_DATA_MEMO_ whole-sheet memo, this keeps getQcdAllDepartments (which
// calls computeQcdReport_ once per dept, all with the SAME window) to ONE Neon
// round-trip for the whole page instead of one per dept. Reset per request
// (Apps Script globals reset); tests null it alongside QCD_SHEET_DATA_MEMO_.
var QCD_NEON_GRID_MEMO_ = null;

/**
 * Windowed Neon read of qcd_history for [fromIso, toIso] (inclusive), returned
 * in the SAME sheet-cell shape readQcdSheetData_ produces ({values, displays,
 * ssTZ}) so the computeQcdReport_ loop AND computeMtdViolations_ consume Neon
 * rows byte-identically to sheet rows -- the "grid adapter feeds the UNCHANGED
 * loop" pattern the Missed-Calls DAL cutover uses (missedGridsFromDal_). One
 * json_agg round-trip (never per-row JDBC -- Apps Script JDBC is ~0.5s/row).
 * longest_wait / avg_answer are stored as the same H:MM:SS strings the sheet
 * DISPLAYS, so they go in the `displays` grid and parse via parseHmsDisplay_.
 *
 * Returns null on no-conn / error (caller falls back to the sheet); a
 * reachable-but-empty window returns a valid {values:[], ...} grid (truthy),
 * so the loop produces a correctly-zeroed report without a redundant
 * whole-sheet scan (the LM2 lesson). `conn` (optional) lets a caller share a
 * connection; when omitted we open + close our own. NEO-3: QCD is NOT a DQE
 * read-back reader, so it opens WITHOUT {recordReadHealth} -- a QCD read miss
 * must not pollute the DQE-only NEON_READ_LAST_ERROR health line.
 */
function neonFetchQcdGrid_(fromIso, toIso, conn) {
  var ownConn = !conn;
  if (ownConn) conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    var sql = "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
            + "SELECT call_date::text AS d, call_queue, call_source, "
            + "total_calls, total_answered, abandoned, longest_wait, avg_answer, violations "
            + "FROM qcd_history WHERE call_date BETWEEN ?::date AND ?::date) t";
    var stmt = conn.prepareStatement(sql);
    stmt.setString(1, fromIso);
    stmt.setString(2, toIso);
    var rs = stmt.executeQuery();
    var json = rs.next() ? rs.getString('j') : '[]';
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'qcd');
    rs.close(); stmt.close();
    var arr = JSON.parse(json || '[]');
    var values = [], displays = [];
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      var v = [], d = [];
      for (var c = 0; c < 12; c++) { v.push(''); d.push(''); }
      // rowDateIso_ passes a 'yyyy-MM-dd' string straight through, so the
      // date cell needs no TZ juggling.
      v[QCD_HISTORICAL_COLS.DATE - 1]           = String(r.d || '');
      v[QCD_HISTORICAL_COLS.CALL_QUEUE - 1]     = String(r.call_queue == null ? '' : r.call_queue);
      v[QCD_HISTORICAL_COLS.CALL_SOURCE - 1]    = String(r.call_source == null ? '' : r.call_source);
      v[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1]    = Number(r.total_calls)    || 0;
      v[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1] = Number(r.total_answered) || 0;
      v[QCD_HISTORICAL_COLS.ABANDONED - 1]      = Number(r.abandoned)      || 0;
      v[QCD_HISTORICAL_COLS.VIOLATIONS - 1]     = Number(r.violations)     || 0;
      d[QCD_HISTORICAL_COLS.LONGEST_WAIT - 1]   = String(r.longest_wait == null ? '' : r.longest_wait);
      d[QCD_HISTORICAL_COLS.AVG_ANSWER - 1]     = String(r.avg_answer   == null ? '' : r.avg_answer);
      values.push(v); displays.push(d);
    }
    return { values: values, displays: displays, ssTZ: TZ, _neonReachable: true };
  } catch (e) {
    Logger.log('neonFetchQcdGrid_ failed: ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    if (ownConn) { try { conn.close(); } catch (ce) {} }
  }
}

/**
 * Source-aware grid read for computeQcdReport_. When QCD_READ_SOURCE=neon,
 * returns a WINDOWED Neon grid for [readFrom, readTo] (memoized per window so
 * the all-dept report hits Neon once); falls back to the whole-sheet read on
 * any Neon miss. When 'sheet' (default), returns the whole-sheet read exactly
 * as before. The caller passes a window that is a SUPERSET of everything its
 * consumers need (the trend/range rows AND the MTD-violation month), and the
 * existing in-loop date filters keep the result identical to a whole-sheet read.
 */
function readQcdGrid_(readFrom, readTo, opts) {
  var raw = readQcdGridRaw_(readFrom, readTo);
  // Owner 2026-10-22 (#81): exception days leave every queue figure here, the
  // QCD side of the DQE exclusion step. `opts.raw` is for the readers that
  // must see what happened -- the DQE-silence watchdog, diagnostics, and the
  // per-call reports' comparisons (phase 2 of exception days).
  if (opts && opts.raw) return raw;
  return qcdGridWithoutExceptions_(raw, readFrom, readTo);
}

// RUN-3: milliseconds this execution has spent in grid reads that were then
// MEMOIZED (a memo hit adds ~0). The all-department budget subtracts it from a
// department's cost, because those reads are paid once and the projection is
// about what the NEXT department will cost. A Neon fetch that FAILED is not
// counted: nothing was memoized, so the next department may pay it again.
var QCD_GRID_READ_MS_ = 0;
function readQcdGridRaw_(readFrom, readTo) {
  if (getQcdReadSource_() === 'neon') {
    if (!QCD_NEON_GRID_MEMO_) QCD_NEON_GRID_MEMO_ = {};
    var key = readFrom + '|' + readTo;
    if (QCD_NEON_GRID_MEMO_[key]) return QCD_NEON_GRID_MEMO_[key];
    var tNeon = Date.now();
    var grid = neonFetchQcdGrid_(readFrom, readTo);
    if (grid) { QCD_GRID_READ_MS_ += Date.now() - tNeon; QCD_NEON_GRID_MEMO_[key] = grid; return grid; }
    // Unreachable / error -> fall back to the sheet (may itself be missing).
    QCD_NEON_FELL_BACK_ = true;   // DATA-4 (below)
  }
  var sheetCold = !QCD_SHEET_DATA_MEMO_;
  var tSheet = Date.now();
  var data = readQcdSheetData_();
  if (sheetCold) QCD_GRID_READ_MS_ += Date.now() - tSheet;
  return data;
}

/**
 * #81: the queues an exception day covers -- null = every queue (an
 * all-department day), else the named depts' OWN queues (getDeptQcdQueues_,
 * never the parent rollup, which would drop a child dept's queues as well).
 */
function qcdExceptionQueues_(day) {
  if (!day.depts || !day.depts.length) return null;
  var set = {};
  day.depts.forEach(function (d) {
    var qs = [];
    try { qs = (typeof getDeptQcdQueues_ === 'function') ? (getDeptQcdQueues_(d) || []) : []; } catch (e) { qs = []; }
    qs.forEach(function (q) { set[String(q).trim()] = true; });
  });
  return set;
}

/**
 * #81: the predicate (dateIso, queue) -> the covering exception day or null,
 * over the days inside [from, to]; null when there are none (or an admin
 * includes them), so the common path costs one list read.
 */
function qcdExceptionPredicate_(from, to) {
  if (typeof getExceptionDays_ !== 'function' || exceptionIncludeOn_()) return null;
  var days = getExceptionDays_().filter(function (d) { return (!from || d.date >= from) && (!to || d.date <= to); });
  if (!days.length) return null;
  var byDate = {};
  days.forEach(function (d) { (byDate[d.date] = byDate[d.date] || []).push({ day: d, queues: qcdExceptionQueues_(d) }); });
  return function (iso, queue) {
    var list = iso && byDate[iso];
    if (!list) return null;
    for (var i = 0; i < list.length; i++) {
      if (!list[i].queues || list[i].queues[queue]) return list[i].day;
    }
    return null;
  };
}

var QCD_EXC_GRID_MEMO_ = null;   // per-execution: the filtered copy per window
function qcdGridWithoutExceptions_(grid, from, to) {
  if (!grid || !grid.values || !grid.values.length) return grid;
  var excluded = qcdExceptionPredicate_(from, to);
  if (!excluded) return grid;
  if (!QCD_EXC_GRID_MEMO_) QCD_EXC_GRID_MEMO_ = {};
  var mk = from + '|' + to;
  if (QCD_EXC_GRID_MEMO_[mk] && QCD_EXC_GRID_MEMO_[mk].src === grid) return QCD_EXC_GRID_MEMO_[mk].out;
  var tz = grid.ssTZ;
  var keep = [];
  for (var i = 0; i < grid.values.length; i++) {
    var r = grid.values[i];
    var iso = (grid.dates && grid.dates[i] !== undefined) ? grid.dates[i] : rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], tz);
    var q = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
    if (iso && excluded(iso, q)) continue;
    keep.push(i);
  }
  if (keep.length === grid.values.length) return grid;
  var out = {};
  Object.keys(grid).forEach(function (k) { out[k] = grid[k]; });
  out.values = keep.map(function (i) { return grid.values[i]; });
  if (grid.displays) out.displays = keep.map(function (i) { return grid.displays[i]; });
  if (grid.dates) out.dates = keep.map(function (i) { return grid.dates[i]; });
  QCD_EXC_GRID_MEMO_[mk] = { src: grid, out: out };
  return out;
}

// DATA-4 (broad-scan 2026-10-12): on the Neon path an UNREACHABLE Neon falls
// back to the sheet, and once the sheet is missing / trimmed below the window
// that read comes back empty -- the snapshot readers returned null WITHOUT
// flagging, so getDepartmentSummary / the Overview cached a payload with no
// Queue panel or chips for 6 h. A reader whose snapshot came back empty calls
// this; it flags the execution (noteQcdSnapshotReadFailed_, the D-5 skip-put
// rule) only when this execution actually fell back, so a genuinely empty
// window on a reachable source still caches as before.
var QCD_NEON_FELL_BACK_ = false;
function qcdFlagEmptyIfOutage_(where) {
  if (!QCD_NEON_FELL_BACK_) return;
  if (typeof noteQcdSnapshotReadFailed_ === 'function') {
    noteQcdSnapshotReadFailed_(where, new Error('Neon unreachable and the sheet fallback had no rows for the window'));
  }
}

/**
 * R-1: MAX(call_date) from qcd_history -- the QCD sibling of NeonRead.gs's
 * neonGetMaxDqeDate_, consumed by getLatestDataDates' QCD component when
 * QCD_READ_SOURCE=neon (the freshness pill was the last QCD reader still
 * hard-wired to the sheet). Null on no-conn / error / empty table; the
 * caller falls back to the sheet scan. NEO-3: opens WITHOUT
 * {recordReadHealth} -- QCD reads never pollute the DQE-only read-back
 * health line.
 */
function neonGetMaxQcdDate_() {
  var conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery('SELECT MAX(call_date)::text AS d FROM qcd_history');
    var d = rs.next() ? rs.getString('d') : null;
    rs.close(); stmt.close();
    return d || null;
  } catch (e) {
    Logger.log('neonGetMaxQcdDate_ failed: ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/** MIN(call_date) twin of neonGetMaxQcdDate_ -- the R12-26 coverage-start
 * signal for the latestDates blob (same best-effort contract). */
function neonGetMinQcdDate_() {
  var conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery('SELECT MIN(call_date)::text AS d FROM qcd_history');
    var d = rs.next() ? rs.getString('d') : null;
    rs.close(); stmt.close();
    return d || null;
  } catch (e) {
    Logger.log('neonGetMinQcdDate_ failed: ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

// rangeOnly (perf): the all-dept Daily Call Queue Report uses ONLY
// queueBreakdown (range-scoped), never trendData/dailySeries/perQueue -- yet it
// calls this once per dept, each pass iterating the whole 12-month TREND window
// of rows to build a trend it discards. When rangeOnly is set, trend-only rows
// (in the trend window but outside [from,to]) are skipped, so a one-day report
// processes ~1 day of rows per dept instead of ~12 months. Trend-only rows feed
// ONLY the monthly buckets (queueBreakdown/grandTotals come from the in-range
// accumulation), so the outputs the all-dept report reads are byte-identical --
// only trendData/dailySeries go sparse, which that report ignores. Other
// callers (Insights Queue health, snapshots) omit rangeOnly -> full behavior.
function computeQcdReport_(dept, from, to, includeSubQueues, separateSubQueues, rangeOnly) {
  const qOpts = { includeChildren: includeSubQueues !== false };
  // separateSubQueues (QCD report only): children stay visible in the
  // breakdown/chart but are tagged + EXCLUDED from the dept total, the
  // dept-total daily/trend series, and the MTD violation count. Insights'
  // Queue-health calls omit this, so their behavior is byte-identical.
  const separate = !!separateSubQueues;
  const tags = separate ? qcdSubQueueTags_(dept) : { ownSet: {}, queueOwner: {} };
  const isOwn = function (q) { return !separate || !!tags.ownSet[q]; };

  // Trend window: same logic as Individual / Performance Reports
  // (12-mo monthly buckets unless range > 366 days or full year). Computed
  // BEFORE the data read (it needs only from/to) so the read can be WINDOWED
  // on the Neon path (#3) instead of pulling all history.
  const parseIso_ = function (iso) {
    const p = iso.split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12);
  };
  const startDate = parseIso_(from);
  const endDate   = parseIso_(to);
  // Trend window resolution (INV-29; shared helper in Util.gs keeps the
  // IR/PR/Insights/QCD 12-month trend axes aligned).
  const trendStartDate = computeTrendStartDate_(startDate, endDate);
  const trendStartIso = Utilities.formatDate(trendStartDate, TZ, 'yyyy-MM-dd');
  const trendEndIso   = to;
  // R18 (owner, item 8): a YEAR-TO-DATE DAILY dept-total series, so the
  // Insights trend chart's CALENDAR view works for the Queue: Abandoned %
  // metric at any window length -- the same fallback R17d gave the team
  // metrics. It rides the EXISTING 12-month trend pass below: that loop
  // already visits every QCD row with a dateIso, and the trend window
  // always starts at or before Jan 1 of the end year by construction
  // (computeTrendStartDate_), so every YTD day is inside it. No extra read,
  // no second query -- the reason this was worth doing rather than gating.
  const ytdFromIso  = String(trendEndIso).slice(0, 4) + '-01-01';
  const ytdDailyAcc = {};
  const monthKeys = generateMonthList_(trendStartDate, endDate);

  // Read window (#3, Neon path): a SUPERSET of every window the consumers
  // scan, so the loop's existing date filters + computeMtdViolations_ read the
  // Neon grid byte-identically to a whole-sheet read.
  //   - the main loop needs [rangeOnly ? from : trendStartIso, to]
  //   - computeMtdViolations_ needs [first-of-THIS-month, today] (it keys off
  //     `new Date()`, independent of from/to)
  // so read [min(mainFrom, mtdStart), max(to, today)]. On the sheet path
  // readQcdGrid_ ignores the window and returns the whole sheet (unchanged).
  const todayIso = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  // D-8 (broad-scan 2026-09-17): "MTD" is month-to-date THROUGH THE WINDOW END
  // (the R12-24 rule the all-departments report already follows), not the
  // current calendar month regardless of the selected window -- a January
  // review in March used to show March's violations under a January window.
  // A window ending today (or later) is unchanged.
  const mtdAnchorIso = (to && to < todayIso) ? to : todayIso;
  const mtdStartIso = mtdStartIso_(mtdAnchorIso);   // D-1: one month-start resolver
  const mainFrom = rangeOnly ? from : trendStartIso;
  const readFrom = (mainFrom < mtdStartIso) ? mainFrom : mtdStartIso;
  const readTo   = (to > todayIso) ? to : todayIso;
  const tGrid = Date.now();
  const sheetData = readQcdGrid_(readFrom, readTo);
  const gridMs = Date.now() - tGrid;
  if (sheetData.missing) {
    throw new Error('Sheet "QCD Historical Data" not found. Verify the pipeline has run at least once for this dept.');
  }
  if (sheetData.empty) {
    // F5 (broad-scan 2026-10-14): DATA-4's outage flag, which the snapshot
    // readers raise and this report did not. On a Neon miss with an empty
    // sheet fallback the zero shape read as "0 calls / 0.00%" in Insights
    // Queue health (and the UX-2 brief), and getInsightsReport cached it for
    // 6 h. The flag fires only when THIS execution fell back, so a genuinely
    // empty window on a reachable source stays cacheable.
    qcdFlagEmptyIfOutage_('computeQcdReport_');
    return emptyQcdReport_(dept, from, to, includeSubQueues, separate);
  }
  const ssTZ = sheetData.ssTZ;

  // Dept -> queue names. Empty = this dept has no effective queues
  // (getDeptQcdQueues_); return the empty shape so the surface shows
  // "No queues mapped" instead of throwing.
  const queues = queuesForDept_(dept, qOpts);
  if (queues.length === 0) {
    const empty = emptyQcdReport_(dept, from, to, includeSubQueues, separate);
    empty.meta.unmapped = true;
    return empty;
  }
  const queueSet = {};
  queues.forEach(function (q) { queueSet[q] = true; });

  const values   = sheetData.values;
  const displays = sheetData.displays;
  const dates    = sheetData.dates || null;   // PERF: pre-normalized ISO per row (sheet path)

  // Per-queue accumulators for the selected range. Only the
  // QCD_TOTAL_CALLS_SOURCE rows are summed -- other callSource
  // values are sub-counts (routing-origin breakdowns) that would
  // double-count if added alongside Total Calls. Each queue
  // tracks its own monthly buckets so the trend chart can roll
  // up across all dept queues at render time.
  const queueAcc = {};
  queues.forEach(function (q) {
    queueAcc[q] = {
      totalCalls:          0,
      totalAnswered:       0,
      abandoned:           0,
      longestWaitSec:      0,
      avgAnswerWeightedSum: 0,
      avgAnswerWeightedN:   0,
      violations:          0,
      violationDates:      [],   // iso dates where violations > 0
      monthly:             {},   // monthKey -> { totalCalls, totalAnswered, abandoned, violations }
      daily:               {},   // iso -> { totalCalls, totalAnswered, abandoned, abandonedPct, violations }
      bySource:            {},   // 4a: source name -> { totalCalls, totalAnswered, abandoned, longestWaitSec, avgAnswerWeightedSum/N, violations } (selected range)
    };
  });
  // Daily series: keyed iso date. Summed across all dept queues
  // per day. Only populated for dates in the selected user range
  // (the trend window's larger daily series would be too dense
  // for the chart and table to be useful).
  const dailyAcc = {};
  const dailyDateSet = {};   // F-15: union of ALL queues' active dates (axis)   // iso -> { totalCalls, answered, abandoned, violations }

  let rangeRows = 0;   // F5: Total-Calls rows for this dept in the selected range
  const tLoop = Date.now();
  for (let i = 0; i < values.length; i++) {
    const r  = values[i];
    const rd = displays[i];
    const dateIso = dates ? dates[i] : rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], ssTZ);
    if (!dateIso) continue;
    const callQueue = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
    if (!queueSet[callQueue]) continue;
    const source = String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim();

    const inUserRange  = (dateIso >= from && dateIso <= to);
    const inTrendRange = (dateIso >= trendStartIso && dateIso <= trendEndIso);
    // rangeOnly: skip trend-only rows (they feed only the discarded monthly
    // trend). Full mode keeps them for the 12-month chart.
    if (!inUserRange && (rangeOnly || !inTrendRange)) continue;

    const totalCalls    = Number(r[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1])    || 0;
    const totalAnswered = Number(r[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
    const abandoned     = Number(r[QCD_HISTORICAL_COLS.ABANDONED - 1])      || 0;
    // longestWait + avgAnswer are stored H:MM:SS; parse from display
    // strings so the spreadsheet-TZ-vs-script-TZ duration gotcha
    // (INV-02) doesn't bite. parseHmsDisplay_ is shared from Data.gs.
    const longestWaitSec = parseHmsDisplay_(rd[QCD_HISTORICAL_COLS.LONGEST_WAIT - 1]);
    const avgAnswerSec   = parseHmsDisplay_(rd[QCD_HISTORICAL_COLS.AVG_ANSWER   - 1]);
    const violations     = Number(r[QCD_HISTORICAL_COLS.VIOLATIONS - 1]) || 0;

    const bucket = queueAcc[callQueue];

    // 4a: per-call-source breakdown -- accumulate EVERY source (CSR,
    // Ad-campaign, New Call Menu, Non-CSR (internal), ... plus the
    // 'Total Calls' roll-up shown as "Overall") within the user range,
    // so a queue row can expand into its source sub-rows like the legacy
    // emailed Department Call Queue Report. Same per-field math as the
    // queue totals (longestWait MAX, avgAnswer volume-weighted).
    if (inUserRange && source) {
      const sb = bucket.bySource[source] || (bucket.bySource[source] = {
        totalCalls: 0, totalAnswered: 0, abandoned: 0,
        longestWaitSec: 0, avgAnswerWeightedSum: 0, avgAnswerWeightedN: 0, violations: 0,
      });
      sb.totalCalls    += totalCalls;
      sb.totalAnswered += totalAnswered;
      sb.abandoned     += abandoned;
      if (longestWaitSec > sb.longestWaitSec) sb.longestWaitSec = longestWaitSec;
      if (avgAnswerSec > 0 && totalAnswered > 0) {
        sb.avgAnswerWeightedSum += avgAnswerSec * totalAnswered;
        sb.avgAnswerWeightedN   += totalAnswered;
      }
      sb.violations += violations;
    }

    if (source !== QCD_TOTAL_CALLS_SOURCE) continue;   // dept totals/trend/daily are Total-Calls only

    if (inUserRange) {
      rangeRows++;
      bucket.totalCalls    += totalCalls;
      bucket.totalAnswered += totalAnswered;
      bucket.abandoned     += abandoned;
      // longestWait: MAX across days. avgAnswer: answered-volume-WEIGHTED
      // mean (sum(avgAnswer*answered)/sum(answered)). RPT-8 (owner-ratified):
      // this INTENTIONALLY diverges from the legacy buildTable4 simple
      // day-mean -- a 2-call day shouldn't weigh like a 200-call day. The
      // weighting is applied consistently across queue rows, dept totals,
      // bySource, and the all-dept report; docs/known-issues.md matches.
      if (longestWaitSec > bucket.longestWaitSec) bucket.longestWaitSec = longestWaitSec;
      if (avgAnswerSec > 0 && totalAnswered > 0) {
        bucket.avgAnswerWeightedSum += avgAnswerSec * totalAnswered;
        bucket.avgAnswerWeightedN   += totalAnswered;
      }
      bucket.violations += violations;
      if (violations > 0) bucket.violationDates.push(dateIso);
      // Per-queue daily accumulator for multi-line chart.
      let qDay = bucket.daily[dateIso];
      if (!qDay) {
        qDay = { totalCalls: 0, totalAnswered: 0, abandoned: 0, violations: 0, aaSum: 0, aaN: 0, lw: 0 };
        bucket.daily[dateIso] = qDay;
      }
      qDay.totalCalls    += totalCalls;
      qDay.totalAnswered += totalAnswered;
      qDay.abandoned     += abandoned;
      qDay.violations    += violations;
      // P6: the day's answer times -- avg answered-weighted (RPT-8), the
      // longest wait a MAX. Kept OFF the shipped daily rows (they ride the
      // Insights payload per queue per day); they leave as the compact
      // dailyAnswerTimes arrays below.
      if (avgAnswerSec > 0 && totalAnswered > 0) { qDay.aaSum += avgAnswerSec * totalAnswered; qDay.aaN += totalAnswered; }
      if (longestWaitSec > qDay.lw) qDay.lw = longestWaitSec;
      // F-15: the daily DATE AXIS covers every in-range row (own + sub
      // queues). It was previously derived from dailyAcc (own rows only),
      // so a date where ONLY a sub-queue had calls silently vanished from
      // the sub-queue's daily chart line (and from Insights' inherited
      // queueHealth.trend daily series).
      dailyDateSet[dateIso] = true;
      // Dept-level daily series. With separateSubQueues, the "Dept total"
      // is the parent's OWN queues only -- children render as their own
      // per-queue lines (perQueue) and are never folded into this rollup.
      if (isOwn(callQueue)) {
        let dayBucket = dailyAcc[dateIso];
        if (!dayBucket) {
          dayBucket = { totalCalls: 0, totalAnswered: 0, abandoned: 0, violations: 0, aaSum: 0, aaN: 0, lw: 0 };
          dailyAcc[dateIso] = dayBucket;
        }
        dayBucket.totalCalls    += totalCalls;
        dayBucket.totalAnswered += totalAnswered;
        dayBucket.abandoned     += abandoned;
        dayBucket.violations    += violations;
        if (avgAnswerSec > 0 && totalAnswered > 0) { dayBucket.aaSum += avgAnswerSec * totalAnswered; dayBucket.aaN += totalAnswered; }   // P6
        if (longestWaitSec > dayBucket.lw) dayBucket.lw = longestWaitSec;
      }
    }
    if (inTrendRange) {
      // R18: YTD daily buckets ride this pass. Gated on isOwn() exactly like
      // the range-scoped dailyAcc above, so "dept total" means the same thing
      // in both series -- a child queue renders as its own line, never folded
      // into the parent's rollup.
      if (dateIso >= ytdFromIso && isOwn(callQueue)) {
        let yb = ytdDailyAcc[dateIso];
        if (!yb) {
          yb = { totalCalls: 0, totalAnswered: 0, abandoned: 0, violations: 0 };
          ytdDailyAcc[dateIso] = yb;
        }
        yb.totalCalls    += totalCalls;
        yb.totalAnswered += totalAnswered;
        yb.abandoned     += abandoned;
        yb.violations    += violations;
      }
      const monthKey = dateIso.slice(0, 7);
      let mb = bucket.monthly[monthKey];
      if (!mb) {
        mb = { totalCalls: 0, totalAnswered: 0, abandoned: 0, violations: 0, aaSum: 0, aaN: 0, lw: 0 };
        bucket.monthly[monthKey] = mb;
      }
      if (longestWaitSec > mb.lw) mb.lw = longestWaitSec;   // P6: the month's longest wait (a MAX)
      mb.totalCalls    += totalCalls;
      mb.totalAnswered += totalAnswered;
      mb.abandoned     += abandoned;
      mb.violations    += violations;
      // UX-2: the month's answered-weighted avg answer (the RPT-8 weighting),
      // so Insights can compare a queue's window against its own history.
      if (avgAnswerSec > 0 && totalAnswered > 0) {
        mb.aaSum += avgAnswerSec * totalAnswered;
        mb.aaN   += totalAnswered;
      }
    }
  }
  const loopMs = Date.now() - tLoop;
  if (!rangeRows) qcdFlagEmptyIfOutage_('computeQcdReport_');   // F5: a trimmed fallback sheet

  // Per-queue rows in DEPT_QCD_QUEUES order.
  const queueBreakdown = queues.map(function (q) {
    const b = queueAcc[q];
    const pct = b.totalCalls > 0 ? (b.abandoned / b.totalCalls) * 100 : 0;
    const row = {
      queue:            q,
      totalCalls:       b.totalCalls,
      totalAnswered:    b.totalAnswered,
      abandoned:        b.abandoned,
      abandonedPct:     pct,
      abandonedPctStr:  pct.toFixed(2) + '%',
      longestWait:      formatSecondsHms_(b.longestWaitSec),
      longestWaitSec:   b.longestWaitSec,
      avgAnswer:        formatSecondsHms_(b.avgAnswerWeightedN > 0
                          ? Math.round(b.avgAnswerWeightedSum / b.avgAnswerWeightedN) : 0),
      avgAnswerSec:     b.avgAnswerWeightedN > 0 ? Math.round(b.avgAnswerWeightedSum / b.avgAnswerWeightedN) : 0,
      violations:       b.violations,
      violationDates:   b.violationDates.sort(),
    };
    // 4a: per-call-source rows for the expandable breakdown. The 'Total
    // Calls' roll-up renders first as "Overall"; sub-sources follow by
    // volume desc (matches the legacy emailed report's row order).
    row.bySource = Object.keys(b.bySource).map(function (src) {
      const s = b.bySource[src];
      const sp = s.totalCalls > 0 ? (s.abandoned / s.totalCalls) * 100 : 0;
      return {
        source:          (src === QCD_TOTAL_CALLS_SOURCE) ? 'Overall' : src,
        isOverall:       (src === QCD_TOTAL_CALLS_SOURCE),
        totalCalls:      s.totalCalls,
        totalAnswered:   s.totalAnswered,
        abandoned:       s.abandoned,
        abandonedPct:    sp,
        abandonedPctStr: sp.toFixed(2) + '%',
        longestWait:     formatSecondsHms_(s.longestWaitSec),
        avgAnswer:       formatSecondsHms_(s.avgAnswerWeightedN > 0
                           ? Math.round(s.avgAnswerWeightedSum / s.avgAnswerWeightedN) : 0),
        violations:      s.violations,
      };
    }).sort(function (a, bb) {
      if (a.isOverall !== bb.isOverall) return a.isOverall ? -1 : 1;
      return bb.totalCalls - a.totalCalls;
    });
    // separateSubQueues: tag child-owned queues so the client renders them
    // in a separate group and excludes them from the dept total. Own queues
    // (and the Insights path) carry subDept=null.
    if (separate) row.subDept = tags.queueOwner[q] || null;
    return row;
  });

  // Dept totals: sum across the dept's OWN queues (with separateSubQueues,
  // child sub-queues are excluded -- they have their own rows/lines and are
  // never merged into the parent aggregate). Avg answer uses volume-weighted
  // averaging (weight by totalAnswered per queue).
  let tTotal = 0, tAns = 0, tAbnd = 0;
  let tLongest = 0;
  let tAvgWSum = 0, tAvgWN = 0;
  queueBreakdown.forEach(function (r) {
    if (separate && r.subDept) return;   // child sub-queue: excluded from the dept total
    tTotal += r.totalCalls;
    tAns   += r.totalAnswered;
    tAbnd  += r.abandoned;
    if (r.longestWaitSec > tLongest) tLongest = r.longestWaitSec;
    if (r.avgAnswerSec > 0 && r.totalAnswered > 0) {
      tAvgWSum += r.avgAnswerSec * r.totalAnswered;
      tAvgWN   += r.totalAnswered;
    }
  });
  const tPct = tTotal > 0 ? (tAbnd / tTotal) * 100 : 0;
  // Violations on the totals row: month-to-date, NOT selected-range
  // sum. Operationally more useful ("how many bad days has my dept
  // had this month?") and matches the "Violations (current month)"
  // label on the KPI tile. Range-scoped violations are still
  // available per-queue in queueBreakdown[].violations.
  const tMtd = Date.now();
  const violationsMtd = computeMtdViolations_(dept, values, ssTZ,
    separate ? { includeChildren: false } : qOpts, dates, mtdAnchorIso);   // D-8
  Logger.log('[qcd-report] dept=' + dept + ' window=' + from + '..' + to
    + (rangeOnly ? ' rangeOnly' : '') + ' gridMs=' + gridMs + ' loopMs=' + loopMs
    + ' mtdPassMs=' + (Date.now() - tMtd) + ' rows=' + values.length);
  const totals = {
    totalCalls:       tTotal,
    totalAnswered:    tAns,
    abandoned:        tAbnd,
    abandonedPct:     tPct,
    abandonedPctStr:  tPct.toFixed(2) + '%',
    longestWait:      formatSecondsHms_(tLongest),
    avgAnswer:        formatSecondsHms_(tAvgWN > 0 ? Math.round(tAvgWSum / tAvgWN) : 0),
    violations:       violationsMtd,
  };

  // Trend chart series: roll up across all dept queues per month.
  const trendLabels = monthKeys.map(function (m) {
    const parts = m.split('-');
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
    return Utilities.formatDate(d, TZ, 'MMM, yy');
  });
  // Dept-total trend line: own queues only when separating (children are
  // separate per-queue lines via trendData.perQueue).
  const trendQueues = separate ? queues.filter(isOwn) : queues;
  const trendSeries = monthKeys.map(function (m) {
    let total = 0, ans = 0, abnd = 0, viol = 0, aaSum = 0, aaN = 0, lw = 0;
    trendQueues.forEach(function (q) {
      const b = queueAcc[q].monthly[m];
      if (!b) return;
      total += b.totalCalls;
      ans   += b.totalAnswered;
      abnd  += b.abandoned;
      viol  += b.violations;
      aaSum += b.aaSum || 0; aaN += b.aaN || 0;
      if ((b.lw || 0) > lw) lw = b.lw;
    });
    const pct = total > 0 ? (abnd / total) * 100 : 0;
    return {
      totalCalls:    total,
      totalAnswered: ans,
      abandoned:     abnd,
      abandonedPct:  pct,
      violations:    viol,
      // P6: the dept's own-queue answer times per month (0 = none that month).
      avgAnswerSec:   aaN > 0 ? Math.round(aaSum / aaN) : 0,
      longestWaitSec: lw,
    };
  });

  // Daily series for the selected user range (chart "Daily" view +
  // the scrollable daily table). Sorted oldest-first for chart
  // continuity; the table can re-sort newest-first client-side.
  const dailySeries = Object.keys(dailyDateSet).sort().map(function (iso) {
    // F-15: a date with only sub-queue activity zero-fills the dept-total
    // row (the dept's OWN queues genuinely had no calls that day).
    const b = dailyAcc[iso] || { totalCalls: 0, totalAnswered: 0, abandoned: 0, violations: 0 };
    const pct = b.totalCalls > 0 ? (b.abandoned / b.totalCalls) * 100 : 0;
    return {
      date:             iso,
      totalCalls:       b.totalCalls,
      totalAnswered:    b.totalAnswered,
      abandoned:        b.abandoned,
      abandonedPct:     pct,
      abandonedPctStr:  pct.toFixed(2) + '%',
      violations:       b.violations,
    };
  });

  // Per-queue series for multi-line charts. Each queue gets its own
  // monthly and daily arrays keyed on the same label sets as the
  // dept-level data so Chart.js can overlay them.
  const allDailyDates = Object.keys(dailyDateSet).sort();   // F-15: all queues' dates
  const perQueue = {};
  queues.forEach(function (q) {
    var acc = queueAcc[q];
    perQueue[q] = {
      monthly: monthKeys.map(function (m) {
        var b = acc.monthly[m];
        if (!b) return { month: m, totalCalls: 0, totalAnswered: 0, abandoned: 0, abandonedPct: 0, violations: 0, avgAnswerSec: 0, longestWaitSec: 0 };
        var pct = b.totalCalls > 0 ? (b.abandoned / b.totalCalls) * 100 : 0;
        return { month: m, totalCalls: b.totalCalls, totalAnswered: b.totalAnswered, abandoned: b.abandoned, abandonedPct: pct, violations: b.violations,
                 avgAnswerSec: b.aaN > 0 ? Math.round(b.aaSum / b.aaN) : 0, longestWaitSec: b.lw || 0 };
      }),
      daily: allDailyDates.map(function (iso) {
        var d = acc.daily[iso];
        if (!d) return { date: iso, totalCalls: 0, totalAnswered: 0, abandoned: 0, abandonedPct: 0, violations: 0 };
        var pct = d.totalCalls > 0 ? (d.abandoned / d.totalCalls) * 100 : 0;
        return { date: iso, totalCalls: d.totalCalls, totalAnswered: d.totalAnswered, abandoned: d.abandoned, abandonedPct: pct, violations: d.violations };
      }),
    };
  });

  // P6: the per-day answer times, as COMPACT arrays aligned to dailySeries'
  // dates (null = no answered call / no call that day) -- the dept's own
  // queues as `total`, plus one pair per queue. Arrays, not fields on the
  // daily rows: those rows ship per queue per day in the Insights payload.
  const dailyAnswerTimes = { total: { avgAnswerSec: [], longestWaitSec: [] }, perQueue: {} };
  allDailyDates.forEach(function (iso) {
    const b = dailyAcc[iso];
    dailyAnswerTimes.total.avgAnswerSec.push(b && b.aaN > 0 ? Math.round(b.aaSum / b.aaN) : null);
    dailyAnswerTimes.total.longestWaitSec.push(b && b.lw > 0 ? b.lw : null);
  });
  queues.forEach(function (q) {
    const acc = queueAcc[q];
    dailyAnswerTimes.perQueue[q] = {
      avgAnswerSec:   allDailyDates.map(function (iso) { const d = acc.daily[iso]; return d && d.aaN > 0 ? Math.round(d.aaSum / d.aaN) : null; }),
      longestWaitSec: allDailyDates.map(function (iso) { const d = acc.daily[iso]; return d && d.lw > 0 ? d.lw : null; }),
    };
  });

  const fmt = function (d) { return Utilities.formatDate(d, TZ, 'MMM d, yyyy'); };
  const dateLabel = fmt(startDate) + ' - ' + fmt(endDate);

  return {
    meta: {
      department: dept,
      from: from, to: to,
      trendStart: trendStartIso,
      trendEnd:   trendEndIso,
      queues:     queues,
      unmapped:   false,
      includeSubQueues: includeSubQueues !== false,
      subQueuesSeparated: separate,
      hasSubQueues:     deptHasSubQueues_(dept),
      generatedAt: new Date().toISOString(),
    },
    dateLabel:       dateLabel,
    totals:          totals,
    queueBreakdown:  queueBreakdown,
    trendData:       { labels: trendLabels, series: trendSeries, perQueue: perQueue },
    // R18: same row shape as dailySeries, so every consumer that maps an
    // ISO date to an abandoned-% can read either without a second code path.
    ytdDailySeries:  Object.keys(ytdDailyAcc).sort().map(function (iso) {
      const b = ytdDailyAcc[iso];
      const pct = b.totalCalls > 0 ? (b.abandoned / b.totalCalls) * 100 : 0;
      return {
        date:          iso,
        totalCalls:    b.totalCalls,
        totalAnswered: b.totalAnswered,
        abandoned:     b.abandoned,
        abandonedPct:  round1_(pct),
        violations:    b.violations,
      };
    }),
    dailySeries:     dailySeries,
    dailyAnswerTimes: dailyAnswerTimes,   // P6
    perQueue:        perQueue,
  };
}

function emptyQcdReport_(dept, from, to, includeSubQueues, separateSubQueues) {
  const queues = queuesForDept_(dept, { includeChildren: includeSubQueues !== false });
  // F-37: mirror the populated shape's sub-queue tagging so the client's
  // separated rendering doesn't regress on a no-data day (the exact
  // empty-vs-populated drift class the F5/v6 bump fixed before).
  const separate = !!separateSubQueues;
  const tags = separate ? qcdSubQueueTags_(dept) : { ownSet: {}, queueOwner: {} };
  // Match the populated-path response shape (F5): the populated report
  // always carries a top-level `perQueue` map (queue -> { monthly, daily })
  // and `trendData.perQueue`. The client's multi-queue chart init reads
  // those, so the empty/no-data path must ship the same keys (with empty
  // arrays) rather than omit them -- otherwise a multi-queue dept on a
  // no-data day throws on `data.perQueue[...]` / `trendData.perQueue`.
  const perQueueEmpty = {};
  queues.forEach(function (q) { perQueueEmpty[q] = { monthly: [], daily: [] }; });
  return {
    meta: {
      department: dept,
      from: from, to: to,
      trendStart: from, trendEnd: to,
      queues:     queues,
      unmapped:   queues.length === 0,
      includeSubQueues: includeSubQueues !== false,
      hasSubQueues:     deptHasSubQueues_(dept),
      subQueuesSeparated: separate,   // F-37: populated-shape parity
      generatedAt: new Date().toISOString(),
    },
    dateLabel: from + ' - ' + to,
    totals: {
      totalCalls: 0, totalAnswered: 0, abandoned: 0,
      abandonedPct: 0, abandonedPctStr: '0.00%',
      longestWait: '0:00:00', avgAnswer: '0:00:00', violations: 0,
    },
    queueBreakdown: queues.map(function (q) {
      const row = {
        queue: q,
        totalCalls: 0, totalAnswered: 0, abandoned: 0,
        abandonedPct: 0, abandonedPctStr: '0.00%',
        longestWait: '0:00:00', longestWaitSec: 0,
        avgAnswer: '0:00:00', avgAnswerSec: 0, violations: 0,
        bySource: [],
        violationDates: [],   // F-37: populated rows always carry this
      };
      if (separate) row.subDept = tags.queueOwner[q] || null;   // F-37
      return row;
    }),
    trendData: { labels: [], series: [], perQueue: perQueueEmpty },
    ytdDailySeries: [],   // R18 (shape consistency)
    dailySeries: [],
    dailyAnswerTimes: { total: { avgAnswerSec: [], longestWaitSec: [] }, perQueue: {} },   // P6 (shape consistency)
    perQueue: perQueueEmpty,
  };
}

/**
 * MAX(call_date) from qcd_history as 'yyyy-MM-dd' (or null on no-conn / no
 * data / error). The QCD analog of neonGetMaxDqeDate_, for the QCD mirror-
 * health divergence check. `conn` (optional) shares a caller's connection;
 * omitted, we open + close our own. NEO-3: QCD is not a DQE read-back reader,
 * so opening our own conn does NOT touch NEON_READ_LAST_ERROR.
 */
function neonQcdMaxDate_(conn) {
  var ownConn = !conn;
  if (ownConn) conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery('SELECT MAX(call_date)::text AS d FROM qcd_history');
    var d = rs.next() ? rs.getString('d') : null;
    rs.close(); stmt.close();
    return d ? String(d).trim() : null;
  } catch (e) {
    Logger.log('neonQcdMaxDate_ failed: ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    if (ownConn) { try { conn.close(); } catch (ce) {} }
  }
}

/**
 * Source-independent MAX(call_date) from the QCD Historical Data SHEET, as
 * 'yyyy-MM-dd' (or null). Scans only the date column. Used by the QCD mirror-
 * health check so it always reflects the sheet regardless of QCD_READ_SOURCE
 * (the dqeSheetMaxDate_ analog). Best-effort: null on any error.
 */
function qcdSheetMaxDate_() {
  try {
    var ss = openSpreadsheet_();
    var sheet = ss.getSheetByName('QCD Historical Data');
    if (!sheet) return null;
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return null;
    var ssTZ = ss.getSpreadsheetTimeZone();
    var vals = sheet.getRange(2, QCD_HISTORICAL_COLS.DATE, lastRow - 1, 1).getValues();
    var max = '';
    for (var i = 0; i < vals.length; i++) {
      var iso = rowDateIso_(vals[i][0], ssTZ);
      if (iso && iso > max) max = iso;
    }
    return max || null;
  } catch (e) {
    Logger.log('qcdSheetMaxDate_ failed: ' + (e && e.message ? e.message : e));
    return null;
  }
}

/**
 * QCD->Neon mirror divergence check (the computeNeonMirrorHealth_ analog for
 * qcd_history). Compares the SHEET's MAX(call_date) against qcd_history's, so
 * an admin can spot a stale QCD mirror before flipping QCD_READ_SOURCE=neon.
 * Returns { configured, status, sheetMax, neonMax, gapDays } with the same
 * status vocabulary ('unconfigured' | 'error' | 'ok' | 'behind').
 *
 * `conn` (optional) shares the SystemHealth single connection. Contract: when
 * a conn arg is PASSED (even null) the caller owns the lifecycle -- an
 * explicit null means "the shared open already failed", so report 'error'
 * WITHOUT a second handshake; with NO arg we open our own. Best-effort:
 * never throws (reuses neonMirrorGapDays_ from NeonRead.gs).
 */
function computeQcdMirrorHealth_(conn) {
  var out = { configured: false, status: 'unconfigured',
              sheetMax: null, neonMax: null, gapDays: null };
  try {
    if (!PropertiesService.getScriptProperties().getProperty('NEON_HOST')) return out;
    out.configured = true;
    out.sheetMax = qcdSheetMaxDate_();
    var sharedConnProvided = (arguments.length >= 1);
    out.neonMax = sharedConnProvided ? (conn ? neonQcdMaxDate_(conn) : null)
                                     : neonQcdMaxDate_();
    if (!out.neonMax) { out.status = 'error'; return out; }
    if (!out.sheetMax) { out.status = 'ok'; return out; }
    if (out.neonMax >= out.sheetMax) { out.status = 'ok'; out.gapDays = 0; return out; }
    out.status = 'behind';
    out.gapDays = neonMirrorGapDays_(out.neonMax, out.sheetMax);
    return out;
  } catch (e) {
    Logger.log('computeQcdMirrorHealth_ failed: ' + (e && e.message ? e.message : e));
    out.status = 'error';
    return out;
  }
}

/**
 * Editor-run QCD parity gate (the compareDqeSources_ analog). Reads a date
 * range from BOTH sources (whole-sheet filtered to the window vs the windowed
 * Neon grid) and reports per-(date,queue,source) row-count + value mismatches
 * across the metric columns the report consumes. GATE for QCD_READ_SOURCE=neon:
 * 0 missing-in-Neon, 0 extra-in-Neon, 0 value mismatches over a representative
 * range => qcd_history is trustworthy to read from.
 *
 * Range from Script Properties QCD_PARITY_FROM / QCD_PARITY_TO (in-source
 * defaults otherwise), so it can run unattended. Read-only; never writes.
 */
function compareQcdSources_() {
  var _props = PropertiesService.getScriptProperties();
  var COMPARE_FROM = _props.getProperty('QCD_PARITY_FROM') || '2026-05-23';   // <-- edit or set Script Property
  var COMPARE_TO   = _props.getProperty('QCD_PARITY_TO')   || '2026-05-29';   // <-- edit or set Script Property

  Logger.log('=== compareQcdSources_  %s .. %s ===', COMPARE_FROM, COMPARE_TO);
  Logger.log('QCD_READ_SOURCE = %s (neon = the QCD readers are LIVE on qcd_history; sheet = default)',
             getQcdReadSource_());

  // Batch 6 (the CORE-5/F-5 rule, applied to the READ-SOURCE gates): every exit
  // returns a STRUCTURED verdict, and `clean` is never true unless real rows
  // were actually compared. These gates return `undefined` on their early exits
  // before, so a caller (or a scripted flip-readiness check) had nothing to
  // read, and the operator had only log prose to judge by.
  var verdict = function (o) {
    var v = { from: COMPARE_FROM, to: COMPARE_TO, clean: false, compared: 0,
              missingInNeon: 0, extraInNeon: 0, mismatches: 0, roundingOnly: 0, duplicates: 0, error: '' };
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) v[k] = o[k];
    return v;
  };

  var sheetGrid = readQcdSheetData_();
  if (sheetGrid.missing) {
    Logger.log('QCD Historical Data sheet missing -- nothing to compare.');
    return verdict({ error: 'QCD Historical Data sheet missing' });
  }
  var neonGrid = neonFetchQcdGrid_(COMPARE_FROM, COMPARE_TO);
  if (!neonGrid) {
    Logger.log('No Neon grid -- check NEON_* Script Properties + the '
             + 'script.external_request scope on THIS project, or that '
             + 'qcd_history has data in range.');
    return verdict({ error: 'Neon grid unavailable (unreachable / unconfigured)' });
  }

  // Normalize either grid to comparable [date|queue|source, row] entries over
  // the compare window, in source order. `windowed=true` filters (the
  // whole-sheet grid); the Neon grid is already windowed.
  // QO-3 (broad-scan 2026-10-01): a duplicated sheet row used to collapse in
  // a key->row map and read CLEAN while the sheet path sums both -- the DL-1
  // blind spot. ST3 (broad-scan 259, E2): duplicates, `compared` and the
  // empty -> INCONCLUSIVE rule now live in the one shared gate, parityGate_.
  var norm = function (grid, windowed) {
    var out = [];
    var vals = grid.values || [], disps = grid.displays || [];
    var tz = grid.ssTZ || TZ;
    for (var i = 0; i < vals.length; i++) {
      var r = vals[i], rd = disps[i];
      var dateIso = rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], tz);
      if (!dateIso) continue;
      if (windowed && (dateIso < COMPARE_FROM || dateIso > COMPARE_TO)) continue;
      var key = dateIso
        + '|' + String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1]  || '').trim()
        + '|' + String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim();
      out.push([key, {
        totalCalls:     Number(r[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1])    || 0,
        totalAnswered:  Number(r[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0,
        abandoned:      Number(r[QCD_HISTORICAL_COLS.ABANDONED - 1])      || 0,
        violations:     Number(r[QCD_HISTORICAL_COLS.VIOLATIONS - 1])     || 0,
        longestWaitSec: parseHmsDisplay_(rd[QCD_HISTORICAL_COLS.LONGEST_WAIT - 1]),
        avgAnswerSec:   parseHmsDisplay_(rd[QCD_HISTORICAL_COLS.AVG_ANSWER - 1]),
      }]);
    }
    return out;
  };
  var sEntries = norm(sheetGrid, true);
  var nEntries = norm(neonGrid, false);
  Logger.log('sheet rows (in window): %s | neon rows: %s', sEntries.length, nEntries.length);

  // Counts must match EXACTLY; the two duration-derived fields get a ±1s
  // tolerance (R5, owner parity run). WHY: the writer stores avg_answer /
  // longest_wait via normalizeDuration's Math.round(serial * 86400), and an
  // IEEE double puts a x.5-second average at 20.499999999999996 -> 20, while
  // Sheets' own display formatter rounds the SAME serial to "0:00:21". Both
  // sides are then re-parsed from display strings here, so a half-second
  // average deterministically reads 1s apart -- a re-import reproduces it
  // identically (it is NOT drift, and the gate's re-import advice can't
  // clear it). Anything >1s apart is still a real mismatch.
  var EXACT_FIELDS = ['totalCalls', 'totalAnswered', 'abandoned', 'violations'];
  var TOLERANT_FIELDS = ['longestWaitSec', 'avgAnswerSec'];   // ±1s = display-rounding noise
  var gate = parityGate_(sEntries, nEntries, {
    diff: function (s, n) {
      var diffs = [], hadRounding = false;
      EXACT_FIELDS.forEach(function (f) {
        if (String(s[f]) !== String(n[f])) diffs.push(f + ' sheet=' + s[f] + ' neon=' + n[f]);
      });
      TOLERANT_FIELDS.forEach(function (f) {
        var d = Math.abs((Number(s[f]) || 0) - (Number(n[f]) || 0));
        if (d > 1) diffs.push(f + ' sheet=' + s[f] + ' neon=' + n[f]);
        else if (d === 1) hadRounding = true;
      });
      return { diffs: diffs, rounding: hadRounding };
    },
  });
  var missingInNeon = gate.missingInNeon, extraInNeon = gate.extraInNeon;
  var mismatches = gate.mismatched, duplicates = gate.duplicates, roundingOnly = gate.roundingOnly;

  Logger.log('--- missing in Neon (sheet rows not mirrored): %s', missingInNeon.length);
  missingInNeon.slice(0, 10).forEach(function (k) { Logger.log('   %s', k); });
  Logger.log('--- extra in Neon (not on sheet): %s', extraInNeon.length);
  extraInNeon.slice(0, 10).forEach(function (k) { Logger.log('   %s', k); });
  Logger.log('--- value mismatches on common keys: %s', mismatches.length);
  mismatches.slice(0, 10).forEach(function (m) { Logger.log('   %s', m); });
  Logger.log('--- DUPLICATE rows for one date|queue|source: %s', duplicates.length);
  duplicates.slice(0, 10).forEach(function (d) { Logger.log('   %s', d); });
  if (roundingOnly) {
    Logger.log('--- ±1s duration rounding diffs (IGNORED -- write-time float rounding '
      + 'vs Sheets display rounding at half-second averages; deterministic, not drift): %s',
      roundingOnly);
  }

  // Batch 6 -- the FALSE-CLEAN hole this gate had: with ZERO comparable rows on
  // both sides (the in-source default range is a hardcoded week that ages out of
  // the data, a typo'd/future QCD_PARITY_* property, or a trimmed sheet), all
  // three counters were 0 and the gate printed "CLEAN ... gate PASSED" having
  // compared NOTHING -- the strongest possible green light for a
  // QCD_READ_SOURCE=neon flip, on no evidence. `neonFetchQcdGrid_` returns a
  // non-null EMPTY grid for an empty range, so the `!neonGrid` guard above does
  // not cover it. Since ST3 that is parityGate_'s `inconclusive`.
  var compared = gate.compared;
  if (gate.inconclusive) {
    Logger.log('=== QCD PARITY INCONCLUSIVE -- ZERO sheet rows in %s..%s, so nothing was '
      + 'compared. This is NOT a pass. Set QCD_PARITY_FROM / QCD_PARITY_TO to a '
      + 'range the QCD sheet actually covers (the in-source default is a fixed '
      + 'week and ages out), then re-run. Do NOT flip QCD_READ_SOURCE on this. ===',
      COMPARE_FROM, COMPARE_TO);
    return verdict({ error: 'no sheet rows in range -- nothing compared',
                     extraInNeon: extraInNeon.length });
  }

  var clean = gate.clean;
  Logger.log('=== QCD PARITY %s ===', clean
    ? 'CLEAN -- qcd_history matches the sheet for this range (' + compared
      + ' rows compared); the QCD read-back gate PASSED'
    : 'MISMATCH -- resolve before setting QCD_READ_SOURCE=neon. Re-run the daily import '
      + 'for the affected date(s) (writeQCDRowsToNeon is authoritative per-date), or delete '
      + 'EXTRA-in-Neon phantom rows in SQL, then re-run this check. DUPLICATE rows -> '
      + 'force re-import the date (it deletes then rebuilds the date, Operator State #56).');
  return verdict({ clean: clean, compared: compared,
                   missingInNeon: missingInNeon.length, extraInNeon: extraInNeon.length,
                   mismatches: mismatches.length, roundingOnly: roundingOnly,
                   duplicates: duplicates.length });
}

/**
 * Editor-run wrapper for compareQcdSources_ (the Run picker hides `_`-suffixed
 * functions). Pick `runQcdParityCheck` from the dropdown and read the log.
 */
function runQcdParityCheck() {
  assertAdmin_();   // editor-run wrapper, but the bare name is RPC-reachable
  var v = compareQcdSources_();
  // Self-cleaning tool params (see runDqeParityCheck): CLEAN clears the
  // window; MISMATCH/INCONCLUSIVE keeps it for the fix-and-re-run loop.
  if (v && v.clean && typeof clearToolParamsAfterCleanRun_ === 'function') {
    clearToolParamsAfterCleanRun_(['QCD_PARITY_FROM', 'QCD_PARITY_TO'], 'runQcdParityCheck');
  }
  return v;
}

