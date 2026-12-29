/**
 * Individual & Peer Comparison Report - server-side data.
 *
 * Migration of IndividualReport.js from the legacy DQE Report Apps
 * Script project. Reads DQE Historical Data and produces:
 *   - Per-agent summary stats for the selected date range, vs a
 *     dept "team average" computed across the full roster.
 *   - Monthly trend buckets over a 12-month window for the
 *     volume/efficiency/duration line charts.
 *
 * Public entries (callable via google.script.run):
 *   getIndividualReportInit({ department })
 *     -> { department, agents: [..roster names..], defaultStart, defaultEnd }
 *   getIndividualReport({ department, from, to, agents: [..names..],
 *                         priorFrom?, priorTo?, priorMode? })
 *     -> { meta, dateLabel, trendData, summaryData, teamAvg, deptStats, mode }
 *   sendIndividualReportEmail({ imageBase64, dateLabel })
 *     -> { to }: the active user, or -- with sendToAgent -- the agent the
 *        report is about (irResolveAgentRecipient_)
 * The report's Direct calls section is its own request: getIndividualDirect
 * (IndividualDirect.gs).
 *
 * Authorization: managers limited to the departments they are assigned;
 * admins and all-department managers can pick any that exists (assertDeptAccess_).
 *
 * Calculation notes:
 *   - Per-agent summary % Answered, TTT (sum), and ATT (weighted by
 *     Answered) match the legacy IndividualReport's math. This means
 *     ATT differs from the main dashboard's simple-mean ATT (INV-05);
 *     intentional, matches the report managers are migrating from.
 *     Days with Answered=0 contribute 0 to both the numerator and the
 *     denominator, so unanswered/abandoned days don't drag the ATT
 *     down -- matches the user's "only times the agent actually
 *     spoke with a caller" intent.
 *   - The three COUNT tiles compare with the team per CREDITED day (P8, #94);
 *     the per-agent window figures below stay in the payload.
 *   - Team avg per-agent: teamTotal / activeAgentCount, where
 *     activeAgentCount = count of roster members with ANY call
 *     activity (rung/answered/missed > 0) in the selected range
 *     (INV-27). Zero-call roster members are excluded from BOTH
 *     numerator and denominator so they don't dilute the per-agent
 *     baseline. `TEAM_AVG_EXCLUDES` removes additional configured
 *     names (e.g. managers on the roster who take only a token
 *     number of calls).
 *   - Team % Answered, TTT, ATT: weighted across the whole team's
 *     calls in range (NOT per-agent mean of percentages).
 *
 * Caching: 6 h (REPORT_CACHE_TTL_SECONDS, R24; keys carry reportFreshnessTag_()) per (dept, from, to, sortedAgents) tuple. Best-
 * effort -- large ranges with many agents may exceed CacheService's
 * per-value 100KB limit; on cache-put failure we log + continue.
 */

// Bump when aggregation rules or response shape change so stale
// cached values don't linger. CLAUDE.md INV-30 is the canonical
// current-version list -- keep this constant aligned with that.
//
// v6: optional prior-period comparison (priorFrom/priorTo). When
// supplied, each summary card carries a `priorStats` field so the
// client can render a vs-prior delta badge alongside vs-team-avg
// (Strategic 5 / same-agent YoY).
// v7: per-agent `excludedFromTeamAvg` flag added (Phase E, E4) so
// the client can render an "EXCLUDED" pill on agents listed in
// TEAM_AVG_EXCLUDES[dept]. Pure additive field; no aggregation
// change. Bump to keep response shape consistent across cached
// + fresh requests.
// v8: INV-53 expansion -- input gate relaxed to accept floaters
// (queue-only agents), per-agent matchedViaRoster / matchedViaQueue /
// sourceHomes added, summaryData filtered to drop names that match
// neither path (security against crafted off-dept names). Team-avg
// accumulator unchanged (already gated by rosterSet[agent], so
// floaters were already excluded from the team-avg numerator +
// denominator -- the v7 -> v8 change only widens what can APPEAR in
// summaryData).
// v9: the v8 visibleAgents filter now ALSO gates trendData.datasets
// (it previously applied only to summaryData, so a crafted off-dept
// agent name still received that agent's real 12-month monthly series
// -- the F-1 authorization gap). Bumped so cached responses computed
// with the unfiltered trend invalidate on deploy.
const INDIVIDUAL_CACHE_KEY_PREFIX = 'individual:v16';   // v16: F11 the prevPeriod prior skips this dept's one-department exception days; v15: VS-1 the queue-split verdict is taken on the report window, not the trend span; v14: the vs-prior volume comparison per CREDITED day too -- cards carry priorDays + priorPerDay; v13 (P8): the team comparison per CREDITED day -- cards carry days + perDay, teamAvg carries perDay

function getIndividualReportInit(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  assertManagerOrAdmin_(user);   // A-1: the allowlist, never a role-none check

  const dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);
  // FO-261-5 (cycle 261): the picker's active list honours an ADMIN's "include
  // exception days" switch, as the report body does (PE-2 applies the step to
  // the picker) -- before computeActiveAgentsInRange_ builds its cache key.
  setExceptionIncludeFromReq_(req);

  const roster = getRosterForDepartment_(dept);
  const tz = TZ;
  const now = new Date();
  const fmt = function (d) {
    return Utilities.formatDate(d, tz, 'yyyy-MM-dd');
  };
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  // Optional: when from/to are passed, also return the subset of
  // roster names with any rung/answered/missed activity in range,
  // PLUS the active floaters (queue-only matched). The client picker
  // shows three groups: Active in range / No activity / Floaters --
  // managers can include floaters in their report and the server-side
  // team-avg still excludes them per INV-53.
  let activeAgents = null;
  let activeFloaters = null;
  // Sub-queue Phase 2: a parent dept's children get their OWN picker group, so
  // a parent manager can run the report on a sub-queue's agents. Selecting from
  // a sub-queue group SWITCHES the report's department rather than mixing depts
  // into one run -- the team average is per-dept by design (INV-27), and one
  // average across two teams with different call profiles is the wrong number.
  let subQueueGroups = null;
  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (isIsoDate_(from) && isIsoDate_(to) && from <= to) {
    assertReportRangeCap_(from, to);   // SEC-1: the picker scans the window too
    const active = computeActiveAgentsInRange_(dept, from, to, roster);
    activeAgents   = active.agents;
    activeFloaters = active.floaters;
    subQueueGroups = (typeof computeSubQueuePickerGroups_ === 'function')
      ? computeSubQueuePickerGroups_(dept, from, to, user) : [];   // AC-1: the viewer's reachable sub-queues only
  }

  return {
    department: dept,
    agents: roster.names.slice().sort(),
    defaultStart: fmt(firstOfMonth),
    defaultEnd: fmt(now),
    activeAgents:   activeAgents,
    activeFloaters: activeFloaters,
    subQueueGroups: subQueueGroups,
  };
}

// computeActiveAgentsInRange_ moved to Util.gs.

