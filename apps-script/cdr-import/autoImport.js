/**
 * -------------------------------------------------------------------------
 * FINAL SYSTEM v30 (Integrated QCD & CSR Transfer Engines)
 * -------------------------------------------------------------------------
 *
 * BUG FIX: Reverted memory engines to use `simulateSplitCol2` on raw CSV 
 * columns C and E. The raw CSV array is capped at 44 columns, so pointing 
 * it to spreadsheet helper columns (AT/AU) resulted in out-of-bounds undefined 
 * errors. 
 */

// -------------------------------------------------------------------------
// CONFIGURATION CONSTANTS
// -------------------------------------------------------------------------
function getTargetSsId_() {
  var id = PropertiesService.getScriptProperties().getProperty('TARGET_SS_ID');
  if (!id) id = '15KgGg4ol_uSRGlUwLmUIRJ8fDlDqUcy2iQdnY9IbuE0';
  return id;
}
/** RLG-1: where runLedger.js writes from THIS project -- the CDR Report workbook, reached by id. */
function runLedgerHome_() {
  return { project: 'cdr-import', ss: SpreadsheetApp.openById(getTargetSsId_()) };
}
const MAX_COLS = 44;

const DEPT_COLORS = {
  0: "#cfe2f3", 1: "#d9ead3", 2: "#f6b26b", 3: "#f4cccc",
  4: "#ead1dc", 5: "#fce5cd", 6: "#d0e0e3", 7: "#e6b8af",
  8: "#d9d2e9", 9: "#BDBDBD", 10: "#fff2cc"
};

// QCD violation gate: a queue-day whose abandoned rate REACHES this writes 1
// to QCD Historical Data col L (the count every dashboard Viol figure sums).
// Owner 2026-08: lowered 0.05 -> 0.04. Historical rows keep the flag they
// were written with -- rebuilding a date re-evaluates it at the current rate.
// QO-2 (owner ruling 2026-10-02): a violation is 4.00% OR MORE -- the rule the
// dashboard tints and the queue-report email already applied, so an exactly-
// 4.00% day no longer reads red with a Viol count of 0. Decided by
// qcdViolationFlag_ in INTEGERS (basis points), so float rounding can never
// decide a boundary row. Exactly-4.00% rows written under the old `>` rule
// since August are re-flagged by cdr-report's repairQcdViolationFlags().
const QCD_VIOLATION_ABANDON_RATE = 0.04;
const QCD_VIOLATION_RATE_BP_ = Math.round(QCD_VIOLATION_ABANDON_RATE * 10000);   // 400

/** 1 when abandoned/total is at or above the gate, else 0 -- integer math. */
function qcdViolationFlag_(total, abandoned) {
  const t = Number(total) || 0, a = Number(abandoned) || 0;
  return (t > 0 && a * 10000 >= t * QCD_VIOLATION_RATE_BP_) ? 1 : 0;
}

const SALES_QUEUE_NUMBER = "18883645897";
const SALES_PATH_VM      = "192";                
const SALES_PATH_EXCLUDE = "1017";               
const SALES_PATH_DIRECT  = "165";                
const SALES_PATH_OPT1    = "1 (No Option Name)"; 


// -------------------------------------------------------------------------
// TRIGGERS
// -------------------------------------------------------------------------
function onChange(e) {
  if (e.changeType !== 'INSERT_GRID') return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    console.log("onChange: Could not acquire lock — another instance is running. Skipping.");
    // A skipped INSERT_GRID is a DROPPED DAY: the trigger is one-shot per
    // sheet and nothing retries, so this used to be console-only -- invisible
    // until the 36h staleness banner. Contention is likeliest exactly when
    // the system is degraded (a deferred-mirror drain paying failed JDBC
    // connects holds this same script lock for minutes per tick). Surface it
    // as an `autoImport` failure row so the Health page + PipelineWatch see
    // it; a concurrent import that WAS handling the grid finishes later and
    // its success row supersedes this one (most-recent-outcome rule), so the
    // benign double-fire case self-heals. Best-effort: telemetry must never
    // make the skip path throw.
    try {
      logPipelineHealthWithFallback_(null, {
        step: 'autoImport',
        status: 'failure',
        rows: 0,
        durationMs: null,
        notes: 'onChange INSERT_GRID SKIPPED: script lock not acquired within 10s '
          + '(another run — import, bulk archive, or Neon mirror drain — held it). '
          + 'ING-4: a one-shot catch-up import is scheduled for ~2 minutes; if no later '
          + 'autoImport success row appears for this date, run Manual Processing (CDR Tools).',
      });
    } catch (err) {
      console.log('onChange: lock-skip telemetry failed: ' + (err && err.message ? err.message : err));
    }
    schedulePendingImportCatchUp_(2);   // ING-4: the grid is no longer dropped
    return;
  }
  try {
    // ING-4 (broad-scan 2026-09-23, owner-approved 2026-09-28): import EVERY
    // unprocessed Call_Legs sheet, oldest first -- not just the newest. A day
    // uploaded shortly before/after another used to be lost silently: its
    // trigger either found the NEWEST sheet already processed ("ALREADY
    // PROCESSED") or lost the script lock. Each date still runs through the
    // unchanged daily path (processNewImport, force=false).
    const importStart = Date.now();
    const outcome = processPendingImports_();
    // processNewImport already shows step toasts and a Step 7 completion toast,
    // but those show on the source SS. This confirms the trigger fired and succeeded.
        if (outcome && outcome.startsWith("DONE")) {
        const time    = outcome.split(" | ")[0].split(": ")[1];
        const counts  = outcome.includes(" | ") ? outcome.split(" | ").slice(1).join(" | ") : "";
        const message = counts ? `Completed in ${time}\n${counts}` : `Completed in ${time}`;
        SpreadsheetApp.getActiveSpreadsheet().toast(message, "✅ Auto-Export", 10);
} else if (outcome === "ALREADY PROCESSED" || outcome === "ALREADY IN HISTORY") {
      SpreadsheetApp.getActiveSpreadsheet().toast(
        "Sheet already processed — no action taken.", "ℹ️ Auto-Export", 5
      );
    }
    // HST-1: the day's import is when most of what a date is owed changes, so
    // the History Status tab is refreshed after it -- last, after the toast,
    // never throwing, only when something was imported, and not at all when
    // the import already used the run's time budget (the nightly prune
    // refreshes it regardless).
    if (outcome && String(outcome).indexOf('DONE') === 0 && typeof historyStatusPublishSafe_ === 'function'
        && Date.now() - importStart < bulkTimeLimitMs_()) {
      historyStatusPublishSafe_('daily import');
    }
  } finally {
    lock.releaseLock();
  }
}


// -------------------------------------------------------------------------
// MENU FUNCTIONS
// -------------------------------------------------------------------------

function runManualExport() {
  const ui = SpreadsheetApp.getUi();
  const result = ui.prompt(
    "Manual Processing",
    "Leave empty for LATEST.\nOr enter YYYY-MM-DD:",
    ui.ButtonSet.OK_CANCEL
  );
  if (result.getSelectedButton() !== ui.Button.OK) return;

  const input = result.getResponseText().trim();
  let dateArg = null;

  if (input === "") {
    dateArg = null;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    dateArg = input;
  } else {
    ui.alert("Invalid format. Use YYYY-MM-DD.");
    return;
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    ui.alert("⚠️ Busy", "Another export is already running. Please wait a moment and try again.", ui.ButtonSet.OK);
    return;
  }

  let outcome;
  // PIPE-5 (broad-scan 2026-10-12): a force Manual Export deletes a date's
  // rows from a date-column READ (deleteHistoricalRowsForDate), the same
  // window the CR-5 marker protects for the bulk chain -- so it raises the
  // marker too, and cdr-report's nightly sort and its DQE build's post-write
  // sort stand down until it ends. The opened workbook is handed to
  // processNewImport so it is opened once.
  let markerSS = null;
  try {
    try { markerSS = SpreadsheetApp.openById(getTargetSsId_()); bulkMarkerSet_(markerSS); }
    catch (markerErr) { markerSS = null; }   // best-effort: the import opens the workbook itself
    outcome = processNewImport(true, dateArg, false, markerSS);
  } finally {
    bulkMarkerClear_(markerSS);
    lock.releaseLock();
  }

  const label = dateArg || "latest available date";

  switch (outcome) {
    case "MISSING":
      ui.alert("⚠️ Not Found", `No sheet found for: ${label}.`, ui.ButtonSet.OK);
      break;
    case "ALREADY PROCESSED":
      ui.alert("ℹ️ Already Done", `${label} was already processed this session.`, ui.ButtonSet.OK);
      break;
    case "ALREADY IN HISTORY":
      ui.alert("ℹ️ Already in History", `${label} already exists in all historical sheets.`, ui.ButtonSet.OK);
      break;
    default:
      if (outcome && outcome.startsWith("DONE")) {
        const time = outcome.split(" | ")[0].split(": ")[1];
        const counts = outcome.includes(" | ") ? `\n\n${outcome.split(" | ").slice(1).join("\n")}` : "";
        ui.alert("✅ Complete", `${label} exported successfully in ${time}.${counts}`, ui.ButtonSet.OK);

      } else if (outcome && String(outcome).startsWith("ERROR")) {
        // F-55: the failure alert + admin email already fired inside
        // processNewImport's catch -- don't stack a second dialog.
      } else {
        ui.alert("⚠️ Unexpected Result", String(outcome), ui.ButtonSet.OK);
      }
  }
}


// -------------------------------------------------------------------------
// BULK QUEUE PROCESSING
// -------------------------------------------------------------------------

function bulkHistoricalUpdate() {
  const ui     = SpreadsheetApp.getUi();
  const result = ui.prompt("Bulk Update", "Enter date range:\n(e.g., 2025-11-01 to 2025-11-15)", ui.ButtonSet.OK_CANCEL);
  if (result.getSelectedButton() != ui.Button.OK) return;

  const input = result.getResponseText().trim();
  const match = input.match(/(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})/);
  if (!match) {
    ui.alert("Invalid format. Use: YYYY-MM-DD to YYYY-MM-DD");
    return;
  }

  const dates = getDateRange(match[1], match[2]);
    if (dates[dates.length - 1] !== match[2]) {
    ui.alert("Range Too Large", `Date range exceeds 365 days and was not queued.\n\nRequested end: ${match[2]}\nMax reachable: ${dates[dates.length - 1]}\n\nPlease split into smaller ranges.`, ui.ButtonSet.OK);
    return;
  }
  const props = PropertiesService.getScriptProperties();
  props.setProperty("bulkQueue",  JSON.stringify(dates));
  props.setProperty("bulkIndex",  "0");
  props.setProperty("bulkReport", JSON.stringify([]));

  ui.alert("✅ Queue Created", `Ready to process ${dates.length} dates.\nStart: ${dates[0]}\nEnd: ${dates[dates.length - 1]}`, ui.ButtonSet.OK);
  processBulkQueue();
}

// R8-B3: bounded, non-fatal persistence for the bulk progress report -- the
// F2 lastSheets discipline applied to its sibling property. The report grows
// one ~80-100 char line per date and was re-saved UNCAPPED after every date:
// a long bulk range (365 allowed) crossed Script Properties' ~9KB value
// ceiling around date ~100, and the uncaught setProperty throw killed the
// run AFTER the date's data landed -- each "Resume" then processed exactly
// one date and died again. The in-memory report stays FULL (the final
// "Bulk Complete" alert shows everything from this invocation); only the
// persisted copy is tail-trimmed, and it exists to survive a pause/resume,
// where the newest lines are the ones that matter.
const BULK_REPORT_MAX_LINES = 80;   // ~80-100 chars/line -> comfortably under 9KB
function saveBulkReport_(props, report) {
  try {
    let out = report;
    if (report.length > BULK_REPORT_MAX_LINES) {
      out = ['… (' + (report.length - BULK_REPORT_MAX_LINES) + ' earlier lines trimmed -- see Pipeline Health for per-date rows)']
        .concat(report.slice(-BULK_REPORT_MAX_LINES));
    }
    props.setProperty("bulkReport", JSON.stringify(out));
  } catch (propErr) {
    console.warn('bulkReport property write failed (non-fatal): '
      + (propErr && propErr.message ? propErr.message : propErr));
  }
}

/**
 * P-3: the per-invocation bulk budget. `BULK_TIME_LIMIT_MS` Script Property
 * (cdr-import project), default 15 min. Bounded to [1 min, 40 min] so a typo
 * can neither spin every click into a one-date pause nor exceed any ceiling.
 */
var BULK_TIME_LIMIT_MS_DEFAULT = 900000;
function bulkTimeLimitMs_() {
  var raw = null;
  try { raw = PropertiesService.getScriptProperties().getProperty('BULK_TIME_LIMIT_MS'); } catch (e) {}
  var n = parseInt(raw, 10);
  if (!isFinite(n) || n <= 0) return BULK_TIME_LIMIT_MS_DEFAULT;
  return Math.min(Math.max(n, 60000), 40 * 60000);
}

// CR-5 (broad-scan 2026-10-01): a CROSS-PROJECT "bulk in progress" marker.
// cdr-report's nightly historical sort (runHistoricalSortCheck_) runs in
// another project, so this chain's script lock cannot hold it off -- and a
// sort landing between deleteHistoricalRowsForDate's date-column read and its
// block deletes would delete OTHER dates' rows. The marker is spreadsheet-level
// DeveloperMetadata on the CDR Report workbook (DOCUMENT visibility, the one
// store both projects can see), set while an invocation holds the bulk lock and
// removed when it ends -- a pause included. The sort skips while it is fresh;
// a marker older than HISTORICAL_SORT_BULK_MAX_AGE_MIN_ (cdr-report) is a
// killed run's leftover and is ignored. Best-effort both ways: a workbook
// without the API (the test harness) simply has no marker.
// cross-file-pins.test.js holds the key equal in both projects.
var BULK_IN_PROGRESS_KEY_ = 'cdrImport.bulkInProgress';
function bulkMarkerClear_(ss) {
  try {
    if (!ss || typeof ss.createDeveloperMetadataFinder !== 'function') return;
    ss.createDeveloperMetadataFinder().withKey(BULK_IN_PROGRESS_KEY_).find()
      .forEach(function (m) { m.remove(); });
  } catch (e) { console.warn('bulkMarkerClear_: ' + (e && e.message ? e.message : e)); }
}
function bulkMarkerSet_(ss) {
  try {
    if (!ss || typeof ss.addDeveloperMetadata !== 'function') return;
    bulkMarkerClear_(ss);
    ss.addDeveloperMetadata(BULK_IN_PROGRESS_KEY_, new Date().toISOString());
  } catch (e) { console.warn('bulkMarkerSet_: ' + (e && e.message ? e.message : e)); }
}

// PIPE-2 (broad-scan 2026-10-12): a force-processed bulk date is DELETED from
// the five historical sheets at once, but its QCD / CSR Transfer / CDR / Q
// Path rows wait in the Pending Archive until the run's FINAL archive. A
// pause (the time budget) or a stop therefore leaves every processed date
// absent from sheets the dashboard reads -- silently, until Resume. Each pause
// / stop now logs a `bulkBackfill:paused` FAILURE row naming those dates and
// the alert says the same; a completed run logs a SUCCESS row under the same
// step, which clears the Health page. (DQE and Direct are written per date and
// are not affected.) The dashboard's failure watchdog does not email this step
// -- the operator is at the alert -- but the Health page shows it until the
// run completes.
function bulkGapNote_(queue, index) {
  var done = (queue || []).slice(0, Math.max(0, index || 0));
  if (!done.length) return '';
  var span = done[0] + (done.length > 1 ? ' .. ' + done[done.length - 1] : '');
  return done.length + ' processed date(s) (' + span + ') are ABSENT from the QCD, CSR Transfer, '
    + 'CDR and Q Path Historical sheets until the run is resumed and its final archive writes them';
}
function bulkLogGap_(targetSS, queue, index, how) {
  var note = bulkGapNote_(queue, index);
  if (!note) return '';
  try {
    logPipelineHealthWithFallback_(targetSS, {
      step: 'bulkBackfill:paused', status: 'failure', rows: Math.max(0, index || 0),
      notes: how + ': ' + note + '.',
    });
  } catch (e) { /* best-effort -- the alert below still says it */ }
  return note;
}

/**
 * RB-1 (broad-scan 2026-11-09): a bulk date whose DQE / Direct rebuild failed
 * as a FAILURE-ONLY Pipeline Health row (`bulkBackfill:DQE-guard` /
 * `bulkBackfill:Direct-guard`, INV-44). The per-date `bulkBackfill:DQE` /
 * `:Direct` rows log successes too, so the NEXT date's success superseded a
 * failed date on the Health page ("latest outcome wins") within seconds --
 * while that date's rows had already been force-deleted. A failure-only step
 * stays flagged for its 4-day window whatever the later dates did.
 * Best-effort; never throws.
 */
function bulkDateFailureRow_(targetSS, step, dateObj, deleted, msg) {
  try {
    logPipelineHealthWithFallback_(targetSS, {
      step:       step,
      status:     'failure',
      rows:       null,
      durationMs: null,
      notes:      (dateObj && dateObj.toDateString ? dateObj.toDateString() : String(dateObj))
                + ' | the bulk rebuild did NOT produce this date'
                + (deleted ? ' AFTER its existing rows were deleted' : '')
                + ': ' + msg + ' -- fix the cause and re-run the date (Manual Processing) before trusting it.',
    });
  } catch (e) { /* best-effort */ }
}

/**
 * RB-7: PURE. Counts a bulk report's per-date lines by outcome mark --
 * { ok, failed, missing, other, trimmed }. Only lines shaped
 * "<mark> YYYY-MM-DD: ..." count, so the archive / reminder lines are ignored.
 * `trimmed` is true when the persisted report was tail-trimmed across a pause
 * (saveBulkReport_), in which case the counts cover the kept lines only.
 */
function bulkReportTally_(report) {
  var t = { ok: 0, failed: 0, missing: 0, other: 0, trimmed: false };
  (report || []).forEach(function (line, i) {
    var s = String(line || '');
    if (i === 0 && s.indexOf('… (') === 0) { t.trimmed = true; return; }
    var m = /^(\S+) \d{4}-\d{2}-\d{2}:/.exec(s);
    if (!m) return;
    if (m[1] === '✅') t.ok++;
    else if (m[1] === '❌') t.failed++;
    else if (m[1] === '⚪') t.missing++;
    else t.other++;
  });
  return t;
}

/** RB-7: PURE. The completion note -- what the run did, not just how long its queue was. */
function bulkCompleteNote_(queueLength, tally) {
  var t = tally || { ok: 0, failed: 0, missing: 0, other: 0 };
  return 'bulk run complete: ' + queueLength + ' date(s) processed -- ' + t.ok + ' rebuilt'
    + (t.failed ? ', ' + t.failed + ' FAILED or not fully rebuilt (their own rows name them)' : '')
    + (t.missing ? ', ' + t.missing + ' with no Call_Legs tab' : '')
    + (t.other ? ', ' + t.other + ' other' : '')
    + (t.trimmed ? ' (counted from the last ' + BULK_REPORT_MAX_LINES + ' report lines)' : '')
    + '; the queued rows are archived to the historical sheets.';
}

/**
 * CDR Tools -> Bulk Export -> "Resume Bulk Processing" (and the tail of Bulk
 * Export). The spreadsheet-UI run: every pause, every failing date and the
 * close is an alert a person answers. FWO-1 (cycle 262, Expansion H2): the
 * work itself is bulkQueueRun_, which "Finish what is owed" (finishOwed.js)
 * drives from a trigger with no UI at all.
 */
function processBulkQueue() {
  const ui = SpreadsheetApp.getUi();
  return bulkQueueRun_({
    alert: function (title, msg) { ui.alert(title, msg, ui.ButtonSet.OK); },
    continueAfterError: function (dateStr, e) {
      return ui.alert("❌ Error on " + dateStr, `${e.message}\n\nContinue?`, ui.ButtonSet.YES_NO) == ui.Button.YES;
    },
  });
}

// FWO-1 / FWO-6: how many dates in a row may fail before the bulk run stops,
// with the queue open. A date that fails alone is a bad tab; three in a row is
// a cause that will fail every date left -- and each one has its DQE rows
// deleted first. FWO-6 (owner 2026-12-23, FO-262-24): the UI run stops too --
// it used to continue through every "not fully rebuilt" date without a word
// until the closing alert. Resume Bulk Processing is the person's decision to
// go on, and the count starts again from there.
var BULK_MAX_FAIL_STREAK_ = 3;
var BULK_FAIL_STREAK_PROP_ = 'bulkFailStreak';   // queue state, beside bulkIndex: the count survives a pause

/**
 * FWO-1: the bulk run, with every question it asks a person passed in as `io`
 * (all optional -- with none it runs headless):
 *   alert(title, msg)             a pause / stop / close message;
 *   continueAfterError(date, e)   a date THREW: true = note it and go on. With
 *                                 no function the date is noted and skipped;
 *   maxFailStreak                 stop after this many failing dates IN A ROW
 *                                 (a throw or a "not fully rebuilt"). Default
 *                                 BULK_MAX_FAIL_STREAK_, for the UI run too
 *                                 (FWO-6); 0 = never. The count is queue state
 *                                 (bulkFailStreak), so it carries across pauses
 *                                 and across the UI and headless runs;
 *   shouldPause()                 true = pause before the next date, as the
 *                                 time limit does;
 *   callerHoldsLock               the caller already holds the script lock.
 * Returns { state, ... }: 'none' (no queue) | 'busy' | 'no-target' | 'paused'
 * | 'stopped' (why: 'declined' | 'streak') | 'archive-failed' | 'complete'.
 * Queue state lives in bulkQueue / bulkIndex / bulkReport (+ bulkFailStreak),
 * so the UI run and the headless run can take turns on one queue.
 */
function bulkQueueRun_(io) {
  io = io || {};
  const say = function (title, msg) { if (typeof io.alert === 'function') io.alert(title, msg); };
  // A toast needs the spreadsheet UI; a trigger run has none.
  const toast = function (msg, title) {
    try { SpreadsheetApp.getActiveSpreadsheet().toast(msg, title, -1); } catch (toastErr) { /* no UI */ }
  };
  const maxFailStreak = (io.maxFailStreak === undefined || io.maxFailStreak === null)
    ? BULK_MAX_FAIL_STREAK_ : Math.max(0, Number(io.maxFailStreak) || 0);
  const props = PropertiesService.getScriptProperties();
  const queue  = JSON.parse(props.getProperty("bulkQueue")  || "[]");
  let   index  = parseInt(props.getProperty("bulkIndex")    || "0");
  const report = JSON.parse(props.getProperty("bulkReport") || "[]");
  // The failing streak so far. A queue at its first date starts from zero,
  // whatever an earlier queue left behind.
  let failStreak = index > 0 ? Math.max(0, parseInt(props.getProperty(BULK_FAIL_STREAK_PROP_) || "0", 10) || 0) : 0;
  const saveStreak = function (n) {
    try { props.setProperty(BULK_FAIL_STREAK_PROP_, String(n)); } catch (streakErr) { /* the count is a guard, not data */ }
  };

  if (queue.length === 0) {
    say("No Queue", "No active queue found.");
    return { state: 'none' };
  }

  // F-17: the bulk loop rewrites the shared Raw Data sheet and appends to
  // the same history sheets as the daily import, but never took the script
  // lock onChange/runManualExport hold -- a daily INSERT_GRID import firing
  // mid-bulk interleaved on Raw Data (the F2 expected-date guard catches
  // DQE mis-dating; Direct/Inbound have no equivalent guard). Hold the lock
  // per INVOCATION: it releases at every pause ("Resume Bulk Processing"),
  // so a concurrent daily import slots in cleanly BETWEEN chunks; during a
  // chunk it skips with a console log (recover via Manual Processing).
  const bulkLock = io.callerHoldsLock ? null : LockService.getScriptLock();
  if (bulkLock && !bulkLock.tryLock(15000)) {
    say("⚠️ Busy", "Another import is running (daily trigger or manual export). "
      + "Wait for it to finish, then click 'Resume Bulk Processing'.");
    return { state: 'busy' };
  }
  let bulkMarkerSS = null;   // CR-5: cleared in the finally below
  try {

  const batchStartTime = Date.now();
  // Per-invocation budget before pausing for "Resume Bulk Processing".
  // Raised from 4 min so each click processes several dates instead of ~1
  // (a force-rebuild date costs ~4-5 min: full-sheet delete + DQE build +
  // Neon mirror). P-3 (broad-scan 2026-09-17): the repo carried TWO
  // execution-ceiling beliefs (30 min here, 6 min in the dashboard docs and an
  // observed kill). The budget is now the `BULK_TIME_LIMIT_MS` Script Property
  // (default 15 min) so it can be aligned to the MEASURED ceiling without a
  // redeploy -- run "Measure execution ceiling" (execCeilingProbe.js) once and
  // set the property to ceiling minus ~2 min for the in-flight date + the
  // final processBatchArchive. A kill mid-date is recoverable either way:
  // `bulkIndex` advances only AFTER a date completes, so Resume re-runs the
  // in-flight date (force), and since P-1 the non-destructive Raw Data /
  // output-sheet writes precede the five-sheet delete.
  // KEEP BULK RANGES SMALL (~10-15 dates): the final archive writes + sorts
  // the whole accumulated Pending Archive once at the end, so a huge range
  // makes that last step heavy. Split big rebuilds into ~10-date chunks.
  const TIME_LIMIT     = bulkTimeLimitMs_();

  let targetSS = null;
  try {
    targetSS = SpreadsheetApp.openById(getTargetSsId_());
  } catch (e) {
    say("Critical Error", "Could not open Target Spreadsheet. Aborting.");
    return { state: 'no-target', error: (e && e.message) ? e.message : String(e) };
  }
  bulkMarkerSS = targetSS;
  bulkMarkerSet_(targetSS);   // CR-5

  const histDateCache = {
    cdr:   buildHistoryDateSet(targetSS, "CDR Historical Data"),
    qpath: buildHistoryDateSet(targetSS, "Q Path Historical Data"),
    qcd:   buildHistoryDateSet(targetSS, "QCD Historical Data"),
    csr:   buildHistoryDateSet(targetSS, "CSR Transfer Historical Data"),
    dqe:   buildHistoryDateSet(targetSS, "DQE Historical Data", 2),
    // Direct Call History stores its date in col B (col 2), like DQE.
    direct: buildHistoryDateSet(targetSS, "Direct Call History", 2)
  };

  while (index < queue.length) {
    const asked = typeof io.shouldPause === 'function' && !!io.shouldPause();
    if (asked || Date.now() - batchStartTime > TIME_LIMIT) {
      const remaining = queue.length - index;
      props.setProperty("bulkIndex",  String(index));
      saveBulkReport_(props, report);   // R8-B3: capped + non-fatal
      const gap = bulkLogGap_(targetSS, queue, index, 'paused (time limit)');   // PIPE-2
      say("⏳ Time Limit", `Paused to avoid timeout.\n${remaining} dates remaining.\n\n`
        + (gap ? `⚠️ Until then, ${gap}.\n\n` : '')
        + `Click 'Resume Bulk Processing' to continue -- or CDR Tools → "Finish what is owed…" `
        + `to let the rest run by itself.`);
      return { state: 'paused', asked: asked, remaining: remaining, index: index, failStreak: failStreak };
    }

    const dateStr = queue[index];
    let dateFailed = false;   // FWO-1: a throw or a "not fully rebuilt" -- the streak's unit

    try {
      toast(`Processing ${dateStr} (${index + 1}/${queue.length})...`, "Bulk Progress");

      const result = processNewImport(true, dateStr, true, targetSS, histDateCache);

      if (result === "MISSING") {
        report.push(`⚪ ${dateStr}: Skipped (No Sheet)`);
        } else if (result.startsWith("PARTIAL")) {
        // RB-1: the date's DQE / Direct rebuild failed inside the bulk branch
        // (which swallows it so the run continues). It used to come back as
        // a bare "DONE" and print "✅ Success" for a date whose rows had been
        // deleted and not rebuilt.
        report.push(`❌ ${dateStr}: NOT fully rebuilt — ${result.split(" | ").slice(1).join("; ")}. `
          + `Re-run this date before trusting it.`);
        // HST-1: kept after the closing alert, so History Status can still name it.
        if (typeof hsBulkFailedNote_ === 'function') hsBulkFailedNote_(dateStr, 'not fully rebuilt: ' + result.split(" | ").slice(1).join("; "));
        dateFailed = true;
        } else if (result.startsWith("DONE")) {
        const time = result.split(" | ")[0].split(": ")[1];
        const counts = result.includes(" | ") ? ` — ${result.split(" | ").slice(1).join(" | ")}` : "";
        report.push(`✅ ${dateStr}: Success (${time}${counts})`);
        if (typeof hsBulkFailedClear_ === 'function') hsBulkFailedClear_(dateStr);   // HST-1
        failStreak = 0;
        } else {
        report.push(`⚠️ ${dateStr}: ${result}`);
      }

    } catch (e) {
      // FWO-1: with nobody to ask, a failing date is noted and skipped.
      const goOn = typeof io.continueAfterError === 'function' ? !!io.continueAfterError(dateStr, e) : true;
      if (goOn) {
        report.push(`❌ ${dateStr}: Failed (${e.message})`);
        if (typeof hsBulkFailedNote_ === 'function') hsBulkFailedNote_(dateStr, 'failed: ' + e.message);   // HST-1
        dateFailed = true;
      } else {
        props.setProperty("bulkIndex",  String(index));
        saveBulkReport_(props, report);   // R8-B3: capped + non-fatal
        const gap = bulkLogGap_(targetSS, queue, index, 'stopped after an error on ' + dateStr);   // PIPE-2
        say("⛔ Stopped", "Bulk processing stopped."
          + (gap ? `\n\n⚠️ ${gap}. Click 'Resume Bulk Processing' to finish the run.` : ''));
        return { state: 'stopped', why: 'declined', date: dateStr, index: index, failStreak: failStreak };
      }
    }

    index++;
    props.setProperty("bulkIndex",  String(index));
    saveBulkReport_(props, report);   // R8-B3: capped + non-fatal

    // FWO-1: several failing dates in a row is a cause, not a bad tab. Every
    // further date would have its rows deleted and not rebuilt, so the run
    // stops here with the queue open; the failed dates are already noted.
    if (dateFailed) failStreak++;
    saveStreak(failStreak);
    if (dateFailed && maxFailStreak && failStreak >= maxFailStreak && index < queue.length) {
      const left = queue.length - index;
      saveStreak(0);   // going on from here is a person's decision; the count starts again
      const gap = bulkLogGap_(targetSS, queue, index, 'stopped after ' + failStreak + ' failing dates in a row (last: ' + dateStr + ')');
      say("⛔ Stopped", `Bulk processing stopped: ${failStreak} dates in a row failed (last: ${dateStr}), `
        + `and ${left} date(s) are left in the queue.\n\n`
        + `Each failed date had its rows deleted before its rebuild failed, so the cause is worth finding before `
        + `the rest run: the Pipeline Health sheet names it, and the failed dates are marked ❌ on the History `
        + `Status tab.`
        + (gap ? `\n\n⚠️ ${gap}.` : '')
        + `\n\nWhen it is fixed, click 'Resume Bulk Processing' to go on with the ${left} date(s) left.`);
      return { state: 'stopped', why: 'streak', date: dateStr, index: index, failStreak: failStreak,
               remaining: left };
    }
  }

  toast("Archiving all dates...", "Final Step");
  const tally = bulkReportTally_(report);   // RB-7: before the archive lines join the report
  try {
    // BA-2: the sort runs after the run is closed (below), not inside the archive.
    const archiveResult = processBatchArchive(true, /*callerHoldsLock=*/true, { skipSort: true });
    report.push("---");
    report.push(`✅ Batch archive complete (CDR: +${archiveResult.cdrCount}, QPath: +${archiveResult.qpathCount}, QCD: +${archiveResult.qcdCount}, CSR: +${archiveResult.csrCount})`);
    appendToAuditLog(targetSS, "processBulkQueue",
      `Processed ${queue.length} dates`,
      `CDR: +${archiveResult.cdrCount}, QPath: +${archiveResult.qpathCount}, QCD: +${archiveResult.qcdCount}, CSR: +${archiveResult.csrCount}`
    ); 
    // PIPE-2: the archive wrote the held dates -- clear the Health signal.
    // RB-7: the note used to say "N date(s) archived" with the QUEUE length,
    // counting dates that failed or had no source tab.
    logPipelineHealthWithFallback_(targetSS, {
      step: 'bulkBackfill:paused', status: 'success', rows: tally.ok,
      notes: bulkCompleteNote_(queue.length, tally),
    });
  } catch (e) {
    report.push("---");
    report.push(`⚠️ Archive failed: ${e.message}`);
    const gap = bulkLogGap_(targetSS, queue, queue.length, 'final archive failed (' + e.message + ')');   // PIPE-2
    // RB-7: the run is NOT over -- Pending Archive is the only copy of every
    // processed date's CDR / Q Path / QCD / CSR rows. This used to fall
    // through to "Bulk Complete" and delete bulkQueue / bulkIndex, which
    // disarmed clearPendingArchive's refusal (P-13). Keep the queue state so
    // Resume (index is past the last date) goes straight back to the archive.
    props.setProperty("bulkIndex", String(queue.length));
    saveBulkReport_(props, report);
    say("⚠️ Archive failed", `Every date was processed, but the final archive failed:\n${e.message}\n\n`
      + (gap ? `⚠️ ${gap}.\n\n` : '')
      + `The bulk run stays open so its queued rows cannot be cleared by hand. Click 'Resume Bulk `
      + `Processing' to retry the archive (or run 'Process Batch Archive').`);
    return { state: 'archive-failed', error: (e && e.message) ? e.message : String(e), tally: tally };
  }

  // BM-1: the bulk path rebuilds DQE and Direct with the per-date Neon mirror
  // SKIPPED (skipNeon) and never runs the per-call capture. The run's dates go
  // to the end-pass in bulkNeonFinish.js, which replaces each date in Neon
  // (DQE, Direct, inbound, outbound) from a background trigger -- or holds them
  // for a before/after check when BULK_HOLD_NEON is on. Only if the dates
  // cannot be queued does the report fall back to the hand-run reminders.
  report.push("---");
  const neonLines = (typeof bulkNeonQueueDates_ === 'function') ? bulkNeonQueueDates_(queue) : null;
  if (neonLines) {
    neonLines.forEach(function (l) { report.push(l); });
  } else {
    // Reminder: the bulk path rebuilds DQE with the per-date Neon mirror
    // SKIPPED (skipNeon). The sheets are current, but dqe_history is NOT --
    // run the DO-UPDATE backfill in the CDR Report project to mirror these
    // dates to Neon (needed for the F1 read-back parity check).
    report.push("ℹ️ DQE Neon mirror was deferred (skipNeon). Run "
      + "backfillDQEHistoryUpsert() in the CDR Report project to mirror these "
      + "dates to dqe_history (DO UPDATE).");
    // PIPE-1: the upsert only adds and overwrites -- a rebuilt date whose agent
    // set SHRANK (an alias, a rename, a removed row) keeps the old dqe_history
    // row until the prune runs, and a Neon-reading dashboard counts it twice.
    report.push("ℹ️ THEN run previewNeonExtraRows() and, if it lists rows, "
      + "pruneNeonExtraRows() (CDR Report project) to delete Neon rows these "
      + "rebuilt dates no longer have.");
    report.push("ℹ️ Direct-call Neon mirror was deferred (skipNeon). Run "
      + "backfillDirectCallToNeon() in THIS (CDR Import) project to mirror these "
      + "dates to direct_call_history (DO UPDATE).");
    // F-18: the bulk path never runs the per-call capture (it rides
    // processIntegratedHistory's daily path only), so a force-rebuilt date's
    // inbound_calls AND outbound_calls rows are NOT refreshed -- and neither
    // table has a sheet primary to rebuild from later. Surface that instead of
    // staying silent. (DOC-7: the outbound table was missing from this note.)
    report.push("ℹ️ inbound_calls and outbound_calls were NOT captured/refreshed for these dates. "
      + "Run backfillInboundCalls() and backfillOutboundCalls() (THIS project) to fill from surviving "
      + "Call_Legs_* sheets -- reach is limited by their ~14-day retention.");
  }

  // BA-2: close the run BEFORE the sort and the alert, so neither a sort that
  // outlasts the execution nor a long-open alert leaves the queue open.
  props.deleteProperty("bulkQueue");
  props.deleteProperty("bulkIndex");
  props.deleteProperty("bulkReport");
  props.deleteProperty(BULK_FAIL_STREAK_PROP_);
  const sortNote = sortHistoryAfterArchive_(targetSS, batchStartTime + TIME_LIMIT);
  if (sortNote) report.push("ℹ️ " + sortNote);
  // HST-1: the run is closed -- say on the History Status tab what it left owed
  // (failed dates, a Neon copy queued or HELD for a person). Never throws.
  if (typeof historyStatusPublishSafe_ === 'function') historyStatusPublishSafe_('bulk run closed', targetSS);

  // RB-1 / RB-7: a run with failed dates must not close under a plain "Complete".
  say(tally.failed
      ? `⚠️ Bulk finished — ${tally.failed} date(s) FAILED or were not fully rebuilt (marked ❌)`
      : "Bulk Complete",
    report.join("\n"));
  return { state: 'complete', dates: queue.length, tally: tally, report: report, sortNote: sortNote || '' };

  } finally {
    bulkMarkerClear_(bulkMarkerSS);   // CR-5 -- a pause ends the marker too
    if (bulkLock) bulkLock.releaseLock();   // F-17 -- also runs on the pause/stop returns
  }
}

function getDateRange(startStr, endStr) {
  const dates      = [];
  const startParts = startStr.split('-').map(Number);
  let   current    = new Date(startParts[0], startParts[1] - 1, startParts[2], 12, 0, 0);

  let safety = 0;
  while (safety < 365) {
    const dString = Utilities.formatDate(current, Session.getScriptTimeZone(), "yyyy-MM-dd");
    dates.push(dString);
    if (dString === endStr) break;
    current.setDate(current.getDate() + 1);
    safety++;
  }
  return dates;
}


// -------------------------------------------------------------------------
// MAIN PROCESS
// -------------------------------------------------------------------------

