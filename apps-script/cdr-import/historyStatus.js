/**
 * historyStatus.js -- HST-1 (broad-scan cycle 262, Expansion H1 / G2): ONE
 * per-date view of what history holds and what it is still owed.
 *
 * Correcting history was a chain of tools, each with its own idea of what a
 * date already had: the bulk queue, Pending Archive, the bulk run's Neon copy,
 * the deferred mirror queue, the failed-import ledger, the export tabs' pending
 * lists. Each said its piece in its own place (an alert, an email, a Script
 * Property, a Pipeline Health row), so "is this date done?" meant opening all
 * of them -- and two things said nothing at all: a bulk Neon copy HELD for a
 * person (BULK_HOLD_NEON) and the dates a bulk run closed as failed, whose
 * only record was the closing alert.
 *
 * This file publishes the `History Status` tab in the CDR Report workbook: a
 * row per date for the last HISTORY_STATUS_DAYS_ days, plus every date on one
 * of those lists and every Call_Legs tab held. Per date: the source tab, the
 * six history sheets, the seven Neon tables' row counts, the rules version the
 * Build Ledger recorded, the lists the date is on, what is OWED (stable codes,
 * read by the dashboard's `history-owed` Health row and by H2's "finish what
 * is owed"), who has to act (`you` / `auto`) and the next action in words.
 *
 * It is a VIEW, not a third ledger: nothing reads the TAB back to decide a
 * write, and every figure in it is re-read from its own source on each
 * publish. It repairs nothing: "Finish what is owed" (finishOwed.js, H2) does,
 * from a fresh historyStatusBuild_ of its own, never from the tab. Published by the nightly retention prune, the
 * daily import, the bulk run's close, the bulk Neon copy and CDR Tools ->
 * "Refresh History Status". Operator State #105.
 *
 * What "owed" means here (hsOwed_, PURE and unit-pinned) is deliberately
 * narrower than "missing": a weekend with a tab legitimately has no CDR / CSR /
 * DQE / Direct rows, so a missing sheet counts only with evidence that it
 * should be there (a failed build on record, calls in QCD with no build on
 * record, another core sheet holding the date). A date nothing holds and no
 * tab exists for is an EMPTY day -- Sheet coverage (#52) owns those.
 */

var HISTORY_STATUS_SHEET_ = 'History Status';
var HISTORY_STATUS_DAYS_ = 30;            // yesterday back this many days
var HISTORY_STATUS_MAX_ROWS_ = 400;       // the tab's cap; the meta row says how many dates are not shown
var HISTORY_STATUS_PH_ROWS_ = 6000;       // newest Pipeline Health rows read for per-date outcomes
var HISTORY_STATUS_FORMAT_ = 1;           // bump when a column moves (the dashboard reader checks it)
var HISTORY_STATUS_NEON_MAX_AGE_DAYS_ = 365;   // older than this a Neon zero may be the retention prune (#57), not a gap
var HISTORY_STATUS_BULK_NEON_STALL_MS_ = 6 * 3600 * 1000;   // a queued copy older than this has no trigger behind it
var HISTORY_STATUS_WORKING_DAY_ANSWERED_ = 10;   // queue calls ANSWERED that make a date a working day (people were in, so they dialled out)

// A bulk run's failed dates, kept after its closing alert: { iso: { at, why } }.
var HISTORY_STATUS_BULK_FAILED_PROP_ = 'BULK_FAILED_DATES';
var HISTORY_STATUS_BULK_FAILED_MAX_ = 60;

// [key, sheet, 1-based date column] -- DATE_WHOLE_SHEETS_' order (pinned by history-status.test.js).
var HISTORY_STATUS_SHEETS_ = [
  ['CDR', 'CDR Historical Data', 3], ['QPath', 'Q Path Historical Data', 3], ['QCD', 'QCD Historical Data', 3],
  ['CSR', 'CSR Transfer Historical Data', 3], ['DQE', 'DQE Historical Data', 2], ['Direct', 'Direct Call History', 2],
];
var HISTORY_STATUS_NEON_ = ['call_history_dept', 'qcd_history', 'dqe_history',
  'direct_call_history', 'direct_calls', 'inbound_calls', 'outbound_calls'];

var HISTORY_STATUS_HEADERS_ = ['Date', 'Day', 'Call_Legs tab',
  'CDR', 'Q Path', 'QCD', 'CSR Transfer', 'DQE', 'Direct']
  .concat(HISTORY_STATUS_NEON_)
  .concat(['Rules', 'On a list', 'Owed', 'Needs', 'Next action']);

// ── date helpers (PURE) ─────────────────────────────────────────────────────

/** PURE. 'YYYY-MM-DD' shifted by `days` (negative = earlier). */
function hsIsoShift_(iso, days) {
  var p = String(iso).split('-').map(Number);
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + days));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}
/** PURE. 0 (Sunday) .. 6 (Saturday). */
function hsWeekday_(iso) {
  var p = String(iso).split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
}
/** The writers' own Pipeline Health note prefix for a date ("Wed Jul 08 2026"). */
function hsDateTag_(iso) {
  var p = String(iso).split('-').map(Number);
  return new Date(p[0], p[1] - 1, p[2], 12, 0, 0).toDateString();
}

// ── Pipeline Health (PURE parse) ────────────────────────────────────────────

var HS_STEP_RE_ = /^(?:processIntegratedHistory|bulkBackfill):(CDR|QPath|QCD|CSR|DQE|Direct|Inbound|Outbound)(-guard)?(:neon)?$/;