function getIndividualReport(req) {
  setExceptionIncludeFromReq_(req);   // #81: an ADMIN's "include exception days" (else off) -- before any cache key
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  assertManagerOrAdmin_(user);   // A-1: the allowlist, never a role-none check

  const dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) {
    throw new Error('from/to must be YYYY-MM-DD.');
  }
  if (from > to) throw new Error('from must be on or before to.');
  assertReportRangeCap_(from, to);   // SEC-1

  // Optional prior-period for same-agent YoY / vs-self comparison.
  // Both dates required if either is supplied; absent = no
  // comparison (legacy behavior, no `priorStats` field in output).
  let priorFrom = String((req && req.priorFrom) || '').trim();
  let priorTo   = String((req && req.priorTo)   || '').trim();
  // R8-D3: `priorMode: 'prevPeriod'` resolves the immediately-preceding
  // same-length window SERVER-side via the canonical computePriorWindow_
  // (INV-28) instead of trusting a client-resolved copy of the math --
  // the client copy drifted once already (R8-5: a DST-spanning duration
  // floor'd one day short). YoY / custom priors stay explicit-date params
  // (YoY is pure year-minus-one date construction, DST-immune). Explicit
  // dates win if both are somehow supplied.
  if (!priorFrom && !priorTo && req && req.priorMode === 'prevPeriod'
      && typeof computePriorWindow_ === 'function') {
    const pw = computePriorWindow_(from, to, dept);   // F11
    priorFrom = pw.from;
    priorTo   = pw.to;
  }
  if (priorFrom || priorTo) {
    if (!isIsoDate_(priorFrom) || !isIsoDate_(priorTo)) {
      throw new Error('priorFrom/priorTo must be YYYY-MM-DD.');
    }
    if (priorFrom > priorTo) {
      throw new Error('priorFrom must be on or before priorTo.');
    }
    assertReportRangeCap_(priorFrom, priorTo, null, 'Prior range');   // SEC-1
    assertReportSpanCap_(from, to, priorFrom, priorTo);              // DL-4
  }

  const rawAgents = (req && req.agents) || [];
  if (!Array.isArray(rawAgents) || rawAgents.length === 0) {
    throw new Error('Select at least one agent.');
  }
  // Trim + dedupe. Phase D+1 (INV-53 expansion): roster-membership is
  // NO LONGER the security gate at this layer -- floaters can be
  // selected for the report too. Off-dept names that match neither
  // the roster nor the dept's queue extensions are silently dropped
  // by computeIndividualReport_'s row scan (security preserved: a
  // crafted name from a different dept that never touched this
  // dept's queue produces no rows + falls out of summaryData).
  const roster = getRosterForDepartment_(dept);
  const seen = {};
  const selectedAgents = [];
  for (let i = 0; i < rawAgents.length; i++) {
    const n = String(rawAgents[i] || '').trim();
    if (!n || seen[n]) continue;
    seen[n] = true;
    selectedAgents.push(n);
  }
  if (selectedAgents.length === 0) {
    throw new Error('No selected agent provided.');
  }
  // MD5 hash of the agent list keeps the cache key length-bounded
  // (CacheService rejects keys > 250 chars; raw join blows past
  // that on big rosters like Sales). Order-insensitive by design.
  const agentsKey = hashAgents_(selectedAgents);
  const priorKey = (priorFrom && priorTo) ? (priorFrom + '..' + priorTo) : 'none';

  const cache = CacheService.getScriptCache();
  // CORE-3: suffix the key with the active DQE read source so a
  // DQE_READ_SOURCE flip can't serve a payload computed from the other source
  // for the TTL (the summary:/latestDate: pattern -- IR was previously
  // unsuffixed, an undocumented gap).
  const dqeReadSrc = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  // Adoption round: + the queue-split scope (S2-0 cross-mode cache rule).
  const qsScopeKey = (typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off';
  const cacheKey = INDIVIDUAL_CACHE_KEY_PREFIX + ':'
                 + dept + ':' + from + ':' + to + ':' + agentsKey + ':' + priorKey
                 + ':' + dqeReadSrc + ':' + qsScopeKey + ':' + reportFreshnessTag_()
                 + ':' + answerRateCacheTag_()   // DD-2: the rate formula is a cache dimension
                 // DL-5: the roster joins the key (D-7's rule) -- the team average
                 // and the INV-53 floater split both follow it, and the freshness
                 // tag does not move on a roster edit.
                 + ':' + rosterSetHash_([dept]);
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      parsed.meta.cacheHit = true;
      logReportUsage_('individual', dept, user, true);
      return parsed;
    } catch (e) { /* recompute */ }
  }

  const t0 = Date.now();
  const data = computeIndividualReport_(dept, from, to, selectedAgents, roster,
                                        priorFrom, priorTo);
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;

  if (data.meta && data.meta.sourceUnavailable) {
    // R8-C1: an outage-empty shape (Neon unreachable + no sheet) must not
    // pin under the :neon key -- skip the put so the next request retries.
    Logger.log('IndividualReport: source unavailable -- skipping cache put.');
  } else if (typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_()) {
    // DATA-2 (broad-scan 2026-09-23; R8-C4's sibling): the Dept Config read
    // ERRORED, so TEAM_AVG_EXCLUDES (and the queue ext overrides) fell back to
    // the constants -- serve the report, never pin that team average for 6 h.
    Logger.log('IndividualReport: Dept Config read errored -- skipping cache put.');
  } else {
    try {
      cache.put(cacheKey, JSON.stringify(data), REPORT_CACHE_TTL_SECONDS);
    } catch (e) {
      // Big ranges with many agents may exceed cache size; harmless.
      Logger.log('IndividualReport cache put failed: %s', e);
    }
  }

  logReportUsage_('individual', dept, user, false);
  return data;
}

/**
 * Computes the individual/comparison report. Pure (no caching).
 *
 * Trend window:
 *   - If selected range > 366 days OR equals a single full calendar
 *     year (Jan 1 to Dec 31), use the range as the trend window.
 *   - Otherwise, trend = first-of-month(end - 12 months) ... end.
 *   Matches legacy IndividualReport behavior.
 */