function processNewImport(force = false, specificDateStr = null, silent = false, preOpenedTargetSS = null, histDateCache = null, opts = null) {
  const sourceSS  = SpreadsheetApp.getActiveSpreadsheet();
  // ING-4: the catch-up import runs from a TIME-BASED trigger, where getUi()
  // throws ("Cannot call SpreadsheetApp.getUi() from this context"). Resolve
  // it best-effort; the one alert below is skipped when there is no UI or the
  // caller (the pending-import loop) asked for no alerts.
  let ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (uiErr) { ui = null; }
  const noAlert = !!(opts && opts.noAlert);
  const startTime = new Date().getTime();
  // Target SS for Pipeline Health logging -- the same workbook the
  // dashboard's setup() creates "Pipeline Health" in. Resolved
  // lazily inside logPipelineHealthWithFallback_ so we don't open it twice.
  let pipelineTargetSS = preOpenedTargetSS || null;

  try {
    let targetSheetInfo;
    if (specificDateStr) {
      const specificName = `Call_Legs_${specificDateStr}`;
      const sheet        = sourceSS.getSheetByName(specificName);

      if (!sheet) {
        if (silent) {
          console.log(`Skipping ${specificDateStr}: Sheet not found.`);
          return "MISSING";
        } else {
          throw new Error(`Sheet '${specificName}' not found.`);
        }
      }

      const parts = specificDateStr.split('-');
      const d     = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
      targetSheetInfo = { name: specificName, dateObj: d };
    } else {
      targetSheetInfo = getLatestValidSheet(sourceSS);
    }

    if (!targetSheetInfo) { return "MISSING"; }

    const { name: latestName, dateObj } = targetSheetInfo;
    const props     = PropertiesService.getScriptProperties();
    const lastKnown = JSON.parse(props.getProperty("lastSheets") || "[]");
    // G1 (broad-scan 259, E3): makeDateWhole re-imports a date it KNOWS is
    // incomplete without forcing -- the per-sheet exists checks below then
    // write only the sheets that lack the date. `lastSheets` would otherwise
    // stop it at "ALREADY PROCESSED" for any date the trigger already saw.
    const shouldRun = force || !!(opts && opts.ignoreLastSheets) || !lastKnown.includes(latestName);

    if (!shouldRun) { return "ALREADY PROCESSED"; }
    if (!silent) sourceSS.toast(`Processing: ${latestName}`, "Step 1/7", -1);

    const targetSS    = preOpenedTargetSS || SpreadsheetApp.openById(getTargetSsId_());
    pipelineTargetSS  = targetSS;   // captured for the catch block's Pipeline Health log
    const rawDataSheet = targetSS.getSheetByName("Raw Data");
    const outputSheet  = targetSS.getSheetByName("CDR Output");
    const configSheet  = targetSS.getSheetByName("DO NOT EDIT!");

    if (!rawDataSheet || !outputSheet || !configSheet) throw new Error("Target Sheets missing.");

    // P-12 (broad-scan 2026-09-17): the history-date key is the calendar day
    // in the SPREADSHEET's TZ, derived from DISPLAY values (historyDateKey_ /
    // historyCellIso_), so the force-delete, the exists-check and the bulk
    // cache all key a row the way the writer, the dup-guard and the census
    // do. The old script-TZ toDateString agreed with them only while
    // Mexico-City midnight happened to fall on the same Chicago day.
    const dateKey     = historyDateKey_(dateObj, targetSS.getSpreadsheetTimeZone());
    let existsInCDR   = histDateCache ? histDateCache.cdr.has(dateKey)   : checkHistoryForDate(targetSS, "CDR Historical Data",    dateObj);
    let existsInQPath = histDateCache ? histDateCache.qpath.has(dateKey) : checkHistoryForDate(targetSS, "Q Path Historical Data", dateObj);
    let existsInQCD   = histDateCache ? histDateCache.qcd.has(dateKey)   : checkHistoryForDate(targetSS, "QCD Historical Data",    dateObj);
    let existsInCSR   = histDateCache ? histDateCache.csr.has(dateKey)   : checkHistoryForDate(targetSS, "CSR Transfer Historical Data", dateObj);
    // DQE Historical Data stores its date in col B (col 2), not col 3 like the others.
    let existsInDQE   = histDateCache ? histDateCache.dqe.has(dateKey)   : checkHistoryForDate(targetSS, "DQE Historical Data", dateObj, 2);
    // Direct Call History (Phase 3): col B (col 2) date, same as DQE. Bulk-only
    // cost guard -- the daily path rebuilds it unconditionally (refresh-in-window).
    let existsInDirect = (histDateCache && histDateCache.direct) ? histDateCache.direct.has(dateKey) : checkHistoryForDate(targetSS, "Direct Call History", dateObj, 2);

    if (existsInCDR && existsInQPath && existsInQCD && existsInCSR && existsInDQE && !force) {
      if (!silent && ui && !noAlert) ui.alert("❌ Aborted", `Data for ${dateObj.toDateString()} already exists.`, ui.ButtonSet.OK);
      return "ALREADY IN HISTORY";
    }

    // P-3: read + validate the SOURCE before the force-delete block below.
    // The delete used to run first, so a force re-run against an existing but
    // empty/corrupted Call_Legs sheet (truncated re-download, botched CSV
    // import) destroyed the date's rows across all five historical sheets and
    // THEN threw "Source sheet empty." -- data gone until a good source could
    // be re-imported. Reading first makes that failure a clean no-op.
    const sourceSheet = sourceSS.getSheetByName(latestName);
    const sourceData  = sourceSheet.getDataRange().getDisplayValues();
    if (sourceData.length < 2) throw new Error("Source sheet empty.");
    const cleanData = sourceData.map(row => row.slice(0, MAX_COLS));
    // PIPE-3 (broad-scan 2026-10-12): CDR / Q Path / QCD / CSR stamp their
    // rows with the TAB's date, never the calls' own -- a mislabeled tab wrote
    // another day's data under this date, after force-deleting it, plus an
    // authoritative Neon replace. DQE and Direct already refuse (F2 / P-4);
    // this is the same check for the other four, from the one grid they all
    // compute from, and it runs BEFORE the Raw Data rewrite and the delete.
    assertSourceLayout_(cleanData, latestName);   // CAP-3: before the date check, which passes a grid with NO dated row
    assertSourceDateMatchesTab_(cleanData, dateObj, latestName);

    // I-6: COMPUTE before the force-delete block too. P-3 moved the source
    // validation ahead of it; the three compute stages still ran AFTER it, so
    // a throw inside calculateMetricsInMemory / calcQcdReport / calcCsrReport
    // (a config-sheet drift, a named range gone) destroyed the date across all
    // five historical sheets and then failed. They read only the source grid,
    // the config sheet, QCDR Output and the csr_* named ranges -- none of the
    // sheets the delete touches -- so their results are order-independent.
    if (!silent) sourceSS.toast("Calculating Core...", "Step 2/7", -1);
    const results = calculateMetricsInMemory(cleanData, configSheet);

    if (!silent) sourceSS.toast("Calculating Extra Reports...", "Step 3/7", -1);
    results.qcdData = calcQcdReport(cleanData, targetSS);
    // F64 (broad-scan 2026-10-14): the CSR engine gets the DAY's legs only --
    // the same grid repairCsrTransfer recomputes from (csrRepairDayRows_, ING-7).
    // It used to see the carry-over strays too, so a repair of a clean import
    // could move the numbers it was meant to reproduce. (PIPE-3 above already
    // proved the majority day is this tab's.)
    const csrDay = csrRepairDayRows_(cleanData);
    results.csrData = calcCsrReport(csrDay.rows, targetSS);

    // P26: capture what the force-delete below ACTUALLY removes, per sheet.
    // The loss guards (guardForceRebuildLoss_ / buildDQE's refuseIfForce_)
    // used to key on the force FLAG alone, and runManualExport always passes
    // force=true -- so a first-time manual import of a legitimately light day
    // logged "rows were already cleared / data may be lost" failures (and the
    // DQE email) for deletions that never happened. A guard now fires only
    // when force AND that sheet's date rows were really deleted.
    // CR-9: CDR Historical joins -- its live reader is cdr-report's Custom
    // Report Builder (Q Path has NO reader, so it stays unguarded).
    const forceDeleted = { qcd: false, csr: false, dqe: false, cdr: false };

    // P-1 (broad-scan 2026-09-17): every write that does NOT depend on the
    // five-sheet delete runs BEFORE it -- the Raw Data staging rewrite and the
    // two output-sheet writes. They used to sit between the delete and the
    // historical writes, so a throw in them (a quota, a widened sheet) left
    // the date GONE from all five sheets with only a failure row to show for
    // it. `force` stands in for the post-delete "exists" flags: a force
    // rebuild always rebuilds DQE + Direct, so Raw Data is always needed.
    const isHistoricalBackfill = silent && specificDateStr;
    const willBuildDQE = !!force || !existsInDQE;
    const willBuildDirect = !!force || !existsInDirect;
    const needsRawDataWrite = !isHistoricalBackfill || willBuildDQE || willBuildDirect;

    if (needsRawDataWrite) {
      if (!silent) sourceSS.toast("Transferring...", "Step 4/7", -1);
      const valueData = cleanData.map(row => row.map(stageRawDataCell_));
      rawDataSheet.clearContents();
      const CHUNK_SIZE = 5000;
      for (let i = 0; i < valueData.length; i += CHUNK_SIZE) {
        const chunk = valueData.slice(i, i + CHUNK_SIZE);
        rawDataSheet.getRange(i + 1, 1, chunk.length, MAX_COLS).setValues(chunk);
      }
      SpreadsheetApp.flush();
    }

    if (!isHistoricalBackfill) {
      if (!silent) sourceSS.toast("Updating Reports...", "Step 5/7", -1);
      updateOutputSheet(outputSheet, results.Agents, dateObj);
      updateQcdrOutputSheet(targetSS, results.qcdData, results.csrData);
      SpreadsheetApp.flush();
    }

    // RB-6 (broad-scan 2026-11-09): the F63 header-order refusal is a
    // delete-INDEPENDENT validation (it reads the computed CSR headers and the
    // history sheet's header row), but it ran inside the write step -- AFTER
    // the force-delete below had removed the date's CSR Transfer rows. A
    // reordered header therefore cost the date its existing rows and then
    // refused to write the new ones. Check first: with a header problem the
    // existing rows are KEPT (no delete, no write) and the failure row says so.
    let csrKeptForHeader = false;
    if (force && existsInCSR && results.csrData) {
      const csrHeaderPre = csrHistoryHeaderProblem_(
        targetSS.getSheetByName("CSR Transfer Historical Data"), results.csrData.headers);
      if (csrHeaderPre) {
        csrKeptForHeader = true;
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: isHistoricalBackfill ? 'bulkBackfill:CSR' : 'processIntegratedHistory:CSR',
            status: 'failure', rows: 0, durationMs: null,
            notes: dateObj.toDateString() + ': ' + csrHeaderPre
              + ' The date\'s EXISTING CSR Transfer rows were kept (nothing was deleted).',
          });
        } catch (eH) { /* best-effort */ }
      }
    }

    // PCC-2 (broad-scan 2026-11-24, scan F36): on the BULK path the replacement
    // rows are QUEUED before anything is deleted (the P-1 rule: every write
    // that does not depend on the delete runs ahead of it). The queue used to
    // run after the force block, so a Pending Archive append that threw left
    // the date gone from all five sheets with nothing queued to replace it.
    // Under force the post-delete "exists" flags are all false except a CSR
    // the RB-6 header check kept, so the same skips are known here.
    let bulkQueued = null;
    if (isHistoricalBackfill) {
      bulkQueued = queueToPendingArchive(targetSS, results, dateObj,
        force ? false : existsInCDR, force ? false : existsInQPath, force ? false : existsInQCD,
        force ? csrKeptForHeader : existsInCSR);
    }

    if (force) {
      forceDeleted.qcd = !!existsInQCD;
      forceDeleted.csr = !!existsInCSR && !csrKeptForHeader;   // RB-6
      forceDeleted.dqe = !!existsInDQE;
      forceDeleted.cdr = !!existsInCDR;   // CR-9
      if (existsInCDR) {
        const obcHD = targetSS.getSheetByName("CDR Historical Data");
        if (obcHD) { deleteHistoricalRowsForDate(obcHD, dateObj, 3); if (histDateCache) histDateCache.cdr.delete(dateKey); }
        existsInCDR = false;
      }
      if (existsInQPath) {
        const salesHD = targetSS.getSheetByName("Q Path Historical Data");
        if (salesHD) { deleteHistoricalRowsForDate(salesHD, dateObj, 3); if (histDateCache) histDateCache.qpath.delete(dateKey); }
        existsInQPath = false;
      }
      if (existsInQCD) {
        const qcdHD = targetSS.getSheetByName("QCD Historical Data");
        if (qcdHD) {
          // WK-1: a date whose existing QCD rows carry NO call (a weekend or
          // holiday: the engine still writes 48 zero rows) loses nothing when
          // it is cleared, so its 48-zero-row rebuild is not a possible loss.
          // An unreadable count (-1) keeps the guard armed.
          if (qcdDateRowsWithCalls_(qcdHD, dateObj) === 0) forceDeleted.qcd = false;
          deleteHistoricalRowsForDate(qcdHD, dateObj, 3); if (histDateCache) histDateCache.qcd.delete(dateKey);
        }
        existsInQCD = false;
      }
      // RB-6: `existsInCSR` stays true when the header check refused, so the
      // write step skips CSR exactly as it does for an already-present date.
      if (existsInCSR && !csrKeptForHeader) {
        const csrHD = targetSS.getSheetByName("CSR Transfer Historical Data");
        if (csrHD) { deleteHistoricalRowsForDate(csrHD, dateObj, 3); if (histDateCache) histDateCache.csr.delete(dateKey); }
        existsInCSR = false;
      }
      if (existsInDQE) {
        const dqeHD = targetSS.getSheetByName("DQE Historical Data");
        if (dqeHD) { deleteHistoricalRowsForDate(dqeHD, dateObj, 2); if (histDateCache) histDateCache.dqe.delete(dateKey); }
        existsInDQE = false;
      }
      // Direct Call History is refresh-in-window (dcWriteSheet_ deletes the
      // date's rows before rewriting), so an explicit delete isn't required for
      // correctness -- just keep the cache flag honest so willBuildDirect fires.
      if (existsInDirect && histDateCache && histDateCache.direct) histDateCache.direct.delete(dateKey);
      existsInDirect = false;
      SpreadsheetApp.flush();
    }

    // (Raw Data + output-sheet writes moved ABOVE the force block -- P-1.
    // Even in bulk-backfill mode Raw Data is written when DQE OR Direct still
    // needs building: buildDQEHistoricalData / buildDirectCallFromRaw_ both
    // read it directly, while CDR / QPath / QCD / CSR flow through Pending
    // Archive. willBuildDirect is its OWN gate: old dates that already have
    // DQE but no Direct rows still need the staging write.)

    let historyReport = [];
    // RB-1: what the bulk branch could NOT rebuild for this date. Its DQE and
    // Direct blocks swallow their own failures so the run continues; without
    // this the caller got a bare "DONE" and reported the date as a success.
    const bulkFailures = [];
    if (!isHistoricalBackfill) {
      if (!silent) sourceSS.toast("Archiving...", "Step 6/7", -1);
      historyReport = processIntegratedHistory(targetSS, outputSheet, results, dateObj, existsInCDR, existsInQPath, existsInQCD, existsInCSR, existsInDQE, rawDataSheet, force, forceDeleted);
    } else {
      // Bulk-archive path: CDR / QPath / QCD / CSR go through Pending
      // Archive for one bulk write at the end. DQE bypasses that path
      // because buildDQEHistoricalData is purpose-built to read Raw Data
      // and write directly to DQE Historical Data + Neon -- we already
      // wrote Raw Data for this date above (needsRawDataWrite) when
      // willBuildDQE was true, so the build has fresh data to consume.
      const queued = bulkQueued;   // PCC-2: queued above, before the force delete
      historyReport.push("- Queued for batch archive");
      // P8 (the S2-2 rule on the BULK path): QCD + CSR are dashboard-read and
      // were force-deleted above, but the bulk path QUEUES rows instead of
      // writing them, so a rebuild-to-zero slipped past the daily-path guards
      // -- the date's rows were already gone with no failure row and no
      // email. Guard at queue time on the same log-only terms (the queued
      // rows are what processBatchArchive will eventually write); the P26
      // forceDeleted gate keeps the signal truthful.
      // RB-4: count the QCD rows that CARRY A CALL -- the engine emits all 48
      // rows whatever the input, so the row count alone could never be zero.
      const queuedQcd = (queued && queued.byType && queued.byType.QCD) || 0;
      guardForceRebuildLoss_(targetSS, 'bulkBackfill:QCD', dateObj,
        force && forceDeleted.qcd, (queued && queued.callRows) ? (queued.callRows.QCD || 0) : queuedQcd, queuedQcd);
      guardForceRebuildLoss_(targetSS, 'bulkBackfill:CSR', dateObj,
        force && forceDeleted.csr, (queued && queued.byType && queued.byType.CSR_TRANSFER) || 0);
      guardForceRebuildLoss_(targetSS, 'bulkBackfill:CDR', dateObj,   // CR-9
        force && forceDeleted.cdr, (queued && queued.byType && queued.byType.CDR) || 0);

      if (willBuildDQE) {
        const dqeHD = targetSS.getSheetByName("DQE Historical Data");
        if (dqeHD) {
          const bulkDQEStart = Date.now();
          try {
            SpreadsheetApp.flush();
            const dqeStartRow = dqeHD.getLastRow();
            // skipNeon: in the bulk REBUILD path we defer the per-date Neon
            // mirror (its JDBC latency is ~1/3 of each date's cost) -- run
            // backfillDQEHistoryUpsert() once after the rebuild to mirror all
            // dates with DO UPDATE. The daily integrated path (and the
            // cdr-report standalone trigger) keep the real-time mirror.
            // M2: `force` gates the throw-on-empty-rebuild guard. The bulk
            // path runs force-mode (processBulkQueue passes force=true) and
            // deletes the date's rows before this build, so a zero-row rebuild
            // is a data-loss failure, not a legitimate rows:0. P26: gated on
            // rows having ACTUALLY been deleted -- a first-time date that
            // rebuilds to zero is a legitimate rows:0, not a loss.
            buildDQEHistoricalData(rawDataSheet, dqeHD,
              { skipNeon: true, expectedDate: dateObj, force: !!(force && forceDeleted.dqe) });
            const dqeEndRow = dqeHD.getLastRow();
            const dqeCount = Math.max(0, dqeEndRow - dqeStartRow);
            if (dqeCount > 0 && histDateCache) histDateCache.dqe.add(dateKey);
            historyReport.push(`- DQE HD: built ${dqeCount} rows`);
            try {
              logPipelineHealthWithFallback_(targetSS, {
                step:       'bulkBackfill:DQE',
                status:     'success',
                rows:       dqeCount,
                durationMs: Date.now() - bulkDQEStart,
                notes:      dateObj.toDateString(),
              });
            } catch (logErr) { /* best-effort */ }
          } catch (dqeErr) {
            // Best-effort: DQE failure for one date doesn't abort the
            // bulk run. The 4 legacy sheets' Pending Archive entries
            // still stand and the next date proceeds.
            const msg = (dqeErr && dqeErr.message) ? dqeErr.message : String(dqeErr);
            console.error('bulkBackfill DQE block failed for ' + dateKey + ': ' + msg);
            historyReport.push(`- DQE HD: FAILED (${msg})`);
            try {
              logPipelineHealthWithFallback_(targetSS, {
                step:       'bulkBackfill:DQE',
                status:     'failure',
                rows:       null,
                durationMs: Date.now() - bulkDQEStart,
                notes:      dateObj.toDateString() + ' | ' + msg,
              });
            } catch (logErr) { /* best-effort */ }
            // RB-1: say it where the next date's success cannot supersede it,
            // and hand it to the caller's report.
            bulkFailures.push('DQE Historical Data was NOT rebuilt'
              + (forceDeleted.dqe ? ' (its existing rows for this date were deleted first)' : '') + ': ' + msg);
            bulkDateFailureRow_(targetSS, 'bulkBackfill:DQE-guard', dateObj, forceDeleted.dqe, msg);
          }
        }
      }

      // Direct Call metrics (Phase 3): build the SHEET per date with the Neon
      // mirror DEFERRED (skipNeon) -- the per-date JDBC latency would dominate a
      // long bulk run, so it's mirrored in one end-pass via
      // backfillDirectCallToNeon() (the DQE skipNeon pattern). Gated on
      // willBuildDirect (cost guard) + fresh Raw Data (needsRawDataWrite was
      // widened to include willBuildDirect, so the date's legs are present even
      // when DQE already existed). Best-effort: a failure for one date never
      // aborts the bulk run.
      if (willBuildDirect && rawDataSheet && typeof buildDirectCallFromRaw_ === 'function') {
        const bulkDirectStart = Date.now();
        try {
          const directConfig = targetSS.getSheetByName("DO NOT EDIT!");
          if (directConfig && rawDataSheet.getLastRow() > 1) {
            const directRaw = rawDataSheet.getDataRange().getDisplayValues();
            // P-4: pass the bulk date so a stray first row can't mislabel the day.
            const dres = buildDirectCallFromRaw_(targetSS, directRaw, directConfig, { skipNeon: true, expectedDate: dateObj });
            if (dres.wrote > 0 && histDateCache && histDateCache.direct) histDateCache.direct.add(dateKey);
            historyReport.push(`- Direct Call HD: built ${dres.wrote} rows (Neon deferred)`);
            try {
              logPipelineHealthWithFallback_(targetSS, {
                step:       'bulkBackfill:Direct',
                status:     'success',
                rows:       dres.wrote,
                durationMs: Date.now() - bulkDirectStart,
                notes:      dateObj.toDateString() + ' | agents=' + dres.meta.agents +
                            ' missedBusy=' + dres.meta.missedBusyTotal + ' (skipNeon)'
                            + directUnrosteredNote_(dres),   // DCA-6: must stay the LAST segment
              });
            } catch (logErr) { /* best-effort */ }
            if (dres.wrote === 0 && (dres.deletedExisting || 0) > 0) {
              // C-5: same rebuild-to-zero loss signature as the daily block.
              try {
                logPipelineHealthWithFallback_(targetSS, {
                  step:       'bulkBackfill:Direct',
                  status:     'failure',
                  rows:       0,
                  durationMs: Date.now() - bulkDirectStart,
                  notes:      dateObj.toDateString() + ' | rebuild wrote 0 rows but DELETED '
                              + dres.deletedExisting + ' existing row(s) -- verify before trusting this date',
                });
              } catch (logErr) { /* best-effort */ }
              // RB-1: same reason as the DQE block -- the row above is the
              // step's LATEST outcome only until the next date succeeds.
              const zmsg = 'the rebuild wrote 0 rows and removed ' + dres.deletedExisting + ' existing row(s)';
              bulkFailures.push('Direct Call History dropped to zero: ' + zmsg);
              bulkDateFailureRow_(targetSS, 'bulkBackfill:Direct-guard', dateObj, true, zmsg);
            }
          }
        } catch (directErr) {
          const dmsg = (directErr && directErr.message) ? directErr.message : String(directErr);
          console.error('bulkBackfill Direct block failed for ' + dateKey + ': ' + dmsg);
          historyReport.push(`- Direct Call HD: FAILED (${dmsg})`);
          try {
            logPipelineHealthWithFallback_(targetSS, {
              step:       'bulkBackfill:Direct',
              status:     'failure',
              rows:       null,
              durationMs: Date.now() - bulkDirectStart,
              notes:      dateObj.toDateString() + ' | ' + dmsg,
            });
          } catch (logErr) { /* best-effort */ }
          bulkFailures.push('Direct Call History was NOT rebuilt: ' + dmsg);   // RB-1
          bulkDateFailureRow_(targetSS, 'bulkBackfill:Direct-guard', dateObj, false, dmsg);
        }
      }
    }

    if (!lastKnown.includes(latestName)) {
      lastKnown.push(latestName);
      // F2: cap the session-dedup list to the most recent entries. This
      // property only feeds the fast "ALREADY PROCESSED" short-circuit
      // above -- the real idempotence is the existsIn* history checks
      // (which return "ALREADY IN HISTORY") -- so trimming costs nothing
      // beyond a slightly slower re-run path for sheets older than the
      // window. Without the cap the array grows one entry per processed
      // sheet forever (dailies AND every bulk-backfill date) and breaches
      // Script Properties' 9KB-per-value limit at ~400 entries, at which
      // point setProperty throws AFTER all writes succeeded -- every
      // subsequent import would be reported as a failure (email + Pipeline
      // Health) despite the data landing. slice(-N) also self-heals an
      // already-oversized property on the first successful run. The
      // try/catch is belt-and-suspenders: a property failure must never
      // convert a successful import into a reported failure.
      const LAST_SHEETS_MAX = 60;   // ~3 months of weekday imports
      try {
        props.setProperty("lastSheets", JSON.stringify(lastKnown.slice(-LAST_SHEETS_MAX)));
      } catch (propErr) {
        console.warn('lastSheets property write failed (non-fatal): '
          + (propErr && propErr.message ? propErr.message : propErr));
      }
    }

    const endTime         = new Date().getTime();
    const durationSeconds = ((endTime - startTime) / 1000).toFixed(1);

    // Pipeline Health: append a success row so the admin can see the
    // ingest ran for $latestName in $durationSeconds. Best-effort.
    let successCountLine = '';
    let countTotal = null;
    if (!isHistoricalBackfill && historyReport.counts) {
      const c = historyReport.counts;
      const neonTag = c.neon === 'ok' ? 'Neon ✓'
                    : c.neon === 'queued' ? 'Neon ⏳ queued'
                    : c.neon === 'unreachable' ? 'Neon ⚠ unreachable'
                    : c.neon === 'error' ? 'Neon ⚠ error'
                    : 'Neon ?';
      successCountLine = `CDR: +${c.cdr} | QPath: +${c.qpath} | QCD: +${c.qcd} | CSR: +${c.csr} | DQE: +${c.dqe} | ${neonTag}`;
      countTotal = (Number(c.cdr) || 0) + (Number(c.qpath) || 0)
                 + (Number(c.qcd) || 0) + (Number(c.csr) || 0)
                 + (Number(c.dqe) || 0);
    }
    try {
      logPipelineHealthWithFallback_(pipelineTargetSS, {
        step:       'autoImport',
        status:     'success',
        rows:       countTotal,
        durationMs: endTime - startTime,
        // S6: the deployed-build stamp rides the success note (buildStamp.js;
        // "unstamped" = the last push bypassed scripts/deploy.sh's CI gates).
        notes:      latestName + (successCountLine ? ' | ' + successCountLine : '')
                  + (bulkFailures.length ? ' | PARTIAL: ' + bulkFailures.join('; ') : '')   // RB-1
                  + (typeof PROJECT_BUILD_STAMP_ !== 'undefined'
                      ? ' | build: ' + PROJECT_BUILD_STAMP_ : ''),
      });
    } catch (logErr) { /* best-effort */ }

    if (!isHistoricalBackfill && historyReport.counts) {
      if (!silent) sourceSS.toast(successCountLine, `✅ Done in ${durationSeconds}s`, 8);
      return `DONE: ${durationSeconds}s | ${successCountLine}`;
    }
    // RB-1: a bulk date whose DQE / Direct rebuild failed is not "DONE".
    if (bulkFailures.length) return `PARTIAL: ${durationSeconds}s | ` + bulkFailures.join(' | ');
    if (!silent) sourceSS.toast(`Finished in ${durationSeconds}s`, "✅ Step 7/7 — Complete", 6);
    return `DONE: ${durationSeconds}s`;

  } catch (e) {
    console.error(e);
    // Pipeline Health entry first (cheap; happens on the target SS)
    // so admins see the failure in the dashboard's Alerts modal even
    // if the email path also fails. Best-effort.
    try {
      logPipelineHealthWithFallback_(pipelineTargetSS, {
        step:       'autoImport',
        status:     'failure',
        rows:       null,
        durationMs: new Date().getTime() - startTime,
        notes:      (specificDateStr || 'latest')
                    + ' | ' + ((e && e.message) ? e.message : String(e)),
      });
    } catch (logErr) { /* best-effort */ }

    // Email-on-failure so a trigger-context crash (onChange has no
    // UI, getUi().alert is invisible) doesn't go unnoticed and the
    // dashboard isn't left silently serving stale data. Best-effort:
    // any failure in the notify path is itself swallowed so it can't
    // mask the underlying error.
    // PIPE-1 (broad-scan 2026-10-01): the pending-import loop retries a failing
    // date on later runs; only its FIRST failure emails (`noFailureEmail` on the
    // retries). The Pipeline Health row above is written every time.
    if (!(opts && opts.noFailureEmail)) {
      try {
        notifyImportFailure_({
          context:       specificDateStr || 'latest',
          force:         !!force,
          silent:        !!silent,
          err:           e,
        });
      } catch (notifyErr) {
        console.error('notifyImportFailure_ itself failed: ' + (notifyErr && notifyErr.message ? notifyErr.message : notifyErr));
      }
    }
    if (silent) { throw e; }
    else {
      // RB-3: `noAlert` callers (the pending-import loop, Make a date whole)
      // report the returned "ERROR: ..." themselves -- no second dialog.
      if (!noAlert) {
        try {
          SpreadsheetApp.getUi().alert("❌ Process Failed", e.message, SpreadsheetApp.getUi().ButtonSet.OK);
        } catch (uiErr) {
          // No UI in trigger context -- the email notification above
          // is the durable signal.
        }
      }
      // F-55: return an explicit outcome instead of falling off the end --
      // runManualExport's switch previously showed the operator
      // "⚠️ Unexpected Result: undefined" right after the failure alert.
      return "ERROR: " + ((e && e.message) ? e.message : String(e));
    }
  }
}

/**
 * Emails NEON_WRITE_CONFIG.alertEmail when processNewImport throws,
 * including trigger-context (onChange) crashes where getUi() is a
 * no-op. NEON_WRITE_CONFIG comes from neonWrite.js -- same Apps
 * Script project, shared global scope. Swallow any mail failure so
 * the caller's error stays the visible one.
 */
function notifyImportFailure_(ctx) {
  ctx = ctx || {};
  const to = (typeof NEON_WRITE_CONFIG !== 'undefined' && NEON_WRITE_CONFIG.alertEmail)
    ? NEON_WRITE_CONFIG.alertEmail
    : null;
  if (!to) return;
  const err = ctx.err || {};
  const msg = (err && err.message) ? err.message : String(err);
  const stack = (err && err.stack) ? err.stack : '(no stack)';
  const subject = '[CDR Import] Daily import failed: ' + (ctx.context || 'latest');
  const body =
      'processNewImport threw while ingesting CDR data.\n\n'
    + 'Context: ' + (ctx.context || 'latest') + '\n'
    + 'force:   ' + ctx.force   + '\n'
    + 'silent:  ' + ctx.silent  + '\n'
    + 'Time:    ' + new Date()  + '\n\n'
    + 'Error: ' + msg + '\n\n'
    + 'Stack:\n' + stack + '\n\n'
    + 'The dashboard will keep serving the previous day\'s data until '
    + 'the next successful import. Investigate via the source spreadsheet\'s '
    + 'execution log.';
  MailApp.sendEmail(to, subject, body);
}

/**
 * Emails NEON_WRITE_CONFIG.alertEmail when the integrated DQE build
 * block fails inside processIntegratedHistory on the DAILY path. That
 * block is best-effort (a DQE failure must never abort the 4 legacy
 * sheet writes), which means the outer `autoImport` row still logs
 * `success` -- so without this email a failed daily DQE rebuild is only
 * visible in the Pipeline Health `:DQE failure` row or the dashboard's
 * 36h staleness banner. This closes that observability gap. Best-effort:
 * any mail failure is swallowed so it can't mask the underlying DQE
 * error. Intentionally NOT called from the bulk-backfill path, which
 * would email once per failed date and spam an admin-initiated run.
 */
function notifyDqeBuildFailure_(dateStr, errMsg) {
  const to = (typeof NEON_WRITE_CONFIG !== 'undefined' && NEON_WRITE_CONFIG.alertEmail)
    ? NEON_WRITE_CONFIG.alertEmail
    : null;
  if (!to) return;
  try {
    MailApp.sendEmail(
      to,
      '[CDR Import] DQE rebuild failed for ' + dateStr,
      'The integrated DQE Historical Data build failed during the daily '
      + 'import for ' + dateStr + '.\n\n'
      + 'The CDR / Q Path / QCD / CSR sheet writes for this date still '
      + 'succeeded, so the outer import is logged as success -- but DQE '
      + 'Historical Data was NOT refreshed for this date. The dashboard '
      + 'will keep serving the previous DQE day until a successful '
      + 'rebuild (the cdr-report runDailyDQEBuild_ safety-net trigger, '
      + 'or a forced re-import of this date).\n\n'
      + 'Error: ' + errMsg + '\n\nTime: ' + new Date()
    );
  } catch (mailErr) {
    try {
      console.error('notifyDqeBuildFailure_ mail failed: '
        + (mailErr && mailErr.message ? mailErr.message : mailErr));
    } catch (e2) {}
  }
}

/**
 * Appends a row to the Pipeline Health sheet in the target
 * spreadsheet (created by the Department Dashboard's setup()). The
 * `ss` arg may be null on early failures before the target was
 * opened -- in that case we try to open it ourselves so the failure
 * still surfaces. Best-effort: any logging failure is swallowed so
 * pipeline-health telemetry can never block the pipeline.
 *
 * Schema (Timestamp, Step, Status, Rows, Duration (ms), Notes) is
 * owned by the dashboard's Config.gs PIPELINE_HEALTH_HEADERS; if
 * that changes, update the column order here in lockstep.
 */
function logPipelineHealthWithFallback_(ss, event) {
  try {
    let target = ss;
    if (!target) {
      try { target = SpreadsheetApp.openById(getTargetSsId_()); } catch (openErr) { return; }
    }
    const sheet = target.getSheetByName('Pipeline Health');
    if (!sheet) return;
    sheet.appendRow([
      new Date(),
      event && event.step       ? String(event.step)   : '',
      event && event.status     ? String(event.status) : '',
      event && event.rows       != null ? event.rows       : '',
      event && event.durationMs != null ? event.durationMs : '',
      event && event.notes      ? String(event.notes)  : '',
    ]);
  } catch (e) {
    try { console.error('logPipelineHealthWithFallback_ failed: ' + (e && e.message ? e.message : e)); } catch (e2) {}
  }
}

/**
 * Data-loss guard convention (M2 generalized). A FORCE re-import DELETES a
 * date's rows for EVERY historical sheet before rebuilding. If the rebuild then
 * produces ZERO rows for a sheet, that date's data for it is GONE -- silently,
 * with no telemetry row (the `if (count > 0)` write blocks have no else). This
 * SURFACES that loss: on a force rebuild that wrote nothing, log a `<step>`
 * FAILURE Pipeline Health row, which the System Health "Recent pipeline step
 * failures" signal + the Alerts Pipeline Health panel both catch. Best-effort +
 * NEVER throws, so the already-written sheets stand and the import completes --
 * unlike the DQE block, which uses the STRONGER M2 throw (buildDQE's
 * refuseIfForce_) because DQE is the authoritative dashboard source and also
 * emails. A NON-force empty rebuild is a legitimate no-op and is NOT flagged.
 * The rule for any force-path writer: a force rebuild that produces fewer rows
 * than it deleted must be SURFACED, never silently returned.
 *
 * RB-4 (broad-scan 2026-11-09): `wroteCount` is the rows that CARRY DATA, which
 * for QCD is not the rows written -- calcQcdReport emits a numeric value in all
 * 48 output rows whatever the input, so "wrote zero rows" could never happen
 * and this guard was structurally silent for the one sheet it was documented
 * to protect. QCD callers pass the count of rows with any call (qcdRowsWithCalls_)
 * and, as `emptyRowsWritten`, how many all-zero rows went to the sheet, so the
 * note says what is actually there.
 */
function guardForceRebuildLoss_(targetSS, step, dateObj, force, wroteCount, emptyRowsWritten) {
  if (!force || wroteCount > 0) return;
  try {
    logPipelineHealthWithFallback_(targetSS, {
      step:       step,
      status:     'failure',
      rows:       0,
      durationMs: null,
      notes:      (dateObj && dateObj.toDateString ? dateObj.toDateString() : '')
                + (emptyRowsWritten > 0
                    ? ' | FORCE rebuild wrote ' + emptyRowsWritten + ' row(s) but NONE carries a call, AFTER the date was cleared -- that '
                    : ' | FORCE rebuild produced 0 rows AFTER the date was cleared -- that ')
                + 'date\'s ' + step + ' data may be lost. Re-check Raw Data and re-import.',
    });
  } catch (logErr) { /* best-effort */ }
}

/**
 * RB-4: PURE. How many QCD rows carry a call -- total, answered or abandoned
 * above zero at the given 0-based positions (5,6,7 in a history-shaped row,
 * 6,7,8 in a Pending Archive row).
 */
function qcdRowsWithCalls_(rows, totalIdx) {
  var n = 0;
  (rows || []).forEach(function (r) {
    if ((Number(r[totalIdx]) || 0) + (Number(r[totalIdx + 1]) || 0) + (Number(r[totalIdx + 2]) || 0) > 0) n++;
  });
  return n;
}

/**
 * WK-1: how many of a date's rows ALREADY in QCD Historical Data carry a call
 * (cols F..H, the qcdRowsWithCalls_ rule), read before a force re-import
 * clears them. Reads the date column (C) the same way the delete matches it,
 * then only the matching rows' span. Returns -1 when the read fails, so a
 * caller keeps its loss guard armed.
 */
function qcdDateRowsWithCalls_(sheet, dateObj) {
  try {
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return 0;
    const tz = historySheetTz_(sheet);
    const targetKey = historyDateKey_(dateObj, tz);
    const dates = sheet.getRange(2, 3, lastRow - 1, 1).getDisplayValues();
    let first = -1, last = -1;
    for (let i = 0; i < dates.length; i++) {
      if (historyCellIso_(dates[i][0], tz) === targetKey) { if (first < 0) first = i; last = i; }
    }
    if (first < 0) return 0;
    const span = sheet.getRange(first + 2, 6, last - first + 1, 3).getValues();
    const rows = [];
    for (let k = 0; k < span.length; k++) {
      if (historyCellIso_(dates[first + k][0], tz) === targetKey) rows.push(span[k]);
    }
    return qcdRowsWithCalls_(rows, 0);
  } catch (e) {
    console.log('qcdDateRowsWithCalls_: ' + (e && e.message ? e.message : e) + ' -- keeping the QCD loss guard armed.');
    return -1;
  }
}