/**
 * PURE. grid rows are [Timestamp, Step, Status, Rows, Duration, Notes], oldest
 * first. Returns the NEWEST outcome per (date, output) for the wanted dates --
 * { byDate: { iso: { 'DQE': {status, at}, 'Direct:neon': ... } } } with a
 * `-guard` step folded into its output -- plus the newest `inboundExport` /
 * `outboundExport` row and the timestamp the scan reaches back to.
 */
function hsParseHealth_(grid, isos) {
  var tagToIso = {};
  (isos || []).forEach(function (iso) { tagToIso[hsDateTag_(iso)] = iso; });
  var byDate = {};
  var exportsSeen = { inboundExport: null, outboundExport: null };
  var ms = function (v) {
    if (v instanceof Date) return v.getTime();
    var t = Date.parse(String(v || ''));
    return isNaN(t) ? 0 : t;
  };
  for (var i = (grid || []).length - 1; i >= 0; i--) {
    var row = grid[i];
    var step = String(row[1] || '');
    var status = String(row[2] || '').toLowerCase() === 'failure' ? 'failure' : 'success';
    if (Object.prototype.hasOwnProperty.call(exportsSeen, step)) {
      if (!exportsSeen[step]) exportsSeen[step] = { status: status, notes: String(row[5] || ''), at: ms(row[0]) };
      continue;
    }
    var m = HS_STEP_RE_.exec(step);
    if (!m) continue;
    var iso = tagToIso[String(row[5] || '').slice(0, 15)];
    if (!iso) continue;
    var key = m[1] + (m[3] ? ':neon' : '');
    var slot = byDate[iso] || (byDate[iso] = {});
    if (!slot[key]) slot[key] = { status: status, at: ms(row[0]) };
  }
  return { byDate: byDate, exports: exportsSeen, oldestAt: (grid && grid.length) ? ms(grid[0][0]) : 0 };
}

/** PURE. The dates an export run's success note says are still to copy ([] when none / not said). */
function hsExportPending_(row) {
  if (!row || row.status !== 'success') return [];
  var m = /still to export: ([0-9,\- ]+)/.exec(String(row.notes || ''));
  if (!m) return [];
  return m[1].split(',').map(function (s) { return s.trim(); })
    .filter(function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(s); });
}

// ── what a date is owed (PURE) ──────────────────────────────────────────────

/**
 * PURE. The owed codes for one date -- `list:<name>`, `import`, `sheet:<key>`,
 * `neon:<table>` -- in a fixed order. `d`:
 *   iso, past (before today), weekday, tab (Call_Legs tab held),
 *   has: {CDR, QPath, QCD, CSR, DQE, Direct},
 *   qcdCalls: QCD rows carrying a call (null = not read),
 *   qcdAnswered: queue calls answered that day (null = not read),
 *   neon: {table: count | null} | null (null = Neon not checked),
 *   neonInRetention, directActivity (calls the Direct counts hold, or null),
 *   ph: {key: {status, at}} newest Pipeline Health outcome per output,
 *   phCovers: the date falls inside the Pipeline Health rows that were read,
 *   lists: { bulkQueue, pendingArchive, bulkFailed, importFail: {n, parked},
 *            bulkNeon: 'queued'|'held'|'failed'|'stalled', mirrorQueue,
 *            inboundExport, outboundExport }
 */
