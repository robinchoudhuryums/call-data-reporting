/**
 * Shared utility functions used across multiple dashboard .gs files.
 *
 * Consolidated here so cross-file dependencies via Apps Script's
 * shared global scope are explicit rather than implicit. Each
 * function was previously defined in the file noted below; callers
 * are unchanged (global scope is flat).
 */

// -- Auth (was Alerts.gs) -------------------------------------------------

// Trigger identity (O-3, broad-scan 2026-09-17): an installable time trigger
// runs as the user who INSTALLED it, and Session.getActiveUser() resolves that
// owner inside the trigger -- CacheWarm.gs calls these gated public functions
// from its trigger by design, and F-27 measured warm runs attributed to the
// installing admin. Engines that split out a gate-free `_` core do so to
// decouple from the RPC gate, not because the identity is missing. Every
// installer is assertAdmin_-gated, so the trigger owner is an admin at
// install time; an owner later removed from ADMIN_EMAILS surfaces as a
// recorded FAILED outcome on the Health page, never a silent no-op.
function assertAdmin_() {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  // A-3: this gate guards EVERY admin surface (Dept Config, Caller Lookup,
  // Orphan Fix, setup(), Health, the Access editor, ...), so the message
  // must not name one of them -- "Alerts are admin-only." actively misled
  // during exactly the ADMIN_EMAILS-misconfiguration triage where it shows
  // (Operator State #13).
  if (user.role !== 'admin') {
    throw new Error('This action is admin-only. If you should be an admin, check the '
      + 'ADMIN_EMAILS Script Property (Operator State #13).');
  }
}

/**
 * Shared per-department access gate for the report endpoints
 * (Data.gs, IndividualReport, PerformanceReport, CompareRangesReport,
 * InsightsReport, MissedCallsReport, QCDReport). Centralizes the
 * dept-authorization triad that was previously copy-pasted verbatim at
 * ~10 call sites, so the security-relevant check can't drift between
 * them. Throws on rejection; returns nothing on success.
 *
 *   - role 'none'    -> 'Not authorized.' (defense-in-depth; callers
 *                       generally check this earlier too)
 *   - manager        -> may only request their own department
 *   - manager+allDepts (#1) -> like admin: any department that exists
 *   - admin          -> may request any department that exists
 *
 * Reports with a non-standard scope (InboundReport's company-view /
 * manager-pin, CompanyOverview's company-wide aggregate) keep their
 * own gates and intentionally do NOT route through this helper.
 */
function assertDeptAccess_(user, dept) {
  // Phase A (agent role): EXPLICIT ALLOWLIST, not a role-none denylist. The
  // old `role === 'none'` check let any UNRECOGNIZED role fall through both
  // pinning branches below and pass unpinned -- exactly how a naive
  // role:'agent' would have inherited manager-grade access to every report
  // endpoint. Any role that isn't admin or manager is refused here; new
  // roles opt IN to dept access deliberately, never by omission.
  if (!user || (user.role !== 'admin' && user.role !== 'manager')) {
    throw new Error('Not authorized.');
  }
  // Managers are pinned to their ASSIGNED dept(s); all-dept managers (Access
  // Control dept = "ALL") + admins may request any department that exists.
  // Tier C: a manager may hold MORE THAN ONE dept -- accept any in the list.
  // `departments` is a one-element list for single-dept managers, so this is
  // byte-equivalent to the old `dept !== user.department` check for them.
  if (user.role === 'manager' && !user.allDepts) {
    var mine = (user.departments && user.departments.length) ? user.departments : [user.department];
    if (mine.indexOf(dept) === -1) throw new Error('Not authorized for this department.');
  }
  if ((user.role === 'admin' || user.allDepts) && getAllDepartments_().indexOf(dept) === -1) {
    throw new Error('Unknown department: ' + dept);
  }
}

/**
 * AC-1 (broad-scan 2026-10-01): the NON-THROWING twin of assertDeptAccess_,
 * for callers that widen a request on the user's behalf (a parent dept's
 * sub-queues) rather than serve one the user named. Such a caller must DROP a
 * dept the user cannot reach -- never throw: when a Dept Config read fails,
 * resolveUser_ correctly fails closed (no sub-queue expansion) while
 * subQueueChildMap_ still serves the seed edges, and the throw locked every
 * Sales / CSR / Power manager out of My Department until a read succeeded.
 */
function userCanAccessDept_(user, dept) {
  try { assertDeptAccess_(user, dept); return true; } catch (e) { return false; }
}

/**
 * Phase A (agent role) deny wall for surfaces WITHOUT a dept argument --
 * company-wide reads (Overview, YTD trend, all-dept QCD) and the escalation
 * entry points, which predate the agent role and must not silently include
 * it. Same allowlist discipline as assertDeptAccess_; Phase B grants the
 * agent role its OWN endpoints rather than widening these.
 */
function assertManagerOrAdmin_(user) {
  if (!user || (user.role !== 'admin' && user.role !== 'manager')) {
    throw new Error('Not authorized.');
  }
}

// SEC-1 (broad-scan 2026-09-23): the DQE / QCD report RPCs accepted ANY
// valid window, so `from: '2000-01-01'` -- shifted a day per call to defeat
// the cache -- read the whole history each time (a json_agg with no LIMIT on
// the Neon path, prior window doubling it): the R24 monthly-transfer-cap
// incident, reachable by any manager (or agent) from devtools. The per-call
// reports already capped at 366 days. Two years covers every UI preset
// (lastYear / last12Months) AND INV-29's >366-day trend branch; the agent
// app's presets never exceed a year.
var REPORT_MAX_RANGE_DAYS = 731;
var AGENT_MAX_RANGE_DAYS = 366;

/** Inclusive day count of an ISO window (UTC arithmetic, DST-proof). */
function reportRangeDays_(from, to) {
  var f = String(from).split('-').map(Number), t = String(to).split('-').map(Number);
  return Math.round((Date.UTC(t[0], t[1] - 1, t[2]) - Date.UTC(f[0], f[1] - 1, f[2])) / 86400000) + 1;
}

/**
 * SEC-1. Throws when an already-validated ISO window spans more than
 * `maxDays` (default REPORT_MAX_RANGE_DAYS). `label` names the window in the
 * message ('Prior range' for a client-supplied comparison window).
 */
function assertReportRangeCap_(from, to, maxDays, label) {
  var cap = maxDays || REPORT_MAX_RANGE_DAYS;
  if (reportRangeDays_(from, to) > cap) {
    throw new Error((label || 'Range') + ' is capped at ' + cap + ' days.');
  }
}

/**
 * DL-4 (broad-scan 2026-10-01): SEC-1 capped the prior window's LENGTH but not
 * its DISTANCE. The reports read one span covering both windows
 * ([priorFrom, to]), so a two-day prior in 2000 plus a current window ending
 * yesterday read 26 years of history -- the cost SEC-1 exists to bound, with a
 * fresh cache key per prior window. The longest legitimate combination is a
 * maximal window with a year-over-year prior, so the COMBINED span is capped at
 * REPORT_MAX_RANGE_DAYS + 366.
 */
var REPORT_MAX_SPAN_DAYS = REPORT_MAX_RANGE_DAYS + 366;

/** DL-4: throws when the window plus its comparison window span too much history. */
function assertReportSpanCap_(from, to, priorFrom, priorTo) {
  var lo = priorFrom < from ? priorFrom : from;
  var hi = priorTo > to ? priorTo : to;
  if (reportRangeDays_(lo, hi) > REPORT_MAX_SPAN_DAYS) {
    throw new Error('The comparison window is too far from the report window: together they may span at most '
      + REPORT_MAX_SPAN_DAYS + ' days.');
  }
}

// EN-1 (broad-scan 2026-10-01): an installable trigger belongs to the account
// that ran the installer, and getProjectTriggers() lists only the CALLER's
// triggers. The UI-wired installers run as the deployer (executeAs:
// USER_DEPLOYING), but five are EDITOR-run (pipeline watch, DQE silence,
// sheet coverage, Neon retention, and -- F17 -- the ingest watchdog, which
// EN-1 missed): a second admin running one from the editor
// created a trigger the Health page -- which runs as the deployer -- cannot
// see ("NO trigger installed but flag=true") and the deployer's uninstall
// cannot remove (a duplicate on reinstall). Those installers record WHO
// installed each handler here; Health names a foreign owner instead.
function recordTriggerInstaller_(handler, installed) {
  try {
    var props = PropertiesService.getScriptProperties();
    var map = {};
    try { map = JSON.parse(props.getProperty('TRIGGER_INSTALLERS') || '{}') || {}; } catch (e) { map = {}; }
    if (installed) {
      var who = '';
      try { who = String(Session.getEffectiveUser().getEmail() || ''); } catch (e) { who = ''; }
      map[handler] = who || '(unknown)';
    } else {
      delete map[handler];
    }
    props.setProperty('TRIGGER_INSTALLERS', JSON.stringify(map));
  } catch (e) {
    Logger.log('recordTriggerInstaller_ (%s): not recorded: %s', handler, (e && e.message) || e);
  }
}

/** EN-1: { handler: installer email } as recorded by recordTriggerInstaller_. */
function readTriggerInstallers_() {
  try {
    return JSON.parse(PropertiesService.getScriptProperties().getProperty('TRIGGER_INSTALLERS') || '{}') || {};
  } catch (e) { return {}; }
}

// -- Report-usage telemetry --------------------------------------------------

/**
 * Appends one row to the Report Usage sheet recording a report open.
 * Called from the public report endpoints on BOTH the cache-hit and
 * fresh-compute paths, so the sheet reflects actual usage (the
 * evidence base for the PR/CR retirement decisions).
 *
 * INV-01 TELEMETRY CARVE-OUT -- the one sanctioned spreadsheet write
 * reachable from non-admin RPCs. Kept safe by construction:
 *   - append-only, fixed 6-column schema (REPORT_USAGE_HEADERS);
 *   - no user-controlled free text: `report` is a code constant at
 *     each call site, `dept` has already passed the caller's
 *     dept-validation, role/email come from resolveUser_;
 *   - best-effort: any failure (missing sheet pre-setup(), quota,
 *     transient error) is swallowed -- telemetry must never block,
 *     slow-fail, or error a report.
 * Do NOT add parameters that carry caller-supplied strings, and do
 * not reuse this helper for anything that isn't pure telemetry.
 */
// F-27: set TRUE by the cache-warm trigger (CacheWarm.gs) for the duration
// of a warm run, so automated warm traffic doesn't append rows to Report
// Usage -- the sheet is the evidence base for report-retirement decisions,
// and daily warm runs (~14 fresh-compute "summary" rows/day attributed to
// the installing admin) would permanently skew it. Same-execution global:
// Apps Script executions are single-threaded, so the trigger's nested
// report calls see the flag; other users' executions have their own scope.
var REPORT_USAGE_SUPPRESS_ = false;

function logReportUsage_(report, dept, user, cacheHit) {
  if (REPORT_USAGE_SUPPRESS_) return;   // cache-warm context (F-27)
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.REPORT_USAGE);
    if (!sheet) return;   // setup() not re-run yet -- silently skip
    // F2 (broad-scan 2026-10-14): the dept column is DATA at some call sites
    // -- a roster agent name (individual:to-agent), escalation departments read
    // back from Neon (escalations:delete) -- so it goes through the same
    // formula guard as every other admin-opened sheet writer (CORE-7 / S2B-7),
    // here at the one chokepoint for all of them.
    sheet.appendRow([
      new Date(),
      sheetSafeCell_(String(report || '')),
      sheetSafeCell_(String(dept || '')),
      (user && user.role)  ? String(user.role)  : '',
      (user && user.email) ? String(user.email) : '',
      cacheHit ? 'TRUE' : 'FALSE',
    ]);
  } catch (e) { /* best-effort -- never block a report */ }
}

/**
 * Editor-run visibility shim (R19): the Apps Script editor DISCARDS a
 * function's return value — running an install/uninstall/status admin RPC
 * from the Run picker shows only "started / completed", which reads as
 * "did nothing". Route the status object through this before returning so
 * the Execution log prints the actual state; RPC callers are unaffected
 * (the value passes through untouched).
 */
function logStatusReturn_(out) {
  try { Logger.log(JSON.stringify(out)); } catch (e) { /* best-effort */ }
  return out;
}

/**
 * Self-cleaning diagnostic-tool params (prop-registry batch): the parity /
 * vetting tools read their window/dept inputs from Script Properties, which
 * otherwise accumulate forever once a vetting round is done. Called by each
 * tool ONLY on its CLEAN/PASS outcome — a MISMATCH / INCONCLUSIVE / FAILED
 * run keeps the params so the documented fix-and-re-run loop (e.g. Inbound
 * parity's "run → populate aliases → re-run") re-runs the SAME window.
 * Deletes only keys actually present; best-effort (a property hiccup must
 * never turn a clean verdict into a throw); logs what it cleared so the
 * operator knows to set the range again before any future run.
 */
/**
 * ST4 (cycle 261 E4): stamps a release-precondition tool's outcome -- when
 * (ISO) and the verdict line, trimmed -- for the Health page's Release
 * readiness rows. Best-effort: a property hiccup never changes the tool's own
 * answer. Callers check the admin gate before calling.
 */
function releaseRecordOutcome_(whenKey, resultKey, result) {
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty(whenKey, new Date().toISOString());
    props.setProperty(resultKey, String(result == null ? '' : result).slice(0, 500));
  } catch (e) { /* best-effort */ }
}

