/**
 * Neon coverage check (R7 / G-2) — per-date sheet-vs-Neon reconciliation.
 *
 * The existing mirror-health lines compare only MAX(call_date) (sheet vs
 * Neon), so an INTERIOR gap — a date whose mirror write failed and was never
 * retried, or a count drift left by a partial write — is invisible until a
 * reader trips over it. This check walks a WINDOW (default 30 days ending
 * yesterday) and, for every mirrored table with a sheet primary, compares
 * per-date row counts:
 *
 *   dqe_history          ← 'DQE Historical Data'    (date col 2, INV-10)
 *   qcd_history          ← 'QCD Historical Data'    (date col 3, INV-50)
 *   call_history_dept    ← 'CDR Historical Data'    (date col 3, INV-52)
 *   direct_call_history  ← 'Direct Call History'    (date col 2)
 *
 * plus the two NO-SHEET-PRIMARY per-call tables, `inbound_calls` and
 * `outbound_calls` (the export tab is a copy, not a source; outbound has no
 * export at all): for each the check flags ZERO-ROW WEEKDAYS inside the
 * window — holiday-aware (COMPANY_HOLIDAYS) and floored at that table's own
 * capture start (MIN(call_date)), since dates before its capture went live
 * are expected-empty. An outbound_calls table that doesn't exist yet
 * (cdr-import not deployed with the Option B capture) is a clean SKIP, not
 * a probe error (`ncMissingTableError_`).
 *
 * Findings are classified per table:
 *   missing-in-neon  sheet has rows for the date, Neon has none
 *                    → the mirror never landed; run the table's backfill or
 *                      force re-import the date.
 *   count-mismatch   both sides have rows but the counts differ
 *                    → partial/stale mirror; re-import (authoritative
 *                      per-date replace, IMP-5) or run the upsert backfill.
 *   extra-in-neon    Neon has rows for a date the sheet doesn't
 *                    → phantom rows (pre-IMP-5 leftovers); force re-import
 *                      the date so the authoritative delete clears them.
 *
 * READ-ONLY + best-effort: never writes to Neon or the sheets; each table is
 * independently try/caught; the outcome is emailed to the admins and stored
 * OPS-8 prefix-coded in NEON_COVERAGE_LAST / NEON_COVERAGE_LAST_RESULT
 * (surfaced as the Health page's "Neon coverage — last check" row).
 *
 * Run `runNeonCoverageCheck()` from the dashboard editor as an admin
 * (assertAdmin_-gated, the SmokeCheck.gs pattern). Tunable Script Property:
 * NEON_COVERAGE_DAYS (default 30; window ends yesterday).
 *
 * JDBC discipline: every Neon read is ONE json_agg round-trip per table
 * (never per-row rs.getXXX iteration — the 0403b2c lesson).
 */

var NEON_COVERAGE_DEFAULT_DAYS = 30;
var NEON_COVERAGE_MAX_EMAIL_LINES = 40;   // cap the per-finding detail in the email

// Table ↔ sheet registry. dateCol is 1-indexed on the sheet. `sourceFn`
// (B-2) names the read-source getter for tables whose SHEET can be trimmed
// once the dashboard reads Neon: with that source = 'neon', a date present
// in Neon but absent from the sheet is the RETIREMENT end state, not a
// phantom -- reported informationally instead of as a GAPS finding.
var NEON_COVERAGE_TABLES_ = [
  { table: 'dqe_history',         sheet: 'DQE Historical Data',   dateCol: 2,
    sourceFn: 'getDqeReadSource_',
    fix: 'force re-import the date, or backfillDQEHistoryUpsert() (cdr-report)' },
  { table: 'qcd_history',         sheet: 'QCD Historical Data',   dateCol: 3,
    sourceFn: 'getQcdReadSource_',
    fix: 'force re-import the date (QCD mirror is authoritative per-date)' },
  { table: 'call_history_dept',   sheet: 'CDR Historical Data',   dateCol: 3,
    fix: 'force re-import the date, or backfillCDRHistory (cdr-report)' },
  { table: 'direct_call_history', sheet: 'Direct Call History',   dateCol: 2,
    fix: 'force re-import the date, or backfillDirectCallToNeon() (cdr-import)' },
];

/**
 * PURE (B-2, tests/unit/neon-coverage.test.js). Under a 'neon' read source
 * the sheet is allowed to be trimmed, so extra-in-neon dates are moved to an
 * informational `sheetTrimmed` list (NOT counted as findings); any other
 * source keeps them as real phantom findings. missing-in-neon and
 * count-mismatch stay findings in BOTH modes: rows still on the sheet must
 * be mirrored regardless of which source serves reads.
 */
