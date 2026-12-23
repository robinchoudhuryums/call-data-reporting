/**
 * Missed Calls Report - server-side data.
 *
 * Migration of MissedCallsReport.js from the legacy DQE Report Apps Script
 * project. Reads the 19 missed-call time-slot columns (K-AC) and the
 * abandoned-missed-times column (AF) from DQE Historical Data, filtering
 * by the same date + scope rules as the main dashboard.
 *
 * Public entry (callable via google.script.run):
 *   getMissedCallsReport({ department, from, to, scope })
 *
 * Returns:
 *   {
 *     meta: { department, from, to, scope, rosterSize, rowsMatched,
 *             agentCount, totalMissed, generatedAt, cacheHit, computeMs },
 *     agents: [{ name, missedTimes: [{ date, time, label, abandoned }], total }],
 *     chart:  { labels: [..18], counts: [..18] }
 *   }
 *
 * Cached 6 h (REPORT_CACHE_TTL_SECONDS, R24) per (dept, from, to, scope) tuple. Best-effort -- large
 * ranges may exceed CacheService's per-value 100KB limit; if put fails
 * we log and continue.
 *
 * Notes on data shape:
 *   - K-AC columns store comma-separated CST H:MM:SS timestamps already
 *     converted from PST by the source pipeline (buildDQEHistoricalData
 *     .gs). No further timezone math here. (INV-20)
 *   - AF stores the same H:MM:SS strings for the subset of timestamps
 *     that were part of an abandoned call. Cross-referencing K-AC
 *     entries against AF yields the "abandoned" boolean per timestamp.
 *   - Chart range is 8 AM - 5 PM CST (INV-18). The work window itself
 *     is 8:30 AM - 5 PM CST; chart starts earlier so early-morning
 *     rings aren't silently dropped.
 */

const MISSED_CHART_START_HOUR = 8;    // 8:00 AM CST
const MISSED_CHART_END_HOUR   = 17;   // 5:00 PM CST (exclusive)
const MISSED_BUCKET_MINUTES   = 30;   // 30-min buckets -> 18 total

const HISTORICAL_TIME_SLOTS_START = HISTORICAL_COLS.TIME_SLOTS_START;
const HISTORICAL_TIME_SLOTS_END   = HISTORICAL_COLS.TIME_SLOTS_END;
const HISTORICAL_ABANDONED_PARENT_IDS    = HISTORICAL_COLS.ABANDONED_PARENT_IDS;
const HISTORICAL_ABANDONED_MISSED_TIMES  = HISTORICAL_COLS.ABANDONED_MISSED_TIMES;

function getMissedCallsReport(req) {
  setExceptionIncludeFromReq_(req);   // #81: an ADMIN's "include exception days" (else off) -- before any cache key
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);
  if (user.role === 'none') {
    throw new Error('Not authorized.');
  }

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

  // Scope: 'roster' so the per-agent missed-calls TIMELINES list
  // exactly the dept's roster agents -- matching the My Department
  // "Agent Call Metrics" table, which Phase 14 #4 made roster-only
  // (getDepartmentSummary scope='roster'). Cross-dept floaters who
  // never genuinely take the dept's calls were showing up as
  // false-positive missed-call cards otherwise. The QUEUE-ONLY
  // abandoned section is UNAFFECTED: queue-sentinel rows are
  // always included (computeMissedCallsReport_ keys them on
  // inQueue regardless of scope, INV-23), so genuinely-abandoned
  // queue calls with no agent ring still surface. The internal
  // scope plumbing below honors this value directly.
  const scope = 'roster';

  const cache = CacheService.getScriptCache();
  // v14 (RPT-1/RPT-2): AD/AF processed BEFORE the zero-slot early-continue
  // (slot-less abandoned parents count + lost-detail flag fires), and the
  // AF<->AD pairing is a per-time-key FIFO so duplicate seconds keep
  // distinct parent ids. v15 (R5): queue-only abandoned entries enriched
  // from inbound_calls (waitSec + insurer label, best-effort/Neon-optional).
  // v16 (R6): queue-only sentinel rows attributed by QUEUE NAME against the
  // dept's effective queue list (queuesForDept_), not shared-ext overlap --
  // other depts' queues no longer leak onto the card.
  // v17 (R8-1): sentinel names are RAW phone-system queue names, so the match
  // set is the inbound name-space union (inboundQueuesForDept_ =
  // queuesForDept_ + Dept Config inbound aliases) -- R6's canonical-only
  // match silently dropped raw-named queues (CSR's A_Q_CSR).
  // See INV-30 for the full version history.
  // CORE-3: suffix the key with the active DQE read source so a
  // DQE_READ_SOURCE flip can't serve a cross-source payload for the TTL.
  const dqeReadSrc = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  // Adoption round: + the queue-split scope (S2-0 -- the figures MEAN something
  // different in each mode, so a flip must not serve the other mode's payload).
  const qsScopeKey = (typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off';
  // DL-5: + the roster (D-7's rule) -- the per-agent cards are the roster.
  // missedReportDataCached_ below builds the SAME key; keep the two in step.
  const cacheKey = 'missed:v18:' + dept + ':' + scope + ':' + from + ':' + to + ':' + dqeReadSrc + ':' + qsScopeKey + ':' + reportFreshnessTag_()
                 + ':' + rosterSetHash_([dept]);
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      parsed.meta.cacheHit = true;
      logReportUsage_('missed', dept, user, true);
      return parsed;
    } catch (e) { /* recompute */ }
  }

  const t0 = Date.now();
  const data = computeMissedCallsReport_(dept, from, to, scope);
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;

  const json = JSON.stringify(data);
  if (data.meta && data.meta.sourceUnavailable) {
    // R8-C1: outage-empty shape (Neon unreachable + no DQE sheet) -- skip
    // the put so the next request retries instead of serving "no data".
    Logger.log('MissedCallsReport: DQE source unavailable -- skipping cache put.');
  } else if (typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_()) {
    // DATA-2 (broad-scan 2026-09-23; R8-C4's sibling): the Dept Config read
    // ERRORED this execution, so the queue set fell back to the constants --
    // a raw alias like CSR's A_Q_CSR (sheet-only) is missing and the
    // queue-only abandoned card under-counts. Serve it, never pin it for 6 h.
    Logger.log('MissedCallsReport: Dept Config read errored -- skipping cache put.');
  } else if (data.meta && data.meta.enrichmentFailed) {
    // DL-6: serve the un-enriched cards, never pin them for the 6 h TTL.
    Logger.log('MissedCallsReport: per-call enrichment failed -- skipping cache put.');
  } else if (json.length <= 100000) {
    try { cache.put(cacheKey, json, REPORT_CACHE_TTL_SECONDS); }
    catch (e) { Logger.log('MissedCallsReport cache put failed: %s', e); }
  } else {
    Logger.log('MissedCallsReport: payload %s bytes exceeds 100KB, skipping cache', json.length);
  }

  logReportUsage_('missed', dept, user, false);
  return data;
}

