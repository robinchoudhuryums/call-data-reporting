/**
 * Data layer.
 *
 * Public API (called via google.script.run from the client):
 *   getDepartmentSummary({ department, from, to })
 *     -> { meta, rows, totals }
 *
 * Authorization: every request re-resolves the caller and rejects
 *   any cross-department access. Admins can request any department
 *   that exists in the dept list; managers are pinned to theirs.
 *
 * Caching: 6 hours (REPORT_CACHE_TTL_SECONDS) per summary key -- the
 *   versioned `summary:vN` prefix plus dept, window, scope and sub-scope,
 *   then the suffixes that keep a 6 h key honest: the freshness tag (the
 *   latest DQE date, so the morning import mints new keys), the queue
 *   freshness tag, the read-source and queue-split scope, and the roster
 *   hash (INV-30 has the full list). Only the latest-date lookups are on the
 *   5-minute tier (CACHE_TTL_SECONDS). Cached payload is the full response
 *   with meta.cacheHit overwritten to true on serve.
 *
 * Performance: rows come through the DAL (sheetFetchDqeRows_ /
 *   neonFetchDqeRows_, NeonRead.gs) -- a date-column scan finds the window's
 *   first and last row and only that span is read at full width, memoized
 *   per execution; the all-history extension read is separate and narrow
 *   (dqeExtGrid_, cols C..D since CLN-1). The per-row date filter, roster
 *   filter and aggregation are in memory. Roster read separately from
 *   DO NOT EDIT! (cheap, one column). (Scan F53: this header still described
 *   the 5-minute cache and one whole-sheet A..AH read.)
 */

/**
 * Returns the most-recent ISO date present in DQE Historical Data,
 * across all agents (no dept filter). Cached for 5 min under
 * `latestDate:v1`. The dashboard uses this at init time so the
 * default From/To pair lands on a day with actual data instead of
 * today (which may be before the daily ingest has run, or a
 * weekend with no activity).
 *
 * Returns the ISO string ('YYYY-MM-DD') or null if the sheet is
 * empty.
 */
/**
 * The getLatestDataDate cache key, in ONE place (ENG-9: the smoke check
 * removes it to exercise the real read path rather than a 5-min cached value).
 */
function latestDateCacheKey_() {
  const source = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  return 'latestDate:v1:' + source;
}

function getLatestDataDate() {
  // CORE-1/DEEP-1: signed-in gate (role 'none' refused). The F-28 commit
  // message claimed this gate but it never landed -- until now these
  // metadata reads were callable by ANY domain visitor (incl. ones on the
  // access-denied page), each cache-miss burning an owner-permission
  // whole-column scan. Internal callers (CacheWarm trigger, Overview) run
  // as an authorized user / the owner, and auth lookups are 60s-cached.
  const gateUser = resolveUser_(Session.getActiveUser().getEmail());
  if (!gateUser || gateUser.role === 'none') throw new Error('Not authorized.');
  const cache = CacheService.getScriptCache();
  // F1 read-back (Phase 3.2 cutover #1): the cache key is suffixed with
  // the active source so flipping DQE_READ_SOURCE doesn't serve a value
  // computed from the other source (Neon can lag the sheet mid-backfill).
  // Default 'sheet' => byte-identical to pre-cutover behavior.
  const source = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  const KEY = latestDateCacheKey_();
  // Sentinel for the negative case (sheet missing / empty) so we
  // don't reopen the spreadsheet on every page load when the data
  // pipeline is broken or before first ingest.
  const NEGATIVE = '__none__';
  const cached = cache.get(KEY);
  if (cached === NEGATIVE) return null;
  if (cached) return cached;

  const cachePut = function (v) {
    try { cache.put(KEY, v, CACHE_TTL_SECONDS); } catch (e) {}
  };

  // When DQE_READ_SOURCE=neon, read MAX(call_date) from dqe_history (one
  // indexed query vs a whole-column sheet scan). Best-effort: any
  // null/empty/error falls through to the sheet scan below, so a Neon
  // hiccup degrades to today's behavior rather than failing.
  let neonAttempted = false;   // R8-C2: see cacheNegative_ below
  if (source === 'neon' && typeof neonGetMaxDqeDate_ === 'function') {
    neonAttempted = true;
    const _t0 = Date.now();
    const neonMax = neonGetMaxDqeDate_();
    if (neonMax) {
      if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('getLatestDataDate', 'neon', _t0, 1);
      cachePut(neonMax); return neonMax;
    }
    Logger.log('getLatestDataDate: neon returned no date; falling back to sheet.');
  }

  // R8-C2 (the F6 discipline, applied here): only cache the NEGATIVE
  // sentinel when it was computed WITHOUT a failed primary source. On the
  // neon path, reaching the sheet fallback means Neon just errored/returned
  // null -- if the sheet is also absent/empty (the trimmed-sheet end state),
  // caching NEGATIVE pins "no data" under the :neon key for the 5-min TTL
  // even after Neon recovers, blanking the My-Department date default and
  // the freshness pill's DQE component. Serve null uncached instead so the
  // next request retries.
  const cacheNegative_ = function () { if (!neonAttempted) cachePut(NEGATIVE); };

  const _tSheet = Date.now();
  // F9: one shared bounds scan (see sheetScanDqeDateBounds_) instead of this
  // function's own whole-column read -- getLatestDataDates needs the MIN from
  // the same column, and on a cold cache the two used to scan it twice.
  const bounds = sheetScanDqeDateBounds_();
  if (!bounds.max) { cacheNegative_(); return null; }   // R8-C2 (missing/empty sheet, or no parseable date)
  if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('getLatestDataDate', 'sheet', _tSheet, bounds.rows);
  cachePut(bounds.max);
  return bounds.max;
}

// F9: per-execution memo for the DQE date-column bounds. Same discipline as
// DEPT_CONFIG_ROWS_MEMO_ / QCD_SHEET_DATA_MEMO_ -- `var` so the test harness can
// reset it through the global object between fixture swaps.
var DQE_DATE_BOUNDS_MEMO_ = null;

// R44: the DQE date column, READ ONCE PER EXECUTION and returned already
// normalized to ISO. `var` so a harness can reset it (see DQE_EXEC_MEMOS).
//
// Measured on a live 31.9k-row sheet: ONE read of this single column costs
// ~7.4s, and a combined sub-queue view read it THREE times -- once for
// sheetScanDqeDateBounds_ and once per department inside dqeWindowRowSpan_
// (a Sales+PAP request spent ~22s of its 53s re-reading the same column).
// The column is DEPT-INDEPENDENT, so every one of those reads returned
// identical bytes. R40 made this argument for the DAL's row sets; the same
// argument was always true here and was simply never made.
//
// It caches the ISO-NORMALIZED array rather than the raw cells, which also
// removes the per-row rowDateIso_ pass each caller ran (R27 memoizes the Date
// branch, but the call itself still costs something 31.9k times).
//
// SCOPE: `DQE Historical Data`'s date column ONLY -- all callers pass that
// sheet. The row-count guard catches a sheet that grew within one execution;
// it cannot distinguish a different sheet of the same height, so do not reuse
// this helper for another sheet.
var DQE_DATE_COL_MEMO_ = null;   // { iso: [...], rows: n }

function dqeDateColumnIso_(sheet, lastRow, ssTZ) {
  const want = lastRow - 1;
  if (DQE_DATE_COL_MEMO_ && DQE_DATE_COL_MEMO_.rows === want) return DQE_DATE_COL_MEMO_.iso;
  const values = sheet.getRange(2, HISTORICAL_COLS.DATE, want, 1).getValues();
  const iso = new Array(values.length);
  for (let i = 0; i < values.length; i++) iso[i] = rowDateIso_(values[i][0], ssTZ);
  DQE_DATE_COL_MEMO_ = { iso: iso, rows: want };
  return iso;
}

// R44: the ext slice (cols C..D since CLN-1) the ext derivation scans, READ ONCE PER EXECUTION.
// The GRID is dept-independent -- only the rosterSet filter applied to it is
// per-dept, and that is in-memory -- so a combined sub-queue view was reading
// ~64k identical cells (~128k before CLN-1) once per department. Shared by BOTH
// derivations: the sheet path (deptQueueExtsFromSheet_) and the Neon path's
// sheet fallback (deptQueueExtsForNeonReader_), which have the same repetition.
var DQE_EXT_GRID_MEMO_ = null;   // { grid: [[...]], rows: n }

// CLN-1: only the two columns the derivation reads -- AGENT (C) and QUEUE_EXT
// (D) -- so half the cells of the old A..D slice. The grid's rows are therefore
// [agent, ext]; DQE_EXT_GRID_COLS_ tells getDeptQueueExts_ where to look.
var DQE_EXT_GRID_COLS_ = { agent: 0, ext: HISTORICAL_COLS.QUEUE_EXT - HISTORICAL_COLS.AGENT };

function dqeExtGrid_(sheet, lastRow) {
  const want = lastRow - 1;
  if (DQE_EXT_GRID_MEMO_ && DQE_EXT_GRID_MEMO_.rows === want) return DQE_EXT_GRID_MEMO_.grid;
  const grid = sheet.getRange(2, HISTORICAL_COLS.AGENT, want,
    HISTORICAL_COLS.QUEUE_EXT - HISTORICAL_COLS.AGENT + 1).getValues();
  DQE_EXT_GRID_MEMO_ = { grid: grid, rows: want };
  return grid;
}

/**
 * F9. ONE scan of `DQE Historical Data`'s date column yielding BOTH bounds,
 * memoized per execution.
 *
 * Two callers want different ends of the same column: `getLatestDataDate` wants
 * the MAX, and `getLatestDataDates` wants the MIN too (`dqeEarliest`, the R12-26
 * coverage start). They each ran their own whole-column `getValues()`, so a cold
 * cache read a multi-year column TWICE per 5-minute expiry -- pure duplicated
 * cost, since the second scan derived nothing the first couldn't have.
 *
 * Returns `{ min, max, rows }` with `max === null` when the sheet is missing,
 * empty, or holds no parseable date. Callers keep their OWN negative-cache
 * semantics (R8-C2) -- this helper deliberately doesn't cache across requests,
 * only within one execution.
 */
function sheetScanDqeDateBounds_() {
  if (DQE_DATE_BOUNDS_MEMO_) return DQE_DATE_BOUNDS_MEMO_;
  const empty = { min: null, max: null, rows: 0 };
  // R26c: SPLIT TIMING. `getLatestDataDate` was measured at 36.5s on a live
  // request, and this is the whole of its sheet path -- but "36.5s" does not
  // say WHICH half: opening the workbook (`openSpreadsheet_()` is a bare
  // `SpreadsheetApp.openById`, unmemoized and called ~80x across the project,
  // so a large workbook's open cost is paid again on every call) or reading
  // the 31.5k-row date column. Those have opposite fixes -- memoize the handle
  // vs. bound the scan -- and guessing wrong costs a wide-blast-radius change
  // for nothing. So the two are timed separately and logged under the existing
  // `[dqe-read]` prefix; the next slow morning identifies the half to fix.
  const _tOpen = Date.now();
  const ss = openSpreadsheet_();
  const sheet = ss.getSheetByName(SHEETS.HISTORICAL);
  const openMs = Date.now() - _tOpen;
  if (!sheet) { DQE_DATE_BOUNDS_MEMO_ = empty; return empty; }
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) { DQE_DATE_BOUNDS_MEMO_ = empty; return empty; }
  const ssTZ = ss.getSpreadsheetTimeZone();
  // The Date column is at HISTORICAL_COLS.DATE. Scan only that column to keep
  // the read cheap.
  const _tScan = Date.now();
  const iso = dqeDateColumnIso_(sheet, lastRow, ssTZ);
  let min = '', max = '';
  for (let i = 0; i < iso.length; i++) {
    if (!iso[i]) continue;
    if (iso[i] > max) max = iso[i];
    if (!min || iso[i] < min) min = iso[i];
  }
  const scanMs = Date.now() - _tScan;
  logDqeBoundsTiming_(openMs, scanMs, lastRow - 1);
  const out = max ? { min: min || null, max: max, rows: lastRow - 1 } : empty;
  DQE_DATE_BOUNDS_MEMO_ = out;
  return out;
}

/**
 * R26c. One log line attributing the bounds scan's cost between opening the
 * workbook and reading the date column. Best-effort by the
 * `logDqeReadTiming_` contract -- a timing line must never be able to break
 * the read it measures.
 */
function logDqeBoundsTiming_(openMs, scanMs, rowCount) {
  try {
    Logger.log('[dqe-read] dqeDateBounds source=sheet rows=%s openMs=%s scanMs=%s',
      (rowCount === null || rowCount === undefined) ? '?' : rowCount,
      openMs, scanMs);
  } catch (e) { /* best-effort */ }
}

/**
 * Returns latest-data dates per source plus the overall max, used
 * by the header freshness pill so it doesn't go stale when one
 * source (e.g. QCD Historical Data) is updated independently of
 * another (e.g. DQE Historical Data via the cdr-report build).
 *
 * Shape:
 *   { dqe: 'yyyy-MM-dd' | null,
 *     qcd: 'yyyy-MM-dd' | null,
 *     latest: 'yyyy-MM-dd' | null }   // MAX of the above
 *
 * Cached 5 min under `latestDates:v2:<source>`. The DQE component comes
 * from the source-aware `getLatestDataDate()`, so the combined blob is
 * source-suffixed too (mirroring `latestDate:v1:<source>`) -- otherwise a
 * `DQE_READ_SOURCE` flip could serve a stale combined value computed from
 * the other source for up to the TTL. The single-source
 * `getLatestDataDate()` above is kept for the My Department From/To
 * default (which should still snap to DQE specifically -- the
 * agent table draws from DQE; defaulting to a QCD-only date would
 * land the table on an empty day).
 */
function getLatestDataDates() {
  // CORE-1/DEEP-1: signed-in gate, mirroring getLatestDataDate above.
  const gateUser = resolveUser_(Session.getActiveUser().getEmail());
  if (!gateUser || gateUser.role === 'none') throw new Error('Not authorized.');
  const cache = CacheService.getScriptCache();
  // R-1: the blob now has a source-aware QCD component too, so the key uses
  // the COMBINED DQE+QCD tag (readSourceCacheTag_, the CORE-3 pattern) --
  // a flip of EITHER read-source flag can't serve a cross-source blob.
  const source = (typeof readSourceCacheTag_ === 'function')
    ? readSourceCacheTag_()
    : ((typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet');
  const KEY = 'latestDates:v2:' + source;
  const cached = cache.get(KEY);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* recompute */ }
  }

  const result = { dqe: null, qcd: null, latest: null, dqeEarliest: null, qcdEarliest: null };
  // F6: only cache a result computed WITHOUT a thrown error. A transient read
  // failure (e.g. the QCD scan throwing after DQE was read) would otherwise
  // pin a null/partial blob for the full TTL, blanking the freshness pill even
  // after the underlying read recovers. On error we return the partial result
  // UNCACHED so the next call retries.
  let computedOk = true;
  // DATA-5 (broad-scan 2026-10-12): the R8-C2 rule, applied per component. A
  // component that came back EMPTY after its Neon read failed (and the sheet
  // fallback had nothing either -- the trimmed-sheet end state) is an outage,
  // not "no data": serve it, but never cache it, or the pill and the date
  // clamps stay blank for the TTL after Neon recovers. A positive value from
  // the sheet fallback still caches, as the singular getLatestDataDate's does.
  let failedSourceEmpty = false;
  try {
    const ss = openSpreadsheet_();
    const ssTZ = ss.getSpreadsheetTimeZone();

    // DQE Historical Data -- col B (date). Reuses the cached
    // single-source result so we don't double-scan.
    result.dqe = getLatestDataDate();
    if (!result.dqe && typeof getDqeReadSource_ === 'function' && getDqeReadSource_() === 'neon') failedSourceEmpty = true;

    // QCD Historical Data -- col C. Pipeline writer is
    // autoImport.js's processIntegratedHistory QCD block; the
    // sheet may be absent on a fresh CDR Report ss that hasn't
    // ingested QCD yet, in which case we leave result.qcd null.
    // R-1: honor QCD_READ_SOURCE -- with reads on Neon the sheet may be
    // trimmed/aging, and the pill's QCD component previously went stale
    // with it. Neon null/empty/error falls back to the sheet scan.
    let qcdLatest = '';
    let qcdEarliest = '';
    let qcdNeonMissed = false;
    if (typeof getQcdReadSource_ === 'function' && getQcdReadSource_() === 'neon'
        && typeof neonGetMaxQcdDate_ === 'function') {
      qcdLatest = neonGetMaxQcdDate_() || '';
      qcdNeonMissed = !qcdLatest;
      if (qcdLatest && typeof neonGetMinQcdDate_ === 'function') {
        qcdEarliest = neonGetMinQcdDate_() || '';
      }
    }
    if (!qcdLatest) {
      const qcdSheet = ss.getSheetByName('QCD Historical Data');
      if (qcdSheet) {
        const lastRow = qcdSheet.getLastRow();
        if (lastRow >= 2) {
          const values = qcdSheet
            .getRange(2, QCD_HISTORICAL_COLS.DATE, lastRow - 1, 1)
            .getValues();
          for (let i = 0; i < values.length; i++) {
            const iso = rowDateIso_(values[i][0], ssTZ);
            if (iso && iso > qcdLatest) qcdLatest = iso;
            if (iso && (!qcdEarliest || iso < qcdEarliest)) qcdEarliest = iso;
          }
        }
      }
    }
    if (qcdLatest) result.qcd = qcdLatest;
    if (qcdEarliest) result.qcdEarliest = qcdEarliest;
    if (qcdNeonMissed && !qcdLatest) failedSourceEmpty = true;

    // R12-26: DQE COVERAGE START -- the earliest date each source actually
    // holds, so a report whose requested From predates the data can WARN
    // instead of silently rendering a shorter-than-claimed range. Neon path
    // = one indexed MIN(call_date); sheet path = its own date-column scan
    // (same cost class as the QCD scan above; the blob is 5-min cached).
    let dqeEarliest = '';
    let dqeMinNeonMissed = false;
    if (typeof getDqeReadSource_ === 'function' && getDqeReadSource_() === 'neon'
        && typeof neonGetMinDqeDate_ === 'function') {
      dqeEarliest = neonGetMinDqeDate_() || '';
      dqeMinNeonMissed = !dqeEarliest;
    }
    if (!dqeEarliest) {
      // F9: the SHARED bounds scan -- `result.dqe` above came from
      // getLatestDataDate, which now reads the same memoized scan, so a cold
      // cache costs ONE whole-column read here instead of two.
      const bounds = sheetScanDqeDateBounds_();
      if (bounds.min) dqeEarliest = bounds.min;
    }
    if (dqeEarliest) result.dqeEarliest = dqeEarliest;
    if (dqeMinNeonMissed && !dqeEarliest) failedSourceEmpty = true;

    // Overall max -- drives the pill's visible date + age. When
    // both sources agree, the pill matches DQE (normal steady
    // state). When they differ (e.g. during a migration where
    // QCD is fresh but DQE hasn't been rebuilt yet), the pill
    // reflects the most recent any-data signal and the tooltip
    // shows the per-source breakdown.
    if (result.dqe && result.qcd) {
      result.latest = result.dqe > result.qcd ? result.dqe : result.qcd;
    } else {
      result.latest = result.dqe || result.qcd || null;
    }
  } catch (e) {
    Logger.log('getLatestDataDates failed: %s', e);
    computedOk = false;
  }
  if (computedOk && !failedSourceEmpty) {
    try { cache.put(KEY, JSON.stringify(result), CACHE_TTL_SECONDS); } catch (e) {}
  } else if (failedSourceEmpty) {
    Logger.log('getLatestDataDates: a Neon read failed and its sheet fallback was empty -- served UNCACHED (DATA-5).');
  }
  return result;
}

/**
 * S2-0 cutover switch for the sub-queue Phase 2 narrowing.
 *
 *   'off'  (DEFAULT) -- no narrowing anywhere. Every DQE surface reports the
 *                       all-queue rollup, which is the last state in which all
 *                       six of them AGREED.
 *   'dept'           -- narrow each row to the department's own queues
 *                       (the Phase 2 behavior).
 *
 * WHY THIS DEFAULTS OFF. Phase 2 changed what "a department's calls" means,
 * and `applyQueueSplitToRows_` is called from exactly ONE place --
 * `computeSummary_`. So the narrowing reached the My Department table and the
 * manager digests (which call computeSummary_) while the Company Overview,
 * Insights, the Individual Report, the Missed Calls report and the
 * low-answer-rate ALERT engine all kept reporting all-queue figures for the
 * same dept and window. A manager comparing the Overview tile against the My
 * Department totals saw two different answer rates with nothing on screen
 * explaining why, and the alert threshold was evaluated on a different number
 * than the dashboard displayed.
 *
 * That is not a Phase 2 defect so much as an unfinished rollout (Phase 3
 * = Missed, Phase 4 = IR/Insights; Overview + Alerts were never in the phase
 * plan at all). Until every surface narrows, ONE consistent definition beats a
 * more accurate definition applied to a minority of surfaces -- an internal
 * reporting tool's value is being believed.
 *
 * Flipping to 'dept' is a Script Property edit, no redeploy. Do it only when
 * every DQE reader narrows; the cache key carries this value (see
 * getDepartmentSummary) so a flip can't serve a cross-mode payload for the TTL.
 */
/**
 * QSV (cycle 262): the queue-split dimension of a CACHE KEY -- 'off', or the
 * scope plus the version of the verdict rules ('dept-q2' since QSV-1 / QSV-2).
 * Every cached surface that narrows puts THIS in its key, not the bare scope:
 * a change to which windows are narrowed changes the figures under `dept`
 * only, so bumping the suffix here re-keys exactly those payloads -- all of
 * them, in one place -- and leaves every `off` entry (whose figures did not
 * change) valid. The INV-30 version bump, scoped to the mode it concerns.
 */
var QUEUE_SPLIT_RULES_VERSION_ = 2;
function queueSplitCacheTag_() {
  return getQueueSplitScope_() === 'dept' ? ('dept-q' + QUEUE_SPLIT_RULES_VERSION_) : 'off';
}

