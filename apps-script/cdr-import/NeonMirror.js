// NeonMirror.js — deferred (off-the-synchronous-import-path) Neon mirror.
// =============================================================================
// Phase 1, FLAG-GATED. Default behavior is UNCHANGED: when the
// `NEON_MIRROR_MODE` Script Property is unset or 'inline' (the default),
// processIntegratedHistory mirrors to Neon inline exactly as before and this
// module is dormant. Set NEON_MIRROR_MODE='deferred' to move the mirror off
// the synchronous import path:
//
//   - The daily import writes ONLY the sheets, then enqueues the processed
//     date to a `Neon Mirror Queue` tab in the CDR Report spreadsheet
//     (the cross-project shared channel -- cdr-import and the dashboard /
//     cdr-report have separate Script Properties, but share this workbook).
//   - A time-driven `runNeonMirror_` trigger (installed here in cdr-import via
//     installNeonMirrorTrigger / the CDR Tools menu) drains the queue a few
//     minutes later, RE-DERIVING each payload from the Historical Data sheets
//     and upserting to Neon via the SAME local writers the inline path uses
//     (writeCDRRowsToNeon / writeQCDRowsToNeon / writeDQERowsToNeon /
//     backfillInboundCalls). All writers are idempotent (ON CONFLICT), so a
//     partially-failed or Neon-unreachable date is simply left in the queue
//     and retried on the next run.
//
// Why re-derive from sheets (not replay an in-memory payload): the Historical
// Data sheets are the source of truth and we read durations via
// getDisplayValues() so the INV-02 spreadsheet-vs-script TZ +36:36 offset is
// avoided -- the field mappings below are faithful to the proven whole-sheet
// backfills in cdr-report/neonbackfill.js (CDR cols, DQE 34-col incl. slots,
// QCD 12-col) and to the inline payload shapes in autoImport.js.
//
// Operator notes (deferred mode only):
//   - Install the trigger once: run installNeonMirrorTrigger() (editor) or use
//     the CDR Tools menu. Set NEON_MIRROR_MODE='deferred' to activate the
//     enqueue. Revert any time by setting it back to 'inline' (or clearing it)
//     -- the inline path returns immediately with zero code change.
//   - The cdr-report standalone runDailyDQEBuild_ safety-net trigger still
//     mirrors DQE inline; in deferred mode that just makes the queued DQE
//     mirror redundant (harmless -- ON CONFLICT). Uninstall it once the
//     integrated path is trusted, per Operator State #8.
//   - INV-16: this module calls buildDQEHistoricalData with { skipNeon: true }
//     from autoImport in deferred mode; the duplicated buildDQEHistoricalData.js
//     copies are untouched.
// =============================================================================

var NEON_MIRROR_QUEUE_SHEET   = 'Neon Mirror Queue';
// Col 4 (Attempts) added by IMP-6 -- counts HARD-error drains (throws, not
// Neon-unreachable) so a poison-pill date can't retry + email forever.
// Pre-existing queue tabs keep their 3-col header; the reader treats a
// blank col 4 as 0, so no migration is needed.
var NEON_MIRROR_QUEUE_HEADERS = ['Enqueued At', 'Call Date', 'Source', 'Attempts'];

// IMP-6: after this many HARD-error drain attempts (throws -- e.g. a SQL
// error; Neon-UNREACHABLE never counts and retries indefinitely), the date
// is DROPPED from the queue with a loud `neonMirror:gave-up` failure row +
// one final email, instead of a failure email every 15-minute run forever.
// Script-Property-tunable like NEON_MIRROR_TAIL_ROWS.
var NEON_MIRROR_MAX_ATTEMPTS_DEFAULT = 8;

// RUNTIME BUDGET. The drain used to iterate EVERY queued date with no clock
// check, and each date runs five mirrors (Inbound, Outbound, CDR, QCD, DQE),
// each a bounded tail scan plus a JDBC connect carrying a 5s probe timeout.
// Dates stay queued by design while Neon is unreachable, so a multi-day outage
// grows the queue -- and once one full pass exceeds Apps Script's ~6-minute
// execution ceiling the run is KILLED at the same point every time and the
// drain can never complete again.
//
// The kill is silent in two ways worth knowing: the queue rewrite sits at the
// BOTTOM of the loop, so a timeout preserves the queue (fail-safe) but emits no
// summary; and the IMP-6 attempt counter increments only on a THROW, so a
// timeout never counts an attempt, never trips the retry cap, and never sends
// the gave-up email. Nothing anywhere says "I ran out of time".
//
// So: stop cleanly before the ceiling, leave the untried dates queued with
// their attempts UNCHANGED (they were not tried, so they must not be penalized),
// and log a `neonMirror:budget` row naming what was left. The next run resumes
// at the head of the queue. Same shape as CacheWarm.gs's INSIGHTS_WARM_BUDGET_MS.
// 4 min. NOT "4 min of the ~6 min ceiling" -- that rationale was measured
// WRONG (Operator State #70, 2026-09-21: the trigger ceiling is ~30 min).
// The 4 min stays as-is because this budget's real job is to keep a frequent
// mirror trigger short, which the ceiling never bounded; raising it is a
// separate decision with its own reasoning, not a correction to this one.
var NEON_MIRROR_BUDGET_MS_DEFAULT = 4 * 60 * 1000;

function nmBudgetMs_() {
  var raw = null;
  try { raw = PropertiesService.getScriptProperties().getProperty('NEON_MIRROR_BUDGET_MS'); } catch (e) {}
  var n = parseInt(raw, 10);
  return (isFinite(n) && n > 0) ? n : NEON_MIRROR_BUDGET_MS_DEFAULT;
}