// ---------------------------------------------------------------------------
// Chart -> Missed drill-down: filtered slice (Phase 1, docs/insights-drilldown-spec.md)
//
// getMissedCallsSlice returns the SAME per-call Missed detail computeMissedCallsReport_
// produces, narrowed to a scope: a weekday (isoDow), a CST hour window
// (hourStart/hourEnd), an agent, and/or a queue. It powers the "DQE missed-ring
// lens" surfaced next to the Insights heatmap cell drill + the Queue-health
// hand-off -- ALWAYS a separate, labeled lens (this is the dqe_history missed-
// ring count, a different source & definition than the inbound_calls abandon
// count the heatmap colors, or the qcd_history queue roll-up). It re-uses the
// section's cached compute (no new heavy read) and filters IN MEMORY -- filter
// params never touch SQL. Auth is identical to getMissedCallsReport
// (signed-in + assertDeptAccess_; manager -> own dept only); the journey drill
// on each abandoned entry stays F-4-gated in getCallJourney.
// ---------------------------------------------------------------------------

// ISO day-of-week (Mon=1 .. Sun=7) from a 'YYYY-MM-DD' string, TZ-safe via
// Date.UTC (the icParseTs_ convention -- no wall-clock drift).
function missedSliceIsoDow_(iso) {
  const p = String(iso).split('-');
  if (p.length !== 3) return 0;
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  const wd = d.getUTCDay();          // 0=Sun .. 6=Sat
  return wd === 0 ? 7 : wd;          // ISO: Mon=1 .. Sun=7
}

// Validate + normalize the slice filter. Throws on malformed input (never
// silently ignores a bad value). Returns raw HH:MM strings for the echo plus
// startSec/endSec for the in-memory comparison. Times are CST seconds-past-
// midnight, aligning with the DQE stored-CST slot times (INV-20) and the
// heatmap's +2h-shifted CST slot axis.
function missedSliceValidateFilter_(req) {
  req = req || {};
  const out = { isoDow: null, hourStart: null, hourEnd: null,
                startSec: null, endSec: null, queue: null, agent: null };
  if (req.isoDow != null && req.isoDow !== '') {
    const d = Math.floor(Number(req.isoDow));
    if (!(d >= 1 && d <= 7)) throw new Error('isoDow must be 1-7 (Mon-Sun).');
    out.isoDow = d;
  }
  const hmSec = function (v, name) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    if (!/^\d{1,2}:\d{2}$/.test(s)) throw new Error(name + ' must be HH:MM.');
    const p = s.split(':');
    const sec = (Number(p[0]) * 60 + Number(p[1])) * 60;
    if (!(sec >= 0 && sec <= 86400)) throw new Error(name + ' out of range.');
    return { raw: s, sec: sec };
  };
  const hs = hmSec(req.hourStart, 'hourStart');
  const he = hmSec(req.hourEnd, 'hourEnd');
  if ((hs == null) !== (he == null)) throw new Error('hourStart and hourEnd must be given together.');
  if (hs && he) {
    if (hs.sec >= he.sec) throw new Error('hourStart must be before hourEnd.');
    out.hourStart = hs.raw; out.startSec = hs.sec;
    out.hourEnd = he.raw;   out.endSec = he.sec;
  }
  if (req.queue != null && String(req.queue).trim()) out.queue = String(req.queue).trim();
  if (req.agent != null && String(req.agent).trim()) out.agent = String(req.agent).trim();
  return out;
}

// PURE filter over a computeMissedCallsReport_ payload. Flattens the per-agent
// timelines + queue-only abandoned entries into ONE chronologically-sorted list
// of the entries matching the filter. Semantics worth knowing:
//   - agent filter matches agent-ring entries only (queue-only entries have no
//     agent, so an agent filter excludes them);
//   - queue filter matches queue-only entries only (agent rings are NOT queue-
//     tagged in the Missed payload, so a queue filter excludes them -- a Phase-1
//     limitation noted in the spec; the heatmap's weekday/hour path doesn't use
//     the queue filter).
function missedSliceFilter_(reportData, filter) {
  filter = filter || {};
  const entries = [];
  let abandonedCount = 0;
  const push = function (e, who, kind, queueName) {
    if (filter.isoDow && missedSliceIsoDow_(e.date) !== filter.isoDow) return;
    if (filter.startSec != null && !(e.sortKey >= filter.startSec && e.sortKey < filter.endSec)) return;
    if (filter.agent && who !== filter.agent) return;
    if (filter.queue && queueName !== filter.queue) return;
    entries.push({
      date: e.date, time: e.time, label: e.label,
      abandoned: !!e.abandoned, parentId: e.parentId || null,
      sortKey: e.sortKey, bucket: e.bucket,
      source: kind, who: who,
    });
    if (e.abandoned) abandonedCount++;
  };
  (reportData.agents || []).forEach(function (a) {
    (a.missedTimes || []).forEach(function (e) { push(e, a.name, 'agent', null); });
  });
  (reportData.queueOnly || []).forEach(function (q) {
    (q.entries || []).forEach(function (e) { push(e, q.queue, 'queue', q.queue); });
  });
  entries.sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.sortKey - b.sortKey;
  });
  return { entries: entries, abandonedCount: abandonedCount };
}

