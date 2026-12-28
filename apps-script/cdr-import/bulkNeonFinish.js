// bulkNeonFinish.js -- BM-1 (owner 2026-12-08): the bulk run copies its own
// dates to Neon.
// =============================================================================
// The bulk rebuild (processBulkQueue) writes DQE Historical Data and Direct
// Call History with the Neon mirror DEFERRED (skipNeon), and never runs the
// per-call capture -- so every batch used to end with hand-run passes in two
// projects (backfillDQEHistoryUpsert in cdr-report, backfillDirectCallToNeon
// here, plus backfillInboundCalls / backfillOutboundCalls), each needing its
// own date window in Script Properties. CDR and QCD were already mirrored by
// the archive step.
//
// Now the bulk run's close hands its dates to this end-pass, which replaces
// each date in Neon, oldest first:
//
//   1. inbound_calls   -- from the Call_Legs_<date> tab (least recoverable
//   2. outbound_calls     first: neither table has a sheet primary, F12)
//   3. dqe_history      -- AUTHORITATIVE per-date replace from DQE Historical
//                          Data (the IMP-5 writer; agents the rebuild dropped
//                          are deleted, so the PIPE-1 prune is not needed)
//   4. direct_call_history -- the DBR-1 per-date replace from Direct Call History,
//      and in the SAME transaction direct_calls, the per-call list behind the
//      agent panel's Direct tab (#90), rebuilt from the Call_Legs tab with
//      the build's own rules (FO-261-19: the bulk build skips Neon, so it
//      never wrote that list, and nothing else had it once the tab went)
//
// It runs from a one-shot trigger about a minute after the bulk run closes,
// stops at its time budget and schedules itself again, and emails a per-date
// summary when the last date is done: Neon's rows BEFORE -> AFTER for DQE and
// Direct, the stale rows removed (agents Neon had that the sheet no longer
// has), and the inbound / outbound call counts.
//
//   - Hold switch: Script Property BULK_HOLD_NEON = true queues the dates but
//     does NOT schedule the pass, so the dashboard's runBackfillBeforeAfter can
//     still read Neon's old figures. CDR Tools -> Bulk Export -> "Finish Neon
//     copy for the last bulk run" (finishBulkNeonMirror) then runs it.
//   - Neon unreachable: the dates stay queued and the pass retries every 15
//     minutes, up to BULK_NEON_MAX_UNREACHABLE_ runs, then emails and stops.
//   - A date that FAILS (a write error, not reachability) is set aside, the
//     pass moves on, and the summary names it; the menu item retries it, and
//     "Drop failed Neon-copy dates" (dropFailedBulkNeonDates, FO-261-21) gives
//     up on it -- which also releases its split tab.
//   - A date with NO rows in a sheet leaves that table's Neon rows as they are
//     (the mirrorDqeForDate_ rule): an empty rebuild is not proof the date is
//     empty, and the force-path guards already flag a lost rebuild. The one
//     exception is a person's: "Clear an empty date from Neon"
//     (clearEmptyDqeDateFromNeon, NC-1) deletes a date's dqe_history rows
//     once DQE Historical Data holds none -- a closed day rebuilt to nothing.
//   - The split tabs: removeRebuiltSplitTabs keeps a tab whose date is still
//     queued here, since the inbound / outbound copy and the per-call Direct
//     list read it. A date whose tab is gone keeps its old direct_calls rows
//     (the summary says "no Call_Legs tab"); the counts are still replaced.
//
// State is engine state, never set by hand: {dates, failed, results,
// unreachableRuns, queuedAt, emailed}, kept as JSON in BULK_NEON_PENDING. A
// Script Property VALUE is capped near 9 KB, and a run of about 60 dates used
// to pass it: the write threw, the pass had already deleted its own trigger,
// and nothing ran or reported again (BRS-1, broad-scan 2026-12-18). So:
//   - a state past one value is split across BULK_NEON_PENDING,
//     BULK_NEON_PENDING_2, ... written in ONE setProperties call (a state that
//     fits one value is stored exactly as before);
//   - the per-date results are emailed in parts of BULK_NEON_RESULTS_FLUSH_
//     dates and dropped from the state, so no result is ever cut silently;
//   - a state that cannot be saved or read, or any other unexpected stop,
//     emails, logs a `bulkNeonCopy` FAILURE row to Pipeline Health and leaves
//     the dates queued for the menu item. A clean finish logs a success row,
//     so the Health page's "Recent pipeline step failures" follows the pass.
// The retention prune keeps the Call_Legs tab of every date still queued here
// (BRS-2, retentionOwedIsos_).
// =============================================================================

var BULK_NEON_STATE_PROP_ = 'BULK_NEON_PENDING';
var BULK_NEON_HOLD_PROP_ = 'BULK_HOLD_NEON';
var BULK_NEON_HANDLER_ = 'runBulkNeonFinish_';
// One run's budget. Each date costs roughly half a minute to a minute and a half
// (the per-call captures and the Direct list compute dominate); the pass reschedules itself for the rest.
var BULK_NEON_BUDGET_MS_ = 270000;
var BULK_NEON_MAX_UNREACHABLE_ = 8;
// BRS-1: one property value holds at most ~9 KB. The JSON is ASCII-escaped, so
// characters are bytes and 8000 leaves room for the head's "~parts~length~".
var BULK_NEON_CHUNK_CHARS_ = 8000;
// BRS-1: results are emailed in parts of this many dates and then dropped from the
// state (the old cap of 120 cut the oldest results out of the summary instead).
var BULK_NEON_RESULTS_FLUSH_ = 150;
var BULK_NEON_ERR_CHARS_ = 300;     // one step's error text, as kept in the state
var BULK_NEON_HEALTH_STEP_ = 'bulkNeonCopy';
// NCK-1 (cycle 262, H3 / G7): the two post-rebuild checks, run on each date's
// DQE rows before they are copied. A row that answered calls with 0:00:00 talk
// is normal once a date at most; this many is the signature of a rebuild from
// a source without talk fields (the Aug 5-13 2026 incident, Operator State #56).
var BULK_NEON_ZERO_TALK_WARN_ = 3;
var BULK_NEON_WARN_NAMES_ = 3;      // names quoted per warning

