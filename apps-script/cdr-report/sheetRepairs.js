// ============================================================================
// sheetRepairs.js — historical-sheet maintenance utilities (cdr-report).
// ----------------------------------------------------------------------------
// Editor-run. NOT part of the daily pipeline. Each is idempotent and safe to
// re-run. Run from the CDR Report Apps Script editor's Run dropdown (the picker
// hides `_`-suffixed helpers, so every entry point here is non-underscore).
//
// Most of the file is one-off DQE Historical Data repairs. The exception is the
// read-only date-column CENSUS at the bottom (previewHistoricalDateColumns),
// which spans all five historical sheets and writes nothing.
// ============================================================================


// -- Slot/abandoned-time coercion repair (cols K-AC + AF) --------------------
//
// Background: cols K-AC of "DQE Historical Data" hold comma-joined CST
// missed-time strings (e.g. "10:23:33,10:08:41"). A cell with a SINGLE
// timestamp ("10:23:33") gets auto-coerced by Google Sheets into a time VALUE
// (a date-time serial whose date part is the epoch, Dec 30 1899) UNLESS the
// column is plain text. Such a cell then renders as "12/30/1899" (or a raw
// serial decimal), so getDisplayValues() returns garbage instead of the time --
// breaking the Neon slot_* mirror and the Missed Calls report for that cell.
// Multi-value cells escape (not a parseable single time).
//
// AF (col 32, "Abandoned Missed Leg Times") holds the SAME kind of comma-joined
// H:MM:SS strings (built via pstToCSTStr, like K-AC) and coerces identically,
// so it is recovered here too. AD/AE (cols 30-31) are big-integer call IDs --
// NOT time columns -- and are handled separately by repairDqeAbandonedIds; the
// fractional-day recovery here would wrongly turn an ID into "0:00:00" (and,
// conversely, the abandoned-ID repair would wrongly mark a coerced AF time
// serial as "#REBUILD"), which is why AF belongs in THIS repair, not that one.
//
// The daily build now plain-text-protects K-AC going forward
// (buildDQEHistoricalData.js setNumberFormat('@')). This repairs rows that were
// already corrupted before that protection landed and whose Raw Data is gone
// (so a rebuild can't fix them).
//
// TZ-safe by design: it reads the numeric SERIAL (after a numeric-format lens)
// and derives the time arithmetically from the fractional day -- avoiding the
// 1899-LMT offset that getValue() would drag in on a date-typed cell (the same
// INV-02 hazard the rest of the codebase dodges via getDisplayValues).
//
// Usage:
//   1. (Recommended) Run previewDqeSlotTimestampRepair() first -- logs the
//      count + up to 12 "serial -> H:mm:ss" samples, writes NOTHING.
//   2. Run repairDqeSlotTimestamps() to apply: it locks K-AC + AF to plain text
//      and rewrites the recovered timestamps as text.
//   3. If DQE_READ_SOURCE=neon, re-mirror the affected dates afterward
//      (backfillDQEHistoryUpsert()) so dqe_history picks up the corrected rows.

// ── Roadmap 1b: snapshot before any bulk repair ──────────────────────────────
//
// Every apply in this file that rewrites HR_BACKUP_MIN_CELLS_ or more cells
// first copies the sheet, as it stands, into ONE standing backup workbook
// (created on first use, its id remembered in the cdr-report Script Property
// HR_BACKUP_SS_ID -- Operator State #59). The R46 shift (9,516 cells) was
// recoverable only because each wrong instant still encoded the true date;
// the next bulk rewrite may not be that lucky, and "Sheets version history on
// a 32,000-row tab" is not a rollback. A separate workbook, not a hidden tab:
// a DQE copy is ~1.1M cells and the CDR Report workbook is already large, so
// in-workbook copies could approach the 10M-cell cap; the backup workbook
// holds its own. Pruned to the newest HR_BACKUP_KEEP_ tabs per source sheet
// via deleteSheet -- no Drive scope, so no new OAuth consent. Previews never
// back up. Pinned by tests/unit/sheet-repairs-backup.test.js.
var HR_BACKUP_MIN_CELLS_ = 500;
// CRT-5 (broad-scan 2026-09-23): was 3, but the DQE repair CHAIN is five
// applies on one sheet (slot -> abandoned-ids -> pst-shift -> duplicate-merge
// -> date-normalize), so by its end the pre-chain original had been pruned --
// the one snapshot a bad chain needs. 6 keeps the whole chain plus one; at
// ~1.1M cells per DQE copy that is ~6.6M of the backup workbook's 10M cap.
var HR_BACKUP_KEEP_ = 6;
var HR_BACKUP_PROP_ = 'HR_BACKUP_SS_ID';
var HR_BACKUP_SS_NAME_ = 'CDR Report -- repair backups';

// CRT-7 (broad-scan 2026-09-23): the bulk applies below read the sheet, compute
// for seconds to minutes, then write back BY ROW NUMBER, unlocked -- and the
// daily DQE build runs in ANOTHER project (LockService cannot serialize it), so
// an append + re-sort between the read and the write would put every value on
// the wrong row. The F-22 mitigation (renameHistoricalAgent_): fingerprint the
// row identity (row count + cols B..C, date and agent) before the read and
// re-check it immediately before the first write, aborting with nothing
// written. A mitigation, not a serialization -- the window shrinks to the
// write itself.
// CR-1 (broad-scan 2026-10-01): the re-check runs AFTER hrBackupBeforeApply_,
// never before it -- the snapshot copies the ~1.2M-cell sheet and takes long
// enough for a build to land inside it, which a re-check placed before the
// copy could not see. Order in every apply: fingerprint -> read/compute ->
// snapshot -> re-verify -> write. Pinned by sheet-repairs-backup.test.js.
// CR-2 (broad-scan 2026-10-01): row count + date/agent cannot see a
// SAME-POSITION rebuild -- a force re-import deletes a date's rows, re-appends
// them and the re-sort lands them on the same rows with the same B..C and NEW
// values. `cols` ([[startCol, numCols], ...]) adds a checksum of the columns
// the apply REWRITES, so that rebuild aborts the write too. Display values,
// like the keys: format-stable between the fingerprint and the re-check in
// every apply (the slot repair, which changes its own columns' format
// mid-run, fingerprints each group AFTER its own read instead).
function hrRowFingerprint_(sheet, cols) {
  var lastRow = sheet.getLastRow();
  var keys = lastRow >= 2 ? sheet.getRange(2, 2, lastRow - 1, 2).getDisplayValues() : [];
  return { lastRow: lastRow, keys: keys.map(function (r) { return r[0] + '\u0001' + r[1]; }).join('\u0002'),
           cols: cols || null, sum: hrColsChecksum_(sheet, lastRow, cols) };
}
// 32-bit FNV-1a over every display string of the given column ranges, with a
// separator after each cell (so "1,2"+"3" never equals "1"+",23"). Never
// concatenates the grid into one string -- a DQE rewrite range is ~1M cells.
function hrColsChecksum_(sheet, lastRow, cols) {
  if (!cols || !cols.length || lastRow < 2) return '';
  var h = 0x811c9dc5;
  for (var c = 0; c < cols.length; c++) {
    var grid = sheet.getRange(2, cols[c][0], lastRow - 1, cols[c][1]).getDisplayValues();
    for (var i = 0; i < grid.length; i++) {
      for (var j = 0; j < grid[i].length; j++) {
        var str = String(grid[i][j]);
        for (var k = 0; k < str.length; k++) { h ^= str.charCodeAt(k); h = Math.imul(h, 16777619); }
        h ^= 0x1f; h = Math.imul(h, 16777619);
      }
    }
  }
  return (h >>> 0).toString(16);
}
function hrReverifyRows_(sheet, snap, label) {
  var now = hrRowFingerprint_(sheet, snap.cols);
  var why = now.lastRow !== snap.lastRow
    ? 'row count changed (' + snap.lastRow + ' -> ' + now.lastRow + ')'
    : (now.keys !== snap.keys ? 'the date/agent columns changed (a sort or rewrite)'
      : (now.sum !== snap.sum ? 'the values in the columns it rewrites changed (a rebuild of the same rows)' : null));
  if (why) {
    throw new Error(label + ' ABORTED before writing: the sheet changed since it was read -- ' + why
      + ' (the daily build runs in another project and cannot be locked out). Nothing was written; '
      + 're-run it outside the build window.');
  }
}

/**
 * Copies `sheet` into the backup workbook when `cellCount` reaches the
 * threshold. Returns { url, tab, cells } or null (below threshold). Throws
 * only if the copy itself fails -- an apply must not proceed without its
 * snapshot when one is due.
 */
function hrBackupBeforeApply_(ss, sheet, label, cellCount) {
  if (!(cellCount >= HR_BACKUP_MIN_CELLS_)) return null;
  var props = PropertiesService.getScriptProperties();
  var backupSs = null;
  var id = props.getProperty(HR_BACKUP_PROP_);
  if (id) { try { backupSs = SpreadsheetApp.openById(id); } catch (e) { backupSs = null; } }
  if (!backupSs) {
    backupSs = SpreadsheetApp.create(HR_BACKUP_SS_NAME_);
    props.setProperty(HR_BACKUP_PROP_, backupSs.getId());
    Logger.log('[repair-backup] created the backup workbook ' + backupSs.getUrl()
      + ' and stored its id in ' + HR_BACKUP_PROP_ + '.');
  }
  var src = sheet.getName();
  var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyyMMdd-HHmm');
  var base = src + '|' + stamp + '|' + String(label || 'repair');
  // Prune: newest HR_BACKUP_KEEP_ per source sheet. The stamp leads the name,
  // so lexical order is chronological. CR-4 (broad-scan 2026-10-01): pruned to
  // KEEP-1 BEFORE the copy, not to KEEP after it -- the old order briefly held
  // KEEP+1 DQE copies (~7.7M cells), so the workbook would hit Google's 10M
  // ALLOCATED-cell cap a few thousand DQE rows sooner, and from then on every
  // repair's copyTo would fail and block the apply. The window is still exactly
  // KEEP once the new copy lands.
  var prefix = src + '|';
  var mine = backupSs.getSheets()
    .filter(function (t) { return t.getName().indexOf(prefix) === 0; })
    .sort(function (a, b) { return a.getName() < b.getName() ? -1 : (a.getName() > b.getName() ? 1 : 0); });
  while (mine.length > HR_BACKUP_KEEP_ - 1) backupSs.deleteSheet(mine.shift());
  var copy = sheet.copyTo(backupSs);
  var tabName = base;
  for (var k = 2; k < 50; k++) {                 // same-minute re-run: suffix, never overwrite
    try { copy.setName(tabName); break; } catch (e) { tabName = base + '-' + k; }
  }
  Logger.log('[repair-backup] ' + src + ': ' + cellCount + ' cell(s) about to be rewritten; snapshot "'
    + tabName + '" in ' + backupSs.getUrl() + ' (newest ' + HR_BACKUP_KEEP_ + ' kept). Restore = copy '
    + 'that tab back over the sheet (Operator State #59).');
  return { url: backupSs.getUrl(), tab: tabName, cells: cellCount };
}

/**
 * Preview only: report what WOULD change; no cell VALUES are written. ONE
 * exception to "previews never write" (DD-8 / F-52): to read a coerced
 * time-VALUE cell as its serial number the scan must set a numeric NUMBER
 * FORMAT on the K-AC / AF ranges, and it does so on the dry run too, then
 * restores the ORIGINAL formats (`priorFormats`) before returning. A preview
 * killed mid-scan (the execution ceiling, Operator State #70) can therefore
 * leave a column group in the numeric lens -- still-coerced cells display as
 * bare serials to every getDisplayValues reader until the preview or the
 * apply is re-run to completion. Values are never touched by the preview.
 */
function previewDqeSlotTimestampRepair() {
  return repairDqeSlotTimestamps_(/*dryRun=*/true);
}

/** Apply the repair: recover coerced slot timestamps and store them as text. */
function repairDqeSlotTimestamps() {
  return hrLedgered_('repairDqeSlotTimestamps', function () { return repairDqeSlotTimestamps_(/*dryRun=*/false); });
}

/**
 * RLG-1 (cycle 262, H3 / G3): every APPLY entry point below records its run in
 * the `Run Ledger` tab (runLedger.js) -- when it ran and how it ended -- which
 * the dashboard's Health page reads (Operator State #107). Previews record
 * nothing. Guarded, so a suite that loads this file alone still runs it.
 */
/** RLG-1: where runLedger.js writes from THIS project -- the workbook it is bound to. */
function runLedgerHome_() {
  return { project: 'cdr-report', ss: SpreadsheetApp.getActiveSpreadsheet() };
}

function hrLedgered_(tool, fn) {
  return (typeof runLedgered_ === 'function') ? runLedgered_(tool, fn) : fn();
}