// Read (or compute) the roster-scope Missed report for (dept, from, to),
// sharing the SAME cache the section render uses so a drill after the section
// loaded is a cache hit. Key mirrors getMissedCallsReport's (the missed: key,
// scope=roster, source-suffixed per CORE-3).
function missedReportDataCached_(dept, from, to) {
  const cache = CacheService.getScriptCache();
  const dqeReadSrc = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const qsScopeKey = (typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off';
  const cacheKey = 'missed:v18:' + dept + ':roster:' + from + ':' + to + ':' + dqeReadSrc + ':' + qsScopeKey + ':' + reportFreshnessTag_()
                 + ':' + rosterSetHash_([dept]);   // DL-5
  const cached = cache.get(cacheKey);
  if (cached) { try { return JSON.parse(cached); } catch (e) { /* recompute */ } }
  const data = computeMissedCallsReport_(dept, from, to, 'roster');
  try {
    const json = JSON.stringify(data);
    // R8-C1: never pin the outage-empty shape (see computeMissedCallsReport_).
    // DATA-2: nor a payload built on constant-only config after a failed
    // Dept Config read (the R8-C4 rule getDepartmentSummary already follows).
    const cfgFailed = typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_();
    // DL-6: nor one whose per-call enrichment failed.
    if (json.length <= 100000 && !(data.meta && data.meta.sourceUnavailable) && !cfgFailed
        && !(data.meta && data.meta.enrichmentFailed)) {
      cache.put(cacheKey, json, REPORT_CACHE_TTL_SECONDS);
    }
  } catch (e) { /* best-effort */ }
  return data;
}

// ---------------------------------------------------------------------------
// R5 (owner): per-call enrichment of the queue-only abandoned entries.
//
// The queue-only card lists 🚨 timestamps with their parent call ids; the
// caller-side FACTS live in Neon `inbound_calls` (wait_seconds) and the
// insurer labeling in `insurance_numbers` (joined on caller_hash). One
// batched lookup per report compute stamps `waitSec` + `insurer` onto each
// entry. Rules:
//   - best-effort + Neon-optional: unconfigured/unreachable/missing tables
//     leave the entries un-enriched (the card renders exactly as before);
//   - PHI: only the admin-entered insurer LABEL crosses into the payload --
//     hashes and phone numbers never do;
//   - bounded: at most MISSED_ENRICH_MAX_CALLS_ distinct (date, id) pairs
//     join the IN-list (a multi-week range can list hundreds of abandons;
//     the oldest overflow entries just stay un-enriched).
// Enriched fields ride the cached payload (the missed: key).
// DL-6 (broad-scan 2026-10-01): returns 'ok' | 'skipped' (nothing to enrich,
// or Neon not configured -- the card is complete as it is) | 'failed' (Neon
// configured but unreachable, or the query threw). A failed enrichment is
// flagged on the payload (meta.enrichmentFailed) and never cached, so the
// next open retries instead of serving un-enriched cards for 6 h.
// ---------------------------------------------------------------------------
var MISSED_ENRICH_MAX_CALLS_ = 400;

function missedEnrichQueueOnlyFromInbound_(queueOnly) {
  try {
    if (!queueOnly || !queueOnly.length) return 'skipped';
    if (typeof getDashboardNeonConn_ !== 'function') return 'skipped';
    if (!PropertiesService.getScriptProperties().getProperty('NEON_HOST')) return 'skipped';

    const pairs = [];
    const seen = {};
    queueOnly.forEach(function (q) {
      (q.entries || []).forEach(function (e) {
        if (!e.parentId || !e.date) return;
        const k = e.date + '|' + e.parentId;
        if (seen[k]) return;
        seen[k] = true;
        if (pairs.length < MISSED_ENRICH_MAX_CALLS_) pairs.push({ date: e.date, id: e.parentId });
      });
    });
    if (!pairs.length) return 'skipped';

    const conn = getDashboardNeonConn_();   // NEO-3: not a DQE read -- no read-health recording
    if (!conn) return 'failed';   // DL-6: configured but unreachable
    try {
      // R8-B5: bind the (date, id) tuples as prepared-statement params --
      // this was the ONE Neon query in the dashboard that inlined
      // cell-derived values (AD parent ids + sheet dates transit the
      // external CDR feed and the coercion-prone columns) with hand
      // escaping. The escaping was functionally sound, but every sibling
      // query (journey, insurer daily, caller lookup, heatmap) binds, and
      // a future writer-side change to AD's content would silently have
      // inherited the inline path. Placeholders only in the SQL string;
      // bounded at MISSED_ENRICH_MAX_CALLS_ pairs (800 params, well under
      // the 65535 bind cap).
      const placeholders = pairs.map(function () { return '(?::date,?)'; }).join(',');
      const st = conn.prepareStatement(
        'SELECT c.call_date::text AS d, c.call_id, c.wait_seconds, i.insurance_name ' +
        'FROM inbound_calls c ' +
        'LEFT JOIN insurance_numbers i ON i.phone_hash = c.caller_hash ' +
        'WHERE (c.call_date, c.call_id) IN (' + placeholders + ')');
      let p = 1;
      pairs.forEach(function (pair) {
        st.setString(p++, pair.date);
        st.setString(p++, pair.id);
      });
      const rs = st.executeQuery();
      const facts = {};
      while (rs.next()) {
        const w = parseInt(rs.getString(3), 10);
        facts[rs.getString(1) + '|' + rs.getString(2)] = {
          waitSec: isFinite(w) ? w : null,
          insurer: rs.getString(4) || null,
        };
      }
      rs.close(); st.close();
      // OD-3: the per-row enrich (up to MISSED_ENRICH_MAX_CALLS_ calls per My
      // Department open) was unmetered; the facts map is what it pulled.
      if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(JSON.stringify(facts).length, 'missed-enrich');
      queueOnly.forEach(function (q) {
        (q.entries || []).forEach(function (e) {
          const hit = e.parentId && facts[e.date + '|' + e.parentId];
          if (!hit) return;
          if (hit.waitSec != null) e.waitSec = hit.waitSec;
          if (hit.insurer) e.insurer = hit.insurer;
        });
      });
    } finally {
      try { conn.close(); } catch (ce) {}
    }
    return 'ok';
  } catch (err) {
    Logger.log('missedEnrichQueueOnlyFromInbound_ (best-effort): '
      + (err && err.message ? err.message : err));
    return 'failed';
  }
}

/**
 * Public RPC: the filtered Missed-detail slice for a chart drill-down.
 * Read-only; auth-gated exactly like getMissedCallsReport.
 */
function getMissedCallsSlice(req) {
  setExceptionIncludeFromReq_(req);   // #81: an ADMIN's "include exception days" (else off) -- before any cache key
  const user = resolveUser_(Session.getActiveUser().getEmail());
  if (!user || user.role === 'none') throw new Error('Not authorized.');
  const dept = String((req && req.department) || '').trim();
  if (!dept) throw new Error('Department is required.');
  assertDeptAccess_(user, dept);

  const from = String((req && req.from) || '').trim();
  const to   = String((req && req.to)   || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) throw new Error('from/to must be YYYY-MM-DD.');
  if (from > to) throw new Error('from must be on or before to.');
  assertReportRangeCap_(from, to);   // SEC-1

  const filter = missedSliceValidateFilter_(req);
  const full = missedReportDataCached_(dept, from, to);
  const sliced = missedSliceFilter_(full, filter);
  // B-8: the drill endpoints were invisible in the Report Usage evidence
  // base (the INV-01 telemetry carve-out) that un-gating/consolidation
  // decisions read -- understating usage of the surfaces they serve.
  logReportUsage_('missedSlice', dept, user, false);

  return {
    meta: {
      department: dept, from: from, to: to,
      // Echo the applied filter (raw HH:MM strings, not the internal seconds).
      filter: {
        isoDow: filter.isoDow, hourStart: filter.hourStart,
        hourEnd: filter.hourEnd, queue: filter.queue, agent: filter.agent,
      },
      lens: 'dqe-missed',                 // the agent-ring lens (distinct source)
      source: 'dqe',
      matchedCount: sliced.entries.length,
      abandonedCount: sliced.abandonedCount,
      // Inherit the coerced/lost-detail flag so a partial-data window is
      // surfaced in the drill overlay (same note the section shows).
      abandonedDetailLost: !!(full.meta && full.meta.abandonedDetailLost),
      generatedAt: (full.meta && full.meta.generatedAt) || null,
    },
    entries: sliced.entries,
  };
}

/**
 * Adapts normalized DAL rows (neonFetchDqeRows_ with includeMissedDetail)
 * into the { values, displays } grid shape the sheet read produces, so
 * computeMissedCallsReport_'s row loop is source-agnostic. Only the
 * columns the loop actually reads are populated: DATE / AGENT /
 * QUEUE_EXT (values) and the K..AC slots + AD parent-ids + AF
 * missed-times (displays). DAL rows are already date-windowed; the
 * loop's own range filter then passes everything through (rowDateIso_
 * passes ISO strings unchanged).
 */
function missedGridsFromDal_(dalRows) {
  const width = HISTORICAL_COLS.CSR_AVG_ABD_WAIT;
  const values = [], displays = [];
  for (let i = 0; i < dalRows.length; i++) {
    const row = dalRows[i];
    const v = new Array(width).fill('');
    const d = new Array(width).fill('');
    v[HISTORICAL_COLS.DATE - 1]      = row.dateIso;
    v[HISTORICAL_COLS.AGENT - 1]     = row.agent;
    v[HISTORICAL_COLS.QUEUE_EXT - 1] = row.queueExt;
    d[HISTORICAL_COLS.DATE - 1]      = row.dateIso;
    d[HISTORICAL_COLS.AGENT - 1]     = row.agent;
    d[HISTORICAL_COLS.QUEUE_EXT - 1] = row.queueExt;
    const slots = row.slots || [];
    for (let c = 0; c < slots.length; c++) {
      d[HISTORICAL_COLS.TIME_SLOTS_START - 1 + c] = slots[c] || '';
    }
    d[HISTORICAL_COLS.ABANDONED_PARENT_IDS - 1]   = row.abandonedParentIds || '';
    d[HISTORICAL_COLS.ABANDONED_MISSED_TIMES - 1] = row.abandonedMissedTimes || '';
    values.push(v);
    displays.push(d);
  }
  return { values: values, displays: displays };
}

/**
 * R6 / R8-1: the queue-NAME set a sentinel row is attributed by -- lowercased
 * keys of inboundQueuesForDept_ (falling back to queuesForDept_). ONE place,
 * so diagnoseAbandoned (ENG-14) reports exactly what this report shows.
 */
function missedSentinelQueueNameSet_(dept) {
  const out = {};
  const names =
    (typeof inboundQueuesForDept_ === 'function') ? (inboundQueuesForDept_(dept) || [])
    : (typeof queuesForDept_ === 'function')      ? (queuesForDept_(dept) || [])
    : [];
  names.forEach(function (q) { out[String(q).trim().toLowerCase()] = true; });
  return out;
}

function computeMissedCallsReport_(dept, from, to, scope) {
  const roster = getRosterForDepartment_(dept);
  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;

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
      return emptyMissedReport_(dept, from, to, scope, roster.names.length);
    }
  }

  const ssTZ = ss.getSpreadsheetTimeZone();

  // F1 DAL cutover: when DQE_READ_SOURCE=neon, fetch the windowed rows
  // (incl. the slot/abandoned detail columns) from dqe_history and adapt
  // them into the SAME values/displays grid shape the sheet read
  // produces, so the compute loop below runs UNCHANGED on either source.
  // The dept queue-ext set keeps its all-history derivation via
  // deptQueueExtsForNeonReader_ (the same helper computeSummary_'s
  // cutover uses). Fallback: any error or an empty result falls through
  // to the sheet read -- the default path is byte-identical to
  // pre-cutover behavior. Parity is pinned by tests/unit/dal-cutover.test.js.
  // Queue-split adoption (Phase 3): BOTH paths now produce normalized DAL
  // rows -- neon via neonFetchDqeRows_, sheet via sheetFetchDqeRows_ (the
  // symmetric primitive whose adapted-grid parity with the old raw range
  // read is what dal-cutover.test.js pins) -- so the narrowing has ONE hook.
  // applyQueueSplitToRows_ narrows the counts AND (narrowSlots) rebuilds the
  // K..AC timeline from the split's per-queue `mt`, so the hour-of-day chart
  // and the per-agent cards agree with the narrowed numbers. Off = the empty
  // shape, rows untouched, payload byte-identical (S2-0). Sentinel rows carry
  // no split, so the queue-only abandoned section is never narrowed.
  // DL-8 (broad-scan 2026-10-01): the dept queue-ext set feeds ONLY the legacy
  // queue/both agent match below; both callers lock scope to 'roster' (and
  // R6 attributes sentinels by queue NAME), so deriving it -- a Neon DISTINCT
  // query, or a whole-sheet A..D scan as fallback -- was pure cost. It is
  // derived only when a non-roster scope can actually read it.
  const needsQueueExts = scope !== 'roster';
  let values = null, displays = null, deptQueueExts = needsQueueExts ? null : {};
  let qsInfo = null;
  let excInfo = null;   // #81
  let dalRows = null;
  if (neonCapable) {
    try {
      const _t0 = Date.now();
      const neonRows = neonFetchDqeRows_(from, to, { includeMissedDetail: true });
      if (neonDqeRowsUsable_(neonRows)) {   // LM2: reachable-empty is trusted; only unreachable falls back
        dalRows = neonRows;
        if (needsQueueExts) deptQueueExts = deptQueueExtsForNeonReader_(dept, rosterSet, sheet, lastRow).exts;   // DL-8
        if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('missedCalls', 'neon', _t0, neonRows.length);
      }
    } catch (e) {
      Logger.log('computeMissedCallsReport_: neon read failed, falling back to sheet: '
        + (e && e.message ? e.message : e));
      dalRows = null; deptQueueExts = needsQueueExts ? null : {};
    }
  }
  if (!dalRows) {
    if (!sheet || lastRow < 2) {   // F-35: neon empty AND no sheet to fall back to
      // R8-C1: this corner is only reachable on the neon path (the
      // !neonCapable branch above throws / returns for a missing or empty
      // sheet before the DAL read), so reaching it means the source was
      // UNREACHABLE (reachable-empty is trusted, LM2) -- an OUTAGE shape.
      // Mark it so the callers skip their cache puts.
      const e = emptyMissedReport_(dept, from, to, scope, roster.names.length);
      e.meta.sourceUnavailable = true;
      return e;
    }
    dalRows = sheetFetchDqeRows_(from, to, { includeMissedDetail: true });
  }
  excInfo = applyExceptionDays_(dalRows, dept, { assessAgents: roster.names });   // #81
  qsInfo = applyQueueSplitToRows_(dalRows, dept, { narrowSlots: true, assessAgents: roster.names,
    evidenceSpan: { from: from, to: to } });   // QSV-1: every roster row of the window
  {
    const grids = missedGridsFromDal_(dalRows);
    values = grids.values;
    displays = grids.displays;
  }
  if (!deptQueueExts) {
    // Shared with Data.gs queue-scope matching: override if set, else
    // derived from this dept's roster agents' col D values (the adapted
    // grid reproduces the sheet's column positions).
    deptQueueExts = getDeptQueueExts_(dept, rosterSet, values).exts;
  }

  // R6 (owner): QUEUE-NAME attribution for the queue-only abandoned section.
  // Sentinel rows used to ride in on shared-EXTENSION overlap (col D vs the
  // dept's derived ext set), which leaked OTHER depts' queues onto the card
  // whenever queues share extensions (the same false-positive class that
  // drove the Phase-14/15 roster-only flips for agents). A sentinel's
  // "agent" IS the raw queue name, so match on the dept's queue-NAME set
  // instead (case-insensitive, the round-4 no-ring-drill convention).
  //
  // R8-1 (name-space fix): sentinel names are the RAW phone-system queue
  // names from Raw Data (e.g. `A_Q_CSR`), NOT the QCD-canonical names
  // queuesForDept_ returns (e.g. `A_Q_CustomerSuccess`) -- the two-name-
  // space landmine in docs/known-issues.md. Matching queuesForDept_ alone
  // silently dropped every sentinel whose raw name differs from its
  // canonical name (CSR's main queue). So match the UNION the inbound
  // surfaces already use -- inboundQueuesForDept_ = queuesForDept_ +
  // the Dept Config "Inbound queue aliases" column (INV-54 col 10) --
  // falling back to queuesForDept_ when InboundReport.gs isn't loaded.
  // A dept with no mapped queues, or no queue-only abandons on ITS queues
  // in range, renders no card. If a queue that used to appear goes
  // missing, map its RAW name in Dept Config's "Inbound queue aliases"
  // field (Operator State #14 -- the QCD Queues field only accepts
  // canonical names seen in QCD col D, so raw-only names go in aliases).
  const deptQueueNames = missedSentinelQueueNameSet_(dept);

  // Chart buckets: 8 AM-5 PM CST in 30-min slots = 18 buckets
  const totalBuckets = (MISSED_CHART_END_HOUR - MISSED_CHART_START_HOUR)
                       * (60 / MISSED_BUCKET_MINUTES);
  const chartCounts = new Array(totalBuckets).fill(0);
  // Parallel per-bucket abandoned-ring count so the bar chart can color a
  // bucket that CONTAINS an abandoned call differently from an abandoned-free
  // one (solid vs faint). Incremented alongside chartCounts when the ring is
  // abandoned.
  const chartAbandoned = new Array(totalBuckets).fill(0);
  const startMin = MISSED_CHART_START_HOUR * 60;
  const endMin   = MISSED_CHART_END_HOUR   * 60;

  // Per-agent aggregator (real agent rings)
  const agentMap = {};   // agent -> { missedTimes: [], total: 0 }
  // Per-queue aggregator (sentinel rows = queue-only abandoned events)
  const queueOnlyMap = {}; // queueName -> { entries: [], total: 0, parentIds: {} }
  let rowsMatched = 0;
  let totalMissed = 0;
  let abandonedRings = 0;            // per-ring count (one per red timestamp)
  const uniqueAbandonedParents = {}; // ALL abandoned parents (col AD across all rows)
  const uniqueNoRingParents = {};    // subset: those that came from sentinel rows
  const abandonedDetailLostDates = {}; // dates whose AD/AF abandoned cells were corrupted/lost

  for (let i = 0; i < values.length; i++) {
    const r  = values[i];
    const rd = displays[i];

    const dateIso = rowDateIso_(r[HISTORICAL_COLS.DATE - 1], ssTZ);
    if (!dateIso || dateIso < from || dateIso > to) continue;

    const agent = String(r[HISTORICAL_COLS.AGENT - 1] || '').trim();
    if (!agent) continue;

    // Sentinel rows carry queue-only abandoned events (no agent rang).
    // Their "agent name" is the queue identifier itself. These don't go
    // through roster matching -- they're intrinsically queue-level data.
    const isSentinel = /^A_Q_/.test(agent) || agent === 'Backup CSR';

    // Legacy queue/both scopes match AGENT rows against deptQueueExts --
    // col D is the shared-queue extension. (Sentinel rows no longer use
    // this: R6 attributes them by queue NAME, above.)
    let inQueue = false;
    if (!isSentinel && scope !== 'roster') {
      const rowExts = parseExtensions_(r[HISTORICAL_COLS.QUEUE_EXT - 1]);
      for (let j = 0; j < rowExts.length; j++) {
        if (deptQueueExts[rowExts[j]]) { inQueue = true; break; }
      }
    }
    const inRoster = !isSentinel && !!rosterSet[agent];

    let include;
    if (isSentinel) {
      // Queue-only entries are included when the queue BELONGS to this
      // dept (effective queue list, R6), regardless of the user's scope
      // toggle. Roster matching doesn't apply (no agent).
      include = !!deptQueueNames[agent.toLowerCase()];
    } else if (scope === 'roster')     { include = inRoster; }
    else if (scope === 'queue')        { include = inQueue; }
    else                               { include = inRoster || inQueue; }
    if (!include) continue;

    rowsMatched++;

    // Collect all missed-call timestamps from K-AC (19 columns).
    // We keep both the raw display label (for rendering) and a
    // normalized 24-hour key (for matching against AF).
    const slotTimes = [];  // [{ label, key }]
    for (let c = HISTORICAL_TIME_SLOTS_START; c <= HISTORICAL_TIME_SLOTS_END; c++) {
      const cell = String(rd[c - 1] || '').trim();
      if (!cell) continue;
      cell.split(',').forEach(function (t) {
        const trimmed = t.trim();
        if (!trimmed) return;
        slotTimes.push({ label: trimmed, key: normTimeKey_(trimmed) });
      });
    }

    // Build the set of abandoned-missed timestamps (col AF). Normalize
    // the same way as slot times so AM/PM differences or 24-vs-12 hour
    // formatting in either column don't break the cross-reference.
    //
    // RPT-1: this AD/AF block runs BEFORE the zero-slot early-continue
    // below. F-2 legitimately emits rows whose AD is populated while
    // K-AC is empty (abandoned parents with no pairable missed leg are
    // appended to AD with no AE/AF partner; missed rings entirely
    // outside the 6:00-15:30 slot band produce no slot timestamps).
    // The old ordering silently dropped those parents from the dept-wide
    // unique-abandoned counts AND skipped the lost-detail flagging for
    // corrupted AD/AF cells on slot-less rows.
    //
    // Read-side guard (classifyAbandonedCell_): never split a coerced/lost
    // AD/AF cell into fake IDs/times. Recover lossless single-value coercions;
    // flag the date when the abandoned data was genuinely lost (then treat the
    // row as having no abandoned detail -- the missed timestamps still render).
    const afClass = classifyAbandonedCell_(rd[HISTORICAL_ABANDONED_MISSED_TIMES - 1]);
    const adClass = classifyAbandonedCell_(rd[HISTORICAL_ABANDONED_PARENT_IDS - 1]);
    if (afClass.lost || adClass.lost) abandonedDetailLostDates[dateIso] = true;
    const abandonedStr = afClass.lost ? '' : afClass.value;
    // Keep positions even for unparseable entries ('' key) so AF[i]
    // stays aligned with AD[i] for the positional pairing below.
    let abandonedTimeList = [];
    if (abandonedStr) {
      abandonedStr.split(',').forEach(function (t) {
        abandonedTimeList.push(normTimeKey_(t.trim()));
      });
    }
    const abandonedIdsCell = adClass.lost ? '' : adClass.value;
    const abandonedIdList = abandonedIdsCell
      ? abandonedIdsCell.split(',').map(function (s) { return s.trim(); })
                        .filter(function (s) { return !!s; })
      : [];
    // RPT-2 pairing: the source pipeline (F-2) emits AF[i] <-> AD[i] in
    // positional lockstep, chronologically sorted. Keying the pairing with a
    // single {timeKey -> parentId} map collapsed DUPLICATE timestamps -- two
    // missed legs in the same second both rendered the LAST parent's id,
    // re-introducing the wrong-journey drill F-2 fixed on the write side.
    // Instead keep a FIFO of parent ids per normalized time key; the slot
    // list and AF are both chronological, so consuming in order preserves
    // the positional pairing. Pair only up to the shorter list so a
    // malformed row doesn't throw -- it just shows missing IDs.
    const abandonedTimeToParents = {};  // timeKey -> [parentId, ...] (FIFO)
    const pairLen = Math.min(abandonedTimeList.length, abandonedIdList.length);
    for (let p = 0; p < pairLen; p++) {
      const tk = abandonedTimeList[p];
      if (!tk) continue;
      if (!abandonedTimeToParents[tk]) abandonedTimeToParents[tk] = [];
      abandonedTimeToParents[tk].push(abandonedIdList[p]);
    }
    // L6: a NARROWED timeline (QUEUE_SPLIT_SCOPE=dept rebuilds K..AC from
    // the dept's own queues' `mt`) can render FEWER rings at a time-key
    // than the all-queue AF list holds -- and WHICH ring survived is
    // unknowable (AF/AD carry no queue identity), so consuming the FIFO
    // would hang a possibly-WRONG parent id on the surviving ring and send
    // its "↳ path" drill to another queue's call (the RPT-2 class,
    // reintroduced only under narrowing). When a key's pending ids
    // outnumber its rendered rings, drop that key's pairing: the ring
    // renders as a plain missed ring (no siren, no drill) rather than a
    // guessed journey. Un-narrowed rows are untouched -- AF times are a
    // subset of the slot times by pipeline construction, so ids never
    // outnumber rings there.
    if (pairLen) {
      const slotKeyCounts = {};
      slotTimes.forEach(function (it) {
        if (it.key) slotKeyCounts[it.key] = (slotKeyCounts[it.key] || 0) + 1;
      });
      Object.keys(abandonedTimeToParents).forEach(function (tk) {
        if (abandonedTimeToParents[tk].length > (slotKeyCounts[tk] || 0)) {
          delete abandonedTimeToParents[tk];
        }
      });
    }

    // Col AD ("Abandoned Parent Call IDs") feeds dept-wide unique-
    // abandoned-call counts. Sentinel rows additionally feed
    // uniqueNoRingParents for the "No-ring abandons: K" breakdown.
    // Counted even when the row has no slot timestamps (RPT-1).
    abandonedIdList.forEach(function (id) {
      uniqueAbandonedParents[id] = true;
      if (isSentinel) uniqueNoRingParents[id] = true;
    });

    if (slotTimes.length === 0) continue;

    // Pick the accumulator + push function based on row type.
    let target;
    if (isSentinel) {
      if (!queueOnlyMap[agent]) {
        queueOnlyMap[agent] = { entries: [], total: 0 };
      }
      target = queueOnlyMap[agent];
    } else {
      if (!agentMap[agent]) {
        agentMap[agent] = { missedTimes: [], total: 0 };
      }
      target = agentMap[agent];
    }

    slotTimes.forEach(function (item) {
      // RPT-2: one AF entry marks (at most) ONE ring at that second as
      // abandoned, carrying its OWN positionally-paired parent id.
      const pendingIds = abandonedTimeToParents[item.key];
      const isAbandoned = !!(pendingIds && pendingIds.length);

      // Compute bucket index once; -1 means "outside the 8 AM-5 PM
      // chart range". The client uses this on chart-bar clicks to
      // pull up just the rings that contributed to a given bucket.
      // Queue-only entries also feed the chart per the user's design
      // (every missed event at a real time counts toward the
      // hour-of-day distribution).
      const minutes = parseHmsKeyToMinutes_(item.key);
      let bucketIdx = -1;
      if (minutes >= startMin && minutes < endMin) {
        const candidate = Math.floor((minutes - startMin) / MISSED_BUCKET_MINUTES);
        if (candidate >= 0 && candidate < totalBuckets) {
          bucketIdx = candidate;
          chartCounts[candidate]++;
          if (isAbandoned) chartAbandoned[candidate]++;
        }
      }

      const entry = {
        date: dateIso,
        time: item.label,
        // Use the normalized 24h key as the formatter input so AM/PM
        // is computed from the hour value, not from any AM/PM suffix
        // that may already be present in the raw cell display.
        label: formatHmsToAmPm_(item.key),
        abandoned: isAbandoned,
        // Parent call ID for abandoned entries -- null otherwise.
        // Sourced from AF<->AD positional pairing within this row
        // (FIFO per time key -- duplicate seconds keep distinct ids).
        parentId: isAbandoned ? (pendingIds.shift() || null) : null,
        // Numeric sort key (seconds past midnight) so chronological
        // sort works across 9 vs 10 hours.
        sortKey: hmsKeyToSeconds_(item.key),
        // Chart bucket this ring contributes to (-1 if out of range).
        bucket: bucketIdx,
      };

      // DD-4 (broad-scan 2026-09-17): a ring outside the 8 AM-5 PM chart
      // range still counts toward `total` (it IS a ring event) but lands in
      // no bar -- carry the overflow so the card can say why its count
      // exceeds the sum of the bars instead of leaving the mismatch unexplained.
      if (bucketIdx === -1) target.outOfRange = (target.outOfRange || 0) + 1;
      if (isSentinel) {
        target.entries.push(entry);
      } else {
        target.missedTimes.push(entry);
        // F-34: abandonedRings is documented as AGENT rings only ("the
        // number of red rows in the agent grid") -- the old increment ran
        // for sentinel rows too, inflating the meta count.
        if (isAbandoned) abandonedRings++;
        // totalMissed counts agent rings only -- queue-only abandoned
        // calls aren't "missed rings" because no agent was rung.
        totalMissed++;
      }
      target.total++;
    });
  }

  // Sort each agent's missedTimes by date then time, for stable display
  const agents = Object.keys(agentMap)
    .sort()
    .map(function (name) {
      const list = agentMap[name].missedTimes.slice();
      list.sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return a.sortKey - b.sortKey;
      });
      return {
        name: name,
        missedTimes: list,
        total: agentMap[name].total,
      };
    });

  // Cross-queue overlap: a single abandoned call that progressed
  // through multiple queues (e.g. A_Q_CSR -> Backup CSR overflow)
  // shows up under each queue's sentinel row. Building a global
  // parentId -> Set<queueName> map lets us:
  //   1. Tag each entry with "[also rang X, Y]" so the relationship
  //      is visible to the user.
  //   2. Report a unique-parents count alongside the per-queue total
  //      ("8 unique calls across 3 queues (10 ring events)").
  const parentToQueues = {};   // parentId -> { qname: true, ... }
  Object.keys(queueOnlyMap).forEach(function (qname) {
    queueOnlyMap[qname].entries.forEach(function (e) {
      if (!e.parentId) return;
      if (!parentToQueues[e.parentId]) parentToQueues[e.parentId] = {};
      parentToQueues[e.parentId][qname] = true;
    });
  });

  // Build queue-only sections (one per queue with no-ring entries),
  // sorted by queue name; entries within each sorted by date + time.
  // Per-entry `alsoIn`: queues OTHER than this one where the same
  // parent ID also appears. Empty when the call only hit one queue.
  const queueOnly = Object.keys(queueOnlyMap)
    .sort()
    .map(function (queueName) {
      const list = queueOnlyMap[queueName].entries.slice().map(function (e) {
        const others = [];
        if (e.parentId && parentToQueues[e.parentId]) {
          Object.keys(parentToQueues[e.parentId]).forEach(function (q) {
            if (q !== queueName) others.push(q);
          });
          others.sort();
        }
        return {
          date: e.date, time: e.time, label: e.label,
          abandoned: e.abandoned, parentId: e.parentId,
          sortKey: e.sortKey, bucket: e.bucket,
          alsoIn: others,
        };
      });
      list.sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return a.sortKey - b.sortKey;
      });
      return {
        queue: queueName,
        entries: list,
        total: queueOnlyMap[queueName].total,
        outOfRange: queueOnlyMap[queueName].outOfRange || 0,   // DD-4: rings in the count but in no chart bar
      };
    });

  // Unique queue-only abandoned calls across all queues (parent IDs).
  // Total ring events = sum of per-queue totals (10 in the sample).
  const queueOnlyUniqueCount = Object.keys(parentToQueues).length;
  const queueOnlyEventCount = queueOnly.reduce(
    function (s, q) { return s + q.total; }, 0);

  // R5 (owner): enrich the queue-only abandoned entries with per-call facts
  // from inbound_calls (wait time + insurer label). Best-effort -- a Neon
  // miss leaves the entries exactly as before. DL-6: a FAILED enrichment is
  // flagged (meta.enrichmentFailed) and the payload is not cached.
  const enrichment = missedEnrichQueueOnlyFromInbound_(queueOnly);

  // Chart labels
  const chartLabels = [];
  for (let i = 0; i < totalBuckets; i++) {
    chartLabels.push(formatMinutesAmPm_(startMin + i * MISSED_BUCKET_MINUTES));
  }

  return {
    meta: {
      department: dept,
      from: from, to: to,
      exceptionDays: (excInfo && excInfo.excluded.length) ? exceptionDaysMeta_(excInfo, from, to) : undefined,   // #81
      scope: scope,
      rosterSize: roster.names.length,
      rowsMatched: rowsMatched,
      agentCount: agents.length,
      totalMissed: totalMissed,
      // ALL abandoned calls in scope (both rang-an-agent and queue-
      // only). One abandoned parent counts as 1 regardless of how
      // many agents rang or whether any did.
      abandonedCallCount: Object.keys(uniqueAbandonedParents).length,
      // Subset: abandoned calls that NEVER rang an agent. Surfaced
      // separately in the summary line when > 0.
      noRingAbandonCount: Object.keys(uniqueNoRingParents).length,
      // Per-ring count for diagnostics (one increment per red
      // timestamp; agent rings only). Same as the number of red
      // rows in the agent grid.
      abandonedRings: abandonedRings,
      // Queue-only headline counts. queueOnlyUniqueCount dedupes by
      // parent ID across queues (overflow calls); queueOnlyEventCount
      // is the raw sum of per-queue entries (still useful to surface
      // the overflow signal in the headline).
      queueOnlyUniqueCount: queueOnlyUniqueCount,
      queueOnlyEventCount: queueOnlyEventCount,
      // Dates whose AD/AF abandoned cells were corrupted by the number-coercion
      // bug and excluded from the counts above (rebuild from Raw Data). The
      // client surfaces a note so a lost row isn't mistaken for "0 abandoned".
      abandonedDetailLost: Object.keys(abandonedDetailLostDates).length > 0,
      abandonedDetailLostDates: Object.keys(abandonedDetailLostDates).sort(),
      // Adoption round: which mode produced these figures, and whether the
      // B-1 mapping fault rolled the window back to the all-queue rollup.
      queueSplitScope: qsInfo ? qsInfo.scope : 'off',
      queueSplitApplied: qsInfo ? qsInfo.applied : 0,
      queueSplitFellOpen: !!(qsInfo && qsInfo.fellOpenUnmatched),
      queueSplitUnmatched: (qsInfo && qsInfo.unmatchedQueues) || [],
      // DL-6: the queue-only entries' wait / insurer facts could not be read.
      enrichmentFailed: enrichment === 'failed',
      generatedAt: new Date().toISOString(),
    },
    agents: agents,
    queueOnly: queueOnly,
    chart: {
      labels: chartLabels,
      counts: chartCounts,
      abandoned: chartAbandoned,
    },
  };
}