function nmMaxAttempts_() {
  var raw = null;
  try { raw = PropertiesService.getScriptProperties().getProperty('NEON_MIRROR_MAX_ATTEMPTS'); } catch (e) {}
  var n = parseInt(raw, 10);
  return (isFinite(n) && n > 0) ? n : NEON_MIRROR_MAX_ATTEMPTS_DEFAULT;
}

/**
 * Returns 'deferred' only when the NEON_MIRROR_MODE Script Property is
 * explicitly set to 'deferred' (case-insensitive); otherwise 'inline'.
 * Unset => 'inline' => byte-identical to the pre-feature daily import.
 */
function getNeonMirrorMode_() {
  var v = PropertiesService.getScriptProperties().getProperty('NEON_MIRROR_MODE');
  return (String(v || '').trim().toLowerCase() === 'deferred') ? 'deferred' : 'inline';
}

/**
 * Append one date to the shared Neon Mirror Queue tab. Best-effort: a logging
 * failure must never break the import (the sheets are already written).
 * Returns true when the row was appended, false when it was not (F7).
 */
function enqueueNeonMirror_(targetSS, dateObj) {
  try {
    var iso = Utilities.formatDate(dateObj, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    var sh = targetSS.getSheetByName(NEON_MIRROR_QUEUE_SHEET);
    if (!sh) {
      sh = targetSS.insertSheet(NEON_MIRROR_QUEUE_SHEET);
      sh.appendRow(NEON_MIRROR_QUEUE_HEADERS);
      sh.setFrozenRows(1);
    }
    sh.appendRow([new Date(), iso, 'processIntegratedHistory', 0]);
    Logger.log('enqueueNeonMirror_: queued %s for deferred Neon mirror.', iso);
    return true;   // F7: the PIPE-7 catch-up keeps a date pending when this fails
  } catch (e) {
    Logger.log('enqueueNeonMirror_ failed (best-effort): ' + e);
    // PIPE-6 (broad-scan 2026-10-12): in deferred mode the queue row IS the
    // only record that this date still owes Neon its mirror + per-call
    // capture -- a lost enqueue lost that date's capture with nothing but an
    // execution-log line. Say so where the Health page and the failure
    // watchdog look (failure-only step; still never throws -- the sheets are
    // already written).
    try {
      var day = (dateObj instanceof Date)
        ? Utilities.formatDate(dateObj, Session.getScriptTimeZone(), 'yyyy-MM-dd') : String(dateObj);
      if (typeof logPipelineHealthWithFallback_ === 'function') {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'neonMirror:enqueue', status: 'failure', rows: 0,
          notes: day + ' was NOT queued for the deferred Neon mirror (' + String((e && e.message) || e).slice(0, 200)
            + '). Add a row for it to the "' + NEON_MIRROR_QUEUE_SHEET + '" tab (or re-run the import) '
            + 'so its Neon mirror and per-call capture run.',
        });
      }
    } catch (e2) { /* best-effort, like the enqueue itself */ }
    return false;
  }
}

/**
 * Trigger entry point. Drains the Neon Mirror Queue: for each distinct pending
 * date, re-derives CDR/QCD/DQE/Inbound from the sheets and upserts to Neon.
 * Dates that fully succeed are removed from the queue; dates that hit a
 * Neon-unreachable/error (or throw) are LEFT for the next run (writers are
 * idempotent). Serialized via LockService so it never overlaps an import or
 * another mirror run.
 */
// WKE-1 (owner 2026-12-29): the 15-minute drain emails nobody on a weekend or a
// company holiday. Every failure it would email is also a Pipeline Health
// failure row, which the dashboard's pipeline watch sends on the next working
// day. Only the trigger is quiet: a drain a person started still emails.
var NM_QUIET_DAY_ = false;   // per execution

/** Is today a weekend, or an active row of the dashboard's Company Holidays tab? */
function nmQuietDay_(ss, now) {
  var iso = Utilities.formatDate(now || new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var dow = new Date(iso + 'T12:00:00Z').getUTCDay();
  if (dow === 0 || dow === 6) return true;
  try {
    var sh = ss.getSheetByName('Company Holidays');
    if (!sh || sh.getLastRow() < 2) return false;
    var tz = ss.getSpreadsheetTimeZone();
    // Dates | Label | Active, the #27 grammar: a date, `from..to`, or a comma list.
    return sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().some(function (r) {
      if (/^false$/i.test(String(r[2]).trim())) return false;
      var spec = r[0] instanceof Date ? Utilities.formatDate(r[0], tz, 'yyyy-MM-dd') : String(r[0] == null ? '' : r[0]);
      return spec.split(',').some(function (part) {
        var d = part.match(/\d{4}-\d{2}-\d{2}/g);
        if (!d) return false;
        var a = d[0], b = d[1] || d[0];
        return iso >= (a < b ? a : b) && iso <= (a < b ? b : a);
      });
    });
  } catch (e) { return false; }   // unreadable: an ordinary day, so the email goes
}

/** A drain failure email, unless this is a trigger run on a quiet day. */
function nmNotify_(context, msg) {
  if (NM_QUIET_DAY_) {
    Logger.log('runNeonMirror_: not emailed (weekend or company holiday) [' + context + ']: ' + msg);
    return;
  }
  notifyNeonWriteFailure(context, msg);
}

function runNeonMirror_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) { Logger.log('runNeonMirror_: lock busy, skipping this run.'); return; }
  try {
    NM_QUIET_DAY_ = nmQuietDay_(SpreadsheetApp.openById(getTargetSsId_()));
    return nmDrainQueue_();
  } finally {
    NM_QUIET_DAY_ = false;
    lock.releaseLock();
  }
}