function ncReclassifyTrimmed_(cmp, source) {
  if (String(source || '') === 'neon' && cmp && cmp.extraInNeon && cmp.extraInNeon.length) {
    cmp.sheetTrimmed = cmp.extraInNeon;
    cmp.extraInNeon = [];
  }
  return cmp;
}

/**
 * Admin/editor entry point. Returns the full result object (also emailed).
 * `opts.days` (R36) overrides the NEON_COVERAGE_DAYS window for ONE run --
 * the editor's Run picker cannot pass arguments and the dashboard's
 * property store is past the settings page's 50-row display cap (Operator
 * State #53), so the wrappers below exist for the two windows an operator
 * actually reaches for.
 */
function runNeonCoverageCheck(opts) {
  assertAdmin_();
  var t0 = Date.now();
  var props = PropertiesService.getScriptProperties();
  var days = parseInt(opts && opts.days != null ? opts.days : props.getProperty('NEON_COVERAGE_DAYS'), 10);
  if (!isFinite(days) || days < 1 || days > 366) days = NEON_COVERAGE_DEFAULT_DAYS;

  // Window: `days` days ending YESTERDAY (today's import may not have run).
  var end = new Date(); end.setDate(end.getDate() - 1);
  var start = new Date(end.getTime()); start.setDate(start.getDate() - (days - 1));
  var fromIso = Utilities.formatDate(start, TZ, 'yyyy-MM-dd');
  var toIso = Utilities.formatDate(end, TZ, 'yyyy-MM-dd');

  var out = { from: fromIso, to: toIso, tables: [], inbound: null, findings: 0, errors: [] };
  var conn = null;
  try {
    conn = getDashboardNeonConn_();
    if (!conn) {
      var msg = 'skipped (Neon unreachable/unconfigured)';
      ncRecord_(msg);
      return { error: msg, from: fromIso, to: toIso };
    }
    var ss = openSpreadsheet_();

    for (var i = 0; i < NEON_COVERAGE_TABLES_.length; i++) {
      var spec = NEON_COVERAGE_TABLES_[i];
      try {
        var sheetCounts = ncSheetDateCounts_(ss, spec.sheet, spec.dateCol, fromIso, toIso);
        if (sheetCounts == null) {
          // OD-1 (broad-scan 2026-09-17): a missing sheet is NOT a clean table
          // -- the check silently stopped covering it and the summary still
          // read "ok clean" (a renamed tab, or a SPREADSHEET_ID copy without
          // it). Count it as a probe error so the outcome leads FAILED-PROBE,
          // the way SheetCoverage counts the same case as a finding.
          out.tables.push({ table: spec.table, sheet: spec.sheet, skipped: 'sheet missing' });
          out.errors.push(spec.table + ': sheet "' + spec.sheet + '" is missing -- table NOT checked');
          continue;
        }
        var neonCounts = ncNeonDateCounts_(conn, spec.table, fromIso, toIso);
        var cmp = ncCompareCoverage_(sheetCounts, neonCounts);
        cmp.table = spec.table; cmp.sheet = spec.sheet; cmp.fix = spec.fix;
        // B-2: resolve the table's read source and reclassify trimmed dates.
        // Explicit dispatch (not this[name]) -- `this` is unreliable across
        // the Apps Script global and the test vm.
        var src = 'sheet';
        if (spec.sourceFn === 'getDqeReadSource_' && typeof getDqeReadSource_ === 'function') {
          src = getDqeReadSource_();
        } else if (spec.sourceFn === 'getQcdReadSource_' && typeof getQcdReadSource_ === 'function') {
          src = getQcdReadSource_();
        }
        cmp.readSource = src;
        // OD-6: an unparsed date cell is a finding of its own -- the row
        // exists but no reader can key it, so it must not read as a Neon
        // phantom. Named here and in the summary so the remedy is the
        // date-normalize repair, not a force re-import.
        cmp.unparsedSheetCells = sheetCounts._unparsed || 0;
        if (cmp.unparsedSheetCells) {
          out.errors.push(spec.table + ': ' + cmp.unparsedSheetCells + ' unparsed date cell(s) in "'
            + spec.sheet + '" -- not counted; run previewHistoricalDateColumns() (Operator State #61)');
        }
        ncReclassifyTrimmed_(cmp, src);
        out.findings += cmp.missingInNeon.length + cmp.countMismatch.length + cmp.extraInNeon.length;
        out.tables.push(cmp);
      } catch (te) {
        var tmsg = spec.table + ': ' + (te && te.message ? te.message : te);
        out.errors.push(tmsg);
        Logger.log('runNeonCoverageCheck table failed — ' + tmsg);
      }
    }

    // No-sheet-primary per-call tables: zero-row weekday check. Each entry
    // is independently try/caught; a table that doesn't exist yet (the
    // outbound capture not deployed) is a clean skip, not a probe error.
    var noSheetSpecs = [
      { table: 'inbound_calls',
        fix: 'force re-import the date (heals within the ~14-day Call_Legs retention; older days are unrecoverable — IMP-11)' },
      { table: 'outbound_calls',
        fix: 'force re-import the date or run backfillOutboundCalls (cdr-import; same ~14-day Call_Legs ceiling — IMP-11)' },
    ];
    out.noSheet = [];
    for (var n = 0; n < noSheetSpecs.length; n++) {
      var nspec = noSheetSpecs[n];
      try {
        var counts = ncNeonDateCounts_(conn, nspec.table, fromIso, toIso);
        var floorIso = ncNeonMinDate_(conn, nspec.table);
        var missing = ncExpectedWeekdayGaps_(fromIso, toIso, counts, floorIso, function (iso) {
          return (typeof isCompanyHoliday_ === 'function') ? isCompanyHoliday_(iso) : false;
        });
        out.noSheet.push({ table: nspec.table, captureStart: floorIso,
          zeroRowWeekdays: missing, fix: nspec.fix });
        out.findings += missing.length;
      } catch (ie) {
        var imsg = nspec.table + ': ' + (ie && ie.message ? ie.message : ie);
        if (ncMissingTableError_(imsg)) {
          out.noSheet.push({ table: nspec.table, skipped: 'table not created yet (capture not deployed)' });
          Logger.log('runNeonCoverageCheck: ' + nspec.table + ' not created yet — skipped.');
        } else {
          out.errors.push(imsg);
          Logger.log('runNeonCoverageCheck no-sheet table failed — ' + imsg);
        }
      }
    }
    // Back-compat alias (pre-outbound shape): out.inbound = the inbound entry.
    out.inbound = out.noSheet[0] || null;

    out.ms = Date.now() - t0;
    var summary = out.findings
      ? ('GAPS ' + out.findings + ' finding(s) over ' + fromIso + '..' + toIso
         + (out.errors.length ? (' (+' + out.errors.length + ' probe error(s))') : '') + ' | ' + out.ms + 'ms')
      : ((out.errors.length ? ('FAILED-PROBE ' + out.errors.length + ' table probe error(s)')
                            : 'ok clean') + ' over ' + fromIso + '..' + toIso + ' | ' + out.ms + 'ms');
    // O-6: the stored result names the CLOCK-BOUND dates themselves, so they
    // survive an email truncation and are readable from the Health page.
    summary += ncClockBoundSuffix_(out.noSheet);
    ncRecord_(summary);
    ncEmailResult_(out, summary);
    Logger.log('runNeonCoverageCheck: ' + summary);
    return out;
  } catch (e) {
    var fmsg = 'FAILED: ' + (e && e.message ? e.message : e);
    ncRecord_(fmsg);
    Logger.log('runNeonCoverageCheck failed: ' + fmsg);
    return { error: fmsg, from: fromIso, to: toIso };
  } finally {
    if (conn) { try { conn.close(); } catch (ce) {} }
  }
}