function getQueueSplitScope_() {
  try {
    var v = String(PropertiesService.getScriptProperties()
                     .getProperty('QUEUE_SPLIT_SCOPE') || 'off').toLowerCase().trim();
    return v === 'dept' ? 'dept' : 'off';
  } catch (e) { return 'off'; }
}

/**
 * Sub-queue Phase 2: narrow each source row to the DEPARTMENT'S OWN QUEUES.
 *
 * GATED by getQueueSplitScope_() -- a no-op returning the empty shape unless
 * QUEUE_SPLIT_SCOPE=dept. The gate lives HERE rather than at the call site so
 * that Phases 3/4 (Missed, IR/Insights) inherit it by adopting this function,
 * instead of each re-deciding whether the feature is on.
 *
 * The bug this closes: a DQE row is keyed on (date, agent) with no queue
 * dimension, so an agent on two departments' rosters showed the SAME
 * all-queue figures in both departments' views -- a Spanish-only view
 * reported that agent's CSR calls too.
 *
 * Phase 1 gave every row a per-queue breakdown (col AI / `queue_split`). This
 * rewrites the six per-agent metrics in place from that department's slice
 * BEFORE the aggregation loop runs, so every downstream rule -- the E5 prior
 * window, INV-53 floater gating, diagnostics, the totals row -- inherits the
 * narrowing with no change of its own. Deliberately a pre-pass rather than
 * edits inside the loop: `computeSummary_` is the most heavily pinned function
 * in the app and none of its rules should have to learn about queues.
 *
 * FAILS OPEN, in FOUR separate ways, because showing a department ZERO calls
 * is far worse than showing it too many:
 *   1. A dept with NO mapped queues is left entirely alone. Its slice would be
 *      empty, i.e. all zeros, which would read as "nobody worked today".
 *   2. A row with no split -- built before Phase 1, an INV-23 sentinel, or a
 *      row whose split threw -- keeps its rollup figures.
 *   3. Unparseable JSON keeps the rollup rather than throwing.
 *   4. B-1: the dept HAS mapped queues and the rows DO carry splits, but not
 *      one of the queue names observed across the whole window matches the
 *      dept's list. That is a CONFIGURATION fault (a name-space mismatch), not
 *      a quiet day, and narrowing on it zeroes the department -- so the whole
 *      window is rolled back to its all-queue figures and the fault is
 *      reported rather than rendered as data.
 *
 *      The three original paths all covered "we have no split to apply"; this
 *      one covers "we applied it and it matched nothing", which is the likely
 *      failure here because the two name spaces genuinely differ:
 *      `queuesForDept_` returns QCD-canonical names (`A_Q_CustomerSuccess`)
 *      while a split's keys are the RAW pipeline names (`A_Q_CSR`). The bridge
 *      is the admin-populated Dept Config "Inbound queue aliases" column, and
 *      nothing verifies it is complete.
 *
 *      Deliberately assessed PER WINDOW, not per row: a single row matching
 *      nothing is legitimate (a crossover agent whose whole day was on the
 *      other dept's queues), and failing open on THAT would re-introduce the
 *      very bug Phase 2 exists to fix. Only "no row in the window matched any
 *      observed queue" indicates the mapping itself is wrong. An `{}` split
 *      contributes no observed queue names, so a genuinely-idle window still
 *      narrows to zero as it should.
 *
 *      QSV-1 (cycle 262, scan F2): A QUIET WINDOW IS NOT A MAPPING FAULT. The
 *      rule above cannot tell "the mapping is wrong" from "nobody rang this
 *      dept's queues in this window" -- both are roster rows carrying only
 *      OTHER queue names -- and the shorter the window the likelier the
 *      second: a one-day view (My Department's default, the daily alert and
 *      digest, the day quick view, the agent-day header) showed a sub-queue
 *      department its agents' ALL-QUEUE figures on any day its own queue was
 *      silent. So a window with names observed and none matched is rolled
 *      back only if it cannot be shown QUIET (qsQuietWindow_), which needs
 *      BOTH: (a) every observed name is claimed by SOME department -- a name
 *      nobody claims may be this dept's own queue under a new raw name, the
 *      fault B-1 exists for; and (b) the mapping is demonstrably LIVE: a
 *      roster row matched one of the dept's queues -- on ANY date among the
 *      rows in hand (matching is today's config against stored names, so one
 *      match proves the config works for this roster), or, with none in
 *      hand, inside the QS_VERDICT_LOOKBACK_DAYS_ ending at the window's last
 *      day (one cached roster read, qsMappingLive_). Anything unknown -- no
 *      config, no read -- is "not quiet", i.e. the pre-QSV-1 fall-open.
 *
 *      QSV-2 (scan F8): ONE VERDICT PER WINDOW. A caller whose fetch spans
 *      several windows it SHOWS (current, prior, the monthly trend) names
 *      them in `opts.verdictWindows` ([{from, to}], the shown window first);
 *      each is judged on its own evidence, and rows in none of them are
 *      judged per calendar month. Before, the current window's verdict was
 *      applied to the whole fetch, so a raw queue name that changed inside
 *      the span narrowed every earlier period to zero. `out.fellOpenUnmatched`
 *      is the FIRST window's verdict; `out.verdicts` lists every group.
 *      ONE BASIS WHEN THE SHOWN WINDOW FALLS OPEN: every other group is then
 *      rolled back with it (`byShown`), exactly as before QSV-2 -- a figure on
 *      screen is never compared with a prior on a different basis because of
 *      a fault in the window being shown. The reverse (shown narrowed, an
 *      older window all-queue) is the F8 case and IS mixed; the caller
 *      publishes it.
 *      `opts.verdictFromIso` (NUM-4: one span decides for the whole set) is
 *      still honoured when no windows are named.
 *      `opts.evidenceSpan` ({from, to}) declares that the rows hold EVERY
 *      roster row dated in that span, so a lookback inside it is answered
 *      from the rows in hand and never read again.

 *      DATA-1 (broad-scan 2026-09-23, Batch 11): the evidence is gathered from
 *      the dept's OWN ROSTER rows only. Callers hand this function different
 *      row sets -- computeSummary_, the Missed report and the IR/Insights
 *      sheet paths pass EVERY agent's rows in the window, while the Overview,
 *      Alerts and the Neon paths pass roster rows -- and one other dept's
 *      agent taking a single call on a mapped queue used to be enough to
 *      "match", so the My Department table narrowed CSR to zero while the
 *      Overview tile and the alert engine fell open on the same data. Every
 *      row is still NARROWED; only the verdict (and `unmatchedQueues`, which
 *      otherwise listed every other dept's queues) reads the roster rows.
 *      The roster comes from `opts.assessAgents` (names), or `opts.rowsAreRoster`
 *      (the caller already filtered -- queueSplitNarrowedCopy_'s contract), or a
 *      getRosterForDepartment_ read; an empty roster assesses every row, as
 *      before.
 * Every row is tagged `queueScoped` so the caller can tell which of its
 * numbers were actually narrowed, and the client can say so.
 *
 * Queue names are matched case-insensitively on the RAW name the pipeline
 * captured (`A_Q_CSR`), against `inboundQueuesForDept_` -- `queuesForDept_`
 * (QCD-canonical) UNIONed with the Dept Config "Inbound queue aliases" raw
 * names. That union exists precisely because the two name spaces differ, and
 * the Missed report already matches sentinels the same way (R8-1). Matching
 * `queuesForDept_` alone would silently drop CSR's main queue.
 *
 * Returns { dates: {iso: true} } for the dates that had at least one split --
 * split-awareness is a property of the DATE, not the row (a sentinel row never
 * carries one), so this is what the "split from <date>" note is built from.
 */
function applyQueueSplitToRows_(srcRows, dept, opts) {
  const out = { dates: {}, queues: [], applied: 0, unsplitRows: 0,
                // B-1 reporting. `unmatchedQueues` lists queue names seen in the
                // window's splits that this dept claims none of (bounded);
                // `fellOpenUnmatched` is true when NOTHING matched and the whole
                // window was rolled back.
                unmatchedQueues: [], fellOpenUnmatched: false, scope: 'off',
                // QSV-1 / QSV-2: one entry per verdict group, the SHOWN window
                // first -- { key, from, to, state, rows }, state one of 'none'
                // (nothing observed), 'narrowed', 'quiet' (nothing matched, and
                // shown to be a quiet window) or 'fellOpen' (rolled back).
                // `quiet` is the shown window's.
                verdicts: [], quiet: false };
  if (!srcRows || !srcRows.length) return out;
  // S2-0: off unless explicitly enabled. Returning the empty shape (applied 0,
  // no dates) means meta.queueSplitFrom stays null and the client renders no
  // coverage chip -- the payload is honestly "all queues", same as pre-Phase-2.
  if (getQueueSplitScope_() !== 'dept') return out;
  out.scope = 'dept';

  let queues = [];
  try {
    // includeChildren:FALSE is load-bearing. queuesForDept_ rolls a parent's
    // child queues in by default, so without this CSR's narrowing set contains
    // A_Q_Spanish: the "CSR only" tab would still show Spanish's calls, and a
    // combined view -- which builds Spanish from its OWN computeSummary_ call
    // -- would count them twice. Each dept narrows to the queues it owns.
    if (typeof inboundQueuesForDept_ === 'function') {
      queues = inboundQueuesForDept_(dept, { includeChildren: false }) || [];
    }
  } catch (e) {
    Logger.log('applyQueueSplitToRows_: queue lookup failed for ' + dept
               + ' -- leaving rows un-narrowed: ' + e);
    return out;
  }
  const want = {};
  queues.forEach(function (q) {
    const v = String(q == null ? '' : q).trim().toLowerCase();
    if (v) want[v] = true;
  });
  out.queues = queues;
  // Fail-open #1: no mapped queues -> every row keeps its rollup.
  if (!queues.length) return out;

  // DATA-1: which rows count as B-1 EVIDENCE (see the docblock). null = all.
  const assessSet = qsAssessAgentSet_(dept, opts);

  // B-1: window-level evidence that the dept's queue mapping is USABLE.
  // `observedQueues` counts distinct queue names seen in any split across the
  // whole row set; `matchedQueues` counts how many of those the dept claims
  // (both feed the `unmatchedQueues` report). The VERDICT is per group -- one
  // group per window the caller shows (QSV-2), or one for the whole set --
  // and rollback state is captured per row so a rollback is exact.
  const observedQueues = {};
  const matchedQueues  = {};
  // NUM-4: a caller that builds ONE surface from two windows (the Overview
  // tile: a 30-day pass and a year-to-date pass) names the window the verdict
  // belongs to. Evidence dated on or after `opts.verdictFromIso` decides for
  // the whole row set; with none in that span, every row decides, as before.
  const windows = qsVerdictWindows_(opts);
  const verdictFrom = (!windows && opts && opts.verdictFromIso) ? String(opts.verdictFromIso) : '';
  const groups = {}, groupOrder = [];
  const groupFor = function (dateIso) {
    const d = String(dateIso || '');
    let key = 'all', win = null;
    if (windows) {
      key = '';
      for (let w = 0; w < windows.length && !key; w++) {
        if (d >= windows[w].from && d <= windows[w].to) { key = 'w' + w; win = windows[w]; }
      }
      if (!key) key = 'm' + d.slice(0, 7);          // outside every shown window: per month
    }
    let g = groups[key];
    if (!g) {
      g = groups[key] = { key: key, win: win, observed: {}, matched: {}, vObserved: {}, vMatched: {},
                          rollback: [], maxDate: '', minDate: '' };
      groupOrder.push(key);
    }
    if (d && (!g.maxDate || d > g.maxDate)) g.maxDate = d;
    if (d && (!g.minDate || d < g.minDate)) g.minDate = d;
    return g;
  };
  if (windows) windows.forEach(function (w, i) {      // a shown window is reported even when it holds no row
    groups['w' + i] = { key: 'w' + i, win: w, observed: {}, matched: {}, vObserved: {}, vMatched: {},
                        rollback: [], maxDate: '', minDate: '' };
    groupOrder.push('w' + i);
  });
  // QSV-1: the dates on which a roster row matched one of the dept's queues --
  // the in-hand evidence that the mapping is live.
  const matchDates = {};

  for (let i = 0; i < srcRows.length; i++) {
    const row = srcRows[i];
    const raw = String(row.queueSplit == null ? '' : row.queueSplit).trim();
    if (!raw) { out.unsplitRows++; continue; }          // fail-open #2
    let split;
    try { split = JSON.parse(raw); } catch (e) { out.unsplitRows++; continue; }   // #3
    if (!split || typeof split !== 'object') { out.unsplitRows++; continue; }

    const g = groupFor(row.dateIso);
    let u = 0, r = 0, m = 0, a = 0, t = 0, n = 0;
    const isEvidence = !assessSet || assessSet[row.agent] === true;
    const inVerdict = isEvidence && !!verdictFrom && String(row.dateIso || '') >= verdictFrom;
    Object.keys(split).forEach(function (qName) {
      const key = String(qName).trim().toLowerCase();
      if (key && isEvidence) { observedQueues[key] = qName; g.observed[key] = qName; }   // keep the RAW spelling for the report
      if (key && inVerdict) g.vObserved[key] = qName;
      if (!want[key]) return;
      if (isEvidence) { matchedQueues[key] = true; g.matched[key] = true; if (row.dateIso) matchDates[row.dateIso] = true; }
      if (inVerdict) g.vMatched[key] = true;
      const e = split[qName] || {};
      u += Number(e.u) || 0;
      r += Number(e.r) || 0;
      m += Number(e.m) || 0;
      a += Number(e.a) || 0;
      t += Number(e.t) || 0;
      n += Number(e.n) || 0;
    });

    // Snapshot the pre-narrowing figures so fail-open #4 can restore them
    // EXACTLY rather than re-deriving them from the (now overwritten) row.
    g.rollback.push({
      row: row,
      totalUnique: row.totalUnique, totalRung: row.totalRung,
      totalMissed: row.totalMissed, totalAnswered: row.totalAnswered,
      tttSec: row.tttSec, attSec: row.attSec,
      slots: row.slots,   // adoption round: restored on full rollback (same ref)
    });

    row.totalUnique   = u;
    row.totalRung     = r;
    row.totalMissed   = m;
    row.totalAnswered = a;
    row.tttSec        = t;
    // ATT is a MEAN, so it is recomputed on this queue's own denominator
    // (parents with talk > 0), mirroring the rollup's own formula rather than
    // scaling the stored value. `n === 0` means this dept's queues produced no
    // talk time for the agent that day, so 0 is correct, and the accumulator
    // skips zeros anyway (INV-05 / avgNonzero_).
    row.attSec        = n ? Math.round(t / n) : 0;
    // avgAbdWaitSec / csrAvgAbdWaitSec are NOT narrowed: the pipeline computes
    // them once per DAY and stamps the same value on every agent row, so they
    // were never per-agent -- and there is nothing per-queue to slice.
    row.queueScoped   = true;

    // Adoption round (Phase 3 / agent app): narrow the missed-TIMELINE too.
    // The slot cells (K..AC) are ALL-QUEUE times, but each split entry carries
    // `mt` -- that queue's own missed times, written by the SAME pipeline pass
    // in the SAME CST convention (dqeQueueSplitForAgent_). Rebuild the row's
    // 19-slot array from the dept-matched queues' mt so the timeline agrees
    // with the narrowed counts; only when the caller opts in (opts.narrowSlots)
    // and the row actually carries slots. A new array is ASSIGNED, never
    // mutated in place, so queueSplitNarrowedCopy_'s shallow clones stay safe.
    if (opts && opts.narrowSlots && row.slots && row.slots.length) {
      const bucketed = row.slots.map(function () { return []; });
      Object.keys(split).forEach(function (qName) {
        if (!want[String(qName).trim().toLowerCase()]) return;
        String((split[qName] || {}).mt || '').split(',').forEach(function (tok) {
          const tm = String(tok).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
          if (!tm) return;
          const sec = Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3]);
          const idx = Math.floor((sec - 8 * 3600) / 1800);   // slots start 8:00 CST (INV-18/20)
          if (idx >= 0 && idx < bucketed.length) bucketed[idx].push(tm[0]);
        });
      });
      row.slots = bucketed.map(function (list) { return list.join(','); });
    }
  }

  // Fail-open #4 (B-1), per group. Queue names WERE observed and the dept
  // claims none of them. Unless the window can be shown QUIET (QSV-1), the
  // mapping is taken to be wrong: the group is rolled back to its all-queue
  // figures and the fault reported; narrowing on it would render a department
  // as zero with nothing on screen saying so.
  const observedKeys = Object.keys(observedQueues);
  const rollBackGroup = function (g) {
    g.rollback.forEach(function (snap) {
      const r = snap.row;
      r.totalUnique   = snap.totalUnique;
      r.totalRung     = snap.totalRung;
      r.totalMissed   = snap.totalMissed;
      r.totalAnswered = snap.totalAnswered;
      r.tttSec        = snap.tttSec;
      r.attSec        = snap.attSec;
      if (snap.slots !== undefined) r.slots = snap.slots;
      delete r.queueScoped;
    });
    g.rolledBack = true;
  };
  const quietCtx = { dept: dept, queues: queues, want: want, assessSet: assessSet, opts: opts, matchDates: matchDates };
  let logged = 0;
  groupOrder.forEach(function (key) {
    const g = groups[key];
    const useV = Object.keys(g.vObserved).length > 0;            // NUM-4: the named span decides
    const decObserved = useV ? g.vObserved : g.observed;
    const decMatched  = useV ? g.vMatched  : g.matched;
    const verdict = { key: key, from: g.win ? g.win.from : g.minDate, to: g.win ? g.win.to : g.maxDate,
                      state: 'none', rows: g.rollback.length };
    out.verdicts.push(verdict);
    // QSV-2: the shown window (judged first) fell open -> one basis for
    // everything on screen; the rest is rolled back with it, unjudged.
    if (windows && out.verdicts[0] !== verdict && out.verdicts[0].state === 'fellOpen') {
      rollBackGroup(g);
      if (g.rollback.length) { verdict.state = 'fellOpen'; verdict.byShown = true; }
      return;
    }
    if (!Object.keys(decObserved).length) return;                // nothing observed: nothing to decide
    if (Object.keys(decMatched).length) { verdict.state = 'narrowed'; return; }
    if (qsQuietWindow_(quietCtx, decObserved, g.win ? g.win.to : g.maxDate)) { verdict.state = 'quiet'; return; }
    verdict.state = 'fellOpen';
    rollBackGroup(g);
    if (logged++ < 3) {
      Logger.log('applyQueueSplitToRows_: ' + dept + ' claims [' + queues.join(', ')
        + '] but the splits of ' + verdict.from + '..' + verdict.to + ' only carry ['
        + Object.keys(decObserved).map(function (k) { return decObserved[k]; }).join(', ')
        + '] -- NO overlap, so the dept would have reported zero. '
        + 'Kept the all-queue rollup. Fix the Dept Config "Inbound queue aliases" '
        + 'for this dept (Operator State #14), then re-check with '
        + 'auditQueueSplitAttribution() (Operator State #41).');
    }
  });
  // What stands after the verdicts: the rows and dates still narrowed.
  groupOrder.forEach(function (key) {
    const g = groups[key];
    if (g.rolledBack) return;
    out.applied += g.rollback.length;
    g.rollback.forEach(function (snap) { out.dates[snap.row.dateIso] = true; });
  });
  // The verdict a caller publishes is the SHOWN window's: the first named
  // window, or the whole set.
  const shown = out.verdicts.length ? out.verdicts[0] : null;
  out.fellOpenUnmatched = !!(shown && shown.state === 'fellOpen');
  out.quiet = !!(shown && shown.state === 'quiet');
  // Partial mismatch is NOT rolled back (the matched queues are real and the
  // narrowing is correct for them), but it is still reported -- a dept matching
  // 2 of its 3 raw queue names under-reports silently otherwise.
  out.unmatchedQueues = observedKeys
    .filter(function (k) { return !matchedQueues[k]; })
    .map(function (k) { return observedQueues[k]; })
    .sort()
    .slice(0, 10);
  return out;
}

/**
 * PURE. QSV-5 (FO-262-35, owner 2026-12-24): does a narrowed report put
 * all-queue figures beside its narrowed ones? From applyQueueSplitToRows_'s
 * verdicts: only when the SHOWN window stayed narrowed (or quiet) while the
 * prior window, or a trend month, fell open on its own evidence -- the QSV-2
 * case, e.g. a renamed queue whose old name is not in the alias list. When the
 * shown window itself fell open everything shares its all-queue basis
 * (`byShown`), which is consistent, so that is NOT a mix.
 * -> { prior: boolean, months: ['YYYY-MM', ...] } or null.
 */
function qsMixedBasis_(info) {
  const v = (info && info.verdicts) || [];
  if (!v.length || (v[0].state !== 'narrowed' && v[0].state !== 'quiet')) return null;
  let prior = false;
  const months = [];
  for (let i = 1; i < v.length; i++) {
    if (v[i].state !== 'fellOpen' || v[i].byShown) continue;
    if (v[i].key === 'w1') prior = true;
    else if (/^m\d{4}-\d{2}$/.test(String(v[i].key))) months.push(String(v[i].key).slice(1));
  }
  if (!prior && !months.length) return null;
  months.sort();
  return { prior: prior, months: months };
}

// QSV-1: how far back a quiet window looks for proof that the dept's queue
// mapping is live. Four weeks, so a calendar month always holds its own
// lookback (the monthly trend groups never need a second read).
var QS_VERDICT_LOOKBACK_DAYS_ = 28;