function clearToolParamsAfterCleanRun_(keys, toolLabel) {
  try {
    var props = PropertiesService.getScriptProperties();
    var cleared = [];
    (keys || []).forEach(function (k) {
      if (props.getProperty(k) !== null) { props.deleteProperty(k); cleared.push(k); }
    });
    if (cleared.length) {
      Logger.log('[tool-params] %s: cleared %s after a clean run (self-cleaning; '
        + 'set again before the next run).', toolLabel, cleared.join(', '));
    }
  } catch (e) { /* best-effort */ }
}

// -- Formatting (was IndividualReport.gs) ----------------------------------

/**
 * FO-261-20 (owner report 2026-12-08): Logger.log with a format string hands
 * each argument to Java's String.format, so a JS number in a %s slot prints as
 * a Double -- "609.0". The editor-run reports whose log the owner reads pass
 * their figures through this instead: every number argument becomes its own
 * String() first. Same signature as Logger.log.
 */
function logPlain_() {
  var args = Array.prototype.slice.call(arguments).map(function (x, i) {
    return (i > 0 && typeof x === 'number') ? String(x) : x;
  });
  Logger.log.apply(Logger, args);
}

function formatSecondsHms_(totalSeconds) {
  if (!totalSeconds || totalSeconds === 0) return '0:00:00';
  totalSeconds = Math.round(totalSeconds);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  return h + ':' + pad(m) + ':' + pad(s);
}

function generateMonthList_(start, end) {
  const out = [];
  const cur = new Date(start.getFullYear(), start.getMonth(), 1);
  const last = new Date(end.getFullYear(), end.getMonth(), 1);
  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  while (cur <= last) {
    out.push(cur.getFullYear() + '-' + pad(cur.getMonth() + 1));
    cur.setMonth(cur.getMonth() + 1);
  }
  return out;
}

/**
 * INV-29 monthly-trend window start. The single source of truth for the
 * 12-month trend axis, shared by the Individual, Performance, Insights,
 * and QCD reports so their trends stay aligned (previously this exact
 * block was hand-copied into all four -- a silent-drift trap, since
 * INV-29 *requires* IR and PR to align). Given the selected range's
 * start/end Dates, returns the trend-window START as a Date:
 *   - the range's own start when the range is > 366 days OR a full
 *     calendar year (Jan 1 - Dec 31 of one year) -- the range IS the
 *     window;
 *   - otherwise first-of-month(end - 12 months).
 * Callers derive their own ISO strings and call
 * generateMonthList_(start, end) for the bucket keys.
 *
 * Caller dates are noon-anchored; Math.round (not ceil) keeps the
 * +-1h DST wobble from inflating fall-back ranges by a day at the
 * 366-day boundary.
 */
function computeTrendStartDate_(startDate, endDate) {
  const msPerDay = 86400000;
  const diffDays = Math.round(Math.abs(endDate - startDate) / msPerDay) + 1;
  const isFullYear =
       startDate.getMonth() === 0 && startDate.getDate() === 1
    && endDate.getMonth()   === 11 && endDate.getDate()   === 31
    && startDate.getFullYear() === endDate.getFullYear();
  let trendStartDate;
  if (diffDays > 366 || isFullYear) {
    trendStartDate = new Date(startDate);
  } else {
    trendStartDate = new Date(endDate);
    // DATA-8 (broad-scan 2026-09-23, Batch 9): day FIRST, then month. With
    // the month first, an end date of Feb 29 moved to Feb 29 of the prior
    // (non-leap) year, which rolled over to Mar 1 -- and setDate(1) then kept
    // March, so the "12-month" trend silently lost its first month.
    trendStartDate.setDate(1);
    trendStartDate.setMonth(trendStartDate.getMonth() - 12);
  }
  return trendStartDate;
}

// -- Numeric (was Alerts.gs) -----------------------------------------------

/**
 * Counts WORKING days (Mon-Fri) in [fromIso, toIso] inclusive. Used by the
 * Compare Ranges / Insights length-mismatch flag (INV-35) so two windows
 * with the same number of workdays but a different number of calendar days
 * (e.g. 10 calendar days spanning 2 weekends vs 8 spanning 1) are NOT
 * falsely flagged as mismatched. Weekends AND company holidays (S5: the
 * COMPANY_HOLIDAYS Script Property, same tolerant grammar as the Alert
 * Config Skip Dates cell) are skipped. UTC-noon iteration is DST-safe
 * (mirrors computePriorWindow_). ISO strings 'YYYY-MM-DD'; returns 0 on
 * empty input or an all-weekend window.
 *
 * `dept` (optional, F11 -- owner ruling 2026-11-25): a ONE-department
 * exception day for that department is skipped too, because that
 * department's figures leave it out; without `dept` only all-department days
 * are (a company figure keeps a one-department day).
 */
function countWorkingDays_(fromIso, toIso, dept) {
  if (!fromIso || !toIso) return 0;
  const f = String(fromIso).split('-');
  const t = String(toIso).split('-');
  let ms  = Date.UTC(Number(f[0]), Number(f[1]) - 1, Number(f[2]), 12);
  let end = Date.UTC(Number(t[0]), Number(t[1]) - 1, Number(t[2]), 12);
  if (isNaN(ms) || isNaN(end)) return 0;
  if (end < ms) { const tmp = ms; ms = end; end = tmp; }
  const dayMs = 86400000;
  let count = 0;
  for (let cur = ms; cur <= end; cur += dayMs) {
    const d = new Date(cur);
    const dow = d.getUTCDay();   // 0=Sun .. 6=Sat
    if (dow === 0 || dow === 6) continue;
    // S5: company holidays (COMPANY_HOLIDAYS Script Property) don't count
    // as working days either -- two windows straddling a holiday unevenly
    // no longer read as a genuine length mismatch (INV-35). Noon-UTC anchor
    // makes the ISO slice date-stable.
    if (isCompanyHoliday_(d.toISOString().slice(0, 10))) continue;
    // Owner 2026-10-22 (#81): an ALL-department exception day is not a day
    // the figures count either, so a per-workday average does not divide by it.
    if (typeof exceptionDayFor_ === 'function' && exceptionDayFor_(d.toISOString().slice(0, 10), dept == null ? null : dept)) continue;
    count++;
  }
  return count;
}

// -- S5: company-holiday awareness ------------------------------------------
//
// A GLOBAL holiday list: "the company is closed", distinct from the per-dept
// Alert Config Skip Dates. Two sources, ONE accessor (H1):
//   1. the `Company Holidays` sheet (SHEETS.COMPANY_HOLIDAYS, created by
//      setup()) -- the PRIMARY source since H1: one range per row in the
//      Skip Dates grammar (`2026-12-25`, `2026-11-26..2026-11-27`, or a comma
//      list in one cell), Active blank/TRUE, FALSE parks a row. It moved to a
//      sheet so an EXTERNAL reader sees the same calendar: team-tools reads
//      this tab from the same workbook for its "previous workday" math
//      (Operator State #68), where it used to walk weekends only.
//   2. the `COMPANY_HOLIDAYS` Script Property -- the FALLBACK, consulted only
//      while the sheet is absent, unreadable, or has no ACTIVE row. The same
//      tolerant grammar (parseSkipDateRanges_ parses both).
// The sheet WINS as soon as it holds one active range: the two sources are not
// unioned, so a half-migrated property cannot hide a date the external reader
// never sees (the Health page's company-holidays row says which source is
// live and flags a property that the sheet now shadows). Unset/empty on both
// => no holidays => every consumer behaves byte-identically to pre-S5 (the
// INV-54 regression-safety pattern).
// Consumers: countWorkingDays_ (INV-35 length-mismatch), prevBusinessDayIso_
// (alerts + daily digest walk-back), the trigger-run holiday skips in
// runDailyAlerts_ / runDailyDigests_, the Overview axes, the coverage checks,
// the coaching window. The client form hints read the same ranges via
// window.__COMPANY_HOLIDAYS__ (renderDashboard_).

var COMPANY_HOLIDAYS_MEMO_ = null;      // per-execution (tests reset it)
var COMPANY_HOLIDAYS_SOURCE_ = '';      // 'sheet' | 'sheet-copy' | 'property' | 'none'; '-shadowed' / 'sheet-error' suffixes (Health row)

// ENG-8 (broad-scan 2026-10-12): the last ranges a SUCCESSFUL sheet read
// produced, so a failed read serves the calendar the sheet last held rather
// than the property -- which H1 tells the operator to CLEAR once the sheet is
// populated, leaving a failed read to treat every holiday as a workday (alerts
// and digests fire on Christmas, the walk-back assesses the closed day).
// Rewritten only when the ranges change; deleted when the sheet reads EMPTY,
// so an operator clearing the sheet is never overridden by a stale copy.
var COMPANY_HOLIDAYS_COPY_PROP_ = 'COMPANY_HOLIDAYS_SHEET_COPY';

function getCompanyHolidayRanges_() {
  if (COMPANY_HOLIDAYS_MEMO_) return COMPANY_HOLIDAYS_MEMO_;
  let props = null, raw = null, copy = null;
  try {
    props = PropertiesService.getScriptProperties();
    raw = props.getProperty('COMPANY_HOLIDAYS');
    copy = props.getProperty(COMPANY_HOLIDAYS_COPY_PROP_);
  } catch (e) {}
  let sheetRead = sheetReadCompanyHolidayRanges_();   // { ranges, error }
  if (sheetRead.error) sheetRead = sheetReadCompanyHolidayRanges_();   // ENG-8: one retry (a transient timeout)
  if (sheetRead.ranges && sheetRead.ranges.length) {
    COMPANY_HOLIDAYS_MEMO_ = sheetRead.ranges;
    // A property still set beside a populated sheet is IGNORED, not merged --
    // say so (the Health row reads this) rather than silently shadowing it.
    COMPANY_HOLIDAYS_SOURCE_ = raw ? 'sheet-shadowed' : 'sheet';
    try {
      const json = JSON.stringify(sheetRead.ranges);
      if (props && json !== copy && json.length <= 8000) props.setProperty(COMPANY_HOLIDAYS_COPY_PROP_, json);
    } catch (eW) { /* best-effort: the live read already served */ }
    return COMPANY_HOLIDAYS_MEMO_;
  }
  if (!sheetRead.error) {
    // A readable sheet that is absent or empty is a real "nothing configured"
    // -- retire the copy so it can never resurrect cleared dates.
    if (props && copy) { try { props.deleteProperty(COMPANY_HOLIDAYS_COPY_PROP_); } catch (eD) {} }
  } else if (copy) {
    let parsed = null;
    try { parsed = JSON.parse(copy); } catch (eP) { parsed = null; }
    if (Array.isArray(parsed) && parsed.length) {
      COMPANY_HOLIDAYS_MEMO_ = parsed.filter(function (r) { return r && r.from && r.to; })
        .map(function (r) { return { from: String(r.from), to: String(r.to) }; });
      COMPANY_HOLIDAYS_SOURCE_ = 'sheet-copy+sheet-error';
      return COMPANY_HOLIDAYS_MEMO_;
    }
  }
  COMPANY_HOLIDAYS_MEMO_ = raw ? parseSkipDateRanges_(raw) : [];
  COMPANY_HOLIDAYS_SOURCE_ = (raw ? 'property' : 'none') + (sheetRead.error ? '+sheet-error' : '');
  if (sheetRead.error && !raw) {
    try { Logger.log('[company-holidays] sheet unreadable and no last-good copy or property -- this request treats every weekday as a working day'); } catch (eL) {}
  }
  return COMPANY_HOLIDAYS_MEMO_;
}

/** Health-page accessor: which source the memoized list came from. */
function companyHolidaySource_() {
  getCompanyHolidayRanges_();
  return COMPANY_HOLIDAYS_SOURCE_;
}

/**
 * Reads the `Company Holidays` sheet into [{from, to}] ranges (H1). Positional
 * per COMPANY_HOLIDAYS_HEADERS (Dates = col 1, Active = col 3), the INV-46
 * convention for the dashboard-managed config sheets. Returns
 * { ranges: [], error: false } for an absent or empty sheet (the documented
 * property fallback) and { ranges: [], error: true } when the READ threw (a
 * transient "Service Spreadsheets timed out"), so the caller can tell
 * "nothing configured" from "could not read" -- the deptConfigReadFailed_
 * distinction. A Dates cell that Sheets coerced to a Date is formatted in
 * the SPREADSHEET's tz (the sheet is on America/Mexico_City, the script on
 * America/Chicago -- INV-02's twin), never via toISOString.
 */
function sheetReadCompanyHolidayRanges_() {
  const out = { ranges: [], error: false };
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.COMPANY_HOLIDAYS);
    if (!sheet) return out;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return out;
    const width = Math.min(Math.max(sheet.getMaxColumns(), 1), COMPANY_HOLIDAYS_HEADERS.length);
    const rows = sheet.getRange(2, 1, lastRow - 1, width).getValues();
    let tz = null;
    try { tz = ss.getSpreadsheetTimeZone(); } catch (eTz) { tz = null; }
    for (let i = 0; i < rows.length; i++) {
      const active = rows[i][2];
      if (active === false || String(active).trim().toLowerCase() === 'false') continue;
      let cell = rows[i][0];
      if (cell instanceof Date) {
        if (isNaN(cell.getTime())) continue;
        cell = Utilities.formatDate(cell, tz || Session.getScriptTimeZone(), 'yyyy-MM-dd');
      }
      const spec = String(cell == null ? '' : cell).trim();
      if (!spec) continue;
      const parsed = parseSkipDateRanges_(spec);
      for (let j = 0; j < parsed.length; j++) out.ranges.push(parsed[j]);
    }
  } catch (e) {
    out.error = true;
    try { Logger.log('[company-holidays] sheet read failed, falling back to the COMPANY_HOLIDAYS property: ' + (e && e.message ? e.message : e)); } catch (eL) {}
  }
  return out;
}