function hsOwed_(d) {
  var owed = [];
  var L = d.lists || {};
  var has = d.has || {};
  var ph = d.ph || {};
  var st = function (k) { return ph[k] ? ph[k].status : ''; };
  var maxAttempts = (typeof PENDING_IMPORT_MAX_ATTEMPTS_ !== 'undefined') ? PENDING_IMPORT_MAX_ATTEMPTS_ : 3;

  if (L.bulkQueue) owed.push('list:bulk-queue');
  if (L.pendingArchive) owed.push('list:pending-archive');
  if (L.bulkFailed) owed.push('list:bulk-failed');
  if (L.importFail) {
    owed.push(L.importFail.parked ? 'list:import-parked'
      : 'list:import-retry(' + (Number(L.importFail.n) || 0) + '/' + maxAttempts + ')');
  }
  if (L.bulkNeon) owed.push('list:bulk-neon(' + L.bulkNeon + ')');
  if (L.mirrorQueue) owed.push('list:mirror-queue');
  if (L.inboundExport) owed.push('list:inbound-export');
  if (L.outboundExport) owed.push('list:outbound-export');

  // Today's tab has not had its import yet, and a date still in the bulk queue
  // is about to be force-rebuilt: neither is judged on what it holds now.
  if (!d.past || L.bulkQueue) return owed;

  // A date waiting in Pending Archive has its CDR / Q Path / QCD / CSR rows
  // there, not in the history sheets -- the list entry says so.
  var archiveWaits = !!L.pendingArchive;
  var anyCore = !!(has.CDR || has.QPath || has.QCD || has.CSR || has.DQE);
  if (!anyCore && !archiveWaits) {
    if (d.tab) owed.push('import');   // a tab nothing was built from
  } else {
    if (!archiveWaits) {
      if (!has.QCD) owed.push('sheet:QCD');   // QCD writes its 48 rows on every import
      ['CDR', 'QPath', 'CSR'].forEach(function (k) {
        if (!has[k] && st(k) === 'failure') owed.push('sheet:' + k);
      });
    }
    if (!has.DQE) {
      var dqe = st('DQE');   // a rows:0 success is a day with nothing to build (INV-44)
      if (dqe === 'failure' || (dqe === '' && d.phCovers && Number(d.qcdCalls) > 0)) owed.push('sheet:DQE');
    }
    if (!has.Direct) {
      var dir = st('Direct');
      if (dir === 'failure' || (dir === '' && d.phCovers && has.DQE)) owed.push('sheet:Direct');
    }
  }

  // Neon: a table with NO row for a date its source holds. A count that could
  // not be read is not judged; a date in the deferred mirror queue is covered
  // by its list entry, as are the five tables the bulk Neon copy still writes.
  if (d.neon && d.neonInRetention !== false && !L.mirrorQueue) {
    var zero = function (t) { return d.neon[t] === 0; };
    if (has.CDR && zero('call_history_dept')) owed.push('neon:call_history_dept');
    if (has.QCD && zero('qcd_history')) owed.push('neon:qcd_history');
    if (!L.bulkNeon) {
      if (has.DQE && zero('dqe_history')) owed.push('neon:dqe_history');
      if (has.Direct && zero('direct_call_history')) owed.push('neon:direct_call_history');
      if (zero('direct_calls')) {
        var act = (d.directActivity === null || d.directActivity === undefined)
          ? (d.neon.direct_call_history || 0) : d.directActivity;
        if (act > 0) owed.push('neon:direct_calls');
      }
      // Per-call capture has no sheet behind it, and a quiet day really is
      // zero rows: owed only with evidence that calls happened. Inbound: any
      // queue call is an inbound call. Outbound: people were at work -- queue
      // calls were ANSWERED (a holiday's DQE rows are queue-only abandons,
      // INV-23, and nobody dials out).
      var workday = d.weekday >= 1 && d.weekday <= 5;
      [['inbound_calls', 'Inbound', Number(d.qcdCalls) > 0],
       ['outbound_calls', 'Outbound', Number(d.qcdAnswered) >= HISTORY_STATUS_WORKING_DAY_ANSWERED_]]
        .forEach(function (x) {
          if (!zero(x[0]) || !x[2]) return;
          var o = st(x[1]);
          if (o === 'failure' || (o === '' && d.phCovers && workday)) owed.push('neon:' + x[0]);
        });
    }
  } else if (!d.neon && d.neonInRetention !== false && !L.mirrorQueue) {
    // FO-262-7 (FWO-5): Neon was not read (unreachable / not checked), so no
    // count can say a table lacks the date -- but a mirror FAILURE on record
    // that is at least as new as the output's own latest build still does.
    // (The daily writer logs the sheet row first, then the mirror's failure;
    // a later re-import logs a newer sheet row and supersedes it. DQE's mirror
    // row, `buildDQE:neon`, carries no date tag and is not read here.)
    var lost = function (k) {
      var f = ph[k + ':neon'], b = ph[k];
      return !!(f && f.status === 'failure' && (!b || f.at >= b.at));
    };
    if (has.CDR && lost('CDR')) owed.push('neon:call_history_dept');
    if (has.QCD && lost('QCD')) owed.push('neon:qcd_history');
    if (!L.bulkNeon && has.Direct && lost('Direct')) owed.push('neon:direct_call_history');
  }
  return owed;
}

/**
 * PURE. FWO-3: what "Finish what is owed" (finishOwed.js) may do for a date's
 * OWN gaps -- '' (nothing: a person, the daily catch-up or another step of the
 * run owns it), 'whole' (Make a date whole), 'neon-copy' (the Direct counts
 * from the sheet, through the bulk run's Neon copy) or 'whole+neon-copy'.
 * Deliberately narrow:
 *   - a date on the bulk queue, in Pending Archive, in the Neon copy or the
 *     mirror queue is being handled by that list's own step;
 *   - a date the bulk run FAILED on is not made whole: make-whole fills what
 *     is missing and would call a date "whole" whose old rows were never
 *     replaced -- it needs the force rebuild it was queued for;
 *   - a parked import needs its tab fixed; a retrying one is the catch-up's;
 *   - without the Call_Legs tab only what the SHEETS can supply is done.
 */
function hsFinishRoute_(d, owed) {
  owed = owed || [];
  var has = function (prefix) { return owed.some(function (c) { return c.indexOf(prefix) === 0; }); };
  if (has('list:bulk-queue') || has('list:pending-archive') || has('list:bulk-failed')
      || has('list:import-parked') || has('list:import-retry') || has('list:bulk-neon(')
      || has('list:mirror-queue')) return '';
  var sheetOwed = owed.indexOf('import') !== -1 || has('sheet:');
  var neon = owed.filter(function (c) { return c.indexOf('neon:') === 0; }).map(function (c) { return c.slice(5); });
  if (!sheetOwed && !neon.length) return '';
  if (d && d.tab) return 'whole';
  if (sheetOwed) return '';   // the source is gone: a person re-imports it (#56)
  var fromSheet = neon.filter(function (t) { return t === 'call_history_dept' || t === 'qcd_history' || t === 'dqe_history'; });
  var direct = neon.indexOf('direct_call_history') !== -1;
  return [fromSheet.length ? 'whole' : '', direct ? 'neon-copy' : ''].filter(String).join('+');
}

/**
 * PURE. { needs: 'you' | 'auto' | '', action } for a date's owed codes. The
 * first action a PERSON has to take wins; otherwise the first thing that is
 * clearing on its own. `ctx`: { bulkOpen } (a bulk run is open).
 */
