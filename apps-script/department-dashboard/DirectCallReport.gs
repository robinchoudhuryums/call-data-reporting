/**
 * Direct Call Report -- analytical view of the per-agent-day DIRECT-extension
 * call metrics captured in Neon's `direct_call_history` (written by
 * cdr-import/directCallMetrics.js, Phase 1b). DISTINCT population from the DQE
 * per-agent queue metrics + QCD queue metrics: these are calls to/from an
 * employee's OWN extension (inbound + outbound), with the defining "busy"
 * carve-out -- an inbound ring missed because the agent was already on another
 * call lands in its own `missed_busy` bucket and is EXCLUDED from the answer
 * rate (but still counted + surfaced).
 *
 * Public entry (callable via google.script.run):
 *   getDirectCallReport({ from, to, department? })
 *     -> { meta, kpis, agents }
 *
 * AUTHORIZATION (Inbound-report model -- per-dept gate, opened from admin-only):
 *   - TEMPORARILY admin-only while the numbers are vetted (Phase 2 ships
 *     before much history has accrued; the busy carve-out wants a few weeks
 *     of live spot-checking against Raw Data). The per-dept MANAGER path is
 *     written and kept intact so restoring manager access is a one-line gate
 *     removal + un-hiding the `data-admin-only` tab.
 *   - Admins: department optional. Empty/absent = the company-wide view.
 *     A dept name = that dept's slice.
 *   - Managers (once released): pinned to their own department.
 *
 * DEPT ATTRIBUTION is trivial here (unlike Inbound's queue-name bridge):
 * direct_call_history carries the agent's own `department` column (resolved
 * from the DO NOT EDIT! roster at build time), so a dept slice is a direct
 * `department = <dept>` filter. No queue-name space mismatch.
 *
 * Reads Neon via getDashboardNeonConn_ (same NEON_* props +
 * script.external_request scope as the F1 read-back / Inbound report). ONE
 * round-trip (json_build_object). Best-effort: any Neon null/error returns the
 * empty shape with meta.available=false so the modal renders a clean
 * "unavailable" state rather than throwing.
 *
 * Caching: 6 h (REPORT_CACHE_TTL_SECONDS, R24; keys carry reportFreshnessTag_()) per (dept, from, to) under
 * DIRECT_CALL_CACHE_KEY_PREFIX. Unavailable payloads are intentionally NOT
 * cached so a transient Neon failure isn't pinned for the TTL (Inbound model).
 */

// v1: initial -- team KPIs + per-agent rows (inbound answer rate excluding
// the busy carve-out, inbound ATT, outbound activity + ATT, int/ext split).
// v2 (R11-M): adds `kpisPrior` (scope-level, over the INV-28 immediately-
// preceding same-length window) + `deptsPrior` (per-dept prior aggregates) so
// the client renders delta/trend chips on the KPI cards + dept header rows.
// v3: B-1 -- the company-view agents sub-select groups per (agent, dept)
// instead of collapsing a crossover agent under max(department).
// v5 (D1, owner 2026-10-21): coverage-aware -- the window is clamped to the
// last date with data, workdays with no rows are listed, the prior comparison
// is dropped when either window has a gap, and the full int/ext split ships.
// v7 (DID-2): the outside inbound calls split by how they arrived (`via`).
const DIRECT_CALL_CACHE_KEY_PREFIX = 'directCall:v8';   // v8: RC-2 a call with no dial-in recorded is `unsplit`, never their line. v7: DID-2: their line vs a main line
const DIRECT_CALL_MAX_RANGE_DAYS = 366;

/**
 * Shared request gate: resolves the caller, validates from/to, resolves dept
 * scope. Returns { from, to, dept, companyView, user }. Mirrors
 * inboundResolveRequest_ (incl. the temporary admin-only vetting gate).
 */