// ─────────────────────────────────────────────
//  Pending Archive: Queue
// ─────────────────────────────────────────────

function queueToPendingArchive(targetSS, results, dateObj, skipCDR, skipQPath, skipQCD, skipCSR) {
  let pendingSheet = targetSS.getSheetByName("Pending Archive");

  if (!pendingSheet) {
    pendingSheet = targetSS.insertSheet("Pending Archive");
    pendingSheet.getRange("A1:AH1").setValues([[
      "Date", "Type", "AgentName", "Month", "Week", "Dept",
      "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W",
      "SalesPath", "Total", "VM", "NonVM", "Opt1", "NonOpt1", "Pct"
    ]]);
    SpreadsheetApp.flush();
  }

  // Store date as ISO string to prevent Date object formatting bleed
  // into adjacent numeric columns when Sheets reads the data back
  const dateStr  = Utilities.formatDate(dateObj, targetSS.getSpreadsheetTimeZone(), "yyyy-MM-dd");
  const monthStr = getMonthYearStr(dateObj);
  const weekStr  = getWeekOfMonthStr(dateObj);

  // P-7: track already-queued (date, type) rows BY ROW NUMBER. The old
  // Set-only check made a queued type WIN over the fresh recompute: after a
  // failed batch archive left Pending Archive populated and the operator
  // re-ran the bulk rebuild against corrected source data, the STALE queued
  // rows -- not the fresh recompute -- were what processBatchArchive
  // eventually wrote to history + mirrored to Neon. Now a type this run
  // produced fresh rows for REPLACES its queued rows (deleted bottom-up
  // below); a type with no fresh rows keeps its queued rows (never delete
  // without a replacement -- the force-path guard convention).
  // Uses parsePendingDate to handle both legacy Date objects and new ISO strings.
  const queuedRowsByType = {};   // type -> [1-based sheet row numbers] for this date
  const lastPendingRow = pendingSheet.getLastRow();
  if (lastPendingRow > 1) {
    const existingMeta = pendingSheet.getRange(2, 1, lastPendingRow - 1, 2).getValues();
    const targetStr    = dateObj.toDateString();
    existingMeta.forEach((row, idx) => {
      const d    = row[0];
      const type = String(row[1]);
      const dStr = parsePendingDate(d).toDateString();
      if (dStr === targetStr) {
        (queuedRowsByType[type] = queuedRowsByType[type] || []).push(idx + 2);
      }
    });
  }

  const rowsToAdd = [];
  const producedTypes = [];
  const typeCounts = {};   // P8: per-type queued-row counts for the bulk-path loss guards
  let blockStartLen = 0;
  const markProduced = function (type) {
    typeCounts[type] = rowsToAdd.length - blockStartLen;
    if (rowsToAdd.length > blockStartLen) producedTypes.push(type);
    blockStartLen = rowsToAdd.length;
  };

  // 1. Add CDR
  if (!skipCDR && results.Agents) {
    results.Agents.Names.forEach((name, i) => {
      const dept = results.NameToDept[name] || "Unassigned";
      rowsToAdd.push([
        dateStr, "CDR", name, monthStr, weekStr, dept,
        results.Agents.CDE[i][0], results.Agents.CDE[i][1], results.Agents.CDE[i][2],
        results.Agents.FGH[i][0], results.Agents.FGH[i][1], results.Agents.FGH[i][2],
        results.Agents.IJK[i][0], results.Agents.IJK[i][1], results.Agents.IJK[i][2],
        results.Agents.LM[i][0],  results.Agents.LM[i][1],
        results.Agents.NOP[i][0], results.Agents.NOP[i][1], results.Agents.NOP[i][2],
        results.Agents.QR[i][0],  results.Agents.QR[i][1],
        results.Agents.ST[i][0],  results.Agents.ST[i][1],
        results.Agents.UVW[i][0], results.Agents.UVW[i][1], results.Agents.UVW[i][2],
        "", "", "", "", "", "", ""
      ]);
    });
  }

  markProduced("CDR");

  // 2. Add QPATH
  if (!skipQPath) {
    if (results.SalesStats && results.SalesStats.total > 0) {
      const pct          = results.SalesStats.nonOpt1 / results.SalesStats.total;
      const pObj         = results.SalesStats.paths;
      const salesPathStr = Object.keys(pObj).sort().map(k => {
        const c = pObj[k];
        return c > 1 ? `${k} [${c}]` : k;
      }).join(" | ");
      rowsToAdd.push([
        dateStr, "QPATH", "Sales", monthStr, weekStr, "",
        "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
        salesPathStr, results.SalesStats.total, results.SalesStats.vm,
        results.SalesStats.nonVm, results.SalesStats.opt1, results.SalesStats.nonOpt1, pct
      ]);
    }
    if (results.DeptPaths) {
      results.DeptPaths.forEach(dp => {
        if (dp.dept !== "Sales") {
          rowsToAdd.push([
            dateStr, "QPATH", dp.dept, monthStr, weekStr, "",
            "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
            dp.path, "", "", "", "", "", ""
          ]);
        }
      });
    }
  }

  markProduced("QPATH");

  // 3. Add QCD
  if (!skipQCD && results.qcdData) {
    const out = results.qcdData.output;
    const lab = results.qcdData.labels;
    out.forEach((row, i) => {
      const c = row[0], d = row[1], e = row[2], f = row[3], g = row[4];
      if (c === "" && d === "" && e === "" && f === "" && g === "") return;
      rowsToAdd.push([
        dateStr, "QCD", lab[i][0], monthStr, weekStr, lab[i][1],
        c, d, e, f, g, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
        "", "", "", "", "", "", ""
      ]);
    });
  }

  markProduced("QCD");
  // RB-4: of those, how many carry a call (the bulk QCD loss guard's count).
  const qcdCallRows = qcdRowsWithCalls_(rowsToAdd.filter(function (r) { return r[1] === "QCD"; }), 6);

  // 4. Add CSR_TRANSFER
  // F63: the bulk path writes these rows positionally too (processBatchArchive),
  // so refuse to QUEUE them against a reordered history header -- this is the
  // last point that knows QCDR Output's order.
  const csrBulkHeaderProblem = (!skipCSR && results.csrData)
    ? csrHistoryHeaderProblem_(targetSS.getSheetByName("CSR Transfer Historical Data"), results.csrData.headers) : '';
  if (csrBulkHeaderProblem) {
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'bulkBackfill:CSR', status: 'failure', rows: 0, durationMs: null,
        notes: dateObj.toDateString() + ': ' + csrBulkHeaderProblem,
      });
    } catch (eH) { /* best-effort */ }
  }
  if (!skipCSR && results.csrData && !csrBulkHeaderProblem) {
    const ag = results.csrData.agents;
    const tc = results.csrData.totalCalls;
    const qu = results.csrData.queues;
    ag.forEach((row, i) => {
      const agent = String(row[0]).trim();
      if (!agent) return;
      const tCall = tc[i][0];
      const qArr  = qu[i];
      rowsToAdd.push([
        dateStr, "CSR_TRANSFER", agent, monthStr, weekStr, "",
        tCall, qArr[0], qArr[1], qArr[2], qArr[3], qArr[4], qArr[5], qArr[6], qArr[7], qArr[8], qArr[9], qArr[10], "", "", "", "", "", "", "", "", "",
        "", "", "", "", "", "", ""
      ]);
    });
  }

  markProduced("CSR_TRANSFER");

  // PCC-2 (scan F36): APPEND the fresh rows first, THEN delete the stale ones.
  // After an earlier run already force-deleted the date, its queued rows are
  // the only copy left, so deleting them before the append meant a failed
  // append lost them -- against P-7's own "never delete without a
  // replacement". The stale rows all sit at or above lastPendingRow and the
  // new ones below it, so the bottom-up delete still hits the right rows.
  if (rowsToAdd.length > 0) {
    const nextRow = pendingSheet.getLastRow() + 1;
    // BRS-7: these cells are reused run after run, and a cell keeps the number
    // format its LAST occupant was coerced into (a QCD "H:MM:SS" wait becomes
    // a duration cell; the next run puts a CSR queue count there). Reset the
    // exact write range first, so every queue write lands on cells that
    // behave like a new sheet's.
    const queueRange = pendingSheet.getRange(nextRow, 1, rowsToAdd.length, 34);
    queueRange.clearFormat();
    queueRange.setValues(rowsToAdd);
  }

  // P-7: fresh rows replace their type's stale queued rows for this date.
  // Delete bottom-up so earlier deletions don't shift later row numbers.
  const staleRows = [];
  producedTypes.forEach(function (t) {
    (queuedRowsByType[t] || []).forEach(function (rn) { staleRows.push(rn); });
  });
  if (staleRows.length) {
    staleRows.sort(function (a, b) { return b - a; })
             .forEach(function (rn) { pendingSheet.deleteRow(rn); });
    console.log('queueToPendingArchive: replaced ' + staleRows.length
      + ' stale queued row(s) for ' + dateStr + ' [' + producedTypes.join(', ') + '].');
  }
  // P8: counts by type ('CDR' / 'QPATH' / 'QCD' / 'CSR_TRANSFER') so the
  // bulk caller's loss guards can see a rebuild-to-zero at queue time.
  return { queued: rowsToAdd.length, byType: typeCounts, callRows: { QCD: qcdCallRows } };
}

// -------------------------------------------------------------------------
// PENDING ARCHIVE FUNCTIONS
// -------------------------------------------------------------------------

/**
 * Broad-scan 2026-09-23 follow-on to ING-3: the DAILY inline CDR / QCD mirror
 * logged a Pipeline Health row only when it THREW (L7); a Neon-unreachable
 * SKIP reached the console alone, so the admin found the gap only through the
 * coverage check (#35). The skip now logs under the same failure-only step as
 * the throw. Silent with no NEON_HOST (R8-A2). Best-effort.
 */
function dailyMirrorSkipRow_(targetSS, step, dateObj, skipped) {
  try {
    if (!PropertiesService.getScriptProperties().getProperty('NEON_HOST')) return;
    logPipelineHealthWithFallback_(targetSS, {
      step:       step,
      status:     'failure',
      rows:       null,
      durationMs: null,
      notes:      (dateObj && dateObj.toDateString ? dateObj.toDateString() : String(dateObj))
                + ' | inline Neon mirror SKIPPED -- Neon unreachable (' + skipped + ' rows); the sheet '
                + 'rows are written, re-mirror this date (Operator State #35 / #56)',
    });
  } catch (e) { console.log('dailyMirrorSkipRow_: could not log (' + (e && e.message || e) + ')'); }
}

/**
 * ING-3 (broad-scan 2026-09-23): the bulk archive's CDR / QCD Neon mirror
 * gap as a FAILURE-ONLY Pipeline Health row (`processBatchArchive:CDR:neon` /
 * `:QCD:neon`, INV-44). A skip used to reach only the console, so the admin
 * learned about the missing Neon dates from the coverage check (#35) if it
 * was ever run -- the daily path's L7 rows had closed this for the daily
 * mirror only. The notes name the date span to re-mirror. An install with no
 * NEON_HOST stays silent (nothing to mirror to -- the R8-A2 rule). Best-effort.
 */
function bulkArchiveMirrorGap_(targetSS, type, dates, reason) {
  try {
    if (!PropertiesService.getScriptProperties().getProperty('NEON_HOST')) return;
    var tz = Session.getScriptTimeZone();
    var isos = [];
    (dates || []).forEach(function (d) {
      var iso = (d instanceof Date) ? Utilities.formatDate(d, tz, 'yyyy-MM-dd') : String(d || '').slice(0, 10);
      if (iso && isos.indexOf(iso) === -1) isos.push(iso);
    });
    isos.sort();
    logPipelineHealthWithFallback_(targetSS, {
      step:       'processBatchArchive:' + type + ':neon',
      status:     'failure',
      rows:       null,
      durationMs: null,
      notes:      (isos.length ? isos[0] + (isos.length > 1 ? '..' + isos[isos.length - 1] : '') : '(no dates)')
                + ' (' + isos.length + ' date(s)) | bulk ' + type + ' Neon mirror: ' + reason
                + ' -- the sheet rows are written; re-mirror these dates (Operator State #35 / #56)',
    });
  } catch (e) { console.log('bulkArchiveMirrorGap_: could not log (' + (e && e.message || e) + ')'); }
}

/**
 * RB-5 (broad-scan 2026-11-09): PURE. The ISO dates a batch holds that the
 * dedup DROPPED -- dates an earlier, interrupted archive already appended.
 * Keyed exactly as dedupeAlreadyArchived_ keys them (sheet TZ).
 */
function bulkArchiveResumedDates_(batch, kept, tz) {
  const key = function (d) {
    return (d && typeof d.getTime === 'function') ? historyDateKey_(d, tz) : historyCellIso_(d, tz);
  };
  const keptSet = {};
  (kept || []).forEach(function (r) { const k = key(r[2]); if (k) keptSet[k] = true; });
  const out = {};
  (batch || []).forEach(function (r) { const k = key(r[2]); if (k && !keptSet[k]) out[k] = true; });
  return Object.keys(out).sort();
}

/**
 * RB-5: mirror the RESUMED dates' CDR / QCD rows to Neon from the history
 * sheet. Both inline mirrors below are gated on the post-dedup row list, and
 * a re-run after a partial archive (the audit log's own advice: "re-run
 * processBatchArchive to finish") dedups away every date the first run
 * appended -- so those dates were never mirrored by either run, with no gap
 * row. The sheet already holds them, so this re-derives each date from the
 * sheet (NeonMirror.js's mirrorCdrForDate_ / mirrorQcdForDate_: an
 * authoritative per-date replace) rather than trusting the queued rows, which
 * a Manual Export between the two runs could have made stale. Best-effort and
 * never throws: an unreachable Neon or a mirror error logs the same
 * failure-only gap row the inline mirrors use. Returns the dates it mirrored.
 */
function bulkArchiveMirrorResumed_(targetSS, type, batch, kept) {
  const done = [];
  try {
    if (!batch || !batch.length || batch.length === (kept ? kept.length : 0)) return done;
    if (!PropertiesService.getScriptProperties().getProperty('NEON_HOST')) return done;   // R8-A2
    const fn = type === 'CDR'
      ? (typeof mirrorCdrForDate_ === 'function' ? mirrorCdrForDate_ : null)
      : (typeof mirrorQcdForDate_ === 'function' ? mirrorQcdForDate_ : null);
    if (!fn) return done;
    const isos = bulkArchiveResumedDates_(batch, kept, historySheetTz_(targetSS));
    const failed = [];
    let reason = '';
    isos.forEach(function (iso) {
      if (reason === 'unreachable') { failed.push(iso); return; }   // one probe is enough
      try {
        const res = fn(targetSS, iso);
        if (res && res.unreachable) { reason = 'unreachable'; failed.push(iso); }
        else done.push(iso);
      } catch (e) {
        failed.push(iso);
        if (!reason) reason = 'mirror error: ' + (e && e.message ? e.message : e);
      }
    });
    if (failed.length) {
      bulkArchiveMirrorGap_(targetSS, type, failed,
        (reason === 'unreachable' ? 'Neon unreachable' : reason) + ' (dates a resumed archive found already in history)');
    }
    if (isos.length) {
      console.log('processBatchArchive: ' + type + ' -- ' + done.length + ' of ' + isos.length
        + ' already-archived date(s) re-mirrored from the sheet (resume).');
    }
  } catch (e) {
    console.warn('bulkArchiveMirrorResumed_ (' + type + ') failed: ' + (e && e.message ? e.message : e));
  }
  return done;
}

function processBatchArchive(silent = false, callerHoldsLock = false, opts = null) {
  // FWO-1: "Finish what is owed" runs this from a trigger, where getUi()
  // throws -- resolve it best-effort (the ING-4 rule in processNewImport).
  let ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (uiErr) { ui = null; }
  const archiveT0 = Date.now();
  // F-17: the standalone menu path ("Process Batch Archive") writes the four
  // history sheets, so it must hold the same script lock as the import
  // paths. LockService locks are NOT reentrant -- processBulkQueue already
  // holds it and passes callerHoldsLock=true.
  let archiveLock = null;
  if (!callerHoldsLock) {
    archiveLock = LockService.getScriptLock();
    if (!archiveLock.tryLock(15000)) {
      if (!silent && ui) ui.alert("⚠️ Busy", "Another import is running. Try again in a moment.", ui.ButtonSet.OK);
      return { cdrCount: 0, qpathCount: 0, qcdCount: 0, csrCount: 0, skippedBusy: true };
    }
  }
  try {
  const targetSS     = SpreadsheetApp.openById(getTargetSsId_());
  const pendingSheet = targetSS.getSheetByName("Pending Archive");

  if (!pendingSheet || pendingSheet.getLastRow() <= 1) {
    if (!silent && ui) ui.alert("No Pending Data", "Pending Archive sheet is empty.", ui.ButtonSet.OK);
    return { cdrCount: 0, qpathCount: 0, qcdCount: 0, csrCount: 0 };
  }

  const obcHD   = targetSS.getSheetByName("CDR Historical Data");
  const salesHD = targetSS.getSheetByName("Q Path Historical Data");
  const qcdHD   = targetSS.getSheetByName("QCD Historical Data");
  const csrHD   = targetSS.getSheetByName("CSR Transfer Historical Data");

  const totalPendingRows = pendingSheet.getLastRow() - 1;
  if (!silent) SpreadsheetApp.getActiveSpreadsheet().toast(`Processing ${totalPendingRows} pending rows...`, "Batch Archive", -1);

  const dataRange      = pendingSheet.getRange(2, 1, totalPendingRows, 34);
  const pendingData    = dataRange.getValues();
  const pendingDisplay = dataRange.getDisplayValues();
  const pendingTz      = targetSS.getSpreadsheetTimeZone();   // AA-1: the wait cells' Date form

  const cdrBatch      = [];
  const qPathBatch    = [];
  const qcdBatch      = [];
  const csrTransBatch = [];

  pendingData.forEach((row, index) => {
    const type    = row[1];
    const dispRow = pendingDisplay[index];
    // BA-1 (owner report 2026-12-04): the Month / Week cells are rebuilt from
    // the row's DATE, exactly as the daily path writes them, never read back.
    // Sheets coerces the queued "September, 26" text to a Date in Pending
    // Archive, so getValues() handed the QCD mirror a Date whose String() form
    // ("Sat Sep 26 2026 00:00:00 GMT-0500 ...") overflowed qcd_history's
    // varchar(20) month_year -- "value too long for type character
    // varying(20)" failed the whole bulk QCD mirror -- and the history sheets
    // got a Date where the daily path writes the text.
    const pDate   = parsePendingDate(row[0]);
    row[3] = getMonthYearStr(pDate);
    row[4] = getWeekOfMonthStr(pDate);
    // BRS-7: every COUNT comes from the STORED value, never the display. A
    // reused cell keeps its old number format (see queueToPendingArchive), and
    // under a leftover duration / date / percent / thousands format the
    // display of a plain count is "120:00:00", "1/4/1900", "500%" or "1,234"
    // -- none of which Number() reads, so `Number(display) || 0` archived the
    // count as 0 and a CSR agent's transfers (and Transfer %) came out short
    // with no error anywhere. AA-1 was the same fault on the QCD wait columns.
    const cnt = function (i) { return pendingCount_(row[i], dispRow[i], pendingTz); };

    if (type === "CDR") {
      cdrBatch.push([
        row[3], row[4], parsePendingDate(row[0]), row[5], row[2],
        cnt(6),  cnt(7),  cnt(8),                                               // CDE
        row[9],  row[10], row[11],                                              // FGH (Text)
        cnt(12), cnt(13), cnt(14),                                              // IJK
        cnt(15), cnt(16),                                                       // LM
        row[17], row[18], row[19],                                              // NOP (Text)
        cnt(20), cnt(21),                                                       // QR
        // ST (Durations) via the DISPLAY grid (F-7 / INV-02): the queued
        // "H:MM:SS" strings coerce to duration values in Pending Archive, so
        // getValues() returns 1899-epoch Dates -- writing those back is
        // type-inconsistent with the daily path, and String(Date) is what
        // poisoned the Neon mirror's normalizeDuration.
        dispRow[22], dispRow[23],
        row[24], row[25], row[26]                                               // UVW (Text)
      ]);
    } else if (type === "QPATH") {
      qPathBatch.push([
        row[3], row[4], parsePendingDate(row[0]), row[2], row[27],
        cnt(28), cnt(29), cnt(30),
        cnt(31), cnt(32), pendingNumber_(row[33], dispRow[33], pendingTz) || ""
      ]);
    } else if (type === "QCD") {
      const total   = cnt(6);
      const ans     = cnt(7);
      const abnd    = cnt(8);
      const abndPct = total > 0 ? (abnd / total) : 0;
      const viol    = qcdViolationFlag_(total, abnd);   // QO-2: 4.00% or more
      qcdBatch.push([
        row[3], row[4], parsePendingDate(row[0]), row[2], row[5],
        total, ans, abnd,
        // Wait times (F-7 / INV-02, AA-1): never String() a 1899-epoch Date
        // (F-7: that is what reached Neon), and never trust the DISPLAY either.
        // Avg Answer is queued as the engine's DAY FRACTION, not "H:MM:SS"
        // text, and Pending Archive is cleared with clearContent, which keeps
        // every cell's old number format -- so its display could read "0" and
        // the date's Avg Answer was lost (owner report 2026-12-10: re-imported
        // dates had no Avg Answer on the Overview chart). Both columns are
        // rebuilt from the STORED value, in the form the daily path writes:
        // Longest Wait as "H:MM:SS" text, Avg Answer as the day fraction.
        pendingWaitText_(row[9], dispRow[9], pendingTz),
        pendingDayFraction_(row[10], dispRow[10], pendingTz),
        abndPct, viol
      ]);
    } else if (type === "CSR_TRANSFER") {
      const totalCalls = cnt(6);
      let transferred  = 0;
      const qCounts    = [];
      for (let i = 7; i <= 17; i++) {
        const count = cnt(i);
        transferred += count;
        qCounts.push(count);
      }
      const transPct = totalCalls > 0 ? (transferred / totalCalls) : 0;
      csrTransBatch.push([
        row[3], row[4], parsePendingDate(row[0]), row[2], transPct, totalCalls, transferred, ...qCounts
      ]);
    }
  });

  // Idempotent append: drop any batch rows whose date is already present
  // in the target history sheet. Normally a no-op -- queueToPendingArchive
  // gates on the per-sheet existence flags, so already-archived dates are
  // never queued. It only fires as a recovery: if a prior run wrote some
  // sheets and then threw (leaving Pending Archive un-cleared), a re-run
  // skips the sheets that already have the date and appends only the ones
  // that didn't, instead of blindly duplicating. Each sheet's setValues is
  // atomic, so a date is all-or-nothing per sheet -- date-level dedup is
  // sufficient.
  const cdrRows   = dedupeAlreadyArchived_(targetSS, cdrBatch,      "CDR Historical Data");
  const qPathRows = dedupeAlreadyArchived_(targetSS, qPathBatch,    "Q Path Historical Data");
  const qcdRows   = dedupeAlreadyArchived_(targetSS, qcdBatch,      "QCD Historical Data");
  const csrRows   = dedupeAlreadyArchived_(targetSS, csrTransBatch, "CSR Transfer Historical Data");

  // The four historical sheets live on separate tabs -- Apps Script has
  // no cross-sheet transaction, so we can't make all four appends atomic.
  // What we CAN do is fail loudly if a write throws partway: record the
  // partial-archive state to the audit log and re-throw BEFORE the
  // Pending Archive clear below runs. Combined with the idempotent
  // dedup above, a re-run after a partial failure is safe.
  try {
    // PIPE-3 (broad-scan 2026-10-01): ALL FOUR sheet appends land before ANY
    // Neon connection is opened. The CDR mirror used to run straight after the
    // CDR append, ahead of Q Path / QCD / CSR -- every one of which had already
    // been force-deleted for these dates -- so a hung JDBC connect killed at the
    // execution ceiling (which skips every catch) left the whole bulk range with
    // no QCD / CSR history and no failure row. The daily path got this ordering
    // in ING-2; the mirrors below are unchanged, just moved after the appends.
    if (cdrRows.length > 0   && obcHD)   obcHD.getRange(obcHD.getLastRow()     + 1, 1, cdrRows.length,   26).setValues(cdrRows);
    if (qPathRows.length > 0 && salesHD) salesHD.getRange(salesHD.getLastRow() + 1, 1, qPathRows.length, 11).setValues(qPathRows);
    if (qcdRows.length > 0   && qcdHD)   qcdHD.getRange(qcdHD.getLastRow()     + 1, 1, qcdRows.length,   12).setValues(qcdRows);
    if (csrRows.length > 0   && csrHD)   csrHD.getRange(csrHD.getLastRow()     + 1, 1, csrRows.length,   18).setValues(csrRows);
    // FO-261-12: the four writes above landed -- one ledger row per date per sheet.
    if (obcHD) ledgerRecordBatch_(targetSS, cdrRows, 'CDR');
    if (qcdHD) ledgerRecordBatch_(targetSS, qcdRows, 'QCD');
    if (csrHD) ledgerRecordBatch_(targetSS, csrRows, 'CSR');

    if (cdrRows.length > 0 && obcHD) {
      // F-18: mirror the bulk-archived CDR rows to Neon (the daily path
      // already does; the bulk path silently left call_history_dept /
      // call_history_phones stale after a force-rebuild changed a date's
      // numbers). Same idempotent DO-UPDATE writer + best-effort pattern
      // as the QCD mirror below. Batch layout: [MonthYear, Week, Date,
      // Dept, Name, C..W] -- C..W maps 1:1 onto the daily payload fields;
      // the ST duration cells are display strings since F-7.
      try {
        var neonCdrRows = cdrRows.map(function (r) {
          return {
            callDate:   Utilities.formatDate(r[2], Session.getScriptTimeZone(), 'yyyy-MM-dd'),
            dept:       r[3] || 'Unassigned',
            agentName:  r[4] || null,
            obTotal:    r[5],  obAns:      r[6],  obMiss:     r[7],
            obListTot:  r[8],  obListAns:  r[9],  obListMiss: r[10],
            ibTotal:    r[11], ibAns:      r[12], ibMiss:     r[13],
            ibAnsInt:   r[14], ibAnsExt:   r[15],
            ibListTot:  r[16], ibListAns:  r[17], ibListMiss: r[18],
            obExtTotal: r[19], obExtAns:   r[20],
            obExtTTT:   r[21], obExtATT:   r[22],
            phonesX:    r[23], phonesY:    r[24], phonesZ:    r[25]
          };
        });
        // PIPE-1 (broad-scan 2026-10-12): AUTHORITATIVE per date. The old
        // note here said the payload "can be a PARTIAL set for a date" -- it
        // cannot: dedupeAlreadyArchived_ drops WHOLE dates (any date the sheet
        // already holds), so every date left in cdrRows is that date's
        // complete queued set. Upsert-only, a bulk force-rebuild whose new set
        // was smaller (a queue gone, an agent moved or aliased) left the old
        // rows in Neon, and a Neon-reading dashboard double-counted them.
        var neonCdrRes = writeCDRRowsToNeon(neonCdrRows, { authoritative: true });
        if (neonCdrRes && neonCdrRes.skipped) {
          console.log('processBatchArchive: Neon CDR mirror skipped ('
            + neonCdrRes.skipped + ' rows — Neon unreachable).');
          bulkArchiveMirrorGap_(targetSS, 'CDR', neonCdrRows.map(function (r) { return r.callDate; }),
            'Neon unreachable (' + neonCdrRes.skipped + ' rows skipped)');
        }
      } catch (neonCdrErr) {
        notifyNeonWriteFailure('processBatchArchive (bulk CDR)', neonCdrErr.message);
        bulkArchiveMirrorGap_(targetSS, 'CDR', cdrRows.map(function (r) { return r[2]; }),
          'mirror error: ' + (neonCdrErr && neonCdrErr.message ? neonCdrErr.message : neonCdrErr));
      }
    }

    if (qcdRows.length > 0 && qcdHD) {
      // Mirror to Neon (Phase 3)
      try {
        var neonQcdRows = qcdRows.map(function(r) {
          return {
            monthYear:     r[0],
            week:          r[1],
            callDate:      r[2],
            callQueue:     r[3],
            callSource:    r[4],
            totalCalls:    r[5],
            totalAnswered: r[6],
            abandoned:     r[7],
            longestWait:   r[8],
            avgAnswer:     r[9],
            abandonedPct:  r[10],
            violations:    r[11]
          };
        });
        // PIPE-1: authoritative per date, as the CDR mirror above (the
        // date-level dedup leaves only complete dates in qcdRows).
        var neonQcdRes = writeQCDRowsToNeon(neonQcdRows, { authoritative: true });
        if (neonQcdRes && neonQcdRes.skipped) {
          console.log('processBatchArchive: Neon QCD mirror skipped ('
            + neonQcdRes.skipped + ' rows — Neon unreachable).');
          bulkArchiveMirrorGap_(targetSS, 'QCD', qcdRows.map(function (r) { return r[2]; }),
            'Neon unreachable (' + neonQcdRes.skipped + ' rows skipped)');
        }
      } catch (neonErr) {
        notifyNeonWriteFailure('processBatchArchive (bulk QCD)', neonErr.message);
        bulkArchiveMirrorGap_(targetSS, 'QCD', qcdRows.map(function (r) { return r[2]; }),
          'mirror error: ' + (neonErr && neonErr.message ? neonErr.message : neonErr));
      }
    }

    // RB-5: dates the dedup dropped were appended by an earlier run that never
    // reached its mirror -- re-mirror them from the sheet (no-op on a normal
    // run, where the dedup drops nothing).
    bulkArchiveMirrorResumed_(targetSS, 'CDR', cdrBatch, cdrRows);
    bulkArchiveMirrorResumed_(targetSS, 'QCD', qcdBatch, qcdRows);
  } catch (writeErr) {
    try {
      appendToAuditLog(targetSS, "processBatchArchive",
        "PARTIAL FAILURE during sheet append: " + (writeErr && writeErr.message ? writeErr.message : writeErr) +
        ". Pending Archive was NOT cleared -- the idempotent dedup makes a re-run safe; re-run processBatchArchive to finish.",
        "FAILURE");
    } catch (logErr) { /* best-effort audit */ }
    throw writeErr;
  }

  // Ensure all writes are committed before clearing
  SpreadsheetApp.flush();

  // BA-2 (owner report 2026-12-04): Pending Archive is cleared and the run's
  // outcome recorded BEFORE the history sheets are sorted. The sort used to
  // come first, and a resumed ten-date archive spent the rest of the 30-minute
  // execution in it and was killed -- which skips every later line, so
  // Pending Archive stayed full and each Resume would re-mirror every date and
  // re-run the same sort. The appends above are already flushed; the sort
  // only reorders rows, so a kill during it now loses nothing but the order
  // (the nightly sort check, Operator State #61, and every span-bounded
  // reader cope with that).
  // Clear data rows only — preserves header without needing to rewrite it
  if (pendingSheet.getLastRow() > 1) {
    // BRS-7: formats go with the content -- clearContent alone left each
    // cell's coerced number format behind for the next run's rows.
    pendingSheet.getRange(2, 1, pendingSheet.getLastRow() - 1, 34).clearContent().clearFormat();
  }

  // F-55: report rows ACTUALLY APPENDED (post-dedup). On a recovery
  // re-run the dedup drops already-archived dates, and the old pre-dedup
  // counts overstated what happened.
  const dedupSkipped = (cdrBatch.length - cdrRows.length)
    + (qPathBatch.length - qPathRows.length)
    + (qcdBatch.length - qcdRows.length)
    + (csrTransBatch.length - csrRows.length);
  appendToAuditLog(targetSS, "processBatchArchive",
    `${totalPendingRows} pending rows committed`
      + (dedupSkipped > 0 ? ` (${dedupSkipped} already-archived rows skipped by dedup)` : ''),
    `CDR: +${cdrRows.length}, QPath: +${qPathRows.length}, QCD: +${qcdRows.length}, CSR: +${csrRows.length}`
  );

  // RB-7: the STANDALONE menu run ("Process Batch Archive") is the documented
  // retry after a failed final archive, but only processBulkQueue ever logged
  // the clearing `bulkBackfill:paused` success -- so the Health row stayed red
  // until some later bulk run completed. Log it here too, and close a bulk
  // run that had nothing left but this archive (every date processed).
  // FWO-1: opts.standalone -- "Finish what is owed" holds the lock itself but
  // runs this as the standalone archive, so the same closing applies.
  if (!callerHoldsLock || (opts && opts.standalone)) {
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'bulkBackfill:paused', status: 'success', rows: totalPendingRows,
        notes: 'Process Batch Archive wrote the queued rows (' + totalPendingRows
          + ' pending row(s)) to the historical sheets.',
      });
      const bprops = PropertiesService.getScriptProperties();
      const bIdx = bprops.getProperty("bulkIndex");
      if (bIdx !== null) {
        let bQueue = [];
        try { bQueue = JSON.parse(bprops.getProperty("bulkQueue") || "[]") || []; } catch (eQ) { bQueue = []; }
        if (parseInt(bIdx, 10) >= bQueue.length) {
          bprops.deleteProperty("bulkQueue");
          bprops.deleteProperty("bulkIndex");
          bprops.deleteProperty("bulkReport");
          bprops.deleteProperty(BULK_FAIL_STREAK_PROP_);
          // BM-1: this archive closed a bulk run, so its dates go to the Neon
          // end-pass here (processBulkQueue's close never ran for it).
          if (typeof bulkNeonQueueDates_ === 'function') {
            const neonLines = bulkNeonQueueDates_(bQueue);
            if (neonLines && neonLines.length) console.log(neonLines.join(' '));
          }
          if (typeof historyStatusPublishSafe_ === 'function') historyStatusPublishSafe_('bulk run closed (archive)', targetSS);   // HST-1
        }
      }
    } catch (eDone) { /* best-effort: the archive itself is complete */ }
  }

  // BA-2: the bulk queue sorts AFTER it has closed the run (opts.skipSort);
  // the standalone menu run sorts here, inside its own time budget.
  const sortNote = (opts && opts.skipSort) ? ''
    : sortHistoryAfterArchive_(targetSS, archiveT0 + bulkTimeLimitMs_());

  if (!silent && ui) {
    ui.alert(
      "✅ Archive Complete",
      `CDR History: +${cdrRows.length}\n` +
      `Q Path History: +${qPathRows.length}\n` +
      `QCD History: +${qcdRows.length}\n` +
      `CSR Transfer History: +${csrRows.length}\n` +
      (dedupSkipped > 0 ? `(${dedupSkipped} already-archived rows skipped)\n` : '') +
      `\nPending Archive cleared.` +
      (sortNote ? `\n\n${sortNote}` : ''),
      ui.ButtonSet.OK
    );
  }

  // F-55: report rows ACTUALLY APPENDED (post-dedup), not the pre-dedup
  // batch sizes -- a recovery re-run previously overstated every count.
  return {
    cdrCount:   cdrRows.length,
    qpathCount: qPathRows.length,
    qcdCount:   qcdRows.length,
    csrCount:   csrRows.length
  };

  } finally {
    if (archiveLock) archiveLock.releaseLock();   // F-17
  }
}

/**
 * BA-2 (owner report 2026-12-04): re-sorts the four bulk-archived history
 * sheets by date (col 3) after the archive. Starts no sort past `deadlineMs`
 * (a sort cannot be interrupted once begun -- on a slow workbook one took
 * longer than the rest of the execution), logs each sort's duration, and
 * logs a `historicalSort:<label>` FAILURE row for a sort that threw or was
 * skipped -- never console.warn alone (Batch 4 / Phase 2); the nightly sort
 * check's next clean run supersedes it. Never throws. Returns '' when every
 * sheet was sorted, else a one-line note for the operator's alert.
 */
function sortHistoryAfterArchive_(targetSS, deadlineMs) {
  const sheets = [
    { name: "CDR Historical Data",          label: "CDR" },
    { name: "Q Path Historical Data",       label: "QPath" },
    { name: "QCD Historical Data",          label: "QCD" },
    { name: "CSR Transfer Historical Data", label: "CSR" }
  ];
  const skipped = [], failed = [];
  sheets.forEach(function (o) {
    let sheet = null;
    try { sheet = targetSS.getSheetByName(o.name); } catch (e) { sheet = null; }
    if (!sheet) return;
    let why = '';
    if (Date.now() > deadlineMs) {
      skipped.push(o.label);
      why = 'bulk-path post-write sort SKIPPED: the run\'s time budget was spent before it could start';
    } else {
      const t0 = Date.now();
      try {
        if (sheet.getLastRow() < 3) return;
        sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn())
             .sort({ column: 3, ascending: true });
        console.log('processBatchArchive: sorted ' + o.name + ' in ' + Math.round((Date.now() - t0) / 1000) + ' s.');
        return;
      } catch (e) {
        failed.push(o.label);
        why = 'bulk-path post-write sort threw: ' + (e && e.message ? e.message : e);
      }
    }
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step:       'historicalSort:' + o.label,
        status:     'failure',
        rows:       null,
        durationMs: null,
        notes:      why + ' -- the sheet may be out of date order until the nightly sort check runs (Operator State #61)',
      });
    } catch (eLog) { /* best-effort */ }
  });
  if (!skipped.length && !failed.length) return '';
  return 'Not re-sorted by date: ' + skipped.concat(failed).join(', ')
    + (skipped.length ? ' (out of time)' : '') + (failed.length ? ' (the sort failed)' : '')
    + '. The rows are all written; the nightly sort check (Operator State #61) puts them in order.';
}

/**
 * P-13 (broad-scan 2026-09-17). PURE: which queued (date, type) pairs have NO
 * rows in their history sheet -- Pending Archive is their ONLY copy, because
 * the bulk path force-deleted the date from history and parked the rebuild
 * here for the final archive. `pendingMeta` = [[dateCell, type], ...] from the
 * sheet; `histSets` = { CDR, QPATH, QCD, CSR_TRANSFER } of ISO-keyed Sets
 * (buildHistoryDateSet); `tz` keys a legacy Date cell the sheet's way.
 */