// ── Pure helpers (unit-tested, tests/unit/neon-coverage.test.js) ────────

/**
 * Tolerant display-value → ISO date. Handles 'YYYY-MM-DD' and 'M/D/YYYY'
 * (the two shapes the historical sheets render); anything else → null.
 * The F-3/F-10 rule: writer-side date comparisons go through ISO-normalized
 * DISPLAY values, never String(getValues()).
 */
/**
 * PURE. True when a probe error means the TABLE ISN'T CREATED YET (Postgres
 * undefined_table, surfaced through JDBC as 'relation "x" does not exist')
 * — a clean skip for the no-sheet-primary tables whose capture may not be
 * deployed yet, as opposed to a real probe failure worth alarming on.
 */
function ncMissingTableError_(msg) {
  // O-5: anchored to the undefined_table shape ONLY. The old `|does not
  // exist` alternative also matched `column "x" does not exist` (schema
  // drift) and read it as a clean "not created yet" skip.
  return /relation "[^"]*" does not exist/i.test(String(msg || ''));
}

// OD-6 (broad-scan 2026-09-17): ONE date resolver with the readers.
// Delegates to `Data.gs::rowDateIso_` (Date / serial / the text renders),
// so a cell the readers accept is a cell the coverage check counts -- the
// old two-shape parser returned null on anything else and the date then
// surfaced as "extra-in-neon: phantom rows -- force re-import", the wrong
// remedy for a cell that merely needs the date-normalize repair.
function ncCellDateIso_(s, tz) {
  if (s == null || s === '') return null;
  if (typeof rowDateIso_ === 'function') return rowDateIso_(s, tz || TZ) || null;
  // Data.gs not in scope (a selective-load suite): the two sheet renders only,
  // the pre-OD-6 behaviour. Production always has rowDateIso_.
  var str = String(s).trim();
  if (!str) return null;
  var m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return str;
  m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
  return null;
}