/** PURE. 'YYYY-MM-DD' shifted by whole days (UTC arithmetic, DST-proof). */
function qsIsoShift_(iso, days) {
  const d = new Date(String(iso) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** PURE. opts.verdictWindows -> [{from, to}] (valid ISO pairs only), or null. */
function qsVerdictWindows_(opts) {
  const list = opts && opts.verdictWindows;
  if (!list || !list.length) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const out = [];
  list.forEach(function (w) {
    const f = String((w && w.from) || ''), t = String((w && w.to) || '');
    if (iso.test(f) && iso.test(t) && f <= t) out.push({ from: f, to: t });
  });
  return out.length ? out : null;
}

/**
 * QSV-1: every queue name SOME department claims ({ lowercased: true }), or
 * null when that cannot be established (helpers absent, a read failed, no
 * department maps anything). Each dept's OWN queues (includeChildren:false),
 * the same set the narrowing uses. Per execution.
 */
var QS_CLAIMED_QUEUES_MEMO_ = null;
function qsClaimedQueues_() {
  if (QS_CLAIMED_QUEUES_MEMO_) return QS_CLAIMED_QUEUES_MEMO_.set;
  let set = null;
  try {
    if (typeof inboundQueuesForDept_ === 'function' && typeof getAllDepartments_ === 'function') {
      const acc = {};
      let any = false;
      (getAllDepartments_() || []).forEach(function (d) {
        (inboundQueuesForDept_(d, { includeChildren: false }) || []).forEach(function (q) {
          const v = String(q == null ? '' : q).trim().toLowerCase();
          if (v) { acc[v] = true; any = true; }
        });
      });
      if (any && !(typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_())) set = acc;
    }
  } catch (e) {
    Logger.log('qsClaimedQueues_: could not list every department\'s queues -- a quiet window stays a fall-open: ' + e);
    set = null;
  }
  QS_CLAIMED_QUEUES_MEMO_ = { set: set };
  return set;
}

/**
 * QSV-1: is a window whose roster rows matched NONE of the dept's queues a
 * QUIET window (keep the narrowing: the dept really took nothing) rather than
 * a mapping fault (roll back)? Both conditions in the docblock above must
 * hold; anything that cannot be established answers false, which is the
 * pre-QSV-1 behaviour. `observed` = the window's deciding { key: rawName }.
 */
function qsQuietWindow_(ctx, observed, anchorIso) {
  if (!anchorIso) return false;
  // (a) a name NOBODY claims may be this dept's own queue under a new name.
  const claimed = qsClaimedQueues_();
  if (!claimed) return false;
  const keys = Object.keys(observed);
  for (let i = 0; i < keys.length; i++) if (!claimed[keys[i]]) return false;
  // (b) the mapping is live: a roster row in hand matched (on any date --
  // today's config against stored names), else the lookback says so.
  if (Object.keys(ctx.matchDates).length) return true;
  const lbFrom = qsIsoShift_(anchorIso, -(QS_VERDICT_LOOKBACK_DAYS_ - 1));
  const span = ctx.opts && ctx.opts.evidenceSpan;
  if (span && String(span.from || '') && String(span.from) <= lbFrom && String(span.to || '') >= anchorIso) {
    return false;       // the rows in hand ARE the whole lookback, and none matched
  }
  return qsMappingLive_(ctx.dept, ctx.queues, ctx.want, ctx.assessSet, lbFrom, anchorIso) === true;
}

/**
 * QSV-1: did any of the dept's ROSTER rows dated lbFrom..anchorIso carry one
 * of its queues? true / false, or null when it could not be read (never
 * cached). One DAL read -- the active source, the sheet behind it -- cached
 * for the report tier under `qsLive:v1`, keyed on the dept, the anchor, the
 * queue list, the roster, the source and the freshness tag, so a dept that
 * genuinely never matches costs one read per day, not one per request.
 */
function qsMappingLive_(dept, queues, want, assessSet, lbFrom, anchorIso) {
  let names = assessSet ? Object.keys(assessSet) : null;
  if (!names) {
    try { names = (typeof getRosterForDepartment_ === 'function') ? ((getRosterForDepartment_(dept) || {}).names || null) : null; }
    catch (e) { names = null; }
  }
  const nameSet = {};
  (names || []).forEach(function (n) { if (n) nameSet[n] = true; });
  const haveNames = !!(names && names.length);
  const source = (typeof getDqeReadSource_ === 'function') ? getDqeReadSource_() : 'sheet';
  let cache = null, key = '';
  try {
    cache = CacheService.getScriptCache();
    key = 'qsLive:v1:' + dept + ':' + anchorIso + ':'
      + hashAgents_((queues || []).map(function (q) { return String(q).trim().toLowerCase(); })) + ':'
      + hashAgents_(names || []) + ':' + source + ':' + reportFreshnessTag_();
    const hit = cache.get(key);
    if (hit === '1') return true;
    if (hit === '0') return false;
  } catch (e) { cache = null; }

  let rows = null;
  if (source === 'neon' && typeof neonFetchDqeRows_ === 'function') {
    try {
      const nr = neonFetchDqeRows_(lbFrom, anchorIso, haveNames ? { agents: names, withQueueSplit: true } : { withQueueSplit: true });
      if (neonDqeRowsUsable_(nr)) rows = nr;
    } catch (e) { rows = null; }
  }
  if (rows === null && typeof sheetFetchDqeRows_ === 'function') {
    try { rows = sheetFetchDqeRows_(lbFrom, anchorIso); } catch (e) { rows = null; }
  }
  if (!rows || !rows.length) return null;      // nothing read: unknown, never cached

  let live = false;
  for (let i = 0; i < rows.length && !live; i++) {
    const r = rows[i];
    if (haveNames && !nameSet[r.agent]) continue;
    const raw = String(r.queueSplit == null ? '' : r.queueSplit).trim();
    if (!raw) continue;
    let split;
    try { split = JSON.parse(raw); } catch (e) { continue; }
    if (!split || typeof split !== 'object') continue;
    const ks = Object.keys(split);
    for (let k = 0; k < ks.length; k++) {
      if (want[String(ks[k]).trim().toLowerCase()]) { live = true; break; }
    }
  }
  if (cache) { try { cache.put(key, live ? '1' : '0', REPORT_CACHE_TTL_SECONDS); } catch (e) { /* harmless */ } }
  return live;
}

/**
 * DATA-1: the agent-name set whose rows are B-1 evidence for `dept`, or null
 * to assess every row. Explicit names win; `rowsAreRoster` means the caller's
 * rows ARE the roster rows already (no read); otherwise one roster read. Never
 * throws -- a failed or empty roster read degrades to the pre-DATA-1 "every
 * row" assessment rather than to no assessment.
 */
function qsAssessAgentSet_(dept, opts) {
  if (opts && opts.rowsAreRoster) return null;
  let names = opts && opts.assessAgents;
  if (!names) {
    try {
      names = (typeof getRosterForDepartment_ === 'function')
        ? (getRosterForDepartment_(dept) || {}).names : null;
    } catch (e) {
      Logger.log('applyQueueSplitToRows_: roster read failed for ' + dept
                 + ' -- B-1 assessed over every row: ' + e);
      names = null;
    }
  }
  if (!names || !names.length) return null;
  const set = {};
  names.forEach(function (nm) { if (nm) set[nm] = true; });
  return set;
}

// CONTRACT (DATA-1): every caller passes the dept's ROSTER rows only (the
// Overview's deptsForAgent filter, the alert engine's roster filter), so the
// B-1 verdict is assessed over all of them without a second roster read.
function queueSplitNarrowedCopy_(rows, dept, opts) {
  // Owner 2026-10-22 (#81): exception days leave first, on a COPY of the
  // array (the caller's stays whole) -- every caller of this helper (the
  // Overview tiles + trend, the alert engine, the digests) inherits it.
  let exceptions = { excluded: [], daily: {} };
  if (rows && rows.length && typeof getExceptionDays_ === 'function'
      && !exceptionIncludeOn_() && getExceptionDays_().length) {
    rows = rows.slice();
    exceptions = applyExceptionDays_(rows, dept, opts && opts.assessAgents ? { assessAgents: opts.assessAgents } : null);
  }
  if (getQueueSplitScope_() !== 'dept' || !rows || !rows.length) {
    return { rows: rows || [], info: { scope: 'off', applied: 0, dates: {}, fellOpenUnmatched: false }, exceptions: exceptions };
  }
  const clones = rows.map(function (r) {
    const c = {};
    for (const k in r) if (Object.prototype.hasOwnProperty.call(r, k)) c[k] = r[k];
    return c;
  });
  const o = { rowsAreRoster: true };
  if (opts) for (const k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k];
  const info = applyQueueSplitToRows_(clones, dept, o);
  return { rows: clones, info: info, exceptions: exceptions };
}

/**
 * The dept's team-average exclusion list as a lookup ({name: true}), read
 * through getTeamAvgExcludes_ (Dept Config over the TEAM_AVG_EXCLUDES seed).
 * Empty when the accessor is unavailable or throws: a missing list leaves
 * every agent in, which is the figure's meaning without exclusions.
 */
function teamAvgExcludeSet_(dept) {
  const out = {};
  try {
    if (typeof getTeamAvgExcludes_ === 'function') {
      (getTeamAvgExcludes_(dept) || []).forEach(function (n) { out[String(n)] = true; });
    }
  } catch (e) {
    Logger.log('teamAvgExcludeSet_(' + dept + '): ' + (e && e.message ? e.message : e));
  }
  return out;
}

/**
 * Sub-queue Phase 1: merge per-department summaries into ONE payload.
 *
 * Deliberately built by calling `computeSummary_` once PER DEPARTMENT and
 * merging the results, rather than teaching `computeSummary_` to aggregate a
 * list. Two reasons:
 *   1. `computeSummary_` carries INV-02/04/05/23/53 + S35 + E5 behavior and is
 *      the most heavily pinned function in the app. Merging outside it leaves
 *      every one of those rules untouched.
 *   2. It buys the property the owner actually asked for: a department's
 *      subtotal in the combined view is produced by the EXACT code path as that
 *      department's own view, so the two can never disagree. Per-dept team
 *      averages, floater gates (INV-53) and benchmark tints all stay per-dept,
 *      which is also the only correct reading -- one average across two teams
 *      with different call profiles is a worse number, not a better one.
 *
 * `primary` is the requested dept. Its `qcd`, `csrTransfer` and `diagnostics`
 * are the ones kept: **the QCD snapshot must NOT be merged.** `queuesForDept_`
 * already rolls a parent's sub-queue queues into the parent's snapshot (the v6
 * change), and that snapshot has its own Main / Sub-queues / All-queues
 * carousel, so combining across depts here would double-count sub-queue calls.
 */
/**
 * PURE. Step 4: a { iso: { answered, missed } } map as the payload's sorted
 * list of COMPACT tuples [iso, answered, missed] (the summary is cached under
 * CacheService's ~100 KB per-value cap; objects tripled the size).
 */
function summaryDailyList_(perDay) {
  return Object.keys(perDay || {}).sort().map(function (iso) {
    return [iso, perDay[iso].answered, perDay[iso].missed];
  });
}

/** PURE. A summary row's credited days (P7); a row cached before the field falls back to its active days. */
function rowCreditedDays_(r) {
  if (!r) return 0;
  return (r.daysCredited != null) ? (Number(r.daysCredited) || 0) : (Number(r.daysActive) || 0);
}

function combineSummaries_(primary, parts) {
  if (parts.length === 1) {
    // D-9 (broad-scan 2026-09-17): the requested dept is the payload's
    // identity even when it is not among the parts ('subs' scope), so its
    // qcd / csrTransfer / diagnostics are the ones shipped -- a child's QCD
    // snapshot under the parent's name read as the parent's numbers.
    if (primary && primary !== parts[0]) {
      parts[0].qcd = primary.qcd;
      parts[0].csrTransfer = primary.csrTransfer;
      parts[0].diagnostics = primary.diagnostics;
    }
    return parts[0];
  }
  const base = parts[0];
  const rows = [];
  const groups = [];
  const grand = { totalUnique: 0, totalRung: 0, totalMissed: 0,
                  totalAnswered: 0, tttSeconds: 0, rosterAgentCount: 0,
                  queueOnlyAgentCount: 0, ansPerDayAnswered: 0, ansPerDayAgentDays: 0 };
  // Sub-queue Phase 0 (the CROSSOVER-AGENT double count). A DQE row is keyed
  // on (date, agent) with NO queue dimension, so an agent on two depts'
  // rosters -- CSR + Spanish here -- is returned by BOTH depts'
  // computeSummary_ calls carrying the SAME whole-day figures. Summing the
  // part totals therefore counted their calls TWICE in the grand total, and
  // they appear as two rows.
  //
  // This is a MITIGATION, not the fix: each dept still shows the agent's
  // all-queue numbers. Phase 2 removes the duplication at its source by giving
  // each dept only its own queues' slice. See docs/sub-queue-split-plan.md.
  // Step 4 (day bars): the per-date sum, corrected below by every repeat the
  // totals are corrected by -- so the bars always sum to the grand total.
  const wantDaily = parts.every(function (p) { return p && p.totals && Array.isArray(p.totals.daily); });
  const grandDaily = {};
  const partOfRow = new Map();
  const dropDays = function (r) {
    if (!wantDaily) return;
    const p = partOfRow.get(r);
    const da = p && p.totals && p.totals._dailyByAgent && p.totals._dailyByAgent[String(r.agent || '')];
    if (!da) return;
    Object.keys(da).forEach(function (iso) {
      const g = grandDaily[iso];
      if (!g) return;
      g.answered -= da[iso].answered;
      g.missed   -= da[iso].missed;
    });
  };
  parts.forEach(function (p) {
    (p.rows || []).forEach(function (r) { rows.push(r); partOfRow.set(r, p); });
    if (wantDaily) {
      p.totals.daily.forEach(function (d) {
        const g = grandDaily[d[0]] || (grandDaily[d[0]] = { answered: 0, missed: 0 });
        g.answered += Number(d[1]) || 0;
        g.missed   += Number(d[2]) || 0;
      });
    }
    const t = p.totals || {};
    groups.push({ dept: p.meta.department, rowCount: (p.rows || []).length, totals: t });
    ['totalUnique', 'totalRung', 'totalMissed', 'totalAnswered', 'tttSeconds',
     'rosterAgentCount', 'queueOnlyAgentCount', 'ansPerDayAnswered', 'ansPerDayAgentDays'].forEach(function (k) {
      grand[k] += Number(t[k]) || 0;
    });
  });
  // Then SUBTRACT each repeat appearance. Deliberately a correction pass over
  // the untouched accumulation above rather than a re-derivation from `rows`:
  // when no agent appears twice this loop subtracts nothing and the grand
  // total is byte-identical to the pre-Phase-0 value BY CONSTRUCTION, which is
  // the strongest form the "additive" guarantee can take. Re-summing from rows
  // would also couple the totals to `matchedViaRoster` being set on every row
  // -- a property of computeSummary_ output this function should not assume.
  //
  // Per-dept subtotals are deliberately NOT deduped: each `deptGroups` entry
  // stays exactly what that dept's own view shows, which is the S35
  // transparency contract. The consequence is that the grand total can now be
  // LESS than the sum of the subtotals, so `crossoverAgentCount` ships with it
  // and the client must say so -- an unexplained mismatch would read as a bug.
  const seenRoster = {};
  const seenQueueOnly = {};
  let crossoverAgentCount = 0;
  // DATA-8 (broad-scan 2026-10-12): the MIXED case the two rules below miss.
  // One dept narrowed the agent (a scoped row: its own queues' slice) while
  // another fell open for the WHOLE window under B-1 (an un-scoped row
  // carrying the agent's ALL-queue figures on every day). The all-queue row
  // already contains the slice, so summing both counts the slice twice. Only
  // a B-1 fall-open is safe to treat as a superset: an un-scoped row from a
  // changeover range is partly narrowed (L7), so it is left summed.
  const scopedRosterRows = {};
  const supersetRoster = {};
  parts.forEach(function (p) {
    // NUM-8: a dept with NO mapped queues (fail-open #1) is all-queue for its
    // whole window too -- the same superset, reached without a B-1 verdict.
    const fellOpen = !!(p && p.meta && (p.meta.queueSplitFellOpen || p.meta.queueSplitMapped === false));
    (p.rows || []).forEach(function (r) {
      const name = String(r.agent || '');
      if (!name || !r.matchedViaRoster) return;
      if (r.queueScoped) (scopedRosterRows[name] = scopedRosterRows[name] || []).push(r);
      else if (fellOpen && !supersetRoster[name]) supersetRoster[name] = r;
    });
  });
  // NUM-7: one repeat appearance out of the grand total (the statements the
  // equal-figures rule below has always run, shared with the exception rule).
  const dropRepeat = function (r, pairCounted) {
    crossoverAgentCount++;
    if (pairCounted) {
      grand.ansPerDayAnswered  -= Number(r.totalAnswered) || 0;
      grand.ansPerDayAgentDays -= rowCreditedDays_(r);   // P7: credited days
    }
    grand.totalUnique   -= Number(r.totalUnique) || 0;
    grand.totalRung     -= Number(r.totalRung) || 0;
    grand.totalMissed   -= Number(r.totalMissed) || 0;
    grand.totalAnswered -= Number(r.totalAnswered) || 0;
    grand.tttSeconds    -= Number(r.tttSeconds) || 0;
    grand.rosterAgentCount -= 1;
    dropDays(r);   // Step 4
  };
  // NUM-7: a part's exception-day dates (#81), and whether none of its rows
  // were narrowed (so a figure difference cannot be a split changeover's).
  const excDatesOf = function (p) {
    const set = {};
    ((p && p.meta && p.meta.exceptionDays) || []).forEach(function (e) { if (e && e.date) set[e.date] = true; });
    return set;
  };
  const strictSubset = function (a, b) {
    const ak = Object.keys(a), bk = Object.keys(b);
    return ak.length < bk.length && ak.every(function (k) { return b[k]; });
  };
  const allQueuePart = function (p) { return !(p && p.meta && Number(p.meta.queueSplitApplied) > 0); };
  parts.forEach(function (p) {
    (p.rows || []).forEach(function (r) {
      const name = String(r.agent || '');
      if (!name) return;
      // Phase 2 interaction, and it inverts the rule: once a row is narrowed
      // to its own dept's queues, the two appearances of a crossover agent
      // carry DIFFERENT figures that partition their day -- summing them is
      // now CORRECT, and subtracting one would under-count. So only de-dupe
      // rows that are still all-queue. During the changeover a range can hold
      // both kinds; each row is judged on its own flag, which is why
      // `queueScoped` is per-row and not a payload-level switch.
      // Deliberately does NOT enter the seen map: a scoped row is not a
      // duplicate of anything, so it must neither be subtracted nor cause a
      // later un-scoped row to be. De-duplication is a rule about all-queue
      // rows only.
      if (r.queueScoped) return;
      if (r.matchedViaRoster) {
        if (!seenRoster[name]) {
          seenRoster[name] = { u: Number(r.totalUnique) || 0, rg: Number(r.totalRung) || 0,
                               m: Number(r.totalMissed) || 0, a: Number(r.totalAnswered) || 0,
                               t: Number(r.tttSeconds) || 0,
                               inTeam: !teamAvgExcludeSet_(r.dept)[name],
                               row: r, part: p };
          return;
        }
        // L7: the subtraction's premise is that both appearances carry the
        // SAME whole-day figures (a DQE row has no queue dimension). On a
        // range STRADDLING the split changeover, an agent's `queueScoped` is
        // ANDed across days, so two partially-narrowed appearances both read
        // un-scoped while carrying DIFFERENT figures -- subtracting the whole
        // second one under-counted the narrowed days' contribution. When the
        // figures differ, skip the subtraction (fail open, transient state
        // only): the grand total then simply equals the sum of the subtotals,
        // so no caption discrepancy is created either.
        const first = seenRoster[name];
        if (first.u !== (Number(r.totalUnique) || 0) || first.rg !== (Number(r.totalRung) || 0)
          || first.m !== (Number(r.totalMissed) || 0) || first.a !== (Number(r.totalAnswered) || 0)
          || first.t !== (Number(r.tttSeconds) || 0)) {
          // NUM-7: the other way two all-queue appearances differ -- an
          // exception day (#81) that applies to ONE of the two depts. That
          // dept's row is the other's minus the day, so it is still a repeat:
          // drop the appearance covering FEWER days. Only when neither part
          // narrowed anything (else the difference may be L7's) and one
          // dept's excluded days are a strict subset of the other's; two
          // depts with different days each stay summed, as before.
          if (!allQueuePart(first.part) || !allQueuePart(p)) return;
          const exFirst = excDatesOf(first.part), exThis = excDatesOf(p);
          const pair = first.inTeam && !teamAvgExcludeSet_(r.dept)[name];
          if (strictSubset(exFirst, exThis)) {
            dropRepeat(r, pair);                      // this row covers fewer days
          } else if (strictSubset(exThis, exFirst)) {
            dropRepeat(first.row, pair);              // the first one does
            seenRoster[name] = { u: Number(r.totalUnique) || 0, rg: Number(r.totalRung) || 0,
                                 m: Number(r.totalMissed) || 0, a: Number(r.totalAnswered) || 0,
                                 t: Number(r.tttSeconds) || 0,
                                 inTeam: !teamAvgExcludeSet_(r.dept)[name], row: r, part: p };
          }
          return;
        }
        // The team per-agent-day pair counted this agent once per dept that
        // includes them; drop the repeat only when BOTH appearances counted
        // (a dept that excludes the agent contributed nothing to remove).
        dropRepeat(r, first.inTeam && !teamAvgExcludeSet_(r.dept)[name]);
      } else if (r.matchedViaQueue) {
        if (!seenQueueOnly[name]) { seenQueueOnly[name] = true; return; }
        grand.queueOnlyAgentCount -= 1;
      }
    });
  });
  // DATA-8: drop each narrowed slice an all-queue superset row already holds.
  Object.keys(scopedRosterRows).forEach(function (name) {
    const sup = supersetRoster[name];
    if (!sup) return;
    const supInTeam = !teamAvgExcludeSet_(sup.dept)[name];
    scopedRosterRows[name].forEach(function (r) {
      crossoverAgentCount++;
      if (supInTeam && !teamAvgExcludeSet_(r.dept)[name]) {
        grand.ansPerDayAnswered  -= Number(r.totalAnswered) || 0;
        grand.ansPerDayAgentDays -= rowCreditedDays_(r);   // P7: credited days
      }
      grand.totalUnique   -= Number(r.totalUnique) || 0;
      grand.totalRung     -= Number(r.totalRung) || 0;
      grand.totalMissed   -= Number(r.totalMissed) || 0;
      grand.totalAnswered -= Number(r.totalAnswered) || 0;
      grand.tttSeconds    -= Number(r.tttSeconds) || 0;
      grand.rosterAgentCount -= 1;
      dropDays(r);   // Step 4
    });
  });
  // AC-3 (owner 2026-11-04): a crossover agent's NARROWED rows partition
  // their CALLS (summed above, correctly), but not their DAYS. Each dept's
  // row counted every day the agent rang on its queues, so a day worked on
  // both CSR's and Spanish's queues was two agent-days in the team
  // "ans/day" denominator, roughly halving that agent's contribution.
  // Count each such agent's days ONCE: drop (sum of the rows' days) minus
  // (the union of their dates). Only rows that both entered the pair (team-
  // average excludes contributed nothing) and are not already removed as a
  // B-1 superset's slice (DATA-8 above).
  const scopedDays = {};
  parts.forEach(function (p) {
    const ad = p && p.totals && p.totals._activeDaysByAgent;
    if (!ad) return;
    (p.rows || []).forEach(function (r) {
      const name = String(r.agent || '');
      if (!name || !r.queueScoped || !r.matchedViaRoster || supersetRoster[name]) return;
      if (teamAvgExcludeSet_(r.dept || (p.meta && p.meta.department))[name]) return;
      const days = ad[name];
      if (!days) return;
      const e = scopedDays[name] || (scopedDays[name] = { n: 0, sum: 0, union: {} });
      e.n++;
      e.sum += rowCreditedDays_(r);   // P7: credited days
      days.forEach(function (d) { e.union[d] = true; });
    });
  });
  Object.keys(scopedDays).forEach(function (name) {
    const e = scopedDays[name];
    if (e.n < 2) return;
    // P7: the union is counted in credited days too -- a marked day shared by
    // two depts' rows is its credit once, not twice.
    grand.ansPerDayAgentDays -= Math.max(0, e.sum - creditedDays_(name, Object.keys(e.union)).credited);
  });
  grand.ansPerDayAgentDays = Math.round(grand.ansPerDayAgentDays * 100) / 100;
  grand.crossoverAgentCount = crossoverAgentCount;
  if (wantDaily) grand.daily = summaryDailyList_(grandDaily);
  // #81: every part's excluded days, merged by date (each dept's roster
  // volume summed -- a crossover agent's excluded day counts in both, the
  // same as the per-dept subtotals; it is a disclosure, not a total).
  const exByDate = {}, exDaily = {};
  parts.forEach(function (p) {
    ((p.meta && p.meta.exceptionDays) || []).forEach(function (e) {
      const m = exByDate[e.date] || (exByDate[e.date] = { date: e.date, reason: e.reason, rung: 0, answered: 0, missed: 0 });
      m.rung += e.rung; m.answered += e.answered; m.missed += e.missed;
    });
    ((p.totals && p.totals.dailyExcluded) || []).forEach(function (d) {
      const m = exDaily[d[0]] || (exDaily[d[0]] = { answered: 0, missed: 0 });
      m.answered += Number(d[1]) || 0; m.missed += Number(d[2]) || 0;
    });
  });
  if (Object.keys(exDaily).length) grand.dailyExcluded = summaryDailyList_(exDaily);
  // summary v23 (owner 2026-10): the team's answered per AGENT per day is a
  // ratio of two sums, so the combined figure sums each dept's pair (above,
  // crossover repeats removed) and divides once -- never a mean of the depts'
  // own ratios, which would weight a small dept like a big one.
  // F8: the same one-credited-day floor as each agent's figure -- below it the
  // pace is a dash, never a doubled number from one half-day.
  grand.ansPerDay = perCreditedDay_(grand.ansPerDayAnswered, grand.ansPerDayAgentDays);
  // The three DURATION means are per-agent averages, so the grand total is the
  // weighted mean of each dept's mean -- NOT a mean of means, which would
  // over-weight a small dept. D-3 (broad-scan 2026-09-17): the weight is the
  // dept's NON-ZERO count for that duration (`<k>NonzeroCount`, the
  // denominator avgNonzero_ actually divided by), so the combined mean equals
  // avgNonzero_ over the union of contributing agents; a part built without
  // the count (a hand-built fixture) falls back to rosterAgentCount, which
  // over-weighted a dept with many zero-talk rostered agents up to 6x.
  //
  // Phase 0 deliberately leaves crossover agents in this formula: a doubled
  // SUM is arithmetically wrong and had to be fixed; a mean that weights one
  // agent in two depts stays in range. Phase 2 dissolves the question: with
  // per-queue slices there is no duplicate row left to weight twice.
  [['attSeconds', 'attNonzeroCount'], ['avgAbdWaitSeconds', 'avgAbdWaitNonzeroCount'],
   ['csrAvgAbdWaitSeconds', 'csrAvgAbdWaitNonzeroCount']].forEach(function (pair) {
    const k = pair[0], ck = pair[1];
    let num = 0, den = 0;
    parts.forEach(function (p) {
      const t = p.totals || {};
      const v = Number(t[k]) || 0;
      const n = (t[ck] != null) ? (Number(t[ck]) || 0) : (Number(t.rosterAgentCount) || 0);
      if (v > 0 && n > 0) { num += v * n; den += n; }
    });
    grand[k] = den ? Math.round(num / den) : 0;
  });
  const exList = Object.keys(exByDate).sort().map(function (k) { return exByDate[k]; });
  if (exList.length && base.meta) base.meta.exceptionDays = exList;
  // QSV-5: which of the depts shown compare narrowed figures with an
  // all-queue prior window (each part judged its own; absent when none).
  const mixedDepts = [];
  parts.forEach(function (p) {
    if (p && p.meta && p.meta.queueSplitPriorFellOpen && p.meta.department) mixedDepts.push(p.meta.department);
  });
  if (base.meta) {
    if (mixedDepts.length) { base.meta.queueSplitPriorFellOpenDepts = mixedDepts; base.meta.queueSplitPriorFellOpen = true; }
    else if (base.meta.queueSplitPriorFellOpen) delete base.meta.queueSplitPriorFellOpen;
  }
  return {
    meta: base.meta,          // caller overwrites department/subScope fields
    rows: rows,
    totals: grand,
    deptGroups: groups,       // per-dept subtotals -- the transparency contract
    qcd: primary.qcd,
    csrTransfer: primary.csrTransfer,
    diagnostics: primary.diagnostics,
  };
}

function getDepartmentSummary(req) {
  setExceptionIncludeFromReq_(req);   // #81: an ADMIN's "include exception days" (else off) -- before any cache key
  const email = Session.getActiveUser().getEmail();
  const user = resolveUser_(email);

  if (user.role === 'none') {
    throw new Error('Not authorized.');
  }

  const dept = String((req && req.department) || '').trim();
  if (!dept) {
    throw new Error('Department is required.');
  }
  assertDeptAccess_(user, dept);

  const from = String((req && req.from) || '').trim();
  const to = String((req && req.to) || '').trim();
  if (!isIsoDate_(from) || !isIsoDate_(to)) {
    throw new Error('from/to must be YYYY-MM-DD.');
  }
  if (from > to) {
    throw new Error('from must be on or before to.');
  }
  assertReportRangeCap_(from, to);   // SEC-1

  // Scope: ROSTER-only for the My Department agent table. Phase D showed
  // queue-only "floaters" (matched via shared-queue extension overlap), but
  // in practice that overlap produced false positives -- agents who never
  // actually handled this dept's queue calls -- and cross-dept assist is rare
  // enough that the operator chose to show ONLY agents on this dept's
  // `DO NOT EDIT!` roster. `computeSummary_` still accepts a scope arg
  // (Digest.gs uses 'roster' too; the Missed report also passes 'roster' now
  // -- its queue-only abandoned section is preserved separately via
  // always-included queue-sentinel rows, INV-23). The Source column then only ever shows
  // ROSTER / BOTH (no QUEUE floaters). `scope` is in the cache key, so this
  // flip can't serve stale 'both' rows.
  const scope = 'roster';

  // --- Sub-queue scope (Phase 1). ---------------------------------------
  // 'own'  = this dept only (pre-Phase-1 behavior)
  // 'subs' = its sub-queues only
  // 'all'  = this dept + its sub-queues, grouped with per-dept subtotals
  //
  // DEFAULT is 'all' when the dept HAS sub-queues (owner decision) and 'own'
  // otherwise -- so the 11 of 14 departments with no children are byte-for-byte
  // unchanged, and the three parents (Sales / CSR / Power) open combined. The
  // familiar own-dept figure is never lost: it stays on screen as that dept's
  // own subtotal row.
  // AC-1 (broad-scan 2026-10-01): only the sub-queues this viewer can reach.
  // A transient Dept Config read failure leaves user.departments at the
  // fail-closed ASSIGNED list (resolveUser_ does not expand) while
  // subQueueChildMap_ serves the seed edges, so the per-dept assert below
  // threw and every Sales / CSR / Power manager lost My Department (and the
  // dept email) until a read succeeded. Dropping an unreachable child serves
  // the own-dept view instead; it widens nothing (the assert still runs).
  const subQueues = ((typeof subQueueChildMap_ === 'function')
    ? ((subQueueChildMap_()[dept]) || []) : [])
    .filter(function (d) {
      if (userCanAccessDept_(user, d)) return true;
      Logger.log('getDepartmentSummary: sub-queue ' + d + ' of ' + dept
        + ' is not reachable for this viewer -- serving without it (AC-1).');
      return false;
    });
  let subScope = String((req && req.subScope) || '').trim();
  if (['own', 'subs', 'all'].indexOf(subScope) === -1) {
    subScope = subQueues.length ? 'all' : 'own';
  }
  if (!subQueues.length) subScope = 'own';   // nothing to combine or isolate
  const deptSet = subScope === 'own'  ? [dept]
                : subScope === 'subs' ? subQueues.slice()
                :                       [dept].concat(subQueues);
  // Every dept in the set is authorized INDEPENDENTLY. Phase 0 put the children
  // in user.departments, so this normally passes -- but it must be checked, not
  // assumed: a child whose access edge was dropped by the read-side guards
  // (cycle / phantom / inactive) must not be reachable by asking for it here.
  deptSet.forEach(function (d) { assertDeptAccess_(user, d); });

  const cache = CacheService.getScriptCache();
  // Bump the version suffix any time the aggregation rules change so
  // stale caches are invalidated instantly across all dept/range
  // tuples. v2: ATT switched to simple mean. v3: scope param added,
  // diagnostics field added to response. v4: queue-scope matching
  // switched from roster.allExtensions (personal exts) to the dept's
  // deptQueueExts (override or derived from data). Queue/Both scope
  // now actually match shared-queue extensions in col D. v5: response
  // gains a nullable `qcd` field with the dept's most-recent QCD
  // snapshot (rendered as "Yesterday's QCD" on My Department).
  // v6: QCD snapshot uses queuesForDept_ rollup so parent depts
  // (Sales / Power / CSR) include their sub-queues' QCD activity.
  // v7: default scope 'both'; per-row `sourceHome` added for
  // queue-only floaters; totals filtered to matchedViaRoster=true so
  // floaters don't dilute dept averages (Phase D).
  // v8: per-row prior-period deltas added (Phase E, E5). Each row
  // carries `priorRung` / `priorMissed` / `priorAnswered` /
  // `priorHasData` for the same-duration window immediately
  // preceding the selected range (INV-28 parallel). Drives the
  // per-row delta chip on the agent table; `meta.priorFrom` /
  // `meta.priorTo` carry the computed window so the client can
  // show it in chip hover tooltips.
  // v9: qcdSnapshot shape gains perQueue (sub-queues separated).
  // v10 (P3): qcdSnapshot's unqualified total is OWN-queues-only (reconciles
  //   with the QCD modal / Overview); adds subTotals / allTotals +
  //   mainQueueCount / subQueueCount for the gated Main/Sub/All summary lines.
  // CORE-3: suffixed with the ACTIVE read source (the latestDate:v1
  // pattern) so a DQE_READ_SOURCE flip can't serve a table computed from
  // the other source for up to the 6 h TTL.
  // CORE-3 (extended for #3): suffix with BOTH read sources -- this payload
  // embeds the DQE agent table AND the QCD dept snapshot, so a flip of EITHER
  // DQE_READ_SOURCE or QCD_READ_SOURCE must not serve a cross-source blob.
  // v12: qcdSnapshot carries an `mtd` block (+ `mtdStart`) for the QCD
  // side-panel period slider (Yesterday / MTD).
  const summarySource = (typeof readSourceCacheTag_ === 'function') ? readSourceCacheTag_() : 'sheet-sheet';
  // v14 (R10-5): + qcd.range.avgAnswer(Sec) (answered-weighted, own queues)
  // and the CSR-only `csrTransfer` block for the team-strip tiles.
  // v15 (R11-C1): + qcd.rangePrior (the E5 prior window's block) and
  // csrTransfer.prior, feeding the Avg answer / Transfer % delta chips.
  // v16 (sub-queue Phase 1): `subScope` joins the key. Without it a manager
  // toggling the switcher inside the 6 h TTL would be served the other
  // scope's table.
  // S2-0: the queue-split SCOPE joins the key for the same reason the read
  // sources do (the CORE-3 pattern) -- the payload's figures mean something
  // different in each mode, so flipping QUEUE_SPLIT_SCOPE must not serve the
  // other mode's table for up to the 6 h TTL. Deliberately a key SUFFIX
  // rather than a version bump: the version tracks aggregation-RULE changes
  // (INV-30) and both modes are the same rule under a different scope.
  const qsScope = (typeof queueSplitCacheTag_ === 'function') ? queueSplitCacheTag_() : 'off';
  // D-7 (broad-scan 2026-09-17): the ROSTER joins the key (the R45 rule that
  // gave deptExts:v1 its hash): the freshness tag does not move when the
  // Orphan Fix modal adds an agent or `DO NOT EDIT!` is edited, so a roster
  // change was invisible to this table for up to the 6 h TTL. One extra
  // roster read per request; the compute reads the same sheet anyway.
  // DL-5: hash EVERY dept in the set -- a combined view shows each one's agents.
  const rosterHash = rosterSetHash_(deptSet);
  // v28 (VS-1, broad-scan 2026-11-24): the queue-split fail-open verdict is
  // taken on the shown window, not the E5 prior window the fetch carries.
  // v27 (P6): qcd.range / rangePrior carry longestWait(Sec) and the per-day
  // tuples a 6th element (that day's longest wait).
  // v26 (NUM-1 / NUM-7 / NUM-8): csrTransfer leaves out exception days; the
  // combined grand total drops two more kinds of crossover repeat.
  const cacheKey = 'summary:v29:' + dept + ':' + scope + ':' + subScope
                 + ':' + from + ':' + to + ':' + summarySource + ':' + qsScope
                 + ':' + reportFreshnessTag_()
                 + ':q' + qcdFreshnessTag_()   // DATA-6: the embedded QCD snapshot's own anchor
                 + ':' + rosterHash;
  const cached = cache.get(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      parsed.meta.cacheHit = true;
      logReportUsage_('summary', dept, user, true);
      if (typeof noteReportCache_ === 'function') noteReportCache_('hit');   // DL-9
      return parsed;
    } catch (e) {
      // Corrupted cache entry -- fall through to recompute.
      Logger.log('Cache parse failed, recomputing: %s', e);
    }
  }

  const t0 = Date.now();
  // DATA-7 (broad-scan 2026-10-12): only the REQUESTED dept's QCD snapshot and
  // CSR transfer block ship (combineSummaries_ keeps the primary's), so the
  // other depts skip computing them -- a read each, and a child's read
  // failure no longer blocks caching a payload that never contained it.
  const parts = deptSet.map(function (d) {
    // IDLE-1 (summary v24): dropIdle -- agents with no calls in the window get no row.
    return computeSummary_(d, from, to, scope, { sections: d === dept, daily: true, dropIdle: true });   // Step 4: daily
  });
  // D-9 (broad-scan 2026-09-17): `primary` is ALWAYS the requested dept. In
  // 'subs' scope it is not among the parts, so it is computed separately --
  // one extra per-dept compute on a scope the client never sends -- rather
  // than letting a child's qcd / csrTransfer / diagnostics ship under the
  // parent's identity (meta.department stays the requested dept below).
  const primaryIdx = deptSet.indexOf(dept);
  const primary = primaryIdx >= 0 ? parts[primaryIdx] : computeSummary_(dept, from, to, scope, { dropIdle: true });
  const data = combineSummaries_(primary, parts);
  // The requested dept stays the payload's identity even in 'subs' scope, so
  // the client header and the dept selector don't jump.
  data.meta.department = dept;
  data.meta.subScope = subScope;
  data.meta.subQueues = subQueues;          // always present -- drives the
  data.meta.subQueueOf = (typeof getOverviewParentMap_ === 'function')
    ? (getOverviewParentMap_()[dept] || null) : null;
  data.meta.deptsShown = deptSet;           // relationship line even in 'own'
  data.meta.computeMs = Date.now() - t0;
  data.meta.cacheHit = false;
  // L1: a part built during a source outage (R8-C1 marker from
  // computeSummary_'s F-35 branch) poisons the whole payload -- propagate the
  // flag onto the combined meta so the put below is skipped and the client
  // can tell outage-empty from a genuinely quiet window. The outage is
  // source-global, but check every part rather than assume parts[0] saw it.
  if (parts.some(function (p) { return p && p.meta && p.meta.sourceUnavailable; })) {
    data.meta.sourceUnavailable = true;
  }

  if (typeof deptConfigReadFailed_ === 'function' && deptConfigReadFailed_()) {
    // R8-C4: the Dept Config read ERRORED this execution -- the payload's
    // QCD snapshot was built with constant-only config (sheet overrides
    // silently missing). Serve it, but don't pin the wrong view for the
    // TTL (REPORT_CACHE_TTL_SECONDS, 6h since R24); the next request
    // re-reads config.
    Logger.log('getDepartmentSummary: Dept Config read errored -- skipping cache put.');
  } else if (typeof qcdSnapshotReadFailed_ === 'function' && qcdSnapshotReadFailed_()) {
    // D-5: the Queue panel's snapshot threw (qcd:null on a dept that HAS
    // queues) -- serve the table, never pin the panel-less payload.
    data.meta.qcdReadFailed = true;
    Logger.log('getDepartmentSummary: QCD snapshot read errored -- skipping cache put (degraded QCD must not pin).');
  } else if (typeof bestEffortReadFailed_ === 'function' && bestEffortReadFailed_()) {
    // DATA-3: the CSR Transfer section's read threw (null == "no rows") --
    // serve the table, never pin the tile-less payload.
    data.meta.sectionReadFailed = true;
    Logger.log('getDepartmentSummary: a best-effort section read errored -- skipping cache put.');
  } else if (data.meta.sourceUnavailable) {
    // L1 (R8-C1 discipline): the payload is an OUTAGE empty, not a real
    // quiet window -- caching it would pin an empty agent table for every
    // viewer of this (dept, range) until the freshness tag moves.
    Logger.log('getDepartmentSummary: source unavailable -- skipping cache put (outage empty must not pin).');
  } else {
    try {
      cache.put(cacheKey, JSON.stringify(data), REPORT_CACHE_TTL_SECONDS);
      if (typeof noteReportCache_ === 'function') noteReportCache_('write');   // DL-9
    } catch (e) {
      // CacheService values are capped at ~100KB. A single dept's
      // summary is well under that, but log if it ever fails.
      Logger.log('Cache put failed: %s', e);
    }
  }

  logReportUsage_('summary', dept, user, false);
  return data;
}

function isIsoDate_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  // Reject format-valid but impossible dates (e.g. 2026-13-99, 2026-02-30)
  // so a typo'd date surfaces a clear "must be YYYY-MM-DD" error instead of
  // silently producing an empty/rolled-over window and a wrong-but-rendered
  // report. Round-trip through a UTC Date and confirm the parts survive.
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y
      && dt.getUTCMonth() === mo - 1
      && dt.getUTCDate() === d;
}