/**
 * FWO-2 (cycle 262, Expansion H2): the drain itself, for a caller that ALREADY
 * holds the script lock -- runNeonMirror_ above, and "Finish what is owed"
 * (finishOwed.js), which drains the queue as one of its steps. Returns
 * { empty } or { done, left, gaveUp, unbudgeted } (counts of DATES, except
 * `left`, the queue ROWS kept).
 */
function nmDrainQueue_() {
  {
    var ss = SpreadsheetApp.openById(getTargetSsId_());
    var sh = ss.getSheetByName(NEON_MIRROR_QUEUE_SHEET);
    if (!sh || sh.getLastRow() < 2) { Logger.log('runNeonMirror_: queue empty.'); return { empty: true }; }

    var tz   = Session.getScriptTimeZone();
    var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues();
    var isoOfRow = function (r) {
      return (r[1] instanceof Date)
        ? Utilities.formatDate(r[1], tz, 'yyyy-MM-dd')
        : String(r[1] || '').trim();
    };

    // Distinct pending dates, in first-seen order. Per-date attempts = the
    // MAX of the date's rows' col-4 values (blank on pre-IMP-6 rows -> 0).
    var dates = [];
    var seen = {};
    var attemptsByDate = {};
    rows.forEach(function (r) {
      var iso = isoOfRow(r);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
      if (!seen[iso]) { seen[iso] = true; dates.push(iso); }
      var a = parseInt(r[3], 10) || 0;
      if (!(iso in attemptsByDate) || a > attemptsByDate[iso]) attemptsByDate[iso] = a;
    });

    var done = {};
    var hardFailed = {};   // iso -> error message (a THROW, not Neon-unreachable)
    // Indexed loop, not forEach, so the budget can STOP it (see nmBudgetMs_).
    var t0 = Date.now();
    var budgetMs = nmBudgetMs_();
    var unbudgeted = [];
    for (var di = 0; di < dates.length; di++) {
      var iso = dates[di];
      if (Date.now() - t0 > budgetMs) { unbudgeted = dates.slice(di); break; }
      try {
        if (neonMirrorDate_(ss, iso)) done[iso] = true;
        else Logger.log('runNeonMirror_: %s incomplete (Neon unreachable?), leaving queued.', iso);
      } catch (e) {
        var emsg = (e && e.message) ? e.message : String(e);
        if (e && e.neonUnreachable) {
          // P-2 (broad-scan 2026-09-17): a hard error thrown while Neon was
          // UNREACHABLE in the same run is not evidence the date is a poison
          // pill -- it is (most likely) the outage itself. Leave the date
          // queued WITHOUT counting an attempt or emailing, exactly as a plain
          // unreachable step is treated; the retry cap counts only failures
          // Neon actually rejected.
          Logger.log('runNeonMirror_: %s failed while Neon was unreachable -- attempt NOT counted, leaving queued: %s', iso, emsg);
        } else {
          hardFailed[iso] = emsg;
          Logger.log('runNeonMirror_: %s failed, leaving queued: %s', iso, e);
          try { nmNotify_('runNeonMirror_ (' + iso + ')', hardFailed[iso]); }
          catch (ne) { /* best-effort */ }
        }
      }
    }
    if (unbudgeted.length) {
      // A durable row, because the alternative is the silence this exists to
      // end. NOT a failure of any mirror -- nothing was tried -- so it does not
      // touch the attempt counters and does not email; a backlog draining a few
      // dates per run is working as intended. It becomes actionable when the
      // same row appears run after run with the count not falling.
      neonMirrorLog_(ss, 'neonMirror:budget', 'success', done ? Object.keys(done).length : 0,
        t0, unbudgeted.length + ' date(s) left for the next run after the '
        + Math.round(budgetMs / 1000) + 's budget: ' + unbudgeted.slice(0, 10).join(', ')
        + (unbudgeted.length > 10 ? ' …' : '')
        + '. Attempts NOT incremented (untried). If this repeats with the count '
        + 'not falling, the queue is growing faster than it drains -- check Neon '
        + 'reachability first, then raise NEON_MIRROR_BUDGET_MS (the trigger ceiling '
        + 'is ~30 min -- MEASURED, Operator State #70 -- so a 4-min budget has room; '
        + 'it is short to keep a frequent trigger short, not because of the ceiling).');
      Logger.log('runNeonMirror_: budget hit -- %s date(s) left queued.', unbudgeted.length);
    }

    // Rewrite the queue with only the rows whose date didn't fully process.
    // IMP-6 retry cap: a HARD-error date increments its Attempts; at
    // nmMaxAttempts_() it is DROPPED (parked) with a `neonMirror:gave-up`
    // failure row + one final email, so a poison-pill date can't email every
    // 15-min run forever. Neon-UNREACHABLE dates never increment -- an
    // outage retries indefinitely, as before.
    var maxAttempts = nmMaxAttempts_();
    var gaveUp = [];
    var remaining = [];
    rows.forEach(function (r) {
      var iso = isoOfRow(r);
      // R8-E4: a row whose Call Date cell fails the ISO shape (a hand-edited
      // re-enqueue typo -- the gave-up email tells operators to re-enqueue by
      // appending a row) was skipped by the `dates` builder above but KEPT by
      // this rewrite forever: never processed, never counted, an invisible
      // immortal row. Drop it with a log line instead.
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
        Logger.log('runNeonMirror_: dropping malformed queue row (Call Date "' + r[0]
          + '" is not YYYY-MM-DD) -- re-enqueue with an ISO date if it was meant to mirror.');
        return;
      }
      if (done[iso]) return;
      var attempts = attemptsByDate[iso] || 0;
      if (hardFailed[iso]) {
        attempts += 1;
        if (attempts >= maxAttempts) {
          if (gaveUp.indexOf(iso) === -1) gaveUp.push(iso);
          return;   // dropped from the queue
        }
      }
      remaining.push([r[0], r[1], r[2], attempts]);
    });
    gaveUp.forEach(function (iso) {
      neonMirrorLog_(ss, 'neonMirror:gave-up', 'failure', null, Date.now(),
        iso + ' | dropped from the queue after ' + maxAttempts + ' failed attempts: '
        + (hardFailed[iso] || '') + ' -- fix the cause, then re-enqueue the date '
        + '(append a row to the Neon Mirror Queue tab) or run the per-type backfills.');
    });
    if (gaveUp.length) {
      try {
        nmNotify_('runNeonMirror_ GAVE UP: ' + gaveUp.join(', '),
          'Dropped from the deferred-mirror queue after ' + maxAttempts
          + ' failed attempts each (this is the LAST email for these dates).\n\n'
          + gaveUp.map(function (iso) { return iso + ': ' + (hardFailed[iso] || ''); }).join('\n')
          + '\n\nFix the cause, then re-enqueue each date (append a row to the '
          + '"Neon Mirror Queue" tab in the CDR Report spreadsheet) or run the '
          + 'per-type backfills for it.');
      } catch (ne) { /* best-effort */ }
    }
    sh.getRange(2, 1, sh.getMaxRows() - 1, 4).clearContent();
    if (remaining.length) sh.getRange(2, 1, remaining.length, 4).setValues(remaining);
    Logger.log('runNeonMirror_: processed %s date(s); %s row(s) left queued; %s date(s) gave up.',
      Object.keys(done).length, remaining.length, gaveUp.length);
    return { done: Object.keys(done).length, left: remaining.length, gaveUp: gaveUp.length,
             unbudgeted: unbudgeted.length, failed: Object.keys(hardFailed).length };
  }
}