function computeIndividualReport_(dept, from, to, selectedAgents, roster,
                                  priorFrom, priorTo) {
  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;
  const selectedSet = {};
  for (let i = 0; i < selectedAgents.length; i++) selectedSet[selectedAgents[i]] = true;
  const hasPrior = !!(priorFrom && priorTo);

  // ISO -> Date (noon to avoid DST edges).
  const parseIso_ = function (iso) {
    const p = iso.split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);
  };
  const startDate = parseIso_(from);
  const endDate   = parseIso_(to);

  // Trend window resolution (INV-29; shared helper in Util.gs keeps the
  // IR/PR/Insights/QCD 12-month trend axes aligned).
  const trendStartDate = computeTrendStartDate_(startDate, endDate);
  const trendStartIso = Utilities.formatDate(trendStartDate, TZ, 'yyyy-MM-dd');
  const trendEndIso   = to;
  const masterMonthKeys = generateMonthList_(trendStartDate, endDate);

  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
  // F-35: hard-require the DQE sheet only when it IS the read source. With
  // DQE_READ_SOURCE=neon the sheet may be trimmed/archived -- the old
  // unconditional check served the EMPTY report despite dqe_history being
  // fully populated (so the sheet could never actually be retired). If the
  // Neon read then fails or returns nothing, the sheet-fallback block below
  // returns the empty report rather than crashing on the missing sheet.
  const dqeSource = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const neonCapable = (dqeSource === 'neon' && typeof neonFetchDqeRows_ === 'function');
  const lastRow = sheet ? sheet.getLastRow() : 0;
  if (!neonCapable) {
    if (!sheet) {
      throw new Error('Sheet "' + SHEETS.HISTORICAL + '" not found.');
    }
    if (lastRow < 2) {
      return emptyIndividualReport_(dept, from, to, selectedAgents, masterMonthKeys);
    }
  }
  const ssTZ = ss.getSpreadsheetTimeZone();

  // F1 cutover #4 (Individual Report): source the rows for the UNION of
  // the windows this report scans -- user [from,to], 12-mo trend
  // [trendStartIso, to], and (optional) prior [priorFrom, priorTo] -- from
  // Neon when DQE_READ_SOURCE=neon, else the sheet. Both produce the same
  // normalized `srcRows`, so the aggregation loop below is source-agnostic.
  // Default 'sheet' is byte-identical to pre-cutover (individual-report.test.js
  // guards it). deptQueueExts (floater match set) needs ALL history on its
  // derived path, so the Neon path reads a cheap cols-A..D slice for the
  // unchanged getDeptQueueExts_ while the windowed rows come from Neon.
  let fetchFrom = trendStartIso;                       // trend start <= from <= to
  if (hasPrior && priorFrom < fetchFrom) fetchFrom = priorFrom;
  let fetchTo = to;
  if (hasPrior && priorTo > fetchTo) fetchTo = priorTo;
  let srcRows = null;
  let deptQueueExts;
  let effectiveSource = 'sheet';
  const _tRead = Date.now();
  if (neonCapable) {
    // R24 (perf): the aggregation below only ever reads rows for the SELECTED
    // agents (cards/trend) and the dept ROSTER (team average, INV-27) -- a
    // selected floater is in the selection by definition -- so filter the
    // 12-month fetch to that union instead of pulling every dept's year.
    const wantAgents = {};
    roster.names.forEach(function (n) { wantAgents[n] = true; });
    selectedAgents.forEach(function (n) { wantAgents[n] = true; });
    srcRows = neonFetchDqeRows_(fetchFrom, fetchTo, { agents: Object.keys(wantAgents) });
    if (neonDqeRowsUsable_(srcRows)) {   // LM2: reachable-empty is trusted; only unreachable falls back
      deptQueueExts = deptQueueExtsForNeonReader_(dept, rosterSet, sheet, lastRow).exts;
      effectiveSource = 'neon';
    } else {
      srcRows = null;
      Logger.log('computeIndividualReport_: neon returned no rows; falling back to sheet.');
    }
  }
  if (srcRows === null) {
    if (!sheet || lastRow < 2) {   // F-35: neon empty AND no sheet to fall back to
      const e = emptyIndividualReport_(dept, from, to, selectedAgents, masterMonthKeys);
      // R8-C1: on the neon path this corner means the source was
      // UNREACHABLE (a reachable-empty read is trusted upstream, LM2) and
      // there is no sheet -- an OUTAGE shape, not a real "no data". Mark
      // it so the caller skips the cache put (the Inbound/Direct
      // unavailable-not-cached discipline); otherwise a transient Neon
      // blip on a trimmed sheet pins an indistinguishable-from-real empty
      // report for every viewer of this tuple for the 6 h TTL.
      if (neonCapable) e.meta.sourceUnavailable = true;
      return e;
    }
    // R41: the ext derivation needs ALL history (getDeptQueueExts_ docstring),
    // so it reads its own whole-sheet cols-A..D slice.
    deptQueueExts = deptQueueExtsFromSheet_(dept, rosterSet, sheet, lastRow).exts;
    // DATA-5 follow-on (Batch 10): the windowed rows come from the DAL's
    // memoized sheet primitive (the bounded span + per-row date filter live
    // there), not a private span read -- CacheWarm and the Insights-format
    // digests run this once per DEPT over one window in a single execution,
    // and each dept re-read identical bytes. Same row fields (a superset),
    // shallow-copied per caller, so the in-place narrowing below stays per-dept.
    srcRows = sheetFetchDqeRows_(fetchFrom, fetchTo);
  }
  if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('computeIndividualReport_:' + dept, effectiveSource, _tRead, srcRows.length);

  // Queue-split adoption (Phase 4): narrow BEFORE the aggregation loops so the
  // per-agent cards, the monthly trend, the prior window and the team average
  // all inherit one definition (the S2-0/B-1 fail-open rules live in the
  // shared helper; off = rows untouched, payload byte-identical).
  // #81: exception days leave every figure (cards, trend, prior, team avg).
  const excInfo = applyExceptionDays_(srcRows, dept, { assessAgents: roster.names });
  // VS-1 (broad-scan 2026-11-24, scan F2): the B-1 verdict belongs to the window this
  // surface SHOWS, not the whole fetch -- the fetch reaches back to the
  // 12-month trend start, whose old queue names otherwise "matched" and
  // narrowed a renamed queue's current window to zero (NUM-4's rule).
  // QSV-2 (cycle 262, scan F8): each window this report shows takes its OWN
  // verdict -- the selected window, the prior window, and (rows in neither)
  // each trend month -- so a raw queue name that changed inside the 12 months
  // no longer narrows every earlier month to zero. The fetch holds every
  // roster row of fetchFrom..fetchTo (evidenceSpan, QSV-1).
  const qsWindows = [{ from: from, to: to }];
  if (hasPrior) qsWindows.push({ from: priorFrom, to: priorTo });
  const qsInfo = applyQueueSplitToRows_(srcRows, dept, {
    assessAgents: roster.names, verdictWindows: qsWindows,
    evidenceSpan: { from: fetchFrom, to: fetchTo } });

  // Aggregators.
  // aggregatedStats[agent][monthKey] = { rung, missed, answered, ttt, attTotal }
  //   attTotal = sum of (ATT_for_that_day * answered_that_day) so the
  //   monthly weighted ATT is attTotal / answered.
  // summaryStats[agent] = same shape, over the user's selected range.
  // teamTotal = same shape, over the user's selected range, across
  //   the full dept roster.
  const aggregatedStats = {};
  const summaryStats = {};
  // Per-agent stats for the optional prior window. Same shape as
  // summaryStats. Only populated when hasPrior; surfaced in the
  // response as `priorStats` on each summary card.
  const priorSummaryStats = {};
  selectedAgents.forEach(function (a) {
    aggregatedStats[a]    = {};
    summaryStats[a]       = { rung: 0, missed: 0, answered: 0, ttt: 0, attTotal: 0 };
    priorSummaryStats[a]  = { rung: 0, missed: 0, answered: 0, ttt: 0, attTotal: 0 };
  });
  const teamTotal = { rung: 0, missed: 0, answered: 0, ttt: 0, attTotal: 0 };
  const deptTotal = { rung: 0, missed: 0, answered: 0 };   // D-2: whole-roster totals (INV-26 R18)
  const activeDaySet  = {};   // ISO day -> true; for dept "per day" stats
  // Track which roster agents actually had ANY activity in range,
  // so the team-avg denominator only counts agents who took calls
  // (zero-call roster members shouldn't drag the average down).
  const activeAgentSet = {};
  // P8 (#94): the days each agent had ANY call on in the user range -- the
  // divisor of the per-day team comparison, credited by partial-day marks.
  // Team members (roster, not excluded) and every selected agent.
  const daysByAgent = {};
  // ...and the same for each selected agent's PRIOR window, so an agent's own
  // vs-prior volume is compared per credited day as well (owner 2026-11-16).
  const priorDaysByAgent = {};

  // Per-dept exclusion list for managers / others who are on the
  // roster but shouldn't factor into the team average. Resolved at
  // request time so config edits take effect on next request (after
  // cache TTL).
  const excludedAgents = {};
  // Effective exclude list (Dept Config sheet overriding the
  // TEAM_AVG_EXCLUDES constant; see DeptConfig.gs).
  const excludeList = getTeamAvgExcludes_(dept);
  for (let i = 0; i < excludeList.length; i++) excludedAgents[excludeList[i]] = true;

  // Floater detection (Phase D+1 / INV-53 expansion). Build the dept's
  // queue extension set once; per-agent matchedViaRoster + matchedViaQueue
  // flags drive the summaryData QUEUE chip rendering. Floaters
  // (matchedViaQueue && !matchedViaRoster) appear in summaryData /
  // trend charts but are EXCLUDED from the team-avg accumulator
  // below by the existing `rosterSet[agent]` gate (same rule
  // Data.gs::computeSummary_ enforces for My Department).
  // deptQueueExts was computed source-aware above; used below for floater
  // detection on selected non-roster agents.
  // matchedViaRoster is true for any selected agent who's on the
  // dept roster, regardless of whether they have rows in range --
  // so a manager who picks a zero-activity roster member still
  // sees their card. matchedViaQueue is populated lazily as we
  // observe queue-overlap rows.
  const agentMatchedViaRoster = {};
  const agentMatchedViaQueue  = {};
  for (let i = 0; i < selectedAgents.length; i++) {
    const a = selectedAgents[i];
    if (rosterSet[a]) agentMatchedViaRoster[a] = true;
  }

  for (let i = 0; i < srcRows.length; i++) {
    const row = srcRows[i];

    const dateIso = row.dateIso;
    if (!dateIso) continue;
    const agent = row.agent;
    if (!agent) continue;
    // Skip queue-sentinel rows (queue-only abandoned events; not an agent).
    if (/^A_Q_/.test(agent) || agent === 'Backup CSR') continue;

    const inUserRange   = (dateIso >= from && dateIso <= to);
    const inTrendRange  = (dateIso >= trendStartIso && dateIso <= trendEndIso);
    const inPriorRange  = hasPrior
      ? (dateIso >= priorFrom && dateIso <= priorTo) : false;

    // Fast-path: row touches no window we care about.
    if (!inUserRange && !inTrendRange && !inPriorRange) continue;

    // Tag floaters: a selected agent NOT on the roster gets
    // matchedViaQueue=true if any of their rows' col-D extensions
    // overlap the dept's queue set. Only relevant for non-roster
    // selections (roster flag was pre-populated above).
    if (selectedSet[agent] && !rosterSet[agent] && !agentMatchedViaQueue[agent]) {
      const rowExts = parseExtensions_(row.queueExt);
      for (let j = 0; j < rowExts.length; j++) {
        if (deptQueueExts[rowExts[j]]) { agentMatchedViaQueue[agent] = true; break; }
      }
    }

    const rung     = row.totalRung;
    const missed   = row.totalMissed;
    const answered = row.totalAnswered;
    const tttSec   = row.tttSec;
    const attAvg   = row.attSec;
    // attTotal = ATT * Answered. Days with answered=0 contribute 0,
    // so unanswered/abandoned days don't drag down the weighted ATT.
    const attTotal = answered > 0 ? attAvg * answered : 0;

    // D-2 (broad-scan 2026-09-17, INV-26 R18 scope): TWO dept accumulators.
    // `deptTotal` is EVERY roster agent -- it feeds the dept per-day stats and
    // each card's share-of-dept, which are dept TOTALS and RATES and keep the
    // excluded manager's volume. `teamTotal` drops the TEAM_AVG_EXCLUDES agents
    // and feeds ONLY the per-agent team-average benchmark. One accumulator
    // used to feed all three, so IR's dept total disagreed with Insights'
    // teamStats for the same window and the cards' shares summed past 100%.
    // DD-3: a day is ACTIVE only when some roster agent had a call event on it
    // (the same gate as activeAgentSet) -- a 0/0/0 row must not add a day to
    // the per-day denominator.
    if (inUserRange && rosterSet[agent]) {
      const hadActivity = rung > 0 || answered > 0 || missed > 0;
      deptTotal.rung     += rung;
      deptTotal.missed   += missed;
      deptTotal.answered += answered;
      if (hadActivity) activeDaySet[dateIso] = true;
      if (!excludedAgents[agent]) {
        teamTotal.rung     += rung;
        teamTotal.missed   += missed;
        teamTotal.answered += answered;
        teamTotal.ttt      += tttSec;
        teamTotal.attTotal += attTotal;
        if (hadActivity) activeAgentSet[agent] = true;
      }
    }
    // P8: a day counts for an agent when they had a call event on it (the
    // same gate as activeAgentSet / computeSummary_'s `days`).
    if (inUserRange && (rosterSet[agent] || selectedSet[agent])
        && (rung > 0 || answered > 0 || missed > 0)) {
      (daysByAgent[agent] || (daysByAgent[agent] = {}))[dateIso] = true;
    }

    // Per-selected-agent.
    if (selectedSet[agent]) {
      if (inTrendRange) {
        const monthKey = dateIso.slice(0, 7);   // "YYYY-MM"
        let bucket = aggregatedStats[agent][monthKey];
        if (!bucket) {
          bucket = { rung: 0, missed: 0, answered: 0, ttt: 0, attTotal: 0 };
          aggregatedStats[agent][monthKey] = bucket;
        }
        bucket.rung     += rung;
        bucket.missed   += missed;
        bucket.answered += answered;
        bucket.ttt      += tttSec;
        bucket.attTotal += attTotal;
      }
      if (inUserRange) {
        const s = summaryStats[agent];
        s.rung     += rung;
        s.missed   += missed;
        s.answered += answered;
        s.ttt      += tttSec;
        s.attTotal += attTotal;
      // F-32: when a CUSTOM prior window overlaps the current range, an
      // overlap day counts toward the CURRENT window only (else-if) --
      // matching the Performance/Insights semantics (F12) so identical
      // inputs no longer produce a different prior baseline here (IR
      // previously double-counted overlap days into BOTH windows).
      } else if (inPriorRange) {
        if (rung > 0 || answered > 0 || missed > 0) {
          (priorDaysByAgent[agent] || (priorDaysByAgent[agent] = {}))[dateIso] = true;
        }
        const p = priorSummaryStats[agent];
        p.rung     += rung;
        p.missed   += missed;
        p.answered += answered;
        p.ttt      += tttSec;
        p.attTotal += attTotal;
      }
    }
  }

  // Team average (per-agent simple mean across active, non-excluded
  // roster members), with weighted % / TTT / ATT computed across
  // those agents' calls. activeAgentCount is the denominator; if
  // every roster member was inactive or excluded, fall back to 1 to
  // avoid divide-by-zero (totals will be 0 anyway).
  const activeAgentCount = Math.max(1, Object.keys(activeAgentSet).length);
  // P8 (#94, owner 2026-11-13): the VOLUME comparison is per CREDITED day,
  // not per window. A window total compared an agent who was out for a week
  // (or on a marked part day) with teammates who were not; per day worked
  // compares pace with pace. Team agent-days = the credited days of every
  // active, non-excluded roster agent -- My Department's ans/day basis.
  let teamAgentDays = 0;
  Object.keys(activeAgentSet).forEach(function (a) {
    teamAgentDays += agentDaysBlock_(a, daysByAgent[a]).credited;
  });
  teamAgentDays = Math.round(teamAgentDays * 100) / 100;
  const teamPerDay = function (n) {
    return teamAgentDays >= PARTIAL_DAY_MIN_CREDITED_ ? Math.round((n / teamAgentDays) * 100) / 100 : null;
  };
  const teamAvg = {
    rung:     Math.round(teamTotal.rung     / activeAgentCount),
    missed:   Math.round(teamTotal.missed   / activeAgentCount),
    answered: Math.round(teamTotal.answered / activeAgentCount),
    pctAnswered: answerRatePct_(teamTotal.answered, teamTotal.missed, teamTotal.rung),   // DD-2
    tttPerCall:  teamTotal.answered > 0 ? (teamTotal.ttt       / teamTotal.answered)     : 0,
    att:         teamTotal.answered > 0 ? (teamTotal.attTotal  / teamTotal.answered)     : 0,
    // P8: per credited agent-day (2 dp; null with under one credited day).
    agentDays:      teamAgentDays,
    rungPerDay:     teamPerDay(teamTotal.rung),
    missedPerDay:   teamPerDay(teamTotal.missed),
    answeredPerDay: teamPerDay(teamTotal.answered),
  };

  const teamAvgOut = {
    rung:     teamAvg.rung,
    missed:   teamAvg.missed,
    answered: teamAvg.answered,
    pct:      teamAvg.pctAnswered.toFixed(1) + '%',
    ttt:      formatSecondsHms_(teamAvg.tttPerCall),
    att:      formatSecondsHms_(teamAvg.att),
    raw: {
      rung:        teamAvg.rung,
      missed:      teamAvg.missed,
      answered:    teamAvg.answered,
      pctAnswered: teamAvg.pctAnswered,
      ttt:         teamAvg.tttPerCall,
      att:         teamAvg.att,
    },
    // P8: what the volume tiles compare against -- calls per credited
    // agent-day. The per-agent window figures above stay for the record.
    perDay: {
      rung: teamAvg.rungPerDay, missed: teamAvg.missedPerDay, answered: teamAvg.answeredPerDay,
      agentDays: teamAvg.agentDays,
    },
  };

  // Dept per-day stats (denominator = days with any activity). D-2: over the
  // WHOLE roster (deptTotal), never the excluded-manager basis -- INV-26 R18.
  const dayCount = Object.keys(activeDaySet).length || 1;
  const deptStats = {
    dailyRung:     (deptTotal.rung     / dayCount).toFixed(1),
    dailyMissed:   (deptTotal.missed   / dayCount).toFixed(1),
    dailyAnswered: (deptTotal.answered / dayCount).toFixed(1),
    ansPct:        answerRatePct_(deptTotal.answered, deptTotal.missed, deptTotal.rung).toFixed(1) + '%',   // DD-2
    // CLN-4: the DEPARTMENT's active days (any roster agent took a call), the
    // per-day denominator above -- not computeSummary_'s per-AGENT `daysActive`.
    deptActiveDays: dayCount,
  };

  // Phase D+1 / INV-53: filter out selected names that match neither
  // the roster nor the dept's queue overlap BEFORE building any output
  // (trend datasets AND summary cards). A crafted off-dept name has no
  // card, and it must not get a trend series either -- the row scan
  // covers every dept's rows, so an unfiltered trend dataset would leak
  // another dept's per-agent monthly metrics to any manager who typed
  // the name (the F-1 authorization gap). Roster members ALWAYS pass
  // since agentMatchedViaRoster was pre-populated.
  const visibleAgents = selectedAgents.filter(function (a) {
    return agentMatchedViaRoster[a] || agentMatchedViaQueue[a];
  });

  // Trend chart data: labels + per-agent monthly buckets.
  const chartLabels = masterMonthKeys.map(function (m) {
    const parts = m.split('-');
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
    return Utilities.formatDate(d, TZ, 'MMM, yy');
  });
  const chartDatasets = {};
  visibleAgents.forEach(function (agent) {
    chartDatasets[agent] = masterMonthKeys.map(function (m) {
      const b = aggregatedStats[agent][m] || { rung: 0, missed: 0, answered: 0, ttt: 0, attTotal: 0 };
      const pct = answerRatePct_(b.answered, b.missed, b.rung);   // DD-2
      const att = b.answered > 0 ? (b.attTotal / b.answered) : 0;
      return {
        rung: b.rung, missed: b.missed, answered: b.answered,
        pct: pct, att: att,
      };
    });
  });

  // Per-agent summary cards. Includes:
  //   share -- agent's portion of the dept's volume on each metric
  //   insights -- rules-based notable comparisons vs team avg
  //   priorStats / priorRaw -- same-agent prior-window stats when
  //     hasPrior; the client renders a vs-prior delta badge.
  //   matchedViaRoster / matchedViaQueue / sourceHomes -- INV-53
  //     floater-awareness fields. Floaters render with the QUEUE
  //     chip and are EXCLUDED from teamTotal (gated above by the
  //     existing rosterSet[agent] check).
  // visibleAgents (the INV-53 roster/queue filter) is computed above,
  // before the trend datasets, so BOTH output paths share it.
  // Build sourceHomes for any floaters so the QUEUE chip can show
  // their other-dept home list. Lazy; only runs if floaters exist.
  let irDeptsByAgent = null;
  for (let i = 0; i < visibleAgents.length; i++) {
    if (agentMatchedViaQueue[visibleAgents[i]] && !agentMatchedViaRoster[visibleAgents[i]]) {
      irDeptsByAgent = buildDeptsByAgent_();
      break;
    }
  }
  const summaryData = visibleAgents.map(function (agent) {
    const s = summaryStats[agent];
    const agPct = answerRatePct_(s.answered, s.missed, s.rung);   // DD-2
    const agTtt = s.answered > 0 ? s.ttt      / s.answered : 0;
    const agAtt = s.answered > 0 ? s.attTotal / s.answered : 0;
    // D-2: share of the WHOLE dept's volume (deptTotal), so the roster's shares
    // sum to 100% and the excluded manager's own card is a share of the dept,
    // not of the dept-minus-self.
    const share = {
      rung:     deptTotal.rung     > 0 ? (s.rung     / deptTotal.rung)     * 100 : 0,
      answered: deptTotal.answered > 0 ? (s.answered / deptTotal.answered) * 100 : 0,
      missed:   deptTotal.missed   > 0 ? (s.missed   / deptTotal.missed)   * 100 : 0,
    };
    // P8 (#94): this agent's days and their figures per credited day (2 dp;
    // null under one credited day -- a pace over a fraction of a day is noise).
    const days = agentDaysBlock_(agent, daysByAgent[agent]);
    const agPerDay = function (n) {
      return days.credited >= PARTIAL_DAY_MIN_CREDITED_ ? Math.round((n / days.credited) * 100) / 100 : null;
    };
    const perDay = { rung: agPerDay(s.rung), missed: agPerDay(s.missed), answered: agPerDay(s.answered) };
    const agentRaw = {
      rung: s.rung, missed: s.missed, answered: s.answered,
      pct: agPct, ttt: agTtt, att: agAtt,
      rungPerDay: perDay.rung, missedPerDay: perDay.missed,
    };

    let priorStats = null;
    let priorRaw   = null;
    let priorDays = null;
    let priorPerDay = null;
    if (hasPrior) {
      const p = priorSummaryStats[agent];
      // The prior window's own days and per-credited-day figures: what the
      // vs-prior row on a count tile compares (null under one credited day).
      priorDays = agentDaysBlock_(agent, priorDaysByAgent[agent]);
      const pPerDay = function (n) {
        return priorDays.credited >= PARTIAL_DAY_MIN_CREDITED_ ? Math.round((n / priorDays.credited) * 100) / 100 : null;
      };
      priorPerDay = { rung: pPerDay(p.rung), missed: pPerDay(p.missed), answered: pPerDay(p.answered) };
      const pPct = answerRatePct_(p.answered, p.missed, p.rung);   // DD-2
      const pTtt = p.answered > 0 ? p.ttt      / p.answered : 0;
      const pAtt = p.answered > 0 ? p.attTotal / p.answered : 0;
      priorStats = {
        rung:     p.rung,
        missed:   p.missed,
        answered: p.answered,
        pct:      pPct.toFixed(1) + '%',
        ttt:      formatSecondsHms_(pTtt),
        att:      formatSecondsHms_(pAtt),
      };
      priorRaw = {
        rung: p.rung, missed: p.missed, answered: p.answered,
        pct: pPct, ttt: pTtt, att: pAtt,
      };
    }

    const matchedViaRoster = !!agentMatchedViaRoster[agent];
    const matchedViaQueue  = !!agentMatchedViaQueue[agent];
    const sourceHomes = (matchedViaQueue && !matchedViaRoster && irDeptsByAgent)
      ? (irDeptsByAgent[agent] || [])
      : [];
    return {
      name: agent,
      // excludedFromTeamAvg (E4, Phase E): true when this agent
      // appears in TEAM_AVG_EXCLUDES[dept] -- per INV-26, those
      // agents are subtracted from BOTH numerator and denominator
      // of the team-avg. Client renders an "EXCLUDED" pill on the
      // agent's row so the exclusion is visible to managers reading
      // the report.
      excludedFromTeamAvg: !!excludedAgents[agent],
      // INV-53 floater-awareness fields. matchedViaRoster=true for
      // roster members; matchedViaQueue=true for agents whose rows
      // had queue-overlap with this dept's queue extensions. Floaters
      // (queue-only) render with the QUEUE chip + sourceHomes suffix.
      matchedViaRoster: matchedViaRoster,
      matchedViaQueue:  matchedViaQueue,
      sourceHomes:      sourceHomes,
      stats: {
        rung:     s.rung,
        missed:   s.missed,
        answered: s.answered,
        pct:      agPct.toFixed(1) + '%',
        ttt:      formatSecondsHms_(agTtt),
        att:      formatSecondsHms_(agAtt),
      },
      raw: agentRaw,
      days: days,       // P8: { active, credited, partial, marks? }
      perDay: perDay,   // P8: { rung, missed, answered } per credited day
      share: {
        rung:     share.rung.toFixed(1)     + '%',
        answered: share.answered.toFixed(1) + '%',
        missed:   share.missed.toFixed(1)   + '%',
        rawRung:     share.rung,
        rawAnswered: share.answered,
        rawMissed:   share.missed,
      },
      insights: buildAgentInsights_(agentRaw, teamAvg),
      priorStats: priorStats,
      priorRaw:   priorRaw,
      priorDays:   priorDays,     // { active, credited, partial, marks? } | null (no comparison)
      priorPerDay: priorPerDay,   // { rung, missed, answered } per credited day | null
    };
  });

  // Human-readable date label like "Jan 5, 2026 - Jan 18, 2026".
  const dateLabel = Utilities.formatDate(startDate, TZ, 'MMM d, yyyy')
                  + ' - '
                  + Utilities.formatDate(endDate,   TZ, 'MMM d, yyyy');
  let priorDateLabel = null;
  if (hasPrior) {
    const priorStart = parseIso_(priorFrom);
    const priorEnd   = parseIso_(priorTo);
    priorDateLabel = Utilities.formatDate(priorStart, TZ, 'MMM d, yyyy')
                   + ' - '
                   + Utilities.formatDate(priorEnd,   TZ, 'MMM d, yyyy');
  }

  return {
    meta: {
      department: dept,
      from: from, to: to,
      exceptionDays: exceptionDaysMeta_(excInfo, from, to).length ? exceptionDaysMeta_(excInfo, from, to) : undefined,   // #81
      // QSV-5: { prior, months } when the narrowed selected window sits beside
      // an all-queue prior window or trend months; absent otherwise.
      queueSplitAllQueue: qsMixedBasis_(qsInfo) || undefined,
      priorFrom: hasPrior ? priorFrom : null,
      priorTo:   hasPrior ? priorTo   : null,
      // F-32 follow-up (v11): a CUSTOM prior window can overlap the
      // current range; overlap days count toward the CURRENT window only
      // (else-if in the row scan), so the prior baseline omits them.
      // Surfaced client-side as the same inline "Windows overlap" caveat
      // Insights carries (F12). The auto modes (YoY / immediately-
      // preceding) can never overlap, so a bare intersection test is
      // exactly the custom-overlap signal.
      priorOverlap: !!(hasPrior && priorFrom <= to && from <= priorTo),
      trendStart: trendStartIso,
      trendEnd:   trendEndIso,
      agents: selectedAgents,
      // The agent's registered work address, when exactly ONE agent is on
      // screen -- lets the "Email to agent…" item skip asking for an address
      // it already knows. Disclosure is bounded by the report's own gate:
      // the caller is already entitled to this dept's agent-level data. Never
      // populated for a multi-agent comparison (no single subject to send to)
      // and '' when the agent has no Access Control row -- the client then
      // asks for one, and the server still re-resolves + re-authorizes it.
      agentEmail: (selectedAgents.length === 1 && typeof irRegisteredAgentEmail_ === 'function')
        ? irRegisteredAgentEmail_(dept, selectedAgents[0]) : '',
      mode: selectedAgents.length > 1 ? 'comparison' : 'individual',
      rosterSize: roster.names.length,
      activeAgentCount: activeAgentCount,
      excludedAgents: excludeList,
      generatedAt: new Date().toISOString(),
    },
    dateLabel: dateLabel,
    priorDateLabel: priorDateLabel,
    trendData: { labels: chartLabels, datasets: chartDatasets },
    summaryData: summaryData,
    teamAvg: teamAvgOut,
    deptStats: deptStats,
    mode: selectedAgents.length > 1 ? 'comparison' : 'individual',
  };
}