/**
 * Reads + aggregates. Pure -- no caching here, that's the caller's job.
 *
 * scope:
 *   'roster' - only rows whose Agent Name is in this dept's roster
 *   'queue'  - only rows whose Col D queue extensions overlap this
 *              dept's queue extension union
 *   'both'   - union of the above (an agent matched by either path)
 *
 * opts.sections === false (DATA-7): skip the dept's QCD snapshot and CSR
 * transfer block (qcd/csrTransfer come back null). Only the combined view
 * passes it, for the non-primary depts -- combineSummaries_ ships the
 * PRIMARY's sections and discards a child's, so computing them only cost a
 * read and, on a failure, the whole payload's cache put.
 */
function computeSummary_(dept, from, to, scope, opts) {
  scope = scope || 'roster';
  const withSections = !(opts && opts.sections === false);

  const roster = getRosterForDepartment_(dept);
  const rosterSet = {};
  for (let i = 0; i < roster.names.length; i++) rosterSet[roster.names[i]] = true;

  // Prior window for per-row delta chips (Phase E, E5). Same
  // duration as the selected range, ending one day before `from`
  // -- mirrors Performance Report's prior-period semantics
  // (INV-28). Computed in JS Date space + formatted back to ISO so
  // DST boundaries don't shift the window by an hour.
  const priorWindow_ = computePriorWindow_(from, to, dept);   // F11: this dept's exception days too
  const priorFrom = priorWindow_.from;
  const priorTo   = priorWindow_.to;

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
      return emptySummary_(dept, from, to, scope, roster.names.length, 0, []);
    }
  }

  // Pre-fetch the spreadsheet's TZ once. Used by rowDateIso_ to
  // correctly interpret any date cells that come back as Date
  // objects (currently your dates are strings, so this is mostly
  // belt-and-suspenders -- but if the column is ever reformatted
  // to a date type, this prevents the same TZ-shift bug we hit on
  // the duration columns.
  const ssTZ = ss.getSpreadsheetTimeZone();

  // Read both numeric/Date values AND display strings on the same
  // range. Duration cells (TTT/ATT/abd-wait) get parsed from their
  // display strings to avoid spreadsheet-vs-script timezone drift:
  // when getValue() returns a Date for a duration cell, the Date is
  // interpreted using the SPREADSHEET'S timezone, while our local-
  // time extraction (getHours/Min/Sec) uses the SCRIPT'S timezone.
  // Any mismatch (e.g. Mexico City TZ vs Chicago TZ) silently shifts
  // every duration by the offset. Display values are TZ-free.
  // F1 cutover #3: source the per-(date,agent) rows for [priorFrom, to]
  // (user window + the E5 prior window) from Neon when DQE_READ_SOURCE=neon,
  // else the sheet. Both produce the same normalized `srcRows` shape
  // (durations already in seconds), so the aggregation loop below is
  // source-agnostic. Default 'sheet' is byte-identical to pre-cutover --
  // compute-summary.test.js guards that.
  //
  // deptQueueExts (queue-scope match set): its DERIVED path needs ALL
  // history (every ext a roster agent ever used), NOT just the window. So
  // on the Neon path we still read a cheap cols-C..D slice (CLN-1) for
  // getDeptQueueExts_ (no getDisplayValues), while the heavy windowed
  // aggregation comes from Neon; an override dept skips the scan entirely.
  // (A later step can move this derivation to a SELECT DISTINCT Neon query.)
  // (A-5: the dead `numCols` that used to sit here read as the sheet width
  // but was 34 -- one short of the col-35 queue split; the REAL read width
  // is `readCols` below, REP-10-clamped.)
  let srcRows = null;
  let deptQueueExts, deptQueueExtsSource;
  let effectiveSource = 'sheet';
  const _tRead = Date.now();
  if (neonCapable) {
    srcRows = neonFetchDqeRows_(priorFrom, to);
    if (neonDqeRowsUsable_(srcRows)) {   // LM2: reachable-empty is trusted; only unreachable falls back
      const dqr = deptQueueExtsForNeonReader_(dept, rosterSet, sheet, lastRow);
      deptQueueExts = dqr.exts; deptQueueExtsSource = dqr.source;
      effectiveSource = 'neon';
    } else {
      srcRows = null;   // empty/unreachable -> fall through to the sheet path
      Logger.log('computeSummary_: neon returned no rows; falling back to sheet.');
    }
  }
  if (srcRows === null) {
    if (!sheet || lastRow < 2) {   // F-35: neon empty AND no sheet to fall back to
      // R8-C1 (L1): on the neon path, reaching here means the read was
      // UNREACHABLE (reachable-empty is trusted above, LM2) AND there is no
      // sheet to fall back to -- the OUTAGE shape, not a real quiet window.
      // Mark it so getDepartmentSummary skips its cache put (the discipline
      // Missed/IR/Insights already follow); without the marker one Neon blip
      // after the sheet is trimmed pinned an empty My Department table for
      // every viewer of that (dept, range) for the full 6h TTL.
      const e = emptySummary_(dept, from, to, scope, roster.names.length, 0, []);
      if (neonCapable) e.meta.sourceUnavailable = true;
      return e;
    }
    // Queue-scope/Both-scope matching uses this set, NOT roster.allExtensions
    // (personal exts, which never overlap col D's shared-queue exts). See
    // getDeptQueueExts_ docstring. R41: its DERIVED path needs ALL history, so
    // it reads its own whole-sheet cols-C..D slice -- it must NOT be fed the
    // windowed rows below, which would shrink the set.
    const dqr = deptQueueExtsFromSheet_(dept, rosterSet, sheet, lastRow);
    deptQueueExts = dqr.exts; deptQueueExtsSource = dqr.source;
    // DATA-5 (broad-scan 2026-09-23, Batch 9): the windowed rows come from the
    // DAL's sheet primitive, not a private span read. The private read was the
    // same bounded span (R41) at the same width, but it bypassed the R40
    // per-execution memo -- and this function is charged PER DEPARTMENT by
    // combineSummaries_ and the digests, so every dept re-read identical bytes.
    // sheetFetchDqeRows_ returns the identical row shape (same fields, same
    // window + non-empty-agent filter, REP-10-clamped width incl. col AI) as a
    // SHALLOW COPY per call, which is what makes the in-place narrowing by
    // applyQueueSplitToRows_ below safe across depts (the R40 contract).
    srcRows = sheetFetchDqeRows_(priorFrom, to);
  }
  if (typeof logDqeReadTiming_ === 'function') logDqeReadTiming_('computeSummary_:' + dept, effectiveSource, _tRead, srcRows.length);

  // Owner 2026-10-22 (#81): exception days leave EVERY figure below -- the
  // current window, the prior window and the day bars alike -- before any
  // aggregation; what they held rides out in meta.exceptionDays /
  // totals.dailyExcluded so the page can say so and still draw the day.
  const excInfo = applyExceptionDays_(srcRows, dept, { assessAgents: roster.names });
  // Sub-queue Phase 2: narrow each row to THIS dept's own queues before any
  // aggregation happens, so the loop below and every rule inside it are
  // unchanged. Fails open per-row -- see applyQueueSplitToRows_.
  // VS-1 (broad-scan 2026-11-24, scan F2): the B-1 verdict belongs to the window this
  // surface SHOWS, not the whole fetch -- the fetch reaches back to the
  // prior comparison window, whose old queue names otherwise "matched" and
  // narrowed a renamed queue's current window to zero (NUM-4's rule).
  // QSV-2 (cycle 262, scan F8): and the PRIOR window takes its own verdict --
  // under the current window's, a raw queue name that changed between the two
  // narrowed every prior figure (the E5 chips, the prior day bars) to zero.
  // The fetch holds every row of priorFrom..to, so a quiet-window lookback
  // inside it is answered from these rows (evidenceSpan, QSV-1).
  const splitInfo = applyQueueSplitToRows_(srcRows, dept, {
    assessAgents: roster.names,
    verdictWindows: [{ from: from, to: to }, { from: priorFrom, to: priorTo }],
    evidenceSpan: { from: priorFrom, to: to } });

  const acc = {};

  let rowsMatched = 0;
  // For diagnostics: agents that matched only via queue extension
  // overlap (not on the dept roster). Empty when scope === 'roster'.
  const queueOnlyAgents = {};

  // Prior-window per-agent totals (E5). Only the 3 metrics we chip
  // on the table: rung / missed / answered. Sibling dictionary so
  // the existing acc[] loop stays untouched. Attached to each row
  // at finalize-time if the agent also has user-window data; agents
  // with prior-only activity are silently dropped (no card to attach
  // to). `priorRowsSeen` tracks whether the prior window had ANY
  // included rows for this agent so the client can distinguish
  // "no data" from "real zero".
  const priorAcc = {};
  // Step 4 (day bars): opt-in -- only the My Department request asks for it,
  // so Digest / Coaching / the agent app / diagnostics are unchanged.
  const wantDaily = !!(opts && opts.daily);
  const dailyByAgent = {};
  // IDLE-1, summary v24 (owner 2026-10): opt-in, My Department only. An agent whose
  // window rows are ALL zero gets no table row -- see the finalize loop.
  const dropIdle = !!(opts && opts.dropIdle);
  const idleAgents = {};

  for (let i = 0; i < srcRows.length; i++) {
    const row = srcRows[i];
    const dateIso = row.dateIso;
    if (!dateIso) continue;
    // Accept rows in either the user-selected window OR the prior
    // window (for E5 delta chips). srcRows is already windowed to
    // [priorFrom, to]; these flags split it.
    const inUser  = (dateIso >= from && dateIso <= to);
    const inPrior = (dateIso >= priorFrom && dateIso <= priorTo);
    if (!inUser && !inPrior) continue;

    const agent = row.agent;
    if (!agent) continue;
    // Skip queue-sentinel rows (used by MissedCallsReport for queue-only
    // abandoned calls). These have agent name = a queue identifier and
    // are not real agents -- shouldn't appear in the per-agent table or
    // in the diagnostics' roster/queue match counts.
    if (/^A_Q_/.test(agent) || agent === 'Backup CSR') continue;

    const inRoster = !!rosterSet[agent];
    let inQueue = false;
    if (scope !== 'roster') {
      const rowExts = parseExtensions_(row.queueExt);
      for (let j = 0; j < rowExts.length; j++) {
        if (deptQueueExts[rowExts[j]]) { inQueue = true; break; }
      }
    }

    let include;
    if (scope === 'roster')      include = inRoster;
    else if (scope === 'queue')  include = inQueue;
    else /* both */              include = inRoster || inQueue;
    if (!include) continue;

    // Prior-window rows: accumulate the 3 chipped metrics to
    // priorAcc and skip the user-window code path. An agent with
    // only prior-window data won't appear in `acc` and gets
    // silently dropped at finalize time (correct behavior -- they
    // had no calls in the user-selected range so they shouldn't
    // render a row).
    if (inPrior) {
      let p = priorAcc[agent];
      if (!p) p = priorAcc[agent] = { rung: 0, missed: 0, answered: 0, rows: 0 };
      p.rung     += row.totalRung;
      p.missed   += row.totalMissed;
      p.answered += row.totalAnswered;
      p.rows++;
      continue;
    }

    if (!inRoster && inQueue) queueOnlyAgents[agent] = true;

    rowsMatched++;
    let a = acc[agent];
    if (!a) {
      a = {
        agent: agent,
        matchedViaRoster: inRoster,
        matchedViaQueue: inQueue,
        totalUnique: 0,
        totalRung: 0,
        totalMissed: 0,
        totalAnswered: 0,
        tttSeconds: 0,
        attSecondsSum: 0, attSecondsCount: 0,
        // Abandoned-wait columns are already-averaged per row; simple
        // mean across rows. True weighting would need raw abandoned-
        // call counts, which the historical sheet doesn't expose
        // separately.
        avgAbdWaitSecondsSum: 0, avgAbdWaitSecondsCount: 0,
        csrAvgAbdWaitSecondsSum: 0, csrAvgAbdWaitSecondsCount: 0,
        // Phase 2: true only when EVERY contributing row was narrowed to this
        // dept's queues. One un-narrowed day (a pre-Phase-1 date in the range)
        // makes the agent's total partly all-queue, and the client has to say
        // so -- claiming a clean split when part of it isn't is the bug being
        // fixed, just quieter.
        queueScoped: true,
        days: {},
      };
      acc[agent] = a;
    } else {
      // Promote flags if a later row matched via the other path too.
      if (inRoster) a.matchedViaRoster = true;
      if (inQueue)  a.matchedViaQueue  = true;
    }

    if (!row.queueScoped) a.queueScoped = false;

    // Step 4 (day bars): this agent's answered / missed per DATE, kept off the
    // payload (only the dept-level sum ships -- see totals.daily below).
    if (wantDaily) {
      const da = dailyByAgent[agent] || (dailyByAgent[agent] = {});
      const dd = da[dateIso] || (da[dateIso] = { answered: 0, missed: 0 });
      dd.answered += Number(row.totalAnswered) || 0;
      dd.missed   += Number(row.totalMissed) || 0;
    }

    a.totalUnique   += row.totalUnique;
    a.totalRung     += row.totalRung;
    a.totalMissed   += row.totalMissed;
    a.totalAnswered += row.totalAnswered;
    a.tttSeconds    += row.tttSec;

    const att = row.attSec;
    if (att) { a.attSecondsSum += att; a.attSecondsCount++; }

    const aaw = row.avgAbdWaitSec;
    if (aaw) { a.avgAbdWaitSecondsSum += aaw; a.avgAbdWaitSecondsCount++; }

    const caw = row.csrAvgAbdWaitSec;
    if (caw) { a.csrAvgAbdWaitSecondsSum += caw; a.csrAvgAbdWaitSecondsCount++; }

    // summary v23 (owner 2026-10): a day counts toward the agent's per-day
    // average only when they had at least one ring. A DQE row with no rings
    // (logged in but not present, or a narrowed row with none of this dept's
    // queues) is not a working day for this figure.
    if ((Number(row.totalRung) || 0) > 0) a.days[dateIso] = true;
  }

  // Build the agent -> [other-depts] lookup used to populate
  // sourceHomes on queue-only rows (so the My Department table's
  // Source chip can tell the manager which OTHER depts the floater
  // is actually rostered on -- multiple, comma-separated, if they're
  // multi-rostered). Computed lazily -- only if there's at least one
  // queue-only agent in the result -- to avoid scanning every dept's
  // roster on every cache miss.
  let deptsByAgent = null;
  const queueOnlyCount = Object.keys(queueOnlyAgents).length;
  if (queueOnlyCount > 0) {
    deptsByAgent = buildDeptsByAgent_();
  }

  // Phase 2: the split-aware dates INSIDE the user window (splitInfo.dates
  // also covers the E5 prior window, which the caption must not claim).
  const splitQueueDates = Object.keys(splitInfo.dates)
    .filter(function (d) { return d >= from && d <= to; })
    .sort();

  // Finalize per-agent rows.
  const rows = [];
  // AC-3: each agent's active dates (a ring that day), for combineSummaries_
  // to count a crossover agent's working day ONCE across depts. Rides on
  // totals NON-ENUMERABLE below (never serialized, never cached).
  const activeDaysByAgent = {};
  for (const k in acc) {
    if (!Object.prototype.hasOwnProperty.call(acc, k)) continue;
    const a = acc[k];
    activeDaysByAgent[a.agent] = Object.keys(a.days);
    // IDLE-1, summary v24 (owner 2026-10): an agent with rows in the window but no
    // calls in them is not shown. Two things write such rows: the build writes
    // one for every agent who rang on any queue that day, even when every ring
    // fell outside the work window, and the queue split (QUEUE_SPLIT_SCOPE=
    // dept) leaves a crossover agent's row at zero in the dept whose queues
    // they did not work. Neither moves a total -- every sum is zero and the
    // means skip zeros -- but each rendered as a blank row. They join the
    // "roster agents with no data" diagnostics instead. Opt-in: the agent app,
    // digests and coaching keep the row (the agent's own zero is real there).
    if (dropIdle && !a.totalRung && !a.totalAnswered && !a.totalMissed
        && !a.totalUnique && !a.tttSeconds) {
      idleAgents[k] = true;
      continue;
    }
    const queueOnly = a.matchedViaQueue && !a.matchedViaRoster;
    // sourceHomes is an array of every dept whose roster this agent
    // appears on. Empty array (rendered as bare "QUEUE") means the
    // floater is on no dept's roster -- they only handled calls via
    // shared-queue extensions. Non-queue-only rows don't carry the
    // field; the client only reads it for the QUEUE chip variant.
    const sourceHomes = queueOnly && deptsByAgent
      ? (deptsByAgent[a.agent] || []) : [];
    // Prior-period chip data (E5). priorHasData=true if the prior
    // window had ANY included rows for this agent (even if all
    // metrics were zero -- still a real "real zero" data point).
    // false means the prior window had NO included rows, which the
    // client renders as a dash instead of a delta. INV-28-parallel
    // window: same length as the selected range, ending one day
    // before `from`. priorFrom / priorTo are surfaced on meta below.
    const priorBucket = priorAcc[a.agent];
    const priorHasData = !!(priorBucket && priorBucket.rows > 0);
    // P7 (#94): the agent's CREDITED days -- each active day counts as its
    // partial-day mark's share, or 1. Only this divisor changes; every count
    // and rate above is untouched (rule A).
    const cd = creditedDays_(a.agent, Object.keys(a.days));
    rows.push({
      agent: a.agent,
      matchedViaRoster: a.matchedViaRoster,
      matchedViaQueue: a.matchedViaQueue,
      sourceHomes: sourceHomes,
      // Phase 2: false when any day in range contributed all-queue figures.
      queueScoped: a.queueScoped,
      totalUnique: a.totalUnique,
      totalRung: a.totalRung,
      totalMissed: a.totalMissed,
      totalAnswered: a.totalAnswered,
      // Owner (2026-09): answered per ACTIVE day -- the `daysActive` count
      // emitted below (since summary v23, days with at least one RING in the
      // USER window; a.days is user-window only, the E5 prior window
      // accumulates in priorAcc), so PTO does not drag it down. 1 dp; null
      // when no active day so the client renders a dash, never 0.0.
      // P7: ...per CREDITED day, and a dash (null) below one credited day --
      // 20 calls over half a day is not "40 a day".
      ansPerDay: perCreditedDay_(a.totalAnswered, cd.credited),
      priorRung:     priorHasData ? priorBucket.rung     : 0,
      priorMissed:   priorHasData ? priorBucket.missed   : 0,
      priorAnswered: priorHasData ? priorBucket.answered : 0,
      priorHasData:  priorHasData,
      tttSeconds: a.tttSeconds,
      // ATT: simple mean of the source sheet's stored per-row ATT
      // values. For single-day ranges this matches the source row
      // exactly (which is what the existing DQE Report shows); for
      // multi-day, it's the simple mean across that agent's rows in
      // range. We intentionally do NOT compute weighted TTT/Answered
      // here: the source's stored ATT is sometimes derived from a
      // denominator other than Total Answered, so a weighted formula
      // would silently disagree with the source for those rows.
      attSeconds: a.attSecondsCount
        ? Math.round(a.attSecondsSum / a.attSecondsCount) : 0,
      avgAbdWaitSeconds: a.avgAbdWaitSecondsCount
        ? Math.round(a.avgAbdWaitSecondsSum / a.avgAbdWaitSecondsCount) : 0,
      csrAvgAbdWaitSeconds: a.csrAvgAbdWaitSecondsCount
        ? Math.round(a.csrAvgAbdWaitSecondsSum / a.csrAvgAbdWaitSecondsCount) : 0,
      daysActive: Object.keys(a.days).length,
      // P7: the divisor behind ansPerDay, how many of the active days carry a
      // mark, and the marks themselves ([iso, credit] -- never the reason).
      daysCredited: cd.credited,
      partialDays: cd.partial,
      partialMarks: cd.marks.length ? cd.marks : undefined,
    });
  }

  // Default initial sort: missed desc, agent asc tiebreak. The client
  // can re-sort via column clicks; this just gives a sensible first paint.
  rows.sort(function (x, y) {
    if (y.totalMissed !== x.totalMissed) return y.totalMissed - x.totalMissed;
    return x.agent.localeCompare(y.agent);
  });

  // Totals: sum the summables; mean the per-row averages across the
  // NONZERO roster rows (avgNonzero_) -- idle agents whose ATT/abd-wait
  // is 0 are excluded from both sides of the mean (owner decision, F-29
  // follow-up; the summary v11 bump). This matches the per-agent accumulators
  // above, which skip zero values when averaging a single agent's days.
  //
  // Phase D: the totals sum only over matchedViaRoster=true rows.
  // Queue-only floaters (matchedViaQueue && !matchedViaRoster) are
  // shown in the agent table for visibility but their numbers do
  // NOT factor into the dept's headline averages. Rationale: a
  // floater handling 3 calls/day for another dept shouldn't drag
  // a 30-agent dept's % Answered average. Source chip on each row
  // makes the inclusion/exclusion visible to managers.
  const rosterRows = rows.filter(function (r) { return r.matchedViaRoster; });
  const totals = { totalUnique:0, totalRung:0, totalMissed:0, totalAnswered:0, tttSeconds:0 };
  for (let i = 0; i < rosterRows.length; i++) {
    totals.totalUnique   += rosterRows[i].totalUnique;
    totals.totalRung     += rosterRows[i].totalRung;
    totals.totalMissed   += rosterRows[i].totalMissed;
    totals.totalAnswered += rosterRows[i].totalAnswered;
    totals.tttSeconds    += rosterRows[i].tttSeconds;
  }
  totals.attSeconds = avgNonzero_(rosterRows, 'attSeconds');
  totals.avgAbdWaitSeconds = avgNonzero_(rosterRows, 'avgAbdWaitSeconds');
  totals.csrAvgAbdWaitSeconds = avgNonzero_(rosterRows, 'csrAvgAbdWaitSeconds');
  // D-3 (broad-scan 2026-09-17): the DENOMINATOR each mean was taken over,
  // so combineSummaries_ can weight per-dept means by the agents that
  // actually contributed (avgNonzero_ skips zeros) instead of by roster size.
  totals.attNonzeroCount = countNonzero_(rosterRows, 'attSeconds');
  totals.avgAbdWaitNonzeroCount = countNonzero_(rosterRows, 'avgAbdWaitSeconds');
  totals.csrAvgAbdWaitNonzeroCount = countNonzero_(rosterRows, 'csrAvgAbdWaitSeconds');
  totals.rosterAgentCount = rosterRows.length;
  // Step 4 (day bars): the ROSTER agents' answered / missed per date -- the
  // same population as the totals above, so the bars sum to the % Answered
  // tile. The per-agent map rides along NON-ENUMERABLE (never serialized,
  // never cached): combineSummaries_ needs it to drop a crossover agent's
  // repeat days exactly as it drops their repeat totals.
  if (wantDaily) {
    const perDay = {};
    const rosterDaily = {};
    rosterRows.forEach(function (r) {
      const da = dailyByAgent[r.agent];
      if (!da) return;
      rosterDaily[r.agent] = da;
      Object.keys(da).forEach(function (iso) {
        const t = perDay[iso] || (perDay[iso] = { answered: 0, missed: 0 });
        t.answered += da[iso].answered;
        t.missed   += da[iso].missed;
      });
    });
    totals.daily = summaryDailyList_(perDay);
    Object.defineProperty(totals, '_dailyByAgent', { value: rosterDaily, enumerable: false });
    // #81: the excluded days' own figures (roster agents), for the striped bars.
    const exDaily = {};
    Object.keys(excInfo.daily).forEach(function (iso) { if (iso >= from && iso <= to) exDaily[iso] = excInfo.daily[iso]; });
    if (Object.keys(exDaily).length) totals.dailyExcluded = summaryDailyList_(exDaily);
  }
  // summary v23 (owner 2026-10): the team's answered per AGENT per day --
  // the roster agents' answered ÷ their summed ring-days. Floaters are already
  // out (rosterRows); the dept's team-average excludes come out too, the R18
  // rule for per-agent averages (TEAM_AVG_EXCLUDES / Dept Config "Team Avg
  // Excludes", getTeamAvgExcludes_). The numerator and denominator ride along
  // so combineSummaries_ can sum them across depts.
  const teamExcl = teamAvgExcludeSet_(dept);
  let teamAns = 0, teamDays = 0;
  rosterRows.forEach(function (r) {
    if (teamExcl[r.agent]) return;
    teamAns  += Number(r.totalAnswered) || 0;
    teamDays += rowCreditedDays_(r);   // P7: teammates' partial days are credited too
  });
  totals.ansPerDayAnswered = teamAns;
  totals.ansPerDayAgentDays = Math.round(teamDays * 100) / 100;   // P7: credited days can be fractional
  Object.defineProperty(totals, '_activeDaysByAgent', { value: activeDaysByAgent, enumerable: false });   // AC-3
  totals.ansPerDay = perCreditedDay_(teamAns, teamDays);   // F8: null below one credited day, as per agent
  totals.queueOnlyAgentCount = rows.length - rosterRows.length;
  // Sub-queue Phase 1: every row names its OWN department, so a combined
  // parent+child table can group and label rows without inferring ownership.
  // Single-dept views ignore it; it is the same value for every row there.
  rows.forEach(function (r) { r.dept = dept; });

  // Diagnostics: roster agents with no data in this range; agents
  // matched only via queue extension overlap (not on roster).
  const agentsWithData = {};
  for (const k in acc) if (!idleAgents[k]) agentsWithData[k] = true;
  const rosterWithNoData = [];
  for (let i = 0; i < roster.names.length; i++) {
    if (!agentsWithData[roster.names[i]]) {
      rosterWithNoData.push(roster.names[i]);
    }
  }
  rosterWithNoData.sort();
  const queueOnlyMatched = Object.keys(queueOnlyAgents).sort();

  // Most-recent QCD snapshot for the dept (latest day across
  // mapped queues from DEPT_QCD_QUEUES). Used by the My Department
  // page's "Yesterday's QCD" section. Nullable when dept has no
  // QCD mapping OR no recent QCD rows; client renders nothing.
  // R11-C1: the E5 prior window rides along so the QCD range block (and the
  // Avg-answer tile chip it feeds) gets a prior baseline in the same scan.
  const qcdSnapshot = withSections ? computeDeptQcdSnapshot_(dept, ssTZ,
    { from: from, to: to, priorFrom: priorFrom, priorTo: priorTo }) : null;

  // R10-5: CSR-only range transfer stats from CSR Transfer Historical Data
  // (the dashboard's first read of that sheet -- INV-52 said "not consumed";
  // read-only, best-effort, null for every other dept / missing sheet).
  // R11-C1: + the prior window's stats for the Transfer % tile's delta chip
  // (attached as .prior; nullable independently of the current block).
  // DATA-7: the two calls share one read of the sheet's date column.
  const csrCtx = {};
  const csrTransfer = withSections ? computeCsrTransferRange_(dept, from, to, csrCtx) : null;
  if (csrTransfer && priorFrom && priorTo) {
    csrTransfer.prior = computeCsrTransferRange_(dept, priorFrom, priorTo, csrCtx);
  }

  return {
    meta: {
      department: dept,
      from: from,
      to: to,
      scope: scope,
      // CORE-8: clamp -- on the Neon path with no/absent sheet, lastRow is 0
      // and `lastRow - 1` reported a nonsense -1 (this field describes the
      // SHEET scan; the Neon row count is visible in the [dqe-read] log line).
      rowsScanned: Math.max(0, lastRow - 1),
      rowsMatched: rowsMatched,
      rosterSize: roster.names.length,
      agentsWithData: rows.length,
      deptQueueExts: Object.keys(deptQueueExts).sort(),
      deptQueueExtsSource: deptQueueExtsSource,
      // E5: prior window the per-row delta chips compare against.
      // Drives chip tooltip ("Prior period: X – Y") on the client.
      priorFrom: priorFrom,
      priorTo:   priorTo,
      // #81: the exception days left out of this window, with what they held
      // (roster agents) -- absent when there are none.
      exceptionDays: exceptionDaysMeta_(excInfo, from, to).length ? exceptionDaysMeta_(excInfo, from, to) : undefined,
      // Sub-queue Phase 2: how much of this window is actually queue-narrowed.
      // `queueSplitFrom` is the EARLIEST date in range that carried a split;
      // dates before it are all-queue and cannot ever be split (the per-leg
      // queue identity is gone once Call_Legs is pruned at 14 days). null means
      // the whole range predates the split, or this dept has no mapped queues
      // -- both of which leave every figure all-queue.
      queueSplitFrom:    splitQueueDates.length ? splitQueueDates[0] : null,
      queueSplitDays:    splitQueueDates.length,
      queueSplitApplied: splitInfo.applied,
      // S2-0: 'off' (default) = every figure here is the all-queue rollup, the
      // same basis every other DQE surface reports on. 'dept' = narrowed.
      queueSplitScope:   splitInfo.scope,
      // B-1: queue names this window's splits carry that the dept claims none
      // of. Non-empty with queueSplitFellOpen=false means a PARTIAL mismatch --
      // the dept is narrowing correctly for the queues it does claim and
      // silently omitting the rest.
      queueSplitUnmatched:  splitInfo.unmatchedQueues,
      // True when NOTHING matched and the whole window was rolled back to
      // all-queue figures rather than reported as zero.
      queueSplitFellOpen:   splitInfo.fellOpenUnmatched,
      // QSV-1: nothing in this window matched the dept's queues, and it was
      // shown to be a QUIET window (the mapping matched within the last four
      // weeks; every name seen belongs to another department) -- so the zeros
      // are real. Absent otherwise. QSV-2: the prior window's own verdict.
      queueSplitQuiet:      splitInfo.quiet ? true : undefined,
      // QSV-5: true only when that puts all-queue prior figures beside NARROWED
      // current ones (qsMixedBasis_) -- the page then says so.
      queueSplitPriorFellOpen: (qsMixedBasis_(splitInfo) || {}).prior ? true : undefined,
      // A dept with no mapped queues is deliberately left un-narrowed rather
      // than shown zeros; the client explains that differently from "your
      // history predates the split". NULL when the narrowing is switched off
      // (S2-0): the dept's queues were never looked up, so neither true nor
      // false is an honest answer, and `false` would have the client say "no
      // queues are mapped to this department" -- a claim nothing checked.
      queueSplitMapped:  splitInfo.scope === 'dept'
        ? (splitInfo.queues.length > 0) : null,
      generatedAt: new Date().toISOString(),
    },
    rows: rows,
    totals: totals,
    qcd: qcdSnapshot,
    csrTransfer: csrTransfer,   // R10-5: null except CSR-with-data
    diagnostics: {
      rosterWithNoData: rosterWithNoData,
      queueOnlyMatched: queueOnlyMatched,
    },
  };
}

