/**
 * runLedger.js -- RLG-1 (broad-scan cycle 262, Expansion H3 / G3): a record of
 * the runs nothing else records.
 *
 * A one-time repair (the dial-in hand-over repair, #104; the per-call agent
 * name rewrite, #72; the QCD violation-flag repair, #73; the direct-call
 * rebuild of the held dates, #90; the sheet repairs) is run by hand from the
 * editor or a menu, once after a push -- and afterwards nothing says whether
 * it ran, when, or how it ended. Each project keeps its own Script Properties,
 * which the dashboard cannot read, so the Health page could not answer "is
 * #104 done?" at all.
 *
 * This file appends one row per run to the `Run Ledger` tab of the CDR Report
 * workbook -- the one store all three projects can reach, the Build Ledger's
 * pattern. The dashboard's Health page reads it (`run-ledger`, `finish-owed`;
 * Operator State #107). Append-only and best-effort: a ledger write never
 * fails the run it records, and nothing reads the tab back to decide a write.
 *
 * Columns: Ran At (ISO, UTC) | Project | Tool | Outcome | Rows | Notes | Build
 * Stamp. Outcome is one of RUN_LEDGER_OUTCOMES_; the dashboard treats FAILED,
 * partial and STOPPED as needing a person. Notes carry counts and dates only --
 * never a caller's number or hash: runLedgerSummary_ copies numbers and
 * booleans from a result and nothing else, and every note passes through
 * runLedgerSafeText_, which blanks anything shaped like a hash or a long
 * number (an error message can quote the SQL that failed).
 *
 * BYTE-IDENTICAL in apps-script/cdr-import/ and apps-script/cdr-report/ (two
 * projects, two global scopes; tests/unit/run-ledger.test.js fails on drift).
 * The one thing that differs -- which project this is and how it reaches the
 * CDR Report workbook -- is each project's own runLedgerHome_() (cdr-import:
 * autoImport.js, by id; cdr-report: sheetRepairs.js, the workbook it is bound
 * to), returning { project, ss }.
 */

var RUN_LEDGER_SHEET_ = 'Run Ledger';
var RUN_LEDGER_HEADERS_ = ['Ran At', 'Project', 'Tool', 'Outcome', 'Rows', 'Notes', 'Build Stamp'];
var RUN_LEDGER_OUTCOMES_ = ['ok', 'partial', 'no-op', 'FAILED', 'started', 'done', 'stopped', 'STOPPED'];
var RUN_LEDGER_NOTES_MAX_ = 480;
var RUN_LEDGER_MAX_ROWS_ = 2000;    // data rows kept; the oldest RUN_LEDGER_TRIM_ go when it is passed
var RUN_LEDGER_TRIM_ = 200;

/**
 * PURE. A short summary of a tool's result for the Notes column: the numbers
 * and booleans at its top level (`key=value`), or the text of a string result.
 * Nothing else is copied, so a result that carries names or ids cannot leak
 * them into the tab.
 */
function runLedgerSummary_(out) {
  if (out === null || out === undefined) return '';
  if (typeof out === 'string') return out.slice(0, RUN_LEDGER_NOTES_MAX_);
  if (typeof out === 'number' || typeof out === 'boolean') return String(out);
  if (typeof out !== 'object') return '';
  var parts = [];
  Object.keys(out).forEach(function (k) {
    var v = out[k];
    if (typeof v === 'number' && isFinite(v)) parts.push(k + '=' + v);
    else if (typeof v === 'boolean') parts.push(k + '=' + v);
    else if (Array.isArray(v)) parts.push(k + '=' + v.length + ' item(s)');
  });
  return parts.join(', ').slice(0, RUN_LEDGER_NOTES_MAX_);
}

/**
 * PURE. Text made safe for a shared tab: a 64-hex run reads `<hash>` and any
 * run of 7+ digits (a phone number, a call id) reads `<number>`. ISO dates and
 * counts pass through.
 */