function hsNextAction_(d, owed, ctx) {
  var iso = d.iso;
  var hasCode = function (prefix) { return owed.some(function (c) { return c.indexOf(prefix) === 0; }); };
  var cands = [];
  var you = function (t) { cands.push({ needs: 'you', action: t }); };
  var auto = function (t) { cands.push({ needs: 'auto', action: t }); };

  if (hasCode('list:import-parked')) {
    you('Fix or re-upload Call_Legs_' + iso + ', then CDR Tools → Manual Export for that date — or delete the tab (#43).');
  }
  if (hasCode('list:bulk-queue')) you('CDR Tools → Bulk Export → Resume Bulk Processing.');
  if (hasCode('list:pending-archive') && !hasCode('list:bulk-queue')) {
    you((ctx && ctx.bulkOpen)
      ? 'CDR Tools → Bulk Export → Resume Bulk Processing (it finishes the archive).'
      : 'CDR Tools → Bulk Export → Process Batch Archive.');
  }
  if (hasCode('list:bulk-failed')) {
    you('The bulk run did not rebuild it: CDR Tools → Manual Export for ' + iso + ', or Bulk Export it again.');
  }
  var sheetOwed = hasCode('import') || hasCode('sheet:');
  var neonCodes = owed.filter(function (c) { return c.indexOf('neon:') === 0; }).map(function (c) { return c.slice(5); });
  if (hasCode('list:import-retry')) {
    // The daily catch-up is still retrying this date (it parks after its last
    // attempt, which is when a person is needed).
    auto('The daily import retries it on its next run; CDR Tools → Make a date whole… does it now.');
  } else if (sheetOwed) {
    if (d.tab) you('CDR Tools → Make a date whole… (' + iso + ').');
    else you('Its Call_Legs tab is gone: re-import the source for ' + iso + ', then CDR Tools → Make a date whole (#56).');
  } else if (neonCodes.length) {
    var needsTab = neonCodes.some(function (t) {
      return t === 'direct_calls' || t === 'inbound_calls' || t === 'outbound_calls';
    });
    if (d.tab) you('CDR Tools → Make a date whole… (' + iso + ').');
    else if (needsTab) {
      you('Its Call_Legs tab is gone: re-import the source for ' + iso + ', then CDR Tools → Make a date whole (#56).');
    } else if (neonCodes.indexOf('direct_call_history') !== -1) {
      you('CDR Tools → Make a date whole… (' + iso + ') re-mirrors the sheets; then run backfillDirectCallToNeon() for the Direct counts.');
    } else {
      you('CDR Tools → Make a date whole… (' + iso + ') — it re-mirrors from the sheets; no tab is needed.');
    }
  }
  if (hasCode('list:bulk-neon(held)')) {
    you('CDR Tools → Bulk Export → Finish Neon copy for the last bulk run (BULK_HOLD_NEON is on, so it waits for you).');
  } else if (hasCode('list:bulk-neon(failed)')) {
    you('CDR Tools → Bulk Export → Finish Neon copy for the last bulk run retries it; "Drop failed Neon-copy dates" gives it up.');
  } else if (hasCode('list:bulk-neon(stalled)')) {
    you('The background Neon copy has not run: CDR Tools → Bulk Export → Finish Neon copy for the last bulk run.');
  } else if (hasCode('list:bulk-neon(')) {
    auto('The bulk run\'s Neon copy is running in the background.');
  }
  if (hasCode('list:mirror-queue')) auto('The deferred Neon mirror drains it on its trigger (#22).');
  if (hasCode('list:inbound-export') || hasCode('list:outbound-export')) {
    auto('The daily export copies it to the outage tab on its next run (#49 / #50).');
  }
  for (var i = 0; i < cands.length; i++) if (cands[i].needs === 'you') return cands[i];
  return cands.length ? cands[0] : { needs: '', action: '' };
}

/** PURE. The Rules cell: the Build Ledger's version per output, compacted. */
function hsRulesCell_(byOutput, current) {
  var outs = Object.keys(byOutput || {}).sort();
  if (!outs.length) return '—';
  var first = byOutput[outs[0]];
  var same = outs.every(function (o) { return byOutput[o] === first; });
  var older = outs.filter(function (o) { return Number(byOutput[o]) < Number(current); });
  if (same) return 'v' + first + ' (' + outs.length + ' output' + (outs.length === 1 ? '' : 's') + ')' + (older.length ? ' older' : '');
  return outs.map(function (o) { return o + ' v' + byOutput[o]; }).join(', ') + (older.length ? ' — older: ' + older.join(', ') : '');
}

/**
 * PURE. Which dates get a row: the window (yesterday back `days`), every tab
 * date up to today, every listed date -- newest first, capped at `max` by
 * dropping the OLDEST dates that owe nothing. Returns { isos, dropped }.
 */
function hsPickDates_(todayIso, days, extraIsos, max, owesSomething) {
  var seen = {};
  for (var i = 1; i <= days; i++) seen[hsIsoShift_(todayIso, -i)] = true;
  (extraIsos || []).forEach(function (iso) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(iso)) && iso <= todayIso) seen[iso] = true;
  });
  var isos = Object.keys(seen).sort().reverse();
  var dropped = 0;
  if (max && isos.length > max && owesSomething) {
    var keep = [];
    var spare = max - isos.filter(owesSomething).length;
    isos.forEach(function (iso) {
      if (owesSomething(iso)) keep.push(iso);
      else if (spare > 0) { keep.push(iso); spare--; }
      else dropped++;
    });
    isos = keep.slice(0, max);
    dropped += keep.length - isos.length;
  }
  return { isos: isos, dropped: dropped };
}

// ── the bulk run's failed dates ─────────────────────────────────────────────