function emptyMissedReport_(dept, from, to, scope, rosterSize) {
  return {
    meta: {
      department: dept,
      from: from, to: to,
      scope: scope,
      rosterSize: rosterSize || 0,
      rowsMatched: 0,
      agentCount: 0,
      totalMissed: 0,
      abandonedCallCount: 0,
      noRingAbandonCount: 0,
      abandonedRings: 0,
      queueOnlyUniqueCount: 0,
      queueOnlyEventCount: 0,
      abandonedDetailLost: false,
      abandonedDetailLostDates: [],
      generatedAt: new Date().toISOString(),
    },
    agents: [],
    queueOnly: [],
    chart: { labels: [], counts: [], abandoned: [] },
  };
}

/**
 * Normalizes a time string to a canonical 24-hour "H:MM:SS" key for
 * cross-column matching. Handles:
 *   - 24-hour "21:15:23"     -> "21:15:23"
 *   - 12-hour "9:15:23 PM"   -> "21:15:23"
 *   - 12-hour "9:15:23 AM"   -> "9:15:23"
 *   - "12:30:00 AM"          -> "0:30:00"
 *   - "12:30:00 PM"          -> "12:30:00"
 *   - Hour-padding "09:15:23" -> "9:15:23"
 *   - Missing seconds "9:15"  -> "9:15:00"
 *
 * Returns '' if unparseable.
 */