function pendingOnlyCopyDates_(pendingMeta, histSets, tz) {
  const onlyCopy = {};
  const allDates = {};
  (pendingMeta || []).forEach(function (row) {
    const d = row[0], type = String(row[1] || '').trim();
    let iso = null;
    if (d && typeof d.getTime === 'function') iso = historyDateKey_(d, tz);
    else iso = historyCellIso_(d, tz);
    if (!iso) return;
    allDates[iso] = true;
    const set = histSets && histSets[type];
    if (set && !set.has(iso)) onlyCopy[iso] = true;
  });
  return { dates: Object.keys(allDates).sort(), onlyCopy: Object.keys(onlyCopy).sort() };
}

function clearPendingArchive() {
  const ui     = SpreadsheetApp.getUi();
  const props  = PropertiesService.getScriptProperties();
  // P-13: a paused / in-flight bulk run owns the Pending Archive -- its queued
  // dates are the rebuild of rows the run already force-deleted. Refuse until
  // it finishes (Resume Bulk Processing) or is cleared by the final archive.
  if (props.getProperty("bulkIndex") !== null) {
    ui.alert("⛔ Bulk run in progress",
      "A bulk run is paused or in flight (bulkIndex is set). Its queued dates are the ONLY "
      + "copy of rows it already deleted from history.\n\nClick 'Resume Bulk Processing' to "
      + "finish it (the final archive clears Pending Archive itself) before clearing by hand.",
      ui.ButtonSet.OK);
    return;
  }
  const targetSS     = SpreadsheetApp.openById(getTargetSsId_());
  const pendingSheet = targetSS.getSheetByName("Pending Archive");
  let detail = "This will delete all pending archive data.";
  if (pendingSheet && pendingSheet.getLastRow() > 1) {
    const tz = targetSS.getSpreadsheetTimeZone();
    const meta = pendingSheet.getRange(2, 1, pendingSheet.getLastRow() - 1, 2).getDisplayValues();
    const histSets = {
      CDR:          buildHistoryDateSet(targetSS, "CDR Historical Data"),
      QPATH:        buildHistoryDateSet(targetSS, "Q Path Historical Data"),
      QCD:          buildHistoryDateSet(targetSS, "QCD Historical Data"),
      CSR_TRANSFER: buildHistoryDateSet(targetSS, "CSR Transfer Historical Data"),
    };
    const oc = pendingOnlyCopyDates_(meta, histSets, tz);
    detail = "Pending Archive holds " + meta.length + " row(s) for " + oc.dates.length + " date(s).";
    if (oc.onlyCopy.length) {
      detail += "\n\n⚠ " + oc.onlyCopy.length + " of those dates have NO rows in their history sheet -- "
        + "Pending Archive is their ONLY copy (a bulk run deleted them and parked the rebuild here). "
        + "Clearing loses them until each date is re-imported from its source:\n"
        + oc.onlyCopy.slice(0, 12).join(", ") + (oc.onlyCopy.length > 12 ? ", …" : "");
    } else {
      detail += "\nEvery queued date already has rows in its history sheet (nothing is lost by clearing).";
    }
  }
  const result = ui.alert("Clear Pending Archive?", detail + "\n\nAre you sure?", ui.ButtonSet.YES_NO);

  if (result == ui.Button.YES) {
    if (pendingSheet) targetSS.deleteSheet(pendingSheet);
    ui.alert("✅ Cleared", "Pending Archive sheet deleted.", ui.ButtonSet.OK);
  }
}

function viewPendingArchiveStatus() {
  const ui          = SpreadsheetApp.getUi();
  const targetSS    = SpreadsheetApp.openById(getTargetSsId_());
  const pendingSheet = targetSS.getSheetByName("Pending Archive");

  if (!pendingSheet || pendingSheet.getLastRow() <= 1) {
    ui.alert("Pending Archive Status", "No pending data found.", ui.ButtonSet.OK);
    return;
  }
  ui.alert("📋 Pending Archive Status", `Found ${pendingSheet.getLastRow() - 1} rows waiting to be archived.`, ui.ButtonSet.OK);
}


// -------------------------------------------------------------------------
// CALCULATION ENGINE
// -------------------------------------------------------------------------
function calculateMetricsInMemory(rawDisplayData, configSheet) {
  const idx = {
    CALL_ID: 0, LEG_ID: 1, DIRECTION: 5, DURATION: 6,
    COL_I_EXT: 8, COL_J_NAME: 9, COL_K_REMOTE: 10, COL_L_NAME: 11,
    CONTEXT: 13, STATUS_MIS: 23, STATUS_ANS: 25,
    COL_Q: 16, PATH: 43
  };
  const TIME_20S = 20 / 86400;
  const qRegex   = /CallQueue/i;
  const naRegex  = /N\/A/i;

  const extToAgent    = {};
  const deptList      = [];
  const agentsByDept  = {};
  const nameToDeptMap = {};

  const lastConfigRow = configSheet.getLastRow();
  const queueMap      = configSheet.getRange(2, 1, lastConfigRow - 1, 2).getValues();
  // IMP-2: col B may be a COMMA-JOINED list of extensions (e.g. "103,108"
  // -- the combined CSR queues grouped under one row; dcBuildExtMaps_ /
  // buildQueueNameToExts_ already split it). Keep ONE entry per config row
  // (the Q-Path output at the bottom emits one row per entry) but carry the
  // split tokens so the path regex below can match each ext individually --
  // the old single `ext` string built a regex like /103,108(?!\d)/ that
  // never matched anything.
  const deptQueues    = queueMap
    .filter(r => r[0] && r[1])
    .map(r => ({
      dept: String(r[0]).trim(),
      exts: String(r[1]).trim().split(',').map(t => t.trim()).filter(Boolean),
    }));

  // F-19: the dept block was hard-capped at 14 columns (cols F..S) --
  // exactly the install's CURRENT width, so a 15th department's agents
  // would silently vanish from these metrics with no error (DQE kept
  // working: loadRosterCanonicalNames_ already scans to lastColumn --
  // a hard-to-diagnose divergence). Read to the last column and stop at
  // the FIRST BLANK header: the documented dept-block boundary
  // (conventions.md), which also keeps the unrelated reference block
  // (insurance numbers, cols X-AG) out of the roster parse.
  const rosterWidth = Math.max(1, configSheet.getLastColumn() - 5);
  const headerRow = configSheet.getRange(1, 6, 1, rosterWidth).getValues()[0];
  let deptCount = 0;
  while (deptCount < headerRow.length
         && String(headerRow[deptCount] || '').trim() !== '') deptCount++;
  const deptHeaders = headerRow.slice(0, Math.max(1, deptCount));
  const configRange = configSheet.getRange(2, 6, lastConfigRow - 1, deptHeaders.length).getValues();

  deptHeaders.forEach(d => {
    if (d && !deptList.includes(d)) {
      deptList.push(d);
      agentsByDept[d] = [];
    }
  });

  // F40 (cycle 261): INV-03 -- every digit-only token after the name is one of
  // the agent's extensions, not just the first. The first token keeps its old
  // last-row-wins mapping; a later token never displaces anyone's first.
  const firstExt = new Set();
  const extraExts = [];
  configRange.forEach(row => {
    row.forEach((cell, cIdx) => {
      const s = String(cell);
      if (s.includes(",")) {
        const p = s.split(",");
        if (p.length >= 2) {
          const name = p[0].trim();
          const ext  = p[1].trim();
          const dept = deptHeaders[cIdx] || "Unassigned";

          extToAgent[ext] = { name, dept };
          firstExt.add(ext);
          p.slice(2).map(t => t.trim()).filter(t => /^\d+$/.test(t))
            .forEach(t => extraExts.push({ ext: t, name, dept }));
          if (agentsByDept[dept] && !agentsByDept[dept].includes(name)) agentsByDept[dept].push(name);

          if (nameToDeptMap[name]) {
            if (!nameToDeptMap[name].includes(dept)) nameToDeptMap[name] += ", " + dept;
          } else {
            nameToDeptMap[name] = dept;
          }
        }
      }
    });
  });

  extraExts.forEach(x => { if (!firstExt.has(x.ext) && !extToAgent[x.ext]) extToAgent[x.ext] = { name: x.name, dept: x.dept }; });

  const exclusions        = new Set();
  const queueExtensionSet = new Set();

  queueMap.forEach(r => {
    if (r[0]) exclusions.add(String(r[0]).trim());
    if (r[1]) {
      const raw = String(r[1]).trim();
      // IMP-2: split comma-joined cells so queueExtensionSet.has("103") /
      // exclusions.has("108") match individual extensions (the
      // dcBuildExtMaps_ pattern); keeping the raw cell too is harmless.
      exclusions.add(raw);
      queueExtensionSet.add(raw);
      raw.split(',').forEach(tok => {
        const ext = tok.trim();
        if (ext) { exclusions.add(ext); queueExtensionSet.add(ext); }
      });
    }
  });

  const salesStats     = { total: 0, vm: 0, nonVm: 0, opt1: 0, nonOpt1: 0, paths: {} };
  const activeNamesSet = new Set();
  const deptPaths      = {};
  deptQueues.forEach(dq => deptPaths[dq.dept] = {});

  // F40 (cycle 261): an agent is "active" by their ROSTER name. 8x8 often spells
  // it differently (the ~90% INV-24 shape: "Roman Robin Paulose" for "Roman
  // (Robin) Paulose"), and an uncanonicalized set left that agent with no row
  // in CDR Historical Data at all. The same rule as the DQE build and the
  // per-call capture (dcRosterCanonicalizer_: aliases, exact, unique strip /
  // flatten match; identity when the roster cannot be read).
  const canonName = (typeof dcRosterCanonicalizer_ === 'function')
    ? dcRosterCanonicalizer_(configSheet) : function (n) { return n; };
  for (let i = 1; i < rawDisplayData.length; i++) {
    const rD = rawDisplayData[i];
    if (rD[idx.COL_J_NAME]) activeNamesSet.add(canonName(clean(rD[idx.COL_J_NAME])));
    if (rD[idx.COL_L_NAME]) activeNamesSet.add(canonName(clean(rD[idx.COL_L_NAME])));
  }

  const agentData = {};
  deptList.forEach(d => {
    agentsByDept[d].filter(n => activeNamesSet.has(n)).forEach(n => {
      agentData[n] = {
        c_set: new Set(), d_set: new Set(), e_set: new Set(),
        f: [], g: [], h: [],
        i_set: new Set(), j_set: new Set(), k_set: new Set(),
        l_set: new Set(), m_set: new Set(),
        n_int: [], n_ext: [], o_int: [], o_ext: [], p_int: [], p_ext: [],
        u: [], v: [], w: [],
        q: 0, r: 0, s_total: 0, t_cnt: 0
      };
    });
  });

  for (let i = 1; i < rawDisplayData.length; i++) {
    const rD      = rawDisplayData[i];
    const ctx     = String(rD[idx.CONTEXT]);
    const pathVal = String(rD[idx.PATH]).trim();
    const colQ    = String(rD[idx.COL_Q]).trim();
    const legId   = String(rD[idx.LEG_ID]).trim();

    if (colQ === SALES_QUEUE_NUMBER && pathVal !== "N/A") {
      const isVM   = pathVal.includes(SALES_PATH_VM);
      const isOpt1 = pathVal.includes(SALES_PATH_OPT1);
      const isLeg2 = (legId === "2");

      if (isLeg2)          salesStats.total++;
      if (isVM)            salesStats.vm++;
      if (isLeg2 && !isVM) salesStats.nonVm++;
      if (!isVM && isOpt1) salesStats.opt1++;
      if (!pathVal.includes(SALES_PATH_EXCLUDE) && !isVM && !isOpt1 &&
          (pathVal.includes(SALES_PATH_DIRECT) || pathVal.includes("Ext."))) {
        salesStats.nonOpt1++;
      }
      if (!pathVal.includes(SALES_PATH_EXCLUDE)) {
        salesStats.paths[pathVal] = (salesStats.paths[pathVal] || 0) + 1;
      }
    }

    if (pathVal) {
      const claimedDepts = new Set();
      deptQueues.forEach(dq => {
        // IMP-2: match ANY of the row's extensions (alternation), counting
        // the path at most once per row even when two of its exts appear.
        if (dq.exts.some(ext => new RegExp("(?:^|\\D)" + ext + "(?!\\d)").test(pathVal))) {
          deptPaths[dq.dept][pathVal] = (deptPaths[dq.dept][pathVal] || 0) + 1;
          claimedDepts.add(dq.dept);
        }
      });
      const extMatch = pathVal.match(/Ext\.\s*(\d+)/);
      if (extMatch) {
        const ext       = extMatch[1];
        const agentInfo = extToAgent[ext];
        if (agentInfo && agentInfo.dept && deptPaths[agentInfo.dept] && !claimedDepts.has(agentInfo.dept)) {
          deptPaths[agentInfo.dept][pathVal] = (deptPaths[agentInfo.dept][pathVal] || 0) + 1;
        }
      }
    }

    if (exclusions.has(ctx)) continue;

    const extI   = String(rD[idx.COL_I_EXT]).trim();
    const remK   = String(rD[idx.COL_K_REMOTE]).trim();
    const statZ  = String(rD[idx.STATUS_ANS]);
    const statX  = String(rD[idx.STATUS_MIS]);
    const dir    = String(rD[idx.DIRECTION]);
    const cid    = String(rD[idx.CALL_ID]).trim();
    const dur    = timeToDec(rD[idx.DURATION]);
    const isNumK = isValidPhone(remK);
    const isNumI = isValidPhone(extI);

    if (extToAgent[extI]) {
      const agName = extToAgent[extI].name;
      if (agentData[agName] && !exclusions.has(agName)) {
        const b = agentData[agName];
        if (!qRegex.test(ctx) && isNumK && extI !== "**********" && dir !== "Outgoing") {
          const callee = clean(rD[idx.COL_L_NAME]);
          b.c_set.add(cid);
          if (statX === "Missed")   b.d_set.add(cid);
          if (statZ === "Answered") b.e_set.add(cid);

          if (callee && !naRegex.test(callee) && !queueExtensionSet.has(remK)) {
            b.f.push(callee);
            if (statZ === "Answered") b.g.push(callee);
            if (statX === "Missed")   b.h.push(callee);
          }
        }
        if (naRegex.test(ctx) && legId == "1" && remK.includes("+")) {
          b.q++;
          if (dur >= TIME_20S) b.r++;
          const item = { p: remK, d: dur };
          b.u.push(item);
          if (dur > TIME_20S) b.v.push(item);
          if (dur < TIME_20S) b.w.push(item);
          b.s_total += dur;
          if (dur > 0) b.t_cnt++;
        }
      }
    }

    if (extToAgent[remK]) {
      const agName = extToAgent[remK].name;
      if (agentData[agName] && !qRegex.test(ctx) && !exclusions.has(agName)) {
        const b = agentData[agName];
        if (isNumI && !exclusions.has(extI) && extI !== "**********") {
          const caller = clean(rD[idx.COL_J_NAME]);
          b.i_set.add(cid);
          if (statX === "Missed") b.j_set.add(cid);
          if (statZ === "Answered") {
            b.k_set.add(cid);
            if (dir === "Internal") b.l_set.add(cid);
            if (dir === "Incoming") b.m_set.add(cid);
          }
          if (caller && !naRegex.test(caller)) {
            if (dir === "Internal") {
              b.n_int.push(caller);
              if (statZ === "Answered") b.o_int.push(caller);
              if (statX === "Missed")   b.p_int.push(caller);
            } else if (dir === "Incoming") {
              b.n_ext.push(caller);
              if (statZ === "Answered") b.o_ext.push(caller);
              if (statX === "Missed")   b.p_ext.push(caller);
            }
          }
        }
      }
    }
  }

  const finalNames = [];
  const layoutInfo = [];
  const resAgents  = { CDE:[], FGH:[], IJK:[], LM:[], NOP:[], QR:[], ST:[], UVW:[], Names:[], Layout:[] };
  const seenNames  = new Set();

  deptList.forEach(d => {
    const activeInDept = agentsByDept[d].filter(n => activeNamesSet.has(n) && !seenNames.has(n));
    if (activeInDept.length > 0) {
      layoutInfo.push({ dept: d, count: activeInDept.length });
      activeInDept.forEach(n => {
        seenNames.add(n);
        const b = agentData[n];
        finalNames.push(n);
        resAgents.CDE.push([b.c_set.size||0, b.e_set.size||0, b.d_set.size||0]);
        resAgents.FGH.push([agg(b.f), agg(b.g), agg(b.h)]);
        resAgents.IJK.push([b.i_set.size||0, b.k_set.size||0, b.j_set.size||0]);
        resAgents.LM.push([b.l_set.size||0, b.m_set.size||0]);
        resAgents.NOP.push([join(agg(b.n_int), agg(b.n_ext)), join(agg(b.o_int), agg(b.o_ext)), join(agg(b.p_int), agg(b.p_ext))]);
        resAgents.QR.push([b.q||"", (b.q>0 && b.r===0)?"0":b.r||""]);
        resAgents.ST.push([b.q>0?fmt(b.s_total):"", b.q>0?(b.t_cnt>0?fmt(b.s_total/b.t_cnt):"0:00:00"):""]);
        resAgents.UVW.push([aggC(b.u), aggC(b.v), aggC(b.w)]);
      });
    }
  });

  resAgents.Names  = finalNames;
  resAgents.Layout = layoutInfo;

  const resDeptPaths = [];
  deptQueues.forEach(dq => {
    const pObj = deptPaths[dq.dept];
    const keys = Object.keys(pObj);
    if (keys.length > 0) {
      const pathStr = keys.sort().map(k => {
        const c = pObj[k];
        return c > 1 ? `${k} [${c}]` : k;
      }).join(" | ");
      resDeptPaths.push({ dept: dq.dept, path: pathStr });
    }
  });

  return { Agents: resAgents, DeptPaths: resDeptPaths, SalesStats: salesStats, NameToDept: nameToDeptMap };
}


// -------------------------------------------------------------------------
// OUTPUT & ARCHIVE
// -------------------------------------------------------------------------

function updateOutputSheet(sheet, res, dateObj) {
  const lastRow = sheet.getLastRow();
  const maxRows = sheet.getMaxRows();

  if (maxRows > lastRow + 200) {
    try { sheet.deleteRows(lastRow + 21, maxRows - (lastRow + 20)); } catch(e) {}
  }

  if (lastRow > 1) {
    const colA = sheet.getRange(2, 1, Math.min(500, maxRows - 1), 1);
    colA.breakApart();
    const rangeToClear = sheet.getRange(2, 1, lastRow - 1, 23);
    rangeToClear.clearContent();
    rangeToClear.setBorder(false, false, false, false, false, false);
    rangeToClear.setBackground(null);
  }

  sheet.getRange("A1").setValue(dateObj);

  if (res.Names.length > 0) {
    sheet.getRange(2, 2,  res.Names.length, 1).setValues(res.Names.map(n => [n]));
    sheet.getRange(2, 3,  res.CDE.length,   3).setValues(res.CDE);
    sheet.getRange(2, 6,  res.FGH.length,   3).setValues(res.FGH);
    sheet.getRange(2, 9,  res.IJK.length,   3).setValues(res.IJK);
    sheet.getRange(2, 12, res.LM.length,    2).setValues(res.LM);
    sheet.getRange(2, 14, res.NOP.length,   3).setValues(res.NOP);
    sheet.getRange(2, 17, res.QR.length,    2).setValues(res.QR);
    sheet.getRange(2, 19, res.ST.length,    2).setValues(res.ST);
    sheet.getRange(2, 21, res.UVW.length,   3).setValues(res.UVW);
  }

  let currentRow = 2;
  res.Layout.forEach((grp, idx) => {
    if (grp.count > 0) {
      const color  = DEPT_COLORS[idx % 11] || "#ffffff";
      const rangeA = sheet.getRange(currentRow, 1, grp.count, 1);
      rangeA.merge().setValue(grp.dept).setHorizontalAlignment("center").setVerticalAlignment("middle").setBackground(color);
      sheet.getRange(currentRow, 1, grp.count, 23).setBorder(true, true, true, true, null, null, color, SpreadsheetApp.BorderStyle.SOLID_THICK);
      currentRow += grp.count;
      if (idx % 20 === 0) SpreadsheetApp.flush();
    }
  });
}

// FO-261-12: the build ledger (ST3) for the history sheets this file writes.
// The importer's dateObj is a noon LOCAL date, so its own y/m/d is the call
// date (the same reading recordBuildLedger_'s DQE caller makes).
function ledgerIsoOfDate_(d) {
  return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function ledgerRecordDay_(targetSS, dateObj, output, rows) {
  if (typeof recordBuildLedger_ !== 'function' || !dateObj || !(rows > 0)) return;
  recordBuildLedger_(targetSS, ledgerIsoOfDate_(dateObj), output, rows);
}
/** The bulk batch archive writes many dates at once: one ledger row per date (col C) it wrote. */
function ledgerRecordBatch_(targetSS, rows, output) {
  if (typeof recordBuildLedger_ !== 'function' || !rows || !rows.length) return;
  var tz = historySheetTz_(targetSS), perDay = {};
  rows.forEach(function (r) {
    var d = r[2];
    var key = (d && typeof d.getTime === 'function') ? historyDateKey_(d, tz) : historyCellIso_(d, tz);
    if (key) perDay[key] = (perDay[key] || 0) + 1;
  });
  Object.keys(perDay).sort().forEach(function (iso) { recordBuildLedger_(targetSS, iso, output, perDay[iso]); });
}

function processIntegratedHistory(targetSS, outputSheet, results, dateObj, skipCDR, skipQPath, skipQCD, skipCSR, skipDQE, rawDataSheet, force, forceDeleted) {
  // P26: which sheets the caller's force-delete ACTUALLY cleared. Defaults to
  // all-true so a caller that doesn't pass it keeps the old (over-eager but
  // safe-direction) guard behavior.
  const fdel = forceDeleted || { qcd: true, csr: true, dqe: true, cdr: true };
  const summaryLog = [];
  const salesHD    = targetSS.getSheetByName("Q Path Historical Data");
  const obcHD      = targetSS.getSheetByName("CDR Historical Data");
  const qcdHD      = targetSS.getSheetByName("QCD Historical Data");
  const csrHD      = targetSS.getSheetByName("CSR Transfer Historical Data");
  const dqeHD      = targetSS.getSheetByName("DQE Historical Data");
  const monthStr   = getMonthYearStr(dateObj);
  const weekStr    = getWeekOfMonthStr(dateObj);

  let cdrCount = 0, qpathCount = 0, qcdCount = 0, csrCount = 0, dqeCount = 0;

  // Neon mirror mode (NeonMirror.js). 'inline' (default) => mirror to Neon
  // inside this function exactly as before. 'deferred' => skip the inline
  // mirrors, write only the sheets, and enqueue this date for the
  // off-synchronous-path runNeonMirror_ trigger to mirror shortly after.
  const neonMirrorMode = (typeof getNeonMirrorMode_ === 'function') ? getNeonMirrorMode_() : 'inline';
  // ING-2 (broad-scan 2026-09-23): the inline CDR / QCD Neon mirrors are
  // QUEUED here and run only AFTER every sheet write below (Q Path, QCD, CSR,
  // DQE). On a force re-import the caller has already deleted this date from
  // all five history sheets; a mirror that hangs on a Neon connect (the open
  // hanging-connect problem, Operator State #70) used to be killed at the
  // execution ceiling BEFORE the remaining sheets were rewritten -- the kill
  // skips every catch, so the date was gone from them with no failure row and
  // no email. Mirror behaviour, logging and failure rows are unchanged; only
  // the ORDER moved. (NEON_MIRROR_MODE=deferred already avoided this.)
  const pendingNeonMirrors = [];
  const neonDeferred   = (neonMirrorMode === 'deferred');

  // Neon mirror status for the daily toast (derived from the CDR + QCD +
  // Inbound writer results — Neon reachability is per-run binary against
  // one instance, so any writer's skip/error reflects the whole run). 'ok'
  // until a writer reports .skipped (-> 'unreachable') or a Neon catch
  // block fires (-> 'error', which is sticky and not downgraded). In
  // deferred mode the inline writers don't run, so the status stays
  // 'queued' (the actual mirror outcome surfaces later via the
  // neonMirror:* Pipeline Health rows from runNeonMirror_).
  // DQE-specific Neon failures surface separately via notifyDqeBuildFailure_
  // + the Pipeline Health ':DQE failure' row, so they're not folded in here.
  let neonStatus = neonDeferred ? 'queued' : 'ok';
  const setNeonStatus_ = function (s) {
    if (neonDeferred) return;                    // inline writers don't run
    if (neonStatus === 'error') return;          // sticky
    if (s === 'error') { neonStatus = 'error'; return; }
    if (s === 'unreachable' && neonStatus === 'ok') neonStatus = 'unreachable';
  };


  // 1. CDR History
if (!skipCDR && obcHD) {

  // -----------------------------------------------------------------------
  // EXPERIMENTAL FLAG — set to false to revert to original sheet read-back.
  // When true:  CDR rows are assembled from in-memory results.Agents,
  //             matching the same approach used by queueToPendingArchive.
  //             Avoids a round-trip API read of outputSheet immediately
  //             after writing it, and eliminates any flush-timing risk.
  // When false: Original behavior — reads display values back off outputSheet.
  // -----------------------------------------------------------------------
  const USE_IN_MEMORY_CDR = true;

  let raw;

  if (USE_IN_MEMORY_CDR) {
    // Build CDR rows directly from in-memory results, same structure the
    // sheet would have produced: [Name, C, D, E, F, G, H, I, K, J, L, M,
    //                              N, O, P, Q, R, S, T, U, V, W]
    raw = [];
    results.Agents.Names.forEach((name, i) => {
      raw.push([
        name,
        results.Agents.CDE[i][0], results.Agents.CDE[i][1], results.Agents.CDE[i][2],
        results.Agents.FGH[i][0], results.Agents.FGH[i][1], results.Agents.FGH[i][2],
        results.Agents.IJK[i][0], results.Agents.IJK[i][1], results.Agents.IJK[i][2],
        results.Agents.LM[i][0],  results.Agents.LM[i][1],
        results.Agents.NOP[i][0], results.Agents.NOP[i][1], results.Agents.NOP[i][2],
        results.Agents.QR[i][0],  results.Agents.QR[i][1],
        results.Agents.ST[i][0],  results.Agents.ST[i][1],
        results.Agents.UVW[i][0], results.Agents.UVW[i][1], results.Agents.UVW[i][2]
      ]);
    });
  } else {
    // ORIGINAL: read display values back off the output sheet
    if (outputSheet.getLastRow() >= 2) {
      raw = outputSheet.getRange(2, 2, outputSheet.getLastRow() - 1, 22)
                       .getDisplayValues()
                       .filter(r => r[0]);
    }
  }

  if (raw && raw.length) {

    // -----------------------------------------------------------------------
    // EXPERIMENTAL FLAG — set to false to revert to five separate setValues
    // calls (original behavior). When true, assembles each row completely in
    // memory first and writes the entire block in a single call.
    // -----------------------------------------------------------------------
    const USE_SINGLE_WRITE_CDR = true;

    const next = obcHD.getLastRow() + 1;

    if (USE_SINGLE_WRITE_CDR) {
      // Build complete rows in memory: [Month, Week, Date, Dept, Name, ...22 metric cols]
      const fullRows = raw.map(r => [
        monthStr,
        weekStr,
        dateObj,
        results.NameToDept[r[0]] || "Unassigned",
        ...r  // name + all 21 metric columns
      ]);
      obcHD.getRange(next, 1, fullRows.length, 26).setValues(fullRows);
    } else {
      // ORIGINAL: five separate range writes
      obcHD.getRange(next, 3,  raw.length, 1).setValues(raw.map(() => [dateObj]));
      obcHD.getRange(next, 5,  raw.length, 22).setValues(raw);
      obcHD.getRange(next, 1,  raw.length, 1).setValues(raw.map(() => [monthStr]));
      obcHD.getRange(next, 2,  raw.length, 1).setValues(raw.map(() => [weekStr]));
      obcHD.getRange(next, 4,  raw.length, 1).setValues(raw.map(r => [results.NameToDept[r[0]] || "Unassigned"]));
    }

    if (next > 2) {
      const lastHistDate = obcHD.getRange(next - 1, 3).getValue();
      if (lastHistDate && dateObj < new Date(lastHistDate)) {
        obcHD.getRange(2, 1, obcHD.getLastRow() - 1, obcHD.getLastColumn())
             .sort({ column: 3, ascending: true });
      }
    }
    cdrCount = raw.length;
    summaryLog.push(`- CDR HD: Archived ${cdrCount} Rows`);
    // Per-output Pipeline Health row so a partial failure (e.g. CDR
    // writes succeed but QCD throws) surfaces immediately in the
    // dashboard's Alerts modal. Best-effort; never blocks.
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'processIntegratedHistory:CDR',
        status: 'success',
        rows: cdrCount,
        durationMs: null,
        notes: dateObj.toDateString(),
      });
    } catch (logErr) { /* best-effort */ }
    ledgerRecordDay_(targetSS, dateObj, 'CDR', cdrCount);   // FO-261-12

    if (neonDeferred) {
      console.log('processIntegratedHistory: CDR Neon mirror deferred (NEON_MIRROR_MODE=deferred).');
    } else {
    pendingNeonMirrors.push(function () {   // ING-2: runs after every sheet write
    try {
      var neonDateStr = Utilities.formatDate(dateObj, Session.getScriptTimeZone(), 'yyyy-MM-dd');
      var neonCdrRows = raw.map(function(r) {
        return {
          callDate:   neonDateStr,
          dept:       results.NameToDept[r[0]] || 'Unassigned',
          agentName:  r[0]  || null,
          obTotal:    r[1],  obAns:     r[2],  obMiss:    r[3],
          obListTot:  r[4],  obListAns: r[5],  obListMiss: r[6],
          ibTotal:    r[7],  ibAns:     r[8],  ibMiss:     r[9],
          ibAnsInt:   r[10], ibAnsExt:  r[11],
          ibListTot:  r[12], ibListAns: r[13], ibListMiss: r[14],
          obExtTotal: r[15], obExtAns:  r[16],
          obExtTTT:   r[17], obExtATT:  r[18],
          phonesX:    r[19], phonesY:   r[20], phonesZ:    r[21]
        };
      });
      // P-6: the daily payload is the COMPLETE per-agent CDR set for
      // dateObj, so the mirror is an authoritative per-date replace
      // (IMP-5 pattern) -- a shrinking force re-import can't leave
      // phantom call_history_dept / call_history_phones rows.
      var neonCdrResult = writeCDRRowsToNeon(neonCdrRows, { authoritative: true });
      if (neonCdrResult && neonCdrResult.skipped) {
        setNeonStatus_('unreachable');
        console.log('processIntegratedHistory: Neon CDR write skipped (' + neonCdrResult.skipped + ' rows — Neon unreachable).');
        dailyMirrorSkipRow_(targetSS, 'processIntegratedHistory:CDR:neon', dateObj, neonCdrResult.skipped);
      } else {
        console.log('processIntegratedHistory: mirrored ' + neonCdrRows.length + ' CDR rows to Neon'
          + (neonCdrResult.phones ? ' + ' + neonCdrResult.phones + ' phone rows' : '') + '.');
      }
    } catch (neonErr) {
      setNeonStatus_('error');
      // L7: surface the inline CDR->Neon MIRROR failure as a Pipeline Health row
      // (sheet write already succeeded above; the outer autoImport row still
      // logs success), so the mirror gap is visible in the admin Health/Pipeline
      // panel after the transient email scrolls past -- parallel to the DQE
      // mirror's `buildDQE:neon` failure row (F4) and the Inbound `:Inbound` row
      // (F9). Step `:CDR:neon` distinguishes the MIRROR from the `:CDR` sheet step.
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step:       'processIntegratedHistory:CDR:neon',
          status:     'failure',
          rows:       null,
          durationMs: null,
          notes:      dateObj.toDateString() + ' | inline CDR Neon mirror error: '
                    + (neonErr && neonErr.message ? neonErr.message : neonErr),
        });
      } catch (logErr) { /* best-effort */ }
      notifyNeonWriteFailure('processIntegratedHistory:CDR (' + dateObj.toDateString() + ')', neonErr.message);
    }
    });
    }
  }
  // CR-9 (broad-scan 2026-10-01): CDR Historical has a LIVE reader --
  // cdr-report's Custom Report Builder -- so a force rebuild that
  // wrote zero rows after deleting the date must surface (the M2 convention).
  guardForceRebuildLoss_(targetSS, 'processIntegratedHistory:CDR', dateObj, force && fdel.cdr, cdrCount);
}