function hsBulkFailedRead_() {
  try {
    var m = JSON.parse(PropertiesService.getScriptProperties().getProperty(HISTORY_STATUS_BULK_FAILED_PROP_) || '{}');
    return (m && typeof m === 'object') ? m : {};
  } catch (e) { return {}; }
}
function hsBulkFailedWrite_(map) {
  try {
    var props = PropertiesService.getScriptProperties();
    var keys = Object.keys(map).sort();
    if (!keys.length) { props.deleteProperty(HISTORY_STATUS_BULK_FAILED_PROP_); return; }
    // Newest dates win the cap: a value must stay under the ~9 KB property limit.
    var out = {};
    keys.slice(-HISTORY_STATUS_BULK_FAILED_MAX_).forEach(function (k) { out[k] = map[k]; });
    props.setProperty(HISTORY_STATUS_BULK_FAILED_PROP_, JSON.stringify(out));
  } catch (e) {
    console.warn('hsBulkFailedWrite_ failed (non-fatal): ' + (e && e.message ? e.message : e));
  }
}
/** The bulk run calls this when a date fails or is not fully rebuilt. Never throws. */
function hsBulkFailedNote_(iso, why) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso))) return;
    var m = hsBulkFailedRead_();
    m[iso] = { at: new Date().toISOString(), why: String(why || '').slice(0, 120) };
    hsBulkFailedWrite_(m);
  } catch (e) { /* best-effort */ }
}
/** ...and this when a date rebuilds clean. Never throws. */
function hsBulkFailedClear_(iso) {
  try {
    var m = hsBulkFailedRead_();
    if (!m[iso]) return;
    delete m[iso];
    hsBulkFailedWrite_(m);
  } catch (e) { /* best-effort */ }
}

// ── gather ──────────────────────────────────────────────────────────────────

/** One date column, resolved the history sheets' way: { rowIso: [iso|null, ...], set: {iso: true} }. */
function hsDateColumn_(ss, sheetName, col) {
  var out = { rowIso: [], set: {} };
  var sh = ss.getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return out;
  var tz = historySheetTz_(ss);
  sh.getRange(2, col, sh.getLastRow() - 1, 1).getDisplayValues().forEach(function (r) {
    var iso = historyCellIso_(r[0], tz);
    out.rowIso.push(iso);
    if (iso) out.set[iso] = true;
  });
  return out;
}

/**
 * Per date on or after `floorIso`: { calls: {iso: QCD rows carrying a call},
 * answered: {iso: calls answered} } -- one read of the three count columns
 * over the row span those dates occupy.
 */
function hsQcdCalls_(ss, qcdCol, floorIso) {
  var out = { calls: {}, answered: {} };
  var first = -1, last = -1;
  qcdCol.rowIso.forEach(function (iso, i) {
    if (iso && iso >= floorIso) { if (first === -1) first = i; last = i; }
  });
  if (first === -1) return out;
  var sh = ss.getSheetByName('QCD Historical Data');
  var grid = sh.getRange(first + 2, 6, last - first + 1, 3).getValues();   // Total / Answered / Abandoned
  for (var i = 0; i < grid.length; i++) {
    var iso = qcdCol.rowIso[first + i];
    if (!iso || iso < floorIso) continue;
    if (!(iso in out.calls)) { out.calls[iso] = 0; out.answered[iso] = 0; }
    if (Number(grid[i][0]) > 0 || Number(grid[i][1]) > 0 || Number(grid[i][2]) > 0) out.calls[iso]++;
    out.answered[iso] += Number(grid[i][1]) || 0;
  }
  return out;
}

/**
 * Neon row counts per table for the given dates: { neon: {table: {iso: n}} |
 * null, note, directActivity: {iso: n} | null }. One grouped query per table,
 * each returned as ONE json string and bounded at 30 s (NTQ-2).
 */
function hsNeonCounts_(isos) {
  var out = { neon: null, note: '', directActivity: null };
  var configured = false;
  try { configured = !!PropertiesService.getScriptProperties().getProperty('NEON_HOST'); } catch (pe) { /* unconfigured */ }
  if (!configured) { out.note = 'not configured'; return out; }
  if (!isos || !isos.length) { out.note = 'no dates'; return out; }
  var conn = (typeof getReachableNeonConn_ === 'function') ? getReachableNeonConn_() : null;
  if (!conn) { out.note = 'unreachable'; return out; }
  var list = isos.join(',');
  var bytes = 0;
  var run = function (sql) {
    var st = conn.prepareStatement(sql);
    try {
      st.setQueryTimeout(30);
      st.setString(1, list);
      var rs = st.executeQuery();
      var j = rs.next() ? String(rs.getString('j') || '[]') : '[]';
      rs.close();
      bytes += j.length;
      var map = {};
      (JSON.parse(j) || []).forEach(function (r) { map[String(r.d)] = Number(r.n) || 0; });
      return map;
    } finally { try { st.close(); } catch (ce) { /* closed */ } }
  };
  var where = " WHERE call_date = ANY(string_to_array(?, ',')::date[]) GROUP BY call_date) s";
  out.neon = {};
  try {
    HISTORY_STATUS_NEON_.forEach(function (t) {
      try {
        var got = run("SELECT COALESCE(json_agg(json_build_object('d', d, 'n', n))::text, '[]') AS j FROM ("
          + "SELECT to_char(call_date, 'YYYY-MM-DD') AS d, count(*) AS n FROM " + t + where);
        var per = {};
        isos.forEach(function (iso) { per[iso] = got[iso] || 0; });
        out.neon[t] = per;
      } catch (te) {
        out.neon[t] = null;   // could not count: shown '?', never judged
        console.warn('hsNeonCounts_: could not count ' + t + ': ' + (te && te.message ? te.message : te));
      }
    });
    try {
      out.directActivity = run("SELECT COALESCE(json_agg(json_build_object('d', d, 'n', n))::text, '[]') AS j FROM ("
        + "SELECT to_char(call_date, 'YYYY-MM-DD') AS d, sum("
        + ['ib_int_answered', 'ib_int_missed_free', 'ib_int_missed_busy', 'ib_ext_answered', 'ib_ext_missed_free',
           'ib_ext_missed_busy', 'ob_int_total', 'ob_ext_total'].map(function (c) { return 'COALESCE(' + c + ', 0)'; }).join(' + ')
        + ') AS n FROM direct_call_history' + where);
    } catch (ae) {
      out.directActivity = null;
      console.warn('hsNeonCounts_: could not sum direct calls: ' + (ae && ae.message ? ae.message : ae));
    }
  } finally {
    try { conn.close(); } catch (ce) { /* closed */ }
    if (typeof cdrNoteEgress_ === 'function') cdrNoteEgress_(bytes, 'ledger:history-status');   // EG-1
  }
  return out;
}