function directCallResolveRequest_(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  // A-1 (broad-scan 2026-09-17): ALLOWLIST, never a `role === 'none'`
  // denylist -- the agent role (fail-closed shape, departments:[]) is
  // neither 'none' nor 'manager', so a denylist let it fall through to the
  // admin-style dept branch below the moment the vetting gate is released.
  assertManagerOrAdmin_(user);
  // TEMPORARY admin-only re-scope while the busy carve-out + answer-rate
  // numbers are vetted against Raw Data. The per-dept manager path below is
  // KEPT intact so restoring manager access is a one-line removal.
  if (user.role !== 'admin') {
    throw new Error('The Direct Calls report is admin-only while it is being vetted.');
  }

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  const rangeDays = Math.round(
    (new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 1;
  if (rangeDays > DIRECT_CALL_MAX_RANGE_DAYS) {
    throw new Error('Range is capped at ' + DIRECT_CALL_MAX_RANGE_DAYS + ' days.');
  }

  let dept = String((req && req.department) || '').trim();
  // NEO-6: manager branch FIRST, mirroring inboundResolveRequest_ exactly
  // (the two resolvers promise mirror-image semantics). The old ordering
  // cleared 'ALL' before the manager check, so a manager sending
  // department:'ALL' was silently pinned to their own dept here while the
  // same request THREW on the Inbound resolver -- divergent behavior the
  // day the vetting gates are removed.
  if (user.role === 'manager' && !user.allDepts) {
    // R-3: single-dept managers pinned; the allDepts manager takes the
    // admin-style branch (data breadth) -- mirrors inboundResolveRequest_.
    // Tier C: a multi-dept manager may pass ANY of their assigned depts; a
    // blank/ALL request defaults to their first. (Latent -- this report is
    // admin-only while vetted -- but kept consistent per the R-3 discipline.)
    var mine = (user.departments && user.departments.length) ? user.departments : (user.department ? [user.department] : []);
    if (dept && dept !== 'ALL') {
      if (mine.indexOf(dept) === -1) throw new Error('Not authorized for this department.');
    } else {
      dept = mine[0] || user.department;
    }
  } else if (dept === 'ALL') {
    dept = '';   // admin / allDepts company view
  } else if (dept && getAllDepartments_().indexOf(dept) === -1) {
    throw new Error('Unknown department: ' + dept);
  }

  // EXC-2 (#81): an ADMIN's "include exception days" ask, before the cache key
  // (reportFreshnessTag_ carries the include flag) or any query is built.
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  return { from: from, to: to, dept: dept, companyView: !dept, user: user };
}

function directCallSqlLit_(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

// ── D1 COVERAGE (owner 2026-10-21) ────────────────────────────────────────
// A date the import has not reached yet has NO rows, which the sums read as a
// quiet day: a window ending on such a date understated every figure and its
// prior chips compared a part window with a whole one. So the window is
// CLAMPED to the last date with data (`meta.to`, the asked end in
// `meta.requestedTo`), each workday (Mon-Fri, not a company holiday) with no
// row for ANY department is listed, and the prior comparison is dropped when
// either window has such a gap. Presence is company-wide on purpose: one
// department with no direct calls on a day is normal; no row at all is not.

/** PURE. Workdays in [from, to] with no row; at most 60 listed, all counted. */
function dcMissingWorkdays_(from, to, present, isHoliday) {
  var out = [], count = 0;
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) return { dates: out, count: 0 };
  var p = from.split('-'), q = to.split('-');
  for (var ms = Date.UTC(+p[0], p[1] - 1, +p[2], 12), end = Date.UTC(+q[0], q[1] - 1, +q[2], 12); ms <= end; ms += 86400000) {
    var d = new Date(ms), dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    var iso = d.toISOString().slice(0, 10);
    if (isHoliday && isHoliday(iso)) continue;
    if (present[iso]) continue;
    count++;
    if (out.length < 60) out.push(iso);
  }
  return { dates: out, count: count };
}

/**
 * The company-holiday test, read ONCE per request (best-effort). EXC-2 (#81):
 * with `scope`, an exception day the report leaves out is not a "missing
 * workday" either (an outage day may have no rows, and it is not counted
 * anyway) -- for a company view, only an all-department day.
 */
function dcHolidayFn_(scope) {
  var hol = null;
  try {
    if (typeof getCompanyHolidayRanges_ === 'function' && typeof isDateInSkipRanges_ === 'function') {
      var ranges = getCompanyHolidayRanges_();
      hol = function (iso) { return isDateInSkipRanges_(iso, ranges); };
    }
  } catch (e) { /* no holidays known: weekends only */ }
  if (!scope || typeof exceptionDayFor_ !== 'function') return hol;
  var dept = scope.companyView ? null : scope.dept;
  return function (iso) {
    if (hol && hol(iso)) return true;
    try { return !!exceptionDayFor_(iso, dept); } catch (e2) { return false; }
  };
}

/**
 * PURE (given isHoliday). Resolves the window the report may honestly show:
 * `mx` = the last date with any row (null = an empty table), `present` = the
 * dates with rows over at least [the unclamped prior window's start, to].
 */
function dcCoverage_(scope, mx, present, isHoliday) {
  var cov = { requestedTo: scope.to, dataThrough: mx || null, to: scope.to, clamped: false,
              noData: false, missing: { dates: [], count: 0 }, priorMissing: { dates: [], count: 0 } };
  if (!mx || mx < scope.from) { cov.noData = true; cov.pw = computePriorWindow_(scope.from, scope.to); return cov; }
  if (mx < scope.to) { cov.to = mx; cov.clamped = true; }
  cov.pw = computePriorWindow_(scope.from, cov.to);
  cov.missing = dcMissingWorkdays_(scope.from, cov.to, present || {}, isHoliday);
  cov.priorMissing = dcMissingWorkdays_(cov.pw.from, cov.pw.to, present || {}, isHoliday);
  return cov;
}

/** Stamps the coverage onto a shaped payload; drops a gap-biased prior. */
function dcApplyCoverageMeta_(out, cov) {
  out.meta.requestedTo = cov.requestedTo;
  out.meta.dataThrough = cov.dataThrough;
  out.meta.clampedTo = cov.clamped;
  out.meta.noDataInRange = cov.noData;
  out.meta.missingDates = cov.missing.dates;
  out.meta.missingCount = cov.missing.count;
  out.meta.priorFrom = cov.pw ? cov.pw.from : null;
  out.meta.priorTo = cov.pw ? cov.pw.to : null;
  out.meta.priorMissingCount = cov.priorMissing.count;
  out.meta.priorSuppressed = !!(cov.missing.count || cov.priorMissing.count);
  if (out.meta.priorSuppressed) { out.kpisPrior = null; out.deptsPrior = []; }
  return out;
}

function emptyDirectCallReport_(scope) {
  return {
    meta: {
      from: scope.from, to: scope.to, department: scope.dept || '',
      companyView: scope.companyView, available: true, vetting: true,
      cacheHit: false, computeMs: 0,
    },
    kpis: {
      agents: 0,
      ibAnswered: 0, ibMissedFree: 0, ibMissedBusy: 0, ibTalkSec: 0,
      ibAnswerRate: null, ibAttSec: 0,
      obTotal: 0, obConnected: 0, obTalkSec: 0, obAttSec: 0,
    },
    kpisPrior: null,   // v2
    deptsPrior: [],    // v2
    agents: [],
  };
}

/** Shape a scope-level prior KPI block from the raw prior sums (v2). */
function directCallPriorKpis_(k) {
  if (!k) return null;
  const ibAnswered = Number(k.ibAnswered) || 0;
  const ibMissedFree = Number(k.ibMissedFree) || 0;
  const ibTalkSec = Number(k.ibTalkSec) || 0;
  const obConnected = Number(k.obConnected) || 0;
  const obTalkSec = Number(k.obTalkSec) || 0;
  return {
    ibAnswered: ibAnswered,
    ibMissedFree: ibMissedFree,
    ibMissedBusy: Number(k.ibMissedBusy) || 0,
    ibTalkSec: ibTalkSec,
    ibAnswerRate: directCallAnswerRate_(ibAnswered, ibMissedFree),
    ibAttSec: ibAnswered ? Math.round(ibTalkSec / ibAnswered) : 0,
    obTotal: Number(k.obTotal) || 0,
    obConnected: obConnected,
    obTalkSec: obTalkSec,
    obAttSec: obConnected ? Math.round(obTalkSec / obConnected) : 0,
  };
}

function getDirectCallReport(req) {
  const scope = directCallResolveRequest_(req);

  const cache = CacheService.getScriptCache();
  const cacheKey = DIRECT_CALL_CACHE_KEY_PREFIX + ':' + (scope.dept || '__all__')
                 + ':' + scope.from + ':' + scope.to + ':' + reportFreshnessTag_()
                 + dcDialInLabelsTag_();   // GCA-7
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const p = JSON.parse(cached);
      p.meta.cacheHit = true;
      logReportUsage_('directCall', scope.dept || '(all)', scope.user, true);
      return p;
    } catch (e) { /* recompute */ }
  }

  const t0 = Date.now();
  DIRECT_VIA_READ_FAILED_ = false;
  const data = computeDirectCallReport_(scope);
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;
  // Fallback payloads are NEVER cached -- a recovered Neon must not be
  // masked for the TTL (the unavailable-uncached rule extended to degraded
  // payloads, same as the heatmap fallback).
  // D1: a clamped window or one with a missing workday is never cached --
  // the import filling it in must show at once, not after the TTL.
  // RC-1 (broad-scan 2026-11-24, scan F42): nor is a window wholly past the
  // last day with data -- `dcCoverage_` reports it `noDataInRange` with no
  // clamp and no missing day, so it slipped through and a "yesterday" asked
  // before the Direct rows landed showed an empty day for 6 h.
  if (data.meta.available && !data.meta.fallbackSource && !data.meta.clampedTo
      && !data.meta.missingCount && !data.meta.priorMissingCount && !data.meta.noDataInRange) {
    // GCA-7: a payload whose direct-line / main-line split could not be read
    // is held briefly -- pinned for 6 h it kept showing no split after the
    // read came back.
    const dcTtl = DIRECT_VIA_READ_FAILED_ ? DEGRADED_CACHE_TTL_SECONDS : REPORT_CACHE_TTL_SECONDS;
    try { cache.put(cacheKey, JSON.stringify(data), dcTtl); }
    catch (e) { Logger.log('DirectCallReport cache put failed: %s', e); }
  }
  logReportUsage_('directCall', scope.dept || '(all)', scope.user, false);
  return data;
}

/**
 * GCA-7: the DIAL_IN_LABELS dimension of the Direct key. The split counts a
 * call as "a main line" by those labels, so an edit changes the answer for
 * the same window -- and the freshness tag does not move. '' while the
 * property is unset, so every key is what it was.
 */
// GCA-7: set by computeDirectCallReport_ when the Neon report read worked but
// its via-split read did not. A per-execution flag, not a payload field: the
// payload already says `meta.viaAvailable: false`, which the sheet fallback
// says too, and the two paths must keep shaping the same payload.
var DIRECT_VIA_READ_FAILED_ = false;
function dcDialInLabelsTag_() {
  try {
    const raw = String(PropertiesService.getScriptProperties().getProperty('DIAL_IN_LABELS') || '').trim();
    if (!raw) return '';
    return ':dl' + ((typeof hashAgents_ === 'function') ? String(hashAgents_([raw])).slice(0, 10) : String(raw.length));
  } catch (e) { return ''; }
}

/**
 * EXC-2 (#81): the exception-day clause for a direct query ('' when none, or
 * Util.gs is not loaded). Rows carry their department, so a company view
 * leaves a one-department day's rows for that department only.
 */
function dcExcSql_(from, to, dept) {
  return (typeof exceptionNotInSql_ === 'function')
    ? exceptionNotInSql_('c.call_date', from, to, dept, 'c.department') : '';
}