// FO-261-22: Logger.log formats a NUMBER in a %s slot as a Java Double
// ("1.0 date(s)"), so substitute here and hand it one finished string (dcLog_'s rule).
function bnLog_(fmt) {
  var a = arguments;
  var i = 1;
  Logger.log(String(fmt).replace(/%s/g, function () { return i < a.length ? String(a[i++]) : '%s'; }));
}

/** BRS-1: the stored JSON, joined from its parts. null when nothing is stored; throws when a part is missing. */
function bnStateRaw_(props) {
  var head = props.getProperty(BULK_NEON_STATE_PROP_);
  if (!head) return null;
  var m = /^~(\d+)~(\d+)~/.exec(head);
  if (!m) return head;   // one value: plain JSON, the format before BRS-1 too
  var parts = Number(m[1]), len = Number(m[2]);
  var json = head.slice(m[0].length);
  for (var i = 2; i <= parts; i++) json += (props.getProperty(BULK_NEON_STATE_PROP_ + '_' + i) || '');
  if (json.length !== len) {
    throw new Error('part of it is missing (' + json.length + ' of ' + len + ' characters)');
  }
  return json;
}

/** How many properties the stored state spans (0 when none). */
function bnStateParts_(props) {
  var head = props.getProperty(BULK_NEON_STATE_PROP_);
  if (!head) return 0;
  var m = /^~(\d+)~/.exec(head);
  return m ? Number(m[1]) : 1;
}

/**
 * The pending state. THROWS when a state is stored but cannot be read (BRS-1): an
 * unreadable queue used to read as "nothing queued", and the next write then
 * deleted it -- the dates were dropped with no word. The callers report it and
 * leave the property for a person to look at.
 */
function bnStateRead_() {
  var st = null;
  var raw;
  try {
    raw = bnStateRaw_(PropertiesService.getScriptProperties());
    st = JSON.parse(raw || 'null');
  } catch (e) {
    throw new Error('the bulk Neon queue (' + BULK_NEON_STATE_PROP_ + ') could not be read: '
      + (e && e.message ? e.message : e));
  }
  if (raw && (!st || typeof st !== 'object')) {
    throw new Error('the bulk Neon queue (' + BULK_NEON_STATE_PROP_ + ') could not be read: not a queue');
  }
  if (!st || typeof st !== 'object') st = {};
  return {
    dates: Array.isArray(st.dates) ? st.dates.filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); }) : [],
    failed: (st.failed && typeof st.failed === 'object') ? st.failed : {},
    results: Array.isArray(st.results) ? st.results : [],
    unreachableRuns: Number(st.unreachableRuns) || 0,
    queuedAt: st.queuedAt || null,
    emailed: Number(st.emailed) || 0,   // BRS-1: dates already reported in an earlier part of the summary
    warned: Number(st.warned) || 0,     // NCK-1: dates copied with a warning so far in this pass
  };
}

/**
 * Save the state, split across as many properties as it needs (BRS-1). All parts
 * go in ONE setProperties call, so a run cut short cannot leave half a state;
 * parts a shorter state no longer uses are deleted after.
 */
function bnStateWrite_(st) {
  var props = PropertiesService.getScriptProperties();
  var had = bnStateParts_(props);
  var drop = function (from) {
    for (var i = Math.max(2, from); i <= had; i++) props.deleteProperty(BULK_NEON_STATE_PROP_ + '_' + i);
  };
  if (!st.dates.length && !Object.keys(st.failed).length && !st.results.length) {
    props.deleteProperty(BULK_NEON_STATE_PROP_);
    drop(2);
    return;
  }
  // ASCII-only, so a character is a byte against the per-value cap.
  var json = JSON.stringify(st).replace(/[\u007f-\uffff]/g, function (c) {
    return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4);
  });
  if (json.length <= BULK_NEON_CHUNK_CHARS_) {
    props.setProperty(BULK_NEON_STATE_PROP_, json);
    drop(2);
    return;
  }
  var chunks = [];
  for (var at = 0; at < json.length; at += BULK_NEON_CHUNK_CHARS_) chunks.push(json.slice(at, at + BULK_NEON_CHUNK_CHARS_));
  var set = {};
  set[BULK_NEON_STATE_PROP_] = '~' + chunks.length + '~' + json.length + '~' + chunks[0];
  for (var c = 1; c < chunks.length; c++) set[BULK_NEON_STATE_PROP_ + '_' + (c + 1)] = chunks[c];
  props.setProperties(set);
  drop(chunks.length + 1);
}

/** Save with one retry. Returns null when saved, else the error text (BRS-1: the caller stops and reports). */
function bnStateSave_(st) {
  var msg = null;
  for (var attempt = 0; attempt < 2; attempt++) {
    try { bnStateWrite_(st); return null; }
    catch (e) { msg = (e && e.message) ? e.message : String(e); }
  }
  return msg;
}

/** One row on the Pipeline Health sheet for the pass's outcome (best-effort; never throws). */
function bnHealth_(status, rows, notes) {
  try {
    if (typeof logPipelineHealthWithFallback_ === 'function') {
      logPipelineHealthWithFallback_(null, { step: BULK_NEON_HEALTH_STEP_, status: status, rows: rows, notes: notes });
    }
  } catch (e) { /* the log line and the email carry it */ }
}

/**
 * BRS-1: the pass stopped on something it cannot work past (the queue could not
 * be saved or read, or an unexpected error). Emails, logs a failure row, and
 * does NOT reschedule -- a loop that cannot save its progress would redo the
 * same date forever. The dates stay queued for the menu item.
 */
