/**
 * finishOwed.js -- FWO-1..5 (broad-scan cycle 262, Expansion H2 / G6): ONE
 * action that finishes what history is owed.
 *
 * Correcting history was a day of clicking. The bulk run needs a person at
 * every pause ("Resume Bulk Processing") and at every failing date
 * ("Continue?"); when it closes, the Neon copy may need its own menu item, the
 * mirror queue its own, an archive whose Neon mirror was skipped is never
 * re-mirrored by anything, and each date left with a gap needs "Make a date
 * whole" typed in by hand. The History Status tab (historyStatus.js, H1) says
 * what every date is owed; this file works through it.
 *
 * CDR Tools -> "Finish what is owed…" (finishWhatIsOwed) shows what it is
 * about to do, and on OK runs from its own one-shot trigger, step by step,
 * rescheduling itself until nothing it may do is left:
 *
 *   bulk     an open bulk queue, through the bulk run's headless core
 *            (bulkQueueRun_): no Resume clicks, no Continue prompts. A failing
 *            date is noted (BULK_FAILED_DATES) and skipped; after
 *            BULK_MAX_FAIL_STREAK_ failing dates in a row the run
 *            stops with the queue open, because a cause that fails every date
 *            would otherwise delete each date's rows in turn.
 *   retry    ONCE: the dates a bulk run closed as failed, while their
 *            Call_Legs tabs are held, as a new bulk queue (the force rebuild
 *            they were queued for). A date that fails again stays listed.
 *   archive  Pending Archive rows no open bulk run owns.
 *   neon     the bulk run's Neon copy (bulkNeonFinish.js), failed dates
 *            retried once. The hold switch (BULK_HOLD_NEON) is RESPECTED: a
 *            held copy is reported, never released.
 *   mirror   the deferred Neon Mirror Queue.
 *   gaps     an archive whose CDR / QCD Neon mirror was skipped or failed
 *            (`processBatchArchive:CDR:neon` / `:QCD:neon`): each date in the
 *            row's span that the sheet holds is re-mirrored from the sheet,
 *            and a success row under the same step records it.
 *   whole    Make a date whole for each date History Status says this can fix
 *            (hsFinishRoute_) -- which is how a daily Direct write that missed
 *            Neon is healed while its tab exists (FO-261-3). Without the tab,
 *            the Direct counts go to Neon from the sheet through the Neon copy.
 *   neon2 / mirror2   once more, for what `whole` queued.
 *   report   republish History Status, ONE email, one `finishOwed` Pipeline
 *            Health row, and the state is cleared.
 *
 * What it will NOT do, on purpose:
 *   - delete or force-rebuild a date nobody queued. Make a date whole only
 *     fills what is missing (it never deletes a history row); the one force
 *     rebuild here is the retry of dates a person already queued for one.
 *   - keep trying. A date is made whole at most FINISH_OWED_MAX_TRIES_ times
 *     for the same owed codes (FINISH_OWED_TRIED), at most
 *     FINISH_OWED_MAX_HEAL_ dates a session; the email lists what stayed owed.
 *     The owed rule has not yet met every real shape of data (FO-262-8), so a
 *     date it misjudges costs two bounded, non-destructive attempts and is
 *     then named for a person -- never a loop.
 *   - run for ever. FINISH_OWED_MAX_RUNS_ runs or FINISH_OWED_MAX_AGE_MS_,
 *     and three runs in a row that did not finish (killed at the execution
 *     ceiling, #70), each end it with an email and a failure row.
 *
 * It YIELDS to the daily import. Each run holds the script lock for minutes,
 * and a daily import that finds the lock held schedules a one-shot catch-up
 * (ING-4) that would otherwise keep losing to the next run. While that
 * catch-up trigger exists the run pauses before its next date and waits
 * FINISH_OWED_YIELD_MIN_ minutes, up to FINISH_OWED_MAX_YIELDS_ times in a row.
 *
 * Every run first schedules a fallback trigger past the execution ceiling, so
 * a run the platform kills (which skips every catch and finally) is picked up
 * again instead of ending in silence -- the BRS-1 lesson. State is engine
 * state in FINISH_OWED_STATE; Bulk Export -> "Stop finishing what is owed" (stopFinishOwed)
 * ends it at the next date. Operator State #106.
 */

var FINISH_OWED_STATE_PROP_ = 'FINISH_OWED_STATE';
var FINISH_OWED_TRIED_PROP_ = 'FINISH_OWED_TRIED';
var FINISH_OWED_STOP_PROP_ = 'FINISH_OWED_STOP';
var FINISH_OWED_HANDLER_ = 'runFinishOwed_';
var FINISH_OWED_HEALTH_STEP_ = 'finishOwed';
var FINISH_OWED_STAGES_ = ['bulk', 'retry', 'archive', 'neon', 'mirror', 'gaps', 'whole', 'neon2', 'mirror2', 'report'];

var FINISH_OWED_MAX_RUNS_ = 60;                    // trigger runs in one session
var FINISH_OWED_MAX_AGE_MS_ = 24 * 3600 * 1000;    // and its age
var FINISH_OWED_MAX_KILLS_ = 3;                    // runs in a row that never reached their end
var FINISH_OWED_MAX_BUSY_ = 24;                    // runs in a row that found the lock held (5 min apart)
var FINISH_OWED_FALLBACK_MIN_ = 45;                // the dead-man trigger: past any execution ceiling (#70)
var FINISH_OWED_YIELD_MIN_ = 8;                    // the wait when the daily import's catch-up is waiting for the lock
var FINISH_OWED_MAX_YIELDS_ = 6;                   // such waits in a row before it carries on regardless
var FINISH_OWED_MAX_HEAL_ = 30;                    // dates made whole per session
var FINISH_OWED_MAX_TRIES_ = 2;                    // per date, for the same owed codes
var FINISH_OWED_TRIED_MAX_ = 120;                  // entries kept in FINISH_OWED_TRIED
var FINISH_OWED_NEON_WAITS_ = 2;                   // runs that may find Neon unreachable before its steps are skipped
var FINISH_OWED_COPY_WAITS_ = 30;                  // runs spent on a Neon copy that is still going
var FINISH_OWED_MIRROR_RUNS_ = 10;                 // runs spent draining the mirror queue
var FINISH_OWED_GAP_DAYS_ = 45;                    // an archive mirror gap older than this is left for a person
var FINISH_OWED_GAP_SPAN_MAX_ = 62;                // dates one gap row may span
var FINISH_OWED_GAP_SCAN_ROWS_ = 6000;             // newest Pipeline Health rows read for gap rows
var FINISH_OWED_LOG_MAX_ = 40;                     // lines kept for the email
var FINISH_OWED_LINE_MAX_ = 180;
var FINISH_OWED_STATE_MAX_CHARS_ = 8000;           // a Script Property value is capped near 9 KB

