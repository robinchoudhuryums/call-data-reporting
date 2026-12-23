/**
 * Insights Report -- a unified period-comparison report that combines
 * the Performance Report's DEPARTMENT ROLLUP (current vs an
 * immediately-preceding prior period, INV-28) with PER-AGENT
 * comparison CARDS (folding in the Individual Report's vs-self
 * comparison). Added ALONGSIDE the originals (Performance / Compare
 * Ranges / Individual) so the combined view can be validated against
 * them before any of them is retired.
 *
 * Comparison modes: the prior window defaults to the immediately-
 * preceding same-length window the Performance Report uses (INV-28).
 * The request may instead supply an EXPLICIT priorFrom/priorTo pair
 * (both-or-neither, same contract as IR's INV-49 / PR's custom prior)
 * -- the client resolves "Same window last year" / "Custom prior
 * range" to concrete dates, so the server's mode-specific block stays
 * a single override. `meta.comparisonMode` is 'prior' (auto) or
 * 'custom' (explicit dates supplied).
 *
 * Views (both rendered):
 *   - Team rollup: KPI tiles (Rung / Missed / Answered / % Answered /
 *     TTT / ATT) with the current value + delta vs prior. Roster-only
 *     (INV-53 floater exclusion); ATT weighted by Answered (INV-25).
 *     Tiles carry sparklines from `trendData` -- the 12-month monthly
 *     team rollup (same INV-29 trend-window logic + response shape as
 *     the Performance Report, so the client chart helpers are shared).
 *   - Per-agent cards: each selected agent's current + prior + delta
 *     across the same six metrics. Floaters render with the QUEUE chip
 *     but do NOT factor into the team rollup (INV-53).
 *
 * Public entries (callable via google.script.run):
 *   getInsightsReportInit({ department, from?, to? })
 *     -> picker init (delegates to getIndividualReportInit, like
 *        Performance, so it reuses the same roster + active-in-range
 *        subset cache).
 *   getInsightsReport({ department, from, to, agents, priorFrom?, priorTo? })
 *     -> { meta, dateLabel, priorDateLabel, teamStats, agentData,
 *          teamInsights, trendData }
 *   sendInsightsReportEmail({ imageBase64, dateLabel }) -> { to }
 *
 * Reuse (Apps Script flat global scope): deltaBlock_ (Util.gs; moved
 * there from the retired Performance Report),
 * buildTeamInsights_ + formatSecondsHms_ (Util), getRosterForDepartment_
 * / getDeptQueueExts_ / parseExtensions_ / rowDateIso_ / parseHmsDisplay_
 * / buildDeptsByAgent_ / hashAgents_ (Data), and the F1 read helpers
 * (NeonRead). No new aggregation primitives are introduced.
 *
 * Caching: 6 h (REPORT_CACHE_TTL_SECONDS, R24; keys carry reportFreshnessTag_()) per
 * (dept, from, to, sortedAgents) tuple under INSIGHTS_CACHE_KEY_PREFIX.
 */

// Bump when the aggregation rules or response shape change. Listed in
// the CLAUDE.md INV-30 canonical cache-prefix registry.
// v2: optional explicit priorFrom/priorTo (custom / YoY comparison
// windows resolved client-side, INV-49 pattern) + `trendData` (12-mo
// monthly team rollup powering tile sparklines + the trend chart;
// same shape as the Performance Report's). Cache key gains a priorKey
// segment so the prior window is part of the cache identity.
// v3: meta gains currentDays / priorDays / lengthMismatch (INV-35
// semantics ported from Compare Ranges -- drives the client's
// different-length warning banner + per-day sublines when a custom
// prior window's length differs >= 1.2x from the current range).
// v4: response gains `queueHealth` (QCD-into-Insights consolidation:
//     queue-level totals + prior-window totals + per-queue rows with
//     violation dates, via computeQcdReport_; null when unmapped).
// v5: queueHealth gains `trend` (monthly abandoned-% series per queue +
//     dept total -- the compact Queue health chart).
// v6: queueHealth.trend gains the DAILY series (Monthly/Daily toggle);
//     queueHealthOwnOnly request flag (sub-queue toggle, mirrors QCD's)
//     joins the cache key; queueHealth carries hasSubQueues +
//     includeSubQueues so the client can show/hide the toggle.
// v7: trend + queue-health charts CONSOLIDATED into one tabbed chart.
//     Response gains `trendDaily` (daily team series for the selected
//     window -> the chart's Monthly/Daily toggle for Answered/%/ATT);
//     queueHealth now always-separates sub-queues (seq #5) -- the
//     `queueHealthOwnOnly` request flag + the cache `qhown/qhroll`
//     dimension are retired, and queueHealth.perQueue rows carry `subDept`.
// v20 (R17d): response gains `trendYtd` (year-to-date daily team series,
//     Jan 1 of the end date's year -> the end date) so the Calendar view
//     is available for ANY window length. Accumulated from rows the
//     12-month trend pass already reads -- no extra data fetch.
// v9..v18: see CLAUDE.md INV-30 -- the canonical version history.
// v8: queueHealth.perQueue rows gain `topAbandonSource` (4c) -- the
//     non-Overall call source driving the most abandons in that queue
//     (from the bySource breakdown 4a added to computeQcdReport_), so
//     the Queue health table can annotate WHERE a queue's abandons come
//     from. Null when no sub-source has abandons.
// v21 (R18): adds `meta.teamAvgBasis` -- the per-agent average baseline
// with TEAM_AVG_EXCLUDES managers removed (INV-26 now reaches Insights,
// not just the Individual Report). Dept totals/rates are unchanged, but
// every 'vs team average' comparison moves, so the old blobs must not be
// served.
// v22 (R18 item 8): adds `queueHealth.ytdDailySeries` -- the year-to-date
// daily dept-total queue rows -- so the Calendar view works for Queue:
// Abandoned % at any window length. Payload SHAPE change, so old blobs
// would leave the calendar gated for the TTL.
// MD4 (F-b): the per-agent daily series ships only for a window with at most
// this many days of data. Past it the series would crowd the cache value
// (CacheService caps one at ~100 KB: agents x days x ~15 bytes) for a chart
// nobody can read day by day; the monthly lines are the view for a long window.
const INSIGHTS_AGENT_DAILY_MAX_DAYS_ = 45;
// MD4-S (owner 2026-11-20): the Insights payload's size against CacheService's
// ~100 KB per-value cap. The size is LOGGED on every cache write (it was only
// ever estimated); past the DROP line the optional per-agent daily series is
// removed so it can never be what leaves a window uncached; past the cap the
// put fails and says so.
var INSIGHTS_CACHE_MAX_BYTES_  = 100 * 1024;
var INSIGHTS_CACHE_WARN_BYTES_ = 80 * 1024;
var INSIGHTS_CACHE_DROP_BYTES_ = 90 * 1024;
const INSIGHTS_CACHE_KEY_PREFIX = 'insights:v32';  // v32: F11 the auto prior + the working-day counts skip this dept's one-department exception days; v31: VS-1 the queue-split verdict is taken on the report window, not the trend span; v30: MD4 agentData[].trendDays (the per-agent daily series, capped) + meta.agentDailyMaxDays; v29: agentData[].daysPrior -- an agent's own vs-prior volume is per CREDITED day too; v28: P8 the vs-team volume comparisons per CREDITED day -- agentData[].days + meta.teamAvgBasis.agentDays; v27: P6 queueHealth.trend.metrics gains avgAnswer + longestWait (seconds, null = none); v26: IDLE-2 an agent-free run drops agents with no calls in the window; v25: UX-2 queueHealth.perQueue[].wait (the queue-wait verdict); v24: D-8 queueHealth.violationsMtd is month-to-date through the WINDOW END (was the current calendar month); v23: L5 whole-roster team accumulators

function getInsightsReportInit(req) {
  // Same picker UX (roster + default dates + active-in-range subset) as
  // the Individual / Performance reports, so delegate to their shared init.
  return getIndividualReportInit(req);
}

/**
 * Resolve a requested agent list to a deduped, trimmed selection. An EMPTY
 * request defaults to the full department roster (the digest pattern, INV-45)
 * -- this powers the agent-free "queue / dept dashboard" run of Insights (the
 * QCD-report-replacement quick-look): a manager who picks no agent still gets
 * the team rollup + Queue health + trend + every roster agent's card.
 * Floaters stay excluded because only roster names seed the default. INV-53:
 * a NON-empty selection keeps the input gate open (off-dept crafted names
 * fall out at the row-scan layer). The non-empty path is byte-equivalent to
 * the dedup loop it replaced in getInsightsReport / sendInsightsReportEmail.
 */
function resolveInsightsAgents_(rawAgents, roster) {
  const seen = {};
  const out = [];
  const push = function (name) {
    const n = String(name || '').trim();
    if (!n || seen[n]) return;
    seen[n] = true;
    out.push(n);
  };
  const list = Array.isArray(rawAgents) ? rawAgents : [];
  for (let i = 0; i < list.length; i++) push(list[i]);
  if (out.length === 0) {
    const names = (roster && roster.names) || [];
    for (let i = 0; i < names.length; i++) push(names[i]);
  }
  return out;
}