function isCompanyHoliday_(dateIso) {
  return isDateInSkipRanges_(dateIso, getCompanyHolidayRanges_());
}

// ── Exception days (owner 2026-10-22, Operator State #81) ──────────────────
// Days whose data is REAL but unfair to judge by (the 09/21 8x8 outage). Every
// windowed figure leaves them out -- counts as well as rates, so the numbers on
// a screen keep reconciling -- and every report says so. One list, three
// layers: the per-execution memo, a 5-minute CacheService copy (busted by the
// editor's save), the `Exception Days` sheet; a FAILED sheet read falls back to
// the last-good copy in EXCEPTION_DAYS_SHEET_COPY, because a silent "none" would
// put the outage day back into everyone's numbers.
var EXCEPTION_DAYS_MEMO_ = null;            // per-execution (tests reset it)
var EXCEPTION_INCLUDE_MEMO_ = false;        // per-execution: an ADMIN asked to include them
var EXCEPTION_DAYS_COPY_PROP_ = 'EXCEPTION_DAYS_SHEET_COPY';
var EXCEPTION_DAYS_CACHE_KEY_ = 'excDays:v1';

/**
 * PURE. True for a 'YYYY-MM-DD' string that names a REAL calendar day (F7):
 * 2026-11-31 or 2026-02-30 -- which `new Date()` silently rolls into the next
 * month, so the old isNaN test passed them -- is refused, by calendar
 * arithmetic (no Date involved). Every date the exception / partial-day
 * layers accept, and every date they inline into SQL as `'...'::date`, goes
 * through this.
 */
function isCalendarIsoDate_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s));
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return false;
  // Plain calendar arithmetic (no Date): the Gregorian leap rule.
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return d <= dim;
}

/**
 * F10: the editors' view of a row whose DATE cell cannot be read -- a
 * hand-typed `9/21/2026` (col A is plain text, so it stays text) or an
 * impossible day. Returns { row, value } for such a row, else null (a blank
 * date cell is a blank row, not an unreadable one). The readers drop these
 * rows, so without this the editor showed nothing and the day silently
 * counted as an ordinary day.
 */
function unreadableDateRow_(cell, sheetRow, tz) {
  if (cell == null || cell === '') return null;
  if (cell instanceof Date) {
    if (!isNaN(cell.getTime())) return null;
    return { row: sheetRow, value: '' };
  }
  const text = String(cell).trim();
  if (!text) return null;
  if (exceptionDayFromRow_([text, '', '', ''], tz)) return null;
  return { row: sheetRow, value: text.slice(0, 40) };
}

/** PURE. One sheet row -> { date, depts, reason } or null (blank / bad date / inactive). */
function exceptionDayFromRow_(row, tz) {
  if (!row) return null;
  const active = row[3];
  if (active === false || /^(false|no|0)$/i.test(String(active == null ? '' : active).trim())) return null;
  let cell = row[0];
  if (cell instanceof Date) {
    if (isNaN(cell.getTime())) return null;
    cell = Utilities.formatDate(cell, tz || Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  const date = String(cell == null ? '' : cell).trim();
  if (!isCalendarIsoDate_(date)) return null;   // F7: a real day, not just the shape
  const rawDepts = String(row[1] == null ? '' : row[1]).trim();
  const depts = /^(all|\*)?$/i.test(rawDepts) ? []
    : rawDepts.split(',').map(function (d) { return d.trim(); }).filter(Boolean);
  return { date: date, depts: depts, reason: String(row[2] == null ? '' : row[2]).trim() };
}

function sheetReadExceptionDays_() {
  const out = { days: [], error: false };
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.EXCEPTION_DAYS);
    if (!sheet) return out;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return out;
    const width = Math.min(Math.max(sheet.getMaxColumns(), 1), 4);
    const rows = sheet.getRange(2, 1, lastRow - 1, width).getValues();
    let tz = null;
    try { tz = ss.getSpreadsheetTimeZone(); } catch (eTz) { tz = null; }
    rows.forEach(function (r) { const d = exceptionDayFromRow_(r, tz); if (d) out.days.push(d); });
    out.days.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
  } catch (e) {
    out.error = true;
    try { Logger.log('[exception-days] sheet read failed: ' + (e && e.message ? e.message : e)); } catch (eL) {}
  }
  return out;
}

/** The active exception days, oldest first -- [{ date, depts ([] = all), reason }]. */
function getExceptionDays_() {
  if (EXCEPTION_DAYS_MEMO_) return EXCEPTION_DAYS_MEMO_;
  let cache = null;
  try { cache = CacheService.getScriptCache(); } catch (eC) { cache = null; }
  if (cache) {
    try {
      const hit = cache.get(EXCEPTION_DAYS_CACHE_KEY_);
      if (hit) { EXCEPTION_DAYS_MEMO_ = JSON.parse(hit); return EXCEPTION_DAYS_MEMO_; }
    } catch (eH) { /* a bad cache entry just means a sheet read */ }
  }
  let props = null;
  try { props = PropertiesService.getScriptProperties(); } catch (eP) { props = null; }
  let read = sheetReadExceptionDays_();
  if (read.error) read = sheetReadExceptionDays_();   // one retry (a transient timeout)
  if (!read.error) {
    EXCEPTION_DAYS_MEMO_ = read.days;
    const json = JSON.stringify(read.days);
    try { if (cache && json.length < 90000) cache.put(EXCEPTION_DAYS_CACHE_KEY_, json, CACHE_TTL_SECONDS); } catch (ePut) {}
    try {
      if (props) {
        const copy = props.getProperty(EXCEPTION_DAYS_COPY_PROP_);
        if (!read.days.length) { if (copy) props.deleteProperty(EXCEPTION_DAYS_COPY_PROP_); }
        else if (json !== copy && json.length <= 8000) props.setProperty(EXCEPTION_DAYS_COPY_PROP_, json);
      }
    } catch (eW) { /* best-effort: the live read already served */ }
    return EXCEPTION_DAYS_MEMO_;
  }
  let parsed = null;
  try { parsed = props ? JSON.parse(props.getProperty(EXCEPTION_DAYS_COPY_PROP_) || 'null') : null; } catch (eJ) { parsed = null; }
  EXCEPTION_DAYS_MEMO_ = Array.isArray(parsed) ? parsed : [];
  try { Logger.log('[exception-days] sheet unreadable -- using the last-good copy (' + EXCEPTION_DAYS_MEMO_.length + ' day(s))'); } catch (eL2) {}
  return EXCEPTION_DAYS_MEMO_;
}

// ── Partial days (P7, owner 2026-11-16, Operator State #94) ─────────────────
// An agent's day that counts as less than a whole day in the PER-DAY figures.
// Rule A: only the divisor changes -- calls, totals and rates never do. Two
// layers: the per-execution memo and a 5-minute CacheService copy (busted by
// the editor's save). A FAILED sheet read is not cached and reads as "no
// marks" for that execution: the per-day figures fall back to whole days,
// which is what they were before any mark existed.
var PARTIAL_DAYS_MEMO_ = null;        // per-execution: the list
var PARTIAL_DAYS_INDEX_MEMO_ = null;  // per-execution: 'agent\u0000date' -> credit
var PARTIAL_DAYS_CACHE_KEY_ = 'partialDays:v1';

/** PURE. One sheet row -> { date, agent, credit, reason } or null (blank / bad date / bad credit). */
function partialDayFromRow_(row, tz) {
  if (!row) return null;
  const d = exceptionDayFromRow_([row[0], '', '', ''], tz);   // the same date cell rules
  if (!d) return null;
  const agent = String(row[1] == null ? '' : row[1]).trim();
  if (!agent) return null;
  const credit = Number(row[2]);
  if (String(row[2] == null ? '' : row[2]).trim() === '' || !isFinite(credit) || credit < 0 || credit >= 1) return null;
  return { date: d.date, agent: agent, credit: credit, reason: String(row[3] == null ? '' : row[3]).trim() };
}

function sheetReadPartialDays_() {
  const out = { days: [], error: false };
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.PARTIAL_DAYS);
    if (!sheet) return out;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return out;
    const width = Math.min(Math.max(sheet.getMaxColumns(), 1), 4);
    const rows = sheet.getRange(2, 1, lastRow - 1, width).getValues();
    let tz = null;
    try { tz = ss.getSpreadsheetTimeZone(); } catch (eTz) { tz = null; }
    rows.forEach(function (r) { const d = partialDayFromRow_(r, tz); if (d) out.days.push(d); });
    out.days.sort(function (a, b) {
      return a.date < b.date ? -1 : (a.date > b.date ? 1 : (a.agent < b.agent ? -1 : (a.agent > b.agent ? 1 : 0)));
    });
  } catch (e) {
    out.error = true;
    try { Logger.log('[partial-days] sheet read failed: ' + (e && e.message ? e.message : e)); } catch (eL) {}
  }
  return out;
}

/** The partial-day marks, oldest first -- [{ date, agent, credit, reason }]. */
function getPartialDays_() {
  if (PARTIAL_DAYS_MEMO_) return PARTIAL_DAYS_MEMO_;
  let cache = null;
  try { cache = CacheService.getScriptCache(); } catch (eC) { cache = null; }
  if (cache) {
    try {
      const hit = cache.get(PARTIAL_DAYS_CACHE_KEY_);
      if (hit) { PARTIAL_DAYS_MEMO_ = JSON.parse(hit); return PARTIAL_DAYS_MEMO_; }
    } catch (eH) { /* a bad cache entry just means a sheet read */ }
  }
  const read = sheetReadPartialDays_();
  PARTIAL_DAYS_MEMO_ = read.days;
  if (!read.error) {
    const json = JSON.stringify(read.days);
    try { if (cache && json.length < 90000) cache.put(PARTIAL_DAYS_CACHE_KEY_, json, CACHE_TTL_SECONDS); } catch (ePut) {}
  }
  return PARTIAL_DAYS_MEMO_;
}

/** The editor's save: the next read anywhere goes back to the sheet. */
function bustPartialDaysCache_() {
  PARTIAL_DAYS_MEMO_ = null;
  PARTIAL_DAYS_INDEX_MEMO_ = null;
  try { CacheService.getScriptCache().remove(PARTIAL_DAYS_CACHE_KEY_); } catch (e) {}
}

/**
 * Cache-key suffix: '' while no mark exists (every key is exactly what it
 * was), else ':p' + a short hash of the (date, agent, credit) list -- the
 * reason is not in it, since no figure reads it. Folded into
 * reportFreshnessTag_, so an edit re-keys every 6 h report at once.
 */
function partialDaysTag_() {
  let days;
  try { days = getPartialDays_(); } catch (e) { return ''; }
  if (!days || !days.length) return '';
  const lean = days.map(function (d) { return [d.date, d.agent, d.credit]; });
  let h = '';
  try {
    h = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(lean))
      .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('').slice(0, 10);
  } catch (eH) { h = String(days.length); }
  return ':p' + h;
}

/** The credit for (iso, agent): the mark's share of a day, 1 when unmarked. Exact name match (INV-04). */
function partialDayCredit_(iso, agent) {
  if (!PARTIAL_DAYS_INDEX_MEMO_) {
    const idx = {};
    let days = [];
    try { days = getPartialDays_() || []; } catch (e) { days = []; }
    days.forEach(function (d) { idx[d.agent + '\u0000' + d.date] = d.credit; });
    PARTIAL_DAYS_INDEX_MEMO_ = idx;
  }
  const c = PARTIAL_DAYS_INDEX_MEMO_[String(agent) + '\u0000' + String(iso)];
  return c == null ? 1 : c;
}

/**
 * An agent's CREDITED days over the dates they were active: each day counts
 * as its mark's credit, or 1. `{ credited, partial, marks }` -- `partial` is
 * how many of those days carry a mark, `marks` the [iso, credit] pairs (no
 * reason: the figure's readers see the mark, not why).
 */
function creditedDays_(agent, isoList) {
  let credited = 0, partial = 0;
  const marks = [];
  (isoList || []).forEach(function (iso) {
    const c = partialDayCredit_(iso, agent);
    credited += c;
    if (c !== 1) { partial++; marks.push([iso, c]); }
  });
  marks.sort(function (a, b) { return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0); });
  return { credited: Math.round(credited * 100) / 100, partial: partial, marks: marks };
}

/**
 * P8 (#94): an agent's attendance block from the SET of days they had any
 * call on -- `{ active, credited, partial, marks? }`. What the Individual
 * Report and Insights ship beside every per-day comparison; `marks` is
 * `[[iso, credit]]`, present only when a day is marked (never the reason).
 */
function agentDaysBlock_(agent, daySet) {
  const keys = Object.keys(daySet || {});
  const cd = creditedDays_(agent, keys);
  const out = { active: keys.length, credited: cd.credited, partial: cd.partial };
  if (cd.marks.length) out.marks = cd.marks;
  return out;
}