// ── state ───────────────────────────────────────────────────────────────────

function foLog_(msg) { console.log('[finish-owed] ' + msg); }

function foProps_() { return PropertiesService.getScriptProperties(); }

/** The session's state, or null when none is open (or it cannot be read). */
function foStateRead_() {
  var raw = foProps_().getProperty(FINISH_OWED_STATE_PROP_);
  if (!raw) return null;
  try {
    var st = JSON.parse(raw);
    if (!st || typeof st !== 'object') return null;
    st.log = Array.isArray(st.log) ? st.log : [];
    st.stage = Math.max(0, Number(st.stage) || 0);
    return st;
  } catch (e) {
    foLog_('the session state could not be read (' + (e && e.message ? e.message : e) + ').');
    return null;
  }
}

/** Saves the state, dropping the OLDEST log lines until it fits one property value. */
function foStateWrite_(st) {
  var json = JSON.stringify(st);
  while (json.length > FINISH_OWED_STATE_MAX_CHARS_ && st.log.length > 1) {
    st.log.shift();
    st.logCut = (Number(st.logCut) || 0) + 1;
    json = JSON.stringify(st);
  }
  foProps_().setProperty(FINISH_OWED_STATE_PROP_, json);
}

function foStateClear_() {
  var p = foProps_();
  p.deleteProperty(FINISH_OWED_STATE_PROP_);
  p.deleteProperty(FINISH_OWED_STOP_PROP_);
}

function foStopAsked_() {
  try { return !!foProps_().getProperty(FINISH_OWED_STOP_PROP_); } catch (e) { return false; }
}

/** One line for the closing email (capped; the newest FINISH_OWED_LOG_MAX_ are kept). */
function foNote_(st, line) {
  var s = String(line);
  if (s.length > FINISH_OWED_LINE_MAX_) s = s.slice(0, FINISH_OWED_LINE_MAX_ - 1) + '…';
  st.log.push(s);
  if (st.log.length > FINISH_OWED_LOG_MAX_) { st.log.shift(); st.logCut = (Number(st.logCut) || 0) + 1; }
  foLog_(s);
}

/** True while the daily import's one-shot catch-up (ING-4) is scheduled -- i.e. an import is waiting for the lock. */
function foImportWaiting_() {
  try {
    var handler = (typeof PENDING_IMPORT_HANDLER_ !== 'undefined') ? PENDING_IMPORT_HANDLER_ : 'runPendingImportCatchUp_';
    return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === handler; });
  } catch (e) { return false; }
}

function foHasTrigger_() {
  try {
    return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === FINISH_OWED_HANDLER_; });
  } catch (e) { return false; }
}

function foUnschedule_() {
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === FINISH_OWED_HANDLER_) ScriptApp.deleteTrigger(t);
    });
  } catch (e) { foLog_('could not remove its trigger: ' + (e && e.message ? e.message : e)); }
}

/** (Re)schedules the one-shot run `minutes` from now (one at a time). */
function foSchedule_(minutes) {
  try {
    foUnschedule_();
    ScriptApp.newTrigger(FINISH_OWED_HANDLER_).timeBased().after(Math.max(1, Number(minutes) || 1) * 60 * 1000).create();
    return true;
  } catch (e) {
    foLog_('could not schedule its next run (' + (e && e.message ? e.message : e) + ').');
    return false;
  }
}

function foNotify_(subject, body) {
  var to = (typeof NEON_WRITE_CONFIG !== 'undefined' && NEON_WRITE_CONFIG.alertEmail) ? NEON_WRITE_CONFIG.alertEmail : null;
  if (!to) return false;
  try { MailApp.sendEmail({ to: to, subject: subject, body: body }); return true; }
  catch (e) { foLog_('its email failed: ' + (e && e.message ? e.message : e)); return false; }
}

function foHealth_(targetSS, status, rows, notes) {
  try {
    logPipelineHealthWithFallback_(targetSS || null, {
      step: FINISH_OWED_HEALTH_STEP_, status: status, rows: rows, durationMs: null, notes: String(notes).slice(0, 900),
    });
  } catch (e) { /* the email and the log carry it */ }
}

// ── the tried ledger ────────────────────────────────────────────────────────

function foTriedRead_() {
  try { return JSON.parse(foProps_().getProperty(FINISH_OWED_TRIED_PROP_) || '{}') || {}; }
  catch (e) { return {}; }
}

function foTriedWrite_(map) {
  try {
    var keys = Object.keys(map).sort();
    var out = {};
    keys.slice(-FINISH_OWED_TRIED_MAX_).forEach(function (k) { out[k] = map[k]; });
    if (keys.length) foProps_().setProperty(FINISH_OWED_TRIED_PROP_, JSON.stringify(out));
    else foProps_().deleteProperty(FINISH_OWED_TRIED_PROP_);
  } catch (e) { foLog_('could not save which dates were tried: ' + (e && e.message ? e.message : e)); }
}

/** PURE. True when this date was already tried FINISH_OWED_MAX_TRIES_ times for exactly these owed codes. */
function foTriedOut_(tried, iso, owed) {
  var t = tried && tried[iso];
  return !!(t && t.codes === (owed || []).join('|') && (Number(t.n) || 0) >= FINISH_OWED_MAX_TRIES_);
}

// ── archive mirror gaps ─────────────────────────────────────────────────────

/**
 * PURE. The archive mirror gaps still open in a Pipeline Health grid
 * ([Timestamp, Step, Status, Rows, Duration, Notes], oldest first): per type,
 * the `processBatchArchive:<type>:neon` FAILURE rows newer than that step's
 * newest success row (which is this file's "re-mirrored" record) and no older
 * than FINISH_OWED_GAP_DAYS_. Returns [{ type, from, to, at }]; a row whose
 * notes do not open with its date span is returned with `unread: true`.
 */