function getInsightsReport(req) {
  setExceptionIncludeFromReq_(req);   // #81: an ADMIN's "include exception days" (else off) -- before any cache key
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  if (user.role === 'none') throw new Error('Not authorized.');

  const dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  assertReportRangeCap_(from, to);   // SEC-1

  // Optional explicit prior window (both-or-neither; INV-49 pattern).
  // Absent = auto-adjacent prior (INV-28). The client resolves YoY /
  // custom selections to concrete dates before calling.
  const customPriorFrom = String((req && req.priorFrom) || '').trim();
  const customPriorTo   = String((req && req.priorTo)   || '').trim();
  if (customPriorFrom || customPriorTo) {
    if (!isIsoDate_(customPriorFrom) || !isIsoDate_(customPriorTo)) {
      throw new Error('priorFrom/priorTo must be YYYY-MM-DD.');
    }
    if (customPriorFrom > customPriorTo) {
      throw new Error('priorFrom must be on or before priorTo.');
    }
    assertReportRangeCap_(customPriorFrom, customPriorTo, null, 'Prior range');   // SEC-1
    assertReportSpanCap_(from, to, customPriorFrom, customPriorTo);              // DL-4
  }

  const roster = getRosterForDepartment_(dept);
  // INV-53: keep the input gate open so floaters can be included; off-dept
  // crafted names with no queue overlap fall out at the row-scan layer.
  // Agent-free (QCD-replacement) run: an EMPTY selection defaults to the full
  // department roster (resolveInsightsAgents_ -- the digest pattern, INV-45),
  // so a manager can open Insights as a queue / dept dashboard without first
  // picking agents and still get the team rollup + Queue health + trend +
  // every roster agent's card.
  const selectedAgents = resolveInsightsAgents_(req && req.agents, roster);
  if (selectedAgents.length === 0) throw new Error('No agents on this department\'s roster.');

  // MD5 hash keeps the cache key bounded regardless of selection size
  // (CacheService rejects keys > 250 chars; INV-36).
  const agentsKey = hashAgents_(selectedAgents);
  const priorKey = (customPriorFrom && customPriorTo)
    ? customPriorFrom + '..' + customPriorTo
    : 'auto';
  const cache = CacheService.getScriptCache();
  // IDLE-2: an agent-free run leaves out agents with no calls in the window.
  // Computed BEFORE the key, which carries it (NUM-2).
  const agentFree = !((req && Array.isArray(req.agents)) ? req.agents : []).some(function (n) { return String(n || '').trim(); });
  // CORE-3 (extended for #3): suffix the key with BOTH read sources -- Insights
  // embeds the DQE agent data/trend AND the QCD Queue-health section, so a flip
  // of EITHER DQE_READ_SOURCE or QCD_READ_SOURCE can't serve a cross-source
  // payload for the TTL.
  const dqeReadSrc = (typeof readSourceCacheTag_ === 'function') ? readSourceCacheTag_() : 'sheet-sheet';
  // Adoption round: + the queue-split scope (S2-0 cross-mode cache rule).
  const qsScopeKey = (typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off';
  const cacheKey = INSIGHTS_CACHE_KEY_PREFIX + ':' + dept + ':' + from + ':' + to
                 + ':' + agentsKey + ':' + priorKey + ':' + dqeReadSrc + ':' + qsScopeKey
                 + ':' + reportFreshnessTag_() + ':' + answerRateCacheTag_()   // DD-2
                 // DATA-6: + the latest QCD date -- Queue health is embedded.
                 + ':q' + qcdFreshnessTag_()
                 // NUM-2: + whether the run is agent-free. An agent-free run
                 // drops idle agents (IDLE-2) and a run that names the whole
                 // roster keeps them, yet both resolve to the SAME selection --
                 // one served the other's payload for the TTL.
                 + (agentFree ? ':af' : '')
                 // DATA-2: + the dept roster (DL-5). An EXPLICIT pick's agentsKey
                 // does not move when the roster does, yet the team average and
                 // the roster-agent count are roster-derived (INV-27).
                 + ':' + hashAgents_((roster && roster.names) || []);
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      parsed.meta.cacheHit = true;
      logReportUsage_('insights', dept, user, true);
      if (typeof noteReportCache_ === 'function') noteReportCache_('hit');   // DL-9
      return parsed;
    } catch (e) { /* recompute */ }
  }

  const t0 = Date.now();
  const data = computeInsights_(dept, from, to, selectedAgents, roster,
                                customPriorFrom, customPriorTo, { dropIdle: agentFree });
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;

  // RPT-3: never cache a payload whose Queue health is the F8 error shape
  // ({error:true}, a transient QCD read/compute failure) -- the INV-30 rule
  // the Inbound/Direct reports already follow for unavailable payloads.
  // Since the QCD retirement this is managers' ONLY queue surface; caching
  // the error pinned "Queue health unavailable" for every viewer of this
  // (dept, range, agents, prior) tuple for the full 6 h TTL.
  if (data.queueHealth && data.queueHealth.error) {
    Logger.log('InsightsReport: queueHealth errored -- skipping cache put so the next request retries.');
  } else if (typeof qcdSnapshotReadFailed_ === 'function' && qcdSnapshotReadFailed_()) {
    // DATA-3: the prior-window Queue health read threw (priorTotals:null reads
    // as "no prior data") -- serve it, never pin the delta-less payload.
    Logger.log('InsightsReport: a Queue health read errored -- skipping cache put.');
  } else if (data.meta && data.meta.sourceUnavailable) {
    // R8-C1: outage-empty shape (Neon unreachable + no DQE sheet) -- never
    // pin it for the TTL; the next request retries the live source.
    Logger.log('InsightsReport: DQE source unavailable -- skipping cache put.');
  } else if (typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_()) {
    // R8-C4: Queue health was built with constant-only config after a
    // failed Dept Config read -- serve it, don't pin it.
    Logger.log('InsightsReport: Dept Config read errored -- skipping cache put.');
  } else {
    // MD4-S: measure, shed the optional per-agent daily series if the value
    // would crowd the cap (the SAME object is returned below, so a first
    // serve and a cached one agree), and log the size on every write.
    const fit = insFitForCache_(data);
    Logger.log(insCacheSizeLine_(dept, from, to, fit.info));
    try { cache.put(cacheKey, fit.json, REPORT_CACHE_TTL_SECONDS); if (typeof noteReportCache_ === 'function') noteReportCache_('write'); }   // DL-9
    catch (e) {
      Logger.log('InsightsReport cache put FAILED at %s bytes (%s %s..%s): %s -- this window is now UNCACHED: '
        + 'every request recomputes it. This is the ~%s-byte CacheService cap if the size is near it.',
        fit.json.length, dept, from, to, e, INSIGHTS_CACHE_MAX_BYTES_);
    }
  }

  logReportUsage_('insights', dept, user, false);
  return data;
}

/**
 * MD4-S: serialize an Insights payload for the cache, shedding the per-agent
 * daily series (`agentData[].trendDays`, MD4 F-b) when the value would crowd
 * CacheService's per-value cap. That series is the one OPTIONAL block in the
 * payload -- without it the trend chart's By agent scope offers Monthly only
 * and says why (`meta.agentDailyDropped`) -- so it goes before the cache does.
 * MUTATES `data` when it sheds, on purpose: the caller returns the same object.
 * Returns { json, info: { bytes, dailyBytes, agents, dropped, bytesAfter } }.
 */
function insFitForCache_(data) {
  var json = JSON.stringify(data);
  var cards = (data && data.agentData) || [];
  var info = { bytes: json.length, dailyBytes: 0, agents: cards.length, dropped: false, bytesAfter: json.length };
  cards.forEach(function (c) {
    if (c && c.trendDays) info.dailyBytes += JSON.stringify(c.trendDays).length;
  });
  if (json.length >= INSIGHTS_CACHE_DROP_BYTES_ && info.dailyBytes > 0) {
    cards.forEach(function (c) { if (c) c.trendDays = null; });
    if (data.meta) data.meta.agentDailyDropped = true;
    json = JSON.stringify(data);
    info.dropped = true;
    info.bytesAfter = json.length;
  }
  return { json: json, info: info };
}

/** MD4-S: PURE. The one log line a cache write leaves -- the number that used to be an estimate. */
function insCacheSizeLine_(dept, from, to, info) {
  var pct = Math.round(info.bytesAfter / INSIGHTS_CACHE_MAX_BYTES_ * 100);
  var line = '[insights-cache] ' + dept + ' ' + from + '..' + to + ': ' + info.bytesAfter + ' bytes ('
    + pct + '% of the ~' + INSIGHTS_CACHE_MAX_BYTES_ + ' cap; ' + info.agents + ' agents; per-agent daily series '
    + (info.dropped ? 'DROPPED (was ' + info.dailyBytes + ' bytes of ' + info.bytes + ')' : info.dailyBytes + ' bytes') + ')';
  if (info.dropped) {
    line += ' -- the payload was past the ' + INSIGHTS_CACHE_DROP_BYTES_ + '-byte line, so By agent offers Monthly only for this window.';
  } else if (info.bytesAfter >= INSIGHTS_CACHE_WARN_BYTES_) {
    line += ' -- APPROACHING the CacheService limit; past it this window recomputes on every request.';
  }
  return line;
}