/**
 * R10-5: dept-level transfer stats for CSR over [from, to], read from the
 * `CSR Transfer Historical Data` sheet (INV-52 schema: Month Year | Week |
 * Date | Agent | Trans % | Total Calls | Transferred | ...). Weighted:
 * sum(Transferred) / sum(Total Calls) across all agent-day rows in range --
 * never an average of the per-row Trans % values. Display values feed the
 * date compare (ISO-normalized via rowDateIso_, the F-3/F-10 rule) and the
 * numeric parses. Best-effort: null when the dept isn't CSR, the sheet is
 * missing/empty, or no rows land in range -- the client renders no tile.
 */
function computeCsrTransferRange_(dept, from, to, ctx) {
  try {
    if (String(dept) !== 'CSR' || !from || !to) return null;
    const ss = openSpreadsheet_();
    const sheet = ss.getSheetByName('CSR Transfer Historical Data');
    if (!sheet) return null;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return null;
    // R25: widened from 7 to CSR_TRANSFER_COLS_ (A..R). The sheet has ALWAYS
    // carried per-AGENT rows plus 11 per-QUEUE transfer-destination columns
    // (INV-52); the dashboard read only A..G and collapsed it to one dept
    // percentage, so "we transfer 30% of calls -- to WHERE, and who does it?"
    // was unanswerable from a dataset that already held the answer. The
    // headline fields below are computed EXACTLY as before, so the existing
    // team-strip tile and its delta chip are unchanged.
    const width = Math.min(CSR_TRANSFER_COLS_, sheet.getLastColumn());

    // R25b: bound the WIDE read. Widening A..G to A..R multiplied a
    // whole-sheet read that already grew ~3.5K rows/year, and this runs on
    // every CSR My Department load.
    //
    // NOT the export tabs' widening TAIL scan: those are kept date-sorted by
    // their own exporter, and this sheet is APPEND-ONLY and never sorted --
    // cdr-import appends at getLastRow()+1 on BOTH the daily and the bulk
    // paths, so a backfill of older dates lands after newer rows. A tail scan
    // would stop early and silently drop them, which on a metrics read means
    // quietly wrong numbers -- strictly worse than being slow.
    //
    // Instead: read the DATE COLUMN alone (one narrow column, cheap even on a
    // years-deep sheet), find the FIRST and LAST row whose date falls in the
    // window, then read only that row SPAN at full width. Correct whatever
    // the row order is -- an out-of-order row merely widens the span, it can
    // never fall outside it -- and tight in the ordinary appended-in-order
    // case. Same total rows scanned for dates as before; far fewer cells.
    const tz0 = ss.getSpreadsheetTimeZone();
    // DATA-7: `ctx` (one computeSummary_ call) shares this column between the
    // current and prior windows -- same sheet, same execution, read once.
    // Keyed on lastRow so a ctx can never hand back a column of another size.
    let dateCol;
    if (ctx && ctx.csrDateCol && ctx.csrLastRow === lastRow) {
      dateCol = ctx.csrDateCol;
    } else {
      dateCol = sheet.getRange(2, CSR_TRANSFER_DATE_COL_, lastRow - 1, 1).getDisplayValues();
      if (ctx) { ctx.csrDateCol = dateCol; ctx.csrLastRow = lastRow; }
    }
    let firstIdx = -1, lastIdx = -1;
    for (let d = 0; d < dateCol.length; d++) {
      const dIso = rowDateIso_(dateCol[d][0], tz0);
      if (!dIso || dIso < from || dIso > to) continue;
      if (firstIdx < 0) firstIdx = d;
      lastIdx = d;
    }
    if (firstIdx < 0) return null;   // no rows in range -- same contract as before
    const disp = sheet.getRange(2 + firstIdx, 1, lastIdx - firstIdx + 1, width).getDisplayValues();
    // Queue labels live in the sheet's own header row (cols H..R), same as
    // the pipeline's repair tool reads them -- never hardcoded, so a renamed
    // queue follows automatically.
    const header = sheet.getRange(1, 1, 1, width).getDisplayValues()[0];
    const queueLabels = [];
    for (let q = 0; q < CSR_TRANSFER_QUEUE_COUNT_; q++) {
      const col = CSR_TRANSFER_QUEUE_FIRST_COL_ - 1 + q;
      if (col >= width) break;
      queueLabels.push(String(header[col] || ('Queue ' + (q + 1))).trim());
    }
    const num = function (v) { return Number(String(v == null ? '' : v).replace(/,/g, '')) || 0; };
    const tz = ss.getSpreadsheetTimeZone();
    let totalCalls = 0, transferred = 0;
    const days = {};
    const byAgent = {};
    const byDay = {};
    const queueTotals = queueLabels.map(function () { return 0; });
    for (let i = 0; i < disp.length; i++) {
      const iso = rowDateIso_(disp[i][2], tz);
      if (!iso || iso < from || iso > to) continue;
      // NUM-1: an exception day (#81) is left out here as it is out of every
      // other windowed figure on the page -- this sheet is not a DQE read, so
      // applyExceptionDays_ never saw it and an outage day's transfer rate
      // sat beside totals that excluded that day.
      if (typeof exceptionDayFor_ === 'function' && exceptionDayFor_(iso, dept)) continue;
      const rowCalls = num(disp[i][5]);
      const rowTrans = num(disp[i][6]);
      totalCalls  += rowCalls;
      transferred += rowTrans;
      days[iso] = true;

      // Per AGENT (col D). Rows are per-agent-per-day, so a range sums them.
      const agent = String(disp[i][3] || '').trim();
      if (agent) {
        const a = byAgent[agent] || (byAgent[agent] = { agent: agent, totalCalls: 0, transferred: 0 });
        a.totalCalls += rowCalls;
        a.transferred += rowTrans;
      }
      // Per DAY (the trend).
      const d = byDay[iso] || (byDay[iso] = { date: iso, totalCalls: 0, transferred: 0 });
      d.totalCalls += rowCalls;
      d.transferred += rowTrans;
      // Per DESTINATION QUEUE (cols H..R).
      for (let q = 0; q < queueLabels.length; q++) {
        queueTotals[q] += num(disp[i][CSR_TRANSFER_QUEUE_FIRST_COL_ - 1 + q]);
      }
    }
    if (totalCalls <= 0) return null;
    const pct = (transferred / totalCalls) * 100;
    const rate = function (t, c) { return c > 0 ? round1_((t / c) * 100) : null; };

    // Per-agent rows, busiest-transferrer first. Deliberately NOT filtered to
    // the roster: the dept headline sums every row, so filtering here would
    // break the reconciliation this repo depends on (the rows must add up to
    // the tile). A departed agent simply shows with their historical volume.
    const agents = Object.keys(byAgent).map(function (k) {
      const a = byAgent[k];
      a.pct = rate(a.transferred, a.totalCalls);
      return a;
    }).sort(function (x, y) {
      return (y.transferred - x.transferred)
          || (x.agent < y.agent ? -1 : x.agent > y.agent ? 1 : 0);
    });

    // Destination queues, biggest first; zero-transfer queues are dropped
    // (11 fixed columns, most empty for any given dept-week).
    const queues = [];
    for (let q = 0; q < queueLabels.length; q++) {
      if (queueTotals[q] <= 0) continue;
      queues.push({
        queue: queueLabels[q],
        transferred: queueTotals[q],
        // Share of TRANSFERS (not of calls) -- "where do the transfers go?".
        share: transferred > 0 ? round1_((queueTotals[q] / transferred) * 100) : null,
      });
    }
    queues.sort(function (x, y) { return y.transferred - x.transferred; });

    const daily = Object.keys(byDay).sort().map(function (k) {
      const d = byDay[k];
      d.pct = rate(d.transferred, d.totalCalls);
      return d;
    });

    // `queueSum` lets the client disclose the one place these numbers can
    // legitimately not add up: the 11 destination columns are a fixed set, so
    // transfers to anywhere else fall outside them. Never silently absorbed.
    const queueSum = queueTotals.reduce(function (acc, n) { return acc + n; }, 0);

    return {
      pct: round1_(pct),
      pctStr: pct.toFixed(1) + '%',
      transferred: transferred,
      totalCalls: totalCalls,
      days: Object.keys(days).length,
      agents: agents,
      queues: queues,
      daily: daily,
      queueSum: queueSum,
      queueUnaccounted: Math.max(0, transferred - queueSum),
    };
  } catch (e) {
    // DATA-3: null here is ALSO the "no rows / not CSR" answer, so flag the
    // failure -- getDepartmentSummary then serves the payload uncached
    // instead of pinning a tile-less My Department for 6 h.
    noteBestEffortReadFailed_('computeCsrTransferRange_', e);
    return null;
  }
}