/** PURE. answered-per-day style quotient over credited days; null below the floor (the dash). */
function perCreditedDay_(count, credited) {
  const c = Number(credited) || 0;
  return c >= PARTIAL_DAY_MIN_CREDITED_ ? round1_((Number(count) || 0) / c) : null;
}

/** The marked dates inside [from, to], distinct and sorted -- what a per-day SQL needs to ask about. */
function partialMarkedDatesIn_(from, to) {
  const seen = {};
  let days = [];
  try { days = getPartialDays_() || []; } catch (e) { days = []; }
  // F7: re-checked here, since a cached or carried-over list may predate the
  // parser's calendar check and the caller inlines these as '...'::date.
  days.forEach(function (d) { if (d.date >= from && d.date <= to && isCalendarIsoDate_(d.date)) seen[d.date] = true; });
  return Object.keys(seen).sort();
}

/** The editor's save: the next read anywhere goes back to the sheet. */
function bustExceptionDaysCache_() {
  EXCEPTION_DAYS_MEMO_ = null;
  try { CacheService.getScriptCache().remove(EXCEPTION_DAYS_CACHE_KEY_); } catch (e) {}
}

/**
 * The admin-only "include exception days" switch, set once per request by
 * the report RPCs. A non-admin's flag is ignored -- the exclusion is the
 * rule; including is an admin's comparison view, never a manager's.
 */
function setExceptionIncludeFromReq_(req) {
  EXCEPTION_INCLUDE_MEMO_ = false;
  if (!req || !(req.includeExceptionDays === true || req.includeExceptionDays === 'true')) return false;
  try {
    // EXD-2: resolveUser_ takes the caller's EMAIL -- called with none it
    // returns role 'none', so the switch never engaged for anyone.
    const u = resolveUser_(Session.getActiveUser().getEmail());
    EXCEPTION_INCLUDE_MEMO_ = !!(u && u.role === 'admin');
  } catch (e) { EXCEPTION_INCLUDE_MEMO_ = false; }
  return EXCEPTION_INCLUDE_MEMO_;
}
function exceptionIncludeOn_() { return EXCEPTION_INCLUDE_MEMO_ === true; }

/**
 * The exception day covering (iso, dept), or null. `dept` null = a
 * COMPANY-level figure, which only an all-departments day removes. Always
 * null while an admin has asked to include them.
 */
function exceptionDayFor_(iso, dept) {
  if (!iso || exceptionIncludeOn_()) return null;
  const days = getExceptionDays_();
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    if (d.date !== iso) continue;
    if (!d.depts.length || (dept != null && d.depts.indexOf(dept) !== -1)) return d;
  }
  return null;
}

/** The exception days inside [from, to] that apply to `dept` (null = company). */
function exceptionDaysInRange_(from, to, dept) {
  if (!from || !to || exceptionIncludeOn_()) return [];
  return getExceptionDays_().filter(function (d) {
    return d.date >= from && d.date <= to && (!d.depts.length || (dept != null && d.depts.indexOf(dept) !== -1));
  });
}

/**
 * MFC-11 (FO-261-4): { dept: [iso, ...] } of the active exception days that name
 * departments (renderDashboard_ ships the all-department ones separately), limited to
 * `user.departments` -- the effective list every gate reads. Same membership
 * test as exceptionDayFor_ (the day's own dept list, exact name).
 */
function exceptionDaysByDeptFor_(user) {
  const out = {};
  try {
    const mine = {};
    ((user && user.departments) || []).forEach(function (d) { mine[d] = true; });
    getExceptionDays_().forEach(function (d) {
      (d.depts || []).forEach(function (dept) {
        if (!mine[dept]) return;
        if (!out[dept]) out[dept] = [];
        if (out[dept].indexOf(d.date) === -1) out[dept].push(d.date);
      });
    });
  } catch (e) { return {}; }
  return out;
}

/**
 * The "not a day to count" test for workday walks (alert reasons, coaching,
 * comparison windows, per-workday averages): a company holiday OR an
 * exception day for `dept` (null = all-department days only).
 */
function metricsOffDayFn_(dept) {
  return function (iso) {
    try { if (isCompanyHoliday_(iso)) return true; } catch (e) { /* holidays unreadable: weekdays count */ }
    try { return !!exceptionDayFor_(iso, dept); } catch (e2) { return false; }
  };
}

/**
 * Cache-key suffix: '' while no exception day exists (every key is exactly what
 * it was), else ':x' + a short hash of the list (+ 'i' while an admin includes
 * them). Folded into reportFreshnessTag_, which every 6 h report key carries
 * (cache-version-sync's ANCHOR_SPECS), so an edit re-keys every report at once.
 */
function exceptionDaysTag_() {
  let days;
  try { days = getExceptionDays_(); } catch (e) { return ''; }
  if (!days || !days.length) return '';
  let h = '';
  try {
    h = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(days))
      .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('').slice(0, 10);
  } catch (eH) { h = String(days.length); }
  return ':x' + h + (exceptionIncludeOn_() ? 'i' : '');
}

/**
 * THE exclusion step for DQE rows (beside applyQueueSplitToRows_ at every
 * reader; queueSplitNarrowedCopy_ applies it itself). REMOVES, in place, every
 * row whose date is an exception day for `dept` (null = company: all-dept days
 * only), and returns what it removed so a report can say so and still draw the
 * day: { excluded: [{date, reason, rung, answered, missed}], daily: {iso: {answered,
 * missed}} }. Volume counts only `opts.assessAgents` (the roster) when given.
 * The DAL hands each caller its own array (the R40 clone), so the in-place
 * removal never leaks between departments.
 */
function applyExceptionDays_(rows, dept, opts) {
  const info = { excluded: [], daily: {} };
  if (!rows || !rows.length) return info;
  let days;
  try { days = getExceptionDays_(); } catch (e) { return info; }
  if (!days.length || exceptionIncludeOn_()) return info;
  const who = (opts && opts.assessAgents) ? {} : null;
  if (who) opts.assessAgents.forEach(function (n) { who[n] = true; });
  const byDate = {};
  let w = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const ex = r && r.dateIso ? exceptionDayFor_(r.dateIso, dept) : null;
    if (!ex) { rows[w++] = r; continue; }
    const e = byDate[ex.date] || (byDate[ex.date] = { date: ex.date, reason: ex.reason, rung: 0, answered: 0, missed: 0 });
    if (!who || who[r.agent]) {
      e.rung += Number(r.totalRung) || 0;
      e.answered += Number(r.totalAnswered) || 0;
      e.missed += Number(r.totalMissed) || 0;
    }
  }
  rows.length = w;
  Object.keys(byDate).sort().forEach(function (iso) {
    info.excluded.push(byDate[iso]);
    info.daily[iso] = { answered: byDate[iso].answered, missed: byDate[iso].missed };
  });
  return info;
}

/**
 * #81 phase 2 (EXC-2): the per-call reports' SQL form of the step. Returns
 * " AND <col> NOT IN ('YYYY-MM-DD'::date, ...)" for the exception days in
 * [from, to] that apply to `dept` (null = company: all-department days only),
 * or '' when there are none -- so a query with no exception day is exactly
 * what it was. The dates come from the editor's validated list and are
 * re-checked here before they are inlined.
 *
 * `deptCol` (optional) is for a COMPANY-level query whose rows carry their own
 * department (direct_call_history): there a one-department day also leaves
 * that department's rows -- " AND NOT (<col> = 'D'::date AND <deptCol> IN
 * (...))" -- so per-department cards and the total over them still add up.
 */
function exceptionNotInSql_(col, from, to, dept, deptCol) {
  if (!from || !to) return '';
  let all;
  try { all = exceptionIncludeOn_() ? [] : getExceptionDays_(); } catch (e) { return ''; }
  const ok = isCalendarIsoDate_;   // F7: an impossible day would fail the whole query in Postgres
  const lit = function (s) { return "'" + String(s).replace(/'/g, "''") + "'"; };
  const dates = [], scoped = [];
  all.forEach(function (d) {
    if (d.date < from || d.date > to || !ok(d.date)) return;
    if (!d.depts.length || (dept != null && d.depts.indexOf(dept) !== -1)) dates.push(lit(d.date) + '::date');
    else if (dept == null && deptCol) scoped.push(d);
  });
  let out = dates.length ? ' AND ' + col + ' NOT IN (' + dates.join(', ') + ')' : '';
  scoped.forEach(function (d) {
    out += ' AND NOT (' + col + ' = ' + lit(d.date) + '::date AND ' + deptCol + ' IN ('
      + d.depts.map(lit).join(', ') + '))';
  });
  return out;
}

/**
 * PURE-ish. The meta form for a per-call report: [{date, reason}] for the
 * days left out of [from, to] for `dept`, or undefined when there are none
 * (so a payload with no exception day is byte-identical to before).
 */
function exceptionDaysNoteFor_(from, to, dept, withScoped) {
  let days;
  try {
    days = (withScoped && dept == null && !exceptionIncludeOn_())
      ? getExceptionDays_().filter(function (d) { return d.date >= from && d.date <= to; })
      : exceptionDaysInRange_(from, to, dept);
  } catch (e) { return undefined; }
  // `withScoped` (a company view whose rows carry their department): a
  // one-department day is named with the departments it left out.
  return days.length ? days.map(function (d) {
    const reason = (dept == null && d.depts.length)
      ? (d.reason ? d.reason + ' — ' : '') + d.depts.join(', ') + ' only'
      : d.reason;
    return { date: d.date, reason: reason };
  }) : undefined;
}

/**
 * EXC-2 (#81 phase 2): the MARK a call-level view shows (Caller Lookup, the
 * call path drill, Agent Day). Those views list what happened, so they keep
 * every call; a call on an exception day is labelled instead of left out.
 * `dept` undefined = any listed day; a string = an all-department day or one
 * listing that department; null = all-department days only. Returns
 * { date, reason } (a scoped day's reason names its departments) or null.
 * Never consults the admin include switch -- nothing here is left out.
 */
function exceptionDayMark_(iso, dept) {
  if (!iso) return null;
  let days;
  try { days = getExceptionDays_(); } catch (e) { return null; }
  for (let i = 0; i < days.length; i++) {
    const d = days[i];
    if (d.date !== iso) continue;
    if (dept !== undefined && d.depts.length && (dept == null || d.depts.indexOf(dept) === -1)) continue;
    const reason = d.depts.length ? (d.reason ? d.reason + ' — ' : '') + d.depts.join(', ') + ' only' : d.reason;
    return { date: d.date, reason: reason || '' };
  }
  return null;
}

/**
 * PURE (EXC-3). The note as ONE sentence, for an email's own text -- the
 * server twin of the client's excNoteText_ (script-1-core). `list` is a
 * report's exception-day list ([{date, reason, rung?|answered?+missed?}]);
 * '' when it is empty, so a report with no exception day reads as it did.
 * `tail` replaces the closing sentence where only PART of an email is covered.
 */
function exceptionNoteText_(list, tail) {
  if (!list || !list.length) return '';
  const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let calls = 0;
  const days = list.map(function (e) {
    calls += Number(e.rung) || ((Number(e.answered) || 0) + (Number(e.missed) || 0));
    const p = String(e.date || '').split('-');
    let label = String(e.date || '');
    if (p.length === 3) {
      const d = new Date(Date.UTC(+p[0], p[1] - 1, +p[2], 12));
      if (!isNaN(d.getTime())) label = WD[d.getUTCDay()] + ' ' + MON[(+p[1]) - 1] + ' ' + (+p[2]);
    }
    return label + (e.reason ? ': ' + e.reason : '');
  });
  return list.length + ' exception day' + (list.length === 1 ? '' : 's') + ' left out (' + days.join('; ') + ')'
    + (calls ? ' \u2014 ' + String(calls).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' call' + (calls === 1 ? '' : 's') + ' not counted' : '')
    + '. ' + (tail || ('Every figure here excludes ' + (list.length === 1 ? 'it' : 'them') + '.'));
}

/** PURE. The payload form: only the days inside [from, to], oldest first. */
function exceptionDaysMeta_(info, from, to) {
  return ((info && info.excluded) || []).filter(function (e) { return e.date >= from && e.date <= to; });
}

/**
 * The previous BUSINESS day before `now`: walks back from yesterday over
 * Sat/Sun AND company holidays (S5). With no holidays configured this is
 * exactly the F-6 behavior (Tue-Fri -> yesterday; Mon/Sun/Sat -> Friday).
 * Shared by runDailyAlerts_ + digestWindowFor_('daily') so the two can't
 * disagree about what "Monday's run covers" means. Bounded at 14 steps --
 * a pathological all-holiday fortnight returns the 14th day back rather
 * than looping.
 */
function prevBusinessDayIso_(now) {
  let d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
  for (let i = 0; i < 14; i++) {
    const dow = d.getDay();
    const iso = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    if (dow !== 0 && dow !== 6 && !isCompanyHoliday_(iso)) return iso;
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12);
  }
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

/**
 * O-2 (broad-scan 2026-09-17): the last BUSINESS day on or before `iso`
 * (weekends + company holidays walked back, bounded at 14 steps). A
 * zero-activity day writes no DQE rows, so a window that ENDS on a Saturday
 * (a month ending on a weekend) or a Friday holiday is complete once the
 * last business day's data landed -- the digest freshness gate compares
 * against this, never the calendar end date.
 */
function lastBusinessDayOnOrBeforeIso_(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return String(iso || '');
  let d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  for (let i = 0; i < 14; i++) {
    const dow = d.getDay();
    const cur = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
    if (dow !== 0 && dow !== 6 && !isCompanyHoliday_(cur)) return cur;
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12);
  }
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

// ── WKE-1 (owner 2026-12-29): no scheduled email on a day nobody works ─────
// A SCHEDULED run that would send on a weekend or a company holiday waits for
// the next working day instead. Daily engines simply skip (the next working
// day's run covers it); a weekly / monthly one HOLDS, through a one-shot
// trigger, because it has no other run that week or month. An email a person
// sets off (an escalation, a sign-in, a page error, their own import or
// repair) is not scheduled and still goes at once.

/** True on a Saturday, a Sunday or a company holiday, in the script's time zone. */
function isNonWorkingDay_(now) {
  const iso = Utilities.formatDate(now || new Date(), TZ, 'yyyy-MM-dd');
  const dow = new Date(iso + 'T12:00:00Z').getUTCDay();
  if (dow === 0 || dow === 6) return true;
  try { return isCompanyHoliday_(iso); } catch (e) { return false; }
}

/** The next working day after `now` (ISO), bounded at 14 steps like the walk-back. */
function nextWorkingDayIso_(now) {
  let iso = Utilities.formatDate(now || new Date(), TZ, 'yyyy-MM-dd');
  for (let i = 0; i < 14; i++) {
    const d = new Date(iso + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + 1);
    iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6 && !isCompanyHoliday_(iso)) return iso;
  }
  return iso;
}

/** Removes a held one-shot (by its own handler name, never the recurring trigger's). */
function clearHeldRun_(handler) {
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === handler) ScriptApp.deleteTrigger(t);
    });
  } catch (e) { /* scope not consented / none pending */ }
}