function emptyIndividualReport_(dept, from, to, selectedAgents, masterMonthKeys) {
  // Empty-shape excludedFromTeamAvg lookup (E4): even when there's no
  // data, we surface the flag so the badge renders consistently --
  // useful when a manager opens a range that has no calls yet but
  // wants to confirm an excluded agent is still configured as such.
  const emptyExcludedSet = {};
  const emptyExcludeList = getTeamAvgExcludes_(dept);
  for (let i = 0; i < emptyExcludeList.length; i++) emptyExcludedSet[emptyExcludeList[i]] = true;
  // Per INV-53: also surface matchedViaRoster on the empty shape so
  // the UI can still render an unflagged card. matchedViaQueue is
  // always false here because there's no Raw Data to detect overlap
  // against -- a floater selection in an empty range falls out
  // entirely (no card rendered).
  const emptyRoster = getRosterForDepartment_(dept);
  const emptyRosterSet = {};
  for (let i = 0; i < emptyRoster.names.length; i++) emptyRosterSet[emptyRoster.names[i]] = true;
  const labels = (masterMonthKeys || []).map(function (m) {
    const p = m.split('-');
    const d = new Date(Number(p[0]), Number(p[1]) - 1, 1);
    return Utilities.formatDate(d, TZ, 'MMM, yy');
  });
  const datasets = {};
  // F-31: like summaryData below, only roster members get a (zeroed)
  // dataset -- crafted off-dept names no longer echo back in the empty
  // shape (zeros only, but the F-1/F12 filtering discipline applies to
  // every output path).
  selectedAgents.filter(function (a) { return !!emptyRosterSet[a]; })
    .forEach(function (a) {
      datasets[a] = labels.map(function () {
        return { rung: 0, missed: 0, answered: 0, pct: 0, att: 0 };
      });
    });
  return {
    meta: {
      department: dept, from: from, to: to,
      // RPT-9: mirror the populated meta shape (the F5/F-37 empty-shape
      // discipline) -- prior fields null (no comparison ran), rosterSize
      // from the roster that was JUST read (not a hardcoded 0), and the
      // active/excluded fields present so client reads never see undefined.
      priorFrom: null, priorTo: null, priorOverlap: false,
      trendStart: from, trendEnd: to,
      agents: selectedAgents,
      mode: selectedAgents.length > 1 ? 'comparison' : 'individual',
      rosterSize: emptyRoster.names.length,
      activeAgentCount: 0,
      excludedAgents: Object.keys(emptyExcludedSet),
      generatedAt: new Date().toISOString(),
    },
    dateLabel: from + ' - ' + to,
    priorDateLabel: null,
    trendData: { labels: labels, datasets: datasets },
    summaryData: selectedAgents.filter(function (a) {
      // Empty range: only roster members render (floaters need actual
      // rows to be confirmed as matched via queue).
      return !!emptyRosterSet[a];
    }).map(function (a) {
      return {
        name: a,
        excludedFromTeamAvg: !!emptyExcludedSet[a],
        matchedViaRoster: true,
        matchedViaQueue:  false,
        sourceHomes:      [],
        stats: { rung: 0, missed: 0, answered: 0, pct: '0.0%', ttt: '0:00:00', att: '0:00:00' },
        raw:   { rung: 0, missed: 0, answered: 0, pct: 0, ttt: 0, att: 0, rungPerDay: null, missedPerDay: null },
        days:   { active: 0, credited: 0, partial: 0 },            // P8: the populated shape
        perDay: { rung: null, missed: null, answered: null },
        share: { rung: '0.0%', answered: '0.0%', missed: '0.0%',
                 rawRung: 0, rawAnswered: 0, rawMissed: 0 },
        insights: [],
        priorStats: null,
        priorRaw:   null,
        priorDays:   null,
        priorPerDay: null,
      };
    }),
    teamAvg: {
      rung: 0, missed: 0, answered: 0, pct: '0.0%', ttt: '0:00:00', att: '0:00:00',
      raw: { rung: 0, missed: 0, answered: 0, pctAnswered: 0, ttt: 0, att: 0 },
      perDay: { rung: null, missed: null, answered: null, agentDays: 0 },   // P8
    },
    deptStats: { dailyRung: '0.0', dailyMissed: '0.0', dailyAnswered: '0.0', ansPct: '0.0%', deptActiveDays: 0 },
    mode: selectedAgents.length > 1 ? 'comparison' : 'individual',
  };
}