function normTimeKey_(s) {
  if (s == null || s === '') return '';
  let str = String(s).trim().toUpperCase();
  const isPM = /\bPM\b/.test(str);
  const isAM = /\bAM\b/.test(str);
  str = str.replace(/\s*(AM|PM)\s*/, '').trim();

  // DD-1 (broad-scan 2026-09-17): the SHEET path hands K..AC / AF cells through
  // unsanitized, and a still-coerced cell renders as "12/30/1899 10:23:33" (the
  // 1899-epoch time serial, CLAUDE.md's comma-joined coercion gotcha).
  // `parseInt("12/30/1899 10")` is 12, so that ring keyed at 12:23 -- shown at
  // noon on the sheet path and at 10 AM on the Neon path (sanitized on write).
  // Recover the lossless single-value date-render the way
  // sanitizeSlotCellForNeon_ does (keep the time part), and refuse any other
  // non-numeric hour token rather than mis-key it.
  const dateRender = str.match(/^\d{1,2}\/\d{1,2}\/\d{4}\s+(\d{1,2}:\d{2}(?::\d{2})?)$/);
  if (dateRender) str = dateRender[1];

  const parts = str.split(':');
  if (parts.length < 2) return '';
  if (!/^\d{1,2}$/.test(parts[0].trim())) return '';
  let h = parseInt(parts[0]) || 0;
  const m = parseInt(parts[1]) || 0;
  const sec = parts.length >= 3 ? (parseInt(parts[2]) || 0) : 0;

  if (isPM && h < 12) h += 12;
  else if (isAM && h === 12) h = 0;

  const pad = function (n) { return n < 10 ? '0' + n : String(n); };
  return h + ':' + pad(m) + ':' + pad(sec);
}