function computeDirectCallReport_(scope) {
  const from = scope.from, to = scope.to;
  const empty = emptyDirectCallReport_(scope);
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return directCallSheetFallback_(scope, empty);

    // D1: the coverage read first -- the last date with any row, and which
    // dates have rows from the UNCLAMPED prior window's start (the earliest a
    // clamped window's prior can begin) to the asked end.
    const pw0 = computePriorWindow_(from, to);
    const covStmt = conn.createStatement();
    const covRs = covStmt.executeQuery("SELECT json_build_object('mx', (SELECT max(call_date)::text FROM direct_call_history), "
      + "'days', (SELECT COALESCE(json_agg(DISTINCT call_date::text), '[]') FROM direct_call_history "
      + "WHERE call_date BETWEEN '" + pw0.from + "'::date AND '" + to + "'::date))::text AS j");
    const covJson = covRs.next() ? covRs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(covJson ? covJson.length : 0, 'direct');
    covRs.close(); covStmt.close();
    if (!covJson) return directCallSheetFallback_(scope, empty);
    const covObj = JSON.parse(covJson);
    const present = {};
    (covObj.days || []).forEach(function (d) { present[String(d)] = true; });
    const cov = dcCoverage_(scope, covObj.mx || null, present, dcHolidayFn_(scope));
    if (cov.noData) return dcApplyCoverageMeta_(empty, cov);
    const effTo = cov.to;

    // from/to are validated ISO; the dept literal is escaped (and is itself a
    // roster-derived dept header, not free user text). ONE query, ONE getString.
    const deptPred = scope.companyView ? '' : ' AND c.department = ' + directCallSqlLit_(scope.dept);
    // EXC-2 (#81 phase 2): exception days leave every figure -- current and
    // prior. A company view drops a one-department day's rows for THAT
    // department only (rows carry their department), so the cards still add
    // up to the total. '' with no exception day: the SQL is what it was.
    const excDept = scope.companyView ? null : scope.dept;
    const dr = "c.call_date BETWEEN '" + from + "'::date AND '" + effTo + "'::date" + deptPred
      + dcExcSql_(from, effTo, excDept);
    // v2: INV-28 immediately-preceding same-length window for the delta chips
    // (D1: of the CLAMPED window, so a part window never meets a whole one).
    const pw = cov.pw;
    const priorDr = "c.call_date BETWEEN '" + pw.from + "'::date AND '" + pw.to + "'::date" + deptPred
      + dcExcSql_(pw.from, pw.to, excDept);
    // Scope-level prior KPI sums + per-dept prior aggregates (for the company
    // view's dept header-row deltas). ib_talk kept so ATT can be re-derived.
    const priorKpiSel = "json_build_object(" +
      "'ibAnswered', COALESCE(sum(ib_int_answered+ib_ext_answered),0), " +
      "'ibMissedFree', COALESCE(sum(ib_int_missed_free+ib_ext_missed_free),0), " +
      "'ibMissedBusy', COALESCE(sum(ib_int_missed_busy+ib_ext_missed_busy),0), " +
      "'ibTalkSec', COALESCE(sum(ib_int_talk_sec+ib_ext_talk_sec),0), " +
      "'obTotal', COALESCE(sum(ob_int_total),0), " +
      "'obConnected', COALESCE(sum(ob_int_connected),0), " +
      "'obTalkSec', COALESCE(sum(ob_int_talk_sec),0), " +
      "'obExtTotal', COALESCE(sum(ob_ext_total),0))";

    // Per-agent sums; derived rates computed client-/server-side after the
    // fetch. ib_answered/ib_missed_free drive the answer rate (busy excluded).
    const sql =
      "SELECT json_build_object(" +
        "'kpis', (SELECT json_build_object(" +
            "'agents', count(DISTINCT agent_name), " +
            "'ibAnswered', COALESCE(sum(ib_int_answered+ib_ext_answered),0), " +
            "'ibMissedFree', COALESCE(sum(ib_int_missed_free+ib_ext_missed_free),0), " +
            "'ibMissedBusy', COALESCE(sum(ib_int_missed_busy+ib_ext_missed_busy),0), " +
            "'ibTalkSec', COALESCE(sum(ib_int_talk_sec+ib_ext_talk_sec),0), " +
            // DO-1: outbound here is calls to COLLEAGUES; outside numbers ride
            // alongside (obExt*) -- the Outbound view owns them.
            "'obTotal', COALESCE(sum(ob_int_total),0), " +
            "'obConnected', COALESCE(sum(ob_int_connected),0), " +
            "'obTalkSec', COALESCE(sum(ob_int_talk_sec),0), " +
            "'obExtTalkSec', COALESCE(sum(ob_ext_talk_sec),0), " +
            // D1: the internal / external split of every figure.
            "'ibIntAnswered', COALESCE(sum(ib_int_answered),0), 'ibExtAnswered', COALESCE(sum(ib_ext_answered),0), " +
            "'ibIntMissedFree', COALESCE(sum(ib_int_missed_free),0), 'ibExtMissedFree', COALESCE(sum(ib_ext_missed_free),0), " +
            "'ibIntMissedBusy', COALESCE(sum(ib_int_missed_busy),0), 'ibExtMissedBusy', COALESCE(sum(ib_ext_missed_busy),0), " +
            "'obIntTotal', COALESCE(sum(ob_int_total),0), 'obExtTotal', COALESCE(sum(ob_ext_total),0), " +
            "'obIntConnected', COALESCE(sum(ob_int_connected),0), 'obExtConnected', COALESCE(sum(ob_ext_connected),0)" +
          ") FROM direct_call_history c WHERE " + dr + "), " +
        // B-1: group per (agent, department) -- direct_call_history is keyed
        // (call_date, department, agent_name), so a crossover agent
        // legitimately has rows in TWO depts. The old GROUP BY agent_name +
        // max(department) collapsed both depts' figures under the
        // lexicographically-max dept, inflating one company-view dept card
        // and dropping the agent from the other (while deptsPrior grouped by
        // department correctly, so the delta chips compared mismatched
        // groupings). Single-dept scope is unchanged: deptPred pins one
        // department, making the extra GROUP BY key a no-op there.
        "'agents', (SELECT COALESCE(json_agg(t ORDER BY t.ib_answered DESC, t.agent), '[]') FROM (" +
            "SELECT agent_name AS agent, department AS dept, " +
              "sum(ib_int_answered+ib_ext_answered) AS ib_answered, " +
              "sum(ib_int_missed_free+ib_ext_missed_free) AS ib_missed_free, " +
              "sum(ib_int_missed_busy+ib_ext_missed_busy) AS ib_missed_busy, " +
              "sum(ib_int_talk_sec+ib_ext_talk_sec) AS ib_talk_sec, " +
              "sum(ib_int_answered) AS ib_int_answered, sum(ib_ext_answered) AS ib_ext_answered, " +
              "sum(ib_int_missed_free) AS ib_int_missed_free, sum(ib_ext_missed_free) AS ib_ext_missed_free, " +
              "sum(ib_int_missed_busy) AS ib_int_missed_busy, sum(ib_ext_missed_busy) AS ib_ext_missed_busy, " +
              "sum(ob_int_connected) AS ob_int_connected, sum(ob_ext_connected) AS ob_ext_connected, " +
              "sum(ob_int_total) AS ob_total, " +
              "sum(ob_int_connected) AS ob_connected, " +
              "sum(ob_int_talk_sec) AS ob_talk_sec, " +
              "sum(ob_ext_talk_sec) AS ob_ext_talk_sec, " +
              "sum(ob_int_total) AS ob_int_total, sum(ob_ext_total) AS ob_ext_total " +
            "FROM direct_call_history c WHERE " + dr + " GROUP BY agent_name, department) t), " +
        // v2 prior window (deltas):
        "'kpisPrior', (SELECT " + priorKpiSel + " FROM direct_call_history c WHERE " + priorDr + "), " +
        "'deptsPrior', (SELECT COALESCE(json_agg(t2), '[]') FROM (" +
            "SELECT department AS dept, " +
              "sum(ib_int_answered+ib_ext_answered) AS ib_answered, " +
              "sum(ib_int_missed_free+ib_ext_missed_free) AS ib_missed_free, " +
              "sum(ib_int_missed_busy+ib_ext_missed_busy) AS ib_missed_busy, " +
              "sum(ob_int_total) AS ob_total " +
            "FROM direct_call_history c WHERE " + priorDr + " GROUP BY department) t2), " +
        // R12-26b: coverage start (earliest direct-call history date, unscoped)
        // so the client can warn when the requested From predates the data.
        "'coverageStart', (SELECT MIN(call_date)::text FROM direct_call_history)" +
      ")::text AS j";

    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : null;
    // F5: meter the bytes this read actually pulled (NeonRead.gs;
    // typeof-guarded like every other cross-file call here).
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'direct');
    rs.close(); stmt.close();
    if (!json) return directCallSheetFallback_(scope, empty);

    const shaped = directCallShapePayload_(scope, JSON.parse(json));
    shaped.meta.to = effTo;
    // DID-2: its own best-effort read -- a failure (cdr-import not yet
    // deployed, so no `via` column) leaves the split null, never the report.
    const viaRows = directCallViaRows_(conn, scope, from, effTo);
    if (viaRows === null) DIRECT_VIA_READ_FAILED_ = true;   // GCA-7 (see the cache put)
    directCallApplyVia_(shaped, viaRows);
    return dcApplyCoverageMeta_(shaped, cov);
  } catch (e) {
    Logger.log('computeDirectCallReport_ failed: ' + (e && e.message ? e.message : e));
    return directCallSheetFallback_(scope, empty);
  } finally {
    try { if (conn) conn.close(); } catch (ce) {}
  }
}