/**
 * Books `handler` once for the next working day at `hour`. Returns that day's
 * ISO date, or '' when it could not be booked -- the caller then runs now,
 * since an email on a day off beats one that never goes. One booking per
 * handler: a second replaces the first.
 */
function holdRunUntilWorkingDay_(handler, hour, now) {
  try {
    const iso = nextWorkingDayIso_(now);
    const p = iso.split('-').map(Number);
    clearHeldRun_(handler);
    ScriptApp.newTrigger(handler).timeBased().at(new Date(p[0], p[1] - 1, p[2], hour, 0, 0)).create();
    return iso;
  } catch (e) {
    Logger.log('holdRunUntilWorkingDay_(%s): could not book the held run (%s) -- running now.', handler, (e && e.message) || e);
    return '';
  }
}

/**
 * Parses a skip/holiday spec into an array of {from, to} ISO ranges.
 * Accepts single dates (`2026-12-25`), inclusive `..` ranges, comma
 * lists of either, and whitespace anywhere. Malformed tokens are
 * silently dropped, reversed ranges swapped -- admin-curated free text
 * with no UI validator, so the parser must never throw. (Moved from
 * Alerts.gs when the S5 company-holiday source started sharing it; the
 * E8 Skip Dates cell + COMPANY_HOLIDAYS use the same grammar.)
 */
function parseSkipDateRanges_(raw) {
  if (!raw) return [];
  const tokens = String(raw).split(',');
  const out = [];
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i].trim();
    if (!tok) continue;
    const parts = tok.split('..').map(function (s) { return s.trim(); });
    let from = '', to = '';
    if (parts.length === 1 && iso.test(parts[0])) {
      from = to = parts[0];
    } else if (parts.length === 2 && iso.test(parts[0]) && iso.test(parts[1])) {
      from = parts[0]; to = parts[1];
      if (from > to) { const tmp = from; from = to; to = tmp; }
    } else {
      continue;
    }
    out.push({ from: from, to: to });
  }
  return out;
}

/**
 * True if `dateIso` (YYYY-MM-DD) falls within any range. ISO string
 * comparison is safe because the format is zero-padded and
 * lexicographically ordered. (Moved from Alerts.gs alongside the parser.)
 */
function isDateInSkipRanges_(dateIso, ranges) {
  if (!ranges || !ranges.length || !dateIso) return false;
  for (let i = 0; i < ranges.length; i++) {
    if (dateIso >= ranges[i].from && dateIso <= ranges[i].to) return true;
  }
  return false;
}

function round1_(n) { return Math.round((Number(n) || 0) * 10) / 10; }

/**
 * R24 (6h report TTL): the latest-DQE-date tag every heavy report cache key
 * carries, so the morning ingest MINTS NEW KEYS within getLatestDataDate's
 * 5-min tier instead of waiting out a long TTL. 'na' on any failure -- the
 * key still works, it just loses the auto-bust for that request.
 */
function reportFreshnessTag_() {
  // Owner 2026-10-22: + the exception-day list's tag ('' while there is none,
  // so every key is unchanged until an admin adds a day).
  var x = '';
  try { x = (typeof exceptionDaysTag_ === 'function') ? exceptionDaysTag_() : ''; } catch (eX) { x = ''; }
  // P7 (#94): + the partial-day list's tag, on the same terms ('' while none).
  try { x += (typeof partialDaysTag_ === 'function') ? partialDaysTag_() : ''; } catch (eP) { /* keep x */ }
  try {
    var d = (typeof getLatestDataDate === 'function') ? getLatestDataDate() : null;
    return (d ? String(d) : 'na') + x;
  } catch (e) { return 'na' + x; }
}

/**
 * DATA-6 (broad-scan 2026-10-12): the QCD-side twin of reportFreshnessTag_ for
 * a key whose payload EMBEDS queue data (My Department's QCD snapshot,
 * Insights' Queue health). The DQE date alone did not move when QCD landed
 * separately or a date's QCD was force re-imported, so the embedded queue
 * section could lag the 6 h TTL. Reuses the all-dept report's D-1 anchor (the
 * latest QCD date, with its trigger-context fallback) -- one way to read it.
 * 'na' on any failure, like its twin.
 */
function qcdFreshnessTag_() {
  try {
    return (typeof qcdAllFreshnessAnchor_ === 'function') ? String(qcdAllFreshnessAnchor_() || 'na') : 'na';
  } catch (e) { return 'na'; }
}

/**
 * ST3 (broad-scan 259, E2): THE compare gate. Every flip gate that certifies
 * one store against another key by key -- the DQE and QCD read-source gates
 * (compareDqeSources_ / compareQcdSources_) and the three CONFIG_SOURCE
 * compares (via configSourceCompare_ below) -- reaches its verdict here, so
 * the three rules the `known-issues` standard requires are written once:
 *   1. DUPLICATES fail. A key seen more than once on EITHER side is named in
 *      `duplicates` and the gate is not clean: a key->row map keeps one row,
 *      and the sheet readers SUM (DQE/QCD, DL-1/QO-3) or serve the FIRST
 *      (config, A-3/OPS-9) -- so a collapsed duplicate printed PARITY CLEAN
 *      while the flip changed the served numbers. The FIRST occurrence is the
 *      one compared, on both sides.
 *   2. `compared` counts the keys present on BOTH sides -- one meaning for
 *      every gate, so "compared: N" always says how much evidence a pass rests
 *      on.
 *   3. EMPTY means INCONCLUSIVE. A sheet side with no keys proved nothing
 *      (`inconclusive: true`, never clean), the Batch-6 rule. The one
 *      exception is opt-in -- `emptyMeans: 'clean'` -- for the config gates,
 *      where a reachable EMPTY-vs-EMPTY pair serves the same seed constants
 *      either way, so the flip changes nothing.
 *
 * Entries are [[key, value], ...] in source order. `opts.diff(sheetVal,
 * neonVal)` returns { diffs: [string, ...], rounding: bool } (default: the
 * values compared as strings, one 'value' diff). PURE. Returns { clean,
 * inconclusive, compared, missingInNeon: [key], extraInNeon: [key],
 * mismatched: ['key :: diff, ...'], mismatchedKeys: [key], duplicates:
 * ['key (sheet xN)'], roundingOnly }.
 */
function parityGate_(sheetEntries, neonEntries, opts) {
  opts = opts || {};
  const diff = opts.diff || function (a, b) {
    return { diffs: String(a) === String(b) ? [] : ['value'], rounding: false };
  };
  const tally = function (entries) {
    const first = {}, count = {}, order = [];
    (entries || []).forEach(function (e) {
      const k = String(e[0]);
      if (!Object.prototype.hasOwnProperty.call(count, k)) { count[k] = 0; first[k] = e[1]; order.push(k); }
      count[k]++;
    });
    return { first: first, count: count, order: order };
  };
  const has = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };
  const s = tally(sheetEntries), n = tally(neonEntries);
  const out = { clean: false, inconclusive: false, compared: 0, missingInNeon: [], extraInNeon: [],
                mismatched: [], mismatchedKeys: [], duplicates: [], roundingOnly: 0 };
  s.order.forEach(function (k) {
    if (s.count[k] > 1) out.duplicates.push(k + ' (sheet x' + s.count[k] + ')');
    if (!has(n.count, k)) { out.missingInNeon.push(k); return; }
    out.compared++;
    const d = diff(s.first[k], n.first[k]) || {};
    const diffs = d.diffs || [];
    if (diffs.length) { out.mismatched.push(k + ' :: ' + diffs.join(', ')); out.mismatchedKeys.push(k); }
    else if (d.rounding) out.roundingOnly++;
  });
  n.order.forEach(function (k) {
    if (n.count[k] > 1) out.duplicates.push(k + ' (neon x' + n.count[k] + ')');
    if (!has(s.count, k)) out.extraInNeon.push(k);
  });
  const differences = out.missingInNeon.length + out.extraInNeon.length
    + out.mismatched.length + out.duplicates.length;
  if (!s.order.length && opts.emptyMeans !== 'clean') {
    out.inconclusive = true;
    return out;
  }
  out.clean = differences === 0;
  return out;
}

/**
 * F42 (broad-scan 2026-10-14): the three CONFIG_SOURCE compare gates
 * (compareDeptConfigSources / compareAlertConfigSources /
 * compareDigestConfigSources). Since ST3 a thin shim over parityGate_ -- the
 * duplicate rule F42 introduced lives there now, for every gate. A reachable
 * EMPTY-vs-EMPTY pair stays clean (compared 0; `emptyMeans: 'clean'`): both
 * stores then serve the same seed constants, so the flip changes nothing --
 * unlike the DQE / QCD read-source gates, where an empty comparison is
 * INCONCLUSIVE.
 *
 * `sheetEntries` / `neonEntries` are [[key, fingerprint], ...] in source order.
 * Returns { clean, compared, missingInNeon, missingInSheet, mismatched,
 * duplicates } (mismatched = the keys).
 */
function configSourceCompare_(label, sheetEntries, neonEntries) {
  const g = parityGate_(sheetEntries, neonEntries, { emptyMeans: 'clean' });
  const res = { clean: g.clean, compared: g.compared, missingInNeon: g.missingInNeon,
                missingInSheet: g.extraInNeon, mismatched: g.mismatchedKeys, duplicates: g.duplicates };
  Logger.log('%s: %s. compared=%s; missing-in-neon=%s; missing-in-sheet=%s; mismatched=%s; duplicates=%s',
    label, res.clean ? 'PARITY CLEAN' : 'DIFFERENCES FOUND', res.compared,
    JSON.stringify(res.missingInNeon), JSON.stringify(res.missingInSheet), JSON.stringify(res.mismatched),
    JSON.stringify(res.duplicates));
  return res;
}

/**
 * Combined DQE+QCD read-source cache-key suffix (CORE-3, extended for the #3
 * QCD read-back). Returns e.g. 'sheet-sheet' | 'neon-sheet' | 'neon-neon'.
 *
 * Any cache whose payload embeds BOTH the DQE metrics AND the QCD queue data
 * (the My-Department summary, Insights, the Overview) must suffix its key with
 * this so a flip of EITHER DQE_READ_SOURCE or QCD_READ_SOURCE can't serve a
 * cross-source blob for the TTL. Both getters default to 'sheet' when unset /
 * unloaded (test harnesses), so the tag is 'sheet-sheet' = pre-flag behavior.
 */
function readSourceCacheTag_() {
  var dqe = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  var qcd = (typeof getQcdReadSource_ === 'function') ? getQcdReadSource_() : 'sheet';
  return dqe + '-' + qcd;
}

function escapeHtmlServer_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// -- Report helpers (was PerformanceReport.gs) -----------------------------