/** Manual on-demand drain (editor / menu). Same as the trigger body. */
function runNeonMirrorNow() { runNeonMirror_(); }

/**
 * Mirror all five outputs for ONE date from the sheets to Neon. Returns true
 * only if every applicable mirror succeeded (or had nothing to mirror); false
 * if any reported Neon-unreachable, so the caller keeps the date queued.
 * Each type logs its own Pipeline Health row (INV-44).
 *
 * F12: EVERY step is attempted even when an earlier one hard-errors (they were
 * previously short-circuited by a rethrow), and the steps run least-recoverable
 * first (Inbound/Outbound before CDR/QCD/DQE). A hard error still propagates --
 * aggregated into a single throw after the last step -- so the caller's
 * attempt-counting and retry cap behave exactly as before.
 */
function neonMirrorDate_(ss, iso) {
  var allOk = true;
  var hardErrors = [];
  var unreachableSeen = false;
  var pruned = [];   // P-2: per-type TERMINAL losses (source pruned), not retried
  var step = function (label, fn) {
    var t0 = Date.now();
    var res;
    try {
      res = fn();
    } catch (e) {
      allOk = false;
      var msg = (e && e.message) ? e.message : String(e);
      neonMirrorLog_(ss, 'neonMirror:' + label, 'failure', null, t0, iso + ' | ' + msg);
      // F12: COLLECT, don't rethrow. Rethrowing here aborted the whole date, so
      // a hard error in an early step meant the LATER steps were never
      // attempted -- across all NEON_MIRROR_MAX_ATTEMPTS retries -- and then
      // the date was dropped by the gave-up path. For Inbound/Outbound that was
      // permanent loss (no sheet primary; past the ~14-day Call_Legs retention
      // they cannot be re-derived at all), while the CDR/QCD/DQE step that
      // caused it stays re-derivable from its sheet forever. Every step now
      // runs; the aggregated error is thrown ONCE at the end, so the caller's
      // hard-fail semantics (attempt counting + the retry cap) are unchanged.
      hardErrors.push(label + ': ' + msg);
      return null;
    }
    if (res && res.unreachable) {
      allOk = false;
      unreachableSeen = true;
      neonMirrorLog_(ss, 'neonMirror:' + label, 'failure', null, t0, iso + ' | Neon unreachable');
    } else if (res && res.pruned) {
      // P-2 (broad-scan 2026-09-17): the type's SOURCE is gone (Call_Legs_<iso>
      // pruned past the ~14-day retention), so no retry can ever succeed.
      // That is a per-TYPE terminal, not a date-level hard failure: the old
      // throw counted it toward the IMP-6 cap on every run and, at the cap,
      // dropped the WHOLE date -- so the CDR / QCD / DQE mirrors, still
      // derivable from their sheets forever, were never retried either.
      // Log the loss as a failure row; the date completes once the other
      // steps succeed, and the loss is emailed ONCE at that point.
      pruned.push(label);
      neonMirrorLog_(ss, 'neonMirror:' + label, 'failure', null, t0,
        iso + ' | SOURCE PRUNED: ' + (res.note || 'Call_Legs_' + iso + ' no longer exists')
        + ' -- ' + label.toLowerCase() + ' rows for this date cannot be re-derived (terminal; not retried)');
    } else if (res && res.hashless) {
      // F8 (broad-scan 2026-10-14): written, but without phone hashes. Not
      // retried (allOk stays true -- re-running cannot add a hash the writer
      // never had), yet a FAILURE row, so Health and PipelineWatch see it the
      // way PC-10 makes the inline daily path's :Inbound / :Outbound rows say it.
      neonMirrorLog_(ss, 'neonMirror:' + label, 'failure', res.rows || 0, t0, iso + ' | ' + res.note);
    } else {
      // F6: writers may attach a `note` (e.g. CDR's phone-child count) so a
      // secondary-mirror outcome is visible in the Pipeline Health row.
      neonMirrorLog_(ss, 'neonMirror:' + label, 'success', (res && res.rows) || 0, t0,
        iso + ((res && res.note) ? ' | ' + res.note : ''));
    }
    return res;
  };

  // F12: ordered by RECOVERABILITY, least-recoverable first. inbound_calls and
  // outbound_calls have NO sheet primary and a hard ~14-day source-retention
  // floor, so they get their attempt before the three types that can be
  // re-mirrored from their Historical Data sheets at any time.
  step('Inbound', function () { return mirrorInboundForDate_(iso); });
  step('Outbound', function () { return mirrorOutboundForDate_(iso); });
  step('CDR', function () { return mirrorCdrForDate_(ss, iso); });
  step('QCD', function () { return mirrorQcdForDate_(ss, iso); });
  step('DQE', function () { return mirrorDqeForDate_(ss, iso); });

  // Surface the hard failure(s) upstream exactly as before -- one throw after
  // every step has had its turn. P-2: the error carries whether Neon was
  // unreachable during this date, so the caller can leave the attempt count
  // alone (an outage is not a poison pill).
  if (hardErrors.length) {
    var err = new Error(hardErrors.join(' | '));
    err.neonUnreachable = unreachableSeen;
    throw err;
  }

  // P-2: the date is COMPLETE (every retriable step succeeded) but one or
  // more per-call types are lost for good -- say so once, loudly, now that
  // no further run will revisit the date.
  if (allOk && pruned.length) {
    try {
      nmNotify_('runNeonMirror_ SOURCE PRUNED: ' + iso,
        'The deferred mirror completed ' + iso + ' for every sheet-derivable type, but the '
        + pruned.join(' + ') + ' mirror(s) had NO source left: Call_Legs_' + iso
        + ' was pruned (~14-day retention) before the date drained. Those rows cannot be '
        + 're-derived; re-import the date\'s source (Operator State #56) and run the per-type '
        + 'backfill if they matter. This is the only email for this date.');
    } catch (ne) { /* best-effort */ }
  }

  return allOk;
}