function repairDqeSlotTimestamps_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet) { Logger.log('repairDqeSlotTimestamps: sheet "DQE Historical Data" not found.'); return; }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('repairDqeSlotTimestamps: no data rows.'); return; }
  var n = lastRow - 1;

  // Two time-of-day column groups that coerce IDENTICALLY: the 19 slot columns
  // K-AC (missed times) and AF (abandoned missed-leg times). Both hold
  // comma-joined H:MM:SS strings, and a SINGLE-value cell auto-coerces to a time
  // serial the same way. AD/AE (cols 30-31) are big-integer call IDs -- NOT time
  // columns -- and are DELIBERATELY excluded: the fractional-day recovery below
  // would turn an integer ID into "0:00:00" (those are handled by
  // repairDqeAbandonedIds).
  var groups = [
    { label: 'K-AC', start: 11, count: 19 },          // HISTORICAL_COLS TIME_SLOTS_START..END
    { label: 'AF',   start: 32, count: 1  }            // Abandoned Missed Leg Times
  ];

  var fixed = 0, samples = [];
  var pending = [];                                    // [{ range, vals }] to write back on apply
  var written = [];                                    // CR-3: groups already written on this apply
  if (!dryRun) {
    // CRT-5: a NO-OP apply used to snapshot the whole sheet (and rotate an
    // older, useful backup out) before discovering there was nothing to fix.
    // Pre-scan WITHOUT the numeric lens: a coerced cell reads as a Date or a
    // Number, a clean one as a string or ''. None coerced -> lock '@' (format
    // only, no value is rewritten) and return without a backup.
    var anyCoerced = groups.some(function (gr) {
      return sheet.getRange(2, gr.start, n, gr.count).getValues().some(function (row) {
        return row.some(function (v) { return v !== '' && v != null && typeof v !== 'string'; });
      });
    });
    if (!anyCoerced) {
      groups.forEach(function (gr) { sheet.getRange(2, gr.start, n, gr.count).setNumberFormat('@'); });
      Logger.log('repairDqeSlotTimestamps: no coerced slot/AF cell -- nothing to recover (no snapshot taken).');
      return { fixed: 0, applied: true, noop: true, samples: [] };
    }
    var rowSnap = hrRowFingerprint_(sheet);            // CRT-7
    // 1b: both column groups are rewritten in full on apply (n rows x 20 cols).
    hrBackupBeforeApply_(ss, sheet, 'slot-timestamps', n * 20);
  }
  for (var g = 0; g < groups.length; g++) {
    var start = groups[g].start, label = groups[g].label;
    var range = sheet.getRange(2, start, n, groups[g].count);

    // F-52: snapshot the existing per-cell formats so the DRY RUN can
    // restore them EXACTLY. The preview previously restored '@' (plain
    // text), which changed what every getDisplayValues consumer -- the
    // Missed report's sheet path, the Neon backfills -- saw for
    // still-coerced cells (a bare serial like "0.43302..." instead of
    // their date/time render) until the real repair was applied: a
    // dry-run-parity violation mid-repair.
    // CR-3: captured on APPLY too, so an abort can put them back (the lens
    // below must never outlive a run that did not write this group).
    var priorFormats = range.getNumberFormats();

    // Numeric lens: a coerced time-VALUE cell now returns its serial NUMBER
    // (not a 1899-epoch Date). Already-text cells stay strings. Applied even on
    // a dry run so the scan sees the serials; the ORIGINAL formats are
    // restored on a dry run, '@' on apply.
    range.setNumberFormat('0.############');
    SpreadsheetApp.flush();
    var vals = range.getValues();
    // CR-2: this group's values, AS READ under the lens -- the re-check below
    // compares against them, so a rebuild of the same rows during the scan
    // aborts the write (the run-level rowSnap was taken before the lens).
    var grpSnap = dryRun ? null : hrRowFingerprint_(sheet, [[start, groups[g].count]]);

    for (var i = 0; i < vals.length; i++) {
      for (var j = 0; j < vals[i].length; j++) {
        var v = vals[i][j];
        if (typeof v === 'number') {                   // coerced cell
          var secs = Math.round((v - Math.floor(v)) * 86400);
          if (secs >= 86400) secs -= 86400;            // guard rounding at midnight
          var h = Math.floor(secs / 3600),
              m = Math.floor((secs % 3600) / 60),
              s = secs % 60;
          var str = h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
          if (samples.length < 12) {
            samples.push('R' + (i + 2) + 'C' + (start + j) + ' (' + label + '): ' + v + ' -> ' + str);
          }
          vals[i][j] = str;
          fixed++;
        }
        // strings (incl. comma-joined + already-correct singles) and '' left as-is
      }
    }
    pending.push({ range: range, vals: vals, priorFormats: priorFormats });
    // REP-9: on APPLY, finish THIS column group end-to-end right away
    // ('@' + write-back + flush) instead of committing the numeric lens
    // across ALL groups first and writing later -- a crash/timeout in that
    // gap left every still-coerced K-AC/AF cell DISPLAYING as a bare
    // serial ("0.43302...") to all getDisplayValues consumers until the
    // repair was re-run to completion. The exposure window is now a single
    // group's read->write, and each completed group is durably repaired.
    if (!dryRun) {
      try {
        hrReverifyRows_(sheet, rowSnap, 'repairDqeSlotTimestamps');   // CRT-7
        hrReverifyRows_(sheet, grpSnap, 'repairDqeSlotTimestamps');   // CR-2
      } catch (e) {
        // CR-3 (broad-scan 2026-10-01): an abort used to leave THIS group in
        // the numeric lens (every still-coerced cell displaying as a bare
        // serial), and from the second group on its "Nothing was written"
        // was false -- K-AC had already been written. Restore the group's
        // own formats and say exactly what was written.
        range.setNumberFormats(priorFormats);
        SpreadsheetApp.flush();
        var msg = String((e && e.message) || e);
        if (written.length) {
          msg = msg.replace('Nothing was written; ', 'Already written before the abort (each group re-verified first, so '
            + 'those writes are correct): ' + written.join(', ') + '. NOT written: ' + label
            + (g < groups.length - 1 ? ' and the groups after it' : '') + '; ');
        }
        throw new Error(msg);
      }
      range.setNumberFormat('@');
      range.setValues(vals);
      SpreadsheetApp.flush();
      written.push(label);
    } else {
      // R8-E2 (REP-9's per-group discipline, applied to the PREVIEW too):
      // restore THIS group's formats immediately after its scan instead of
      // after all groups. The end-of-run restore left group K-AC holding
      // the numeric lens across the second group's format-set/flush/read
      // -- a timeout/crash in that window PERSISTED the lens, so every
      // still-coerced cell displayed as a bare serial ("0.43302...") to
      // all getDisplayValues consumers until a repair run completed: the
      // dry-run-parity violation F-52 closed, surviving on the
      // abnormal-exit path. The window is now a single group's scan.
      range.setNumberFormats(priorFormats);
      SpreadsheetApp.flush();
    }
  }

  if (dryRun) {
    // F-52: formats already restored per-group above (R8-E2); nothing
    // sheet-touching left to do -- a preview leaves the sheet
    // byte-identical for every downstream reader. Do NOT rewrite values.
    Logger.log('previewDqeSlotTimestampRepair: %s coerced slot/AF cell(s) WOULD be recovered. '
      + 'Samples: %s', fixed, JSON.stringify(samples));
    return { fixed: fixed, applied: false, samples: samples };
  }

  // K-AC + AF were locked to plain text and written back PER GROUP inside
  // the loop above (REP-9) -- nothing left to write here.
  Logger.log('repairDqeSlotTimestamps: recovered %s coerced slot/AF cell(s). Samples: %s',
    fixed, JSON.stringify(samples));
  return { fixed: fixed, applied: true, samples: samples };
}


// -- Abandoned ID coercion repair (cols AD/AE = 30-31) -----------------------
//
// Scope note: AF (col 32, "Abandoned Missed Leg Times") was previously lumped
// in here, but it is a TIME-of-day column (comma-joined H:MM:SS, like K-AC),
// NOT an ID column. A coerced single AF time is a fractional serial, so this
// helper's Number.isSafeInteger() test would wrongly mark it "#REBUILD" and
// destroy a recoverable value. AF is now recovered by repairDqeSlotTimestamps
// (the slot/abandoned-time coercion repair). This repair handles AD/AE only.
//
// Background: cols AD/AE of "DQE Historical Data" hold comma-joined big
// integers -- abandoned parent IDs (AD) and abandoned missed-leg IDs (AE). A
// MULTI-value cell like
// "1762242202191,1762242165529" gets auto-coerced by Sheets into a single
// Number (the comma read as a thousands group), concatenating the digits into a
// ~26-digit value that exceeds 2^53 -- so precision past ~15 digits is LOST and
// the cell re-renders as e.g. "17,622,419,789,481,700,000,000,000". A
// SINGLE-value cell ("1762242202191") is < 2^53, so it coerces LOSSLESSLY (only
// its display gains thousand separators, which downstream then mis-splits on).
//
// Two outcomes, handled differently:
//   * Single-value coerced cell  -> RECOVERABLE: Number.isSafeInteger(v) is
//     true; rewrite String(v) as plain text. Lossless.
//   * Multi-value coerced cell   -> UNRECOVERABLE: !Number.isSafeInteger(v); the
//     lower digits are gone for good. The original IDs CANNOT be reconstructed
//     from the cell -- the only true fix is rebuilding that date from Raw Data
//     (buildDQEHistoricalData), where the source still exists. This helper
//     REPORTS those rows + their distinct dates and marks the cells with the
//     DQE_ABANDONED_LOST_SENTINEL ("#REBUILD") so downstream reads "abandoned
//     detail unavailable -- rebuild" instead of mistaking it for "0 abandoned".
//
// Accuracy scope: AD/AE/AF feed ONLY the Missed Calls report's abandoned-call
// detail (queue-only unique counts via INV-23 parent-ID dedup, per-call parentId
// badges, abandoned timestamps) and their Neon mirror (dqe_history.abandoned_*).
// They do NOT feed the per-agent Unique/Rung/Missed/Answered/TTT/ATT metrics or
// AvgAbdWait/CSRAvgAbdWait -- those are computed independently and are unaffected.
//
// The daily build plain-text-protects AD-AF going forward
// (buildDQEHistoricalData.js setNumberFormat('@')); this repairs rows corrupted
// before that protection landed (or any that slipped through).
//
// Usage:
//   1. previewDqeAbandonedIdRepair()  -- dry run; logs recoverable +
//      unrecoverable counts, samples, and the distinct dates needing a rebuild.
//   2. repairDqeAbandonedIds()        -- recover the lossless single-value cells,
//      mark unrecoverable cells "#REBUILD" (so they read as unavailable, not 0),
//      and lock AD-AE to plain text (T-5: this repair touches the ID columns
//      AD-AE ONLY; AF -- the comma-joined H:MM:SS times column -- is recovered
//      AND plain-text-locked by the SLOT repair, repairDqeSlotTimestamps().
//      Run both if AF may be coercion-prone).
//   3. If you've started the Neon backfill (or DQE_READ_SOURCE=neon): re-mirror
//      the affected dates with backfillDQEHistoryUpsert() -- its ON CONFLICT DO
//      UPDATE OVERWRITES the rows already backfilled from the bad cells. No new
//      upsert function is needed; backfillDQEHistory()'s DO NOTHING would SKIP
//      them, so use the Upsert variant. For UNRECOVERABLE dates, rebuild from Raw
//      Data first (if it still exists), THEN upsert -- otherwise the upsert just
//      re-mirrors the blank/garbage.

// Unrecoverable cells are marked with DQE_ABANDONED_LOST_SENTINEL (defined once
// in neonbackfill.js, shared across the cdr-report project's global scope) so
// "corrupted -- rebuild" is distinguishable from a genuinely-empty "0 abandoned"
// cell; the dashboard's classifyAbandonedCell_ (Util.gs) recognizes it.

/** Preview only: report what WOULD change; no writes. */
function previewDqeAbandonedIdRepair() {
  return repairDqeAbandonedIds_(/*dryRun=*/true);
}

/**
 * Apply the repair: recover lossless single-value coerced cells as text, mark
 * unrecoverable multi-value cells with the lost sentinel, and lock AD-AE to
 * plain text (T-5: this repair owns the ID columns only -- AF, the
 * comma-joined TIMES column, is formatted/recovered by the slot repair).
 */
function repairDqeAbandonedIds() {
  return hrLedgered_('repairDqeAbandonedIds', function () { return repairDqeAbandonedIds_(/*dryRun=*/false); });
}

function repairDqeAbandonedIds_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet) { Logger.log('repairDqeAbandonedIds: sheet "DQE Historical Data" not found.'); return; }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('repairDqeAbandonedIds: no data rows.'); return; }

  var rowSnap = hrRowFingerprint_(sheet, [[30, 2]]);     // CRT-7 + CR-2: AD..AE are rewritten
  var START_COL = 30, NUM_COLS = 2;            // AD..AE (abandoned parent IDs / missed-leg IDs). AF (32) is a TIME column -- recovered by repairDqeSlotTimestamps, NOT here.
  var range = sheet.getRange(2, START_COL, lastRow - 1, NUM_COLS);
  var vals  = range.getValues();               // coerced cells come back as Numbers; text/'' stay as-is
  var dates = sheet.getRange(2, 2, lastRow - 1, 1).getDisplayValues();   // col B = Date (for reporting)

  var recovered = 0, markedLost = 0;
  var recSamples = [], lostSamples = [];
  var lostDates = {};
  for (var i = 0; i < vals.length; i++) {
    for (var j = 0; j < vals[i].length; j++) {
      var v = vals[i][j];
      if (typeof v !== 'number') continue;     // already text (or '') -> fine
      if (Number.isSafeInteger(v)) {           // single-value coercion -> lossless
        var str = String(v);
        if (recSamples.length < 12) recSamples.push('R' + (i + 2) + 'C' + (START_COL + j) + ': ' + v + ' -> ' + str);
        vals[i][j] = str;
        recovered++;
      } else {                                 // multi-value -> precision lost, unrecoverable
        var d = (dates[i] && dates[i][0]) || '?';
        lostDates[d] = (lostDates[d] || 0) + 1;
        if (lostSamples.length < 12) lostSamples.push('R' + (i + 2) + 'C' + (START_COL + j) + ': ' + v);
        vals[i][j] = DQE_ABANDONED_LOST_SENTINEL;   // mark lost so it's never mistaken for 0
        markedLost++;
      }
    }
  }

  var dateList = Object.keys(lostDates).sort();
  if (dryRun) {
    Logger.log('previewDqeAbandonedIdRepair: %s recoverable (single-value) cell(s) WOULD be rewritten as text; '
      + '%s UNRECOVERABLE (multi-value, precision lost) WOULD be marked "%s" across %s date(s): %s. '
      + 'Recoverable samples: %s | Lost samples: %s',
      recovered, markedLost, DQE_ABANDONED_LOST_SENTINEL, dateList.length, JSON.stringify(dateList),
      JSON.stringify(recSamples), JSON.stringify(lostSamples));
    return { recovered: recovered, markedLost: markedLost, lostDates: dateList,
             applied: false, recSamples: recSamples, lostSamples: lostSamples };
  }

  // PIPE-11 (broad-scan 2026-10-12, the CRT-5 pattern): nothing coerced ->
  // lock '@' (format only, no value rewritten) and return WITHOUT a snapshot.
  // A no-op apply used to back up the whole sheet first, and with only six
  // tabs kept per sheet, repeated no-op runs rotated the pre-repair original
  // out of the backup workbook.
  if (!recovered && !markedLost) {
    range.setNumberFormat('@');
    Logger.log('repairDqeAbandonedIds: nothing coerced in AD..AE -- columns locked to plain text, no values '
      + 'rewritten, no backup taken.');
    return { recovered: 0, markedLost: 0, lostDates: [], applied: true, noop: true,
             recSamples: [], lostSamples: [] };
  }

  // Lock AD-AE to plain text (so recovered values + the sentinel STAY text and
  // the columns can't re-coerce), then write back. (T-5: AF's plain-text lock
  // lives in the slot repair, which owns that column's recovery.)
  hrBackupBeforeApply_(ss, sheet, 'abandoned-ids', vals.length * (vals[0] ? vals[0].length : 0));   // 1b
  hrReverifyRows_(sheet, rowSnap, 'repairDqeAbandonedIds');   // CRT-7 / CR-1: AFTER the snapshot, right before the write
  range.setNumberFormat('@');
  range.setValues(vals);
  SpreadsheetApp.flush();
  Logger.log('repairDqeAbandonedIds: recovered %s single-value cell(s); marked %s unrecoverable cell(s) "%s" '
    + 'across %s date(s): %s. Rebuild those dates from Raw Data (buildDQEHistoricalData) to restore them, then '
    + 're-mirror with backfillDQEHistoryUpsert(). Recoverable samples: %s',
    recovered, markedLost, DQE_ABANDONED_LOST_SENTINEL, dateList.length, JSON.stringify(dateList),
    JSON.stringify(recSamples));
  return { recovered: recovered, markedLost: markedLost, lostDates: dateList,
           applied: true, recSamples: recSamples, lostSamples: lostSamples };
}