function computeInsights_(dept, from, to, selectedAgents, roster,
                          customPriorFrom, customPriorTo, opts) {
  const selectedSet = {};
  for (let i = 0; i < selectedAgents.length; i++) selectedSet[selectedAgents[i]] = true;
  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;

  // Floater tracking (INV-53). matchedViaRoster pre-populated for selected
  // roster members so zero-call picks still render; matchedViaQueue set
  // lazily on an observed queue-overlap row. Team rollup gates on
  // matchedViaRoster so floaters stay out of dept averages.
  const agentMatchedViaRoster = {};
  const agentMatchedViaQueue  = {};
  for (let i = 0; i < selectedAgents.length; i++) {
    if (rosterSet[selectedAgents[i]]) agentMatchedViaRoster[selectedAgents[i]] = true;
  }

  const parseIso_ = function (iso) {
    const p = iso.split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);
  };
  const startDate = parseIso_(from);
  const endDate   = parseIso_(to);
  const msPerDay  = 86400000;
  const isoOf = function (d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); };

  // --- Prior window (the ONLY mode-specific block) -------------------
  // Default: same-length window ending one day before the current start
  // (INV-28), via the SHARED computePriorWindow_ (Data.gs) -- the same
  // implementation computeSummary_'s E5 chips and the Performance
  // Report use, so the three surfaces can't drift. When the request
  // supplies an explicit priorFrom/priorTo (YoY / custom, resolved
  // client-side), it overrides the default -- everything below is
  // mode-agnostic.
  let priorStartDate, priorEndDate, priorFrom, priorTo, priorIsCustom;
  if (customPriorFrom && customPriorTo) {
    priorStartDate = parseIso_(customPriorFrom);
    priorEndDate   = parseIso_(customPriorTo);
    priorFrom      = customPriorFrom;
    priorTo        = customPriorTo;
    priorIsCustom  = true;
  } else {
    const priorWindow = computePriorWindow_(from, to, dept);   // F11
    priorFrom      = priorWindow.from;
    priorTo        = priorWindow.to;
    priorStartDate = parseIso_(priorFrom);
    priorEndDate   = parseIso_(priorTo);
    priorIsCustom  = false;
  }

  // --- Window-length metadata (INV-35 semantics, ported from Compare
  //     Ranges). With the auto-adjacent prior the lengths are always
  //     equal; a custom prior can differ, and when the longer window is
  //     >= 1.2x the shorter, volume totals aren't directly comparable
  //     -- the client renders a warning banner + per-day sublines.
  // Math.round, not floor/ceil: noon-anchored dates wobble +-1h across
  // DST transitions; round absorbs it (floor truncated spring-forward).
  const currentDays = Math.round((endDate - startDate) / msPerDay) + 1;
  const priorDays   = Math.round((priorEndDate - priorStartDate) / msPerDay) + 1;
  // INV-35: flag on WORKING days (Mon-Fri), not calendar days, so equal-
  // workday windows with a different weekend count aren't falsely flagged.
  // currentDays/priorDays (calendar) are kept for display/per-day sublines.
  const currentWorkDays = countWorkingDays_(from, to, dept);          // F11: the days this
  const priorWorkDays   = countWorkingDays_(priorFrom, priorTo, dept); // dept's figures count
  const lengthMismatch = (Math.min(currentWorkDays, priorWorkDays) > 0)
    && (Math.max(currentWorkDays, priorWorkDays) / Math.min(currentWorkDays, priorWorkDays) >= 1.2);

  // --- Trend window (INV-29; shared helper in Util.gs keeps IR/PR/
  // Insights/QCD aligned) -------------------------------------------
  // 12-month monthly buckets ending on `to`, unless the range itself is
  // > 366 days or a full calendar year (then the range IS the window).
  const trendStartDate = computeTrendStartDate_(startDate, endDate);
  const trendFrom = isoOf(trendStartDate);
  const trendTo   = to;
  const monthKeys = generateMonthList_(trendStartDate, endDate);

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
    if (!sheet) throw new Error('Sheet "' + SHEETS.HISTORICAL + '" not found.');
    if (lastRow < 2) {
      return emptyInsights_(dept, from, to, priorFrom, priorTo, selectedAgents,
                            monthKeys, priorIsCustom);
    }
  }
  const ssTZ = ss.getSpreadsheetTimeZone();

  // F1-aware read over the UNION of the three windows this report scans
  // -- current [from,to], prior [priorFrom,priorTo] (may sit anywhere
  // relative to current once custom priors exist), and the 12-mo trend
  // [trendFrom,trendTo]. Mirrors the Performance Report read; default
  // 'sheet' is unchanged.
  let fetchFrom = from;
  if (trendFrom < fetchFrom) fetchFrom = trendFrom;
  if (priorFrom < fetchFrom) fetchFrom = priorFrom;
  let fetchTo = to;
  if (priorTo > fetchTo) fetchTo = priorTo;
  let srcRows = null;
  let deptQueueExts;
  let effectiveSource = 'sheet';
  const _tRead = Date.now();
  if (neonCapable) {
    // R24 (perf, the IR pattern): the aggregation only reads rows for the
    // ROSTER (team stats/trends, INV-27) + the SELECTION (covers floaters,
    // INV-53), so filter the union-window fetch to those agents instead of
    // pulling every dept's year.
    const wantAgents = {};
    roster.names.forEach(function (n) { wantAgents[n] = true; });
    selectedAgents.forEach(function (n) { wantAgents[n] = true; });
    srcRows = neonFetchDqeRows_(fetchFrom, fetchTo, { agents: Object.keys(wantAgents) });
    if (neonDqeRowsUsable_(srcRows)) {   // LM2: reachable-empty is trusted; only unreachable falls back
      // RPT-4: the Neon path derives the dept ext set via the shared Neon
      // helper (its own sheet fallback covers F-35), like IR and Missed --
      // this was the last reader still doing a full-sheet cols A..D read
      // while flagged onto Neon.
      deptQueueExts = deptQueueExtsForNeonReader_(dept, rosterSet, sheet, lastRow).exts;
      effectiveSource = 'neon';
    } else {
      srcRows = null;
      Logger.log('computeInsights_: neon returned no rows; falling back to sheet.');
    }
  }
  if (srcRows === null) {
    if (!sheet || lastRow < 2) {   // F-35: neon empty AND no sheet to fall back to
      const e = emptyInsights_(dept, from, to, priorFrom, priorTo, selectedAgents,
                               monthKeys, priorIsCustom);
      // R8-C1: neon-path corner = source OUTAGE (reachable-empty is trusted
      // upstream, LM2), not real data -- mark so the caller skips the cache
      // put (the RPT-3 / Inbound unavailable-not-cached discipline).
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
  // Queue-split adoption (Phase 4): narrow BEFORE every aggregation this
  // report runs -- current window, prior window, 12-mo trend, team stats,
  // gap-vs-team -- so all of it inherits one definition. Off = untouched.
  // #81: exception days leave every figure this report runs, before anything.
  const excInfo = applyExceptionDays_(srcRows, dept, { assessAgents: roster.names });
  // VS-1 (broad-scan 2026-11-24, scan F2): the B-1 verdict belongs to the window this
  // surface SHOWS, not the whole fetch -- the fetch reaches back to the
  // 12-month trend start, whose old queue names otherwise "matched" and
  // narrowed a renamed queue's current window to zero (NUM-4's rule).
  // QSV-2 (cycle 262, scan F8): each window this report shows takes its OWN
  // verdict -- current, prior, and (rows in neither) each trend month -- so a
  // raw queue name that changed inside the span no longer narrows every
  // earlier period to zero. The fetch holds every roster row of
  // fetchFrom..fetchTo (evidenceSpan, QSV-1).
  const qsInfo = applyQueueSplitToRows_(srcRows, dept, {
    assessAgents: roster.names,
    verdictWindows: [{ from: from, to: to }, { from: priorFrom, to: priorTo }],
    evidenceSpan: { from: fetchFrom, to: fetchTo } });
  if (typeof logDqeReadTiming_ === 'function') {
    logDqeReadTiming_('computeInsights_:' + dept, effectiveSource, _tRead, srcRows.length);
  }

  // Accumulators. att_sum = sum(per-day ATT * per-day Answered) so the
  // weighted ATT = att_sum / answered (INV-25). monthlyTeam mirrors the
  // Performance Report's trend rollup: month-keyed totals across the
  // selected ROSTER agents (floaters excluded per INV-53).
  const blank = function () { return { rung: 0, missed: 0, answered: 0, ttt: 0, att_sum: 0 }; };
  const teamCurr = blank();
  const teamPrev = blank();
  const perAgentCurr  = {};
  const perAgentPrior = {};
  selectedAgents.forEach(function (a) { perAgentCurr[a] = blank(); perAgentPrior[a] = blank(); });
  const monthlyTeam = {};
  monthKeys.forEach(function (k) { monthlyTeam[k] = blank(); });
  // Daily team series over the SELECTED window (powers the consolidated
  // trend chart's Daily view; the Monthly view uses monthlyTeam). Roster-
  // gated like teamCurr so floaters don't dilute it (INV-53).
  const dailyTeam = {};   // iso -> blank()
  // R17d: YEAR-TO-DATE daily team series -- Jan 1 of the END date's year
  // through the end date. Accumulated from rows the 12-month TREND pass
  // already visits, so it costs no extra read: `computeTrendStartDate_`
  // always starts at or before that Jan 1 (12 months back from the end
  // date, or the window start when the window is longer than a year), so
  // every YTD row is inside the trend range by construction. It backs the
  // Calendar view when the SELECTED window is too short to fill a calendar
  // (a 1-day window would otherwise render one cell), which is why it is
  // roster-gated exactly like dailyTeam (INV-53).
  const ytdTeam = {};     // iso -> blank()
  const ytdFrom = endDate.getFullYear() + '-01-01';
  // Roster members with ANY activity in the CURRENT window. This is the
  // team-average divisor the client uses (team-total / rosterAgentCount).
  // Matches the Individual Report's active-agent denominator (INV-27) so
  // the two reports compute the same per-agent baseline for identical
  // inputs -- counting all SELECTED roster members (incl. zero-activity
  // ones) understated the baseline (F1).
  const activeRosterCurr = {};   // agent -> true
  // R18 (owner ruling): manager call volume must NOT be factored into
  // PER-AGENT AVERAGES AND BENCHMARKS, but MUST stay in dept totals and
  // rates. A manager carried on the roster takes a token number of calls, so
  // including them in a per-agent baseline drags every teammate's "vs team"
  // comparison toward zero -- the reported symptom was the call-share
  // threshold. INV-26's `TEAM_AVG_EXCLUDES` / Dept Config "Team Avg Excludes"
  // already expressed this, but ONLY the Individual Report consumed it; this
  // report's comment even claimed its denominator "matches" IR's, which was
  // half-true and is exactly how the two drifted.
  //
  // So the exclusion applies to the BASELINE accumulators below and to
  // nothing else: `teamCurr` / `teamPrev` / `dailyTeam` / `monthlyTeam` /
  // `ytdTeam` / `deptAnsweredCurr` all keep every roster agent, so
  // `teamStats`, the trends and every dept rate are byte-unchanged.
  const teamAvgExcluded = {};
  (function () {
    try {
      (getTeamAvgExcludes_(dept) || []).forEach(function (n) {
        const t = String(n || '').trim();
        if (t) teamAvgExcluded[t] = true;   // exact roster-name match (INV-04)
      });
    } catch (e) {
      // Best-effort: an unreadable Dept Config must not lose the whole
      // report. It MUST log, though -- this catch first shipped silent and
      // swallowed a mistyped variable name, degrading to "no excludes" with
      // the report still rendering perfectly. A silent fallback to the
      // pre-fix numbers is the one failure mode this change must not have.
      Logger.log('teamAvgExcludes unavailable for %s (per-agent baseline keeps '
        + 'every roster agent): %s', dept, (e && e.message) || e);
    }
  })();
  const teamAvgBase = blank();     // per-agent baseline numerators
  const activeRosterAvg = {};      // agent -> true (baseline divisor members)
  let deptAnsweredExcluded = 0;    // excluded agents' answered, for the share benchmark
  // P8 (#94): the days each agent had ANY call on in the CURRENT window --
  // the divisor of every per-day vs-team comparison, credited by partial-day
  // marks. Team roster members and selected agents alike.
  const currDaysByAgent = {};
  // ...and each selected agent's PRIOR-window days, for their own vs-prior
  // comparison per credited day (owner 2026-11-16).
  const priorDaysByAgent = {};
  // R11-E (item 6): full-department answered total in the CURRENT window over
  // ALL active roster agents -- NOT just the selected ones. The share-of-
  // answered donut divides by this (and folds unselected agents into an
  // "Other" slice) so a given agent's share is the same whether the report is
  // run for the whole dept or a subset (it was previously a share of the
  // SELECTED agents' answered, which inflated shares on a partial selection).
  let deptAnsweredCurr = 0;
  // R11-E (item 4): per-agent monthly series for the per-agent trend line chart
  // (one line per selected agent, month axis = trendLabels). agent -> ym -> {}.
  const perAgentMonthly = {};
  // MD4 (F-b): per-agent DAILY buckets for the SELECTED window, so the trend
  // chart's "By agent" scope has a Daily view. agent -> iso -> {}.
  const perAgentDaily = {};

  for (let i = 0; i < srcRows.length; i++) {
    const row = srcRows[i];
    const dateIso = row.dateIso;
    if (!dateIso) continue;
    const agent = row.agent;
    if (!agent) continue;
    // Queue-sentinel rows (queue-only abandoned events) -- not real agents.
    if (/^A_Q_/.test(agent) || agent === 'Backup CSR') continue;
    // L5: the SELECTION gates only the per-agent card accumulators; every
    // TEAM accumulator (teamCurr/teamPrev/dailyTeam/monthlyTeam/ytdTeam/
    // teamAvgBase/deptAnsweredCurr/deptAnsweredExcluded) is WHOLE-ROSTER,
    // selection-independent. The old `if (!selectedSet) continue` above the
    // whole body made the team rollup, the gap-vs-team baseline and the
    // behind-team classification SELECTION-scoped, so a partial "Comparison
    // & agents" pick silently diverged from IR's whole-roster team average
    // -- while this file's own comments (and the R18 paragraph above)
    // claimed parity. Default full-roster runs are byte-identical.
    const isSelected = !!selectedSet[agent];
    const isTeamRoster = !!rosterSet[agent];   // exact INV-04 roster membership
    if (!isSelected && !isTeamRoster) continue;

    const inCurrent = (dateIso >= from && dateIso <= to);
    const inPrior   = (dateIso >= priorFrom && dateIso <= priorTo);
    const inTrend   = (dateIso >= trendFrom && dateIso <= trendTo);
    if (!inCurrent && !inPrior && !inTrend) continue;

    // Floater detection (INV-53): a selected non-roster agent only counts
    // if their col-D extensions overlap the dept's queue set.
    if (isSelected && !rosterSet[agent] && !agentMatchedViaQueue[agent]) {
      const rowExts = parseExtensions_(row.queueExt);
      for (let j = 0; j < rowExts.length; j++) {
        if (deptQueueExts[rowExts[j]]) { agentMatchedViaQueue[agent] = true; break; }
      }
    }

    const rung     = row.totalRung;
    const missed   = row.totalMissed;
    const answered = row.totalAnswered;
    const tttSec   = row.tttSec;
    const attTotal = answered > 0 ? row.attSec * answered : 0;

    // Current wins when a custom prior window overlaps the current
    // range (same else-if semantics as the Performance Report).
    if (inCurrent) {
      if (rung || missed || answered) {
        (currDaysByAgent[agent] || (currDaysByAgent[agent] = {}))[dateIso] = true;   // P8
      }
      if (isSelected) {
        const ag = perAgentCurr[agent];
        ag.rung += rung; ag.missed += missed; ag.answered += answered;
        ag.ttt += tttSec; ag.att_sum += attTotal;
      }
      // MD4 (F-b): the same gate as the monthly buckets below (selected ROSTER cards).
      if (isSelected && isTeamRoster) {
        const pad = perAgentDaily[agent] || (perAgentDaily[agent] = {});
        const padb = pad[dateIso] || (pad[dateIso] = { rung: 0, answered: 0, missed: 0 });
        padb.rung += rung; padb.answered += answered; padb.missed += missed;
      }
      if (isTeamRoster) {
        // R11-E (item 6): the donut denominator is the whole department.
        deptAnsweredCurr += (answered || 0);
        teamCurr.rung += rung; teamCurr.missed += missed; teamCurr.answered += answered;
        teamCurr.ttt += tttSec; teamCurr.att_sum += attTotal;
        if (rung || missed || answered) activeRosterCurr[agent] = true;
        // R18: the per-agent BASELINE skips excluded managers (see above).
        // Their calls still landed in teamCurr on the lines just above, so
        // the dept total keeps them.
        if (teamAvgExcluded[agent]) {
          deptAnsweredExcluded += answered;
        } else {
          teamAvgBase.rung += rung; teamAvgBase.missed += missed;
          teamAvgBase.answered += answered;
          teamAvgBase.ttt += tttSec; teamAvgBase.att_sum += attTotal;
          if (rung || missed || answered) activeRosterAvg[agent] = true;
        }
        var db = dailyTeam[dateIso] || (dailyTeam[dateIso] = blank());
        db.rung += rung; db.missed += missed; db.answered += answered;
        db.ttt += tttSec; db.att_sum += attTotal;
      }
    } else if (inPrior) {
      if (isSelected && (rung || missed || answered)) {
        (priorDaysByAgent[agent] || (priorDaysByAgent[agent] = {}))[dateIso] = true;
      }
      if (isSelected) {
        const ap = perAgentPrior[agent];
        ap.rung += rung; ap.missed += missed; ap.answered += answered;
        ap.ttt += tttSec; ap.att_sum += attTotal;
      }
      if (isTeamRoster) {
        teamPrev.rung += rung; teamPrev.missed += missed; teamPrev.answered += answered;
        teamPrev.ttt += tttSec; teamPrev.att_sum += attTotal;
      }
    }
    if (inTrend) {
      if (isTeamRoster) {
        // R17d: YTD daily buckets ride this pass (see ytdTeam above).
        if (dateIso >= ytdFrom) {
          var yb = ytdTeam[dateIso] || (ytdTeam[dateIso] = blank());
          yb.rung += rung; yb.missed += missed; yb.answered += answered;
          yb.ttt += tttSec; yb.att_sum += attTotal;
        }
        const ym0 = dateIso.slice(0, 7);
        const mb = monthlyTeam[ym0];
        if (mb) {
          mb.rung += rung; mb.missed += missed; mb.answered += answered;
          mb.ttt += tttSec; mb.att_sum += attTotal;
        }
      }
      // R11-E (item 4): per-agent monthly buckets (rung/answered/missed) for
      // the per-agent trend line chart, aligned to the same month axis.
      // Selected ROSTER cards only, matching the pre-L5 `isRoster` gate.
      if (isSelected && isTeamRoster) {
        const ym = dateIso.slice(0, 7);
        const pam = perAgentMonthly[agent] || (perAgentMonthly[agent] = {});
        const pamb = pam[ym] || (pam[ym] = { rung: 0, answered: 0, missed: 0 });
        pamb.rung += rung; pamb.answered += answered; pamb.missed += missed;
      }
    }
  }

  // --- Team stats with deltas (reuse deltaBlock_) --------------------
  const currPct = answerRatePct_(teamCurr.answered, teamCurr.missed, teamCurr.rung);   // DD-2: one formula
  const prevPct = answerRatePct_(teamPrev.answered, teamPrev.missed, teamPrev.rung);
  const currAtt = teamCurr.answered > 0 ? (teamCurr.att_sum  / teamCurr.answered)     : 0;
  const prevAtt = teamPrev.answered > 0 ? (teamPrev.att_sum  / teamPrev.answered)     : 0;
  const teamStats = {
    rung:     deltaBlock_(teamCurr.rung,     teamPrev.rung,     'volume',    String(teamCurr.rung)),
    missed:   deltaBlock_(teamCurr.missed,   teamPrev.missed,   'volume',    String(teamCurr.missed)),
    answered: deltaBlock_(teamCurr.answered, teamPrev.answered, 'volume',    String(teamCurr.answered)),
    pct:      deltaBlock_(currPct,           prevPct,           'pctPoints', currPct.toFixed(1) + '%'),
    ttt:      deltaBlock_(teamCurr.ttt,      teamPrev.ttt,      'volume',    formatSecondsHms_(teamCurr.ttt)),
    att:      deltaBlock_(currAtt,           prevAtt,           'volume',    formatSecondsHms_(currAtt)),
  };

  // MD4 (F-b): the day axis the per-agent daily series aligns to -- the SAME
  // keys trendDaily is built from below (dailyTeam is complete by here).
  const agentDailyKeys = Object.keys(dailyTeam).sort();

  // --- Per-agent cards ----------------------------------------------
  // ROSTER-ONLY report (matches the My Department table's Phase 14 flip,
  // commit 80e17da): queue-only floaters -- agents matched into the dept only
  // by a shared-queue extension overlap -- proved to be mostly false positives
  // in production (e.g. CSR agents who merely transfer INTO Service's queue),
  // so Insights drops them entirely; only the dept's own roster agents render.
  // The team rollup already gated on matchedViaRoster, so teamStats/trend are
  // unchanged -- this only removes floater cards (and off-dept crafted names,
  // which never matched roster anyway). queueOnlyAgentCount is therefore always
  // 0 here. Floaters remain available in IR/PR/CR (INV-53), same split as My
  // Department.
  // IDLE-2 (owner 2026-10-20, the insights v26 bump): on an agent-free run (the whole
  // dept, `opts.dropIdle`) an agent with no calls in the CURRENT window gets
  // no card -- an ex-employee kept on the roster, or (QUEUE_SPLIT_SCOPE=dept)
  // an agent on two rosters who worked only the other dept's queues. One
  // active the prior window rendered a 0 / 0 / 0 card marked "Slipping".
  // Nothing else moves: the team rollup, the team average and the charts
  // already skipped them. An explicit pick still gets its card.
  const dropIdle = !!(opts && opts.dropIdle);
  const visibleAgents = selectedAgents.filter(function (a) {
    if (!agentMatchedViaRoster[a]) return false;
    if (!dropIdle) return true;
    const c = perAgentCurr[a];
    return !!(c && (c.rung || c.missed || c.answered || c.ttt));
  });
  let depsByAgent = null;
  for (let i = 0; i < visibleAgents.length; i++) {
    if (agentMatchedViaQueue[visibleAgents[i]] && !agentMatchedViaRoster[visibleAgents[i]]) {
      depsByAgent = buildDeptsByAgent_();
      break;
    }
  }
  const agentData = visibleAgents.map(function (agent) {
    const c = perAgentCurr[agent], p = perAgentPrior[agent];
    const cPct = answerRatePct_(c.answered, c.missed, c.rung);   // DD-2
    const pPct = answerRatePct_(p.answered, p.missed, p.rung);
    const cAtt = c.answered > 0 ? (c.att_sum  / c.answered)     : 0;
    const pAtt = p.answered > 0 ? (p.att_sum  / p.answered)     : 0;
    const matchedViaRoster = !!agentMatchedViaRoster[agent];
    const matchedViaQueue  = !!agentMatchedViaQueue[agent];
    const sourceHomes = (matchedViaQueue && !matchedViaRoster && depsByAgent)
      ? (depsByAgent[agent] || []) : [];
    return {
      name: agent,
      matchedViaRoster: matchedViaRoster,
      matchedViaQueue:  matchedViaQueue,
      // R18: same field name IR uses, so the client's existing
      // 'EXCLUDED FROM TEAM AVG' pill works here unchanged (INV-26).
      excludedFromTeamAvg: !!teamAvgExcluded[agent],
      sourceHomes:      sourceHomes,
      // P8 (#94): { active, credited, partial, marks? } for the CURRENT window
      // -- the client compares volume with the team per credited day.
      days: agentDaysBlock_(agent, currDaysByAgent[agent]),
      daysPrior: agentDaysBlock_(agent, priorDaysByAgent[agent]),
      // Each metric is a deltaBlock_ (current vs prior), same shape the
      // team tiles use -- so the client renders both with one helper.
      metrics: {
        rung:     deltaBlock_(c.rung,     p.rung,     'volume',    String(c.rung)),
        missed:   deltaBlock_(c.missed,   p.missed,   'volume',    String(c.missed)),
        answered: deltaBlock_(c.answered, p.answered, 'volume',    String(c.answered)),
        pct:      deltaBlock_(cPct,       pPct,       'pctPoints', cPct.toFixed(1) + '%'),
        ttt:      deltaBlock_(c.ttt,      p.ttt,      'volume',    formatSecondsHms_(c.ttt)),
        att:      deltaBlock_(cAtt,       pAtt,       'volume',    formatSecondsHms_(cAtt)),
      },
      rawAnswered: c.answered,
      // R11-E (item 4): per-agent monthly series aligned to trendLabels/monthKeys
      // (null on a gap month), for the per-agent trend line chart.
      trendMonthly: monthKeys.map(function (m) {
        const b = (perAgentMonthly[agent] || {})[m];
        if (!b) return null;
        const pct = answerRatePct_(b.answered, b.missed, b.rung);   // DD-2
        return { rung: b.rung, answered: b.answered, missed: b.missed, pct: round1_(pct) };
      }),
      // MD4 (F-b): this agent's DAILY series for the selected window, aligned
      // to trendDaily.labels. null on a day with no row; the whole field is
      // null past the day cap or for an agent with no row in the window.
      trendDays: insAgentDaySeries_(perAgentDaily[agent], agentDailyKeys),
    };
  }).sort(function (a, b) { return b.rawAnswered - a.rawAnswered; });

  // --- Team insights vs prior (reuse buildTeamInsights_) -------------
  // On a length mismatch, drop the raw-volume insights (answered/missed
  // counts) -- they're not comparable across windows of different lengths.
  // Answer rate (%) and avg talk time (per-call average) stay.
  const teamInsights = buildTeamInsights_(
    { rung: teamCurr.rung, missed: teamCurr.missed, answered: teamCurr.answered, pct: currPct, att: currAtt },
    { rung: teamPrev.rung, missed: teamPrev.missed, answered: teamPrev.answered, pct: prevPct, att: prevAtt },
    { excludeVolume: lengthMismatch }
  );

  // --- 12-month team trend (powers tile sparklines + the trend chart;
  //     same shape as the Performance Report's trendData) -------------
  const trendLabels = monthKeys.map(function (m) {
    const parts = m.split('-');
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, 1);
    return Utilities.formatDate(d, TZ, 'MMM, yy');
  });
  const trendSeries = monthKeys.map(function (m) {
    const b = monthlyTeam[m];
    const pct = answerRatePct_(b.answered, b.missed, b.rung);   // DD-2
    const att = b.answered > 0 ? (b.att_sum  / b.answered)     : 0;
    return {
      rung:     b.rung,
      missed:   b.missed,
      answered: b.answered,
      pct:      pct,
      ttt:      b.ttt,
      att:      att,
    };
  });

  // Daily team series for the selected window (Daily view of the trend
  // chart). Same per-bucket shape as trendSeries; sorted oldest-first.
  const dailyKeys = Object.keys(dailyTeam).sort();
  const trendDailyLabels = dailyKeys.map(function (iso) { return iso.slice(5); });
  const trendDailySeries = dailyKeys.map(function (iso) {
    const b = dailyTeam[iso];
    const pct = answerRatePct_(b.answered, b.missed, b.rung);   // DD-2
    const att = b.answered > 0 ? (b.att_sum  / b.answered)     : 0;
    return { rung: b.rung, missed: b.missed, answered: b.answered, pct: pct, ttt: b.ttt, att: att };
  });

  // R17d: the YTD daily series, same per-bucket shape + 'MM-DD' label form as
  // trendDaily (unambiguous inside one calendar year), so the calendar
  // renderer consumes either without a second code path. Carries its own
  // from/to because it deliberately does NOT track the selected window.
  const ytdKeys = Object.keys(ytdTeam).sort();
  const trendYtd = {
    from: ytdFrom,
    to: isoOf(endDate),
    labels: ytdKeys.map(function (iso) { return iso.slice(5); }),
    series: ytdKeys.map(function (iso) {
      const b = ytdTeam[iso];
      const pct = answerRatePct_(b.answered, b.missed, b.rung);   // DD-2
      const att = b.answered > 0 ? (b.att_sum  / b.answered)     : 0;
      return { rung: b.rung, missed: b.missed, answered: b.answered, pct: pct, ttt: b.ttt, att: att };
    }),
  };

  const fmt = function (d) { return Utilities.formatDate(d, TZ, 'MMM d, yyyy'); };
  // Selected roster survivors -- used ONLY to derive the floater count.
  const selectedRosterCount = visibleAgents.filter(function (a) { return agentMatchedViaRoster[a]; }).length;
  // Team-average divisor: roster members with activity in the current
  // window (INV-27 / F1), not all selected roster members.
  const activeRosterCount = Object.keys(activeRosterCurr).length;
  // R18: the per-agent baseline, shipped ALONGSIDE (never instead of)
  // teamStats. teamStats is the dept rollup and keeps every roster agent;
  // this is what "vs team average" compares against. `pct` and `att` are
  // recomputed from the excluded-base sums rather than reused from
  // teamStats -- a rate over a different population is a different rate.
  const activeRosterAvgCount = Object.keys(activeRosterAvg).length;
  const avgPct = teamAvgBase.rung     > 0
    ? answerRatePct_(teamAvgBase.answered, teamAvgBase.missed, teamAvgBase.rung) : 0;   // DD-2
  const avgAtt = teamAvgBase.answered > 0
    ? (teamAvgBase.att_sum / teamAvgBase.answered) : 0;
  // P8 (#94): the baseline's divisor in credited AGENT-DAYS (the same
  // non-excluded active roster the sums above cover), so "vs team" can be
  // read per day worked instead of per window.
  let teamAvgAgentDays = 0;
  Object.keys(activeRosterAvg).forEach(function (a) {
    teamAvgAgentDays += agentDaysBlock_(a, currDaysByAgent[a]).credited;
  });
  const teamAvgBasis = {
    agents:   activeRosterAvgCount,
    agentDays: Math.round(teamAvgAgentDays * 100) / 100,
    rung:     teamAvgBase.rung,
    missed:   teamAvgBase.missed,
    answered: teamAvgBase.answered,
    ttt:      teamAvgBase.ttt,
    pct:      avgPct,
    att:      avgAtt,
    // Share of the DEPT's answered calls held by excluded agents. The client
    // subtracts it before splitting the remainder evenly, so the equal-share
    // benchmark describes the call-taking team without pretending the
    // manager's calls never happened.
    excludedAnsweredShare: deptAnsweredCurr > 0
      ? (deptAnsweredExcluded / deptAnsweredCurr) * 100 : 0,
    excluded: Object.keys(teamAvgExcluded).filter(function (n) {
      return !!activeRosterCurr[n];   // only those actually in this window
    }),
  };
  return {
    meta: {
      department: dept,
      from: from, to: to,
      agentDailyMaxDays: INSIGHTS_AGENT_DAILY_MAX_DAYS_,   // MD4 (F-b): why a long window has no by-agent Daily view
      exceptionDays: exceptionDaysMeta_(excInfo, from, to).length ? exceptionDaysMeta_(excInfo, from, to) : undefined,   // #81
      // QSV-5: { prior, months } when the narrowed selected window sits beside
      // an all-queue prior window or trend months; absent otherwise.
      queueSplitAllQueue: qsMixedBasis_(qsInfo) || undefined,
      priorFrom: priorFrom, priorTo: priorTo,
      comparisonMode: priorIsCustom ? 'custom' : 'prior',
      // F12: a custom prior window that OVERLAPS the current range silently
      // attributes the overlapping days to the current period only (the
      // inCurrent/else-if-inPrior branch). Flag it so the client can warn --
      // auto-adjacent priors are disjoint by construction, so this is custom-only.
      priorOverlap: priorIsCustom && (priorFrom <= to && from <= priorTo),
      currentDays: currentDays, priorDays: priorDays,
      // Working-day counts (Mon-Fri minus company holidays, INV-35's
      // countWorkingDays_). The client's trend-pill / triage / quiet
      // classification normalizes the VOLUME metrics per working day with
      // these (owner note: a raw answered-count drop caused purely by a
      // shorter/holiday-bearing window read as "Slipping" unfairly).
      currentWorkDays: currentWorkDays, priorWorkDays: priorWorkDays,
      lengthMismatch: lengthMismatch,
      trendStart: trendFrom, trendEnd: trendTo,
      agents: selectedAgents,
      rosterSize: roster.names.length,
      rosterAgentCount: activeRosterCount,
      // R18: the per-agent baseline (managers excluded per the owner
      // ruling). teamStats + rosterAgentCount stay the DEPT rollup.
      teamAvgBasis: teamAvgBasis,
      queueOnlyAgentCount: visibleAgents.length - selectedRosterCount,
      // R11-E (item 6): whole-department answered total (current window, all
      // active roster agents) -- the true denominator for the share donut.
      answeredDeptTotal: deptAnsweredCurr,
      generatedAt: new Date().toISOString(),
    },
    dateLabel:      fmt(startDate)      + ' - ' + fmt(endDate),
    priorDateLabel: fmt(priorStartDate) + ' - ' + fmt(priorEndDate),
    teamStats:    teamStats,
    agentData:    agentData,
    teamInsights: teamInsights,
    // UX-2: `months` (YYYY-MM per point) lets the brief find the latest WHOLE month.
    trendData:    { labels: trendLabels, series: trendSeries, months: monthKeys },
    // Daily team series (selected window) for the consolidated trend
    // chart's Monthly/Daily toggle. trendData stays the 12-mo monthly
    // series (parity-pinned); this is additive.
    trendDaily:   { labels: trendDailyLabels, series: trendDailySeries },
    // R17d: year-to-date daily series -- the Calendar view's source when
    // the selected window is too short to fill a calendar (below).
    trendYtd:     trendYtd,
    // Queue health (the QCD-into-Insights consolidation): the dept's
    // queue-level abandoned % / violations for the SAME window + prior
    // window, sourced from the same computeQcdReport_ the QCD modal
    // uses so the two surfaces can't disagree. null when the dept has
    // no mapped queues or the QCD sheet is missing (best-effort).
    queueHealth: insightsQueueHealth_(dept, from, to, priorFrom, priorTo),
  };
}

