/**
 * BULK CSV IMPORTER
 * Imports all CSV files from a specific Drive Folder into this spreadsheet.
 */
function importBulkCSVsFromDrive() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  
  // 1. Ask for Folder ID
  const prompt = ui.prompt("Bulk Import CSVs", "Enter the Google Drive Folder ID containing your CSV files:", ui.ButtonSet.OK_CANCEL);
  if (prompt.getSelectedButton() != ui.Button.OK) return;
  
  const folderId = prompt.getResponseText().trim();
  if (!folderId) { ui.alert("Invalid Folder ID"); return; }
  
  // IG-1 (broad-scan 2026-10-01): the retention hold used to be written once,
  // AFTER the whole loop -- a run that stopped partway (a cell-cap refusal on
  // insertSheet, an execution-time kill) left the tabs it HAD recreated
  // unheld, a re-run skipped them as "already exists", and the next ~3 AM
  // prune deleted them before the rebuild. Each tab is now held the moment it
  // is imported (and a re-run re-holds the ones it skips), the folder error is
  // the only thing reported as "Could not access folder", and the loop stops
  // starting new files at the bulk time budget so a re-run picks up the rest.
  let folder;
  try { folder = DriveApp.getFolderById(folderId); }
  catch (e) { ui.alert("Error", `Could not access folder: ${e.message}`, ui.ButtonSet.OK); return; }

  const t0 = Date.now();
  const budget = bulkTimeLimitMs_();
  const files = folder.getFiles();
  let count = 0, stoppedEarly = false;
  const imported = [], failed = [];
  try {
    while (files.hasNext()) {
      if (Date.now() - t0 > budget) { stoppedEarly = true; break; }
      const file = files.next();
      const fileName = file.getName();

      // Basic check: is it a CSV?
      if (file.getMimeType() === MimeType.CSV || fileName.endsWith(".csv")) {

        // 2. Parse Filename to get Date (Expects: "Call_Legs_YYYY-MM-DD" or similar)
        // Adjust this regex if your actual filenames look different!
        // This looks for a date pattern YYYY-MM-DD anywhere in the filename
        const dateMatch = fileName.match(/(\d{4}-\d{2}-\d{2})/);

        if (dateMatch) {
          const dateStr = dateMatch[1];
          const newSheetName = `Call_Legs_${dateStr}`;

          // 3-4. ING-5: import (see importCallLegsCsv_ below).
          let csvText;
          try { csvText = file.getBlob().getDataAsString(); }
          catch (err) { console.error(`Failed to read ${fileName}: ${err.message}`); failed.push(fileName); continue; }
          const outcome = importCallLegsCsv_(ss, newSheetName, csvText);
          if (outcome === 'imported' || /already exists with data/.test(outcome)) {
            // ING-5: hold the recreated tab from the nightly prune -- it is
            // usually OLDER than the retention cutoff (that is why it is being
            // recovered) and would otherwise be deleted before the rebuild runs.
            retentionHoldTabs_([newSheetName], RETENTION_RECOVERY_HOLD_DAYS);
          }
          if (outcome === 'imported') { imported.push(newSheetName); count++; console.log(`Imported ${fileName} as ${newSheetName}`); }
          else {
            if (outcome.indexOf('failed') === 0) failed.push(fileName);
            console.log(`${fileName}: ${outcome}`);
          }
        } else {
          console.log(`Skipped ${fileName}: Could not find YYYY-MM-DD in filename.`);
        }
      }
    }
  } catch (e) {
    ui.alert("Import stopped", `Stopped after ${count} file(s): ${e.message}`
      + (imported.length ? ` The ${imported.length} imported tab(s) are held from the retention prune for ${RETENTION_RECOVERY_HOLD_DAYS} days.` : '')
      + ' Re-run to continue -- tabs that already exist are skipped (and re-held).', ui.ButtonSet.OK);
    return;
  }

  ui.alert(stoppedEarly ? "Import Paused (time budget)" : "Import Complete",
    `Successfully imported ${count} CSV files.`
    + (imported.length ? ` They are held from the retention prune for ${RETENTION_RECOVERY_HOLD_DAYS} days -- rebuild / backfill those dates before then.` : '')
    + (failed.length ? ` ${failed.length} file(s) failed (see the execution log): ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', ...' : ''}.` : '')
    + (stoppedEarly ? ' The run stopped at the time budget -- run it again to import the remaining files.' : ''),
    ui.ButtonSet.OK);
}