// 2. Q Path History
  // ING-2: sections 2-5 run inside try/finally so the queued mirrors still run
  // when a later sheet write THROWS (the pre-ING-2 order mirrored CDR/QCD
  // before those writes, so a CSR failure never cost the Neon copy).
  try {
  if (!skipQPath && salesHD) {
    const finalRows     = [];
    const salesDeptName = "Sales";
    if (results.SalesStats.total > 0) {
      const pct          = results.SalesStats.nonOpt1 / results.SalesStats.total;
      const pObj         = results.SalesStats.paths;
      const salesPathStr = Object.keys(pObj).sort().map(k => {
        const c = pObj[k]; return c > 1 ? `${k} [${c}]` : k;
      }).join(" | ");
      finalRows.push([
        monthStr, weekStr, dateObj, salesDeptName, salesPathStr,
        results.SalesStats.total, results.SalesStats.vm, results.SalesStats.nonVm,
        results.SalesStats.opt1,  results.SalesStats.nonOpt1, pct
      ]);
    }
    results.DeptPaths.forEach(dp => {
      if (dp.dept === salesDeptName) return;
      finalRows.push([monthStr, weekStr, dateObj, dp.dept, dp.path, "", "", "", "", "", ""]);
    });

    if (finalRows.length > 0) {
      const next = salesHD.getLastRow() + 1;
      salesHD.getRange(next, 1, finalRows.length, 11).setValues(finalRows);
      qpathCount = finalRows.length;
      summaryLog.push(`- Q Path HD: Appended ${qpathCount} Summary Rows`);
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:QPath',
          status: 'success',
          rows: qpathCount,
          durationMs: null,
          notes: dateObj.toDateString(),
        });
      } catch (logErr) { /* best-effort */ }
    }
  }

  // 3. QCD History
  if (!skipQCD && qcdHD && results.qcdData) {
    const qcdBatch = [];
    results.qcdData.output.forEach((r, i) => {
      if (r[0] === "" && r[1] === "" && r[2] === "" && r[3] === "" && r[4] === "") return;
      const total = Number(r[0]) || 0;
      const abnd  = Number(r[2]) || 0;
      const abndPct = total > 0 ? (abnd / total) : 0;
      const viol    = qcdViolationFlag_(total, abnd);   // QO-2: 4.00% or more
      qcdBatch.push([
        monthStr, weekStr, dateObj, results.qcdData.labels[i][0], results.qcdData.labels[i][1],
        r[0], r[1], r[2], r[3], r[4], abndPct, viol
      ]);
    });
    // Data-loss guard convention: QCD is dashboard-read (Insights Queue health /
    // Overview / My Dept snapshot) and was force-deleted above, so a 0-row
    // rebuild silently loses the date -- surface it (no-op unless force + empty).
    // P26: gated on the delete having actually happened for THIS sheet.
    // RB-4: counted on rows that carry a call -- the engine always emits all
    // 48 rows, so the row count could never be zero.
    guardForceRebuildLoss_(targetSS, 'processIntegratedHistory:QCD', dateObj, force && fdel.qcd,
      qcdRowsWithCalls_(qcdBatch, 5), qcdBatch.length);
    if (qcdBatch.length > 0) {
      qcdHD.getRange(qcdHD.getLastRow() + 1, 1, qcdBatch.length, 12).setValues(qcdBatch);
      qcdCount = qcdBatch.length;
      summaryLog.push(`- QCD HD: Archived ${qcdCount} Rows`);
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:QCD',
          status: 'success',
          rows: qcdCount,
          durationMs: null,
          notes: dateObj.toDateString(),
        });
      } catch (logErr) { /* best-effort */ }
      ledgerRecordDay_(targetSS, dateObj, 'QCD', qcdCount);   // FO-261-12

            // Phase 3: mirror to Neon. Failure is logged + emailed; sheet write stands.
      if (neonDeferred) {
        console.log('processIntegratedHistory: QCD Neon mirror deferred (NEON_MIRROR_MODE=deferred).');
      } else {
      pendingNeonMirrors.push(function () {   // ING-2: runs after every sheet write
      try {
        const neonQcdRows = qcdBatch.map(function(r) {
          return {
            monthYear:     r[0],
            week:          r[1],
            callDate:      r[2],
            callQueue:     r[3],
            callSource:    r[4],
            totalCalls:    r[5],
            totalAnswered: r[6],
            abandoned:     r[7],
            longestWait:   r[8],
            avgAnswer:     r[9],
            abandonedPct:  r[10],
            violations:    r[11]
          };
        });
        // IMP-5: the daily QCD payload is the COMPLETE recomputed set for
        // the date -- authoritative replace clears stale (queue, source)
        // tuples a force re-import removed.
        var neonResult = writeQCDRowsToNeon(neonQcdRows, { authoritative: true });
        if (neonResult && neonResult.skipped) {
          setNeonStatus_('unreachable');
          console.log('processIntegratedHistory: Neon QCD write skipped (' + neonResult.skipped + ' rows — Neon unreachable).');
          dailyMirrorSkipRow_(targetSS, 'processIntegratedHistory:QCD:neon', dateObj, neonResult.skipped);
        } else {
          console.log('processIntegratedHistory: mirrored ' + neonQcdRows.length + ' QCD rows to Neon.');
        }
      } catch (neonErr) {
        setNeonStatus_('error');
        // L7: surface the inline QCD->Neon MIRROR failure as a Pipeline Health
        // row (the QCD sheet write already succeeded; the outer autoImport row
        // still logs success), so the mirror gap is visible in the Health panel
        // -- parallel to `buildDQE:neon` (F4) / `:Inbound` (F9). Step `:QCD:neon`
        // distinguishes the MIRROR from the `:QCD` sheet-write step.
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step:       'processIntegratedHistory:QCD:neon',
            status:     'failure',
            rows:       null,
            durationMs: null,
            notes:      dateObj.toDateString() + ' | inline QCD Neon mirror error: '
                      + (neonErr && neonErr.message ? neonErr.message : neonErr),
          });
        } catch (logErr) { /* best-effort */ }
        notifyNeonWriteFailure('processIntegratedHistory (' + dateObj.toDateString() + ')', neonErr.message);
      }
      });
      }
    }
  }

  // 4. CSR Transfer History
  // F63: refuse a positional write into a REORDERED history header -- it would
  // file every count under the wrong queue with no error anywhere.
  const csrHeaderProblem = (!skipCSR && csrHD && results.csrData)
    ? csrHistoryHeaderProblem_(csrHD, results.csrData.headers) : '';
  if (csrHeaderProblem) {
    summaryLog.push('- CSR Transfer HD: NOT WRITTEN -- ' + csrHeaderProblem);
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'processIntegratedHistory:CSR', status: 'failure', rows: 0, durationMs: null,
        notes: dateObj.toDateString() + ': ' + csrHeaderProblem,
      });
    } catch (eH) { /* best-effort */ }
  }
  if (!skipCSR && csrHD && results.csrData && !csrHeaderProblem) {
    const csrBatch = [];
    results.csrData.agents.forEach((row, i) => {
      const agent = String(row[0]).trim();
      if (!agent) return;
      const totalCalls = Number(results.csrData.totalCalls[i][0]) || 0;
      let transferred = 0;
      results.csrData.queues[i].forEach(q => transferred += (Number(q) || 0));
      const transPct = totalCalls > 0 ? (transferred / totalCalls) : 0;
      csrBatch.push([
        monthStr, weekStr, dateObj, agent, transPct, totalCalls, transferred, ...results.csrData.queues[i]
      ]);
    });
    // S2-2: CSR Transfer became DASHBOARD-READ in R10-5 -- Data.gs's
    // computeCsrTransferRange_ feeds the My Department team-strip Transfer %
    // tile and its prior-window delta chip. It is force-deleted above like the
    // other four historical sheets, but the guard's exemption list still said
    // "CDR / QPath / CSR are NOT dashboard-read (INV-52 -- legacy DQE Report
    // only)", which was true when written. Result: a force re-import whose CSR
    // rebuild yields zero rows deleted that date's transfer history
    // permanently, with no Pipeline Health failure row and no email -- the tile
    // just rendered a slightly different weighted percentage. Guarded now, on
    // the same terms as QCD (log-only; the already-written sheets stand).
    // Q Path stays unguarded (it has no reader); CDR is guarded too since
    // CR-9 (its reader is cdr-report's Custom Report Builder) -- DOC-7.
    guardForceRebuildLoss_(targetSS, 'processIntegratedHistory:CSR', dateObj, force && fdel.csr, csrBatch.length);
    if (csrBatch.length > 0) {
      csrHD.getRange(csrHD.getLastRow() + 1, 1, csrBatch.length, 18).setValues(csrBatch);
      csrCount = csrBatch.length;
      summaryLog.push(`- CSR Transfer HD: Archived ${csrCount} Rows`);
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:CSR',
          status: 'success',
          rows: csrCount,
          durationMs: null,
          notes: dateObj.toDateString(),
        });
      } catch (logErr) { /* best-effort */ }
      ledgerRecordDay_(targetSS, dateObj, 'CSR', csrCount);   // FO-261-12
      // Standing guard (best-effort, non-blocking): flag a likely fan-out
      // re-inflation so it surfaces in the Alerts modal Pipeline Health
      // without failing the import. See csrTransferGuardFindings_.
      try {
        const csrGuard = csrTransferGuardFindings_(csrBatch);
        if (csrGuard.length > 0) {
          const detail = csrGuard.slice(0, 5).map(function (g) {
            return g.agent + ' (T=' + g.transferred + '/Calls=' + g.totalCalls + ')';
          }).join(', ');
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:CSR-guard',
            status: 'failure',
            rows: csrGuard.length,
            durationMs: null,
            notes: 'Possible CSR transfer fan-out inflation ' + dateObj.toDateString() +
              ': ' + detail + (csrGuard.length > 5 ? ' +' + (csrGuard.length - 5) + ' more' : ''),
          });
        }
      } catch (guardErr) { /* best-effort */ }
    }
  }

  // 5. DQE History
  // buildDQEHistoricalData reads Raw Data + DO NOT EDIT! (roster +
  // alias overrides) and writes per-agent rows to DQE Historical Data;
  // it also mirrors to Neon and writes its own Pipeline Health row.
  // We flush first so any pending writes on the target SS are committed
  // before the build re-reads from it. Best-effort: failure is logged
  // but never blocks the import (CDR/QPath/QCD/CSR rows still stand).
  if (!skipDQE && dqeHD && rawDataSheet) {
    try {
      SpreadsheetApp.flush();
      const dqeStartRow = dqeHD.getLastRow();
      // In deferred mode skip the inline per-date DQE->Neon mirror; the
      // queued runNeonMirror_ re-mirrors from DQE Historical Data instead.
      // F2: always pass the importer's date so the build refuses to write
      // under a different day than the force-path just cleared.
      // M2: pass `force` so the build ALSO refuses (throws) when a FORCE
      // re-import -- which already deleted this date's rows -- rebuilds to zero
      // rows (empty/unparseable Raw Data), rather than silently leaving the date
      // gone under a rows:0 success. A non-force build keeps the F5 rows:0 path.
      // P26: gated on the DQE rows having actually been deleted -- a manual
      // (always-force) first-time import of a zero-row day is a legitimate
      // rows:0, not a loss, and used to throw + email a false alarm.
      buildDQEHistoricalData(rawDataSheet, dqeHD,
        neonDeferred
          ? { skipNeon: true, expectedDate: dateObj, force: !!(force && fdel.dqe) }
          : { expectedDate: dateObj, force: !!(force && fdel.dqe) });
      const dqeEndRow = dqeHD.getLastRow();
      dqeCount = Math.max(0, dqeEndRow - dqeStartRow);
      if (dqeCount > 0) {
        summaryLog.push(`- DQE HD: Archived ${dqeCount} Rows`);
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:DQE',
            status: 'success',
            rows: dqeCount,
            durationMs: null,
            notes: dateObj.toDateString(),
          });
        } catch (logErr) { /* best-effort */ }
      } else {
        // F5: the build wrote no rows -- already in DQE history (dup-guard),
        // empty/unparseable Raw Data, or the F2 expected-date refusal. Log a
        // rows:0 success row so "ran but wrote nothing" is DISTINCT from "the
        // DQE block never ran" (no row at all) and "the build threw" (failure
        // row). rows:0 is deliberately NOT a freshness signal -- computeOverview-
        // PipelineFreshness_ requires rows>0 -- so a no-op re-import of an
        // already-built (or old) date can't falsely reset the 36h staleness clock.
        summaryLog.push('- DQE HD: 0 rows (already in history or no new data)');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:DQE',
            status: 'success',
            rows: 0,
            durationMs: null,
            notes: dateObj.toDateString() + ' | 0 rows written (already in history or no new data)',
          });
        } catch (logErr) { /* best-effort */ }
      }
    } catch (dqeErr) {
      // Best-effort: failure surfaces in Pipeline Health AND an admin
      // email (notifyDqeBuildFailure_), but the other 4 sheets' writes
      // still stand. The outer autoImport row still logs success, so
      // these two signals are the only way a failed daily DQE rebuild
      // becomes visible without waiting on the 36h staleness banner.
      const msg = (dqeErr && dqeErr.message) ? dqeErr.message : String(dqeErr);
      console.error('processIntegratedHistory DQE block failed: ' + msg);
      summaryLog.push(`- DQE HD: FAILED (${msg})`);
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:DQE',
          status: 'failure',
          rows: null,
          durationMs: null,
          notes: dateObj.toDateString() + ' | ' + msg,
        });
      } catch (logErr) { /* best-effort */ }
      try { notifyDqeBuildFailure_(dateObj.toDateString(), msg); }
      catch (notifyErr) { /* best-effort */ }
    }
  }

  } finally {
    // ING-2: every history-sheet write for this date is done (or one threw);
    // NOW mirror the queued CDR / QCD payloads. Each closure keeps its own
    // try/catch, L7 failure row and email, so one failing never blocks the other.
    for (var pm = 0; pm < pendingNeonMirrors.length; pm++) pendingNeonMirrors[pm]();
  }

  // 6. Direct-extension call metrics (Phase 1b). Computes per-agent-day
  // inbound/outbound DIRECT call stats (the "busy" carve-out -- a miss while
  // the agent was on another call is excused) into the `Direct Call History`
  // sheet + the Neon `direct_call_history` mirror. Distinct population from the
  // DQE/QCD queue metrics. Fully isolated + best-effort: a failure here never
  // affects the import or the other writes; the sheet write is refresh-in-window
  // (idempotent), so a re-import of the same date just rewrites that day's rows.
  // The Neon mirror runs inline (small per-agent-day payload, not part of the
  // deferred NeonMirror queue) and degrades cleanly when Neon is unreachable.
  if (rawDataSheet && rawDataSheet.getLastRow() > 1) {
    var directStart = Date.now();
    try {
      var directConfig = targetSS.getSheetByName('DO NOT EDIT!');
      if (directConfig && typeof buildDirectCallFromRaw_ === 'function') {
        var directRaw = rawDataSheet.getDataRange().getDisplayValues();
        // P-4: pass the importer's date so a stray first row can't mislabel the day.
        var dres = buildDirectCallFromRaw_(targetSS, directRaw, directConfig, { expectedDate: dateObj });
        var directNeon = dres.neon || {};
        var directNeonStr = directNeon.unreachable ? 'unreachable' : (directNeon.error ? 'error' : 'ok');
        if (dres.wrote > 0) {
          summaryLog.push(`- Direct Call HD: Archived ${dres.wrote} Rows`);
        }
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:Direct',
          status: 'success',
          rows: dres.wrote,
          durationMs: Date.now() - directStart,
          notes: dateObj.toDateString() + ' | agents=' + dres.meta.agents +
            ' missedBusy=' + dres.meta.missedBusyTotal +
            ' missedFree=' + dres.meta.missedFreeTotal + ' neon=' + directNeonStr
            + directUnrosteredNote_(dres),   // DCA-6: must stay the LAST segment
        });
        if (dres.wrote === 0 && (dres.deletedExisting || 0) > 0) {
          // C-5 (the S2-2 rule: a dashboard-read sheet's rebuild-to-zero must
          // SURFACE, never silently return): the refresh deleted existing rows
          // for the date and wrote nothing back. Logged AFTER the success row
          // so System Health's most-recent-outcome classifier flags the step
          // (the guardForceRebuildLoss_ semantics -- log-only, no throw, the
          // other sheet writes stand).
          try {
            logPipelineHealthWithFallback_(targetSS, {
              step: 'processIntegratedHistory:Direct',
              status: 'failure',
              rows: 0,
              durationMs: Date.now() - directStart,
              notes: dateObj.toDateString() + ' | rebuild wrote 0 rows but DELETED '
                + dres.deletedExisting + ' existing row(s) -- verify the date really '
                + 'dropped to zero direct activity; force re-import to restore',
            });
          } catch (logErr) { /* best-effort */ }
        }
        // R8-A2: the Direct mirror was the only Neon writer outside the
        // L7/F4/F9 failure-row convention -- a mirror skip/error was buried
        // in the SUCCESS row's notes, invisible to System Health's
        // "Recent pipeline step failures" (keys on status=failure) and the
        // PipelineWatch push, so sheet vs direct_call_history could diverge
        // for weeks unnoticed. Log a dedicated `:Direct:neon` failure row
        // (the `:CDR:neon` step-name pattern; sheet write already succeeded).
        // Unreachable-because-UNCONFIGURED (no NEON_HOST) stays silent --
        // unlike inbound_calls (F9, no sheet primary), Direct has its sheet,
        // and a deliberately-unconfigured install shouldn't warn daily.
        // (No wrote>0 gate: even an EMPTY set runs the P-5 authoritative
        // date-DELETE, so a skipped mirror can leave stale Neon rows.)
        if (directNeonStr !== 'ok') {
          var directNeonConfigured = false;
          try {
            directNeonConfigured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST');
          } catch (propErr) { /* treat as unconfigured */ }
          if (directNeonStr === 'error' || directNeonConfigured) {
            try {
              logPipelineHealthWithFallback_(targetSS, {
                step: 'processIntegratedHistory:Direct:neon',
                status: 'failure',
                rows: null,
                durationMs: Date.now() - directStart,
                notes: dateObj.toDateString() + ' | direct_call_history mirror '
                  + directNeonStr + (dres.neon && dres.neon.error ? (': ' + dres.neon.error) : '')
                  + ' -- sheet wrote ' + dres.wrote + ' rows. backfillDirectCallToNeon restores the COUNTS only;'
                  + ' the per-call list (direct_calls) comes back from the Call_Legs tab -- CDR Tools -> Make a date whole,'
                  + ' or the retention prune rebuilds it before the tab goes (PCC-1).',
              });
            } catch (logErr) { /* best-effort */ }
          }
        }
      }
    } catch (directErr) {
      var directMsg = (directErr && directErr.message) ? directErr.message : String(directErr);
      console.log('processIntegratedHistory: direct-call metrics failed (best-effort): ' + directMsg);
      summaryLog.push(`- Direct Call HD: FAILED (${directMsg})`);
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:Direct',
          status: 'failure',
          rows: null,
          durationMs: Date.now() - directStart,
          notes: dateObj.toDateString() + ' | ' + directMsg,
        });
      } catch (logErr) { /* best-effort */ }
    }
  }

  // Inbound-call capture (per-call view: insurance call counts, dial-in /
  // marketing attribution, disposition + abandon stage, abandoned-on-hold +
  // hold time, and the queue journey). Best-effort + fully isolated -- a
  // failure here can never affect the import or the other Neon mirrors.
  // Uses getDisplayValues so the timestamp/duration columns come back as the
  // "MM/DD/YYYY HH:MM:SS" / "H:MM:SS" strings the parser expects (getValues
  // would return Date objects). Idempotent via ON CONFLICT.
  //
  // Observability (F9): a `processIntegratedHistory:Inbound` Pipeline
  // Health row per outcome, the run's Neon toast status folds in this
  // writer's result, and a hard failure emails the alert address --
  // inbound_calls has NO sheet primary to fall back on, so a silently
  // dead feed would otherwise only surface when an admin opens the
  // Inbound report.
  if (neonDeferred) {
    console.log('processIntegratedHistory: inbound Neon mirror deferred (NEON_MIRROR_MODE=deferred).');
  } else {
  var inboundStart = Date.now();
  try {
    if (rawDataSheet && rawDataSheet.getLastRow() > 1) {
      var inboundLegs = rawDataSheet.getDataRange().getDisplayValues();
      inboundLegs.shift();   // drop header row
      // L2: the daily import's Raw Data is the COMPLETE inbound set for the
      // date(s) -> authoritative per-date replace clears phantoms a force
      // re-import that dropped a call_id would otherwise leave in inbound_calls.
      // P-1: pass the importer's date so a stray carry-over leg from another
      // day can't put that day into the authoritative DELETE's date set.
      var inboundExpectedIso = dateObj.getFullYear() + '-'
        + ('0' + (dateObj.getMonth() + 1)).slice(-2) + '-'
        + ('0' + dateObj.getDate()).slice(-2);
      var inboundRes = writeInboundCallsToNeon(inboundLegs,
        { authoritative: true, expectedDateIso: inboundExpectedIso });
      console.log('processIntegratedHistory: inbound_calls -> ' + JSON.stringify(inboundRes));
      if (inboundRes && inboundRes.error) {
        setNeonStatus_('error');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Inbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - inboundStart,
            notes: dateObj.toDateString() + ' | writer reported error: '   // NR-1
              + (inboundRes.errorMessage || '(see cdr-import execution log)'),
          });
        } catch (logErr) { /* best-effort */ }
        try {
          notifyNeonWriteFailure('processIntegratedHistory:Inbound (' + dateObj.toDateString() + ')',
            'writeInboundCallsToNeon reported an error; inbound_calls was NOT refreshed for this date. '
            + (inboundRes.errorMessage ? 'Error: ' + inboundRes.errorMessage + '. '   // NR-1
              : 'See the cdr-import execution log for the underlying exception. ')
            + 'Re-import the date (or run backfillInboundCalls) once fixed.');
        } catch (notifyErr) { /* best-effort */ }
      } else if (inboundRes && inboundRes.unreachable) {
        // C-2: the zero-record delete-only pass (skipped:0, so the branch
        // below can't see it) couldn't reach Neon -- the date's stale rows,
        // if any, are still there. Same signal as the records-skipped
        // unreachable case; a later re-import of the date clears them.
        setNeonStatus_('unreachable');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Inbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - inboundStart,
            notes: dateObj.toDateString() + ' | Neon unreachable (zero-record day; stale rows, if any, left in place)',
          });
        } catch (logErr) { /* best-effort */ }
      } else if (inboundRes && (inboundRes.allStray || inboundRes.allUnparsed)) {
        // C-1/C-6: the writer REFUSED the zero-record cleanup -- every record
        // the grid yielded was either dated outside the expected date
        // (wrong-day grid) or carried no parseable date at all (timestamp
        // format drift). Either is a source-data signal, not a quiet day:
        // surface it like the DQE expected-date refusal (failure row + email).
        var inbRefuseWhy = inboundRes.allStray
          ? inboundRes.strayCount + ' record(s) ALL dated outside the expected date (wrong-day grid?)'
          : inboundRes.unparsedDropped + ' record(s) ALL with unparseable dates (timestamp format drift?)';
        setNeonStatus_('error');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Inbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - inboundStart,
            notes: dateObj.toDateString() + ' | cleanup refused: ' + inbRefuseWhy,
          });
        } catch (logErr) { /* best-effort */ }
        try {
          notifyNeonWriteFailure('processIntegratedHistory:Inbound (' + dateObj.toDateString() + ')',
            'writeInboundCallsToNeon refused the zero-record cleanup: ' + inbRefuseWhy
            + ' Verify the Call_Legs sheet for this date before re-importing. '
            + 'No inbound_calls rows were deleted.');
        } catch (notifyErr) { /* best-effort */ }
      } else if (inboundRes && inboundRes.cleared) {
        // C-2: a destructive clear (zero-record day shedding stale rows) gets
        // a success row -- rows:0 with a note, so the action is on record.
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Inbound',
            status: 'success',
            rows: 0,
            durationMs: Date.now() - inboundStart,
            notes: dateObj.toDateString() + ' | zero-record day: cleared any stale inbound_calls rows',
          });
        } catch (logErr) { /* best-effort */ }
      } else if (inboundRes && inboundRes.skipped && !inboundRes.inserted) {
        setNeonStatus_('unreachable');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Inbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - inboundStart,
            notes: dateObj.toDateString() + ' | Neon unreachable (' + inboundRes.skipped + ' records skipped)',
          });
        } catch (logErr) { /* best-effort */ }
      } else if (inboundRes && inboundRes.inserted) {
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Inbound',
            // PC-10: rows written WITHOUT caller_hash are a degraded capture
            // (callbacks + insurer labels blind) -- a failure the Health page
            // and PipelineWatch can see, not a quiet success.
            status: inboundRes.hashless ? 'failure' : 'success',
            rows: inboundRes.inserted,
            durationMs: Date.now() - inboundStart,
            // C-6: partial unparsed drops ride the success row's notes (the
            // F9 unparsedStartCount discipline) so a creeping format drift is
            // visible before it reaches the all-unparsed refusal above.
            notes: dateObj.toDateString() + ((inboundRes.unparsedDropped || 0) > 0
              ? ' | ' + inboundRes.unparsedDropped + ' record(s) dropped (unparseable dates)' : '')
              + perCallHashlessNote_(inboundRes),
          });
        } catch (logErr) { /* best-effort */ }
      }
      // inserted=0 + skipped=0 with no cleared/unreachable/allStray marker
      // (no inbound legs in the day's data, nothing to clean) logs no row --
      // matches the other blocks' "only rows>0 get a row" rule.
    }
  } catch (inboundErr) {
    var inboundMsg = (inboundErr && inboundErr.message) ? inboundErr.message : String(inboundErr);
    console.log('processIntegratedHistory: inbound_calls capture failed (best-effort): ' + inboundMsg);
    setNeonStatus_('error');
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'processIntegratedHistory:Inbound',
        status: 'failure',
        rows: null,
        durationMs: Date.now() - inboundStart,
        notes: dateObj.toDateString() + ' | ' + inboundMsg,
      });
    } catch (logErr) { /* best-effort */ }
    try {
      notifyNeonWriteFailure('processIntegratedHistory:Inbound (' + dateObj.toDateString() + ')', inboundMsg);
    } catch (notifyErr) { /* best-effort */ }
  }

  // Outbound-call capture (Option B: the per-call outbound twin feeding the
  // Caller Lookup communication history -- outboundCalls.js). Same
  // best-effort isolation, L2 authoritative per-date replace, and P-1
  // expected-date guard as the inbound block above; reuses the SAME Raw Data
  // display rows when the inbound block already read them (var hoisting makes
  // inboundLegs function-scoped; it's undefined if that read threw).
  // outbound_calls has NO sheet primary, so failures log a
  // `processIntegratedHistory:Outbound` Pipeline Health row + email (the F9
  // rationale).
  var outboundStart = Date.now();
  try {
    var outboundLegs = (typeof inboundLegs !== 'undefined' && inboundLegs) ? inboundLegs : null;
    if (!outboundLegs && rawDataSheet && rawDataSheet.getLastRow() > 1) {
      outboundLegs = rawDataSheet.getDataRange().getDisplayValues();
      outboundLegs.shift();
    }
    if (outboundLegs && outboundLegs.length) {
      var outboundExpectedIso = dateObj.getFullYear() + '-'
        + ('0' + (dateObj.getMonth() + 1)).slice(-2) + '-'
        + ('0' + dateObj.getDate()).slice(-2);
      var outboundRes = writeOutboundCallsToNeon(outboundLegs,
        { authoritative: true, expectedDateIso: outboundExpectedIso });
      console.log('processIntegratedHistory: outbound_calls -> ' + JSON.stringify(outboundRes));
      if (outboundRes && outboundRes.error) {
        setNeonStatus_('error');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Outbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - outboundStart,
            notes: dateObj.toDateString() + ' | writer reported error: '   // NR-1
              + (outboundRes.errorMessage || '(see cdr-import execution log)'),
          });
        } catch (logErr) { /* best-effort */ }
        try {
          notifyNeonWriteFailure('processIntegratedHistory:Outbound (' + dateObj.toDateString() + ')',
            'writeOutboundCallsToNeon reported an error; outbound_calls was NOT refreshed for this date. '
            + (outboundRes.errorMessage ? 'Error: ' + outboundRes.errorMessage + '. '   // NR-1
              : 'See the cdr-import execution log for the underlying exception. ')
            + 'Re-import the date (or run backfillOutboundCalls) once fixed.');
        } catch (notifyErr) { /* best-effort */ }
      } else if (outboundRes && outboundRes.unreachable) {
        // C-2: zero-record delete-only pass, Neon unreachable (skipped:0 so
        // the branch below can't see it) -- stale rows left in place.
        setNeonStatus_('unreachable');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Outbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - outboundStart,
            notes: dateObj.toDateString() + ' | Neon unreachable (zero-record day; stale rows, if any, left in place)',
          });
        } catch (logErr) { /* best-effort */ }
      } else if (outboundRes && (outboundRes.allStray || outboundRes.allUnparsed)) {
        // C-1/C-6: refused zero-record cleanup -- wrong-day grid OR
        // all-unparsed dates (format drift). Same surfacing as inbound.
        var obRefuseWhy = outboundRes.allStray
          ? outboundRes.strayCount + ' record(s) ALL dated outside the expected date (wrong-day grid?)'
          : outboundRes.unparsedDropped + ' record(s) ALL with unparseable dates (timestamp format drift?)';
        setNeonStatus_('error');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Outbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - outboundStart,
            notes: dateObj.toDateString() + ' | cleanup refused: ' + obRefuseWhy,
          });
        } catch (logErr) { /* best-effort */ }
        try {
          notifyNeonWriteFailure('processIntegratedHistory:Outbound (' + dateObj.toDateString() + ')',
            'writeOutboundCallsToNeon refused the zero-record cleanup: ' + obRefuseWhy
            + ' Verify the Call_Legs sheet for this date before re-importing. '
            + 'No outbound_calls rows were deleted.');
        } catch (notifyErr) { /* best-effort */ }
      } else if (outboundRes && outboundRes.cleared) {
        // C-2: destructive clear on record (zero-record day shed stale rows).
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Outbound',
            status: 'success',
            rows: 0,
            durationMs: Date.now() - outboundStart,
            notes: dateObj.toDateString() + ' | zero-record day: cleared any stale outbound_calls rows',
          });
        } catch (logErr) { /* best-effort */ }
      } else if (outboundRes && outboundRes.skipped && !outboundRes.inserted) {
        setNeonStatus_('unreachable');
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Outbound',
            status: 'failure',
            rows: null,
            durationMs: Date.now() - outboundStart,
            notes: dateObj.toDateString() + ' | Neon unreachable (' + outboundRes.skipped + ' records skipped)',
          });
        } catch (logErr) { /* best-effort */ }
      } else if (outboundRes && outboundRes.inserted) {
        try {
          logPipelineHealthWithFallback_(targetSS, {
            step: 'processIntegratedHistory:Outbound',
            status: outboundRes.hashless ? 'failure' : 'success',   // PC-10
            rows: outboundRes.inserted,
            durationMs: Date.now() - outboundStart,
            notes: dateObj.toDateString() + ((outboundRes.unparsedDropped || 0) > 0
              ? ' | ' + outboundRes.unparsedDropped + ' record(s) dropped (unparseable dates)' : '')
              + perCallHashlessNote_(outboundRes),
          });
        } catch (logErr) { /* best-effort */ }
      }
    }
  } catch (outboundErr) {
    var outboundMsg = (outboundErr && outboundErr.message) ? outboundErr.message : String(outboundErr);
    console.log('processIntegratedHistory: outbound_calls capture failed (best-effort): ' + outboundMsg);
    setNeonStatus_('error');
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'processIntegratedHistory:Outbound',
        status: 'failure',
        rows: null,
        durationMs: Date.now() - outboundStart,
        notes: dateObj.toDateString() + ' | ' + outboundMsg,
      });
    } catch (logErr) { /* best-effort */ }
    try {
      notifyNeonWriteFailure('processIntegratedHistory:Outbound (' + dateObj.toDateString() + ')', outboundMsg);
    } catch (notifyErr) { /* best-effort */ }
  }
  }

  // Deferred mode: enqueue this date for the off-path runNeonMirror_ trigger
  // (best-effort). Only when at least one sheet block produced rows.
  if (neonDeferred && (cdrCount || qpathCount || qcdCount || csrCount || dqeCount)) {
    if (typeof enqueueNeonMirror_ === 'function') enqueueNeonMirror_(targetSS, dateObj);
  }

  return {
  summaryLog,
  counts: { cdr: cdrCount, qpath: qpathCount, qcd: qcdCount, csr: csrCount, dqe: dqeCount, neon: neonStatus }
  };
}


// -------------------------------------------------------------------------
// HELPERS
// -------------------------------------------------------------------------

/**
 * Parses a date value from Pending Archive column A.
 * Handles both ISO string ("yyyy-MM-dd") and legacy Date objects
 * for backward compatibility with any rows written before this fix.
 * Uses local midnight (noon) to avoid UTC offset shift.
 * @param  {string|Date} val
 * @returns {Date}
 */
/**
 * BRS-7: a Pending Archive NUMBER cell back as the number that was queued,
 * whatever format that reused cell carries. The stored value is the truth and
 * the display only a rendering of it: a number is returned as is; a Date is a
 * number sitting under a leftover date / time / duration format, handed back
 * by Apps Script as a 1899-12-30-epoch Date built in the SPREADSHEET's TZ, so
 * it is read back in that TZ and turned into its serial again; text (a
 * plain-text cell) is parsed, then the display. Returns null when the cell
 * holds no number.
 */
function pendingNumber_(raw, disp, tz) {
  if (typeof raw === 'number') return isFinite(raw) ? raw : null;
  if (raw && typeof raw.getTime === 'function') {
    if (isNaN(raw.getTime())) return null;
    const p = Utilities.formatDate(raw, tz, 'yyyy-MM-dd HH:mm:ss').split(/[- :]/).map(Number);
    const serial = (Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]) - Date.UTC(1899, 11, 30)) / 86400000;
    return isFinite(serial) ? serial : null;
  }
  const texts = [raw, disp];
  for (let i = 0; i < texts.length; i++) {
    const s = String(texts[i] == null ? '' : texts[i]).trim();
    if (!s) continue;
    const n = Number(s);
    if (isFinite(n)) return n;
  }
  return null;
}

/**
 * BRS-7: a Pending Archive COUNT cell. Counts are whole numbers, so a count
 * recovered from a Date is rounded -- that absorbs the sub-hour local-mean-time
 * offset a 1899-epoch Date can carry (the INV-02 class). No number = 0, as the
 * archive has always written.
 */
function pendingCount_(raw, disp, tz) {
  const n = pendingNumber_(raw, disp, tz);
  if (n === null) return 0;
  return (raw && typeof raw.getTime === 'function') ? Math.round(n) : n;
}

/**
 * AA-1: a Pending Archive wait cell back as a DAY FRACTION, whatever format
 * that reused cell carries. A number is already one; a Date (a time-formatted
 * cell) is a 1899-epoch Date built in the SPREADSHEET's TZ, so it is read back
 * in that TZ (formatting it in the script TZ adds the INV-02 phantom offset);
 * text goes through parseDurationDecimal, as the engine's own input does.
 * An empty cell stays '' -- the daily path writes the engine's '' as is.
 */
function pendingDayFraction_(raw, disp, tz) {
  if (typeof raw === 'number') return isFinite(raw) ? raw : 0;
  if (raw && typeof raw.getTime === 'function') {
    if (isNaN(raw.getTime())) return 0;
    const p = Utilities.formatDate(raw, tz, 'HH:mm:ss').split(':');
    return (Number(p[0]) * 3600 + Number(p[1]) * 60 + Number(p[2])) / 86400;
  }
  let s = String(raw == null ? '' : raw).trim();
  if (!s) s = String(disp == null ? '' : disp).trim();
  if (!s) return '';
  return parseDurationDecimal(s);
}

/**
 * AA-1: a Pending Archive wait cell back as the "H:MM:SS" text the daily path
 * writes (QCD Longest Wait is queued as the source's own text, which Sheets
 * coerces). Text that stayed text is returned as it was.
 */
function pendingWaitText_(raw, disp, tz) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  const f = pendingDayFraction_(raw, disp, tz);
  if (f === '') return '';
  const t = Math.round(f * 86400);
  return Math.floor(t / 3600) + ':' + String(Math.floor((t % 3600) / 60)).padStart(2, '0')
    + ':' + String(t % 60).padStart(2, '0');
}

function parsePendingDate(val) {
  if (val instanceof Date) return val; // backward compat for pre-fix rows
  const parts = String(val).split('-');
  if (parts.length === 3) return new Date(+parts[0], +parts[1] - 1, +parts[2], 12, 0, 0);
  return new Date(val);
}

// CDR / Q Path / QCD / CSR Historical Data hold their date in col 3;
// DQE Historical Data holds it in col 2. Default keeps backward
// compatibility for the four legacy callers; pass 2 explicitly for DQE.
/**
 * P-8: parse a non-Date history date cell WITHOUT the UTC-midnight trap.
 * `new Date("2026-05-19")` parses ISO-shaped TEXT as UTC midnight, which is
 * the PREVIOUS day in America/Chicago -- so an ISO-typed text cell (the
 * README-sanctioned paste-old-rows flow can leave them) made the dup-guard
 * report the wrong day and the force-delete silently no-op (duplicate row
 * sets on re-import; the F-3/F-10 date-comparison-coercion class). ISO
 * shapes get a LOCAL-noon construction; everything else keeps the legacy
 * `new Date(v)` parse (M/D/YYYY strings already parse local).
 */
/**
 * P-8 (broad-scan 2026-09-17): Raw Data staging coercion. Only a cell that
 * LOOKS numeric (an optional sign, digits, an optional decimal part) becomes
 * a Number; whitespace-only is empty (`Number(" ")` used to stage as 0, a
 * phantom zero in a duration or count column); everything else stays text.
 */
/**
 * ST2 (broad-scan 259, E4): THE calendar day of one leg's START_TIME display
 * cell (col C) -- "M/D/YYYY ...", "M/D/YY ..." or ISO -- as 'YYYY-MM-DD';
 * null when the cell is empty or unrecognized (such a row is UNDATED, never a
 * stray). PURE. Duplicated byte-for-byte in cdr-report/queueOverlapAudit.js;
 * scripts/check-duplicated-files.sh fails on drift.
 */
function rawGridDayIso_(cell) {
  var v = String(cell == null ? '' : cell).trim();
  if (!v) return null;
  var datePart = v.split(/\s+/)[0];
  var m = datePart.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  var p = datePart.split('/');
  if (p.length === 3 && /^\d+$/.test(p[0]) && /^\d+$/.test(p[1]) && /^\d+$/.test(p[2])) {
    var y = p[2].length === 2 ? 2000 + Number(p[2]) : Number(p[2]);
    return y + '-' + ('0' + Number(p[0])).slice(-2) + '-' + ('0' + Number(p[1])).slice(-2);
  }
  return null;
}

/**
 * ST2 (broad-scan 259, E4): THE day of a Raw Data / Call_Legs display grid
 * (header row first; col C = leg START_TIME). A source tab holds one day's
 * legs plus a few carry-over legs from the day before (P-7), which may sort
 * FIRST (the ING-7 shape) -- so the grid's day is the MAJORITY date, never
 * the first row's. Ties go to the later date. Returns { dateIso, rows (the
 * header, every row on dateIso and every undated row), strays, strayByDay
 * {iso: n}, counts {iso: n}, total (dated rows) }. PURE.
 *
 * One rule for every reader that asks "which day is this grid, and which legs
 * are strays": PIPE-3's tab-date check (sourceCallDateCounts_), the CSR daily
 * engine and its repair (csrRepairDayRows_), and the read-only diagnostics --
 * diagnoseQcdVsDqe, queueSplitSample and (its cdr-report copy) the overlap
 * audit. Deliberately NOT here (owner ruling 2026-10-15, E4): CDR Output, QCD
 * and Q Path still COUNT carry-over legs, and the builders that drop them
 * (DQE, Direct, the per-call writers) keep their own per-record date checks,
 * so no stored figure changes. Duplicated in cdr-report/queueOverlapAudit.js.
 */
function rawGridDay_(grid) {
  var counts = {}, rowIso = [], total = 0;
  for (var i = 1; i < (grid || []).length; i++) {
    var iso = rawGridDayIso_((grid[i] || [])[2]);
    rowIso.push(iso);
    if (iso) { counts[iso] = (counts[iso] || 0) + 1; total++; }
  }
  var best = null;
  Object.keys(counts).forEach(function (k) {
    if (best === null || counts[k] > counts[best] || (counts[k] === counts[best] && k > best)) best = k;
  });
  var rows = (grid && grid.length) ? [grid[0]] : [], strays = 0, strayByDay = {};
  for (var j = 1; j < (grid || []).length; j++) {
    var ri = rowIso[j - 1];
    if (!ri || ri === best) rows.push(grid[j]);
    else { strays++; strayByDay[ri] = (strayByDay[ri] || 0) + 1; }
  }
  return { dateIso: best, rows: rows, strays: strays, strayByDay: strayByDay, counts: counts, total: total };
}

/**
 * PIPE-3: the calendar days of the source grid's call START times (col C,
 * the column every engine decodes with simulateSplitCol2), most common first.
 * Since ST2 a view over rawGridDay_ (one date rule). Pure -- unit-tested.
 */
function sourceCallDateCounts_(grid) {
  var d = rawGridDay_(grid);
  var days = Object.keys(d.counts).sort(function (a, b) { return d.counts[b] - d.counts[a] || (a < b ? -1 : 1); });
  return { counts: d.counts, total: d.total, days: days };
}

/**
 * PIPE-3: refuse a source tab whose calls are mostly on ANOTHER day. A few
 * legs from the day before are normal (the P-7 carry-over), so the rule is
 * "the tab's date must be the most common call date", not "every row". A grid
 * with no parseable start time is left to the existing empty-source handling.
 */
function assertSourceDateMatchesTab_(grid, dateObj, tabName) {
  const c = sourceCallDateCounts_(grid);
  if (!c.total || !dateObj || isNaN(dateObj.getTime())) return;
  const exp = dateObj.getFullYear() + '-' + ('0' + (dateObj.getMonth() + 1)).slice(-2) + '-'
    + ('0' + dateObj.getDate()).slice(-2);
  const top = c.days[0];
  if ((c.counts[exp] || 0) >= c.counts[top]) return;
  throw new Error('Source date mismatch: ' + (tabName || 'the source tab') + ' is dated ' + exp
    + ' but ' + c.counts[top] + ' of its ' + c.total + ' calls are on ' + top
    + ' (only ' + (c.counts[exp] || 0) + ' on ' + exp + '). Nothing was deleted or written -- '
    + 'rename the tab or re-download the right day, then import again.');
}

