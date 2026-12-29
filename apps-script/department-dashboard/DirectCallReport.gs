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
 * AUTHORIZATION (Inbound-report model -- a per-dept gate):
 *   - RELEASED to managers 2026-12-14 (DRL-1, Operator State #98): what this
 *     returns is MANAGER-VISIBLE for their own department, so a field too
 *     sensitive for a manager must not be added here ungated.
 *     DIRECT_VETTING_GATE_ = true would re-hold it to admins; an admin can
 *     pause it for managers (#99).
 *   - Admins: department optional. Empty/absent = the company-wide view.
 *     A dept name = that dept's slice.
 *   - Managers: pinned to their own department(s).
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
const DIRECT_CALL_CACHE_KEY_PREFIX = 'directCall:v10';   // v10: CNH-1 a hand-over row the #104 repair has not reached reads `colleague`, and a direct-line number is listed only when proven a company line (`meta.lineNumbersWithheld`). v9: DID-4 each agent's direct-line numbers (`lineNumbers`). v8: RC-2 a call with no dial-in recorded is `unsplit`, never their line. v7: DID-2: their line vs a main line
const DIRECT_CALL_MAX_RANGE_DAYS = 366;

/**
 * Shared request gate: resolves the caller, validates from/to, resolves dept
 * scope. Returns { from, to, dept, companyView, user }. Mirrors
 * inboundResolveRequest_ (incl. the DRL-1 release switch).
 */
function directCallResolveRequest_(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  // A-1 (broad-scan 2026-09-17): ALLOWLIST, never a `role === 'none'`
  // denylist -- the agent role (fail-closed shape, departments:[]) is
  // neither 'none' nor 'manager', so a denylist let it fall through to the
  // admin-style dept branch below now that the vetting gate is released.
  assertManagerOrAdmin_(user);
  // DRL-1: the release switch (DIRECT_VETTING_GATE_, Operator State #98),
  // RELEASED 2026-12-14 on a clean ok parity. Set back to true, it re-holds
  // the report to admins; the per-dept manager path below is what managers
  // now reach.
  if (directVettingGated_() && user.role !== 'admin') {
    throw new Error('The Direct Calls report is admin-only while it is being vetted.');
  }
  // RP-1 (#99): the admin's "under construction" pause (after the release
  // switch: while that holds, a manager is refused for that reason first).
  if (typeof reportPausedFor_ === 'function' && reportPausedFor_('direct', user)) {
    throw new Error(reportPausedMessage_('direct'));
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
  // same request THREW on the Inbound resolver -- divergent behavior on
  // a released report.
  if (user.role === 'manager' && !user.allDepts) {
    // R-3: single-dept managers pinned; the allDepts manager takes the
    // admin-style branch (data breadth) -- mirrors inboundResolveRequest_.
    // Tier C: a multi-dept manager may pass ANY of their assigned depts; a
    // blank/ALL request defaults to their first.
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
      companyView: scope.companyView, available: true,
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
    if (!json) return directCallSheetFallback_(scope, empty, (typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('direct', null) : null);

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
    return directCallSheetFallback_(scope, empty, (conn && typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('direct', e) : null);   // SIG-8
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
      companyView: scope.companyView, available: true,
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
// Managers see it for their own department, like the report (#98).
var DIRECT_VIA_MAIN_LOOKBACK_DAYS = 120;
var DIRECT_VIA_CLASSES_ = ['line', 'main', 'colleague', 'unsplit'];

/** Best-effort. Rows { agent, dept, cls, outcome, num, n } or null when unreadable (`num`: the number a `line` call came in on, DID-4). */
function directCallViaRows_(conn, scope, from, to) {
  try {
    var labels = (typeof inboundDialInLabels_ === 'function') ? Object.keys(inboundDialInLabels_()) : [];
    var labelArr = labels.length
      ? 'ARRAY[' + labels.map(function (n) { return directCallSqlLit_(String(n).replace(/\D/g, '')); }).join(',') + ']::text[]'
      : 'ARRAY[]::text[]';
    var deptPred = scope.companyView ? '' : ' AND c.department = ' + directCallSqlLit_(scope.dept);
    var sql = "WITH m AS (SELECT DISTINCT to_jsonb(d)->>'dial_in' AS n FROM direct_calls d "
      + "WHERE to_jsonb(d)->>'via' = 'menu' AND COALESCE(to_jsonb(d)->>'dial_in', '') <> '' AND d.call_date >= '" + to + "'::date - " + DIRECT_VIA_MAIN_LOOKBACK_DAYS + '), '
      + 'k AS (SELECT c.agent_name, c.department, c.outcome, j.dial_in, c.other_hash AS oh, CASE '
      +   "WHEN j.via IS NULL THEN 'unsplit' WHEN j.via = 'colleague' THEN 'colleague' WHEN j.via = 'menu' THEN 'main' "
      +   "WHEN COALESCE(j.dial_in, '') = '' THEN 'unsplit' "   // RC-2: no dial-in recorded is unknown
      +   "WHEN j.dial_in = ANY(" + labelArr + ") OR j.dial_in IN (SELECT n FROM m) THEN 'main' ELSE 'line' END AS cls "
      +   "FROM direct_calls c CROSS JOIN LATERAL (SELECT to_jsonb(c)->>'via' AS via, to_jsonb(c)->>'dial_in' AS dial_in) j "
      +   "WHERE c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date"
      +   " AND c.direction = 'in' AND c.side = 'ext' AND c.in_window" + deptPred
      +   dcExcSql_(from, to, scope.companyView ? null : scope.dept) + ') '   // EXC-2
      + "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
      // DID-4: a direct-line row also names the number it came in on, so the
      // CSV can say which numbers it took for each person's direct line.
      + "SELECT agent_name AS agent, department AS dept, cls, outcome, CASE WHEN cls = 'line' THEN dial_in END AS num, "
      // CNH-1: the dial-in guard's proof for a `line` group -- its two extreme
      // party hashes. directCallGuardViaRows_ reads and removes them.
      + "min(oh) FILTER (WHERE cls = 'line') AS ph1, max(oh) FILTER (WHERE cls = 'line') AS ph2, "
      + 'count(*) AS n FROM k GROUP BY 1, 2, 3, 4, 5) t';
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery(sql);
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct');
    rs.close(); stmt.close();
    var parsed = j ? JSON.parse(j) : null;
    return Array.isArray(parsed) ? directCallGuardViaRows_(parsed) : null;
  } catch (e) {
    Logger.log('directCallViaRows_ skipped (DID-2): ' + (e && e.message ? e.message : e));
    return null;
  }
}

// ── DWC-1 (owner 2026-12-29): who called -- own department vs others ────────
//
// The owner's question: do people answer a direct call from their own
// department and let one from anywhere else ring? For each agent, the calls
// that rang their own line in the work window, split by who placed them:
//   own      -- a colleague who shares a roster department with the agent;
//   other    -- a colleague rostered only in other departments;
//   unlisted -- a colleague on no roster column, so their department is unknown
//               (counted and shown, never guessed into either side);
//   outside  -- an outside caller.
// The rate is the Direct report's own: answered / (answered + missed while
// free); a ring missed while already on another call is counted beside it.
//
// ADMIN-ONLY, on its own endpoint: getDirectCallReport's payload is cached and
// manager-visible, so this must never ride in it. No name of a caller, no
// number and no hash leaves here -- only departments and counts. The per-call
// list (`direct_calls`) is the only store that names the caller; it starts
// later than the per-day history and has no sheet copy, so meta says how many
// of the window's days it covers and an outage reads "unavailable", never 0.

var DIRECT_CALLER_GROUPS_ = ['own', 'other', 'unlisted', 'outside'];
// The headline compares only agents with at least this many answerable calls
// from EACH side, and calls the rates different past this many points.
var DIRECT_CALLER_MIN_CALLS_ = 5;
var DIRECT_CALLER_GAP_PTS_ = 10;

/** PURE. A zeroed { own, other, unlisted, outside } block. */
function dcCallerZero_() {
  var out = {};
  DIRECT_CALLER_GROUPS_.forEach(function (g) { out[g] = { answered: 0, missed: 0, busy: 0, rate: null }; });
  return out;
}

/** PURE. Which group a call from `caller` (side 'int' | 'ext') is for this agent. */
function dcCallerGroup_(side, caller, agentDepts, homesByName) {
  if (side === 'ext') return 'outside';
  var homes = (caller && Object.prototype.hasOwnProperty.call(homesByName, caller)) ? homesByName[caller] : null;
  if (!homes || !homes.length) return 'unlisted';
  return homes.some(function (d) { return agentDepts.indexOf(d) !== -1; }) ? 'own' : 'other';
}

/**
 * PURE. rows: [{ agent, dept, side, caller, outcome, n }]; homesByName:
 * { rosterName: [dept, ...] } (buildDeptsByAgent_, INV-04 exact). Returns
 * { agents: [{ agent, dept, own, other, unlisted, outside, otherDepts }],
 *   totals, compare: { agents, lower, minCalls, gapPts } }.
 */
function directCallerDeptsFold_(rows, homesByName) {
  homesByName = homesByName || {};
  var byKey = {}, totals = dcCallerZero_();
  var add = function (cell, outcome, n) {
    if (outcome === 'answered') cell.answered += n;
    else if (outcome === 'missed_busy') cell.busy += n;
    else cell.missed += n;
  };
  (rows || []).forEach(function (r) {
    var agent = String((r && r.agent) || '').trim(), dept = String((r && r.dept) || '').trim();
    var n = Number(r && r.n) || 0;
    if (!agent || !n) return;
    var key = JSON.stringify([agent, dept]);
    var a = byKey[key];
    if (!a) { a = byKey[key] = dcCallerZero_(); a.agent = agent; a.dept = dept; a.from = {}; }
    var mine = (Object.prototype.hasOwnProperty.call(homesByName, agent) ? homesByName[agent] : []).concat(dept ? [dept] : []);
    var caller = String((r && r.caller) || '').trim();
    var g = dcCallerGroup_(r.side, caller, mine, homesByName);
    add(a[g], r.outcome, n);
    add(totals[g], r.outcome, n);
    if (g === 'other') {
      var from = homesByName[caller].join(' / ');
      add(a.from[from] || (a.from[from] = { dept: from, answered: 0, missed: 0, busy: 0, rate: null }), r.outcome, n);
    }
  });
  var rate = function (c) { c.rate = directCallAnswerRate_(c.answered, c.missed); return c; };
  var compare = { agents: 0, lower: 0, minCalls: DIRECT_CALLER_MIN_CALLS_, gapPts: DIRECT_CALLER_GAP_PTS_ };
  var agents = Object.keys(byKey).map(function (k) {
    var a = byKey[k];
    DIRECT_CALLER_GROUPS_.forEach(function (g) { rate(a[g]); });
    a.otherDepts = Object.keys(a.from).map(function (d) { return rate(a.from[d]); }).sort(function (x, y) {
      return (y.answered + y.missed + y.busy) - (x.answered + x.missed + x.busy) || (x.dept < y.dept ? -1 : 1);
    });
    delete a.from;
    // Too few calls on either side says nothing either way.
    a.comparable = (a.own.answered + a.own.missed) >= DIRECT_CALLER_MIN_CALLS_
      && (a.other.answered + a.other.missed) >= DIRECT_CALLER_MIN_CALLS_;
    a.lower = a.comparable && a.own.rate - a.other.rate >= DIRECT_CALLER_GAP_PTS_;
    if (a.comparable) compare.agents++;
    if (a.lower) compare.lower++;
    return a;
  });
  DIRECT_CALLER_GROUPS_.forEach(function (g) { rate(totals[g]); });
  return { agents: agents, totals: totals, compare: compare };
}

/**
 * Public, ADMIN-ONLY: getDirectCallerDepts({ from, to, department }) for one
 * department's agents. NOT cached (it follows live roster edits, and its only
 * reader is one admin view). `from` / `to` are the window the Direct view is
 * showing (already clamped to the last imported date).
 */
function getDirectCallerDepts(req) {
  assertAdmin_();
  var scope = directCallResolveRequest_(req);
  if (!scope.dept) throw new Error('department is required.');
  var out = { meta: { from: scope.from, to: scope.to, department: scope.dept, available: false,
    days: 0, historyDays: 0, captureStart: null }, agents: [], totals: dcCallerZero_(),
    compare: { agents: 0, lower: 0, minCalls: DIRECT_CALLER_MIN_CALLS_, gapPts: DIRECT_CALLER_GAP_PTS_ } };
  var conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return out;
    var win = "c.call_date BETWEEN '" + scope.from + "'::date AND '" + scope.to + "'::date"
      + dcExcSql_(scope.from, scope.to, scope.dept);
    var sql = "SELECT json_build_object("
      + "'rows', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT c.agent_name AS agent, c.department AS dept, c.side, "
      +   "CASE WHEN c.side = 'int' THEN c.other_name END AS caller, c.outcome, count(*) AS n FROM direct_calls c "
      +   "WHERE c.direction = 'in' AND c.in_window AND c.department = " + directCallSqlLit_(scope.dept) + ' AND ' + win
      +   ' GROUP BY 1, 2, 3, 4, 5) t), '
      + "'days', (SELECT count(DISTINCT c.call_date) FROM direct_calls c WHERE " + win + '), '
      + "'historyDays', (SELECT count(DISTINCT c.call_date) FROM direct_call_history c WHERE " + win + '), '
      + "'captureStart', (SELECT to_char(min(c.call_date), 'YYYY-MM-DD') FROM direct_calls c)"
      + ')::text AS j';
    var stmt = conn.createStatement();
    try { stmt.setQueryTimeout(30); } catch (eT) { /* best-effort bound */ }
    var rs = stmt.executeQuery(sql);
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct');
    rs.close(); stmt.close();
    var o = j ? JSON.parse(j) : null;
    if (!o) return out;
    var folded = directCallerDeptsFold_(o.rows || [], buildDeptsByAgent_());
    out.agents = folded.agents; out.totals = folded.totals; out.compare = folded.compare;
    out.meta.available = true;
    out.meta.days = Number(o.days) || 0;
    out.meta.historyDays = Number(o.historyDays) || 0;
    out.meta.captureStart = o.captureStart || null;
  } catch (e) {
    Logger.log('getDirectCallerDepts: ' + (e && e.message ? e.message : e));
  } finally {
    if (conn) { try { conn.close(); } catch (e2) {} }
  }
  return out;
}

/**
 * CNH-1 (cycle 262 Batch 2, scan F3). A `line` group's number is judged by the
 * repair's own proof before anything reads it (Util.gs::dialInVerdict_), one
 * verdict per NUMBER across all its groups -- proven a company line by any
 * group wins, then proven the party's own number, then unknown:
 *   party   -- a hand-over the #104 repair has not reached: the rows read
 *              `colleague` (what the repair stores) and carry no number;
 *   unknown -- still counted `their direct line`, but the number is withheld
 *              (`withheld` on the returned array counts those numbers).
 * The proof hashes are removed from every row. PURE apart from the guard's reads.
 */
function directCallGuardViaRows_(rows) {
  if (!Array.isArray(rows)) return rows;
  var rank = { line: 3, party: 2, unknown: 1, none: 0 };
  var verdict = {};
  var digitsOf = function (r) { return String(r.num == null ? '' : r.num).replace(/\D/g, ''); };
  rows.forEach(function (r) {
    if (r.cls !== 'line') return;
    var d = digitsOf(r);
    if (!d) return;
    var v = dialInVerdict_(d, [r.ph1, r.ph2]);
    if (!verdict[d] || rank[v] > rank[verdict[d]]) verdict[d] = v;
  });
  var withheld = {};
  rows.forEach(function (r) {
    delete r.ph1; delete r.ph2;
    if (r.cls !== 'line') return;
    var d = digitsOf(r);
    if (!d) return;
    if (verdict[d] === 'party') { r.cls = 'colleague'; r.num = null; }
    else if (verdict[d] !== 'line') { r.num = null; withheld[d] = true; }
  });
  rows.withheld = Object.keys(withheld).length;
  return rows;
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
 * leave every `via` null. DID-4: each agent also gets `lineNumbers` -- the
 * numbers its "their direct line" calls came in on, [{ number, calls }],
 * busiest first (null with `via`). These are company lines, never a caller's
 * number (INV-62).
 */
function directCallApplyVia_(payload, rows) {
  if (!payload) return payload;
  payload.meta = payload.meta || {};
  if (!rows) {
    payload.meta.viaAvailable = false;
    if (payload.kpis) payload.kpis.via = null;
    (payload.agents || []).forEach(function (a) { a.via = null; a.lineNumbers = null; });
    return payload;
  }
  var key = { answered: 'answered', missed_free: 'missedFree', missed_busy: 'missedBusy' };
  var total = directCallViaEmpty_();
  var byAgent = {};
  var numsByAgent = {};
  rows.forEach(function (r) {
    var cls = DIRECT_VIA_CLASSES_.indexOf(r.cls) >= 0 ? r.cls : 'unsplit';
    var f = key[r.outcome];
    if (!f) return;
    var n = Number(r.n) || 0;
    total[cls][f] += n;
    var ak = String(r.agent || '') + '|' + String(r.dept || '');
    (byAgent[ak] = byAgent[ak] || directCallViaEmpty_())[cls][f] += n;
    var num = cls === 'line' ? String(r.num == null ? '' : r.num).replace(/\D/g, '') : '';
    if (num) { var m = numsByAgent[ak] = numsByAgent[ak] || {}; m[num] = (m[num] || 0) + n; }
  });
  payload.meta.viaAvailable = true;
  // CNH-1: how many direct-line numbers are counted but not listed because
  // nothing proves them a company line (0 in the ordinary case).
  payload.meta.lineNumbersWithheld = Number(rows.withheld) || 0;
  if (payload.kpis) payload.kpis.via = total;
  (payload.agents || []).forEach(function (a) {
    a.via = byAgent[a.agent + '|' + a.dept] || directCallViaEmpty_();
    var m = numsByAgent[a.agent + '|' + a.dept] || {};
    a.lineNumbers = Object.keys(m).map(function (k) { return { number: k, calls: m[k] }; })
      .sort(function (x, y) { return (y.calls - x.calls) || (x.number < y.number ? -1 : x.number > y.number ? 1 : 0); });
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
function directCallSheetFallback_(scope, empty, why) {   // why (SIG-8): 'timeout' | 'error' when Neon was reached
  try {
    var pw0 = computePriorWindow_(scope.from, scope.to);
    var res = directCallSheetRows_(pw0.from, scope.to);   // one read covers both windows (a clamp only narrows them)
    if (!res) { empty.meta.available = false; return empty; }
    // D1: the SAME coverage rule as the Neon path, from the sheet's dates.
    var cov = dcCoverage_(scope, res.maxDate || null, res.present || {}, dcHolidayFn_(scope));
    if (cov.noData) { var e0 = dcApplyCoverageMeta_(empty, cov); e0.meta.fallbackSource = 'sheet'; if (why) e0.meta.fallbackReason = why; return e0; }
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
    if (why) out.meta.fallbackReason = why;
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
    try { stmt.setQueryTimeout(30); } catch (eT) { /* best-effort bound */ }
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
  logPlain_('=== Direct calls before/after (re-import backfill)  %s .. %s ===', from || '?', to || '?');
  logPlain_('BEFORE = Neon direct_call_history (the figures the Direct Calls report showed); AFTER = '
    + 'the rebuilt Direct Call History sheet. Run this AFTER the bulk rebuild and BEFORE '
    + 'backfillDirectCallToNeon() (cdr-import) -- that backfill overwrites Neon with the sheet, and '
    + 'then the before is gone. Read-only: nothing is written.');
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    logPlain_('Set the Script Properties DIRECT_BEFORE_AFTER_FROM and DIRECT_BEFORE_AFTER_TO to the '
      + 'rebuilt dates (YYYY-MM-DD, from <= to), then run again.');
    return verdict({ error: 'DIRECT_BEFORE_AFTER_FROM / _TO missing or invalid' });
  }
  var span = Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10))
    - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86400000) + 1;
  if (span > DC_BA_MAX_DAYS_) {
    logPlain_('The window is %s days; this report takes at most %s per run (one batch). '
      + 'Narrow DIRECT_BEFORE_AFTER_FROM / _TO and run once per batch.', span, DC_BA_MAX_DAYS_);
    return verdict({ error: 'window over ' + DC_BA_MAX_DAYS_ + ' days' });
  }
  var sheet = directCallSheetRows_(from, to);
  if (!sheet) {
    logPlain_('The Direct Call History sheet is missing or empty -- there is no AFTER to compare.');
    return verdict({ error: 'Direct Call History sheet missing or empty' });
  }
  var before = dcNeonHistoryRows_(from, to);
  if (!before) {
    logPlain_('Neon is unreachable, not configured on this project, or the read failed -- there is '
      + 'no BEFORE to compare. Nothing was concluded.');
    return verdict({ error: 'Neon unreachable -- no before' });
  }
  var dates = dcBeforeAfterByDate_(before, sheet.rows, DC_BA_TOP_AGENTS_);
  logPlain_('rows: before (Neon) %s | after (sheet) %s | dates with rows on either side: %s',
    before.length, sheet.rows.length, dates.length);
  var count = { changed: 0, same: 0, 'new': 0, gone: 0 };
  dates.forEach(function (x) {
    count[x.status]++;
    if (x.status === 'same') { logPlain_('%s  no change (%s rows)', x.date, x.afterRows); return; }
    if (x.status === 'new') {
      logPlain_('%s  NEW in the rebuild: %s sheet rows, none in Neon -- nothing to compare it with.',
        x.date, x.afterRows);
    } else if (x.status === 'gone') {
      logPlain_('%s  the rebuilt sheet has NO rows for this date; Neon still holds %s. Check the rebuild '
        + 'before the backfill -- it would not remove them.', x.date, x.beforeRows);
    } else {
      logPlain_('%s  CHANGED: rows %s -> %s; %s agent row(s) with different figures', x.date,
        x.beforeRows, x.afterRows, x.agentsChanged);
    }
    x.depts.forEach(function (dx) { logPlain_('   %s', dcBaDeptLine_(dx)); });
    if (x.added.length) logPlain_('   agent rows ADDED by the rebuild: %s', x.added.join(', '));
    if (x.dropped.length) logPlain_('   agent rows DROPPED by the rebuild: %s', x.dropped.join(', '));
    if (x.duplicates.length) {
      logPlain_('   DUPLICATE rows for one agent and department (summed here): %s', x.duplicates.join(', '));
    }
    if (x.status === 'changed' && x.top.length) {
      logPlain_('   largest per-agent changes:');
      x.top.forEach(function (c) {
        var s = function (n, t) {
          if (!n) return t ? '0:00:00' : '0';
          return (n > 0 ? '+' : '-') + (t ? formatSecondsHms_(Math.abs(n)) : String(Math.abs(n)));
        };
        logPlain_('     %s: answered %s, missed %s, missed while busy %s, talk %s, to colleagues %s, to outside %s',
          c.key, s(c.d.answered), s(c.d.missedFree), s(c.d.missedBusy), s(c.d.talkSec, true),
          s(c.d.obColleague), s(c.d.obOutside));
      });
    }
  });
  logPlain_('=== %s date(s) changed, %s unchanged, %s new, %s missing from the rebuild ===',
    count.changed, count.same, count['new'], count.gone);
  if (dates.length && !count.changed && !count['new'] && !count.gone) {
    logPlain_('Neon already matches the sheet on every date. Either the rebuild changed nothing here, '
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

// ── DRL-1: the release switch + the vetting instrument ─────────────────────
//
// Owner 2026-12-10: the Direct Calls data goes to managers (their own
// department) once vetted -- the report payload behind My Department's Direct
// view and the Team Direct Calls panel, the their-line / main-line split, and
// the agent panel's per-call Direct tab. The Overview tile's direct-line row
// is NOT part of it (personalizeOverview_ keeps stripping it, OVD-1).
//
// The SERVER gates read this one switch (directCallResolveRequest_ and
// getAgentDay's per-call list). Releasing is ONE commit: flip it to false AND
// un-hide the client surfaces (the Direct button, #dept-team-direct,
// tdcActive_, the agent panel's showDirect) -- cross-file-pins fails on either
// half alone ("DRL-1: ... released TOGETHER"). Flip it only on a clean
// runDirectVettingCheck (Operator State #98).
var DIRECT_VETTING_GATE_ = false;  // RELEASED 2026-12-14 on a clean ok parity (Operator State #98)

/** True while the Direct Calls data is admin-only. */
function directVettingGated_() {
  return DIRECT_VETTING_GATE_ !== false;
}

// What runDirectVettingCheck checks, over one window (default: the 14 days
// ending yesterday; at most DC_BA_MAX_DAYS_):
//   A. the Direct Call History SHEET (the primary) equals Neon
//      `direct_call_history` (the mirror the report reads), every figure of
//      every (date, department, agent) row;
//   B. Neon `direct_call_history` equals a RECOUNT from the per-call rows in
//      Neon `direct_calls` (in-window calls, grouped the way the build counts
//      them) -- the per-call list the agent panel shows must add up to the
//      totals the report shows;
//   C. the REPORT itself (computeDirectCallReport_, live Neon, exception days
//      included like the stored rows) equals the stored totals, and its
//      their-line / main-line split adds up to its outside-call figures;
//   D. the busy carve-out is consistent per call: a ring counted "missed
//      while free" never names a call the person was busy with. Samples of
//      busy / free / answered rings are logged with their call ids, to check
//      by eye against Raw Data or the agent panel's Direct tab.
// Read-only (no data writes, no caches); stamps DIRECT_VETTING_LAST /
// _LAST_RESULT for the Health page's Release readiness row. Verdicts: 'ok
// parity ...' (release on this only), 'MISMATCH ...', 'INCONCLUSIVE ...' (no
// calls, or dates without per-call rows -- never a pass), 'FAILED ...'.
var DC_VET_SAMPLE_DEFAULT_ = 6;
var DC_VET_LINES_MAX_ = 20;
// Talk is summed per call, rounded per call in `direct_calls`: allow half a
// second per counted call before calling a talk difference a mismatch.
var DC_VET_TALK_COUNT_ = {
  ibIntTalkSec: 'ibIntAnswered', ibExtTalkSec: 'ibExtAnswered',
  obIntTalkSec: 'obIntTotal', obExtTalkSec: 'obExtTotal',
};

/** PURE. (date|dept|agent) -> summed figures. Duplicate keys are summed. */
function dcVetIndex_(rows) {
  var idx = {};
  (rows || []).forEach(function (r) {
    var k = r.date + '|' + r.dept + '|' + r.agent;
    var o = idx[k];
    if (!o) { o = idx[k] = {}; DC_BA_FIELDS_.forEach(function (f) { o[f] = 0; }); }
    DC_BA_FIELDS_.forEach(function (f) { o[f] += Number(r[f]) || 0; });
  });
  return idx;
}

/**
 * PURE. Every (row, figure) where two indexes disagree. A row missing on one
 * side counts as zeros there (a row with no calls is never written). `onlyDate`
 * (optional) limits the comparison to those dates.
 */
function dcVetDiff_(a, b, aName, bName, onlyDate) {
  var keys = {};
  Object.keys(a).forEach(function (k) { keys[k] = true; });
  Object.keys(b).forEach(function (k) { keys[k] = true; });
  var out = [];
  Object.keys(keys).sort().forEach(function (k) {
    if (onlyDate && !onlyDate[k.split('|')[0]]) return;
    var x = a[k] || {}, y = b[k] || {};
    DC_BA_FIELDS_.forEach(function (f) {
      var xv = Number(x[f]) || 0, yv = Number(y[f]) || 0;
      if (xv === yv) return;
      var cf = DC_VET_TALK_COUNT_[f];
      if (cf && Math.abs(xv - yv) <= Math.max(Number(x[cf]) || 0, Number(y[cf]) || 0) * 0.5 + 0.5) return;
      out.push(k.replace(/\|/g, ' / ') + ': ' + f + ' ' + aName + '=' + xv + ' ' + bName + '=' + yv);
    });
  });
  return out;
}

/** PURE. The report-level totals of a set of stored rows (the report's own sums). */
function dcVetKpisFromRows_(rows) {
  var k = { ibAnswered: 0, ibMissedFree: 0, ibMissedBusy: 0, ibTalkSec: 0,
            ibExtAnswered: 0, ibExtMissedFree: 0, ibExtMissedBusy: 0,
            obIntTotal: 0, obExtTotal: 0, obIntConnected: 0, obExtConnected: 0 };
  (rows || []).forEach(function (r) {
    k.ibAnswered += (Number(r.ibIntAnswered) || 0) + (Number(r.ibExtAnswered) || 0);
    k.ibMissedFree += (Number(r.ibIntMissedFree) || 0) + (Number(r.ibExtMissedFree) || 0);
    k.ibMissedBusy += (Number(r.ibIntMissedBusy) || 0) + (Number(r.ibExtMissedBusy) || 0);
    k.ibTalkSec += (Number(r.ibIntTalkSec) || 0) + (Number(r.ibExtTalkSec) || 0);
    k.ibExtAnswered += Number(r.ibExtAnswered) || 0;
    k.ibExtMissedFree += Number(r.ibExtMissedFree) || 0;
    k.ibExtMissedBusy += Number(r.ibExtMissedBusy) || 0;
    k.obIntTotal += Number(r.obIntTotal) || 0;
    k.obExtTotal += Number(r.obExtTotal) || 0;
    k.obIntConnected += Number(r.obIntConnected) || 0;
    k.obExtConnected += Number(r.obExtConnected) || 0;
  });
  return k;
}

/**
 * PURE. The verdict from everything the run collected:
 *   { label, sheetRows, neonRows, recountRows, perCallDates (iso -> true),
 *     report: { kpis, to } | null, freeWithBusy, busyNoWith }
 * Returns { result, legs: { sheetNeon, neonRecount, report, via }, missingPerCall, totals }.
 */
function dcVettingVerdict_(x) {
  var label = x.label || '';
  var neon = dcVetIndex_(x.neonRows);
  var totals = dcVetKpisFromRows_(x.neonRows);
  var calls = totals.ibAnswered + totals.ibMissedFree + totals.ibMissedBusy + totals.obIntTotal + totals.obExtTotal;
  var legs = { sheetNeon: [], neonRecount: [], report: [], via: [] };
  legs.sheetNeon = dcVetDiff_(dcVetIndex_(x.sheetRows), neon, 'sheet', 'neon');

  // B: only dates that HAVE per-call rows can be recounted; a date with calls
  // and no per-call rows is listed, never silently passed.
  var perCall = x.perCallDates || {};
  var missingPerCall = {};
  (x.neonRows || []).forEach(function (r) {
    var n = 0;
    DC_BA_FIELDS_.forEach(function (f) { if (!/TalkSec$/.test(f)) n += Number(r[f]) || 0; });
    if (n > 0 && !perCall[r.date]) missingPerCall[r.date] = true;
  });
  legs.neonRecount = dcVetDiff_(neon, dcVetIndex_(x.recountRows), 'neon', 'per-call', perCall);

  // C: the report path, over the window the report actually covered.
  if (x.report && x.report.kpis) {
    var rTo = x.report.to || null;
    var expect = dcVetKpisFromRows_((x.neonRows || []).filter(function (r) { return !rTo || r.date <= rTo; }));
    var rk = x.report.kpis;
    var sp = rk.split || {};
    var side = function (f, k) { return Number(sp[f] && sp[f][k]) || 0; };
    var got = {
      ibAnswered: rk.ibAnswered, ibMissedFree: rk.ibMissedFree, ibMissedBusy: rk.ibMissedBusy, ibTalkSec: rk.ibTalkSec,
      ibExtAnswered: side('ibAnswered', 'ext'), ibExtMissedFree: side('ibMissedFree', 'ext'),
      ibExtMissedBusy: side('ibMissedBusy', 'ext'),
      obIntTotal: side('obTotal', 'int'), obExtTotal: side('obTotal', 'ext'),
      obIntConnected: side('obConnected', 'int'), obExtConnected: side('obConnected', 'ext'),
    };
    Object.keys(expect).forEach(function (f) {
      if ((Number(got[f]) || 0) !== expect[f]) legs.report.push('report ' + f + '=' + (Number(got[f]) || 0) + ' stored=' + expect[f]);
    });
    if (rk.via) {
      [['answered', 'ibExtAnswered'], ['missedFree', 'ibExtMissedFree'], ['missedBusy', 'ibExtMissedBusy']].forEach(function (p) {
        var s = 0;
        DIRECT_VIA_CLASSES_.forEach(function (c) { s += Number(rk.via[c] && rk.via[c][p[0]]) || 0; });
        if (s !== got[p[1]]) legs.via.push('split ' + p[0] + ' ' + s + ' vs outside ' + p[0] + ' ' + got[p[1]]);
      });
    } else {
      legs.via.push('the their-line / main-line split could not be read');
    }
  } else {
    legs.report.push('no report payload');
  }
  if (Number(x.freeWithBusy) > 0) {
    legs.neonRecount.push(x.freeWithBusy + ' ring(s) counted missed while FREE name a call the person was busy with');
  }

  var out = { legs: legs, missingPerCall: Object.keys(missingPerCall).sort(), totals: totals, calls: calls };
  var bad = [];
  if (legs.sheetNeon.length) bad.push('sheet vs Neon ' + legs.sheetNeon.length);
  if (legs.neonRecount.length) bad.push('Neon vs per-call recount ' + legs.neonRecount.length);
  if (legs.report.length) bad.push('report vs stored ' + legs.report.length);
  if (legs.via.length && rkViaReadable_(x)) bad.push('split vs outside calls ' + legs.via.length);
  if (calls === 0) {
    out.result = 'INCONCLUSIVE (no direct calls in range -- widen DIRECT_VETTING_FROM/_TO; never release on this) ' + label;
  } else if (bad.length) {
    out.result = 'MISMATCH ' + bad.join('; ') + ' (' + label + ') -- do NOT release; the log lists each difference.';
  } else if (!rkViaReadable_(x)) {
    out.result = 'INCONCLUSIVE (the their-line / main-line split could not be read -- check Neon, re-run) ' + label;
  } else if (out.missingPerCall.length) {
    out.result = 'INCONCLUSIVE (no per-call rows for ' + out.missingPerCall.length + ' date(s) with calls: '
      + out.missingPerCall.slice(0, 5).join(', ') + (out.missingPerCall.length > 5 ? ', ...' : '')
      + ' -- re-import them (Operator State #56) or narrow the window) ' + label;
  } else {
    out.result = 'ok parity: ' + Object.keys(neon).length + ' agent-days, sheet = Neon = per-call recount = report; '
      + 'answered ' + totals.ibAnswered + ', missed while free ' + totals.ibMissedFree
      + ', missed while busy ' + totals.ibMissedBusy + ', calls out ' + (totals.obIntTotal + totals.obExtTotal) + ' ' + label;
  }
  return out;
}

/** PURE helper of dcVettingVerdict_: did the report carry a readable split? */
function rkViaReadable_(x) {
  return !!(x && x.report && x.report.kpis && x.report.kpis.via);
}

/** Recount + per-call dates + busy checks from `direct_calls`, ONE query. Null on failure. */
function dcVetPerCall_(conn, from, to, dept) {
  var deptPred = dept ? ' AND c.department = ' + directCallSqlLit_(dept) : '';
  var dr = "c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date" + deptPred;
  var cnt = function (dir, side, outcome) {
    return "sum(CASE WHEN c.direction = '" + dir + "' AND c.side = '" + side + "'"
      + (outcome ? " AND c.outcome = '" + outcome + "'" : '') + ' THEN 1 ELSE 0 END)';
  };
  var talk = function (dir, side, outcome) {
    return "sum(CASE WHEN c.direction = '" + dir + "' AND c.side = '" + side + "'"
      + (outcome ? " AND c.outcome = '" + outcome + "'" : '') + ' THEN COALESCE(c.talk_sec, 0) ELSE 0 END)';
  };
  var sel = [];
  ['int', 'ext'].forEach(function (s) {
    sel.push(cnt('in', s, 'answered') + ' AS ib_' + s + '_answered');
    sel.push(cnt('in', s, 'missed_free') + ' AS ib_' + s + '_missed_free');
    sel.push(cnt('in', s, 'missed_busy') + ' AS ib_' + s + '_missed_busy');
    sel.push(talk('in', s, 'answered') + ' AS ib_' + s + '_talk_sec');
    sel.push(cnt('out', s, null) + ' AS ob_' + s + '_total');
    sel.push(cnt('out', s, 'connected') + ' AS ob_' + s + '_connected');
    sel.push(talk('out', s, null) + ' AS ob_' + s + '_talk_sec');
  });
  var sql = "SELECT json_build_object("
    + "'rows', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT c.call_date::text AS date, c.department AS dept, "
    +   'c.agent_name AS agent, ' + sel.join(', ') + ' FROM direct_calls c WHERE c.in_window AND ' + dr
    +   ' GROUP BY 1, 2, 3) t), '
    + "'dates', (SELECT COALESCE(json_agg(DISTINCT c.call_date::text), '[]') FROM direct_calls c WHERE " + dr + "), "
    + "'freeWithBusy', (SELECT count(*) FROM direct_calls c WHERE c.in_window AND c.direction = 'in' "
    +   "AND c.outcome = 'missed_free' AND COALESCE(to_jsonb(c)->>'busy_with', '') <> '' AND " + dr + "), "
    + "'busyNoWith', (SELECT count(*) FROM direct_calls c WHERE c.in_window AND c.direction = 'in' "
    +   "AND c.outcome = 'missed_busy' AND COALESCE(to_jsonb(c)->>'busy_with', '') = '' AND " + dr + ')'
    + ')::text AS j';
  try {
    var stmt = conn.createStatement();
    try { stmt.setQueryTimeout(30); } catch (eT) { /* best-effort bound */ }
    var rs = stmt.executeQuery(sql);
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct-vetting');
    rs.close(); stmt.close();
    if (!j) return null;
    var o = JSON.parse(j);
    var map = {
      ib_int_answered: 'ibIntAnswered', ib_int_missed_free: 'ibIntMissedFree', ib_int_missed_busy: 'ibIntMissedBusy',
      ib_int_talk_sec: 'ibIntTalkSec', ib_ext_answered: 'ibExtAnswered', ib_ext_missed_free: 'ibExtMissedFree',
      ib_ext_missed_busy: 'ibExtMissedBusy', ib_ext_talk_sec: 'ibExtTalkSec', ob_int_total: 'obIntTotal',
      ob_int_connected: 'obIntConnected', ob_int_talk_sec: 'obIntTalkSec', ob_ext_total: 'obExtTotal',
      ob_ext_connected: 'obExtConnected', ob_ext_talk_sec: 'obExtTalkSec',
    };
    var dates = {};
    (o.dates || []).forEach(function (d) { dates[String(d)] = true; });
    return {
      rows: (o.rows || []).map(function (r) {
        var out = { date: String(r.date || ''), dept: String(r.dept || '').trim(), agent: String(r.agent || '').trim() };
        Object.keys(map).forEach(function (k) { out[map[k]] = Number(r[k]) || 0; });
        return out;
      }),
      dates: dates,
      freeWithBusy: Number(o.freeWithBusy) || 0,
      busyNoWith: Number(o.busyNoWith) || 0,
    };
  } catch (e) {
    Logger.log('dcVetPerCall_: the per-call read failed: ' + (e && e.message ? e.message : e));
    return null;
  }
}

/** Sample rings to check by eye: call ids, never a caller's number or hash. */
function dcVetSamples_(conn, from, to, dept, n) {
  var deptPred = dept ? ' AND c.department = ' + directCallSqlLit_(dept) : '';
  var one = function (outcome) {
    return "(SELECT COALESCE(json_agg(t), '[]') FROM (SELECT c.call_date::text AS date, c.call_id AS id, "
      + 'c.agent_name AS agent, c.department AS dept, c.side, c.call_start AS start, c.ring_sec AS ring, '
      + "c.talk_sec AS talk, to_jsonb(c)->>'busy_with' AS busy_with FROM direct_calls c WHERE c.in_window "
      + "AND c.direction = 'in' AND c.outcome = '" + outcome + "' AND c.call_date BETWEEN '" + from + "'::date AND '"
      + to + "'::date" + deptPred + ' ORDER BY c.call_date DESC, c.call_start DESC NULLS LAST LIMIT ' + n + ') t)';
  };
  try {
    var stmt = conn.createStatement();
    var rs = stmt.executeQuery("SELECT json_build_object('busy', " + one('missed_busy') + ", 'free', "
      + one('missed_free') + ", 'answered', " + one('answered') + ')::text AS j');
    var j = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct-vetting');
    rs.close(); stmt.close();
    return j ? JSON.parse(j) : null;
  } catch (e) {
    Logger.log('dcVetSamples_: the sample read failed: ' + (e && e.message ? e.message : e));
    return null;
  }
}

/**
 * Editor-run (admin, read-only). Set DIRECT_VETTING_FROM / _TO (optional;
 * default the 14 days ending yesterday), DIRECT_VETTING_DEPT ('' = every
 * department), DIRECT_VETTING_SAMPLE (default 6), run, read the Execution log.
 * Release ONLY on 'ok parity' (Operator State #98). A clean run clears its
 * window properties; any other verdict keeps them for the re-run.
 */
function runDirectVettingCheck() {
  assertAdmin_();
  var out;
  try { out = directVettingCheckRun_(); }
  catch (e) { releaseRecordOutcome_('DIRECT_VETTING_LAST', 'DIRECT_VETTING_LAST_RESULT', 'ERROR: ' + ((e && e.message) ? e.message : String(e))); throw e; }
  releaseRecordOutcome_('DIRECT_VETTING_LAST', 'DIRECT_VETTING_LAST_RESULT', (out && out.result) || 'no verdict');
  return out;
}

function directVettingCheckRun_() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var msDay = 24 * 3600 * 1000;
  var iso = function (d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); };
  var to = String(props.getProperty('DIRECT_VETTING_TO') || iso(new Date(Date.now() - msDay))).trim();
  var from = String(props.getProperty('DIRECT_VETTING_FROM')
    || iso(new Date(new Date(to + 'T12:00:00Z').getTime() - 13 * msDay))).trim();
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    throw new Error('DIRECT_VETTING_FROM/_TO must be YYYY-MM-DD with from <= to (got ' + from + ' .. ' + to + ').');
  }
  var span = Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10))
    - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / msDay) + 1;
  if (span > DC_BA_MAX_DAYS_) {
    throw new Error('The window is ' + span + ' days; this check takes at most ' + DC_BA_MAX_DAYS_ + ' per run.');
  }
  var dept = String(props.getProperty('DIRECT_VETTING_DEPT') || '').trim();
  if (dept && getAllDepartments_().indexOf(dept) === -1) throw new Error('Unknown department: ' + dept);
  var sampleN = Math.max(1, Math.min(25, Number(props.getProperty('DIRECT_VETTING_SAMPLE')) || DC_VET_SAMPLE_DEFAULT_));
  var label = from + '..' + to + (dept ? (' dept=' + dept) : ' (all departments)');
  var mine = function (r) { return !dept || r.dept === dept; };
  logPlain_('=== runDirectVettingCheck %s ===', label);

  var sheet = directCallSheetRows_(from, to);
  if (!sheet) return logStatusReturn_({ result: 'FAILED (the Direct Call History sheet is missing or empty) ' + label });
  var neonRows = dcNeonHistoryRows_(from, to);
  if (!neonRows) return logStatusReturn_({ result: 'FAILED (Neon unreachable -- direct_call_history could not be read) ' + label });

  // C first: the report path on LIVE Neon, exception days included (the
  // stored rows hold them), never a sheet-served payload.
  var report;
  var hadInclude = (typeof exceptionIncludeOn_ === 'function') ? exceptionIncludeOn_() : false;
  try {
    if (typeof EXCEPTION_INCLUDE_MEMO_ !== 'undefined') EXCEPTION_INCLUDE_MEMO_ = true;
    DIRECT_VIA_READ_FAILED_ = false;
    report = computeDirectCallReport_({ from: from, to: to, dept: dept, companyView: !dept, user: { role: 'admin' } });
  } finally {
    if (typeof EXCEPTION_INCLUDE_MEMO_ !== 'undefined') EXCEPTION_INCLUDE_MEMO_ = hadInclude;
  }
  if (!report || !report.meta || report.meta.available === false) {
    return logStatusReturn_({ result: 'FAILED (the report could not be computed -- Neon unreachable?) ' + label });
  }
  if (report.meta.fallbackSource) {
    return logStatusReturn_({ result: 'FAILED (the report was served from the ' + report.meta.fallbackSource
      + ' copy -- Neon unreachable; vetting compares the live Neon report, re-run when it is back) ' + label });
  }

  var conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
  if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable for the per-call leg) ' + label });
  var perCall, samples;
  try {
    perCall = dcVetPerCall_(conn, from, to, dept);
    samples = perCall ? dcVetSamples_(conn, from, to, dept, sampleN) : null;
  } finally {
    try { conn.close(); } catch (ce) {}
  }
  if (!perCall) return logStatusReturn_({ result: 'FAILED (direct_calls could not be read) ' + label });

  var v = dcVettingVerdict_({
    label: label,
    sheetRows: sheet.rows.filter(mine),
    neonRows: neonRows.filter(mine),
    recountRows: perCall.rows,
    perCallDates: perCall.dates,
    report: { kpis: report.kpis, to: report.meta.to || to },
    freeWithBusy: perCall.freeWithBusy,
    busyNoWith: perCall.busyNoWith,
  });

  logPlain_('rows: sheet %s | Neon %s | per-call recount %s | dates with per-call rows %s',
    sheet.rows.filter(mine).length, neonRows.filter(mine).length, perCall.rows.length, Object.keys(perCall.dates).length);
  if (report.meta.to && report.meta.to < to) logPlain_('the report covers %s..%s (the last date with data)', from, report.meta.to);
  [['A. sheet vs Neon', v.legs.sheetNeon], ['B. Neon vs per-call recount', v.legs.neonRecount],
   ['C. report vs stored totals', v.legs.report], ['C. their-line / main-line split', v.legs.via]].forEach(function (p) {
    if (!p[1].length) { logPlain_('%s: match', p[0]); return; }
    logPlain_('%s: %s difference(s)', p[0], p[1].length);
    p[1].slice(0, DC_VET_LINES_MAX_).forEach(function (l) { logPlain_('   %s', l); });
    if (p[1].length > DC_VET_LINES_MAX_) logPlain_('   ... and %s more', p[1].length - DC_VET_LINES_MAX_);
  });
  if (v.missingPerCall.length) logPlain_('dates with calls but no per-call rows: %s', v.missingPerCall.join(', '));
  if (perCall.busyNoWith) {
    logPlain_('note: %s busy ring(s) carry no "busy with" (written before that was recorded) -- counted, '
      + 'just not named in the agent panel', perCall.busyNoWith);
  }
  if (report.kpis && report.kpis.via) {
    var u = report.kpis.via.unsplit || {};
    logPlain_('split: %s outside call(s) have no dial-in recorded (shown as "unsplit")',
      (Number(u.answered) || 0) + (Number(u.missedFree) || 0) + (Number(u.missedBusy) || 0));
  }
  if (samples) {
    [['missed while BUSY', samples.busy], ['missed while free', samples.free], ['answered', samples.answered]].forEach(function (p) {
      (p[1] || []).forEach(function (s) {
        logPlain_('sample %s: %s %s %s (%s) %s ring %ss talk %ss%s -- call %s', p[0], s.date, s.start || '(no time)',
          s.agent, s.dept, s.side === 'ext' ? 'outside' : 'colleague', Number(s.ring) || 0, Number(s.talk) || 0,
          s.busy_with ? ' busy with ' + s.busy_with : '', s.id);
      });
    });
    logPlain_('Check a few samples by eye: the call id against Raw Data (or the agent panel Direct tab), '
      + 'and for a busy ring that the person really was on another call at that time.');
  }
  logPlain_('=== %s ===', v.result);
  if (/^ok parity/.test(v.result)) {
    clearToolParamsAfterCleanRun_(['DIRECT_VETTING_FROM', 'DIRECT_VETTING_TO', 'DIRECT_VETTING_DEPT', 'DIRECT_VETTING_SAMPLE'],
      'runDirectVettingCheck');
  }
  return logStatusReturn_({ result: v.result, legs: v.legs, missingPerCall: v.missingPerCall, totals: v.totals });
}

// ── DLN-1 (owner 2026-12-15): why does a person show MORE THAN ONE direct-line
// number? ─────────────────────────────────────────────────────────────────────
// The CSV's "Direct line numbers (calls)" (DID-4) lists every company number a
// person's "their direct line" calls came in on, and most people own ONE. This
// READ-ONLY, admin, editor-run probe re-applies the report's own rule
// (directCallViaRows_: straight, a dial-in recorded, not a DIAL_IN_LABELS key,
// not seen with a menu step in the last DIRECT_VIA_MAIN_LOOKBACK_DAYS) to every
// outside work-window call in the window, so its per-person numbers are the
// CSV's, then labels each number of a person with two or more by its likely
// cause, first match wins:
//   shared-line   it reached two or more people with NOBODY taking most of
//                 its calls (DLN-4: a personal DID that colleagues cover now
//                 and then has a dominant owner and is NOT shared -- the owner
//                 sees it as their own, the others as someone-else's): a
//                 company line that rings people straight with no menu --
//                 add it to DIAL_IN_LABELS (#33), and
//                 its calls then count as "a main line".
//   someone-else  it mostly reached ANOTHER person (DLN_OWNER_RATIO_x this
//                 person's calls): that person's direct line reaching this one
//                 (a forward, a covering setup, a shared phone). Forwarding
//                 leaves no colleague leg, so the import reads it as straight.
//   own           this person's busiest remaining number.
//   changed       their other number, used on days that do not overlap the
//                 own number's: a number change (both are right).
//   second        their other number, over the same days: a second DID, or one
//                 routed to the other -- check the 8x8 admin portal.
// Changes nothing. The numbers are COMPANY lines (dial_in), never a caller's
// (INV-62). Window: DIRECT_NUMBERS_FROM / _TO, default the
// DLN_DEFAULT_DAYS_ days to the latest direct_calls date (capped at yesterday).
var DLN_DEFAULT_DAYS_ = 90;
var DLN_SHARED_MIN_PEOPLE_ = 3;
var DLN_OWNER_RATIO_ = 2;
var DLN_SAMPLES_ = 3;
var DLN_CAUSES_ = ['shared-line', 'someone-else', 'own', 'changed', 'second'];

/** PURE. The probe window: explicit DIRECT_NUMBERS_FROM/_TO, else DLN_DEFAULT_DAYS_ to the anchor (never past yesterday). */
function dlnWindow_(props, nowMs, anchorIso) {
  var msDay = 24 * 3600 * 1000;
  var iso = function (d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); };
  var yesterdayIso = iso(new Date((nowMs || Date.now()) - msDay));
  var defaultTo = (isIsoDate_(anchorIso) && anchorIso < yesterdayIso) ? anchorIso : yesterdayIso;
  var to = String(props.getProperty('DIRECT_NUMBERS_TO') || defaultTo).trim();
  var from = String(props.getProperty('DIRECT_NUMBERS_FROM')
    || iso(new Date(new Date(to + 'T12:00:00Z').getTime() - (DLN_DEFAULT_DAYS_ - 1) * msDay))).trim();
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    throw new Error('DIRECT_NUMBERS_FROM/_TO must be YYYY-MM-DD with from <= to (got ' + from + ' .. ' + to + ').');
  }
  return { from: from, to: to };
}

/**
 * PURE. The report's class for one row -- directCallViaRows_'s CASE, clause by
 * clause: no via = unsplit, colleague, menu = main, no dial-in = unsplit
 * (RC-2), a labelled or menu-seen number = main, else line.
 */
function dlnClass_(via, dialIn, labelSet, mainSet) {
  if (via == null) return 'unsplit';
  if (via === 'colleague') return 'colleague';
  if (via === 'menu') return 'main';
  var d = dialIn == null ? '' : String(dialIn);
  if (d === '') return 'unsplit';
  if (labelSet[d] || mainSet[d]) return 'main';
  return 'line';
}

/**
 * PURE. rows: [{ agent, dept, via, num, n, first, last, samples }] grouped by
 * agent+dept+via+dial-in; labels / mainNums: arrays of numbers. Returns
 * { people: [...], single, multi, causeCounts, sharedLines: [...] } -- `people`
 * lists every person with two or more "their direct line" numbers.
 */
function dlnAnalyze_(rows, labels, mainNums) {
  var set = function (a) { var o = {}; (a || []).forEach(function (x) { if (x != null && x !== '') o[String(x)] = true; }); return o; };
  var labelSet = set(labels), mainSet = set(mainNums);
  var byNum = {};     // number -> { people: {agent: calls (any class)}, total }
  var lines = {};     // agent|dept -> { agent, dept, nums: {number: {calls, first, last, samples}} }
  (rows || []).forEach(function (r) {
    var n = Number(r.n) || 0;
    var num = r.num == null ? '' : String(r.num);
    if (num !== '') {
      var e = byNum[num] = byNum[num] || { people: {}, total: 0 };
      e.people[r.agent] = (e.people[r.agent] || 0) + n;
      e.total += n;
    }
    if (dlnClass_(r.via, r.num, labelSet, mainSet) !== 'line') return;
    var k = String(r.agent) + '|' + String(r.dept || '');
    var p = lines[k] = lines[k] || { agent: r.agent, dept: r.dept || null, nums: {} };
    var x = p.nums[num] = p.nums[num] || { calls: 0, first: null, last: null, samples: [] };
    x.calls += n;
    if (r.first && (!x.first || r.first < x.first)) x.first = r.first;
    if (r.last && (!x.last || r.last > x.last)) x.last = r.last;
    (r.samples || []).forEach(function (s) { if (x.samples.length < DLN_SAMPLES_ && x.samples.indexOf(s) < 0) x.samples.push(s); });
  });

  // Who a number mostly reaches: its busiest person, when it beats the
  // runner-up DLN_OWNER_RATIO_ times over (null when nobody dominates).
  var ownerOf = function (num) {
    var ppl = byNum[num] ? byNum[num].people : {};
    var ranked = Object.keys(ppl).sort(function (a, b) { return ppl[b] - ppl[a] || (a < b ? -1 : 1); });
    if (!ranked.length) return null;
    if (ranked.length === 1 || ppl[ranked[0]] >= DLN_OWNER_RATIO_ * ppl[ranked[1]]) return ranked[0];
    return null;
  };
  var peopleOf = function (num) { return byNum[num] ? Object.keys(byNum[num].people).length : 0; };

  var out = { people: [], single: 0, multi: 0, causeCounts: {}, sharedLines: [] };
  DLN_CAUSES_.forEach(function (c) { out.causeCounts[c] = 0; });
  var shared = {};
  Object.keys(lines).sort().forEach(function (k) {
    var p = lines[k];
    var nums = Object.keys(p.nums);
    if (nums.length < 2) { if (nums.length === 1) out.single++; return; }
    out.multi++;
    var entries = nums.map(function (num) {
      var x = p.nums[num];
      var owner = ownerOf(num), people = peopleOf(num);
      var e = { number: num, calls: x.calls, first: x.first, last: x.last, people: people,
        cause: null, otherPerson: null, samples: x.samples };
      // DLN-4 (owner 2026-12-16): "reached 3+ people" alone named three
      // personal DIDs (Susan 128 of 131 calls, Dani 466 of 468) as shared
      // lines and advised DIAL_IN_LABELS, which would have moved each owner's
      // own calls to "a main line". Shared now means nobody dominates.
      if (people >= 2 && !owner) e.cause = 'shared-line';
      else if (owner && owner !== p.agent) { e.cause = 'someone-else'; e.otherPerson = owner; }
      return e;
    }).sort(function (a, b) { return b.calls - a.calls || (a.number < b.number ? -1 : 1); });
    var own = null;
    entries.forEach(function (e) {
      if (e.cause) return;
      if (!own) { own = e; e.cause = 'own'; return; }
      var overlap = !(e.last < own.first || e.first > own.last);
      e.cause = overlap ? 'second' : 'changed';
    });
    entries.forEach(function (e) {
      out.causeCounts[e.cause]++;
      if (e.cause === 'shared-line') {
        var s = shared[e.number] = shared[e.number] || { number: e.number, people: e.people, calls: byNum[e.number] ? byNum[e.number].total : e.calls };
        s.people = Math.max(s.people, e.people);
      }
    });
    out.people.push({ agent: p.agent, dept: p.dept, lineCalls: entries.reduce(function (s, e) { return s + e.calls; }, 0), numbers: entries });
  });
  out.people.sort(function (a, b) { return b.numbers.length - a.numbers.length || b.lineCalls - a.lineCalls || (a.agent < b.agent ? -1 : 1); });
  out.sharedLines = Object.keys(shared).map(function (k) { return shared[k]; })
    .sort(function (a, b) { return b.people - a.people || b.calls - a.calls; });
  return out;
}

/** PURE. One log line per number: what the cause means and what to do. */
function dlnNote_(e) {
  switch (e.cause) {
    case 'shared-line': return e.people >= DLN_SHARED_MIN_PEOPLE_
      ? 'reached ' + e.people + ' people, none taking most of its calls -- a company line ringing straight; add it to DIAL_IN_LABELS unless it is someone\'s own DID'
      : 'reached ' + e.people + ' people about equally -- a shared line; add it to DIAL_IN_LABELS if it is a company line, not someone\'s own DID';
    case 'someone-else': return 'mostly reaches ' + e.otherPerson + ' -- their direct line reaching this person (forward / covering)';
    case 'own': return 'their own number';
    case 'changed': return 'used ' + e.first + '..' + e.last + ', not overlapping their own number -- a number change';
    default: return 'used over the same days as their own number -- a second DID, or one routed to the other; check 8x8';
  }
}

function probeDirectLineNumbers() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var conn = null, anchor = null;
  // DLN-2: the first live run (2026-12-15) returned a bare "FAILED (Invalid
  // argument)" with nothing to say where; a failure now names its step.
  var step = 'window';
  try {
    dlnWindow_(props);   // a bad explicit window throws before any connection
    step = 'connect';
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable)' });
    step = 'latest-date read';
    var st0 = conn.createStatement();
    var rs0 = st0.executeQuery('SELECT max(call_date)::text AS d FROM direct_calls');
    anchor = rs0.next() ? rs0.getString('d') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(anchor ? anchor.length : 0, 'direct-numbers');
    rs0.close(); st0.close();
    step = 'window';
    var win = dlnWindow_(props, null, anchor);
    var from = win.from, to = win.to;
    step = 'build query';
    var labels = (typeof inboundDialInLabels_ === 'function') ? Object.keys(inboundDialInLabels_()) : [];
    var sql = "WITH m AS (SELECT DISTINCT to_jsonb(d)->>'dial_in' AS n FROM direct_calls d "
      + "WHERE to_jsonb(d)->>'via' = 'menu' AND COALESCE(to_jsonb(d)->>'dial_in', '') <> '' "
      +   "AND d.call_date >= '" + to + "'::date - " + DIRECT_VIA_MAIN_LOOKBACK_DAYS + '), '
      // DLN-2: the sample ids come from a row_number() filter, not an array
      // slice ((array_agg(..))[1:n]) -- the slice was the one construct no
      // working query here used, and the run that had it failed.
      + 'k AS (SELECT c.agent_name, c.department, c.call_date, c.call_id, j.via, j.dial_in, '
      +   'row_number() OVER (PARTITION BY c.agent_name, c.department, j.via, j.dial_in '
      +   'ORDER BY c.call_date DESC, c.call_id) AS rn FROM direct_calls c '
      +   "CROSS JOIN LATERAL (SELECT to_jsonb(c)->>'via' AS via, to_jsonb(c)->>'dial_in' AS dial_in) j "
      +   "WHERE c.call_date BETWEEN '" + from + "'::date AND '" + to + "'::date"
      +   " AND c.direction = 'in' AND c.side = 'ext' AND c.in_window"
      +   " AND c.outcome IN ('answered', 'missed_free', 'missed_busy')"
      +   dcExcSql_(from, to, null) + ') '
      + "SELECT json_build_object('main', (SELECT COALESCE(json_agg(n), '[]') FROM m), "
      + "'rows', (SELECT COALESCE(json_agg(t), '[]') FROM (SELECT agent_name AS agent, department AS dept, via, "
      +   'dial_in AS num, count(*) AS n, min(call_date)::text AS first, max(call_date)::text AS last, '
      +   "COALESCE(json_agg(call_id ORDER BY call_date DESC, call_id) FILTER (WHERE rn <= " + DLN_SAMPLES_ + "), '[]') AS samples "
      +   'FROM k GROUP BY 1, 2, 3, 4) t))::text AS j';
    step = 'calls read';
    var st = conn.createStatement();
    // DLN-3: the DLN-2 run failed "at calls read (Invalid argument)" and this
    // was the step's one call no other read here makes unguarded -- every
    // other createStatement site wraps setQueryTimeout in try/catch. The
    // connection's wrapper (neonTimedConn_) already asks for 30 s (NTQ-2: the platform maximum); a refusal
    // is logged, never fatal, so the next run says whether the platform
    // rejects this bound.
    var timeoutRefused = null;
    try { if (typeof st.setQueryTimeout === 'function') st.setQueryTimeout(30); }
    catch (eT) { timeoutRefused = String((eT && eT.message) || eT); }
    if (timeoutRefused) Logger.log('[direct-numbers] setQueryTimeout(30) refused: ' + timeoutRefused);
    step = 'calls query';
    var rs = st.executeQuery(sql);
    step = 'calls fetch';
    var j = rs.next() ? rs.getString('j') : '{}';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'direct-numbers');
    rs.close(); st.close();
    step = 'analysis';
    var data = JSON.parse(j || '{}');
    var a = dlnAnalyze_(data.rows || [], labels, data.main || []);
    var out = {
      window: { from: from, to: to, anchorDate: anchor },
      timeoutRefused: timeoutRefused,
      dialInLabels: labels.length,
      mainLinesFromMenus: (data.main || []).length,
      peopleWithOneNumber: a.single,
      peopleWithSeveral: a.multi,
      causeCounts: a.causeCounts,
      sharedLines: a.sharedLines,
      people: a.people,
    };
    out.result = ((a.single + a.multi) ? 'OK' : 'INCONCLUSIVE (no "their direct line" calls in the window -- before DID-1, or nothing captured)')
      + ' ' + from + '..' + to + ': ' + a.multi + ' of ' + (a.single + a.multi) + ' people show more than one number -- '
      + DLN_CAUSES_.filter(function (c) { return c !== 'own'; }).map(function (c) { return c + ' ' + a.causeCounts[c]; }).join(', ')
      + (a.sharedLines.length ? '; ' + a.sharedLines.length + ' number(s) to consider for DIAL_IN_LABELS' : '');
    step = 'log';
    Logger.log('[direct-numbers] %s', out.result);
    a.sharedLines.forEach(function (s) {
      Logger.log('[direct-numbers] DIAL_IN_LABELS candidate %s: reached %s people, %s calls', s.number, s.people, s.calls);
    });
    a.people.forEach(function (p) {
      Logger.log('[direct-numbers] %s (%s): %s direct-line calls on %s numbers', p.agent, p.dept || '?', p.lineCalls, p.numbers.length);
      p.numbers.forEach(function (e) {
        Logger.log('[direct-numbers]   %s  %s calls, %s..%s, %s: %s. Sample calls: %s', e.number, e.calls, e.first, e.last,
          e.cause, dlnNote_(e), e.samples.join(', ') || 'none');
      });
    });
    return logStatusReturn_(out);
  } catch (e) {
    return logStatusReturn_({ result: 'FAILED at ' + step + ' (' + (e && e.message ? e.message : e) + ')' });
  } finally {
    try { if (conn) conn.close(); } catch (eC) { /* ignore */ }
  }
}