// UX-2 queue-wait rule (owner 2026-10-13, from probeBriefThresholds, Operator
// State #76): a queue's average answer time for the window is flagged when it
// is 1.5x or more its OWN median over the three whole months before the
// window starts -- never against the company average, which the probe showed
// penalises small queues on average answer and big ones on longest wait.
// Queues averaging under 5 calls a day are too noisy to judge (their daily
// figure swung 50-140%), and longest wait is never judged at all.
var INS_QUEUE_WAIT_RATIO_ = 1.5;
var INS_QUEUE_WAIT_MIN_CALLS_PER_DAY_ = 5;

/**
 * Pure. `row` is a computeQcdReport_ queueBreakdown row (avgAnswerSec,
 * totalCalls); `monthly` its trend buckets ({month, avgAnswerSec}); `daily`
 * its window days ({totalCalls}); `fromIso` the window start. Returns the
 * figures plus `flagged`, or `insufficient: true` when the three prior months
 * are not all on hand with answered calls.
 */
/**
 * MD4 (F-b): PURE. One agent's daily series aligned to `dayKeys` (ISO, the
 * keys trendDaily is built from): `[rung, answered, missed, pct]` per day,
 * null on a day the agent has no row. Compact tuples, not objects -- this
 * rides every Insights payload. Returns null (no series at all) for fewer
 * than two days, past INSIGHTS_AGENT_DAILY_MAX_DAYS_, or an agent with no
 * row in the window.
 */