function buildTeamInsights_(curr, prev, opts) {
  const out = [];
  const nonTrivial = (curr.rung || 0) >= 10 || (prev.rung || 0) >= 10;
  if (!nonTrivial) return out;

  // When the two windows differ in length (INV-35), raw cumulative-volume
  // comparisons (answered count, missed count) are apples-to-oranges and
  // mislead. excludeVolume drops those, keeping the length-independent
  // metrics -- answer rate (a %) and avg talk time (a per-call average).
  const excludeVolume = !!(opts && opts.excludeVolume);

  const pctDelta = (curr.pct || 0) - (prev.pct || 0);
  if (Math.abs(pctDelta) >= 5) {
    const up = pctDelta > 0;
    out.push({
      type: up ? 'positive' : 'negative',
      text: 'Answer rate ' + (up ? 'rose' : 'fell') + ' '
          + Math.abs(pctDelta).toFixed(1) + ' pts vs prior period ('
          + (curr.pct || 0).toFixed(1) + '% vs '
          + (prev.pct || 0).toFixed(1) + '%).',
    });
  }

  if (!excludeVolume) {
    if ((prev.answered || 0) > 0) {
      const change = ((curr.answered - prev.answered) / prev.answered) * 100;
      if (Math.abs(change) >= 15) {
        const up = change > 0;
        out.push({
          type: up ? 'positive' : 'negative',
          text: 'Answered call volume ' + (up ? 'rose' : 'fell') + ' '
              + Math.abs(change).toFixed(0) + '% vs prior ('
              + curr.answered + ' vs ' + prev.answered + ').',
        });
      }
    } else if (curr.answered >= 10) {
      out.push({
        type: 'positive',
        text: 'Team answered ' + curr.answered + ' calls this period (no comparable prior data).',
      });
    }

    if ((prev.missed || 0) >= 5 || (curr.missed || 0) >= 5) {
      if ((prev.missed || 0) > 0) {
        const change = ((curr.missed - prev.missed) / prev.missed) * 100;
        if (Math.abs(change) >= 20) {
          const up = change > 0;
          out.push({
            type: up ? 'negative' : 'positive',
            text: 'Missed-call count ' + (up ? 'rose' : 'fell') + ' '
                + Math.abs(change).toFixed(0) + '% vs prior ('
                + curr.missed + ' vs ' + prev.missed + ' missed).',
          });
        }
      }
    }
  }

  if ((prev.att || 0) > 0 && (curr.answered || 0) >= 10) {
    const change = ((curr.att - prev.att) / prev.att) * 100;
    if (Math.abs(change) >= 20) {
      out.push({
        type: 'neutral',
        text: 'Avg talk time ' + (change > 0 ? 'lengthened' : 'shortened') + ' '
            + Math.abs(change).toFixed(0) + '% vs prior ('
            + formatSecondsHms_(curr.att) + ' vs '
            + formatSecondsHms_(prev.att) + ').',
      });
    }
  }

  return out.slice(0, 3);
}

// -- Active agents (was IndividualReport.gs) -------------------------------

/**
 * Returns the agents who had any rung/answered/missed activity in
 * [from, to] for `dept`. Two groups:
 *   - `agents`:   active roster members (sorted, string[])
 *   - `floaters`: active queue-only floaters -- agents matched into
 *                 the dept's view via shared-queue extension overlap
 *                 (col D) but NOT on the dept's roster. Each entry is
 *                 { name, sourceHomes } where sourceHomes lists every
 *                 OTHER dept whose roster they appear on (per
 *                 buildDeptsByAgent_ in Data.gs). Empty array means
 *                 the floater is on no dept's roster at all.
 *
 * Used by the Individual / Performance / Compare Ranges report
 * pickers (Phase D+1 expansion of INV-53) to show floaters as a
 * third group beneath "Active in range" / "No activity in range",
 * so managers can include floaters in their reports while the
 * server-side team-avg computation still excludes them per the
 * floater-exclusion contract.
 *
 * Cache key `individual_active:v3` -- v2 bumped from v1 because the
 * return shape changed from `string[]` to `{agents, floaters}`; v3 (F9): an
 * agent active only on an exception day for the dept is no longer listed.
 */
/**
 * Sub-queue Phase 2: the picker groups for a parent dept's SUB-QUEUES.
 *
 * Returns `[{ dept, agents, floaters }]`, one entry per one-level sub-queue with
 * any activity in range, empty for a dept with no children. Each entry is
 * computed by calling `computeActiveAgentsInRange_` with THAT dept's own roster,
 * so a sub-queue's active set is identical to what its own report would show.
 *
 * Deliberately a SEPARATE helper rather than a new mode on
 * `computeActiveAgentsInRange_`: that function's `{agents, floaters}` shape is
 * pinned (`individual_active:v3`) and consumed by both report pickers, so
 * leaving it untouched means no cache bump and no risk to the INV-53 floater
 * gate inside it. Each per-child call still uses (and warms) its own
 * `individual_active` cache entry.
 *
 * Best-effort: a child whose roster or scan fails is omitted rather than
 * throwing, because a picker that fails to open is worse than one missing a
 * group the manager may not need.
 */
function computeSubQueuePickerGroups_(dept, from, to, user) {
  if (typeof subQueueChildMap_ !== 'function') return [];
  let children;
  try { children = subQueueChildMap_()[dept] || []; }
  catch (e) { return []; }
  // AC-1: only the sub-queues this viewer can actually reach. With a Dept
  // Config read failure the child map is the seed constant while the user's
  // departments are the fail-closed assigned list -- the groups must follow
  // the user, or the picker offers agents the report call will then refuse.
  if (user) children = children.filter(function (c) { return userCanAccessDept_(user, c); });
  const out = [];
  children.forEach(function (child) {
    try {
      const roster = getRosterForDepartment_(child);
      if (!roster || !roster.names.length) return;
      const active = computeActiveAgentsInRange_(child, from, to, roster);
      if (!active.agents.length && !active.floaters.length) return;
      out.push({ dept: child, agents: active.agents, floaters: active.floaters });
    } catch (e) {
      Logger.log('computeSubQueuePickerGroups_: skipping ' + child + ' ('
        + (e && e.message ? e.message : e) + ')');
    }
  });
  return out;
}