/**
 * Shapes the parsed aggregate object (the Neon query's json_build_object
 * shape: camelCase kpis/kpisPrior, snake_case agents/deptsPrior rows,
 * coverageStart) into the client payload. SHARED by the Neon path and the
 * sheet fallback -- the fallback builds the same intermediate shape from
 * sheet rows and calls this, so the two sources structurally cannot shape
 * a payload differently.
 */
function directCallShapePayload_(scope, obj) {
  const k = obj.kpis || {};
  const agents = (obj.agents || []).map(directCallShapeAgent_);
  const ibAnswered = Number(k.ibAnswered) || 0;
  const ibMissedFree = Number(k.ibMissedFree) || 0;
  const ibTalkSec = Number(k.ibTalkSec) || 0;
  const obConnected = Number(k.obConnected) || 0;
  const obTalkSec = Number(k.obTalkSec) || 0;
  return {
    meta: {
      from: scope.from, to: scope.to, department: scope.dept || '',
      companyView: scope.companyView, available: true, vetting: true,
      coverageStart: obj.coverageStart || null,   // R12-26b
      cacheHit: false, computeMs: 0,
      // EXC-2 (#81): the days left out (absent when none). A company view
      // names a one-department day with the departments it left.
      exceptionDays: (typeof exceptionDaysNoteFor_ === 'function')
        ? exceptionDaysNoteFor_(scope.from, scope.to, scope.companyView ? null : scope.dept, true) : undefined,
    },
    kpis: {
      agents: Number(k.agents) || 0,
      ibAnswered: ibAnswered,
      ibMissedFree: ibMissedFree,
      ibMissedBusy: Number(k.ibMissedBusy) || 0,
      ibTalkSec: ibTalkSec,
      ibAnswerRate: directCallAnswerRate_(ibAnswered, ibMissedFree),
      ibAttSec: ibAnswered ? Math.round(ibTalkSec / ibAnswered) : 0,
      obTotal: Number(k.obTotal) || 0,
      obConnected: obConnected,
      obTalkSec: obTalkSec,
      obAttSec: obConnected ? Math.round(obTalkSec / obConnected) : 0,
      obExt: directCallObExt_(k.obExtTotal, k.obExtConnected, k.obExtTalkSec),   // DO-1
      split: directCallSplit_(k, 'camel'),   // D1
    },
    kpisPrior: directCallPriorKpis_(obj.kpisPrior || null),
    deptsPrior: (obj.deptsPrior || []).map(function (d) {
      const a = Number(d.ib_answered) || 0, mf = Number(d.ib_missed_free) || 0;
      return {
        dept: String(d.dept || ''),
        ibAnswered: a,
        ibMissedFree: mf,
        ibMissedBusy: Number(d.ib_missed_busy) || 0,
        obTotal: Number(d.ob_total) || 0,
        ibAnswerRate: directCallAnswerRate_(a, mf),
      };
    }),
    agents: agents,
  };
}

// ── DID-2 (owner 2026-11-06): how an OUTSIDE call reached the agent ──────────
// cdr-import's direct_calls stores, per outside inbound direct call, `via`
// (straight / menu / colleague) and the company number it was dialed on
// (`dial_in`). A call counts as "their direct line" only when it arrived
// straight on a number that is NOT a main line; everything that came in on a
// main line -- through its phone menu (the caller typed the extension; no menu
// option routes to one person) or routed there by the line itself -- counts
// as "a main line". Main lines = the DIAL_IN_LABELS keys (Operator State #33)
// plus every number seen with a menu step in the last DIRECT_VIA_MAIN_LOOKBACK_DAYS
// (a personal number has no menu). Work-window calls only, so the split
// reconciles with the report's outside figures. Calls captured before DID-1
// have no `via` and count as `unsplit`. RC-2 (broad-scan 2026-11-24, scan F44):
// so does a call 8x8 recorded with NO dial-in number -- the writer stores that
// when the call's legs were not found or none carried col Q, and a NULL is
// unknown (INV-63), never "their direct line". Both columns are cdr-import's,
// so they are read through to_jsonb (missing column = NULL = unsplit).
// Admin-only, like the report.
var DIRECT_VIA_MAIN_LOOKBACK_DAYS = 120;
var DIRECT_VIA_CLASSES_ = ['line', 'main', 'colleague', 'unsplit'];

/** Best-effort. Rows { agent, dept, cls, outcome, n } or null when unreadable. */
function directCallViaRows_(conn, scope, from, to) {
  try {
    var labels = (typeof inboundDialInLabels_ === 'function') ? Object.keys(inboundDialInLabels_()) : [];
    var labelArr = labels.length
      ? 'ARRAY[' + labels.map(function (n) { return directCallSqlLit_(String(n).replace(/\D/g, '')); }).join(',') + ']::text[]'
      : 'ARRAY[]::text[]';
    var deptPred = scope.companyView ? '' : ' AND c.department = ' + directCallSqlLit_(scope.dept);
    var sql = "WITH m AS (SELECT DISTINCT to_jsonb(d)->>'dial_in' AS n FROM direct_calls d "
      + "WHERE to_jsonb(d)->>'via' = 'menu' AND COALESCE(to_jsonb(d)->>'dial_in', '') <> '' AND d.call_date >= '" + to + "'::date - " + DIRECT_VIA_MAIN_LOOKBACK_DAYS + '), '
      + 'k AS (SELECT c.agent_name, c.department, c.outcome, CASE '
      +   "WHEN j.via IS NULL THEN 'unsplit' WHEN j.via = 'colleague' THEN 'colleague' WHEN j.via = 'menu' THEN 'main' "
      +   "WHEN COALESCE(j.dial_in, '') = '' THEN 'unsplit' "   // RC-2: no dial-in recorded is unknown
      +   "WHEN j.dial_in = ANY(" + labelArr + ") OR j.dial_in IN (SELECT n FROM m) THEN 'main' ELSE 'line' END AS cls "
      +   "FROM direct_calls c CROSS JOIN LATERAL (SELECT to_jsonb(c)->>'via' AS via, to_jsonb(c)->>'dial_in' AS dial_in) j "
      +   "WHERE c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date"
      +   " AND c.direction = 'in' AND c.side = 'ext' AND c.in_window" + deptPred
      +   dcExcSql_(from, to, scope.companyView ? null : scope.dept) + ') '   // EXC-2
      + "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
      + 'SELECT agent_name AS agent, department AS dept, cls, outcome, count(*) AS n FROM k GROUP BY 1, 2, 3, 4) t';
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery(sql);
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct');
    rs.close(); stmt.close();
    var parsed = j ? JSON.parse(j) : null;
    return Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    Logger.log('directCallViaRows_ skipped (DID-2): ' + (e && e.message ? e.message : e));
    return null;
  }
}

/** PURE. One empty split block. */
function directCallViaEmpty_() {
  var o = {};
  DIRECT_VIA_CLASSES_.forEach(function (c) { o[c] = { answered: 0, missedFree: 0, missedBusy: 0 }; });
  return o;
}

/**
 * PURE. Folds the via rows onto the shaped payload: `kpis.via` and each
 * agent's `via` -- { line, main, colleague, unsplit } x { answered,
 * missedFree, missedBusy } -- plus `meta.viaAvailable`. Null rows (unreadable)
 * leave every `via` null.
 */
function directCallApplyVia_(payload, rows) {
  if (!payload) return payload;
  payload.meta = payload.meta || {};
  if (!rows) {
    payload.meta.viaAvailable = false;
    if (payload.kpis) payload.kpis.via = null;
    (payload.agents || []).forEach(function (a) { a.via = null; });
    return payload;
  }
  var key = { answered: 'answered', missed_free: 'missedFree', missed_busy: 'missedBusy' };
  var total = directCallViaEmpty_();
  var byAgent = {};
  rows.forEach(function (r) {
    var cls = DIRECT_VIA_CLASSES_.indexOf(r.cls) >= 0 ? r.cls : 'unsplit';
    var f = key[r.outcome];
    if (!f) return;
    var n = Number(r.n) || 0;
    total[cls][f] += n;
    var ak = String(r.agent || '') + '|' + String(r.dept || '');
    (byAgent[ak] = byAgent[ak] || directCallViaEmpty_())[cls][f] += n;
  });
  payload.meta.viaAvailable = true;
  if (payload.kpis) payload.kpis.via = total;
  (payload.agents || []).forEach(function (a) {
    a.via = byAgent[a.agent + '|' + a.dept] || directCallViaEmpty_();
  });
  return payload;
}