function insAgentDaySeries_(byIso, dayKeys) {
  var keys = dayKeys || [];
  if (!byIso || keys.length < 2 || keys.length > INSIGHTS_AGENT_DAILY_MAX_DAYS_) return null;
  var any = false;
  var out = keys.map(function (iso) {
    var b = byIso[iso];
    if (!b) return null;
    any = true;
    return [b.rung, b.answered, b.missed, round1_(answerRatePct_(b.answered, b.missed, b.rung))];   // DD-2
  });
  return any ? out : null;
}

function insQueueWaitVerdict_(row, monthly, daily, fromIso) {
  var avg = Number(row && row.avgAnswerSec) || 0;
  var calls = Number(row && row.totalCalls) || 0;
  var activeDays = (daily || []).filter(function (d) { return (Number(d.totalCalls) || 0) > 0; }).length;
  var perDay = activeDays > 0 ? calls / activeDays : 0;
  var out = {
    avgAnswerSec: avg,
    callsPerDay: Math.round(perDay * 10) / 10,
    eligible: perDay >= INS_QUEUE_WAIT_MIN_CALLS_PER_DAY_,
    ownMedianSec: null, ratio: null, flagged: false, insufficient: false,
  };
  var startMonth = String(fromIso || '').slice(0, 7);
  var prior = (monthly || []).filter(function (m) { return m && m.month && m.month < startMonth; }).slice(-3);
  var vals = prior.map(function (m) { return Number(m.avgAnswerSec) || 0; });
  if (prior.length < 3 || vals.some(function (v) { return v <= 0; }) || avg <= 0) {
    out.insufficient = true;
    return out;
  }
  vals.sort(function (a, b) { return a - b; });
  out.ownMedianSec = vals[1];
  out.ratio = Math.round((avg / vals[1]) * 100) / 100;
  out.flagged = out.eligible && (avg / vals[1]) >= INS_QUEUE_WAIT_RATIO_;
  return out;
}