function emptySummary_(dept, from, to, scope, rosterSize, rowsScanned, deptQueueExts) {
  return {
    meta: {
      department: dept,
      from: from, to: to,
      scope: scope || 'roster',
      rowsScanned: rowsScanned || 0,
      rowsMatched: 0,
      rosterSize: rosterSize || 0,
      agentsWithData: 0,
      deptQueueExts: deptQueueExts || [],
      deptQueueExtsSource: 'derived',
      // E5 prior-window meta on the empty shape too -- keeps the
      // client tooltip rendering consistent on no-data days.
      priorFrom: (from && to) ? computePriorWindow_(from, to, dept).from : null,
      priorTo:   (from && to) ? computePriorWindow_(from, to, dept).to   : null,
      generatedAt: new Date().toISOString(),
    },
    rows: [],
    totals: {
      totalUnique: 0, totalRung: 0, totalMissed: 0, totalAnswered: 0,
      tttSeconds: 0, attSeconds: 0,
      avgAbdWaitSeconds: 0, csrAvgAbdWaitSeconds: 0,
      // CORE-8: mirror the populated path's INV-53 count fields so client
      // code reading them never sees undefined on a no-data day.
      ansPerDay: null, ansPerDayAnswered: 0, ansPerDayAgentDays: 0,   // v23: same shape as the populated totals
      attNonzeroCount: 0, avgAbdWaitNonzeroCount: 0, csrAvgAbdWaitNonzeroCount: 0,   // D-3
      rosterAgentCount: 0, queueOnlyAgentCount: 0,
    },
    qcd: null,
    csrTransfer: null,   // R10-5: mirror the populated shape (CORE-8 discipline)
    diagnostics: {
      rosterWithNoData: [],
      queueOnlyMatched: [],
    },
  };
}

/**
 * Returns the most-recent QCD snapshot for the dept. The queue list
 * still includes sub-queue children (Sales sees PAP's queues), but the
 * data is kept SEPARATED per queue -- sub-queues can behave very
 * differently from their parent, so summing them hides the real state.
 * Shape:
 *   { date, perQueue: [{ queue, subDept|null, totalCalls, totalAnswered,
 *     abandoned, abandonedPct, abandonedPctStr, violations }, ...],
 *     totalCalls, totalAnswered, abandoned, abandonedPct,
 *     abandonedPctStr, violations }            // OWN-queues sum (P3:
 *                                              // sub-queue children
 *                                              // excluded; the all-
 *                                              // inclusive figure is
 *                                              // `allTotals`)
 * `subDept` names the child dept owning the queue (e.g. 'PAP') so the
 * client can tag sub-queue rows.
 *
 * Returns null when the dept isn't mapped OR no recent QCD rows exist;
 * client renders nothing.
 */