/**
 * Pure per-date comparison. Both args are { iso: rowCount } maps limited to
 * the window. Returns sorted finding lists (oldest first).
 */
function ncCompareCoverage_(sheetCounts, neonCounts) {
  var missingInNeon = [], countMismatch = [], extraInNeon = [];
  var dates = {};
  Object.keys(sheetCounts || {}).forEach(function (d) { dates[d] = true; });
  Object.keys(neonCounts || {}).forEach(function (d) { dates[d] = true; });
  Object.keys(dates).sort().forEach(function (d) {
    var s = Number((sheetCounts || {})[d]) || 0;
    var n = Number((neonCounts || {})[d]) || 0;
    if (s > 0 && n === 0)      missingInNeon.push({ date: d, sheetRows: s });
    else if (s === 0 && n > 0) extraInNeon.push({ date: d, neonRows: n });
    else if (s > 0 && n > 0 && s !== n) countMismatch.push({ date: d, sheetRows: s, neonRows: n });
  });
  return { missingInNeon: missingInNeon, countMismatch: countMismatch, extraInNeon: extraInNeon };
}

/**
 * Pure: weekdays (Mon–Fri) in [fromIso..toIso] that have ZERO rows in
 * `counts`, skipping company holidays (holidayFn) and days before
 * `floorIso` (capture start; null floor = no rows at all → every eligible
 * weekday is a gap, which correctly reads as "capture never ran").
 */