/** Inbound answer rate as a 0-100 percent, EXCLUDING the busy carve-out. */
function directCallAnswerRate_(answered, missedFree) {
  const denom = answered + missedFree;
  return denom > 0 ? round1_((answered / denom) * 100) : null;
}

/** Shape one per-agent row from the json_agg payload into the client contract. */
function directCallShapeAgent_(r) {
  const ibAnswered = Number(r.ib_answered) || 0;
  const ibMissedFree = Number(r.ib_missed_free) || 0;
  const ibTalkSec = Number(r.ib_talk_sec) || 0;
  const obConnected = Number(r.ob_connected) || 0;
  const obTalkSec = Number(r.ob_talk_sec) || 0;
  return {
    agent: String(r.agent || ''),
    dept: String(r.dept || ''),
    ibAnswered: ibAnswered,
    ibMissedFree: ibMissedFree,
    ibMissedBusy: Number(r.ib_missed_busy) || 0,
    ibTalkSec: ibTalkSec,
    ibAnswerRate: directCallAnswerRate_(ibAnswered, ibMissedFree),
    ibAttSec: ibAnswered ? Math.round(ibTalkSec / ibAnswered) : 0,
    ibIntAnswered: Number(r.ib_int_answered) || 0,
    ibExtAnswered: Number(r.ib_ext_answered) || 0,
    obTotal: Number(r.ob_total) || 0,
    obConnected: obConnected,
    obTalkSec: obTalkSec,
    obAttSec: obConnected ? Math.round(obTalkSec / obConnected) : 0,
    obIntTotal: Number(r.ob_int_total) || 0,
    obExtTotal: Number(r.ob_ext_total) || 0,
    obExt: directCallObExt_(r.ob_ext_total, r.ob_ext_connected, r.ob_ext_talk_sec),   // DO-1
    split: directCallSplit_(r, 'snake'),   // D1
  };
}

/**
 * DO-1 (owner 2026-11-05): the report's outbound figures (obTotal /
 * obConnected / obTalkSec / obAttSec) are calls to COLLEAGUES' extensions;
 * calls to outside numbers are the Outbound view's to count, so they ride
 * alongside here only as this small block, shown as a line under the figure.
 */
function directCallObExt_(total, connected, talkSec) {
  const t = Number(total) || 0, c = Number(connected) || 0, s = Number(talkSec) || 0;
  return { total: t, connected: c, talkSec: s, attSec: c ? Math.round(s / c) : 0 };
}

/**
 * D1: the internal / external split of one row or the scope totals.
 * Internal: an inbound call whose CDR direction is Internal (a coworker
 * dialled the agent's extension); an outbound call to an extension on the
 * roster. External: everything else -- including, for now, an outbound dial
 * to an extension NOT on the roster (a room phone, a staff line nobody
 * rosters), which the capture cannot tell apart (D0 measures it).
 */
function directCallSplit_(r, style) {
  var g = function (camel, snake) { return Number(style === 'camel' ? r[camel] : r[snake]) || 0; };
  return {
    ibAnswered:   { int: g('ibIntAnswered', 'ib_int_answered'),     ext: g('ibExtAnswered', 'ib_ext_answered') },
    ibMissedFree: { int: g('ibIntMissedFree', 'ib_int_missed_free'), ext: g('ibExtMissedFree', 'ib_ext_missed_free') },
    ibMissedBusy: { int: g('ibIntMissedBusy', 'ib_int_missed_busy'), ext: g('ibExtMissedBusy', 'ib_ext_missed_busy') },
    obTotal:      { int: g('obIntTotal', 'ob_int_total'),           ext: g('obExtTotal', 'ob_ext_total') },
    obConnected:  { int: g('obIntConnected', 'ob_int_connected'),   ext: g('obExtConnected', 'ob_ext_connected') },
  };
}

// ── SHEET FALLBACK (Neon-outage degradation) ─────────────────────────────────
// Unlike the inbound tables, `Direct Call History` (CDR Report ss) is the
// PRIMARY for this data -- Neon `direct_call_history` is the mirror -- yet
// the report used to go dark on a Neon failure while the authoritative rows
// sat reachable in the workbook. On any Neon failure the compute now
// re-derives the SAME payload from the sheet: the raw sums are aggregated in
// JS with the SQL's exact grouping rules (per-(agent, dept) rows, B-1;
// distinct-agent kpi count; the INV-28/R24 prior window via the same
// computePriorWindow_), then shaped by the SHARED directCallShapePayload_ so
// the two sources structurally cannot diverge in shaping --
// tests/unit/direct-fallback.test.js pins source parity on one fixture.
// Disclosed via meta.fallbackSource='sheet'; NEVER cached; a missing/empty
// sheet keeps the old behavior (available=false). Sheet columns are read BY
// POSITION per DIRECT_CALL_HISTORY_HEADERS (directCallMetrics.js): 2=Date,
// 3=Department, 4=Agent, 5-8 IB Int (ans/free/busy/talk), 9-12 IB Ext,
// 13-15 OB Int (total/conn/talk), 16-18 OB Ext.

/** Display-cell -> number ('1,234' safe); blanks/garbage -> 0. */
function dcSheetNum_(v) {
  var n = Number(String(v == null ? '' : v).replace(/,/g, '').trim());
  return isFinite(n) ? n : 0;
}

/**
 * Reads `Direct Call History` rows for [fromIso, toIso] as normalized
 * per-row objects, plus coverageStart (unscoped MIN date, mirroring the
 * SQL's unscoped sub-select). Returns null when the sheet is missing/empty.
 */
function directCallSheetRows_(fromIso, toIso) {
  var ss = openSpreadsheet_();
  var sheet = ss.getSheetByName('Direct Call History');
  if (!sheet) return null;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var dates = sheet.getRange(2, 2, lastRow - 1, 1).getDisplayValues();
  var coverageStart = null, maxDate = null, present = {};
  var first = -1, last = -1;
  for (var i = 0; i < dates.length; i++) {
    var d = ncCellDateIso_(dates[i][0]);
    if (!d) continue;
    if (coverageStart === null || d < coverageStart) coverageStart = d;
    if (maxDate === null || d > maxDate) maxDate = d;   // D1: the last date with data
    if (d >= fromIso && d <= toIso) { present[d] = true; if (first < 0) first = i; last = i; }
  }
  if (first < 0) return { rows: [], coverageStart: coverageStart, maxDate: maxDate, present: present };
  var grid = sheet.getRange(2 + first, 1, last - first + 1, 18).getDisplayValues();
  var rows = [];
  for (var r = 0; r < grid.length; r++) {
    var g = grid[r];
    var iso = ncCellDateIso_(g[1]);
    if (!iso || iso < fromIso || iso > toIso) continue;
    rows.push({
      date: iso,
      dept: String(g[2] == null ? '' : g[2]).trim(),
      agent: String(g[3] == null ? '' : g[3]).trim(),
      ibIntAnswered: dcSheetNum_(g[4]), ibIntMissedFree: dcSheetNum_(g[5]),
      ibIntMissedBusy: dcSheetNum_(g[6]), ibIntTalkSec: dcSheetNum_(g[7]),
      ibExtAnswered: dcSheetNum_(g[8]), ibExtMissedFree: dcSheetNum_(g[9]),
      ibExtMissedBusy: dcSheetNum_(g[10]), ibExtTalkSec: dcSheetNum_(g[11]),
      obIntTotal: dcSheetNum_(g[12]), obIntConnected: dcSheetNum_(g[13]),
      obIntTalkSec: dcSheetNum_(g[14]),
      obExtTotal: dcSheetNum_(g[15]), obExtConnected: dcSheetNum_(g[16]),
      obExtTalkSec: dcSheetNum_(g[17]),
    });
  }
  return { rows: rows, coverageStart: coverageStart, maxDate: maxDate, present: present };
}