// -- Old-dataset PST -> CST timestamp shift (cols K-AC + AF) ------------------
//
// Background: the "DQE Historical Data" sheet spans two pipeline eras divided at
// 2026-03-09. Rows on/after that date were written by the CURRENT pipeline,
// which buckets missed-call times by PST slot windows (DQE_TIME_SLOTS, slot 0 =
// 6:00-6:30 PST = the "8-8:30 AM" CST column) and stores the CST string
// (pstToCSTStr = +2h). Rows BEFORE 2026-03-09 came from the OLD pipeline, which
// bucketed into the SAME slot columns but stored the RAW PST string (the +2h
// CST conversion was missing). So in old rows the COLUMN is already correct;
// only the stored time-of-day VALUE is 2 hours behind (e.g. a call shown as
// "6:13:19" in the "8-8:30 AM" column should read "8:13:19").
//
// Pacific<->Central is a constant 2h offset year-round (both observe DST in
// lockstep), so a flat +7200s on the time-of-day string is correct on any date
// and never crosses midnight (the work window is mid-day: 6:30-15:00 PST =
// 8:30-17:00 CST).
//
// What this shifts (time-of-day strings only):
//   * K-AC (cols 11-29) -- the 19 half-hour slot missed-times.
//   * AF   (col 32)     -- "Abandoned Missed Leg Times" (also pstToCSTStr CST
//                          time-of-day strings in the current pipeline; AD/AE
//                          are epoch-style IDs and are NOT touched).
// NOT shifted: TTT/ATT (I/J), AvgAbdWait/CSRAvgAbdWait (AG/AH) -- all DURATIONS,
// TZ-independent -- the counts (E-H), the Date (B), AD/AE (IDs). The per-agent
// Rung/Missed/Answered/TTT/ATT metrics do NOT depend on these strings, so this
// repair is display/detail-only and cannot move the headline numbers.
//
// Why it matters downstream: the dashboard's Missed Calls report buckets by
// PARSING the stored time against the 8 AM-5 PM CST chart range
// (MissedCallsReport.gs). Old PST values read 2h early -> calls physically at
// 8:00-10:00 CST fall BEFORE 8:00 and drop off the chart (bucket -1); later
// calls land in the wrong (2h-early) bucket; per-agent timelines show the time
// 2h early. This repair fixes all of that for old dates.
//
// Safety (idempotent / re-run-safe by construction):
//   * Date gate: only rows with Date < 2026-03-09 are candidates.
//   * Per-row PST-window validation: a candidate row is shifted ONLY if its
//     non-empty K-AC times sit in the PST window for their column AND none sit
//     in the already-CST window. Rows that look already-CST, mixed, or have
//     out-of-window/garbage times are SKIPPED and reported -- so a second run,
//     or a pre-2026-03-09 row that was already rebuilt in CST, is never
//     double-shifted.
//   * AF follows the row's slot decision (abandoned times are a subset of the
//     missed times, so they share the row's TZ state). AF is left untouched if
//     it is the #REBUILD sentinel or contains any non-time token.
//   * Writes are SURGICAL -- only changed rows' K-AC ranges + AF cells are
//     rewritten (as plain text); untouched and post-cutoff cells are never
//     rewritten.
//
// Run ORDER (so all cells are clean text before the shift):
//   1. repairDqeSlotTimestamps()  -- recover any coerced K-AC + AF time cells (above).
//   2. repairDqeAbandonedIds()    -- recover/mark AD-AE ID coercion (above).
//   3. previewDqeOldPstTimestampShift()  -- dry run; logs counts + samples.
//   4. repairDqeOldPstTimestampShift()   -- apply the +2h shift.
//   5. If DQE_READ_SOURCE=neon or the Neon mirror is consumed: re-mirror the
//      affected dates with backfillDQEHistoryUpsert() (ON CONFLICT DO UPDATE).

var DQE_TZ_SHIFT_CUTOFF_YYYYMMDD = 20260309;   // rows strictly BEFORE this are candidates
var DQE_TZ_SHIFT_SECONDS         = 7200;       // PST -> CST (+2h)

/** Preview only: report what WOULD shift; no writes. */
function previewDqeOldPstTimestampShift() {
  return repairDqeOldPstTimestampShift_(/*dryRun=*/true);
}

/** Apply the +2h PST->CST shift to old-dataset K-AC slot + AF timestamps. */
function repairDqeOldPstTimestampShift() {
  return hrLedgered_('repairDqeOldPstTimestampShift', function () { return repairDqeOldPstTimestampShift_(/*dryRun=*/false); });
}

function repairDqeOldPstTimestampShift_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet) { Logger.log('repairDqeOldPstTimestampShift: sheet "DQE Historical Data" not found.'); return; }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('repairDqeOldPstTimestampShift: no data rows.'); return; }

  var SLOT_START = 11, SLOT_N = 19, AF_COL = 32, SHIFT = DQE_TZ_SHIFT_SECONDS;
  var n = lastRow - 1;
  var rowSnap = hrRowFingerprint_(sheet, [[SLOT_START, SLOT_N], [AF_COL, 1]]);   // CRT-7 + CR-2: K-AC + AF are rewritten
  // TZ-safe reads: getDisplayValues returns the H:MM:SS strings (getValues would
  // drag the spreadsheet-vs-script TZ shift onto time-typed cells -- INV-02).
  var dates    = sheet.getRange(2, 2, n, 1).getDisplayValues();
  var slotVals = sheet.getRange(2, SLOT_START, n, SLOT_N).getDisplayValues();
  var afVals   = sheet.getRange(2, AF_COL, n, 1).getDisplayValues();

  function parseHms(str) {
    if (str === null || str === undefined) return null;
    var t = String(str).trim();
    if (!t) return null;
    var p = t.split(':');
    if (p.length < 3) return null;
    var h = Number(p[0]), m = Number(p[1]), s = Number(p[2]);
    if (!isFinite(h) || !isFinite(m) || !isFinite(s)) return null;
    if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return null;
    return h * 3600 + m * 60 + s;
  }
  function fmtHms(sec) {
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  function parseYmd(str) {
    if (!str) return null;
    var datePart = String(str).trim().split(' ')[0];
    var p = datePart.split('/');                 // col B is M/D/YYYY
    if (p.length < 3) return null;
    var mo = parseInt(p[0], 10), da = parseInt(p[1], 10), yr = parseInt(p[2], 10);
    if (!yr || !mo || !da) return null;
    return yr * 10000 + mo * 100 + da;
  }

  var SENTINEL = (typeof DQE_ABANDONED_LOST_SENTINEL !== 'undefined') ? DQE_ABANDONED_LOST_SENTINEL : '#REBUILD';

  var stats = {
    candidates: 0, shiftedRows: 0, shiftedSlotCells: 0, afShiftedCells: 0,
    alreadyCstRows: 0, afHealedRows: 0, mixedRows: 0, anomalyRows: 0, afOrphanRows: 0,
    afSentinelSkipped: 0, afUnparseable: 0, unparsedDateRows: 0
  };
  var samples = { shifted: [], alreadyCst: [], anomaly: [], af: [] };
  var changes = [];   // { rowNum, slots:[19], af:string|null }

  for (var i = 0; i < n; i++) {
    var rowNum = i + 2;
    var ymd = parseYmd(dates[i][0]);
    if (ymd === null) { stats.unparsedDateRows++; continue; }
    if (ymd >= DQE_TZ_SHIFT_CUTOFF_YYYYMMDD) continue;   // current/CST era -- never touched
    stats.candidates++;

    var rowPst = 0, rowCst = 0, rowAnom = 0;
    var rowSlotSecs = {};   // PIPE-10: every slot time on the row, in seconds
    for (var c = 0; c < SLOT_N; c++) {
      var cell = slotVals[i][c];
      if (!cell) continue;
      var pstLo = 6 * 3600 + c * 1800, pstHi = pstLo + 1800;
      var cstLo = pstLo + SHIFT,        cstHi = pstHi + SHIFT;
      var times = String(cell).split(',');
      for (var k = 0; k < times.length; k++) {
        var sec = parseHms(times[k]);
        if (sec !== null) rowSlotSecs[sec] = true;
        if (sec === null)                       rowAnom++;
        else if (sec >= pstLo && sec < pstHi)   rowPst++;
        else if (sec >= cstLo && sec < cstHi)   rowCst++;
        else                                    rowAnom++;
      }
    }

    // Row decision.
    if (rowAnom > 0) {
      stats.anomalyRows++;
      if (samples.anomaly.length < 12) samples.anomaly.push('R' + rowNum + ' (' + dates[i][0] + ')');
      continue;
    }
    if (rowPst > 0 && rowCst > 0) {
      stats.mixedRows++;
      if (samples.anomaly.length < 12) samples.anomaly.push('R' + rowNum + ' MIXED (' + dates[i][0] + ')');
      continue;
    }
    if (rowPst === 0 && rowCst > 0) {
      stats.alreadyCstRows++;
      if (samples.alreadyCst.length < 12) samples.alreadyCst.push('R' + rowNum + ' (' + dates[i][0] + ')');
      // PIPE-10 (broad-scan 2026-10-12): an apply killed between a row's slot
      // write and its AF write leaves CST slots beside a PST AF -- and this
      // branch used to skip the row forever. AF times are a SUBSET of the
      // row's missed times, so AF is lagging exactly when every AF token sits
      // 2 h before a slot time and matches none itself. Shift AF alone then.
      var lagTrim = afVals[i][0] ? String(afVals[i][0]).trim() : '';
      if (lagTrim && lagTrim !== SENTINEL) {
        var lagTok = lagTrim.split(','), lagOut = [], lagging = true;
        for (var lt = 0; lt < lagTok.length; lt++) {
          var ls = parseHms(lagTok[lt]);
          if (ls === null || rowSlotSecs[ls] || !rowSlotSecs[ls + SHIFT]) { lagging = false; break; }
          lagOut.push(fmtHms(ls + SHIFT));
        }
        if (lagging) {
          stats.afHealedRows++;
          stats.afShiftedCells++;
          if (samples.af.length < 12) samples.af.push('R' + rowNum + ' AF lagged its CST slots (interrupted apply) -> shifted +2h (' + dates[i][0] + ')');
          changes.push({ rowNum: rowNum, slots: null, af: lagOut.join(',') });
        }
      }
      continue;
    }
    if (rowPst === 0 && rowCst === 0) {
      // No slot times at all. AF without any slot evidence is contradictory
      // (abandoned missed legs are a subset of missed legs) -- skip + flag.
      if (afVals[i][0] && String(afVals[i][0]).trim() && String(afVals[i][0]).trim() !== SENTINEL) {
        stats.afOrphanRows++;
        if (samples.af.length < 12) samples.af.push('R' + rowNum + ' AF-without-slots (' + dates[i][0] + ')');
      }
      continue;
    }

    // rowPst > 0 && rowCst === 0 && rowAnom === 0  -> PST row, SHIFT it.
    var newSlots = [];
    var cells = 0;
    for (var c2 = 0; c2 < SLOT_N; c2++) {
      var cell2 = slotVals[i][c2];
      if (!cell2) { newSlots.push(''); continue; }
      var parts = String(cell2).split(',');
      var shifted = [];
      for (var k2 = 0; k2 < parts.length; k2++) shifted.push(fmtHms(parseHms(parts[k2]) + SHIFT));
      newSlots.push(shifted.join(','));
      cells += parts.length;
    }

    // AF: follow the row's PST decision; guard sentinel + non-time tokens.
    var afCell = afVals[i][0];
    var afNew = afCell;                 // default: unchanged
    var afTrim = afCell ? String(afCell).trim() : '';
    if (afTrim && afTrim !== SENTINEL) {
      var afTokens = afTrim.split(',');
      var afShift = [], afOk = true;
      for (var a = 0; a < afTokens.length; a++) {
        var asec = parseHms(afTokens[a]);
        if (asec === null || asec + SHIFT >= 86400) { afOk = false; break; }
        afShift.push(fmtHms(asec + SHIFT));
      }
      if (afOk) { afNew = afShift.join(','); stats.afShiftedCells++; }
      else {
        stats.afUnparseable++;
        if (samples.af.length < 12) samples.af.push('R' + rowNum + ' AF non-time, left as-is (' + dates[i][0] + ')');
      }
    } else if (afTrim === SENTINEL) {
      stats.afSentinelSkipped++;
    }

    stats.shiftedRows++;
    stats.shiftedSlotCells += cells;
    if (samples.shifted.length < 12) {
      samples.shifted.push('R' + rowNum + ' (' + dates[i][0] + '): slot[0..]="' + slotVals[i].join('|').slice(0, 60) + '" -> shifted +2h');
    }
    changes.push({ rowNum: rowNum, slots: newSlots, af: afNew });
  }

  var summary = 'candidates(pre-' + DQE_TZ_SHIFT_CUTOFF_YYYYMMDD + ')=' + stats.candidates
    + ' shiftRows=' + stats.shiftedRows + ' slotCells=' + stats.shiftedSlotCells
    + ' afCells=' + stats.afShiftedCells + ' afHealed=' + stats.afHealedRows
    + ' | skipped: alreadyCST=' + stats.alreadyCstRows
    + ' mixed=' + stats.mixedRows + ' anomaly=' + stats.anomalyRows
    + ' afOrphan=' + stats.afOrphanRows + ' afSentinel=' + stats.afSentinelSkipped
    + ' afNonTime=' + stats.afUnparseable + ' unparsedDate=' + stats.unparsedDateRows;

  if (dryRun) {
    Logger.log('previewDqeOldPstTimestampShift: WOULD shift %s. \nShift samples: %s\nAlready-CST: %s\nAnomalies/mixed: %s\nAF notes: %s',
      summary, JSON.stringify(samples.shifted), JSON.stringify(samples.alreadyCst),
      JSON.stringify(samples.anomaly), JSON.stringify(samples.af));
    return { applied: false, stats: stats, samples: samples };
  }

  // Apply: rewrite ONLY changed rows (K-AC range + AF cell), as plain text.
  hrBackupBeforeApply_(ss, sheet, 'pst-shift', changes.length * (SLOT_N + 1));   // 1b
  hrReverifyRows_(sheet, rowSnap, 'repairDqeOldPstTimestampShift');   // CRT-7 / CR-1: AFTER the snapshot
  for (var x = 0; x < changes.length; x++) {
    var ch = changes[x];
    if (ch.slots) {   // PIPE-10: an AF-only heal leaves the (already CST) slots alone
      var sr = sheet.getRange(ch.rowNum, SLOT_START, 1, SLOT_N);
      sr.setNumberFormat('@');
      sr.setValues([ch.slots]);
    }
    var ar = sheet.getRange(ch.rowNum, AF_COL, 1, 1);
    ar.setNumberFormat('@');
    ar.setValue(ch.af === null || ch.af === undefined ? '' : ch.af);
  }
  SpreadsheetApp.flush();
  Logger.log('repairDqeOldPstTimestampShift: shifted %s. \nShift samples: %s\nAlready-CST (untouched): %s\nAnomalies/mixed (untouched, review): %s\nAF notes: %s\n'
    + 'If DQE_READ_SOURCE=neon or the Neon mirror is consumed, re-mirror the shifted dates with backfillDQEHistoryUpsert().',
    summary, JSON.stringify(samples.shifted), JSON.stringify(samples.alreadyCst),
    JSON.stringify(samples.anomaly), JSON.stringify(samples.af));
  return { applied: true, stats: stats, samples: samples };
}