function ncExpectedWeekdayGaps_(fromIso, toIso, counts, floorIso, holidayFn) {
  var out = [];
  var fp = String(fromIso || '').split('-');
  var tp = String(toIso || '').split('-');
  if (fp.length !== 3 || tp.length !== 3) return out;
  var cur = new Date(+fp[0], +fp[1] - 1, +fp[2], 12);
  var end = new Date(+tp[0], +tp[1] - 1, +tp[2], 12);
  var guard = 0;
  while (cur <= end && guard++ < 400) {
    var dow = cur.getDay();
    var iso = cur.getFullYear() + '-' + ('0' + (cur.getMonth() + 1)).slice(-2)
            + '-' + ('0' + cur.getDate()).slice(-2);
    var eligible = dow >= 1 && dow <= 5
      && (!floorIso || iso >= floorIso)
      && !(holidayFn && holidayFn(iso));
    if (eligible && !((counts || {})[iso] > 0)) out.push(iso);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

// ── Data reads ──────────────────────────────────────────────────────────

/**
 * Per-date row counts from a historical sheet's date column, limited to the
 * window. Reads the ONE column as display values (INV-02/F-3 discipline —
 * date cells coerce; ISO-normalize the display string). Returns null when
 * the sheet is missing (caller reports 'skipped').
 */
function ncSheetDateCounts_(ss, sheetName, dateCol, fromIso, toIso) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return null;
  var lastRow = sheet.getLastRow();
  var counts = {};
  var unparsed = 0;
  // OD-6: DISPLAY values through the readers' resolver (ncCellDateIso_ ->
  // rowDateIso_), keyed in the SPREADSHEET's TZ, so every render the readers
  // accept is a render this check counts; a cell NO reader can key is tallied
  // (non-enumerable, so the counts map stays a map) and reported as its own
  // finding instead of surfacing as a Neon phantom.
  var tz = (typeof ss.getSpreadsheetTimeZone === 'function') ? ss.getSpreadsheetTimeZone() : TZ;
  if (lastRow >= 2) {
    var vals = sheet.getRange(2, dateCol, lastRow - 1, 1).getDisplayValues();
    for (var i = 0; i < vals.length; i++) {
      var v = vals[i][0];
      if (v === '' || v === null || v === undefined || !String(v).trim()) continue;
      var iso = ncCellDateIso_(v, tz);
      if (!iso) { unparsed++; continue; }
      if (iso >= fromIso && iso <= toIso) counts[iso] = (counts[iso] || 0) + 1;
    }
  }
  Object.defineProperty(counts, '_unparsed', { value: unparsed, enumerable: false });
  return counts;
}

/** Per-date row counts from a Neon table over the window — one json_agg fetch. */
function ncNeonDateCounts_(conn, table, fromIso, toIso) {
  var sql = "SELECT COALESCE(json_agg(t), '[]')::text AS j FROM ("
          + 'SELECT call_date::text AS d, COUNT(*) AS n FROM ' + table
          + ' WHERE call_date BETWEEN ?::date AND ?::date GROUP BY 1) t';
  var stmt = conn.prepareStatement(sql);
  stmt.setString(1, fromIso);
  stmt.setString(2, toIso);
  var rs = stmt.executeQuery();
  var json = rs.next() ? rs.getString('j') : '[]';
  rs.close(); stmt.close();
  if (typeof neonNoteEgress_ === 'function') neonNoteEgress_(json ? json.length : 0, 'coverage');   // OD-3
  var counts = {};
  (JSON.parse(json || '[]') || []).forEach(function (r) {
    if (r && r.d) counts[String(r.d).trim()] = Number(r.n) || 0;
  });
  return counts;
}

/** MIN(call_date) for a table as ISO, or null (empty table / no capture). */
function ncNeonMinDate_(conn, table) {
  var stmt = conn.createStatement();
  var rs = stmt.executeQuery('SELECT MIN(call_date)::text AS d FROM ' + table);
  var d = rs.next() ? rs.getString('d') : null;
  rs.close(); stmt.close();
  return d ? String(d).trim() : null;
}

// ── E1: the Call_Legs retention horizon ─────────────────────────────────
//
// Three operator deadlines all hang off the same ~14-day Call_Legs_* prune
// (Operator State #40 queue-split backfill, #43 the prune itself, and the
// inbound/outbound backfills after any Neon outage), and each lived only as
// a note an operator had to remember. These helpers turn them into Health
// rows: which day-sheets still EXIST (recoverability ground truth -- derived
// from the workbook, never assumed from a constant) and which of those dates
// the two no-sheet-primary tables are missing (the dates that become
// PERMANENTLY unrecoverable when their sheet prunes).

// Mirror of cdr-import's DeleteOldSheets.js::RETENTION_CUTOFF_DAYS -- the
// INV-06-style cross-project sync obligation. Used ONLY to phrase the
// deadline ("~last day"); whether a date is recoverable NOW is read from
// which sheets actually survive, so a drifted copy mis-dates the warning by
// a few days but can never call a pruned date recoverable.
var NC_RETENTION_DAYS_ = 14;

/**
 * BRS-8: the surviving Call_Legs dates, read from the workbook that HOLDS the
 * tabs. That is the CDR Import workbook (`CDR_IMPORT_SS_ID`, Operator State
 * #95 -- the same id the callback worklist uses), NOT the CDR Report workbook
 * this project opens with openSpreadsheet_(): the Health page's two retention
 * rows read the wrong one, found no tabs there, and said "no Call_Legs_*
 * sheets found" / "no surviving Call_Legs sheets to check" -- a muted row for
 * a check that had looked at nothing.
 *
 * Returns { state, dates, error }:
 *   'ok'       -- the workbook was read; `dates` is the sorted ISO list (it
 *                 may be empty: a new install, or the prune removed them all);
 *   'unset'    -- CDR_IMPORT_SS_ID is not set, so nothing was read;
 *   'unopened' -- it is set but the workbook could not be opened or listed.
 * Never "no sheets" for a workbook that was not read. Memoized per execution
 * (the two Health rows ask the same question; opening a second workbook is
 * the cost).
 */
var NC_LEGS_HORIZON_MEMO_ = null;
function ncCallLegsHorizon_() {
  if (NC_LEGS_HORIZON_MEMO_) return NC_LEGS_HORIZON_MEMO_;
  var out = { state: 'ok', dates: [], error: '' };
  var id = '';
  try { id = String(PropertiesService.getScriptProperties().getProperty('CDR_IMPORT_SS_ID') || '').trim(); } catch (e) { id = ''; }
  if (!id) {
    out.state = 'unset';
  } else {
    try {
      var sheets = SpreadsheetApp.openById(id).getSheets();
      for (var i = 0; i < sheets.length; i++) {
        var m = /^Call_Legs_(\d{4}-\d{2}-\d{2})/.exec(sheets[i].getName());
        if (m) out.dates.push(m[1]);
      }
      out.dates.sort();
    } catch (e2) {
      out.state = 'unopened';
      out.dates = [];
      out.error = String(e2 && e2.message ? e2.message : e2).slice(0, 200);
    }
  }
  NC_LEGS_HORIZON_MEMO_ = out;
  return out;
}

/**
 * Which SURVIVING dates each per-call table is missing. For every weekday in
 * the surviving span with zero rows (holiday-aware, NO capture-start floor --
 * a pre-capture surviving date is exactly the "backfill it while you still
 * can" case, Operator State #40's deploy-day step), the date is at risk with
 * an approximate last-recoverable day of date + NC_RETENTION_DAYS_. A missing
 * table reports {missingTable:true} (deploy-ahead-of-capture reads as such,
 * the ncMissingTableError_ discipline), never a throw.
 */
function ncRetentionRisk_(conn, survivingDates, holidayFn) {
  var out = { tables: [] };
  if (!survivingDates || !survivingDates.length) return out;
  var fromIso = survivingDates[0];
  var toIso = survivingDates[survivingDates.length - 1];
  var survive = {};
  survivingDates.forEach(function (d) { survive[d] = true; });
  ['inbound_calls', 'outbound_calls'].forEach(function (table) {
    var entry = { table: table, atRisk: [] };
    try {
      var counts = ncNeonDateCounts_(conn, table, fromIso, toIso);
      var gaps = ncExpectedWeekdayGaps_(fromIso, toIso, counts, null, holidayFn);
      gaps.forEach(function (iso) {
        if (!survive[iso]) return;   // no sheet left -> not "at risk", already gone
        var p = iso.split('-');
        var last = new Date(+p[0], +p[1] - 1, +p[2], 12);
        last.setDate(last.getDate() + NC_RETENTION_DAYS_);
        entry.atRisk.push({ date: iso,
          lastDay: last.getFullYear() + '-' + ('0' + (last.getMonth() + 1)).slice(-2)
                 + '-' + ('0' + last.getDate()).slice(-2) });
      });
    } catch (e) {
      entry.missingTable = ncMissingTableError_(e && e.message ? e.message : String(e));
      entry.error = entry.missingTable ? null : String(e && e.message || e);
    }
    out.tables.push(entry);
  });
  return out;
}

// ── G3 (cycle 261 E1): the per-call completeness LEDGER ─────────────────
//
// The coverage check above compares each table with its own sheet (or flags
// its own zero-row weekdays); nothing lines the per-call stores up against
// EACH OTHER. F1 (PCC-1) was that shape: the day's inbound / outbound rows
// landed while `direct_calls` had none, and no signal said so. This walks the
// window per WORKDAY and names the stores with zero rows, each floored at its
// own capture start (MIN(call_date); an empty store is "not captured yet",
// never a gap). Company holidays are skipped.
var NC_PERCALL_STORES_ = ['inbound_calls', 'outbound_calls', 'direct_calls', 'direct_call_history'];

/**
 * Read the ledger over [fromIso, toIso] on `conn`. Returns
 * { stores: [{ table, floor?, empty?, missingTable?, error? }],
 *   dates:  [{ date, missing: [table], present: [table] }] } -- one entry per
 * workday on which at least one captured store has no rows, oldest first.
 */
function ncPerCallLedger_(conn, fromIso, toIso, holidayFn) {
  var out = { stores: [], dates: [] };
  var gapsBy = {}, floorOf = {};
  NC_PERCALL_STORES_.forEach(function (table) {
    var e = { table: table };
    try {
      var floor = ncNeonMinDate_(conn, table);
      if (!floor) { e.empty = true; out.stores.push(e); return; }
      e.floor = floor;
      floorOf[table] = floor;
      var counts = ncNeonDateCounts_(conn, table, fromIso, toIso);
      ncExpectedWeekdayGaps_(fromIso, toIso, counts, floor, holidayFn).forEach(function (d) {
        (gapsBy[d] = gapsBy[d] || []).push(table);
      });
    } catch (err) {
      var msg = String(err && err.message || err);
      e.missingTable = ncMissingTableError_(msg);
      if (!e.missingTable) e.error = msg;
    }
    out.stores.push(e);
  });
  Object.keys(gapsBy).sort().forEach(function (d) {
    var missing = gapsBy[d];
    var present = Object.keys(floorOf).filter(function (t) { return floorOf[t] <= d && missing.indexOf(t) === -1; });
    out.dates.push({ date: d, missing: missing, present: present });
  });
  return out;
}

/** PURE (G3). The Health row for a ledger: { status, value, hint }. */
function ncPerCallLedgerRow_(ledger, fromIso, toIso) {
  var stores = (ledger && ledger.stores) || [];
  var errors = stores.filter(function (s) { return s.error; }).map(function (s) { return s.table + ': ' + s.error; });
  var notYet = stores.filter(function (s) { return s.empty || s.missingTable; }).map(function (s) { return s.table; });
  var checked = stores.filter(function (s) { return s.floor; }).map(function (s) { return s.table; });
  var dates = ((ledger && ledger.dates) || []).slice().reverse();   // newest first
  var tail = (notYet.length ? ' Not captured yet: ' + notYet.join(', ') + '.' : '')
    + (errors.length ? ' Could not check: ' + errors.join('; ') + '.' : '');
  var fix = 'Per store: direct_calls -- rebuildDirectCallHeldDates() or CDR Tools → Make a date whole '
    + '(#90 / #56); inbound_calls / outbound_calls -- backfillInboundCalls / backfillOutboundCalls '
    + '(cdr-import editor, #49 / #50); direct_call_history -- backfillDirectCallToNeon() (#26). Inside the '
    + '~14-day Call_Legs window the day is rebuildable from its tab; after it prunes, only a re-import of the '
    + 'source (#56) can.';
  if (dates.length) {
    var shown = dates.slice(0, 6).map(function (d) {
      return d.date + ' ' + (d.present.length ? d.missing.join(' + ') + ' empty' : 'no per-call data at all');
    });
    return { status: 'warn',
      value: dates.length + ' workday(s) with a per-call store empty: ' + shown.join('; ') + (dates.length > 6 ? ' …' : ''),
      hint: 'A day the other stores hold but one does not is a write that missed (the F1 shape); a day NO '
        + 'store holds is a missing import. ' + fix + tail };
  }
  if (!checked.length) {
    return { status: errors.length ? 'warn' : 'muted',
      value: errors.length ? 'could not check ' + errors.length + ' store(s)' : 'no per-call store captured yet',
      hint: tail.trim() };
  }
  return { status: errors.length ? 'warn' : 'ok',
    value: 'every workday ' + fromIso + ' to ' + toIso + ' is in every captured store (' + checked.join(', ') + ')',
    hint: (errors.length ? 'Some stores could not be read, so this is partial.' : '') + tail };
}

// ── Outcome recording + email ───────────────────────────────────────────

/**
 * PURE (O-6). ' | clock-bound: <table> d1,d2,…; <table> …' listing the
 * zero-row weekdays of the no-sheet-primary tables (capped per table), or
 * '' when there are none.
 */
function ncClockBoundSuffix_(noSheet) {
  var CAP = 25;
  var parts = [];
  (noSheet || []).forEach(function (ns) {
    var d = (ns && ns.zeroRowWeekdays) || [];
    if (!d.length) return;
    parts.push(ns.table + ' ' + d.slice(0, CAP).join(',')
      + (d.length > CAP ? ' +' + (d.length - CAP) + ' more' : ''));
  });
  return parts.length ? (' | clock-bound: ' + parts.join('; ')) : '';
}

function ncRecord_(result) {
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty('NEON_COVERAGE_LAST', new Date().toISOString());
    props.setProperty('NEON_COVERAGE_LAST_RESULT', String(result).slice(0, 2000));
  } catch (e) { /* best-effort */ }
}