// CAP-3 (broad-scan 2026-11-09): every engine reads the feed by FIXED column
// index (DQE_C, IC_COL, the calc engines) and nothing checked that the
// provider's export still had those columns there. One column inserted after
// Start Time gave 48 zero QCD rows, zero DQE rows and zero inbound records,
// each under a success row -- and the QCD date kept the freshness pill green.
// The header TEXT is not known to this code, so the check is on the VALUES
// the engines themselves depend on, and only on PRESENCE (never "every row
// must match") so an unfamiliar value can never refuse a good day:
//   col C (2)   holds a call start time on at least half the data rows;
//   col F (5)   holds at least one Incoming / Outgoing / Internal;
//   cols X / Z (23 / 25) hold at least one "Missed" or "Answered".
// A shifted grid has none of the second or third. Grids under
// SOURCE_LAYOUT_MIN_ROWS_ data rows are not judged (a tiny day proves nothing
// either way), and the Missed / Answered rule waits for
// SOURCE_LAYOUT_FLAGS_MIN_ROWS_ rows: a quiet weekend tab can genuinely hold a
// few dozen legs with neither, a workday (thousands of legs) cannot -- and a
// format change shifts the workdays too. PURE: returns '' or the sentence the
// refusal shows.
var SOURCE_LAYOUT_MIN_ROWS_ = 20;
var SOURCE_LAYOUT_FLAGS_MIN_ROWS_ = 200;
function sourceLayoutProblem_(grid) {
  // R1 (G1b): a raw RingCentral export under a Call_Legs name, however short --
  // the row floor below would let a day of a few test calls through.
  if (typeof rcIsCallRecordsGrid_ === 'function' && rcIsCallRecordsGrid_(grid)) {
    return 'the rows are a raw RingCentral export, not a Call_Legs day (CDR Tools -> RingCentral -> Keep this export)';
  }
  var rows = 0, dated = 0, dirKnown = 0, flags = 0, sample = '';
  for (var i = 1; i < (grid || []).length; i++) {
    var r = grid[i] || [];
    if (String(r[0] == null ? '' : r[0]).trim() === '' && String(r[2] == null ? '' : r[2]).trim() === '') continue;
    rows++;
    if (rawGridDayIso_(r[2])) dated++;
    var dir = String(r[5] == null ? '' : r[5]).trim();
    if (dir === 'Incoming' || dir === 'Outgoing' || dir === 'Internal') dirKnown++;
    else if (!sample && dir) sample = dir;
    if (String(r[23] == null ? '' : r[23]).trim() === 'Missed' || String(r[25] == null ? '' : r[25]).trim() === 'Answered') flags++;
  }
  if (rows < SOURCE_LAYOUT_MIN_ROWS_) return '';
  if (dated * 2 < rows) {
    return 'column C should hold each call\'s start time, but only ' + dated + ' of ' + rows + ' rows have one there';
  }
  if (!dirKnown) {
    return 'column F should hold Incoming / Outgoing / Internal, but none of ' + rows + ' rows does'
      + (sample ? ' (it holds values like "' + sample.slice(0, 40) + '")' : '');
  }
  if (!flags && rows >= SOURCE_LAYOUT_FLAGS_MIN_ROWS_) {
    return 'columns X and Z should hold "Missed" / "Answered", but none of ' + rows + ' rows has either';
  }
  return '';
}

/** CAP-3: refuse a source whose columns are not where the engines read them. */
function assertSourceLayout_(grid, tabName) {
  const why = sourceLayoutProblem_(grid);
  if (!why) return;
  throw new Error('Source layout mismatch: in ' + (tabName || 'the source tab') + ' ' + why
    + '. The export\'s columns look moved or missing, so every figure would be computed from the wrong '
    + 'cells. Nothing was deleted or written -- compare the tab\'s header row with an earlier day\'s, '
    + 'fix the export, then import again.');
}

function stageRawDataCell_(cell) {
  if (cell === "" || cell === null || cell === undefined) return "";
  if (typeof cell === 'number') return cell;
  const s = String(cell);
  const t = s.trim();
  if (!t) return "";
  return /^[-+]?\d+(\.\d+)?$/.test(t) ? Number(t) : cell;
}

function parseHistoryDateCell_(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
  return new Date(v);
}

// P-12 (broad-scan 2026-09-17): ONE date resolver for the history sheets.
// The key is the calendar day in the SPREADSHEET's TZ ('yyyy-MM-dd'), read
// from DISPLAY values -- what the writer (dateAtSheetMidnight_), the DQE
// dup-guard and the census all key on. The previous getValues()+toDateString
// (script TZ) agreed with them only while a Mexico-City midnight landed on the
// same Chicago day, which an R46-shaped cell breaks: the force-delete and the
// dup-guard would then key DIFFERENT rows for the same date.
function historyDateKey_(dateObj, tz) {
  return Utilities.formatDate(dateObj, tz || Session.getScriptTimeZone(), 'yyyy-MM-dd');
}
// Display string -> ISO day. Accepts the two sheet renders (ISO / M/D/YYYY, a
// trailing time part tolerated), M/D/YY, and -- for a raw Date render such as
// a fixture's -- anything Date can parse, keyed in the sheet's TZ. Null = unparsed.
function historyCellIso_(disp, tz) {
  const s = String(disp == null ? '' : disp).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  const p2 = function (n) { return (Number(n) < 10 ? '0' : '') + Number(n); };
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,].*)?$/);
  if (m) return m[3] + '-' + p2(m[1]) + '-' + p2(m[2]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
  if (m) { const yy = Number(m[3]); return (yy < 70 ? 2000 + yy : 1900 + yy) + '-' + p2(m[1]) + '-' + p2(m[2]); }
  const d = new Date(s);
  if (!isNaN(d.getTime())) return historyDateKey_(d, tz);
  return null;
}
function historySheetTz_(sheetOrSs) {
  try {
    if (sheetOrSs && typeof sheetOrSs.getSpreadsheetTimeZone === 'function') return sheetOrSs.getSpreadsheetTimeZone();
    const p = sheetOrSs && typeof sheetOrSs.getParent === 'function' ? sheetOrSs.getParent() : null;
    if (p && typeof p.getSpreadsheetTimeZone === 'function') return p.getSpreadsheetTimeZone();
  } catch (e) {}
  return Session.getScriptTimeZone();
}

function checkHistoryForDate(targetSS, sheetName, importDateObj, dateColIndex) {
  const col = dateColIndex || 3;
  const histSheet = targetSS.getSheetByName(sheetName);
  if (!histSheet || histSheet.getLastRow() < 2) return false;
  const tz = historySheetTz_(targetSS);
  const dates     = histSheet.getRange(2, col, histSheet.getLastRow() - 1, 1).getDisplayValues().flat();
  const targetKey = historyDateKey_(importDateObj, tz);
  return dates.some(d => historyCellIso_(d, tz) === targetKey);
}

function buildHistoryDateSet(targetSS, sheetName, dateColIndex) {
  const col = dateColIndex || 3;
  const sheet  = targetSS.getSheetByName(sheetName);
  const result = new Set();
  if (!sheet || sheet.getLastRow() < 2) return result;
  const tz = historySheetTz_(targetSS);
  const dates = sheet.getRange(2, col, sheet.getLastRow() - 1, 1).getDisplayValues().flat();
  dates.forEach(d => {
    const iso = historyCellIso_(d, tz);
    if (iso) result.add(iso);
  });
  return result;
}

/**
 * Idempotency filter for processBatchArchive. Drops any batch rows
 * whose date (column index 2 in every *Batch array, written to the
 * sheet's col 3) is already present in the target history sheet.
 *
 * Normally returns the batch unchanged -- queueToPendingArchive gates
 * on the per-sheet existence flags, so already-archived dates aren't
 * queued. The filter only removes rows on a recovery re-run, where a
 * prior partial failure left Pending Archive un-cleared after some
 * sheets were already written. Each sheet's append is one atomic
 * setValues, so a date is all-or-nothing per sheet and date-level
 * dedup is sufficient.
 */
function dedupeAlreadyArchived_(targetSS, batch, sheetName) {
  if (!batch || !batch.length) return batch || [];
  const seen = buildHistoryDateSet(targetSS, sheetName, 3);
  if (!seen.size) return batch;
  const tz = historySheetTz_(targetSS);
  const kept = batch.filter(function (r) {
    const d = r[2];
    // P-12: same ISO / sheet-TZ key as the set (a Date batch cell keyed the
    // sheet's way; a text cell through the display parser).
    const key = (d && typeof d.getTime === 'function') ? historyDateKey_(d, tz) : historyCellIso_(d, tz);
    return !seen.has(key);
  });
  if (kept.length !== batch.length) {
    console.log('dedupeAlreadyArchived_ [' + sheetName + ']: skipped '
      + (batch.length - kept.length) + ' already-archived row(s) on re-run.');
  }
  return kept;
}


function deleteHistoricalRowsForDate(sheet, dateObj, dateColIndex) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;

  // R38: this used to read EVERY column of EVERY row, keep the non-matching
  // rows, and rewrite all of them (27k rows on the CDR sheet -- ~1 min per
  // big sheet on a Manual Export, and a setValues pass over untouched cells,
  // which is the coercion class the plain-text protections defend against).
  // It now reads ONLY the date column, runs the IDENTICAL match (Date branch
  // + the P-8 parseHistoryDateCell_ branch), deletes the matching rows as
  // contiguous blocks bottom-up, and re-pads the sheet to its previous
  // getMaxRows so the post-state is indistinguishable from the old padded
  // rewrite for any downstream reader. The removed count (which the P26
  // loss guards key on) and the log line keep their shape.
  // P-12: DISPLAY values keyed in the sheet's TZ -- the same resolver as the
  // exists-check and the bulk cache (historyCellIso_ / historyDateKey_).
  const tz = historySheetTz_(sheet);
  const targetKey = historyDateKey_(dateObj, tz);
  const dates = sheet.getRange(2, dateColIndex, lastRow - 1, 1).getDisplayValues();

  const matchRows = [];   // 1-based sheet row numbers
  for (let i = 0; i < dates.length; i++) {
    if (historyCellIso_(dates[i][0], tz) === targetKey) matchRows.push(i + 2);
  }
  if (matchRows.length === 0) return 0;

  const blocks = [];   // [startRow, count], ascending
  let start = matchRows[0], prev = matchRows[0];
  for (let k = 1; k < matchRows.length; k++) {
    if (matchRows[k] === prev + 1) { prev = matchRows[k]; continue; }
    blocks.push([start, prev - start + 1]);
    start = prev = matchRows[k];
  }
  blocks.push([start, prev - start + 1]);

  console.log(
    `deleteHistoricalRowsForDate [${sheet.getName()}]: ` +
    `removing ${matchRows.length} rows for ${targetKey} in ${blocks.length} block(s), ` +
    `keeping ${lastRow - 1 - matchRows.length} rows.`
  );

  const maxBefore = sheet.getMaxRows();
  for (let bi = blocks.length - 1; bi >= 0; bi--) sheet.deleteRows(blocks[bi][0], blocks[bi][1]);
  const maxAfter = sheet.getMaxRows();
  if (maxAfter < maxBefore) sheet.insertRowsAfter(maxAfter, maxBefore - maxAfter);

  return matchRows.length;
}

// -------------------------------------------------------------------------
// ING-4: catch-up import of every unprocessed Call_Legs sheet
// -------------------------------------------------------------------------

// Only sheets dated within this many days of TODAY are candidates -- the
// retention prune keeps ~14 days, and `lastSheets` holds the last 60 processed
// names, so anything older is either processed or a deliberately held recovery
// tab (Operator State #43) the operator imports by hand.
// PIPE-2 (broad-scan 2026-10-01): the window used to end at the NEWEST tab
// name, so one future-dated or mistyped tab (Call_Legs_2026-10-30 uploaded on
// 09-30) pushed every real date below the floor and the import went silently
// quiet ("MISSING"). It now ends at TODAY, and a tab dated after today is never
// a candidate (nor an anchor).
var PENDING_IMPORT_WINDOW_DAYS_ = 14;
var PENDING_IMPORT_HANDLER_ = 'runPendingImportCatchUp_';

// PIPE-1 (broad-scan 2026-10-01): a date whose import returns "ERROR: ..." was
// never remembered, so the oldest-first loop retried the SAME date up to 31
// times per trigger (31 failure rows + 31 emails on the shared mail quota) and
// never reached a newer date until the bad tab aged out -- one header-only
// Call_Legs tab stopped all ingest for up to 14 days. Now a failing date is
// skipped for the rest of the run, its attempts are counted in the
// PENDING_IMPORT_FAILURES ledger ({iso: {n, at, err}}), only its FIRST failure
// emails, and after PENDING_IMPORT_MAX_ATTEMPTS_ runs it is PARKED: no longer
// retried automatically, announced once by an `autoImport:parked` FAILURE row
// (Health flags it; PipelineWatch pushes it). The operator fixes the tab
// (re-upload) and runs Manual Processing for that date, or deletes the tab; the
// ledger entry clears itself once the tab is gone or processed, and an
// `autoImport:parked` SUCCESS row is logged when no parked date remains.
var PENDING_IMPORT_FAILS_PROP_ = 'PENDING_IMPORT_FAILURES';
var PENDING_IMPORT_MAX_ATTEMPTS_ = 3;

/** Today in the script TZ ('YYYY-MM-DD'); a seam for the unit suite. */
function pendingImportTodayIso_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function pendingImportFailsRead_() {
  try {
    const m = JSON.parse(PropertiesService.getScriptProperties().getProperty(PENDING_IMPORT_FAILS_PROP_) || '{}');
    return (m && typeof m === 'object') ? m : {};
  } catch (e) { return {}; }
}
function pendingImportFailsWrite_(map) {
  try {
    const props = PropertiesService.getScriptProperties();
    if (Object.keys(map).length) props.setProperty(PENDING_IMPORT_FAILS_PROP_, JSON.stringify(map));
    else props.deleteProperty(PENDING_IMPORT_FAILS_PROP_);
  } catch (e) {
    console.warn('pendingImportFailsWrite_ failed (non-fatal): ' + (e && e.message ? e.message : e));
  }
}
function pendingImportParked_(map, iso) {
  return !!(map[iso] && Number(map[iso].n) >= PENDING_IMPORT_MAX_ATTEMPTS_);
}

/**
 * PURE (unit-tested). Given every sheet NAME in the source workbook and the
 * `lastSheets` memo, returns the unprocessed Call_Legs dates ('YYYY-MM-DD'),
 * OLDEST first, limited to the window ending at `todayIso` (PIPE-2; omitted =
 * the newest tab's date, the pre-PIPE-2 anchor kept only for that default).
 * A tab dated after `todayIso` is never returned.
 */
function pendingCallLegsDates_(sheetNames, lastKnown, windowDays, todayIso) {
  var re = /^Call_Legs_(\d{4}-\d{2}-\d{2})$/i;
  var known = {};
  (lastKnown || []).forEach(function (n) { known[String(n)] = true; });
  var dates = [];
  (sheetNames || []).forEach(function (n) {
    var m = String(n).match(re);
    if (m && !(todayIso && m[1] > todayIso)) dates.push({ name: String(n), iso: m[1] });
  });
  if (!dates.length) return [];
  dates.sort(function (a, b) { return a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0; });
  var anchor = todayIso || dates[dates.length - 1].iso;
  var p = anchor.split('-').map(Number);
  var floor = new Date(Date.UTC(p[0], p[1] - 1, p[2] - (Number(windowDays) || PENDING_IMPORT_WINDOW_DAYS_)));
  var floorIso = floor.getUTCFullYear() + '-' + ('0' + (floor.getUTCMonth() + 1)).slice(-2)
    + '-' + ('0' + floor.getUTCDate()).slice(-2);
  return dates.filter(function (d) { return !known[d.name] && d.iso >= floorIso; })
    .map(function (d) { return d.iso; });
}

/**
 * ING-4. Runs INSIDE the caller's script lock. Imports each pending date
 * oldest-first through processNewImport(false, date), re-reading `lastSheets`
 * before each so a date another run finished is not repeated. Stops starting
 * new dates once another one would not fit the bulk time budget
 * (bulkTimeLimitMs_, Operator State #70) and schedules a one-shot catch-up for
 * the rest. A date that fails is skipped for the rest of the run and, after
 * PENDING_IMPORT_MAX_ATTEMPTS_ runs, parked (PIPE-1). Returns the LAST outcome
 * (the onChange toast reads it).
 */
function processPendingImports_() {
  const t0 = Date.now();
  const budget = bulkTimeLimitMs_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const todayIso = pendingImportTodayIso_();
  let last = 'MISSING';
  let lastMs = 0;
  const done = [];
  const failedThisRun = {};
  const fails = pendingImportFailsRead_();
  const parkedBefore = Object.keys(fails).some(function (k) { return pendingImportParked_(fails, k); });
  let failsChanged = false;
  for (let guard = 0; guard < 31; guard++) {
    const lastKnown = JSON.parse(PropertiesService.getScriptProperties().getProperty('lastSheets') || '[]');
    const names = ss.getSheets().map(function (sh) { return sh.getName(); });
    // Ledger self-cleaning: an entry whose tab is gone or now processed is done.
    Object.keys(fails).forEach(function (iso) {
      const name = 'Call_Legs_' + iso;
      if (names.indexOf(name) === -1 || lastKnown.indexOf(name) !== -1) { delete fails[iso]; failsChanged = true; }
    });
    const pending = pendingCallLegsDates_(names, lastKnown, PENDING_IMPORT_WINDOW_DAYS_, todayIso)
      .filter(function (iso) { return !failedThisRun[iso] && !pendingImportParked_(fails, iso); });
    if (!pending.length) break;
    if (done.length && (Date.now() - t0) + lastMs * 1.5 > budget) {
      console.log('processPendingImports_: ' + pending.length + ' date(s) still pending ('
        + pending.join(', ') + ') -- out of time budget; catch-up scheduled.');
      schedulePendingImportCatchUp_(1);
      break;
    }
    const iso = pending[0];
    const prior = fails[iso] ? (Number(fails[iso].n) || 0) : 0;
    const s0 = Date.now();
    last = processNewImport(false, iso, false, null, null, { noAlert: true, noFailureEmail: prior > 0 });
    // PIPE-7 (owner 2026-10-13, option A): see pendingImportPerCallCatchUp_.
    // F7: + the steps that run AFTER the sheet writes (Direct, the CDR/QCD/DQE
    // Neon mirrors) -- see pendingImportDerivedCatchUp_. Both always run.
    let perCallSettled = true;
    if (last === 'ALREADY IN HISTORY') {
      const perCallOk = pendingImportPerCallCatchUp_(iso);
      const derivedOk = pendingImportDerivedCatchUp_(iso);
      perCallSettled = perCallOk && derivedOk;
    }
    lastMs = Date.now() - s0;
    done.push(iso + '=' + String(last).split(' ')[0]);
    if (String(last).indexOf('ERROR') === 0) {
      failedThisRun[iso] = true;
      fails[iso] = { n: prior + 1, at: new Date().toISOString(), err: String(last).slice(0, 200) };
      failsChanged = true;
      if (fails[iso].n >= PENDING_IMPORT_MAX_ATTEMPTS_) pendingImportLogParked_(iso, fails[iso]);
      continue;
    }
    if (!perCallSettled) {
      // Not remembered: the next catch-up retries it, through the same ledger
      // (and the same park after PENDING_IMPORT_MAX_ATTEMPTS_) as a failed import.
      failedThisRun[iso] = true;
      fails[iso] = { n: prior + 1, at: new Date().toISOString(),
                     err: 'catch-up not completed for an already-imported date (PIPE-7 / F7): per-call capture, '
                       + 'Direct Call History or a Neon mirror -- Neon unreachable or a write failed' };
      failsChanged = true;
      if (fails[iso].n >= PENDING_IMPORT_MAX_ATTEMPTS_) pendingImportLogParked_(iso, fails[iso]);
      continue;
    }
    if (fails[iso]) { delete fails[iso]; failsChanged = true; }
    // A date that was ALREADY IN HISTORY (imported by a path that did not
    // record `lastSheets`) or whose sheet vanished must not be retried forever.
    if (last === 'ALREADY IN HISTORY' || last === 'MISSING' || last === 'ALREADY PROCESSED') {
      rememberProcessedSheet_('Call_Legs_' + iso);
    }
  }
  if (failsChanged) {
    pendingImportFailsWrite_(fails);
    const parkedNow = Object.keys(fails).some(function (k) { return pendingImportParked_(fails, k); });
    if (parkedBefore && !parkedNow) {
      try {
        logPipelineHealthWithFallback_(null, {
          step: 'autoImport:parked', status: 'success', rows: 0, durationMs: 0,
          notes: 'no parked Call_Legs date remains (PIPE-1)',
        });
      } catch (logErr) { /* best-effort */ }
    }
  }
  if (done.length > 1) console.log('processPendingImports_: imported ' + done.join(', '));
  return last;
}

/**
 * DCA-6: the Direct build's "8x8 names someone on a roster extension who is on
 * no roster" tail for its Pipeline Health success row ('' when there is none).
 * The dashboard's orphan check reads it, so it is always the note's LAST segment.
 */
function directUnrosteredNote_(dres) {
  try {
    return (typeof dcUnrosteredNote_ === 'function') ? dcUnrosteredNote_(dres && dres.meta) : '';
  } catch (e) { return ''; }
}

/** PC-10: the per-call writers' "no HMAC_SECRET" note for their Pipeline Health row ('' when hashed). */
function perCallHashlessNote_(res) {
  return (res && res.hashless)
    ? ' | WRITTEN WITHOUT phone hashes: HMAC_SECRET is not set in cdr-import -- callbacks and insurer '
      + 'labels are blind; set it to match the dashboard (Operator State #17) and re-import the date'
    : '';
}

/** PIPE-1: one FAILURE row when a date is parked -- Health flags it, PipelineWatch pushes it. */
function pendingImportLogParked_(iso, entry) {
  console.warn('processPendingImports_: Call_Legs_' + iso + ' PARKED after ' + entry.n
    + ' failed imports -- ' + entry.err);
  try {
    logPipelineHealthWithFallback_(null, {
      step: 'autoImport:parked', status: 'failure', rows: null, durationMs: 0,
      notes: iso + ' | parked after ' + entry.n + ' failed imports, no longer retried automatically: '
        + entry.err + ' -- fix or re-upload Call_Legs_' + iso + ' and run Manual Processing for that date, '
        + 'or delete the tab (Operator State #43)',
    });
  } catch (logErr) { /* best-effort */ }
}

/**
 * PIPE-7 (owner 2026-10-13, option A). A daily run killed between the sheet
 * writes and the per-call capture left the date's five history sheets full,
 * so the catch-up's retry returned "ALREADY IN HISTORY" and the date was
 * remembered -- its inbound_calls / outbound_calls rows were never written,
 * and past the ~14-day Call_Legs window they are gone. So for such a date run
 * the NON-force per-call backfills for that one date: each skips a date Neon
 * already holds (icFetchMirroredDates_ / ocFetchMirroredDates_) and writes one
 * it does not, and each logs its own Pipeline Health row.
 *
 * Returns false when either could not finish (Neon unreachable or a write
 * error), so the caller keeps the date pending instead of remembering it.
 */
function pendingImportPerCallCatchUp_(iso) {
  let settled = true;
  const run = function (label, fn) {
    if (typeof fn !== 'function') return;
    try {
      const res = fn(iso, iso, false);
      if (res && (res.unreachable || res.failures)) {
        settled = false;
        console.log('pendingImportPerCallCatchUp_: ' + label + ' for ' + iso + ' not completed ('
          + (res.unreachable ? 'Neon unreachable' : res.failures + ' write failure(s)') + ').');
      } else if (res && res.inserted) {
        console.log('pendingImportPerCallCatchUp_: wrote ' + res.inserted + ' ' + label + ' record(s) for ' + iso
          + ' -- the earlier run had stopped before the per-call capture.');
      }
    } catch (e) {
      settled = false;
      console.warn('pendingImportPerCallCatchUp_: ' + label + ' for ' + iso + ' threw: ' + (e && e.message ? e.message : e));
    }
  };
  run('inbound', typeof backfillInboundCalls === 'function' ? backfillInboundCalls : null);
  run('outbound', typeof backfillOutboundCalls === 'function' ? backfillOutboundCalls : null);
  return settled;
}

/**
 * F7 (broad-scan 2026-10-14): PIPE-7's sibling. A daily run killed after the
 * five history-sheet writes (the hanging-connect kill skips every catch and
 * finally) also never ran the steps that FOLLOW them: Direct Call History
 * (block 6, which ALREADY IN HISTORY does not check) and the CDR / QCD / DQE
 * Neon mirrors (or, in deferred mode, the Neon Mirror Queue row). The catch-up
 * then remembered the date, so with DQE_READ_SOURCE=neon a reachable-but-empty
 * read served a real-looking zero day, and Direct lost the date for good once
 * its Call_Legs tab aged out. For an already-imported date this now:
 *   - rebuilds Direct Call History from the Call_Legs tab when that sheet has
 *     no rows for the date (a refresh-in-window write; Raw Data is untouched,
 *     so the cdr-report safety-net build cannot see a re-staged old date);
 *   - deferred mode: queues the date (the drain mirrors all five types);
 *     inline mode: re-mirrors CDR / QCD / DQE from their sheets -- each an
 *     authoritative per-date replace, so a date Neon already holds is rewritten
 *     with identical rows. Skipped when NEON_HOST is unset (nothing to mirror to).
 * Returns false when any step could not finish, so the caller keeps the date
 * pending (the PIPE-7 ledger, which parks it after PENDING_IMPORT_MAX_ATTEMPTS_).
 */
function pendingImportDerivedCatchUp_(iso) {
  let targetSS;
  try {
    targetSS = SpreadsheetApp.openById(getTargetSsId_());
  } catch (e) {
    console.warn('pendingImportDerivedCatchUp_: target workbook unavailable for ' + iso + ': ' + (e && e.message ? e.message : e));
    return false;
  }
  const p = String(iso).split('-');
  const dateObj = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);   // processNewImport's own shape
  const directOk = pendingImportDirectCatchUp_(targetSS, iso, dateObj);
  const mirrorOk = pendingImportMirrorCatchUp_(targetSS, iso, dateObj);
  return directOk && mirrorOk;
}

/** F7: rebuild Direct Call History for `iso` when the sheet has no rows for it. */
function pendingImportDirectCatchUp_(targetSS, iso, dateObj, opts) {
  if (typeof buildDirectCallFromRaw_ !== 'function') return true;
  // PCC-1 (broad-scan 2026-11-24, scan F1): the SHEET having the date is not
  // the date being whole -- `direct_calls` has no sheet copy, so a Direct write
  // that never reached Neon is rebuilt from the tab here too, while it exists.
  // opts.neonDown: the prune already probed Neon and found it down.
  let why = 'the import that wrote this date stopped before Direct';
  if (checkHistoryForDate(targetSS, 'Direct Call History', dateObj, 2)) {
    const neonState = (typeof dcNeonDirectOwed_ === 'function')
      ? dcNeonDirectOwed_(iso, { neonDown: !!(opts && opts.neonDown) }) : { owed: false };
    if (!neonState.owed) return true;
    if (neonState.unreachable) return false;   // nothing can be rebuilt into Neon now; keep the date owed
    why = 'Neon is missing this date\'s Direct rows -- ' + neonState.reason;
  }
  const configSheet = targetSS.getSheetByName('DO NOT EDIT!');
  const legsSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Call_Legs_' + iso);
  if (!configSheet || !legsSheet) return true;   // the daily block skips on the same terms
  const t0 = Date.now();
  try {
    // The tab's DISPLAY grid is what Raw Data holds after staging (header row
    // included), read as display strings exactly as block 6 reads Raw Data.
    const grid = legsSheet.getDataRange().getDisplayValues().map(function (r) { return r.slice(0, MAX_COLS); });
    if (grid.length < 2) return true;
    const dres = buildDirectCallFromRaw_(targetSS, grid, configSheet, { expectedDate: dateObj });
    const neon = dres.neon || {};
    const neonStr = neon.unreachable ? 'unreachable' : (neon.error ? 'error' : 'ok');
    logPipelineHealthWithFallback_(targetSS, {
      step: 'processIntegratedHistory:Direct', status: 'success', rows: dres.wrote,
      durationMs: Date.now() - t0,
      notes: dateObj.toDateString() + ' | catch-up (F7): ' + why
        + ' | neon=' + neonStr
        + directUnrosteredNote_(dres),   // DCA-6: must stay the LAST segment
    });
    if (neonStr !== 'ok') {
      let configured = false;
      try { configured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST'); } catch (pe) { /* unconfigured */ }
      if (neonStr === 'error' || configured) {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processIntegratedHistory:Direct:neon', status: 'failure', rows: null,
          durationMs: Date.now() - t0,
          notes: dateObj.toDateString() + ' | catch-up (F7): direct_call_history + direct_calls mirror ' + neonStr
            + (neon.error ? (': ' + neon.error) : '') + ' -- sheet wrote ' + dres.wrote
            + ' rows; the date stays owed and is retried while its Call_Legs tab exists (PCC-1).',
        });
        // PCC-1: the per-call list has no other source than the tab -- a Neon
        // miss is NOT done, or the prune deletes the tab and loses it.
        return false;
      }
    }
    return true;
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    console.warn('pendingImportDirectCatchUp_: Direct for ' + iso + ' failed: ' + msg);
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: 'processIntegratedHistory:Direct', status: 'failure', rows: null,
        durationMs: Date.now() - t0, notes: dateObj.toDateString() + ' | catch-up (F7): ' + msg,
      });
    } catch (logErr) { /* best-effort */ }
    return false;
  }
}

/** F7: the CDR / QCD / DQE Neon mirrors for `iso` (deferred: queue the date). */
function pendingImportMirrorCatchUp_(targetSS, iso, dateObj) {
  if (typeof getNeonMirrorMode_ !== 'function') return true;
  if (getNeonMirrorMode_() === 'deferred') {
    return (typeof enqueueNeonMirror_ === 'function') ? enqueueNeonMirror_(targetSS, dateObj) !== false : true;
  }
  let configured = false;
  try { configured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST'); } catch (pe) { /* unconfigured */ }
  if (!configured) return true;
  // Failure rows reuse the inline path's FAILURE-ONLY names (L7 / F4), so the
  // Health page and PipelineWatch read them exactly as a failed daily mirror.
  const steps = [
    ['processIntegratedHistory:CDR:neon', typeof mirrorCdrForDate_ === 'function' ? mirrorCdrForDate_ : null],
    ['processIntegratedHistory:QCD:neon', typeof mirrorQcdForDate_ === 'function' ? mirrorQcdForDate_ : null],
    ['buildDQE:neon',                     typeof mirrorDqeForDate_ === 'function' ? mirrorDqeForDate_ : null],
  ];
  let settled = true;
  steps.forEach(function (st) {
    if (!st[1]) return;
    const t0 = Date.now();
    let why = '';
    try {
      const res = st[1](targetSS, iso);
      if (res && res.unreachable) why = 'Neon unreachable';
      else console.log('pendingImportMirrorCatchUp_: ' + st[0] + ' ' + iso + ' mirrored ' + ((res && res.rows) || 0) + ' row(s).');
    } catch (e) {
      why = (e && e.message) ? e.message : String(e);
    }
    if (!why) return;
    settled = false;
    try {
      logPipelineHealthWithFallback_(targetSS, {
        step: st[0], status: 'failure', rows: null, durationMs: Date.now() - t0,
        notes: dateObj.toDateString() + ' | catch-up (F7): ' + why
          + ' -- the date stays pending and the catch-up retries it',
      });
    } catch (logErr) { /* best-effort */ }
  });
  return settled;
}

// ── G1 (broad-scan 259, E3): make one date whole ───────────────────────────
//
// Getting one date complete used to take four or five tools (Operator State
// #56): Manual Export, the per-call backfills, backfillDirectCallToNeon, the
// mirror re-runs -- each with its own idea of what was already there.
// makeDateWhole (CDR Tools -> Make a date whole…) does it in one action,
// against a per-date LEDGER of what exists:
//   - the Call_Legs_<date> source tab;
//   - the date's rows in the six history sheets (CDR, Q Path, QCD, CSR
//     Transfer, DQE, Direct Call History);
//   - the date's row count in the six Neon tables (call_history_dept,
//     qcd_history, dqe_history, direct_call_history, inbound_calls,
//     outbound_calls).
// It then runs only what is owed, through the paths that already exist:
//   1. any of the five core sheets lacks the date -> a NON-force import of
//      that date (processNewImport with ignoreLastSheets): its per-sheet exists
//      checks write only the missing sheets, and nothing is deleted. Like
//      Manual Export it re-stages Raw Data with that date. Without the
//      Call_Legs tab those sheets cannot be rebuilt -- the report says so;
//   2. always: the PIPE-7 per-call catch-up (each backfill skips a date Neon
//      already holds) and the F7 derived catch-up (Direct when the sheet still
//      lacks the date; the CDR / QCD / DQE mirrors, an authoritative per-date
//      replace, or the deferred queue).
// The ledger is read again afterwards and both are reported. A date that ends
// whole leaves the PIPE-1 failure ledger (un-parking it) and is remembered.
// Never forces, so it can never delete a sheet's rows; a date whose existing
// rows are WRONG still needs Manual Export (force).

var DATE_WHOLE_SHEETS_ = [
  ['CDR Historical Data', 3], ['Q Path Historical Data', 3], ['QCD Historical Data', 3],
  ['CSR Transfer Historical Data', 3], ['DQE Historical Data', 2], ['Direct Call History', 2],
];
var DATE_WHOLE_CORE_SHEETS_ = 5;   // the first five: what processNewImport's "already in history" checks
// PCC-1: `direct_calls` (the per-call Direct list) has no sheet copy; it is
// owed when `direct_call_history` counts calls for the date and it holds none.
var DATE_WHOLE_NEON_TABLES_ = ['call_history_dept', 'qcd_history', 'dqe_history',
  'direct_call_history', 'direct_calls', 'inbound_calls', 'outbound_calls'];

/**
 * G1: the per-date ledger. { iso, source, sheets: {name: bool}, neon: {table:
 * count|null} | null, neonNote }. `neon` is null with a note when Neon is not
 * configured or unreachable; a table that cannot be counted reads null.
 */
function dateWholeLedger_(targetSS, iso) {
  const p = String(iso).split('-');
  const dateObj = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);
  const out = { iso: iso, source: false, sheets: {}, neon: null, neonNote: '' };
  try { out.source = !!SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Call_Legs_' + iso); }
  catch (e) { out.source = false; }
  DATE_WHOLE_SHEETS_.forEach(function (s) { out.sheets[s[0]] = checkHistoryForDate(targetSS, s[0], dateObj, s[1]); });
  let configured = false;
  try { configured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST'); } catch (pe) { /* unconfigured */ }
  if (!configured) { out.neonNote = 'not configured (NEON_HOST unset)'; return out; }
  const conn = (typeof getReachableNeonConn_ === 'function') ? getReachableNeonConn_() : null;
  if (!conn) { out.neonNote = 'unreachable'; return out; }
  out.neon = {};
  let ledgerBytes = 0;   // EG-1
  try {
    DATE_WHOLE_NEON_TABLES_.forEach(function (t) {
      try {
        const st = conn.prepareStatement('SELECT count(*) AS n FROM ' + t + ' WHERE call_date = ?::date');
        st.setQueryTimeout(30);
        st.setString(1, iso);
        const rs = st.executeQuery();
        out.neon[t] = rs.next() ? Number(rs.getString('n')) || 0 : 0;
        rs.close(); st.close();
        ledgerBytes += String(out.neon[t]).length;   // EG-1
      } catch (te) {
        out.neon[t] = null;
        console.warn('dateWholeLedger_: could not count ' + t + ' for ' + iso + ': ' + (te && te.message ? te.message : te));
      }
    });
    // PCC-1: how many direct calls the counts hold -- a quiet day (0) owes no list.
    out.directActivity = null;
    try {
      const st2 = conn.prepareStatement('SELECT COALESCE(sum(' + ['ib_int_answered', 'ib_int_missed_free',
        'ib_int_missed_busy', 'ib_ext_answered', 'ib_ext_missed_free', 'ib_ext_missed_busy', 'ob_int_total',
        'ob_ext_total'].map(function (c) { return 'COALESCE(' + c + ', 0)'; }).join(' + ')
        + '), 0) AS a FROM direct_call_history WHERE call_date = ?::date');
      st2.setQueryTimeout(30);
      st2.setString(1, iso);
      const rs2 = st2.executeQuery();
      out.directActivity = rs2.next() ? Number(rs2.getString('a')) || 0 : 0;
      rs2.close(); st2.close();
      ledgerBytes += String(out.directActivity).length;   // EG-1
    } catch (ae) {
      console.warn('dateWholeLedger_: could not sum direct calls for ' + iso + ': ' + (ae && ae.message ? ae.message : ae));
    }
  } finally {
    try { conn.close(); } catch (ce) { /* closed */ }
    if (typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(ledgerBytes, 'ledger:date-whole');   // EG-1
  }
  return out;
}

/**
 * G1: PURE. What a ledger still owes: sheets lacking the date, and Neon tables
 * with no rows for a date whose sheet (or, for per-call, Call_Legs tab) has
 * them. `opts.perCallChecked`: the per-call backfill just ran clean, so a zero
 * there is a quiet day, not a gap (before it ran, it reads "or a quiet day").
 * `opts.deferred`: the sheet-sourced mirrors were QUEUED, so their zeros are
 * not owed by this run (the drain fills them).
 */
function dateWholeOwed_(ledger, opts) {
  opts = opts || {};
  const owed = [];
  DATE_WHOLE_SHEETS_.forEach(function (s) { if (!ledger.sheets[s[0]]) owed.push('sheet: ' + s[0]); });
  if (ledger.neon) {
    const fromSheet = { call_history_dept: 'CDR Historical Data', qcd_history: 'QCD Historical Data',
                        dqe_history: 'DQE Historical Data', direct_call_history: 'Direct Call History' };
    DATE_WHOLE_NEON_TABLES_.forEach(function (t) {
      const n = ledger.neon[t];
      if (n === null || n === undefined) { owed.push('neon: ' + t + ' (could not count)'); return; }
      if (n > 0) return;
      if (t === 'direct_calls') {   // PCC-1: owed only when the counts hold calls
        const act = (ledger.directActivity === null || ledger.directActivity === undefined)
          ? (ledger.neon.direct_call_history || 0) : ledger.directActivity;
        if (act > 0) owed.push('neon: direct_calls');
        return;
      }
      if (fromSheet[t]) { if (ledger.sheets[fromSheet[t]] && !opts.deferred) owed.push('neon: ' + t); }
      else if (ledger.source && !opts.perCallChecked) owed.push('neon: ' + t + ' (or a quiet day)');
    });
  }
  return owed;
}

/** G1: PURE. The before/after report, one line per ledger item. */
function dateWholeReport_(before, after, actions, owedOpts) {
  const yes = function (b) { return b ? 'yes' : 'NO'; };
  const lines = ['Make ' + before.iso + ' whole', '',
    'Call_Legs_' + before.iso + ' tab: ' + yes(before.source)
      + (before.source ? '' : ' (sheets cannot be rebuilt without it -- recreate it, Operator State #43 / #56)'), ''];
  lines.push('Sheet                           before -> after');
  DATE_WHOLE_SHEETS_.forEach(function (s) {
    lines.push('  ' + (s[0] + '                              ').slice(0, 30) + yes(before.sheets[s[0]]) + ' -> ' + yes(after.sheets[s[0]]));
  });
  lines.push('');
  if (!after.neon) {
    lines.push('Neon: ' + (after.neonNote || 'not checked'));
  } else {
    lines.push('Neon rows for the date           before -> after');
    DATE_WHOLE_NEON_TABLES_.forEach(function (t) {
      const b = before.neon ? before.neon[t] : null, a = after.neon[t];
      const fmt = function (n) { return (n === null || n === undefined) ? '?' : String(n); };
      lines.push('  ' + (t + '                              ').slice(0, 30) + fmt(b) + ' -> ' + fmt(a));
    });
  }
  lines.push('', 'Done: ' + (actions.length ? actions.join('; ') : 'nothing was owed'));
  if (owedOpts && owedOpts.deferred) lines.push('Deferred mirror mode: the Neon mirrors were QUEUED; the drain fills them (Operator State #22).');
  const owed = dateWholeOwed_(after, owedOpts);
  lines.push(owed.length ? 'Still owed: ' + owed.join(', ') : 'The date is whole.');
  return lines.join('\n');
}

/**
 * G1: the action. Caller holds the script lock. Returns { before, after,
 * actions, whole, report }.
 */
function makeDateWhole_(iso, targetSS) {
  targetSS = targetSS || SpreadsheetApp.openById(getTargetSsId_());
  const before = dateWholeLedger_(targetSS, iso);
  const actions = [];
  let settled = true;
  const coreMissing = DATE_WHOLE_SHEETS_.slice(0, DATE_WHOLE_CORE_SHEETS_)
    .filter(function (s) { return !before.sheets[s[0]]; }).map(function (s) { return s[0]; });
  if (coreMissing.length) {
    if (!before.source) {
      actions.push('could NOT rebuild ' + coreMissing.join(', ') + ' (no Call_Legs tab)');
      settled = false;
    } else {
      // RB-3 (broad-scan 2026-11-09): silent=FALSE. `silent` + a date is what
      // processNewImport reads as the BULK path (isHistoricalBackfill), which
      // QUEUES CDR / Q Path / QCD / CSR to Pending Archive instead of writing
      // them and builds DQE / Direct with the Neon mirror skipped -- so this
      // tool printed "imported the missing sheets" and then "Still owed" for
      // the same sheets. The daily path writes each missing sheet now (the
      // per-sheet exists checks still leave present sheets alone), mirrors
      // inline, and returns "ERROR: ..." instead of throwing. Two things the
      // daily path does that the queue did not: like a Manual Export of an
      // older date it leaves CDR Output / QCDR Output / Raw Data showing this
      // date until the next import, and its Direct and per-call blocks run as
      // on any daily import -- the date's Direct rows and inbound / outbound
      // records are re-derived from the Call_Legs tab under the current rules
      // (the prompt and Operator State #56 say so).
      const outcome = processNewImport(false, iso, false, targetSS, null,
        { noAlert: true, ignoreLastSheets: true });
      actions.push('imported the missing sheets (' + coreMissing.join(', ') + '): ' + outcome);
      if (String(outcome).indexOf('DONE') !== 0) settled = false;
    }
  }
  const perCallOk = pendingImportPerCallCatchUp_(iso);
  if (perCallOk) actions.push('per-call capture checked');
  else { actions.push('per-call capture NOT completed (see its Pipeline Health row)'); settled = false; }
  if (pendingImportDerivedCatchUp_(iso)) actions.push('Direct checked and CDR / QCD / DQE re-mirrored');
  else { actions.push('Direct or a mirror NOT completed (see its Pipeline Health row)'); settled = false; }
  const after = dateWholeLedger_(targetSS, iso);
  const owedOpts = { perCallChecked: perCallOk && before.source,
                     deferred: typeof getNeonMirrorMode_ === 'function' && getNeonMirrorMode_() === 'deferred' };
  const whole = settled && dateWholeOwed_(after, owedOpts).length === 0;
  if (whole) {
    const fails = pendingImportFailsRead_();
    if (fails[iso]) { delete fails[iso]; pendingImportFailsWrite_(fails); actions.push('cleared from the failed-import ledger'); }
    if (after.source) rememberProcessedSheet_('Call_Legs_' + iso);
    if (typeof hsBulkFailedClear_ === 'function') hsBulkFailedClear_(iso);   // HST-1
  }
  const report = dateWholeReport_(before, after, actions, owedOpts);
  console.log(report);
  return { before: before, after: after, actions: actions, whole: whole, report: report };
}

/** G1: CDR Tools -> "Make a date whole…" (also editor-runnable). */
function makeDateWhole() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('Make a date whole',
    'Enter the date (YYYY-MM-DD). Runs only what that date is missing -- sheets, Direct, per-call, '
    + 'Neon mirrors. History-sheet rows that exist are never deleted. When a core sheet is missing, '
    + 'the import that writes it also refreshes the date\'s Direct and per-call records from its '
    + 'Call_Legs tab, as any daily import does.', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const iso = res.getResponseText().trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) { ui.alert('Invalid format. Use YYYY-MM-DD.'); return; }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    ui.alert('⚠️ Busy', 'Another import is running. Please wait a moment and try again.', ui.ButtonSet.OK);
    return;
  }
  let out;
  try { out = makeDateWhole_(iso); }
  catch (e) { ui.alert('❌ Make a date whole failed', String(e && e.message ? e.message : e), ui.ButtonSet.OK); return; }
  finally { lock.releaseLock(); }
  ui.alert(out.whole ? '✅ ' + iso + ' is whole' : '⚠️ ' + iso + ' is not whole yet', out.report, ui.ButtonSet.OK);
}

/** Adds a sheet name to the `lastSheets` memo (same cap as processNewImport's F2 write). */
function rememberProcessedSheet_(name) {
  try {
    const props = PropertiesService.getScriptProperties();
    const lastKnown = JSON.parse(props.getProperty('lastSheets') || '[]');
    if (lastKnown.indexOf(name) === -1) lastKnown.push(name);
    props.setProperty('lastSheets', JSON.stringify(lastKnown.slice(-60)));
  } catch (e) {
    console.warn('rememberProcessedSheet_ failed (non-fatal): ' + (e && e.message ? e.message : e));
  }
}

/** ING-4: (re)schedule the one-shot catch-up `minutes` from now (one at a time). */
function schedulePendingImportCatchUp_(minutes) {
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === PENDING_IMPORT_HANDLER_) ScriptApp.deleteTrigger(t);
    });
    ScriptApp.newTrigger(PENDING_IMPORT_HANDLER_).timeBased()
      .after(Math.max(1, Number(minutes) || 1) * 60 * 1000).create();
  } catch (e) {
    console.warn('schedulePendingImportCatchUp_ failed: ' + (e && e.message ? e.message : e)
      + ' -- run Manual Processing for any date still missing.');
  }
}