// -- Duplicate (call_date, agent_name) row merge ----------------------------
//
// Collapses two-or-more DQE Historical Data rows that share the same
// (call_date, agent_name) into ONE row. These arise when an Orphan/Outlier Fix
// rename rewrote a stray name spelling to a canonical name that ALREADY had a
// row that day (renameHistoricalAgent_ renames in place without merging; the
// sheet reader tolerates the dual rows by SUMMING, but the Neon mirror's
// uq_dqe_history can't hold both -- so backfillDQEHistoryUpsert keeps only one
// and undercounts, and the row is left for this manual merge).
//
// Merge rules (reproduce the single row a clean rebuild would emit):
//   - total_unique / rung / missed / answered, TTT : SUMMED
//   - ATT : ANSWERED-WEIGHTED mean (sum(att*answered)/sum(answered)); simple
//           mean of the non-zero ATTs if no answered calls
//   - slots K-AC (11-29) + abandoned AD/AE/AF (30-32) : comma-concatenated
//     across the rows (a `#REBUILD` sentinel survives if a column had no
//     recoverable value)
//   - avg_abd_wait / csr_avg_abd_wait : simple mean of the non-zero values
//     (APPROXIMATE -- these are per-day averages with no stored denominator;
//     for an EXACT value, reprocess the date from Raw Data instead, where it
//     still exists)
//   - month_year / call_date / agent_name : unchanged (cols A-C are NOT
//     rewritten, so the date cell's type/format is never disturbed)
//   - queue_extensions : first non-empty across the group
//
// The merged values land on the group's FIRST row (coercion-prone cols get
// plain-text @ format first, per the number-coercion gotcha); the extra rows
// are deleted bottom-up AFTER all merged rows are written, so row numbers
// don't shift mid-loop. A completed run is idempotent (a second run finds no
// duplicates).
//
// R8-B6 -- interrupted-apply recovery. A timeout/crash between the merged-row
// writes and the deletes leaves SUMMED first rows with their duplicates still
// present (temporary double-count), and a naive re-run would group the merged
// row with the survivors and SUM AGAIN (compounding). The apply now detects
// that state per group: when every duplicate's detail tokens (K-AC slot
// timestamps + AD parent ids) are already contained, count-for-count, in the
// first row's cells, the first row is an already-merged row -- the re-run
// deletes the leftover duplicates WITHOUT re-summing. So the recovery for an
// interrupted apply is simply: run repairDqeDuplicateMerge() again. Residual
// caveat: a group whose duplicates carry NO detail tokens at all (counts-only
// rows, no slots/abandons -- rare) is unverifiable and falls back to a normal
// re-sum; such groups are logged with a caution during recovery.
//
// Usage:
//   1. Run the coercion + PST repairs FIRST if this sheet still has any
//      (repairDqeSlotTimestamps / repairDqeAbandonedIds / repairDqeOldPstTimestampShift)
//      so the slot/abandoned cells are clean text before they're concatenated.
//   2. (Recommended) previewDqeDuplicateMerge() -- logs every group + the
//      merged counts, writes NOTHING.
//   3. repairDqeDuplicateMerge() -- applies the merge + deletes the extras.
//   4. If DQE_READ_SOURCE=neon (or the mirror is consumed), re-run
//      backfillDQEHistoryUpsert() so dqe_history reflects the merged rows.
// Run OFF the daily-build window (editor-run, unlocked -- like the other
// repairs). See findDqeDuplicateRows (neonbackfill.js) for a read-only list.

/** Preview only: report what WOULD merge; no writes. */
function previewDqeDuplicateMerge() { return mergeDqeDuplicateRows_(/*dryRun=*/true); }

/** Apply the merge: collapse each duplicate (date, agent) group to one row. */
function repairDqeDuplicateMerge() {
  return hrLedgered_('repairDqeDuplicateMerge', function () { return mergeDqeDuplicateRows_(/*dryRun=*/false); });
}

function scHmsToSec_(s) {
  var t = String(s == null ? '' : s).trim();
  if (!/^\d+:\d{2}(:\d{2})?$/.test(t)) return 0;
  var p = t.split(':').map(Number);
  return p.length === 3 ? (p[0] * 3600 + p[1] * 60 + p[2]) : (p[0] * 60 + p[1]);
}

// R8-B6: TRUE when the group's first row is an ALREADY-MERGED row from an
// interrupted apply -- i.e. every duplicate row's detail tokens (K-AC slot
// timestamps, cols idx 10-28, + AD parent ids, idx 29) already appear in the
// first row's corresponding cell, counted as a MULTISET (a merged cell is the
// comma-concat of all source rows', duplicates preserved). Requires at least
// one non-empty dup token to verify positively -- counts-only groups return
// false (unverifiable; caller re-sums as normal). Any #REBUILD sentinel in
// the compared cells also returns false (the normal merge path owns sentinel
// semantics).
function scMergeAlreadyApplied_(firstRow, dupRows) {
  var REBUILD = '#REBUILD';
  var tokens = function (cell) {
    var t = String(cell == null ? '' : cell).trim();
    if (!t) return [];
    return t.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  };
  var sawAnyDupToken = false;
  for (var c = 10; c <= 29; c++) {
    var firstRaw = String(firstRow[c] == null ? '' : firstRow[c]).trim();
    if (firstRaw === REBUILD) return false;
    var avail = {};
    tokens(firstRaw).forEach(function (tk) { avail[tk] = (avail[tk] || 0) + 1; });
    for (var d = 0; d < dupRows.length; d++) {
      var dupRaw = String(dupRows[d][c] == null ? '' : dupRows[d][c]).trim();
      if (dupRaw === REBUILD) return false;
      var tks = tokens(dupRaw);
      for (var t2 = 0; t2 < tks.length; t2++) {
        sawAnyDupToken = true;
        if (!avail[tks[t2]]) return false;   // token missing (or multiset exhausted)
        avail[tks[t2]]--;
      }
    }
  }
  return sawAnyDupToken;
}
function scSecToHms_(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h + ':' + ('0' + m).slice(-2) + ':' + ('0' + s).slice(-2);
}

function mergeDqeDuplicateRows_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet) { Logger.log('DQE merge: "DQE Historical Data" not found.'); return; }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('DQE merge: sheet is empty.'); return; }

  // Same read as the upsert (getDisplayValues, 34 cols): col B (idx 1) =
  // call_date, col C (idx 2) = agent_name.
  var rowSnap = hrRowFingerprint_(sheet, [[4, 31]]);   // CRT-7 + CR-2: D..AH are rewritten
  var data = sheet.getRange(2, 1, lastRow - 1, 34).getDisplayValues();

  var groups = {};   // key -> [0-based row indexes into data]
  for (var i = 0; i < data.length; i++) {
    var r = data[i];
    if (!r[1] || !r[2]) continue;
    var cd = parseDateForNeon(r[1]);
    if (!cd) continue;
    var key = cd + '\u0000' + String(r[2]);
    (groups[key] = groups[key] || []).push(i);
  }
  var dupKeys = Object.keys(groups).filter(function (k) { return groups[k].length > 1; });
  dupKeys.sort();
  if (!dupKeys.length) { Logger.log('DQE merge: no duplicate (date, agent) rows. Nothing to do.'); return; }

  var REBUILD = '#REBUILD';
  var joinCells = function (vals) {
    var hasSentinel = false, parts = [];
    vals.forEach(function (v) {
      var t = String(v == null ? '' : v).trim();
      if (!t) return;
      if (t === REBUILD) { hasSentinel = true; return; }
      parts.push(t);
    });
    if (!parts.length && hasSentinel) return REBUILD;   // all-lost stays lost
    return parts.join(',');
  };

  var writes = [];       // { row: 1-based, vals: [31 values for cols D..AH] }
  var deleteRows = [];   // 1-based sheet rows to delete
  var summary = [];

  var recovered = 0, unverifiable = 0;
  var extraClears = [];   // PIPE-9: already-merged rows -> AI..AK blank + the Neon clear
  dupKeys.forEach(function (key) {
    var idxs = groups[key];
    var rows = idxs.map(function (i) { return data[i]; });

    // R8-B6: interrupted-apply recovery. If a previous apply wrote this
    // group's merged first row but died before deleting the duplicates, the
    // first row already CONTAINS every duplicate's detail tokens -- re-summing
    // would compound the counts. Detect that state and only delete the
    // leftover duplicates. (See the docblock above; counts-only groups are
    // unverifiable and fall through to a normal re-sum, with a caution.)
    // CRT-3 (broad-scan 2026-09-23): duplicates IDENTICAL to the first row
    // across cols D..AH are a double APPEND of the same build, not two
    // halves of an agent's day -- summing them doubles every count. The
    // detail-token check below already caught that for rows carrying missed
    // times; a counts-only (token-less) double append fell through to the
    // re-sum. Keep one, delete the rest.
    var sig = function (r) { return r.slice(3, 34).map(function (v) { return String(v == null ? '' : v).trim(); }).join('\u0001'); };
    var firstSig = sig(rows[0]);
    if (rows.slice(1).every(function (r) { return sig(r) === firstSig; })) {
      idxs.slice(1).forEach(function (i) { deleteRows.push(i + 2); });
      summary.push(key.replace('\u0000', ' / ') + '  rows ' + idxs.map(function (i) { return i + 2; }).join(',')
        + '  -> IDENTICAL (double append); keeping the first, deleting ' + (idxs.length - 1) + ' copy/copies, no re-sum');
      return;
    }
    if (scMergeAlreadyApplied_(rows[0], rows.slice(1))) {
      recovered++;
      // PIPE-9 (broad-scan 2026-10-12): the interrupted apply wrote this row
      // and died BEFORE the CRT-2 Neon clear (it runs after the deletes), so a
      // re-run that only deletes left dqe_history's pre-merge queue_split and
      // after-hours pair under COALESCE. Queue the clear -- and re-blank the
      // row's AI..AK, in case the kill landed between its two writes.
      var akParts = key.split('\u0000');
      extraClears.push({ row: idxs[0] + 2, date: akParts[0], agent: akParts[1] });
      idxs.slice(1).forEach(function (i) { deleteRows.push(i + 2); });
      summary.push(key.replace('\u0000', ' / ') + '  rows ' + idxs.map(function (i) { return i + 2; }).join(',')
        + '  -> ALREADY MERGED (interrupted apply); deleting leftover duplicate(s) only');
      return;
    }
    var groupHasDetail = rows.slice(1).some(function (r) {
      for (var c = 10; c <= 29; c++) { if (String(r[c] == null ? '' : r[c]).trim()) return true; }
      return false;
    });
    if (!groupHasDetail) unverifiable++;

    var sumUnique = 0, sumRung = 0, sumMissed = 0, sumAns = 0, sumTtt = 0;
    var attNum = 0, attDen = 0, attVals = [], aawVals = [], cawVals = [];
    rows.forEach(function (r) {
      sumUnique += parseInt(r[4]) || 0;
      sumRung   += parseInt(r[5]) || 0;
      sumMissed += parseInt(r[6]) || 0;
      var ans = parseInt(r[7]) || 0; sumAns += ans;
      sumTtt += scHmsToSec_(r[8]);
      var attSec = scHmsToSec_(r[9]);
      if (attSec > 0) { attNum += attSec * ans; attDen += ans; attVals.push(attSec); }
      var aaw = scHmsToSec_(r[32]); if (aaw > 0) aawVals.push(aaw);
      var caw = scHmsToSec_(r[33]); if (caw > 0) cawVals.push(caw);
    });
    var mean = function (arr) { return arr.length ? arr.reduce(function (a, b) { return a + b; }, 0) / arr.length : 0; };
    var attMerged = attDen > 0 ? (attNum / attDen) : mean(attVals);

    // Build the col D..AH (indices 3..33) merged slice.
    var m = rows[0].slice(3, 34);   // start from the first row's D..AH
    m[0] = rows.map(function (r) { return String(r[3] || '').trim(); }).filter(Boolean)[0] || '';  // queue exts (D)
    // NB total_unique is SUMMED across the group -- a parent rung under both
    // name spellings double-counts here. An APPROXIMATION like AG/AH below
    // (exact recovery needs the per-parent ids, which cols E-J don't carry).
    m[1] = sumUnique;                 // E total_unique
    m[2] = sumRung;                   // F total_rung
    m[3] = sumMissed;                 // G total_missed
    m[4] = sumAns;                    // H total_answered
    m[5] = scSecToHms_(sumTtt);       // I ttt
    m[6] = scSecToHms_(attMerged);    // J att
    for (var c = 10; c <= 28; c++) m[c - 3] = joinCells(rows.map(function (r) { return r[c]; }));  // K-AC slots

    // T-1: AD/AE/AF are POSITIONALLY PAIRED (the F-2 lockstep contract:
    // AF[i]'s timestamp belongs to AD[i]'s parent call -- the "↳ path"
    // journey drill hangs on it). The old per-row joinCells concatenation
    // broke the pairing whenever an earlier row carried unpaired-parent AD
    // appends (AD longer than AE/AF): every later AF timestamp then paired
    // against the wrong AD id and the drill opened a DIFFERENT caller's
    // journey. Rebuild the three columns the way a clean rebuild emits them:
    // ONE merged, chronologically-sorted paired list, then the unpaired
    // parent ids appended to AD only. Rows whose detail is #REBUILD-lost are
    // skipped (partial data from clean rows wins, matching joinCells'
    // sentinel rule); all-lost stays #REBUILD.
    var t1Pairs = [], t1Unpaired = [], t1Lost = 0, t1Clean = 0, t1Dropped = 0;
    rows.forEach(function (r) {
      var adRaw = String(r[29] == null ? '' : r[29]).trim();
      var aeRaw = String(r[30] == null ? '' : r[30]).trim();
      var afRaw = String(r[31] == null ? '' : r[31]).trim();
      if (adRaw === REBUILD || aeRaw === REBUILD || afRaw === REBUILD) { t1Lost++; return; }
      if (adRaw || aeRaw || afRaw) t1Clean++;
      var ad = adRaw ? adRaw.split(',') : [];
      var ae = aeRaw ? aeRaw.split(',') : [];
      var af = afRaw ? afRaw.split(',') : [];
      var paired = Math.min(ad.length, ae.length, af.length);
      // Defensive on corrupt (pre-F-2) rows where AE/AF outrun AD: a pair
      // without a parent id can't feed the drill -- dropped + logged.
      t1Dropped += Math.min(ae.length, af.length) - paired;
      for (var pi = 0; pi < paired; pi++) {
        t1Pairs.push({ id: String(ad[pi]).trim(), mid: String(ae[pi]).trim(),
                       t: String(af[pi]).trim(), sec: scHmsToSec_(af[pi]) });
      }
      for (var ui = paired; ui < ad.length; ui++) {
        var uid = String(ad[ui]).trim();
        if (uid) t1Unpaired.push(uid);
      }
    });
    t1Pairs.sort(function (a, b) { return a.sec - b.sec; });   // V8 sort is stable: ties keep source order
    var t1AllLost = (t1Clean === 0 && t1Lost > 0);
    m[29 - 3] = t1AllLost ? REBUILD
      : t1Pairs.map(function (p) { return p.id; }).concat(t1Unpaired).join(',');   // AD parent ids
    m[30 - 3] = t1AllLost ? REBUILD
      : t1Pairs.map(function (p) { return p.mid; }).join(',');                     // AE missed ids
    m[31 - 3] = t1AllLost ? REBUILD
      : t1Pairs.map(function (p) { return p.t; }).join(',');                       // AF missed times
    if (t1Dropped > 0) {
      Logger.log('DQE merge [' + key + ']: dropped ' + t1Dropped
        + ' unpairable AE/AF tail entr' + (t1Dropped === 1 ? 'y' : 'ies')
        + ' (source row had more times than parent ids -- pre-F-2 corruption).');
    }
    m[32 - 3] = scSecToHms_(mean(aawVals));   // AG avg_abd_wait (approx)
    m[33 - 3] = scSecToHms_(mean(cawVals));   // AH csr_avg_abd_wait (approx)

    var firstRow1 = idxs[0] + 2;
    // CRT-2: the (date, agent) key rides along so the Neon twin of the AI..AK
    // clear below can target exactly the rows this merge rewrote.
    var keyParts = key.split('\u0000');
    writes.push({ row: firstRow1, vals: m, date: keyParts[0], agent: keyParts[1] });
    idxs.slice(1).forEach(function (i) { deleteRows.push(i + 2); });
    summary.push(key.replace('\u0000', ' / ') + '  rows ' + idxs.map(function (i) { return i + 2; }).join(',')
      + '  -> answered=' + sumAns + ' rung=' + sumRung + ' missed=' + sumMissed + ' unique=' + sumUnique);
  });

  Logger.log('DQE merge: ' + dupKeys.length + ' duplicate key(s), ' + deleteRows.length
    + ' extra row(s) to remove.'
    + (recovered ? '  [' + recovered + ' group(s) = interrupted-apply recovery: delete-only, no re-sum]' : '')
    + (unverifiable ? '  [CAUTION: ' + unverifiable + ' counts-only group(s) have no detail tokens -- an'
      + ' interrupted prior apply on those could not be detected; if this run follows a crash,'
      + ' spot-check them against Raw Data before trusting the sums]' : '')
    + (dryRun ? '  [DRY RUN -- no writes]' : ''));
  summary.slice(0, 50).forEach(function (s) { Logger.log('  ' + s); });
  if (summary.length > 50) Logger.log('  ...and ' + (summary.length - 50) + ' more.');

  if (dryRun) { Logger.log('DQE merge: dry run only. Run repairDqeDuplicateMerge() to apply.'); return; }

  // Plain-text-protect the coercion-prone cols on each target row, then write
  // cols D..AH only (A-C untouched -> no date-cell coercion).
  hrBackupBeforeApply_(ss, sheet, 'duplicate-merge', writes.length * 31 + deleteRows.length * sheet.getLastColumn());   // 1b
  hrReverifyRows_(sheet, rowSnap, 'repairDqeDuplicateMerge');   // CRT-7 / CR-1: AFTER the snapshot
  writes.forEach(function (w) {
    sheet.getRange(w.row, 4).setNumberFormat('@');           // D queue exts
    sheet.getRange(w.row, 11, 1, 19).setNumberFormat('@');   // K-AC slots
    sheet.getRange(w.row, 30, 1, 3).setNumberFormat('@');    // AD/AE/AF
    sheet.getRange(w.row, 4, 1, 31).setValues([w.vals]);
    // Sub-queue Phase 1: cols D..AH above were RECOMPUTED from the merged
    // duplicates, but col AI (Queue Split) still holds the FIRST row's split
    // -- now describing a smaller rollup than the row it sits on. Clear it
    // rather than leave it stale: '' is the documented "never computed" state,
    // so a reader falls back to the rollup and marks the date, which is
    // correct. A merged row is rare and can be re-split by rebuilding the date
    // while it is still inside the Call_Legs window. Batch 3: the after-hours
    // pair AJ/AK is cleared the same way -- blank mirrors as NULL ("never
    // captured"), so a rebuild inside the window re-captures it; summing the
    // duplicates would double a double-append and the rollup's own dedup
    // rules do not reach these columns.
    var extraCols = Math.min(37, sheet.getMaxColumns()) - 34;
    if (extraCols > 0) sheet.getRange(w.row, 35, 1, extraCols).setValues([new Array(extraCols).fill('')]);
  });
  extraClears.forEach(function (x) {   // PIPE-9: same AI..AK clear, no re-sum
    var xCols = Math.min(37, sheet.getMaxColumns()) - 34;
    if (xCols > 0) sheet.getRange(x.row, 35, 1, xCols).setValues([new Array(xCols).fill('')]);
  });
  SpreadsheetApp.flush();
  // Delete extras bottom-up so earlier deletions don't shift later row numbers.
  deleteRows.sort(function (a, b) { return b - a; }).forEach(function (rn) { sheet.deleteRow(rn); });

  // CRT-2 (broad-scan 2026-09-23, Batch 11): the sheet's AI..AK are now blank,
  // but blank mirrors as NULL and every dqe_history upsert COALESCEs those three
  // columns (so a sheet-sourced NULL never erases a stored split). That rule is
  // right for a pre-Phase-1 row and WRONG here: the follow-up
  // backfillDQEHistoryUpsert() would keep Neon's pre-merge queue_split and
  // after-hours pair beside the re-summed rollup -- a split describing a
  // smaller day than the row it sits on. So clear the Neon twin explicitly for
  // exactly the merged keys. Best-effort: the sheet is the authority and is
  // already correct; an unreachable Neon is named in the log with the fix.
  var neonClear = scClearNeonMergeExtras_(writes.concat(extraClears)   // PIPE-9: + already-merged keys
    .filter(function (w) { return w.date && w.agent; })
    .map(function (w) { return { date: w.date, agent: w.agent }; }));

  Logger.log('DQE merge: merged ' + dupKeys.length + ' group(s), deleted ' + deleteRows.length + ' row(s).\n'
    + 'If DQE_READ_SOURCE=neon (or the mirror is consumed), re-run backfillDQEHistoryUpsert() to refresh dqe_history.');
  return { applied: true, merged: dupKeys.length, deleted: deleteRows.length, neonExtrasCleared: neonClear };
}