function bnStopped_(why, copied, remaining) {
  bnLog_('[bulk-neon] STOPPED: %s', why);
  bnNotify_('[CDR Import] Bulk Neon copy stopped',
    'The background Neon copy for the last bulk run stopped: ' + why + '\n\n'
    + (copied ? copied + ' date(s) were copied in this run before it stopped. ' : '')
    + (remaining != null ? remaining + ' date(s) are still queued. ' : 'The queued dates were not changed. ')
    + '\n\nCopying a date again is safe. Once the cause is fixed, run CDR Tools -> Bulk Export -> '
    + '"Finish Neon copy for the last bulk run". The Call_Legs tabs of the queued dates are kept by the '
    + 'nightly prune until then.');
  bnHealth_('failure', copied || 0, 'stopped: ' + String(why).slice(0, 400)
    + ' -- run CDR Tools -> Bulk Export -> "Finish Neon copy for the last bulk run"');
  if (typeof historyStatusPublishSafe_ === 'function') historyStatusPublishSafe_('bulk Neon copy stopped', null, { neon: false });   // HST-1
  return { stopped: true, why: String(why), copied: copied || 0, remaining: remaining };
}

/**
 * The dates still waiting for the end-pass (queued or failed). THROWS when the
 * queue cannot be read -- the retention prune's reader (BRS-2): no proof, no delete.
 */
function bulkNeonPendingDatesStrict_() {
  var st = bnStateRead_();
  var out = {};
  st.dates.forEach(function (d) { out[d] = true; });
  Object.keys(st.failed).forEach(function (d) { out[d] = true; });
  return out;
}

/** The same, for the split-tab guard: an unreadable queue reads as empty there (it is a person's click, and it says what it removes). */
function bulkNeonPendingDates_() {
  try { return bulkNeonPendingDatesStrict_(); } catch (e) { return {}; }
}

function bnHoldOn_() {
  return String(PropertiesService.getScriptProperties().getProperty(BULK_NEON_HOLD_PROP_) || '').trim().toLowerCase() === 'true';
}

function bnSchedule_(minutes) {
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === BULK_NEON_HANDLER_) ScriptApp.deleteTrigger(t);
    });
    ScriptApp.newTrigger(BULK_NEON_HANDLER_).timeBased().after(Math.max(1, minutes) * 60 * 1000).create();
    return true;
  } catch (e) {
    bnLog_('[bulk-neon] could not schedule the Neon copy (%s) -- run CDR Tools -> Bulk Export -> '
      + '"Finish Neon copy for the last bulk run".', e && e.message ? e.message : e);
    return false;
  }
}

/**
 * Called by the bulk run's close (processBulkQueue, and processBatchArchive
 * when it closes a bulk run). Queues the dates and, unless BULK_HOLD_NEON is
 * on, schedules the pass. Never throws: returns the lines for the bulk report,
 * or null when the dates could not be queued (the caller then prints the old
 * hand-run reminders).
 */
function bulkNeonQueueDates_(dates) {
  try {
    var add = (dates || []).map(String).filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); });
    if (!add.length) return [];
    var st = bnStateRead_();
    var seen = {};
    st.dates.concat(add).forEach(function (d) { seen[d] = true; });
    st.dates = Object.keys(seen).sort();
    st.unreachableRuns = 0;
    st.queuedAt = new Date().toISOString();
    bnStateWrite_(st);
    var n = add.length;
    if (bnHoldOn_()) {
      return ['ℹ️ Neon: BULK_HOLD_NEON is on, so these ' + n + ' date(s) are queued but NOT copied to Neon yet. '
        + 'Run any before/after check now, then CDR Tools -> Bulk Export -> "Finish Neon copy for the last bulk run".'];
    }
    var scheduled = bnSchedule_(1);
    return [scheduled
      ? 'ℹ️ Neon: these ' + n + ' date(s) are copied to Neon in the background (DQE, Direct with its per-call list, inbound and outbound calls), '
        + 'starting in about a minute. A summary email follows when it is done; nothing to run by hand.'
      : 'ℹ️ Neon: these ' + n + ' date(s) are queued, but the background copy could not be scheduled. '
        + 'Run CDR Tools -> Bulk Export -> "Finish Neon copy for the last bulk run".'];
  } catch (e) {
    bnLog_('[bulk-neon] could not queue the bulk dates: %s', e && e.message ? e.message : e);
    return null;
  }
}