/**
 * Rules-based notable comparisons between this agent and the team
 * average. Returns up to 3 insights of shape { type, text }, where
 * `type` is one of:
 *   positive -- agent is on the favorable side of the metric
 *   negative -- agent is on the unfavorable side
 *   neutral  -- direction-ambiguous metric (e.g. ATT, where longer
 *               could mean "more thorough" or "slower" depending
 *               on context; surface but don't color-code as good/
 *               bad).
 *
 * Rule order = surfacing priority:
 *   1. % Answered     (>= 5 pt absolute spread, agent rung >= 10)
 *   2. Call volume    (>= 25% relative spread, team rung > 0)
 *   3. Avg talk time  (>= 25% relative spread, agent answered >= 10)
 *   4. Missed-call    (>= 30% relative spread, agent missed >= 3)
 *
 * Tuning notes:
 *   - Activity-minimum gates (rung>=5/10, answered>=10, missed>=3)
 *     suppress one-call outliers from triggering noise.
 *   - 25-30% relative spreads catch real outliers but spare the
 *     ~20% normal day-to-day variance most depts see.
 */
function buildAgentInsights_(agent, teamAvg) {
  const out = [];
  if (!agent || agent.rung < 5) return out;

  if (agent.rung >= 10 && teamAvg.pctAnswered > 0) {
    const pctDelta = agent.pct - teamAvg.pctAnswered;
    if (Math.abs(pctDelta) >= 5) {
      const above = pctDelta > 0;
      out.push({
        type: above ? 'positive' : 'negative',
        text: 'Answer rate is ' + Math.abs(pctDelta).toFixed(1)
            + ' pts ' + (above ? 'above' : 'below') + ' team avg ('
            + agent.pct.toFixed(1) + '% vs '
            + teamAvg.pctAnswered.toFixed(1) + '%).',
      });
    }
  }

  // P8 (#94): volume is compared PER CREDITED DAY -- an agent who was out
  // for a week, or on a marked part day, is not "40% below the team". With
  // under one credited day on either side there is no pace to compare.
  if (teamAvg.rungPerDay > 0 && agent.rungPerDay != null) {
    const rungDelta = ((agent.rungPerDay - teamAvg.rungPerDay) / teamAvg.rungPerDay) * 100;
    if (Math.abs(rungDelta) >= 25) {
      const above = rungDelta > 0;
      out.push({
        type: above ? 'positive' : 'negative',
        text: 'Call volume per day worked is ' + Math.abs(rungDelta).toFixed(0)
            + '% ' + (above ? 'higher' : 'lower') + ' than team avg ('
            + agent.rungPerDay.toFixed(1) + ' vs ' + teamAvg.rungPerDay.toFixed(1) + ' rung a day).',
      });
    }
  }

  // ATT direction is genuinely ambiguous -- longer can mean
  // thorough service or slow handling. Mark neutral so the UI
  // surfaces it without coloring as good/bad.
  if (teamAvg.att > 0 && agent.answered >= 10) {
    const attDelta = ((agent.att - teamAvg.att) / teamAvg.att) * 100;
    if (Math.abs(attDelta) >= 25) {
      out.push({
        type: 'neutral',
        text: 'Avg talk time is ' + Math.abs(attDelta).toFixed(0)
            + '% ' + (attDelta > 0 ? 'longer' : 'shorter') + ' than team avg ('
            + formatSecondsHms_(agent.att) + ' vs '
            + formatSecondsHms_(teamAvg.att) + ').',
      });
    }
  }

  if (teamAvg.missedPerDay > 0 && agent.missedPerDay != null && agent.missed >= 3) {
    const missedDelta = ((agent.missedPerDay - teamAvg.missedPerDay) / teamAvg.missedPerDay) * 100;
    if (Math.abs(missedDelta) >= 30) {
      const above = missedDelta > 0;
      out.push({
        type: above ? 'negative' : 'positive',
        text: 'Missed calls per day worked are ' + Math.abs(missedDelta).toFixed(0)
            + '% ' + (above ? 'above' : 'below') + ' team avg ('
            + agent.missedPerDay.toFixed(1) + ' vs ' + teamAvg.missedPerDay.toFixed(1) + ' missed a day).',
      });
    }
  }

  return out.slice(0, 3);
}