/** Scope/prior kpi sums over normalized rows (the priorKpiSel shape). */
function dcSumKpis_(rows) {
  var k = { ibAnswered: 0, ibMissedFree: 0, ibMissedBusy: 0, ibTalkSec: 0,
            obTotal: 0, obConnected: 0, obTalkSec: 0 };
  rows.forEach(function (r) {
    k.ibAnswered += r.ibIntAnswered + r.ibExtAnswered;
    k.ibMissedFree += r.ibIntMissedFree + r.ibExtMissedFree;
    k.ibMissedBusy += r.ibIntMissedBusy + r.ibExtMissedBusy;
    k.ibTalkSec += r.ibIntTalkSec + r.ibExtTalkSec;
    k.obTotal += r.obIntTotal;            // DO-1: colleagues only
    k.obConnected += r.obIntConnected;
    k.obTalkSec += r.obIntTalkSec;
    k.obExtTalkSec = (k.obExtTalkSec || 0) + r.obExtTalkSec;
    ['ibIntAnswered', 'ibExtAnswered', 'ibIntMissedFree', 'ibExtMissedFree', 'ibIntMissedBusy', 'ibExtMissedBusy',
     'obIntTotal', 'obExtTotal', 'obIntConnected', 'obExtConnected'].forEach(function (f) {
      k[f] = (k[f] || 0) + (r[f] || 0);   // D1: the split, the SQL's camelCase kpi keys
    });
  });
  return k;
}

/**
 * Best-effort sheet fallback: builds the SAME intermediate aggregate object
 * the Neon query returns and shapes it through directCallShapePayload_.
 * On any failure degrades to the pre-fallback behavior (available=false).
 */
function directCallSheetFallback_(scope, empty) {
  try {
    var pw0 = computePriorWindow_(scope.from, scope.to);
    var res = directCallSheetRows_(pw0.from, scope.to);   // one read covers both windows (a clamp only narrows them)
    if (!res) { empty.meta.available = false; return empty; }
    // D1: the SAME coverage rule as the Neon path, from the sheet's dates.
    var cov = dcCoverage_(scope, res.maxDate || null, res.present || {}, dcHolidayFn_(scope));
    if (cov.noData) { var e0 = dcApplyCoverageMeta_(empty, cov); e0.meta.fallbackSource = 'sheet'; return e0; }
    var pw = cov.pw, effTo = cov.to;
    var deptF = scope.companyView ? null : scope.dept;
    var cur = [], prior = [];
    res.rows.forEach(function (r) {
      if (deptF && r.dept !== deptF) return;
      // EXC-2 (#81): the Neon path's rule -- a row on an exception day for its
      // own department (all-department days for everyone) is left out.
      if (typeof exceptionDayFor_ === 'function' && exceptionDayFor_(r.date, r.dept)) return;
      if (r.date >= scope.from && r.date <= effTo) cur.push(r);
      else if (r.date >= pw.from && r.date <= pw.to) prior.push(r);
    });

    // kpis: scope sums + DISTINCT agent_name count (the SQL counts names,
    // not (agent, dept) pairs -- a crossover agent is one person).
    var kpis = dcSumKpis_(cur);
    var names = {};
    cur.forEach(function (r) { names[r.agent] = true; });
    kpis.agents = Object.keys(names).length;

    // agents: per-(agent, dept) rows (B-1), snake_case keys matching the
    // SQL aliases so directCallShapeAgent_ consumes them unchanged; ordered
    // ib_answered DESC then agent ASC like the SQL's ORDER BY.
    var byAgent = {};
    cur.forEach(function (r) {
      var key = r.agent + ' ' + r.dept;
      var a = byAgent[key] || (byAgent[key] = {
        agent: r.agent, dept: r.dept,
        ib_answered: 0, ib_missed_free: 0, ib_missed_busy: 0, ib_talk_sec: 0,
        ib_int_answered: 0, ib_ext_answered: 0,
        ob_total: 0, ob_connected: 0, ob_talk_sec: 0,
        ob_int_total: 0, ob_ext_total: 0,
        ib_int_missed_free: 0, ib_ext_missed_free: 0, ib_int_missed_busy: 0, ib_ext_missed_busy: 0,
        ob_int_connected: 0, ob_ext_connected: 0,
      });
      a.ib_answered += r.ibIntAnswered + r.ibExtAnswered;
      a.ib_missed_free += r.ibIntMissedFree + r.ibExtMissedFree;
      a.ib_missed_busy += r.ibIntMissedBusy + r.ibExtMissedBusy;
      a.ib_talk_sec += r.ibIntTalkSec + r.ibExtTalkSec;
      a.ib_int_answered += r.ibIntAnswered;
      a.ib_ext_answered += r.ibExtAnswered;
      a.ob_total += r.obIntTotal;           // DO-1: colleagues only
      a.ob_connected += r.obIntConnected;
      a.ob_talk_sec += r.obIntTalkSec;
      a.ob_ext_talk_sec = (a.ob_ext_talk_sec || 0) + r.obExtTalkSec;
      a.ob_int_total += r.obIntTotal;
      a.ob_ext_total += r.obExtTotal;
      a.ib_int_missed_free += r.ibIntMissedFree; a.ib_ext_missed_free += r.ibExtMissedFree;
      a.ib_int_missed_busy += r.ibIntMissedBusy; a.ib_ext_missed_busy += r.ibExtMissedBusy;
      a.ob_int_connected += r.obIntConnected; a.ob_ext_connected += r.obExtConnected;
    });
    var agents = Object.keys(byAgent).map(function (k2) { return byAgent[k2]; })
      .sort(function (a, b) {
        return (b.ib_answered - a.ib_answered)
            || (a.agent < b.agent ? -1 : (a.agent > b.agent ? 1 : 0));
      });

    // deptsPrior: per-dept prior aggregates (snake_case, the t2 shape).
    var byDept = {};
    prior.forEach(function (r) {
      var d = byDept[r.dept] || (byDept[r.dept] = {
        dept: r.dept, ib_answered: 0, ib_missed_free: 0, ib_missed_busy: 0, ob_total: 0,
      });
      d.ib_answered += r.ibIntAnswered + r.ibExtAnswered;
      d.ib_missed_free += r.ibIntMissedFree + r.ibExtMissedFree;
      d.ib_missed_busy += r.ibIntMissedBusy + r.ibExtMissedBusy;
      d.ob_total += r.obIntTotal;           // DO-1
    });

    var out = directCallShapePayload_(scope, {
      kpis: kpis,
      agents: agents,
      // The SQL's kpisPrior sub-select always returns the object (zero sums
      // over an empty window), never null -- mirror that.
      kpisPrior: dcSumKpis_(prior),
      deptsPrior: Object.keys(byDept).map(function (k3) { return byDept[k3]; }),
      coverageStart: res.coverageStart,
    });
    out.meta.fallbackSource = 'sheet';
    out.meta.to = effTo;
    directCallApplyVia_(out, null);   // DID-2: the sheet has no per-call `via` -- same shape, split unavailable
    return dcApplyCoverageMeta_(out, cov);
  } catch (e) {
    Logger.log('directCallSheetFallback_ failed (best-effort): '
               + (e && e.message ? e.message : e));
    empty.meta.available = false;
    return empty;
  }
}

// ── FO-261-16 (owner 2026-12-03): the Direct twin of the backfill's
// BEFORE / AFTER report (FO-261-15, NeonRead.gs::compareDqeBeforeAfter_). ──
//
// The bulk rebuild writes `Direct Call History` with skipNeon, so until
// backfillDirectCallToNeon() (cdr-import, #26) runs, Neon `direct_call_history`
// still holds each date's OLD figures. This compares the two -- the rebuilt
// sheet is AFTER (read by directCallSheetRows_, the report's own fallback
// reader), Neon is BEFORE -- and logs per date each department's direct-line
// figures before -> after, the (agent, department) rows added or dropped, and
// the largest per-agent changes. READ-ONLY, and meaningful only BEFORE that
// backfill: afterwards Neon matches the sheet and the before is gone. Stored
// figures are compared as they are -- exception days included.
var DC_BA_MAX_DAYS_ = 31;
var DC_BA_TOP_AGENTS_ = 5;
var DC_BA_FIELDS_ = ['ibIntAnswered', 'ibIntMissedFree', 'ibIntMissedBusy', 'ibIntTalkSec',
  'ibExtAnswered', 'ibExtMissedFree', 'ibExtMissedBusy', 'ibExtTalkSec',
  'obIntTotal', 'obIntConnected', 'obIntTalkSec', 'obExtTotal', 'obExtConnected', 'obExtTalkSec'];