/**
 * CRT-2: NULL dqe_history's queue_split + after-hours pair for the given
 * (ISO date, agent) keys -- the Neon twin of the merge's AI..AK clear, which
 * the upsert's COALESCE cannot express. Returns { status, cleared }:
 * 'none' (no keys), 'ok', 'unreachable' (NEON_* unset / down) or 'error'.
 * Never throws; the sheet merge it follows has already been applied.
 */
function scClearNeonMergeExtras_(keys) {
  if (!keys || !keys.length) return { status: 'none', cleared: 0 };
  var conn = (typeof getReachableNeonConn_ === 'function') ? getReachableNeonConn_() : null;
  if (!conn) {
    Logger.log('DQE merge (CRT-2): Neon unreachable -- dqe_history still holds the PRE-merge '
      + 'queue_split / after-hours values for ' + keys.length + ' merged row(s). When Neon is back, '
      + 'NULL those three columns for: ' + keys.map(function (k) { return k.date + ' / ' + k.agent; }).join('; ')
      + ' (the upsert COALESCEs them and cannot clear them), then run backfillDQEHistoryUpsert().');
    return { status: 'unreachable', cleared: 0 };
  }
  try {
    var stmt = conn.prepareStatement('UPDATE dqe_history SET queue_split = NULL, '
      + 'after_hours_answered = NULL, after_hours_ttt = NULL '
      + 'WHERE call_date = ?::date AND agent_name = ?');
    stmt.setQueryTimeout(30);   // NTQ-2: 60 was refused, so this clean-up always failed
    keys.forEach(function (k) {
      stmt.setString(1, k.date);
      stmt.setString(2, k.agent);
      stmt.addBatch();
    });
    var counts = stmt.executeBatch() || [];
    stmt.close();
    var cleared = 0;
    for (var i = 0; i < counts.length; i++) cleared += Math.max(0, Number(counts[i]) || 0);
    Logger.log('DQE merge (CRT-2): cleared queue_split + after-hours on ' + cleared
      + ' dqe_history row(s) for ' + keys.length + ' merged key(s).');
    return { status: 'ok', cleared: cleared };
  } catch (e) {
    Logger.log('DQE merge (CRT-2): Neon clear FAILED (' + (e && e.message ? e.message : e)
      + ') -- dqe_history keeps the pre-merge queue_split / after-hours for the merged rows; '
      + 'NULL them by hand before trusting a Neon-read split.');
    return { status: 'error', cleared: 0 };
  } finally {
    try { conn.close(); } catch (ce) {}
  }
}


// ============================================================================
// Phase 0 -- historical date-column CENSUS (read-only, writes nothing).
// ----------------------------------------------------------------------------
// Answers two questions per historical sheet, which together decide whether a
// `.sort({column: <date>})` can produce chronological order at all:
//
//   1. Is the date column SINGLE-TYPED?  Sheets sorts numeric/Date cells as one
//      group and text cells as another, so a MIXED column sorts into
//      dates-then-text -- each half ascending, the whole thing wrong. Worse, it
//      then LOOKS sorted to a naive "is it non-decreasing?" check, which is why
//      the sortedness test below is "single-typed AND ordered", never just
//      ordered.
//   2. Is it actually in date order right now?
//
// Why it spans five sheets: only DQE sorts itself on every write
// (buildDQEHistoricalData.js, col B). On the daily / Manual Export path CDR
// sorts CONDITIONALLY (autoImport.js -- and only against the last row, so it
// cannot repair pre-existing disorder), while Q Path / QCD / CSR Transfer
// never sort at all. The bulk path sorts all four. Reprocessing a single date
// goes through the daily path (Operator State #56), which is exactly when rows
// land out of order.
//
// DATE RESOLUTION: cells are typed from getValues() but resolved to an ISO date
// through parseDateForNeon() on the DISPLAY value -- the same single resolver
// every other cdr-report sheet reader uses (nmReadDateRowsTail_, the backfills,
// the merge repair). This file deliberately does NOT add a sixth hand-mirrored
// date parser. One consequence is worth reading the output for: a numeric
// SERIAL cell carrying a numeric (not date) number format displays as a bare
// number, which parseDateForNeon cannot resolve -- such rows land in `unparsed`
// rather than being silently guessed at. That count IS the finding: those rows
// need a serial-aware repair, not a sort.
//
// Phase 0b: two more read-only signals, because the first live run found a
// clean ERA SPLIT (22,469 Date rows, then 9,442 text rows, in date order by
// the accident that the type boundary coincided with an era boundary) but
// could not say WHEN it started or WHY the current writer emits text:
//   - per-type ISO min/max, so the boundary is a DATE, not a row number;
//   - per-type NUMBER-FORMAT histogram (getNumberFormats), which separates
//     "the cells are plain-text-formatted, so a coercible string stays text"
//     from "the writer's string changed". Phase 1 hangs on that distinction:
//     setting a Date into an '@' cell does not coerce back, it displays the
//     serial, so the repair must reset the format FIRST and the writer must
//     format its own write range. The format read is best-effort -- a throw
//     leaves `formats: null` and the rest of the census stands.
//
// Usage: run previewHistoricalDateColumns() from the Run dropdown. It logs a
// per-sheet report and returns the structured census.

var HISTORICAL_DATE_COLUMNS_ = [
  { sheet: 'DQE Historical Data',          dateCol: 2 },
  { sheet: 'QCD Historical Data',          dateCol: 3 },
  { sheet: 'CDR Historical Data',          dateCol: 3 },
  { sheet: 'CSR Transfer Historical Data', dateCol: 3 },
  { sheet: 'Q Path Historical Data',       dateCol: 3 },
];

// Cap on per-category examples carried in the report (keeps the log readable
// and the returned object small on a sheet where every row is a finding).
var HD_SCAN_SAMPLE_CAP_ = 8;

/** Read-only census of every historical sheet's date column. Writes nothing. */
function previewHistoricalDateColumns() {
  return scanHistoricalDateColumns_();
}

// Classify a RAW cell value (getValues()) by storage type. The serial window
// mirrors the plausibility range the dashboard's rowDateIso_ uses (~1982-2100)
// so a small integer is not read as a date; out-of-window numbers are reported
// as 'number' rather than being folded in, so the threshold never hides a row.
function hdCellType_(v) {
  if (v === null || v === undefined || v === '') return 'blank';
  if (v instanceof Date) return isNaN(v.getTime()) ? 'invalid-date' : 'date';
  if (typeof v === 'number') return (v > 30000 && v < 100000) ? 'serial' : 'number';
  if (typeof v === 'string') {
    var s = v.trim();
    if (!s) return 'blank';
    if (/^\d{4}-\d{2}-\d{2}$/.test(s))        return 'text:iso';
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s))  return 'text:mdy';
    if (/^\d{1,2}\/\d{1,2}\/\d{2}$/.test(s))  return 'text:mdy2';
    return 'text:other';
  }
  return 'other';
}

function scanHistoricalDateColumns_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var out = { scannedAt: new Date().toISOString(), sheets: [] };
  HISTORICAL_DATE_COLUMNS_.forEach(function (spec) {
    out.sheets.push(hdScanOneSheet_(ss, spec));
  });
  hdLogCensus_(out);
  return out;
}