/**
 * Best-effort queue-level rollup for the Insights "Queue health"
 * section. Reuses computeQcdReport_ (QCDReport.gs, flat global scope)
 * for the current AND prior windows -- never throws; null hides the
 * section client-side. INV-51 rollup semantics (sub-queues included).
 * NOTE: totals.violations from computeQcdReport_ is MONTH-TO-DATE
 * (INV-51), so it's surfaced as violationsMtd; the per-queue rows'
 * `violations` are selected-range counts with their violationDates.
 */
function insightsQueueHealth_(dept, from, to, priorFrom, priorTo) {
  try {
    if (typeof computeQcdReport_ !== 'function') return null;
    // F8: a MISSING `QCD Historical Data` sheet is a benign "this install has
    // no QCD data yet" state (fresh install / mid-setup), not a compute error
    // -- treat it like unmapped (null, hide). Only an UNEXPECTED throw with the
    // sheet present is surfaced as {error:true} below, so a real data problem
    // isn't masked as a normal empty.
    // R8-C3 (the F-35 treatment, applied to QCD): hard-require the sheet
    // only when it IS the read source. With QCD_READ_SOURCE=neon,
    // computeQcdReport_ reads qcd_history and the sheet may be trimmed --
    // the unconditional check silently hid Queue health for every dept
    // despite Neon being fully populated (and this is managers' ONLY queue
    // surface since the QCD retirement).
    const _qcdSrc = (typeof getQcdReadSource_ === 'function') ? getQcdReadSource_() : 'sheet';
    if (_qcdSrc !== 'neon') {
      const _ss = (typeof openSpreadsheet_ === 'function') ? openSpreadsheet_() : null;
      if (_ss && !_ss.getSheetByName('QCD Historical Data')) return null;
    }
    // Always separate sub-queues (seq #5 semantics): children are shown as
    // their own lines/rows + EXCLUDED from the dept total. The user-facing
    // "Include sub-queues" toggle was retired here too.
    const cur = computeQcdReport_(dept, from, to, /*includeSub=*/ true, /*separate=*/ true);
    if (!cur || !cur.meta) return null;
    // v18 (QCD retirement): an UNMAPPED dept is signaled explicitly so the
    // client can render the "no queues mapped" hint (+ admin Dept Config
    // CTA) the retired QCD modal used to show -- Insights Queue health is
    // now the only place a manager learns their dept needs mapping. A
    // missing QCD sheet (above) stays null = silently hidden.
    if (cur.meta.unmapped) return { unmapped: true };
    let prior = null;
    try { prior = computeQcdReport_(dept, priorFrom, priorTo, true, true); }
    catch (e) {
      // DATA-3: a failed prior read renders as priorTotals:null -- the same as
      // "no prior data" -- so flag it and getInsightsReport skips the put.
      noteQcdSnapshotReadFailed_('Insights prior Queue health', e);
      prior = null;
    }
    const pick = function (t) {
      t = t || {};
      return {
        totalCalls:      Number(t.totalCalls) || 0,
        totalAnswered:   Number(t.totalAnswered) || 0,
        abandoned:       Number(t.abandoned) || 0,
        abandonedPct:    Number(t.abandonedPct) || 0,
        abandonedPctStr: t.abandonedPctStr || '0.00%',
        longestWait:     t.longestWait || '0:00:00',
        avgAnswer:       t.avgAnswer || '0:00:00',
      };
    };
    // Compact trend: the monthly abandoned-% series per queue + the
    // dept total, sliced out of the same trendData the QCD chart uses
    // (abandoned % is the queue metric with a company standard -- the
    // 5% line -- so it's the one the compact chart shows; the QCD
    // Report keeps the full metric tabs + daily view).
    let trend = null;
    const td = cur.trendData;
    if (td && Array.isArray(td.labels) && td.labels.length) {
      const qList = cur.meta.queues || [];
      // Generic per-field extractors so the queue-view metric sub-selector
      // (consolidation Phase 1, gap 1) can render Abandoned % / Total Calls /
      // Violations from the SAME monthly/daily buckets (each carries all three).
      const monthlyPerQueue = function (field) {
        const out = {};
        qList.forEach(function (q) {
          const m = td.perQueue && td.perQueue[q] && td.perQueue[q].monthly;
          if (m) out[q] = m.map(function (b) { return round1_(b[field]); });
        });
        return out;
      };
      const monthlyTotal = function (field) {
        return (td.series || []).map(function (b) { return round1_(b[field]); });
      };
      const secsOrNull = function (v) { v = Number(v); return v > 0 ? Math.round(v) : null; };
      const monthlySecs = function (field) {
        return (td.series || []).map(function (b) { return secsOrNull(b[field]); });
      };
      const monthlySecsPerQueue = function (field) {
        const out = {};
        qList.forEach(function (q) {
          const m = td.perQueue && td.perQueue[q] && td.perQueue[q].monthly;
          if (m) out[q] = m.map(function (b) { return secsOrNull(b[field]); });
        });
        return out;
      };
      trend = {
        labels: td.labels,
        // Abandoned % is the DEFAULT/legacy series (drives the forecast +
        // back-compat with the existing "by queue" chart path).
        total: monthlyTotal('abandonedPct'),
        perQueue: monthlyPerQueue('abandonedPct'),
        // gap 1: the other two queue metrics, same monthly structure, read by
        // the client when the queue-view sub-selector picks them.
        metrics: {
          totalCalls: { total: monthlyTotal('totalCalls'), perQueue: monthlyPerQueue('totalCalls') },
          violations: { total: monthlyTotal('violations'), perQueue: monthlyPerQueue('violations') },
          // P6 (owner 2026-11-13): the two answer-time metrics, in SECONDS,
          // null where a month had none (a gap in the line, never a dip to
          // zero). Avg answer is answered-weighted (RPT-8); the longest wait
          // is a MAX -- the dept total is the max across its own queues.
          avgAnswer:   { total: monthlySecs('avgAnswerSec'),   perQueue: monthlySecsPerQueue('avgAnswerSec') },
          longestWait: { total: monthlySecs('longestWaitSec'), perQueue: monthlySecsPerQueue('longestWaitSec') },
        },
      };
      // Daily view -- selected range scoped. dailyTotal (abandoned %) also
      // feeds the days-to-violation forecast, so it stays the default series.
      const daily = cur.dailySeries || [];
      if (daily.length) {
        const dailyPerQueueOf = function (field) {
          const out = {};
          qList.forEach(function (q) {
            const dq = cur.perQueue && cur.perQueue[q] && cur.perQueue[q].daily;
            if (dq) out[q] = dq.map(function (d) { return round1_(d[field]); });
          });
          return out;
        };
        const dailyTotalOf = function (field) {
          return daily.map(function (d) { return round1_(d[field]); });
        };
        trend.dailyLabels = daily.map(function (d) { return d.date; });
        trend.dailyTotal  = dailyTotalOf('abandonedPct');
        trend.dailyPerQueue = dailyPerQueueOf('abandonedPct');
        trend.metrics.totalCalls.dailyTotal    = dailyTotalOf('totalCalls');
        trend.metrics.totalCalls.dailyPerQueue = dailyPerQueueOf('totalCalls');
        trend.metrics.violations.dailyTotal    = dailyTotalOf('violations');
        trend.metrics.violations.dailyPerQueue = dailyPerQueueOf('violations');
        // P6: the daily answer times arrive as compact arrays on the same
        // date axis (QCDReport's dailyAnswerTimes); an older shape has none.
        const dat = cur.dailyAnswerTimes;
        if (dat && dat.total && (dat.total.avgAnswerSec || []).length === daily.length) {
          const dailyAtPerQueue = function (field) {
            const out = {};
            qList.forEach(function (q) {
              const a = dat.perQueue && dat.perQueue[q] && dat.perQueue[q][field];
              if (a) out[q] = a;
            });
            return out;
          };
          trend.metrics.avgAnswer.dailyTotal      = dat.total.avgAnswerSec;
          trend.metrics.avgAnswer.dailyPerQueue   = dailyAtPerQueue('avgAnswerSec');
          trend.metrics.longestWait.dailyTotal    = dat.total.longestWaitSec;
          trend.metrics.longestWait.dailyPerQueue = dailyAtPerQueue('longestWaitSec');
        }
      }

    }
    return {
      hasSubQueues:       !!cur.meta.hasSubQueues,
      subQueuesSeparated: true,
      // R18 (item 8): the YEAR-TO-DATE daily dept-total rows, SAME shape as
      // dailySeries so the calendar reads either through one code path. This
      // is what makes the Calendar view available for Queue: Abandoned % at
      // any window length -- the team metrics got the equivalent in R17d
      // (trendYtd), and the queue metric was gated out then only because no
      // YTD queue series existed. It costs no extra read: QCDReport
      // accumulates it inside the 12-month trend pass it already runs.
      ytdDailySeries:     cur.ytdDailySeries || [],
      queues:        cur.meta.queues || [],
      totals:        pick(cur.totals),
      priorTotals:   prior && prior.meta && !prior.meta.unmapped ? pick(prior.totals) : null,
      violationsMtd: Number(cur.totals && cur.totals.violations) || 0,
      trend:         trend,
      // Consolidation Phase 1 (gap 3): the per-day numeric series the QCD
      // Report renders as its daily table -- selected-range scoped, dept-OWN
      // queues (separateSubQueues). Lets Insights Queue health show the same
      // daily numbers the QCD modal does (not just the chart series).
      dailySeries:   cur.dailySeries || [],
      perQueue: (cur.queueBreakdown || []).map(function (q) {
        return {
          queue:            q.queue,
          subDept:          q.subDept || null,
          totalCalls:       q.totalCalls,
          // Secondary metrics (#1): surfaced only in the per-queue expand +
          // the dept-total secondary line, not the headline tiles/columns.
          totalAnswered:    q.totalAnswered,
          longestWait:      q.longestWait,
          avgAnswer:        q.avgAnswer,
          abandoned:        q.abandoned,
          abandonedPct:     q.abandonedPct,
          abandonedPctStr:  q.abandonedPctStr,
          violations:       q.violations,
          violationDates:   q.violationDates || [],
          // Round-16 (sub-queue drill fix): this queue's OWN per-day rows
          // (same zero-filled date axis as dailySeries, F-15) so a
          // violation-date click can scope the Daily breakdown to the
          // clicked queue -- the dept-total series shows the PARENT dept's
          // numbers for that day, which for a sub-queue row (A_Q_Spanish
          // under CSR) read as the wrong queue's data. Additive field; the
          // client falls back to the unscoped jump when absent (a stale
          // <=6 h cached payload).
          daily:            (cur.perQueue && cur.perQueue[q.queue] && cur.perQueue[q.queue].daily) || [],
          // UX-2: this queue's avg answer against its OWN prior-3-month
          // median -- the brief's queue-wait rule (owner 2026-10-13).
          wait: insQueueWaitVerdict_(q,
                  (td && td.perQueue && td.perQueue[q.queue] && td.perQueue[q.queue].monthly) || [],
                  (cur.perQueue && cur.perQueue[q.queue] && cur.perQueue[q.queue].daily) || [],
                  from),
          // 4c: the call source driving the most abandons in this queue
          // (from the 4a bySource breakdown). Null when no sub-source has
          // any abandons -- the client renders nothing in that case.
          topAbandonSource: insTopAbandonSource_(q.bySource),
          // Consolidation Phase 1 (gap 2): the FULL per-call-source breakdown
          // (Overall + CSR / Ad-campaign / New Call Menu / Non-CSR ...) so the
          // Insights queue row can expand into the same subtable the QCD modal
          // shows -- not just the single topAbandonSource annotation.
          bySource:         q.bySource || [],
        };
      }),
    };
  } catch (e) {
    // F8: distinguish a genuine COMPUTE FAILURE from the legitimate "no mapped
    // queues" empty (which returns null above and hides the section). A real
    // QCD read/compute error returns a distinct {error:true} so the client can
    // render an "unavailable" note instead of silently hiding it as if the
    // dept simply had no queues -- which would mask a real data problem.
    Logger.log('insightsQueueHealth_ (best-effort): ' + (e && e.message ? e.message : e));
    return { error: true };
  }
}