/** PURE. The headline figures of a set of rows (the report's own groupings). */
function dcBaFigures_(rows) {
  var f = { rows: 0, answered: 0, missedFree: 0, missedBusy: 0, talkSec: 0, obColleague: 0, obOutside: 0 };
  (rows || []).forEach(function (r) {
    f.rows++;
    f.answered += (r.ibIntAnswered || 0) + (r.ibExtAnswered || 0);
    f.missedFree += (r.ibIntMissedFree || 0) + (r.ibExtMissedFree || 0);
    f.missedBusy += (r.ibIntMissedBusy || 0) + (r.ibExtMissedBusy || 0);
    f.talkSec += (r.ibIntTalkSec || 0) + (r.ibExtTalkSec || 0);
    f.obColleague += r.obIntTotal || 0;   // DO-1: the report's outbound is calls to colleagues
    f.obOutside += r.obExtTotal || 0;
  });
  return f;
}

/**
 * PURE. The per-date comparison. `before` = Neon rows, `after` = sheet rows,
 * both in directCallSheetRows_'s normalized shape. An (agent, department) row
 * is the unit (B-1: a person in two departments has a row in each); a
 * duplicate sums and is named. Returns [{ date, status, beforeRows, afterRows,
 * depts: [{dept, before, after}], added, dropped, top, agentsChanged,
 * duplicates }], oldest first.
 */
function dcBeforeAfterByDate_(before, after, topN) {
  var byDate = {};
  var bucket = function (rows, side) {
    (rows || []).forEach(function (r) {
      if (!r || !r.date) return;
      var e = byDate[r.date] || (byDate[r.date] = { before: [], after: [] });
      e[side].push(r);
    });
  };
  bucket(before, 'before');
  bucket(after, 'after');
  return Object.keys(byDate).sort().map(function (date) {
    var e = byDate[date];
    var keyed = { before: {}, after: {} }, dup = {};
    ['before', 'after'].forEach(function (side) {
      e[side].forEach(function (r) {
        var k = r.agent + ' (' + r.dept + ')';
        var cur = keyed[side][k];
        if (!cur) { keyed[side][k] = { agent: r.agent, dept: r.dept, rows: [r] }; return; }
        dup[k] = true;
        cur.rows.push(r);
      });
    });
    var keys = {};
    Object.keys(keyed.before).forEach(function (k) { keys[k] = true; });
    Object.keys(keyed.after).forEach(function (k) { keys[k] = true; });
    var added = [], dropped = [], changes = [], same = true;
    Object.keys(keys).sort().forEach(function (k) {
      var b = keyed.before[k], a = keyed.after[k];
      if (!b) added.push(k);
      if (!a) dropped.push(k);
      var fb = dcBaFigures_(b ? b.rows : []), fa = dcBaFigures_(a ? a.rows : []);
      // Every stored column counts toward "changed", not only the headline ones.
      var sum = function (x, f) { return (x ? x.rows : []).reduce(function (s, r) { return s + (r[f] || 0); }, 0); };
      var anyCol = DC_BA_FIELDS_.some(function (f) { return sum(b, f) !== sum(a, f); });
      if (!b || !a || anyCol) same = false;
      var d = { answered: fa.answered - fb.answered, missedFree: fa.missedFree - fb.missedFree,
                missedBusy: fa.missedBusy - fb.missedBusy, talkSec: fa.talkSec - fb.talkSec,
                obColleague: fa.obColleague - fb.obColleague, obOutside: fa.obOutside - fb.obOutside };
      var weight = Math.abs(d.answered) + Math.abs(d.missedFree) + Math.abs(d.missedBusy)
        + Math.abs(d.obColleague) + Math.abs(d.obOutside);
      if (weight || d.talkSec) changes.push({ key: k, d: d, weight: weight });
    });
    changes.sort(function (x, y) {
      return (y.weight - x.weight) || (Math.abs(y.d.talkSec) - Math.abs(x.d.talkSec)) || (x.key < y.key ? -1 : 1);
    });
    var deptRows = {};
    ['before', 'after'].forEach(function (side) {
      e[side].forEach(function (r) {
        var x = deptRows[r.dept] || (deptRows[r.dept] = { before: [], after: [] });
        x[side].push(r);
      });
    });
    var depts = Object.keys(deptRows).sort().map(function (dept) {
      return { dept: dept, before: dcBaFigures_(deptRows[dept].before), after: dcBaFigures_(deptRows[dept].after) };
    });
    var status = !e.before.length ? 'new' : (!e.after.length ? 'gone' : (same ? 'same' : 'changed'));
    return { date: date, status: status, beforeRows: e.before.length, afterRows: e.after.length,
             depts: depts, added: added, dropped: dropped, top: changes.slice(0, topN || DC_BA_TOP_AGENTS_),
             agentsChanged: changes.length, duplicates: Object.keys(dup).sort() };
  });
}

/** PURE. One department's line. The answer rate is the report's: busy misses out. */
function dcBaDeptLine_(x) {
  var b = x.before, a = x.after;
  var signed = function (n, asTime) {
    if (!n) return asTime ? '0:00:00' : '0';
    return (n > 0 ? '+' : '-') + (asTime ? formatSecondsHms_(Math.abs(n)) : String(Math.abs(n)));
  };
  var pair = function (label, bv, av, asTime) {
    var f = asTime ? formatSecondsHms_ : String;
    return label + ' ' + f(bv) + ' -> ' + f(av) + (av !== bv ? ' (' + signed(av - bv, asTime) + ')' : '');
  };
  var rate = function (f) { var r = directCallAnswerRate_(f.answered, f.missedFree); return r == null ? '--' : r.toFixed(1) + '%'; };
  return x.dept + ': ' + pair('answered', b.answered, a.answered) + ' | ' + pair('missed', b.missedFree, a.missedFree)
    + ' | ' + pair('missed while busy', b.missedBusy, a.missedBusy) + ' | ' + pair('talk', b.talkSec, a.talkSec, true)
    + ' | answer rate ' + rate(b) + ' -> ' + rate(a)
    + ' | ' + pair('calls to colleagues', b.obColleague, a.obColleague)
    + ' | ' + pair('calls to outside numbers', b.obOutside, a.obOutside)
    + (b.rows !== a.rows ? ' | agent rows ' + b.rows + ' -> ' + a.rows : '');
}

/**
 * Neon's `direct_call_history` rows for [from, to] in directCallSheetRows_'s
 * shape, or null when Neon is unreachable or the read fails.
 */
function dcNeonHistoryRows_(from, to) {
  var conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return null;
  try {
    var stmt = conn.createStatement();
    try { stmt.setQueryTimeout(60); } catch (eT) { /* best-effort bound */ }
    var rs = stmt.executeQuery("SELECT COALESCE(json_agg(json_build_object("
      + "'date', call_date::text, 'dept', department, 'agent', agent_name, "
      + "'ibIntAnswered', ib_int_answered, 'ibIntMissedFree', ib_int_missed_free, "
      + "'ibIntMissedBusy', ib_int_missed_busy, 'ibIntTalkSec', ib_int_talk_sec, "
      + "'ibExtAnswered', ib_ext_answered, 'ibExtMissedFree', ib_ext_missed_free, "
      + "'ibExtMissedBusy', ib_ext_missed_busy, 'ibExtTalkSec', ib_ext_talk_sec, "
      + "'obIntTotal', ob_int_total, 'obIntConnected', ob_int_connected, 'obIntTalkSec', ob_int_talk_sec, "
      + "'obExtTotal', ob_ext_total, 'obExtConnected', ob_ext_connected, 'obExtTalkSec', ob_ext_talk_sec"
      + ")), '[]')::text AS j FROM direct_call_history "
      + "WHERE call_date BETWEEN '" + from + "'::date AND '" + to + "'::date");
    var json = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'direct-before-after');
    rs.close(); stmt.close();
    if (json == null) return null;
    return JSON.parse(json).map(function (r) {
      var o = { date: String(r.date || ''), dept: String(r.dept || '').trim(), agent: String(r.agent || '').trim() };
      DC_BA_FIELDS_.forEach(function (f) { o[f] = Number(r[f]) || 0; });
      return o;
    });
  } catch (e) {
    Logger.log('dcNeonHistoryRows_: the Neon read failed: ' + (e && e.message ? e.message : e));
    return null;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}