/**
 * Emails the report's rendered image (data: URL base64 PNG) to the
 * active user. Used by the "Email (Image)" button. Returns the
 * recipient's email so the client can confirm in the UI.
 */
function sendIndividualReportEmail(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  // SEC-3 (broad-scan 2026-09-23): ALLOWLIST (the A-1 rule), never a bare
  // `role === 'none'` check -- that let the AGENT role through to the
  // send-to-self path, mailing any PNG from the deployer's mailbox.
  assertManagerOrAdmin_(user);
  assertReportEmailThrottle_(email);   // SEC-2

  // Owner ruling 2026-09: a manager may send an agent THEIR OWN report
  // instead of mailing it to themselves and forwarding. The recipient is
  // RESOLVED SERVER-SIDE (irResolveAgentRecipient_ -- registered address
  // preferred, else a domain-locked typed one) and re-authorized against the
  // agent's dept, so the client can never name an arbitrary destination.
  // Absent `sendToAgent`, this is the unchanged send-to-self path.
  var recipient = email;
  var sentToAgent = null;
  var agentFigures = null;
  if (req && req.sendToAgent) {
    var resolved = irResolveAgentRecipient_(user, req);
    recipient = resolved.to;
    sentToAgent = resolved.agentName;
    // AC-2 (owner ruling 2026-10-02, option B): the one-agent rule and the
    // email's FIGURES are server-side now. The image stays an attachment, but
    // the numbers the agent reads in the email body are computed here for
    // exactly that agent and window -- never taken from the client.
    agentFigures = irAgentEmailFigures_(String(req.department || '').trim(), sentToAgent, req);
  }

  // A-5 (broad-scan 2026-09-17): the client supplies the image AND the
  // subject, and either can reach an AGENT's inbox (sendToAgent). Neither is
  // trusted: the payload must be a base64 PNG data URL (the only thing the
  // canvas export produces) under IR_EMAIL_IMAGE_MAX_BYTES_, and the subject
  // label is one line of printable text, capped -- a header-injection or a
  // multi-line "subject" is refused, not sent.
  const dataUrl = String((req && req.imageBase64) || '');
  // AC-2: an agent's copy is labelled from the server's own window, not the
  // client's free text.
  const dateLabel = agentFigures ? agentFigures.dateLabel : irSanitizeDateLabel_(req && req.dateLabel);
  if (!dataUrl) throw new Error('No image payload.');
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m) throw new Error('Malformed image payload (expected a base64 PNG data URL).');
  const b64 = m[1].replace(/\s+/g, '');
  if (b64.length * 0.75 > IR_EMAIL_IMAGE_MAX_BYTES_) {
    throw new Error('Image payload too large (over ' + Math.round(IR_EMAIL_IMAGE_MAX_BYTES_ / 1048576) + ' MB).');
  }
  const decoded = Utilities.base64Decode(b64);
  if (!irLooksLikePng_(decoded)) throw new Error('Image payload is not a PNG.');
  const blob = Utilities.newBlob(decoded, 'image/png', 'Individual_Report.png');

  // Round-16 (owner): the snapshot rides inside the EmailKit shell so this
  // email reads as part of the same family — the content itself stays the
  // rendered report image (this export IS the visual snapshot).
  const dashboardUrl = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
  sendAppEmail_({
    to: recipient,
    subject: 'Individual Report: ' + dateLabel,
    htmlBody: ekShellHtml_({
      band: { tone: 'neutral', glyph: '&#9776;' },   // R30: uniform banded header
      kicker: 'Call Data · Individual report',
      title: dateLabel,
      subtitle: agentFigures ? ('Your figures for ' + sentToAgent) : 'Visual snapshot of the on-screen report',
      preheader: 'Individual report snapshot · ' + dateLabel,
      rowsHtml: (agentFigures ? irAgentFiguresRowsHtml_(agentFigures) : '')
        + ekRow_('<div style="text-align:center;border:1px solid ' + EK_C_.line + ';border-radius:10px;padding:10px;">'
        + '<img src="cid:reportImg" style="width:100%;max-width:548px;height:auto;" alt="Individual report snapshot">'
        + '</div>', '18px 26px 6px'),
      ctaUrl: dashboardUrl ? dashboardUrl + '#/report/individual' : '',
      ctaLabel: 'Open the Individual report',
      footerHtml: sentToAgent
        ? ('Sent to you by ' + escapeHtmlServer_(email)
           + ' from the Call Data dashboard. Questions about these numbers go to them.')
        : 'Requested from the Individual Report — sent only to you.',
    }),
    inlineImages: { reportImg: blob },
  });
  // Audit trail: who sent whose report where. Logger only -- INV-01 keeps
  // public callables off the spreadsheet except the documented carve-outs,
  // and the append-only usage telemetry below is one of them.
  if (sentToAgent) {
    Logger.log('sendIndividualReportEmail: %s sent %s\'s report (%s) to %s',
      email, sentToAgent, dateLabel, recipient);
    try { logReportUsage_('individual:to-agent', sentToAgent, user, false); } catch (eU) {}
  }
  return { to: recipient, sentToAgent: sentToAgent };
}