function neonMirrorLog_(ss, stepName, status, rows, t0, notes) {
  try {
    logPipelineHealthWithFallback_(ss, {
      step: stepName, status: status, rows: rows,
      durationMs: Date.now() - t0, notes: notes,
    });
  } catch (e) { /* best-effort */ }
}

// --- F-20: bounded tail-scan for the per-date sheet reads --------------------
//
// Each drained date used to re-read the ENTIRE historical sheet (CDR 26-col /
// QCD 12-col / DQE 34-col getDisplayValues), making every queued date cost
// O(full history) -- a multi-date backlog could stop catching up as history
// grows. The queue only ever holds recently-imported dates and the sheets are
// APPEND-ORDERED (a build writes a date's rows in one contiguous append; a
// force re-import deletes the date's rows then re-appends at the bottom), so
// the target block lives near the bottom. Scan a bounded tail window and
// WIDEN (x4, up to the full sheet) whenever:
//   - no row matched (an OLD date was queued -- must still mirror correctly), or
//   - the window's TOP row matches the date (the block may extend above it).
// A window is accepted only when it contains matches AND a non-matching row
// sits above the topmost match -- with contiguous per-date blocks that means
// the COMPLETE block is inside the window, so the result is row-for-row
// identical to a full scan. Window size tunable via the cdr-import Script
// Property NEON_MIRROR_TAIL_ROWS (default 3000 -- weeks of daily volume).

var NEON_MIRROR_TAIL_ROWS_DEFAULT = 3000;

function nmTailRows_() {
  var raw = null;
  try { raw = PropertiesService.getScriptProperties().getProperty('NEON_MIRROR_TAIL_ROWS'); } catch (e) {}
  var n = parseInt(raw, 10);
  return (isFinite(n) && n > 0) ? n : NEON_MIRROR_TAIL_ROWS_DEFAULT;
}

/**
 * Returns the DISPLAY rows (width numCols) whose date column (0-based
 * dateCol0, matched via parseDateForNeon) equals `iso`, reading as little
 * of the sheet as the widening rules above allow.
 */
function nmReadDateRowsTail_(sheet, numCols, dateCol0, iso) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var win = nmTailRows_();
  for (;;) {
    var start = Math.max(2, lastRow - win + 1);
    var data = sheet.getRange(start, 1, lastRow - start + 1, numCols).getDisplayValues();
    var matches = [];
    var topMatches = false;
    for (var i = 0; i < data.length; i++) {
      var cell = data[i][dateCol0];
      if (cell && parseDateForNeon(cell) === iso) {
        if (i === 0) topMatches = true;
        matches.push(data[i]);
      }
    }
    if (start === 2) return matches;                    // full sheet covered
    if (matches.length && !topMatches) return matches;  // complete block inside the window
    win = win * 4;                                       // widen: old date, or block clipped at the top
  }
}

// --- Per-date re-derivations (faithful to neonbackfill.js + the inline shapes) ---