/** The Build Ledger's newest rules version per (date, output): { iso: { output: version } }. */
function hsLedgerVersions_(ss) {
  var out = {};
  var name = (typeof BUILD_LEDGER_SHEET_ !== 'undefined') ? BUILD_LEDGER_SHEET_ : 'Build Ledger';
  var sh = ss.getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return out;
  var tz = historySheetTz_(ss);
  sh.getRange(2, 1, sh.getLastRow() - 1, 4).getDisplayValues().forEach(function (r) {
    var iso = historyCellIso_(r[0], tz);
    var output = String(r[1] || '').trim();
    var v = parseInt(r[3], 10);
    if (!iso || !output || !isFinite(v)) return;
    (out[iso] || (out[iso] = {}))[output] = v;   // rows are appended, so the last one is the newest build
  });
  return out;
}

/** Every pending list, read from its own source. Never throws; an unreadable list is named in `notes`. */
function hsLists_(ss, health) {
  var L = { bulkQueue: {}, bulkOpen: false, pendingArchive: {}, bulkNeon: {}, mirrorQueue: {},
            importFails: {}, bulkFailed: {}, inboundExport: {}, outboundExport: {}, notes: [] };
  var props = PropertiesService.getScriptProperties();
  var guard = function (what, fn) {
    try { fn(); } catch (e) { L.notes.push(what + ' could not be read (' + (e && e.message ? e.message : e) + ')'); }
  };
  guard('the bulk queue', function () {
    var idxRaw = props.getProperty('bulkIndex');
    if (idxRaw === null || idxRaw === undefined) return;
    L.bulkOpen = true;
    var queue = JSON.parse(props.getProperty('bulkQueue') || '[]') || [];
    var idx = parseInt(idxRaw, 10) || 0;
    queue.slice(idx).forEach(function (iso) { L.bulkQueue[String(iso)] = true; });
  });
  guard('Pending Archive', function () {
    var sh = ss.getSheetByName('Pending Archive');
    if (!sh || sh.getLastRow() < 1) return;
    var tz = historySheetTz_(ss);
    sh.getRange(1, 1, sh.getLastRow(), 1).getDisplayValues().forEach(function (r) {
      var iso = historyCellIso_(r[0], tz);
      if (iso) L.pendingArchive[iso] = true;
    });
  });
  guard('the bulk Neon copy queue', function () {
    if (typeof bnStateRead_ !== 'function') return;
    var st = bnStateRead_();   // throws on an unreadable queue (BRS-1)
    var held = (typeof bnHoldOn_ === 'function') && bnHoldOn_();
    var queuedAt = Date.parse(String(st.queuedAt || ''));
    var maxUnreachable = (typeof BULK_NEON_MAX_UNREACHABLE_ !== 'undefined') ? BULK_NEON_MAX_UNREACHABLE_ : 8;
    // Stalled: the pass gave up on an unreachable Neon, or was queued long ago and never ran.
    var stalled = !held && ((Number(st.unreachableRuns) || 0) >= maxUnreachable
      || (isFinite(queuedAt) && (Date.now() - queuedAt) > HISTORY_STATUS_BULK_NEON_STALL_MS_));
    (st.dates || []).forEach(function (iso) { L.bulkNeon[iso] = held ? 'held' : (stalled ? 'stalled' : 'queued'); });
    Object.keys(st.failed || {}).forEach(function (iso) { L.bulkNeon[iso] = 'failed'; });
  });
  guard('the Neon Mirror Queue', function () {
    var name = (typeof NEON_MIRROR_QUEUE_SHEET !== 'undefined') ? NEON_MIRROR_QUEUE_SHEET : 'Neon Mirror Queue';
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var tz = Session.getScriptTimeZone();
    sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues().forEach(function (r) {
      var v = r[0];
      var iso = (v instanceof Date) ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : String(v || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) L.mirrorQueue[iso] = true;
    });
  });
  guard('the failed-import ledger', function () {
    var prop = (typeof PENDING_IMPORT_FAILS_PROP_ !== 'undefined') ? PENDING_IMPORT_FAILS_PROP_ : 'PENDING_IMPORT_FAILURES';
    var max = (typeof PENDING_IMPORT_MAX_ATTEMPTS_ !== 'undefined') ? PENDING_IMPORT_MAX_ATTEMPTS_ : 3;
    var raw = props.getProperty(prop);
    if (!raw) return;
    var m = JSON.parse(raw);
    Object.keys(m || {}).forEach(function (iso) {
      var n = Number(m[iso] && m[iso].n) || 0;
      L.importFails[iso] = { n: n, parked: n >= max };
    });
  });
  L.bulkFailed = hsBulkFailedRead_();
  hsExportPending_(health.exports.inboundExport).forEach(function (iso) { L.inboundExport[iso] = true; });
  hsExportPending_(health.exports.outboundExport).forEach(function (iso) { L.outboundExport[iso] = true; });
  return L;
}

/**
 * HST-1: read everything and build the tab's rows. `opts.neon === false` skips
 * the Neon counts. Returns { meta: {...}, rows: [[...]], owedYou, owedAuto }.
 */