/**
 * Resolves + AUTHORIZES the agent recipient for sendIndividualReportEmail.
 *
 * Three gates, all server-side (the client supplies only an agent name and,
 * optionally, a typed address -- never a destination we trust):
 *   1. DEPT: the caller must be entitled to the agent's department
 *      (assertDeptAccess_ -- admins and all-dept managers pass; a single-dept
 *      manager is pinned), AND the agent must actually be on that dept's
 *      roster (exact INV-04 match), so a crafted name reaches nobody.
 *   2. ADDRESS: the agent's REGISTERED Access Control address wins whenever
 *      one exists -- a typed address is only consulted when the agent has no
 *      row, and then only if it matches the registered one or is on an
 *      allowed domain.
 *   3. DOMAIN: a typed address must share the SENDER's email domain (an
 *      internal Workspace app -- their own domain is the honest default),
 *      or be listed in the optional AGENT_EMAIL_DOMAINS Script Property.
 *      This is what stops a typo from mailing performance data outside the
 *      company; it cannot stop a typo that matches another colleague, which
 *      is why the client also confirms the recipient by name before sending.
 */
function irResolveAgentRecipient_(user, req) {
  const dept = String((req && req.department) || '').trim();
  const agentName = String((req && req.agentName) || '').trim();
  if (!dept) throw new Error('A department is required to send to an agent.');
  if (!agentName) throw new Error('An agent is required.');
  assertDeptAccess_(user, dept);   // gate 1a: admin | entitled manager

  // Gate 1b: the agent must be on THIS dept's roster (exact match, INV-04).
  const roster = getRosterForDepartment_(dept);
  if ((roster.names || []).indexOf(agentName) === -1) {
    throw new Error('That agent is not on the ' + dept + ' roster.');
  }

  const registered = irRegisteredAgentEmail_(dept, agentName);
  const typed = String((req && req.toEmail) || '').trim().toLowerCase();

  // Gate 2: a registered address always wins -- there is no reason to accept
  // a typed one for an agent the roster already knows how to reach.
  if (registered) {
    if (typed && typed !== registered) {
      throw new Error('That agent has a registered address on file; the report goes there.');
    }
    return { to: registered, agentName: agentName, source: 'registered' };
  }
  if (!typed) {
    throw new Error('No address is on file for ' + agentName
      + '. Enter their work email, or add an Access Control row for them.');
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(typed)) {
    throw new Error('That does not look like an email address.');
  }
  // Gate 3: domain allowlist.
  const allowed = irAllowedAgentEmailDomains_(user);
  const domain = typed.slice(typed.lastIndexOf('@') + 1);
  if (allowed.indexOf(domain) === -1) {
    throw new Error('Reports can only be sent to a company address ('
      + allowed.map(function (d) { return '@' + d; }).join(', ') + ').');
  }
  return { to: typed, agentName: agentName, source: 'typed' };
}