function runLedgerSafeText_(text) {
  var dates = [];
  return String(text === null || text === undefined ? '' : text)
    .replace(/[0-9a-fA-F]{64}/g, '<hash>')
    // ISO dates step aside first, so "2026-12-01..2026-12-05" is not read as one long number.
    .replace(/\d{4}-\d{2}-\d{2}/g, function (m) { dates.push(m); return '\u0001'; })
    .replace(/\+?\d[\d\s().-]{5,}\d/g, function (m) { return m.replace(/\D/g, '').length >= 7 ? '<number>' : m; })
    .replace(/\u0001/g, function () { return dates.shift(); })
    .replace(/\s+/g, ' ')
    .slice(0, RUN_LEDGER_NOTES_MAX_);
}

/** PURE. The outcome a result implies: nothing returned = no-op, stopped at its budget = partial, else ok. */
function runLedgerOutcomeOf_(out) {
  if (out === null || out === undefined) return 'no-op';
  if (typeof out === 'object' && (out.stoppedAtBudget === true || out.partial === true || out.unreachable === true)) return 'partial';
  return 'ok';
}

/**
 * Append one row. `ss` is the CDR Report workbook. Returns true when written;
 * never throws. Every cell is plain text (an ISO timestamp would otherwise
 * coerce to a Date -- the F-3 class), the tab is created on first use and kept
 * to its own columns (#62).
 */
function runLedgerAppend_(ss, project, tool, outcome, rows, notes) {
  try {
    if (!ss || !tool) return false;
    var width = RUN_LEDGER_HEADERS_.length;
    var sheet = ss.getSheetByName(RUN_LEDGER_SHEET_);
    if (!sheet) {
      sheet = ss.insertSheet(RUN_LEDGER_SHEET_);
      var extra = sheet.getMaxColumns() - width;
      if (extra > 0) sheet.deleteColumns(width + 1, extra);
      var head = sheet.getRange(1, 1, 1, width);
      head.setNumberFormat('@');
      head.setValues([RUN_LEDGER_HEADERS_]);
    }
    if (sheet.getMaxColumns() < width) sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
    var last = sheet.getLastRow();
    if (last - 1 >= RUN_LEDGER_MAX_ROWS_ + RUN_LEDGER_TRIM_) {
      sheet.deleteRows(2, RUN_LEDGER_TRIM_);
      last = sheet.getLastRow();
    }
    var row = last + 1;
    if (row > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 100);
    var range = sheet.getRange(row, 1, 1, width);
    range.setNumberFormat('@');
    range.setValues([[
      new Date().toISOString(), String(project || ''), String(tool),
      RUN_LEDGER_OUTCOMES_.indexOf(outcome) === -1 ? 'ok' : outcome,
      (rows === null || rows === undefined || rows === '') ? '' : String(rows),
      runLedgerSafeText_(notes),
      (typeof PROJECT_BUILD_STAMP_ !== 'undefined') ? String(PROJECT_BUILD_STAMP_) : '',
    ]]);
    return true;
  } catch (e) {
    try { Logger.log('runLedgerAppend_ failed (non-fatal): %s', e); } catch (e2) { /* nothing to do */ }
    return false;
  }
}

/** Record a run from this project (its runLedgerHome_ says which project and which workbook). Never throws. */
function runLedgerRecord_(tool, outcome, rows, notes) {
  var home = null;
  try { home = runLedgerHome_(); } catch (e) { home = null; }
  if (!home || !home.ss) return false;
  return runLedgerAppend_(home.ss, home.project, tool, outcome, rows, notes);
}

/**
 * Run `fn` and record how it ended under `tool`: its result's outcome and
 * summary, or FAILED with the error's message (which is then re-thrown, so the
 * caller sees exactly what it saw before). The entry points of the one-time
 * repairs wrap their APPLY path in this -- never a preview.
 */
function runLedgered_(tool, fn) {
  var out;
  try {
    out = fn();
  } catch (e) {
    runLedgerRecord_(tool, 'FAILED', '', (e && e.message) ? e.message : String(e));
    throw e;
  }
  var rows = (out && typeof out === 'object' && typeof out.rows === 'number') ? out.rows : '';
  runLedgerRecord_(tool, runLedgerOutcomeOf_(out), rows, runLedgerSummary_(out));
  return out;
}