function computeActiveAgentsInRange_(dept, from, to, roster) {
  // CORE-3: like latestDate:v1, the key carries the ACTIVE read source so a
  // DQE_READ_SOURCE flip can't serve a picker subset computed from the
  // other source for up to the 6 h TTL (Neon can lag the sheet
  // mid-backfill, and vice versa right after a rebuild).
  const dqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const cache = CacheService.getScriptCache();
  // D-7 (broad-scan 2026-09-17): the roster joins the key (R45's rule) -- an
  // Orphan-Fix "add to roster" was invisible to the pickers for up to 6 h.
  // QSV-3 (cycle 262, scan F38): the queue-split scope joins the key (the
  // CORE-3 suffix pattern) -- under `dept` the Active test below reads the
  // NARROWED figures, so the two modes list different people.
  const qsScope = (typeof getQueueSplitScope_ === 'function') ? getQueueSplitScope_() : 'off';
  const cacheKey = 'individual_active:v3:' + dept + ':' + from + ':' + to + ':' + dqeSource + ':' + reportFreshnessTag_()
                 + ':' + hashAgents_((roster && roster.names) || [])
                 + (qsScope === 'dept' ? ':qs-' + ((typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'dept') : '');
  // QSV-3: "Active" must mean what the report body shows. Every body narrows
  // its rows to the dept's own queues under QUEUE_SPLIT_SCOPE=dept, so an
  // agent whose whole window was on ANOTHER dept's queues was listed Active
  // here and then rendered a card of zeros. Same helper, same verdict rules
  // (B-1 / QSV-1), same roster evidence; off = rows untouched.
  const narrowForPicker = function (rows) {
    if (qsScope !== 'dept' || typeof applyQueueSplitToRows_ !== 'function') return;
    applyQueueSplitToRows_(rows, dept, { assessAgents: roster.names, evidenceSpan: { from: from, to: to } });
  };
  const cached = cache.get(cacheKey);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* recompute */ }
  }

  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;

  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
  // CORE-2 (the F-35 pattern, applied here last of the DQE readers): the
  // sheet is hard-required only when it IS the read source. The old
  // unconditional early-returns sat ABOVE the Neon branch, so with
  // DQE_READ_SOURCE=neon and a trimmed/archived sheet the IR/Insights
  // agent pickers silently rendered zero active agents while the report
  // bodies computed fine from dqe_history.
  const neonCapable = (dqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function');
  const lastRow = sheet ? sheet.getLastRow() : 0;
  if (!neonCapable && (!sheet || lastRow < 2)) return { agents: [], floaters: [] };
  const ssTZ = ss.getSpreadsheetTimeZone();

  const activeRoster = {};
  const activeFloater = {};
  // Classifier shared by both sources: same sentinel skip (INV-23),
  // activity test, and queue-ext floater gate the legacy loop applies.
  const classify = function (agent, rung, missed, answered, extCell, deptQueueExts) {
    if (!agent) return;
    if (/^A_Q_/.test(agent) || agent === 'Backup CSR') return;
    if (!(rung > 0 || missed > 0 || answered > 0)) return;
    if (rosterSet[agent]) { activeRoster[agent] = true; return; }
    // Off-roster: only count as a floater if their col-D extensions
    // actually overlap this dept's queue ext set -- otherwise the
    // row is for some other dept's agent who happens to be in
    // Historical Data but isn't matched into THIS dept's view.
    const rowExts = parseExtensions_(extCell);
    for (let j = 0; j < rowExts.length; j++) {
      if (deptQueueExts[rowExts[j]]) {
        activeFloater[agent] = true;
        break;
      }
    }
  };

  // F1 DAL cutover: when DQE_READ_SOURCE=neon, the windowed rows come
  // from dqe_history (the rows are pre-filtered to [from, to]) and the
  // dept ext set keeps its all-history derivation via
  // deptQueueExtsForNeonReader_. Fallback: any error or empty result
  // falls through to the legacy whole-sheet scan below, which is
  // byte-identical to pre-cutover behavior. Parity pinned by
  // tests/unit/dal-cutover.test.js.
  let usedNeon = false;
  if (neonCapable) {
    try {
      const _t0 = Date.now();
      const dalRows = neonFetchDqeRows_(from, to);
      if (neonDqeRowsUsable_(dalRows)) {   // LM2: reachable-empty is trusted; only unreachable falls back
        // F9 (#81): an agent active ONLY on an exception day is not "active"
        // for the picker -- every report body leaves that day out, so listing
        // them rendered a zero card. The DAL hands back its own array (R40).
        applyExceptionDays_(dalRows, dept);
        narrowForPicker(dalRows);   // QSV-3 (the DAL hands back its own array, R40)
        const neonExts = deptQueueExtsForNeonReader_(dept, rosterSet, sheet, lastRow).exts;
        for (let i = 0; i < dalRows.length; i++) {
          const row = dalRows[i];
          classify(row.agent, row.totalRung, row.totalMissed, row.totalAnswered,
                   row.queueExt, neonExts);
        }
        usedNeon = true;
        if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('activeAgents', 'neon', _t0, dalRows.length);
      }
    } catch (e) {
      Logger.log('computeActiveAgentsInRange_: neon read failed, falling back to sheet: '
        + (e && e.message ? e.message : e));
      usedNeon = false;
    }
  }

  if (!usedNeon) {
    // CORE-2: on the Neon path the sheet fallback may be gone entirely
    // (trimmed/archived) -- Neon failed or returned empty, so serve the
    // empty shape rather than crash on the missing sheet (F-35 semantics).
    if (!sheet || lastRow < 2) return { agents: [], floaters: [] };
    // Pull col D too -- needed for queue-extension matching against
    // the dept's queue ext set (mirrors Data.gs::computeSummary_).
    // QSV-3: under `dept` the read reaches col AI (the per-queue split), REP-10
    // clamped; off keeps the narrow 8-column read byte for byte.
    const baseCols = Math.max(HISTORICAL_COLS.TOTAL_ANSWERED, HISTORICAL_COLS.QUEUE_EXT);
    const numCols = (qsScope === 'dept')
      ? Math.max(baseCols, Math.min(HISTORICAL_COLS.QUEUE_SPLIT, sheet.getMaxColumns())) : baseCols;
    const hasSplitCol = numCols >= HISTORICAL_COLS.QUEUE_SPLIT;

    // Dept's queue extension set -- the same getDeptQueueExts_ derivation
    // Data.gs uses, so the floater list here exactly matches what My
    // Department would surface for the same range. R41: that derivation needs
    // ALL history, so it reads its own whole-sheet cols-A..D slice rather than
    // the windowed span below.
    const deptQueueResult = deptQueueExtsFromSheet_(dept, rosterSet, sheet, lastRow);
    const deptQueueExts = deptQueueResult.exts;

    // R41: bounded SPAN read (the per-row date filter below STAYS -- the span
    // bounds the read, it does not replace the filter).
    const span = dqeWindowRowSpan_(sheet, lastRow, from, to, ssTZ);
    const values = span ? sheet.getRange(span.startRow, 1, span.numRows, numCols).getValues() : [];

    const windowRows = [];
    for (let i = 0; i < values.length; i++) {
      const r = values[i];
      const dateIso = rowDateIso_(r[HISTORICAL_COLS.DATE - 1], ssTZ);
      if (!dateIso || dateIso < from || dateIso > to) continue;
      windowRows.push({
        dateIso:       dateIso,
        agent:         String(r[HISTORICAL_COLS.AGENT - 1] || '').trim(),
        totalRung:     Number(r[HISTORICAL_COLS.TOTAL_RUNG - 1])     || 0,
        totalMissed:   Number(r[HISTORICAL_COLS.TOTAL_MISSED - 1])   || 0,
        totalAnswered: Number(r[HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0,
        queueExt:      r[HISTORICAL_COLS.QUEUE_EXT - 1],
        // QSV-3: the fields the narrowing rewrites (zeros are fine -- the
        // classifier reads rung / missed / answered only).
        totalUnique: 0, tttSec: 0, attSec: 0,
        queueSplit:    hasSplitCol ? r[HISTORICAL_COLS.QUEUE_SPLIT - 1] : '',
      });
    }
    applyExceptionDays_(windowRows, dept);   // F9 (#81): the same step as the Neon path
    narrowForPicker(windowRows);             // QSV-3
    for (let i = 0; i < windowRows.length; i++) {
      const w = windowRows[i];
      classify(w.agent, w.totalRung, w.totalMissed, w.totalAnswered, w.queueExt, deptQueueExts);
    }
  }

  // Build sourceHomes for floaters via the same lazy lookup Data.gs
  // uses (buildDeptsByAgent_). Empty floater list = no lookup needed.
  const floaterNames = Object.keys(activeFloater).sort();
  let floaters = [];
  if (floaterNames.length > 0) {
    const deptsByAgent = buildDeptsByAgent_();
    floaters = floaterNames.map(function (name) {
      return {
        name: name,
        sourceHomes: deptsByAgent[name] || [],
      };
    });
  }

  const out = {
    agents:   Object.keys(activeRoster).sort(),
    floaters: floaters,
  };
  // DATA-2 (broad-scan 2026-09-23): a failed Dept Config read made the queue
  // ext set constant-only, which changes WHICH names count as floaters --
  // serve it, never pin that picker for the 6 h TTL (the R8-C4 rule).
  if (!(typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_())) {
    try { cache.put(cacheKey, JSON.stringify(out), REPORT_CACHE_TTL_SECONDS); }
    catch (e) { /* harmless */ }
  }
  return out;
}

/**
 * Read-side guard for an abandoned-ID/time cell (cols AD/AE/AF) before it's
 * split-and-counted by the Missed Calls report / Diagnostics. These cells were
 * sometimes coerced by Sheets into a thousands-separated Number (precision lost
 * past 2^53); cdr-report's sanitizer/repair marks the unrecoverable ones with
 * DQE_ABANDONED_LOST_SENTINEL. Classifying here means a coerced/lost cell is
 * NEVER parsed into fake call IDs (which would over-count abandons + render
 * garbage badges) -- the report excludes it and flags the date instead.
 *
 *   - lost  (sentinel, scientific/decimal, thousands-sep>15 digits, bare run>15)
 *       -> { lost: true,  value: '' }   (excluded; the report flags the date)
 *   - recoverable single-value coercion ("1,762,242,202,191")
 *       -> { lost: false, value: '1762242202191' }   (separators stripped)
 *   - empty / normal (single long ID, or a comma-list of long IDs)
 *       -> { lost: false, value: <unchanged> }
 *
 * Mirrors cdr-report's sanitizeAbandonedCellForNeon_; 15 digits is the
 * safe-integer ceiling (2^53 ~ 9.0e15) and a real abandoned ID / epoch-ms
 * timestamp is 13 digits, so correct values are never touched.
 */
function classifyAbandonedCell_(raw) {
  var s = (raw == null ? '' : String(raw)).trim();
  if (!s) return { lost: false, value: '' };
  if (s === DQE_ABANDONED_LOST_SENTINEL) return { lost: true, value: '' };
  // RC-ID: only when the WHOLE cell is number-shaped. A RingCentral call id is
  // text ("s-a78...4e4z1a...") and can hold "e4" without ever being a number.
  if (/^[+\-]?[\d,]*\.?\d*([eE][+\-]?\d+)?$/.test(s) && /[eE.]/.test(s)) return { lost: true, value: '' };
  if (/^\d{1,3}(,\d{3})+$/.test(s)) {
    var digits = s.replace(/,/g, '');
    return digits.length <= 15 ? { lost: false, value: digits } : { lost: true, value: '' };
  }
  if (/^\d+$/.test(s) && s.length > 15) return { lost: true, value: '' };
  return { lost: false, value: s };
}

/**
 * Builds the standard delta block shared across every team-stat
 * tile: { val, prev, formatted, delta, deltaPct, type }.
 *
 *   type='volume'    -> deltaPct is relative percent change of the
 *                        underlying value (0 -> nonzero = +100).
 *   type='pctPoints' -> deltaPct is the ABSOLUTE point difference
 *                        of two already-percent values; semantically
 *                        "deltaPct" is overloaded here, but the UI
 *                        renders the same +X.X label form.
 *
 * MOVED here from PerformanceReport.gs when the Performance Report was
 * retired (PR->Insights consolidation) -- InsightsReport.gs consumes it
 * for teamStats/agent metrics (the retired Compare Ranges report mirrored
 * its shape).
 */
function deltaBlock_(curr, prev, type, formatted) {
  let delta, deltaPct;
  if (type === 'pctPoints') {
    delta = curr - prev;
    deltaPct = delta; // already in pp
  } else {
    delta = curr - prev;
    if (prev === 0 && curr === 0) deltaPct = 0;
    else if (prev === 0) deltaPct = 100;
    else deltaPct = (delta / prev) * 100;
  }
  return {
    val: curr,
    prev: prev,
    formatted: formatted,
    delta: delta,
    deltaPct: deltaPct,
    type: type,
  };
}

/**
 * CORE-7: neutralizes spreadsheet formula injection on server-side sheet
 * WRITES of free-text / externally-influenced values (the sheet-side
 * sibling of the client's csvSafeCell_). Sheets executes a cell whose
 * content starts with = + - @ (or embeds a leading tab/CR) as a live
 * formula -- with "Execute as: Me" that formula runs against the OWNER's
 * spreadsheet (e.g. IMPORTXML exfil) whenever the workbook opens. A
 * leading apostrophe is Sheets' text marker: it is NOT part of the
 * stored value, so `getValue()`/`getDisplayValue()` readers see the
 * original string unchanged and lookups keep matching. Non-strings and
 * safe strings pass through untouched. Use on every admin-editor /
 * name-derived cell written via appendRow/setValue(s); values already
 * validated to a strict shape (ISO dates, emails, real dept headers)
 * don't need it.
 */
function sheetSafeCell_(v) {
  if (typeof v !== 'string') return v;
  return /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

// -- Answer-rate standards (Config.gs::ANSWER_TARGET_SURFACES) -------------

/**
 * PURE. Parses the ANSWER_TARGETS Script Property value -- tolerant
 * comma/newline-separated `key=value` pairs (the DIAL_IN_LABELS / Skip
 * Dates grammar discipline: admin-curated free text, never throws).
 * Unknown surface keys and non-numeric / out-of-range (1-100) values are
 * silently dropped. Values keep one decimal at most.
 */
function parseAnswerTargets_(raw) {
  const out = {};
  String(raw == null ? '' : raw).split(/[,\n]/).forEach(function (tok) {
    const eq = tok.indexOf('=');
    if (eq <= 0) return;
    const key = tok.slice(0, eq).trim().toLowerCase();
    const val = Number(tok.slice(eq + 1).trim().replace(/%$/, ''));
    // R23: `band` = the amber width in points below the target (0-50; 0 =
    // no amber tier, straight green->red). A surface key is a target (1-100).
    if (key === 'band') {
      if (isFinite(val) && val >= 0 && val <= 50) out.band = Math.round(val * 10) / 10;
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(ANSWER_TARGET_SURFACES, key)) return;
    if (!isFinite(val) || val < 1 || val > 100) return;
    out[key] = Math.round(val * 10) / 10;
  });
  return out;
}

var ANSWER_TARGETS_MEMO_ = null;   // var (not let): test harness + resets reach it via the global object

/**
 * Effective answer-rate targets: the admin-set overrides layered over the
 * seed default. Always carries `global`; per-surface keys present only when
 * explicitly set (the client falls back to global per surface). Memoized
 * per execution; saveAnswerTargets resets the memo after a write.
 */
function getAnswerTargets_() {
  if (ANSWER_TARGETS_MEMO_) return ANSWER_TARGETS_MEMO_;
  let parsed = {};
  try {
    parsed = parseAnswerTargets_(
      PropertiesService.getScriptProperties().getProperty('ANSWER_TARGETS'));
  } catch (e) { parsed = {}; }
  if (parsed.global == null) parsed.global = ANSWER_TARGET_DEFAULT;
  if (parsed.band == null) parsed.band = ANSWER_AMBER_BAND_DEFAULT;
  ANSWER_TARGETS_MEMO_ = parsed;
  return parsed;
}

// -- R23: per-dept answer standards + CSR transfer tiers -----------------------

/**
 * PURE. Parses the DEPT_ANSWER_TARGETS Script Property -- tolerant
 * comma/newline-separated `Dept=target[/band]` pairs (`CSR=92/2`). Dept
 * names are kept verbatim (trimmed; matched exactly against dashboard dept
 * headers at read time, the DIAL_IN_LABELS discipline). Invalid targets
 * (outside 1-100) drop the pair; an invalid band drops just the band.
 */
function parseDeptAnswerTargets_(raw) {
  const out = {};
  String(raw == null ? '' : raw).split(/[,\n]/).forEach(function (tok) {
    const eq = tok.indexOf('=');
    if (eq <= 0) return;
    const dept = tok.slice(0, eq).trim();
    if (!dept) return;
    const parts = tok.slice(eq + 1).split('/');
    const target = Number(String(parts[0] || '').trim().replace(/%$/, ''));
    if (!isFinite(target) || target < 1 || target > 100) return;
    const entry = { target: Math.round(target * 10) / 10 };
    if (parts.length > 1) {
      const band = Number(String(parts[1] || '').trim());
      if (isFinite(band) && band >= 0 && band <= 50) entry.band = Math.round(band * 10) / 10;
    }
    out[dept] = entry;
  });
  return out;
}

/**
 * PURE. Canonical DEPT_ANSWER_TARGETS property string from the editor's raw
 * text. THROWS on any non-empty token that does not parse (the save path
 * validates loudly; only the property PARSER above is silently tolerant).
 * Returns '' when nothing is set (caller deletes the property).
 */
function deptAnswerTargetsPropertyString_(raw) {
  const parts = [];
  String(raw == null ? '' : raw).split(/[,\n]/).forEach(function (tok) {
    if (!String(tok).trim()) return;
    const parsed = parseDeptAnswerTargets_(tok);
    const depts = Object.keys(parsed);
    if (!depts.length) {
      throw new Error('Could not read "' + String(tok).trim()
        + '" — use Dept=target or Dept=target/band (e.g. CSR=92/2).');
    }
    const d = depts[0];
    parts.push(d + '=' + parsed[d].target + (parsed[d].band != null ? '/' + parsed[d].band : ''));
  });
  return parts.join(', ');
}

var DEPT_ANSWER_TARGETS_MEMO_ = null;

/** Effective per-dept overrides: property entries layered over the seed. */
function getDeptAnswerTargets_() {
  if (DEPT_ANSWER_TARGETS_MEMO_) return DEPT_ANSWER_TARGETS_MEMO_;
  const out = {};
  Object.keys(DEPT_ANSWER_TARGET_SEED).forEach(function (d) {
    out[d] = { target: DEPT_ANSWER_TARGET_SEED[d].target, band: DEPT_ANSWER_TARGET_SEED[d].band };
  });
  try {
    const parsed = parseDeptAnswerTargets_(
      PropertiesService.getScriptProperties().getProperty('DEPT_ANSWER_TARGETS'));
    Object.keys(parsed).forEach(function (d) { out[d] = parsed[d]; });
  } catch (e) { /* seed only */ }
  DEPT_ANSWER_TARGETS_MEMO_ = out;
  return out;
}

/**
 * The answer standard a given dept is judged against: `{ target, band }` --
 * the dept's override when one exists (seed: CSR 92/2), else the global
 * target + band. EVERY dept-context answer-% tint / tone / verdict should
 * resolve through this rather than reading `.global` directly.
 */
function getAnswerStandardFor_(dept) {
  const at = getAnswerTargets_();
  const o = dept ? getDeptAnswerTargets_()[dept] : null;
  return {
    target: o ? o.target : at.global,
    band:   (o && o.band != null) ? o.band : at.band,
  };
}

/** PURE. Tolerant TRANSFER_TIERS parser (`deep=25, light=30, amber=32`). */
function parseTransferTiers_(raw) {
  const out = {};
  String(raw == null ? '' : raw).split(/[,\n]/).forEach(function (tok) {
    const eq = tok.indexOf('=');
    if (eq <= 0) return;
    const key = tok.slice(0, eq).trim().toLowerCase();
    if (key !== 'deep' && key !== 'light' && key !== 'amber') return;
    const val = Number(tok.slice(eq + 1).trim().replace(/%$/, ''));
    if (!isFinite(val) || val < 0 || val > 100) return;
    out[key] = Math.round(val * 10) / 10;
  });
  return out;
}

/**
 * PURE. Canonical TRANSFER_TIERS property string from {deep, light, amber}.
 * THROWS on non-numeric/out-of-range values or a non-ascending ladder
 * (deep <= light <= amber -- the tiers are cut points on one scale).
 * Returns '' when all three are blank.
 */
function transferTiersPropertyString_(req) {
  const vals = {};
  ['deep', 'light', 'amber'].forEach(function (key) {
    const raw = req ? req[key] : null;
    if (raw == null || String(raw).trim() === '') return;
    const val = Number(String(raw).trim().replace(/%$/, ''));
    if (!isFinite(val) || val < 0 || val > 100) {
      throw new Error('Transfer "' + key + '" must be a number between 0 and 100 (got "' + raw + '").');
    }
    vals[key] = Math.round(val * 10) / 10;
  });
  const keys = Object.keys(vals);
  if (!keys.length) return '';
  if (keys.length !== 3) throw new Error('Set all three transfer tiers (deep / light / amber) or none.');
  if (!(vals.deep <= vals.light && vals.light <= vals.amber)) {
    throw new Error('Transfer tiers must ascend: deep <= light <= amber.');
  }
  return 'deep=' + vals.deep + ', light=' + vals.light + ', amber=' + vals.amber;
}

var TRANSFER_TIERS_MEMO_ = null;

/** Effective transfer tiers: property overrides layered over the seed. */
function getTransferTiers_() {
  if (TRANSFER_TIERS_MEMO_) return TRANSFER_TIERS_MEMO_;
  const out = { deep: TRANSFER_TIERS_DEFAULT.deep, light: TRANSFER_TIERS_DEFAULT.light, amber: TRANSFER_TIERS_DEFAULT.amber };
  try {
    const parsed = parseTransferTiers_(
      PropertiesService.getScriptProperties().getProperty('TRANSFER_TIERS'));
    ['deep', 'light', 'amber'].forEach(function (k) { if (parsed[k] != null) out[k] = parsed[k]; });
  } catch (e) { /* seed only */ }
  TRANSFER_TIERS_MEMO_ = out;
  return out;
}

/**
 * The full display-standards bundle -- what renderDashboard_ injects as
 * `window.__STANDARDS__` and the Alerts modal's Standards editor round-trips.
 * `abandon` rides along read-only (ABANDON_STANDARD_PCT is a code constant;
 * the QCD violation history is baked at import time, so it is shown in the
 * reference but not editable here).
 */
function getStandardsBundle_() {
  const at = getAnswerTargets_();
  return {
    answer: {
      global: at.global, band: at.band,
      direct: at.direct != null ? at.direct : null,
      inbound: at.inbound != null ? at.inbound : null,
      depts: getDeptAnswerTargets_(),
    },
    transfer: getTransferTiers_(),
    abandon: ABANDON_STANDARD_PCT,
  };
}

// -- H2: publish the resolved display standards for external readers --------
//
// The answer target / amber band live in Script Properties layered over
// Config.gs seeds, and the team-avg exclusions in the Dept Config sheet
// layered over a constant -- three sources an external reader cannot see.
// team-tools tinted the same DQE rate against a single hand-carried 85 where
// the CSR manager's dashboard tints against 92/2 (the H2 finding). So the
// dashboard PUBLISHES its resolution into the `Dashboard Standards` sheet:
// one row per roster dept + a `*` global row. Rewritten from the three admin
// write paths that can change an input (setup, saveAnswerTargets, the Dept
// Config save/remove) -- all INV-01 carve-outs, so the publish never adds a
// public write. Best-effort by design: a failed publish must not fail the
// save that triggered it; it is REPORTED instead, by the return value and by
// the Health page's `dashboard-standards` row, which compares the sheet to
// the live resolution on every Health load.

/** PURE over its inputs: the rows the sheet should hold (no timestamps). */
function dashboardStandardsRows_(depts, standardFor, excludesFor) {
  const rows = [];
  const seen = {};
  (depts || []).forEach(function (d) {
    const dept = String(d == null ? '' : d).trim();
    if (!dept || seen[dept]) return;
    seen[dept] = true;
    const std = standardFor(dept) || {};
    const ex = excludesFor(dept) || [];
    rows.push([dept, Number(std.target), Number(std.band), ex.join(', ')]);
  });
  const g = standardFor(null) || {};
  rows.push(['*', Number(g.target), Number(g.band), '']);
  return rows;
}

/** The live resolution, as rows -- what the sheet SHOULD say right now. */
function dashboardStandardsLiveRows_() {
  return dashboardStandardsRows_(getAllDepartments_(), getAnswerStandardFor_, getTeamAvgExcludes_);
}

/**
 * Rewrites the `Dashboard Standards` sheet from the live resolution. Returns
 * { ok, rows, error }; never throws. A missing sheet (a pre-H2 install that
 * has not re-run setup()) is reported as ok:false with a hint, not created
 * here -- sheet creation is setup()'s job (INV-12).
 */
function publishDashboardStandards_() {
  const out = { ok: false, rows: 0, error: '' };
  try {
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName(SHEETS.DASHBOARD_STANDARDS);
    if (!sheet) { out.error = 'sheet "' + SHEETS.DASHBOARD_STANDARDS + '" is missing -- re-run setup()'; return out; }
    const live = dashboardStandardsLiveRows_();
    let by = '';
    try { by = Session.getActiveUser().getEmail() || ''; } catch (eU) { by = ''; }
    const at = Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ss");
    const width = DASHBOARD_STANDARDS_HEADERS.length;
    const body = live.map(function (r) { return r.concat([at, by]); });
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) sheet.getRange(2, 1, lastRow - 1, width).clearContent();
    // The excludes column is comma-joined names: pin the exact write range
    // plain-text before writing (the K-AC / AD-AF discipline), so a row that
    // spills past the creation-time pin is protected too.
    sheet.getRange(2, 4, body.length, 1).setNumberFormat('@');
    sheet.getRange(2, 1, body.length, width).setValues(body);
    out.ok = true;
    out.rows = body.length;
  } catch (e) {
    out.error = String(e && e.message ? e.message : e);
    try { Logger.log('[dashboard-standards] publish failed: ' + out.error); } catch (eL) {}
  }
  return out;
}

/**
 * Health-page probe: does the published sheet match the live resolution?
 * { status: 'ok'|'warn'|'muted', value, hint }. Compares the four value
 * columns only (timestamps differ by construction).
 */
function dashboardStandardsStatus_() {
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.DASHBOARD_STANDARDS);
  if (!sheet) {
    return { status: 'muted', value: 'not published',
      hint: 'The Dashboard Standards sheet does not exist -- re-run setup() (Operator State #37). team-tools falls back to no target until it does.' };
  }
  const live = dashboardStandardsLiveRows_();
  const lastRow = sheet.getLastRow();
  const got = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, 4).getValues() : [];
  const norm = function (rows) {
    return rows.map(function (r) {
      return [String(r[0] == null ? '' : r[0]).trim(), Number(r[1]), Number(r[2]),
              String(r[3] == null ? '' : r[3]).trim()].join('|');
    }).filter(function (k) { return k.split('|')[0] !== ''; }).sort().join('\n');
  };
  if (!got.length) {
    return { status: 'warn', value: 'sheet is empty',
      hint: 'Nothing has been published yet -- re-run setup() or re-save the Display standards (Operator State #37).' };
  }
  if (norm(got) !== norm(live)) {
    return { status: 'warn', value: got.length + ' row' + (got.length === 1 ? '' : 's') + ' -- STALE',
      hint: 'The published standards differ from the live resolution (a property edited outside the Alerts modal, or a roster dept added since the last publish). Re-save the Display standards or re-run setup() to republish; team-tools reads the SHEET.' };
  }
  return { status: 'ok', value: got.length + ' row' + (got.length === 1 ? '' : 's') + ' -- current', hint: '' };
}