/**
 * Normalized "H:MM:SS" key -> minutes past midnight.
 */
function parseHmsKeyToMinutes_(key) {
  if (!key) return -1;
  const parts = key.split(':');
  if (parts.length < 2) return -1;
  const h = parseInt(parts[0]) || 0;
  const m = parseInt(parts[1]) || 0;
  return h * 60 + m;
}

/**
 * Normalized "H:MM:SS" key -> total seconds past midnight (used as a
 * numeric chronological sort key).
 */
function hmsKeyToSeconds_(key) {
  if (!key) return 0;
  const parts = key.split(':');
  if (parts.length < 2) return 0;
  const h = parseInt(parts[0]) || 0;
  const m = parseInt(parts[1]) || 0;
  const s = parts.length >= 3 ? (parseInt(parts[2]) || 0) : 0;
  return h * 3600 + m * 60 + s;
}

/**
 * "9:15:23" (24-hour) -> "9:15:23 AM". Preserves seconds for parity with
 * the legacy missed-timestamp display.
 */
function formatHmsToAmPm_(timeStr) {
  if (!timeStr) return '';
  const parts = String(timeStr).trim().split(':');
  if (parts.length < 2) return timeStr;
  let h = parseInt(parts[0]) || 0;
  const m = String(parts[1] || '00').padStart(2, '0');
  const s = String(parts[2] || '00').padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return h + ':' + m + ':' + s + ' ' + ampm;
}

/**
 * Total-minutes-past-midnight -> "H:MM AM/PM" label (no seconds, used
 * for chart bucket labels).
 */
function formatMinutesAmPm_(totalMinutes) {
  let h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12; if (h === 0) h = 12;
  return h + ':' + (m < 10 ? '0' + m : m) + ' ' + ampm;
}