function hdScanOneSheet_(ss, spec, opts) {
  var res = {
    sheet: spec.sheet, dateCol: spec.dateCol, rows: 0,
    types: {}, typeRanges: {}, formats: {}, singleTyped: null, ordered: null,
    inversions: 0, inversionSamples: [], unparsed: 0, unparsedSamples: [],
    tzSplit: 0, tzSplitSamples: [],
    minIso: null, maxIso: null, verdict: 'MISSING', ms: 0,
  };
  var t0 = Date.now();
  var sheet = ss.getSheetByName(spec.sheet);
  if (!sheet) return res;
  // R46: a Date cell must read the SAME calendar day in the spreadsheet TZ
  // (what the sheet displays and what the dashboard's rowDateIso_ resolves)
  // and in the script TZ (what a `new Date(y, m-1, d)` writer meant). A cell
  // whose instant is script-TZ midnight in a spreadsheet one hour behind reads
  // a day EARLY on the sheet side while parsing as a perfectly valid date --
  // the shape the first Phase 1 repair wrote 9,516 times, and the reason its
  // acceptance census said CLEAN. Checked on the raw value; the display path
  // below cannot see it.
  var ssTz = ss.getSpreadsheetTimeZone();
  var scriptTz = Session.getScriptTimeZone();

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { res.verdict = 'EMPTY'; res.ms = Date.now() - t0; return res; }

  var n = lastRow - 1;
  res.rows = n;
  // Two reads of ONE column: raw values carry the storage type, display values
  // are what parseDateForNeon consumes (INV-02 discipline -- never String() a
  // getValues() date cell to decide what it says).
  var vals  = sheet.getRange(2, spec.dateCol, n, 1).getValues();
  var disp  = sheet.getRange(2, spec.dateCol, n, 1).getDisplayValues();
  // Phase 0b: the cells' number formats -- the signal that tells a
  // plain-text-formatted column apart from a writer emitting text. Best
  // effort: this is the secondary signal, so a throw must not cost the census.
  var fmts = null;
  if (opts && opts.skipFormats) {
    res.formats = null;   // Batch 4: the nightly check does not need the histogram
  } else {
    try { fmts = sheet.getRange(2, spec.dateCol, n, 1).getNumberFormats(); }
    catch (e) { res.formats = null; }
  }
  // Batch 4: the R46 predicate is memoized per distinct INSTANT. A sheet has
  // ~600 distinct date instants, not 32k rows, and the per-row formatDate
  // pair was the whole cost of this scan (~49 s on DQE, measured 2026-09-11)
  // -- too slow for a nightly job. Same answer per row, one lookup per row.
  var tzMemo = {};

  var prevIso = null;
  for (var i = 0; i < n; i++) {
    var rowNum = i + 2;
    var raw = vals[i][0];
    var type = hdCellType_(raw);
    res.types[type] = (res.types[type] || 0) + 1;
    var range = res.typeRanges[type];
    if (!range) {
      range = res.typeRanges[type] = { firstRow: rowNum, lastRow: rowNum, minIso: null, maxIso: null };
    } else {
      range.lastRow = rowNum;
    }
    if (fmts && res.formats) {
      var f = String(fmts[i][0] == null ? '' : fmts[i][0]);
      var byFmt = res.formats[type] || (res.formats[type] = {});
      byFmt[f] = (byFmt[f] || 0) + 1;
    }

    if (type === 'blank') continue;

    if (type === 'date') {
      var tzKey = raw.getTime();
      var days = tzMemo[tzKey];
      if (!days) {
        days = tzMemo[tzKey] = {
          sheet:  Utilities.formatDate(raw, ssTz, 'yyyy-MM-dd'),
          script: Utilities.formatDate(raw, scriptTz, 'yyyy-MM-dd'),
        };
      }
      if (days.sheet !== days.script) {
        res.tzSplit++;
        if (res.tzSplitSamples.length < HD_SCAN_SAMPLE_CAP_) {
          res.tzSplitSamples.push({ row: rowNum, sheet: days.sheet, script: days.script });
        }
      }
    }

    var display = String(disp[i][0] == null ? '' : disp[i][0]);
    // A serial cell carrying a NUMERIC (not date) number format displays as a
    // bare number ("45726"). Since Batch 4 parseDateForNeon itself refuses a
    // bare number (its `new Date(s)` fallback used to read it as the YEAR
    // 45726 -- a valid-looking ISO that would have landed in maxIso and hidden
    // the very rows this census exists to find), so every one of its ~30
    // callers gets the guard and this scan no longer carries its own copy. An
    // unreadable cell is a finding: it lands in `unparsed`.
    var iso = parseDateForNeon(display);
    if (!iso) {
      res.unparsed++;
      if (res.unparsedSamples.length < HD_SCAN_SAMPLE_CAP_) {
        res.unparsedSamples.push({ row: rowNum, type: type, display: display });
      }
      continue;
    }
    if (!res.minIso || iso < res.minIso) res.minIso = iso;
    if (!res.maxIso || iso > res.maxIso) res.maxIso = iso;
    if (!range.minIso || iso < range.minIso) range.minIso = iso;
    if (!range.maxIso || iso > range.maxIso) range.maxIso = iso;
    if (prevIso && iso < prevIso) {
      res.inversions++;
      if (res.inversionSamples.length < HD_SCAN_SAMPLE_CAP_) {
        res.inversionSamples.push({ row: rowNum, prev: prevIso, cur: iso });
      }
    }
    prevIso = iso;
  }

  var presentTypes = Object.keys(res.types).filter(function (t) { return t !== 'blank'; });
  res.singleTyped = presentTypes.length <= 1;
  // DD-7 (broad-scan 2026-09-17): single-typed is NOT enough for a sort -- an
  // all-TEXT date column is single-typed and Sheets sorts it LEXICALLY
  // ('10/1/2026' before '9/1/2026'), so the nightly sort would reorder it
  // wrongly, the re-scan would catch it AFTER the fact, and it would repeat
  // every night. Only a Date / serial column is chronologically sortable.
  res.dateTyped = res.singleTyped
    && (presentTypes.length === 0 || presentTypes[0] === 'date' || presentTypes[0] === 'serial');
  res.ordered = res.inversions === 0;
  res.verdict = hdVerdict_(res);
  res.ms = Date.now() - t0;
  return res;
}

function hdVerdict_(res) {
  if (!res.rows) return 'EMPTY';
  var flags = [];
  if (!res.singleTyped) flags.push('MIXED-TYPE');
  if (!res.ordered)     flags.push('UNSORTED');
  if (res.unparsed)     flags.push('UNPARSED');
  if (res.tzSplit)      flags.push('TZ-SPLIT');
  return flags.length ? flags.join('+') : 'CLEAN';
}

function hdLogCensus_(census) {
  var lines = ['Historical date-column census (read-only) -- ' + census.scannedAt];
  census.sheets.forEach(function (s) {
    lines.push('');
    lines.push('== ' + s.sheet + ' (col ' + s.dateCol + ') -- ' + s.verdict
      + ' -- ' + s.rows + ' data rows, ' + s.ms + 'ms');
    if (s.verdict === 'MISSING' || s.verdict === 'EMPTY') return;
    lines.push('   range: ' + (s.minIso || '?') + ' .. ' + (s.maxIso || '?'));
    Object.keys(s.types).sort().forEach(function (t) {
      var r = s.typeRanges[t];
      var span = r.minIso ? ', ' + r.minIso + '..' + r.maxIso : '';
      var fm = s.formats && s.formats[t];
      var fmStr = fm
        ? ', formats: ' + Object.keys(fm).sort().map(function (k) {
            return JSON.stringify(k) + '\u00d7' + fm[k];
          }).join(' ')
        : (s.formats === null ? ', formats: (unreadable)' : '');
      lines.push('   type ' + t + ': ' + s.types[t] + ' cell(s), rows '
        + r.firstRow + '-' + r.lastRow + span + fmStr);
    });
    if (s.formats && s.formats['text:mdy'] && s.formats['text:mdy']['@']) {
      lines.push('   ** ' + s.formats['text:mdy']['@'] + ' text cell(s) sit in PLAIN-TEXT (@) '
        + 'formatted cells: a coercible date string stays text there. The repair '
        + 'must reset the format BEFORE writing Dates, and the writer must format '
        + 'its own write range (Phase 1).');
    }
    if (!s.singleTyped) {
      lines.push('   ** MIXED TYPE -- a sort on this column CANNOT order it '
        + 'chronologically (Sheets groups numeric/Date before text), and the '
        + 'result still reads as "sorted". Normalize before sorting.');
    }
    if (s.tzSplit) {
      var tzs = s.tzSplitSamples[0];
      lines.push('   ** TZ-SPLIT: ' + s.tzSplit + ' Date cell(s) read a DIFFERENT calendar day in the '
        + 'spreadsheet TZ than in the script TZ (first: row ' + tzs.row + ', sheet ' + tzs.sheet
        + ' / script ' + tzs.script + '). The instant is not midnight in the spreadsheet TZ, so '
        + 'the sheet, the dashboard and every display-value reader key these rows a day off. '
        + 'DQE: run previewDqeDateNormalize() / repairDqeDateNormalize() (it re-anchors them). '
        + 'Another sheet: its writer builds Dates in the script TZ -- see dateAtSheetMidnight_ (R46).');
    }
    if (s.inversions) {
      lines.push('   ** ' + s.inversions + ' inversion(s); first '
        + s.inversionSamples.length + ':');
      s.inversionSamples.forEach(function (x) {
        lines.push('      row ' + x.row + ': ' + x.prev + ' -> ' + x.cur);
      });
    }
    if (s.unparsed) {
      lines.push('   ** ' + s.unparsed + ' cell(s) no date resolver could read '
        + '(these need a repair, not a sort); first ' + s.unparsedSamples.length + ':');
      s.unparsedSamples.forEach(function (x) {
        lines.push('      row ' + x.row + ' [' + x.type + ']: "' + x.display + '"');
      });
    }
  });
  Logger.log(lines.join('\n'));
}


// ============================================================================
// Phase 1 -- DQE col B normalization: text "M/D/YYYY" -> Date (one-time).
// ----------------------------------------------------------------------------
// The 2026-09-10 census (previewHistoricalDateColumns, above) found col B of
// "DQE Historical Data" split at the 2026-03-09 pipeline cutover: 22,469 Date
// cells before it, 9,442 TEXT cells after, all in automatic-format cells --
// the current build's coercible "M/D/YYYY" string simply was not coerced. A
// mixed column cannot be sorted chronologically (Sheets groups Date before
// text), so the build's after-write sort only ordered the sheet by the
// accident that every Date row was older than every text row; the first
// reprocess of a pre-cutover date would have landed a text row after every
// Date row. The build now writes col B as a Date (buildDQEHistoricalData.js,
// both INV-16 copies); this converts the rows already written as text.
//
// What it does NOT do, on purpose:
//   - no number-format writes: the cells are automatic-format and a Date
//     value displays as a date there (the census checked -- an '@' cell would
//     have needed a reset first, and would have shown the serial otherwise);
//   - no Neon re-mirror: the DATES are unchanged, only the cell type. Every
//     Neon writer reads col B through getDisplayValues, which is "3/9/2026"
//     either way;
//   - no partial run: if ANY non-blank cell is neither a Date nor exactly the
//     "M/D/YYYY" shape the census certified, the apply REFUSES the whole run
//     and names the cells. Converting around a stray cell would leave the
//     column mixed -- and unsortable -- while looking repaired.
//
// The Date is built exactly as the writer builds callDateObj since R46:
// midnight in the SPREADSHEET's timezone (`dateAtSheetMidnight_`, via
// dqeDateFromMdy_ below) -- NOT `new Date(Y, M-1, D)`, which is script-TZ
// midnight and renders as 23:00 of the previous day from March to November
// (the R46 shift; CR-8 corrected this paragraph, which still prescribed it).
// A repaired cell is therefore indistinguishable from one the build writes,
// which is what lets the two eras sort as one -- pinned as a shared property
// in pipeline-build.test.js (writer) and historical-date-columns.test.js
// (repair).
//
// After a successful apply the sheet is sorted once by col B -- the sort the
// build already runs after every write, now able to work. That reorders rows,
// so a mid-run DQE backfill's T-8 fingerprinted resume pointer restarts from 0
// on its next run (harmless: every backfill is ON CONFLICT idempotent).
//
// Usage: previewDqeDateNormalize() (writes nothing; logs counts + any cells it
// would refuse), then repairDqeDateNormalize(). Run outside the import window.

/** Preview only: count what WOULD convert and list any cell that blocks the apply. */
function previewDqeDateNormalize() {
  return normalizeDqeDateColumn_(/*dryRun=*/true);
}

/** Apply: convert every "M/D/YYYY" text cell in col B to a Date, then sort by col B. */
function repairDqeDateNormalize() {
  return hrLedgered_('repairDqeDateNormalize', function () { return normalizeDqeDateColumn_(/*dryRun=*/false); });
}

// The instant is midnight in the SPREADSHEET's timezone -- the writer's own
// construction since R46 (`dateAtSheetMidnight_`, buildDQEHistoricalData.js),
// so a repaired cell is indistinguishable from one the build writes. NOT
// `new Date(Y, M-1, D)`: that is script-TZ midnight, which the sheet renders as
// 23:00 of the previous day (the first live run's shift). Stricter than the
// build in one way -- a calendar round-trip check refuses "2/30/2026", which
// `new Date` would silently roll to March 2.
function dqeDateFromMdy_(display, tz) {
  var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(display == null ? '' : display).trim());
  if (!m) return null;
  var mo = parseInt(m[1], 10), da = parseInt(m[2], 10), yr = parseInt(m[3], 10);
  var d = new Date(yr, mo - 1, da);
  if (isNaN(d.getTime())) return null;
  if (d.getFullYear() !== yr || d.getMonth() !== mo - 1 || d.getDate() !== da) return null;
  return dateAtSheetMidnight_(tz || SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), yr, mo, da);
}