/**
 * ING-5 (broad-scan 2026-09-23, Batch 8): one CSV -> one Call_Legs tab.
 * Returns 'imported' | 'skipped: <why>' | 'failed: <why>'.
 *
 * The old loop created the tab BEFORE writing it, so a failed write (a
 * ragged CSV row, a cell-ceiling refusal) left an EMPTY tab behind -- and
 * every later run then skipped that date as "already exists", so the
 * recovery could never complete. Now: an existing tab with DATA is still
 * skipped (never overwrite a real import), an existing EMPTY tab is treated
 * as a failed earlier import and filled, rows are padded to one width, and a
 * tab this call created is deleted again if the write fails.
 */
function importCallLegsCsv_(ss, sheetName, csvText) {
  let rows;
  try { rows = Utilities.parseCsv(csvText); }
  catch (err) { return 'failed: could not parse (' + err.message + ')'; }
  if (!rows || !rows.length) return 'skipped: empty CSV';
  return writeCallLegsTab_(ss, sheetName, rows);
}

/**
 * SPL-1: the tab write shared by the CSV importer and the multi-day split
 * (splitMultiDay.js) -- same outcomes and the same ING-5 rules: never
 * overwrite a tab with data, fill an empty one, pad rows to one width, and
 * remove a tab this call created if the write fails.
 *
 * SPL-2 (owner report 2026-12-04): a ten-day split timed out ("Service
 * Spreadsheets timed out while accessing document") on the SECOND day's
 * getSheetByName -- the first day's single whole-day setValues was still
 * being applied, the timeout surfaced on the next call, and that call sat
 * OUTSIDE the try, so the throw escaped and stopped the run. Now every
 * spreadsheet call is inside the try (a failure is always a 'failed: ...'
 * outcome, never a throw), the grid is written in CALL_LEGS_WRITE_CHUNK_ROWS_
 * blocks with a flush after each, so a slow write surfaces on THIS tab, and
 * `opts.beforeWrite(name)` runs once the tab exists and before any row is
 * written -- the split records and holds the tab there, so a write that dies
 * part-way never leaves an unrecorded, unheld tab behind.
 */
var CALL_LEGS_WRITE_CHUNK_ROWS_ = 5000;
function writeCallLegsTab_(ss, sheetName, rows, opts) {
  if (!rows || !rows.length) return 'skipped: no rows';
  const width = rows.reduce(function (w, r) { return Math.max(w, r.length); }, 0);
  const grid = rows.map(function (r) {
    return r.length === width ? r : r.concat(new Array(width - r.length).fill(''));
  });
  let sheet = null;
  let created = false;
  try {
    sheet = ss.getSheetByName(sheetName);
    if (sheet && sheet.getLastRow() > 0) return 'skipped: ' + sheetName + ' already exists with data';
    // IG-1: insertSheet inside the try -- a cell-cap refusal is THIS file's
    // failure, not the whole run's (it used to surface as "Could not access folder").
    if (!sheet) { sheet = ss.insertSheet(sheetName); created = true; }
    if (opts && typeof opts.beforeWrite === 'function') opts.beforeWrite(sheetName);
    if (sheet.getMaxColumns() < width) sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
    for (let i = 0; i < grid.length; i += CALL_LEGS_WRITE_CHUNK_ROWS_) {
      const chunk = grid.slice(i, i + CALL_LEGS_WRITE_CHUNK_ROWS_);
      sheet.getRange(i + 1, 1, chunk.length, width).setValues(chunk);
      SpreadsheetApp.flush();
    }
    return 'imported';
  } catch (err) {
    let removed = false;
    if (created) { try { ss.deleteSheet(sheet); removed = true; } catch (de) { /* reported below */ } }
    return 'failed: ' + ((err && err.message) ? err.message : String(err))
      + (!created ? ''
        : removed ? ' (the new tab was removed; re-run to retry)'
        : ' (the new tab could NOT be removed and may hold only part of the day)');
  }
}