/**
 * 4c: from a queue's per-call-source breakdown (bySource, added by 4a),
 * pick the source contributing the most ABANDONED calls -- excluding the
 * 'Overall' (Total Calls) roll-up row. Returns a compact descriptor for
 * the Queue health annotation, or null when no sub-source has any
 * abandons (so the client renders nothing). Directional, not a precise
 * decomposition: sub-source abandon counts needn't sum to Overall.
 */
function insTopAbandonSource_(bySource) {
  if (!Array.isArray(bySource)) return null;
  let best = null;
  bySource.forEach(function (s) {
    if (!s || s.isOverall) return;            // skip the Total-Calls roll-up
    const ab = Number(s.abandoned) || 0;
    if (ab <= 0) return;
    if (!best || ab > best.abandoned) {
      best = { source: s.source, abandoned: ab, totalCalls: Number(s.totalCalls) || 0,
               abandonedPctStr: s.abandonedPctStr || '0.00%' };
    }
  });
  return best;
}

function emptyInsights_(dept, from, to, priorFrom, priorTo, selectedAgents,
                        monthKeys, priorIsCustom) {
  const roster = getRosterForDepartment_(dept);
  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;
  const zeroMetric = function (formatted, type) {
    return { val: 0, prev: 0, formatted: formatted, delta: 0, deltaPct: 0, type: type };
  };
  const zeroMetrics = function () {
    return {
      rung:     zeroMetric('0', 'volume'),
      missed:   zeroMetric('0', 'volume'),
      answered: zeroMetric('0', 'volume'),
      pct:      zeroMetric('0.0%', 'pctPoints'),
      ttt:      zeroMetric('0:00:00', 'volume'),
      att:      zeroMetric('0:00:00', 'volume'),
    };
  };
  // Match the populated path's trendData shape so the client chart /
  // sparklines render an empty axis instead of throwing on a no-data day.
  const trendLabels = (monthKeys || []).map(function (m) {
    const p = m.split('-');
    const d = new Date(Number(p[0]), Number(p[1]) - 1, 1);
    return Utilities.formatDate(d, TZ, 'MMM, yy');
  });
  const trendSeries = trendLabels.map(function () {
    return { rung: 0, missed: 0, answered: 0, pct: 0, ttt: 0, att: 0 };
  });
  return {
    meta: {
      department: dept, from: from, to: to,
      priorFrom: priorFrom, priorTo: priorTo,
      comparisonMode: priorIsCustom ? 'custom' : 'prior',
      currentDays: 0, priorDays: 0,
      currentWorkDays: 0, priorWorkDays: 0,
      lengthMismatch: false,
      trendStart: from, trendEnd: to,
      agents: selectedAgents,
      rosterSize: roster.names.length,
      rosterAgentCount: 0, queueOnlyAgentCount: 0,
      teamAvgBasis: { agents: 0, agentDays: 0, rung: 0, missed: 0, answered: 0, ttt: 0,
                      pct: 0, att: 0, excludedAnsweredShare: 0, excluded: [] },
      generatedAt: new Date().toISOString(),
    },
    dateLabel: from + ' - ' + to,
    priorDateLabel: priorFrom + ' - ' + priorTo,
    teamStats: zeroMetrics(),
    // Only roster members can appear in an empty sheet (floaters need a
    // confirmable queue-overlap row, which doesn't exist here).
    agentData: selectedAgents.filter(function (a) { return !!rosterSet[a]; }).map(function (a) {
      return {
        name: a, matchedViaRoster: true, matchedViaQueue: false, sourceHomes: [],
        days: { active: 0, credited: 0, partial: 0 },   // P8: the populated shape
        daysPrior: { active: 0, credited: 0, partial: 0 },
        metrics: zeroMetrics(), rawAnswered: 0,
      };
    }),
    teamInsights: [],
    trendData: { labels: trendLabels, series: trendSeries, months: monthKeys || [] },
    // F5: mirror the populated computeInsights_ shape so a no-data day returns
    // every top-level field. The client already guards both (insRenderQueueHealth_
    // early-returns on a null `queueHealth`; the trend view checks
    // `data.trendDaily && ...`), so this is shape-consistency, not a crash fix --
    // but other empty-shapes (emptyCompareRanges_) mirror their populated shape
    // and this one should too. trendDaily empty mirrors trendData's empty form;
    // queueHealth null is what insightsQueueHealth_ returns when unmapped.
    trendDaily: { labels: [], series: [] },
    trendYtd: { labels: [], series: [], from: '', to: '' },   // R17d (shape consistency)
    queueHealth: null,
  };
}

/**
 * Emails the captured Insights Report PNG to the active user. Same
 * pattern as the Performance / Individual email-export paths.
 */
/**
 * Emails the Insights report to the requester as a SERVER-RENDERED HTML report
 * (department rollup KPI tiles + per-agent delta table), NOT an html2canvas
 * screenshot. The screenshot path mis-rendered the per-agent card bars in mail
 * clients; rendering the report HTML server-side (reusing the digest's
 * renderInsightsEmailBody_) is robust and email-native. Recomputes the report
 * from the same params the modal used (department / from / to / agents / prior
 * window), so it always matches what the user is looking at. Charts stay in the
 * web app (Copy image / Print). Mirrors getInsightsReport's request validation.
 */
function sendInsightsReportEmail(req) {
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  if (user.role === 'none') throw new Error('Not authorized.');
  assertReportEmailThrottle_(email);   // SEC-2

  const dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  assertReportRangeCap_(from, to);   // SEC-1

  const customPriorFrom = String((req && req.priorFrom) || '').trim();
  const customPriorTo   = String((req && req.priorTo)   || '').trim();
  if (customPriorFrom || customPriorTo) {
    if (!isIsoDate_(customPriorFrom) || !isIsoDate_(customPriorTo)) {
      throw new Error('priorFrom/priorTo must be YYYY-MM-DD.');
    }
    // F-33: getInsightsReport enforces this order check; the email path
    // omitted it, so a reversed pair reached computeInsights_ where
    // `inPrior` was never true -- the emailed report silently rendered
    // prior = 0 everywhere (every volume delta +100%) instead of erroring
    // like the on-screen path.
    if (customPriorFrom > customPriorTo) {
      throw new Error('priorFrom must be on or before priorTo.');
    }
    assertReportRangeCap_(customPriorFrom, customPriorTo, null, 'Prior range');   // SEC-1
    assertReportSpanCap_(from, to, customPriorFrom, customPriorTo);              // DL-4
  }

  const roster = getRosterForDepartment_(dept);
  // Agent-free run defaults to the full roster (INV-45), mirroring
  // getInsightsReport so the emailed report matches the on-screen one.
  const selectedAgents = resolveInsightsAgents_(req && req.agents, roster);
  if (!selectedAgents.length) throw new Error('No agents on this department\'s roster.');

  // R16c (owner): the separate 'summary' style is RETIRED -- the two emails
  // were near-duplicates. ONE consolidated email now: takeaway + rollup
  // tiles + the behind-team-average list (the summary's unique value) + the
  // per-agent table filtered to agents WITH activity. A legacy req.style is
  // simply ignored.
  // IDLE-2: same rule as the on-screen run, so the email matches it.
  const agentFree = !((req && Array.isArray(req.agents)) ? req.agents : []).some(function (n) { return String(n || '').trim(); });
  const data = computeInsights_(dept, from, to, selectedAgents, roster,
                                customPriorFrom, customPriorTo, { dropIdle: agentFree });
  const dateLabel  = (data && data.dateLabel) || (from + ' - ' + to);
  const priorLabel = (data && data.priorDateLabel) || 'the prior period';

  // Round-16 (owner): both variants render in the EmailKit house style (the
  // Daily Call Queue Report's design language) -- kicker/title header, tinted
  // KPI tiles with delta sub-lines, an agent table with the volume tally, a
  // bulletproof CTA. The manager DIGEST keeps the older renderInsightsEmail*
  // renderers in Digest.gs unchanged; this restyle is the Insights page's
  // caller-requested emails only.
  const dashboardUrl = PropertiesService.getScriptProperties().getProperty('DASHBOARD_URL') || '';
  const takeaway = digestTakeaway_((data && data.teamStats) || {});
  const htmlBody = ekShellHtml_({
    band: { tone: 'neutral', glyph: '&#9776;' },   // R30: uniform banded header
    kicker: 'Call Data · Insights',
    title: dept,
    subtitle: dateLabel + ' · vs ' + priorLabel,
    preheader: takeaway || ('Insights for ' + dept + ' · ' + dateLabel),
    rowsHtml: ekExceptionNoteRow_(data && data.meta && data.meta.exceptionDays)   // EXC-3 (#81)
      + insEmailReportRows_(data),
    ctaUrl: dashboardUrl ? dashboardUrl + '#/report/insights' : '',
    ctaLabel: 'Open the Insights report',
    footerHtml: 'Requested from the Insights page — sent only to you, not a subscription. '
      + 'Charts (trend, share, per-agent) live in the web app via Copy image / Print.',
  });

  sendAppEmail_({ to: email,
    subject: 'Insights Report: ' + dateLabel,
    htmlBody: htmlBody });
  return { to: email };
}