/**
 * PURE. Canonical ANSWER_TARGETS property string from a save request
 * ({global, direct, inbound} -- blank/null = unset that surface). THROWS
 * on an out-of-range or non-numeric provided value (the save path
 * validates loudly; only the property PARSER is silently tolerant).
 * Returns '' when nothing is set (caller deletes the property).
 */
function answerTargetsPropertyString_(req) {
  const parts = [];
  Object.keys(ANSWER_TARGET_SURFACES).forEach(function (key) {
    const raw = req ? req[key] : null;
    if (raw == null || String(raw).trim() === '') return;
    const val = Number(String(raw).trim().replace(/%$/, ''));
    if (!isFinite(val) || val < 1 || val > 100) {
      throw new Error('"' + key + '" must be a number between 1 and 100 (got "' + raw + '").');
    }
    parts.push(key + '=' + (Math.round(val * 10) / 10));
  });
  // R23: the global amber band rides in the same property (`band=10`).
  const rawBand = req ? req.band : null;
  if (rawBand != null && String(rawBand).trim() !== '') {
    const band = Number(String(rawBand).trim());
    if (!isFinite(band) || band < 0 || band > 50) {
      throw new Error('"band" must be a number between 0 and 50 (got "' + rawBand + '").');
    }
    parts.push('band=' + (Math.round(band * 10) / 10));
  }
  return parts.join(', ');
}

// ── CNH-1 (cycle 262 Batch 2, scan F3): a stored "dial-in" is shown only when
// it is proven not to be the row's own party number ──────────────────────────
// On a call an employee places and hands to a colleague, 8x8 writes the
// OUTSIDE party's own number where the dialed company line normally is. The
// capture stopped storing that on 2026-12-16 (DID-5) and the repair clears
// stored rows (Operator State #104) -- but the repair is a manual, one-time
// step, and until it has run every reader of `direct_calls.dial_in` /
// `inbound_calls.dial_in_number` would show a caller's number as "the line
// dialed" (INV-62). So a reader never shows a stored dial-in on trust: it
// applies the repair's OWN proof -- the number hashed in the capture's forms
// against the party hash stored on the same row -- and shows the number only
// when that proves it is NOT the party's. The hash stays on the server.
//   'line'    -- show it: a DIAL_IN_LABELS key, or a stored party hash that is
//                not this number's
//   'party'   -- the party's OWN number (a hand-over row the repair has not
//                reached): never shown
//   'unknown' -- no proof either way (no party hash stored, or HMAC_SECRET
//                unset in this project): not shown
//   'none'    -- blank, or under 10 digits (an extension, never a line)
// FAILS CLOSED: 'unknown' is withheld. A caller hidden by mistake costs one
// "dialed ..." fact; a caller's number shown by mistake is the leak.
// ENFORCED by tests/unit/dial-in-guard.test.js, whose sweep fails when a
// dashboard file ships a stored dial-in without this guard.
var DIAL_IN_GUARD_MEMO_ = null;   // per execution: { secret, labels, own: { digits: { hash: true } } }

function dialInGuardState_() {
  if (DIAL_IN_GUARD_MEMO_) return DIAL_IN_GUARD_MEMO_;
  var secret = null, labels = {};
  try { secret = PropertiesService.getScriptProperties().getProperty('HMAC_SECRET') || null; } catch (e) { secret = null; }
  try { if (typeof inboundDialInLabels_ === 'function') labels = inboundDialInLabels_() || {}; } catch (e2) { labels = {}; }
  DIAL_IN_GUARD_MEMO_ = { secret: secret, labels: labels, own: {} };
  return DIAL_IN_GUARD_MEMO_;
}

/** PURE. The forms the capture would have hashed `digits` in, had it been the PARTY on a call. */
function dialInPartyForms_(digits) {
  var out = ['+' + digits];
  if (digits.length === 10) out.push('+1' + digits);
  if (digits.length === 11 && digits.charAt(0) === '1') out.push('+' + digits.slice(1));
  return out;
}

/** HMAC-SHA256 hex -- byte-identical to cdr-import's cdrHashPhone_ / callerLookupHashPhone_ (pinned in dial-in-guard.test.js). */
function dialInHashHex_(text, secret) {
  return Utilities.computeHmacSha256Signature(text, secret)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

/** PURE over the labels. A DIAL_IN_LABELS key in either the 10- or 11-digit form. */
function dialInIsLabelled_(digits, labels) {
  if (!digits || !labels) return false;
  return !!(labels[digits]
    || (digits.length === 11 && digits.charAt(0) === '1' && labels[digits.slice(1)])
    || (digits.length === 10 && labels['1' + digits]));
}

/**
 * The verdict for one stored dial-in. `partyHashes` is the party hash stored
 * on the SAME row (or, for a grouped read, the min and max of the group's
 * party hashes -- a caller's own number can only ever pair with its own one
 * or two forms, so a group is 'party' only when EVERY hash given is its own).
 */
function dialInVerdict_(dial, partyHashes) {
  var digits = String(dial == null ? '' : dial).replace(/\D/g, '');
  if (digits.length < 10) return 'none';
  var st = dialInGuardState_();
  if (dialInIsLabelled_(digits, st.labels)) return 'line';
  var hs = (Array.isArray(partyHashes) ? partyHashes : [partyHashes])
    .map(function (h) { return String(h == null ? '' : h).trim(); })
    .filter(function (h) { return h !== ''; });
  if (!hs.length || !st.secret) return 'unknown';
  var own = st.own[digits];
  if (!own) {
    own = st.own[digits] = {};
    dialInPartyForms_(digits).forEach(function (f) { own[dialInHashHex_(f, st.secret)] = true; });
  }
  return hs.every(function (h) { return own[h]; }) ? 'party' : 'line';
}

/** The stored dial-in when it may be shown (verdict 'line'), else null. */
function dialInShown_(dial, partyHashes) {
  return dialInVerdict_(dial, partyHashes) === 'line' ? String(dial).trim() : null;
}

// ── CNH-7 (cycle 262, owner ruling 2026-12-22): a placed-and-handed-over call ──
// A call an EMPLOYEE placed and then handed to a colleague is kept in
// `inbound_calls` (the colleague took a live call) but is not a call a
// customer placed. cdr-import marks it `is_internal` -- so every inbound
// figure already leaves it out -- names the PLACER in origin_agent / origin_dept,
// and links it to ITSELF as an outbound call (related_call_id = its own id,
// related_call_kind = 'outbound': the placer's outbound record of the same
// call). That self-link is the mark: no internal REQUEST's related call is
// itself. A view that shows such a row says "handed over by <placer>", never
// "internal request". PURE; works on a Neon row and on a sheet-fallback row.
function isPlacedHandOverRow_(r) {
  if (!r || !r.is_internal) return false;
  var id = String(r.call_id == null ? '' : r.call_id).trim();
  var rel = String(r.related_call_id == null ? '' : r.related_call_id).trim();
  return !!id && rel === id && String(r.related_call_kind == null ? '' : r.related_call_kind).trim().toLowerCase() === 'outbound';
}
