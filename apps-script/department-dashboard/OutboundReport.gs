/**
 * Outbound Report (Batch G) -- the first analytical surface over Neon's
 * per-call `outbound_calls` table (written daily by
 * cdr-import/outboundCalls.js, Option B; previously read ONLY by Caller
 * Lookup). Two questions, in priority order:
 *
 *   1. "Did we call back the ones who abandoned?" -- each dept-attributed,
 *      work-window abandoned inbound call (the same population as the
 *      Inbound report's Abandoned) is matched to the EARLIEST outbound call
 *      to the same caller hash within OUTBOUND_CALLBACK_WINDOW_DAYS.
 *   2. Outbound activity -- per-agent calls / connected / talk / attempts.
 *
 * TWO CAVEATS ARE PART OF THE CONTRACT (they ship as captions in the UI and
 * must never be dropped):
 *   - "Connected" means a Talk>0 Answered external leg: the far end
 *     ANSWERED -- a person, a voicemail greeting or a phone menu, which the
 *     CDR reports identically (a labelled listening audit, 2026-09-23,
 *     confirmed no stored field separates them). So `calledBackConnected` is
 *     an UPPER BOUND on callers reached, never "reached" itself, and every
 *     surface says so (owner ruling: keep the word "Connected", define it
 *     everywhere, and keep audit figures OUT of the reporting). An
 *     un-connected callback attempt still COUNTS as a callback (we dialed).
 *   - Dept attribution for AGENTS uses the dialing agent's ROSTER dept
 *     (DO NOT EDIT!, exact INV-04 match via buildDeptsByAgent_), NEVER the
 *     raw CDR org label stored in outbound_calls.department ("Customer
 *     Success", "Inside Sales - Power Mobility") -- that label matches no
 *     dashboard dept header in this install (the same lesson as
 *     inboundDeptPredicate_'s final_dept arm). The SQL deliberately never
 *     selects that column.
 *
 * CALLBACK dept scoping rides the ABANDON side: an abandon belongs to the
 * dept per inboundDeptPredicate_ (entry queue / on-hold label arms), and is
 * work-window-scoped per the owner ruling (out-of-window calls are research
 * data, never a dept metric) via inboundWindowClause_. The callback MATCH is
 * deliberately unscoped -- a callback is a callback no matter which agent or
 * dept dialed it (captioned in the UI). Anonymous abandons (no caller hash)
 * cannot be tracked and are counted separately, never as "not called back".
 *
 * AUTHORIZATION (the Inbound/Direct model): RELEASED to managers 2026-12-02
 * (6c, Operator State #63) through the per-dept manager path (R-3 / Tier C
 * shape mirrored from directCallResolveRequest_), so what these endpoints
 * return is MANAGER-VISIBLE for their own department. Only `callbackByDept`
 * stays admin-only (GCA-5 strips it); an admin can pause the rest (#99).
 *
 * ONE Neon round trip (json_build_object, single getString -- the JDBC
 * discipline), egress-metered. Roster attribution happens dashboard-side
 * AFTER the fetch (the roster lives in the spreadsheet, not Neon): the
 * agents sub-select groups by agent_name only, and the dept view filters to
 * agents on THAT dept's roster. A crossover agent (two roster homes) appears
 * in both depts' views -- whole-agent outbound has no queue dimension, the
 * Phase-0 crossover reality -- and the company view labels them with all
 * homes. Agents on NO roster land under "Unrostered" in the company view and
 * are excluded (with a disclosed count) from dept views.
 *
 * Caching: REPORT_CACHE_TTL_SECONDS per (dept, from, to) under
 * OUTBOUND_CACHE_KEY_PREFIX + reportFreshnessTag_() (the 6 h tier rule:
 * every heavy key carries the freshness anchor). Unavailable payloads are
 * NOT cached. Tracked by cache-version-sync's SPECS (the C2 rule).
 */

// v1: initial -- callback KPIs + per-agent activity + roster attribution.
// v2 (follow-ons): abandon denominator EXCLUDES is_internal rows (v1 missed
// the clause every inbound metric query carries, so its "exactly the Inbound
// report's Abandoned population" claim was slightly off); adds
// callback.pendingTail (tracked, un-called-back abandons still inside the
// callback window as of today), the per-day `daily` series, and the INV-28
// prior-window blocks kpisPrior / callbackPrior (R11-M delta chips).
// v3 (the six-point round, owner 2026-09-15): four additions, all of them
// changing what the SAME window MEANS, so the prefix moves rather than
// serving a v2 blob missing half the page --
//   (2) callback.calledBackConnectedPct, the connected-callback rate promoted
//       beside the raw one (a callback that rang out is not a save);
//   (3) callback.delayBuckets, the time-to-callback DISTRIBUTION (a median
//       hides the tail, and a two-day-later callback is not the same save as
//       a five-minute one);
//   (4) kpis.obUnconnectedBrief / obUnconnectedReal, splitting unconnected
//       outbound on ring seconds so "effort" and "noise" stop reading alike;
//   (6) callbackByHour, callback rate cut by the ABANDON's hour -- "which
//       abandons fall through the cracks", which the daily series cannot ask.
// v4 (broad-scan Batch 6): PCR-1/PCR-2 a parent's scope rolls in its
// children's raw aliases + final-dept labels; PCR-3 pendingTail is inclusive
// of the last window day and anchored on the script-TZ date.
// v5 (CB-1, 2026-09-28): `callbackByDept` -- the per-dept callback table on
// the COMPANY view (own / other / none per dept, keyed on the FIRST callback's
// dialer); the callback lateral also gained a call_id tie-break so the "first"
// callback is deterministic when two dials share a second.
// v6: PC-9 the callback denominator (inbound abandons) uses the R49 06:00 floor for CSR-family entry queues
// v7: PC-12 a parent dept's agent table includes its one-level sub-queue rosters (scopeDept + meta.scopeDepts)
// v8: CE-1 (owner 2026-10-09) the callback figures count contact EPISODES -- own team /
//     another team / got through / pending / none -- over queue-reached abandons only
// v9: B1 (broad-scan 2026-10-12) episodes join across the window's edges (PC-1),
//     "pending" is judged against the loaded calls (PC-2); + meta.unmapped (PC-5)
//     and the roster hash on the key (DATA-3)
// v11: NUM-3 (broad-scan 2026-11-09) a DEPARTMENT view's episodes are decided with the
//     other teams' attempts in view, so its outcomes match its Callbacks-by-department row
// v12: EXC-3 (#81 phase 3) -- the callback figures leave out the view's exception days.
const OUTBOUND_CACHE_KEY_PREFIX = 'outboundReport:v12';
const OUTBOUND_MAX_RANGE_DAYS = 366;
// An abandon still counts as "called back" if the first matching outbound
// lands within this many CALENDAR days of the abandon (3 covers a Friday
// abandon answered on Monday). Also the reason the report's newest abandons
// can legitimately still be pending -- the client captions that.
const OUTBOUND_CALLBACK_WINDOW_DAYS = 3;

/** PCR-3: today as a script-TZ calendar date (validated shape, safe to inline as a SQL literal). */
function obTodayIso_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}
// ── THE RELEASE SWITCH (6c / Operator State #63) ───────────────────────────
// RELEASED 2026-12-02: managers have the outbound views for their own
// department(s). What follows is the record of how, and the rule should the
// switch ever be set back to true (which re-holds them to admins).
// Since G3 (owner 2026-10-08) there is no Outbound MODAL: the report's content
// lives on My Department (the Inbound | Outbound | Both switch, the Insights
// Outbound and Callbacks folds) and the Overview tiles. Releasing it to
// per-dept managers is ONE commit that moves every piece together:
//   1. here: flip OUTBOUND_VETTING_GATE_ to false
//   2. dashboard.html: drop `data-admin-only` + the inline `style="display:none;"`
//      from #dept-dir-switch, #ins-ob-fold and #ins-cb-fold
//   (the Overview tiles' line needs no edit: personalizeOverview_ reads this
//   switch; the Overview's Callbacks by department stays admin-only forever.
//   B1/PC-3: the called-back list's "↳ callback path" for MANAGERS also reads
//   this switch -- InboundReport.gs::outboundJourneyCallbackEntitled_.)
// A half-release is the failure mode this pairing exists to prevent -- a
// visible surface over a throwing server reads to a manager as a broken app,
// and a released server behind hidden surfaces reaches nobody.
// `cross-file-pins.test.js` ("6c: the outbound vetting gate and the My
// Department outbound surfaces are released TOGETHER") fails on any half.
//
// DO NOT flip this on judgement. Operator State #63 is the runbook: backfill,
// then `runOutboundVettingCheck`, and release ONLY on a CLEAN `ok parity`
// verdict. A zero-abandon window reports INCONCLUSIVE by construction, which
// is NOT a pass.
// `var`, not `const`, so the harness can flip it and prove the RELEASED
// path actually works before anyone flips it for real (a `const` in the
// test vm is unreachable from h.ctx). Apps Script treats the two
// identically at global scope.
var OUTBOUND_VETTING_GATE_ = false;   // RELEASED 2026-12-02 (owner): ok parity 1162/1162 + 16 samples, 2026-11-18..12-01

// (3) Time-to-callback DISTRIBUTION. ONE ordered ladder, read by the ONE
// bucketer (outboundBucketDelays_), which both sources reach through the
// CE-1 episode engine. `maxSec: null` is the open-ended final bucket.
// Boundaries chosen to separate decisions, not to look tidy: inside 15 min
// the caller is plausibly still by the phone; inside an hour is a same-session
// save; past a day it is a courtesy call, not a recovery.
var OUTBOUND_CALLBACK_BUCKETS_ = [
  { key: 'm15',   maxSec: 900,   label: 'within 15 min' },
  { key: 'h1',    maxSec: 3600,  label: 'within 1 hour' },
  { key: 'h4',    maxSec: 14400, label: 'within 4 hours' },
  { key: 'd1',    maxSec: 86400, label: 'within a day' },
  { key: 'later', maxSec: null,  label: 'later' },
];

// (4) The ring-seconds split on UNCONNECTED outbound. The CDR cannot tell
// no-answer from voicemail from busy -- that limitation is real and stays
// disclosed -- but ring LENGTH separates the two cases a manager actually
// cares about: a sub-threshold ring is a misdial or an immediate busy (noise),
// a longer one is a genuine attempt nobody picked up (effort). A HEURISTIC,
// labelled as one wherever it renders; it is not a new CDR fact.
var OUTBOUND_BRIEF_RING_SEC_ = 8;

// Cap on the not-called-back drill list (the heatmap cell drill's cap class).
const OUTBOUND_UNCALLED_MAX = 200;

/**
 * Shared request gate -- mirrors directCallResolveRequest_ /
 * inboundResolveRequest_ exactly (the NEO-6 promise: the vetted-report
 * resolvers keep mirror-image semantics, manager branch FIRST).
 */
function outboundResolveRequest_(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  // A-1 (broad-scan 2026-09-17): ALLOWLIST, never a `role === 'none'`
  // denylist -- the agent role (fail-closed shape, departments:[]) is
  // neither 'none' nor 'manager', so a denylist let it fall through to the
  // admin-style dept branch below now that the vetting gate is released.
  assertManagerOrAdmin_(user);
  // 6c: the release switch (OUTBOUND_VETTING_GATE_ above), RELEASED
  // 2026-12-02. Set back to true, it re-holds every outbound read to admins;
  // the per-dept manager path below is what managers now reach.
  if (OUTBOUND_VETTING_GATE_ && user.role !== 'admin') {
    throw new Error('The Outbound report is admin-only while it is being vetted.');
  }
  // RP-1 (#99): the admin's "under construction" pause. Every outbound read a
  // manager can reach comes through this resolver, so one check covers them.
  if (typeof reportPausedFor_ === 'function' && reportPausedFor_('outbound', user)) {
    throw new Error(reportPausedMessage_('outbound'));
  }

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  const rangeDays = Math.round(
    (new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 1;
  if (rangeDays > OUTBOUND_MAX_RANGE_DAYS) {
    throw new Error('Range is capped at ' + OUTBOUND_MAX_RANGE_DAYS + ' days.');
  }

  let dept = String((req && req.department) || '').trim();
  if (user.role === 'manager' && !user.allDepts) {
    // R-3: single-dept managers pinned; allDepts takes the admin-style
    // branch. Tier C: a multi-dept manager may pass any assigned dept;
    // blank/ALL -> their first.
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

  return { from: from, to: to, dept: dept, companyView: !dept, user: user, scopeDepts: outboundScopeDepts_(dept) };
}

/**
 * PC-12 (owner ruling 2026-10-02): the departments a DEPT view's agent table
 * covers -- the dept plus its one-level sub-queues. The callback denominator
 * (inboundQueuesForDept_) already rolls the children's queues in, so a parent
 * view whose agent table held only the parent's own roster compared a
 * children-inclusive denominator with a parent-only table. Same child map as
 * that denominator (inboundChildDepts_), so the two can never disagree.
 * [] for the company view.
 */
function outboundScopeDepts_(dept) {
  if (!dept) return [];
  const kids = (typeof inboundChildDepts_ === 'function') ? inboundChildDepts_(dept) : [];
  return [dept].concat(kids.filter(function (k) { return k && k !== dept; }));
}

function emptyOutboundReport_(scope) {
  return {
    meta: {
      from: scope.from, to: scope.to, department: scope.dept || '',
      companyView: scope.companyView, available: true, vetting: true,
      callbackWindowDays: OUTBOUND_CALLBACK_WINDOW_DAYS,
      coverageStart: null, unrosteredAgents: 0, offRosterAgents: 0,
      cacheHit: false, computeMs: 0,
    },
    kpis: {
      agents: 0, obTotal: 0, obConnected: 0, obConnectRate: null,
      obTalkSec: 0, obAttSec: 0, attempts: 0,
      // (4) the unconnected split. `Unknown` is the remainder -- rows with no
      // ring_seconds -- and is kept explicit so the three never silently
      // stop summing to obTotal - obConnected.
      obUnconnectedBrief: 0, obUnconnectedReal: 0, obUnconnectedUnknown: 0,
      briefRingSec: OUTBOUND_BRIEF_RING_SEC_,
    },
    kpisPrior: null,      // v2 (R11-M): prior-window activity, roster-filtered like kpis
    // CE-1: contact EPISODES (obCallbackEpisodes_). The five outcomes
    // partition `episodes`; every rate divides by it. The abandon counts are
    // context: abandonedTotal / abandonedAnonymous keep their raw meaning
    // (the Inbound report's Abandoned population), abandonedTracked is the
    // queue-reached trackable attempts the episodes are built from, and the
    // phone-menu / direct-line hang-ups are counted but never in the rate.
    callback: obEpCallbackBlock_([], [], 'cur', true),
    callbackPrior: null,  // v2: prior-window episode rates for the delta chips
    daily: [],            // per first-attempt day {date, episodes, own, other, ratePct}
    callbackByHour: [],   // (6): per first-attempt hour {hour, episodes, own, ratePct}
    callbackByDept: null, // CB-1 on CE-1: company view only -- see obEpByDept_
    agents: [],
  };
}

/**
 * GCA-2: the TTL for an outbound payload. The three outbound keys are
 * anchored on the latest DQE date, but they read the per-call tables, which
 * the capture can fill later than the DQE build. A payload computed in that
 * gap (its own `through` date is before the anchor) is short of what the next
 * read will give, so it is held for DEGRADED_CACHE_TTL_SECONDS, not 6 h. An
 * unknown `through` keeps the full TTL, as before.
 */
function obCacheTtlFor_(throughIso) {
  var t = String(throughIso || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return REPORT_CACHE_TTL_SECONDS;
  var latest = null;
  try { latest = (typeof getLatestDataDate === 'function') ? getLatestDataDate() : null; } catch (e) { latest = null; }
  var l = String(latest || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(l) && t < l) {
    Logger.log('outbound cache: per-call data is through ' + t + ', the DQE anchor is ' + l
      + ' -- held for ' + DEGRADED_CACHE_TTL_SECONDS + ' s, not the 6 h tier.');
    return DEGRADED_CACHE_TTL_SECONDS;
  }
  return REPORT_CACHE_TTL_SECONDS;
}

/**
 * GCA-5: Callbacks by department is an ADMIN surface (the Overview's company
 * table). The company payload is one shared cache entry, and an
 * all-departments manager reaches the company view now the report is
 * released -- so it is removed on serve for everyone but an admin (the
 * personalizeOverview_ pattern), never left to the client to hide.
 */
function obStripForViewer_(payload, user) {
  if (payload && !(user && user.role === 'admin')) payload.callbackByDept = null;
  return payload;
}

function getOutboundReport(req) {
  const scope = outboundResolveRequest_(req);
  // FO-261-9 (#81): an admin's include ask, before any cache key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);

  const cache = CacheService.getScriptCache();
  // B1/DATA-3: + the roster (the DL-5 pattern, as outboundDirect / deptOutbound
  // carry): roster homes decide own vs another team, the dept view's agent
  // filter and scopeDept, and a roster edit does not move the freshness tag.
  const rosterTag = scope.companyView
    ? ((typeof rosterAllDeptsHash_ === 'function') ? rosterAllDeptsHash_() : 'na')
    : ((typeof rosterSetHash_ === 'function') ? rosterSetHash_(scope.scopeDepts || [scope.dept]) : 'na');
  const cacheKey = OUTBOUND_CACHE_KEY_PREFIX + ':' + (scope.dept || '__all__')
                 + ':' + scope.from + ':' + scope.to + ':' + reportFreshnessTag_() + ':' + rosterTag;
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const p = JSON.parse(cached);
      p.meta.cacheHit = true;
      logReportUsage_('outbound', scope.dept || '(all)', scope.user, true);
      return obStripForViewer_(p, scope.user);   // GCA-5
    } catch (e) { /* recompute */ }
  }

  const t0 = Date.now();
  const data = computeOutboundReport_(scope);
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;
  obMarkUnmapped_(scope, data);   // B1/PC-5
  // Fallback payloads are NEVER cached -- a recovered Neon must not be masked
  // for the TTL (the unavailable-uncached rule extended to degraded payloads,
  // same as the Direct report and the heatmap fallback).
  if (data.meta.available && !data.meta.fallbackSource) {
    // GCA-2: a payload behind the DQE anchor is held briefly, not for 6 h.
    try { cache.put(cacheKey, JSON.stringify(data), obCacheTtlFor_(data.callback && data.callback.dataThrough)); }
    catch (e) { Logger.log('OutboundReport cache put failed: %s', e); }
  }
  logReportUsage_('outbound', scope.dept || '(all)', scope.user, false);
  return obStripForViewer_(data, scope.user);   // GCA-5 (after the put: the shared entry keeps the table)
}

/**
 * B1/PC-5: a dept view with NO mapped queues can attribute no abandon, so its
 * callback figures are an honest zero only with that said -- the NEO-5 flag
 * the Inbound report carries. The agent rows are roster-based and unaffected.
 * One helper, because the web report AND the email (F31) both need the flag
 * and computeOutboundReport_ -- which the email calls directly -- never set it.
 */
function obMarkUnmapped_(scope, data) {
  if (data && data.meta && scope && !scope.companyView
      && !(inboundQueuesForDept_(scope.dept) || []).length) data.meta.unmapped = true;
  return data;
}

/**
 * PURE (outbound-report.test.js). F31 (broad-scan 2026-10-14): the caveats
 * the web report shows beside the callback figures, as plain sentences for
 * the emailed copy -- which showed none of them, so an unmapped dept's
 * zeros, a sheet-fallback read and a lagging ingest all emailed as clean
 * numbers. Same wording as the client notes (script-8 / script-9).
 */
function obEmailCaveats_(data) {
  const meta = (data && data.meta) || {};
  const cb = (data && data.callback) || {};
  const out = [];
  if (meta.unmapped) {
    out.push('No queues are mapped for ' + (meta.department || 'this department')
      + ', so no abandoned caller can be counted -- the callback figures below are not a measured zero. '
      + 'Map its queue names in Dept Config (admin).');
  }
  if (meta.fallbackSource === 'sheet') {
    out.push(((typeof perCallFallbackWhy_ === 'function') ? perCallFallbackWhy_(meta) : 'Neon was unreachable') + ': these figures come from the Outbound Calls tab'
      + (meta.fallbackThrough ? ' (through ' + meta.fallbackThrough + ')' : '') + '.');
  }
  if (cb.dataLagging && cb.dataThrough) {
    out.push('Calls are loaded through ' + cb.dataThrough
      + '; episodes whose window reaches past that still count as inside the window.');
  }
  return out;
}

/**
 * The abandon-denominator WHERE for a date range: disposition + range +
 * work-window (owner ruling) + is_internal exclusion (every inbound metric
 * query carries it) + the shared dept predicate.
 */
function outboundAbandonWhere_(scope, deptQueues, fromIso, toIso) {
  return "c.disposition = 'abandoned'"
    + " AND c.call_date BETWEEN '" + fromIso + "'::date AND '" + toIso + "'::date"
    + ' AND COALESCE(c.is_internal, FALSE) = FALSE'
    + ' AND ' + inboundWindowClause_(true)
    + inboundDeptPredicate_(scope.dept, deptQueues);
}

/**
 * PURE. Classify ONE unconnected outbound call's ring length:
 * 'brief' | 'real' | 'unknown'.
 *
 * The JS twin of the SQL's two FILTER clauses, extracted so the BOUNDARY is
 * testable on both sides. It is strictly `<` the threshold for brief, so a
 * ring of exactly OUTBOUND_BRIEF_RING_SEC_ is a REAL attempt -- matching
 * `ring_seconds < N` / `ring_seconds >= N`. A one-character drift here
 * (`<=`) would misfile every call sitting exactly on the boundary, and only
 * on the Neon-down path, where nobody would look.
 *
 * A missing / non-numeric ring is 'unknown', never a default bucket: the
 * shaper surfaces unknowns as the remainder so an export column that stops
 * being written shows up as unknowns rather than as a pile of misdials.
 */
function outboundClassifyRing_(ringRaw) {
  if (ringRaw === '' || ringRaw == null) return 'unknown';
  var ring = Number(ringRaw);
  if (!isFinite(ring)) return 'unknown';
  return ring < OUTBOUND_BRIEF_RING_SEC_ ? 'brief' : 'real';
}

/**
 * PURE. The ONE delay bucketer (CE-1: both sources now bucket through the
 * episode engine, so there is no SQL twin to keep in step). Buckets are
 * CUMULATIVE-exclusive: each counts delays at or below its own maxSec and
 * above the previous one, so they sum to the own-team callbacks. A negative
 * or null delay is dropped, matching the median's filter.
 */
function outboundBucketDelays_(delays) {
  var out = {};
  OUTBOUND_CALLBACK_BUCKETS_.forEach(function (b) { out[b.key] = 0; });
  (delays || []).forEach(function (d) {
    if (d == null || d < 0) return;
    var prev = null;
    for (var i = 0; i < OUTBOUND_CALLBACK_BUCKETS_.length; i++) {
      var b = OUTBOUND_CALLBACK_BUCKETS_[i];
      if ((prev === null || d > prev) && (b.maxSec === null || d <= b.maxSec)) {
        out[b.key]++;
        return;
      }
      prev = b.maxSec;
    }
  });
  return out;
}

/**
 * The per-agent outbound sub-select over [f, t] (validated ISO dates, safe to
 * inline). SHARED by the Outbound report and the My Department outbound view
 * (getDeptOutboundSummary, Batch D) so the two can never disagree on what an
 * agent placed, connected or talked: one SQL text, one definition.
 *
 * Groups by agent_name ONLY and never touches outbound_calls.department (the
 * raw CDR org label) -- roster attribution happens dashboard-side.
 * `ob_days` (Batch D) counts the days the agent placed at least one call, the
 * denominator of the "/ day" figure.
 */
/**
 * P7 (#94): an agent's outbound days in CREDITED days. `obDays` is the count
 * of days with a call; `markedDays` the ones among them that could carry a
 * partial-day mark (the query asks only about dates that have one).
 * `{ credited, partial }`. Pure given the list (typeof-guarded: the suites
 * that load this file alone see whole days).
 */
function obCreditedDays_(name, obDays, markedDays) {
  var credited = Number(obDays) || 0, partial = 0;
  if (typeof partialDayCredit_ === 'function') {
    (markedDays || []).forEach(function (d) {
      var c = partialDayCredit_(d, name);
      if (c !== 1) { credited -= (1 - c); partial++; }
    });
  }
  return { credited: Math.round(credited * 100) / 100, partial: partial };
}

function outboundAgentsSel_(f, t, excSql) {
  // P7: with partial-day marks in the window, also return which of the MARKED
  // dates the agent placed a call on (no marks: the text is what it was).
  var marked = (typeof partialMarkedDatesIn_ === 'function') ? partialMarkedDatesIn_(f, t) : [];
  var markedSel = marked.length
    ? ", COALESCE(json_agg(DISTINCT call_date::text) FILTER (WHERE call_date IN ("
      + marked.map(function (d) { return "'" + d + "'::date"; }).join(', ') + ")), '[]'::json) AS marked_days "
    : ' ';
  // The tie order is byte order with a blank name first -- what the sheet
  // twin's JS sort (obAgentsFromGrid_) does. The database's default collation
  // ignores case and punctuation and puts NULL last, so the two sources
  // listed tied agents differently.
  // BF-2: the row's name is the TRIMMED name, a missing one '' -- the twin's
  // String(...).trim() key -- so a NULL name and a blank one are one row in
  // both sources, and a name the capture's length cap cut after a space
  // groups with its unpadded spelling.
  return "(SELECT COALESCE(json_agg(t ORDER BY t.ob_total DESC, t.agent COLLATE \"C\" NULLS FIRST), '[]') FROM ("
    + "SELECT COALESCE(trim(agent_name), '') AS agent, count(*) AS ob_total, "
    +   'count(*) FILTER (WHERE connected) AS ob_connected, '
    // (4) the ring split. A NULL ring on an unconnected call is UNKNOWN,
    // not brief -- it falls into neither bucket, and the shaper derives
    // "real" by subtraction so the unknowns stay visible as the remainder
    // rather than being quietly filed as effort.
    +   'count(*) FILTER (WHERE NOT connected AND ring_seconds IS NOT NULL '
    +     'AND ring_seconds < ' + OUTBOUND_BRIEF_RING_SEC_ + ') AS ob_unconn_brief, '
    +   'count(*) FILTER (WHERE NOT connected AND ring_seconds IS NOT NULL '
    +     'AND ring_seconds >= ' + OUTBOUND_BRIEF_RING_SEC_ + ') AS ob_unconn_real, '
    +   'COALESCE(sum(talk_seconds),0) AS ob_talk_sec, '
    +   'COALESCE(sum(attempts),0) AS attempts, '
    +   'count(DISTINCT call_date) AS ob_days' + markedSel
    + "FROM outbound_calls o WHERE o.call_date BETWEEN '" + f + "'::date AND '" + t + "'::date"
    + (excSql || '') + ' '   // EXC-2 (#81): My Department's exception-day clause ('' elsewhere)
    + 'GROUP BY 1) t)';
}

// ── #81 phase 3 (EXC-3): exception days on the callback figures ─────────────
// ONE rule, the Inbound report's (inboundExcSql_): a view leaves out an
// abandon whose date is an exception day FOR THAT VIEW -- a department view,
// its own days and the all-department ones; the company view, all-department
// days only. Two halves, so every figure on a screen still adds up:
//   * the raw COUNTS (cbCounts / dlCounts) drop the day where they are read
//     (the SQL and its sheet twin) -- `abandonedTotal` therefore stays equal
//     to the Inbound report's Abandoned figure, which runOutboundVettingCheck
//     compares it with;
//   * an EPISODE is left out when its FIRST attempt fell on such a day
//     (obEpWithoutExceptions_), applied AFTER the engine: the day's events
//     still join, consume and expire exactly as before, so no other
//     episode's outcome moves.
// A callback PLACED on an exception day still counts for the episode it
// answers. The alert reason (alertCallbackMisses_) is not routed through the
// episode half. typeof-guarded: the pure suites load this file without Util.gs.

/** The department an outbound view's exception days are read for (null = company). */
function obExcDept_(scope) {
  return (scope && !scope.companyView && scope.dept) ? scope.dept : null;
}

/** fn(iso) -> true when `iso` is an exception day for `dept` (never throws). */
function obExcDayFn_(dept) {
  return function (iso) {
    if (typeof exceptionDayFor_ !== 'function') return false;
    try { return !!exceptionDayFor_(iso, dept == null ? null : dept); } catch (e) { return false; }
  };
}

/** " AND <col> NOT IN (...)" for the view's exception days in [from, to] ('' when none). */
function obExcSql_(col, from, to, dept) {
  return (typeof exceptionNotInSql_ === 'function') ? exceptionNotInSql_(col, from, to, dept == null ? null : dept) : '';
}

/** PURE-ish. The episodes whose FIRST attempt is not on an exception day for `dept`. */
function obEpWithoutExceptions_(eps, dept) {
  const isExc = obExcDayFn_(dept);
  return (eps || []).filter(function (ep) { return !isExc(ep.firstIso); });
}

/** The note list ([{date, reason}]) for a view's window, or undefined when there is none. */
function obExcNote_(from, to, dept) {
  return (typeof exceptionDaysNoteFor_ === 'function') ? exceptionDaysNoteFor_(from, to, dept == null ? null : dept) : undefined;
}

/**
 * CE-1: the callback EVENT rows, as a WITH prefix + json_build_object fields.
 * One pass over the scope's abandons in [rangeFrom, toIso] (the prior window
 * through the current one), then:
 *   cbCounts -- every abandon counted by window x kind (queue | direct | menu)
 *               x anonymous x queue: the context figures, and `abandonedTotal`'s
 *               parity with the Inbound report. Rows only, never callers.
 *   cbAb     -- the trackable, QUEUE-REACHED attempts, keyed by a per-request
 *               integer caller key (dense_rank over the hash): the hash itself
 *               never leaves the database.
 *   cbOb     -- every dial to those callers from rangeFrom through
 *               toIso + OUTBOUND_CALLBACK_WINDOW_DAYS (+ extraDays for the
 *               CE-2 drill lists' late tags), by any agent.
 *   cbAns    -- their ANSWERED, external inbound queue calls over the same
 *               span: the "caller got through" events.
 * The engine (obCallbackEpisodes_) does the rest, in JS, for both sources.
 */
function obCallbackEventsSql_(scope, deptQueues, rangeFrom, curFrom, toIso, priorTo, extraDays) {
  // B1/PC-1: attempts are read one window BEFORE rangeFrom (the leading
  // edge) and one window past toIso (join-only); dials + answered calls
  // through the trailing attempts' own window. CE-2: the drill lists read
  // `extraDays` further for their "called back late" / "got through later"
  // tags. The engine's window expiry keeps those events from ever deciding
  // an outcome.
  const rs = obEpReadSpan_(rangeFrom, toIso, extraDays);
  // NUM-3: a DEPARTMENT view reads its callers' attempts on EVERY queue, and
  // marks which are its own (`mine`, the shared dept predicate as a column).
  // Narrowing the read to the dept's queues hid the other teams' episodes, so
  // a dial that another team made for ITS OWN episode -- consumed there in the
  // company view -- fell through as "another team contacted them" here, and a
  // dept's own callback figures disagreed with its row in Callbacks by
  // department. Counts, caller keys and the episodes kept (obEpMineOnly_) are
  // still the dept's own; only the engine's view of the other teams widened.
  const pred = inboundDeptPredicate_(scope.dept, deptQueues);
  const deptView = !!pred;
  const mineSql = deptView ? '(' + pred.replace(/^\s*AND\s+/, '') + ')' : 'TRUE';
  const where = outboundAbandonWhere_({ dept: null }, [], rs.abFrom, rs.abTo);
  // The window label keeps cbCounts' 'cur' / 'pri' rows exactly the windows'
  // own abandons: the edge rows are 'lb' (lookback) and 'post' (trailing),
  // which no count reads.
  const winCase = "CASE WHEN c.call_date > '" + toIso + "'::date THEN 'post' "
    + "WHEN c.call_date >= '" + curFrom + "'::date THEN 'cur' "
    + "WHEN c.call_date < '" + rangeFrom + "'::date THEN 'lb' "
    + (priorTo ? ("WHEN c.call_date <= '" + priorTo + "'::date THEN 'pri' ") : '')
    + "ELSE 'gap' END";
  const span = " BETWEEN '" + rs.evFrom + "'::date AND '" + rs.evTo + "'::date";
  return {
    with: 'WITH cb_ab AS ('
      + 'SELECT c.call_date AS d, c.call_start AS st, c.call_id AS cid, c.caller_hash AS h, '
      +   "lower(trim(coalesce(c.entry_queue,''))) AS q, "
      +   "lower(trim(coalesce(c.abandon_stage,''))) AS stage, "
      +   winCase + ' AS w, '
      +   'COALESCE(' + mineSql + ', FALSE) AS mine '
      + 'FROM inbound_calls c WHERE ' + where + '), '
      + 'cb_k AS (SELECT x.h, (dense_rank() OVER (ORDER BY x.h))::int AS k FROM ('
      +   "SELECT DISTINCT h FROM cb_ab WHERE h IS NOT NULL AND q <> '' AND mine) x)",
    fields:
        "'cbCounts', (SELECT COALESCE(json_agg(json_build_object("
      +   "'w', z.w, 'kind', z.kind, 'anon', z.anon, 'q', z.qq, 'n', z.n)), '[]') FROM ("
      +   "SELECT w, CASE WHEN q <> '' THEN 'queue' WHEN stage = 'direct' THEN 'direct' ELSE 'menu' END AS kind, "
      +   "(h IS NULL) AS anon, CASE WHEN q <> '' THEN q ELSE '' END AS qq, count(*) AS n "
      +   'FROM cb_ab WHERE mine' + obExcSql_('d', rangeFrom, toIso, obExcDept_(scope))   // EXC-3
      +   ' GROUP BY 1, 2, 3, 4) z), '
      // NUM-3: a dept view's rows carry `mine` as a 6th element (a boolean, so
      // the engine's CE-3 `teams` read at that index ignores it); the company
      // view's rows keep their five.
      + "'cbAb', (SELECT COALESCE(json_agg(json_build_array(k.k, a.d::text, a.st, a.q, a.cid"
      +   (deptView ? ', a.mine' : '') + ') '
      +   "ORDER BY k.k, a.d, a.st, a.cid), '[]') "
      +   "FROM cb_ab a JOIN cb_k k ON k.h = a.h WHERE a.q <> ''), "
      + "'cbOb', (SELECT COALESCE(json_agg(json_build_array(k.k, o.call_date::text, o.call_start, "
      +   'o.call_id, o.agent_name, o.connected) ORDER BY k.k, o.call_date, o.call_start, o.call_id), '
      +   "'[]') FROM outbound_calls o JOIN cb_k k ON k.h = o.callee_hash WHERE o.call_date" + span + '), '
      + "'cbAns', (SELECT COALESCE(json_agg(json_build_array(k.k, a.call_date::text, a.call_start, "
      +   "lower(trim(a.entry_queue))) ORDER BY k.k, a.call_date, a.call_start), '[]') "
      +   'FROM inbound_calls a JOIN cb_k k ON k.h = a.caller_hash '
      +   "WHERE a.disposition = 'answered' AND COALESCE(a.is_internal, FALSE) = FALSE "
      +   "AND COALESCE(trim(a.entry_queue),'') <> '' AND a.call_date" + span + '), '
      // B1/PC-2: the last date BOTH per-call tables hold -- what "pending"
      // is judged against (obEpObservedThrough_).
      + "'cbThrough', " + OB_EP_THROUGH_SQL_,
  };
}

// B1/PC-2: the older of the two per-call tables' newest dates, as ISO text.
var OB_EP_THROUGH_SQL_ = '(SELECT LEAST((SELECT max(call_date) FROM inbound_calls), '
  + '(SELECT max(call_date) FROM outbound_calls))::text)';

function computeOutboundReport_(scope) {
  const from = scope.from, to = scope.to;
  const empty = emptyOutboundReport_(scope);
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return outboundSheetFallback_(scope);   // Neon down -> the export tabs

    // from/to are validated ISO. The abandon side reuses the Inbound report's
    // dept-attribution predicate + work-window clause verbatim -- AND (v2)
    // the is_internal exclusion every inbound METRIC query carries -- so the
    // raw abandon count (`abandonedTotal`) is EXACTLY the Inbound report's
    // Abandoned population for the same scope: the two reports must never
    // disagree on what an abandon is. CE-1: the EPISODE population inside it
    // is the queue-reached, trackable subset (obCallbackEpisodes_).
    const deptQueues = scope.companyView ? [] : inboundQueuesForDept_(scope.dept);
    // v2: INV-28 prior window (working-day count) for the delta chips.
    // typeof-guarded: computePriorWindow_ lives in Data.gs.
    const pw = (typeof computePriorWindow_ === 'function') ? computePriorWindow_(from, to) : null;
    const cbDept = obCallbackDeptMap_();   // CE-1: the team map serves EVERY view now

    // NOTE: the agents sub-selects group by agent_name ONLY and never touch
    // outbound_calls.department (the raw CDR org label) -- roster attribution
    // happens dashboard-side. The callback dials are likewise matched from
    // ANY agent and are not limited to the report window's `to` (a last-day
    // abandon's callback may land after it); the engine decides own vs other.
    const agentsSel = outboundAgentsSel_;   // shared with getDeptOutboundSummary (Batch D)
    const ev = obCallbackEventsSql_(scope, deptQueues, pw ? pw.from : from, from, to, pw ? pw.to : null);
    const sql = ev.with
      + ' SELECT json_build_object('
      +   "'agents', " + agentsSel(from, to) + ', '
      +   ev.fields + ', '
      + (pw ? ("'agentsPrior', " + agentsSel(pw.from, pw.to) + ', ') : '')
      +   "'coverageStart', (SELECT MIN(call_date)::text FROM outbound_calls)"
      + ')::text AS j';

    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : null;
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound');
    rs.close(); stmt.close();
    if (!json) return outboundSheetFallback_(scope, (typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('outbound', null) : null);

    const obj = JSON.parse(json);
    return outboundShapeReport_(scope, obj, buildDeptsByAgent_(), cbDept, pw);
  } catch (e) {
    Logger.log('computeOutboundReport_ failed: ' + (e && e.message ? e.message : e));
    // SIG-8: a connection that worked and a read that did not (a timeout, mostly).
    return outboundSheetFallback_(scope, (conn && typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('outbound', e) : null);
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

/**
 * PURE (tests/unit/outbound-report.test.js): roster attribution + KPI
 * derivation over the fetched blob. `deptsByAgent` is the roster map
 * (Data.gs::buildDeptsByAgent_ -- exact INV-04 names, alphabetical homes).
 */
function outboundShapeReport_(scope, obj, deptsByAgent, cbDept, pw) {
  const out = emptyOutboundReport_(scope);
  out.meta.coverageStart = obj.coverageStart || null;
  // PC-12: the dept view covers the dept + its one-level sub-queues. A scope
  // built without the list (older callers) keeps the old own-roster rule.
  const inScope = scope.companyView ? []
    : ((scope.scopeDepts && scope.scopeDepts.length) ? scope.scopeDepts : [scope.dept]);
  out.meta.scopeDepts = inScope.slice();

  // Roster-filter + shape one raw agent list (the same rules serve the
  // current AND the prior window, so the delta chips compare like with
  // like). `counts` receives the disclosure tallies for the CURRENT list.
  const shapeAgents = function (raw, counts) {
    const list = [];
    (raw || []).forEach(function (r) {
      const name = String(r.agent || '');
      const homes = deptsByAgent[name] || [];
      if (counts && !homes.length) counts.unrostered++;
      if (!scope.companyView) {
        // Dept view: ONLY agents on THIS dept's roster or one of its
        // sub-queues' rosters (PC-12; the caveat: never the raw CDR org
        // label). Off-roster/unrostered dialers are counted for the
        // disclosure caption, not silently dropped.
        var scopeDept = null;
        for (var s = 0; s < inScope.length && !scopeDept; s++) {
          if (homes.indexOf(inScope[s]) !== -1) scopeDept = inScope[s];
        }
        if (!scopeDept) { if (counts) counts.offRoster++; return; }
      }
      const obTotal = Number(r.ob_total) || 0;
      const obConnected = Number(r.ob_connected) || 0;
      const obBrief = Number(r.ob_unconn_brief) || 0;
      const obReal = Number(r.ob_unconn_real) || 0;
      const obTalkSec = Number(r.ob_talk_sec) || 0;
      const oc = obCreditedDays_(name, r.ob_days, r.marked_days);   // P7
      list.push({
        agent: name,
        dept: homes.length ? homes.join(', ') : 'Unrostered',
        // PC-12: the in-scope dept this row is grouped under (the parent wins
        // for an agent on both rosters, so no agent is counted twice). null in
        // the company view.
        scopeDept: scope.companyView ? null : scopeDept,
        obTotal: obTotal,
        obConnected: obConnected,
        obConnectRate: obTotal ? Math.round(obConnected / obTotal * 1000) / 10 : null,
        obTalkSec: obTalkSec,
        obAttSec: obConnected ? Math.round(obTalkSec / obConnected) : 0,
        attempts: Number(r.attempts) || 0,
        // Batch D: days with at least one call, and calls per such day.
        obDays: Number(r.ob_days) || 0,
        // P7: ...per CREDITED day; a dash below one credited day.
        obDaysCredited: oc.credited,
        obPartialDays: oc.partial,
        obPerDay: oc.credited >= 1 ? Math.round(obTotal / oc.credited * 10) / 10 : null,
        obUnconnectedBrief: obBrief,
        obUnconnectedReal: obReal,
        obUnconnectedUnknown: Math.max(0, obTotal - obConnected - obBrief - obReal),
      });
    });
    return list;
  };
  const sumKpis = function (list) {
    const k = { agents: 0, obTotal: 0, obConnected: 0, obConnectRate: null,
                obTalkSec: 0, obAttSec: 0, attempts: 0,
                obUnconnectedBrief: 0, obUnconnectedReal: 0, obUnconnectedUnknown: 0,
                briefRingSec: OUTBOUND_BRIEF_RING_SEC_ };
    list.forEach(function (a) {
      k.agents++;
      k.obTotal += a.obTotal; k.obConnected += a.obConnected;
      k.obTalkSec += a.obTalkSec; k.attempts += a.attempts;
      k.obUnconnectedBrief += a.obUnconnectedBrief || 0;
      k.obUnconnectedReal += a.obUnconnectedReal || 0;
      k.obUnconnectedUnknown += a.obUnconnectedUnknown || 0;
    });
    k.obConnectRate = k.obTotal ? Math.round(k.obConnected / k.obTotal * 1000) / 10 : null;
    k.obAttSec = k.obConnected ? Math.round(k.obTalkSec / k.obConnected) : 0;
    return k;
  };

  const counts = { unrostered: 0, offRoster: 0 };
  const agents = shapeAgents(obj.agents, counts);
  out.agents = agents;
  out.meta.unrosteredAgents = counts.unrostered;
  out.meta.offRosterAgents = counts.offRoster;
  // Scope KPIs sum EXACTLY the rows shown (dept view = roster-filtered), so
  // every number reconciles against the table beneath it.
  out.kpis = sumKpis(agents);

  // v2 (R11-M): prior-window activity through the SAME roster filter.
  if (obj.agentsPrior) out.kpisPrior = sumKpis(shapeAgents(obj.agentsPrior, null));

  // CE-1: the callback figures count contact EPISODES (obCallbackEpisodes_,
  // the section below). ONE engine for both windows and both sources -- the
  // Neon fetch and the sheet adapter hand it the same event rows.
  const ctx = obEpContext_(cbDept, deptsByAgent);
  ctx.observedThroughIso = obj.cbThrough || null;   // B1/PC-2: pending vs the loaded data
  const cbCounts = obj.cbCounts || [];
  const evRows = { ab: obj.cbAb || [], ob: obj.cbOb || [], ans: obj.cbAns || [] };
  // NUM-3: a dept view runs the engine over its callers' attempts on every
  // queue and then keeps its own episodes (obEpMineOnly_).
  const mineOnly = function (eps) { return scope.companyView ? eps : obEpMineOnly_(eps, evRows.ab); };
  const excDept = obExcDept_(scope);   // EXC-3 (#81): this view's exception days
  const cur = obEpWithoutExceptions_(
    mineOnly(obCallbackEpisodes_(evRows, Object.assign({}, ctx, { from: scope.from, to: scope.to }))), excDept);
  // CBX-1: the COMPANY figures leave out the excluded departments' callers;
  // the department table keeps their rows (flagged) from the full list.
  const co = scope.companyView ? obCbCompanyScope_(cur, cbCounts, ctx) : { eps: cur, counts: cbCounts };
  out.callback = obEpCallbackBlock_(co.eps, co.counts, 'cur', true);
  const excNote = obExcNote_(scope.from, scope.to, excDept);
  if (excNote) out.callback.exceptionDays = excNote;   // absent when none: the payload is what it was
  if (scope.companyView) {
    out.callback.excludedDepts = OB_CB_COMPANY_EXCLUDED_DEPTS_.slice();
    // GCA-1: CBX-1 took the excluded departments' callers out of
    // `abandonedTotal`, which made it stop matching the Inbound report's
    // Abandoned figure -- the comparison runOutboundVettingCheck makes. This
    // is that figure again: every abandon in the window, before the exclusion.
    out.callback.abandonedTotalAll = obEpCounts_(cbCounts, 'cur').abandonedTotal;
  }
  // B1/PC-2: disclosed, so a lagging ingest reads as "calls loaded through X"
  // rather than as a wave of "not called back".
  out.callback.dataThrough = obj.cbThrough || null;
  out.callback.dataLagging = obEpDataLagging_(obj.cbThrough, ctx.todayIso);
  const series = obEpSeries_(co.eps);
  out.daily = series.daily;             // per FIRST-attempt day: {date, episodes, own, other, ratePct}
  out.callbackByHour = series.byHour;   // (6) by the first attempt's hour: {hour, episodes, own, ratePct}
  // v2: the prior window through the SAME engine (delta chips compare like with like).
  if (pw && obj.cbAb) {
    const priAll = obEpWithoutExceptions_(
      mineOnly(obCallbackEpisodes_(evRows, Object.assign({}, ctx, { from: pw.from, to: pw.to }))), excDept);
    const pco = scope.companyView ? obCbCompanyScope_(priAll, cbCounts, ctx) : { eps: priAll, counts: cbCounts };
    const p = obEpCallbackBlock_(pco.eps, pco.counts, 'pri', false);
    out.callbackPrior = {
      episodes: p.episodes, own: p.own, ownPct: p.ownPct, ownConnectedPct: p.ownConnectedPct,
      otherPct: p.otherPct, gotThroughPct: p.gotThroughPct,
    };
  }
  // v5 (CB-1), on CE-1's unit: company view only; its total reconciles with `callback`.
  if (scope.companyView) out.callbackByDept = obEpByDept_(cur, cbCounts, ctx, deptsByAgent, co);
  return out;
}

// ---------------------------------------------------------------------------
// v5 (CB-1): the per-dept callback table (docs/outbound-callback-dept-plan.md
// Part 1; owner rulings 2026-09-15 + 2026-09-28), REBUILT ON EPISODES by CE-1
// (owner 2026-10-09; docs/next-steps.md "Callback episodes + direct lines").
//
// One row per dept: of the contact EPISODES on the dept's queues, how many
// its own team called back, how many another team contacted (may be
// unrelated), how many got through on their own, and how many are pending or
// were not called back. obEpByDept_ (below) builds it; the episode rules are
// in the CE-1 section after obCallbackDeptMap_.
//   * Row axis = the abandon's ENTRY QUEUE, through the queue's OWNER dept(s)
//     (obCallbackDeptMap_().ownersOf). The on-hold arm of
//     inboundDeptPredicate_ requires disposition='answered', so for this
//     population the entry queue is the whole rule.
//   * A parent's row includes its children's episodes; a queue mapped to TWO
//     depts (M2) lands in both rows, which is why the TOTAL row is computed
//     once, over every episode, and never by summing rows. A queue mapped to
//     NO dept gets its own row, so the rows never silently lose calls -- and
//     the headline (`total.mappedOwnPct`) leaves that row out.
//   * Invariant: own + gotThrough + other + pending + none === episodes.
//   * "Connected" includes voicemail -- an UPPER bound on callers reached.
//   * The clock runs from the episode's FIRST attempt, handoff time included
//     (ruling 2026-09-15 -- never netted out).
// ---------------------------------------------------------------------------

var OB_CB_UNMAPPED_LABEL_ = 'Not mapped to a department';

// CBX-1 (owner 2026-11-02): departments whose callers are NOT counted in the
// COMPANY-WIDE callback figures. CSR is the front line: its callers are
// calling for other departments, so it is not expected to call every one of
// them back, and counting it would make the company rate mostly a CSR rate.
// A listed department's SUB-QUEUES are left out with it (owner: Spanish, CSR's
// sub-queue, too). Their rows stay in the department table, flagged
// `excludedFromTotal` -- that table (callbackByDept) is stripped for every
// non-admin (GCA-5), so they are only ever shown to an admin. An episode is left out only when EVERY team that owns its
// queue is listed (a queue shared with another department stays in). A
// department's own view is unchanged.
var OB_CB_COMPANY_EXCLUDED_DEPTS_ = ['CSR'];

/** PURE. fn(team) -> true when the team is listed, or a sub-queue of one. */
function obCbCompanyExcludedFn_(parentOf) {
  var list = {};
  OB_CB_COMPANY_EXCLUDED_DEPTS_.forEach(function (d) { list[d] = true; });
  var p = parentOf || {};
  return function (team) { return !!(team && (list[team] || (p[team] && list[p[team]]))); };
}

/**
 * PURE. The company view's episodes and counts without the excluded teams':
 * { eps, counts }. An episode with no team (an unmapped queue) stays in.
 */
function obCbCompanyScope_(eps, counts, ctx) {
  var ex = obCbCompanyExcludedFn_(ctx && ctx.parentOf);
  var ownersOf = (ctx && ctx.ownersOf) || {};
  var allEx = function (teams) { return !!(teams && teams.length) && teams.every(ex); };
  return {
    eps: (eps || []).filter(function (ep) { return !allEx(ep.teams); }),
    counts: (counts || []).filter(function (r) {
      return !(r && r.kind === 'queue' && allEx(ownersOf[String(r.q == null ? '' : r.q)] || []));
    })
  };
}
var OB_CB_UNMAPPED_QUEUES_MAX_ = 10;

/**
 * The queue->dept pairs (lower-cased queue names, child-inclusive, deduped)
 * plus the one-level parent/child relations, from the SAME accessors every
 * inbound scope uses. CE-1 adds `ownersOf`: queue -> the depts whose OWN list
 * (no children) holds it -- an episode's TEAM.
 * `{ pairs:[{queue,dept}], ownersOf:{}, childrenOf:{}, parentOf:{} }`.
 */
function obCallbackDeptMap_() {
  var depts = getAllDepartments_();
  var real = {};
  depts.forEach(function (d) { real[d] = true; });
  var pairs = [], seen = {}, childrenOf = {}, parentOf = {}, ownersOf = {};
  depts.forEach(function (d) {
    (inboundQueuesForDept_(d, { includeChildren: false }) || []).forEach(function (q) {
      var k = String(q == null ? '' : q).trim().toLowerCase();
      if (!k) return;
      var o = ownersOf[k] || (ownersOf[k] = []);
      if (o.indexOf(d) === -1) o.push(d);
    });
    (inboundQueuesForDept_(d) || []).forEach(function (q) {
      var k = String(q == null ? '' : q).trim().toLowerCase();
      if (!k || seen[k + '\u0000' + d]) return;
      seen[k + '\u0000' + d] = true;
      pairs.push({ queue: k, dept: d });
    });
    var kids = (typeof inboundChildDepts_ === 'function' ? inboundChildDepts_(d) : [])
      .filter(function (c) { return real[c] && c !== d; });
    childrenOf[d] = kids;
    kids.forEach(function (c) { if (!parentOf[c]) parentOf[c] = d; });
  });
  return { pairs: pairs, ownersOf: ownersOf, childrenOf: childrenOf, parentOf: parentOf };
}

// ---------------------------------------------------------------------------
// CE-1 (owner 2026-10-09): the callback rate counts contact EPISODES.
// docs/next-steps.md "Callback episodes + direct lines" carries the rulings and
// the measurements behind them; the rules, in one place:
//
//   * POPULATION: trackable abandons that REACHED A QUEUE. A phone-menu hang-up
//     (no queue reached) or a hang-up on a person's line is not a callback
//     obligation of any team in this view; both are counted and shown as
//     labelled context (cbCounts), never in the rate.
//   * ONE EPISODE = one caller trying to reach one TEAM. A queue's team is the
//     dept whose OWN queue list holds it (obCallbackDeptMap_().ownersOf); a
//     queue mapped to no dept is the unmapped team ''.
//   * An unanswered attempt OPENS an episode; a later attempt to the same team
//     JOINS it while it is open and within OUTBOUND_CALLBACK_WINDOW_DAYS of the
//     previous attempt's date. It CLOSES on an own-team dial (a dialer on the
//     roster of the team's FAMILY -- the team, its one-level parent, its
//     one-level children) or on an answered inbound call from the caller on a
//     family queue ("got through"). A dial from another team does NOT close it.
//   * OUTCOME, in precedence: own > gotThrough > other (an unconsumed
//     other-team dial inside the window) > pending (deadline >= today, script
//     TZ) > none. The five partition the episodes.
//   * A dial that closes its own team's open episode is CONSUMED: it is never
//     "another team" for the caller's other open episodes (ruling 5).
//   * Delay runs from the episode's FIRST attempt. An own dial that did not
//     connect still closes the episode (the agent did their part); phone tag
//     shows as a low connected rate, never as a failure.
//
// ONE pure engine, fed raw event rows by BOTH sources (the Neon fetch in
// computeOutboundReport_ and the sheet adapter obBuildBlobFromGrids_), so the
// two cannot drift the way two aggregate implementations did.
// ---------------------------------------------------------------------------

// Event-row layouts (arrays, to keep the Neon blob small). `k` is a
// per-request integer caller key -- the hash never leaves the database.
//   ab:  [k, isoDate, 'HH:MM:SS'|null, queueLower, callId]   unanswered attempt
//        CE-3 (direct lines) appends [.., teams[], lineOwner]: the team comes
//        from the line owner's roster, not a queue.
//   ob:  [k, isoDate, 'HH:MM:SS'|null, callId, agentName, connected]  a dial
//   ans: [k, isoDate, 'HH:MM:SS'|null, queueLower]            answered inbound
//        CE-3 appends [.., person]: an answered call to a person's line has no
//        queue, so its team is that person's roster homes.

/** PURE. The team key + member list for a queue: owners sorted, '+'-joined; '' unmapped.
 *  CE-3: an explicit `teams` list (a direct-line attempt's owner homes) wins. */
function obEpTeamOf_(q, ownersOf, teams) {
  var owners = Array.isArray(teams) ? teams
    : ((ownersOf && ownersOf[String(q == null ? '' : q)]) || []);
  var sorted = owners.slice().sort();
  return { key: sorted.join('+'), teams: sorted };
}

/** PURE. The depts an ANSWERED call reached: its queue's owners, or (CE-3, no
 *  queue) the homes of the person whose line it rang. */
function obEpAnsOwners_(q, person, ownersOf, homesOf) {
  if (q) return (ownersOf && ownersOf[q]) || [];
  return person && homesOf ? (homesOf(person) || []) : [];
}

/** PURE. The family set {dept: true} of a team list (each team, its parent, its children). */
function obEpFamily_(teams, parentOf, childrenOf) {
  var fam = {};
  (teams || []).forEach(function (t) {
    fam[t] = true;
    if (parentOf && parentOf[t]) fam[parentOf[t]] = true;
    ((childrenOf && childrenOf[t]) || []).forEach(function (c) { fam[c] = true; });
  });
  return fam;
}

/**
 * PURE (NUM-3). A department view's episodes: those with at least one attempt
 * on the dept's own queues. `abRows` are the attempt rows the engine ran over;
 * a row whose 6th element is exactly `false` is another team's attempt (read
 * only so the engine could consume that team's own dials). A row without the
 * flag is the dept's own, so five-element rows keep every episode.
 */
function obEpMineOnly_(eps, abRows) {
  var notMine = {}, any = false;
  (abRows || []).forEach(function (r) {
    if (r && r[5] === false) { notMine[String(r[1] || '') + '|' + String(r[4] == null ? '' : r[4])] = true; any = true; }
  });
  if (!any) return eps || [];
  return (eps || []).filter(function (ep) {
    return (ep.attempts || []).some(function (a) { return !notMine[a.iso + '|' + a.id]; });
  });
}

/**
 * PURE (tests/unit/outbound-episodes.test.js). Runs the episode rules over the
 * event rows and returns every episode whose FIRST attempt falls in
 * [ctx.from, ctx.to].
 *
 * B1/PC-1: the window has EDGES, and the rules run across both.
 *   * LEADING: attempts from ctx.from - windowDays are swept too, so an
 *     in-window attempt that continues an episode opened before the window
 *     JOINS it (and is not counted) instead of opening a new one. windowDays
 *     of lookback is exact: an attempt can only join an episode whose previous
 *     attempt is within windowDays of it. Episodes that start before ctx.from
 *     are dropped from the output, so per-day views add up to the week.
 *   * TRAILING: an attempt after ctx.to never opens a COUNTED episode, but it
 *     JOINS an open one (extending its deadline, as the join rule says). When
 *     there is none to join it opens a HIDDEN one, dropped from the output
 *     like the lookback's (F30) -- so its own team's dial is consumed by it,
 *     exactly as in a wider view, and never reads as "another team" on this
 *     caller's in-window episode. Per-day OUTCOMES then add up to the week, not
 *     just the counts. The event fetchers read one window of such attempts
 *     (OB_EP_TRAIL_DAYS_).
 * The fetchers widen their reads to match (obEpReadSpan_).
 *
 * B1/PC-2: "pending" is judged against the calls actually LOADED, not the
 * clock: an episode is pending while its deadline is after
 * min(ctx.observedThroughIso, yesterday). With the data current through
 * yesterday that is the old "deadline >= today" rule; while an ingest lags
 * (overnight, or an outage) an episode is not called "not called back" for
 * days whose dials were never loaded.
 *
 * ctx: { from, to, todayIso, windowDays, observedThroughIso (optional),
 *        ownersOf: {queueLower: [dept]},
 *        parentOf: {dept: parent}, childrenOf: {dept: [child]},
 *        homesOf: function(agent) -> [dept] }
 *
 * Episode: { k, teamKey, teams, firstIso, firstHms, attempts: [{iso, hms, id, q}],
 *            outcome, delaySec, connected, agent, dial }  -- delay/connected/
 * agent/dial describe the event that DECIDED the outcome (own dial, answered
 * call or the first unconsumed other-team dial; `dial` = {iso, hms, id} of a
 * deciding DIAL, CE-2's path into the callback); null for pending / none.
 */
function obCallbackEpisodes_(ev, ctx) {
  ev = ev || {};
  var win = Number(ctx.windowDays) || OUTBOUND_CALLBACK_WINDOW_DAYS;
  var ownersOf = ctx.ownersOf || {};
  var homesOf = ctx.homesOf || function () { return []; };
  var famCache = {};
  var familyOf = function (team) {
    if (!famCache[team.key]) famCache[team.key] = obEpFamily_(team.teams, ctx.parentOf, ctx.childrenOf);
    return famCache[team.key];
  };
  // PC-1: the leading edge (a malformed `from` -- no window to widen -- keeps itself).
  var lookFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(ctx.from || '')) ? obDaysAfterIso_(ctx.from, -win) : ctx.from;
  var observed = obEpObservedThrough_(ctx);         // PC-2: pending vs loaded data

  // Group every event by caller key, tagged with its type for the sweep.
  // Tie order inside one second: attempt, then answered call, then dial -- an
  // abandon and a dial stamped the same second count the dial as AFTER it
  // (the old lateral's `>=`).
  var byK = {};
  var push = function (k, e) { (byK[k] || (byK[k] = [])).push(e); };
  (ev.ab || []).forEach(function (r) {
    var iso = String(r[1] || '');
    if (!iso || iso < lookFrom) return;   // PC-1: lookback attempts can only absorb later ones
    push(r[0], { t: 0, iso: iso, hms: r[2] || null, ord: obOrdinal_(iso, r[2]),
                 late: iso > ctx.to,   // PC-1: past the window -- joins, opens only a hidden episode (F30)
                 q: String(r[3] == null ? '' : r[3]), id: String(r[4] == null ? '' : r[4]),
                 teams: Array.isArray(r[5]) ? r[5] : null,                  // CE-3
                 owner: r.length > 6 ? String(r[6] == null ? '' : r[6]) : null });
  });
  (ev.ans || []).forEach(function (r) {
    var iso = String(r[1] || '');
    if (!iso || !byK[r[0]]) return;
    push(r[0], { t: 1, iso: iso, hms: r[2] || null, ord: obOrdinal_(iso, r[2]),
                 q: String(r[3] == null ? '' : r[3]), id: '',
                 person: r.length > 4 ? String(r[4] == null ? '' : r[4]).trim() : '' });   // CE-3
  });
  (ev.ob || []).forEach(function (r) {
    var iso = String(r[1] || '');
    if (!iso || !byK[r[0]]) return;
    push(r[0], { t: 2, iso: iso, hms: r[2] || null, ord: obOrdinal_(iso, r[2]),
                 id: String(r[3] == null ? '' : r[3]),
                 agent: String(r[4] == null ? '' : r[4]).trim(),
                 connected: r[5] === true || String(r[5]).toUpperCase() === 'TRUE' });
  });

  var out = [];
  Object.keys(byK).forEach(function (k) {
    var evs = byK[k];
    if (!evs.some(function (e) { return e.t === 0; })) return;
    evs.sort(function (a, b) {
      return (a.ord - b.ord) || (a.t - b.t) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    var open = [];   // this caller's open episodes
    var finalize = function (ep) {
      if (!ep.outcome) {
        if (ep.other) {
          ep.outcome = 'other';
          ep.delaySec = ep.other.delay; ep.connected = ep.other.connected; ep.agent = ep.other.agent;
          ep.dial = ep.other.dial;
        } else {
          ep.outcome = (ep.deadline > observed) ? 'pending' : 'none';
          ep.delaySec = null; ep.connected = false; ep.agent = null; ep.dial = null;
        }
      }
      delete ep.other; delete ep.deadline; delete ep.family; delete ep.firstOrd;
      // PC-1: an episode opened in the lookback absorbed its in-window
      // attempts; it started outside the window, so it is not this window's.
      // F30: the same holds on the trailing edge -- an episode opened by a
      // late attempt exists only so it can consume its own team's dial.
      if (ep.firstIso >= ctx.from && !(ep.firstIso > ctx.to)) out.push(ep);
    };
    evs.forEach(function (e) {
      // Expire every open episode whose window has passed this event.
      open = open.filter(function (ep) {
        if (e.iso > ep.deadline) { finalize(ep); return false; }
        return true;
      });
      if (e.t === 0) {
        var team = obEpTeamOf_(e.q, ownersOf, e.teams);
        var att = { iso: e.iso, hms: e.hms, id: e.id, q: e.q };
        if (e.owner !== null) att.owner = e.owner;   // CE-3: whose line it rang
        for (var i = 0; i < open.length; i++) {
          if (open[i].teamKey === team.key) {
            open[i].attempts.push(att);
            open[i].deadline = obDaysAfterIso_(e.iso, win);
            return;
          }
        }
        // PC-1: an attempt past the window never opens a COUNTED episode.
        // F30 (broad-scan 2026-10-14): it still opens a hidden one (dropped
        // by finalize, like the lookback's), so that its own team's dial is
        // CONSUMED here exactly as it is in a view where that day is inside
        // the window. Returning early let the dial fall through as "another
        // team" on this caller's in-window episode, so a one-day view called
        // an episode 'other' that the week view called 'none'.
        open.push({ k: Number(k), teamKey: team.key, teams: team.teams, family: familyOf(team),
                    firstIso: e.iso, firstHms: e.hms, firstOrd: e.ord, attempts: [att],
                    deadline: obDaysAfterIso_(e.iso, win), outcome: null, other: null,
                    delaySec: null, connected: false, agent: null, dial: null });
      } else if (e.t === 1) {
        var owners = obEpAnsOwners_(e.q, e.person, ownersOf, homesOf);
        open = open.filter(function (ep) {
          var hit = owners.some(function (d) { return ep.family[d]; });
          if (!hit) return true;
          ep.outcome = 'gotThrough'; ep.delaySec = e.ord - ep.firstOrd;
          ep.connected = false; ep.agent = null; ep.dial = null;
          finalize(ep);
          return false;
        });
      } else {
        var homes = homesOf(e.agent) || [];
        var consumed = false;
        open = open.filter(function (ep) {
          var own = homes.some(function (d) { return ep.family[d]; });
          if (!own) return true;
          consumed = true;
          ep.outcome = 'own'; ep.delaySec = e.ord - ep.firstOrd;
          ep.connected = e.connected; ep.agent = e.agent;
          ep.dial = { iso: e.iso, hms: e.hms, id: e.id };   // CE-2: the "↳ path" into the callback
          finalize(ep);
          return false;
        });
        if (!consumed) {
          open.forEach(function (ep) {
            if (!ep.other) {
              ep.other = { delay: e.ord - ep.firstOrd, connected: e.connected, agent: e.agent,
                           dial: { iso: e.iso, hms: e.hms, id: e.id } };
            }
          });
        }
      }
    });
    open.forEach(finalize);
  });
  // Deterministic order: first attempt, then caller key.
  out.sort(function (a, b) {
    return (a.firstIso < b.firstIso ? -1 : a.firstIso > b.firstIso ? 1 : 0)
      || (String(a.firstHms || '') < String(b.firstHms || '') ? -1 : String(a.firstHms || '') > String(b.firstHms || '') ? 1 : 0)
      || (a.k - b.k) || (a.teamKey < b.teamKey ? -1 : a.teamKey > b.teamKey ? 1 : 0);
  });
  return out;
}

/**
 * PURE (B1/PC-2). The last date whose calls the engine can treat as SEEN:
 * the loaded-data date (ctx.observedThroughIso -- the older of the inbound
 * and outbound per-call tables), capped at yesterday. Absent or malformed,
 * yesterday -- which reproduces the old "deadline >= today" rule exactly.
 */
function obEpObservedThrough_(ctx) {
  var yesterday = obDaysAfterIso_(ctx.todayIso, -1);
  var o = String((ctx && ctx.observedThroughIso) || '');
  return (/^\d{4}-\d{2}-\d{2}$/.test(o) && o < yesterday) ? o : yesterday;
}

// B1/PC-1: the engine sweeps attempts from `from - window` (the leading
// edge) and lets attempts up to OB_EP_TRAIL_DAYS_ past `to` join (the
// trailing edge). The trailing read is ONE window: a chain of two or more
// joining attempts past `to` keeps the deadline of the first -- a bounded,
// documented approximation for windows that end in the past.
var OB_EP_TRAIL_DAYS_ = OUTBOUND_CALLBACK_WINDOW_DAYS;

/**
 * PURE (B1/PC-1). The read span every episode event fetcher uses, so the four
 * of them (Neon + sheet, queue + direct) widen identically:
 *   abFrom / abTo   -- the unanswered attempts: one window of lookback before
 *                      `rangeFrom`, OB_EP_TRAIL_DAYS_ of join-only attempts past `to`;
 *   evFrom / evTo   -- the dials + answered calls: from the lookback through the
 *                      trailing attempts' own window (+ `extraDays` for the
 *                      CE-2 late tags).
 */
function obEpReadSpan_(rangeFrom, toIso, extraDays) {
  var win = OUTBOUND_CALLBACK_WINDOW_DAYS;
  var lb = obDaysAfterIso_(rangeFrom, -win);
  return {
    abFrom: lb,
    abTo: obDaysAfterIso_(toIso, OB_EP_TRAIL_DAYS_),
    evFrom: lb,
    evTo: obDaysAfterIso_(toIso, OB_EP_TRAIL_DAYS_ + win + (Number(extraDays) || 0)),
  };
}

/** PURE (B1/PC-2). True when the loaded data stops before yesterday -- the
 *  "pending" figures are then held open for the days not yet loaded. */
function obEpDataLagging_(observedIso, todayIso) {
  var o = String(observedIso || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(o) && o < obDaysAfterIso_(todayIso, -1);
}

/** PURE. Median of the non-negative values (the percentile_cont(0.5) convention). */
function obMedianNonNeg_(xs) {
  var v = (xs || []).filter(function (x) { return x != null && x >= 0; }).sort(function (a, b) { return a - b; });
  if (!v.length) return null;
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
}

/** PURE. One decimal percentage; null on a zero denominator. */
function obPct1_(n, d) { return d ? Math.round(n / d * 1000) / 10 : null; }

/**
 * PURE. The episode figures for one set of episodes. Every rate divides by
 * `episodes`, so the five outcome rates sum to 100 (± rounding) and the tiles
 * can be read side by side.
 */
function obSummarizeEpisodes_(eps, withDetail) {
  var s = { episodes: 0, attempts: 0, repeatEpisodes: 0,
            own: 0, ownConnected: 0, gotThrough: 0, other: 0, otherConnected: 0,
            pending: 0, none: 0 };
  var ownDelays = [];
  (eps || []).forEach(function (ep) {
    s.episodes++;
    var n = ep.attempts.length;
    s.attempts += n;
    if (n >= 2) s.repeatEpisodes++;
    s[ep.outcome]++;
    if (ep.outcome === 'own') {
      if (ep.connected) s.ownConnected++;
      ownDelays.push(ep.delaySec);
    } else if (ep.outcome === 'other' && ep.connected) {
      s.otherConnected++;
    }
  });
  s.ownPct = obPct1_(s.own, s.episodes);
  s.ownConnectedPct = obPct1_(s.ownConnected, s.episodes);
  s.gotThroughPct = obPct1_(s.gotThrough, s.episodes);
  s.otherPct = obPct1_(s.other, s.episodes);
  s.pendingPct = obPct1_(s.pending, s.episodes);
  s.nonePct = obPct1_(s.none, s.episodes);
  if (withDetail) {
    var med = obMedianNonNeg_(ownDelays);
    s.medianCallbackSec = med == null ? null : Math.round(med);
    s.delayBuckets = outboundBucketDelays_(ownDelays);
  }
  return s;
}

/**
 * PURE. The raw abandon counts (cbCounts rows {w, kind, anon, q, n}) for one
 * window -> the context figures. `abandonedTotal` keeps its pre-CE-1 meaning
 * (every abandon in the scope -- the Inbound report's Abandoned population,
 * which runOutboundVettingCheck certifies parity against).
 */
function obEpCounts_(rows, w) {
  var c = { abandonedTotal: 0, abandonedAnonymous: 0, queueAbandons: 0, queueAnonymous: 0,
            abandonedTracked: 0, phoneMenuAbandons: 0, directLineAbandons: 0 };
  (rows || []).forEach(function (r) {
    if (r.w !== w) return;
    var n = Number(r.n) || 0;
    var anon = r.anon === true || String(r.anon) === 'true';
    c.abandonedTotal += n;
    if (anon) c.abandonedAnonymous += n;
    if (r.kind === 'queue') {
      c.queueAbandons += n;
      if (anon) c.queueAnonymous += n; else c.abandonedTracked += n;
    } else if (r.kind === 'direct') {
      c.directLineAbandons += n;
    } else {
      c.phoneMenuAbandons += n;
    }
  });
  return c;
}

/** PURE. Episodes -> the per-day series (by FIRST attempt) and the hour cut. */
function obEpSeries_(eps) {
  var days = {}, hours = {};
  (eps || []).forEach(function (ep) {
    var d = days[ep.firstIso] || (days[ep.firstIso] = { date: ep.firstIso, episodes: 0, own: 0, other: 0 });
    d.episodes++;
    if (ep.outcome === 'own') d.own++;
    else if (ep.outcome === 'other') d.other++;
    var hh = /^\d{1,2}:\d{2}:\d{2}$/.test(String(ep.firstHms || '')) ? parseInt(ep.firstHms, 10) : NaN;
    if (!isFinite(hh)) return;   // no start time -> no hour axis (it still counts per day)
    var b = hours[hh] || (hours[hh] = { hour: hh, episodes: 0, own: 0 });
    b.episodes++;
    if (ep.outcome === 'own') b.own++;
  });
  var daily = Object.keys(days).sort().map(function (k) {
    var x = days[k];
    x.ratePct = obPct1_(x.own, x.episodes);
    return x;
  });
  var byHour = Object.keys(hours).map(function (k) { return hours[k]; })
    .sort(function (a, b) { return a.hour - b.hour; })
    .map(function (x) { x.ratePct = obPct1_(x.own, x.episodes); return x; });
  return { daily: daily, byHour: byHour };
}

/**
 * PURE (outbound-callback-dept.test.js). The company view's per-dept table
 * over episodes (CB-1's table, rebuilt on CE-1's unit).
 *
 *   * A row holds the episodes of its OWN team plus its one-level children's
 *     (a parent covers its sub-queues); a child row holds its own. An episode
 *     on a queue mapped to two depts lands in both rows, which is why the
 *     TOTAL is computed once over every episode, never by summing rows.
 *   * Episodes on queues mapped to no dept get their own row, so rows never
 *     silently lose calls -- and the HEADLINE (`total.mappedOwnPct`) leaves
 *     that row out: no team can own a callback it was never mapped to.
 *   * byCaller names who decided each own / other outcome, by roster home.
 */
function obEpByDept_(eps, counts, ctx, deptsByAgent, totalScope) {
  var parentOf = ctx.parentOf || {}, childrenOf = ctx.childrenOf || {};
  var ownersOf = ctx.ownersOf || {};
  var homesOf = function (a) { return (a && deptsByAgent && deptsByAgent[a]) || []; };
  var rowsOf = function (teams) {
    if (!teams.length) return [''];
    var set = {};
    teams.forEach(function (t) { set[t] = true; if (parentOf[t]) set[parentOf[t]] = true; });
    return Object.keys(set);
  };
  var groups = {};
  (eps || []).forEach(function (ep) {
    rowsOf(ep.teams).forEach(function (d) { (groups[d] || (groups[d] = [])).push(ep); });
  });
  // Anonymous queue abandons per row (they are counted, never episodes).
  var anonBy = {}, unm = {};
  (counts || []).forEach(function (r) {
    if (r.w !== 'cur' || r.kind !== 'queue') return;
    var q = String(r.q == null ? '' : r.q);
    var n = Number(r.n) || 0;
    var anon = r.anon === true || String(r.anon) === 'true';
    var owners = ownersOf[q] || [];
    if (anon) rowsOf(owners).forEach(function (d) { anonBy[d] = (anonBy[d] || 0) + n; });
    if (!owners.length) {
      var u = unm[q] || (unm[q] = { queue: q || '(no entry queue)', tracked: 0, total: 0 });
      u.total += n;
      if (!anon) u.tracked += n;
    }
  });
  Object.keys(anonBy).forEach(function (d) { if (!groups[d]) groups[d] = []; });

  var rows = Object.keys(groups).map(function (d) {
    var list = groups[d];
    var unmapped = d === '';
    var s = obSummarizeEpisodes_(list, false);
    s.medianCallbackSec = (function () {
      var m = obMedianNonNeg_(list.filter(function (e) { return e.outcome === 'own'; })
        .map(function (e) { return e.delaySec; }));
      return m == null ? null : Math.round(m);
    })();
    var by = {}, tallies = { multiRoster: 0, unrostered: 0, noAgent: 0 };
    list.forEach(function (ep) {
      if (ep.outcome !== 'own' && ep.outcome !== 'other') return;
      var agent = String(ep.agent == null ? '' : ep.agent).trim();
      var homes = homesOf(agent);
      var label;
      if (!agent) { label = 'No agent recorded'; tallies.noAgent++; }
      else if (!homes.length) { label = 'Unrostered'; tallies.unrostered++; }
      else {
        if (homes.length > 1) tallies.multiRoster++;
        label = homes.join(' + ');
      }
      var key = ep.outcome + '\u0000' + label;
      var b = by[key] || (by[key] = { label: label, kind: ep.outcome, calledBack: 0, connected: 0 });
      b.calledBack++;
      if (ep.connected) b.connected++;
    });
    s.byCaller = Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) {
      if (a.kind !== b.kind) return a.kind === 'own' ? -1 : 1;
      return (b.calledBack - a.calledBack) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
    });
    s.tallies = tallies;
    s.dept = unmapped ? OB_CB_UNMAPPED_LABEL_ : d;
    s.unmapped = unmapped;
    s.parent = unmapped ? null : (parentOf[d] || null);
    s.abandonedAnonymous = anonBy[d] || 0;
    // CBX-1: the row stays; the company total leaves its callers out.
    s.excludedFromTotal = !unmapped && obCbCompanyExcludedFn_(parentOf)(d);
    return s;
  });
  rows.sort(function (a, b) {
    if (a.unmapped !== b.unmapped) return a.unmapped ? 1 : -1;
    return a.dept < b.dept ? -1 : a.dept > b.dept ? 1 : 0;
  });

  // CBX-1: the TOTAL row is the company figure -- the excluded departments'
  // callers out (totalScope, from obCbCompanyScope_); the rows above keep them.
  var tEps = totalScope ? totalScope.eps : eps;
  var tCounts = totalScope ? totalScope.counts : counts;
  var total = obSummarizeEpisodes_(tEps, false);
  total.medianCallbackSec = (function () {
    var m = obMedianNonNeg_((tEps || []).filter(function (e) { return e.outcome === 'own'; })
      .map(function (e) { return e.delaySec; }));
    return m == null ? null : Math.round(m);
  })();
  var mapped = (tEps || []).filter(function (e) { return e.teams.length; });
  total.mappedEpisodes = mapped.length;
  total.excludedEpisodes = Math.max(0, (eps || []).length - (tEps || []).length);   // CBX-1
  total.mappedOwn = mapped.filter(function (e) { return e.outcome === 'own'; }).length;
  total.mappedOwnPct = obPct1_(total.mappedOwn, total.mappedEpisodes);
  var c = obEpCounts_(tCounts, 'cur');
  total.abandonedAnonymous = c.queueAnonymous;
  total.phoneMenuAbandons = c.phoneMenuAbandons;
  total.directLineAbandons = c.directLineAbandons;

  var unmList = Object.keys(unm).map(function (k) { return unm[k]; })
    .sort(function (a, b) { return (b.tracked - a.tracked) || (a.queue < b.queue ? -1 : a.queue > b.queue ? 1 : 0); });
  return {
    rows: rows,
    total: total,
    excludedDepts: rows.filter(function (r) { return r.excludedFromTotal; }).map(function (r) { return r.dept; }),
    unmappedQueues: unmList.slice(0, OB_CB_UNMAPPED_QUEUES_MAX_),
    unmappedQueueCount: unmList.length,
  };
}


/** CE-1. The engine context every call shares: today, the window, the team map, the roster. */
function obEpContext_(cbDept, deptsByAgent) {
  var m = cbDept || {};
  return {
    todayIso: obTodayIso_(),                 // PCR-3: the script-TZ "today"
    windowDays: OUTBOUND_CALLBACK_WINDOW_DAYS,
    ownersOf: m.ownersOf || {},
    parentOf: m.parentOf || {},
    childrenOf: m.childrenOf || {},
    homesOf: function (a) { return (a && deptsByAgent && deptsByAgent[a]) || []; },
  };
}

/** PURE. The `callback` block: episode figures + the window's raw abandon counts. */
function obEpCallbackBlock_(eps, counts, w, withDetail) {
  var s = obSummarizeEpisodes_(eps, withDetail);
  var c = obEpCounts_(counts, w);
  Object.keys(c).forEach(function (k) { s[k] = c[k]; });
  return s;
}

/**
 * (5) Email the Outbound report (current view) to the CALLER.
 *
 * The gap this closes: Inbound, Individual and Insights all have one and
 * Outbound did not, so the callback rate -- the number most worth noticing
 * without being asked -- was the one you had to go and look up.
 *
 * Same auth + scope as getOutboundReport (it goes through the SAME resolver,
 * so the vetting gate and the per-dept pinning apply identically) and it
 * RECOMPUTES from the same params, so the email cannot disagree with the
 * screen it was sent from. Charts stay in the web app -- the Insights-email
 * precedent -- but the delay distribution ships as text, because a
 * distribution is the part a median was hiding.
 *
 * R28/R30: sent through sendAppEmail_ (BCCs the first admin unless EMAIL_BCC
 * says otherwise) and rendered through ekShellHtml_ WITH a band, like every
 * other report email -- `app-email.test.js` and `email-kit-v2.test.js` sweep
 * for both.
 */
function sendOutboundReportEmail(req) {
  const scope = outboundResolveRequest_(req);
  const email = (scope.user && scope.user.email) || Session.getActiveUser().getEmail();
  assertReportEmailThrottle_(email);   // SEC-2
  const data = computeOutboundReport_(scope);
  if (!data || data.meta.available === false) {
    throw new Error('The Outbound report is unavailable right now — try again shortly.');
  }
  obMarkUnmapped_(scope, data);   // F31: the email path never set it
  const caveats = obEmailCaveats_(data);
  const meta = data.meta || {};
  const k = data.kpis || {};
  const cb = data.callback || {};
  const cbp = data.callbackPrior || {};
  const scopeLabel = meta.companyView ? 'All departments' : (meta.department || '');
  const dateLabel = (meta.from || '') + ' – ' + (meta.to || '');

  // The callback block leads, because it is the report's question. CE-1:
  // every rate divides by the contact EPISODES, and own team / another team /
  // got through stay separate rows -- never folded into one "called back".
  const cbRows =
      inboundEmailKpiRow_('Contact episodes',
        fmtNum_(cb.episodes) + ' from ' + fmtNum_(cb.abandonedTracked) + ' trackable abandons'
        + (cb.repeatEpisodes ? ' · ' + fmtNum_(cb.repeatEpisodes) + ' with 2+ attempts' : ''), '')
    + inboundEmailKpiRow_('Called back by own team',
        fmtNum_(cb.own) + (cb.ownPct != null ? ' (' + cb.ownPct + '%)' : ''),
        inboundEmailDelta_(cb.ownPct, cbp.ownPct, true))
    + inboundEmailKpiRow_('Own callbacks connected',
        fmtNum_(cb.ownConnected) + (cb.ownConnectedPct != null ? ' (' + cb.ownConnectedPct + '%)' : ''),
        inboundEmailDelta_(cb.ownConnectedPct, cbp.ownConnectedPct, true))
    + inboundEmailKpiRow_('Contacted by another team (may be unrelated)',
        fmtNum_(cb.other) + (cb.otherPct != null ? ' (' + cb.otherPct + '%)' : ''), '')
    + inboundEmailKpiRow_('Caller got through on their own',
        fmtNum_(cb.gotThrough) + (cb.gotThroughPct != null ? ' (' + cb.gotThroughPct + '%)' : ''), '')
    + inboundEmailKpiRow_('Not called back', fmtNum_(cb.none), '')
    + (cb.pending
        ? inboundEmailKpiRow_('Still inside the window', fmtNum_(cb.pending), '')
        : '')
    + inboundEmailKpiRow_('Median time to own-team callback',
        cb.medianCallbackSec != null ? inboundEmailDur_(cb.medianCallbackSec) : '—', '');

  const actRows =
      inboundEmailKpiRow_('Outbound calls', fmtNum_(k.obTotal), '')
    + inboundEmailKpiRow_('Connected',
        fmtNum_(k.obConnected) + (k.obConnectRate != null ? ' (' + k.obConnectRate + '%)' : ''), '')
    + inboundEmailKpiRow_('Rang out (real attempts)', fmtNum_(k.obUnconnectedReal), '')
    + inboundEmailKpiRow_('Brief / misdial', fmtNum_(k.obUnconnectedBrief), '')
    + inboundEmailKpiRow_('Talk time', inboundEmailDur_(k.obTalkSec), '');

  const dashboardUrl = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
  const htmlBody = ekShellHtml_({
    band: { tone: 'neutral', glyph: '&#9742;' },   // R30: uniform banded header
    kicker: 'Call Data · Outbound calls',
    title: scopeLabel,
    subtitle: dateLabel,
    preheader: scopeLabel + ': '
      + (cb.ownPct != null ? cb.ownPct + '% of contact episodes called back by the team' : 'no contact episodes')
      + ' · ' + dateLabel,
    rowsHtml:
        // F31: the caveats lead, before any figure they qualify.
        (caveats.length
          ? ekRow_(ekCalloutHtml_('Read this first', caveats.map(ekEsc_).join('<br>'), 'warn'), '10px 26px 4px')
          : '')
      // EXC-3 (#81): the callback figures leave these days out; the outbound
      // activity table below still counts them, so the sentence says which.
      + ekExceptionNoteRow_(cb.exceptionDays, 'The callback figures exclude '
          + ((cb.exceptionDays || []).length === 1 ? 'it' : 'them') + '; the outbound activity below still counts '
          + ((cb.exceptionDays || []).length === 1 ? 'it' : 'them') + '.')
      + ekRow_('<div style="font-size:13px;color:#6b7280;margin:0 0 6px;">Did we call back the callers who abandoned?</div>'
          + '<table style="border-collapse:collapse;width:100%;max-width:460px;">' + cbRows + '</table>')
      + ekRow_(outboundEmailDelayTable_(cb.delayBuckets, cb.own), '4px 26px 6px')
      + ekRow_('<div style="font-size:13px;color:#6b7280;margin:10px 0 6px;">Outbound activity</div>'
          + '<table style="border-collapse:collapse;width:100%;max-width:460px;">' + actRows + '</table>',
        '4px 26px 6px'),
    ctaUrl: dashboardUrl,
    ctaLabel: 'Open the Outbound report',
    footerHtml: 'Requested from the Outbound report — sent only to you. '
      + 'Every rate divides by the contact EPISODES: one caller trying to reach '
      + 'one team, however many times they tried inside the callback window. '
      + 'Anonymous callers and phone-menu hang-ups cannot be called back and are '
      + 'left out. “Own team” is a dial by the team (or its parent / sub-queue); '
      + 'a dial by another team is shown separately because it may be about '
      + 'something else. A callback that rang out still counts as called back. '
      + '“Connected” means the far end answered — a person, a voicemail '
      + 'greeting or a phone menu; the phone records report all three the '
      + 'same way, so “Callbacks connected” is an upper bound on callers '
      + 'actually reached. The per-day trend, the abandon-hour cut and the '
      + 'not-called-back list are in the web app.',
  });

  sendAppEmail_({ to: email,
    subject: 'Outbound Calls Report: ' + dateLabel + ' (' + scopeLabel + ')',
    htmlBody: htmlBody });
  logReportUsage_('outbound:email', scope.dept || '(all)', scope.user, false);
  return { to: email };
}

/**
 * PURE. The (3) time-to-callback distribution as an email-safe table.
 * Returns '' when there is nothing to distribute -- an all-zero table would
 * read as "every callback was slow" rather than "there were no callbacks".
 */
function outboundEmailDelayTable_(buckets, calledBack) {
  if (!buckets || !calledBack) return '';
  const rows = OUTBOUND_CALLBACK_BUCKETS_.map(function (b) {
    const n = Number(buckets[b.key]) || 0;
    const pct = calledBack ? Math.round(n / calledBack * 1000) / 10 : 0;
    return '<tr>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;font-size:13px;">'
      +   escapeHtmlServer_(b.label) + '</td>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-size:13px;">'
      +   fmtNum_(n) + '</td>'
      + '<td style="padding:5px 8px;border-bottom:1px solid #f0f0f0;text-align:right;font-size:13px;color:#6b7280;">'
      +   pct + '%</td>'
      + '</tr>';
  }).join('');
  return '<div style="font-size:13px;color:#6b7280;margin:10px 0 6px;">'
    + 'How fast were the own-team callbacks (from the first attempt)? <span style="color:#9ca3af;">'
    + '(a median hides the tail — two days later is a courtesy call, not a recovery)</span></div>'
    + '<table style="border-collapse:collapse;width:100%;max-width:460px;">' + rows + '</table>';
}

// ---------------------------------------------------------------------------
// CE-2 (owner 2026-10-09): the two drill lists behind the callback tiles.
//
//   getOutboundUncalled  -- the episodes nobody called back (`none`) or that
//                           are still inside the window (`pending`), each with
//                           its attempts, its status, and two LATE tags read
//                           past the window: "called back after day N" and
//                           "got through later". Tags never move a figure.
//   getOutboundCalledBack -- the episodes a dial decided (`own` / `other`):
//                           who dialed, their roster team, own or another
//                           team, the delay from the first attempt, whether it
//                           connected, and the dial's call id for a "↳ path"
//                           into the OUTBOUND call.
//
// Both run the report's own event fetch + engine (so they agree with the tiles
// by construction), then ONE detail query for exactly the inbound calls they
// show. No caller identity leaves the server: no hash, no number, no caller
// key. The dialed LINE (dial_in_number) is ours, and shows with its
// DIAL_IN_LABELS label when one is set.
// ---------------------------------------------------------------------------

// How far past the window the late tags look (days after the episode's
// deadline). A tag only -- it never moves an outcome.
var OUTBOUND_LATE_HORIZON_DAYS = 14;

/**
 * PURE (outbound-episodes.test.js). The late tags for ONE episode that ended
 * `none`: the first dial to the caller and the first answered call from them
 * on a family queue, AFTER the episode's deadline (last attempt + window) and
 * within `horizonDays` of it. `ev` is the event rows (same layouts as the
 * engine); `daysAfter` counts from the LAST attempt's date.
 */
function obEpLateTags_(ep, ev, ctx, horizonDays) {
  var out = { calledBack: null, gotThrough: null };
  if (!ep || !ep.attempts || !ep.attempts.length) return out;
  var win = Number(ctx.windowDays) || OUTBOUND_CALLBACK_WINDOW_DAYS;
  var lastIso = ep.attempts[ep.attempts.length - 1].iso;
  var deadline = obDaysAfterIso_(lastIso, win);
  var limit = obDaysAfterIso_(deadline, Number(horizonDays) || OUTBOUND_LATE_HORIZON_DAYS);
  var family = obEpFamily_(ep.teams, ctx.parentOf, ctx.childrenOf);
  var homesOf = ctx.homesOf || function () { return []; };
  var dayDiff = function (a, b) {
    return Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10))
      - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000);
  };
  var first = function (rows, pick) {
    var best = null;
    (rows || []).forEach(function (r) {
      if (r[0] !== ep.k) return;
      var iso = String(r[1] || '');
      if (!iso || iso <= deadline || iso > limit) return;
      if (!pick(r)) return;
      var ord = obOrdinal_(iso, r[2]);
      if (!best || ord < best.ord) best = { ord: ord, row: r, iso: iso };
    });
    return best;
  };
  var d = first(ev.ob, function () { return true; });
  if (d) {
    var agent = String(d.row[4] == null ? '' : d.row[4]).trim();
    var own = (homesOf(agent) || []).some(function (h) { return family[h]; });
    out.calledBack = { iso: d.iso, hms: d.row[2] || null, daysAfter: dayDiff(lastIso, d.iso),
                       team: own ? 'own' : 'other', agent: agent || null };
  }
  var a = first(ev.ans, function (r) {
    return obEpAnsOwners_(String(r[3] == null ? '' : r[3]), r.length > 4 ? String(r[4] || '').trim() : '',
      ctx.ownersOf, homesOf).some(function (x) { return family[x]; });
  });
  if (a) out.gotThrough = { iso: a.iso, hms: a.row[2] || null, daysAfter: dayDiff(lastIso, a.iso) };
  return out;
}

/** The roster label for a dialer: their homes, or why there are none. */
function obEpTeamLabel_(agent, homesOf) {
  var a = String(agent == null ? '' : agent).trim();
  if (!a) return 'No agent recorded';
  var homes = homesOf(a) || [];
  return homes.length ? homes.join(' + ') : 'Unrostered';
}

/**
 * The shared front half of both lists: the event fetch (current window only,
 * `extraDays` past it) + the engine. Returns { eps, ev, ctx } or null when the
 * read produced nothing.
 */
function obCallbackListEpisodes_(conn, scope, extraDays, windowDays, cutoffIso) {
  const deptQueues = scope.companyView ? [] : inboundQueuesForDept_(scope.dept);
  const evSql = obCallbackEventsSql_(scope, deptQueues, scope.from, scope.from, scope.to, null, extraDays);
  const stmt = conn.createStatement();
  const rs = stmt.executeQuery(evSql.with + ' SELECT json_build_object(' + evSql.fields + ')::text AS j');
  const json = rs.next() ? rs.getString('j') : null;
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound-drill');
  rs.close(); stmt.close();
  if (json == null) return null;
  const obj = JSON.parse(json) || {};
  let ev = { ab: obj.cbAb || [], ob: obj.cbOb || [], ans: obj.cbAns || [] };
  // RUN-9: a caller asking "by the end of <cutoffIso>" (the callbacks alert
  // reason) must not be answered with what happened AFTER it -- a re-run or a
  // preview for an old date otherwise counted a callback made days later as
  // handled. Events dated past the cutoff are left out before the engine runs.
  if (cutoffIso && /^\d{4}-\d{2}-\d{2}$/.test(String(cutoffIso))) {
    const upTo = function (rows) { return rows.filter(function (r) { return String((r && r[1]) || '') <= cutoffIso; }); };
    ev = { ab: upTo(ev.ab), ob: upTo(ev.ob), ans: upTo(ev.ans) };
  }
  const ctx = obEpContext_(obCallbackDeptMap_(), buildDeptsByAgent_());
  ctx.observedThroughIso = obj.cbThrough || null;   // B1/PC-2
  // Step 5c: the "not called back within a business day" alert asks with its
  // own (shorter) window; every other caller keeps OUTBOUND_CALLBACK_WINDOW_DAYS.
  if (windowDays) ctx.windowDays = windowDays;
  let eps = obCallbackEpisodes_(ev, Object.assign({}, ctx, { from: scope.from, to: scope.to }));
  if (!scope.companyView) eps = obEpMineOnly_(eps, ev.ab);   // NUM-3
  return { eps: eps, ev: ev, ctx: ctx, dataThrough: obj.cbThrough || null };
}

/**
 * The back half: ONE detail query for exactly the inbound calls a list shows,
 * keyed `date|callId`. `keys` are {iso, id} from the engine (validated ISO
 * dates; ids escaped). CST display time: the heatmap drill's shift (INV-18;
 * call_start is stored raw PST); a row with no parseable start keeps ''.
 */
function obCallbackListDetail_(conn, keys) {
  const byKey = {};
  if (!keys.length) return byKey;
  const cstStart = "(CASE WHEN c.call_start ~ '^[0-9]{1,2}:[0-9]{2}:[0-9]{2}$' "
    + "THEN to_char((c.call_start)::time + interval '" + INBOUND_HEATMAP_CST_SHIFT_HOURS
    + " hours', 'HH24:MI:SS') ELSE '' END)";
  const sql =
    "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
    + 'SELECT c.call_date::text AS call_date, c.call_id, '
    +   cstStart + ' AS cst_start, '
    +   'c.entry_queue, c.final_queue, c.abandon_stage, c.abandoned_on_hold, '
    +   'c.wait_seconds, c.hold_seconds, c.dial_in_number, c.disposition, '
    +   'c.caller_hash '   // CNH-1: the dial-in guard's proof; obDetailRowsByKey_ never copies it out
    + 'FROM inbound_calls c WHERE (c.call_date, c.call_id) IN ('
    +   keys.map(function (k) { return "('" + k.iso + "'::date, " + inboundSqlLit_(k.id) + ')'; }).join(', ')
    + ')) t';
  const stmt = conn.createStatement();
  const rs = stmt.executeQuery(sql);
  const json = rs.next() ? rs.getString('j') : null;
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound-drill');
  rs.close(); stmt.close();
  let arr = JSON.parse(json || '[]');
  if (!Array.isArray(arr)) arr = [];
  return obDetailRowsByKey_(arr);
}

/** PURE-ish (reads DIAL_IN_LABELS). The detail rows keyed date|id, from the
 *  query's raw rows -- shared with the sheet fallback (FO-2). */
function obDetailRowsByKey_(arr) {
  const byKey = {};
  const labels = (typeof inboundDialInLabels_ === 'function') ? inboundDialInLabels_() : {};
  arr.forEach(function (c) {
    const num = String(c.dial_in_number == null ? '' : c.dial_in_number).trim();
    const digits = num.replace(/\D/g, '');
    byKey[String(c.call_date || '') + '|' + String(c.call_id || '')] = {
      callDate: String(c.call_date || ''),
      callId: String(c.call_id || ''),
      cstStart: String(c.cst_start || ''),
      entryQueue: c.entry_queue || null,
      finalQueue: c.final_queue || null,
      abandonStage: c.abandon_stage || null,
      abandonedOnHold: !!c.abandoned_on_hold,
      waitSeconds: c.wait_seconds == null ? null : Number(c.wait_seconds),
      holdSeconds: c.hold_seconds == null ? null : Number(c.hold_seconds),
      // CNH-1: shown only when proven not the caller's own number (Util.gs::dialInShown_).
      dialIn: dialInShown_(num, c.caller_hash) ? ((digits && labels[digits]) || num) : null,
      disposition: c.disposition || null,   // CE-3: 'missed' rows read "not answered"
    };
  });
  return byKey;
}

/** Newest episode first (by first attempt), the caller key as a stable tie-break. */
function obEpNewestFirst_(a, b) {
  const ka = a.firstIso + ' ' + (a.firstHms || ''), kb = b.firstIso + ' ' + (b.firstHms || '');
  return ka < kb ? 1 : (ka > kb ? -1 : (a.k - b.k));
}

/**
 * v2 (follow-on #2), on CE-1's unit, CE-2's shape: the NOT-called-back list.
 * `episodes` (newest first): { firstIso, firstHms, lastIso, status:
 * 'pending'|'missed', daysLeft (pending), attempts: [{callDate, callId}]
 * (oldest first), late: { calledBack, gotThrough } (missed only) }.
 * `calls` keeps the flat per-attempt rows, newest first, each with `dialIn`.
 * Capped at OUTBOUND_UNCALLED_MAX attempts, whole episodes newest first
 * (meta.truncated). Same gate as the report (outboundResolveRequest_).
 */
function getOutboundUncalled(req) {
  const scope = outboundResolveRequest_(req);
  // FO-261-9 (#81): an admin's include ask, before any cache key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  const out = {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null, companyView: scope.companyView,
      truncated: false, scope: 'range', tzLabel: 'CST',
      callbackWindowDays: OUTBOUND_CALLBACK_WINDOW_DAYS,
      lateHorizonDays: OUTBOUND_LATE_HORIZON_DAYS,
      episodes: 0, pending: 0, missed: 0,
    },
    episodes: [],
    calls: [],
  };
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) { out.meta.available = false; return out; }
    const list = obCallbackListEpisodes_(conn, scope, OUTBOUND_LATE_HORIZON_DAYS);
    if (!list) { out.meta.available = false; return out; }
    out.meta.dataThrough = list.dataThrough;   // B1/PC-2
    out.meta.dataLagging = obEpDataLagging_(list.dataThrough, list.ctx.todayIso);
    // EXC-3 (#81): the list is the tile's own episodes, so it leaves out the same days.
    const excNoteU = obExcNote_(scope.from, scope.to, obExcDept_(scope));
    if (excNoteU) out.meta.exceptionDays = excNoteU;
    const eps = obEpWithoutExceptions_(list.eps, obExcDept_(scope))
      .filter(function (ep) { return ep.outcome === 'none' || ep.outcome === 'pending'; })
      .sort(obEpNewestFirst_);
    out.meta.episodes = eps.length;
    eps.forEach(function (ep) { if (ep.outcome === 'pending') out.meta.pending++; else out.meta.missed++; });

    // Whole episodes, newest first, until the attempt cap; an oversized
    // single episode keeps its newest attempts.
    const shown = [];
    let budget = OUTBOUND_UNCALLED_MAX;
    for (let i = 0; i < eps.length && budget > 0; i++) {
      const atts = eps[i].attempts.length <= budget ? eps[i].attempts : eps[i].attempts.slice(-budget);
      if (atts.length < eps[i].attempts.length) out.meta.truncated = true;
      shown.push({ ep: eps[i], atts: atts });
      budget -= atts.length;
    }
    if (shown.length < eps.length) out.meta.truncated = true;

    const keys = [];
    shown.forEach(function (x) { x.atts.forEach(function (a) { keys.push({ iso: a.iso, id: a.id }); }); });
    const detail = obCallbackListDetail_(conn, keys);
    out.episodes = shown.map(function (x) {
      const ep = x.ep;
      const lastIso = ep.attempts[ep.attempts.length - 1].iso;
      const deadline = obDaysAfterIso_(lastIso, list.ctx.windowDays);
      const pending = ep.outcome === 'pending';
      const daysLeft = pending
        ? Math.round((Date.UTC(+deadline.slice(0, 4), +deadline.slice(5, 7) - 1, +deadline.slice(8, 10))
            - Date.UTC(+list.ctx.todayIso.slice(0, 4), +list.ctx.todayIso.slice(5, 7) - 1, +list.ctx.todayIso.slice(8, 10)))
            / 86400000)
        : null;
      return {
        firstIso: ep.firstIso, firstHms: ep.firstHms || null, lastIso: lastIso,
        // B1/PC-2: a pending episode whose deadline has passed is held open only
        // because those days' calls are not loaded yet -- "awaiting data", not
        // a negative count of days left.
        status: pending ? 'pending' : 'missed',
        daysLeft: daysLeft == null ? null : Math.max(0, daysLeft),
        awaitingData: pending && daysLeft < 0,
        attempts: x.atts.map(function (a) { return { callDate: a.iso, callId: a.id }; }),
        late: pending ? { calledBack: null, gotThrough: null }
                      : obEpLateTags_(ep, list.ev, list.ctx, OUTBOUND_LATE_HORIZON_DAYS),
      };
    });
    const flat = [];
    out.episodes.forEach(function (e) {
      e.attempts.forEach(function (a) {
        const d = detail[a.callDate + '|' + a.callId];
        if (d) flat.push(d);
      });
    });
    flat.sort(function (x, y) {
      const kx = x.callDate + ' ' + x.cstStart, ky = y.callDate + ' ' + y.cstStart;
      return kx < ky ? 1 : (kx > ky ? -1 : 0);
    });
    out.calls = flat;
    return out;
  } catch (e) {
    Logger.log('getOutboundUncalled failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

// Cap on the called-back list (episodes), the not-called-back cap's class.
var OUTBOUND_CALLED_BACK_MAX = 200;

/**
 * CE-2: the CALLED-BACK list -- the current window's episodes a dial decided
 * (`own` or `other`), newest first, capped at OUTBOUND_CALLED_BACK_MAX
 * (meta.truncated). Each: { firstIso, firstHms, attempts (count), first (the
 * first attempt's detail row), outcome, agent, team (the dialer's roster
 * homes / 'Unrostered' / 'No agent recorded'), delaySec (from the FIRST
 * attempt), connected, dial: { callDate, callStart (raw PST), callId } }.
 * Same resolver + vetting gate as the report; uncached.
 */
function getOutboundCalledBack(req) {
  const scope = outboundResolveRequest_(req);
  // FO-261-9 (#81): an admin's include ask, before any cache key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  const out = {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null, companyView: scope.companyView,
      truncated: false, tzLabel: 'CST', callbackWindowDays: OUTBOUND_CALLBACK_WINDOW_DAYS,
      own: 0, other: 0,
    },
    episodes: [],
  };
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) { out.meta.available = false; return out; }
    const list = obCallbackListEpisodes_(conn, scope, 0);
    if (!list) { out.meta.available = false; return out; }
    const excNoteC = obExcNote_(scope.from, scope.to, obExcDept_(scope));   // EXC-3 (#81)
    if (excNoteC) out.meta.exceptionDays = excNoteC;
    let eps = obEpWithoutExceptions_(list.eps, obExcDept_(scope))
      .filter(function (ep) { return ep.outcome === 'own' || ep.outcome === 'other'; })
      .sort(obEpNewestFirst_);
    eps.forEach(function (ep) { out.meta[ep.outcome]++; });
    if (eps.length > OUTBOUND_CALLED_BACK_MAX) {
      out.meta.truncated = true;
      eps = eps.slice(0, OUTBOUND_CALLED_BACK_MAX);
    }
    const detail = obCallbackListDetail_(conn, eps.map(function (ep) {
      return { iso: ep.attempts[0].iso, id: ep.attempts[0].id };
    }));
    out.episodes = eps.map(function (ep) {
      const f = ep.attempts[0];
      return {
        firstIso: ep.firstIso, firstHms: ep.firstHms || null,
        attempts: ep.attempts.length,
        first: detail[f.iso + '|' + f.id] || { callDate: f.iso, callId: f.id },
        outcome: ep.outcome,
        agent: ep.agent || null,
        team: obEpTeamLabel_(ep.agent, list.ctx.homesOf),
        delaySec: ep.delaySec == null ? null : Math.round(ep.delaySec),
        connected: !!ep.connected,
        dial: ep.dial ? { callDate: ep.dial.iso, callStart: ep.dial.hms || null, callId: ep.dial.id } : null,
      };
    });
    return out;
  } catch (e) {
    Logger.log('getOutboundCalledBack failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

// ---------------------------------------------------------------------------
// CE-3 (owner 2026-10-09): DIRECT-LINE callbacks -- the question this report
// was built for ("I called a person's line again and again and nobody called
// back"). docs/next-steps.md "Callback episodes + direct lines".
//
//   * POPULATION: external calls whose first leg rang a PERSON -- no entry
//     queue, `first_agent` set -- and that nobody answered: `missed` (rang
//     out / went to that person's voicemail; the CDR cannot tell them apart)
//     and `abandoned` (hung up while it rang). Anonymous callers are counted,
//     never in a rate. ALL HOURS: work hours and after hours (outside the
//     06:30-15:00 PST window, weekends, company holidays) are shown apart,
//     by the episode's FIRST attempt.
//   * TEAM: the line owner's roster home(s) -- `obDirectHomesOf_`, which also
//     knows the ONE shared mailbox in the raw data (`Sales Voicemails`, an
//     account the Sales team made on purpose -- owner, 2026-10-09). A line
//     owner on no roster is the unmapped team ''.
//   * The SAME episode engine (CE-1): attempts carry their team, an own-team
//     dial or the caller getting through (a family queue OR a family person's
//     line answered) closes the episode. Own-team callbacks split into "by
//     the person whose line was tried" and "by their team".
//   * MISDIALS (FO-1, owner 2026-10-09): a ring to the line owner under
//     OUTBOUND_BRIEF_RING_SEC_ (inbound_calls.first_ring_seconds, captured by
//     cdr-import) is counted and kept OUT of the episodes; an unknown ring
//     (rows captured before the column) stays in.
//   * Lazy + separately cached (`outboundDirect:v6`), so the Callbacks
//     figures never pay for it. Neon first; when it is unreachable the export
//     tabs stand in (FO-2, obDirectEventsFromGrids_ mirrors the SQL), never
//     cached and disclosed -- and with neither, unavailable, never zero.
// ---------------------------------------------------------------------------

// The shared mailboxes a person's-line call can ring: the name as the CDR
// stores it (first_agent) -> the roster dept that owns it. Owner ruling
// 2026-10-09: ONE exists, so a constant, not a Dept Config column -- add an
// entry here if that changes.
var OB_DIRECT_SHARED_LINES_ = [{ name: 'Sales Voicemails', dept: 'Sales' }];

/** PURE. The shared line named `n` (case-insensitive), or null. */
function obDirectSharedLine_(n) {
  var k = String(n == null ? '' : n).trim().toLowerCase();
  for (var i = 0; i < OB_DIRECT_SHARED_LINES_.length; i++) {
    if (OB_DIRECT_SHARED_LINES_[i].name.toLowerCase() === k) return OB_DIRECT_SHARED_LINES_[i];
  }
  return null;
}

// v2 (FO-1): misdials leave the rate. v3 (B1): the window-edge episode rules
// (PC-1) and pending vs the loaded calls (PC-2). v4 (DL-R1, owner 2026-10-28):
// the per-department / per-line-owner breakdown `byDept` and the after-hours
// callback time counted from the next work-window open. v5 (DL-R3, owner
// 2026-11-02): each byDept row and person carries `work` / `after`.
// v6: EXC-3 (#81 phase 3) -- the direct-line figures leave out the view's exception days.
const OUTBOUND_DIRECT_CACHE_KEY_PREFIX = 'outboundDirect:v6:';
var OUTBOUND_DIRECT_REPEATS_MAX = 200;   // episodes on the repeat list

/** PURE. A line owner's (or dialer's) homes: the roster, else a shared mailbox's dept. */
function obDirectHomesOf_(deptsByAgent) {
  return function (name) {
    var n = String(name == null ? '' : name).trim();
    if (!n) return [];
    var homes = (deptsByAgent && deptsByAgent[n]) || [];
    if (homes.length) return homes;
    var shared = obDirectSharedLine_(n);
    return shared ? [shared.dept] : [];
  };
}

/** PURE. True for a shared voicemail box (flagged as voicemail by name). */
function obDirectIsVoicemailLine_(name) {
  return !!obDirectSharedLine_(name);
}

/**
 * PURE. After hours = a weekend, a company holiday, or a start outside the
 * work window (INBOUND_WORK_WINDOW_PST, raw PST like call_start). A missing
 * start counts as work hours (the inboundWindowClause_ convention).
 */
function obDirectIsAfterHours_(iso, hms) {
  var d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)));
  var dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return true;
  if (typeof isCompanyHoliday_ === 'function') {
    try { if (isCompanyHoliday_(iso)) return true; } catch (e) { /* holiday read failed: time only */ }
  }
  var t = String(hms || '');
  if (!/^\d{2}:\d{2}:\d{2}$/.test(t)) return false;
  return !(t >= INBOUND_WORK_WINDOW_PST.start && t < INBOUND_WORK_WINDOW_PST.end);
}

/**
 * The direct-line event rows (current window only), shaped like
 * obCallbackEventsSql_'s: `names` (a dept view's line owners) narrows the
 * attempts; null = every line (company view).
 */
function obDirectEventsSql_(names, fromIso, toIso, extraDays, excDept) {
  // B1/PC-1: the shared widened read (obEpReadSpan_); `inw` keeps dlCounts
  // the window's own calls -- the edge attempts only feed the engine.
  const rs = obEpReadSpan_(fromIso, toIso, extraDays);
  const span = " BETWEEN '" + rs.evFrom + "'::date AND '" + rs.evTo + "'::date";
  const who = names
    ? (' AND trim(c.first_agent) IN (' + (names.length ? names.map(inboundSqlLit_).join(', ') : 'NULL') + ')')
    : '';
  return {
    with: 'WITH dl_ab AS ('
      + 'SELECT c.call_date AS d, c.call_start AS st, c.call_id AS cid, c.caller_hash AS h, '
      +   'trim(c.first_agent) AS who, c.disposition AS disp, '
      // FO-1: a ring to the line owner under OUTBOUND_BRIEF_RING_SEC_ is a
      // MISDIAL -- counted, kept out of the episodes. Read through to_jsonb so
      // this query keeps working before cdr-import has added the column (a
      // missing key reads NULL = unknown = kept in). Do not "simplify" it.
      +   "COALESCE((to_jsonb(c) ->> 'first_ring_seconds')::int < " + OUTBOUND_BRIEF_RING_SEC_ + ', FALSE) AS mis, '
      +   "(c.call_date BETWEEN '" + fromIso + "'::date AND '" + toIso + "'::date) AS inw "
      + 'FROM inbound_calls c '
      + "WHERE c.disposition IN ('missed', 'abandoned') "
      +   "AND c.call_date BETWEEN '" + rs.abFrom + "'::date AND '" + rs.abTo + "'::date "
      +   'AND COALESCE(c.is_internal, FALSE) = FALSE '
      +   "AND COALESCE(trim(c.entry_queue),'') = '' "
      +   "AND COALESCE(trim(c.first_agent),'') <> ''" + who + '), '
      + 'dl_k AS (SELECT x.h, (dense_rank() OVER (ORDER BY x.h))::int AS k FROM ('
      +   'SELECT DISTINCT h FROM dl_ab WHERE h IS NOT NULL AND NOT mis) x)',
    fields:
        "'dlCounts', (SELECT COALESCE(json_agg(json_build_object("
      +   "'disp', z.disp, 'anon', z.anon, 'who', z.who, 'mis', z.mis, 'n', z.n)), '[]') FROM ("
      +   'SELECT disp, (h IS NULL) AS anon, who, mis, count(*) AS n FROM dl_ab WHERE inw'
      +   obExcSql_('d', fromIso, toIso, excDept) + ' GROUP BY 1, 2, 3, 4) z), '   // EXC-3
      + "'dlAb', (SELECT COALESCE(json_agg(json_build_array(k.k, a.d::text, a.st, a.cid, a.who) "
      +   "ORDER BY k.k, a.d, a.st, a.cid), '[]') FROM dl_ab a JOIN dl_k k ON k.h = a.h WHERE NOT a.mis), "
      + "'dlOb', (SELECT COALESCE(json_agg(json_build_array(k.k, o.call_date::text, o.call_start, "
      +   'o.call_id, o.agent_name, o.connected) ORDER BY k.k, o.call_date, o.call_start, o.call_id), '
      +   "'[]') FROM outbound_calls o JOIN dl_k k ON k.h = o.callee_hash WHERE o.call_date" + span + '), '
      + "'dlAns', (SELECT COALESCE(json_agg(json_build_array(k.k, a.call_date::text, a.call_start, "
      +   "lower(trim(COALESCE(a.entry_queue,''))), trim(COALESCE(a.first_agent,''))) "
      +   "ORDER BY k.k, a.call_date, a.call_start), '[]') "
      +   'FROM inbound_calls a JOIN dl_k k ON k.h = a.caller_hash '
      +   "WHERE a.disposition = 'answered' AND COALESCE(a.is_internal, FALSE) = FALSE "
      +   'AND a.call_date' + span + '), '
      + "'dlThrough', " + OB_EP_THROUGH_SQL_,   // B1/PC-2
  };
}

/** The line owners a dept view covers: everyone on its (and its sub-queues') rosters + its shared lines. */
function obDirectScopeNames_(scopeDepts, deptsByAgent) {
  var inScope = {};
  (scopeDepts || []).forEach(function (d) { inScope[d] = true; });
  var names = [];
  Object.keys(deptsByAgent || {}).forEach(function (n) {
    if ((deptsByAgent[n] || []).some(function (d) { return inScope[d]; })) names.push(n);
  });
  OB_DIRECT_SHARED_LINES_.forEach(function (l) { if (inScope[l.dept]) names.push(l.name); });
  return names.sort();
}

/** PURE (FO-1). A ring to the line owner shorter than OUTBOUND_BRIEF_RING_SEC_
 *  (strict, the outbound brief-ring boundary) is a misdial; unknown is not. */
function obDirectIsMisdial_(ring) {
  if (ring == null || String(ring).trim() === '') return false;
  var n = Number(ring);
  return isFinite(n) && n < OUTBOUND_BRIEF_RING_SEC_;
}

/** The event rows from Neon (obDirectEventsSql_), or null when none came back. */
function obDirectEventsFromNeon_(conn, scope, names, extraDays) {
  const evSql = obDirectEventsSql_(names, scope.from, scope.to, extraDays, obExcDept_(scope));
  const stmt = conn.createStatement();
  const rs = stmt.executeQuery(evSql.with + ' SELECT json_build_object(' + evSql.fields + ')::text AS j');
  const json = rs.next() ? rs.getString('j') : null;
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound-direct');
  rs.close(); stmt.close();
  return json == null ? null : (JSON.parse(json) || {});
}

// FO-2: the Inbound Calls tab through its First Agent / First Ring Sec columns
// (cdr-report/inboundCallsExport.js, cols 23-24).
var OB_DIRECT_SHEET_COLS_ = 24;

/**
 * PURE (FO-2). The SAME event rows obDirectEventsSql_ returns, built from the
 * two export tabs -- each clause mirrors one in the SQL, and
 * outbound-episodes.test.js drives both from one fixture.
 *   ibGrid: the Inbound Calls tab, cols 1..24 (23 = First Agent, 24 = First Ring Sec)
 *   obGrid: the Outbound Calls tab, cols 1..12
 */
function obDirectEventsFromGrids_(names, fromIso, toIso, extraDays, ibGrid, obGrid, excDept) {
  var span = obEpReadSpan_(fromIso, toIso, extraDays);   // B1/PC-1: the SQL's widened read
  var excDay = obExcDayFn_(excDept);                     // EXC-3: the SQL's dlCounts clause
  var who = null;
  if (names) { who = {}; names.forEach(function (n) { who[n] = true; }); }
  var cell = function (row, i) { return String(row[i] == null ? '' : row[i]).trim(); };
  var nullsLast = function (a, b) {
    if (a === b) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return a < b ? -1 : 1;
  };
  var counts = {}, ab = [], keyOf = {}, keyList = [];
  for (var i = 0; i < ibGrid.length; i++) {
    var r = ibGrid[i];
    var iso = ncCellDateIso_(r[0]);
    if (!iso || iso < span.abFrom || iso > span.abTo) continue;
    var disp = cell(r, 5).toLowerCase();
    if (disp !== 'missed' && disp !== 'abandoned') continue;
    if (cell(r, 16).toUpperCase() === 'TRUE') continue;          // is_internal
    if (cell(r, 10)) continue;                                   // entry_queue
    var line = cell(r, 22);                                      // first_agent
    if (!line || (who && !who[line])) continue;
    var h = cell(r, 3) || null;
    var mis = obDirectIsMisdial_(r[23]);
    if (iso >= fromIso && iso <= toIso && !excDay(iso)) {   // the SQL's `WHERE inw` (+ EXC-3): counts are the window's own
      var ck = disp + '\u0000' + (h ? '0' : '1') + '\u0000' + line + '\u0000' + (mis ? '1' : '0');
      var c = counts[ck] || (counts[ck] = { disp: disp, anon: !h, who: line, mis: mis, n: 0 });
      c.n++;
    }
    if (!h || mis) continue;
    if (!keyOf.hasOwnProperty(h)) { keyOf[h] = 0; keyList.push(h); }
    ab.push({ h: h, row: [0, iso, cell(r, 15) || null, cell(r, 1), line] });
  }
  keyList.sort().forEach(function (hh, idx) { keyOf[hh] = idx + 1; });   // dense_rank() OVER (ORDER BY h)
  var byKeyThen = function (a, b) {
    return (a[0] - b[0]) || nullsLast(a[1], b[1]) || nullsLast(a[2], b[2]) || nullsLast(a[3], b[3]);
  };
  var dlAb = ab.map(function (x) { x.row[0] = keyOf[x.h]; return x.row; }).sort(byKeyThen);
  var dlOb = [];
  for (var o = 0; o < obGrid.length; o++) {
    var orow = obGrid[o];
    var oiso = ncCellDateIso_(orow[0]);
    var oh = cell(orow, 2);
    if (!oiso || !oh || !keyOf[oh] || oiso < span.evFrom || oiso > span.evTo) continue;
    dlOb.push([keyOf[oh], oiso, cell(orow, 10) || null, cell(orow, 1), cell(orow, 3),
               cell(orow, 6).toUpperCase() === 'TRUE']);
  }
  dlOb.sort(byKeyThen);
  var dlAns = [];
  for (var a = 0; a < ibGrid.length; a++) {
    var arow = ibGrid[a];
    var aiso = ncCellDateIso_(arow[0]);
    var ah = cell(arow, 3);
    if (!aiso || !ah || !keyOf[ah] || aiso < span.evFrom || aiso > span.evTo) continue;
    if (cell(arow, 5).toLowerCase() !== 'answered') continue;
    if (cell(arow, 16).toUpperCase() === 'TRUE') continue;
    dlAns.push([keyOf[ah], aiso, cell(arow, 15) || null, cell(arow, 10).toLowerCase(), cell(arow, 22)]);
  }
  dlAns.sort(function (x, y) { return (x[0] - y[0]) || nullsLast(x[1], y[1]) || nullsLast(x[2], y[2]); });
  return {
    dlCounts: Object.keys(counts).map(function (k) { return counts[k]; }),
    dlAb: dlAb, dlOb: dlOb, dlAns: dlAns,
  };
}

/**
 * The shared back half: map the event rows into engine rows (each attempt
 * carries its line owner's teams) + run the engine. Returns
 * { eps, ev, ctx, counts, afterById }.
 */
function obDirectBuild_(obj, scope, deptsByAgent) {
  const homesOf = obDirectHomesOf_(deptsByAgent);
  const ctx = obEpContext_(obCallbackDeptMap_(), deptsByAgent);
  ctx.homesOf = homesOf;   // dialers AND line owners: the roster, plus the shared mailbox
  ctx.observedThroughIso = obj.dlThrough || null;   // B1/PC-2
  const afterById = {};
  const ab = (obj.dlAb || []).map(function (r) {
    afterById[r[1] + '|' + r[3]] = obDirectIsAfterHours_(String(r[1]), r[2]);
    return [r[0], r[1], r[2], '', r[3], homesOf(r[4]), String(r[4] == null ? '' : r[4])];
  });
  const ev = { ab: ab, ob: obj.dlOb || [], ans: obj.dlAns || [] };
  // EXC-3 (#81): this view's exception days leave the episodes (the counts
  // dropped them where they were read).
  const excDept = obExcDept_(scope);
  const eps = obEpWithoutExceptions_(
    obCallbackEpisodes_(ev, Object.assign({}, ctx, { from: scope.from, to: scope.to })), excDept);
  return { eps: eps, ev: ev, ctx: ctx, counts: obj.dlCounts || [], afterById: afterById,
           dataThrough: obj.dlThrough || null, exceptionDays: obExcNote_(scope.from, scope.to, excDept) };
}

/** PURE (FO-2). The detail rows obCallbackListDetail_ returns, from the Inbound Calls grid. */
function obDirectDetailFromGrid_(ibGrid, keys) {
  const want = {};
  (keys || []).forEach(function (k) { want[k.iso + '|' + k.id] = true; });
  const raw = [];
  for (let i = 0; i < ibGrid.length; i++) {
    const r = ibGrid[i];
    const iso = ncCellDateIso_(r[0]);
    const id = String(r[1] == null ? '' : r[1]).trim();
    if (!iso || !want[iso + '|' + id]) continue;
    const st = String(r[15] == null ? '' : r[15]).trim();
    const num = function (v) { const t = String(v == null ? '' : v).trim(); return t === '' ? null : Number(t); };
    raw.push({
      call_date: iso, call_id: id, cst_start: obShiftHms_(st, INBOUND_HEATMAP_CST_SHIFT_HOURS),
      entry_queue: String(r[10] == null ? '' : r[10]).trim(), final_queue: String(r[11] == null ? '' : r[11]).trim(),
      abandon_stage: String(r[6] == null ? '' : r[6]).trim(),
      abandoned_on_hold: String(r[7] == null ? '' : r[7]).trim().toUpperCase() === 'TRUE',
      wait_seconds: num(r[9]), hold_seconds: num(r[8]),
      dial_in_number: String(r[4] == null ? '' : r[4]).trim(), disposition: String(r[5] == null ? '' : r[5]).trim(),
      caller_hash: String(r[3] == null ? '' : r[3]).trim(),   // CNH-1
    });
  }
  return obDetailRowsByKey_(raw);
}

/** PURE. 'HH:MM:SS' + n hours, wrapping at midnight (the SQL `time + interval`); '' when not a time. */
function obShiftHms_(hms, hours) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(hms || ''));
  if (!m) return '';
  const h = ((+m[1] + hours) % 24 + 24) % 24;
  return (h < 10 ? '0' : '') + h + ':' + m[2] + ':' + m[3];
}

/**
 * FO-2: the direct-line event source. Neon first; when it is unreachable or
 * its read throws, the export tabs (the CE-1 fallback pattern -- never
 * cached, disclosed). Returns { d, detail(keys), fallbackSource,
 * fallbackThrough, fallbackCoverageStart, close() } or null (neither source).
 */
function obDirectSource_(scope, extraDays) {
  const deptsByAgent = buildDeptsByAgent_();
  const names = scope.companyView ? null
    : obDirectScopeNames_(scope.scopeDepts && scope.scopeDepts.length ? scope.scopeDepts : [scope.dept], deptsByAgent);
  let conn = null, why = null;   // SIG-8: why Neon did not serve this (null = no connection)
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (conn) {
      const obj = obDirectEventsFromNeon_(conn, scope, names, extraDays);
      if (obj) {
        const c = conn;
        return {
          d: obDirectBuild_(obj, scope, deptsByAgent),
          detail: function (keys) { return obCallbackListDetail_(c, keys); },
          fallbackSource: null,
          close: function () { try { c.close(); } catch (ce) { /* already closed */ } },
        };
      }
    }
  } catch (e) {
    Logger.log('obDirectSource_: Neon read failed, trying the export tabs: ' + (e && e.message ? e.message : e));
    why = (conn && typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('direct-lines', e) : null;
  }
  if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  const readFrom = obEpReadSpan_(scope.from, scope.to, extraDays).abFrom;   // B1/PC-1: the lookback
  const ib = obSheetTailGrid_('Inbound Calls', OB_DIRECT_SHEET_COLS_, readFrom);
  const ob = obSheetTailGrid_(OUTBOUND_FALLBACK_SHEET_, OUTBOUND_EXPORT_FALLBACK_COLS_, readFrom);
  if (!ib || !ob) return null;
  const obj = obDirectEventsFromGrids_(names, scope.from, scope.to, extraDays, ib.grid, ob.grid, obExcDept_(scope));
  const through = (ob.through && ib.through) ? (ob.through < ib.through ? ob.through : ib.through)
                                             : (ob.through || ib.through || null);
  obj.dlThrough = through;   // B1/PC-2: the SQL's dlThrough twin
  // The first date whose rows name the line rung: rows exported before FO-2
  // carry a blank First Agent and would read as "no direct calls".
  let coverage = null;
  ib.grid.forEach(function (r) {
    const iso = ncCellDateIso_(r[0]);
    if (iso && String(r[22] == null ? '' : r[22]).trim() && (coverage === null || iso < coverage)) coverage = iso;
  });
  return {
    d: obDirectBuild_(obj, scope, deptsByAgent),
    detail: function (keys) { return obDirectDetailFromGrid_(ib.grid, keys); },
    fallbackSource: 'sheet',
    fallbackThrough: through,
    fallbackReason: why,
    fallbackCoverageStart: coverage,
    close: function () {},
  };
}

/** PURE. The direct-line figures for a set of episodes: CE-1's summary plus the own-team split. */
function obDirectSummary_(eps) {
  var s = obSummarizeEpisodes_(eps, true);
  s.ownByPerson = 0; s.ownByTeam = 0;
  (eps || []).forEach(function (ep) {
    if (ep.outcome !== 'own') return;
    var owners = {};
    ep.attempts.forEach(function (a) { if (a.owner) owners[a.owner] = true; });
    if (ep.agent && owners[ep.agent]) s.ownByPerson++; else s.ownByTeam++;
  });
  s.ownByPersonPct = obPct1_(s.ownByPerson, s.episodes);
  s.ownByTeamPct = obPct1_(s.ownByTeam, s.episodes);
  return s;
}

/**
 * PURE (DL-R1, owner 2026-10-28). When the work day after a call opens, as an
 * obOrdinal_: the same day's window start when the call came before it on a
 * business day, the call itself when it came inside the window, else the
 * next business day's start (weekends and company holidays skipped). Raw
 * PST throughout, like call_start. A missing start reads as midnight.
 */
function obNextWorkOpenOrd_(iso, hms) {
  var start = INBOUND_WORK_WINDOW_PST.start, end = INBOUND_WORK_WINDOW_PST.end;
  var t = /^\d{2}:\d{2}:\d{2}$/.test(String(hms || '')) ? String(hms) : '00:00:00';
  var isBiz = function (d) {
    var dow = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay();
    if (dow === 0 || dow === 6) return false;
    if (typeof isCompanyHoliday_ === 'function') {
      try { if (isCompanyHoliday_(d)) return false; } catch (e) { /* holiday read failed: weekdays only */ }
    }
    return true;
  };
  if (isBiz(iso)) {
    if (t < start) return obOrdinal_(iso, start);
    if (t < end) return obOrdinal_(iso, t);
  }
  var d = obDaysAfterIso_(iso, 1);
  for (var i = 0; i < 14 && !isBiz(d); i++) d = obDaysAfterIso_(d, 1);
  return obOrdinal_(d, start);
}

/**
 * PURE (DL-R1). The median own-team callback time for AFTER-HOURS episodes,
 * counted from when the next work day opened rather than from the call (a 7 PM
 * caller is naturally called back the next morning; from the call, the median
 * read 16 hours). A callback placed before the window opened counts as 0.
 */
function obDirectMedianFromOpen_(eps) {
  var delays = [];
  (eps || []).forEach(function (ep) {
    if (ep.outcome !== 'own' || ep.delaySec == null || !ep.firstIso) return;
    var first = obOrdinal_(ep.firstIso, ep.firstHms);
    var open = obNextWorkOpenOrd_(ep.firstIso, ep.firstHms);
    delays.push(Math.max(0, first + ep.delaySec - open));
  });
  var med = obMedianNonNeg_(delays);
  return med == null ? null : Math.round(med);
}

/** PURE (DL-R1). The line an episode is about: its FIRST attempt's owner (the person the caller tried first). */
function obDirectEpOwner_(ep) {
  var a = (ep && ep.attempts) || [];
  for (var i = 0; i < a.length; i++) if (a[i].owner) return a[i].owner;
  return null;
}

/** PURE (DL-R1). One breakdown row's figures (the bar's segments, on one base). */
function obDirectRowFigures_(eps, isAfter) {
  var f = function (list) {
    var s = obDirectSummary_(list);
    return { episodes: s.episodes, none: s.none, own: s.own, ownByPerson: s.ownByPerson, ownByTeam: s.ownByTeam,
             other: s.other, gotThrough: s.gotThrough, pending: s.pending };
  };
  var row = f(eps);
  // DL-R3 (owner 2026-11-02): the same figures for the row's work-hours and
  // after-hours callers, so the table can switch hours like the summary.
  if (typeof isAfter === 'function') {
    row.work = f((eps || []).filter(function (ep) { return !isAfter(ep); }));
    row.after = f((eps || []).filter(isAfter));
  }
  return row;
}

/**
 * PURE (DL-R1, owner 2026-10-28): the episodes by department and, inside each,
 * by the LINE OWNER the caller tried first -- "whose line has the unreturned
 * callers". A department row covers every episode whose team includes it (an
 * owner on two rosters is under both, so the rows do not sum to the total,
 * like the callback table); an episode with no roster team sits on the "No
 * roster team" row. Sorted most not-called-back first, people likewise.
 */
function obDirectByDept_(eps, isAfter) {
  var depts = {};
  (eps || []).forEach(function (ep) {
    var teams = (ep.teams && ep.teams.length) ? ep.teams : ['No roster team'];
    var owner = obDirectEpOwner_(ep) || '(line not recorded)';
    teams.forEach(function (t) {
      var d = depts[t] = depts[t] || { eps: [], people: {} };
      d.eps.push(ep);
      (d.people[owner] = d.people[owner] || []).push(ep);
    });
  });
  var byNone = function (a, b) { return (b.none - a.none) || (b.episodes - a.episodes) || (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)); };
  return Object.keys(depts).map(function (name) {
    var d = depts[name];
    var row = obDirectRowFigures_(d.eps, isAfter);
    row.name = name;
    row.noTeam = name === 'No roster team';
    row.people = Object.keys(d.people).map(function (o) {
      var pr = obDirectRowFigures_(d.people[o], isAfter);
      pr.name = o;
      pr.voicemailBox = obDirectIsVoicemailLine_(o);
      return pr;
    }).sort(byNone);
    return row;
  }).sort(function (a, b) { return (a.noTeam - b.noTeam) || byNone(a, b); });
}

/** PURE. The raw unanswered-call counts (dlCounts rows) -> the context figures. */
function obDirectCounts_(rows, homesOf) {
  var c = { calls: 0, anonymous: 0, trackable: 0, missed: 0, abandoned: 0, voicemailBox: 0,
            unownedLines: 0, misdials: 0 };
  (rows || []).forEach(function (r) {
    var n = Number(r.n) || 0;
    var anon = r.anon === true || String(r.anon) === 'true';
    var mis = r.mis === true || String(r.mis) === 'true';   // FO-1: out of the episodes
    c.calls += n;
    if (anon) c.anonymous += n;
    if (mis) c.misdials += n;
    if (!anon && !mis) c.trackable += n;
    if (r.disp === 'missed') c.missed += n; else c.abandoned += n;
    if (obDirectIsVoicemailLine_(r.who)) c.voicemailBox += n;
    else if (!(homesOf(r.who) || []).length) c.unownedLines += n;
  });
  return c;
}

/**
 * CE-3: the direct-line callback figures for the dept (its line owners, its
 * sub-queues' included) or the company. { meta, counts, all, work, after }
 * where each of all / work / after is obDirectSummary_ over the episodes
 * whose FIRST attempt fell in those hours. Same resolver + 6c gate + SEC-1
 * cap as the report; cached 6 h on the freshness tag + the roster.
 */
function getOutboundDirectCallbacks(req) {
  const scope = outboundResolveRequest_(req);
  // FO-261-9 (#81): an admin's include ask, before any cache key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  assertReportRangeCap_(scope.from, scope.to);   // SEC-1
  const cache = CacheService.getScriptCache();
  const rosterTag = scope.companyView
    ? ((typeof rosterAllDeptsHash_ === 'function') ? rosterAllDeptsHash_() : 'na')
    : ((typeof rosterSetHash_ === 'function') ? rosterSetHash_(scope.scopeDepts) : 'na');
  const key = OUTBOUND_DIRECT_CACHE_KEY_PREFIX + (scope.dept || '__all__') + ':' + scope.from + ':' + scope.to
    + ':' + reportFreshnessTag_() + ':' + rosterTag;
  const hit = cache.get(key);
  if (hit) {
    try {
      const p = JSON.parse(hit);
      p.meta.cacheHit = true;
      logReportUsage_('outbound:direct', scope.dept || '(all)', scope.user, true);
      return p;
    } catch (e) { /* recompute */ }
  }
  const out = {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null, companyView: scope.companyView,
      scopeDepts: scope.companyView ? [] : (scope.scopeDepts || [scope.dept]),
      callbackWindowDays: OUTBOUND_CALLBACK_WINDOW_DAYS,
      workWindowPst: { start: INBOUND_WORK_WINDOW_PST.start, end: INBOUND_WORK_WINDOW_PST.end },
      misdialSec: OUTBOUND_BRIEF_RING_SEC_,
      cacheHit: false,
    },
    counts: obDirectCounts_([], function () { return []; }),
    all: obDirectSummary_([]), work: obDirectSummary_([]), after: obDirectSummary_([]),
    byDept: [],
  };
  let src = null;
  try {
    src = obDirectSource_(scope, 0);
    if (!src) { out.meta.available = false; return out; }
    const d = src.d;
    const isAfter = function (ep) { return !!d.afterById[ep.attempts[0].iso + '|' + ep.attempts[0].id]; };
    out.counts = obDirectCounts_(d.counts, d.ctx.homesOf);
    if (d.exceptionDays) out.meta.exceptionDays = d.exceptionDays;   // EXC-3 (absent when none)
    out.meta.dataThrough = d.dataThrough;   // B1/PC-2
    out.meta.dataLagging = obEpDataLagging_(d.dataThrough, d.ctx.todayIso);
    out.all = obDirectSummary_(d.eps);
    out.work = obDirectSummary_(d.eps.filter(function (ep) { return !isAfter(ep); }));
    out.after = obDirectSummary_(d.eps.filter(isAfter));
    // DL-R1 (owner 2026-10-28): after hours is timed from the next work day.
    out.after.medianFromOpenSec = obDirectMedianFromOpen_(d.eps.filter(isAfter));
    out.byDept = obDirectByDept_(d.eps, isAfter);   // DL-R3: + each row's work / after split
    if (src.fallbackSource) {
      // FO-2: the export tabs answered -- disclosed, and never cached (the
      // CE-1 fallback rule), so the next request tries Neon again.
      out.meta.fallbackSource = src.fallbackSource;
      if (src.fallbackReason) out.meta.fallbackReason = src.fallbackReason;   // SIG-8
      out.meta.fallbackThrough = src.fallbackThrough || null;
      out.meta.fallbackCoverageStart = src.fallbackCoverageStart || null;
      logReportUsage_('outbound:direct', scope.dept || '(all)', scope.user, false);
      return out;
    }
  } catch (e) {
    Logger.log('getOutboundDirectCallbacks failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  } finally {
    if (src) src.close();
  }
  try { cache.put(key, JSON.stringify(out), obCacheTtlFor_(out.meta.dataThrough)); }   // GCA-2
  catch (e) { Logger.log('outboundDirect cache put failed: %s', e); }
  logReportUsage_('outbound:direct', scope.dept || '(all)', scope.user, false);
  return out;
}

/**
 * CE-3: the REPEAT-UNRETURNED-CALLERS list (owner ruling 3: 2+ unanswered
 * attempts inside the window, and no callback): the direct-line episodes that
 * ended `none` with 2+ attempts, newest first, capped at
 * OUTBOUND_DIRECT_REPEATS_MAX (meta.truncated). Each: first / last attempt,
 * the lines tried (owners), every attempt's detail row (call id, the line
 * dialed, the person it rang, after-hours flag) and CE-2's late tags. Same
 * gate + SEC-1 cap; uncached. No caller identity.
 */
function getOutboundDirectRepeats(req) {
  const scope = outboundResolveRequest_(req);
  // FO-261-9 (#81): an admin's include ask, before any cache key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  assertReportRangeCap_(scope.from, scope.to);   // SEC-1
  // DL-R1 (owner 2026-10-28): the same list for ONE line owner -- the person
  // row's drill -- with every unreturned caller (1+ attempts), not only the
  // repeats. `owner` is matched exactly against the episode's first-tried
  // line; a name that matches nothing returns nothing.
  const owner = (req && typeof req.owner === 'string') ? req.owner.trim().slice(0, 120) : '';
  const minAttempts = (req && Number(req.minAttempts) === 1) ? 1 : 2;
  const out = {
    meta: {
      from: scope.from, to: scope.to, available: true,
      department: scope.dept || null, companyView: scope.companyView,
      truncated: false, tzLabel: 'CST', callbackWindowDays: OUTBOUND_CALLBACK_WINDOW_DAYS,
      lateHorizonDays: OUTBOUND_LATE_HORIZON_DAYS, minAttempts: minAttempts, owner: owner || null, episodes: 0,
    },
    episodes: [],
  };
  let src = null;
  try {
    src = obDirectSource_(scope, OUTBOUND_LATE_HORIZON_DAYS);
    if (!src) { out.meta.available = false; return out; }
    const d = src.d;
    if (d.exceptionDays) out.meta.exceptionDays = d.exceptionDays;   // EXC-3 (absent when none)
    if (src.fallbackSource) {
      out.meta.fallbackSource = src.fallbackSource;
      if (src.fallbackReason) out.meta.fallbackReason = src.fallbackReason;   // SIG-8
      out.meta.fallbackThrough = src.fallbackThrough || null;
      out.meta.fallbackCoverageStart = src.fallbackCoverageStart || null;
    }
    let eps = d.eps
      .filter(function (ep) {
        return ep.outcome === 'none' && ep.attempts.length >= minAttempts
          && (!owner || obDirectEpOwner_(ep) === owner);
      })
      .sort(obEpNewestFirst_);
    out.meta.episodes = eps.length;
    if (eps.length > OUTBOUND_DIRECT_REPEATS_MAX) {
      out.meta.truncated = true;
      eps = eps.slice(0, OUTBOUND_DIRECT_REPEATS_MAX);
    }
    const keys = [];
    eps.forEach(function (ep) { ep.attempts.forEach(function (a) { keys.push({ iso: a.iso, id: a.id }); }); });
    const detail = src.detail(keys);
    out.episodes = eps.map(function (ep) {
      const owners = [];
      ep.attempts.forEach(function (a) { if (a.owner && owners.indexOf(a.owner) === -1) owners.push(a.owner); });
      return {
        firstIso: ep.firstIso, firstHms: ep.firstHms || null,
        lastIso: ep.attempts[ep.attempts.length - 1].iso,
        team: ep.teams.length ? ep.teams.join(' + ') : 'No roster team',
        lines: owners,
        voicemail: owners.some(obDirectIsVoicemailLine_),
        attempts: ep.attempts.map(function (a) {
          const row = detail[a.iso + '|' + a.id] || { callDate: a.iso, callId: a.id };
          return Object.assign({}, row, { owner: a.owner || null,
            afterHours: !!d.afterById[a.iso + '|' + a.id] });
        }),
        late: obEpLateTags_(ep, d.ev, d.ctx, OUTBOUND_LATE_HORIZON_DAYS),
      };
    });
    return out;
  } catch (e) {
    Logger.log('getOutboundDirectRepeats failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  } finally {
    if (src) src.close();
  }
}

// ── Vetting instrument (the runInboundQcdParityCheck class) ────────────────
//
// The tool the 2026-12-02 release was decided on, kept to re-check the
// figures (Operator State #63, the Health page's Release readiness row): it
// makes "vet it" one execution-log read instead of an open-ended chore. EDITOR-RUN, admin-gated, READ-ONLY (no writes, no
// caches, no properties written). Two legs:
//
//   A. PARITY across two independent code paths: the outbound report's
//      callback.abandonedTotal (computeOutboundReport_) must equal the
//      Inbound report's kpis.abandoned (computeInboundReport_) for the same
//      scope -- the contract "the callback denominator IS the Inbound
//      report's Abandoned population", certified against LIVE Neon rather
//      than only by the unit suite's shared-predicate pins.
//   B. SAMPLE VERDICT RE-VERIFICATION: up to OUTBOUND_VETTING_SAMPLE
//      called-back pairs and the same number of not-called-back abandons,
//      each re-checked by a separately-written per-call query (explicit
//      hash-equality + timestamp-ordering EXISTS, bound parameters). Semi-
//      independent by construction (same tables), so its real value is (1)
//      differently-written predicates agreeing and (2) the call ids logged
//      per sample, ready to eyeball in Caller Lookup. No hashes and no
//      numbers are logged -- call ids + dates + raw times only.
//
// Config (Script Properties, all optional): OUTBOUND_VETTING_FROM /
// OUTBOUND_VETTING_TO (default: the 14 days ending yesterday),
// OUTBOUND_VETTING_DEPT ('' = company view), OUTBOUND_VETTING_SAMPLE (=8).
//
// Verdict prefixes are OPS-8 style: 'ok ...' / 'INCONCLUSIVE ...' /
// 'MISMATCH ...' / 'FAILED ...'. **The Batch-6 gate contract applies: a
// window with ZERO abandons proves nothing -- it reports INCONCLUSIVE, and
// the un-gating decision must never be made on an INCONCLUSIVE or FAILED
// run** (the "never flip on error/compared:0" rule, Operator State #19).

/**
 * ST4 (cycle 261 E4): records this tool's verdict where the Health page's
 * Release readiness rows read it (`OUTBOUND_VETTING_LAST` = when, `OUTBOUND_VETTING_LAST_RESULT` = the
 * verdict line), so "has the release precondition been met?" has an answer
 * that outlives the editor's log. Admin-checked FIRST, so a refused caller
 * writes nothing; a throw is recorded as `ERROR: ...` and re-thrown.
 */
function runOutboundVettingCheck() {
  assertAdmin_();
  var out;
  try { out = outboundVettingCheckRun_(); }
  catch (e) { releaseRecordOutcome_('OUTBOUND_VETTING_LAST', 'OUTBOUND_VETTING_LAST_RESULT', 'ERROR: ' + ((e && e.message) ? e.message : String(e))); throw e; }
  releaseRecordOutcome_('OUTBOUND_VETTING_LAST', 'OUTBOUND_VETTING_LAST_RESULT', (out && out.result) || 'no verdict');
  return out;
}

function outboundVettingCheckRun_() {
  assertAdmin_();
  const props = PropertiesService.getScriptProperties();
  const msDay = 24 * 3600 * 1000;
  // P16: script TZ, like the sibling runInboundQcdParityCheck -- the UTC
  // default meant a run after ~6-7 PM Central defaulted "yesterday" to
  // TODAY in Central, so the vetting window (which the un-gating decision
  // hangs on) ended on a partial, still-importing day.
  const iso = function (d) {
    return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
  };
  const yesterday = new Date(Date.now() - msDay);
  const to = String(props.getProperty('OUTBOUND_VETTING_TO') || iso(yesterday)).trim();
  const from = String(props.getProperty('OUTBOUND_VETTING_FROM')
    || iso(new Date(new Date(to + 'T12:00:00Z').getTime() - 13 * msDay))).trim();
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    throw new Error('OUTBOUND_VETTING_FROM/_TO must be YYYY-MM-DD with from <= to (got '
      + from + ' .. ' + to + ').');
  }
  const dept = String(props.getProperty('OUTBOUND_VETTING_DEPT') || '').trim();
  const sampleN = Math.max(1, Math.min(25, Number(props.getProperty('OUTBOUND_VETTING_SAMPLE')) || 8));
  const scope = { from: from, to: to, dept: dept, companyView: !dept, user: { role: 'admin' } };
  const deptQueues = scope.companyView ? [] : inboundQueuesForDept_(dept);
  const label = from + '..' + to + (dept ? (' dept=' + dept) : ' (all departments)');

  // ── Leg A: two-code-path parity ──────────────────────────────────────────
  const ob = computeOutboundReport_(scope);
  if (!ob.meta.available) {
    return logStatusReturn_({ result: 'FAILED (outbound compute unavailable — Neon unreachable?) ' + label });
  }
  // PCR-9 (broad-scan 2026-09-23): computeOutboundReport_ degrades to the
  // SHEET copy when Neon is unreachable and still reports available:true. The
  // vetting run certifies the LIVE Neon report for release (Operator State
  // #63), so a sheet-served leg proves nothing about it -- refuse.
  if (ob.meta.fallbackSource) {
    return logStatusReturn_({ result: 'FAILED (outbound served from the ' + ob.meta.fallbackSource
      + ' copy — Neon unreachable; vetting must compare the live Neon paths, re-run when it is back) ' + label });
  }
  // SIG-3 (cycle 262, scan F48): like for like, both sides exactly as the
  // reports serve them. GCA-1 computed the Inbound side with exception days
  // (#81) INCLUDED, because the callback counts then still held them. EXC-3
  // later took them out of the callback counts (obExcSql_), so the override
  // compared a side without the day to one with it: any window holding an
  // exception day with abandons read MISMATCH, "do NOT un-gate". Both sides now
  // drop the same days (same scope: obExcDept_ here, scope.dept there).
  const ib = computeInboundReport_({ from: from, to: to, dept: dept,
    deptQueues: deptQueues, companyView: scope.companyView });
  if (!ib || ib.meta.available === false) {
    return logStatusReturn_({ result: 'FAILED (inbound compute unavailable — Neon unreachable?) ' + label });
  }
  if (ib.meta.unmapped) {
    return logStatusReturn_({ result: 'FAILED (dept has no mapped queues — fix Dept Config before vetting) ' + label });
  }
  // GCA-1: the company view's `abandonedTotal` leaves out the CBX-1 excluded
  // departments' callers; `abandonedTotalAll` is the whole population the
  // Inbound report counts. A department view has no exclusion, so its
  // `abandonedTotal` is already that.
  const obAbandoned = Number(ob.callback.abandonedTotalAll != null
    ? ob.callback.abandonedTotalAll : ob.callback.abandonedTotal) || 0;
  const ibAbandoned = Number(ib.kpis.abandoned) || 0;
  Logger.log('parity: outbound abandons (every department, before the company-view exclusion)=%s vs inbound kpis.abandoned=%s, '
    + 'exception days left out on both sides (%s)', obAbandoned, ibAbandoned, label);
  if (obAbandoned !== ibAbandoned) {
    return logStatusReturn_({
      result: 'MISMATCH parity: outbound=' + obAbandoned + ' vs inbound=' + ibAbandoned
        + ' (' + label + ') — the two reports disagree on the Abandoned population; do NOT un-gate.',
      outbound: obAbandoned, inbound: ibAbandoned,
    });
  }
  if (obAbandoned === 0) {
    // The Batch-6 gate contract: parity over nothing certifies nothing.
    return logStatusReturn_({
      result: 'INCONCLUSIVE (0 abandons in range — widen OUTBOUND_VETTING_FROM/_TO; never un-gate on this) ' + label,
      outbound: 0, inbound: 0,
    });
  }

  // ── Leg B: per-sample verdict re-verification ────────────────────────────
  let conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable for the sample leg) ' + label });

    const where = outboundAbandonWhere_(scope, deptQueues, from, to)
      + ' AND c.caller_hash IS NOT NULL';
    const sql =
      "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
      + 'SELECT c.call_id AS a_id, c.call_date::text AS a_date, c.call_start AS a_start, '
      +   'cb.o_id, cb.o_date, cb.o_start '
      + 'FROM inbound_calls c '
      + 'LEFT JOIN LATERAL ('
      +   'SELECT o.call_id AS o_id, o.call_date::text AS o_date, o.call_start AS o_start '
      +   'FROM outbound_calls o '
      +   'WHERE o.callee_hash = c.caller_hash '
      +     'AND o.call_date >= c.call_date '
      +     'AND o.call_date <= c.call_date + ' + OUTBOUND_CALLBACK_WINDOW_DAYS + ' '
      +     "AND (o.call_date::timestamp + COALESCE(o.call_start,'00:00:00')::interval)"
      +       " >= (c.call_date::timestamp + COALESCE(c.call_start,'00:00:00')::interval) "
      +   "ORDER BY o.call_date, COALESCE(o.call_start,'00:00:00') LIMIT 1"
      + ') cb ON true '
      + 'WHERE ' + where + ' '
      + 'ORDER BY c.call_date DESC, c.call_start DESC NULLS LAST LIMIT 200) t';
    const stmt = conn.createStatement();
    const rs = stmt.executeQuery(sql);
    const json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound-vetting');
    rs.close(); stmt.close();
    const rows = JSON.parse(json || '[]');
    const calledBack = [], uncalled = [];
    rows.forEach(function (r) {
      if (r.o_id != null && calledBack.length < sampleN) calledBack.push(r);
      else if (r.o_id == null && uncalled.length < sampleN) uncalled.push(r);
    });

    const failures = [];
    // Called-back pairs: the specific outbound row must exist, share the
    // caller's hash, and not precede the abandon. Bound params throughout.
    calledBack.forEach(function (p) {
      const v = conn.prepareStatement(
        'SELECT count(*) AS n FROM outbound_calls o, inbound_calls c '
        + 'WHERE c.call_id = ? AND c.call_date = ?::date '
        +   'AND o.call_id = ? AND o.call_date = ?::date '
        +   'AND o.callee_hash = c.caller_hash '
        +   "AND (o.call_date::timestamp + COALESCE(o.call_start,'00:00:00')::interval)"
        +     " >= (c.call_date::timestamp + COALESCE(c.call_start,'00:00:00')::interval)");
      v.setString(1, String(p.a_id)); v.setString(2, String(p.a_date));
      v.setString(3, String(p.o_id)); v.setString(4, String(p.o_date));
      const vr = v.executeQuery();
      const n = vr.next() ? Number(vr.getString('n')) : 0;
      vr.close(); v.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(8, 'outbound-vetting');   // OD-3: a count row
      const ok = n === 1;
      if (!ok) failures.push('called-back ' + p.a_id + '@' + p.a_date + ' -> ' + p.o_id + '@' + p.o_date);
      Logger.log('sample called-back: abandon %s @ %s %s -> outbound %s @ %s %s : %s',
        p.a_id, p.a_date, p.a_start || '(no time)', p.o_id, p.o_date, p.o_start || '(no time)',
        ok ? 'VERIFIED' : 'FAILED');
    });
    // Not-called-back abandons: NO qualifying outbound may exist in-window.
    uncalled.forEach(function (p) {
      const v = conn.prepareStatement(
        'SELECT count(*) AS n FROM outbound_calls o '
        + 'WHERE o.callee_hash = (SELECT caller_hash FROM inbound_calls '
        +   'WHERE call_id = ? AND call_date = ?::date) '
        +   'AND o.call_date >= ?::date '
        +   'AND o.call_date <= ?::date + ' + OUTBOUND_CALLBACK_WINDOW_DAYS + ' '
        +   "AND (o.call_date::timestamp + COALESCE(o.call_start,'00:00:00')::interval)"
        +     " >= (SELECT c.call_date::timestamp + COALESCE(c.call_start,'00:00:00')::interval "
        +       'FROM inbound_calls c WHERE c.call_id = ? AND c.call_date = ?::date)');
      v.setString(1, String(p.a_id)); v.setString(2, String(p.a_date));
      v.setString(3, String(p.a_date)); v.setString(4, String(p.a_date));
      v.setString(5, String(p.a_id)); v.setString(6, String(p.a_date));
      const vr = v.executeQuery();
      const n = vr.next() ? Number(vr.getString('n')) : 0;
      vr.close(); v.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(8, 'outbound-vetting');   // OD-3: a count row
      const ok = n === 0;
      if (!ok) failures.push('not-called-back ' + p.a_id + '@' + p.a_date + ' has ' + n + ' match(es)');
      Logger.log('sample not-called-back: abandon %s @ %s %s : %s',
        p.a_id, p.a_date, p.a_start || '(no time)', ok ? 'VERIFIED (0 matches)' : 'FAILED');
    });

    if (failures.length) {
      return logStatusReturn_({
        result: 'MISMATCH samples: ' + failures.length + '/' + (calledBack.length + uncalled.length)
          + ' re-verifications failed (' + label + ') — do NOT un-gate. ' + failures.join('; '),
        parityAbandoned: obAbandoned, failures: failures,
      });
    }
    // F43 (broad-scan 2026-10-14): Leg B certifies the callback JOIN only
    // through a called-back pair. With none sampled -- a quiet window, or a
    // caller_hash / callee_hash format drift that makes the join match
    // NOTHING -- every not-called-back re-check runs the same equality and
    // passes, and the old verdict said "release is a one-line gate removal"
    // for a report that would show a 0% callback rate. Parity over nothing
    // certifies nothing (the Batch-6 contract above).
    if (!calledBack.length) {
      return logStatusReturn_({
        result: 'INCONCLUSIVE (0 called-back pairs among the ' + rows.length + ' most recent abandons, so the '
          + 'callback join was never verified — widen OUTBOUND_VETTING_FROM/_TO; if a wide window still finds none, '
          + 'check that HMAC_SECRET matches across cdr-import and the dashboard, Operator State #17; never un-gate on this) '
          + label,
        parityAbandoned: obAbandoned, sampledCalledBack: 0, sampledUncalled: uncalled.length,
      });
    }
    // Self-cleaning tool params: only the PASS verdict clears them —
    // MISMATCH / INCONCLUSIVE / FAILED keep the window for the re-run
    // (the OPS-8 gate contract forbids un-gating on those anyway).
    if (typeof clearToolParamsAfterCleanRun_ === 'function') clearToolParamsAfterCleanRun_(
      ['OUTBOUND_VETTING_FROM', 'OUTBOUND_VETTING_TO', 'OUTBOUND_VETTING_DEPT', 'OUTBOUND_VETTING_SAMPLE'],
      'runOutboundVettingCheck');
    return logStatusReturn_({
      result: 'ok parity ' + obAbandoned + ' abandons match across both reports; '
        + calledBack.length + ' called-back + ' + uncalled.length
        + ' not-called-back samples re-verified (' + label + '). '
        + 'Spot-check any logged call id in Caller Lookup, then release is a one-line gate removal.',
      parityAbandoned: obAbandoned,
      sampledCalledBack: calledBack.length, sampledUncalled: uncalled.length,
    });
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

// ---------------------------------------------------------------------------
// ── sampleOutboundCallsForReview -- STEP 1b of the answer-quality work ─────
// (docs/outbound-callback-dept-plan.md "Step 1b"). Read-only, admin-gated,
// editor-run. It SAMPLES; it labels nothing and decides nothing.
//
// WHY IT EXISTS. Everything probeOutboundAnswerQuality and
// probeOutboundInstantConnects establish is UNLABELLED inference from timing:
// rings cluster at 21 / 26-27 / 30-31 s and we INTERPRET the clusters as
// carrier voicemail timeouts. Nobody has confirmed that one 31 s-ring connect
// went to voicemail. Two facts make a labelled check worth more than another
// histogram: the only independent signal in the probe DISAGREED (the
// repeat-callee modal ring is 0 s, not 31 s), and the band's measured purity
// caps precision near 69%, which is a judgement about how the number will be
// read rather than something the distribution can settle. The owner can hear
// the automated greeting and the agent's message in the recording, so the
// label is directly observable -- which makes this the cheapest decisive
// evidence available.
//
// ⚠ VOICEMAIL CANNOT BE A SAMPLING FILTER. It is the thing being inferred, so
// selecting on it would assume the conclusion. Of the classes worth labelling
// only two are stored facts (connected, never-connected); the rest are
// hypotheses about ring position. So the sample is drawn by RING STRATUM and
// the LISTENER assigns the label. `OB_REVIEW_STRATA_` mirrors the table in
// Step 1b and must be revisited if the measured band moves.
//
// ⚠ THE WORKSHEET IS BLINDED, AND THAT IS NOT DECORATION. If a row says
// "31 s ring", the label is contaminated by the hypothesis and the exercise
// confirms itself. So `worksheet` carries ONLY what is needed to FIND the
// recording -- token, date, time, agent -- and deliberately NOT ring or talk
// seconds, which would name the stratum outright. `key` maps token -> stratum
// afterwards. Tokens are assigned AFTER the shuffle, so their order leaks
// nothing either.
//
// PHI: none, and this is worth stating because the design question was open.
// A recording is locatable by AGENT + TIME, so no callee identity is needed:
// no phone number, no callee_hash and no call_id is selected, logged or
// returned. The probe convention holds here unchanged. What does leave is
// internal-staff and duration data (agent name, department, ring/talk).
//
// Window: the SAME OUTBOUND_PROBE_FROM / _TO as the two probes, on purpose --
// the sample must come from the distribution that was measured, or it
// validates a different population. It does NOT self-clear (#64 owns that).
// Size: OUTBOUND_REVIEW_N per stratum, default OB_REVIEW_DEFAULT_N_.

var OB_REVIEW_MAX_N_ = 40;       // per stratum: a listening exercise, not an export

// Mirrors Step 1b's table. `sql` is a fragment appended to the window
// predicate; it must reference only outbound_calls columns and carry no
// user input (these are literals, never operator-supplied).
//
// ⚠ `want` IS DELIBERATELY UNEVEN. C and B2 decide things -- the band's
// interior and its LEFT EDGE -- A and B measure what the ring CANNOT see
// (the recall ceiling), and E is the one data-integrity control, where a
// handful confirms `connected` means what it should.
//
// The IDs are frozen even where they now mislead (`B-human` is not a human
// control -- a voicemail rang 8 s): the scorer joins on the stratum id stored
// in each run's Key tab, so renaming one would make every in-flight run
// unscorable. Spending the same effort on each would
// buy precision where it changes nothing: at n=12 a share carries roughly a
// +/-13 pt Wilson interval, at n=20 about +/-10, and the call is "mostly
// machines vs a coin flip".
//
// ⚠ THE RING BANDS MUST TILE 0..INFINITY WITH NO GAP, and that is not
// theoretical: the first version ran B as 2-11 and C as 20-32, leaving
// 12-19 s in NO stratum -- and the FIRST two labelled voicemails the owner
// produced rang at 18 s and 22 s, so one of them sat in the hole and could
// never have been drawn. Worse, the hole was exactly where the band's left
// edge is in question. `ring` is the declarative range, pinned against the
// SQL and checked for gaps by outbound-report.test.js.
//
// B dropped its old `talk_seconds >= 20` condition with that fix. It made the
// bands non-contiguous (a 2-11 s ring with a short talk was also homeless),
// and a control PRE-FILTERED to the outcome it is meant to confirm is a
// weaker control: what a short ring actually is, is the thing being checked.
var OB_REVIEW_STRATA_ = [
  { id: 'A-instant',     want: 8,  ring: [0, 1],
    sql: 'connected AND ring_seconds <= 1',
    asks: 'the RECALL question -- how many instant connects are not a person' },
  { id: 'B-human',       want: 5,  ring: [2, 11],
    sql: 'connected AND ring_seconds BETWEEN 2 AND 11',
    asks: 'the RECALL question -- fast rings can be voicemail (one rang 8 s)' },
  { id: 'B2-shoulder',   want: 12, ring: [12, 19],
    sql: 'connected AND ring_seconds BETWEEN 12 AND 19',
    asks: "THE BAND'S LEFT EDGE -- a known voicemail rang 18 s here" },
  { id: 'C-inband',      want: 20, ring: [20, 32],
    sql: 'connected AND ring_seconds BETWEEN 20 AND 32',
    asks: 'THE QUESTION -- what fraction are machines' },
  { id: 'D-above',       want: 5,  ring: [33, null],
    sql: 'connected AND ring_seconds >= 33',
    asks: "whether the band's right edge is placed right" },
  { id: 'E-unconnected', want: 4,  ring: null,
    sql: 'NOT connected',
    asks: 'that the unconnected side is what we think' },
];

// ── The TALK-TIME test (owner, 2026-09-23) ────────────────────────────────
// Run "Review 20260922-1313" found that TALK separates a person from a
// machine far better than ring did: the best window, talk 8-79 s -> machine,
// scored 92% balanced accuracy. But that window was FITTED to the rows it was
// scored on, and the ring-drawn sample held no person call under 62 s -- so
// the rule's most likely failure (a person who answers and hangs up fast)
// was never tested.
//
// ⚠ THE RULE IS PRE-REGISTERED. It is fixed HERE, before the fresh sample is
// listened to, and the talk-mode scorer tests exactly this window without
// refitting. Changing it after a talk run has been labelled turns the test
// back into a fit -- which is why a pin fails on any edit. A genuinely new
// hypothesis gets a new constant AND a new sample.
var OB_REVIEW_TALK_RULE_ = { lo: 8, hi: 79, registered: '2026-09-23',
                             from: 'Review 20260922-1313' };

// Drawn by TALK band, weighted toward the rule's EDGES: 8-30 s is where a
// fast-hanging-up person would be called a machine, and 61-120 s straddles
// the right edge where short conversations meet long messages. So this is a
// STRESS test -- edge cases are over-represented, and its accuracy is a
// floor for the population's, not an estimate of it.
//
// Same rules as the ring strata: the bands TILE 1..infinity with no gap
// (connected implies talk > 0), `talk` is the declarative range pinned
// against the SQL, and the ids are frozen once a run exists.
var OB_REVIEW_TALK_STRATA_ = [
  { id: 'T1-under8',  want: 4,  talk: [1, 7],
    sql: 'connected AND talk_seconds BETWEEN 1 AND 7',
    asks: 'below the rule -- what a near-instant connect actually is' },
  { id: 'T2-8to30',   want: 10, talk: [8, 30],
    sql: 'connected AND talk_seconds BETWEEN 8 AND 30',
    asks: "THE RULE'S BLIND SPOT -- a person who answered and hung up fast is called a machine" },
  { id: 'T3-31to60',  want: 6,  talk: [31, 60],
    sql: 'connected AND talk_seconds BETWEEN 31 AND 60',
    asks: "the rule's core -- greeting plus a left message" },
  { id: 'T4-61to79',  want: 10, talk: [61, 79],
    sql: 'connected AND talk_seconds BETWEEN 61 AND 79',
    asks: "THE RIGHT EDGE, inside -- short conversations the rule calls machines" },
  { id: 'T5-80to120', want: 10, talk: [80, 120],
    sql: 'connected AND talk_seconds BETWEEN 80 AND 120',
    asks: 'THE RIGHT EDGE, outside -- long messages the rule calls people' },
  { id: 'T6-over120', want: 6,  talk: [121, null],
    sql: 'connected AND talk_seconds >= 121',
    asks: 'well above the rule -- a message then a silent line (the 8 s case) reads as a person' },
];

// The standing review workbook -- a SEPARATE spreadsheet, following the
// `HR_BACKUP_SS_ID` precedent (Operator State #59): review artifacts do not
// belong in the production workbook, whose ALLOCATED grid counts against the
// 10M-cell cap (Operator State #62) and whose tabs the pipeline reads.
var OB_REVIEW_SS_PROP_ = 'OB_REVIEW_SS_ID';
var OB_REVIEW_SS_NAME_ = 'Outbound Answer-Quality Review';
var OB_REVIEW_TAB_PREFIX_ = 'Review ';
var OB_REVIEW_KEY_PREFIX_ = 'Key ';
var OB_REVIEW_KEEP_ = 6;         // newest runs kept; a run is ~50 rows

// The labels a listener may assign. `voicemail` and `human` are the two that
// decide anything; the rest exist so an honest "I could not tell" does not
// get forced into one of them, which would bias the very share being measured.
var OB_REVIEW_LABELS_ = ['human', 'voicemail', 'ivr', 'no-answer', 'unclear'];

// ⚠ TWO MEASURES, and they answer different questions (owner labels,
// 2026-09-22). `voicemail` is what a VOICEMAIL THRESHOLD claims, so it is
// what the band's precision is measured against. But the KPI the classifier
// feeds is "did we reach the caller?", and an IVR / auto-attendant is a miss
// exactly like voicemail is -- the first live labelling round returned 2 `ivr`
// rows out of 12, which the voicemail share silently treats as neither hit
// nor miss. So NOT-REACHED is tallied beside it, and it is the right measure
// for the RECALL question: an IVR in a fast band is just as invisible to a
// ring threshold, and just as much a non-reach.
//
// `no-answer` is NOT here: on a connected row it means the listener could not
// hear an answer at all, which is a labelling problem rather than an outcome,
// and on an unconnected row it is the expected value. `unclear` stays out for
// the same reason -- folding either in would bias the measure.
var OB_REVIEW_NOT_REACHED_ = ['voicemail', 'ivr'];

/**
 * PURE. Shuffles in place with Fisher-Yates and assigns R01.. tokens in the
 * SHUFFLED order, so a token carries no information about its stratum.
 *
 * `rand` is injectable so a test can pin the blinding property against a
 * deterministic sequence rather than hoping a random run exhibits it.
 */
function obReviewShuffleAndToken_(rows, rand) {
  var r = rand || Math.random;
  var i, j, t;
  for (i = rows.length - 1; i > 0; i--) {
    j = Math.floor(r() * (i + 1));
    t = rows[i]; rows[i] = rows[j]; rows[j] = t;
  }
  var pad = String(rows.length).length;
  for (i = 0; i < rows.length; i++) {
    var n = String(i + 1);
    while (n.length < Math.max(2, pad)) n = '0' + n;
    rows[i].token = 'R' + n;
  }
  return rows;
}

/**
 * PURE. Splits one `call_start` into the date and clock time an operator
 * types into the recording search. Returns the raw string as `time` when it
 * does not parse -- a locator is better than a blank, and the date column
 * still carries call_date.
 */
function obReviewStartParts_(callStart) {
  var s = String(callStart == null ? '' : callStart).trim();
  var m = s.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return { time: s };
  var hh = m[1].length < 2 ? '0' + m[1] : m[1];
  return { time: hh + ':' + m[2] + ':' + (m[3] || '00') };
}

/**
 * PURE. The per-row recording link, from the operator's own URL TEMPLATE.
 *
 * WHY A TEMPLATE AND NOT A BUILT-IN URL. A recording is addressed by the
 * phone system's OWN id (`https://admin.8x8.com/recordings/details/<uuid>`),
 * and we do not store that id -- `outbound_calls.call_id` is the CDR's Call
 * ID, which in this feed is a NUMERIC epoch-millis-shaped value (the same id
 * space as the DQE AD/AE columns, which is exactly why those coerce through
 * the thousands-separator bug). It is not the recording UUID, so no deep link
 * is derivable from captured data. What IS derivable is a pre-filtered SEARCH
 * url, whose parameter scheme only the operator knows -- so they paste it
 * once into `OB_REVIEW_RECORDING_URL` and every row becomes a link.
 *
 * Placeholders: `{date}` `{time}` `{agent}` `{ext}`, each URI-encoded.
 * **`{callid}` is deliberately NOT offered:** supporting it would mean
 * selecting `call_id`, giving up this tool's no-call-id property (pinned) to
 * buy a link that cannot resolve anyway, since the id spaces differ.
 *
 * Returns '' with no template, so the column simply stays empty.
 *
 * ⚠ It must render a BARE URL, never a `=HYPERLINK(...)` formula: the cell
 * goes through `sheetSafeCell_`, which would prefix a leading `=` with an
 * apostrophe and turn the formula into visible text. Sheets auto-links a
 * bare https:// value anyway.
 */
function obReviewRecordingUrl_(template, row) {
  var t = String(template == null ? '' : template).trim();
  if (!t || !/^https?:\/\//i.test(t)) return '';
  var enc = function (v) { return encodeURIComponent(String(v == null ? '' : v)); };
  return t
    .replace(/\{date\}/g, enc(row && row.callDate))
    .replace(/\{time\}/g, enc(row && row.time))
    .replace(/\{agent\}/g, enc(row && row.agent))
    .replace(/\{ext\}/g, enc(row && row.ext));
}

// The worksheet's column order, in ONE place. Both the sheet write and the
// TSV fallback render from `obReviewWorksheetGrid_`, so a new column is added
// once and cannot appear in one and not the other -- the deptTableGrid_ rule
// ("one grid, two serialisations"), which exists because the CSV and the
// clipboard drifted apart when each built its own row.
var OB_REVIEW_WS_HEADER_ = ['Token', 'Date', 'Time', 'Agent', 'Ext', 'Department',
  'Recording', 'Label (' + OB_REVIEW_LABELS_.join(' / ') + ')', 'Notes'];
var OB_REVIEW_LABEL_COL_ = 8;    // 1-based: the Label column in the header above
var OB_REVIEW_KEY_HEADER_ = ['Token', 'Stratum', 'Ring (s)', 'Talk (s)', 'Attempts', 'Connected'];

/**
 * PURE. The BLINDED worksheet as a 2-D grid: token, date, time, agent, dept,
 * plus the two empty columns the listener fills.
 *
 * Ring, talk and stratum are ABSENT by design -- see the header. Agent and
 * department come from the external CDR feed and land in a spreadsheet cell
 * either way (written, or pasted from the TSV), so both go through
 * `sheetSafeCell_` HERE, once, rather than in each serialisation: the
 * injection rule's "CSV or not" clause.
 */
function obReviewWorksheetGrid_(rows, recordingTemplate) {
  var grid = [OB_REVIEW_WS_HEADER_.slice()];
  (rows || []).forEach(function (r) {
    grid.push([
      r.token, r.callDate, r.time,
      sheetSafeCell_(String(r.agent == null ? '' : r.agent)),
      sheetSafeCell_(String(r.ext == null ? '' : r.ext)),
      sheetSafeCell_(String(r.dept == null ? '' : r.dept)),
      obReviewRecordingUrl_(recordingTemplate, r),
      '', '',
    ]);
  });
  return grid;
}

/** PURE. The answer key as a grid, withheld until labelling is done. */
function obReviewKeyGrid_(rows) {
  var grid = [OB_REVIEW_KEY_HEADER_.slice()];
  (rows || []).slice().sort(function (a, b) {
    return a.token < b.token ? -1 : (a.token > b.token ? 1 : 0);
  }).forEach(function (r) {
    grid.push([r.token, r.stratum, (r.ring == null ? '' : r.ring),
               (r.talk == null ? '' : r.talk), (r.attempts == null ? '' : r.attempts),
               (r.connected ? 'yes' : 'no')]);
  });
  return grid;
}

/**
 * PURE. A grid as TSV, for the log fallback when the sheet write fails.
 *
 * TAB-separated because the paste target is a spreadsheet, which splits on
 * tabs. Cells are ALREADY `sheetSafeCell_`-neutralised by the grid builder;
 * what this adds is FLATTENING any tab or newline inside a value, since a
 * paste has no quoting convention to escape into and one stray tab shifts
 * every column after it silently. A written sheet cell holds them harmlessly,
 * which is why the flattening lives here and not in the grid.
 */
function obReviewGridToTsv_(grid) {
  return (grid || []).map(function (row) {
    return row.map(function (v) {
      return String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ');
    }).join('\t');
  }).join('\n');
}

/**
 * Opens (creating once) the standing review workbook. Same self-populating
 * shape as `HR_BACKUP_SS_ID`: the id lives in a Script Property, so the
 * operator never has to create or wire anything.
 */
function obReviewWorkbook_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(OB_REVIEW_SS_PROP_);
  var ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create(OB_REVIEW_SS_NAME_);
    props.setProperty(OB_REVIEW_SS_PROP_, ss.getId());
    Logger.log('[outbound-review] created the review workbook %s and stored its id in %s.',
      ss.getUrl(), OB_REVIEW_SS_PROP_);
  }
  return ss;
}

/**
 * Writes one run: a Review tab the listener fills in, and a HIDDEN Key tab.
 *
 * ⚠ THE KEY TAB IS FOR THE SCORER, NOT FOR THE LISTENER. Hiding a tab in
 * Sheets is a speed bump, not a control -- what makes the blinding hold is
 * that `scoreOutboundReviewSample` reads the key programmatically, so there
 * is no step in the workflow that requires a human to look at it. The tab is
 * named with that instruction so an operator who finds it knows why not to.
 *
 * Data validation on the Label column keeps a listener from inventing a
 * sixth label that the scorer would then have to guess at, and gives them a
 * dropdown instead of typing.
 */
function obReviewWriteTabs_(rows, meta) {
  var recordingTemplate = PropertiesService.getScriptProperties()
    .getProperty('OB_REVIEW_RECORDING_URL');
  var ss = obReviewWorkbook_();
  var stamp = Utilities.formatDate(new Date(), TZ, 'yyyyMMdd-HHmm');
  var wsName = OB_REVIEW_TAB_PREFIX_ + stamp;
  var keyName = OB_REVIEW_KEY_PREFIX_ + stamp;
  for (var k = 2; k < 50 && ss.getSheetByName(wsName); k++) {   // same-minute re-run
    wsName = OB_REVIEW_TAB_PREFIX_ + stamp + '-' + k;
    keyName = OB_REVIEW_KEY_PREFIX_ + stamp + '-' + k;
  }

  var wsGrid = obReviewWorksheetGrid_(rows, recordingTemplate);
  var ws = ss.insertSheet(wsName, 0);
  ws.getRange(1, 1, wsGrid.length, wsGrid[0].length).setValues(wsGrid);
  ws.getRange(1, 1, 1, wsGrid[0].length).setFontWeight('bold');
  ws.setFrozenRows(1);
  if (wsGrid.length > 1) {
    // A dropdown, not free text: the scorer has to bucket these, and an
    // invented label would land in its "unrecognised" pile instead of the
    // tally it was meant for.
    var rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(OB_REVIEW_LABELS_, true).setAllowInvalid(false).build();
    ws.getRange(2, OB_REVIEW_LABEL_COL_, wsGrid.length - 1, 1).setDataValidation(rule);
  }
  // The listener's instructions live ON the sheet, because a runbook in a doc
  // is not where someone labelling row 34 is looking.
  var noteCol = wsGrid[0].length + 2;
  ws.getRange(1, noteCol).setValue('How to label');
  ws.getRange(2, noteCol).setValue(
    (recordingTemplate
      ? 'Open each row\'s Recording link, listen, and pick a Label. '
      : 'Find each call in the phone system by AGENT + DATE + TIME, listen, and pick a Label. '
        + 'Tip: set the OB_REVIEW_RECORDING_URL Script Property to a search-url template '
        + '(placeholders {date} {time} {agent} {ext}) and every row becomes a link. ')
    + 'LABEL THE TERMINAL OUTCOME -- what the call ultimately amounted to, not what it '
    + 'passed through. A call that hit a screening prompt, went unanswered, then took a '
    + 'message is "voicemail". Reaching voicemail and NOT leaving a message is still '
    + '"voicemail" (a machine answered). Use "ivr" only when the call ENDED at a menu or '
    + 'auto-attendant without reaching a person or a mailbox. '
    + 'Ring and talk length are deliberately NOT shown -- they are the hypotheses under test. '
    + 'When every row is labelled, run scoreOutboundReviewSample() in the Apps Script editor. '
    + 'Partial is fine: it reports how many are still blank. '
    + 'Window sampled: ' + (meta && meta.from) + '..' + (meta && meta.to) + '.');
  ws.getRange(1, noteCol, 2, 1).setWrap(true);
  ws.setColumnWidth(noteCol, 420);

  var keyGrid = obReviewKeyGrid_(rows);
  var key = ss.insertSheet(keyName);
  key.getRange(1, 1, keyGrid.length, keyGrid[0].length).setValues(keyGrid);
  key.getRange(1, 1, 1, keyGrid[0].length).setFontWeight('bold');
  key.hideSheet();

  // Prune oldest runs. The stamp leads the name, so lexical order is
  // chronological (the HR_BACKUP_KEEP_ reasoning).
  [OB_REVIEW_TAB_PREFIX_, OB_REVIEW_KEY_PREFIX_].forEach(function (prefix) {
    var mine = ss.getSheets()
      .filter(function (t) { return t.getName().indexOf(prefix) === 0; })
      .sort(function (a, b) { return a.getName() < b.getName() ? -1 : (a.getName() > b.getName() ? 1 : 0); });
    while (mine.length > OB_REVIEW_KEEP_) ss.deleteSheet(mine.shift());
  });

  return { url: ss.getUrl(), worksheetTab: wsName, keyTab: keyName, rows: rows.length };
}

/**
 * PURE. Wilson score interval for a binomial share.
 *
 * Wilson, not the normal approximation, and the difference is the whole
 * reason this function exists: at n=20 with 18 voicemails the normal
 * interval runs past 100% and at 0 successes it collapses to zero width,
 * both of which would misreport exactly the small-sample cases this audit
 * produces. Returns null below one observation.
 */
function obWilsonInterval_(successes, n, z) {
  var k = Number(successes), N = Number(n);
  if (!isFinite(k) || !isFinite(N) || N < 1 || k < 0 || k > N) return null;
  var Z = (z === undefined || z === null) ? 1.96 : Number(z);
  var p = k / N;
  var z2 = Z * Z;
  var denom = 1 + z2 / N;
  var centre = (p + z2 / (2 * N)) / denom;
  var half = (Z * Math.sqrt((p * (1 - p) / N) + (z2 / (4 * N * N)))) / denom;
  var lo = Math.max(0, centre - half), hi = Math.min(1, centre + half);
  return {
    share: Math.round(p * 1000) / 1000,
    lo: Math.round(lo * 1000) / 1000,
    hi: Math.round(hi * 1000) / 1000,
    halfWidthPts: Math.round(((hi - lo) / 2) * 1000) / 10,
    n: N, successes: k,
  };
}

/**
 * PURE. Joins labels to strata and tallies. `wsGrid` / `keyGrid` are the two
 * tabs read verbatim, header row included.
 *
 * Deliberately does NOT force an unrecognised or blank label into a bucket:
 * `unlabelled` and `unrecognised` are reported separately, because folding a
 * blank into "not voicemail" would bias the one share the audit exists to
 * measure, in the direction of refusing the band.
 */
function obReviewTally_(wsGrid, keyGrid) {
  var out = { byStratum: {}, unlabelled: 0, unrecognised: [], totalRows: 0, labelled: 0,
              tokensMissingKey: [], byLabel: {} };
  var stratumOf = {}, durOf = {}, i, row;
  // Ring / talk / connected are located by HEADER, not position, so an older
  // run's key tab (or a column added later) cannot feed the talk comparison
  // the wrong column. A key without them still scores; it just has no
  // durations to compare.
  var head = ((keyGrid || [])[0] || []).map(function (c) { return String(c == null ? '' : c).trim(); });
  var ringIx = head.indexOf(OB_REVIEW_KEY_HEADER_[2]);
  var talkIx = head.indexOf(OB_REVIEW_KEY_HEADER_[3]);
  var connIx = head.indexOf(OB_REVIEW_KEY_HEADER_[5]);
  var num = function (v) {
    var t = String(v == null ? '' : v).trim();
    return (t === '' || !isFinite(Number(t))) ? null : Number(t);
  };
  for (i = 1; i < (keyGrid || []).length; i++) {
    row = keyGrid[i];
    if (!row || !row[0]) continue;
    var tok = String(row[0]).trim();
    stratumOf[tok] = String(row[1] == null ? '' : row[1]).trim();
    if (talkIx >= 0 && connIx >= 0) {
      durOf[tok] = {
        connected: String(row[connIx] == null ? '' : row[connIx]).trim().toLowerCase() === 'yes',
        talk: num(row[talkIx]),
        ring: ringIx >= 0 ? num(row[ringIx]) : null,
      };
    }
  }
  var labelSet = {};
  OB_REVIEW_LABELS_.forEach(function (l) { labelSet[l] = true; });

  for (i = 1; i < (wsGrid || []).length; i++) {
    row = wsGrid[i];
    if (!row || !row[0]) continue;
    var token = String(row[0]).trim();
    out.totalRows++;
    var st = stratumOf[token];
    if (!st) { out.tokensMissingKey.push(token); continue; }
    if (!out.byStratum[st]) {
      out.byStratum[st] = { n: 0, labels: {}, unlabelled: 0, notReached: 0 };
    }
    var bucket = out.byStratum[st];
    bucket.n++;
    var raw = String(row[OB_REVIEW_LABEL_COL_ - 1] == null ? '' : row[OB_REVIEW_LABEL_COL_ - 1])
      .trim().toLowerCase();
    if (!raw) { bucket.unlabelled++; out.unlabelled++; continue; }
    if (!labelSet[raw]) { out.unrecognised.push(token + '=' + raw); continue; }
    bucket.labels[raw] = (bucket.labels[raw] || 0) + 1;
    if (OB_REVIEW_NOT_REACHED_.indexOf(raw) >= 0) bucket.notReached++;
    out.labelled++;
    // Durations by LABEL, connected rows only: an unconnected row has no
    // talk by definition, so it would only pad the comparison with zeros.
    var d = durOf[token];
    if (d && d.connected && d.talk !== null) {
      var bl = out.byLabel[raw] || (out.byLabel[raw] = { talk: [], ring: [] });
      bl.talk.push(d.talk);
      if (d.ring !== null) bl.ring.push(d.ring);
    }
  }
  return out;
}

/**
 * PURE. Five-number summary (nearest-rank), or null for an empty list.
 */
function obReviewQuantiles_(vals) {
  var v = (vals || []).filter(function (x) { return typeof x === 'number' && isFinite(x); })
    .slice().sort(function (a, b) { return a - b; });
  if (!v.length) return null;
  var at = function (q) { return v[Math.min(v.length - 1, Math.max(0, Math.ceil(q * v.length) - 1))]; };
  return { n: v.length, min: v[0], p25: at(0.25), median: at(0.5), p75: at(0.75), max: v[v.length - 1] };
}

/**
 * PURE. Does TALK time separate a machine from a person, where ring could not?
 *
 * The owner's labels answered the ring question: voicemail share RISES with
 * ring (roughly 30% -> 40% -> 65% -> 80% across the bands) but never splits
 * cleanly, and ~40% of all voicemail sits in the 0-1 s band where ring says
 * nothing. Talk is the other stored duration, and the natural hypothesis is a
 * WINDOW -- a left message is ~15-45 s, a person is shorter (a quick "not
 * interested") or longer (a conversation). So the search is over every
 * `a <= talk <= b` window (which includes both one-sided cuts as its edge
 * cases), scored by BALANCED accuracy so the larger class cannot win by
 * volume.
 *
 * Machine = NOT REACHED (voicemail + ivr) -- the `reached` KPI's question.
 * `no-answer` / `unclear` stay out: neither is an outcome.
 *
 * ⚠ THE BEST WINDOW IS FOUND IN-SAMPLE, SO IT IS OPTIMISTIC. That makes the
 * result ASYMMETRIC: a window that fails here fails everywhere, while one that
 * passes has only earned a fresh sample to confirm it on. The wording says so.
 */
var OB_REVIEW_TALK_MIN_CLASS_N_ = 8;     // labelled connected rows needed in EACH class
var OB_REVIEW_TALK_SEPARATES_BA_ = 0.85; // in-sample balanced accuracy to call it separating

function obReviewTalkComparison_(byLabel) {
  var src = byLabel || {};
  var out = { byLabel: {}, separation: null };
  Object.keys(src).sort().forEach(function (l) {
    var b = src[l] || {};
    out.byLabel[l] = { n: (b.talk || []).length, talk: obReviewQuantiles_(b.talk),
                       ring: obReviewQuantiles_(b.ring) };
  });
  var human = ((src.human || {}).talk || []).slice();
  var machine = [];
  OB_REVIEW_NOT_REACHED_.forEach(function (l) { machine = machine.concat((src[l] || {}).talk || []); });
  var sep = { humanN: human.length, machineN: machine.length,
              humanMedian: human.length ? obReviewQuantiles_(human).median : null,
              machineMedian: machine.length ? obReviewQuantiles_(machine).median : null,
              separates: null, best: null };
  out.separation = sep;
  if (human.length < OB_REVIEW_TALK_MIN_CLASS_N_ || machine.length < OB_REVIEW_TALK_MIN_CLASS_N_) {
    sep.reason = 'needs ' + OB_REVIEW_TALK_MIN_CLASS_N_ + ' labelled connected rows in EACH of '
      + 'human and voicemail/ivr (have ' + human.length + ' / ' + machine.length + ')';
    return out;
  }
  var cuts = human.concat(machine).slice().sort(function (a, b) { return a - b; })
    .filter(function (x, i, a) { return i === 0 || x !== a[i - 1]; });
  var inWin = function (lo, hi) { return function (x) { return x >= lo && x <= hi; }; };
  var best = null;
  for (var i = 0; i < cuts.length; i++) {
    for (var j = i; j < cuts.length; j++) {
      var f = inWin(cuts[i], cuts[j]);
      var tp = machine.filter(f).length;               // machine inside the window
      var tn = human.length - human.filter(f).length;  // person outside it
      var ba = (tp / machine.length + tn / human.length) / 2;
      // Ties go to the WIDER window found first -- never a sliver fitted to
      // one row.
      if (!best || ba > best.ba + 1e-9) {
        best = { lo: cuts[i], hi: cuts[j], ba: ba, tp: tp, fp: human.length - tn };
      }
    }
  }
  sep.best = {
    rule: 'talk ' + best.lo + '-' + best.hi + ' s → machine',
    lo: best.lo, hi: best.hi,
    balancedAccuracy: Math.round(best.ba * 1000) / 1000,
    machineRecall: Math.round((best.tp / machine.length) * 1000) / 1000,
    precision: (best.tp + best.fp) ? Math.round((best.tp / (best.tp + best.fp)) * 1000) / 1000 : null,
  };
  sep.separates = best.ba >= OB_REVIEW_TALK_SEPARATES_BA_;
  sep.reason = sep.separates
    ? ('TALK TIME MAY SEPARATE THEM: the best in-sample rule (' + sep.best.rule + ') reaches '
       + Math.round(best.ba * 100) + '% balanced accuracy (person median ' + sep.humanMedian
       + ' s vs machine median ' + sep.machineMedian + ' s). In-sample is the OPTIMISTIC case '
       + '-- confirm it on a fresh sample before building anything on it.')
    : ('TALK TIME DOES NOT SEPARATE THEM EITHER: even the best in-sample rule (' + sep.best.rule
       + ') reaches only ' + Math.round(best.ba * 100) + '% balanced accuracy (person median '
       + sep.humanMedian + ' s vs machine median ' + sep.machineMedian + ' s), and in-sample '
       + 'is the OPTIMISTIC case. Neither stored duration can tell a machine from a person.');
  return out;
}

/**
 * PURE. The fewest stratum-C rows at which THIS share would clear either bar,
 * or null when no sample size ever would.
 *
 * Exists because "label more rows" was the scorer's only advice for an
 * inconclusive C, and at a share near the bars it is advice that cannot be
 * followed: 13/20 (65%) clears the 60% lower bound only at ~350 rows, and a
 * share between the two bars (50-60%) never clears either, however much is
 * listened to. Assumes the share holds as n grows -- the honest reading of
 * "how much more would it take".
 */
var OB_REVIEW_DECIDE_SEARCH_MAX_ = 2000;

/**
 * PURE. The TALK-mode verdict: the PRE-REGISTERED rule (OB_REVIEW_TALK_RULE_)
 * applied as-is to a fresh talk-stratified run -- never refitted.
 *
 * Two rates, each with its Wilson interval, because the rule can fail in two
 * different ways and a single accuracy would let one hide the other:
 *   machineRecall -- of the calls a machine answered (voicemail + ivr), the
 *                    share the rule calls a machine;
 *   personKept    -- of the calls a person answered, the share the rule
 *                    leaves as a person (the fast-hang-up blind spot lives here).
 * `validated` needs BOTH lower bounds at OB_REVIEW_TALK_VALIDATE_LO_;
 * `refuted` needs EITHER upper bound below it. The sample over-represents the
 * rule's edges on purpose, so these are FLOORS for the population's rates.
 */
var OB_REVIEW_TALK_VALIDATE_LO_ = 0.7;

function obReviewTalkRuleVerdict_(byLabel, rule) {
  var R = rule || OB_REVIEW_TALK_RULE_;
  var src = byLabel || {};
  var inRule = function (t) { return t >= R.lo && t <= R.hi; };
  var human = ((src.human || {}).talk || []);
  var machine = [];
  OB_REVIEW_NOT_REACHED_.forEach(function (l) { machine = machine.concat((src[l] || {}).talk || []); });
  var tp = machine.filter(inRule).length;
  var kept = human.filter(function (t) { return !inRule(t); }).length;
  var out = {
    verdict: 'inconclusive', rule: 'talk ' + R.lo + '-' + R.hi + ' s → machine',
    registered: R.registered, humanN: human.length, machineN: machine.length,
    machineRecall: machine.length ? obWilsonInterval_(tp, machine.length) : null,
    personKept: human.length ? obWilsonInterval_(kept, human.length) : null,
    // The two ways to be wrong, counted rather than left inside a rate.
    fastHangupPeople: human.filter(function (t) { return t <= 30 && inRule(t); }).length,
    longMachines: machine.filter(function (t) { return t > R.hi; }).length,
    shortMachines: machine.filter(function (t) { return t < R.lo; }).length,
    reason: '',
  };
  if (human.length < OB_REVIEW_TALK_MIN_CLASS_N_ || machine.length < OB_REVIEW_TALK_MIN_CLASS_N_) {
    out.reason = 'needs ' + OB_REVIEW_TALK_MIN_CLASS_N_ + ' labelled connected rows in EACH of '
      + 'person and voicemail/ivr (have ' + human.length + ' / ' + machine.length
      + ') -- label more of the run before reading the rule';
    return out;
  }
  var mr = out.machineRecall, pk = out.personKept;
  var pct = function (x) { return Math.round(x * 100); };
  var line = out.rule + ' (pre-registered ' + R.registered + ', NOT refitted): catches '
    + pct(mr.share) + '% of machine answers (' + pct(mr.lo) + '-' + pct(mr.hi) + '%), keeps '
    + pct(pk.share) + '% of people as people (' + pct(pk.lo) + '-' + pct(pk.hi) + '%)';
  if (mr.lo >= OB_REVIEW_TALK_VALIDATE_LO_ && pk.lo >= OB_REVIEW_TALK_VALIDATE_LO_) {
    out.verdict = 'validated';
    out.reason = line + ' -- it held on a fresh sample that over-weights its edges, so its '
      + 'population accuracy is at least this. Still research: nothing reaches the reports '
      + 'without an owner ruling';
  } else if (mr.hi < OB_REVIEW_TALK_VALIDATE_LO_ || pk.hi < OB_REVIEW_TALK_VALIDATE_LO_) {
    out.verdict = 'refuted';
    out.reason = line + ' -- it FAILED out of sample (' + (pk.hi < OB_REVIEW_TALK_VALIDATE_LO_
      ? 'it calls too many people machines' : 'it misses too many machines')
      + '), so the 92% was the fit, not the rule. Do not refit on this run';
  } else {
    out.reason = line + ' -- the intervals still span the ' + pct(OB_REVIEW_TALK_VALIDATE_LO_)
      + '% bar; label more of THIS rule on a new talk run (raise OUTBOUND_REVIEW_N), '
      + 'never a new window fitted to these rows';
  }
  if (out.fastHangupPeople) {
    out.reason += '. ' + out.fastHangupPeople + ' person call(s) at 30 s or under were called '
      + 'machines -- the blind spot this run was drawn to find';
  }
  return out;
}

function obReviewRowsToDecide_(share) {
  var p = Number(share);
  if (!isFinite(p) || p < 0 || p > 1) return null;
  for (var n = OB_REVIEW_C_MIN_N_; n <= OB_REVIEW_DECIDE_SEARCH_MAX_; n++) {
    var ci = obWilsonInterval_(Math.round(p * n), n);
    if (ci && (ci.lo >= OB_REVIEW_C_VALIDATE_LO_ || ci.hi < OB_REVIEW_C_REFUTE_HI_)) return n;
  }
  return null;
}

function sampleOutboundCallsForReview() {
  assertAdmin_();
  return obReviewSample_(OB_REVIEW_STRATA_, 'ring');
}

/**
 * The TALK-mode sample: the fresh, talk-stratified draw that tests the
 * pre-registered OB_REVIEW_TALK_RULE_ (see OB_REVIEW_TALK_STRATA_). Same
 * blinded worksheet, same standing workbook, same window, same PHI rules --
 * only the strata differ, and the scorer recognises the run by its stratum
 * ids. Editor-run, admin-gated (the INV-01 review-worksheet carve-out).
 */
function sampleOutboundCallsForReviewByTalk() {
  assertAdmin_();
  return obReviewSample_(OB_REVIEW_TALK_STRATA_, 'talk');
}

/** The shared sampler body. `strata` is one of the two stratum tables. */
function obReviewSample_(strata, mode) {
  var props = PropertiesService.getScriptProperties();
  var win = obProbeWindow_(props);
  var from = win.from, to = win.to, anchor = null;
  // OUTBOUND_REVIEW_N, when set, OVERRIDES every stratum with one uniform
  // count -- an escape hatch for a deliberately bigger or smaller run. Unset
  // (the normal case) each stratum takes its own `want`, which is uneven on
  // purpose; see strata.
  var uniform = Math.round(Number(props.getProperty('OUTBOUND_REVIEW_N')) || 0);
  if (!isFinite(uniform) || uniform < 1) uniform = 0;
  if (uniform > OB_REVIEW_MAX_N_) uniform = OB_REVIEW_MAX_N_;
  var wantFor = function (st) {
    var w = uniform || Number(st.want) || 1;
    return Math.min(OB_REVIEW_MAX_N_, Math.max(1, Math.round(w)));
  };
  var label = from + '..' + to + ' (all departments)';

  var conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable) ' + label });
    // Re-resolve the window now that a connection exists, so an UNSET window
    // ends at the latest date the data holds rather than at yesterday. The
    // pre-connection call above still validates an explicitly pinned window
    // (and throws on a bad one) before any connection is opened.
    anchor = obProbeAnchorDate_(conn);
    win = obProbeWindow_(props, null, anchor);
    from = win.from; to = win.to;
    label = from + '..' + to + ' (all departments)'
      + (win.anchoredTo ? ' [anchored to the latest data]' : '');

    // One round trip, one getString (the JDBC discipline). Each stratum is
    // sampled independently with ORDER BY random(), so a quiet stratum does
    // not starve a busy one -- which a single global sample would do, and the
    // in-band stratum is the smallest of the five.
    // The stratum travels as its INDEX, not its name: an integer needs no
    // quoting helper, so nothing operator- or name-derived is ever
    // concatenated into this statement. `sx` is mapped back in JS below.
    var parts = strata.map(function (st, sx) {
      return '(SELECT ' + sx + ' AS sx, call_date::text AS d, '
        + 'call_start AS st, agent_name AS ag, agent_ext AS ax, department AS dp, '
        + 'ring_seconds AS rs, talk_seconds AS ts, attempts AS at, connected AS cn '
        + 'FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date AND '
        + st.sql + ' ORDER BY random() LIMIT ' + wantFor(st) + ')';
    });
    var sql = "SELECT COALESCE(json_agg(json_build_object("
      + "'sx', sx, 'd', d, 'st', st, 'ag', ag, 'ax', ax, 'dp', dp, "
      + "'rs', rs, 'ts', ts, 'at', at, 'cn', cn)), '[]')::text AS j FROM ("
      + parts.join(' UNION ALL ') + ') s';
    var ps = conn.prepareStatement(sql);
    var nParams = (sql.match(/\?::date/g) || []).length;
    for (var pi = 1; pi + 1 <= nParams; pi += 2) {
      ps.setString(pi, from); ps.setString(pi + 1, to);
    }
    var rs = ps.executeQuery();
    var json = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound-review');
    rs.close(); ps.close();

    var raw = JSON.parse(json || '[]');
    var rows = (raw || []).map(function (r) {
      return {
        stratum: (strata[Number(r.sx)] || {}).id || '?',
        callDate: String(r.d || ''),
        time: obReviewStartParts_(r.st).time,
        agent: String(r.ag == null ? '' : r.ag), ext: String(r.ax == null ? '' : r.ax),
        dept: String(r.dp == null ? '' : r.dp),
        ring: r.rs == null ? null : Number(r.rs), talk: r.ts == null ? null : Number(r.ts),
        attempts: r.at == null ? null : Number(r.at), connected: !!r.cn,
      };
    });

    var perStratum = {};
    strata.forEach(function (st) { perStratum[st.id] = 0; });
    rows.forEach(function (r) {
      if (perStratum[r.stratum] !== undefined) perStratum[r.stratum]++;
    });
    // THIN = fewer rows than asked for, judged per stratum against its own
    // request rather than one global floor: 4 of 4 in a control is complete,
    // 4 of 20 in stratum C is not a decision.
    var thin = strata.filter(function (st) {
      return perStratum[st.id] < Math.min(wantFor(st), Math.max(3, Math.ceil(wantFor(st) * 0.6)));
    }).map(function (st) { return st.id + ' (' + perStratum[st.id] + ' of ' + wantFor(st) + ')'; });

    obReviewShuffleAndToken_(rows, null);

    var out = {
      mode: mode,
      // `anchoredTo` / `anchorDate` so a SILENT anchor failure is visible: a
      // fallback to the calendar produces the same dates as an anchor that
      // happens to land on yesterday, and the whole point of the anchor is
      // to avoid measuring days with no data. Without this the two are
      // indistinguishable in the log.
      window: { from: from, to: to, anchoredToData: !!win.anchoredTo, anchorDate: anchor },
      perStratumRequested: strata.reduce(function (a, st) {
        a[st.id] = wantFor(st); return a;
      }, {}),
      perStratumSampled: perStratum,
      strata: strata.map(function (st) {
        return { id: st.id, asks: st.asks, selector: st.sql };
      }),
    };

    // Written straight into the standing review workbook, so there is no
    // copy-paste-out-of-a-log step. Best-effort: if the write fails the run
    // is not wasted -- the TSV goes to the log as it did before, and the
    // operator can paste it.
    try {
      out.sheet = obReviewWriteTabs_(rows, { from: from, to: to, mode: mode });
    } catch (we) {
      out.sheetError = String(we);
      out.worksheet = obReviewGridToTsv_(obReviewWorksheetGrid_(rows,
        PropertiesService.getScriptProperties().getProperty('OB_REVIEW_RECORDING_URL')));
      out.key = obReviewGridToTsv_(obReviewKeyGrid_(rows));
      Logger.log('[outbound-review] sheet write FAILED (%s) — falling back to the TSV below.', we);
      Logger.log('[outbound-review] worksheet (paste into a sheet):\n%s', out.worksheet);
    }
    out.howToUse = out.sheet
      ? ('Open ' + out.sheet.url + ' → tab "' + out.sheet.worksheetTab + '". Find each call in '
         + 'the phone system by AGENT + DATE + TIME, listen, and pick a Label from the dropdown. '
         + 'Ring and talk length are deliberately not shown — they are the hypotheses under test, and the '
         + 'hidden Key tab exists for the scorer, not for you. When the rows are labelled (partial '
         + 'is fine) run scoreOutboundReviewSample() — it joins the key, tallies per stratum and '
         + 'returns the verdict, so there is no manual join or pivot to do.')
      : ('Sheet write failed — paste `worksheet` into a spreadsheet, label every row, and do NOT '
         + 'open `key` until they are all labelled.');
    out.result = 'ok sampled ' + rows.length + ' calls for review across '
      + strata.length + ' ' + mode.toUpperCase() + ' strata ' + label
      + (out.sheet ? ' → ' + out.sheet.url + ' tab "' + out.sheet.worksheetTab + '"' : '')
      + (thin.length ? ' — ⚠ THIN: ' + thin.join(', ') + '; widen OUTBOUND_PROBE_FROM/_TO '
          + 'before drawing conclusions from those strata' : '')
      + ' — labels are assigned by the LISTENER; this tool infers nothing.';
    Logger.log('[outbound-review] %s', out.result);
    return logStatusReturn_(out);
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

/**
 * PURE. The verdict, from the tally. Separated from the sheet read so the
 * DECISION RULE is testable without a spreadsheet -- it is the part that has
 * to be right, and the part an operator should not be re-deriving by eye.
 *
 * Stratum C decides. `validated` needs its voicemail share's Wilson LOWER
 * bound above `OB_REVIEW_C_VALIDATE_LO_`: the point estimate alone would
 * call 14/20 a validation when the interval still reaches down to 48%, which
 * is the coin flip the audit exists to rule out. `refuted` is the mirror --
 * the UPPER bound below `OB_REVIEW_C_REFUTE_HI_`. Anything spanning both is
 * `inconclusive`, which is a result: it means listen to more of stratum C,
 * not pick whichever end you prefer.
 */
var OB_REVIEW_C_MIN_N_ = 8;          // below this an interval is too wide to conclude from
var OB_REVIEW_C_VALIDATE_LO_ = 0.6;  // Wilson lower bound to call the band validated
var OB_REVIEW_C_REFUTE_HI_ = 0.5;    // Wilson upper bound to call it refuted
var OB_REVIEW_LOW_MIN_N_ = 6;        // labelled 0-11s rows needed to speak about recall
var OB_REVIEW_LOW_VM_SHARE_ = 0.15;  // voicemail share in 0-11s that flags a recall ceiling
var OB_REVIEW_SHOULDER_VM_SHARE_ = 0.4;  // voicemail share in 12-19s that says the band starts too high

function obReviewVerdict_(tally) {
  var out = { verdict: 'inconclusive', reason: '', c: null, controls: {}, byBand: {},
              recallCeiling: null, shoulder: null, notes: [] };
  var byStratum = (tally && tally.byStratum) || {};
  var labelledIn = function (b) {
    var t = 0;
    Object.keys((b && b.labels) || {}).forEach(function (k) { t += b.labels[k]; });
    return t;
  };
  var notReachedIn = function (b) {
    var t = 0;
    OB_REVIEW_NOT_REACHED_.forEach(function (k) { t += ((b && b.labels && b.labels[k]) || 0); });
    return t;
  };

  // ── FINDINGS FIRST ─────────────────────────────────────────────────────
  // Everything below depends only on its OWN stratum, so it must be computed
  // BEFORE the stratum-C guards return. It used to sit after them, which
  // meant labelling the fast bands and not C produced NOTHING -- the recall
  // finding, arguably the most important output here, was silently withheld
  // and the listening effort wasted. Partial progress must yield partial
  // findings.

  // ⚠ A AND B ARE NOT HUMAN CONTROLS, and treating them as such was wrong.
  // A confirmed voicemail rang 8 s (call 1783984138413: agent left a message,
  // then sat on a silent line for ~2 min). So a fast ring does NOT imply a
  // person answered, and #65 never said it did -- it established that the
  // stored ring is TRUTHFUL, not who picked up. There are TWO kinds of
  // voicemail: a phone that rings out and forwards after a carrier timeout
  // (18-31 s, ring-detectable), and a phone that is off / on DND /
  // unconditionally forwarded, reached in call-setup time and
  // INDISTINGUISHABLE BY RING from a human answer.
  //
  // So voicemail in a low band is a FINDING about recall, not a broken
  // stratum. `E-unconnected` is the only genuine data-integrity control left.
  var check = function (id, expect, why) {
    var b = byStratum[id];
    if (!b) return;
    var tot = labelledIn(b);
    if (!tot) return;
    var hit = (b.labels[expect] || 0) / tot;
    out.controls[id] = { n: tot, expected: expect, share: Math.round(hit * 1000) / 1000 };
    if (hit < 0.5) {
      out.notes.push('⚠ CONTROL ' + id + ' came back ' + Math.round(hit * 100) + '% ' + expect
        + ', expected a majority — ' + why);
    }
  };
  check('E-unconnected', 'no-answer', 'a NOT-connected row that carries a real conversation '
    + 'means the stored `connected` flag is wrong, which would invalidate every figure here '
    + '(note: an unconnected call may have no recording to listen to at all)');

  // Every band's profile, in BOTH measures. Reported for all of them, not
  // just the fast ones, because "voicemail rate by ring band" is the shape
  // the threshold decision actually rests on.
  Object.keys(byStratum).forEach(function (id) {
    var b = byStratum[id];
    var tot = labelledIn(b);
    if (!tot) return;
    var nr = notReachedIn(b);
    out.byBand[id] = {
      n: tot,
      voicemail: b.labels.voicemail || 0,
      voicemailShare: Math.round(((b.labels.voicemail || 0) / tot) * 1000) / 1000,
      notReached: nr,
      notReachedShare: Math.round((nr / tot) * 1000) / 1000,
    };
  });

  // The RECALL ceiling, measured on NOT-REACHED rather than voicemail alone:
  // an IVR in a fast band is equally invisible to a ring threshold and
  // equally a non-reach, so counting only voicemail would understate what
  // the method misses.
  var lowNr = 0, lowVm = 0, lowN = 0;
  ['A-instant', 'B-human'].forEach(function (id) {
    var b = byStratum[id];
    if (!b) return;
    var tot = labelledIn(b);
    if (!tot) return;
    lowNr += notReachedIn(b);
    lowVm += (b.labels.voicemail || 0);
    lowN += tot;
  });
  if (lowN >= OB_REVIEW_LOW_MIN_N_) {
    var lowShare = lowNr / lowN;
    out.recallCeiling = { n: lowN, notReached: lowNr, voicemail: lowVm,
                          share: Math.round(lowShare * 1000) / 1000,
                          interval: obWilsonInterval_(lowNr, lowN) };
    if (lowShare >= OB_REVIEW_LOW_VM_SHARE_) {
      out.notes.push('⚠ THE RING CANNOT SEE IT: ' + Math.round(lowShare * 100) + '% of the '
        + '0-11 s rings did NOT reach a person (n=' + lowN + '; ' + lowVm + ' voicemail, '
        + (lowNr - lowVm) + ' IVR). Those are phones off / on DND / forwarded / screened, '
        + 'answered in call-setup time, and NO ring threshold can separate them from a real '
        + 'pickup. The band may still be precise, but `reached` stays OVER-COUNTED by this '
        + 'population -- which is the number managers act on. Do not enable `strict` on this '
        + 'evidence; `disclose` must say the reached figure is an upper bound.');
    }
  }

  // B2 is a second QUESTION, not a control: a voicemail-heavy shoulder means
  // the measured band starts too high, not that anything is broken.
  var b2 = byStratum['B2-shoulder'];
  if (b2 && labelledIn(b2)) {
    var b2tot = labelledIn(b2);
    var b2vm = (b2.labels.voicemail || 0) / b2tot;
    out.shoulder = { n: b2tot, voicemailShare: Math.round(b2vm * 1000) / 1000,
                     interval: obWilsonInterval_(b2.labels.voicemail || 0, b2tot) };
    if (b2vm >= OB_REVIEW_SHOULDER_VM_SHARE_) {
      out.notes.push('⚠ THE BAND STARTS TOO HIGH: ' + Math.round(b2vm * 100) + '% of the '
        + '12-19 s shoulder is voicemail too, so a 20 s left edge is MISSING those calls. '
        + 'Widen the band down before setting a threshold (a known voicemail rang 18 s).');
    }
  }

  // ── THE VERDICT: stratum C only ────────────────────────────────────────
  // The guards below decide the VERDICT and nothing else -- every finding
  // above is already on `out`, so an early return still reports them.
  var c = byStratum['C-inband'];
  if (!c || !c.n) { out.reason = 'no stratum-C rows found'; return out; }
  var labelled = labelledIn(c);
  var vm = (c.labels && c.labels.voicemail) || 0;
  var cNr = notReachedIn(c);
  out.c = { n: c.n, labelled: labelled, unlabelled: c.unlabelled || 0,
            voicemail: vm, interval: obWilsonInterval_(vm, labelled),
            // The VERDICT stays on voicemail -- that is what
            // OUTBOUND_VM_RING_SEC claims -- but not-reached travels with it,
            // because that is the measure the `reached` KPI cares about.
            notReached: cNr, notReachedInterval: obWilsonInterval_(cNr, labelled) };
  if (labelled < OB_REVIEW_C_MIN_N_) {
    out.reason = 'only ' + labelled + ' stratum-C rows labelled, need '
      + OB_REVIEW_C_MIN_N_ + ' before any interval is narrow enough to read'
      + (out.notes.length ? ' (the findings below stand on their own strata)' : '');
    return out;
  }
  var ci = out.c.interval;
  if (ci.lo >= OB_REVIEW_C_VALIDATE_LO_) {
    out.verdict = 'validated';
    out.reason = 'the in-band voicemail share is ' + Math.round(ci.share * 100) + '% ('
      + Math.round(ci.lo * 100) + '-' + Math.round(ci.hi * 100) + '% at 95%), so the band '
      + 'identifies voicemail well enough to threshold on -- DISCLOSE the measured precision '
      + 'and remember the classifier must still EXCLUDE the instant population (#65)';
  } else if (ci.hi < OB_REVIEW_C_REFUTE_HI_) {
    out.verdict = 'refuted';
    out.reason = 'the in-band voicemail share is only ' + Math.round(ci.share * 100) + '% ('
      + Math.round(ci.lo * 100) + '-' + Math.round(ci.hi * 100) + '% at 95%), so ring_seconds '
      + 'cannot carry this classifier here -- RELABEL `connected` in the callback table rather '
      + 'than reclassifying it, and do not set OUTBOUND_VM_RING_SEC';
  } else {
    // How many rows would settle it -- and whether that is a number anyone
    // can listen to. One sampler run draws at most OB_REVIEW_MAX_N_ per
    // stratum, so beyond that "label more" is advice that cannot be taken.
    var need = obReviewRowsToDecide_(ci.share);
    out.c.rowsToDecide = need;
    out.c.settleableByListening = need !== null && need <= OB_REVIEW_MAX_N_;
    out.reason = 'the in-band voicemail share is ' + Math.round(ci.share * 100) + '% but its 95% '
      + 'interval spans ' + Math.round(ci.lo * 100) + '-' + Math.round(ci.hi * 100) + '%, which '
      + 'covers both "mostly machines" and "a coin flip"';
    if (out.c.settleableByListening) {
      out.reason += ' -- at this share about ' + need + ' labelled stratum-C rows would settle it, '
        + 'so label more (re-run the sampler with OUTBOUND_REVIEW_N raised) rather than choosing '
        + 'an end';
    } else {
      out.reason += ' -- and MORE LISTENING WILL NOT SETTLE IT: at this share the interval clears '
        + 'a bar only ' + (need === null ? 'at NO sample size (it sits between the two bars)'
          : 'at ~' + need + ' rows, past what one run can draw (' + OB_REVIEW_MAX_N_ + ')')
        + '. The share IS the answer: about ' + Math.round(ci.share * 10) + ' in 10 in-band calls '
        + 'are voicemail -- too impure to threshold on silently, and not pure enough to call the '
        + 'band validated';
    }
  }

  // Only a CONTROL failure downgrades. The recall and shoulder findings are
  // about what the method can SEE and where its edge belongs -- not evidence
  // that stratum C is uninterpretable -- so they never touch the verdict.
  var controlFailed = Object.keys(out.controls).some(function (id) {
    return out.controls[id].share < 0.5;
  });
  if (controlFailed && out.verdict === 'validated') {
    out.verdict = 'inconclusive';
    out.reason = 'stratum C looked validated, but a CONTROL failed, so the strata themselves are '
      + 'in question: ' + out.notes.join(' ');
  }
  return out;
}

/**
 * Reads back a labelled review run and returns the tally + verdict.
 *
 * Read-only, admin-gated, editor-run. It does the join and the pivot the
 * operator would otherwise do by hand, and applies the decision rule from
 * `obReviewVerdict_` rather than leaving a share to be eyeballed. Pass a tab
 * name to score an older run; the default is the newest.
 */
function scoreOutboundReviewSample(worksheetTab) {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(OB_REVIEW_SS_PROP_);
  if (!id) {
    return logStatusReturn_({ result: 'FAILED (no review workbook yet — run '
      + 'sampleOutboundCallsForReview() first)' });
  }
  var ss;
  try { ss = SpreadsheetApp.openById(id); } catch (e) {
    return logStatusReturn_({ result: 'FAILED (cannot open the review workbook ' + id
      + '; clear ' + OB_REVIEW_SS_PROP_ + ' to start a new one): ' + e });
  }
  var wsName = String(worksheetTab || '').trim();
  if (!wsName) {
    // Newest run: the stamp leads the tab name, so lexical order is
    // chronological (the same property the prune relies on).
    var tabs = ss.getSheets()
      .map(function (t) { return t.getName(); })
      .filter(function (nm) { return nm.indexOf(OB_REVIEW_TAB_PREFIX_) === 0; })
      .sort();
    if (!tabs.length) {
      return logStatusReturn_({ result: 'FAILED (no "' + OB_REVIEW_TAB_PREFIX_
        + '*" tab in ' + ss.getUrl() + ')' });
    }
    wsName = tabs[tabs.length - 1];
  }
  var ws = ss.getSheetByName(wsName);
  if (!ws) return logStatusReturn_({ result: 'FAILED (no tab named "' + wsName + '")' });
  var keyName = OB_REVIEW_KEY_PREFIX_ + wsName.slice(OB_REVIEW_TAB_PREFIX_.length);
  var key = ss.getSheetByName(keyName);
  if (!key) {
    return logStatusReturn_({ result: 'FAILED (no key tab "' + keyName + '" for "' + wsName
      + '" — a run whose key was deleted cannot be scored; re-sample)' });
  }

  var wsGrid = ws.getDataRange().getDisplayValues();
  var keyGrid = key.getDataRange().getDisplayValues();
  var tally = obReviewTally_(wsGrid, keyGrid);
  var talk = obReviewTalkComparison_(tally.byLabel);

  // A TALK run is recognised by its stratum ids, and is scored ONLY against
  // the pre-registered rule: the refitted best window is still computed, but
  // as exploratory context -- quoting it as the result would undo the
  // pre-registration.
  var talkIds = {};
  OB_REVIEW_TALK_STRATA_.forEach(function (st) { talkIds[st.id] = true; });
  var isTalkRun = Object.keys(tally.byStratum).some(function (id) { return talkIds[id]; });
  if (isTalkRun) {
    var tv = obReviewTalkRuleVerdict_(tally.byLabel);
    var tout = {
      mode: 'talk', workbook: ss.getUrl(), worksheetTab: wsName,
      rows: tally.totalRows, labelled: tally.labelled, unlabelled: tally.unlabelled,
      byStratum: tally.byStratum, verdict: tv.verdict, why: tv.reason, talkRule: tv,
      talkByLabel: talk.byLabel, exploratoryRefit: talk.separation,
    };
    if (tally.unrecognised.length) tout.unrecognisedLabels = tally.unrecognised;
    if (tally.tokensMissingKey.length) tout.tokensMissingKey = tally.tokensMissingKey;
    tout.result = (tv.verdict === 'validated' ? 'ok VALIDATED'
        : (tv.verdict === 'refuted' ? 'ok REFUTED' : 'INCONCLUSIVE'))
      + ' (talk run) — ' + tv.reason + '. ' + tally.labelled + ' of ' + tally.totalRows
      + ' rows labelled in "' + wsName + '"'
      + (tally.unlabelled ? ' (' + tally.unlabelled + ' still blank)' : '')
      + '. Research only — nothing was set, and nothing reaches the reports.';
    Logger.log('[outbound-review] %s', tout.result);
    return logStatusReturn_(tout);
  }

  var verdict = obReviewVerdict_(tally);

  // byBand / recallCeiling / shoulder were computed by the verdict and then
  // dropped on the floor here -- the per-band profile is what the threshold
  // decision rests on, so it travels with the result.
  var out = {
    workbook: ss.getUrl(), worksheetTab: wsName,
    rows: tally.totalRows, labelled: tally.labelled, unlabelled: tally.unlabelled,
    byStratum: tally.byStratum, verdict: verdict.verdict, why: verdict.reason,
    stratumC: verdict.c, byBand: verdict.byBand, recallCeiling: verdict.recallCeiling,
    shoulder: verdict.shoulder, controls: verdict.controls, controlWarnings: verdict.notes,
    talkByLabel: talk.byLabel, talkSeparation: talk.separation,
  };
  if (tally.unrecognised.length) out.unrecognisedLabels = tally.unrecognised;
  if (tally.tokensMissingKey.length) out.tokensMissingKey = tally.tokensMissingKey;
  out.result = (verdict.verdict === 'validated' ? 'ok VALIDATED'
      : (verdict.verdict === 'refuted' ? 'ok REFUTED' : 'INCONCLUSIVE'))
    + ' — ' + verdict.reason + '. ' + tally.labelled + ' of ' + tally.totalRows
    + ' rows labelled in "' + wsName + '"'
    + (tally.unlabelled ? ' (' + tally.unlabelled + ' still blank)' : '')
    + (verdict.notes.length ? ' ' + verdict.notes.join(' ') : '')
    + (talk.separation && talk.separation.reason ? ' ' + (talk.separation.separates === null
        ? 'Talk-time comparison skipped: ' : '') + talk.separation.reason : '')
    + '. Nothing was set — a threshold is still an owner decision.';
  Logger.log('[outbound-review] %s', out.result);
  return logStatusReturn_(out);
}

// probeOutboundAnswerQuality -- STEP 1 of the answer-quality work
// (docs/outbound-callback-dept-plan.md Part 2). Read-only, admin-gated,
// editor-run, sibling of runOutboundVettingCheck. It MEASURES and reports;
// it sets nothing, writes nothing, and changes no payload.
//
// WHY IT EXISTS. `connected` counts a voicemail pickup as a connect, because
// the far end genuinely answers -- that is structural in the CDR and no new
// capture column fixes it. The one unused discriminator already stored is
// `ring_seconds` on a CONNECTED call: when voicemail answers, the handset
// first rang out to the carrier's no-answer timeout, a near-CONSTANT per
// destination. So the ring distribution on connected calls SHOULD be bimodal
// -- a broad low cluster (people) and a tight spike at the timeout.
//
// That spike is the whole basis for a voicemail classifier. If it is there,
// a threshold is defensible; if the distribution is flat or unimodal, it is
// not, and this probe says so rather than handing over a number that merely
// looks principled. Hence the OPS-8 verdict prefixes and the gate contract
// they carry: **never set OUTBOUND_VM_RING_SEC from an INCONCLUSIVE or
// FAILED run** (the same rule as Operator State #19 / #63).
//
// ⚠ ONE CAPTURE DETAIL THE PLAN DID NOT ACCOUNT FOR, and it changes the
// measurement. In cdr-import/outboundCalls.js, `connected` is true when ANY
// external leg had Talk>0 Answered, but `ring_seconds` is measured on the
// FIRST leg only (start -> that leg's connected edge). On a MULTI-ATTEMPT
// call those are two different legs, so the ring length and the connect need
// not belong to the same dial. Mixing them would blur exactly the spike we
// are looking for. The spike detection therefore runs on **attempts = 1**
// rows, where the two provably describe one leg. The all-attempts histogram
// is reported beside it (nothing is hidden), and the by-attempts split is
// one of the five measurements -- if the in-band share climbs with attempts,
// that is the plan's "a 3rd-attempt connect is likelier voicemail" showing up.
//
// FIVE MEASUREMENTS (the plan's list), in two round trips: the histograms
// cannot be cut at a threshold the first query has not derived yet, so
// query 1 measures and query 2 counts at the RESOLVED band.
//   1. ring_seconds histogram on connected rows, 1s buckets to 60s
//   2. talk_seconds histogram on connected rows, 5s buckets to 300s
//   3. the joint quadrant counts (ring band x talk threshold)
//   4. the same split by attempts (1 / 2 / 3+)
//   5. the per-callee-hash repeat check -- the same callee answering at the
//      SAME ring length repeatedly is voicemail with high confidence, and it
//      is the only signal here that can VALIDATE the threshold instead of
//      assuming it. Its modal ring is an INDEPENDENT estimate of the
//      timeout: when it agrees with the spike peak, two different arguments
//      reached the same number.
//
// PHI: aggregates only. No hash, no number, no call id is selected, logged
// or returned -- the repeat check counts GROUPS, never identifies one.
//
// Config (Script Properties, both optional): OUTBOUND_PROBE_FROM /
// OUTBOUND_PROBE_TO (default: the 28 days ending yesterday, script TZ -- the
// P16 lesson; a wider default than the vetting check's 14 because a
// distribution needs more mass than a parity count does). Company-wide by
// design: a carrier timeout is a property of the destination, not of a
// department, and dept scoping would drag the roster join in for nothing.
// Self-clearing on a clean verdict only (the clearToolParamsAfterCleanRun_
// rule), so a re-run after a fix re-measures the same window.

// Tunables. Each gate exists to refuse a number rather than to produce one;
// a run that trips any of them is INCONCLUSIVE, which is a legitimate
// outcome of a measurement and not a failure of it.
var OB_PROBE_RING_MAX_SEC_ = 60;        // 1s buckets to here; longer rings counted as overflow
var OB_PROBE_TALK_MAX_SEC_ = 300;       // talk histogram ceiling
var OB_PROBE_TALK_BUCKET_SEC_ = 5;      // talk bucket width
var OB_PROBE_MIN_CONNECTED_ = 200;      // fewer single-attempt connects than this proves nothing
var OB_PROBE_SPIKE_MIN_RATIO_ = 4;      // peak vs the MEDIAN bucket (a mean would be dragged up by the peak itself)
var OB_PROBE_SPIKE_MIN_SHARE_ = 0.08;   // the spike must hold this share of connects to be worth a rule
var OB_PROBE_SPIKE_MAX_WIDTH_SEC_ = 12; // a carrier timeout is TIGHT; wider is a cluster, not a timeout
var OB_PROBE_VM_FLOOR_SEC_ = 12;        // a peak below this is the human cluster's own mode
var OB_PROBE_MIN_LOW_SHARE_ = 0.15;     // bimodality: a real cluster must sit BELOW the spike
var OB_PROBE_CANDIDATE_MIN_TALK_SEC_ = 10;  // the plan's candidate, used only when no trough is found

// Band tunables (the multi-modal fallback below). The single-peak gates above
// test for ONE carrier timeout; these test for SEVERAL, which is what the
// 2026-09-18 live run actually found (bumps at 21 / 26-27 / 30-31 s).
var OB_PROBE_BAND_WIDTH_SEC_ = 16;        // scan window: standard no-answer timeouts span ~20-35s
var OB_PROBE_BAND_EDGE_RATIO_ = 1.5;      // an edge bucket must be this far above baseline to stay in
var OB_PROBE_BAND_MIN_SHARE_ = 0.12;      // a band this wide must hold more than a 2s peak did (0.08)
var OB_PROBE_BAND_MIN_EXCESS_SHARE_ = 0.06;  // mass ABOVE baseline, as a share of connects
var OB_PROBE_BAND_MIN_PURITY_ = 0.55;     // excess / band mass -- the precision ceiling; see obProbeRingBand_
var OB_PROBE_BAND_SEP_LOOKBACK_ = 3;      // buckets below the left edge used as the shoulder
var OB_PROBE_BAND_MAX_SHOULDER_ = 0.6;    // shoulder must be under this fraction of the band's mean

/**
 * PURE. Spike detection over the 1s ring histogram.
 *
 * Full-width-at-half-maximum around the modal second, then four independent
 * gates. Returns the same shape whether or not a spike was found, with
 * `reason` naming the FIRST gate that failed in this order: sample size ->
 * peak position -> prominence -> width -> spike share -> bimodality. The
 * order runs cheapest-and-most-fundamental first so the operator is told the
 * one thing most worth acting on ("widen the window" beats "the spike is
 * 3 seconds too wide" when there are 40 rows).
 *
 * `rows` is sparse ([{sec, n}]); it is densified here so the function owns
 * its own domain and a test can hand it a literal.
 */
function obProbeRingSpike_(rows, total) {
  var max = OB_PROBE_RING_MAX_SEC_;
  var counts = [], i;
  for (i = 0; i <= max; i++) counts.push(0);
  (rows || []).forEach(function (r) {
    var s = Math.round(Number(r && r.sec));
    var n = Number(r && r.n) || 0;
    if (!isFinite(s) || s < 0 || s > max) return;   // overflow is counted separately
    counts[s] += n;
  });
  var tot = Number(total) || 0;
  var out = {
    spike: false, reason: '', sampled: tot, peakSec: null, peakN: 0,
    baseline: null, ratio: null, widthSec: null, leftSec: null, rightSec: null,
    spikeCount: 0, spikeShare: 0, belowShare: 0,
    suggestedVmRingSec: null, suggestedToleranceSec: null,
  };
  if (tot < OB_PROBE_MIN_CONNECTED_) {
    out.reason = 'too-few-rows';
    return out;
  }
  // The peak is sought ONLY at or above the timeout floor, never as the
  // global maximum. Taking the global max looks equivalent and is not: in
  // any call centre most calls are answered by PEOPLE, so the human cluster
  // is normally the taller mode, and a global-max search would land on it
  // and reject every genuinely bimodal distribution as "peak too low". The
  // human cluster's job here is to be the mass BELOW the spike (the
  // bimodality gate), not to compete with it for the peak.
  var peakSec = OB_PROBE_VM_FLOOR_SEC_;
  for (i = OB_PROBE_VM_FLOOR_SEC_; i <= max; i++) if (counts[i] > counts[peakSec]) peakSec = i;
  var peakN = counts[peakSec];
  out.peakSec = peakSec; out.peakN = peakN;
  if (!peakN) { out.reason = 'empty-region'; return out; }

  // Baseline = the MEDIAN bucket. Robust by construction: the spike occupies
  // a handful of buckets out of 61, so it cannot move the median, while it
  // would inflate a mean and hide itself.
  var sorted = counts.slice().sort(function (a, b) { return a - b; });
  var mid = Math.floor(sorted.length / 2);
  var baseline = (sorted.length % 2) ? sorted[mid] : ((sorted[mid - 1] + sorted[mid]) / 2);
  out.baseline = baseline;
  // A zero median means most seconds are empty -- itself the concentrated
  // shape we are testing for -- so prominence is unbounded rather than
  // undefined. Reported as null (JSON has no Infinity) with the ratio gate
  // passed; the share and width gates still have to carry it.
  out.ratio = baseline > 0 ? Math.round((peakN / baseline) * 100) / 100 : null;

  // Full width at half maximum. The walk is deliberately NOT stopped at the
  // floor: a "spike" that merges into the human cluster is not separable,
  // and the width gate below is the right place to say so.
  var half = peakN / 2;
  var left = peakSec, right = peakSec;
  while (left > 0 && counts[left - 1] >= half) left--;
  while (right < max && counts[right + 1] >= half) right++;
  out.leftSec = left; out.rightSec = right;
  out.widthSec = right - left + 1;

  var inSpike = 0, below = 0;
  for (i = left; i <= right; i++) inSpike += counts[i];
  for (i = 0; i < left; i++) below += counts[i];
  out.spikeCount = inSpike;
  out.spikeShare = Math.round((inSpike / tot) * 1000) / 1000;
  out.belowShare = Math.round((below / tot) * 1000) / 1000;

  if (baseline > 0 && (peakN / baseline) < OB_PROBE_SPIKE_MIN_RATIO_) { out.reason = 'flat'; return out; }
  if (out.widthSec > OB_PROBE_SPIKE_MAX_WIDTH_SEC_) { out.reason = 'too-wide'; return out; }
  if (out.spikeShare < OB_PROBE_SPIKE_MIN_SHARE_) { out.reason = 'spike-too-small'; return out; }
  if (out.belowShare < OB_PROBE_MIN_LOW_SHARE_) { out.reason = 'unimodal'; return out; }

  out.spike = true;
  out.reason = 'ok';
  // The plan's two parameters, read straight off the measured spike: the
  // threshold is its LEFT edge, the tolerance its half-width.
  out.suggestedVmRingSec = left;
  out.suggestedToleranceSec = Math.ceil((right - left) / 2);
  return out;
}

/**
 * PURE. Band detection over the same 1s ring histogram -- the MULTI-MODAL
 * fallback for `obProbeRingSpike_`.
 *
 * WHY A SECOND DETECTOR RATHER THAN LOOSER GATES. The spike detector encodes
 * "one carrier, one no-answer timeout, therefore one tight peak". The first
 * live run (2026-09-18) measured something else: distinct bumps at 21 s
 * (2,077), 26-27 s (927 / 1,010) and 30-31 s (1,784 / 3,022) -- several
 * carriers with different pickup delays. A test that measures ONE 2 s-wide
 * peak cannot capture mass split three ways, so it refused at 7.7% against
 * the 8% floor. Widening `OB_PROBE_SPIKE_MAX_WIDTH_SEC_` would have "fixed"
 * that by letting a single FWHM swallow the dips, which is not the same claim
 * and would also swallow the human tail on any other distribution. So the
 * spike detector is left exactly as it was, and this runs only when the spike
 * refused for a multi-modal reason.
 *
 * WHAT IT ADDS, AND IT IS THE POINT: a PURITY gate. Summing a 13-16 s band
 * counts the baseline traffic inside it as if it were voicemail. On the live
 * numbers the 20-32 s band holds 13,798 calls, of which 13 x 330 = 4,290 are
 * baseline -- so roughly 31% of anything the band flags would be a human who
 * simply took a while to pick up. That is the classifier's precision ceiling,
 * it is measurable here, and no gate above looked at it. A band that is
 * mostly baseline is refused as `band-impure` rather than handed over as a
 * threshold, which is this probe's whole contract.
 *
 * WHAT KEEPS IT OFF THE HUMAN CLUSTER, precisely -- because the obvious
 * answer is wrong. The scan maximises enclosed mass over a FIXED-width
 * window, and at fixed width `mass - W*baseline` is maximal at exactly the
 * same window as `mass`, since the subtracted term is a constant. So the
 * objective provides NO protection against drifting onto people answering,
 * and it would be false to claim it does. Two other things provide it: the
 * left edge may not fall below `OB_PROBE_VM_FLOOR_SEC_`, and the SHOULDER
 * gate refuses a window whose immediately-preceding seconds are nearly as
 * busy -- which is what the upper tail of a human cluster looks like. The
 * excess is computed for the purity gate and the report, not to steer the
 * scan. The window is then TRIMMED to its own elevated edges, so the emitted
 * threshold is data-determined and not an artifact of the scan width.
 *
 * `rows` is sparse ([{sec, n}]), densified here so a test can hand it a
 * literal. Same return shape whether or not a band was found, with `reason`
 * naming the FIRST gate that failed.
 */
function obProbeRingBand_(rows, total) {
  var max = OB_PROBE_RING_MAX_SEC_;
  var counts = [], i;
  for (i = 0; i <= max; i++) counts.push(0);
  (rows || []).forEach(function (r) {
    var sec = Math.round(Number(r && r.sec));
    var n = Number(r && r.n) || 0;
    if (!isFinite(sec) || sec < 0 || sec > max) return;
    counts[sec] += n;
  });
  var tot = Number(total) || 0;
  var out = {
    band: false, reason: '', sampled: tot, leftSec: null, rightSec: null,
    widthSec: null, baseline: null, bandCount: 0, bandShare: 0,
    baselineCount: 0, excessCount: 0, excessShare: 0, purity: null,
    shoulder: null, shoulderRatio: null, belowShare: 0, peaks: [],
    suggestedVmRingSec: null, suggestedToleranceSec: null,
  };
  if (tot < OB_PROBE_MIN_CONNECTED_) { out.reason = 'too-few-rows'; return out; }

  // Same robust baseline as the spike detector: the median bucket cannot be
  // moved by a band occupying a sixth of the domain, while a mean would be.
  var sorted = counts.slice().sort(function (a, b) { return a - b; });
  var mid = Math.floor(sorted.length / 2);
  var baseline = (sorted.length % 2) ? sorted[mid] : ((sorted[mid - 1] + sorted[mid]) / 2);
  out.baseline = baseline;

  // Scan for the window of width W, left edge at or above the timeout floor,
  // carrying the most mass. Expressed as excess over baseline because that is
  // the quantity the purity gate needs anyway; at FIXED width the two rank
  // windows identically (see the docblock -- the floor and the shoulder gate,
  // not this objective, are what keep it off the human cluster).
  var w = OB_PROBE_BAND_WIDTH_SEC_;
  var bestLeft = null, bestExcess = -Infinity;
  for (i = OB_PROBE_VM_FLOOR_SEC_; i + w - 1 <= max; i++) {
    var mass = 0;
    for (var j = i; j <= i + w - 1; j++) mass += counts[j];
    var excess = mass - (w * baseline);
    if (excess > bestExcess) { bestExcess = excess; bestLeft = i; }
  }
  if (bestLeft === null) { out.reason = 'empty-region'; return out; }

  // Trim to the band's own elevated edges so the threshold is data-determined.
  var edge = baseline * OB_PROBE_BAND_EDGE_RATIO_;
  var left = bestLeft, right = bestLeft + w - 1;
  while (left <= right && counts[left] < edge) left++;
  while (right >= left && counts[right] < edge) right--;
  if (left > right) { out.reason = 'empty-region'; return out; }
  out.leftSec = left; out.rightSec = right; out.widthSec = right - left + 1;

  var bandCount = 0;
  for (i = left; i <= right; i++) bandCount += counts[i];
  var baselineCount = out.widthSec * baseline;
  var excessCount = Math.max(0, bandCount - baselineCount);
  out.bandCount = bandCount;
  out.baselineCount = Math.round(baselineCount);
  out.excessCount = Math.round(excessCount);
  out.bandShare = Math.round((bandCount / tot) * 1000) / 1000;
  out.excessShare = Math.round((excessCount / tot) * 1000) / 1000;
  out.purity = bandCount > 0 ? Math.round((excessCount / bandCount) * 1000) / 1000 : null;

  var below = 0;
  for (i = 0; i < left; i++) below += counts[i];
  out.belowShare = Math.round((below / tot) * 1000) / 1000;

  // The local maxima inside the band, reported so the operator can see WHY
  // the single-peak detector could not hold this shape.
  for (i = left; i <= right; i++) {
    var hiL = (i === left) || counts[i] >= counts[i - 1];
    var hiR = (i === right) || counts[i] >= counts[i + 1];
    if (hiL && hiR && counts[i] >= edge) out.peaks.push({ sec: i, n: counts[i] });
  }

  // Separation from the human cluster. A band is only a band if the seconds
  // immediately below it are materially quieter -- otherwise it is the upper
  // tail of people answering, and every gate above would still pass.
  var lookFrom = Math.max(0, left - OB_PROBE_BAND_SEP_LOOKBACK_);
  var shoulderN = 0, shoulderBuckets = 0;
  for (i = lookFrom; i < left; i++) { shoulderN += counts[i]; shoulderBuckets++; }
  var shoulderMean = shoulderBuckets ? (shoulderN / shoulderBuckets) : 0;
  var bandMean = bandCount / out.widthSec;
  out.shoulder = Math.round(shoulderMean);
  out.shoulderRatio = bandMean > 0 ? Math.round((shoulderMean / bandMean) * 1000) / 1000 : null;

  if (out.bandShare < OB_PROBE_BAND_MIN_SHARE_) { out.reason = 'band-too-small'; return out; }
  if (out.excessShare < OB_PROBE_BAND_MIN_EXCESS_SHARE_) { out.reason = 'band-is-baseline'; return out; }
  if (out.purity < OB_PROBE_BAND_MIN_PURITY_) { out.reason = 'band-impure'; return out; }
  if (shoulderBuckets && out.shoulderRatio > OB_PROBE_BAND_MAX_SHOULDER_) { out.reason = 'no-trough'; return out; }
  if (out.belowShare < OB_PROBE_MIN_LOW_SHARE_) { out.reason = 'unimodal'; return out; }

  out.band = true;
  out.reason = 'ok';
  // Same output contract as the spike path: threshold at the left edge,
  // tolerance the half-width. A band's tolerance is necessarily wider, which
  // is exactly why `purity` travels with it.
  out.suggestedVmRingSec = left;
  out.suggestedToleranceSec = Math.ceil((right - left) / 2);
  return out;
}

/**
 * PURE. The talk-histogram trough that would justify OUTBOUND_MIN_TALK_SEC.
 *
 * Looks for a local minimum BELOW the modal bucket -- the dip between
 * "hangups and misdials" and real conversations. Requires the trough to sit
 * at or under half of both shoulders, so a gentle slope does not get read as
 * a boundary. When there is no trough it says so and the candidate default
 * stays what it is: arbitrary. `rows` is sparse ([{sec, n}]), sec being the
 * bucket's LOWER edge.
 */
function obProbeTalkTrough_(rows, total) {
  var w = OB_PROBE_TALK_BUCKET_SEC_;
  var nb = Math.floor(OB_PROBE_TALK_MAX_SEC_ / w) + 1;
  var counts = [], i;
  for (i = 0; i < nb; i++) counts.push(0);
  (rows || []).forEach(function (r) {
    var s = Number(r && r.sec);
    var n = Number(r && r.n) || 0;
    if (!isFinite(s) || s < 0) return;
    var idx = Math.floor(s / w);
    if (idx >= 0 && idx < nb) counts[idx] += n;
  });
  var out = { trough: false, reason: '', troughSec: null, troughN: null,
              modeSec: null, leftPeakSec: null, rightPeakSec: null,
              suggestedMinTalkSec: OB_PROBE_CANDIDATE_MIN_TALK_SEC_,
              suggestedIsMeasured: false, sampled: Number(total) || 0 };
  if (out.sampled < OB_PROBE_MIN_CONNECTED_) { out.reason = 'too-few-rows'; return out; }
  var mode = 0;
  for (i = 0; i < nb; i++) if (counts[i] > counts[mode]) mode = i;
  out.modeSec = mode * w;

  // The trough is sought BETWEEN TWO HUMPS, wherever it sits -- NOT below the
  // mode. The first version searched only below the mode, on the assumption
  // that hangups cluster low and conversations high; the live distribution
  // (2026-09-15) has its mode at 5s with the real dip at 20s ABOVE it,
  // separating short calls from a second hump at 35-40s, and the detector
  // answered "mode-at-floor" -- a wrong answer, not a refusal. Whichever
  // side of the mode the boundary falls on, it is the same boundary.
  //
  // Scored by SEPARATION -- min(tallest to the left, tallest to the right)
  // minus the bucket itself -- so the winner is the split with the most
  // hump on BOTH sides. Scoring by depth alone would pick the emptiest
  // bucket in the tail, where there is no second hump to separate from.
  var leftMax = [], leftArg = [], rightMax = [], rightArg = [];
  var run = 0, arg = 0;
  for (i = 0; i < nb; i++) {                       // strictly BEFORE i
    leftMax[i] = run; leftArg[i] = arg;
    if (counts[i] > run) { run = counts[i]; arg = i; }
  }
  run = 0; arg = nb - 1;
  for (i = nb - 1; i >= 0; i--) {                  // strictly AFTER i
    rightMax[i] = run; rightArg[i] = arg;
    if (counts[i] > run) { run = counts[i]; arg = i; }
  }
  var firstPop = -1, lastPop = -1;
  for (i = 0; i < nb; i++) if (counts[i] > 0) { firstPop = i; break; }
  for (i = nb - 1; i >= 0; i--) if (counts[i] > 0) { lastPop = i; break; }
  if (firstPop < 0 || lastPop - firstPop < 2) { out.reason = 'unimodal'; return out; }
  var best = -1, bestSep = 0;
  for (i = firstPop + 1; i < lastPop; i++) {
    var sep = Math.min(leftMax[i], rightMax[i]) - counts[i];
    if (sep > bestSep) { bestSep = sep; best = i; }
  }
  // No bucket has a taller neighbourhood on BOTH sides: one hump, or a
  // monotonic slope. Either way there is no boundary to name.
  if (best < 0) { out.reason = 'unimodal'; return out; }

  out.troughSec = best * w; out.troughN = counts[best];
  out.leftPeakSec = leftArg[best] * w;
  out.rightPeakSec = rightArg[best] * w;
  // An EMPTY bucket between the humps is absence of data, not a measured
  // minimum -- and it is the shape sparse data takes, so it would otherwise
  // read as the strongest possible trough exactly when the histogram is
  // least trustworthy. Refuse rather than name a boundary the data never
  // showed.
  if (!counts[best]) { out.reason = 'sparse'; return out; }
  var deep = counts[best] <= (leftMax[best] / 2) && counts[best] <= (rightMax[best] / 2);
  if (!deep) { out.reason = 'shallow'; return out; }
  out.trough = true; out.reason = 'ok';
  out.suggestedMinTalkSec = best * w;
  out.suggestedIsMeasured = true;
  return out;
}


/**
 * PURE. The probe's window defaults + validation (shared with the tests).
 *
 * `anchorIso` (optional) is the latest date the DATA actually holds, from
 * `obProbeAnchorDate_`. When the operator has not pinned the window, the
 * default ends at that date instead of at yesterday, so a window never
 * carries a silent tail of days with no rows -- which is what "the 28 days
 * ending yesterday" produced whenever an import had not run yet, quietly
 * measuring 27 days of data plus an empty one.
 *
 * ⚠ THE ANCHOR IS CAPPED AT YESTERDAY, and the cap is the P16 rule, not
 * caution. `max(call_date)` can BE today the moment a mid-day import lands
 * a partial day, and P16 is exactly that bug: a tool that decisions hang on
 * measuring an incomplete day. So the anchor may only ever pull the window
 * EARLIER than yesterday, never later. An explicit `OUTBOUND_PROBE_TO` is
 * untouched -- a date the operator typed is a decision, not a default.
 */
function obProbeWindow_(props, nowMs, anchorIso) {
  var msDay = 24 * 3600 * 1000;
  var iso = function (d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); };
  var yesterdayIso = iso(new Date((nowMs || Date.now()) - msDay));
  var defaultTo = yesterdayIso;
  if (isIsoDate_(anchorIso) && anchorIso < yesterdayIso) defaultTo = anchorIso;
  var to = String(props.getProperty('OUTBOUND_PROBE_TO') || defaultTo).trim();
  var from = String(props.getProperty('OUTBOUND_PROBE_FROM')
    || iso(new Date(new Date(to + 'T12:00:00Z').getTime() - 27 * msDay))).trim();
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    throw new Error('OUTBOUND_PROBE_FROM/_TO must be YYYY-MM-DD with from <= to (got '
      + from + ' .. ' + to + ').');
  }
  return { from: from, to: to, anchoredTo: (to === defaultTo && defaultTo === anchorIso) || false };
}

/**
 * The latest `call_date` the outbound capture holds, or null.
 *
 * NEVER THROWS and never widens a window: a failure here just leaves the
 * calendar default in place, because an anchor is a convenience and the four
 * tools must still run when it cannot be read. Its own tiny round trip, since
 * the window is a BOUND PARAMETER of each tool's main query and so has to be
 * settled before that query is prepared.
 */
function obProbeAnchorDate_(conn) {
  if (!conn) return null;
  var st = null, rs = null;
  try {
    st = conn.createStatement();
    rs = st.executeQuery('SELECT max(call_date)::text AS d FROM outbound_calls');
    var d = rs.next() ? rs.getString('d') : null;
    return isIsoDate_(d) ? d : null;
  } catch (e) {
    Logger.log('[outbound-probe] anchor date unavailable (%s); using the calendar default.', e);
    return null;
  } finally {
    if (rs) { try { rs.close(); } catch (e1) { /* closed */ } }
    if (st) { try { st.close(); } catch (e2) { /* closed */ } }
  }
}

/**
 * The ring x talk cross-tab, cut at a given band. Shared by the MEASURED
 * path and the exploratory path so the two cannot compute it differently;
 * what differs between them is the LABEL on the result, never the SQL.
 *
 * Bound params only, in statement order: four quadrant triples, the
 * half-open threshold, the quadrant window, the attempts band, the attempts
 * window. Egress-metered like every other read here.
 */
function obProbeJointCut_(conn, from, to, lo, hi, minTalk) {
  var base = "FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date AND connected ";
  var sql2 =
    'SELECT json_build_object('
    + "'quadrants', (SELECT json_build_object("
    // `total` is here so the four cells can be checked to sum: `connected`
    // implies Talk>0 by construction upstream, so a NULL talk_seconds
    // should not exist -- if the cells ever fall short of the total, that
    // assumption has broken and the quadrants are not the whole picture.
    +   "'total', count(*), "
    +   "'bandLongTalk', count(*) FILTER (WHERE ring_seconds BETWEEN ? AND ? AND talk_seconds >= ?), "
    +   "'bandShortTalk', count(*) FILTER (WHERE ring_seconds BETWEEN ? AND ? AND talk_seconds < ?), "
    +   "'outLongTalk', count(*) FILTER (WHERE (ring_seconds IS NULL OR ring_seconds NOT BETWEEN ? AND ?) "
    +     'AND talk_seconds >= ?), '
    +   "'outShortTalk', count(*) FILTER (WHERE (ring_seconds IS NULL OR ring_seconds NOT BETWEEN ? AND ?) "
    +     'AND talk_seconds < ?), '
    // The half-open reading of the same band, so the tight-match and
    // threshold-only definitions can be compared before Part 2 picks one.
    +   "'atOrAboveThreshold', count(*) FILTER (WHERE ring_seconds >= ?)"
    +   ') ' + base + 'AND COALESCE(attempts,1) = 1), '
    // (4) the by-attempts split.
    + "'attempts', (SELECT COALESCE(json_agg(json_build_object("
    +     "'attempts', a, 'n', n, 'inBand', in_band) ORDER BY a), '[]') FROM ("
    +   'SELECT CASE WHEN COALESCE(attempts,1) >= 3 THEN 3 ELSE COALESCE(attempts,1) END AS a, '
    +     'count(*) AS n, count(*) FILTER (WHERE ring_seconds BETWEEN ? AND ?) AS in_band '
    +   base + 'GROUP BY 1) t)'
    + ')::text AS j';
  var ps2 = conn.prepareStatement(sql2);
  var b = 0;
  var bindInt = function (v) { ps2.setInt(++b, v); };
  var bindStr = function (v) { ps2.setString(++b, v); };
  bindInt(lo); bindInt(hi); bindInt(minTalk);          // bandLongTalk
  bindInt(lo); bindInt(hi); bindInt(minTalk);          // bandShortTalk
  bindInt(lo); bindInt(hi); bindInt(minTalk);          // outLongTalk
  bindInt(lo); bindInt(hi); bindInt(minTalk);          // outShortTalk
  bindInt(lo);                                          // atOrAboveThreshold
  bindStr(from); bindStr(to);                           // quadrants window
  bindInt(lo); bindInt(hi);                             // attempts in_band
  bindStr(from); bindStr(to);                           // attempts window
  var rs2 = ps2.executeQuery();
  var json2 = rs2.next() ? rs2.getString('j') : '{}';
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json2 ? json2.length : 0, 'outbound-probe');
  rs2.close(); ps2.close();
  var d2 = JSON.parse(json2 || '{}');
  return { quadrants: d2.quadrants || null, attempts: d2.attempts || [] };
}

function probeOutboundAnswerQuality() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var win = obProbeWindow_(props);
  var from = win.from, to = win.to, anchor = null;
  var label = from + '..' + to + ' (all departments)';
  var conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable) ' + label });
    // Re-resolve the window now that a connection exists, so an UNSET window
    // ends at the latest date the data holds rather than at yesterday. The
    // pre-connection call above still validates an explicitly pinned window
    // (and throws on a bad one) before any connection is opened.
    anchor = obProbeAnchorDate_(conn);
    win = obProbeWindow_(props, null, anchor);
    from = win.from; to = win.to;
    label = from + '..' + to + ' (all departments)'
      + (win.anchoredTo ? ' [anchored to the latest data]' : '');

    // ── Query 1: the distributions ───────────────────────────────────────
    // One round trip, one getString (the JDBC discipline -- per-row
    // rs.getXXX is ~0.5 s/row here). Bound params: the window only.
    var base = "FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date AND connected ";
    var sql =
      'SELECT json_build_object('
      + "'connTotal', (SELECT count(*) " + base + '), '
      + "'conn1', (SELECT count(*) " + base + 'AND COALESCE(attempts,1) = 1), '
      + "'conn1RingNull', (SELECT count(*) " + base + 'AND COALESCE(attempts,1) = 1 AND ring_seconds IS NULL), '
      + "'conn1RingOver', (SELECT count(*) " + base + 'AND COALESCE(attempts,1) = 1 AND ring_seconds > '
        + OB_PROBE_RING_MAX_SEC_ + '), '
      // (1) the ring histogram, single-attempt -- the spike basis.
      + "'ringHist', (SELECT COALESCE(json_agg(json_build_object('sec', sec, 'n', n) ORDER BY sec), '[]') "
      +   'FROM (SELECT ring_seconds::int AS sec, count(*) AS n ' + base
      +     'AND COALESCE(attempts,1) = 1 AND ring_seconds IS NOT NULL AND ring_seconds <= '
      +     OB_PROBE_RING_MAX_SEC_ + ' GROUP BY 1) r), '
      // The all-attempts histogram, reported but NOT used for detection --
      // ring and connect can describe different legs there (see the header).
      + "'ringHistAll', (SELECT COALESCE(json_agg(json_build_object('sec', sec, 'n', n) ORDER BY sec), '[]') "
      +   'FROM (SELECT ring_seconds::int AS sec, count(*) AS n ' + base
      +     'AND ring_seconds IS NOT NULL AND ring_seconds <= ' + OB_PROBE_RING_MAX_SEC_
      +     ' GROUP BY 1) r2), '
      // (2) the talk histogram, 5s buckets.
      + "'talkTotal', (SELECT count(*) " + base + 'AND talk_seconds IS NOT NULL), '
      + "'talkOver', (SELECT count(*) " + base + 'AND talk_seconds > ' + OB_PROBE_TALK_MAX_SEC_ + '), '
      + "'talkHist', (SELECT COALESCE(json_agg(json_build_object('sec', sec, 'n', n) ORDER BY sec), '[]') "
      +   'FROM (SELECT (floor(talk_seconds::numeric / ' + OB_PROBE_TALK_BUCKET_SEC_ + ') * '
      +     OB_PROBE_TALK_BUCKET_SEC_ + ')::int AS sec, count(*) AS n ' + base
      +     'AND talk_seconds IS NOT NULL AND talk_seconds <= ' + OB_PROBE_TALK_MAX_SEC_
      +     ' GROUP BY 1) k), '
      // (5) the repeat check. GROUPS only -- no hash leaves the database.
      + "'repeatGroups', (SELECT count(*) FROM (SELECT callee_hash, ring_seconds " + base
      +   'AND callee_hash IS NOT NULL AND ring_seconds IS NOT NULL '
      +   'GROUP BY 1,2 HAVING count(*) >= 2) g), '
      + "'repeatRingHist', (SELECT COALESCE(json_agg(json_build_object('sec', sec, 'n', n) ORDER BY sec), '[]') "
      +   'FROM (SELECT ring_seconds::int AS sec, count(*) AS n FROM ('
      +     'SELECT callee_hash, ring_seconds ' + base
      +     'AND callee_hash IS NOT NULL AND ring_seconds IS NOT NULL AND ring_seconds <= '
      +     OB_PROBE_RING_MAX_SEC_ + ' GROUP BY 1,2 HAVING count(*) >= 2) gg '
      +   'GROUP BY 1) rr), '
      // The SAME repeat check with the INSTANT population excluded. This is
      // the one signal here that can VALIDATE a threshold rather than assume
      // one -- the same callee answering at the same ring repeatedly is
      // voicemail with high confidence -- and on the 09-18 run it DISAGREED,
      // peaking at 0 s instead of near the spike. That is very likely an
      // artifact rather than a refutation: #65 established that 40.6% of
      // connects ring <= 1 s, and a population that large sitting in one
      // bucket regardless of destination swamps the modal ring of every
      // repeat group. Excluding it lets a real per-destination timeout show.
      // Reported BESIDE the unfiltered figure, never instead of it, so the
      // 0 s peak stays visible as the thing being explained.
      + "'repeatRingHistNoInstant', (SELECT COALESCE(json_agg(json_build_object('sec', sec, 'n', n) ORDER BY sec), '[]') "
      +   'FROM (SELECT ring_seconds::int AS sec, count(*) AS n FROM ('
      +     'SELECT callee_hash, ring_seconds ' + base
      // `OB_INSTANT_RING_SEC_` on purpose, not a local copy: "instant" must
      // mean here exactly what #65 measured it to mean, or the two tools
      // disagree about which rows they are talking about.
      +     'AND callee_hash IS NOT NULL AND ring_seconds IS NOT NULL AND ring_seconds > '
      +     OB_INSTANT_RING_SEC_ + ' AND ring_seconds <= '
      +     OB_PROBE_RING_MAX_SEC_ + ' GROUP BY 1,2 HAVING count(*) >= 2) gg2 '
      +   'GROUP BY 1) rr2)'
      + ')::text AS j';
    var ps = conn.prepareStatement(sql);
    // The window is the ONLY bound input here, and every occurrence comes
    // from `base` -- which contributes exactly (from, to) in that order --
    // so the binds are derived from the statement rather than hand-counted
    // against a sub-select list that changes whenever one is added.
    var nParams = (sql.match(/\?::date/g) || []).length;
    for (var pi = 1; pi + 1 <= nParams; pi += 2) {
      ps.setString(pi, from); ps.setString(pi + 1, to);
    }
    var rs = ps.executeQuery();
    var json = rs.next() ? rs.getString('j') : '{}';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'outbound-probe');
    rs.close(); ps.close();
    var d = JSON.parse(json || '{}');

    var spike = obProbeRingSpike_(d.ringHist, Number(d.conn1) || 0);
    var trough = obProbeTalkTrough_(d.talkHist, Number(d.talkTotal) || 0);

    // The MULTI-MODAL fallback. Only consulted when the single-peak detector
    // refused for a reason a band could legitimately explain -- a peak that
    // is too small or too wide is what mass split across several carrier
    // timeouts looks like through a one-peak test. Every other refusal
    // (too-few-rows, empty-region, flat, unimodal) is a property of the
    // whole distribution that a band cannot rescue, and running it there
    // would only offer a second chance at the same wrong answer.
    var BAND_ELIGIBLE_ = { 'spike-too-small': 1, 'too-wide': 1 };
    var band = (!spike.spike && BAND_ELIGIBLE_[spike.reason])
      ? obProbeRingBand_(d.ringHist, Number(d.conn1) || 0)
      : null;

    // The repeat check's own modal ring -- an INDEPENDENT estimate. It is
    // only meaningful as agreement or disagreement, so it is reported either
    // way and never averaged into the suggestion.
    var modeOf = function (hist) {
      var sec = null, n = 0;
      (hist || []).forEach(function (r) {
        if ((Number(r.n) || 0) > n) { n = Number(r.n) || 0; sec = Number(r.sec); }
      });
      return { sec: sec, n: n };
    };
    var rpt = modeOf(d.repeatRingHist);
    var rptNI = modeOf(d.repeatRingHistNoInstant);
    var repeatMode = rpt.sec, repeatModeN = rpt.n;
    // Which detector, if either, produced a defensible parameter set. The
    // peak is preferred whenever it passes: a 2s band implies a far higher
    // precision than a 13s one, so a passing spike is strictly the better
    // answer and this keeps the pre-band behaviour byte-identical.
    var basis = null;
    if (spike.spike) {
      basis = { kind: 'peak', lo: spike.suggestedVmRingSec, hi: spike.rightSec,
                tol: spike.suggestedToleranceSec, share: spike.spikeShare, purity: null };
    } else if (band && band.band) {
      basis = { kind: 'band', lo: band.suggestedVmRingSec, hi: band.rightSec,
                tol: band.suggestedToleranceSec, share: band.bandShare, purity: band.purity };
    }

    // Agreement is judged against the band that was actually ADOPTED, not
    // always the spike's: on a band basis the independent estimate has to be
    // tested against the range the parameters came from, or it would report
    // disagreement with a peak nothing is being set from.
    var repeatAgrees = (!!basis && repeatMode !== null
      && repeatMode >= basis.lo && repeatMode <= basis.hi);

    var out = {
      // `anchoredTo` / `anchorDate` so a SILENT anchor failure is visible: a
      // fallback to the calendar produces the same dates as an anchor that
      // happens to land on yesterday, and the whole point of the anchor is
      // to avoid measuring days with no data. Without this the two are
      // indistinguishable in the log.
      window: { from: from, to: to, anchoredToData: !!win.anchoredTo, anchorDate: anchor },
      connected: { total: Number(d.connTotal) || 0, singleAttempt: Number(d.conn1) || 0,
                   singleAttemptRingNull: Number(d.conn1RingNull) || 0,
                   singleAttemptRingOver60: Number(d.conn1RingOver) || 0 },
      ringHist: d.ringHist || [],
      ringHistAllAttempts: d.ringHistAll || [],
      talk: { measured: Number(d.talkTotal) || 0, over300: Number(d.talkOver) || 0 },
      talkHist: d.talkHist || [],
      spike: spike,
      bandScan: band,
      trough: trough,
      repeat: { groups: Number(d.repeatGroups) || 0, modalRingSec: repeatMode,
                modalRingGroups: repeatModeN, agreesWithSpike: repeatAgrees,
                hist: d.repeatRingHist || [],
                // The instant-excluded variant, and whether IT agrees. A
                // disagreement that survives the exclusion is a real
                // disagreement; one that does not was the instant population
                // all along.
                modalRingSecNoInstant: rptNI.sec,
                modalRingGroupsNoInstant: rptNI.n,
                agreesWithSpikeNoInstant: (!!basis && rptNI.sec !== null
                  && rptNI.sec >= basis.lo && rptNI.sec <= basis.hi),
                histNoInstant: d.repeatRingHistNoInstant || [] },
    };

    if (!basis) {
      // INCONCLUSIVE is a RESULT here, not an error: it says the data does
      // not support a voicemail threshold, which is exactly what the probe
      // was run to find out. Tool params are deliberately kept so the
      // widen-and-re-run loop measures the same window.
      //
      // A refusal STILL gets the cross-tab, cut at the OBSERVED peak. The
      // first live run showed why: it refused, so the joint query never ran,
      // and the operator was left with two marginal distributions and no way
      // to ask the question that actually decides this -- a 31s ring with 35s
      // talk is voicemail with high confidence, a 31s ring with 240s talk is
      // a human who took a while. The original "no band, no second query"
      // rule was guarding against MANUFACTURING EVIDENCE for an unmeasured
      // number, and that property is kept intact: this block is labelled
      // exploratory, and `suggested` stays ABSENT, so nothing here can be
      // lifted into a Script Property by mistake.
      //
      // Only when the FWHM edges exist at all -- a too-few-rows or
      // empty-region refusal returns before they are computed, and cutting
      // at nothing would be worse than not cutting.
      if (spike.leftSec !== null && spike.rightSec !== null && spike.peakN > 0) {
        var xcut = obProbeJointCut_(conn, from, to,
          spike.leftSec, spike.rightSec, trough.suggestedMinTalkSec);
        out.exploratory = {
          note: 'EXPLORATORY — cut at the OBSERVED peak, which FAILED the gates below. '
            + 'These are not measured parameters and must not be set as any.',
          refusedBecause: spike.reason,
          observedPeakSec: spike.peakSec,
          observedBand: [spike.leftSec, spike.rightSec],
          minTalkSec: trough.suggestedMinTalkSec,
          minTalkMeasured: trough.suggestedIsMeasured,
          quadrants: xcut.quadrants,
          byAttempts: xcut.attempts,
        };
      }
      out.result = 'INCONCLUSIVE (' + obProbeSpikeHint_(spike)
        + (band ? '; multi-modal band fallback also refused: ' + obProbeBandHint_(band) : '')
        + ') ' + label
        + ' — do NOT set OUTBOUND_VM_RING_SEC or enable OUTBOUND_ANSWER_QUALITY from this run.'
        + (out.exploratory ? ' An EXPLORATORY ring×talk cut at the observed peak is included'
            + ' for diagnosis only — it is not a measurement.' : '');
      Logger.log('[outbound-probe] %s', out.result);
      return logStatusReturn_(out);
    }

    // ── Query 2: the joint cuts, at the MEASURED band ────────────────────
    var lo = basis.lo;
    var hi = basis.hi;
    var minTalk = trough.suggestedMinTalkSec;
    var cut = obProbeJointCut_(conn, from, to, lo, hi, minTalk);
    out.quadrants = cut.quadrants;
    out.byAttempts = cut.attempts;
    out.band = { vmRingSec: lo, toleranceSec: basis.tol, rightSec: hi,
                 minTalkSec: minTalk, minTalkMeasured: trough.suggestedIsMeasured,
                 basis: basis.kind, purity: basis.purity };

    out.suggested = {
      OUTBOUND_VM_RING_SEC: lo,
      OUTBOUND_VM_RING_TOLERANCE_SEC: basis.tol,
      OUTBOUND_MIN_TALK_SEC: minTalk,
      OUTBOUND_ANSWER_QUALITY: 'off',
    };
    // Deliberately NOT inside `suggested`: that block is what an operator
    // copies key-for-key into Script Properties, and a `basis` key sitting in
    // it invites setting a property by that name (pinned by the deep-equal in
    // outbound-report.test.js). The ceiling still has to travel with the
    // parameters -- a band-derived threshold flags the baseline traffic inside
    // its own width as voicemail, and that is not recoverable from the three
    // numbers above -- so it sits beside them.
    out.suggestedBasis = {
      basis: basis.kind,
      expectedPrecisionCeiling: basis.purity,
      note: basis.kind === 'band'
        ? 'Derived from a MULTI-MODAL band, not a single timeout. About '
          + obProbePct1_(1 - (basis.purity || 0)) + ' of what this threshold flags will be a '
          + 'human who answered slowly. Validate against listened calls before enabling.'
        : 'Derived from a single tight timeout peak.',
    };
    if (typeof clearToolParamsAfterCleanRun_ === 'function') clearToolParamsAfterCleanRun_(
      ['OUTBOUND_PROBE_FROM', 'OUTBOUND_PROBE_TO'], 'probeOutboundAnswerQuality');
    out.result = 'ok '
      + (basis.kind === 'peak'
          ? ('bimodal: ring spike at ' + spike.peakSec + 's (band ' + lo + '-' + hi + 's, '
             + Math.round(spike.spikeShare * 100) + '% of ' + spike.sampled
             + ' single-attempt connects, ' + spike.widthSec + 's wide)')
          : ('MULTI-MODAL: no single timeout, but an elevated band at ' + lo + '-' + hi + 's '
             + 'holding ' + obProbePct1_(band.bandShare) + ' of ' + band.sampled
             + ' single-attempt connects across ' + band.peaks.length + ' peaks ('
             + band.peaks.map(function (pk) { return pk.sec + 's'; }).join(', ') + '). '
             + '⚠ PRECISION CEILING ' + obProbePct1_(band.purity) + ': only '
             + band.excessCount + ' of the band\'s ' + band.bandCount
             + ' calls sit above baseline, so roughly ' + obProbePct1_(1 - (band.purity || 0))
             + ' of what a threshold here flags would be a human who took a while to '
             + 'answer. Decide whether that is good enough BEFORE setting anything'))
      + '; repeat-callee modal ring (instant excluded) '
      + (rptNI.sec === null ? 'n/a' : rptNI.sec + 's')
      + (rptNI.sec === null ? '' : (out.repeat && out.repeat.agreesWithSpikeNoInstant
          ? ' AGREES' : ' DISAGREES'))
      + '; unfiltered ' + (repeatMode === null ? 'n/a' : repeatMode + 's')
      + (repeatMode === null ? '' : (repeatAgrees ? ' AGREES' : ' DISAGREES')) + '; '
      + 'min-talk ' + minTalk + 's ' + (trough.suggestedIsMeasured ? '(measured trough)' : '(candidate — no trough found)')
      + '. ' + label + ' — these are MEASURED values for Part 2; nothing was set. '
      + 'OUTBOUND_ANSWER_QUALITY stays off until the classifier ships.';
    Logger.log('[outbound-probe] %s', out.result);
    return logStatusReturn_(out);
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

/**
 * PURE. Shares rendered to ONE DECIMAL.
 *
 * The first live run refused at 7.6% against an 8% floor and the sentence
 * read "only 8% of connects (need 8%)" -- which looks like a contradiction
 * and invites someone to re-run rather than believe it. A refusal has to be
 * legible AS a refusal.
 */
function obProbePct1_(x) { return ((Number(x) || 0) * 100).toFixed(1) + '%'; }

/** PURE. The operator-facing sentence for a spike gate that did not pass. */
function obProbeBandHint_(b) {
  switch (b && b.reason) {
    case 'too-few-rows':
      return 'only ' + b.sampled + ' single-attempt connected calls, need '
        + OB_PROBE_MIN_CONNECTED_ + ' — widen OUTBOUND_PROBE_FROM/_TO';
    case 'empty-region':
      return 'no band of elevated ring seconds at or above ' + OB_PROBE_VM_FLOOR_SEC_ + 's';
    case 'band-too-small':
      return 'the widest elevated band (' + b.leftSec + '-' + b.rightSec + 's) holds only '
        + obProbePct1_(b.bandShare) + ' of connects (need ' + obProbePct1_(OB_PROBE_BAND_MIN_SHARE_)
        + ') — too little to build a rule on';
    case 'band-is-baseline':
      return 'the ' + b.leftSec + '-' + b.rightSec + 's band is barely above background ('
        + obProbePct1_(b.excessShare) + ' of connects above baseline, need '
        + obProbePct1_(OB_PROBE_BAND_MIN_EXCESS_SHARE_) + ') — nothing is concentrated there';
    case 'band-impure':
      return 'the ' + b.leftSec + '-' + b.rightSec + 's band is only '
        + obProbePct1_(b.purity) + ' above-baseline mass (need '
        + obProbePct1_(OB_PROBE_BAND_MIN_PURITY_) + ') — roughly '
        + obProbePct1_(1 - (b.purity || 0)) + ' of anything it flagged would be a human who '
        + 'took a while to answer, which is too low a precision ceiling to set a threshold on';
    case 'no-trough':
      return 'the ' + b.leftSec + '-' + b.rightSec + 's band does not separate from the seconds '
        + 'below it (shoulder is ' + obProbePct1_(b.shoulderRatio) + ' of the band mean, max '
        + obProbePct1_(OB_PROBE_BAND_MAX_SHOULDER_) + ') — it is the upper tail of people '
        + 'answering, not a distinct population';
    case 'unimodal':
      return 'only ' + obProbePct1_(b.belowShare) + ' of connects ring SHORTER than the band '
        + '(need ' + obProbePct1_(OB_PROBE_MIN_LOW_SHARE_) + ') — no human cluster below it';
    default:
      return 'no voicemail band found';
  }
}

function obProbeSpikeHint_(s) {
  switch (s && s.reason) {
    case 'too-few-rows':
      return 'only ' + s.sampled + ' single-attempt connected calls, need '
        + OB_PROBE_MIN_CONNECTED_ + ' — widen OUTBOUND_PROBE_FROM/_TO';
    case 'empty-region':
      return 'no connected call rang for ' + OB_PROBE_VM_FLOOR_SEC_ + 's or longer in range — '
        + 'there is no candidate timeout to measure';
    case 'flat':
      return 'no prominent peak (modal bucket only ' + s.ratio + 'x the median bucket, need '
        + OB_PROBE_SPIKE_MIN_RATIO_ + 'x) — the distribution is flat, so no threshold is defensible';
    case 'too-wide':
      return 'the peak is ' + s.widthSec + 's wide at half height (max '
        + OB_PROBE_SPIKE_MAX_WIDTH_SEC_ + 's) — a broad cluster, not a fixed timeout';
    case 'spike-too-small':
      return 'the peak holds only ' + obProbePct1_(s.spikeShare) + ' of connects (need '
        + obProbePct1_(OB_PROBE_SPIKE_MIN_SHARE_) + ') — too little to build a rule on';
    case 'unimodal':
      return 'only ' + obProbePct1_(s.belowShare) + ' of connects ring SHORTER than the peak '
        + '(need ' + obProbePct1_(OB_PROBE_MIN_LOW_SHARE_) + ') — there is no human cluster '
        + 'below it, so the distribution is not bimodal';
    default:
      return 'no voicemail spike found';
  }
}

// ---------------------------------------------------------------------------
// probeOutboundInstantConnects -- (c), the follow-up the first answer-quality
// run made unavoidable. Read-only, admin-gated, editor-run.
//
// THE FINDING IT CHASES. 40.6% of connected single-attempt outbound calls in
// 2026-08-18..09-14 recorded a ring of 0 or 1 second -- 17,197 at EXACTLY
// zero, with not one NULL ring among them. Nobody answers a phone in under a
// second, so for four calls in ten `ring_seconds` is not measuring a ring.
// That caps ANY ring-based voicemail classifier at ~60% of the population
// however the threshold is chosen, which is why Part 2 of
// docs/outbound-callback-dept-plan.md is parked until this has an answer.
//
// WHAT IS ALREADY RULED OUT, so nobody re-derives it: the "we measured the
// agent's leg, not the callee's" hypothesis. In cdr-import/outboundCalls.js
// `first = extLegs[0]` -- the first EXTERNAL Outgoing leg -- so `ring_seconds`
// is start -> connected on the leg to the callee by construction. It is also
// not a multi-attempt artefact: 66,207 of 66,215 connects are single-attempt.
//
// THE DECISIVE MEASUREMENT is a cross-check the stored column cannot argue
// with. The `journey` blob holds every leg with its own `secs` (start->stop),
// `talk` and `hold`, so for the external leg the ring is DERIVABLE as
// secs - talk - hold, independently of the CONNECTED timestamp that
// `ring_seconds` was computed from. Two outcomes, and they point at
// completely different remedies:
//
//   - the derived ring is ALSO ~0  -> the calls genuinely connect instantly
//     (early media / 200-OK-on-dial trunks, or auto-answer devices).
//     `ring_seconds` is telling the truth and simply cannot discriminate
//     these; a voicemail classifier must EXCLUDE them and say so, and the
//     reachable population is ~60%, permanently.
//   - the derived ring is HEALTHY  -> the stored CONNECTED timestamp is
//     wrong for these rows and `ring_seconds` is RECOVERABLE from the
//     journey we already keep. That is a capture fix, and the classifier
//     gets its full population back.
//
// Three supporting cuts, because each kills a different explanation:
// per-agent concentration (a handful of agents = a device or softphone
// setting; uniform = the trunk), per-day rate (a step change on one date = a
// config change, a flat line = how it has always been), and per-bucket talk
// profile (if the instant rows talk like everyone else, they are real calls
// being mis-timed, not junk).
//
// Window: the SAME OUTBOUND_PROBE_FROM / _TO as probeOutboundAnswerQuality,
// deliberately -- the two are companion tools and should be read against one
// window. It does NOT self-clear them; the answer-quality probe owns that.
//
// PHI: aggregates and derived seconds only. Nothing from the journey blob is
// echoed -- only counts and durations -- so its own masking is a second line
// rather than the guarantee. (Do not read that masking as the external-leg
// marker: `icBuildJourney_` labels from CALLEE_NAME, which an outbound dial
// leaves blank, so the phone-shaped rewrite never fires here. See
// `obInstantDerivedRing_`.) No hash, number or call id is selected, logged or
// returned.

var OB_INSTANT_RING_SEC_ = 1;        // "instant" = a stored ring at or under this
var OB_INSTANT_RUNG_SEC_ = 17;       // the comparison group: rings in the spike region
var OB_INSTANT_SAMPLE_ = 300;        // journey rows fetched per group
var OB_INSTANT_MIN_ROWS_ = 200;      // below this the run is INCONCLUSIVE
var OB_INSTANT_REAL_RING_SEC_ = 3;   // a derived ring at or above this is a REAL ring
var OB_INSTANT_TIMESTAMP_SHARE_ = 0.5;   // share of instant rows with a real derived ring
var OB_INSTANT_CARRIER_SHARE_ = 0.2;     // below this, the instant rows really are instant
var OB_INSTANT_AGENT_MIN_CALLS_ = 25;    // an agent needs this many to be rated
var OB_INSTANT_CONCENTRATION_ = 0.75;    // top-5 share of instant rows = concentrated
var OB_INSTANT_LOPSIDED_ = 1.5;          // ...and this much MORE lopsided than an even spread

/**
 * PURE. The external leg's ring, derived from the journey instead of from the
 * stored CONNECTED timestamp.
 *
 * TWO markers, in order of authority:
 *
 * 1. An event named exactly '(external number)'. This is what the function
 *    originally looked for, ALONE -- and `probeOutboundJourneyShape` measured
 *    it at ZERO events across 600 sampled rows, which is not bad luck but
 *    structural: `icBuildJourney_` names an event from CALLEE_NAME, and an
 *    outbound dial carries the number in CALLEE with CALLEE_NAME blank, so
 *    the phone-shaped branch never fires and the leg falls through to
 *    '(unknown)'. The marker is kept FIRST so that a capture-side fix which
 *    starts labelling the leg takes precedence here with no reader change.
 *
 * 2. The first 'unknown'-class event -- the measured fallback. On the answer
 *    key (rows that provably rang >= OB_INSTANT_RUNG_SEC_) it covered 100% of
 *    rows and derived a median 27s with every value a real ring, while the
 *    same marker read a median 1s on the instant group: it tracks the stored
 *    ring across both populations, which an internal hop would not. NOTE the
 *    class, not the position -- `obJourneyNameClass_` scores a queue event as
 *    'queue' whatever its name, so a call that passed through a queue first
 *    skips the queue rather than measuring it (ev[0] would not).
 *
 * Returns null when neither marker resolves to an event with a duration:
 * absent evidence, never a zero. Callers count those separately.
 */
function obInstantDerivedRing_(journeyJson) {
  var ev;
  try { ev = JSON.parse(journeyJson || 'null'); } catch (e) { return null; }
  ev = obJourneyOwnEvents_(ev);
  if (!ev || !ev.length) return null;
  var i, c;
  // 1. A phone-SHAPED callee name. Never seen on outbound (0 of 1200 sampled
  //    events across two runs), kept first so a capture fix that starts
  //    emitting it wins here with no reader change.
  for (i = 0; i < ev.length; i++) {
    if (ev[i] && ev[i].name === '(external number)') return obJourneyEventRing_(ev[i]);
  }
  // 2. The P-11 MASKED external party -- initials, or '(external caller)' when
  //    the mask declined. This is the external leg BY CONSTRUCTION: P-11's
  //    branch fires only for a leg whose CALLEE is an external number.
  for (i = 0; i < ev.length; i++) {
    c = obJourneyNameClass_(ev[i]);
    if (c === 'initials' || c === 'extCaller') return obJourneyEventRing_(ev[i]);
  }
  // 3. PRE-P-11 rows only. Before 2026-09-17 that branch did not exist, so a
  //    CNAM-carrying external leg fell through to '(unknown)' and the first
  //    unknown event WAS the external leg. It no longer is: on post-P-11 rows
  //    the external leg is masked (step 2) and the remaining '(unknown)' is
  //    the other leg, whose secs-talk-hold is a residual, not a ring.
  for (i = 0; i < ev.length; i++) {
    if (obJourneyNameClass_(ev[i]) === 'unknown') return obJourneyEventRing_(ev[i]);
  }
  return null;
}

/**
 * PURE. PHI-SAFE class of a journey event's name -- a CLASS, never the name.
 *
 * `icBuildJourney_` (cdr-import/inboundCalls.js) masks a callee name through
 * one of several branches, and the resulting string is the ONLY thing in the
 * blob that can identify the external leg (the event carries no direction and
 * no callee number). The classes below are every shape that masker can emit:
 *
 *   extNumber  '(external number)'   the name was phone-SHAPED
 *   extCaller  '(external caller)'   P-11 fallback when initials came back null
 *   initials   'A.P.'                P-11 masked CNAM (cdrMaskExternalName_)
 *   unknown    '(unknown)'           empty / 'N/A' callee name
 *   queue                            event kind is 'queue'
 *   other                            an internal agent's CNAM -- counted only
 *
 * Nothing but the class name is ever returned, so an 'other' CNAM cannot leak.
 */
function obJourneyNameClass_(ev) {
  if (!ev) return 'other';
  if (ev.kind === 'queue') return 'queue';
  var n = String(ev.name == null ? '' : ev.name);
  if (n === '(external number)') return 'extNumber';
  if (n === '(external caller)') return 'extCaller';
  if (n === '(unknown)') return 'unknown';
  if (/^(?:[A-Za-z0-9]\.)+$/.test(n)) return 'initials';
  return 'other';
}

/**
 * PURE. A journey without its cross-referenced `transfer:true` events (OXT-1:
 * a consult / attempt / hand-over appended from ANOTHER call -- an internal
 * leg whose blank name reads '(unknown)', which step 3 above would otherwise
 * take for the external leg). Non-arrays pass through.
 */
function obJourneyOwnEvents_(ev) {
  if (!Array.isArray(ev)) return ev;
  return ev.filter(function (e) { return !(e && e.transfer); });
}

/** PURE. The derived ring for ONE event, or null when it carries no duration. */
function obJourneyEventRing_(ev) {
  if (!ev || ev.secs == null) return null;
  return Math.max(0, (Number(ev.secs) || 0) - (Number(ev.talk) || 0) - (Number(ev.hold) || 0));
}

/**
 * PURE. Score every CANDIDATE external-leg marker over one sampled group.
 *
 * Why a table instead of a shape dump: `obInstantDerivedRing_` matches exactly
 * one marker ('(external number)') and the live run found it on ZERO of 600
 * rows, but its null is overloaded -- "no event matched" and "matched, no
 * `secs`" are indistinguishable in the output, and they need different fixes.
 * So this splits that, and then asks the only question that decides the fix:
 * for each candidate marker, how many rows WOULD yield a derived ring, and
 * what is its median?
 *
 * The rung group is the answer key. Its rows provably rang >= 17 s, so the
 * right marker is the one whose derived median lands near that on the rung
 * group -- a candidate that yields a plausible number there is measuring the
 * external leg; one that yields ~0 s is measuring an internal hop. A marker is
 * NOT chosen by coverage alone: a 100%-coverage candidate that reads 0 s on
 * calls known to have rung is wrong, just confidently.
 *
 * `journeys` is an array of parsed event arrays. Returns counts + medians only.
 */
function obJourneyMarkerScores_(journeys) {
  journeys = (journeys || []).map(obJourneyOwnEvents_);   // OXT-1
  var CLASSES = ['extNumber', 'extCaller', 'initials', 'unknown', 'queue', 'other'];
  var out = {
    rows: journeys.length,
    eventCountHist: {},
    classEvents: {},        // total events per class
    classWithSecs: {},      // ...of which carry `secs`
    rowsWithClass: {},      // rows holding at least one event of the class
    current: { derived: 0, nullNoMatch: 0, nullMatchNoSecs: 0 },
    candidates: {},
  };
  CLASSES.forEach(function (c) {
    out.classEvents[c] = 0; out.classWithSecs[c] = 0; out.rowsWithClass[c] = 0;
    out.candidates[c] = { rows: 0, rings: [] };
  });
  ['firstEvent', 'lastEvent', 'lastAnswer', 'maxSecs'].forEach(function (k) {
    out.candidates[k] = { rows: 0, rings: [] };
  });

  journeys.forEach(function (ev) {
    var n = ev.length;
    out.eventCountHist[n] = (out.eventCountHist[n] || 0) + 1;
    var seen = {}, best = null, lastAnswer = null;
    for (var i = 0; i < n; i++) {
      var c = obJourneyNameClass_(ev[i]);
      out.classEvents[c]++;
      if (ev[i] && ev[i].secs != null) out.classWithSecs[c]++;
      if (!seen[c]) { seen[c] = true; out.rowsWithClass[c]++; }
      if (ev[i] && ev[i].kind === 'answer') lastAnswer = ev[i];
      if (ev[i] && ev[i].secs != null && (best === null || Number(ev[i].secs) > Number(best.secs))) best = ev[i];
    }
    // Per-row candidate resolution: FIRST event of the class, as the helper does.
    CLASSES.forEach(function (c) {
      for (var i = 0; i < n; i++) {
        if (obJourneyNameClass_(ev[i]) !== c) continue;
        var r = obJourneyEventRing_(ev[i]);
        if (r !== null) { out.candidates[c].rows++; out.candidates[c].rings.push(r); }
        return;   // first of the class only, match or not
      }
    });
    var positional = { firstEvent: ev[0], lastEvent: ev[n - 1], lastAnswer: lastAnswer, maxSecs: best };
    Object.keys(positional).forEach(function (k) {
      var r = obJourneyEventRing_(positional[k]);
      if (r !== null) { out.candidates[k].rows++; out.candidates[k].rings.push(r); }
    });
    // Reproduce the CURRENT helper, splitting its overloaded null.
    var matched = null;
    for (var j = 0; j < n; j++) {
      if (ev[j] && ev[j].name === '(external number)') { matched = ev[j]; break; }
    }
    if (!matched) out.current.nullNoMatch++;
    else if (matched.secs == null) out.current.nullMatchNoSecs++;
    else out.current.derived++;
  });

  Object.keys(out.candidates).forEach(function (k) {
    var c = out.candidates[k];
    c.coverage = out.rows ? Math.round(c.rows / out.rows * 1000) / 1000 : 0;
    c.medianDerived = obInstantMedian_(c.rings);
    c.realRingShare = c.rings.length
      ? Math.round(c.rings.filter(function (x) { return x >= OB_INSTANT_REAL_RING_SEC_; }).length
          / c.rings.length * 1000) / 1000 : 0;
    delete c.rings;   // counts + medians only; never the per-call values
  });
  return out;
}

/**
 * DIAGNOSTIC (read-only, admin-gated, editor-run). Why
 * `probeOutboundInstantConnects` returns `no-journeys`, and which marker fixes
 * it. Operator State #65; write-up in docs/outbound-callback-dept-plan.md.
 *
 * Sets nothing and returns no per-call value: event-name CLASSES, counts,
 * coverage and medians only, so an internal CNAM cannot leak. Reuses
 * `OUTBOUND_PROBE_FROM`/`_TO` and the `outbound-instant` egress label.
 *
 * READ THE RUNG GROUP FIRST. It is the answer key -- those rows provably rang
 * >= 17 s, so a candidate marker is only correct if its derived median lands
 * near that there. Coverage alone proves nothing.
 */
function probeOutboundJourneyShape() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var win = obProbeWindow_(props);
  var from = win.from, to = win.to, anchor = null;
  var label = from + '..' + to + ' (all departments)';
  var conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable) ' + label });
    // Re-resolve the window now that a connection exists, so an UNSET window
    // ends at the latest date the data holds rather than at yesterday. The
    // pre-connection call above still validates an explicitly pinned window
    // (and throws on a bad one) before any connection is opened.
    anchor = obProbeAnchorDate_(conn);
    win = obProbeWindow_(props, null, anchor);
    from = win.from; to = win.to;
    label = from + '..' + to + ' (all departments)'
      + (win.anchoredTo ? ' [anchored to the latest data]' : '');

    var base = 'FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date '
      + 'AND connected AND COALESCE(attempts,1) = 1 AND ring_seconds IS NOT NULL ';
    var sql =
      "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
      + "(SELECT 'instant' AS grp, journey " + base
      +   'AND ring_seconds <= ' + OB_INSTANT_RING_SEC_ + ' AND journey IS NOT NULL '
      +   'ORDER BY call_date DESC, call_start DESC NULLS LAST LIMIT ' + OB_INSTANT_SAMPLE_ + ') '
      + 'UNION ALL '
      + "(SELECT 'rung' AS grp, journey " + base
      +   'AND ring_seconds >= ' + OB_INSTANT_RUNG_SEC_ + ' AND journey IS NOT NULL '
      +   'ORDER BY call_date DESC, call_start DESC NULLS LAST LIMIT ' + OB_INSTANT_SAMPLE_ + ')'
      + ') t';
    var ps = conn.prepareStatement(sql);
    var np = (sql.match(/\?::date/g) || []).length;
    for (var pi = 1; pi + 1 <= np; pi += 2) { ps.setString(pi, from); ps.setString(pi + 1, to); }
    var rs = ps.executeQuery();
    var j = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'outbound-instant');
    rs.close(); ps.close();

    var groups = { instant: [], rung: [] };
    var unparseable = { instant: 0, rung: 0 }, empty = { instant: 0, rung: 0 };
    JSON.parse(j || '[]').forEach(function (r) {
      var g = (r && r.grp === 'rung') ? 'rung' : 'instant';
      var ev;
      try { ev = JSON.parse(r && r.journey || 'null'); } catch (e) { unparseable[g]++; return; }
      if (!ev || !ev.length) { empty[g]++; return; }
      groups[g].push(ev);
    });

    var out = {
      // `anchoredTo` / `anchorDate` so a SILENT anchor failure is visible: a
      // fallback to the calendar produces the same dates as an anchor that
      // happens to land on yesterday, and the whole point of the anchor is
      // to avoid measuring days with no data. Without this the two are
      // indistinguishable in the log.
      window: { from: from, to: to, anchoredToData: !!win.anchoredTo, anchorDate: anchor },
      note: 'DIAGNOSTIC for Operator State #65. Sets nothing. Read the RUNG group '
          + 'first -- it is the answer key (those rows rang >= '
          + OB_INSTANT_RUNG_SEC_ + 's, so the right marker derives near that there).',
      instant: obJourneyMarkerScores_(groups.instant),
      rung: obJourneyMarkerScores_(groups.rung),
      unparseableJourney: unparseable,
      emptyJourney: empty,
    };
    out.instant.unparseable = unparseable.instant; out.instant.empty = empty.instant;
    out.rung.unparseable = unparseable.rung; out.rung.empty = empty.rung;

    var cur = out.rung.current;
    out.result = 'diagnostic ' + label
      + ' — sampled instant=' + out.instant.rows + ' rung=' + out.rung.rows
      + '; the CURRENT marker resolved ' + cur.derived + '/' + out.rung.rows
      + ' rung rows (' + cur.nullNoMatch + ' no-match, ' + cur.nullMatchNoSecs
      + ' matched-but-no-secs). Compare candidates[*].medianDerived on the RUNG '
      + 'group against its >= ' + OB_INSTANT_RUNG_SEC_ + 's stored ring to pick the marker.';
    Logger.log('[outbound-jshape] %s', out.result);
    return logStatusReturn_(out);
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

/** PURE. Median of a numeric array (null on empty). */
function obInstantMedian_(xs) {
  var a = (xs || []).filter(function (x) { return typeof x === 'number' && isFinite(x); })
    .sort(function (p, q) { return p - q; });
  if (!a.length) return null;
  var m = Math.floor(a.length / 2);
  return (a.length % 2) ? a[m] : Math.round((a[m - 1] + a[m]) / 2 * 10) / 10;
}

/**
 * PURE. Name the hypothesis the numbers support -- or refuse to.
 *
 * The two primary verdicts are mutually exclusive and carry DIFFERENT
 * remedies, so the gap between them is deliberately left as 'mixed' rather
 * than split down the middle: a 40%-real-ring result means some rows are
 * mis-timed and others genuinely instant, and averaging that into one answer
 * would send the fix in one direction for calls that need the other.
 */
function obInstantVerdict_(stats) {
  var inst = (stats && stats.instant) || {};
  var sampled = Number(inst.sampled) || 0;
  if (sampled < 1) {
    return { code: 'INCONCLUSIVE', reason: 'no-journeys',
      text: 'no journey blobs on the instant rows — nothing to cross-check against' };
  }
  var share = Number(inst.realRingShare) || 0;
  if (share >= OB_INSTANT_TIMESTAMP_SHARE_) {
    return { code: 'ok', reason: 'connected-timestamp',
      text: obProbePct1_(share) + ' of instant rows have a REAL ring in the journey (median '
        + inst.medianDerived + 's) — the stored CONNECTED timestamp is wrong for them and '
        + 'ring_seconds is RECOVERABLE from the journey we already keep. This is a capture '
        + 'fix, and the classifier gets its full population back.' };
  }
  if (share <= OB_INSTANT_CARRIER_SHARE_) {
    return { code: 'ok', reason: 'carrier-instant',
      text: 'only ' + obProbePct1_(share) + ' of instant rows show any ring in the journey '
        + '(median ' + inst.medianDerived + 's) — these calls really do connect instantly '
        + '(early media / auto-answer). ring_seconds is telling the truth and simply cannot '
        + 'discriminate them: a voicemail classifier must EXCLUDE them and disclose that its '
        + 'reachable population is the remainder.' };
  }
  return { code: 'INCONCLUSIVE', reason: 'mixed',
    text: obProbePct1_(share) + ' of instant rows have a real ring — BOTH causes are present, '
      + 'and they need opposite fixes. Split the population further (by agent or by trunk) '
      + 'before choosing one.' };
}

/** PURE. Is the instant population concentrated in a few agents? */
function obInstantConcentration_(agents) {
  var rows = (agents || []).filter(function (a) {
    return (Number(a.n) || 0) >= OB_INSTANT_AGENT_MIN_CALLS_;
  });
  var totalInstant = rows.reduce(function (s, a) { return s + (Number(a.instant) || 0); }, 0);
  if (!totalInstant || rows.length < 3) return { concentrated: null, agents: rows.length };
  // TWO different orderings, because they answer two different questions and
  // conflating them misleads in the direction of the busiest agent.
  //   - CONCENTRATION is a share of VOLUME: do a handful of agents account
  //     for most of the instant rows? That is what "a device setting rather
  //     than the trunk" means.
  //   - The ACTIONABLE list is by RATE: an agent doing 2,000 calls with 300
  //     instant has a normal rate and a big volume, and would head a
  //     volume-sorted list while being the wrong phone to go and look at.
  var byVolume = rows.slice().sort(function (p, q) {
    return (Number(q.instant) || 0) - (Number(p.instant) || 0);
  }).slice(0, 5);
  var topInstant = byVolume.reduce(function (s, a) { return s + (Number(a.instant) || 0); }, 0);
  var topShare = topInstant / totalInstant;
  var rateOf = function (a) {
    return (Number(a.instant) || 0) / (Number(a.n) || 1);
  };
  var byRate = rows.slice().sort(function (p, q) { return rateOf(q) - rateOf(p); }).slice(0, 5);
  // A top-5 share means nothing on its own when there are barely more than
  // five agents: an EVEN spread over six already puts 83% in the top five.
  // So it is measured against what uniform would give (5/N) -- "concentrated"
  // has to mean meaningfully more lopsided than uniform, at any roster size.
  var evenBaseline = Math.min(1, 5 / rows.length);
  return {
    concentrated: topShare >= OB_INSTANT_CONCENTRATION_
      && topShare >= evenBaseline * OB_INSTANT_LOPSIDED_,
    topShare: Math.round(topShare * 1000) / 1000,
    evenBaseline: Math.round(evenBaseline * 1000) / 1000,
    agents: rows.length,
    // Names ride along because per-agent figures are ordinary dashboard data,
    // and "which agents" IS the remedy when the answer is a device setting.
    top: byRate.map(function (a) {
      return { agent: a.agent, calls: Number(a.n) || 0, instant: Number(a.instant) || 0,
               rate: Math.round(rateOf(a) * 1000) / 1000 };
    }),
  };
}

// ── probeOutboundCallMix (owner 2026-10-21) ─────────────────────────────
// "Are these CSRs' outbound calls really customers?" The capture keeps a
// call only when it reached a 10+ digit number, so extension-to-extension
// dials never count -- but a dial to a COMPANY line (a DID or the main line),
// a call forwarded to a COLLEAGUE, the agent's leg of an INBOUND call split
// under its own root, a MISDIAL and a REDIAL all still count as one placed
// call each. This sorts chosen agents' calls into those buckets, with sample
// call ids for a phone-portal check. READ-ONLY, admin, editor-run.
//
// Window: OUTBOUND_PROBE_FROM / _TO (the outbound probes' shared window,
// default the 28 days to the latest data). Agents: OUTBOUND_MIX_AGENTS
// (comma / newline list of exact roster names); unset = the window's top
// OB_MIX_TOP_N_ diallers.
var OB_MIX_TOP_N_ = 10;
var OB_MIX_ROW_CAP_ = 8000;
var OB_MIX_TWIN_SEC_ = 120;     // an inbound call from the number within 2 min
var OB_MIX_REDIAL_SEC_ = 600;   // the same number again within 10 min
var OB_MIX_SAMPLES_ = 5;
var OB_MIX_BUCKETS_ = ['company-line', 'colleague', 'inbound-twin', 'misdial', 'redial', 'external'];

/**
 * PURE. One primary bucket per call, first match wins in OB_MIX_BUCKETS_
 * order: a company number, a colleague named in the path, an inbound twin,
 * a misdial (unconnected, rang under the brief threshold), a redial (more
 * than one attempt, or the same number again within OB_MIX_REDIAL_SEC_),
 * else external. ctx = { companyHashes: {hash: label}, roster: {name: [depts]},
 * briefSec }.
 */
function obMixBucket_(r, ctx) {
  ctx = ctx || {};
  if (r.callee_hash && ctx.companyHashes && ctx.companyHashes[r.callee_hash]) return 'company-line';
  if (agentDayInternalCallee_(r.journey, r.agent, ctx.roster || {})) return 'colleague';
  if (r.twin) return 'inbound-twin';
  var ring = r.ring_seconds == null ? null : Number(r.ring_seconds);
  if (!r.connected && ring != null && ring < (ctx.briefSec || OUTBOUND_BRIEF_RING_SEC_)) return 'misdial';
  if ((Number(r.attempts) || 1) > 1 || (r.prev_gap != null && Number(r.prev_gap) >= 0
      && Number(r.prev_gap) <= OB_MIX_REDIAL_SEC_)) return 'redial';
  return 'external';
}

/** PURE. Per-agent bucket counts + up to OB_MIX_SAMPLES_ sample calls each. */
function obMixSummarize_(rows, ctx) {
  var by = {}, tot = { placed: 0 };
  OB_MIX_BUCKETS_.forEach(function (b) { tot[b] = 0; });
  (rows || []).forEach(function (r) {
    var a = r.agent || '(unattributed)';
    var e = by[a];
    if (!e) {
      e = by[a] = { agent: a, placed: 0, buckets: {}, samples: {} };
      OB_MIX_BUCKETS_.forEach(function (b) { e.buckets[b] = 0; e.samples[b] = []; });
    }
    var b = obMixBucket_(r, ctx);
    e.placed++; e.buckets[b]++; tot.placed++; tot[b]++;
    if (e.samples[b].length < OB_MIX_SAMPLES_) {
      e.samples[b].push({ callId: r.call_id, date: r.call_date, start: r.call_start,
        label: (b === 'company-line' && ctx.companyHashes) ? ctx.companyHashes[r.callee_hash] : undefined });
    }
  });
  var agents = Object.keys(by).map(function (k) { return by[k]; })
    .sort(function (x, y) { return y.placed - x.placed || String(x.agent).localeCompare(String(y.agent)); });
  agents.forEach(function (e) {
    e.share = {};
    OB_MIX_BUCKETS_.forEach(function (b) { e.share[b] = e.placed ? Math.round(e.buckets[b] / e.placed * 1000) / 1000 : 0; });
  });
  return { totals: tot, agents: agents };
}

/** PURE. OUTBOUND_MIX_AGENTS -> a de-duplicated name list (comma / newline). */
function obMixAgentList_(raw) {
  var seen = {}, out = [];
  String(raw || '').split(/[,\n]/).forEach(function (t) {
    var n = t.trim();
    if (n && !seen[n]) { seen[n] = true; out.push(n); }
  });
  return out;
}

function probeOutboundCallMix() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var agents = obMixAgentList_(props.getProperty('OUTBOUND_MIX_AGENTS'));
  var win = obProbeWindow_(props);
  var conn = null, anchor = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable)' });
    anchor = obProbeAnchorDate_(conn);
    win = obProbeWindow_(props, null, anchor);
    var from = win.from, to = win.to;

    // Company lines: every inbound dial-in number seen in the last 90 days of
    // the window, plus DIAL_IN_LABELS, hashed the way the capture hashed the
    // dialled number (callerLookupHashPhone_ = cdrHashPhone_).
    var secret = props.getProperty('HMAC_SECRET');
    var companyHashes = {};
    if (secret) {
      var lines = {};
      var labels = (typeof inboundDialInLabels_ === 'function') ? inboundDialInLabels_() : {};
      Object.keys(labels).forEach(function (d) { lines[d] = labels[d]; });
      var st0 = conn.prepareStatement('SELECT COALESCE(json_agg(DISTINCT dial_in_number), \'[]\')::text AS j FROM inbound_calls '
        + "WHERE call_date BETWEEN (?::date - 90) AND ?::date AND dial_in_number IS NOT NULL AND dial_in_number <> ''");
      st0.setString(1, from); st0.setString(2, to);
      var rs0 = st0.executeQuery();
      var j0 = rs0.next() ? rs0.getString('j') : '[]';
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j0 ? j0.length : 0, 'outbound-mix');
      rs0.close(); st0.close();
      JSON.parse(j0 || '[]').forEach(function (n) {
        var d = String(n || '').replace(/\D/g, '');
        if (d.length >= 10 && !lines[d]) lines[d] = 'dial-in ' + d.slice(-4);
      });
      Object.keys(lines).forEach(function (d) {
        callerLookupHashCandidates_(d.length === 11 && d.charAt(0) === '1' ? d.slice(1) : d).forEach(function (c) {
          companyHashes[callerLookupHashPhone_(c, secret)] = lines[d];
        });
        companyHashes[callerLookupHashPhone_('+' + d, secret)] = lines[d];
      });
    }

    // No '?' anywhere in the SQL text but the bind slots: Apps Script's JDBC
    // counts one inside a string literal as a parameter too ("Invalid
    // argument" on the first live run, 2026-10-21) -- so {0,1}, not ?.
    var tm = function (col) { return "(CASE WHEN " + col + " ~ '^[0-9]{1,2}:[0-9]{2}(:[0-9]{2}){0,1}$' THEN " + col + "::time END)"; };
    var who = agents.length
      ? 'trim(agent_name) IN (' + agents.map(function () { return '?'; }).join(', ') + ')'
      : 'trim(agent_name) IN (SELECT trim(agent_name) FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date '
        + 'AND agent_name IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC LIMIT ' + OB_MIX_TOP_N_ + ')';
    var sql = 'WITH o AS (SELECT call_date, call_id, call_start, trim(agent_name) AS agent, callee_hash, connected, '
      + 'ring_seconds, talk_seconds, COALESCE(attempts, 1) AS attempts, journey, '
      // EGC-6 (cycle 262, scan F56): no gap for a call with no stored hash.
      // PARTITION BY puts every NULL in ONE group, so two unrelated numbers
      // dialled minutes apart read as a redial of the same one.
      + 'CASE WHEN callee_hash IS NOT NULL THEN extract(epoch FROM (' + tm('call_start') + ' - lag(' + tm('call_start') + ') OVER '
      +   '(PARTITION BY call_date, trim(agent_name), callee_hash ORDER BY call_start)))::int END AS prev_gap '
      + 'FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date AND ' + who + ' '
      + 'ORDER BY call_date, call_start LIMIT ' + (OB_MIX_ROW_CAP_ + 1) + ') '
      + "SELECT COALESCE(json_agg(json_build_object('call_date', o.call_date::text, 'call_id', o.call_id, "
      + "'call_start', o.call_start, 'agent', o.agent, 'callee_hash', o.callee_hash, 'connected', o.connected, "
      + "'ring_seconds', o.ring_seconds, 'attempts', o.attempts, 'journey', o.journey, 'prev_gap', o.prev_gap, "
      + "'twin', EXISTS (SELECT 1 FROM inbound_calls i WHERE i.call_date = o.call_date AND o.callee_hash IS NOT NULL "
      +   'AND i.caller_hash = o.callee_hash AND abs(extract(epoch FROM (' + tm('i.call_start') + ' - ' + tm('o.call_start') + '))) <= '
      +   OB_MIX_TWIN_SEC_ + '))), \'[]\')::text AS j FROM o';
    var ps = conn.prepareStatement(sql);
    var k = 1;
    ps.setString(k++, from); ps.setString(k++, to);
    if (agents.length) agents.forEach(function (a) { ps.setString(k++, a); });
    else { ps.setString(k++, from); ps.setString(k++, to); }
    if (typeof ps.setQueryTimeout === 'function') ps.setQueryTimeout(30);   // NTQ-2: 120 was refused
    var rs = ps.executeQuery();
    var j = rs.next() ? rs.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'outbound-mix');
    rs.close(); ps.close();
    var rows = JSON.parse(j || '[]');
    var truncated = rows.length > OB_MIX_ROW_CAP_;
    if (truncated) rows = rows.slice(0, OB_MIX_ROW_CAP_);
    var roster = {};
    try { roster = agentDayRosterMap_(); } catch (eR) { roster = {}; }
    var sum = obMixSummarize_(rows, { companyHashes: companyHashes, roster: roster, briefSec: OUTBOUND_BRIEF_RING_SEC_ });
    var t = sum.totals;
    var pct = function (n) { return t.placed ? Math.round(n / t.placed * 1000) / 10 + '%' : '0%'; };
    var out = {
      window: { from: from, to: to, anchoredToData: !!win.anchoredTo, anchorDate: anchor },
      agentsAsked: agents.length ? agents : ('top ' + OB_MIX_TOP_N_ + ' diallers'),
      companyLinesKnown: secret ? Object.keys(companyHashes).length : 'HMAC_SECRET unset -- company-line bucket skipped',
      truncated: truncated,
      totals: t,
      agents: sum.agents,
    };
    out.result = (t.placed ? 'OK' : 'INCONCLUSIVE (no outbound calls for these agents in the window)')
      + ' ' + from + '..' + to + (win.anchoredTo ? ' [anchored to the latest data]' : '') + ': ' + t.placed + ' placed -- '
      + OB_MIX_BUCKETS_.map(function (b) { return b + ' ' + t[b] + ' (' + pct(t[b]) + ')'; }).join(', ')
      + (truncated ? ' [first ' + OB_MIX_ROW_CAP_ + ' calls only]' : '');
    Logger.log('[outbound-mix] %s', out.result);
    sum.agents.forEach(function (e) {
      Logger.log('[outbound-mix] %s: %s placed -- %s', e.agent, e.placed,
        OB_MIX_BUCKETS_.map(function (b) { return b + ' ' + e.buckets[b]; }).join(', '));
      OB_MIX_BUCKETS_.forEach(function (b) {
        if (b !== 'external' && e.samples[b].length) {
          Logger.log('[outbound-mix]   %s samples: %s', b, e.samples[b].map(function (x) {
            return x.callId + ' (' + x.date + ' ' + (x.start || '?') + (x.label ? ', ' + x.label : '') + ')';
          }).join('; '));
        }
      });
    });
    return logStatusReturn_(out);
  } catch (e) {
    return logStatusReturn_({ result: 'FAILED (' + (e && e.message ? e.message : e) + ')' });
  } finally {
    try { if (conn) conn.close(); } catch (eC) { /* ignore */ }
  }
}

function probeOutboundInstantConnects() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var win = obProbeWindow_(props);
  var from = win.from, to = win.to, anchor = null;
  var label = from + '..' + to + ' (all departments)';
  var conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable) ' + label });
    // Re-resolve the window now that a connection exists, so an UNSET window
    // ends at the latest date the data holds rather than at yesterday. The
    // pre-connection call above still validates an explicitly pinned window
    // (and throws on a bad one) before any connection is opened.
    anchor = obProbeAnchorDate_(conn);
    win = obProbeWindow_(props, null, anchor);
    from = win.from; to = win.to;
    label = from + '..' + to + ' (all departments)'
      + (win.anchoredTo ? ' [anchored to the latest data]' : '');

    var base = 'FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date '
      + 'AND connected AND COALESCE(attempts,1) = 1 AND ring_seconds IS NOT NULL ';

    // ── Query 1: the shape of the population ─────────────────────────────
    var sql1 =
      'SELECT json_build_object('
      + "'buckets', (SELECT COALESCE(json_agg(json_build_object("
      +     "'ring', b, 'n', n, 'talkMedian', tm, 'talkAvg', ta) ORDER BY b), '[]') FROM ("
      +   'SELECT CASE WHEN ring_seconds <= ' + OB_INSTANT_RING_SEC_ + ' THEN 0 '
      +          'WHEN ring_seconds < ' + OB_INSTANT_RUNG_SEC_ + ' THEN 2 '
      +          'WHEN ring_seconds <= 32 THEN 17 ELSE 33 END AS b, count(*) AS n, '
      +     'percentile_cont(0.5) WITHIN GROUP (ORDER BY talk_seconds) AS tm, '
      +     'round(avg(talk_seconds)) AS ta '
      +   base + 'GROUP BY 1) q), '
      + "'agents', (SELECT COALESCE(json_agg(json_build_object("
      +     "'agent', a, 'n', n, 'instant', z) ORDER BY z DESC), '[]') FROM ("
      +   "SELECT COALESCE(agent_name, '(unattributed)') AS a, count(*) AS n, "
      +     'count(*) FILTER (WHERE ring_seconds <= ' + OB_INSTANT_RING_SEC_ + ') AS z '
      +   base + 'GROUP BY 1) g), '
      + "'days', (SELECT COALESCE(json_agg(json_build_object("
      +     "'d', d, 'n', n, 'instant', z) ORDER BY d), '[]') FROM ("
      +   'SELECT call_date::text AS d, count(*) AS n, '
      +     'count(*) FILTER (WHERE ring_seconds <= ' + OB_INSTANT_RING_SEC_ + ') AS z '
      +   base + 'GROUP BY 1) dd)'
      + ')::text AS j';
    var ps1 = conn.prepareStatement(sql1);
    var n1 = (sql1.match(/\?::date/g) || []).length;
    for (var pi = 1; pi + 1 <= n1; pi += 2) { ps1.setString(pi, from); ps1.setString(pi + 1, to); }
    var rs1 = ps1.executeQuery();
    var j1 = rs1.next() ? rs1.getString('j') : '{}';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j1 ? j1.length : 0, 'outbound-instant');
    rs1.close(); ps1.close();
    var d1 = JSON.parse(j1 || '{}');

    var buckets = d1.buckets || [];
    var totalRows = buckets.reduce(function (s, b) { return s + (Number(b.n) || 0); }, 0);
    var instantRows = buckets.reduce(function (s, b) {
      return s + (Number(b.ring) === 0 ? (Number(b.n) || 0) : 0);
    }, 0);
    var out = {
      // `anchoredTo` / `anchorDate` so a SILENT anchor failure is visible: a
      // fallback to the calendar produces the same dates as an anchor that
      // happens to land on yesterday, and the whole point of the anchor is
      // to avoid measuring days with no data. Without this the two are
      // indistinguishable in the log.
      window: { from: from, to: to, anchoredToData: !!win.anchoredTo, anchorDate: anchor },
      totalConnected: totalRows,
      instantCount: instantRows,
      instantShare: totalRows ? Math.round(instantRows / totalRows * 1000) / 1000 : 0,
      buckets: buckets,
      byDay: d1.days || [],
      concentration: obInstantConcentration_(d1.agents),
    };
    if (totalRows < OB_INSTANT_MIN_ROWS_) {
      out.result = 'INCONCLUSIVE (only ' + totalRows + ' connected single-attempt calls with a '
        + 'ring, need ' + OB_INSTANT_MIN_ROWS_ + ' — widen OUTBOUND_PROBE_FROM/_TO) ' + label;
      Logger.log('[outbound-instant] %s', out.result);
      return logStatusReturn_(out);
    }

    // ── Query 2: the journey cross-check ─────────────────────────────────
    // Two matched samples, newest first: the instant rows and a control group
    // from the spike region. The control is what makes the instant number
    // mean anything -- a derived ring is only "healthy" or "absent" relative
    // to what this same derivation produces on calls that provably rang.
    var sql2 =
      "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
      + "(SELECT 'instant' AS grp, journey " + base
      +   'AND ring_seconds <= ' + OB_INSTANT_RING_SEC_ + ' AND journey IS NOT NULL '
      +   'ORDER BY call_date DESC, call_start DESC NULLS LAST LIMIT ' + OB_INSTANT_SAMPLE_ + ') '
      + 'UNION ALL '
      + "(SELECT 'rung' AS grp, journey " + base
      +   'AND ring_seconds >= ' + OB_INSTANT_RUNG_SEC_ + ' AND journey IS NOT NULL '
      +   'ORDER BY call_date DESC, call_start DESC NULLS LAST LIMIT ' + OB_INSTANT_SAMPLE_ + ')'
      + ') t';
    var ps2 = conn.prepareStatement(sql2);
    var n2 = (sql2.match(/\?::date/g) || []).length;
    for (var pj = 1; pj + 1 <= n2; pj += 2) { ps2.setString(pj, from); ps2.setString(pj + 1, to); }
    var rs2 = ps2.executeQuery();
    var j2 = rs2.next() ? rs2.getString('j') : '[]';
    if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j2 ? j2.length : 0, 'outbound-instant');
    rs2.close(); ps2.close();

    var groups = { instant: [], rung: [] };
    // `noExternalLeg` = NEITHER marker in `obInstantDerivedRing_` resolved to
    // an event carrying a duration. Before the measured fallback landed this
    // was every row (300/300 on both groups), which is what made the first
    // live run verdict `no-journeys`.
    var noExternalLeg = { instant: 0, rung: 0 };
    JSON.parse(j2 || '[]').forEach(function (r) {
      var g = (r && r.grp === 'rung') ? 'rung' : 'instant';
      var derived = obInstantDerivedRing_(r && r.journey);
      if (derived === null) { noExternalLeg[g]++; return; }
      groups[g].push(derived);
    });
    var summarize = function (xs, missing) {
      var real = xs.filter(function (x) { return x >= OB_INSTANT_REAL_RING_SEC_; }).length;
      return {
        sampled: xs.length,
        noExternalLeg: missing,
        medianDerived: obInstantMedian_(xs),
        realRing: real,
        realRingShare: xs.length ? Math.round(real / xs.length * 1000) / 1000 : 0,
      };
    };
    out.instant = summarize(groups.instant, noExternalLeg.instant);
    out.rung = summarize(groups.rung, noExternalLeg.rung);

    var v = obInstantVerdict_(out);
    out.verdict = v.reason;
    out.result = v.code + ' (' + v.reason + ') ' + label + ' — '
      + obProbePct1_(out.instantShare) + ' of connected single-attempt calls ring <= '
      + OB_INSTANT_RING_SEC_ + 's. ' + v.text
      + ' CONTROL: calls that provably rang (>= ' + OB_INSTANT_RUNG_SEC_ + 's) derive a median '
      + out.rung.medianDerived + 's from the same journey field, '
      + obProbePct1_(out.rung.realRingShare) + ' of them a real ring.'
      + (out.concentration.concentrated === true
          ? ' NB the instant rows are CONCENTRATED in a few agents ('
            + obProbePct1_(out.concentration.topShare) + ' in the top 5) — look at their devices.'
          : '');
    Logger.log('[outbound-instant] %s', out.result);
    return logStatusReturn_(out);
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* already closed */ } }
  }
}

// ---------------------------------------------------------------------------
// NEON-DOWN SHEET FALLBACK (the DC-1 / heatmap-fallback pattern, applied to
// the last big Neon-only report).
//
// `outbound_calls` had no sheet primary, so a Neon outage took this report,
// the call-path drill's OUTBOUND arm and Caller Lookup's outbound section
// fully dark. cdr-report/outboundCallsExport.js now mirrors the table into an
// "Outbound Calls" tab; this reads it (plus the existing "Inbound Calls" tab
// for the abandon denominator) and feeds the SAME pure `outboundShapeReport_`
// the Neon path uses -- so the two sources cannot disagree on roster
// attribution, KPI derivation or the callback rule (source parity is pinned
// by tests/unit/outbound-fallback.test.js).
//
// What the fallback CANNOT reproduce, and therefore discloses:
//   - rows outside the tabs' retention windows (the copy's `through` date is
//     reported as meta.fallbackThrough; the client captions it),
//   - `medianCallbackSec`, which the SQL derives with percentile_cont over
//     the full population -- the sheet path computes a true median over the
//     matched delays it can see, which is the same statistic on a possibly
//     smaller set, so it is reported rather than suppressed.
// Uncached (the R8-C1/B-3 outage-cache discipline: an outage payload must
// never pin under the live key for the TTL).
// ---------------------------------------------------------------------------

var OUTBOUND_FALLBACK_SHEET_ = 'Outbound Calls';
// Column count the fallback reader requires of the Outbound Calls tab (the
// export's full width -- see cdr-report/outboundCallsExport.js's header
// contract; a narrower/older tab reads as unavailable rather than misparsed).
var OUTBOUND_EXPORT_FALLBACK_COLS_ = 12;
var OUTBOUND_FALLBACK_TAIL_ROWS_ = 4000;   // widening tail scan (the F9 class)

/** Widening tail read of a date-sorted export tab. {grid, through} or null. */
function obSheetTailGrid_(sheetName, width, fromIso) {
  var ss = openSpreadsheet_();
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return null;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  if (sheet.getMaxColumns() < width || sheet.getLastColumn() < width) return null;
  var win = OUTBOUND_FALLBACK_TAIL_ROWS_;
  var startRow, dates;
  for (;;) {
    startRow = Math.max(2, lastRow - win + 1);
    dates = sheet.getRange(startRow, 1, lastRow - startRow + 1, 1).getDisplayValues();
    var oldest = ncCellDateIso_(dates[0][0]);
    if (startRow === 2 || (oldest && oldest < fromIso)) break;
    win *= 4;
  }
  var through = null;
  for (var i = 0; i < dates.length; i++) {
    var d = ncCellDateIso_(dates[i][0]);
    if (d && (through === null || d > through)) through = d;
  }
  return {
    grid: sheet.getRange(startRow, 1, lastRow - startRow + 1, width).getDisplayValues(),
    through: through,
  };
}

/** ISO date + 'HH:MM:SS' -> comparable seconds-since-epoch-ish ordinal. */
function obOrdinal_(iso, hms) {
  var base = Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 1000;
  var p = String(hms || '').split(':');
  var secs = (/^\d{1,2}:\d{2}:\d{2}$/.test(String(hms || '')))
    ? ((+p[0]) * 3600 + (+p[1]) * 60 + (+p[2])) : 0;   // NULL start -> midnight (SQL parity)
  return base + secs;
}

function obDaysAfterIso_(iso, n) {
  var d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * PURE: builds the exact blob shape `outboundShapeReport_` consumes from the
 * two export grids -- the agent rows plus CE-1's callback EVENT rows, which
 * the shaper hands to the one episode engine. Separated for testability --
 * every rule below mirrors a clause of the Neon SQL, and the parity test
 * drives both from one fixture.
 *
 * obGrid rows: [date, callId, calleeHash, agent, ext, dept, connected,
 *               talkSec, ringSec, attempts, callStart, journey]
 * ibGrid rows: the Inbound Calls tab's cols 1..17 (ihRowInDept_'s shape).
 */
/**
 * The sheet twin of outboundAgentsSel_: the same per-agent rows from the
 * Outbound Calls tab grid. Shared by the report's fallback and
 * getDeptOutboundSummary's (Batch D), pinned to the SQL by
 * outbound-fallback.test.js.
 */
function obAgentsFromGrid_(obGrid, fromIso, toIso, skipFn) {
  var byAgent = {};
  for (var i = 0; i < obGrid.length; i++) {
    var row = obGrid[i];
    var iso = ncCellDateIso_(row[0]);
    if (!iso || iso < fromIso || iso > toIso) continue;
    var agent = String(row[3] == null ? '' : row[3]).trim();
    if (skipFn && skipFn(iso, agent)) continue;   // EXC-2: the SQL clause's twin
    var a = byAgent[agent] || (byAgent[agent] = {
      agent: agent, ob_total: 0, ob_connected: 0, ob_talk_sec: 0, attempts: 0,
      ob_unconn_brief: 0, ob_unconn_real: 0, ob_days: 0, _days: {},
    });
    a.ob_total++;
    if (!a._days[iso]) { a._days[iso] = true; a.ob_days++; }
    var connected = String(row[6] == null ? '' : row[6]).trim().toUpperCase() === 'TRUE';
    if (connected) a.ob_connected++;
    else {
      // (4) SQL parity via the shared classifier -- see its docstring for
      // why the boundary is strict.
      var cls = outboundClassifyRing_(row[8]);
      if (cls === 'brief') a.ob_unconn_brief++;
      else if (cls === 'real') a.ob_unconn_real++;
    }
    a.ob_talk_sec += Number(row[7]) || 0;
    a.attempts += Number(row[9]) || 0;
  }
  // Same ORDER BY as outboundAgentsSel_: ob_total DESC, then agent in byte
  // order (a blank name first).
  // P7: the SQL's marked_days twin -- the marked dates this agent has a call on.
  var marked = (typeof partialMarkedDatesIn_ === 'function') ? partialMarkedDatesIn_(fromIso, toIso) : [];
  return Object.keys(byAgent).map(function (k) {
    var a = byAgent[k];
    if (marked.length) a.marked_days = marked.filter(function (d) { return !!a._days[d]; });
    delete a._days;
    return a;
  })
    .sort(function (x, y) {
      return (y.ob_total - x.ob_total) || (x.agent < y.agent ? -1 : x.agent > y.agent ? 1 : 0);
    });
}

function obBuildBlobFromGrids_(scope, obGrid, ibGrid, pw, deptQueues) {
  var agentsFor = function (fromIso, toIso) { return obAgentsFromGrid_(obGrid, fromIso, toIso); };

  var deptFilter = !!scope.dept;
  var qSet = {};
  (deptQueues || []).forEach(function (q) { qSet[String(q).trim().toLowerCase()] = true; });
  var labels = deptFilter ? inboundDeptFinalLabels_(scope.dept) : [];   // PCR-2: the predicate's own list
  var allLabels = ((typeof getAllFinalDeptLabels_ === 'function') ? getAllFinalDeptLabels_() : [])
    .map(function (l) { return String(l).trim().toLowerCase(); });
  var winEnd = INBOUND_WORK_WINDOW_PST.end;
  var earlySet = (typeof inboundEarlyQueueSet_ === 'function') ? inboundEarlyQueueSet_() : {};   // PC-9

  // CE-1: the SAME event rows obCallbackEventsSql_ returns, built from the two
  // export tabs; the shaper then runs the ONE engine over either. Each clause
  // below mirrors one in the SQL.
  var rangeFrom = pw ? pw.from : scope.from;
  // B1/PC-1: the SQL's widened read (obEpReadSpan_) -- attempts one window
  // either side, dials / answered calls through the trailing attempts' window.
  var span = obEpReadSpan_(rangeFrom, scope.to, 0);
  var winOf = function (iso) {
    if (iso > scope.to) return 'post';
    if (iso >= scope.from) return 'cur';
    if (iso < rangeFrom) return 'lb';
    if (pw && iso <= pw.to) return 'pri';
    return 'gap';
  };
  var countsBy = {};
  var keyOf = {}, keyList = [];
  var abRows = [];
  var excDay = obExcDayFn_(obExcDept_(scope));   // EXC-3: the SQL's cbCounts clause
  for (var i = 0; i < ibGrid.length; i++) {
    var row = ibGrid[i];
    var iso = ncCellDateIso_(row[0]);
    if (!iso || iso < span.abFrom || iso > span.abTo) continue;
    if (String(row[5] == null ? '' : row[5]).trim().toLowerCase() !== 'abandoned') continue;
    if (String(row[16] == null ? '' : row[16]).trim().toUpperCase() === 'TRUE') continue;  // is_internal
    var cs = String(row[15] == null ? '' : row[15]).trim();
    // inboundWindowClause_(true): NULL/absent start counts as IN window.
    // PC-9: the window starts per ENTRY queue (col 10) -- 06:00 for the CSR family.
    var winStart = (typeof inboundWindowStartFor_ === 'function')
      ? inboundWindowStartFor_(row[10], earlySet) : INBOUND_WORK_WINDOW_PST.start;
    if (cs && !(cs >= winStart && cs < winEnd)) continue;
    // NUM-3 (the SQL's `mine`): another team's attempt is kept for the
    // engine, never counted, and only for a caller the dept also has.
    var mine = !deptFilter || ihRowInDept_(row, qSet, labels, allLabels);
    var w = winOf(iso);
    var q = String(row[10] == null ? '' : row[10]).trim().toLowerCase();
    var stage = String(row[6] == null ? '' : row[6]).trim().toLowerCase();
    var hash = String(row[3] == null ? '' : row[3]).trim();
    if (mine && !excDay(iso)) {
      var kind = q ? 'queue' : (stage === 'direct' ? 'direct' : 'menu');
      var ck = w + '\u0000' + kind + '\u0000' + (hash ? '0' : '1') + '\u0000' + (q || '');
      var cr = countsBy[ck] || (countsBy[ck] = { w: w, kind: kind, anon: !hash, q: q || '', n: 0 });
      cr.n++;
    }
    if (!hash || !q) continue;
    if (mine && !keyOf.hasOwnProperty(hash)) { keyOf[hash] = 0; keyList.push(hash); }
    var abRow = [0, iso, cs || null, q, String(row[1] == null ? '' : row[1]).trim()];
    if (deptFilter) abRow.push(mine);
    abRows.push({ hash: hash, row: abRow });
  }
  // dense_rank() OVER (ORDER BY hash): the same integer keys the SQL assigns.
  keyList.sort().forEach(function (hh, idx) { keyOf[hh] = idx + 1; });
  var cbAb = abRows.filter(function (x) { return keyOf.hasOwnProperty(x.hash); })
    .map(function (x) { x.row[0] = keyOf[x.hash]; return x.row; });

  var cbOb = [];
  for (var o = 0; o < obGrid.length; o++) {
    var orow = obGrid[o];
    var oiso = ncCellDateIso_(orow[0]);
    var h = String(orow[2] == null ? '' : orow[2]).trim();
    if (!oiso || !h || !keyOf[h] || oiso < span.evFrom || oiso > span.evTo) continue;   // NULL hash never matches
    var ocs = String(orow[10] == null ? '' : orow[10]).trim();
    cbOb.push([keyOf[h], oiso, ocs || null, String(orow[1] == null ? '' : orow[1]).trim(),
               String(orow[3] == null ? '' : orow[3]).trim(),
               String(orow[6] == null ? '' : orow[6]).trim().toUpperCase() === 'TRUE']);
  }
  var cbAns = [];
  for (var a = 0; a < ibGrid.length; a++) {
    var arow = ibGrid[a];
    var aiso = ncCellDateIso_(arow[0]);
    var ah = String(arow[3] == null ? '' : arow[3]).trim();
    if (!aiso || !ah || !keyOf[ah] || aiso < span.evFrom || aiso > span.evTo) continue;
    if (String(arow[5] == null ? '' : arow[5]).trim().toLowerCase() !== 'answered') continue;
    if (String(arow[16] == null ? '' : arow[16]).trim().toUpperCase() === 'TRUE') continue;
    var aq = String(arow[10] == null ? '' : arow[10]).trim().toLowerCase();
    if (!aq) continue;
    var acs = String(arow[15] == null ? '' : arow[15]).trim();
    cbAns.push([keyOf[ah], aiso, acs || null, aq]);
  }

  var coverageStart = null;
  for (var c = 0; c < obGrid.length; c++) {
    var ci = ncCellDateIso_(obGrid[c][0]);
    if (ci && (coverageStart === null || ci < coverageStart)) coverageStart = ci;
  }
  var blob = {
    agents: agentsFor(scope.from, scope.to),
    cbCounts: Object.keys(countsBy).map(function (k2) { return countsBy[k2]; }),
    cbAb: cbAb, cbOb: cbOb, cbAns: cbAns,
    coverageStart: coverageStart,
  };
  if (pw) blob.agentsPrior = agentsFor(pw.from, pw.to);
  return blob;
}

/**
 * Sheet-sourced twin of computeOutboundReport_. Returns a shaped payload with
 * meta.fallbackSource='sheet' (+ fallbackThrough), or an unavailable payload
 * when the export tabs aren't there. Never throws to the caller. `why` (SIG-8)
 * is set only when Neon was reached and the read failed: 'timeout' | 'error'.
 */
function outboundSheetFallback_(scope, why) {
  var out = emptyOutboundReport_(scope);
  try {
    var deptQueues = scope.companyView ? [] : inboundQueuesForDept_(scope.dept);
    var pw = (typeof computePriorWindow_ === 'function') ? computePriorWindow_(scope.from, scope.to) : null;
    // B1/PC-1: read back to the episode lookback (obEpReadSpan_), not just the
    // window start. The tail read runs to the end of the tab, so the trailing
    // attempts and the callback window past `to` are covered (the SQL match is
    // likewise uncapped by `to`).
    var readFrom = obEpReadSpan_(pw ? pw.from : scope.from, scope.to, 0).abFrom;
    var ob = obSheetTailGrid_(OUTBOUND_FALLBACK_SHEET_, OUTBOUND_EXPORT_FALLBACK_COLS_, readFrom);
    var ib = obSheetTailGrid_('Inbound Calls', 17, readFrom);
    if (!ob || !ib) { out.meta.available = false; return out; }

    var cbDept = obCallbackDeptMap_();   // CE-1: the team map serves every view
    var blob = obBuildBlobFromGrids_(scope, ob.grid, ib.grid, pw, deptQueues);
    // The OLDER of the two copies bounds what this payload can know -- and,
    // B1/PC-2, what "pending" is judged against (the SQL's cbThrough twin).
    var through = (ob.through && ib.through) ? (ob.through < ib.through ? ob.through : ib.through)
                                             : (ob.through || ib.through || null);
    blob.cbThrough = through;
    var shaped = outboundShapeReport_(scope, blob, buildDeptsByAgent_(), cbDept, pw);
    shaped.meta.fallbackSource = 'sheet';
    shaped.meta.fallbackThrough = through;
    if (why) shaped.meta.fallbackReason = why;
    return shaped;
  } catch (e) {
    Logger.log('outboundSheetFallback_ failed (best-effort): ' + (e && e.message ? e.message : e));
    out.meta.available = false;
    return out;
  }
}

// ── Outbound SOURCE probe (Batch C, owner plan 2026-10) ──────────────────────
//
// `probeOutboundSourceAgreement()` -- editor-run, admin-gated, READ-ONLY. It
// answers one question before Batch D builds the My Department outbound view:
// can the day-level outbound counts in the `CDR Historical Data` SHEET stand
// in for the per-call `outbound_calls` table in Neon, per agent per day?
//
// Why it matters: My Department, Insights and Overview reload often (the
// Overview every 5 minutes, plus the cache warmer), and Neon has hit its
// monthly read allowance twice. If the sheet agrees, the outbound views can
// read it the way inbound reads DQE, adding no Neon load; if not, they must
// read Neon (with the Outbound Calls tab as fallback).
//
// WHAT IS COMPARED, AND WHAT IS NOT. The two sources do not measure the same
// thing in every column, so the verdict is PRE-REGISTERED on the one column
// whose definitions line up, and everything else is reported as information:
//   - PLACED (the verdict). Sheet `OB External Total` counts the agent's leg-1
//     dials to a "+number" (calculateMetricsInMemory, context N/A); Neon counts
//     distinct outbound call groups with an Outgoing leg to an external
//     number, attributed to the first such leg's caller. Both mean "calls this
//     agent placed to an outside number", so they SHOULD agree per agent-day.
//   - DURATION (information only). The sheet's `OB External Total Duration` is
//     the sum of LEG durations (ring included); Neon's `talk_seconds` is talk
//     only. Both sums are logged, plus Neon talk+ring, so the log says which
//     the sheet tracks -- but a duration that differs is EXPECTED, not a
//     mismatch, and Batch D must not read the sheet duration as talk time.
//   - CONNECTED (information only). The sheet has no talk>0 count; its
//     "answered" column is legs lasting >= 20 s. Logged beside Neon's
//     connected count for the same reason.
//
// Verdicts (OPS-8 prefixes): 'ok ...' (CLEAN), 'MISMATCH ...', 'INCONCLUSIVE
// ...', 'FAILED ...'. Never decide Batch D's source on INCONCLUSIVE or FAILED
// (the Operator State #19 / #63 rule).
//
// Dates where ONE side has nothing at all (an import that skipped the Neon
// write, or a sheet date never built) are COVERAGE gaps, not disagreements:
// they are listed and left out of the per-agent-day comparison, and too many
// of them make the run INCONCLUSIVE rather than CLEAN.
//
// Config (Script Properties, both optional): OUTBOUND_SOURCE_FROM /
// OUTBOUND_SOURCE_TO -- default the 28 days ending at the latest captured
// date (else yesterday); the window is floored at the outbound capture start
// (2026-07-10) and capped at OB_SRC_MAX_DAYS_. Self-cleared on a CLEAN run.
//
// PHI: agent names and counts only -- the Neon query selects no hash, number
// or call id. Neon read labelled 'outbound-source' for the egress ranking.

var OB_SRC_CAPTURE_START_ = '2026-07-10';  // AgentDay.gs's AGENT_DAY_OUTBOUND_CAPTURE_START_ twin
var OB_SRC_MAX_DAYS_ = 92;
var OB_SRC_MIN_AGENT_DAYS_ = 20;      // fewer compared agent-days than this proves nothing
var OB_SRC_TOL_ABS_ = 1;              // an agent-day "matches" within max(1 call, 5%)
var OB_SRC_TOL_PCT_ = 0.05;
var OB_SRC_MIN_MATCH_SHARE_ = 0.95;   // CLEAN needs this share of agent-days to match
var OB_SRC_MAX_TOTAL_DRIFT_ = 0.03;   // ... and company totals within 3%
var OB_SRC_MAX_ONE_SIDED_ = 0.10;     // agent-days present on ONE side only (names) -- past this, MISMATCH
var OB_SRC_MAX_GAP_DATES_ = 0.20;     // coverage-gap dates past this share -> INCONCLUSIVE

/**
 * PURE. "H:MM:SS" / "M:SS" / bare seconds -> seconds; '' / junk -> 0. The
 * sheet cells are read as DISPLAY strings (INV-02: a duration read via
 * getValues carries the +36:36 phantom offset).
 */
function obSrcDurSec_(s) {
  var str = String(s == null ? '' : s).trim();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) return Math.round(Number(str));
  var p = str.split(':').map(Number);
  if (p.some(function (n) { return !isFinite(n); })) return 0;
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  if (p.length === 2) return p[0] * 60 + p[1];
  return 0;
}

/**
 * PURE. The header-resolved column indexes (0-based) for the probe, falling
 * back to the INV-52 positions when a header is absent -- the same names the
 * Custom Report Builder resolves (dashboardCDR.js), so a renamed header is
 * reported rather than silently read from the wrong column.
 */
function obSrcColumns_(headerRow) {
  var map = {};
  (headerRow || []).forEach(function (h, i) {
    var k = String(h == null ? '' : h).trim();
    if (k && !(k in map)) map[k] = i;
  });
  var pick = function (names, dflt) {
    for (var i = 0; i < names.length; i++) {
      if (Object.prototype.hasOwnProperty.call(map, names[i])) return { idx: map[names[i]], by: names[i] };
    }
    return { idx: dflt, by: 'position ' + (dflt + 1) };
  };
  return {
    date:   pick(['Date'], 2),
    dept:   pick(['Dept', 'Department'], 3),
    agent:  pick(['AgentName', 'Agent Name', 'Name'], 4),
    placed: pick(['OB External Total'], 19),
    over20: pick(['OB External Answered', 'OB External Total Answered'], 20),
    dur:    pick(['OB External Total Duration', 'OB External TTT'], 21),
  };
}

/**
 * PURE. Compare the two per-agent-day maps and decide the verdict.
 *   sheet: { 'YYYY-MM-DD|Agent': { placed, over20, durSec } }
 *   neon:  { 'YYYY-MM-DD|Agent': { placed, connected, talkSec, ringSec } }
 * Returns { verdict: 'CLEAN'|'MISMATCH'|'INCONCLUSIVE', reasons: [...], stats }.
 */
function obSrcCompare_(sheet, neon) {
  sheet = sheet || {}; neon = neon || {};
  var dateTot = {};   // date -> { s, n }
  var add = function (key, side, v) {
    var d = key.split('|')[0];
    var t = dateTot[d] || (dateTot[d] = { s: 0, n: 0 });
    t[side] += v;
  };
  Object.keys(sheet).forEach(function (k) { add(k, 's', Number(sheet[k].placed) || 0); });
  Object.keys(neon).forEach(function (k) { add(k, 'n', Number(neon[k].placed) || 0); });
  var dates = Object.keys(dateTot).sort();
  var gapDates = dates.filter(function (d) {
    return (dateTot[d].s > 0) !== (dateTot[d].n > 0);   // exactly one side has the date
  });
  var gapSet = {};
  gapDates.forEach(function (d) { gapSet[d] = true; });

  var keys = {};
  Object.keys(sheet).forEach(function (k) { keys[k] = true; });
  Object.keys(neon).forEach(function (k) { keys[k] = true; });

  var st = { compared: 0, matched: 0, oneSided: 0, sheetPlaced: 0, neonPlaced: 0,
             sheetDurSec: 0, neonTalkSec: 0, neonTalkRingSec: 0,
             sheetOver20: 0, neonConnected: 0,
             datesCompared: 0, gapDates: gapDates.map(function (d) {
               return { date: d, sheet: dateTot[d].s, neon: dateTot[d].n };
             }),
             worst: [], sheetOnly: [], neonOnly: [] };
  st.datesCompared = dates.length - gapDates.length;
  Object.keys(keys).sort().forEach(function (k) {
    var d = k.split('|')[0];
    if (gapSet[d]) return;
    var s = sheet[k], n = neon[k];
    var sp = s ? (Number(s.placed) || 0) : 0;
    var np = n ? (Number(n.placed) || 0) : 0;
    if (!sp && !np) return;   // an agent row with no outbound on either side
    st.compared++;
    st.sheetPlaced += sp; st.neonPlaced += np;
    if (s) { st.sheetDurSec += Number(s.durSec) || 0; st.sheetOver20 += Number(s.over20) || 0; }
    if (n) {
      st.neonTalkSec += Number(n.talkSec) || 0;
      st.neonTalkRingSec += (Number(n.talkSec) || 0) + (Number(n.ringSec) || 0);
      st.neonConnected += Number(n.connected) || 0;
    }
    if (!sp || !np) {
      st.oneSided++;
      (sp ? st.sheetOnly : st.neonOnly).push({ key: k, placed: sp || np });
    }
    var tol = Math.max(OB_SRC_TOL_ABS_, Math.round(Math.max(sp, np) * OB_SRC_TOL_PCT_));
    if (Math.abs(sp - np) <= tol) st.matched++;
    else st.worst.push({ key: k, sheet: sp, neon: np, diff: np - sp });
  });
  st.worst.sort(function (a, b) { return Math.abs(b.diff) - Math.abs(a.diff) || (a.key < b.key ? -1 : 1); });

  var reasons = [];
  var verdict;
  var gapShare = dates.length ? gapDates.length / dates.length : 0;
  var matchShare = st.compared ? st.matched / st.compared : 0;
  var totalDrift = Math.max(st.sheetPlaced, st.neonPlaced)
    ? Math.abs(st.sheetPlaced - st.neonPlaced) / Math.max(st.sheetPlaced, st.neonPlaced) : 0;
  var oneSidedShare = st.compared ? st.oneSided / st.compared : 0;
  st.matchShare = matchShare; st.totalDrift = totalDrift;
  st.oneSidedShare = oneSidedShare; st.gapShare = gapShare;

  if (st.compared < OB_SRC_MIN_AGENT_DAYS_) {
    verdict = 'INCONCLUSIVE';
    reasons.push(st.compared + ' agent-days compared (need ' + OB_SRC_MIN_AGENT_DAYS_ + ') -- widen the window');
  } else if (gapShare > OB_SRC_MAX_GAP_DATES_) {
    verdict = 'INCONCLUSIVE';
    reasons.push(gapDates.length + ' of ' + dates.length + ' dates are on one side only (coverage gaps) -- '
      + 'fix the missing imports/mirrors and re-run');
  } else {
    if (matchShare < OB_SRC_MIN_MATCH_SHARE_) {
      reasons.push(Math.round(matchShare * 1000) / 10 + '% of agent-days match (need '
        + OB_SRC_MIN_MATCH_SHARE_ * 100 + '%)');
    }
    if (totalDrift > OB_SRC_MAX_TOTAL_DRIFT_) {
      reasons.push('placed totals differ by ' + Math.round(totalDrift * 1000) / 10 + '% (sheet '
        + st.sheetPlaced + ', Neon ' + st.neonPlaced + ')');
    }
    if (oneSidedShare > OB_SRC_MAX_ONE_SIDED_) {
      reasons.push(st.oneSided + ' agent-days appear on one side only -- likely an agent-NAME '
        + 'difference between the sheet roster name and the captured name (Operator State #72)');
    }
    verdict = reasons.length ? 'MISMATCH' : 'CLEAN';
  }
  st.worst = st.worst.slice(0, 15);
  st.sheetOnly = st.sheetOnly.slice(0, 15);
  st.neonOnly = st.neonOnly.slice(0, 15);
  return { verdict: verdict, reasons: reasons, stats: st };
}

/** The probe window: explicit props win; else 28 days ending at the anchor (or yesterday). */
function obSrcWindow_(props, anchorIso, nowMs) {
  var msDay = 24 * 3600 * 1000;
  var iso = function (d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); };
  var yesterdayIso = iso(new Date((nowMs || Date.now()) - msDay));
  var defaultTo = (isIsoDate_(anchorIso) && anchorIso < yesterdayIso) ? anchorIso : yesterdayIso;
  var to = String(props.getProperty('OUTBOUND_SOURCE_TO') || defaultTo).trim();
  var from = String(props.getProperty('OUTBOUND_SOURCE_FROM')
    || iso(new Date(new Date(to + 'T12:00:00Z').getTime() - 27 * msDay))).trim();
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    throw new Error('OUTBOUND_SOURCE_FROM/_TO must be YYYY-MM-DD with from <= to (got '
      + from + ' .. ' + to + ').');
  }
  if (from < OB_SRC_CAPTURE_START_) from = OB_SRC_CAPTURE_START_;   // nothing to compare before capture
  if (from > to) throw new Error('The window ends before outbound capture began (' + OB_SRC_CAPTURE_START_ + ').');
  if (reportRangeDays_(from, to) > OB_SRC_MAX_DAYS_) {
    throw new Error('The probe window is capped at ' + OB_SRC_MAX_DAYS_ + ' days (got ' + from + ' .. ' + to + ').');
  }
  return { from: from, to: to };
}

/**
 * Sheet side: CDR Historical Data rows in [from, to], summed per agent-day.
 * Bounded by a min/max SPAN of the date column (the dated-sheet read rule --
 * this sheet is not reliably date-ordered, so a span, never a tail scan), and
 * read as DISPLAY values throughout (INV-02 for the duration column; F-3 for
 * the date cells). Returns { map, cols, rows, unparsedDates } or null when the
 * sheet is missing.
 */
function obSrcReadSheet_(ss, from, to) {
  var sheet = ss.getSheetByName('CDR Historical Data');
  if (!sheet) return null;
  var lastRow = sheet.getLastRow();
  var width = Math.min(sheet.getMaxColumns(), Math.max(sheet.getLastColumn(), 22));
  var header = sheet.getRange(1, 1, 1, width).getDisplayValues()[0];
  var cols = obSrcColumns_(header);
  var out = { map: {}, cols: cols, rows: 0, unparsedDates: 0 };
  if (lastRow < 2) return out;
  var tz = (typeof ss.getSpreadsheetTimeZone === 'function') ? ss.getSpreadsheetTimeZone() : TZ;
  var dateVals = sheet.getRange(2, cols.date.idx + 1, lastRow - 1, 1).getDisplayValues();
  var first = -1, last = -1;
  var isoAt = [];
  for (var i = 0; i < dateVals.length; i++) {
    var raw = dateVals[i][0];
    var d = (raw === '' || raw == null) ? null : ncCellDateIso_(raw, tz);
    if (raw !== '' && raw != null && !d) out.unparsedDates++;
    isoAt.push(d);
    if (d && d >= from && d <= to) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) return out;
  var need = Math.max(cols.placed.idx, cols.over20.idx, cols.dur.idx, cols.agent.idx) + 1;
  var grid = sheet.getRange(2 + first, 1, last - first + 1, Math.min(need, width)).getDisplayValues();
  for (var r = 0; r < grid.length; r++) {
    var iso = isoAt[first + r];
    if (!iso || iso < from || iso > to) continue;   // the span bounds the read; this filter decides
    var agent = String(grid[r][cols.agent.idx] == null ? '' : grid[r][cols.agent.idx]).trim();
    if (!agent) continue;
    var placed = Number(String(grid[r][cols.placed.idx] || '').replace(/,/g, '')) || 0;
    var over20 = Number(String(grid[r][cols.over20.idx] || '').replace(/,/g, '')) || 0;
    var dur = obSrcDurSec_(grid[r][cols.dur.idx]);
    var key = iso + '|' + agent;
    var e = out.map[key] || (out.map[key] = { placed: 0, over20: 0, durSec: 0 });
    e.placed += placed; e.over20 += over20; e.durSec += dur;
    out.rows++;
  }
  return out;
}

/** Neon side: outbound_calls grouped per agent-day, one bound, labelled read. */
function obSrcReadNeon_(conn, from, to) {
  var st = conn.prepareStatement(
    "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
    + "SELECT to_char(call_date, 'YYYY-MM-DD') AS d, agent_name AS a, count(*) AS n, "
    +        'count(*) FILTER (WHERE connected) AS c, '
    // talk/ring are NOT aliased `t`: a column named like the subquery alias
    // makes json_agg(t) aggregate THAT column (Postgres prefers the column over
    // the whole-row reference), so the rows arrived as bare numbers and the
    // first live run read Neon as 0 on every date. cross-file-pins sweeps it.
    +        'COALESCE(sum(talk_seconds), 0) AS talk, COALESCE(sum(ring_seconds), 0) AS ring '
    + 'FROM outbound_calls WHERE call_date BETWEEN ?::date AND ?::date '
    + 'AND agent_name IS NOT NULL GROUP BY call_date, agent_name) t');
  st.setString(1, from);
  st.setString(2, to);
  var rs = st.executeQuery();
  var j = rs.next() ? rs.getString('j') : '[]';
  rs.close(); st.close();
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(j ? j.length : 0, 'outbound-source');
  var map = {};
  JSON.parse(j || '[]').forEach(function (row) {
    // A row that is not an agent-day object is a QUERY defect, never data --
    // throw so the run reads FAILED instead of a silent all-zero Neon side.
    if (!row || typeof row !== 'object' || !isIsoDate_(row.d)) {
      throw new Error('outbound_calls aggregate returned an unexpected row shape: '
        + String(JSON.stringify(row)).slice(0, 80));
    }
    var key = row.d + '|' + String(row.a).trim();
    var e = map[key] || (map[key] = { placed: 0, connected: 0, talkSec: 0, ringSec: 0 });
    e.placed += Number(row.n) || 0; e.connected += Number(row.c) || 0;
    e.talkSec += Number(row.talk) || 0; e.ringSec += Number(row.ring) || 0;
  });
  return map;
}

function probeOutboundSourceAgreement() {
  assertAdmin_();
  var props = PropertiesService.getScriptProperties();
  var conn = null;
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (!conn) return logStatusReturn_({ result: 'FAILED (Neon unreachable) -- re-run when it is back' });
    var win = obSrcWindow_(props, obProbeAnchorDate_(conn));
    var label = win.from + '..' + win.to + ' (all departments)';
    var sheetSide = obSrcReadSheet_(openSpreadsheet_(), win.from, win.to);
    if (!sheetSide) return logStatusReturn_({ result: 'FAILED (no "CDR Historical Data" sheet) ' + label });
    var neonMap = obSrcReadNeon_(conn, win.from, win.to);
    var cmp = obSrcCompare_(sheetSide.map, neonMap);
    var s = cmp.stats;

    Logger.log('[outbound-source] window %s; sheet rows %s (unparsed date cells %s); columns: %s',
      label, sheetSide.rows, sheetSide.unparsedDates, JSON.stringify(sheetSide.cols));
    Logger.log('[outbound-source] PLACED: %s agent-days compared, %s match (%s%%); totals sheet %s vs Neon %s (drift %s%%); one-sided %s',
      s.compared, s.matched, Math.round(s.matchShare * 1000) / 10, s.sheetPlaced, s.neonPlaced,
      Math.round(s.totalDrift * 1000) / 10, s.oneSided);
    Logger.log('[outbound-source] INFO duration: sheet leg-duration sum %ss; Neon talk %ss; Neon talk+ring %ss '
      + '(the sheet sums LEG duration, so expect it nearer talk+ring -- never read it as talk time)',
      s.sheetDurSec, s.neonTalkSec, s.neonTalkRingSec);
    Logger.log('[outbound-source] INFO connected: sheet legs >= 20s %s; Neon connected (talk > 0) %s -- different definitions',
      s.sheetOver20, s.neonConnected);
    if (s.gapDates.length) Logger.log('[outbound-source] coverage-gap dates (one side only): %s', JSON.stringify(s.gapDates));
    if (s.worst.length) Logger.log('[outbound-source] largest agent-day differences: %s', JSON.stringify(s.worst));
    if (s.sheetOnly.length) Logger.log('[outbound-source] on the SHEET only: %s', JSON.stringify(s.sheetOnly));
    if (s.neonOnly.length) Logger.log('[outbound-source] in NEON only: %s', JSON.stringify(s.neonOnly));

    var summary = s.compared + ' agent-days, ' + Math.round(s.matchShare * 1000) / 10 + '% match, totals '
      + s.sheetPlaced + ' vs ' + s.neonPlaced;
    if (cmp.verdict === 'CLEAN') {
      if (typeof clearToolParamsAfterCleanRun_ === 'function') {
        clearToolParamsAfterCleanRun_(['OUTBOUND_SOURCE_FROM', 'OUTBOUND_SOURCE_TO'], 'probeOutboundSourceAgreement');
      }
      return logStatusReturn_({ result: 'ok CLEAN placed counts agree (' + summary + ', ' + label
        + ') -- the sheet can serve PLACED per agent-day; durations and connects are NOT interchangeable (see log).',
        stats: s });
    }
    if (cmp.verdict === 'MISMATCH') {
      return logStatusReturn_({ result: 'MISMATCH ' + cmp.reasons.join('; ') + ' (' + summary + ', ' + label
        + ') -- Batch D must read Neon; the log lists the differing agent-days.', stats: s });
    }
    return logStatusReturn_({ result: 'INCONCLUSIVE ' + cmp.reasons.join('; ') + ' (' + label
      + ') -- do not choose a source on this run.', stats: s });
  } catch (e) {
    return logStatusReturn_({ result: 'FAILED ' + (e && e.message ? e.message : e) });
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* closed */ } }
  }
}

// ── My Department outbound view (Batch D, owner plan 2026-10) ───────────────
//
// getDeptOutboundSummary({ department, from, to }) feeds the Inbound |
// Outbound | Both switch on the My Department agent table and its Team
// Outbound side panel. It is the Outbound report's per-agent half, WITHOUT
// the callback queries:
//   - the SAME SQL (outboundAgentsSel_) and the SAME sheet fallback
//     (obAgentsFromGrid_ over the Outbound Calls tab), so the table always
//     reconciles with the Outbound report for the same dept and dates;
//   - the SAME roster attribution and PC-12 scope (outboundShapeReport_ --
//     the dept plus its one-level sub-queues, each agent under one dept);
//   - the SAME gate (outboundResolveRequest_ -> OUTBOUND_VETTING_GATE_), so
//     it releases to managers in the 6c commit and not before.
// Why not the CDR Historical sheet (Batch C): its duration column is LEG
// duration and its "answered" is >= 20 s, so talk time and connects need the
// per-call table whatever the probe says; a CLEAN verdict would only let
// PLACED move, which is not worth a second definition beside the report's.
//
// Cached on the 6 h tier under `deptOutbound:v2:` with the freshness tag and a
// roster hash (DL-5: attribution changes when a roster does). A sheet-served
// or unavailable payload is never cached. No prior-window chips yet.

const DEPT_OUTBOUND_CACHE_KEY_PREFIX = 'deptOutbound:v2:';   // v2: F8 the team obPerDay is null below one credited agent-day

/**
 * PURE. Totals for a list of shaped agent rows, plus the team "per day"
 * pair the inbound ans/day uses (Batch A): placed per AGENT per day, over
 * agents NOT on their dept's team-average exclusion list. `excl` maps
 * dept -> { name: true }.
 */
function deptObTotals_(agents, excl) {
  var t = { agents: 0, obTotal: 0, obConnected: 0, obConnectRate: null, obTalkSec: 0,
            obAttSec: 0, attempts: 0, obUnconnectedBrief: 0, obUnconnectedReal: 0,
            obUnconnectedUnknown: 0, obPerDay: null, obPerDayPlaced: 0, obPerDayAgentDays: 0 };
  (agents || []).forEach(function (a) {
    t.agents++;
    t.obTotal += a.obTotal || 0; t.obConnected += a.obConnected || 0;
    t.obTalkSec += a.obTalkSec || 0; t.attempts += a.attempts || 0;
    t.obUnconnectedBrief += a.obUnconnectedBrief || 0;
    t.obUnconnectedReal += a.obUnconnectedReal || 0;
    t.obUnconnectedUnknown += a.obUnconnectedUnknown || 0;
    var ex = (excl && excl[a.scopeDept]) || {};
    if (!ex[a.agent]) {
      t.obPerDayPlaced += a.obTotal || 0;
      t.obPerDayAgentDays += (a.obDaysCredited != null ? a.obDaysCredited : (a.obDays || 0));   // P7
    }
  });
  t.obPerDayAgentDays = Math.round(t.obPerDayAgentDays * 100) / 100;
  t.obConnectRate = t.obTotal ? Math.round(t.obConnected / t.obTotal * 1000) / 10 : null;
  t.obAttSec = t.obConnected ? Math.round(t.obTalkSec / t.obConnected) : 0;
  t.obPerDay = perCreditedDay_(t.obPerDayPlaced, t.obPerDayAgentDays);   // F8: the per-agent floor (one credited day)
  return t;
}

/** PURE. The client payload from a shaped Outbound report. */
function deptOutboundProject_(scope, shaped, excl) {
  var agents = (shaped.agents || []).map(function (a) {
    var c = {};
    Object.keys(a).forEach(function (k) { c[k] = a[k]; });
    c.excludedFromTeamAvg = !!((excl && excl[a.scopeDept]) || {})[a.agent];
    return c;
  });
  var depts = (scope.scopeDepts && scope.scopeDepts.length) ? scope.scopeDepts : [scope.dept];
  var groups = depts.map(function (d) {
    return { dept: d, totals: deptObTotals_(agents.filter(function (a) { return a.scopeDept === d; }), excl) };
  });
  return {
    meta: {
      department: scope.dept, from: scope.from, to: scope.to, scopeDepts: depts.slice(),
      available: shaped.meta.available !== false,
      fallbackSource: shaped.meta.fallbackSource || null,
      fallbackThrough: shaped.meta.fallbackThrough || null,
      outboundThrough: shaped.meta.outboundThrough || null,   // GCA-2
      coverageStart: shaped.meta.coverageStart || null,
      offRosterAgents: shaped.meta.offRosterAgents || 0,
      briefRingSec: OUTBOUND_BRIEF_RING_SEC_,
      cacheHit: false, computeMs: 0,
    },
    agents: agents,
    totals: deptObTotals_(agents, excl),
    deptGroups: depts.length > 1 ? groups : null,
  };
}

/**
 * EXC-2 (#81 phase 2): which calls My Department's outbound table leaves out.
 * The table groups each agent under ONE in-scope department (the shaper's
 * rule: the first of scopeDepts on the agent's roster), so a day scoped to
 * some departments leaves only the agents grouped under them -- the same
 * figures the inbound table drops for that department. Returns
 * { sql, skip(iso, agent), days } -- sql '' and days [] with no exception day
 * in the window (the query is then exactly what it was).
 */
function deptObExceptions_(scope, deptsByAgent) {
  var out = { sql: '', skip: null, days: [] };
  if (typeof getExceptionDays_ !== 'function' || typeof exceptionIncludeOn_ !== 'function' || exceptionIncludeOn_()) return out;
  var inScope = (scope.scopeDepts && scope.scopeDepts.length) ? scope.scopeDepts : [scope.dept];
  var lit = function (v) { return "'" + String(v).replace(/'/g, "''") + "'"; };
  var allDates = {}, byDate = {};
  var groupOf = null;
  getExceptionDays_().forEach(function (d) {
    if (d.date < scope.from || d.date > scope.to || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) return;
    if (!d.depts.length) { allDates[d.date] = true; out.days.push(d); return; }
    var hit = d.depts.filter(function (x) { return inScope.indexOf(x) !== -1; });
    if (!hit.length) return;
    if (!groupOf) {
      groupOf = {};
      Object.keys(deptsByAgent || {}).forEach(function (name) {
        var homes = deptsByAgent[name] || [];
        for (var s = 0; s < inScope.length; s++) if (homes.indexOf(inScope[s]) !== -1) { groupOf[name] = inScope[s]; break; }
      });
    }
    var names = Object.keys(groupOf).filter(function (n) { return hit.indexOf(groupOf[n]) !== -1; }).sort();
    if (!names.length) return;
    var set = {};
    names.forEach(function (n) { set[n] = true; });
    byDate[d.date] = set;
    out.days.push({ date: d.date, depts: hit, reason: d.reason });
  });
  var alls = Object.keys(allDates).sort();
  if (alls.length) out.sql += ' AND o.call_date NOT IN (' + alls.map(function (x) { return lit(x) + '::date'; }).join(', ') + ')';
  Object.keys(byDate).sort().forEach(function (iso) {
    out.sql += ' AND NOT (o.call_date = ' + lit(iso) + "::date AND COALESCE(trim(o.agent_name), '') IN ("
      + Object.keys(byDate[iso]).sort().map(lit).join(', ') + '))';
  });
  if (out.days.length) out.skip = function (iso, agent) { return !!allDates[iso] || !!(byDate[iso] && byDate[iso][agent]); };
  out.days.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
  return out;
}

/** Neon first (the report's own SQL), the Outbound Calls tab when Neon is down. */
function computeDeptOutbound_(scope) {
  var deptsByAgent = buildDeptsByAgent_();
  var exc = deptObExceptions_(scope, deptsByAgent);   // EXC-2 (#81)
  var conn = null, shaped = null, why = null;   // SIG-8
  try {
    conn = (typeof getDashboardNeonConn_ === 'function') ? getDashboardNeonConn_() : null;
    if (conn) {
      var sql = "SELECT json_build_object('agents', " + outboundAgentsSel_(scope.from, scope.to, exc.sql)
        + ", 'coverageStart', (SELECT MIN(call_date)::text FROM outbound_calls)"
        // GCA-2: the table's newest date, so the cache can tell a payload
        // computed before the day's capture landed.
        + ", 'through', (SELECT MAX(call_date)::text FROM outbound_calls))::text AS j";
      var stmt = conn.createStatement();
      var rs = stmt.executeQuery(sql);
      var json = rs.next() ? rs.getString('j') : null;
      rs.close(); stmt.close();
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'deptOutbound');
      if (json) {
        var parsedOb = JSON.parse(json);
        shaped = outboundShapeReport_(scope, parsedOb, deptsByAgent, null);
        shaped.meta.outboundThrough = (parsedOb && parsedOb.through) || null;   // GCA-2
      }
    }
  } catch (e) {
    Logger.log('computeDeptOutbound_ Neon read failed (falling back to the sheet): '
      + (e && e.message ? e.message : e));
    why = (conn && typeof perCallReadFailed_ === 'function') ? perCallReadFailed_('dept-outbound', e) : null;
    shaped = null;
  } finally {
    if (conn) { try { conn.close(); } catch (ce) { /* closed */ } }
  }
  if (!shaped) {
    var empty = emptyOutboundReport_(scope);
    try {
      var ob = obSheetTailGrid_(OUTBOUND_FALLBACK_SHEET_, OUTBOUND_EXPORT_FALLBACK_COLS_, scope.from);
      if (!ob) { empty.meta.available = false; shaped = empty; }
      else {
        shaped = outboundShapeReport_(scope, { agents: obAgentsFromGrid_(ob.grid, scope.from, scope.to, exc.skip) },
          deptsByAgent, null);
        shaped.meta.fallbackSource = 'sheet';
        shaped.meta.fallbackThrough = ob.through || null;
        if (why) shaped.meta.fallbackReason = why;
      }
    } catch (e2) {
      Logger.log('computeDeptOutbound_ sheet fallback failed: ' + (e2 && e2.message ? e2.message : e2));
      empty.meta.available = false;
      shaped = empty;
    }
  }
  var excl = {};
  ((scope.scopeDepts && scope.scopeDepts.length) ? scope.scopeDepts : [scope.dept]).forEach(function (d) {
    excl[d] = (typeof teamAvgExcludeSet_ === 'function') ? teamAvgExcludeSet_(d) : {};
  });
  var projected = deptOutboundProject_(scope, shaped, excl);
  if (shaped.meta.fallbackReason) projected.meta.fallbackReason = shaped.meta.fallbackReason;   // SIG-8
  // EXC-2: the days left out, named with the departments a scoped one left.
  if (exc.days.length) {
    projected.meta.exceptionDays = exc.days.map(function (d) {
      var scoped = d.depts && d.depts.length && (d.depts.length < ((scope.scopeDepts || []).length || 1));
      return { date: d.date, reason: scoped ? (d.reason ? d.reason + ' — ' : '') + d.depts.join(', ') + ' only' : d.reason };
    });
  }
  return projected;
}

function getDeptOutboundSummary(req) {
  var scope = outboundResolveRequest_(req);           // the 6c gate + validation
  // EXC-2 (#81): an admin's include ask, before the key (the freshness tag carries it).
  if (typeof setExceptionIncludeFromReq_ === 'function') setExceptionIncludeFromReq_(req);
  if (scope.companyView) throw new Error('department is required.');
  assertReportRangeCap_(scope.from, scope.to);        // SEC-1
  var cache = CacheService.getScriptCache();
  var rosterTag = (typeof rosterSetHash_ === 'function') ? rosterSetHash_(scope.scopeDepts) : 'na';
  var key = DEPT_OUTBOUND_CACHE_KEY_PREFIX + scope.dept + ':' + scope.from + ':' + scope.to
    + ':' + reportFreshnessTag_() + ':' + rosterTag;
  var hit = cache.get(key);
  if (hit) {
    try {
      var p = JSON.parse(hit);
      p.meta.cacheHit = true;
      logReportUsage_('deptOutbound', scope.dept, scope.user, true);
      return p;
    } catch (e) { /* recompute */ }
  }
  var t0 = Date.now();
  var out = computeDeptOutbound_(scope);
  out.meta.computeMs = Date.now() - t0;
  if (out.meta.available && !out.meta.fallbackSource) {
    try { cache.put(key, JSON.stringify(out), obCacheTtlFor_(out.meta.outboundThrough)); }   // GCA-2
    catch (e) { Logger.log('deptOutbound cache put failed: %s', e); }
  }
  logReportUsage_('deptOutbound', scope.dept, scope.user, false);
  return out;
}