function normalizeDqeDateColumn_(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet) throw new Error('normalizeDqeDateColumn_: "DQE Historical Data" not found.');
  var ssTz = ss.getSpreadsheetTimeZone();
  var scriptTz = Session.getScriptTimeZone();
  var out = { applied: false, scanned: 0, alreadyDate: 0, blank: 0, converted: 0,
              reanchored: 0, reanchorRange: null, refused: [], backup: null };
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('DQE date normalize: no data rows.'); return out; }

  var n = lastRow - 1;
  out.scanned = n;
  // Typed from getValues, resolved from the DISPLAY (INV-02 discipline; and the
  // census classifier hdCellType_ is reused so "what counts as text:mdy" has
  // exactly one definition in this file).
  var rowSnap = hrRowFingerprint_(sheet);   // CRT-7 (col B, the column it rewrites, is already in the keys)
  var vals = sheet.getRange(2, 2, n, 1).getValues();
  var disp = sheet.getRange(2, 2, n, 1).getDisplayValues();
  var targets = [];   // { row, date } in row order
  for (var i = 0; i < n; i++) {
    var raw = vals[i][0];
    var type = hdCellType_(raw);
    if (type === 'blank') { out.blank++; continue; }
    var display = String(disp[i][0] == null ? '' : disp[i][0]).trim();
    var d = null;
    if (type === 'date') {
      // Already midnight in the spreadsheet TZ: the shape the writer (R46) and
      // this repair produce, and the old pipeline's coerced-string rows.
      if (Utilities.formatDate(raw, ssTz, 'HH:mm') === '00:00') { out.alreadyDate++; continue; }
      // R46: midnight in the SCRIPT TZ but not the sheet's -- the first live
      // run's construction (and the writer's, until the same fix). Its calendar
      // day is unambiguous in the script TZ; re-anchor to sheet midnight of
      // that day. Any other time-of-day is unknown provenance: refused.
      if (Utilities.formatDate(raw, scriptTz, 'HH:mm') === '00:00') {
        var iso = Utilities.formatDate(raw, scriptTz, 'yyyy-MM-dd');
        d = dateAtSheetMidnight_(ssTz, +iso.slice(0, 4), +iso.slice(5, 7), +iso.slice(8, 10));
        if (d) {
          out.reanchored++;
          var rr = out.reanchorRange || (out.reanchorRange = { firstRow: i + 2, lastRow: i + 2, minIso: iso, maxIso: iso });
          rr.lastRow = i + 2;
          if (iso < rr.minIso) rr.minIso = iso;
          if (iso > rr.maxIso) rr.maxIso = iso;
          targets.push({ row: i + 2, date: d });
          continue;
        }
      }
      out.refused.push({ row: i + 2, type: 'date:time', display: display });
      continue;
    }
    d = (type === 'text:mdy') ? dqeDateFromMdy_(display, ssTz) : null;
    if (!d) { out.refused.push({ row: i + 2, type: type, display: display }); continue; }
    out.converted++;
    targets.push({ row: i + 2, date: d });
  }

  var rr0 = out.reanchorRange;
  var head = 'DQE date normalize (' + (dryRun ? 'PREVIEW' : 'APPLY') + '): ' + n + ' rows -- '
    + out.alreadyDate + ' already Date at sheet midnight, ' + out.blank + ' blank, '
    + out.converted + ' text "M/D/YYYY" to convert, '
    + out.reanchored + ' Date cell(s) at script-TZ midnight to re-anchor'
    + (rr0 ? ' (rows ' + rr0.firstRow + '-' + rr0.lastRow + ', ' + rr0.minIso + '..' + rr0.maxIso + ')' : '')
    + ', ' + out.refused.length + ' refused.';
  if (out.refused.length) {
    var sample = out.refused.slice(0, 12).map(function (r) {
      return 'row ' + r.row + ' [' + r.type + '] "' + r.display + '"';
    }).join('; ');
    Logger.log(head + '\n** REFUSING: cells that are neither a Date at sheet or script midnight nor '
      + '"M/D/YYYY" text -- converting around them would leave col B mixed and unsortable while '
      + 'looking repaired. Re-run previewHistoricalDateColumns() and repair these first: ' + sample);
    return out;
  }
  if (dryRun || !targets.length) {
    Logger.log(head + (dryRun ? ' (nothing written)' : ' Nothing to convert.'));
    return out;
  }

  // 1b: snapshot first (one cell per target).
  out.backup = hrBackupBeforeApply_(ss, sheet, 'date-normalize', targets.length);
  hrReverifyRows_(sheet, rowSnap, 'repairDqeDateNormalize');   // CRT-7 / CR-1: AFTER the snapshot
  // Write in contiguous row runs so one setValues covers each block (the live
  // sheet is one 9,442-row block; a scattered case still works, just slower).
  var runStart = 0;
  for (var j = 1; j <= targets.length; j++) {
    if (j === targets.length || targets[j].row !== targets[j - 1].row + 1) {
      var run = targets.slice(runStart, j);
      sheet.getRange(run[0].row, 2, run.length, 1)
           .setValues(run.map(function (t) { return [t.date]; }));
      runStart = j;
    }
  }
  SpreadsheetApp.flush();
  // The build's own after-write sort, now over a single-typed column.
  sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).sort({ column: 2, ascending: true });
  out.applied = true;
  Logger.log(head + '\nWrote ' + targets.length + ' cell(s) (' + out.converted + ' converted, '
    + out.reanchored + ' re-anchored) and sorted col B ascending. No Neon re-mirror needed '
    + '(the calendar dates are unchanged). Re-run previewHistoricalDateColumns(): DQE should '
    + 'now read CLEAN with no TZ-SPLIT line, and its latest date should be the latest build.'
    + (out.backup ? ' Snapshot: "' + out.backup.tab + '" in ' + out.backup.url + '.' : ''));
  return out;
}


// ============================================================================
// Phase 2 -- NIGHTLY CHECK-AND-SORT (roadmap Batch 4; date-column plan §Phase 2).
// ----------------------------------------------------------------------------
// The compensating control for the writers that append out of date order:
// the daily / Manual Export path appends at the bottom (Operator State #56 is
// exactly when older dates land after newer ones), only DQE sorts itself, and
// the bulk path's own sorts could fail invisibly (console.warn -- fixed
// alongside this: autoImport.js now logs a `historicalSort:<sheet>` FAILURE
// row). Every night, for each of the five sheets:
//
//   1. Run the census scan (hdScanOneSheet_) -- "single-typed AND in date
//      order AND no TZ split", never just ordered, because a MIXED column
//      that has been sorted reads as non-decreasing while being wrong.
//   2. CLEAN -> success row, nothing written. Most nights, every sheet.
//   3. Single-typed but UNSORTED -> sort on the date column, re-scan, success
//      row saying so ("sorted -- N inversion(s)"). A sheet that needs this
//      EVERY night is a writer regressing; the Health page's historical-sort
//      row says which one.
//   4. MIXED-TYPE / TZ-SPLIT / UNPARSED -> REFUSED, failure row. A sort
//      cannot fix those (it would produce the wrong order and then look
//      sorted); they need previewHistoricalDateColumns() + the matching
//      repair.
//
// Flag-gated on HISTORICAL_SORT_ENABLED (this project's store -- the
// dashboard's PROP_REGISTRY_ does not extend here), installed from the CDR
// Tools menu (daily ~3 AM, before the ~7 AM builds). The outcome travels to
// the dashboard's Health page as Pipeline Health rows (INV-44 step family
// `historicalSort:<DQE|QCD|CDR|CSR|QPath>` -- the labels the bulk path uses),
// since cdr-report's Script Properties are not the dashboard's.
//
// DEFERS a sheet while a backfill *_RESUME pointer INTO THAT SHEET is set: a
// sort invalidates the T-8 fingerprinted pointers (safe -- the run restarts
// from 0 -- but a nightly reset would keep a multi-run backfill from ever
// finishing). CRT-6 (broad-scan 2026-09-23): it used to defer ALL five sheets
// on ANY pointer, so one abandoned DQE upsert pointer kept QCD / CSR / Q Path
// unsorted indefinitely while every row read "skipped" (success). Now only
// the indexed sheet waits, and a pointer older than
// HISTORICAL_SORT_STALE_POINTER_DAYS_ turns its deferral into a FAILURE row
// (an abandoned backfill -- resume it or clear the property).
//
// No 1b snapshot before the sort: a sort moves whole rows and loses no cell,
// and the DQE build already sorts nightly without one.

var HISTORICAL_SORT_FLAG_PROP_   = 'HISTORICAL_SORT_ENABLED';
var HISTORICAL_SORT_STEP_PREFIX_ = 'historicalSort:';
var HISTORICAL_SORT_HOUR_        = 3;   // script-TZ; the imports run ~7 AM
// Short step labels -- the same four the bulk path uses (autoImport.js
// sheetsToSort), plus DQE, so a nightly success row supersedes a bulk-path
// failure row under the SAME step name (the Health page's latest-outcome rule).
var HISTORICAL_SORT_LABELS_ = {
  'DQE Historical Data':          'DQE',
  'QCD Historical Data':          'QCD',
  'CDR Historical Data':          'CDR',
  'CSR Transfer Historical Data': 'CSR',
  'Q Path Historical Data':       'QPath',
};
var HISTORICAL_SORT_RESUME_PROPS_ = [
  'DQE_UPSERT_RESUME', 'DQE_BACKFILL_RESUME', 'QCD_BACKFILL_RESUME',
  'CDR_BACKFILL_RESUME', 'CDR_MISSING_BACKFILL_RESUME', 'CDR_PHONES_BACKFILL_RESUME',
];
// CRT-6: the sheet each pointer indexes (neonbackfill.js reads each over it).
var HISTORICAL_SORT_RESUME_SHEET_ = {
  DQE_UPSERT_RESUME:          'DQE Historical Data',
  DQE_BACKFILL_RESUME:        'DQE Historical Data',
  QCD_BACKFILL_RESUME:        'QCD Historical Data',
  CDR_BACKFILL_RESUME:        'CDR Historical Data',
  CDR_MISSING_BACKFILL_RESUME:'CDR Historical Data',
  CDR_PHONES_BACKFILL_RESUME: 'CDR Historical Data',
};
var HISTORICAL_SORT_STALE_POINTER_DAYS_ = 3;

/** CRT-6: a pointer's age in days from its T-8 `writtenAt`, or null (legacy / unparsable). */
function hsPointerAgeDays_(raw, nowMs) {
  try {
    var st = JSON.parse(raw);
    var t = st && st.writtenAt ? new Date(st.writtenAt).getTime() : NaN;
    return isNaN(t) ? null : ((nowMs || Date.now()) - t) / 86400000;
  } catch (e) { return null; }
}

/** Read-only: what tonight's run WOULD do. Writes nothing, logs no rows. */
function previewHistoricalSortCheck() { return historicalSortCheck_({ apply: false }); }

/** Menu / editor wrapper (the runRetentionPruneNow precedent): the real run, flag-gated. */
function runHistoricalSortCheckNow() { return runHistoricalSortCheck_(); }

/** Time-trigger handler. Gated on the flag so an installed trigger with the flag off is a visible no-op. */
function runHistoricalSortCheck_() {
  var flag = String(PropertiesService.getScriptProperties().getProperty(HISTORICAL_SORT_FLAG_PROP_) || '').trim().toLowerCase();
  if (flag !== 'true') {
    Logger.log('Historical sort check: ' + HISTORICAL_SORT_FLAG_PROP_ + ' is not "true" -- no-op. '
      + 'Install from CDR Tools -> Nightly Historical Sort Check (Operator State #61).');
    return { skipped: 'disabled', sheets: [] };
  }
  return historicalSortCheck_({ apply: true });
}

function hsSortSheet_(sheet, dateCol) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 3) return;
  sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).sort({ column: dateCol, ascending: true });
  SpreadsheetApp.flush();
}

// CR-5 (broad-scan 2026-10-01): cdr-import's bulk chain marks the workbook
// while it runs (autoImport.js bulkMarkerSet_, spreadsheet DeveloperMetadata --
// the one store both projects see). Its force path deletes a date's rows from
// a date-column READ, so a sort landing in between deletes other dates' rows.
// While a FRESH marker is present every sheet is skipped (a success row: the
// sort is deferred, not failed). Older than this many minutes, it is a killed
// run's leftover -- the bulk budget is capped at 40 min per invocation.
var HISTORICAL_SORT_BULK_KEY_ = 'cdrImport.bulkInProgress';
var HISTORICAL_SORT_BULK_MAX_AGE_MIN_ = 45;
function hsBulkInProgress_(ss, nowMs) {
  try {
    if (!ss || typeof ss.createDeveloperMetadataFinder !== 'function') return null;
    var found = ss.createDeveloperMetadataFinder().withKey(HISTORICAL_SORT_BULK_KEY_).find();
    var newest = null;
    found.forEach(function (m) {
      var t = Date.parse(m.getValue());
      if (!isNaN(t) && (newest === null || t > newest)) newest = t;
    });
    if (newest === null) return null;
    var ageMin = ((nowMs || Date.now()) - newest) / 60000;
    return { since: new Date(newest).toISOString(), ageMin: ageMin,
             fresh: ageMin <= HISTORICAL_SORT_BULK_MAX_AGE_MIN_ };
  } catch (e) {
    // F28 (cycle 261): FAIL CLOSED. This guard exists to keep a sort out of a
    // force delete; an unreadable marker is "maybe running", never "not running".
    return { error: String(e && e.message ? e.message : e) };
  }
}