/** CDR Historical Data (26 cols) -> writeCDRRowsToNeon, filtered to `iso`. */
function mirrorCdrForDate_(ss, iso) {
  var sheet = ss.getSheetByName('CDR Historical Data');
  if (!sheet || sheet.getLastRow() < 2) return { rows: 0 };
  var data = nmReadDateRowsTail_(sheet, 26, 2, iso);   // F-20 bounded tail-scan
  // (writeCDRRowsToNeon resets the per-run CDR_HMAC_CACHE_ memo itself.)
  var batch = [];
  data.forEach(function (r) {
    if (!r[2] || !r[4]) return;                 // need a date (col 3) + agent (col 5)
    batch.push({
      callDate:   parseDateForNeon(r[2]),       // writeCDRRowsToNeon binds callDate raw
      dept:       r[3] || 'Unassigned',
      agentName:  r[4],
      obTotal:    r[5],  obAns:     r[6],  obMiss:     r[7],
      obListTot:  r[8],  obListAns: r[9],  obListMiss: r[10],
      ibTotal:    r[11], ibAns:     r[12], ibMiss:     r[13],
      ibAnsInt:   r[14], ibAnsExt:  r[15],
      ibListTot:  r[16], ibListAns: r[17], ibListMiss: r[18],
      obExtTotal: r[19], obExtAns:  r[20],
      obExtTTT:   r[21], obExtATT:  r[22],
      phonesX:    r[23], phonesY:   r[24], phonesZ:    r[25],
    });
  });
  if (!batch.length) return { rows: 0 };
  // P-6: the re-derived batch is the sheet's COMPLETE set for `iso`, so the
  // deferred mirror is an authoritative per-date replace (IMP-5 pattern).
  var res = writeCDRRowsToNeon(batch, { authoritative: true });
  if (res && res.skipped) return { unreachable: true, rows: 0 };
  // F6: surface the phone-child row count in the Pipeline Health note so the
  // secondary mirror (call_history_phones) is observable. (A phone-insert
  // failure already throws out of writeCDRRowsToNeon and is caught by
  // neonMirrorDate_'s step, which keeps the date queued -- so this is the
  // observability gap, not a silent-loss path.)
  return { rows: batch.length, note: 'phones=' + ((res && res.phones) || 0) };
}

// R8-2: nmReadDateRowsTail_ returns DISPLAY strings, but writeQCDRowsToNeon
// binds the numeric fields via stmt.setInt/setDouble ("72" || 0 keeps the
// STRING) -- the Jdbc bridge rejects string args to those setters, so every
// drained date would hard-error toward neonMirror:gave-up. Its siblings
// already parse (writeCDRRowsToNeon internally; mirrorDqeForDate_ in its
// payload builder); parse here too. Thousands separators stripped.
function nmInt_(v) {
  var n = parseInt(String(v == null ? '' : v).replace(/,/g, ''), 10);
  return isFinite(n) ? n : 0;
}

// R8-2: abandoned-pct display -> the FRACTION the inline writer stores.
// autoImport's abndPct = abnd/total (0..1; Config.gs ABANDONED_PCT pins
// "decimal, NOT percent") and the daily mirror binds it verbatim -- so a
// "%"-formatted display ("5.26%") converts /100, a bare decimal ("0.0526")
// passes through. (NB the cdr-report backfill's T-4 currently stores PERCENT
// units -- a known mixed-unit issue in that tool, out of scope here; this
// path matches the authoritative inline writer.)
function nmPctFraction_(v) {
  var s = String(v == null ? '' : v).trim();
  var hadPct = s.indexOf('%') !== -1;
  var n = parseFloat(s.replace(/[%,]/g, ''));
  if (!isFinite(n)) return 0;
  return hadPct ? n / 100 : n;
}

/** QCD Historical Data (12 cols) -> writeQCDRowsToNeon, filtered to `iso`. */
function mirrorQcdForDate_(ss, iso) {
  var sheet = ss.getSheetByName('QCD Historical Data');
  if (!sheet || sheet.getLastRow() < 2) return { rows: 0 };
  var data = nmReadDateRowsTail_(sheet, 12, 2, iso);   // F-20 bounded tail-scan
  var batch = [];
  data.forEach(function (r) {
    if (!r[2] || !r[3] || !r[4]) return;        // date (col 3), queue (col 4), source (col 5)
    batch.push({
      monthYear:     r[0],  week:          r[1],  callDate:      r[2],  // writer normalizes callDate
      callQueue:     r[3],  callSource:    r[4],
      totalCalls:    nmInt_(r[5]),  totalAnswered: nmInt_(r[6]),  abandoned: nmInt_(r[7]),
      longestWait:   r[8],  avgAnswer:     r[9],   // writer runs normalizeDuration on these
      abandonedPct:  nmPctFraction_(r[10]), violations: nmInt_(r[11]),
    });
  });
  if (!batch.length) return { rows: 0 };
  // IMP-5: the tail-scan returns the COMPLETE sheet block for the date --
  // authoritative replace keeps Neon row-identical to the sheet.
  var res = writeQCDRowsToNeon(batch, { authoritative: true });
  if (res && res.skipped) return { unreachable: true, rows: 0 };
  return { rows: batch.length };
}

// Coerced-abandoned-cell guard. KEPT BYTE-IDENTICAL to
// cdr-report/neonbackfill.js::sanitizeAbandonedCellForNeon_ (Apps Script has no
// cross-project sharing; both copies must agree). Recovers LOSSLESS single
// values and marks genuinely-lost multi-value coercions with the #REBUILD
// sentinel that the dashboard's classifyAbandonedCell_ recognizes. 15 digits is
// the safe-integer ceiling (2^53 ~ 9.0e15); a real abandoned ID / epoch-ms time
// is 13 digits, so a correct single value always survives.
var DQE_ABANDONED_LOST_SENTINEL = '#REBUILD';

function sanitizeAbandonedCellForNeon_(raw) {
  var s = (raw == null ? '' : String(raw)).trim();
  if (!s) return null;                                   // genuinely empty (0 abandoned)
  if (s === DQE_ABANDONED_LOST_SENTINEL) return DQE_ABANDONED_LOST_SENTINEL;  // already marked
  // Coerced + re-rendered as a float: scientific notation or a decimal point.
  // RC-ID: only when the WHOLE cell is number-shaped. A RingCentral call id is
  // text ("s-a78...4e4z1a...") and can hold "e4" without ever being a number.
  if (/^[+\-]?[\d,]*\.?\d*([eE][+\-]?\d+)?$/.test(s) && /[eE.]/.test(s)) return DQE_ABANDONED_LOST_SENTINEL;
  // Thousands-separated number: 1-3 leading digits then only 3-digit groups.
  if (/^\d{1,3}(,\d{3})+$/.test(s)) {
    var digits = s.replace(/,/g, '');
    // single value (<=15 digits) is recoverable; multi-value lost past 2^53.
    return digits.length <= 15 ? digits : DQE_ABANDONED_LOST_SENTINEL;
  }
  // Bare digit run, no separators, too long to be one real ID -> coerced + lost.
  if (/^\d+$/.test(s) && s.length > 15) return DQE_ABANDONED_LOST_SENTINEL;
  // Otherwise: a correct single long ID, or a comma-list of long IDs. Keep.
  return s;
}