function foParseMirrorGaps_(grid, nowMs) {
  var out = [];
  var closed = {};
  var floor = (Number(nowMs) || Date.now()) - FINISH_OWED_GAP_DAYS_ * 86400000;
  var ms = function (v) {
    if (v instanceof Date) return v.getTime();
    var t = Date.parse(String(v || ''));
    return isNaN(t) ? 0 : t;
  };
  for (var i = (grid || []).length - 1; i >= 0; i--) {
    var m = /^processBatchArchive:(CDR|QCD):neon$/.exec(String(grid[i][1] || ''));
    if (!m || closed[m[1]]) continue;
    if (String(grid[i][2] || '').toLowerCase() !== 'failure') { closed[m[1]] = true; continue; }
    var at = ms(grid[i][0]);
    if (at && at < floor) { closed[m[1]] = true; continue; }
    var span = /^(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?\s\(/.exec(String(grid[i][5] || ''));
    if (!span) { out.push({ type: m[1], at: at, unread: true }); continue; }
    out.push({ type: m[1], from: span[1], to: span[2] || span[1], at: at });
  }
  return out;
}

/** PURE. Every ISO date from `from` to `to`, at most FINISH_OWED_GAP_SPAN_MAX_ (null past that). */
function foSpanIsos_(from, to) {
  var out = [];
  var cur = String(from);
  for (var guard = 0; guard <= FINISH_OWED_GAP_SPAN_MAX_; guard++) {
    if (cur > String(to)) return out;
    out.push(cur);
    cur = hsIsoShift_(cur, 1);
  }
  return cur > String(to) ? out : null;
}

function foReadMirrorGaps_(targetSS) {
  var sh = targetSS.getSheetByName('Pipeline Health');
  if (!sh || sh.getLastRow() < 2) return [];
  var last = sh.getLastRow();
  var start = Math.max(2, last - FINISH_OWED_GAP_SCAN_ROWS_ + 1);
  return foParseMirrorGaps_(sh.getRange(start, 1, last - start + 1, 6).getValues(), Date.now());
}

// ── the plan (read-only) ────────────────────────────────────────────────────

/** PURE. The dates of `built.dates` whose owed codes include one starting with `prefix`. */
function foDatesWith_(dates, prefix) {
  return (dates || []).filter(function (d) {
    return d.owed.some(function (c) { return c.indexOf(prefix) === 0; });
  }).map(function (d) { return d.iso; }).sort();
}

function foList_(isos, max) {
  var cap = max || 12;
  return isos.slice(0, cap).join(', ') + (isos.length > cap ? ' … (' + (isos.length - cap) + ' more)' : '');
}

/**
 * PURE. What a session would do, from a History Status build's `dates`, the
 * bulk queue's position, the open archive mirror gaps and the tried ledger.
 * Returns { lines, steps (how many things it would do), whole, copy, retry,
 * needsYou }.
 */
function foPlanFrom_(dates, bulk, gaps, tried, heldNeon) {
  dates = dates || [];
  var lines = [];
  var steps = 0;
  var left = bulk ? Math.max(0, bulk.total - bulk.index) : 0;
  if (bulk && bulk.total) {
    steps++;
    lines.push(left
      ? 'Bulk run: ' + left + ' of ' + bulk.total + ' date(s) still to rebuild, then its archive — no Resume clicks.'
      : 'Bulk run: every date is processed; its archive is left.');
  }
  var retry = dates.filter(function (d) {
    return d.tab && d.owed.indexOf('list:bulk-failed') !== -1 && d.owed.indexOf('list:bulk-queue') === -1;
  }).map(function (d) { return d.iso; }).sort();
  if (retry.length) {
    steps++;
    lines.push('Retry, once, ' + retry.length + ' date(s) a bulk run failed on (a force rebuild from their Call_Legs tabs): ' + foList_(retry));
  }
  var arch = foDatesWith_(dates, 'list:pending-archive');
  if (arch.length && !(bulk && bulk.total)) {
    steps++;
    lines.push('Archive: the Pending Archive rows of ' + arch.length + ' date(s) go to the history sheets.');
  }
  var copyQ = foDatesWith_(dates, 'list:bulk-neon(');
  if (copyQ.length) {
    if (heldNeon) {
      lines.push('Neon copy: ' + copyQ.length + ' date(s) are HELD (BULK_HOLD_NEON is on) — left for you: '
        + 'Bulk Export → "Finish Neon copy for the last bulk run".');
    } else {
      steps++;
      var failedQ = foDatesWith_(dates, 'list:bulk-neon(failed)');
      lines.push('Neon copy: ' + copyQ.length + ' date(s)' + (failedQ.length ? ' (' + failedQ.length + ' that failed are retried once)' : '') + '.');
    }
  }
  var mq = foDatesWith_(dates, 'list:mirror-queue');
  if (mq.length) { steps++; lines.push('Neon mirror queue: ' + mq.length + ' date(s).'); }
  var readable = (gaps || []).filter(function (g) { return !g.unread; });
  if (readable.length) {
    steps++;
    lines.push('Archive mirror gaps: ' + readable.map(function (g) {
      return g.type + ' ' + g.from + (g.to !== g.from ? '..' + g.to : '');
    }).join('; ') + ' — re-mirrored to Neon from the sheets.');
  }
  var whole = [], copy = [], triedOut = [];
  dates.forEach(function (d) {
    if (!d.route) return;
    if (foTriedOut_(tried, d.iso, d.owed)) { triedOut.push(d.iso); return; }
    if (d.route.indexOf('whole') !== -1) whole.push(d.iso);
    if (d.route.indexOf('neon-copy') !== -1) copy.push(d.iso);
  });
  whole.sort(); copy.sort();
  if (whole.length) {
    steps++;
    lines.push('Make whole: ' + Math.min(whole.length, FINISH_OWED_MAX_HEAL_) + ' date(s) — only what each is missing, nothing deleted: '
      + foList_(whole) + (whole.length > FINISH_OWED_MAX_HEAL_ ? ' (the first ' + FINISH_OWED_MAX_HEAL_ + ' this time)' : ''));
  }
  if (copy.length) {
    steps++;
    lines.push('Direct counts to Neon from the sheet (the Call_Legs tab is gone): ' + foList_(copy));
  }
  var routed = {};
  whole.concat(copy).forEach(function (iso) { routed[iso] = true; });
  var needsYou = dates.filter(function (d) { return d.needs === 'you' && !routed[d.iso] && retry.indexOf(d.iso) === -1; });
  // A date on a list this session clears is not "left for you".
  needsYou = needsYou.filter(function (d) {
    var handled = d.owed.some(function (c) {
      return c === 'list:bulk-queue' || c === 'list:pending-archive'
        || (!heldNeon && c.indexOf('list:bulk-neon(') === 0);
    });
    return !handled;
  });
  if (triedOut.length) {
    lines.push('Already tried ' + FINISH_OWED_MAX_TRIES_ + ' times and still owed, so not tried again: ' + foList_(triedOut));
  }
  if (needsYou.length) {
    lines.push('Left for you: ' + needsYou.length + ' date(s) — the History Status tab says what each needs.');
  }
  return { lines: lines, steps: steps, whole: whole, copy: copy, retry: retry,
           needsYou: needsYou.map(function (d) { return d.iso; }) };
}

function foBulkPosition_() {
  var p = foProps_();
  var queue = [];
  try { queue = JSON.parse(p.getProperty('bulkQueue') || '[]') || []; } catch (e) { queue = []; }
  return { total: queue.length, index: Math.min(queue.length, parseInt(p.getProperty('bulkIndex') || '0', 10) || 0) };
}

/** Reads everything the plan needs. Never writes. */
function foPlan_(targetSS) {
  targetSS = targetSS || SpreadsheetApp.openById(getTargetSsId_());
  var built = historyStatusBuild_(targetSS, {});
  var gaps = [];
  try { gaps = foReadMirrorGaps_(targetSS); } catch (e) { foLog_('could not read the archive mirror gaps: ' + (e && e.message ? e.message : e)); }
  var held = (typeof bnHoldOn_ === 'function') ? bnHoldOn_() : false;
  var plan = foPlanFrom_(built.dates, foBulkPosition_(), gaps, foTriedRead_(), held);
  plan.neon = built.meta.neon;
  return plan;
}

// ── entry points ────────────────────────────────────────────────────────────

/**
 * CDR Tools -> "Finish what is owed…" (also editor-runnable). Shows the plan
 * and, on OK, starts the session on its own trigger. An editor run has nobody
 * to ask and proceeds (choosing it is the confirmation); its log has the plan.
 */
function finishWhatIsOwed() {
  var ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (uiErr) { ui = null; }
  var say = function (title, msg) {
    foLog_(title + ' -- ' + String(msg).replace(/\n/g, ' | '));
    if (ui) ui.alert(title, msg, ui.ButtonSet.OK);
  };
  var open = foStateRead_();
  if (open && foHasTrigger_()) {
    say('Already running', 'A "Finish what is owed" run started ' + open.startedAt + ' is still going (step: '
      + FINISH_OWED_STAGES_[Math.min(open.stage, FINISH_OWED_STAGES_.length - 1)] + ', ' + (open.runs || 0)
      + ' run(s) so far). It emails when it ends. To end it now: CDR Tools → Bulk Export → "Stop finishing what is owed".');
    return { running: true };
  }
  var plan;
  try { plan = foPlan_(); }
  catch (e) {
    say('❌ Could not read what is owed', String(e && e.message ? e.message : e));
    return { error: true };
  }
  if (!plan.steps) {
    say('Nothing to finish', (plan.lines.length ? plan.lines.join('\n') + '\n\n' : '')
      + 'Nothing is owed that this can finish by itself. (Neon: ' + plan.neon + '.)');
    return { nothing: true, plan: plan };
  }
  var text = 'This will run in the background, in this order:\n\n• ' + plan.lines.join('\n• ')
    + '\n\nNeon: ' + plan.neon + '. It only fills what is missing; the one force rebuild is the retry of dates '
    + 'a bulk run already had queued. One email when it ends. To end it early: CDR Tools → Bulk Export → "Stop finishing what is owed".';
  foLog_('plan: ' + plan.lines.join(' | '));
  if (ui) {
    var ans = ui.alert('Finish what is owed', text + '\n\nStart?', ui.ButtonSet.OK_CANCEL);
    if (ans !== ui.Button.OK) return { cancelled: true, plan: plan };
  }
  foStateClear_();
  var st = { startedAt: new Date().toISOString(), by: ui ? 'menu' : 'editor', stage: 0, runs: 0, kills: 0, busy: 0, inRun: '',
             archiveTries: 0, retried: false, neonRetried: false, neonWaits: 0, copyWaits: 0,
             mirrorRuns: 0, healed: 0, wholeDone: false, neonDown: false, log: [], logCut: 0 };
  try { foStateWrite_(st); }
  catch (e2) {
    say('❌ Could not start', 'Its state could not be saved: ' + String(e2 && e2.message ? e2.message : e2));
    return { error: true };
  }
  if (!foSchedule_(1)) {
    foStateClear_();
    say('❌ Could not start', 'Its trigger could not be created (this project may be at its trigger limit). Nothing was changed.');
    return { error: true };
  }
  // RLG-2 (FO-262-23): the session's start, where the dashboard can read it --
  // a start with no end after it is a run in flight, or one that stalled.
  if (typeof runLedgerRecord_ === 'function') {
    runLedgerRecord_('finishWhatIsOwed', 'started', '', plan.steps + ' step(s) planned (' + (ui ? 'menu' : 'editor') + ')');
  }
  say('Started', 'It starts in about a minute and works through the list by itself. You can close this sheet. '
    + 'One email arrives when it ends, and the History Status tab is refreshed then.');
  return { started: true, plan: plan };
}

/**
 * CDR Tools -> Bulk Export -> "Stop finishing what is owed" (also editor-runnable). A run in
 * flight stops before its next date and sends its email; with none in flight
 * the session is simply closed. Nothing it already did is undone.
 */
function stopFinishOwed() {
  var ui = null;
  try { ui = SpreadsheetApp.getUi(); } catch (uiErr) { ui = null; }
  var say = function (title, msg) {
    foLog_(title + ' -- ' + msg);
    if (ui) ui.alert(title, msg, ui.ButtonSet.OK);
  };
  var st = foStateRead_();
  if (!st) {
    foUnschedule_();
    foStateClear_();
    say('Nothing to stop', 'No "Finish what is owed" run is open.');
    return { nothing: true };
  }
  if (st.inRun) {
    // A run may be executing right now: it reads this flag before each date
    // and each step, ends itself and sends its email. If that run was killed
    // instead, the next "Finish what is owed…" starts a fresh session.
    foProps_().setProperty(FINISH_OWED_STOP_PROP_, new Date().toISOString());
    foSchedule_(2);   // the closing run, in case nothing is executing after all
    say('Stopping', 'It stops before its next date and emails what it did (within a few minutes). '
      + 'An open bulk queue stays open: Resume Bulk Processing or "Finish what is owed…" continues it.');
    return { stopping: true };
  }
  foUnschedule_();
  foStateClear_();
  say('Stopped', 'The run is closed' + (st.log.length ? '. What it had done:\n• ' + st.log.join('\n• ') : ' (it had not done anything yet).')
    + '\n\nAn open bulk queue stays open: Resume Bulk Processing or "Finish what is owed…" continues it.');
  return { stopped: true };
}

/** Trigger body: deletes itself, then runs one pass under the script lock. */
function runFinishOwed_() {
  foUnschedule_();
  var st = foStateRead_();
  if (!st) { foProps_().deleteProperty(FINISH_OWED_STOP_PROP_); foLog_('no session is open; nothing to do.'); return { nothing: true }; }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    st.busy = (Number(st.busy) || 0) + 1;
    if (st.busy >= FINISH_OWED_MAX_BUSY_) {
      return foEnd_(st, { failed: 'another import held the script lock on ' + st.busy + ' runs in a row' }, null);
    }
    try { foStateWrite_(st); } catch (e0) { /* the count is a nicety */ }
    foSchedule_(5);
    return { busy: true };
  }
  try {
    st.busy = 0;
    return foRun_(st);
  } catch (e) {
    // This run already deleted its own trigger (the fallback aside): an error
    // that escaped must still end in an email and a failure row (BRS-1).
    return foEnd_(st, { failed: 'an unexpected error: ' + ((e && e.message) ? e.message : String(e)) }, null);
  } finally {
    lock.releaseLock();
  }
}

// ── the pass ────────────────────────────────────────────────────────────────

function foRun_(st) {
  var t0 = Date.now();
  var budget = bulkTimeLimitMs_();
  var stageName = function () { return FINISH_OWED_STAGES_[Math.min(st.stage, FINISH_OWED_STAGES_.length - 1)]; };
  if (st.inRun) {
    st.kills = (Number(st.kills) || 0) + 1;
    foNote_(st, 'A run that began ' + st.inRun + ' did not reach its end (step: ' + stageName() + ') — continued from there.');
    if (st.kills >= FINISH_OWED_MAX_KILLS_) {
      return foEnd_(st, { failed: st.kills + ' runs in a row did not reach their end at step "' + stageName()
        + '" (most likely the execution ceiling, Operator State #70)' }, null);
    }
  }
  // The daily import comes first: while its catch-up is waiting for the lock,
  // this run does nothing and leaves the lock free for it.
  if (foImportWaiting_() && (Number(st.yields) || 0) < FINISH_OWED_MAX_YIELDS_ && !foStopAsked_()) {
    st.yields = (Number(st.yields) || 0) + 1;
    st.yielded = (Number(st.yielded) || 0) + 1;
    return foPause_(st, FINISH_OWED_YIELD_MIN_);
  }
  st.yields = 0;
  st.runs = (Number(st.runs) || 0) + 1;
  var age = Date.now() - (Date.parse(String(st.startedAt || '')) || Date.now());
  if (st.runs > FINISH_OWED_MAX_RUNS_ || age > FINISH_OWED_MAX_AGE_MS_) {
    return foEnd_(st, { failed: 'it was still not done after ' + (st.runs - 1) + ' runs / '
      + Math.round(age / 3600000) + ' h (step: ' + stageName() + ')' }, null);
  }
  st.inRun = new Date().toISOString();
  foStateWrite_(st);
  foSchedule_(FINISH_OWED_FALLBACK_MIN_);   // the dead-man trigger: replaced by every clean exit below

  var targetSS = SpreadsheetApp.openById(getTargetSsId_());
  var worked = false;
  while (stageName() !== 'report') {
    if (foStopAsked_()) return foEnd_(st, { stopped: true }, targetSS);
    // A step that did real work is not followed by another heavy one late in the run.
    if (worked && Date.now() - t0 > budget / 2) return foPause_(st, 1);
    var r = foStage_(stageName(), st, targetSS, { t0: t0, budget: budget });
    if (r.end) return foEnd_(st, { failed: r.end }, targetSS);
    if (foStopAsked_()) return foEnd_(st, { stopped: true }, targetSS);
    if (r.again) return foPause_(st, r.again);
    if (r.worked) worked = true;
    st.stage++;
    foStateWrite_(st);
  }
  return foEnd_(st, {}, targetSS);
}

/** A clean pause: the run reached its end, and the next one is scheduled. */
function foPause_(st, minutes) {
  st.inRun = '';
  st.kills = 0;
  foStateWrite_(st);
  foSchedule_(minutes);
  return { paused: true, stage: FINISH_OWED_STAGES_[st.stage], again: minutes };
}

function foStage_(name, st, targetSS, ctx) {
  if (name === 'bulk') return foStageBulk_(st);
  if (name === 'retry') return foStageRetry_(st);
  if (name === 'archive') return foStageArchive_(st, targetSS);
  if (name === 'neon' || name === 'neon2') return foStageNeon_(st);
  if (name === 'mirror' || name === 'mirror2') return foStageMirror_(st);
  if (name === 'gaps') return foStageGaps_(st, targetSS, ctx);
  if (name === 'whole') return foStageWhole_(st, targetSS, ctx);
  return {};
}

// ── steps ───────────────────────────────────────────────────────────────────

function foStageBulk_(st) {
  if (!foBulkPosition_().total) return {};
  var res = bulkQueueRun_({
    callerHoldsLock: true,
    shouldPause: function () { return foStopAsked_() || foImportWaiting_(); },
  });
  if (res.state === 'none') return {};
  if (res.state === 'no-target') return { end: 'the CDR Report workbook could not be opened (' + (res.error || '') + ')' };
  if (res.state === 'paused') {
    st.bulkLeft = res.remaining;
    return { again: 1, worked: true };
  }
  if (res.state === 'stopped') {
    return { end: 'the bulk run stopped: ' + res.failStreak + ' date(s) in a row failed (last: ' + res.date + '), with '
      + (res.remaining || 0) + ' date(s) still queued. Each failed date is on the History Status tab. Fix the cause '
      + '(the Pipeline Health rows name it), then run "Finish what is owed…" again — the queue is still open' };
  }
  if (res.state === 'archive-failed') {
    st.archiveTries = (Number(st.archiveTries) || 0) + 1;
    if (st.archiveTries < 2) {
      foNote_(st, 'Bulk run: the final archive failed (' + res.error + ') — tried once more.');
      return { again: 2, worked: true };
    }
    return { end: 'the bulk run\'s final archive failed twice (' + res.error + '). The run stays open and its rows '
      + 'stay in Pending Archive; fix the cause, then run "Finish what is owed…" again' };
  }
  // complete
  st.bulkLeft = 0;
  var t = res.tally || { ok: 0, failed: 0, missing: 0 };
  foNote_(st, 'Bulk run finished: ' + t.ok + ' date(s) rebuilt'
    + (t.failed ? ', ' + t.failed + ' FAILED or not fully rebuilt' : '')
    + (t.missing ? ', ' + t.missing + ' with no Call_Legs tab' : '') + '; archived.');
  (res.report || []).filter(function (l) { return String(l).indexOf('❌') === 0; }).slice(0, 8)
    .forEach(function (l) { foNote_(st, '  ' + l); });
  if (res.sortNote) foNote_(st, '  ' + res.sortNote);
  return { worked: true };
}

/** ONCE per session: the dates a bulk run closed as failed, as a new queue, while their tabs are held. */
function foStageRetry_(st) {
  if (foBulkPosition_().total) return foStageBulk_(st);   // the retry queue, still going
  if (st.retried) return {};
  st.retried = true;
  var failed = (typeof hsBulkFailedRead_ === 'function') ? Object.keys(hsBulkFailedRead_() || {}).sort() : [];
  if (!failed.length) return {};
  var src = SpreadsheetApp.getActiveSpreadsheet();
  var held = failed.filter(function (iso) { return /^\d{4}-\d{2}-\d{2}$/.test(iso) && !!src.getSheetByName('Call_Legs_' + iso); });
  if (!held.length) return {};
  var p = foProps_();
  p.setProperty('bulkQueue', JSON.stringify(held));
  p.setProperty('bulkIndex', '0');
  p.setProperty('bulkReport', JSON.stringify([]));
  foNote_(st, 'Retrying ' + held.length + ' date(s) a bulk run failed on: ' + foList_(held));
  foStateWrite_(st);
  return foStageBulk_(st);
}

function foStageArchive_(st, targetSS) {
  var pending = targetSS.getSheetByName('Pending Archive');
  if (!pending || pending.getLastRow() <= 1) return {};
  try {
    var r = processBatchArchive(true, true, { standalone: true });
    foNote_(st, 'Archive: CDR +' + r.cdrCount + ', Q Path +' + r.qpathCount + ', QCD +' + r.qcdCount + ', CSR Transfer +' + r.csrCount + '.');
    return { worked: true };
  } catch (e) {
    return { end: 'the archive failed (' + ((e && e.message) ? e.message : e) + '). Pending Archive was not cleared, and '
      + 'running it again is safe: fix the cause, then run "Finish what is owed…" again or Bulk Export → Process Batch Archive' };
  }
}

function foStageNeon_(st) {
  if (typeof bulkNeonContinue_ !== 'function') return {};
  st.neonDown = false;
  var r = bulkNeonContinue_({ retryFailed: !st.neonRetried });
  if (r.nothing) {
    if (r.failedKept && st.neonRetried && !st.neonFailedSaid) {
      st.neonFailedSaid = true;
      foNote_(st, 'Neon copy: ' + r.failedKept + ' date(s) failed again and stay set aside — Bulk Export → '
        + '"Finish Neon copy for the last bulk run" retries them, "Drop failed Neon-copy dates" gives them up.');
    }
    return {};
  }
  if (r.held) {
    if (!st.neonHeldSaid) {
      st.neonHeldSaid = true;
      foNote_(st, 'Neon copy: ' + r.dates + ' date(s) are HELD (BULK_HOLD_NEON is on) and were left for you — '
        + 'Bulk Export → "Finish Neon copy for the last bulk run".');
    }
    return {};
  }
  st.neonRetried = true;
  if (r.stopped) {
    foNote_(st, 'Neon copy stopped: ' + r.why + ' (its own email has the detail).');
    return {};
  }
  if (r.unreachable) {
    st.neonWaits = (Number(st.neonWaits) || 0) + 1;
    if (st.neonWaits < FINISH_OWED_NEON_WAITS_) return { again: 20 };
    st.neonDown = true;
    foNote_(st, 'Neon was unreachable: ' + (r.remaining || 0) + ' date(s) stay queued for the Neon copy, and the '
      + 'other Neon steps were skipped. Run "Finish what is owed…" again once Neon is back.');
    return {};
  }
  if (r.remaining > 0) {
    st.copyWaits = (Number(st.copyWaits) || 0) + 1;
    if (st.copyWaits > FINISH_OWED_COPY_WAITS_) {
      foNote_(st, 'Neon copy: still ' + r.remaining + ' date(s) to go after ' + st.copyWaits
        + ' runs — left to its own background trigger; its summary email follows.');
      return { worked: true };
    }
    return { again: 2, worked: true };
  }
  foNote_(st, 'Neon copy: ' + (r.done || r.copied || 0) + ' date(s) copied'
    + (r.failed ? ', ' + r.failed + ' FAILED (set aside; its own email names them)' : '')
    + ' — its own email has the per-date rows.');
  return { worked: true };
}

function foStageMirror_(st) {
  if (st.neonDown || typeof nmDrainQueue_ !== 'function') return {};
  var r;
  try { r = nmDrainQueue_(); }
  catch (e) {
    foNote_(st, 'Neon mirror queue: the drain failed (' + ((e && e.message) ? e.message : e) + ') — its trigger retries it.');
    return {};
  }
  if (!r || r.empty) return {};
  st.mirrorRuns = (Number(st.mirrorRuns) || 0) + 1;
  if (r.unbudgeted > 0 && r.done > 0 && st.mirrorRuns < FINISH_OWED_MIRROR_RUNS_) {
    st.mirrorDone = (Number(st.mirrorDone) || 0) + r.done;
    return { again: 1, worked: true };
  }
  foNote_(st, 'Neon mirror queue: ' + ((Number(st.mirrorDone) || 0) + r.done) + ' date(s) mirrored'
    + (r.left ? ', ' + r.left + ' row(s) still queued (Neon unreachable or a failing date; its trigger retries them)' : '')
    + (r.gaveUp ? ', ' + r.gaveUp + ' date(s) given up after repeated failures (its email names them)' : '') + '.');
  st.mirrorDone = 0;
  return { worked: true };
}

/** An archive whose CDR / QCD Neon mirror was skipped or failed: re-mirror its dates from the sheet. */
function foStageGaps_(st, targetSS, ctx) {
  if (st.neonDown || st.gapsDone) return {};
  var configured = false;
  try { configured = !!foProps_().getProperty('NEON_HOST'); } catch (pe) { configured = false; }
  if (!configured) return {};
  var gaps = foReadMirrorGaps_(targetSS);
  st.gapsDone = true;
  if (!gaps.length) return {};
  var mirrors = { CDR: [typeof mirrorCdrForDate_ === 'function' ? mirrorCdrForDate_ : null, 'CDR Historical Data'],
                  QCD: [typeof mirrorQcdForDate_ === 'function' ? mirrorQcdForDate_ : null, 'QCD Historical Data'] };
  var worked = false;
  ['CDR', 'QCD'].forEach(function (type) {
    var mine = gaps.filter(function (g) { return g.type === type; });
    if (!mine.length || !mirrors[type][0] || st.neonDown) return;
    var want = {};
    var skipped = [];
    mine.forEach(function (g) {
      var isos = g.unread ? null : foSpanIsos_(g.from, g.to);
      if (!isos) { skipped.push(g.unread ? 'a row whose dates could not be read' : g.from + '..' + g.to + ' (too long a span)'); return; }
      isos.forEach(function (iso) { want[iso] = true; });
    });
    var held = hsDateColumn_(targetSS, mirrors[type][1], 3).set;
    var isosAll = Object.keys(want).filter(function (iso) { return !!held[iso]; }).sort();
    var done = [], failed = [];
    isosAll.forEach(function (iso) {
      if (st.neonDown || Date.now() - ctx.t0 > ctx.budget) { failed.push(iso); return; }
      try {
        var res = mirrors[type][0](targetSS, iso);
        if (res && res.unreachable) { st.neonDown = true; failed.push(iso); }
        else done.push(iso);
      } catch (e) {
        failed.push(iso);
        foLog_('re-mirror ' + type + ' ' + iso + ' failed: ' + ((e && e.message) ? e.message : e));
      }
    });
    if (done.length) worked = true;
    if (!failed.length && !skipped.length) {
      // The record that closes the gap: a success row under the gap's own step
      // (the Health page then reads the step as recovered).
      try {
        logPipelineHealthWithFallback_(targetSS, {
          step: 'processBatchArchive:' + type + ':neon', status: 'success', rows: done.length, durationMs: null,
          notes: (done.length ? done[0] + (done.length > 1 ? '..' + done[done.length - 1] : '') : '(no dates)')
            + ' (' + done.length + ' date(s)) | re-mirrored from the sheet by Finish what is owed (FWO-4)',
        });
      } catch (le) { /* best-effort */ }
      foNote_(st, 'Archive mirror gap (' + type + '): ' + done.length + ' date(s) re-mirrored to Neon from the sheet.');
    } else {
      foNote_(st, 'Archive mirror gap (' + type + '): ' + done.length + ' date(s) re-mirrored, ' + failed.length + ' NOT'
        + (st.neonDown ? ' (Neon unreachable)' : '') + (skipped.length ? '; not attempted: ' + skipped.join(', ') : '')
        + ' — the gap stays flagged; run "Finish what is owed…" again.');
    }
  });
  return worked ? { worked: true } : {};
}

/** Make a date whole for each date History Status says this may fix; Direct counts with no tab go to the Neon copy. */
function foStageWhole_(st, targetSS, ctx) {
  if (st.wholeDone) return {};
  var built = historyStatusBuild_(targetSS, st.neonDown ? { neon: false } : {});
  var tried = foTriedRead_();
  var owedNow = {};
  built.dates.forEach(function (d) { owedNow[d.iso] = true; });
  Object.keys(tried).forEach(function (iso) { if (!owedNow[iso]) delete tried[iso]; });   // no longer owed
  var cands = built.dates.filter(function (d) { return !!d.route; })
    .sort(function (a, b) { return a.iso < b.iso ? -1 : 1; });   // oldest first: its tab is pruned soonest
  var madeWhole = Array.isArray(st.madeWhole) ? st.madeWhole : (st.madeWhole = []);
  var stillOwed = Array.isArray(st.stillOwed) ? st.stillOwed : (st.stillOwed = []);
  var copyDates = Array.isArray(st.copyDates) ? st.copyDates : (st.copyDates = []);
  var over = 0, out = false;
  for (var i = 0; i < cands.length; i++) {
    var d = cands[i];
    // A date this session already worked on (a run that paused here) is not
    // tried a second time in the same session.
    if (madeWhole.indexOf(d.iso) !== -1 || stillOwed.indexOf(d.iso) !== -1 || copyDates.indexOf(d.iso) !== -1) continue;
    if (foTriedOut_(tried, d.iso, d.owed)) continue;
    if ((Number(st.healed) || 0) >= FINISH_OWED_MAX_HEAL_) { over++; continue; }
    if (foStopAsked_()) { out = true; break; }
    if (Date.now() - ctx.t0 > ctx.budget) {
      foTriedWrite_(tried);
      foStateWrite_(st);
      return { again: 1, worked: true };
    }
    var prior = tried[d.iso];
    var key = d.owed.join('|');
    tried[d.iso] = { codes: key, n: (prior && prior.codes === key ? (Number(prior.n) || 0) : 0) + 1, at: new Date().toISOString() };
    st.healed = (Number(st.healed) || 0) + 1;
    foTriedWrite_(tried);   // before the work: a run killed on this date still counts the try
    foStateWrite_(st);
    if (d.route.indexOf('neon-copy') !== -1) { copyDates.push(d.iso); foStateWrite_(st); }
    if (d.route.indexOf('whole') !== -1) {
      try {
        var res = makeDateWhole_(d.iso, targetSS);
        if (res && res.whole && d.route === 'whole') {
          madeWhole.push(d.iso);
          delete tried[d.iso];
        } else if (!(res && res.whole)) {
          stillOwed.push(d.iso);
        }
      } catch (e) {
        stillOwed.push(d.iso);
        foLog_('make whole ' + d.iso + ' failed: ' + ((e && e.message) ? e.message : e));
      }
      foTriedWrite_(tried);
      foStateWrite_(st);
    }
  }
  foTriedWrite_(tried);
  if (copyDates.length && typeof bulkNeonQueueDates_ === 'function') {
    var lines = bulkNeonQueueDates_(copyDates);
    foNote_(st, 'Direct counts to Neon from the sheet: ' + copyDates.length + ' date(s) '
      + (lines ? 'handed to the Neon copy' : 'could NOT be queued for the Neon copy') + ': ' + foList_(copyDates));
  }
  if (madeWhole.length) foNote_(st, 'Made whole: ' + madeWhole.length + ' date(s): ' + foList_(madeWhole));
  if (stillOwed.length) {
    foNote_(st, 'Tried and still owed: ' + stillOwed.length + ' date(s): ' + foList_(stillOwed)
      + ' — each is tried at most ' + FINISH_OWED_MAX_TRIES_ + ' times; History Status says what is left.');
  }
  if (over) foNote_(st, over + ' more date(s) were not reached (' + FINISH_OWED_MAX_HEAL_ + ' a run): run "Finish what is owed…" again.');
  st.wholeDone = true;
  if (out) return {};
  return (madeWhole.length || stillOwed.length || copyDates.length) ? { worked: true } : {};
}

// ── the end ─────────────────────────────────────────────────────────────────

/** PURE. The closing email's body. `built` may be null (the status could not be republished). */
function foReportBody_(st, how, built, nowIso) {
  var tried = (how && how.tried) || {};
  var lines = [];
  lines.push(how.failed ? 'It STOPPED and needs you: ' + how.failed + '.'
    : how.stopped ? 'It was stopped by request (CDR Tools → Bulk Export → "Stop finishing what is owed").'
      : 'It is done: everything it may do by itself has been done.');
  lines.push('');
  lines.push('Started ' + st.startedAt + ' (' + (st.by || 'menu') + '); ended ' + nowIso + '; ' + (st.runs || 0) + ' run(s).');
  lines.push('');
  lines.push('What it did:');
  if (st.logCut) lines.push('  … (' + st.logCut + ' earlier line(s) not kept)');
  if (st.log.length) st.log.forEach(function (l) { lines.push('  • ' + l); });
  else lines.push('  (nothing yet)');
  if (st.bulkLeft) lines.push('  • Bulk run: ' + st.bulkLeft + ' date(s) are still queued.');
  if (st.yielded) lines.push('  • It waited ' + st.yielded + ' time(s) to let the daily import run first.');
  lines.push('');
  if (!built) {
    lines.push('The History Status tab could NOT be republished — run CDR Tools → Refresh History Status to see what is still owed.');
    return lines.join('\n');
  }
  var you = built.dates.filter(function (d) { return d.needs === 'you'; });
  if (you.length) {
    lines.push('Still needs you (' + you.length + ' date(s); the History Status tab has the full list):');
    you.slice(0, 40).forEach(function (d) {
      var t = tried[d.iso];
      lines.push('  ' + d.iso + ': ' + d.action
        + (t && t.codes === d.owed.join('|') ? ' [tried here ' + t.n + ' time(s); owed: ' + d.owed.join('; ') + ']' : ''));
    });
    if (you.length > 40) lines.push('  … and ' + (you.length - 40) + ' more.');
    if (you.some(function (d) { return !!tried[d.iso]; })) {
      lines.push('');
      lines.push('A date marked "tried here" was made whole and is still listed. Either its source really is gone, or the '
        + 'rule that decides what a date is owed is misjudging it — if the date is in fact complete, that is worth reporting.');
    }
  } else {
    lines.push('No date is waiting on you.');
  }
  if (built.owedAuto) lines.push(built.owedAuto + ' date(s) are clearing on their own.');
  lines.push('');
  lines.push('History Status republished ' + built.meta.published + '. Neon: ' + built.meta.neon + '.');
  return lines.join('\n');
}

/** Republishes the status, sends the ONE email, logs the outcome row and closes the session. */
function foEnd_(st, how, targetSS) {
  how = how || {};
  foUnschedule_();
  var built = null;
  try {
    built = (typeof historyStatusPublishSafe_ === 'function')
      ? historyStatusPublishSafe_('finish what is owed', targetSS || null, st.neonDown ? { neon: false } : undefined) : null;
  } catch (e) { built = null; }
  how.tried = foTriedRead_();
  var nowIso = new Date().toISOString();
  var body = foReportBody_(st, how, built, nowIso);
  var you = built ? built.owedYou : null;
  var subject = '[CDR Import] Finish what is owed: '
    + (how.failed ? 'STOPPED — needs you' : how.stopped ? 'stopped by request' : 'done')
    + (you ? ' (' + you + ' date(s) still need you)' : '');
  foNotify_(subject, body);
  foLog_(subject + ' | ' + body.replace(/\n+/g, ' | '));
  foHealth_(targetSS, how.failed ? 'failure' : 'success', st.runs || 0,
    (how.failed ? 'stopped: ' + how.failed + ' -- its email has what it did; CDR Tools -> "Finish what is owed…" continues'
      : (how.stopped ? 'stopped by request' : 'done')
        + ' after ' + (st.runs || 0) + ' run(s)' + (you != null ? '; ' + you + ' date(s) still need a person' : '')));
  if (typeof runLedgerRecord_ === 'function') {   // RLG-2: the end that closes the 'started' row
    runLedgerRecord_('finishWhatIsOwed', how.failed ? 'STOPPED' : (how.stopped ? 'stopped' : 'done'), st.runs || 0,
      (how.failed ? how.failed : (how.stopped ? 'stopped by request' : 'finished'))
        + (you != null ? '; ' + you + ' date(s) still need a person' : ''));
  }
  foStateClear_();
  return { ended: true, failed: how.failed || '', stopped: !!how.stopped, needsYou: you };
}