/**
 * AC-2 (owner ruling 2026-10-02, option B): the server-side half of "Email to
 * agent". The client used to be the only thing enforcing "exactly one agent on
 * screen", and the email's content was the client's PNG alone -- so a crafted
 * request could mail an agent a picture of teammates' figures. Now:
 *   1. the request must name the report's agent list, and it must be EXACTLY
 *      the one agent being emailed (refused otherwise);
 *   2. the window (from/to) must be valid and inside the report range cap;
 *   3. that agent's figures are computed HERE with the same IR builder the
 *      on-screen report uses, and written into the email text -- the agent's
 *      authoritative numbers never come from the client.
 * The PNG still rides along as a visual supplement. The server cannot inspect
 * what an image shows, so this narrows the image path rather than closing it;
 * closing it means rendering the whole email server-side (option C, not
 * chosen). Returns { dateLabel, from, to, stats }.
 */
function irAgentEmailFigures_(dept, agentName, req) {
  const agents = (req && Array.isArray(req.agents)) ? req.agents.map(function (a) { return String(a).trim(); }) : null;
  if (!agents || agents.length !== 1 || agents[0] !== agentName) {
    throw new Error('Email to agent sends ONE agent\'s own report -- show only ' + agentName
      + ' in the report, then send.');
  }
  const from = String((req && req.from) || '').trim();
  const to = String((req && req.to) || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to) || from > to) {
    throw new Error('The report window is missing or invalid -- generate the report again, then send.');
  }
  assertReportRangeCap_(from, to, null, 'The report window');
  const data = computeIndividualReport_(dept, from, to, [agentName], getRosterForDepartment_(dept));
  const row = ((data && data.summaryData) || []).filter(function (s) { return s.name === agentName; })[0] || null;
  return {
    dateLabel: (data && data.dateLabel) || (from + ' - ' + to),
    from: from, to: to,
    stats: row ? row.stats : { rung: 0, missed: 0, answered: 0, pct: '0.0%', ttt: '0:00:00', att: '0:00:00' },
    // EXC-3 (#81): the days these figures leave out ({date, reason} only --
    // the dept's call volume on them is not the agent's to be shown).
    exceptionDays: ((data && data.meta && data.meta.exceptionDays) || [])
      .map(function (e) { return { date: e.date, reason: e.reason }; }),
  };
}

/** AC-2: the server-computed figures block at the top of an agent's copy. */
function irAgentFiguresRowsHtml_(f) {
  const st = f.stats || {};
  return ekRow_(ekTilesHtml_([
    { label: 'Answered', value: ekFmtInt_(st.answered) },
    { label: 'Missed', value: ekFmtInt_(st.missed) },
    { label: 'Answer rate', value: st.pct || '' },
    { label: 'Avg talk time', value: st.att || '' },
  ]), '18px 26px 4px')
    + ekRow_('<div style="font:12px ' + EK_SANS_ + ';color:' + EK_C_.mut + ';">'
      + 'Figures for ' + ekEsc_(f.dateLabel) + ', from the Call Data dashboard. The image below is the report as '
      + 'the sender saw it.</div>', '4px 26px 2px')
    + ekExceptionNoteRow_(f.exceptionDays, 'The figures above exclude ' + ((f.exceptionDays || []).length === 1 ? 'it' : 'them') + '.');
}

/** A-5: the inline-image cap for the IR email (a rendered report is ~0.3-2 MB). */
const IR_EMAIL_IMAGE_MAX_BYTES_ = 8 * 1024 * 1024;

/** A-5: the client's date label becomes the email SUBJECT -- one printable line, capped. */
function irSanitizeDateLabel_(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
  return s || 'Individual Report';
}

/** A-5: PNG magic bytes (\x89PNG\r\n\x1a\n) on the decoded payload. */
function irLooksLikePng_(bytes) {
  if (!bytes || bytes.length < 8) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (((bytes[i] + 256) % 256) !== sig[i]) return false;
  return true;
}

/**
 * The address recorded for (dept, agentName) in Access Control -- i.e. the
 * account that agent signs into the agent app with. Scans the sheet ONCE
 * (the sheet is small and this runs on an explicit user action); returns ''
 * when the agent has no row. Independent of AGENT_ROLE_ENABLED: a row is a
 * recorded address whether or not the agent app is switched on.
 *
 * EGC-4 (cycle 262, scan F12): an agent on two rosters has ONE row, under one
 * of them. Looked up by (dept, agent) only, the other department's manager was
 * told no address was on file and asked to type one the server already held --
 * and a typed one was then accepted in its place. The department's own row
 * still wins; otherwise the row under another department is used, when the
 * agent IS on this department's roster (names are the identity here, INV-04 --
 * a floater's address is not handed to a team they are not on) and every such
 * row agrees on one address. Two different addresses are not guessed between.
 */
function irRegisteredAgentEmail_(dept, agentName) {
  try {
    const sheet = openSpreadsheet_().getSheetByName(SHEETS.ACCESS_CONTROL);
    if (!sheet || sheet.getLastRow() < 2) return '';
    const width = Math.min(Math.max(sheet.getLastColumn(), 2), ACCESS_CONTROL_HEADERS.length);
    if (width < 5) return '';   // pre-migration sheet has no Agent Name column
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
    const elsewhere = [];
    for (let i = 0; i < rows.length; i++) {
      const role = String(rows[i][3] || '').toLowerCase().trim();
      if (role !== 'agent') continue;
      if (String(rows[i][4] || '').trim() !== agentName) continue;
      const addr = String(rows[i][0] || '').toLowerCase().trim();
      if (!addr) continue;
      if (String(rows[i][1] || '').trim() === dept) return addr;
      if (elsewhere.indexOf(addr) === -1) elsewhere.push(addr);
    }
    if (elsewhere.length === 1 && (getRosterForDepartment_(dept).names || []).indexOf(agentName) !== -1) return elsewhere[0];
  } catch (e) {
    // A-5: a registered address WINS over a typed one, so a read that fails
    // must not read as "no address on file" -- that would let a typed
    // address through for an agent the sheet does know how to reach.
    // Surface it; the manager retries.
    throw new Error('Could not read Access Control to resolve the agent\'s registered address ('
      + (e && e.message ? e.message : e) + '). Try again.');
  }
  return '';
}

/** Domains a typed agent address may use: the sender's own, plus any listed
 *  in AGENT_EMAIL_DOMAINS (comma/space separated, '@' optional). */
function irAllowedAgentEmailDomains_(user) {
  const out = [];
  const self = String((user && user.email) || '').toLowerCase();
  const at = self.lastIndexOf('@');
  if (at > -1) out.push(self.slice(at + 1));
  try {
    const raw = PropertiesService.getScriptProperties().getProperty('AGENT_EMAIL_DOMAINS') || '';
    raw.split(/[,\s]+/).forEach(function (d) {
      const clean = String(d || '').toLowerCase().trim().replace(/^@/, '');
      if (clean && out.indexOf(clean) === -1) out.push(clean);
    });
  } catch (e) { /* property unreadable -> sender domain only */ }
  return out;
}

// generateMonthList_, formatSecondsHms_ moved to Util.gs.