function historyStatusBuild_(targetSS, opts) {
  opts = opts || {};
  var todayIso = (typeof pendingImportTodayIso_ === 'function')
    ? pendingImportTodayIso_() : Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var floorIso = hsIsoShift_(todayIso, -HISTORY_STATUS_DAYS_);

  // Call_Legs tabs (this workbook).
  var tabs = {};
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(function (sh) {
    var m = /^Call_Legs_(\d{4}-\d{2}-\d{2})$/i.exec(sh.getName());
    if (m) tabs[m[1]] = true;
  });

  // The six history sheets' date columns (one read each).
  var cols = {};
  HISTORY_STATUS_SHEETS_.forEach(function (s) { cols[s[0]] = hsDateColumn_(targetSS, s[1], s[2]); });

  // Pipeline Health: the newest rows, parsed once the dates are known.
  var phGrid = [];
  var phWhole = true;
  var phSheet = targetSS.getSheetByName('Pipeline Health');
  if (phSheet && phSheet.getLastRow() >= 2) {
    var phLast = phSheet.getLastRow();
    var phStart = Math.max(2, phLast - HISTORY_STATUS_PH_ROWS_ + 1);
    phWhole = phStart === 2;
    phGrid = phSheet.getRange(phStart, 1, phLast - phStart + 1, 6).getValues();
  }
  // The exports' newest rows do not depend on the dates.
  var lists = hsLists_(targetSS, hsParseHealth_(phGrid, []));

  var extra = Object.keys(tabs);
  ['bulkQueue', 'pendingArchive', 'bulkNeon', 'mirrorQueue', 'importFails', 'bulkFailed', 'inboundExport', 'outboundExport']
    .forEach(function (k) { extra = extra.concat(Object.keys(lists[k])); });
  var listed = {};
  extra.forEach(function (iso) { listed[iso] = true; });
  // Listed dates and held tabs are never dropped by the cap; the rest of the window is.
  var picked = hsPickDates_(todayIso, HISTORY_STATUS_DAYS_, extra, HISTORY_STATUS_MAX_ROWS_,
    function (iso) { return !!listed[iso]; });
  var isos = picked.isos;

  var health = hsParseHealth_(phGrid, isos);
  var phFloorIso = '';
  if (!phWhole && health.oldestAt) {
    phFloorIso = Utilities.formatDate(new Date(health.oldestAt), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }

  // A rebuilt date leaves the bulk run's failed list: a DQE outcome on record
  // that is a success and newer than the failure.
  var failedChanged = false;
  Object.keys(lists.bulkFailed).forEach(function (iso) {
    var o = health.byDate[iso] && health.byDate[iso].DQE;
    var at = Date.parse(String(lists.bulkFailed[iso] && lists.bulkFailed[iso].at || ''));
    if (o && o.status === 'success' && isFinite(at) && o.at > at) { delete lists.bulkFailed[iso]; failedChanged = true; }
  });
  if (failedChanged) hsBulkFailedWrite_(lists.bulkFailed);

  var qcd = hsQcdCalls_(targetSS, cols.QCD, floorIso);
  var ledger = hsLedgerVersions_(targetSS);
  var currentRules = (typeof BUILD_LEDGER_RULES_VERSION_ !== 'undefined') ? BUILD_LEDGER_RULES_VERSION_ : 1;
  var neon = (opts.neon === false) ? { neon: null, note: 'not checked', directActivity: null } : hsNeonCounts_(isos);
  var neonFloorIso = hsIsoShift_(todayIso, -HISTORY_STATUS_NEON_MAX_AGE_DAYS_);
  var dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  var rows = [];
  var dates = [];   // FWO-3: the same judgement, as data, for "Finish what is owed"
  var owedYou = 0, owedAuto = 0;
  isos.forEach(function (iso) {
    var has = {};
    HISTORY_STATUS_SHEETS_.forEach(function (s) { has[s[0]] = !!cols[s[0]].set[iso]; });
    var neonForDate = null;
    if (neon.neon) {
      neonForDate = {};
      HISTORY_STATUS_NEON_.forEach(function (t) { neonForDate[t] = neon.neon[t] ? neon.neon[t][iso] : null; });
    }
    var d = {
      iso: iso, past: iso < todayIso, weekday: hsWeekday_(iso), tab: !!tabs[iso], has: has,
      // A date with QCD rows outside the span that was read is unknown, not zero.
      qcdCalls: (iso in qcd.calls) ? qcd.calls[iso] : (has.QCD ? null : 0),
      qcdAnswered: (iso in qcd.answered) ? qcd.answered[iso] : (has.QCD ? null : 0),
      neon: neonForDate, neonInRetention: iso >= neonFloorIso,
      directActivity: neon.directActivity ? (neon.directActivity[iso] || 0) : null,
      ph: health.byDate[iso] || {}, phCovers: phWhole || (!!phFloorIso && iso > phFloorIso),
      lists: {
        bulkQueue: !!lists.bulkQueue[iso], pendingArchive: !!lists.pendingArchive[iso],
        bulkFailed: !!lists.bulkFailed[iso], importFail: lists.importFails[iso] || null,
        bulkNeon: lists.bulkNeon[iso] || '', mirrorQueue: !!lists.mirrorQueue[iso],
        inboundExport: !!lists.inboundExport[iso], outboundExport: !!lists.outboundExport[iso],
      },
    };
    var owed = hsOwed_(d);
    var next = hsNextAction_(d, owed, { bulkOpen: lists.bulkOpen });
    if (next.needs === 'you') owedYou++; else if (next.needs === 'auto') owedAuto++;
    var onList = owed.filter(function (c) { return c.indexOf('list:') === 0; }).map(function (c) { return c.slice(5); });
    var yes = function (b) { return b ? 'yes' : '—'; };
    var row = [iso, dayNames[d.weekday], d.tab ? 'held' : '—'];
    HISTORY_STATUS_SHEETS_.forEach(function (s) { row.push(yes(has[s[0]])); });
    HISTORY_STATUS_NEON_.forEach(function (t) {
      row.push(!neonForDate ? (neon.note === 'not configured' ? 'n/a' : '?')
        : (neonForDate[t] === null || neonForDate[t] === undefined) ? '?' : String(neonForDate[t]));
    });
    row.push(hsRulesCell_(ledger[iso], currentRules), onList.join(', '), owed.join('; '), next.needs, next.action);
    rows.push(row);
    if (owed.length) {
      dates.push({ iso: iso, tab: d.tab, owed: owed, needs: next.needs, action: next.action, route: hsFinishRoute_(d, owed) });
    }
  });

  return {
    meta: {
      published: Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'),
      neon: neon.neon ? 'checked' : ('not checked (' + (neon.note || 'unknown') + ')'),
      owedYou: owedYou, owedAuto: owedAuto, notShown: picked.dropped,
      from: isos.length ? isos[isos.length - 1] : '', to: isos.length ? isos[0] : '',
      notes: lists.notes,
    },
    rows: rows, dates: dates, owedYou: owedYou, owedAuto: owedAuto,
  };
}

/** PURE. The tab's first row: key/value pairs the dashboard reads by key. */
function hsMetaRow_(meta, source) {
  var row = ['Published', meta.published, 'Neon', meta.neon, 'Dates needing you', String(meta.owedYou),
    'Clearing on their own', String(meta.owedAuto), 'Dates not shown', String(meta.notShown),
    'Format', String(HISTORY_STATUS_FORMAT_), 'By', String(source || ''),
    'Not read', (meta.notes || []).join(' | ')];
  while (row.length < HISTORY_STATUS_HEADERS_.length) row.push('');
  return row;
}

/**
 * HST-1: rewrite the `History Status` tab. Row 1 = meta pairs, row 2 =
 * headers, row 3+ = one date per row, newest first. Every cell is plain text
 * (a date-shaped string coerces otherwise) and the grid is trimmed to what it
 * holds (#62: the allocated grid counts against the workbook's cell cap).
 */
function historyStatusPublish_(targetSS, source, opts) {
  targetSS = targetSS || SpreadsheetApp.openById(getTargetSsId_());
  var built = historyStatusBuild_(targetSS, opts);
  var width = HISTORY_STATUS_HEADERS_.length;
  var grid = [hsMetaRow_(built.meta, source), HISTORY_STATUS_HEADERS_.slice()].concat(built.rows);
  var sh = targetSS.getSheetByName(HISTORY_STATUS_SHEET_) || targetSS.insertSheet(HISTORY_STATUS_SHEET_);
  if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
  if (sh.getMaxRows() < grid.length) sh.insertRowsAfter(sh.getMaxRows(), grid.length - sh.getMaxRows());
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).clearContent();
  var range = sh.getRange(1, 1, grid.length, width);
  range.setNumberFormat('@');
  range.setValues(grid);
  if (sh.getMaxRows() > grid.length) sh.deleteRows(grid.length + 1, sh.getMaxRows() - grid.length);
  if (sh.getMaxColumns() > width) sh.deleteColumns(width + 1, sh.getMaxColumns() - width);
  try { sh.setFrozenRows(2); } catch (fe) { /* cosmetic */ }
  return built;
}