/**
 * The report. Window from DIRECT_BEFORE_AFTER_FROM / DIRECT_BEFORE_AFTER_TO
 * (no default). Logs, and returns a structured verdict.
 */
function compareDirectBeforeAfter_() {
  var props = PropertiesService.getScriptProperties();
  var from = String(props.getProperty('DIRECT_BEFORE_AFTER_FROM') || '').trim();
  var to = String(props.getProperty('DIRECT_BEFORE_AFTER_TO') || '').trim();
  var verdict = function (o) {
    var v = { from: from, to: to, ok: false, dates: [], changed: 0, same: 0, newDates: 0, goneDates: 0, error: '' };
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) v[k] = o[k];
    return v;
  };
  Logger.log('=== Direct calls before/after (re-import backfill)  %s .. %s ===', from || '?', to || '?');
  Logger.log('BEFORE = Neon direct_call_history (the figures the Direct Calls report showed); AFTER = '
    + 'the rebuilt Direct Call History sheet. Run this AFTER the bulk rebuild and BEFORE '
    + 'backfillDirectCallToNeon() (cdr-import) -- that backfill overwrites Neon with the sheet, and '
    + 'then the before is gone. Read-only: nothing is written.');
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    Logger.log('Set the Script Properties DIRECT_BEFORE_AFTER_FROM and DIRECT_BEFORE_AFTER_TO to the '
      + 'rebuilt dates (YYYY-MM-DD, from <= to), then run again.');
    return verdict({ error: 'DIRECT_BEFORE_AFTER_FROM / _TO missing or invalid' });
  }
  var span = Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10))
    - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86400000) + 1;
  if (span > DC_BA_MAX_DAYS_) {
    Logger.log('The window is %s days; this report takes at most %s per run (one batch). '
      + 'Narrow DIRECT_BEFORE_AFTER_FROM / _TO and run once per batch.', span, DC_BA_MAX_DAYS_);
    return verdict({ error: 'window over ' + DC_BA_MAX_DAYS_ + ' days' });
  }
  var sheet = directCallSheetRows_(from, to);
  if (!sheet) {
    Logger.log('The Direct Call History sheet is missing or empty -- there is no AFTER to compare.');
    return verdict({ error: 'Direct Call History sheet missing or empty' });
  }
  var before = dcNeonHistoryRows_(from, to);
  if (!before) {
    Logger.log('Neon is unreachable, not configured on this project, or the read failed -- there is '
      + 'no BEFORE to compare. Nothing was concluded.');
    return verdict({ error: 'Neon unreachable -- no before' });
  }
  var dates = dcBeforeAfterByDate_(before, sheet.rows, DC_BA_TOP_AGENTS_);
  Logger.log('rows: before (Neon) %s | after (sheet) %s | dates with rows on either side: %s',
    before.length, sheet.rows.length, dates.length);
  var count = { changed: 0, same: 0, 'new': 0, gone: 0 };
  dates.forEach(function (x) {
    count[x.status]++;
    if (x.status === 'same') { Logger.log('%s  no change (%s rows)', x.date, x.afterRows); return; }
    if (x.status === 'new') {
      Logger.log('%s  NEW in the rebuild: %s sheet rows, none in Neon -- nothing to compare it with.',
        x.date, x.afterRows);
    } else if (x.status === 'gone') {
      Logger.log('%s  the rebuilt sheet has NO rows for this date; Neon still holds %s. Check the rebuild '
        + 'before the backfill -- it would not remove them.', x.date, x.beforeRows);
    } else {
      Logger.log('%s  CHANGED: rows %s -> %s; %s agent row(s) with different figures', x.date,
        x.beforeRows, x.afterRows, x.agentsChanged);
    }
    x.depts.forEach(function (dx) { Logger.log('   %s', dcBaDeptLine_(dx)); });
    if (x.added.length) Logger.log('   agent rows ADDED by the rebuild: %s', x.added.join(', '));
    if (x.dropped.length) Logger.log('   agent rows DROPPED by the rebuild: %s', x.dropped.join(', '));
    if (x.duplicates.length) {
      Logger.log('   DUPLICATE rows for one agent and department (summed here): %s', x.duplicates.join(', '));
    }
    if (x.status === 'changed' && x.top.length) {
      Logger.log('   largest per-agent changes:');
      x.top.forEach(function (c) {
        var s = function (n, t) {
          if (!n) return t ? '0:00:00' : '0';
          return (n > 0 ? '+' : '-') + (t ? formatSecondsHms_(Math.abs(n)) : String(Math.abs(n)));
        };
        Logger.log('     %s: answered %s, missed %s, missed while busy %s, talk %s, to colleagues %s, to outside %s',
          c.key, s(c.d.answered), s(c.d.missedFree), s(c.d.missedBusy), s(c.d.talkSec, true),
          s(c.d.obColleague), s(c.d.obOutside));
      });
    }
  });
  Logger.log('=== %s date(s) changed, %s unchanged, %s new, %s missing from the rebuild ===',
    count.changed, count.same, count['new'], count.gone);
  if (dates.length && !count.changed && !count['new'] && !count.gone) {
    Logger.log('Neon already matches the sheet on every date. Either the rebuild changed nothing here, '
      + 'or backfillDirectCallToNeon() has ALREADY run over these dates -- then the before is gone '
      + 'and this report cannot show it.');
  }
  return verdict({ ok: true, changed: count.changed, same: count.same, newDates: count['new'],
                   goneDates: count.gone,
                   dates: dates.map(function (x) {
                     return { date: x.date, status: x.status, beforeRows: x.beforeRows, afterRows: x.afterRows,
                              depts: x.depts, added: x.added, dropped: x.dropped, top: x.top };
                   }) });
}

/**
 * Editor-run wrapper (the picker hides `_` names). Set DIRECT_BEFORE_AFTER_FROM
 * / _TO to the rebuilt dates, run AFTER the bulk rebuild and BEFORE
 * backfillDirectCallToNeon() (cdr-import), read the Execution log. The window
 * is kept for a re-run (not self-cleared), like runDqeBeforeAfterReport.
 */
function runDirectBeforeAfterReport() {
  assertAdmin_();   // editor-run, but the bare name is RPC-reachable
  return compareDirectBeforeAfter_();
}

/**
 * BA-3 (owner 2026-12-04): BOTH before/after reports in one editor run, for
 * one backfill batch. Type the batch's first and last date into the two lines
 * below in the web editor, pick runBackfillBeforeAfter and Run: it stores the
 * window in all four Script Properties (DQE_ / DIRECT_BEFORE_AFTER_FROM / _TO
 * -- no other key is touched), then runs the DQE report
 * and the Direct report into the same Execution log. Left blank (as the repo
 * ships them, so a deploy resets them), it reuses the window already stored.
 * Run it AFTER the bulk rebuild and BEFORE backfillDQEHistoryUpsert() /
 * backfillDirectCallToNeon(); at most 31 days, as each report.
 */
var BACKFILL_BA_FROM = '';   // e.g. '2026-09-21'
var BACKFILL_BA_TO   = '';   // e.g. '2026-09-30'
function runBackfillBeforeAfter() {
  assertAdmin_();   // editor-run, but the bare name is RPC-reachable
  var from = String(BACKFILL_BA_FROM || '').trim();
  var to = String(BACKFILL_BA_TO || '').trim();
  if (from || to) {
    if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
      Logger.log('runBackfillBeforeAfter: BACKFILL_BA_FROM / BACKFILL_BA_TO must both be YYYY-MM-DD with '
        + 'from <= to (got "%s" / "%s"). Nothing was stored or run.', from, to);
      return { error: 'BACKFILL_BA_FROM / BACKFILL_BA_TO invalid', from: from, to: to };
    }
    var sp = PropertiesService.getScriptProperties();
    sp.setProperty('DQE_BEFORE_AFTER_FROM', from);    sp.setProperty('DQE_BEFORE_AFTER_TO', to);
    sp.setProperty('DIRECT_BEFORE_AFTER_FROM', from); sp.setProperty('DIRECT_BEFORE_AFTER_TO', to);
    Logger.log('runBackfillBeforeAfter: window %s .. %s stored for both reports.', from, to);
  } else {
    Logger.log('runBackfillBeforeAfter: no dates typed in -- using the windows already stored.');
  }
  return { dqe: compareDqeBeforeAfter_(), direct: compareDirectBeforeAfter_() };
}