/** Emails the admins the run's findings (or the all-clear). Best-effort. */
/** R36: the full 366-day window (a gap older than the default 30 days). */
function runNeonCoverageCheckFullYear() { return runNeonCoverageCheck({ days: 366 }); }
/** R36: the last 90 days. */
function runNeonCoverageCheckQuarter() { return runNeonCoverageCheck({ days: 90 }); }

function ncEmailResult_(out, summary) {
  try {
    var to = getAdminEmails_().join(',');
    if (!to) return;
    var lines = [];
    // O-6: the no-sheet-primary tables FIRST. Their findings are the
    // perishable ones (a zero-row weekday on inbound_calls / outbound_calls
    // is recoverable only inside the ~14-day Call_Legs retention), and they
    // used to be appended LAST -- so the line cap cut exactly them (the
    // 2026-09-02 email showed 36 of 56 findings and lost every clock-bound
    // date).
    (out.noSheet || (out.inbound ? [out.inbound] : [])).forEach(function (ns) {
      if (ns.skipped) { lines.push(ns.table + ' (no sheet primary): skipped (' + ns.skipped + ')'); return; }
      var ibm = ns.zeroRowWeekdays || [];
      if (!ibm.length) {
        lines.push(ns.table + ' (no sheet primary): clean — every eligible weekday has rows'
          + (ns.captureStart ? ' (capture since ' + ns.captureStart + ')' : ''));
      } else {
        lines.push(ns.table + ' (no sheet primary): ' + ibm.length + ' zero-row weekday(s) — CLOCK-BOUND, fix: ' + ns.fix);
        lines.push('    ' + ibm.join(', '));
      }
    });
    (out.tables || []).forEach(function (t) {
      if (t.skipped) { lines.push(t.table + ' ← ' + t.sheet + ': skipped (' + t.skipped + ')'); return; }
      var n = t.missingInNeon.length + t.countMismatch.length + t.extraInNeon.length;
      if (!n) { lines.push(t.table + ' ← ' + t.sheet + ': clean'); return; }
      lines.push(t.table + ' ← ' + t.sheet + ': ' + n + ' finding(s) — fix: ' + t.fix);
      t.missingInNeon.forEach(function (f) { lines.push('    MISSING IN NEON  ' + f.date + '  (sheet has ' + f.sheetRows + ' row(s))'); });
      t.countMismatch.forEach(function (f) { lines.push('    COUNT MISMATCH   ' + f.date + '  sheet ' + f.sheetRows + ' vs neon ' + f.neonRows); });
      t.extraInNeon.forEach(function (f) { lines.push('    EXTRA IN NEON    ' + f.date + '  (' + f.neonRows + ' phantom row(s), no sheet rows)'); });
      if (t.sheetTrimmed && t.sheetTrimmed.length) {
        // B-2: informational, not a finding -- the read source is neon, so a
        // trimmed sheet is the intended end state.
        lines.push('    (info) ' + t.sheetTrimmed.length + ' date(s) in Neon only — expected: '
          + 'read source is neon and the sheet may be trimmed');
      }
    });
    (out.errors || []).forEach(function (e) { lines.push('PROBE ERROR: ' + e); });
    if (lines.length > NEON_COVERAGE_MAX_EMAIL_LINES) {
      lines = lines.slice(0, NEON_COVERAGE_MAX_EMAIL_LINES);
      lines.push('… detail truncated; run runNeonCoverageCheck() in the editor for the full object.');
    }
    sendAppEmail_({
      to: to,
      subject: '[Dashboard] Neon coverage check: '
        + (out.findings ? (out.findings + ' finding(s)') : (out.errors && out.errors.length ? 'probe errors' : 'clean'))
        + ' (' + out.from + '..' + out.to + ')',
      notice: {
        tone: out.findings ? 'warn' : (out.errors && out.errors.length ? 'warn' : 'good'),
        kicker: 'Admin notice · Neon coverage',
        title: out.findings ? (out.findings + ' coverage finding' + (out.findings === 1 ? '' : 's'))
          : (out.errors && out.errors.length ? 'Coverage check hit probe errors' : 'Neon coverage is clean'),
        subtitle: out.from + ' .. ' + out.to,
        tiles: [{ label: 'Window', value: out.from + ' → ' + out.to },
                { label: 'Findings', value: String(out.findings || 0), tone: out.findings ? 'warn' : 'good' },
                { label: 'Probe errors', value: String((out.errors || []).length), tone: (out.errors || []).length ? 'warn' : 'neutral' }],
        mono: { title: 'Detail', text: lines.join('\n') },
        outro: 'Findings also surface on the Health page ("Neon coverage — last check"). All fixes are the existing idempotent re-import / backfill paths; this check never writes.',
        ctaUrl: appDashUrl_('#/admin/health'), ctaLabel: 'Open System Health',
        footerHtml: 'Sent by runNeonCoverageCheck (Operator State #35).',
      },
      body: 'Per-date sheet-vs-Neon coverage over ' + out.from + '..' + out.to + ':\n\n'
        + lines.join('\n') + '\n\n'
        + 'Summary: ' + summary + '\n'
        + 'Findings also surface on the Health page ("Neon coverage — last check").\n'
        + 'All fixes are the existing idempotent re-import / backfill paths — this check never writes.',
    });
  } catch (e) {
    Logger.log('ncEmailResult_ failed: ' + (e && e.message ? e.message : e));
  }
}