function computeDeptQcdSnapshot_(dept, ssTZ, opts) {
  try {
    const queues = (typeof queuesForDept_ === 'function')
                   ? queuesForDept_(dept) : [];
    if (!queues.length) return null;
    const queueSet = {};
    queues.forEach(function (q) { queueSet[q] = true; });

    // queue -> owning child dept (for the sub-queue tag). A queue in
    // the rollup that isn't in the dept's OWN list belongs to a child.
    const ownSet = {};
    queuesForDept_(dept, { includeChildren: false }).forEach(function (q) { ownSet[q] = true; });
    const queueOwner = {};
    const parentMap = (typeof getOverviewParentMap_ === 'function') ? getOverviewParentMap_() : {};
    Object.keys(parentMap).forEach(function (child) {
      if (parentMap[child] !== dept) return;
      getDeptQcdQueues_(child).forEach(function (q) {
        if (!ownSet[q]) queueOwner[q] = child;
      });
    });

    // R-1: source-aware read (readQcdGrid_, QCDReport.gs) so this panel
    // honors QCD_READ_SOURCE instead of staying hard-wired to the sheet.
    // Sheet path: whole-sheet read, byte-identical to before (and now
    // memo-shared with computeQcdReport_ via readQcdSheetData_). Neon path:
    // a windowed superset of every pass below -- the selected range, the
    // E5 prior window (L4), the MTD month (derived from the latest DATA
    // date, so covered as long as the latest row is inside the lookback),
    // and a 180-day latest-day lookback (a dept whose newest QCD row is older than that renders no
    // panel on the Neon path -- acceptable: 6-months-quiet queue data is
    // stale, and the panel's diagnostic note story covers mapping drift).
    const _optFrom = (opts && opts.from) ? String(opts.from) : '';
    const _optTo   = (opts && opts.to)   ? String(opts.to)   : '';
    // L4: the read window must also cover the R11-C1 PRIOR pass -- priorFrom
    // always precedes from, and on selections reaching near/past the 180-day
    // lookback the prior block (byQueueRangePrior, feeding the team-strip
    // delta chips) was silently truncated on the Neon path (a from older
    // than the lookback truncated it entirely). Sheet path (whole-sheet
    // read) was never affected.
    const _optPrior = (opts && opts.priorFrom) ? String(opts.priorFrom) : '';
    const _nowSnap = new Date();
    const _todayIso = Utilities.formatDate(_nowSnap, TZ, 'yyyy-MM-dd');
    const _lookbackIso = Utilities.formatDate(
      new Date(_nowSnap.getFullYear(), _nowSnap.getMonth(), _nowSnap.getDate() - 180, 12), TZ, 'yyyy-MM-dd');
    let _readFrom = _lookbackIso;
    if (_optFrom && _optFrom < _readFrom) _readFrom = _optFrom;
    if (_optPrior && _optPrior < _readFrom) _readFrom = _optPrior;
    const _readTo = (_optTo && _optTo > _todayIso) ? _optTo : _todayIso;
    const grid = (typeof readQcdGrid_ === 'function') ? readQcdGrid_(_readFrom, _readTo) : null;
    if (!grid || grid.missing || grid.empty) { if (typeof qcdFlagEmptyIfOutage_ === 'function') qcdFlagEmptyIfOutage_('computeDeptQcdSnapshot_'); return null; }   // DATA-4
    const tz = ssTZ || grid.ssTZ;
    const values = grid.values;
    // R10-5: the H:MM:SS Avg Answer strings live in the parallel `displays`
    // grid (INV-02 discipline; the Neon adapter ships an aligned copy).
    const displays = grid.displays || null;
    if (!values.length) { if (typeof qcdFlagEmptyIfOutage_ === 'function') qcdFlagEmptyIfOutage_('computeDeptQcdSnapshot_'); return null; }   // DATA-4

    let latestDate = '';
    let byQueue = {};   // queue -> { total, answered, abandoned, violations } on latestDate
    for (let i = 0; i < values.length; i++) {
      const r = values[i];
      const source = String(r[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim();
      if (source !== 'Total Calls') continue;
      const queue = String(r[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
      if (!queueSet[queue]) continue;
      const dateIso = rowDateIso_(r[QCD_HISTORICAL_COLS.DATE - 1], tz);
      if (!dateIso) continue;

      if (dateIso > latestDate) {
        latestDate = dateIso;
        byQueue = {};
      }
      if (dateIso === latestDate) {
        const b = byQueue[queue] || (byQueue[queue] = { total: 0, answered: 0, abandoned: 0, violations: 0 });
        b.total      += Number(r[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1])    || 0;
        b.answered   += Number(r[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
        b.abandoned  += Number(r[QCD_HISTORICAL_COLS.ABANDONED   - 1])    || 0;
        b.violations += Number(r[QCD_HISTORICAL_COLS.VIOLATIONS  - 1])    || 0;
      }
    }
    if (!latestDate) { if (typeof qcdFlagEmptyIfOutage_ === 'function') qcdFlagEmptyIfOutage_('computeDeptQcdSnapshot_'); return null; }   // DATA-4

    // QCD side-panel period slider (Yesterday / MTD). MTD is an ISOLATED second
    // pass over the same in-memory `values`, summing every row in the latest
    // date's calendar month up to latestDate -- so the existing latest-day path
    // (`byQueue`) is untouched (zero regression). Month is derived from the
    // latest DATA date (not today's clock) so a stale-but-present month still
    // shows an MTD figure instead of an empty one.
    const mtdStart = latestDate.slice(0, 7) + '-01';
    // Round-16 (owner): the MTD view carries deltas vs the ENTIRE previous
    // month (the QCD report band's semantics -- full-month baseline, volume
    // compared as per-WORKDAY averages client-side). The prior window keys
    // off the MTD anchor month, so it accumulates in the SAME scan. On the
    // Neon path the 180-day lookback covers it whenever latestDate is
    // anywhere near current (prior-month start is <= ~62 days back); a
    // degenerately stale dept yields a partial/empty prior block and the
    // client simply renders no delta.
    const _mtdP = mtdStart.split('-');
    const _mtdPriorEndD = new Date(Number(_mtdP[0]), Number(_mtdP[1]) - 1, 0, 12);   // day 0 = last day of prev month
    const _mtdPad2 = function (n) { return ('0' + n).slice(-2); };
    const _mtdPriorMonth = _mtdPriorEndD.getFullYear() + '-' + _mtdPad2(_mtdPriorEndD.getMonth() + 1);
    const mtdPriorStart = _mtdPriorMonth + '-01';
    const mtdPriorEnd = _mtdPriorMonth + '-' + _mtdPad2(_mtdPriorEndD.getDate());
    const byQueueMtd = {};
    const byQueueMtdPrior = {};
    for (let j = 0; j < values.length; j++) {
      const r2 = values[j];
      if (String(r2[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim() !== 'Total Calls') continue;
      const q2 = String(r2[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
      if (!queueSet[q2]) continue;
      const d2 = rowDateIso_(r2[QCD_HISTORICAL_COLS.DATE - 1], tz);
      if (!d2) continue;
      const inMtd = d2 >= mtdStart && d2 <= latestDate;
      const inMtdPrior = d2 >= mtdPriorStart && d2 <= mtdPriorEnd;
      if (!inMtd && !inMtdPrior) continue;
      const tgt = inMtd ? byQueueMtd : byQueueMtdPrior;
      const b2 = tgt[q2] || (tgt[q2] = { total: 0, answered: 0, abandoned: 0, violations: 0 });
      b2.total      += Number(r2[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1])    || 0;
      b2.answered   += Number(r2[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
      b2.abandoned  += Number(r2[QCD_HISTORICAL_COLS.ABANDONED   - 1])    || 0;
      b2.violations += Number(r2[QCD_HISTORICAL_COLS.VIOLATIONS  - 1])    || 0;
    }

    // Batch D: range-scoped block over the page's selected From/To, feeding the
    // My Department team strip's "Queue calls" + "Abandoned %" tiles. Same
    // in-memory `values` scan as the Yesterday/MTD passes (own-queues-only via
    // buildBlock_, the P3 convention). Only runs when a range is supplied.
    const rFrom = (opts && opts.from) ? String(opts.from) : '';
    const rTo   = (opts && opts.to)   ? String(opts.to)   : '';
    // R11-C1: optional PRIOR range (the E5 prior window computeSummary_
    // already carries) accumulated in the same single scan, so the team
    // strip's Avg-answer tile can carry a delta chip like its siblings.
    const pFrom = (opts && opts.priorFrom) ? String(opts.priorFrom) : '';
    const pTo   = (opts && opts.priorTo)   ? String(opts.priorTo)   : '';
    const byQueueRange = {};
    const byQueueRangePrior = {};
    // Step 4 (owner 2026-10-16, day bars): the range block's OWN-queue figures
    // per DAY, accumulated in this same scan, so the team cards' day bars sum
    // exactly to the tiles they sit in (same rows, same own-queue rule).
    const byDayRange = {};
    if ((rFrom && rTo) || (pFrom && pTo)) {
      for (let k = 0; k < values.length; k++) {
        const r3 = values[k];
        if (String(r3[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim() !== 'Total Calls') continue;
        const q3 = String(r3[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
        if (!queueSet[q3]) continue;
        const d3 = rowDateIso_(r3[QCD_HISTORICAL_COLS.DATE - 1], tz);
        if (!d3) continue;
        const inRange = rFrom && rTo && d3 >= rFrom && d3 <= rTo;
        const inPrior = pFrom && pTo && d3 >= pFrom && d3 <= pTo;
        if (!inRange && !inPrior) continue;
        const bump3 = function (map) {
          const b3 = map[q3] || (map[q3] = { total: 0, answered: 0, abandoned: 0, violations: 0, avgWSum: 0, avgWN: 0, lw: 0 });
          b3.total      += Number(r3[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1])    || 0;
          b3.answered   += Number(r3[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
          b3.abandoned  += Number(r3[QCD_HISTORICAL_COLS.ABANDONED   - 1])    || 0;
          b3.violations += Number(r3[QCD_HISTORICAL_COLS.VIOLATIONS  - 1])    || 0;
          // R10-5: answered-weighted avg-answer accumulation for the range
          // blocks (the computeQcdReport_ convention -- rows with 0s skipped).
          if (displays && typeof parseHmsDisplay_ === 'function') {
            const ansN = Number(r3[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
            const avgS = parseHmsDisplay_(displays[k][QCD_HISTORICAL_COLS.AVG_ANSWER - 1]);
            if (ansN > 0 && avgS > 0) { b3.avgWSum += avgS * ansN; b3.avgWN += ansN; }
            // P6: the longest wait is a MAX, never a sum or a mean (col I --
            // the longest any caller waited, answered or not).
            const lwS = parseHmsDisplay_(displays[k][QCD_HISTORICAL_COLS.LONGEST_WAIT - 1]);
            if (lwS > b3.lw) b3.lw = lwS;
          }
        };
        if (inRange) bump3(byQueueRange);
        if (inPrior) bump3(byQueueRangePrior);
        if (inRange && !queueOwner[q3]) {
          const dy = byDayRange[d3] || (byDayRange[d3] = { total: 0, answered: 0, abandoned: 0, avgWSum: 0, avgWN: 0, maxW: 0 });
          const ansD = Number(r3[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
          dy.total     += Number(r3[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1]) || 0;
          dy.answered  += ansD;
          dy.abandoned += Number(r3[QCD_HISTORICAL_COLS.ABANDONED - 1]) || 0;
          if (displays && typeof parseHmsDisplay_ === 'function') {
            const avgD = parseHmsDisplay_(displays[k][QCD_HISTORICAL_COLS.AVG_ANSWER - 1]);
            if (ansD > 0 && avgD > 0) { dy.avgWSum += avgD * ansD; dy.avgWN += ansD; }
            const lwD = parseHmsDisplay_(displays[k][QCD_HISTORICAL_COLS.LONGEST_WAIT - 1]);   // P6
            if (lwD > dy.maxW) dy.maxW = lwD;
          }
        }
      }
    }

    // #81: the excluded days' OWN-queue figures (same rules as byDayRange),
    // from the UNFILTERED grid -- readQcdGrid_ left them out above -- so the
    // day bars can draw each one striped at its real value.
    const byDayExcl = {};
    const excPred = (rFrom && rTo && typeof qcdExceptionPredicate_ === 'function') ? qcdExceptionPredicate_(rFrom, rTo) : null;
    if (excPred) {
      const rawGrid = readQcdGrid_(_readFrom, _readTo, { raw: true });
      const rv = (rawGrid && rawGrid.values) || [];
      const rd = (rawGrid && rawGrid.displays) || null;
      for (let k = 0; k < rv.length; k++) {
        const r4 = rv[k];
        if (String(r4[QCD_HISTORICAL_COLS.CALL_SOURCE - 1] || '').trim() !== 'Total Calls') continue;
        const q4 = String(r4[QCD_HISTORICAL_COLS.CALL_QUEUE - 1] || '').trim();
        if (!queueSet[q4] || queueOwner[q4]) continue;
        const d4 = rowDateIso_(r4[QCD_HISTORICAL_COLS.DATE - 1], tz);
        if (!d4 || d4 < rFrom || d4 > rTo || !excPred(d4, q4)) continue;
        const dx = byDayExcl[d4] || (byDayExcl[d4] = { total: 0, answered: 0, abandoned: 0, avgWSum: 0, avgWN: 0, maxW: 0 });
        const ansX = Number(r4[QCD_HISTORICAL_COLS.TOTAL_ANSWERED - 1]) || 0;
        dx.total     += Number(r4[QCD_HISTORICAL_COLS.TOTAL_CALLS - 1]) || 0;
        dx.answered  += ansX;
        dx.abandoned += Number(r4[QCD_HISTORICAL_COLS.ABANDONED - 1]) || 0;
        if (rd && typeof parseHmsDisplay_ === 'function') {
          const avgX = parseHmsDisplay_(rd[k][QCD_HISTORICAL_COLS.AVG_ANSWER - 1]);
          if (ansX > 0 && avgX > 0) { dx.avgWSum += avgX * ansX; dx.avgWN += ansX; }
          const lwX = parseHmsDisplay_(rd[k][QCD_HISTORICAL_COLS.LONGEST_WAIT - 1]);   // P6
          if (lwX > dx.maxW) dx.maxW = lwX;
        }
      }
    }

    // P3: decompose a per-queue map into OWN (main) queues vs SUB-queues (each
    // child queue belongs to its own department). The UNQUALIFIED dept total is
    // OWN-queues-only, so it reconciles with the QCD modal's "Department total
    // (own queues)", the Overview tile, and the all-departments report. The
    // all-inclusive figure is surfaced SEPARATELY via allTotals.
    const mkTotals = function (a) {
      const pct = a.total > 0 ? (a.abandoned / a.total) * 100 : 0;
      return {
        totalCalls:      a.total,
        totalAnswered:   a.answered,
        abandoned:       a.abandoned,
        abandonedPct:    pct,
        abandonedPctStr: pct.toFixed(2) + '%',
        violations:      a.violations,
      };
    };
    // Build a snapshot block (perQueue rows + own/sub/all totals) from a
    // per-queue map. Shared by the Yesterday (byQueue) and MTD (byQueueMtd)
    // blocks so their shapes stay identical.
    const buildBlock_ = function (byQueueMap, blockDate) {
      const ownAcc = { total: 0, answered: 0, abandoned: 0, violations: 0 };
      const subAcc = { total: 0, answered: 0, abandoned: 0, violations: 0 };
      // R10-5: answered-weighted avg-answer over the dept's OWN queues (only
      // the range pass populates avgWSum/avgWN; other blocks yield null).
      let ownAvgWSum = 0, ownAvgWN = 0;
      let ownLongest = 0;   // P6: the longest wait on the dept's OWN queues (range passes only)
      let mainQueueCount = 0, subQueueCount = 0;
      const perQueue = queues.filter(function (q) { return !!byQueueMap[q]; })
        .map(function (q) {
          const b = byQueueMap[q];
          const isSub = !!queueOwner[q];
          const acc = isSub ? subAcc : ownAcc;
          acc.total += b.total; acc.answered += b.answered;
          acc.abandoned += b.abandoned; acc.violations += b.violations;
          if (!isSub && (b.avgWN || 0) > 0) { ownAvgWSum += b.avgWSum; ownAvgWN += b.avgWN; }
          if (!isSub && (b.lw || 0) > ownLongest) ownLongest = b.lw;
          if (isSub) subQueueCount++; else mainQueueCount++;
          const pct = b.total > 0 ? (b.abandoned / b.total) * 100 : 0;
          return {
            queue:           q,
            subDept:         queueOwner[q] || null,
            totalCalls:      b.total,
            totalAnswered:   b.answered,
            abandoned:       b.abandoned,
            abandonedPct:    pct,
            abandonedPctStr: pct.toFixed(2) + '%',
            violations:      b.violations,
          };
        });
      const hasSub = subQueueCount > 0;
      const allAcc = {
        total:      ownAcc.total + subAcc.total,
        answered:   ownAcc.answered + subAcc.answered,
        abandoned:  ownAcc.abandoned + subAcc.abandoned,
        violations: ownAcc.violations + subAcc.violations,
      };
      const own = mkTotals(ownAcc);
      return {
        date:             blockDate,
        perQueue:         perQueue,
        totalCalls:       own.totalCalls,
        totalAnswered:    own.totalAnswered,
        abandoned:        own.abandoned,
        abandonedPct:     own.abandonedPct,
        abandonedPctStr:  own.abandonedPctStr,
        violations:       own.violations,
        mainQueueCount:   mainQueueCount,
        subQueueCount:    subQueueCount,
        subTotals:        hasSub ? mkTotals(subAcc) : null,
        allTotals:        hasSub ? mkTotals(allAcc) : null,
        // R10-5: own-queues answered-weighted average answer time; null on
        // blocks that don't accumulate it (Yesterday / MTD) so the client
        // tile renders only where the data exists.
        avgAnswerSec:     ownAvgWN > 0 ? Math.round(ownAvgWSum / ownAvgWN) : null,
        avgAnswer:        ownAvgWN > 0 ? formatSecondsHms_(Math.round(ownAvgWSum / ownAvgWN)) : null,
        // P6: own-queues longest wait over the block (a MAX across queues and
        // days); null on the blocks that do not read it, like avgAnswer.
        longestWaitSec:   ownLongest > 0 ? ownLongest : null,
        longestWait:      ownLongest > 0 ? formatSecondsHms_(ownLongest) : null,
      };
    };

    const latestBlock = buildBlock_(byQueue, latestDate);
    // Top-level fields stay the Yesterday (latest-day) block for back-compat;
    // `mtd` carries the month-to-date block for the panel's period toggle.
    return Object.assign({}, latestBlock, {
      mtd: buildBlock_(byQueueMtd, latestDate),
      mtdStart: mtdStart,
      // Round-16: the ENTIRE previous month (same builder, so perQueue /
      // subTotals / allTotals line up page-for-page with `mtd`), plus the
      // INV-35 workday counts, feeding the MTD view's delta sub-lines --
      // aban% in pts (down = good), volume as per-workday averages
      // (neutral). Client-side math mirrors the QCD report band.
      mtdPrior: buildBlock_(byQueueMtdPrior, null),
      mtdPriorStart: mtdPriorStart,
      mtdPriorEnd: mtdPriorEnd,
      mtdPriorLabel: Utilities.formatDate(_mtdPriorEndD, TZ, 'MMM'),
      mtdWorkdays: countWorkingDays_(mtdStart, latestDate, dept),        // F11: readQcdGrid_ drops this
      mtdPriorWorkdays: countWorkingDays_(mtdPriorStart, mtdPriorEnd, dept), // dept's queues on its own days
      // Batch D: the selected-period block for the team-strip QCD tiles (null
      // when no range supplied). Carries from/to for the tile subtitle.
      range: (rFrom && rTo) ? Object.assign(buildBlock_(byQueueRange, null), {
        from: rFrom, to: rTo,
        // Step 4: one COMPACT tuple per date with own-queue activity, oldest
        // first -- [iso, totalCalls, totalAnswered, abandoned, avgAnswerSec,
        // longestWaitSec] (avg answered-weighted like the block's own; the
        // longest wait is that day's MAX across own queues, P6; null = none). Tuples,
        // not objects: a 2-year window is ~500 of them and this payload is
        // cached under CacheService's ~100 KB per-value cap.
        daily: Object.keys(byDayRange).sort().map(function (iso) {
          const dy = byDayRange[iso];
          return [iso, dy.total, dy.answered, dy.abandoned, dy.avgWN > 0 ? Math.round(dy.avgWSum / dy.avgWN) : null,
                  dy.maxW > 0 ? dy.maxW : null];
        }),
        // #81: the same tuples for the excluded days (absent when none).
        dailyExcluded: Object.keys(byDayExcl).length ? Object.keys(byDayExcl).sort().map(function (iso) {
          const dx = byDayExcl[iso];
          return [iso, dx.total, dx.answered, dx.abandoned, dx.avgWN > 0 ? Math.round(dx.avgWSum / dx.avgWN) : null,
                  dx.maxW > 0 ? dx.maxW : null];
        }) : undefined,
      }) : null,
      // R11-C1: the same block over the E5 prior window (null when no prior
      // supplied) -- consumed by the Avg-answer tile's delta chip.
      rangePrior: (pFrom && pTo) ? Object.assign(buildBlock_(byQueueRangePrior, null), { from: pFrom, to: pTo }) : null,
    });
  } catch (e) {
    // D-5: mark the execution so getDepartmentSummary's put skips (see QCDReport.gs).
    if (typeof noteQcdSnapshotReadFailed_ === 'function') noteQcdSnapshotReadFailed_('computeDeptQcdSnapshot_', e);
    else Logger.log('computeDeptQcdSnapshot_ failed: %s', e);
    return null;
  }
}

/**
 * Returns the full roster for a department: agent names + their
 * queue extensions, all parsed from the DO NOT EDIT! cells.
 *
 *   {
 *     names: ["Robin Choudhury", "Darrell Compton", ...],
 *     byAgent: { "Robin Choudhury": ["139"], ... },
 *     allExtensions: { "139": true, "165": true, ... },
 *   }
 *
 * Empty shape (all collections empty) if the dept column doesn't
 * exist or the sheet is missing.
 */
function getRosterForDepartment_(dept) {
  const empty = { names: [], byAgent: {}, allExtensions: {} };
  const block = rosterDeptBlock_();   // DL-7: one read per execution, not one per call
  const c = block.depts.indexOf(dept);
  if (c === -1) return empty;

  const names = [];
  const byAgent = {};
  const allExtensions = {};
  for (let i = 0; i < block.cells.length; i++) {
    const parsed = parseRosterCell_(block.cells[i][c]);
    if (!parsed) continue;
    names.push(parsed.name);
    byAgent[parsed.name] = parsed.extensions.slice();
    for (let j = 0; j < parsed.extensions.length; j++) {
      allExtensions[parsed.extensions[j]] = true;
    }
  }
  return { names: names, byAgent: byAgent, allExtensions: allExtensions };
}

/**
 * DL-5 (broad-scan 2026-10-01): the ROSTER cache dimension for a SET of depts.
 * One dept hashes exactly as D-7 always did (hashAgents_ of its names), so the
 * single-dept keys are unchanged; several depts hash `dept|name` pairs, so a
 * combined sub-queue view notices a roster edit on ANY dept it shows -- D-7
 * hashed only the requested (primary) dept's roster.
 */
function rosterSetHash_(depts) {
  const list = depts || [];
  if (list.length === 1) return hashAgents_((getRosterForDepartment_(list[0]) || {}).names || []);
  const pairs = [];
  list.forEach(function (d) {
    ((getRosterForDepartment_(d) || {}).names || []).forEach(function (n) { pairs.push(d + '|' + n); });
  });
  return hashAgents_(pairs);
}

/**
 * DL-5: one hash over EVERY dept's roster, for the all-dept payloads (the
 * Overview YTD chart). The dept block of `DO NOT EDIT!` is read in ONE range --
 * not one read per dept -- and its `dept|name` pairs hashed. 'na' when the
 * sheet is missing or unreadable (the key stays valid; it just cannot move).
 */
function rosterAllDeptsHash_() {
  try {
    const block = rosterDeptBlock_();   // DL-7: the same per-execution read
    if (!block.depts.length) return 'na';
    const pairs = [];
    for (let c = 0; c < block.depts.length; c++) {
      for (let r = 0; r < block.cells.length; r++) {
        const parsed = parseRosterCell_(block.cells[r][c]);
        if (parsed) pairs.push(block.depts[c] + '|' + parsed.name);
      }
    }
    return hashAgents_(pairs);
  } catch (e) {
    Logger.log('rosterAllDeptsHash_ failed: ' + (e && e.message ? e.message : e));
    return 'na';
  }
}

/**
 * Backward-compat shim used by diagnostics. Returns just the agent
 * names for a department. Production code (computeSummary_) calls
 * getRosterForDepartment_ directly to get the extensions too.
 */
function getAgentsForDepartment_(dept) {
  return getRosterForDepartment_(dept).names;
}

/**
 * Builds an { agentName -> [deptName, deptName, ...] } map by
 * iterating every dept's roster in getAllDepartments_ order
 * (alphabetical) and collecting every dept each name appears on.
 * Used to populate `sourceHomes` on queue-only rows in
 * computeSummary_ so the Source chip can show "QUEUE · Sales,
 * Power" for a floater rostered on multiple depts -- rather than
 * forcing a tie-breaker that hides the true picture.
 *
 * Agents not on any roster get no entry (the client renders just
 * "QUEUE" with no suffix in that case).
 *
 * Hidden depts (OVERVIEW_HIDDEN_DEPTS) are still scanned -- they're
 * hidden from the Overview only, not from the source-homes lookup,
 * so a CSR Backup floater appearing in CSR's table can still be
 * tagged with "QUEUE · CSR Backup".
 *
 * Dept order within each agent's list mirrors getAllDepartments_'s
 * order (alphabetical), so the rendered chip reads in a stable,
 * predictable sequence.
 */
function buildDeptsByAgent_() {
  const out = {};
  getAllDepartments_().forEach(function (dept) {
    const roster = getRosterForDepartment_(dept);
    for (let i = 0; i < roster.names.length; i++) {
      const name = roster.names[i];
      if (!out[name]) out[name] = [];
      out[name].push(dept);
    }
  });
  return out;
}

/**
 * Parses a DO NOT EDIT! roster cell into { name, extensions }.
 *
 * Cell shapes:
 *   "Dalia Nared"               -> { name: "Dalia Nared",      extensions: [] }
 *   "Robin Choudhury, 139"      -> { name: "Robin Choudhury",  extensions: ["139"] }
 *   "Robin Choudhury, 139, 165" -> { name: "Robin Choudhury",  extensions: ["139","165"] }
 *
 * The first comma-separated token is the agent name. Subsequent
 * tokens are kept as extensions only if they're digit-only -- guards
 * against odd cells like "Smith, Jr., 139" where "Jr." isn't an ext.
 * Returns null for blank cells.
 */
function parseRosterCell_(cellValue) {
  const raw = String(cellValue == null ? '' : cellValue).trim();
  if (!raw) return null;
  const parts = raw.split(',');
  const name = (parts[0] || '').trim();
  if (!name) return null;
  const extensions = [];
  for (let i = 1; i < parts.length; i++) {
    const ext = parts[i].trim();
    if (/^\d+$/.test(ext)) extensions.push(ext);
  }
  return { name: name, extensions: extensions };
}

/**
 * Resolves the set of queue extensions that belong to this dept, used
 * for queue-scope (floater) matching -- computeSummary_, the IR / Insights
 * floater pickers, and the Missed report's legacy queue/both scope.
 * (Sentinel rows are attributed by queue NAME since R6 / R8-1, not by
 * this set.) Two sources, in priority order:
 *
 *   1. Effective queue-ext override (Dept Config sheet over the
 *      DEPT_QUEUE_EXT_OVERRIDES constant, via
 *      getDeptQueueExtsOverride_) -- explicit list. Use when this
 *      dept's agents ring on queues that belong to OTHER depts (e.g.
 *      CSR agents covering A_Q_Spanish) and those queues should NOT
 *      count toward this dept.
 *   2. Derived: scan `values` (the bulk DQE Historical Data read) and
 *      collect col D extensions from any row whose agent is on this
 *      dept's roster. Across ALL history loaded into `values`, not
 *      just the report's date range -- so a queue with no rings in
 *      the current window is still recognized.
 *
 * Returns { exts: { ext: true, ... }, source: 'override'|'derived' }.
 *
 * Why this exists at all: roster cells in DO NOT EDIT! parse out as
 * PERSONAL extensions (each agent's direct line), while col D in
 * historical data is the SHARED-QUEUE extension. The two domains never
 * overlap, so matching agent-row col D against roster.allExtensions
 * always fails. deptQueueExts gives us the right comparison set.
 */
/**
 * R41: the R26b bounded-span read, extracted so the five readers that never
 * adopted it share ONE implementation instead of five copies.
 *
 * Scans the DATE COLUMN alone and returns the 1-based sheet-row span covering
 * every row in [fromIso, toIso] -- `{ startRow, numRows }`, or null when the
 * window has no rows at all (the caller then skips the wide read entirely).
 *
 * It is a min/max SPAN, deliberately NOT a tail scan: `DQE Historical Data` is
 * not reliably date-ordered (a backfill of older dates appends after newer
 * rows), so a tail scan stops early and silently drops them. A span is correct
 * whatever the row order is -- an out-of-order row merely WIDENS it and can
 * never fall outside it. Which is exactly why **the caller's per-row date
 * filter must STAY**: the span bounds the read, it does not replace the
 * filter, and the span can contain out-of-range rows in the middle.
 *
 * Costs one narrow column read to save a full-width one: on a 31.5k-row sheet
 * a one-day question went from ~2.2M cells (twice over, since INV-02 needs
 * getValues AND getDisplayValues) to ~37k.
 */
function dqeWindowRowSpan_(sheet, lastRow, fromIso, toIso, ssTZ) {
  // R44: through the shared per-execution column memo -- this used to re-read
  // the whole date column on EVERY call, i.e. once per department.
  const dateIso = dqeDateColumnIso_(sheet, lastRow, ssTZ);
  let firstIdx = -1, lastIdx = -1;
  for (let i = 0; i < dateIso.length; i++) {
    const iso = dateIso[i];
    if (!iso || iso < fromIso || iso > toIso) continue;
    if (firstIdx < 0) firstIdx = i;
    lastIdx = i;
  }
  if (firstIdx < 0) return null;
  return { startRow: 2 + firstIdx, numRows: lastIdx - firstIdx + 1 };
}

/**
 * R41: the ALL-HISTORY dept queue-ext set for the SHEET read path.
 *
 * This exists because `dqeWindowRowSpan_` is NOT a drop-in for the four
 * readers that also derive `deptQueueExts` from the same bulk grid. That
 * derivation needs EVERY extension a roster agent has EVER used, not just the
 * window's (see getDeptQueueExts_ above) -- so handing it a windowed span
 * would silently SHRINK the set and change which floaters are recognized. That
 * is a behavior change, not an optimization.
 *
 * So the two concerns get the read each actually needs: this one reads the
 * whole sheet at cols A..D (`getValues` only, no display pass), the caller
 * spans the window at full width. Same split `deptQueueExtsForNeonReader_`
 * already uses for the Neon path, and the same getRange -- but WITHOUT its
 * Neon-first preference, which would be wrong here: a sheet-path reader is on
 * the sheet precisely because Neon is off or unreachable.
 *
 * The override path resolves BEFORE any read, so an override dept pays nothing.
 */
function deptQueueExtsFromSheet_(dept, rosterSet, sheet, lastRow) {
  // The OVERRIDE path reads nothing, so it never touches the cache: an admin
  // adding an override takes effect on the next request (this returns before
  // the lookup), and removing one falls through to a derived value that never
  // depended on the override anyway.
  const overrideList = getDeptQueueExtsOverride_(dept);
  if (overrideList && overrideList.length) return getDeptQueueExts_(dept, rosterSet, []);
  if (!sheet || !lastRow || lastRow < 2) return getDeptQueueExts_(dept, rosterSet, []);

  // R45: cross-request cache of the DERIVED set. R44's memo already collapses
  // the repeats WITHIN one execution; this removes the read from most requests
  // entirely. What is cached is the derived SET (a few dozen short extension
  // strings), never the grid -- ~64k cells is still past CacheService's ~100 KB
  // per-value cap, so the grid is not a cacheable unit at all.
  //
  // The set has exactly TWO inputs and the key carries both:
  //   1. the all-history grid  -> reportFreshnessTag_() (latest DQE date), the
  //      INV-30 anchor every 6h key carries;
  //   2. the dept ROSTER       -> hashAgents_ over the roster names. The
  //      freshness tag does NOT move when someone edits `DO NOT EDIT!` or the
  //      Orphan Fix modal adds an agent, so without this a roster change would
  //      silently serve the old ext set -- and a wrong ext set changes which
  //      floaters are recognized (INV-53), i.e. a wrong number, not an error.
  //
  // Inherited limitation, same as every key on this tier: a force re-import
  // that REWRITES an existing date's extensions without moving the latest date
  // is not detected, and lags up to the TTL.
  const key = 'deptExts:v1:' + dept + ':' + reportFreshnessTag_()
            + ':' + hashAgents_(Object.keys(rosterSet || {}));
  let cache = null;
  try { cache = CacheService.getScriptCache(); } catch (e) { /* harness / quota */ }
  if (cache) {
    try {
      const hit = cache.get(key);
      if (hit) {
        // Rebuilt fresh per call rather than shared, so no caller can mutate
        // another's set (the R40 clone lesson).
        const set = {};
        JSON.parse(hit).forEach(function (x) { set[x] = true; });
        return { exts: set, source: 'derived' };
      }
    } catch (e) { /* a cache miss is never fatal -- fall through and derive */ }
  }

  const out = getDeptQueueExts_(dept, rosterSet, dqeExtGrid_(sheet, lastRow), DQE_EXT_GRID_COLS_);
  if (cache) {
    try { cache.put(key, JSON.stringify(Object.keys(out.exts)), REPORT_CACHE_TTL_SECONDS); }
    catch (e) { Logger.log('deptQueueExtsFromSheet_: cache put failed: %s', e); }
  }
  return out;
}

/**
 * `cols` (optional, CLN-1): zero-based { agent, ext } positions within each
 * row of `values`. Omitted = full-width DQE rows (HISTORICAL_COLS), which is
 * what Diagnostics / the Missed report pass; the shared ext grid passes
 * DQE_EXT_GRID_COLS_ because it reads only cols C..D.
 */
function getDeptQueueExts_(dept, rosterSet, values, cols) {
  const ai = cols ? cols.agent : HISTORICAL_COLS.AGENT - 1;
  const ei = cols ? cols.ext : HISTORICAL_COLS.QUEUE_EXT - 1;
  const set = {};
  // Effective override list (Dept Config sheet over the
  // DEPT_QUEUE_EXT_OVERRIDES constant; see DeptConfig.gs). Non-empty
  // REPLACES the data-derived set below.
  const overrideList = getDeptQueueExtsOverride_(dept);
  if (overrideList && overrideList.length) {
    for (let i = 0; i < overrideList.length; i++) {
      set[String(overrideList[i])] = true;
    }
    return { exts: set, source: 'override' };
  }
  for (let i = 0; i < values.length; i++) {
    const agent = String(values[i][ai] || '').trim();
    if (!agent || !rosterSet[agent]) continue;
    const exts = parseExtensions_(values[i][ei]);
    for (let j = 0; j < exts.length; j++) set[exts[j]] = true;
  }
  return { exts: set, source: 'derived' };
}

/**
 * Neon equivalent of getDeptQueueExts_'s derived path: builds the dept's
 * queue-ext set from the distinct (agent, queue_extensions) pairs in
 * dqe_history (neonGetAgentExtPairs_) instead of scanning the whole sheet.
 * The override path is identical to getDeptQueueExts_. Returns null when
 * Neon pairs are unavailable (no conn / error) so the caller can fall back
 * to the sheet read.
 */
function getDeptQueueExtsNeon_(dept, rosterSet) {
  const overrideList = getDeptQueueExtsOverride_(dept);
  if (overrideList && overrideList.length) {
    const oset = {};
    for (let i = 0; i < overrideList.length; i++) oset[String(overrideList[i])] = true;
    return { exts: oset, source: 'override' };
  }
  if (typeof neonGetAgentExtPairs_ !== 'function') return null;
  const pairs = neonGetAgentExtPairs_();
  if (pairs === null) return null;   // no conn / error -> caller falls back
  const set = {};
  for (let k = 0; k < pairs.length; k++) {
    const agent = String(pairs[k].agent_name || '').trim();
    if (!agent || !rosterSet[agent]) continue;
    const exts = parseExtensions_(pairs[k].queue_extensions);
    for (let j = 0; j < exts.length; j++) set[exts[j]] = true;
  }
  return { exts: set, source: 'derived-neon' };
}

/**
 * Dept queue-ext set for the Neon read path, with a sheet fallback.
 * Prefers the Neon SELECT DISTINCT (getDeptQueueExtsNeon_); if Neon pairs
 * are unavailable, reads the cheap cols-A..D slice off the sheet and uses
 * the original derivation. Used by the cutover readers' Neon branch so
 * the all-history ext derivation no longer requires a whole-sheet scan.
 */
function deptQueueExtsForNeonReader_(dept, rosterSet, sheet, lastRow) {
  const ne = getDeptQueueExtsNeon_(dept, rosterSet);
  if (ne) return ne;
  // F-35: the sheet may legitimately be absent/empty once reads are on
  // Neon -- fall through to the override/empty derivation instead of
  // crashing on getRange.
  // R45: the fallback is the same derivation, so it shares the same cache
  // (deptQueueExtsFromSheet_ re-checks the override, which has already
  // returned above -- harmless, and it keeps ONE cached derivation).
  return deptQueueExtsFromSheet_(dept, rosterSet, sheet, lastRow);
}

/**
 * Parses a comma-separated extension list from Col D of historical
 * data (e.g. "108,165"). Returns digit-only tokens, trimmed.
 */
function parseExtensions_(cellValue) {
  const raw = String(cellValue == null ? '' : cellValue).trim();
  if (!raw) return [];
  const parts = raw.split(',');
  const exts = [];
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i].trim();
    if (/^\d+$/.test(t)) exts.push(t);
  }
  return exts;
}

/**
 * Normalizes a date cell into YYYY-MM-DD. Accepts Date objects (the
 * common case when the cell is formatted as date), MM/DD/YYYY strings,
 * MM/DD/YY strings (2-digit year, pivoted at 70: 00-69 -> 2000s,
 * 70-99 -> 1900s), YYYY-MM-DD strings, and Sheets serial-date numbers
 * (days since 1899-12-30). Anything else returns '' and the row is
 * filtered out.
 *
 * tz is the spreadsheet's timezone, used to interpret Date objects
 * returned by getValue() for date-formatted cells. Pass it explicitly
 * (computeSummary_ does) so the spreadsheet TZ is honored even if it
 * differs from the script's TZ -- same root cause as the duration
 * column issue. Falls back to the script's TZ if omitted.
 */
// R27: per-EXECUTION memo for the Date branch of rowDateIso_. A whole-column
// date scan (the 31.7k-row DQE bounds scan, the QCD column in
// getLatestDataDates, every dated-sheet reader) calls Utilities.formatDate
// once per ROW, at ~0.5 ms each -- measured as scanMs=17751 on one live
// request, 33 s for the Daily Call Queue Report's freshness anchor on a
// CACHE HIT. A date column holds ~100 rows per distinct date, so keying the
// result on (epoch ms, tz) turns tens of thousands of formatDate calls into
// a few hundred. Pure function of its key (deterministic), so a memoized
// value is always the value the call would have produced; bounded so a
// pathological column cannot grow it without limit.
var ROW_DATE_ISO_MEMO_ = {};
var ROW_DATE_ISO_MEMO_SIZE_ = 0;
var ROW_DATE_ISO_MEMO_CAP_ = 20000;

function rowDateIso_(v, tz) {
  const useTz = tz || TZ;
  if (v instanceof Date) {
    const ms = v.getTime();
    if (isNaN(ms)) return Utilities.formatDate(v, useTz, 'yyyy-MM-dd');
    const key = ms + '|' + useTz;
    const hit = ROW_DATE_ISO_MEMO_[key];
    if (hit !== undefined) return hit;
    const iso = Utilities.formatDate(v, useTz, 'yyyy-MM-dd');
    if (ROW_DATE_ISO_MEMO_SIZE_ >= ROW_DATE_ISO_MEMO_CAP_) {
      ROW_DATE_ISO_MEMO_ = {}; ROW_DATE_ISO_MEMO_SIZE_ = 0;
    }
    ROW_DATE_ISO_MEMO_[key] = iso; ROW_DATE_ISO_MEMO_SIZE_++;
    return iso;
  }
  // Sheets serial date: e.g. 45726 = 2025-03-10 (days since 1899-12-30).
  // Plausible date range (~1982 to ~2100) keeps us from misinterpreting
  // small ints.
  if (typeof v === 'number' && v > 30000 && v < 100000) {
    const ms = Math.round((v - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (!isNaN(d.getTime())) {
      // The derived instant is UTC MIDNIGHT of the calendar date, so it
      // must be formatted in UTC -- formatting in a west-of-UTC zone (the
      // spreadsheet's America/Mexico_City) renders 18:00 of the PREVIOUS
      // day, silently shifting the row back one day in every reader (F-8).
      return Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
    }
    return '';
  }
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  // MM/DD/YYYY or M/D/YYYY
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return m[3] + '-' + pad2_(Number(m[1])) + '-' + pad2_(Number(m[2]));
  // MM/DD/YY or M/D/YY -- pivot 00-69 to 2000s, 70-99 to 1900s.
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
  if (m) {
    const yy = Number(m[3]);
    const yyyy = yy < 70 ? 2000 + yy : 1900 + yy;
    return yyyy + '-' + pad2_(Number(m[1])) + '-' + pad2_(Number(m[2]));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return '';
}

function pad2_(n) { return n < 10 ? ('0' + n) : String(n); }

/**
 * Display-string -> seconds. Parses the formatted text shown in a
 * duration cell, e.g. "6:04:50" or "0:23:17" or "45" (raw seconds), or a
 * day fraction below 1 ("0.000405" -> 35; PNA-3).
 * Preferred over toSeconds_ for duration cells because it bypasses
 * the spreadsheet-vs-script timezone issue described in
 * computeSummary_.
 */
function parseHmsDisplay_(s) {
  if (s == null || s === '') return 0;
  const str = String(s).trim();
  if (!str) return 0;
  if (str.indexOf(':') === -1) {
    const n = Number(str) || 0;
    // PNA-3 (cycle 262, scan F39; the AA-1 residual): a duration cell that
    // lost its time format DISPLAYS its serial -- a fraction of a day
    // ("0.000405" is 35 seconds). Read as raw seconds that was ~0, and a
    // weighted multi-day average (QCD Avg Answer) was dragged toward zero by
    // every such day's answered calls. No cell here holds a sub-second
    // duration, so a value strictly between 0 and 1 is a day fraction; whole
    // numbers stay raw seconds ("45"), as documented above.
    if (n > 0 && n < 1) return Math.round(n * 86400);
    return n;
  }
  const parts = str.split(':');
  const nums = [];
  for (let i = 0; i < parts.length; i++) nums.push(Number(parts[i]) || 0);
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return 0;
}

/**
 * Cell value -> seconds. Accepts:
 *   - Number (Sheets duration, fraction of a day)
 *   - Date (time-of-day; happens when cell is formatted as time)
 *   - String "H:MM:SS" or "M:SS"
 *   - Anything else -> 0
 *
 * Kept for diagnostics. Production summary code uses parseHmsDisplay_
 * on the display strings instead -- see computeSummary_.
 */
function toSeconds_(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Math.round(v * 86400);
  if (v instanceof Date) {
    return v.getHours() * 3600 + v.getMinutes() * 60 + v.getSeconds();
  }
  const s = String(v).trim();
  if (!s) return 0;
  if (s.indexOf(':') !== -1) {
    const parts = s.split(':');
    const nums = [];
    for (let i = 0; i < parts.length; i++) nums.push(Number(parts[i]) || 0);
    if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
    if (nums.length === 2) return nums[0] * 60 + nums[1];
  }
  return Number(s) || 0;
}

// Mean of the NONZERO per-row values (zero rows are excluded from both
// numerator and denominator). Owner decision (F-29 follow-up): idle
// agents -- whose ATT / abd-wait is 0 -- must not drag the totals-row
// means down, which also makes the totals use the SAME skip-zero method
// the per-agent accumulators use when averaging one agent's days.
// D-3: how many rows avgNonzero_ averaged over (its denominator).
function countNonzero_(arr, key) {
  let n = 0;
  for (let i = 0; i < arr.length; i++) if ((Number(arr[i][key]) || 0) !== 0) n++;
  return n;
}

function avgNonzero_(arr, key) {
  if (!arr.length) return 0;
  let s = 0, n = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = Number(arr[i][key]) || 0;
    if (v === 0) continue;
    s += v; n++;
  }
  return n ? Math.round(s / n) : 0;
}

/**
 * THE shared INV-28 prior-window implementation.
 *
 * R24 (owner): measured in WORKING days, not calendar days -- the prior
 * window contains the SAME NUMBER of working days (Mon-Fri minus
 * COMPANY_HOLIDAYS) as [from, to] and ENDS on the last working day before
 * `from`. So a single-Monday window compares to Friday, never Sunday, and a
 * Mon-Fri week compares to the previous Mon-Fri. (Before R24 this was the
 * same-CALENDAR-length window ending one day before `from`, which made
 * "0% vs Sunday" comparisons.) A window with NO working days at all (a
 * weekend-only selection) keeps the legacy calendar behavior -- degenerate,
 * but defined. Window BOUNDS can still span an interior weekend (e.g. a
 * Tue-Wed window's prior is Fri-Mon); any weekend rows inside contribute as
 * they always did -- equivalence is in working-day count, not row filtering.
 *
 * Parsed at noon UTC to dodge DST edges, then re-formatted as `YYYY-MM-DD`
 * for the caller's date-string comparisons.
 *
 * Consumers: computeSummary_ (E5 per-row delta chips), computeInsights_
 * (auto prior), IR priorMode 'prevPeriod' (INV-49), the Direct report's
 * kpisPrior/deptsPrior (R11-M), and the Inbound report's prior KPIs. Any
 * future "compare against the preceding window" feature should call this
 * rather than re-deriving the math.
 *
 * `dept` (optional, F11 -- owner ruling 2026-11-25): a ONE-department
 * exception day for that department also counts like a holiday, in the
 * current window's count AND the walk back, so a department's comparison
 * holds the same number of days its own figures count. Without it only
 * all-department days do (the company / per-call callers).
 */
function computePriorWindow_(from, to, dept) {
  const dayMs = 24 * 3600 * 1000;
  const toMs = function (iso) {
    const p = iso.split('-');
    return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12);
  };
  const fmt = function (ms) {
    const d = new Date(ms);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return yyyy + '-' + mm + '-' + dd;
  };
  const isBiz = function (ms) {
    const dow = new Date(ms).getUTCDay();
    if (dow === 0 || dow === 6) return false;
    try {
      if (typeof isCompanyHoliday_ === 'function' && isCompanyHoliday_(fmt(ms))) return false;
    } catch (e) { /* unreadable holiday config -> weekends-only */ }
    // Owner 2026-10-22 (#81): an ALL-department exception day counts like a
    // holiday, so the prior window matches the working days actually compared.
    try {
      if (typeof exceptionDayFor_ === 'function' && exceptionDayFor_(fmt(ms), dept == null ? null : dept)) return false;
    } catch (e2) { /* unreadable list -> holidays only */ }
    return true;
  };
  const fMs = toMs(from);
  const tMs = toMs(to);
  // Working days in the current window.
  let workdays = 0;
  for (let ms = fMs; ms <= tMs; ms += dayMs) { if (isBiz(ms)) workdays++; }
  if (workdays === 0) {
    // Legacy calendar-length fallback for a window with no working days.
    const durationDays = Math.round((tMs - fMs) / dayMs) + 1;
    const priorToMs = fMs - dayMs;
    return { from: fmt(priorToMs - (durationDays - 1) * dayMs), to: fmt(priorToMs) };
  }
  // End at the last working day before `from`, then walk back until the
  // prior window holds the same working-day count. Bounded walk: worst case
  // ~(workdays * 7/5 + holidays), trivial even for a year-long window.
  let endMs = fMs - dayMs;
  while (!isBiz(endMs)) endMs -= dayMs;
  let startMs = endMs;
  let counted = 1;
  while (counted < workdays) {
    startMs -= dayMs;
    if (isBiz(startMs)) counted++;
  }
  return { from: fmt(startMs), to: fmt(endMs) };
}

/**
 * Stable, length-bounded hash of an agent selection for use in
 * CacheService keys. Apps Script's CacheService rejects keys
 * longer than 250 characters; agent names + a long roster blow
 * past that quickly (Sales alone has enough agents to overflow).
 * MD5 hex is 32 chars regardless of input size, which keeps the
 * compound cache key (dept + dates + agentsKey) safely bounded.
 *
 * Order-insensitive: input is sorted before hashing so cache
 * lookups hit regardless of selection order in the client.
 */
function hashAgents_(agents) {
  const joined = (agents || []).slice().sort().join('|');
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, joined);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const v = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (v < 16 ? '0' : '') + v.toString(16);
  }
  return hex;
}