/** Trigger body: deletes itself, then runs the pass under the script lock. */
function runBulkNeonFinish_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === BULK_NEON_HANDLER_) ScriptApp.deleteTrigger(t);
  });
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) { bnSchedule_(5); return { busy: true }; }
  try {
    return bnRun_(bnStateRead_(), {});
  } catch (e) {
    // BRS-1: this run already deleted its own trigger, so an error that escaped
    // used to end the pass with no trigger, no email and no Health row.
    return bnStopped_((e && e.message) ? e.message : String(e), 0, null);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Menu / editor entry: run the pass now (the hold switch's release). Retries
 * failed dates too, and resets the unreachable count.
 */
function finishBulkNeonMirror() {
  var res;
  // BRS-5: the queue is read UNDER the lock. Read before it, a background run
  // that finished a date in the meantime was overwritten by this stale copy
  // and its dates were copied a second time.
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    res = { busy: true };
    bnLog_('[bulk-neon] another import is running -- try again when it finishes.');
  } else {
    try {
      var st = bnStateRead_();
      var retry = Object.keys(st.failed);
      if (retry.length) {
        var seen = {};
        st.dates.concat(retry).forEach(function (d) { seen[d] = true; });
        st.dates = Object.keys(seen).sort();
        st.failed = {};
      }
      st.unreachableRuns = 0;
      if (!st.dates.length && !st.results.length) {
        res = { nothing: true };
        bnLog_('[bulk-neon] nothing is waiting for a Neon copy.');
      } else {
        res = bnRun_(st, { manual: true });
      }
    } catch (e) {
      res = bnStopped_((e && e.message) ? e.message : String(e), 0, null);   // BRS-1
    } finally {
      lock.releaseLock();
    }
  }
  try {
    SpreadsheetApp.getUi().alert('Neon copy for the last bulk run', bnResultText_(res), SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) { /* editor run: the log has it */ }
  return res;
}

/**
 * FWO-2 (cycle 262, Expansion H2): the pass for a caller that ALREADY holds
 * the script lock -- "Finish what is owed" (finishOwed.js). Unlike the menu
 * item it RESPECTS the hold switch (a person set it to read Neon's old
 * figures first; an unattended run must not take that away) and it is not
 * `manual`, so an over-budget or unreachable run schedules its own
 * continuation as the background pass does. opts.retryFailed: put the dates
 * set aside as FAILED back in the queue first (the menu item's retry).
 * Returns { nothing } | { held, dates } | the pass's own result.
 */
function bulkNeonContinue_(opts) {
  opts = opts || {};
  try {
    var st = bnStateRead_();
    var failed = Object.keys(st.failed);
    if (!st.dates.length && !st.results.length && !(opts.retryFailed && failed.length)) {
      return { nothing: true, failedKept: failed.length };
    }
    if (bnHoldOn_()) return { held: true, dates: st.dates.length, failedKept: failed.length };
    if (opts.retryFailed && failed.length) {
      var seen = {};
      st.dates.concat(failed).forEach(function (d) { seen[d] = true; });
      st.dates = Object.keys(seen).sort();
      st.failed = {};
    }
    st.unreachableRuns = 0;
    return bnRun_(st, {});
  } catch (e) {
    return bnStopped_((e && e.message) ? e.message : String(e), 0, null);   // BRS-1
  }
}

/**
 * FO-261-21 (owner 2026-12-08): menu / editor entry. Gives up on the dates the
 * end-pass set aside as FAILED -- a date that fails the same way on every
 * retry (a refused per-call compute, a write error that is not going away)
 * otherwise stays in BULK_NEON_PENDING for good and holds its split tab.
 * Writes nothing to Neon: each dropped date keeps whatever Neon holds for it
 * now (the summary email named what was not copied). Queued dates that have
 * not failed are untouched. Asks first when there is a UI; an editor run
 * proceeds (choosing it is the confirmation).
 */
function dropFailedBulkNeonDates() {
  var ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (e) { ui = null; }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    bnLog_('[bulk-neon] another import is running -- try again when it finishes.');
    if (ui) ui.alert('Drop failed Neon-copy dates', 'Another import is running. Try again when it finishes.', ui.ButtonSet.OK);
    return { busy: true };
  }
  try {
    var st = bnStateRead_();
    var failed = Object.keys(st.failed).sort();
    if (!failed.length) {
      bnLog_('[bulk-neon] no failed dates to drop.');
      if (ui) ui.alert('Drop failed Neon-copy dates', 'No date is marked as failed.', ui.ButtonSet.OK);
      return { dropped: [] };
    }
    var listing = failed.map(function (d) { return d + ': ' + st.failed[d]; }).join('\n');
    if (ui) {
      var ans = ui.alert('Drop failed Neon-copy dates',
        'Stop retrying these ' + failed.length + ' date(s)? Neon keeps whatever it holds for them now, and '
        + 'Remove Split Tabs may then delete their tabs.\n\n' + listing
        + '\n\nTo fix a date later, re-import it (Operator State #56).', ui.ButtonSet.YES_NO);
      if (ans !== ui.Button.YES) {
        bnLog_('[bulk-neon] drop cancelled; %s failed date(s) kept.', failed.length);
        return { cancelled: true, kept: failed };
      }
    }
    st.failed = {};
    bnStateWrite_(st);
    bnLog_('[bulk-neon] dropped %s failed date(s) -- Neon keeps what it holds for them:\n%s', failed.length, listing);
    // The failure row the pass logged for these dates is answered here, so the
    // Health page stops showing a failure a person has already dealt with.
    bnHealth_('success', 0, failed.length + ' failed date(s) dropped by hand; Neon keeps what it holds for: ' + failed.join(', '));
    if (ui) ui.alert('Drop failed Neon-copy dates', 'Dropped ' + failed.length + ' date(s): ' + failed.join(', ') + '.', ui.ButtonSet.OK);
    return { dropped: failed };
  } finally {
    lock.releaseLock();
  }
}

/**
 * NC-1 (owner 2026-12-15): clear ONE date's dqe_history rows from Neon when
 * DQE Historical Data holds none for it -- the date the company was closed.
 *
 * The bulk end-pass leaves Neon alone for a date with no sheet rows (the
 * header's "an empty rebuild is not proof the date is empty" rule), so a
 * closed day rebuilt to nothing (5/25 Memorial Day: refuseIfForce_ threw, the
 * sheet rows were already gone) kept its old Neon rows, and every Neon-read
 * surface went on counting them. This is the deliberate, confirmed exception
 * to that rule, and it is a person's call, never the pass's:
 *   - CDR Tools -> Bulk Export only: it asks for the date and for a YES on
 *     the exact rows it will delete, so it needs the spreadsheet UI;
 *   - it REFUSES while the sheet holds any row for the date (the sheet is the
 *     authoritative copy -- re-import or the normal copy is the fix then);
 *   - the delete runs in one transaction and rolls back unless it removed
 *     exactly the rows the preview showed (a write landing in between);
 *   - DQE only: the other Neon tables keep their own per-date writers.
 * Add the date to the Company Holidays tab as well (Operator State #27) so
 * the dashboard and team-tools stop expecting data for it.
 */
function clearEmptyDqeDateFromNeon() {
  var TITLE = 'Clear an empty date from Neon';
  var ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (e) { ui = null; }
  if (!ui) {
    bnLog_('[neon-clear] run this from CDR Tools -> Bulk Export: it asks for the date and a confirmation.');
    return { needsUi: true };
  }
  var resp = ui.prompt(TITLE, 'Date to clear from Neon (YYYY-MM-DD or M/D/YYYY). '
    + 'Only a date with NO rows in DQE Historical Data can be cleared.', ui.ButtonSet.OK_CANCEL);
  if (resp.getSelectedButton() !== ui.Button.OK) return { cancelled: true };
  var raw = String(resp.getResponseText() || '').trim();
  var iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(raw) ? parseDateForNeon(raw) : null;
  if (!iso) {
    ui.alert(TITLE, '"' + raw + '" is not a date. Use YYYY-MM-DD, e.g. 2026-05-25.', ui.ButtonSet.OK);
    return { badDate: raw };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    ui.alert(TITLE, 'Another import is running. Try again when it finishes.', ui.ButtonSet.OK);
    return { busy: true };
  }
  var conn = null;
  try {
    var ss = SpreadsheetApp.openById(getTargetSsId_());
    var set = {};
    set[iso] = true;
    // BRS-6 (broad-scan 2026-12-18): "the sheet holds no rows for the date" must
    // be read FROM the sheet. A missing or empty DQE Historical Data (a wrong
    // TARGET_SS_ID, a renamed tab) used to read the same way, and the delete
    // was then offered for a date the real sheet still holds.
    var dqeSheet = ss.getSheetByName('DQE Historical Data');
    if (!dqeSheet || dqeSheet.getLastRow() < 2) {
      bnLog_('[neon-clear] refused %s: DQE Historical Data %s in the target workbook.', iso,
        dqeSheet ? 'holds no rows at all' : 'was not found');
      ui.alert(TITLE, 'DQE Historical Data ' + (dqeSheet ? 'holds no rows at all' : 'was not found')
        + ' in the CDR Report workbook, so nothing shows that ' + iso + ' is empty. Nothing was cleared. '
        + 'Check TARGET_SS_ID (Operator State #15).', ui.ButtonSet.OK);
      return { refused: 'no-dqe-sheet', iso: iso };
    }
    var sheetRows = bnRowsForDates_(dqeSheet, 2, 37, set)[iso] || [];
    if (sheetRows.length) {
      bnLog_('[neon-clear] refused %s: DQE Historical Data holds %s row(s) for it.', iso, sheetRows.length);
      ui.alert(TITLE, 'DQE Historical Data holds ' + sheetRows.length + ' row(s) for ' + iso
        + ', so Neon is not cleared. The sheet is the authoritative copy: re-import the date '
        + '(Operator State #56) and its Neon rows are replaced from it.', ui.ButtonSet.OK);
      return { refused: 'sheet-has-rows', iso: iso, sheetRows: sheetRows.length };
    }

    conn = getReachableNeonConn_();
    if (!conn) {
      ui.alert(TITLE, 'Neon could not be reached. Nothing was cleared; try again later.', ui.ButtonSet.OK);
      return { unreachable: true, iso: iso };
    }
    var names = bnNeonKeys_(conn, 'SELECT agent_name FROM dqe_history WHERE call_date = ?::date ORDER BY agent_name', iso);
    if (!names.length) {
      bnLog_('[neon-clear] %s: Neon holds no dqe_history rows; nothing to clear.', iso);
      ui.alert(TITLE, 'Neon holds no DQE rows for ' + iso + '. Nothing to clear.', ui.ButtonSet.OK);
      return { nothing: true, iso: iso };
    }
    var shown = names.slice(0, 25).join(', ') + (names.length > 25 ? ', and ' + (names.length - 25) + ' more' : '');
    var ans = ui.alert(TITLE, 'DQE Historical Data has no rows for ' + iso + ', but Neon still holds '
      + names.length + ' DQE row(s) for it:\n\n' + shown
      + '\n\nDelete these ' + names.length + ' row(s) from Neon? This cannot be undone '
      + '(re-importing the date puts back whatever its rebuild produces).', ui.ButtonSet.YES_NO);
    if (ans !== ui.Button.YES) {
      bnLog_('[neon-clear] %s: cancelled; Neon keeps its %s row(s).', iso, names.length);
      return { cancelled: true, iso: iso, neonRows: names.length };
    }

    conn.setAutoCommit(false);
    var st = conn.prepareStatement('DELETE FROM dqe_history WHERE call_date = ?::date');
    st.setQueryTimeout(30);   // NTQ-2: the platform refuses more than 30
    st.setString(1, iso);
    var deleted = st.executeUpdate();
    st.close();
    if (deleted !== names.length) {
      conn.rollback();
      bnLog_('[neon-clear] %s: rolled back -- the delete matched %s row(s), the preview showed %s.', iso, deleted, names.length);
      ui.alert(TITLE, 'Nothing was cleared: Neon changed while you were confirming (' + deleted
        + ' row(s) now, ' + names.length + ' shown). Run it again to see the current rows.', ui.ButtonSet.OK);
      return { rolledBack: true, iso: iso, deleted: deleted, previewed: names.length };
    }
    conn.commit();
    bnLog_('[neon-clear] %s: deleted %s dqe_history row(s) (sheet holds none): %s', iso, deleted, names.join(', '));
    ui.alert(TITLE, 'Deleted ' + deleted + ' DQE row(s) for ' + iso + ' from Neon. If the company was '
      + 'closed that day, add it to the Company Holidays tab too (Operator State #27).', ui.ButtonSet.OK);
    return { cleared: deleted, iso: iso };
  } catch (e) {
    if (conn) { try { conn.rollback(); } catch (e2) {} }
    bnLog_('[neon-clear] %s: failed, nothing cleared: %s', iso, (e && e.message) || e);
    ui.alert(TITLE, 'Failed; nothing was cleared: ' + ((e && e.message) || e), ui.ButtonSet.OK);
    return { error: String((e && e.message) || e), iso: iso };
  } finally {
    if (conn) { try { conn.close(); } catch (e3) {} }
    lock.releaseLock();
  }
}

function bnResultText_(res) {
  if (!res) return 'Nothing ran.';
  if (res.nothing) return 'Nothing is waiting for a Neon copy.';
  if (res.busy) return 'Another import is running. Try again when it finishes.';
  if (res.stopped) return 'The Neon copy stopped: ' + res.why + '\n\n'
    + (res.copied ? res.copied + ' date(s) were copied first. ' : '')
    + 'The dates still queued are kept; fix the cause and run this again.';
  if (res.unreachable) return 'Neon could not be reached. The dates stay queued'
    + (res.retrying ? ' and the copy retries in 15 minutes.' : '; run this again once Neon is back.');
  if (res.remaining) return res.copied + ' date(s) copied; ' + res.remaining
    + ' left, continuing in the background in about a minute.';
  return 'Done: ' + res.copied + ' date(s) copied. The summary email has the per-date figures.'
    + (res.failed ? ' ' + res.failed + ' date(s) failed; run this again to retry them, or '
      + '"Drop failed Neon-copy dates" to give up on them.' : '');
}

/**
 * Read one dated sheet's rows for a SET of dates: the date column alone, then
 * the min/max span of matching rows at full width, with the per-row date
 * filter kept (INV-67 -- these sheets are not reliably date-ordered).
 * @returns {Object<string, Array>} iso -> display rows
 */
function bnRowsForDates_(sheet, dateCol1, numCols, dateSet) {
  var out = {};
  if (!sheet) return out;
  var last = sheet.getLastRow();
  if (last < 2) return out;
  var col = sheet.getRange(2, dateCol1, last - 1, 1).getDisplayValues();
  var first = -1, end = -1;
  for (var i = 0; i < col.length; i++) {
    var iso = parseDateForNeon(col[i][0]);
    if (iso && dateSet[iso]) { if (first < 0) first = i; end = i; }
  }
  if (first < 0) return out;
  var width = Math.min(numCols, sheet.getMaxColumns());
  var rows = sheet.getRange(first + 2, 1, end - first + 1, width).getDisplayValues();
  for (var j = 0; j < rows.length; j++) {
    var d = parseDateForNeon(rows[j][dateCol1 - 1]);
    if (d && dateSet[d]) (out[d] = out[d] || []).push(rows[j]);
  }
  return out;
}

function bnNeonKeys_(conn, sql, iso) {
  var st = conn.prepareStatement(sql);
  st.setString(1, iso);
  var rs = st.executeQuery();
  var keys = [];
  var bytes = 0;
  while (rs.next()) { var k = rs.getString(1); keys.push(k); bytes += k ? k.length : 0; }
  try { rs.close(); } catch (e) {}
  st.close();
  if (typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(bytes, 'bulk:neon-keys');   // EG-1
  return keys;
}

function bnStale_(beforeKeys, afterKeys) {
  var have = {};
  afterKeys.forEach(function (k) { have[k] = true; });
  var n = 0;
  beforeKeys.forEach(function (k) { if (!have[k]) n++; });
  return n;
}

/**
 * FO-261-19: the date's per-call Direct list, from its Call_Legs tab through
 * the build's own compute (dcComputeDayFromRaw_ -- the P-4 date check, the C-5
 * roster check, the S2C-3 off-day drop, DID-1). {noTab:true} when the tab is
 * gone; throws as the build does.
 */
function bnDirectEvents_(iso, configSheet) {
  var tab = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Call_Legs_' + iso);
  if (!tab) return { noTab: true };
  var grid = tab.getDataRange().getDisplayValues();
  if (grid.length < 2) return { noTab: true };
  if (!configSheet) throw new Error('the "DO NOT EDIT!" roster sheet was not found');
  var p = iso.split('-');
  var day = dcComputeDayFromRaw_(grid, configSheet,
    { expectedDate: new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0) });
  return { events: day.result.events || [] };
}

/**
 * One date, five tables. Returns {unreachable:true} when Neon went away
 * mid-date (the date stays queued; every step is idempotent), else the
 * date's result row with any step errors.
 */
function bnMirrorDate_(conn, iso, dqeRows, directRows, configSheet) {
  var out = { date: iso, errors: [] };
  var msgOf = function (e) { return String((e && e.message) ? e.message : e).slice(0, BULK_NEON_ERR_CHARS_); };

  var perCall = function (label, fn) {
    try {
      var r = fn(iso);
      if (r && r.unreachable) return true;
      out[label] = r && r.pruned ? 'no Call_Legs tab' : ((r && r.rows) || 0);
      if (r && r.hashless) out.errors.push(label + ': written without phone hashes (HMAC_SECRET not set)');
    } catch (e) { out.errors.push(label + ': ' + msgOf(e)); }
    return false;
  };
  if (perCall('inbound', mirrorInboundForDate_)) return { unreachable: true };
  if (perCall('outbound', mirrorOutboundForDate_)) return { unreachable: true };

  // DQE: authoritative per-date replace (the IMP-5 writer deletes the date first).
  if (dqeRows.length) {
    // NCK-1: the post-rebuild checks, on the rows about to be copied. They warn
    // and never block: the copy is what the run was asked for.
    try { out.warnings = bnDqeWarnings_(bnDqeChecks_(dqeRows)); }
    catch (ce) { out.warnings = []; }
    try {
      var batch = dqeRows.filter(function (r) { return r[1] && r[2]; }).map(nmDqePayloadRow_);
      var before = bnNeonKeys_(conn, 'SELECT agent_name FROM dqe_history WHERE call_date = ?::date', iso);
      conn.commit();
      var w = writeDQERowsToNeon(batch, { authoritative: true });
      if (w && w.skipped) return { unreachable: true };
      var afterNames = batch.map(function (b) { return String(b.agentName); });
      out.dqe = { before: before.length, after: (w && w.inserted) || 0, removed: bnStale_(before, afterNames) };
    } catch (e) {
      try { conn.rollback(); } catch (re) {}
      out.errors.push('DQE: ' + msgOf(e));
    }
  } else {
    out.dqe = { none: true };
  }

  // Direct: the DBR-1 per-date replace, on the pass's own connection, with the
  // per-call list (FO-261-19) in the same transaction when the tab still has it.
  if (directRows.length) {
    var events;
    try {
      var ev = bnDirectEvents_(iso, configSheet);
      if (ev.noTab) out.directCalls = 'no Call_Legs tab';
      else events = ev.events;
    } catch (e) {
      out.errors.push('Direct calls list: ' + msgOf(e));
    }
    try {
      var byDate = dcRowsByDateFromGrid_(directRows, function (d) { return d === iso; });
      var rows = byDate[iso] || [];
      var beforeD = bnNeonKeys_(conn,
        "SELECT department || '\u0001' || agent_name FROM direct_call_history WHERE call_date = ?::date", iso);
      var rep = dcReplaceDateInNeon_(conn, iso, rows, events);
      var afterKeys = rows.map(function (r) { return r.dept + '\u0001' + r.agent; });
      out.direct = { before: beforeD.length, after: rep.upserted, removed: bnStale_(beforeD, afterKeys) };
      if (rep.events != null) {
        out.directCalls = rep.events;
        // The per-call list for iso was rebuilt (FO-261-12's ledger row, as the daily writer records it).
        try {
          if (typeof recordBuildLedger_ === 'function' && typeof buildLedgerTargetSs_ === 'function') {
            recordBuildLedger_(buildLedgerTargetSs_(), iso, 'DirectCalls', rep.events);
          }
        } catch (le) { /* the ledger is best-effort */ }
      }
    } catch (e) {
      try { conn.rollback(); } catch (re) {}
      out.errors.push('Direct: ' + msgOf(e));
    }
  } else {
    out.direct = { none: true };
  }
  return out;
}

/**
 * PURE. NCK-1: what a date's DQE display rows say about the rebuild that wrote
 * them -- { zeroTalk, zeroTalkNames, duplicates, duplicateNames }.
 *   zero talk  an agent row with answered > 0 and TTT 0:00:00 (or blank);
 *   duplicate  an agent with more than one row for the date -- Neon's key is
 *              (date, agent), so the copy keeps only the last of them.
 */
function bnDqeChecks_(rows) {
  var zero = [], seen = {}, dup = [];
  (rows || []).forEach(function (r) {
    var name = String(r[2] || '').trim();
    if (!r[1] || !name) return;
    var answered = parseInt(r[7], 10) || 0;
    var ttt = String(r[8] || '').trim();
    if (answered > 0 && (!ttt || /^0+:0+(:0+)?$/.test(ttt))) zero.push(name);
    seen[name] = (seen[name] || 0) + 1;
    if (seen[name] === 2) dup.push(name);
  });
  return { zeroTalk: zero.length, zeroTalkNames: zero.slice(0, BULK_NEON_WARN_NAMES_),
           duplicates: dup.length, duplicateNames: dup.slice(0, BULK_NEON_WARN_NAMES_) };
}

/** PURE. NCK-1: the warnings a date's checks earn ([] when it looks sound). */
function bnDqeWarnings_(checks) {
  var w = [];
  var names = function (list, n) { return list.join(', ') + (n > list.length ? ', …' : ''); };
  if (checks.zeroTalk >= BULK_NEON_ZERO_TALK_WARN_) {
    w.push(checks.zeroTalk + ' agent rows answered calls with 0:00:00 talk (' + names(checks.zeroTalkNames, checks.zeroTalk)
      + ') -- at most one a date is normal; check the rebuild\'s source before trusting this date (#56)');
  }
  if (checks.duplicates) {
    w.push(checks.duplicates + ' agent(s) have more than one row for the date (' + names(checks.duplicateNames, checks.duplicates)
      + ') -- Neon keeps one; run previewDqeDuplicateMerge, then repairDqeDuplicateMerge (cdr-report)');
  }
  return w;
}

function bnLine_(r) {
  var t = function (x) {
    if (!x) return 'not copied';
    if (x.none) return 'no sheet rows (Neon left as is)';
    return 'Neon ' + x.before + ' -> ' + x.after + ' rows (' + x.removed + ' stale removed)';
  };
  return r.date + '  DQE ' + t(r.dqe) + ' | Direct ' + t(r.direct)
    + (typeof r.directCalls === 'number' ? ' | direct calls listed ' + r.directCalls
      : (r.directCalls ? ' | direct calls list kept as it was (' + r.directCalls + ')' : ''))
    + ' | inbound ' + (r.inbound != null ? r.inbound : '-') + ' | outbound ' + (r.outbound != null ? r.outbound : '-')
    + (r.errors && r.errors.length ? '  FAILED: ' + r.errors.join('; ') : '')
    + (r.warnings && r.warnings.length ? '\n    WARNING: ' + r.warnings.join('\n    WARNING: ') : '');
}

function bnNotify_(subject, body) {
  var to = (typeof NEON_WRITE_CONFIG !== 'undefined' && NEON_WRITE_CONFIG.alertEmail) ? NEON_WRITE_CONFIG.alertEmail : null;
  if (!to) return;
  try { MailApp.sendEmail({ to: to, subject: subject, body: body }); }
  catch (e) { bnLog_('[bulk-neon] summary email failed: %s', e && e.message ? e.message : e); }
}

/**
 * The pass. Copies queued dates until the budget, then reschedules; on the
 * last date, emails the summary and clears the state (keeping failed dates
 * for the menu retry).
 */
function bnRun_(st, opts) {
  opts = opts || {};
  var t0 = Date.now();
  if (!st.dates.length) return bnFinish_(st, 0);

  var conn = getReachableNeonConn_();
  if (!conn) return bnUnreachable_(st, opts, 0);

  var copied = 0;
  try {
    // P-9 (ADT-3): the Direct tables' DDL in autocommit, before the transaction.
    dcEnsureNeonTable_(conn);
    dcEnsureEventsTable_(conn);
    conn.setAutoCommit(false);

    var ss = SpreadsheetApp.openById(getTargetSsId_());
    var configSheet = ss.getSheetByName('DO NOT EDIT!');
    var set = {};
    st.dates.forEach(function (d) { set[d] = true; });
    var dqe = bnRowsForDates_(ss.getSheetByName('DQE Historical Data'), 2, 37, set);
    var dir = bnRowsForDates_(ss.getSheetByName(DIRECT_CALL_HISTORY_SHEET), 2, DIRECT_CALL_HISTORY_HEADERS.length, set);

    while (st.dates.length) {
      if (copied > 0 && Date.now() - t0 > BULK_NEON_BUDGET_MS_) break;
      var iso = st.dates[0];
      var r = bnMirrorDate_(conn, iso, dqe[iso] || [], dir[iso] || [], configSheet);
      if (r.unreachable) return bnUnreachable_(st, opts, copied);
      st.dates.shift();
      st.results.push(r);
      if (r.errors.length) st.failed[iso] = r.errors.join('; ');
      if (r.warnings && r.warnings.length) st.warned = (Number(st.warned) || 0) + 1;   // NCK-1
      st.unreachableRuns = 0;
      bnLog_('[bulk-neon] %s', bnLine_(r));
      copied++;
      // BRS-1: a long run reports in parts, so the state stays small and no
      // date's result is cut from the summary.
      if (st.dates.length && st.results.length >= BULK_NEON_RESULTS_FLUSH_) {
        bnEmailResults_(st.results, [], { part: true, before: st.emailed, left: st.dates.length });
        st.emailed += st.results.length;
        st.results = [];
      }
      var saveErr = bnStateSave_(st);
      if (saveErr) {
        return bnStopped_('its progress could not be saved (' + saveErr + ') after copying ' + iso
          + '; that date will be copied again on the next run, which is safe', copied, st.dates.length);
      }
    }
  } finally {
    try { conn.close(); } catch (ce) {}
  }

  if (st.dates.length) {
    bnSchedule_(1);
    bnLog_('[bulk-neon] %s date(s) copied this run; %s left, continuing in about a minute.', copied, st.dates.length);
    return { copied: copied, remaining: st.dates.length };
  }
  return bnFinish_(st, copied);
}

function bnUnreachable_(st, opts, copied) {
  st.unreachableRuns = (Number(st.unreachableRuns) || 0) + 1;
  bnStateWrite_(st);
  var retrying = !opts.manual && st.unreachableRuns < BULK_NEON_MAX_UNREACHABLE_;
  if (retrying) bnSchedule_(15);
  bnLog_('[bulk-neon] Neon unreachable; %s date(s) still queued (%s).', st.dates.length,
    retrying ? 'retrying in 15 minutes' : 'not retrying automatically');
  if (!opts.manual && !retrying) {
    bnNotify_('[CDR Import] Bulk Neon copy stopped: Neon unreachable',
      'The background Neon copy for the last bulk run could not reach Neon ' + st.unreachableRuns
      + ' times in a row and has stopped retrying.\n\nStill queued: ' + st.dates.join(', ')
      + '\n\nOnce Neon is back, run CDR Tools -> Bulk Export -> "Finish Neon copy for the last bulk run".');
    bnHealth_('failure', copied || 0, 'Neon unreachable ' + st.unreachableRuns + ' runs in a row; ' + st.dates.length
      + ' date(s) still queued -- run "Finish Neon copy for the last bulk run" once Neon is back');
    if (typeof historyStatusPublishSafe_ === 'function') historyStatusPublishSafe_('bulk Neon copy gave up', null, { neon: false });   // HST-1
  }
  return { unreachable: true, retrying: retrying, copied: copied, remaining: st.dates.length };
}

/**
 * The summary email for a set of per-date results. opts.part: an interim part
 * of a long run (BRS-1) -- `before` dates were reported earlier, `left` remain.
 */
function bnEmailResults_(results, failedDates, opts) {
  opts = opts || {};
  var sum = function (k, f) { return results.reduce(function (a, r) { return a + ((r[k] && r[k][f]) || 0); }, 0); };
  var lines = results.map(bnLine_);
  var before = Number(opts.before) || 0;
  var warned = results.filter(function (r) { return r.warnings && r.warnings.length; }).length;   // NCK-1
  var lead = opts.part
    ? 'The bulk run\'s Neon copy is still running. This part covers ' + results.length + ' date(s)'
      + (before ? ' (' + before + ' were reported earlier)' : '') + '; ' + opts.left + ' are left and another email follows.\n\n'
    : 'The bulk run\'s Neon copy is done: ' + (before + results.length) + ' date(s)'
      + (before ? ' (' + before + ' were reported in earlier emails; this one lists the last ' + results.length + ')' : '') + '.\n\n';
  var body = lead
    + 'Per date, Neon\'s rows before -> after. "Stale removed" counts agents Neon had for the date '
    + 'that the rebuilt sheet no longer has.\n\n'
    + lines.join('\n') + '\n\n'
    + (warned ? warned + ' date(s) above carry a WARNING from the post-rebuild checks. They were copied all the same -- '
      + 'read each before trusting the date.\n\n' : '')
    + 'Totals' + (before || opts.part ? ' for these ' + results.length + ' date(s)' : '') + ': DQE ' + sum('dqe', 'before') + ' -> ' + sum('dqe', 'after') + ' (' + sum('dqe', 'removed') + ' stale removed); '
    + 'Direct ' + sum('direct', 'before') + ' -> ' + sum('direct', 'after') + ' (' + sum('direct', 'removed') + ' stale removed).\n'
    + (failedDates.length
      ? '\nFAILED, Neon not fully updated for: ' + failedDates.join(', ')
        + '. Run CDR Tools -> Bulk Export -> "Finish Neon copy for the last bulk run" to retry them, '
        + 'or "Drop failed Neon-copy dates" to stop retrying a date that keeps failing (Neon keeps what it holds).\n'
      : '');
  bnNotify_('[CDR Import] Bulk Neon copy '
    + (opts.part ? 'in progress: ' + results.length + ' more date(s)'
      : (failedDates.length ? 'finished with failures' : 'done') + ': ' + (before + results.length) + ' date(s)')
    + (warned ? ' — ' + warned + ' with warnings' : ''), body);
}

function bnFinish_(st, copied) {
  var results = st.results;
  var failedDates = Object.keys(st.failed).sort();
  var total = (Number(st.emailed) || 0) + results.length;
  if (results.length) {
    bnEmailResults_(results, failedDates, { before: st.emailed });
    bnLog_('[bulk-neon] complete: %s date(s); %s failed.', total, failedDates.length);
  }
  if (total) {
    // The pass's outcome on the Pipeline Health sheet (BRS-1): failed dates keep
    // it red until they are retried clean or dropped by hand.
    if (failedDates.length) {
      bnHealth_('failure', total, failedDates.length + ' of ' + total + ' date(s) were not fully copied to Neon: '
        + failedDates.join(', ').slice(0, 400) + ' -- retry with "Finish Neon copy for the last bulk run" or drop them');
    } else {
      bnHealth_('success', total, total + ' date(s) copied to Neon'
        + (st.warned ? '; ' + st.warned + ' with a post-rebuild WARNING (zero-talk or duplicate rows) -- see its summary email' : ''));
    }
  }
  st.results = [];
  st.dates = [];
  st.emailed = 0;
  st.warned = 0;
  bnStateWrite_(st);
  // HST-1: the copied dates leave the History Status tab's owed list (failed ones stay named).
  if (total && typeof historyStatusPublishSafe_ === 'function') historyStatusPublishSafe_('bulk Neon copy');
  return { copied: copied, done: total, failed: failedDates.length };
}