function historicalSortCheck_(opts) {
  var apply = !!(opts && opts.apply);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var props = PropertiesService.getScriptProperties();
  var out = { scannedAt: new Date().toISOString(), apply: apply, resumePending: [], sheets: [] };
  out.resumePending = HISTORICAL_SORT_RESUME_PROPS_.filter(function (k) { return !!props.getProperty(k); });
  var bulk = hsBulkInProgress_(ss);   // CR-5
  out.bulkInProgress = bulk;

  HISTORICAL_DATE_COLUMNS_.forEach(function (spec) {
    var t0 = Date.now();
    var label = HISTORICAL_SORT_LABELS_[spec.sheet] || spec.sheet;
    var entry = { sheet: spec.sheet, label: label, verdict: null, action: 'none',
                  rows: null, inversions: 0, status: 'success', notes: '', ms: 0 };
    try {
      var mine = out.resumePending.filter(function (k) { return HISTORICAL_SORT_RESUME_SHEET_[k] === spec.sheet; });
      if (bulk && bulk.error) {
        entry.action = 'skipped';
        entry.status = 'failure';
        entry.notes = 'BULK-MARKER-UNREADABLE -- the cdr-import bulk marker could not be read (' + bulk.error
          + '), so the sort is skipped rather than risk landing inside a force delete (CR-5). '
          + 'Re-checks on the next run (Operator State #61)';
      } else if (bulk && bulk.fresh) {
        entry.action = 'skipped';
        entry.notes = 'skipped -- the cdr-import bulk chain is running (marker set ' + bulk.since
          + '); its force path deletes rows by position, so a sort now could delete other dates (CR-5). '
          + 'Re-checks on the next run';
      } else if (mine.length) {
        entry.action = 'skipped';
        var stale = [];
        mine.forEach(function (k) {
          var age = hsPointerAgeDays_(props.getProperty(k));
          if (age != null && age > HISTORICAL_SORT_STALE_POINTER_DAYS_) stale.push(k + ' (' + Math.floor(age) + ' days old)');
        });
        if (stale.length) {
          entry.status = 'failure';
          entry.notes = 'STALE-POINTER -- skipped for ' + stale.join(', ') + ': a backfill pointer this old is '
            + 'an abandoned run, and it keeps this sheet unsorted every night. Re-run that backfill to '
            + 'completion (it clears its own pointer) or delete the property (Operator State #61)';
        } else {
          entry.notes = 'skipped -- backfill resume pointer(s) set: ' + mine.join(', ')
            + ' (a sort would reset them); re-checks once the backfill clears its pointer';
        }
      } else {
        var res = hdScanOneSheet_(ss, spec, { skipFormats: true });
        entry.verdict = res.verdict; entry.rows = res.rows; entry.inversions = res.inversions;
        if (res.verdict === 'MISSING' || res.verdict === 'EMPTY') {
          entry.notes = res.verdict.toLowerCase() + ' -- nothing to check';
        } else if (res.verdict === 'CLEAN') {
          entry.notes = 'clean -- ' + res.rows + ' rows single-typed and in date order';
        } else if (res.singleTyped && !res.dateTyped && !res.tzSplit && !res.unparsed && !res.ordered) {
          // DD-7: an out-of-order column whose every cell is TEXT is REFUSED --
          // a sort would order it lexically and then read as sorted.
          entry.action = 'refused';
          entry.status = 'failure';
          entry.verdict = res.verdict + '+TEXT-TYPED';
          entry.notes = 'UNSORTED+TEXT-TYPED -- every date cell is TEXT, which Sheets sorts LEXICALLY '
            + '(\'10/1/2026\' before \'9/1/2026\'), so a sort would put it in the WRONG order and then '
            + 'look sorted; run previewHistoricalDateColumns() and the date-normalize repair first '
            + '(Operator State #61)';
        } else if (res.singleTyped && res.dateTyped && !res.tzSplit && !res.unparsed && !res.ordered) {
          var first = res.inversionSamples[0];
          var where = first ? ' (first at row ' + first.row + ': ' + first.prev + ' then ' + first.cur + ')' : '';
          if (!apply) {
            entry.action = 'would-sort';
            entry.notes = 'UNSORTED -- ' + res.inversions + ' inversion(s)' + where
              + '; the apply would sort on col ' + spec.dateCol;
          } else {
            hsSortSheet_(ss.getSheetByName(spec.sheet), spec.dateCol);
            entry.action = 'sorted';
            var after = hdScanOneSheet_(ss, spec, { skipFormats: true });
            if (after.verdict === 'CLEAN') {
              entry.notes = 'sorted -- ' + res.inversions + ' inversion(s)' + where + '; re-check CLEAN. '
                + 'A sheet that needs this EVERY night is a writer appending out of order.';
            } else {
              entry.status = 'failure';
              entry.notes = 'sorted, but the re-check still reads ' + after.verdict + ' ('
                + after.inversions + ' inversion(s), ' + after.unparsed + ' unparsed) -- '
                + 'run previewHistoricalDateColumns() (Operator State #61)';
            }
          }
        } else {
          entry.action = 'refused';
          entry.status = 'failure';
          entry.notes = res.verdict + ' -- a sort cannot fix this column (a mixed-type / TZ-split / '
            + 'unparsable date column sorts into the wrong order and then LOOKS sorted); run '
            + 'previewHistoricalDateColumns() and the matching repair (Operator State #61)';
        }
      }
    } catch (e) {
      entry.status = 'failure';
      entry.action = 'error';
      entry.notes = 'check threw: ' + (e && e.message ? e.message : String(e));
    }
    entry.ms = Date.now() - t0;
    if (apply) {
      logPipelineHealth_(ss, {
        step: HISTORICAL_SORT_STEP_PREFIX_ + label, status: entry.status,
        rows: entry.rows, durationMs: entry.ms, notes: entry.notes,
      });
    }
    out.sheets.push(entry);
  });

  Logger.log('Historical sort check (' + (apply ? 'APPLY' : 'PREVIEW') + ') -- ' + out.scannedAt + '\n'
    + out.sheets.map(function (e) {
        return '  ' + e.label + ': ' + e.status + ' / ' + e.action + ' -- ' + e.notes + ' [' + e.ms + ' ms]';
      }).join('\n'));
  return out;
}

/** Installs the daily trigger AND arms the flag (uninstall clears both). */
function installHistoricalSortTrigger() {
  uninstallHistoricalSortTrigger();
  ScriptApp.newTrigger('runHistoricalSortCheck_').timeBased().everyDays(1).atHour(HISTORICAL_SORT_HOUR_).create();
  PropertiesService.getScriptProperties().setProperty(HISTORICAL_SORT_FLAG_PROP_, 'true');
  Logger.log('Nightly historical sort check installed (runHistoricalSortCheck_, daily ~' + HISTORICAL_SORT_HOUR_
    + ' AM script-TZ) and ' + HISTORICAL_SORT_FLAG_PROP_ + '=true. Outcome: historicalSort:<sheet> '
    + 'Pipeline Health rows + the dashboard Health page (Operator State #61).');
}

function uninstallHistoricalSortTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runHistoricalSortCheck_') ScriptApp.deleteTrigger(t);
  });
  PropertiesService.getScriptProperties().deleteProperty(HISTORICAL_SORT_FLAG_PROP_);
  Logger.log('Nightly historical sort check removed (trigger deleted if it existed; ' + HISTORICAL_SORT_FLAG_PROP_ + ' cleared).');
}


// -- CR-7: coerced queue-extension column (DQE col D) -- DETECT ONLY ----------
//
// Col D holds the agent's comma-joined queue extensions ("103,108") -- the same
// coercion class as K-AC / AD-AF: without the '@' format Sheets reads "103,108"
// as the NUMBER 103108 (the comma taken as a thousands group). Every reader
// splits the cell on commas (the dashboard's deptQueueExtsFromSheet_, the
// floater / INV-53 machinery), so a coerced multi-ext cell yields ONE bogus
// extension and the real ones silently drop out of the dept's ext set. The
// writers protect it now (buildDQEHistoricalData plain-texts col 4; the merge
// repair re-formats it); this preview finds the OLD rows. It is read-only by
// design: a coerced multi-ext cell cannot be split back with certainty
// (103108 could be 103+108 or 1031+08), so the fix is a rebuild of the date
// from Raw Data, never a guess. Exts in this install are 3-4 digits, so a
// numeric cell with more than QD_MAX_EXT_DIGITS_ digits is reported as a
// likely merged multi-ext cell; one at or under it is a lossless single ext.
var QD_MAX_EXT_DIGITS_ = 5;

/** Read-only: classify every DQE col D cell. Writes nothing. */
function previewDqeQueueExtColumn() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('DQE Historical Data');
  if (!sheet) { Logger.log('previewDqeQueueExtColumn: sheet "DQE Historical Data" not found.'); return null; }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) { Logger.log('previewDqeQueueExtColumn: no data rows.'); return null; }
  var n = lastRow - 1;
  var vals = sheet.getRange(2, 4, n, 1).getValues();
  var disp = sheet.getRange(2, 4, n, 1).getDisplayValues();
  var fmts = sheet.getRange(2, 4, n, 1).getNumberFormats();
  var dates = sheet.getRange(2, 2, n, 1).getDisplayValues();
  var out = { rows: n, text: 0, empty: 0, singleNumeric: 0, mergedNumeric: 0, other: 0,
              notPlainText: 0, mergedDates: [], samples: [] };
  var mergedDates = {};
  for (var i = 0; i < n; i++) {
    var v = vals[i][0];
    if (fmts[i][0] !== '@') out.notPlainText++;
    if (v === '' || v == null) { out.empty++; continue; }
    if (typeof v === 'string') {
      if (/^\s*\d+(\s*,\s*\d+)*\s*$/.test(v)) out.text++;
      else { out.other++; if (out.samples.length < 12) out.samples.push('R' + (i + 2) + ' other: ' + JSON.stringify(v)); }
      continue;
    }
    if (typeof v === 'number' && isFinite(v) && Math.floor(v) === v && v >= 0) {
      if (String(v).length > QD_MAX_EXT_DIGITS_) {
        out.mergedNumeric++;
        mergedDates[dates[i][0]] = (mergedDates[dates[i][0]] || 0) + 1;
        if (out.samples.length < 12) out.samples.push('R' + (i + 2) + ' merged: ' + v + ' (shows "' + disp[i][0] + '")');
      } else {
        out.singleNumeric++;
      }
      continue;
    }
    out.other++;   // a Date / fraction / negative: not an extension list in any reading
    if (out.samples.length < 12) out.samples.push('R' + (i + 2) + ' other: ' + JSON.stringify(disp[i][0]));
  }
  out.mergedDates = Object.keys(mergedDates).sort();
  Logger.log('previewDqeQueueExtColumn (read-only): ' + n + ' rows -- ' + out.text + ' clean text, '
    + out.empty + ' empty, ' + out.singleNumeric + ' numeric single ext (lossless; reads correctly), '
    + out.mergedNumeric + ' numeric with > ' + QD_MAX_EXT_DIGITS_ + ' digits (LIKELY a merged multi-ext cell -- '
    + 'its real extensions are lost; rebuild those dates from Raw Data), ' + out.other + ' other; '
    + out.notPlainText + ' cell(s) not plain-text formatted. Dates with merged cells: '
    + (out.mergedDates.length ? out.mergedDates.join(', ') : 'none') + '. Samples: ' + JSON.stringify(out.samples));
  return out;
}

// ── QO-2 (owner ruling 2026-10-02): an exactly-4.00% QCD day is a violation ──
//
// The pipeline wrote col L ("Violations") with `abandoned/total > 0.04`, so an
// exactly-4.00% queue-day stored 0 while every dashboard tint and the queue-
// report email (>= 4) drew it red -- the row read "in violation" beside a Viol
// count of 0. The writers now use cdr-import's qcdViolationFlag_ (4.00% OR
// MORE, integer math). This repairs the rows already written: ONLY rows whose
// stored counts are EXACTLY 4.00% (abandoned * 25 === total) and whose date is
// on or after QCD_VIOL_GTE_FROM_ISO_ -- the month the 4% rule took effect, per
// the owner. Earlier rows were written under the 5% rule and keep its meaning.
// Nothing else in the row changes.
//
// Order is the bulk-apply contract (1b + CRT-7 + CR-1): fingerprint -> read ->
// snapshot (only past HR_BACKUP_MIN_CELLS_, so normally none) -> re-verify ->
// write. The checksum covers queue, source, both counts and the flag, so a
// re-sort or a force re-import between the read and the write aborts it.
//
// Neon: every in-scope exactly-4.00% row is upserted (writeQCDRowsToNeon,
// ON CONFLICT DO UPDATE), not only the ones this run changed in the sheet -- so
// a run whose sheet write succeeded but whose mirror found Neon unreachable is
// healed by simply running the apply again. The dashboard's qcdAll / Overview
// caches pick the change up within their TTL (<= 6 h).
//
// Usage: previewQcdViolationFlags() (writes nothing), then
// repairQcdViolationFlags(). Run outside the import window.
var QCD_VIOL_GTE_FROM_ISO_ = '2026-08-01';
var QCD_VIOL_SHEET_ = 'QCD Historical Data';
var QCD_VIOL_COL_ = 12;   // L

function previewQcdViolationFlags() { return repairQcdViolationFlags_(/*dryRun=*/true); }
function repairQcdViolationFlags() {
  return hrLedgered_('repairQcdViolationFlags', function () { return repairQcdViolationFlags_(/*dryRun=*/false); });   // #73
}

/** Pure: is this QCD row an in-scope exactly-4.00% day? (display values A..L) */
function qcdViolExactBoundary_(r) {
  var iso = parseDateForNeon(r[2]);
  if (!iso || iso < QCD_VIOL_GTE_FROM_ISO_) return null;
  var total = parseInt(String(r[5]).replace(/,/g, ''), 10) || 0;
  var abnd  = parseInt(String(r[7]).replace(/,/g, ''), 10) || 0;
  if (!(total > 0) || abnd * 25 !== total) return null;
  return { iso: iso, total: total, abandoned: abnd, flag: parseInt(r[11], 10) || 0 };
}

function repairQcdViolationFlags_(dryRun) {
  var label = dryRun ? 'previewQcdViolationFlags' : 'repairQcdViolationFlags';
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(QCD_VIOL_SHEET_);
  var res = { dryRun: !!dryRun, from: QCD_VIOL_GTE_FROM_ISO_, boundaryRows: 0, toFlag: 0,
              alreadyFlagged: 0, written: 0, mirrored: 0, neon: 'skipped', backup: null, rows: [] };
  if (!sheet || sheet.getLastRow() < 2) { Logger.log(label + ': no ' + QCD_VIOL_SHEET_ + ' rows.'); return res; }

  var rowSnap = hrRowFingerprint_(sheet, [[4, 2], [6, 1], [8, 1], [QCD_VIOL_COL_, 1]]);
  var lastRow = sheet.getLastRow();
  var data = sheet.getRange(2, 1, lastRow - 1, QCD_VIOL_COL_).getDisplayValues();
  var fix = [], mirror = [];
  for (var i = 0; i < data.length; i++) {
    var b = qcdViolExactBoundary_(data[i]);
    if (!b) continue;
    res.boundaryRows++;
    var r = data[i];
    var pctRaw = String(r[10] || '').trim();
    var pctVal = parseFloat(pctRaw.replace('%', ''));
    if (isNaN(pctVal)) pctVal = 0;
    else if (pctRaw.indexOf('%') !== -1 || pctVal > 1) pctVal = pctVal / 100;   // the backfill's unit rule
    mirror.push({
      monthYear: r[0] || null, week: r[1] || null, callDate: b.iso,
      callQueue: r[3], callSource: r[4],
      totalCalls: b.total, totalAnswered: parseInt(String(r[6]).replace(/,/g, ''), 10) || 0,
      abandoned: b.abandoned,
      longestWait: normalizeDuration(r[8]), avgAnswer: normalizeDuration(r[9]),
      abandonedPct: pctVal, violations: 1
    });
    if (b.flag === 1) { res.alreadyFlagged++; continue; }
    fix.push(i + 2);
    if (res.rows.length < 50) res.rows.push(b.iso + ' ' + r[3] + ' / ' + r[4] + ': ' + b.abandoned + '/' + b.total);
  }
  res.toFlag = fix.length;
  Logger.log(label + ': ' + res.boundaryRows + ' exactly-4.00% row(s) on/after ' + QCD_VIOL_GTE_FROM_ISO_
    + '; ' + res.toFlag + ' stored as 0 (to flag), ' + res.alreadyFlagged + ' already 1.'
    + (res.rows.length ? '\n  ' + res.rows.join('\n  ') : ''));
  if (dryRun || !res.boundaryRows) return res;

  if (fix.length) {
    res.backup = hrBackupBeforeApply_(ss, sheet, 'qcd-violation-flags', fix.length);
    hrReverifyRows_(sheet, rowSnap, 'repairQcdViolationFlags');
    fix.forEach(function (rowNum) { sheet.getRange(rowNum, QCD_VIOL_COL_).setValue(1); });
    res.written = fix.length;
  }
  try {
    var w = writeQCDRowsToNeon(mirror);
    res.mirrored = (w && w.inserted) || 0;
    res.neon = (w && w.skipped) ? 'unreachable -- re-run repairQcdViolationFlags() once Neon is back' : 'ok';
  } catch (e) {
    res.neon = 'FAILED: ' + (e && e.message ? e.message : e) + ' -- the sheet is repaired; re-run to retry the mirror';
  }
  Logger.log(label + ': flagged ' + res.written + ' row(s) in the sheet; Neon ' + res.neon
    + ' (' + res.mirrored + ' row(s) upserted).');
  return res;
}