/** Delta chip for a computeInsights_ stat, in kit colors (mirrors
 * digestDeltaHtml_'s semantics: deltaPct, pctPoints suffix, 0.05 floor). */
function insEkDelta_(stat, valence) {
  const s = stat || {};
  const dp = Number(s.deltaPct || 0);
  if (Math.abs(dp) < 0.05) return '<span style="color:#9aa6b2;font-size:11px;">&ndash;</span>';
  const goodWhenUp = valence === 'pos' ? true : (valence === 'neg' ? false : null);
  return ekDeltaHtml_(dp, { goodWhenUp: goodWhenUp, suffix: s.type === 'pctPoints' ? ' pts' : '%', vs: '' });
}

/** The takeaway callout + team KPI row shared by both email variants. */
function insEmailHeadRows_(data) {
  const t = (data && data.teamStats) || {};
  const takeaway = digestTakeaway_(t);
  const dp = Number((t.pct && t.pct.deltaPct) || 0);
  const tone = !takeaway || Math.abs(dp) < 0.05 ? 'neutral' : (dp > 0 ? 'good' : 'warn');
  let target = ANSWER_TARGET_DEFAULT;
  try {
    target = Number(getAnswerStandardFor_(((data || {}).meta || {}).department || null).target)
      || ANSWER_TARGET_DEFAULT;
  } catch (e) { /* seed */ }
  const pctVal = Number((t.pct && t.pct.val) || 0);
  const hasCalls = Number((t.rung && t.rung.val) || 0) > 0;
  const sub = function (stat, valence) {
    const d = insEkDelta_(stat, valence);
    return ekKpiSub_(d + '<span style="color:' + EK_C_.mut + ';"> vs prior</span>');
  };
  const kpis = '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>'
    + ekKpiTd_('% answered', String((t.pct && t.pct.formatted) || '—'), {
        tone: hasCalls ? (pctVal >= target ? 'good' : 'bad') : 'neutral',
        subHtml: sub(t.pct, 'pos'), pad: 'padding-right:6px;' })
    + ekKpiTd_('Answered', String((t.answered && t.answered.formatted) || '0'), {
        subHtml: sub(t.answered, 'pos'), pad: 'padding:0 3px;' })
    + ekKpiTd_('Missed', String((t.missed && t.missed.formatted) || '0'), {
        subHtml: sub(t.missed, 'neg'), pad: 'padding:0 3px;' })
    + ekKpiTd_('Avg talk time', String((t.att && t.att.formatted) || '—'), {
        subHtml: sub(t.att, 'neu'), pad: 'padding-left:6px;' })
    + '</tr></table>';
  // Name the comparison window under the tiles -- the deltas mean nothing
  // without it, and the digest (which reuses these rows) has no subtitle
  // carrying it.
  const priorCap = '<div style="font:10px ' + EK_SANS_ + ';color:#9aa6b2;padding-top:6px;">'
    + ekEsc_('Deltas vs ' + ((data && data.priorDateLabel) || 'the prior period')) + '</div>';
  return (takeaway ? ekRow_(ekCalloutHtml_('At a glance', ekEsc_(takeaway), tone), '16px 26px 0') : '')
    + ekRow_(kpis + priorCap);
}

/** Consolidated body rows (R16c -- the separate summary email is retired):
 * head (takeaway + KPI tiles) + the behind-team-average list (the summary's
 * unique value) + the per-agent tally/delta table, filtered to agents WITH
 * activity in the window (owner: zero-activity roster rows added length,
 * not information -- the legend says how many were hidden). NB the manager
 * DIGEST's insights format reuses these rows (digestInsightsHtml_), so it
 * inherits both the behind-team block and the active-only filter. */
function insEmailReportRows_(data) {
  const C = EK_C_, sans = EK_SANS_;
  const allAgents = (data && data.agentData) || [];
  const agents = allAgents.filter(function (a) {
    const m = a.metrics || {};
    return (Number(m.answered && m.answered.val) || 0)
         + (Number(m.missed && m.missed.val) || 0)
         + (Number(m.rung && m.rung.val) || 0) > 0;
  });
  const hidden = allAgents.length - agents.length;
  let maxVol = 0;
  agents.forEach(function (a) {
    const m = a.metrics || {};
    const v = (Number(m.answered && m.answered.val) || 0) + (Number(m.missed && m.missed.val) || 0);
    if (v > maxVol) maxVol = v;
  });
  const unit = ekTallyUnit_(maxVol);
  let tbl = ekTheadRow_([
    { label: 'Agent' },
    { label: 'Answered vs missed', pad: '8px' },
    { label: '% Ans', align: 'right', pad: '8px' },
    { label: 'ATT', align: 'right' },
  ]);
  if (!agents.length) {
    tbl += '<tr><td colspan="4" style="padding:10px 12px;font:12px ' + sans + ';color:' + C.mut + ';border-top:1px solid ' + C.rowline + ';">No agent activity in this window.</td></tr>';
  }
  agents.forEach(function (a) {
    const m = a.metrics || {};
    const ans = Number(m.answered && m.answered.val) || 0;
    const mis = Number(m.missed && m.missed.val) || 0;
    const tail = '<span style="color:' + C.ink + ';">' + ekFmtInt_(ans) + '</span>'
      + '<span style="color:' + C.mut + ';"> / </span>'
      + '<span style="color:' + (mis > 0 ? C.bad : C.mut) + ';">' + ekFmtInt_(mis) + '</span>';
    tbl += '<tr>'
      + '<td style="padding:6px 12px;font:12px ' + sans + ';color:' + C.ink + ';border-top:1px solid ' + C.rowline + ';white-space:nowrap;">' + ekEsc_(a.name) + '</td>'
      + '<td style="padding:6px 8px;border-top:1px solid ' + C.rowline + ';">'
      +   ((ans + mis) > 0 ? ekTallyHtml_(ans, mis, unit, { tailHtml: tail })
                           : '<span style="font:11px ' + sans + ';color:' + C.mut + ';">no calls</span>')
      + '</td>'
      + '<td align="right" style="padding:6px 8px;font:12px ' + sans + ';color:' + C.ink + ';border-top:1px solid ' + C.rowline + ';white-space:nowrap;">'
      +   ekEsc_(String((m.pct && m.pct.formatted) || '–')) + ' ' + insEkDelta_(m.pct, 'pos') + '</td>'
      + '<td align="right" style="padding:6px 12px;font:12px ' + sans + ';color:' + C.ink + ';border-top:1px solid ' + C.rowline + ';white-space:nowrap;">'
      +   ekEsc_(String((m.att && m.att.formatted) || '–')) + ' ' + insEkDelta_(m.att, 'neu') + '</td>'
      + '</tr>';
  });
  const legend = '<div style="font:10px ' + sans + ';color:#9aa6b2;padding:8px 2px 0;">'
    + ekEsc_((unit > 1 ? 'each block ≈ ' + unit + ' calls · ' : '')
      + 'deltas compare against the prior window in the header'
      + (hidden > 0 ? ' · ' + hidden + ' agent' + (hidden === 1 ? '' : 's')
          + ' with no calls this window hidden' : '')) + '</div>';
  return insEmailHeadRows_(data)
    + insEmailBehindBlock_(data)
    + ekRow_('<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid ' + C.line + ';border-radius:10px;border-collapse:separate;overflow:hidden;">'
        + tbl + '</table>' + legend, '18px 26px 6px');
}

/** Behind-the-team-average block (ex-summary email's unique value, R16c):
 * the agents under the team's answer rate (min-volume gated), worst first,
 * or a good-toned callout when nobody is behind. Returns a full ekRow_. */
function insEmailBehindBlock_(data) {
  const C = EK_C_, sans = EK_SANS_;
  const t = (data && data.teamStats) || {};
  // R18: measure against the excluded-manager baseline (meta.teamAvgBasis,
  // INV-26 reaching Insights), NOT the dept rate -- and never list an
  // excluded manager as "behind" a benchmark they sit outside of. The email
  // and the on-screen cards must not disagree about who is behind.
  const basis = (data && data.meta && data.meta.teamAvgBasis) || null;
  const teamPct = (basis && basis.agents > 0)
    ? (Number(basis.pct) || 0)
    : Number((t.pct && t.pct.val) || 0);
  const behind = ((data && data.agentData) || []).filter(function (a) {
    const m = a.metrics || {};
    const vol = (Number(m.answered && m.answered.val) || 0)
              + (Number(m.missed && m.missed.val) || 0);
    return !a.excludedFromTeamAvg
        && vol >= INSIGHTS_EMAIL_MIN_CALLS_
        && (Number(m.pct && m.pct.val) || 0) < teamPct;
  }).sort(function (a, b) {
    return (Number(a.metrics.pct && a.metrics.pct.val) || 0)
         - (Number(b.metrics.pct && b.metrics.pct.val) || 0);
  });
  let block;
  if (!behind.length) {
    block = ekCalloutHtml_('Behind the team average',
      'No agent is behind the team average this window.', 'good');
  } else {
    let tbl = ekTheadRow_([
      { label: 'Agent' },
      { label: '% Ans', align: 'right', pad: '8px' },
      { label: 'Gap', align: 'right' },
    ]);
    behind.forEach(function (a) {
      const pct = Number(a.metrics.pct && a.metrics.pct.val) || 0;
      const gap = Math.round(teamPct - pct);
      tbl += '<tr>'
        + '<td style="padding:6px 12px;font:12px ' + sans + ';color:' + C.ink + ';border-top:1px solid ' + C.rowline + ';white-space:nowrap;">' + ekEsc_(a.name) + '</td>'
        + '<td align="right" style="padding:6px 8px;font:12px ' + sans + ';color:' + C.ink + ';border-top:1px solid ' + C.rowline + ';">'
        +   ekEsc_(String((a.metrics.pct && a.metrics.pct.formatted) || '–')) + '</td>'
        + '<td align="right" style="padding:6px 12px;font:bold 12px ' + sans + ';color:' + C.watch + ';border-top:1px solid ' + C.rowline + ';white-space:nowrap;">'
        +   (gap > 0 ? gap + ' pts behind' : 'behind') + '</td>'
        + '</tr>';
    });
    // R16c: mid-email now (between the tiles and the full table), so the
    // table needs its own label -- the ex-summary email's subject carried it.
    block = '<div style="font:bold 11px ' + sans + ';color:' + C.mut
      + ';text-transform:uppercase;letter-spacing:0.06em;padding:0 2px 6px;">Behind the team average</div>'
      + '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border:1px solid ' + C.line + ';border-radius:10px;border-collapse:separate;overflow:hidden;">'
      + tbl + '</table>';
  }
  const note = '<div style="font:10px ' + sans + ';color:#9aa6b2;padding:8px 2px 0;">'
    + ekEsc_('Answer rate below the team average this window, minimum '
      + INSIGHTS_EMAIL_MIN_CALLS_ + ' answerable calls. The full per-agent table follows below.')
    + '</div>';
  return ekRow_(block + note, '18px 26px 0');
}