/** ING-4 trigger body: the one-shot catch-up. Deletes itself, then imports what is pending. */
function runPendingImportCatchUp_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === PENDING_IMPORT_HANDLER_) ScriptApp.deleteTrigger(t);
  });
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) { schedulePendingImportCatchUp_(5); return; }
  try {
    const t0 = Date.now();
    processPendingImports_();
    // FO-262-10 (FWO-5): this path finishes dates the daily trigger left, so
    // what History Status says they are owed changes here too -- republish,
    // unless the catch-up already used the run's time budget. Never throws.
    if (typeof historyStatusPublishSafe_ === 'function' && Date.now() - t0 < bulkTimeLimitMs_()) {
      historyStatusPublishSafe_('catch-up import');
    }
  } finally {
    lock.releaseLock();
  }
}

function getLatestValidSheet(ss) {
  const regex      = /^Call_Legs_(\d{4}-\d{2}-\d{2})$/i;
  const candidates = [];
  ss.getSheets().forEach(s => {
    const match = s.getName().match(regex);
    if (match) {
      const parts   = match[1].split('-');
      const dateObj = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0);
      candidates.push({ name: s.getName(), dateObj, time: dateObj.getTime() });
    }
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.time - a.time);
  return candidates[0];
}

function clean(n) { return String(n).trim(); }

function agg(l) {
  if (!l.length) return "";
  const c = {};
  l.forEach(n => { if (n !== "" && n !== null && n !== undefined) c[n] = (c[n] || 0) + 1; });
  return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([n, k]) => k > 1 ? `${n} (${k})` : n).join(", ");
}

// P-2: cdrParseNameFieldJson_ (neonWrite.js) splits a NOP cell's
// internal|external sides on the "|" separator. The old join dropped the
// separator whenever the INTERNAL side was empty, so an external-only cell
// parsed entirely as INTERNAL downstream and skipped the IMP-12 PHI
// masking / phone hashing on its way into Neon. Always emit the separator
// when an external side exists; internal-only and both-sides cells are
// byte-identical to before. (Sheet-side: an external-only cell now renders
// with a leading "|" line -- the same separator mixed cells already show.)
// Rows written before this fix heal on re-import of their date.
function join(a, b) {
  if (!b) return a || "";
  return (a || "") + "\n|\n" + b;
}

function fmt(d) {
  if (!d) return "0:00:00";
  const t = Math.round(d * 86400);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return `${h}:${m < 10 ? '0' + m : m}:${s < 10 ? '0' + s : s}`;
}

function aggC(l) {
  if (!l.length) return "";
  const m = {};
  l.forEach(i => { const k = i.p; if (!m[k]) m[k] = { c: 0, d: 0 }; m[k].c++; m[k].d += i.d; });
  return Object.entries(m).sort((a, b) => b[1].c - a[1].c)
    .map(([p, d]) => `${p} ${fmt(d.d)}${d.c > 1 ? ` (${d.c})` : ""}`).join(", ");
}

function timeToDec(v) {
  if (typeof v === 'number') return v;
  const s = String(v || "").trim().split(":");
  if (s.length < 2) return 0;
  let h = 0, m = 0, x = 0;
  if (s.length === 3) { h = +s[0]; m = +s[1]; x = +s[2]; }
  else                { m = +s[0]; x = +s[1]; }
  return (h * 3600 + m * 60 + x) / 86400;
}

function isValidPhone(v) {
  if (typeof v === 'number') return true;
  if (!v) return false;
  const s = String(v).replace(/[+,\-() ]/g, "").trim();
  return s !== "" && !isNaN(Number(s));
}

function getMonthYearStr(dateObj) {
  const months = ["January","February","March","April","May","June",
                  "July","August","September","October","November","December"];
  const yy = dateObj.getFullYear().toString().substr(-2);
  return `${months[dateObj.getMonth()]}, ${yy}`;
}

function getWeekOfMonthStr(dateObj) {
  const firstDay  = new Date(dateObj.getFullYear(), dateObj.getMonth(), 1);
  const dayOfWeek = firstDay.getDay();
  const totalDays = dateObj.getDate() + dayOfWeek - 1;
  const weekNum   = Math.floor(totalDays / 7) + 1;
  return `Week ${weekNum}`;
}

function appendToAuditLog(targetSS, fnName, details, outcome) {
  try {
    let auditSheet = targetSS.getSheetByName("Audit Log");
    if (!auditSheet) {
      auditSheet = targetSS.insertSheet("Audit Log");
      auditSheet.getRange("A1:D1").setValues([["Timestamp", "Function", "Details", "Outcome"]]);
      auditSheet.setFrozenRows(1);
    }
    const ts = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
    auditSheet.appendRow([ts, fnName, details, outcome]);
  } catch (e) {
    console.warn(`Audit log append failed (non-critical): ${e.message}`);
  }
}

// -------------------------------------------------------------------------
// --- NEW REPORT ENGINES (Tester Dashboard & Archives) ---
// -------------------------------------------------------------------------

function updateQcdrOutputSheet(targetSS, qcdData, csrData) {
  const tester = targetSS.getSheetByName("QCDR Output");
  // C-8: a renamed/deleted tab used to surface as a bare null-deref that
  // blamed this engine; name the real (config) problem instead. Not created
  // by any setup() -- it is hand-maintained operator state.
  if (!tester) {
    throw new Error('updateQcdrOutputSheet: the "QCDR Output" sheet is missing from the CDR Report '
      + 'spreadsheet (renamed or deleted?). Restore the tab -- the daily QCD/CSR report engines '
      + 'read and write it.');
  }
  if (qcdData) tester.getRange(2, 3, qcdData.output.length, 5).setValues(qcdData.output);
  if (csrData && csrData.agents.length > 0) {
    // Optional but recommended: Clear the old CSR block to prevent leftovers if the team shrinks
    const maxClear = Math.max(csrData.agents.length + 20, 100);
    tester.getRange(2, 10, maxClear, 15).clearContent();
    tester.getRange(2, 10, csrData.agents.length, 1).setValues(csrData.agents);
    tester.getRange(2, 11, csrData.transPct.length, 1).setValues(csrData.transPct);
    tester.getRange(2, 12, csrData.totalCalls.length, 1).setValues(csrData.totalCalls);
    tester.getRange(2, 13, csrData.totalTransferred.length, 1).setValues(csrData.totalTransferred);
    tester.getRange(2, 14, csrData.queues.length, 11).setValues(csrData.queues);
  }
}

// Helper for strict Time simulation matching old formulas
function simulateSplitCol2(val) {
  if (!val) return -1;
  let str = String(val).trim();
  let parts = str.split(/\s+/); 
  if (parts.length < 2) return -1; 
  
  let timePart = parts[1];
  let ampm = parts.length > 2 ? parts[2].toLowerCase() : "";
  
  let match = timePart.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (match) {
    let h = parseInt(match[1], 10);
    let m = parseInt(match[2], 10);
    let s = match[3] ? parseInt(match[3], 10) : 0;
    
    if (ampm === "pm" && h < 12) h += 12;
    if (ampm === "am" && h === 12) h = 0;
    
    return (h / 24) + (m / 1440) + (s / 86400);
  }
  return -1;
}

function parseDurationDecimal(val) {
  if (!val) return 0;
  let str = String(val).trim();
  let match = str.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (match) {
    let h = parseInt(match[1], 10);
    let m = parseInt(match[2], 10);
    let s = match[3] ? parseInt(match[3], 10) : 0;
    return (h / 24) + (m / 1440) + (s / 86400);
  }
  let num = parseFloat(str);
  return isNaN(num) ? 0 : num % 1;
}

// Memory Calculator for the Dashboard Engine (QCD Report)
/**
 * PURE core of the row-34 overlap probe (owner request, 2026-08-20 —
 * unit-tested in tests/unit/qcd-sidebar-parity.test.js). Row 34 is the RULED
 * total of rows 35+36+37, but row 35's E predicate lacks the
 * `type !== "internal"` clause row 36 carries, so a call that is
 * simultaneously INTERNAL-type AND STATUS-3 (abandoned > 1 min on an A_Q_
 * queue, in window) is counted by BOTH r35_E_1m and r37_E_1m — row 34's E
 * would count it twice. This measures whether that call shape exists in the
 * data at all. Predicates are copied VERBATIM from calcQcdReport's counters
 * (incl. its global start/end guard); `cOverlapMax` is the analogous col-C
 * overlap WITHOUT the r37_C_p1 `!isCSR` team check (which needs the
 * csr_team named range) — a SUPERSET, so 0 here proves col C clean too.
 */
function countRow34OverlapRows_(cleanData) {
  const rawDisplay = cleanData.slice(1);
  const time600AM = 6 / 24, time300PM = 15 / 24, time1Min = 1 / 1440;
  const out = { rows: rawDisplay.length, r35E1m: 0, r37E1m: 0, overlapE: 0, cOverlapMax: 0 };
  rawDisplay.forEach(row => {
    const status    = String(row[1]).trim();
    const type      = String(row[5]).trim().toLowerCase();
    const queueName = String(row[11]).trim().toLowerCase();
    const abandoned = String(row[24]).trim().toLowerCase();
    const startDec  = simulateSplitCol2(row[2]);
    const endDec    = simulateSplitCol2(row[4]);
    const waitDec   = parseDurationDecimal(row[7]);
    if (startDec <= time600AM || startDec === -1 || endDec === -1) return;
    const isAQ = (queueName === "a_q_csr" || queueName === "a_q_intake");
    const inStart = startDec > time600AM && startDec < time300PM;
    const e35 = isAQ && status === "3" && abandoned === "abandoned" && waitDec > time1Min && inStart;
    const e37 = type === "internal" && inStart && endDec < time300PM && isAQ
      && abandoned === "abandoned" && waitDec > time1Min;
    if (e35) out.r35E1m++;
    if (e37) out.r37E1m++;
    if (e35 && e37) out.overlapE++;
    // Col C analogue: r35_C_p1 needs end<3PM; r37_C_p1 needs end<3PM + !isCSR.
    if (e35 && e37 && endDec < time300PM) out.cOverlapMax++;
  });
  return out;
}

/**
 * EDITOR-RUN, READ-ONLY: scans every surviving Call_Legs_* sheet and reports
 * (execution log) how many rows would be double-counted in QCDR Output row
 * 34's sum. Zero across the retention window = row 34 is provably clean for
 * those dates and the known-issues item can be closed as "latent only".
 * Writes nothing; sets no properties. Editor-run (off the CDR Tools menu since
 * the 2026-10-05 tidy; the 2026-08-21 run closed the question at zero).
 */
function previewRow34Overlap() {
  const sourceSS = SpreadsheetApp.getActiveSpreadsheet();
  const dates = [];
  sourceSS.getSheets().forEach(sh => {
    const m = /^Call_Legs_(\d{4}-\d{2}-\d{2})$/i.exec(sh.getName());
    if (m) dates.push({ iso: m[1], sheet: sh });
  });
  dates.sort((a, b) => (a.iso < b.iso ? -1 : 1));
  if (!dates.length) {
    Logger.log('previewRow34Overlap: no Call_Legs_* sheets survive — nothing to measure.');
    return { dates: 0, overlapE: 0, cOverlapMax: 0 };
  }
  let totE = 0, totC = 0, tot35 = 0, tot37 = 0;
  dates.forEach(d => {
    const grid = d.sheet.getDataRange().getDisplayValues();
    if (grid.length < 2) { Logger.log('%s: empty sheet, skipped', d.iso); return; }
    const c = countRow34OverlapRows_(grid.map(r => r.slice(0, MAX_COLS)));
    totE += c.overlapE; totC += c.cOverlapMax; tot35 += c.r35E1m; tot37 += c.r37E1m;
    Logger.log('%s: r35 E=%s, r37 E=%s, E-overlap=%s, colC-overlap(max)=%s (%s rows)',
      d.iso, c.r35E1m, c.r37E1m, c.overlapE, c.cOverlapMax, c.rows);
  });
  Logger.log('TOTAL over %s surviving date(s): row-34 E double-counts=%s, col-C double-counts(at most)=%s'
    + ' — %s', dates.length, totE, totC,
    (totE === 0 && totC === 0)
      ? 'row 34 is provably CLEAN for these dates (the internal+status-3 overlap shape does not occur).'
      : 'row 34 OVERSTATES by these amounts on the affected dates — surface to the owner before using it for a decision.');
  return { dates: dates.length, overlapE: totE, cOverlapMax: totC, r35E1m: tot35, r37E1m: tot37 };
}

/**
 * PNA-1 (cycle 262, scan F49): the key a raw 8x8 name is matched to the
 * `csr_team` / `csr_exceptions` lists under -- its ROSTER-CANONICAL form,
 * lowercased. Both lists hold roster spellings, and 8x8 often spells a person
 * differently (the ~90% INV-24 shape: "Roman Robin Paulose" for "Roman (Robin)
 * Paulose"); matched raw, that agent got no row in CSR Transfer and their
 * calls fell on the wrong side of the QCD CSR rows. The DQE build's own rule
 * (alias overrides, exact roster name, a UNIQUE strip / flatten match --
 * VT-1 applied it to CDR Historical). A name that is not a roster variant
 * keeps its raw lowercased form, so nothing else moves; with the roster
 * unreadable every name does (the pre-PNA-1 behaviour). Memoized per call.
 * IDENTICAL in cdr-report/dataFilters.js (the Extraction Sidebar's mirror) --
 * scripts/check-duplicated-files.sh fails on drift.
 */
function csrNameKeyer_(ss) {
  var canon = null;
  try {
    if (ss && typeof loadRosterCanonicalNames_ === 'function' && typeof canonicalizeAgentNameWith_ === 'function') {
      var rc = loadRosterCanonicalNames_(ss);
      if (rc && (Object.keys(rc.canonicalSet || {}).length || Object.keys(rc.aliasMap || {}).length)) {
        canon = function (n) { return canonicalizeAgentNameWith_(rc, n); };
      }
    }
  } catch (e) { canon = null; }
  var memo = {};
  return function (raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    if (!Object.prototype.hasOwnProperty.call(memo, s)) {
      var c = s;
      if (canon) { try { c = canon(s) || s; } catch (e2) { c = s; } }
      memo[s] = String(c).trim().toLowerCase();
    }
    return memo[s];
  };
}

function calcQcdReport(cleanData, targetSS) {
  const rawDisplay = cleanData.slice(1);
  const testerSheet = targetSS.getSheetByName("QCDR Output");
  if (!testerSheet) {
    // C-8: name the config fault instead of null-dereffing.
    throw new Error('calcQcdReport: the "QCDR Output" sheet is missing (renamed or deleted?). '
      + 'Restore the tab -- its col A/B labels drive the QCD report.');
  }
  const staticLabels = testerSheet.getRange("A2:B49").getValues();

  const csrTeamRange = targetSS.getRangeByName("csr_team");
  if (!csrTeamRange) {
    // C-8: the named range is hand-maintained operator state; losing it (a
    // row deletion can silently kill a named range) used to null-deref here.
    throw new Error('calcQcdReport: the "csr_team" named range is missing from the CDR Report '
      + 'spreadsheet. Re-create it (Data -> Named ranges) over the CSR roster cells.');
  }
  const csrRange = csrTeamRange.getValues();
  // PNA-1: the csr_team / csr_exceptions tests read the ROSTER-canonical name,
  // on BOTH sides -- the list entry and the feed cell go through one keyer, so
  // a list that spells someone as 8x8 does still matches. `team` and
  // `queueName` below stay the raw lowercased cells: every queue rule reads them.
  const csrKey = csrNameKeyer_(targetSS);
  const csrTeamSet = new Set();
  csrRange.forEach(row => { if (row[0]) csrTeamSet.add(csrKey(String(row[0]).split(",")[0])); });

  const exceptionRange = targetSS.getRangeByName("csr_exceptions");
  const csrExceptionsSet = new Set();
  if (exceptionRange) {
    exceptionRange.getValues().forEach(row => { 
      if (row[0]) csrExceptionsSet.add(csrKey(String(row[0]).split(",")[0]));
    });
  }

  const steeringSet = new Set();
  const steeringSheet = targetSS.getSheetByName("Steering Number");
  if (steeringSheet) {
    let sVals = steeringSheet.getRange("B51:H51").getValues()[0];
    sVals.forEach(v => { if (v) steeringSet.add(String(v).trim().toLowerCase()); });
  }

  const qcdOutput = new Array(48).fill(null).map(() => ["", "", "", "", ""]);
  
  const mockSheet = {
    getRange: function(r, c) {
      return {
        setValue: function(val) { if (c >= 3 && c <= 7) qcdOutput[r - 2][c - 3] = val; },
        getValue: function() {
          if (c === 1) return staticLabels[r - 2][0];
          if (c >= 3 && c <= 7) return qcdOutput[r - 2][c - 3] || 0;
          return 0;
        }
      };
    }
  };

  const q40_name = String(mockSheet.getRange(40, 1).getValue()).trim().toLowerCase();
  const results = {};

  const time600AM = 6 / 24, time630AM = 6.5 / 24, time300PM = 15 / 24, time330PM = 15.5 / 24;
  const time1Min = 1 / 1440, time2Min = 2 / 1440, time20Sec = 20 / 86400;  

  // (The old r34_abnd1m/r34_abnd2m counters were DELETED per the 2026-08-20
  // owner ruling: row 34 is the "CSR Total Calls" total row, written by the
  // totalRowMap sum of rows 35-37 below -- the counters were computed and
  // written nowhere. See docs/known-issues.md "QCDR Output row 34".)
  let r35_C_p1 = 0, r35_C_p2 = 0, r35_C_p3 = 0, r35_D_p2 = 0, r35_D_p3 = 0, r35_E_1m = 0, r35_E_2m = 0, r35_F_max = -1, r35_F_orig = null, r35_G_sum = 0, r35_G_count = 0;
  let r36_C_p1 = 0, r36_C_p2 = 0, r36_C_p3 = 0, r36_D_p2 = 0, r36_D_p3 = 0, r36_E_2m = 0, r36_F_max = -1, r36_F_orig = null, r36_G_sum = 0, r36_G_count = 0;
  let r37_C_p1 = 0, r37_C_p3 = 0, r37_E_1m = 0, r37_E_2m = 0, r37_F_max = -1, r37_F_orig = null, r37_G_sum = 0, r37_G_count = 0;
  let r40_tot1 = 0, r40_tot2 = 0, r40_tot3 = 0, r40_tot4 = 0, r40_tot5 = 0, r40_tot6 = 0;

  rawDisplay.forEach(row => {
    let status    = String(row[1]).trim();       
    let type      = String(row[5]).trim().toLowerCase();       
    let team      = String(row[9]).trim().toLowerCase(); 
    let queueName = String(row[11]).trim().toLowerCase(); 
    let dnisNum   = String(row[16]).trim();      
    let abandoned = String(row[24]).trim().toLowerCase();      
    let transfer  = String(row[26]).trim().toLowerCase();      
    
    let startDec  = simulateSplitCol2(row[2]); 
    let endDec    = simulateSplitCol2(row[4]); 
    let waitStr   = row[7];                    
    let waitDec   = parseDurationDecimal(waitStr);
    let isColGPos = parseDurationDecimal(row[6]) > 0; 
    
    if (startDec <= time600AM || startDec === -1 || endDec === -1) return;

    let isCSR = csrTeamSet.has(csrKey(row[9]));     // PNA-1
    let isAQ = (queueName === "a_q_csr" || queueName === "a_q_intake");
    let is630to1500 = (startDec > time630AM && startDec < time300PM && endDec < time300PM);
    
    if (is630to1500) {
      if (!results[queueName]) {
        results[queueName] = { 
          csrTransfers: 0, csrAbandoned: 0, csrAbandoned20s: 0, csrMaxWaitVal: -1, csrMaxWaitOrig: null, csrTransferWaitSumDec: 0, csrTransferCount: 0,
          nonCsrTransfers: 0, nonCsrAbandoned: 0, nonCsrAbnd20s: 0, nonCsrWaitSumDec: 0, nonCsrWaitCount: 0, nonCsrMaxWaitVal: -1, nonCsrMaxWaitOrig: null,
          stat3Transfers: 0, stat3Abandoned: 0, stat3MaxWaitVal: -1, stat3MaxWaitOrig: null, stat3WaitSumDec: 0, stat3WaitCount: 0,
          dnisNotAbnd: 0, dnisAbnd20s: 0, dnis2NotAbnd: 0, dnis2Abnd20s: 0, absMaxWaitVal: -1, absMaxWaitOrig: null, dnisWaitSumDec: 0, dnisWaitCount: 0, dnis2WaitSumDec: 0, dnis2WaitCount: 0,
          dnisMaxWaitVal: -1, dnisMaxWaitOrig: null, stat3NonDnisAbnd: 0, stat3NonDnisNotAbnd: 0, stat3NonDnisMaxWaitVal: -1, stat3NonDnisMaxWaitOrig: null, stat3NonDnisWaitSumDec: 0, stat3NonDnisWaitCount: 0
        };
      }

      if (waitDec > results[queueName].absMaxWaitVal) { results[queueName].absMaxWaitVal = waitDec; results[queueName].absMaxWaitOrig = waitStr; }

      if (status === "1") {
        if (isCSR && type === "internal") {
          if (transfer === "transfer") { results[queueName].csrTransfers++; if (waitDec >= 0) { results[queueName].csrTransferWaitSumDec += waitDec; results[queueName].csrTransferCount++; } }
          if (abandoned === "abandoned" && waitDec >= 0) { if (waitDec > time1Min) results[queueName].csrAbandoned++; if (waitDec > time20Sec) results[queueName].csrAbandoned20s++; }
          if (transfer === "transfer" || abandoned === "abandoned") { if (waitDec > results[queueName].csrMaxWaitVal) { results[queueName].csrMaxWaitVal = waitDec; results[queueName].csrMaxWaitOrig = waitStr; } }
        }
        if (!isCSR) {
          if (type === "internal") {
            if (transfer === "transfer") results[queueName].nonCsrTransfers++;
            if (abandoned === "abandoned") { if (waitDec > time1Min) results[queueName].nonCsrAbandoned++; if (waitDec > time20Sec) results[queueName].nonCsrAbnd20s++; }
          }
          if (abandoned !== "abandoned" && waitDec >= 0) { results[queueName].nonCsrWaitSumDec += waitDec; results[queueName].nonCsrWaitCount++; }
          if (waitDec > results[queueName].nonCsrMaxWaitVal) { results[queueName].nonCsrMaxWaitVal = waitDec; results[queueName].nonCsrMaxWaitOrig = waitStr; }
        }
      }

      if (status === "3") {
        if (transfer === "transfer") results[queueName].stat3Transfers++;
        if (abandoned === "abandoned" && waitDec > time1Min) results[queueName].stat3Abandoned++;
        if (waitDec > results[queueName].stat3MaxWaitVal) { results[queueName].stat3MaxWaitVal = waitDec; results[queueName].stat3MaxWaitOrig = waitStr; }
        if (abandoned !== "abandoned" && waitDec >= 0) { results[queueName].stat3WaitSumDec += waitDec; results[queueName].stat3WaitCount++; }

        if (dnisNum !== "18883645897") {
          if (abandoned === "abandoned" && waitDec > time1Min) results[queueName].stat3NonDnisAbnd++;
          else if (abandoned !== "abandoned" && waitDec >= 0) results[queueName].stat3NonDnisNotAbnd++;
          if (waitDec > results[queueName].stat3NonDnisMaxWaitVal) { results[queueName].stat3NonDnisMaxWaitVal = waitDec; results[queueName].stat3NonDnisMaxWaitOrig = waitStr; }
          if (abandoned !== "abandoned" && waitDec >= 0) { results[queueName].stat3NonDnisWaitSumDec += waitDec; results[queueName].stat3NonDnisWaitCount++; }
        }
      }

      if (dnisNum === "18883645897") {
        if (abandoned !== "abandoned") results[queueName].dnisNotAbnd++;
        if (abandoned === "abandoned" && waitDec > time20Sec) results[queueName].dnisAbnd20s++;
        if (abandoned !== "abandoned" && waitDec >= 0) { results[queueName].dnisWaitSumDec += waitDec; results[queueName].dnisWaitCount++; }
        if (waitDec > results[queueName].dnisMaxWaitVal) { results[queueName].dnisMaxWaitVal = waitDec; results[queueName].dnisMaxWaitOrig = waitStr; }
      }
      if (dnisNum === "18667759594") {
        if (abandoned !== "abandoned") results[queueName].dnis2NotAbnd++;
        if (abandoned === "abandoned" && waitDec > time20Sec) results[queueName].dnis2Abnd20s++;
        if (abandoned !== "abandoned" && waitDec >= 0) { results[queueName].dnis2WaitSumDec += waitDec; results[queueName].dnis2WaitCount++; }
      }

      if (queueName === q40_name) {
        // Owner 2026-08-14: row 40 (A_Q_Spanish per QCDR Output A40) used a
        // >0s abandon rule in its TOTAL while every other queue uses >1min
        // or >20s -- the last 1-second holdout. Now the 1-minute rule, so
        // tot2/tot4 (total) match tot5/tot6 (abandoned) in threshold.
        // NB (F8): time1Min is EXACTLY 60s (1/1440 day) and the comparison is
        // strict >, so the rule is "MORE than 60s" -- an earlier version of
        // this comment called it "~59s", which is backwards (a 60.0s wait is
        // excluded, not included). The editor-run AbandonedFilter.js is a
        // SEPARATE tool with its own deliberate >0:00:59 threshold; do not
        // "sync" the two, they differ by the 1-second class on purpose.
        // FORWARD-ONLY: historical QCD rows keep their old totals; expect a
        // small step down in Spanish's daily totals from the deploy date.
        if (status === "1" && type === "internal") {
          if (transfer === "transfer") r40_tot1++;
          if (abandoned === "abandoned" && waitDec > time1Min) r40_tot2++;
          if (abandoned === "abandoned" && waitDec > time1Min) r40_tot5++;
        }
        if (status !== "1" && type === "incoming") {
          if (transfer === "transfer") r40_tot3++;
          if (abandoned === "abandoned" && waitDec > time1Min) r40_tot4++;
          if (abandoned === "abandoned" && waitDec > time1Min) r40_tot6++;
        }
      }
    }

    let isCsrQ = csrTeamSet.has(csrKey(row[11]));           // PNA-1
    let isExcQ = csrExceptionsSet.has(csrKey(row[11]));     // PNA-1

    if (isAQ && status === "3" && abandoned === "abandoned" && waitDec > time1Min) {
      if (startDec > time600AM && startDec < time300PM && endDec < time300PM) r35_C_p1++;
      if (startDec > time600AM && startDec < time300PM) { r35_E_1m++; if (waitDec > time2Min) r35_E_2m++; }
    }
    if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isAQ) {
      if (waitDec > r35_F_max) { r35_F_max = waitDec; r35_F_orig = waitStr; }
      if (abandoned !== "abandoned" && waitDec >= 0) { r35_G_sum += waitDec; r35_G_count++; }
    }

    if (type === "incoming") {
      let isStat4 = status === "4" && isCsrQ; 
      let isStat5 = status === "5" && isExcQ; 
      if (isStat4 || isStat5) {
        if (startDec > time600AM && startDec < time300PM && endDec < time330PM) {
          if (isStat4) { r35_C_p2++; r35_D_p2++; }
          if (isStat5) { r35_C_p3++; r35_D_p3++; }
        }
      }
    }

    if (isAQ && type !== "internal" && status !== "3" && abandoned === "abandoned") {
      if (startDec > time600AM && startDec < time300PM) {
        if (waitDec > time1Min) r36_C_p1++;
        if (waitDec > time2Min) r36_E_2m++; 
      }
    }
    if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isAQ && type !== "internal" && status !== "3") {
      if (waitDec > r36_F_max) { r36_F_max = waitDec; r36_F_orig = waitStr; }
      if (queueName === "a_q_csr" && type === "incoming" && abandoned !== "abandoned" && waitDec >= 0) { r36_G_sum += waitDec; r36_G_count++; }
    }

if (type === "incoming" && isColGPos) {
      let isNot4Main = status !== "4" && isCsrQ && !isExcQ;
      let isNot45Exc = status !== "4" && status !== "5" && isExcQ;
      if (isNot4Main || isNot45Exc) {
        if (startDec > time600AM && startDec < time330PM) {
          if (isNot4Main) r36_C_p2++;
          if (isNot45Exc) r36_C_p3++;
        }
        if (startDec > time600AM && endDec < time330PM) {
          if (isNot4Main) r36_D_p2++;
          if (isNot45Exc) r36_D_p3++;
        }
      }
    }

    if (type === "internal") {
      if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isAQ && abandoned === "abandoned" && waitDec > time1Min && !isCSR) r37_C_p1++;
      if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isColGPos && isCsrQ && !isCSR) r37_C_p3++;
      if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isAQ && abandoned === "abandoned") {
        if (waitDec > time1Min) r37_E_1m++;
        if (waitDec > time2Min) r37_E_2m++;
      }
      if (startDec > time600AM && startDec < time300PM && endDec < time300PM && isAQ) {
        if (waitDec > r37_F_max) { r37_F_max = waitDec; r37_F_orig = waitStr; }
        if (queueName === "a_q_csr" && abandoned !== "abandoned" && waitDec >= 0) { r37_G_sum += waitDec; r37_G_count++; }
      }
    }
  });

  const rowAgg = {}; 
  const primaryRows = [3, 8, 11, 15, 18, 21, 24, 28, 32, 39, 42, 45, 48];
  primaryRows.forEach(r => {
    let ref = (r === 48) ? 47 : r; 
    let queue = String(mockSheet.getRange(ref, 1).getValue()).trim().toLowerCase(); 
    let res = results[queue] || { csrTransfers: 0, csrAbandoned: 0, csrMaxWaitOrig: null, csrTransferWaitSumDec: 0, csrTransferCount: 0 };

    if ([3, 8, 11, 15, 18, 21, 24, 28, 32, 39, 42, 45, 48].includes(r)) mockSheet.getRange(r, 3).setValue(res.csrTransfers + res.csrAbandoned); 
    mockSheet.getRange(r, 4).setValue(res.csrTransfers);
    mockSheet.getRange(r, 5).setValue(res.csrAbandoned);
    mockSheet.getRange(r, 6).setValue(res.csrMaxWaitOrig !== null ? res.csrMaxWaitOrig : 0);
    
    if ([3, 8, 11, 15, 18, 21, 24, 28, 32, 39, 42, 45, 48].includes(r)) { 
      mockSheet.getRange(r, 7).setValue(res.csrTransferCount > 0 ? (res.csrTransferWaitSumDec / res.csrTransferCount) : 0);
      rowAgg[r] = { sum: res.csrTransferWaitSumDec, count: res.csrTransferCount };
    }
  });

  const parentMap = { 6:3, 9:8, 12:11, 16:15, 19:18, 22:21, 25:24, 29:28, 33:32, 46:45, 49:48 };
  const cRows20s = [6, 9, 12, 16, 19, 22, 25, 29, 33];
  const cRows1m = [46, 49];

  Object.keys(parentMap).forEach(childStr => {
    let c = Number(childStr);
    let p = parentMap[c];
    let ref = (p === 48) ? 47 : p;
    let queue = String(mockSheet.getRange(ref, 1).getValue()).trim().toLowerCase(); 
    let res = results[queue] || { nonCsrTransfers: 0, nonCsrAbandoned: 0, nonCsrAbnd20s: 0, nonCsrWaitSumDec: 0, nonCsrWaitCount: 0, nonCsrMaxWaitOrig: null, csrAbandoned20s: 0, csrAbandoned: 0 };
    
    if (cRows20s.includes(c)) mockSheet.getRange(c, 3).setValue((res.nonCsrTransfers || 0) + (res.nonCsrAbnd20s || 0) + ((res.csrAbandoned20s || 0) - (res.csrAbandoned || 0))); 
    if (cRows1m.includes(c)) mockSheet.getRange(c, 3).setValue((res.nonCsrTransfers || 0) + (res.nonCsrAbandoned || 0)); 

    if ([6, 9, 12, 16, 19, 22, 25, 29, 33, 46, 49].includes(c)) mockSheet.getRange(c, 4).setValue(res.nonCsrTransfers || 0);
    if ([9, 12, 16, 19, 22, 25, 29, 33, 46, 49].includes(c)) mockSheet.getRange(c, 5).setValue(res.nonCsrAbandoned || 0);
    if (c === 6) mockSheet.getRange(c, 5).setValue(res.nonCsrAbnd20s || 0); 
    if ([6, 9, 12, 16, 19, 22, 25, 29, 33, 46, 49].includes(c)) mockSheet.getRange(c, 6).setValue(res.nonCsrMaxWaitOrig !== null && res.nonCsrMaxWaitOrig !== undefined ? res.nonCsrMaxWaitOrig : 0);
    
    if ([6, 9, 12, 16, 19, 22, 25, 29, 33, 46, 49].includes(c)) {
      mockSheet.getRange(c, 7).setValue(res.nonCsrWaitCount > 0 ? (res.nonCsrWaitSumDec / res.nonCsrWaitCount) : 0);
      rowAgg[c] = { sum: res.nonCsrWaitSumDec, count: res.nonCsrWaitCount };
    }
  });

  [13, 26, 30].forEach(r => {
    let queue = String(mockSheet.getRange(r, 1).getValue()).trim().toLowerCase();
    let res = results[queue] || { stat3Transfers: 0, stat3Abandoned: 0, stat3MaxWaitOrig: null, stat3WaitSumDec: 0, stat3WaitCount: 0 };
    mockSheet.getRange(r, 3).setValue(res.stat3Transfers + res.stat3Abandoned);
    mockSheet.getRange(r, 4).setValue(res.stat3Transfers);
    mockSheet.getRange(r, 5).setValue(res.stat3Abandoned);
    mockSheet.getRange(r, 6).setValue(res.stat3MaxWaitOrig !== null ? res.stat3MaxWaitOrig : 0);
    mockSheet.getRange(r, 7).setValue(res.stat3WaitCount > 0 ? (res.stat3WaitSumDec / res.stat3WaitCount) : 0);
    rowAgg[r] = { sum: res.stat3WaitSumDec, count: res.stat3WaitCount };
  });

  [4, 43].forEach(r => {
    let ref = (r === 4) ? 3 : r; 
    let queue = String(mockSheet.getRange(ref, 1).getValue()).trim().toLowerCase();
    let res = results[queue] || { dnisNotAbnd: 0, dnisAbnd20s: 0, dnis2NotAbnd: 0, dnis2Abnd20s: 0, dnisMaxWaitOrig: null, absMaxWaitOrig: null, dnisWaitSumDec: 0, dnisWaitCount: 0, dnis2WaitSumDec: 0, dnis2WaitCount: 0 };
    
    if (r === 4) {
      mockSheet.getRange(r, 3).setValue(res.dnisNotAbnd + res.dnisAbnd20s);
      mockSheet.getRange(r, 4).setValue(res.dnisNotAbnd);
      mockSheet.getRange(r, 5).setValue(res.dnisAbnd20s);
      mockSheet.getRange(r, 6).setValue(res.dnisMaxWaitOrig !== null ? res.dnisMaxWaitOrig : 0);
      mockSheet.getRange(r, 7).setValue(res.dnisWaitCount > 0 ? (res.dnisWaitSumDec / res.dnisWaitCount) : 0);
      rowAgg[4] = { sum: res.dnisWaitSumDec, count: res.dnisWaitCount };
    }
    if (r === 43) {
      mockSheet.getRange(r, 3).setValue(res.dnis2NotAbnd + res.dnis2Abnd20s);
      mockSheet.getRange(r, 4).setValue(res.dnis2NotAbnd);
      mockSheet.getRange(r, 5).setValue(res.dnis2Abnd20s);
      mockSheet.getRange(r, 6).setValue(res.absMaxWaitOrig !== null ? res.absMaxWaitOrig : 0);
      mockSheet.getRange(r, 7).setValue(res.dnis2WaitCount > 0 ? (res.dnis2WaitSumDec / res.dnis2WaitCount) : 0);
      rowAgg[43] = { sum: res.dnis2WaitSumDec, count: res.dnis2WaitCount };
    }
  });

  let q5 = String(mockSheet.getRange(3, 1).getValue()).trim().toLowerCase();
  let res5 = results[q5] || { stat3NonDnisAbnd: 0, stat3NonDnisNotAbnd: 0, stat3NonDnisMaxWaitOrig: null, stat3NonDnisWaitSumDec: 0, stat3NonDnisWaitCount: 0 };
  mockSheet.getRange(5, 3).setValue(res5.stat3NonDnisAbnd + res5.stat3NonDnisNotAbnd);
  mockSheet.getRange(5, 4).setValue(res5.stat3NonDnisNotAbnd);
  mockSheet.getRange(5, 5).setValue(res5.stat3NonDnisAbnd);
  mockSheet.getRange(5, 6).setValue(res5.stat3NonDnisMaxWaitOrig !== null ? res5.stat3NonDnisMaxWaitOrig : 0);
  mockSheet.getRange(5, 7).setValue(res5.stat3NonDnisWaitCount > 0 ? (res5.stat3NonDnisWaitSumDec / res5.stat3NonDnisWaitCount) : 0);
  rowAgg[5] = { sum: res5.stat3NonDnisWaitSumDec, count: res5.stat3NonDnisWaitCount };

  mockSheet.getRange(35, 3).setValue(r35_C_p1 + r35_C_p2 + r35_C_p3);
  mockSheet.getRange(35, 4).setValue(r35_D_p2 + r35_D_p3); 
  mockSheet.getRange(35, 5).setValue(r35_E_1m); 
  mockSheet.getRange(35, 6).setValue(r35_F_orig !== null ? r35_F_orig : 0);
  mockSheet.getRange(35, 7).setValue(r35_G_count > 0 ? (r35_G_sum / r35_G_count) : 0);
  rowAgg[35] = { sum: r35_G_sum, count: r35_G_count };

  mockSheet.getRange(36, 3).setValue(r36_C_p1 + r36_C_p2 + r36_C_p3);
  mockSheet.getRange(36, 4).setValue(r36_D_p2 + r36_D_p3); 
  mockSheet.getRange(36, 5).setValue(r36_C_p1);
  mockSheet.getRange(36, 6).setValue(r36_F_orig !== null ? r36_F_orig : 0);
  mockSheet.getRange(36, 7).setValue(r36_G_count > 0 ? (r36_G_sum / r36_G_count) : 0);
  rowAgg[36] = { sum: r36_G_sum, count: r36_G_count };

  mockSheet.getRange(37, 3).setValue(r37_C_p1 + r37_C_p3);
  mockSheet.getRange(37, 4).setValue(r37_C_p3);
  mockSheet.getRange(37, 5).setValue(r37_E_1m);
  mockSheet.getRange(37, 6).setValue(r37_F_orig !== null ? r37_F_orig : 0);
  mockSheet.getRange(37, 7).setValue(r37_G_count > 0 ? (r37_G_sum / r37_G_count) : 0);
  rowAgg[37] = { sum: r37_G_sum, count: r37_G_count };

  let c39 = Number(mockSheet.getRange(39, 3).getValue()) || 0;
  let d39 = Number(mockSheet.getRange(39, 4).getValue()) || 0;
  let e39 = Number(mockSheet.getRange(39, 5).getValue()) || 0;
  mockSheet.getRange(40, 3).setValue((r40_tot1 + r40_tot2 + r40_tot3 + r40_tot4) - c39);
  mockSheet.getRange(40, 4).setValue((r40_tot1 + r40_tot3) - d39);
  mockSheet.getRange(40, 5).setValue((r40_tot5 + r40_tot6) - e39);
  
  let res40 = results[q40_name] || { nonCsrMaxWaitOrig: null, nonCsrWaitSumDec: 0, nonCsrWaitCount: 0 };
  mockSheet.getRange(40, 6).setValue(res40.nonCsrMaxWaitOrig !== null ? res40.nonCsrMaxWaitOrig : 0);
  mockSheet.getRange(40, 7).setValue(res40.nonCsrWaitCount > 0 ? (res40.nonCsrWaitSumDec / res40.nonCsrWaitCount) : 0);
  rowAgg[40] = { sum: res40.nonCsrWaitSumDec, count: res40.nonCsrWaitCount };

  // =========================================================================
  // UPDATED: MASTER SUM/MAX ENGINE FOR PARENT ROWS
  // Iterates through all parent rows and dynamically calculates 
  // the SUM for C, D, E and the MAX for F.
  // =========================================================================
  const totalRowMap = {
  2: [3, 4, 5, 6], 7: [8, 9], 10: [11, 12, 13], 14: [15, 16],
  17: [18, 19], 20: [21, 22], 23: [24, 25, 26], 27: [28, 29, 30],
  31: [32, 33], 34: [35, 36, 37], 38: [39, 40], 41: [42, 43],
  44: [45, 46], 47: [48, 49]
};

  Object.keys(totalRowMap).forEach(totRowStr => {
    let totRow = Number(totRowStr);
    let children = totalRowMap[totRow];
    
    let tSumC = 0, tSumD = 0, tSumE = 0;
    let maxF_Dec = -1, maxF_Orig = 0;
    let tSumG_Sum = 0, tSumG_Count = 0;

    children.forEach(child => {
      // 1. Calculate SUM for C, D, and E
      tSumC += Number(mockSheet.getRange(child, 3).getValue()) || 0;
      tSumD += Number(mockSheet.getRange(child, 4).getValue()) || 0;
      
      let valE = mockSheet.getRange(child, 5).getValue();
      if (typeof valE === 'string' && valE.includes('|')) {
          tSumE += parseFloat(valE) || 0; // Failsafes against formatted text
      } else {
          tSumE += Number(valE) || 0;
      }
      
      // 2. Calculate MAX for F 
      let valF_Orig = mockSheet.getRange(child, 6).getValue();
      let valF_Dec = parseDurationDecimal(valF_Orig);
      if (valF_Dec > maxF_Dec) {
        maxF_Dec = valF_Dec;
        maxF_Orig = valF_Orig;
      }

      // 3. Prepare SUMs for the Average Answer Time in G
      if (rowAgg[child]) { 
        tSumG_Sum += rowAgg[child].sum; 
        tSumG_Count += rowAgg[child].count; 
      }
    });

    // Write all calculated totals directly to the parent row
    mockSheet.getRange(totRow, 3).setValue(tSumC);
    mockSheet.getRange(totRow, 4).setValue(tSumD);
    mockSheet.getRange(totRow, 5).setValue(tSumE);
    mockSheet.getRange(totRow, 6).setValue(maxF_Dec !== -1 ? maxF_Orig : 0);
    mockSheet.getRange(totRow, 7).setValue(tSumG_Count > 0 ? (tSumG_Sum / tSumG_Count) : 0);
  });

  return { output: qcdOutput, labels: staticLabels };
}