// F-51: the 19 slot columns (K-AC) hold comma-joined H:MM:SS times and
// coerce like AF -- but the sheet->Neon paths mirrored them VERBATIM, so a
// still-coerced cell (a "12/30/1899 10:23:33" date render, or a bare serial
// decimal) landed in slot_* as an unparseable token. Pass clean cells
// through, recover the lossless single-value date-render coercion (keep the
// time part), and EXCLUDE (null) anything else rather than mirror garbage --
// the run-order discipline ("run repairDqeSlotTimestamps first") is now a
// safety net instead of the only protection. KEEP THIS COPY IDENTICAL in
// cdr-report/neonbackfill.js and cdr-import/NeonMirror.js -- enforced by
// scripts/check-duplicated-files.sh's function-level check.
function sanitizeSlotCellForNeon_(raw) {
  var s = (raw == null ? '' : String(raw)).trim();
  if (!s) return '';
  var tokens = s.split(',').map(function (t) { return t.trim(); }).filter(function (t) { return !!t; });
  var timeRe = /^\d{1,2}:\d{2}(:\d{2})?$/;
  var ok = tokens.length > 0;
  for (var i = 0; i < tokens.length; i++) {
    if (!timeRe.test(tokens[i])) { ok = false; break; }
  }
  if (ok) return tokens.join(',');
  var m = s.match(/^\d{1,2}\/\d{1,2}\/\d{4}\s+(\d{1,2}:\d{2}:\d{2})/);
  if (m) return m[1];
  return null;
}

/** DQE Historical Data (34 cols A-AH, incl. 19 time-slot cols) -> writeDQERowsToNeon. */
function mirrorDqeForDate_(ss, iso) {
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet || sheet.getLastRow() < 2) return { rows: 0 };
  // R8-2 (REP-10 propagated): the DQE schema is 34 cols (A-AH, INV-10) and the
  // payload below reads r[0]..r[33]. Requesting 36 threw out-of-bounds on a
  // sheet trimmed to exactly the data width -- the same failure REP-10 fixed
  // at neonbackfill.js's three read sites; this copy had kept the old 36.
  // 35 cols since sub-queue Phase 1 (AI Queue Split), but never wider than the
  // sheet: getRange past getMaxColumns() THROWS (the REP-10 lesson), and a
  // queued date whose sheet predates Phase 1 is still 34 wide. At 34, r[34] is
  // undefined -> null below, so an old date mirrors exactly as it did before.
  var data = nmReadDateRowsTail_(sheet, Math.min(37, sheet.getMaxColumns()), 1, iso);   // F-20 bounded tail-scan; 37 since Batch 3 (AJ/AK)
  var batch = [];
  data.forEach(function (r) {
    if (!r[1] || !r[2]) return;                 // date (col 2), agent (col 3)
    batch.push(nmDqePayloadRow_(r));
  });
  if (!batch.length) return { rows: 0 };
  // IMP-5: complete per-date sheet block -- authoritative replace.
  var res = writeDQERowsToNeon(batch, { authoritative: true });
  if (res && res.skipped) return { unreachable: true, rows: 0 };
  return { rows: batch.length };
}

/**
 * One DQE Historical Data display row -> the writeDQERowsToNeon row object.
 * Shared by mirrorDqeForDate_ and the bulk run's Neon end-pass (BM-1,
 * bulkNeonFinish.js), so the two can never map a column differently.
 */
function nmDqePayloadRow_(r) {
  return {
    monthYear:        r[0]  || null,
    callDate:         r[1],                    // writer normalizes callDate
    agentName:        r[2],
    queueExtensions:  r[3]  || null,
    totalUnique:      parseInt(r[4]) || 0,
    totalRung:        parseInt(r[5]) || 0,
    totalMissed:      parseInt(r[6]) || 0,
    totalAnswered:    parseInt(r[7]) || 0,
    ttt:              r[8]  || null,
    att:              r[9]  || null,
    slots:            r.slice(10, 29).map(sanitizeSlotCellForNeon_),   // F-51
    // F3: route the comma-joined abandoned-ID cells (AD/AE, cols 30-31)
    // through the ID coercion guard the whole-sheet backfill uses
    // (cdr-report/neonbackfill.js). getDisplayValues on a pre-protection
    // coerced cell returns a thousands-separated / scientific number that,
    // written as-is, mis-splits on the separator commas downstream; the
    // sanitizer recovers lossless single values and marks genuinely-lost
    // multi-value ID cells with the #REBUILD sentinel. Without this the
    // deferred mirror wrote garbage where the backfill wrote a clean value.
    abParentIds:      sanitizeAbandonedCellForNeon_(r[29]),
    abMissedIds:      sanitizeAbandonedCellForNeon_(r[30]),
    // M3: AF (col 32) is a comma-joined H:MM:SS TIMES column that coerces
    // like the K-AC slots (date-render / bare serial), NOT like the numeric
    // AD/AE IDs -- route it through the slot sanitizer (F-51) so a coerced
    // date-render is RECOVERED, not mirrored verbatim. `|| null` keeps the
    // empty-cell -> NULL contract (sanitizeSlotCellForNeon_ returns '').
    abMissedTimes:    sanitizeSlotCellForNeon_(r[31]) || null,
    avgAbdWait:       r[32] || null,
    csrAvgAbdWait:    r[33] || null,
    // Sub-queue Phase 1. A blank AI mirrors as NULL. F10: this is an
    // AUTHORITATIVE per-date replace, so Neon ends up matching the sheet --
    // the writer's COALESCE has no stored row to keep (the date is deleted
    // first). The sheet is the source of truth.
    queueSplit:       r[34] || null,
    // Batch 3: AJ/AK after-hours; undefined/'' on a narrower sheet -> NULL
    // (the same authoritative rule).
    afterHoursAnswered: (r[35] == null || r[35] === '') ? null : r[35],
    afterHoursTtt:      (r[36] == null || r[36] === '') ? null : r[36],
  };
}