/**
 * The callers' entry: publish, never throw. Returns the build or null. Every
 * caller is a path that must not fail because a status view could not be
 * written (the daily import, the prune, the bulk close).
 */
function historyStatusPublishSafe_(source, targetSS, opts) {
  try {
    return historyStatusPublish_(targetSS || null, source, opts);
  } catch (e) {
    console.warn('historyStatusPublishSafe_ (' + source + '): the History Status tab was not refreshed: '
      + (e && e.message ? e.message : e));
    return null;
  }
}

/**
 * CDR Tools -> "Refresh History Status" (also editor-runnable). Takes the
 * script lock: every other publisher already runs under it, and two publishes
 * rewriting the tab at once would leave it half of each.
 */
function refreshHistoryStatus() {
  var say = function (title, msg) {
    console.log('refreshHistoryStatus: ' + title + ' -- ' + msg.replace(/\n/g, ' '));
    try { SpreadsheetApp.getUi().alert(title, msg, SpreadsheetApp.getUi().ButtonSet.OK); }
    catch (uiErr) { /* editor run: the log line above is the result */ }
  };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    say('⚠️ Busy', 'An import, a bulk run or the Neon copy is running. It refreshes the tab itself when it ends; try again after it.');
    return null;
  }
  var built;
  try { built = historyStatusPublish_(null, 'menu'); }
  catch (e) { say('❌ History Status was not refreshed', String(e && e.message ? e.message : e)); return null; }
  finally { lock.releaseLock(); }
  var msg = built.owedYou
    ? built.owedYou + ' date(s) need you — open the "' + HISTORY_STATUS_SHEET_ + '" tab in the CDR Report workbook; '
      + 'the Next action column says what to run. CDR Tools → "Finish what is owed…" does what it can of them by itself.'
    : 'No date is waiting on you.';
  if (built.owedAuto) msg += '\n' + built.owedAuto + ' date(s) are clearing on their own.';
  msg += '\nNeon: ' + built.meta.neon + '.';
  if (built.meta.notes.length) msg += '\nNot read: ' + built.meta.notes.join('; ');
  say('History Status refreshed', msg);
  return built;
}