// Memory Calculator for the Transfer Engine (CSR Report)
function calcCsrReport(cleanData, targetSS) {
  const rawDisplay = cleanData.slice(1);
  const reportSheet = targetSS.getSheetByName("QCDR Output");
  if (!reportSheet) {
    // C-8: name the config fault instead of null-dereffing.
    throw new Error('calcCsrReport: the "QCDR Output" sheet is missing (renamed or deleted?). '
      + 'Restore the tab -- its N1:X1 queue headers drive the CSR transfer report.');
  }
  const queueHeadersRaw = reportSheet.getRange("N1:X1").getValues()[0];
  const queueHeaders = queueHeadersRaw.map(h => String(h).trim().toLowerCase());
  
  const agentMetrics = {}; 
  
  const time600AM = 6 / 24;
  const time330PM = 15.5 / 24;
  // PNA-1: people are keyed by their ROSTER-canonical name (the csr_team list
  // below holds roster spellings). A queue name is not a roster variant, so it
  // keeps its raw lowercased form and still matches the N1:X1 headers.
  const csrKey = csrNameKeyer_(targetSS);
  
  rawDisplay.forEach(row => {
    let startDec = simulateSplitCol2(row[2]); // Col C
    let stopDec  = simulateSplitCol2(row[4]); // Col E
    let talkDec  = parseDurationDecimal(row[6]);  
    
    let callerName = csrKey(row[9]);     // PNA-1
    let calleeName = csrKey(row[11]);    // PNA-1
    
    if (startDec === -1 || stopDec === -1) return;
    
    if (calleeName && startDec > time600AM && stopDec < time330PM && talkDec > 0) {
      if (!agentMetrics[calleeName]) agentMetrics[calleeName] = { totalCalls: 0, queues: {} };
      agentMetrics[calleeName].totalCalls++;
    }
    
    if (callerName && calleeName && startDec > time600AM && stopDec < time330PM) {
      if (!agentMetrics[callerName]) agentMetrics[callerName] = { totalCalls: 0, queues: {} };
      // Count DISTINCT transferred CALLS, not legs. A single transfer to a
      // queue that fans out to N ring-legs emits N rows with the same
      // caller->callee; without this dedup each leg was counted (e.g. 1
      // transfer to Field Ops that rang 7 agents logged as 7). Dedup by the
      // ROOT call id (parent-call id if present, else call id -- the same
      // call-level identity DQE's uniqueParentCalls / inbound_calls use), so
      // all legs of one call collapse to one transfer.
      if (!agentMetrics[callerName].queues[calleeName]) agentMetrics[callerName].queues[calleeName] = new Set();
      agentMetrics[callerName].queues[calleeName].add(csrRootCallId_(row));
    }
  });
  
  const csrTeamRange = targetSS.getRangeByName("csr_team");
  if (!csrTeamRange) {
    // C-8: see calcQcdReport -- name the missing named range.
    throw new Error('calcCsrReport: the "csr_team" named range is missing from the CDR Report '
      + 'spreadsheet. Re-create it (Data -> Named ranges) over the CSR roster cells.');
  }
  const csrRange = csrTeamRange.getValues();
  const csrNames = [];
  
  csrRange.forEach(row => {
    if (row[0]) {
      // Splits "Name, Ext" by the comma, takes the first part, and removes extra spaces
      const rawName = String(row[0]).split(",")[0].trim();
      csrNames.push(rawName);
    }
  });

 const colJ_Values = []; // Agent Names
  const colK_Values = []; // Transfer %
  const colL_Values = []; // Total Calls
  const colM_Values = []; // Total Transferred
  const colN_X_Values = []; // Queues
  
  // FIX: Loop through the new csrNames array, not the deleted reportData
csrNames.forEach(agentName => {
    let lowerAgent = csrKey(agentName);   // PNA-1: the list entry, keyed like the feed names
    
    // NEW FIX: If the agent has no data logged in the memory bank, skip them completely!
    if (!agentMetrics[lowerAgent]) return; 
    
    // Push the properly capitalized name for Column J
    colJ_Values.push([agentName]);
    
    let tCalls = agentMetrics[lowerAgent] ? agentMetrics[lowerAgent].totalCalls : 0;
    colL_Values.push([tCalls]); 
    
    let queueRow = [];
    let tTransferred = 0; 
    
    queueHeaders.forEach(qHead => {
      let count = 0;
      if (agentMetrics[lowerAgent] && agentMetrics[lowerAgent].queues[qHead]) {
        // queues[qHead] is a Set of distinct root-call-ids -> size = #transfers.
        count = agentMetrics[lowerAgent].queues[qHead].size;
      }
      queueRow.push(count);
      tTransferred += count; 
    });
    colN_X_Values.push(queueRow);
    
    colM_Values.push([tTransferred]);
    
    let tPct = tCalls > 0 ? (tTransferred / tCalls) : 0;
    colK_Values.push([tPct]);
  });

  return { 
    agents: colJ_Values,
    transPct: colK_Values,
    totalCalls: colL_Values,
    totalTransferred: colM_Values,
    queues: colN_X_Values,
    // F63: the order the queue counts were computed in (QCDR Output N1:X1),
    // so the writers can check it against the history sheet's own header.
    headers: queueHeadersRaw.map(h => String(h == null ? '' : h).trim())
  };
}

/**
 * F63 (broad-scan 2026-10-14). PURE. The per-queue counts are computed in
 * QCDR Output N1:X1 order and written positionally into CSR Transfer
 * Historical Data H..R, whose OWN header row labels them on the dashboard
 * (Data.gs reads the labels from the sheet). A reorder on either side
 * silently files every count under the wrong queue. The two headers need not
 * be spelled alike -- the history row may carry friendlier labels -- so the
 * check fires only on a PROVABLE reorder: a source queue name that appears in
 * the history header at a DIFFERENT position. Returns the displaced names
 * ('' when none).
 */
function csrQueueHeaderReorder_(sourceHeaders, historyHeaders) {
  var norm = function (v) { return String(v == null ? '' : v).trim().toLowerCase(); };
  var hist = (historyHeaders || []).map(norm);
  var bad = [];
  (sourceHeaders || []).forEach(function (h, i) {
    var n = norm(h);
    if (!n) return;
    var j = hist.indexOf(n);
    if (j !== -1 && j !== i) bad.push('"' + String(h).trim() + '" is column ' + (i + 1) + ' in QCDR Output N1:X1 but column '
      + (j + 1) + ' in the history header');
  });
  return bad.join('; ');
}

/** F63. The reorder check against the live sheet's H1:R1; '' when it cannot be read. */
function csrHistoryHeaderProblem_(csrHD, sourceHeaders) {
  try {
    if (!csrHD || !sourceHeaders || !sourceHeaders.length || csrHD.getMaxColumns() < 18) return '';
    var hist = csrHD.getRange(1, 8, 1, 11).getDisplayValues()[0];
    var bad = csrQueueHeaderReorder_(sourceHeaders, hist);
    return bad ? ('CSR Transfer per-queue columns are out of order -- ' + bad
      + '. Not written: re-align the two headers, then re-import the date.') : '';
  } catch (e) { return ''; }
}

/**
 * Root call id for transfer dedup: the parent-call id (col O / index 14) when
 * present, else the call id (col A / index 0). Mirrors the call-level identity
 * used by DQE (uniqueParentCalls) and inbound_calls. Multiple legs of one
 * transferred call share this id, so counting distinct values = #transfers.
 */
function csrRootCallId_(row) {
  var parent = String(row[14] == null ? '' : row[14]).trim();
  if (parent && parent.toUpperCase() !== 'N/A') return parent;
  return String(row[0] == null ? '' : row[0]).trim();
}

/**
 * STANDING GUARD (pure, unit-tested). Scans a CSR Transfer Historical Data
 * write batch for rows whose Transferred count is egregiously high relative
 * to Total Calls -- the observable symptom of a ring fan-out re-inflation
 * (e.g. the dedup in calcCsrReport getting reverted to leg-counting, or a new
 * fan-out vector). Deliberately CONSERVATIVE so it doesn't false-fire on a
 * normal day: Transferred and Total Calls are different populations (caller->
 * queue vs callee-talk), so a high Trans % alone is legitimate -- this only
 * trips on gross inflation (Transferred >= floor AND >= ratio x Total Calls).
 * Returns the offending rows for a best-effort Pipeline Health tripwire; it
 * never blocks the import. csrBatch row shape (INV: matches the write):
 * [monthStr, weekStr, dateObj, agent, transPct, totalCalls, transferred, ...11 queues].
 *
 * @param {Array<Array>} csrBatch
 * @param {{ratio?:number, floor?:number}} [opts]
 * @returns {Array<{agent:string,totalCalls:number,transferred:number}>}
 */
function csrTransferGuardFindings_(csrBatch, opts) {
  var ratio = (opts && opts.ratio) || 3;    // Transferred > 3x Total Calls
  var floor = (opts && opts.floor) || 10;   // and >= 10 absolute
  var out = [];
  (csrBatch || []).forEach(function (row) {
    var totalCalls = Number(row[5]) || 0;
    var transferred = Number(row[6]) || 0;
    if (transferred >= floor && transferred > ratio * Math.max(totalCalls, 1)) {
      out.push({ agent: String(row[3] || '').trim(), totalCalls: totalCalls, transferred: transferred });
    }
  });
  return out;
}

/**
 * RETROACTIVE REPAIR (editor-run). Recomputes the per-agent CSR transfer
 * counts for the date currently in the target "Raw Data" sheet using the
 * fixed calcCsrReport (distinct-call dedup), and OVERWRITES IN PLACE only the
 * affected columns of that date's rows in "CSR Transfer Historical Data" --
 * Trans % (col E), Transferred (col G), and the 11 per-queue cols (H..R).
 * Total Calls (col F) is left untouched (the fix doesn't change it; it's
 * talk>0-gated). Surgical (no delete/reappend), so Month/Week/Date/Agent and
 * the sheet's row order are preserved. Idempotent: re-running yields the same
 * corrected numbers.
 *
 * Use this to fix an already-written day (e.g. 06/22) WITHOUT a full
 * re-import, since the target "Raw Data" sheet still holds that day's legs.
 * (CSR Transfer Historical Data is sheet-only -- not mirrored to Neon -- so
 * there is no mirror to re-sync.) Returns a summary {date, updated, ...}.
 */
function repairCsrTransferForRawDataDate() {
  var ss = SpreadsheetApp.openById(getTargetSsId_());
  var rawSheet = ss.getSheetByName('Raw Data');
  var csrHD = ss.getSheetByName('CSR Transfer Historical Data');
  if (!rawSheet || !csrHD) throw new Error('Raw Data or CSR Transfer Historical Data sheet missing.');

  var rawDispAll = rawSheet.getDataRange().getDisplayValues();
  if (rawDispAll.length < 2) { Logger.log('repairCsrTransfer: Raw Data empty.'); return { date: null, updated: 0 }; }

  // ING-7 (broad-scan 2026-09-23; P-7's sibling): the date used to come from
  // the FIRST data row, and a D-1 carry-over leg sorts first -- so the repair
  // overwrote D-1's rows with day D's counts. Take the grid's MAJORITY date
  // instead (strays are a handful of legs) and drop the other-date legs
  // before recomputing, as the DQE (P-7) and Direct (ING-1) builds do.
  var split = csrRepairDayRows_(rawDispAll);
  var rawDateIso = split.dateIso;
  if (!rawDateIso) throw new Error('Could not determine the date from Raw Data.');
  var rawDisp = split.rows;
  if (split.strays) {
    Logger.log('repairCsrTransfer: dropped %s leg(s) dated off %s before recomputing.', split.strays, rawDateIso);
  }

  // ING-7: serialize against the daily import (same project, same script
  // lock), which deletes/re-appends a date's rows in this very sheet.
  var repairLock = LockService.getScriptLock();
  if (!repairLock.tryLock(30000)) {
    throw new Error('repairCsrTransfer: an import is running (script lock busy) -- re-run when it finishes.');
  }
  // PCC-3 (broad-scan 2026-11-24, scan F37): the script lock cannot hold off
  // cdr-report's nightly sort (another project), which re-sorts this sheet --
  // and this repair writes BY ROW POSITION. The CR-5 marker makes the sort
  // defer while the repair runs; csrRepairApply_ re-verifies the rows it is
  // about to write in case a sort was already under way.
  bulkMarkerSet_(ss);
  try {
    return csrRepairApply_(ss, csrHD, rawDisp, rawDateIso, split.strays);
  } finally {
    bulkMarkerClear_(ss);
    repairLock.releaseLock();
  }
}

/**
 * ING-7. Pure: the majority date of a Raw Data display grid and the grid with
 * only that date's legs kept (header + undated rows kept). Returns
 * { dateIso, rows, strays }. Since ST2 a view over rawGridDay_.
 */
function csrRepairDayRows_(rawDisp) {
  var d = rawGridDay_(rawDisp);
  return { dateIso: d.dateIso, rows: d.rows, strays: d.strays };
}

/** ING-7: the repair body, under the caller's lock. */
function csrRepairApply_(ss, csrHD, rawDisp, rawDateIso, strays) {
  // Recompute with the FIXED engine (calcCsrReport reads the display grid).
  var csrData = calcCsrReport(rawDisp, ss);
  // F63: H..R are overwritten positionally here too -- same refusal.
  var headerProblem = csrHistoryHeaderProblem_(csrHD, csrData.headers);
  if (headerProblem) throw new Error('repairCsrTransfer: ' + headerProblem);
  var byAgent = {};
  csrData.agents.forEach(function (a, idx) {
    byAgent[String(a[0]).trim().toLowerCase()] = {
      transPct: csrData.transPct[idx][0],
      totalCalls: csrData.totalCalls[idx][0],
      transferred: csrData.totalTransferred[idx][0],
      queues: csrData.queues[idx],   // 11-element array, queueHeaders order
    };
  });

  // Walk CSR Transfer Historical Data; overwrite cols E,G,H..R for matching rows.
  var last = csrHD.getLastRow();
  if (last < 2) { Logger.log('repairCsrTransfer: CSR history empty.'); return { date: rawDateIso, updated: 0 }; }
  var width = 18;   // A..R
  var vals = csrHD.getRange(2, 1, last - 1, width).getValues();
  var disp = csrHD.getRange(2, 1, last - 1, width).getDisplayValues();
  var updated = 0, missing = [], totalCallsMismatch = [], plan = [];

  for (var r = 0; r < vals.length; r++) {
    var rowDateIso = parseDateForNeon(String(disp[r][2] || '').trim());
    if (rowDateIso !== rawDateIso) continue;
    var agentKey = String(vals[r][3] || '').trim().toLowerCase();
    var rec = byAgent[agentKey];
    if (!rec) { missing.push(vals[r][3]); continue; }
    if (Number(vals[r][5]) !== Number(rec.totalCalls)) {
      totalCallsMismatch.push(vals[r][3] + ' (sheet ' + vals[r][5] + ' vs recompute ' + rec.totalCalls + ')');
    }
    // ING-7: write ONLY this row's recomputed cells (E, G, H..R). The whole-
    // sheet getValues -> setValues round trip it replaces rewrote every row of
    // the sheet, so a concurrent change anywhere in it was overwritten with the
    // snapshot, and neutralized formula cells came back live (the R8-3 class).
    // F (Total Calls) sits between E and G and is written back unchanged.
    var out = [rec.transPct, vals[r][5], rec.transferred];
    for (var q = 0; q < 11; q++) out.push(rec.queues[q] != null ? rec.queues[q] : 0);   // H..R
    plan.push({ r: r, out: out });
  }

  // PCC-3 (scan F37): re-verify, right before the first write, that every row
  // about to be written still holds the date and agent it was planned for (and
  // the sheet has not grown or shrunk) -- the CRT-7 pattern. A re-sort under
  // the repair would otherwise land these figures on other agents' rows.
  if (plan.length) {
    if (csrHD.getLastRow() !== last) {
      throw new Error('repairCsrTransfer: CSR Transfer Historical Data changed while the repair ran (row count '
        + last + ' -> ' + csrHD.getLastRow() + ') -- NOTHING was written; re-run.');
    }
    var nowDate = csrHD.getRange(2, 3, last - 1, 1).getDisplayValues();
    var nowAgent = csrHD.getRange(2, 4, last - 1, 1).getValues();
    plan.forEach(function (p) {
      if (String(nowDate[p.r][0]) !== String(disp[p.r][2]) || String(nowAgent[p.r][0]) !== String(vals[p.r][3])) {
        throw new Error('repairCsrTransfer: CSR Transfer Historical Data changed while the repair ran (row '
          + (p.r + 2) + ' no longer holds ' + vals[p.r][3] + ' on ' + disp[p.r][2] + ', e.g. the nightly sort) '
          + '-- NOTHING was written; re-run.');
      }
    });
  }
  plan.forEach(function (p) {
    csrHD.getRange(p.r + 2, 5, 1, 14).setValues([p.out]);
    updated++;
  });

  Logger.log('repairCsrTransfer: date=%s updated=%s rows; missing-in-recompute=%s; totalCalls-mismatch=%s; stray legs dropped=%s',
    rawDateIso, updated, JSON.stringify(missing), JSON.stringify(totalCallsMismatch), strays || 0);
  return { date: rawDateIso, updated: updated, missingInRecompute: missing,
           totalCallsMismatch: totalCallsMismatch, strayLegsDropped: strays || 0 };
}

/**
 * READ-ONLY VET (editor-run). Scans the WHOLE "CSR Transfer Historical Data"
 * sheet for rows likely inflated by the ring fan-out over-count (a single
 * transfer to a queue that rang N agents counted as N), WITHOUT needing the
 * per-leg Raw Data (which is pruned ~14 days, so most history can't be
 * exactly recomputed). Never writes to the data sheet -- findings go to a
 * separate "CSR Transfer Vet" diagnostic sheet (created/cleared each run) and
 * to the log.
 *
 * Why a trusted-reference comparison (not a self-spike detector): the fan-out
 * bug was SYSTEMATIC -- it inflated essentially every pre-fix day by roughly
 * each destination queue's fan-out factor. A "spike vs this agent's own
 * history" test would miss a uniform multiplier (the whole history is
 * inflated). So we split each agent's days into a TRUSTED reference window
 * (Date >= referenceFromIso -- the repaired 06/22 day plus any post-fix
 * imports) and a SUSPECT era (before it), and compare medians. A suspect-era
 * median well above the reference median reveals systematic inflation AND
 * estimates the factor. `Total Calls` (col F) is the clean baseline -- the
 * fix never touched it -- so Trans % drift corroborates a Transferred-only
 * inflation.
 *
 * Three signals (per agent, using the agent's own days with Total Calls > 0):
 *   1. SYSTEMATIC  -- suspect-era median of a column (Transferred total or a
 *      per-queue col) >= INFLATION_RATIO x reference median (+ MIN_DELTA abs).
 *      Reports the ratio (~ the fan-out factor) and a low-confidence note when
 *      there are < 3 reference days.
 *   2. SPIKE       -- an individual suspect row's per-queue cell >= SPIKE_RATIO
 *      x the agent's reference median for that queue (and >= SPIKE_FLOOR abs).
 *      Catches one-off over-counts even without a clean systematic signal.
 *   3. PCT_EXTREME -- any row (any era) whose Trans % exceeds PCT_EXTREME; a
 *      strong (not impossible) smell of Transferred outrunning Total Calls.
 *
 * Cannot auto-fix suspect rows (their legs are gone); use this to scope how
 * widespread the inflation is and which agent/queue/dates to inspect. For the
 * recent dates whose per-day import sheets survive, an exact recompute+repair
 * is the follow-on (vs this heuristic). Returns a summary object.
 *
 * @param {string} [referenceFromIso='2026-06-22'] yyyy-mm-dd; rows on/after
 *   this date are treated as trusted (the repaired + post-fix era).
 */
function vetCsrTransferHistory(referenceFromIso) {
  var REF_FROM = String(referenceFromIso || '2026-06-22').trim();
  var INFLATION_RATIO = 1.8;   // suspect median >= 1.8x reference median
  var MIN_DELTA = 2;           // and at least +2 absolute, to ignore noise
  var SPIKE_RATIO = 3;         // a single row's queue cell >= 3x ref median
  var SPIKE_FLOOR = 5;         // and >= 5 absolute
  var PCT_EXTREME = 1.5;       // Trans % > 150%
  var LOW_CONF_REF_DAYS = 3;   // < this many reference days -> low confidence

  var ss = SpreadsheetApp.openById(getTargetSsId_());
  var csrHD = ss.getSheetByName('CSR Transfer Historical Data');
  if (!csrHD) throw new Error('CSR Transfer Historical Data sheet missing.');

  var last = csrHD.getLastRow();
  if (last < 2) { Logger.log('vetCsrTransfer: history empty.'); return { rows: 0, findings: 0 }; }

  var width = 18;  // A..R
  var header = csrHD.getRange(1, 1, 1, width).getValues()[0];
  var vals = csrHD.getRange(2, 1, last - 1, width).getValues();
  var disp = csrHD.getRange(2, 1, last - 1, width).getDisplayValues();

  // Column labels for the 11 per-queue cols (H..R = indices 7..17).
  var queueLabels = [];
  for (var qi = 0; qi < 11; qi++) queueLabels.push(String(header[7 + qi] || ('Queue ' + (qi + 1))).trim());

  // Build per-agent day series. Each day: { dateIso, totalCalls, transferred,
  // transPct, queues[11], rowNum (1-based sheet row), isRef }.
  var byAgent = {};   // agentKey -> { name, days: [] }
  for (var r = 0; r < vals.length; r++) {
    var dateIso = parseDateForNeon(String(disp[r][2] || '').trim());
    if (!dateIso) continue;
    var agentName = String(vals[r][3] || '').trim();
    var agentKey = agentName.toLowerCase();
    if (!agentKey) continue;
    if (!byAgent[agentKey]) byAgent[agentKey] = { name: agentName, days: [] };
    var queues = [];
    for (var q = 0; q < 11; q++) queues.push(Number(vals[r][7 + q]) || 0);
    byAgent[agentKey].days.push({
      dateIso: dateIso,
      totalCalls: Number(vals[r][5]) || 0,
      transferred: Number(vals[r][6]) || 0,
      transPct: Number(vals[r][4]) || 0,
      queues: queues,
      rowNum: r + 2,
      isRef: dateIso >= REF_FROM,
    });
  }

  function median(arr) {
    if (!arr.length) return null;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // findings rows: [Type, Agent, Column, Suspect value, Reference, Ratio,
  //                 Confidence, Date(s)/Detail]
  var findings = [];
  var agentKeys = Object.keys(byAgent).sort();

  agentKeys.forEach(function (k) {
    var rec = byAgent[k];
    // Only days with real activity feed the medians.
    var refDays = rec.days.filter(function (d) { return d.isRef && d.totalCalls > 0; });
    var susDays = rec.days.filter(function (d) { return !d.isRef && d.totalCalls > 0; });

    // Column accessors: index -1 = Transferred total, 0..10 = queue cols.
    function colVal(day, idx) { return idx < 0 ? day.transferred : day.queues[idx]; }
    function colLabel(idx) { return idx < 0 ? 'Transferred (total)' : queueLabels[idx]; }

    for (var idx = -1; idx < 11; idx++) {
      var refVals = refDays.map(function (d) { return colVal(d, idx); }).filter(function (v) { return v > 0; });
      var susVals = susDays.map(function (d) { return colVal(d, idx); }).filter(function (v) { return v > 0; });
      var refMed = median(refVals);

      // 1. SYSTEMATIC inflation (needs a reference baseline + suspect data).
      if (refMed != null && refMed > 0 && susVals.length) {
        var susMed = median(susVals);
        if (susMed >= INFLATION_RATIO * refMed && (susMed - refMed) >= MIN_DELTA) {
          var conf = refDays.length < LOW_CONF_REF_DAYS ? ('low (' + refDays.length + ' ref day' + (refDays.length === 1 ? '' : 's') + ')') : 'ok';
          findings.push(['SYSTEMATIC', rec.name, colLabel(idx), susMed, refMed,
            +(susMed / refMed).toFixed(2), conf,
            susDays.length + ' suspect day(s) before ' + REF_FROM]);
        }
      }

      // 2. SPIKE: individual suspect rows far above the reference median.
      if (refMed != null && refMed > 0) {
        susDays.forEach(function (d) {
          var v = colVal(d, idx);
          if (v >= SPIKE_RATIO * refMed && v >= SPIKE_FLOOR) {
            findings.push(['SPIKE', rec.name, colLabel(idx), v, refMed,
              +(v / refMed).toFixed(2), '', d.dateIso + ' (row ' + d.rowNum + ')']);
          }
        });
      }
    }

    // 3. PCT_EXTREME: any row with Trans % over the cap (any era).
    rec.days.forEach(function (d) {
      if (d.transPct > PCT_EXTREME) {
        findings.push(['PCT_EXTREME', rec.name, 'Trans %', +(d.transPct * 100).toFixed(0) + '%', '', '',
          d.isRef ? 'ref-era' : 'suspect-era',
          d.dateIso + ' (row ' + d.rowNum + ', T=' + d.transferred + '/Calls=' + d.totalCalls + ')']);
      }
    });
  });

  // Write the findings to a separate diagnostic sheet (never the data sheet).
  var reportName = 'CSR Transfer Vet';
  var report = ss.getSheetByName(reportName);
  if (!report) report = ss.insertSheet(reportName);
  else report.clearContents();
  var head = ['Type', 'Agent', 'Column', 'Suspect value', 'Reference (median)', 'Ratio', 'Confidence', 'Date(s) / detail'];
  report.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (findings.length) {
    // Stable sort: Type, then Ratio desc (most inflated first), then Agent.
    var typeOrder = { SYSTEMATIC: 0, SPIKE: 1, PCT_EXTREME: 2 };
    findings.sort(function (a, b) {
      if (typeOrder[a[0]] !== typeOrder[b[0]]) return typeOrder[a[0]] - typeOrder[b[0]];
      var ra = Number(a[5]) || 0, rb = Number(b[5]) || 0;
      if (rb !== ra) return rb - ra;
      return String(a[1]).localeCompare(String(b[1]));
    });
    report.getRange(2, 1, findings.length, head.length).setValues(findings);
  } else {
    report.getRange(2, 1).setValue('No likely-inflated rows found (reference from ' + REF_FROM + ').');
  }
  report.setFrozenRows(1);

  var counts = { SYSTEMATIC: 0, SPIKE: 0, PCT_EXTREME: 0 };
  findings.forEach(function (f) { counts[f[0]]++; });
  Logger.log('vetCsrTransfer: scanned %s rows / %s agents; findings=%s (systematic=%s, spike=%s, pct-extreme=%s); referenceFrom=%s; report sheet="%s".',
    vals.length, agentKeys.length, findings.length, counts.SYSTEMATIC, counts.SPIKE, counts.PCT_EXTREME, REF_FROM, reportName);
  return {
    rows: vals.length, agents: agentKeys.length, referenceFrom: REF_FROM,
    findings: findings.length, byType: counts, reportSheet: reportName,
  };
}