/**
 * Inbound mirror for one date. Reuses the proven backfillInboundCalls
 * (reads Call_Legs_* sheets; force=true refreshes via ON CONFLICT). Note the
 * ~14-day Call_Legs retention -- the trigger runs minutes after import, well
 * inside it. backfillInboundCalls logs its own outcome; we surface a coarse
 * row count and treat a throw as a hard failure (date stays queued).
 */
function mirrorInboundForDate_(iso) {
  // F1: backfillInboundCalls now returns a structured outcome
  // { inserted, unreachable, failures, ... }. Honor it so a Neon-unreachable
  // or hard-failed date stays queued. Previously the function returned
  // undefined, so `res` was always falsy: this helper reported { rows: 0 }
  // success unconditionally and the date got dequeued -- silently dropping
  // unrecoverable inbound_calls data (no sheet primary) on any inbound outage.
  var res = backfillInboundCalls(iso, iso, true);
  if (res && res.unreachable) return { unreachable: true, rows: 0 };
  // IMP-11: distinguish "sheet exists, nothing to write" (fine) from "the
  // Call_Legs_<iso> sheet was PRUNED before this date drained" (a >14-day
  // backlog). The old path returned rows:0 success and dequeued the date,
  // silently accepting that its inbound_calls rows (NO sheet primary) were
  // lost. P-2: report it as a PRUNED terminal (a failure row + one email when
  // the date completes) rather than a throw -- a throw counted toward the
  // IMP-6 cap on every run and eventually dropped the sheet-derivable
  // CDR / QCD / DQE mirrors with it.
  if (res && res.sheetsFound === 0) {
    return { pruned: true, rows: 0,
             note: 'Call_Legs_' + iso + ' no longer exists (pruned ~14d retention); inbound_calls rows lost' };
  }
  if (res && res.failures) {
    // A hard write error (not reachability) -- throw so neonMirrorDate_'s step
    // logs a real failure and keeps the date queued (mirrors how the CDR/QCD/
    // DQE writers surface a non-skip error).
    throw new Error('inbound mirror failed for ' + iso + ' (' + res.failures + ' write failure(s))');
  }
  // F8: rows written WITHOUT phone hashes (no HMAC_SECRET) -- the date is done
  // (a retry cannot add hashes the writer never had), but its step is a FAILURE.
  if (res && res.hashless) {
    return { hashless: true, rows: (res && res.inserted) || 0,
             note: 'inbound_calls rows WRITTEN WITHOUT phone hashes: HMAC_SECRET is not set in cdr-import -- callbacks and '
               + 'insurer labels are blind for this date; set it (Operator State #17) and re-run the backfill with force' };
  }
  return { rows: (res && res.inserted) || 0 };
}

/**
 * Outbound mirror for one date (Option B twin of mirrorInboundForDate_).
 * Same contract: honor unreachable (date stays queued), throw LOUDLY when
 * the Call_Legs_<iso> sheet was pruned before the date drained
 * (outbound_calls has no sheet primary -- the IMP-11 rule) or on a hard
 * write failure.
 */
function mirrorOutboundForDate_(iso) {
  var res = backfillOutboundCalls(iso, iso, true);
  if (res && res.unreachable) return { unreachable: true, rows: 0 };
  if (res && res.sheetsFound === 0) {
    // P-2: per-type terminal, see mirrorInboundForDate_.
    return { pruned: true, rows: 0,
             note: 'Call_Legs_' + iso + ' no longer exists (pruned ~14d retention); outbound_calls rows lost' };
  }
  if (res && res.failures) {
    throw new Error('outbound mirror failed for ' + iso + ' (' + res.failures + ' write failure(s))');
  }
  // F8: rows written WITHOUT phone hashes (no HMAC_SECRET) -- the date is done
  // (a retry cannot add hashes the writer never had), but its step is a FAILURE.
  if (res && res.hashless) {
    return { hashless: true, rows: (res && res.inserted) || 0,
             note: 'outbound_calls rows WRITTEN WITHOUT phone hashes: HMAC_SECRET is not set in cdr-import -- callbacks and '
               + 'insurer labels are blind for this date; set it (Operator State #17) and re-run the backfill with force' };
  }
  return { rows: (res && res.inserted) || 0 };
}

// --- Trigger lifecycle (editor / CDR Tools menu) -----------------------------

function installNeonMirrorTrigger() {
  uninstallNeonMirrorTrigger();
  ScriptApp.newTrigger('runNeonMirror_').timeBased().everyMinutes(15).create();
  Logger.log('Neon mirror trigger installed (runNeonMirror_, every 15 min). '
    + 'Set Script Property NEON_MIRROR_MODE=deferred to start enqueuing.');
}

function uninstallNeonMirrorTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runNeonMirror_') ScriptApp.deleteTrigger(t);
  });
  Logger.log('Neon mirror trigger removed (if it existed).');
}
