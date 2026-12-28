/**
 * historyProbes.js -- two READ-ONLY answers a history correction needs before
 * anyone re-imports anything (broad-scan cycle 262, Expansion H3). Neither
 * writes a sheet, a property or a Neon row; both log their answer and, from
 * the menu, show it.
 *
 * HPR-1 (FO-262-4) listBulkArchivedCsrDates -- which dates did a BULK archive
 *   write? Until BRS-7 the batch archive could read a count through a cell's
 *   leftover number format and archive a CSR agent's transfers short, with no
 *   error. Nothing recorded which dates went through that path. The Build
 *   Ledger does, indirectly: the daily import records one date's CSR row at a
 *   time, the batch archive records many dates' CSR rows within seconds. This
 *   lists every date whose LATEST CSR ledger row was written in such a batch
 *   before a cut-off -- the dates worth re-importing (#56) if CSR transfer
 *   figures matter for them.
 *
 * HPR-2 (FO-262-18) countPlacedHandOvers -- how many placed-and-handed-over
 *   calls does each held Call_Legs tab hold? Rules v2 / v3 (CNH-3, CNH-7)
 *   changed how such a call is filed and are not retroactive; the count says
 *   whether re-importing an older date for them is worth the run.
 *
 * Both print dates and counts only -- never a call id, a number or a name.
 */

var HISTORY_PROBE_BATCH_GAP_MS_ = 90000;   // CSR ledger rows this close together are one batch
var HISTORY_PROBE_BATCH_MIN_DATES_ = 2;    // a batch is at least this many DATES

/**
 * PURE. HPR-1. `rows`: Build Ledger data rows [Date, Output, Built At, Rules
 * Version, Rows, Build Stamp], any order. `cutoffMs`: only batches written
 * before it count (0 / null = every batch). Returns the dates whose NEWEST CSR
 * row belongs to a batch, oldest first: [{ iso, builtAt, batchDates, stamp }].
 * A bulk run of ONE date looks like a daily import here and is not listed.
 */
function hpBulkArchivedCsrDates_(rows, cutoffMs) {
  var csr = [];
  (rows || []).forEach(function (r) {
    if (String(r[1] || '').trim() !== 'CSR') return;
    var iso = String(r[0] || '').trim();
    var at = Date.parse(String(r[2] || ''));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || isNaN(at)) return;
    csr.push({ iso: iso, at: at, stamp: String(r[5] || '') });
  });
  csr.sort(function (a, b) { return a.at - b.at; });
  // Chain rows into batches: each row within the gap of the one before it.
  var batchOf = [], batchDates = [], b = -1;
  for (var i = 0; i < csr.length; i++) {
    if (i === 0 || csr[i].at - csr[i - 1].at > HISTORY_PROBE_BATCH_GAP_MS_) { b++; batchDates[b] = {}; }
    batchOf[i] = b;
    batchDates[b][csr[i].iso] = true;
  }
  var latest = {};
  for (var j = 0; j < csr.length; j++) latest[csr[j].iso] = j;   // sorted by time: the last one wins
  var out = [];
  Object.keys(latest).sort().forEach(function (iso) {
    var k = latest[iso];
    var size = Object.keys(batchDates[batchOf[k]]).length;
    if (size < HISTORY_PROBE_BATCH_MIN_DATES_) return;
    if (cutoffMs && csr[k].at >= cutoffMs) return;
    out.push({ iso: iso, builtAt: new Date(csr[k].at).toISOString(), batchDates: size, stamp: csr[k].stamp });
  });
  return out;
}

/** PURE. HPR-1's report, one line per run of dates written in the same batch. */
function hpBulkArchivedReport_(list, cutoffIso, ledgerFirstIso) {
  var lines = [];
  if (!list.length) {
    lines.push('No date\'s latest CSR Transfer rows came from a bulk archive'
      + (cutoffIso ? ' written before ' + cutoffIso : '') + '.');
  } else {
    lines.push(list.length + ' date(s) have CSR Transfer rows last written by a bulk archive'
      + (cutoffIso ? ' before ' + cutoffIso : '') + ':');
    var byBatch = {};
    list.forEach(function (d) { (byBatch[d.builtAt.slice(0, 16)] = byBatch[d.builtAt.slice(0, 16)] || []).push(d); });
    Object.keys(byBatch).sort().forEach(function (k) {
      var ds = byBatch[k];
      lines.push('  written ' + k.replace('T', ' ') + ' UTC (' + ds[0].batchDates + ' dates in that archive'
        + (ds[0].stamp ? '; build ' + ds[0].stamp.slice(0, 40) : '') + '): ' + ds.map(function (d) { return d.iso; }).join(', '));
    });
    lines.push('If the archive ran before the BRS-7 push, a CSR agent\'s transfer counts for these dates may be short: '
      + 're-import them (Operator State #56).');
  }
  lines.push('Not covered: dates archived before the ledger recorded CSR rows'
    + (ledgerFirstIso ? ' (its first CSR row is from ' + ledgerFirstIso + ')' : ' (it holds no CSR row yet)')
    + ', and a bulk run of a single date, which looks like a daily import here.');
  return lines.join('\n');
}

function hpSay_(title, text) {
  console.log(title + '\n' + text);
  try { SpreadsheetApp.getUi().alert(title, text, SpreadsheetApp.getUi().ButtonSet.OK); }
  catch (uiErr) { /* editor run: the log has it */ }
}

/**
 * HPR-1: CDR Tools -> Diagnostics -> "Dates a bulk archive wrote (CSR check)…"
 * (also editor-runnable: listBulkArchivedCsrDates('2026-12-19') or no argument
 * for every batch). Read-only.
 */
function listBulkArchivedCsrDates(beforeIso) {
  var cutoffIso = '';
  if (typeof beforeIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(beforeIso)) {
    cutoffIso = beforeIso;
  } else {
    try {
      var ui = SpreadsheetApp.getUi();
      var ans = ui.prompt('Dates a bulk archive wrote',
        'List the dates whose CSR Transfer rows were last written by a bulk archive BEFORE this date '
        + '(YYYY-MM-DD -- the day you pushed BRS-7). Leave blank for every bulk archive on record.', ui.ButtonSet.OK_CANCEL);
      if (ans.getSelectedButton() !== ui.Button.OK) return null;
      var typed = String(ans.getResponseText() || '').trim();
      if (typed && !/^\d{4}-\d{2}-\d{2}$/.test(typed)) { ui.alert('Invalid format. Use YYYY-MM-DD, or leave it blank.'); return null; }
      cutoffIso = typed;
    } catch (uiErr) { cutoffIso = ''; }
  }
  var target = SpreadsheetApp.openById(getTargetSsId_());
  var sheet = target.getSheetByName(typeof BUILD_LEDGER_SHEET_ !== 'undefined' ? BUILD_LEDGER_SHEET_ : 'Build Ledger');
  if (!sheet || sheet.getLastRow() < 2) {
    hpSay_('Dates a bulk archive wrote', 'The Build Ledger tab is empty, so nothing can be listed.');
    return { dates: [], cutoff: cutoffIso, ledgerRows: 0 };
  }
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getDisplayValues();
  var cutoffMs = cutoffIso ? Date.parse(cutoffIso + 'T00:00:00Z') : 0;
  var list = hpBulkArchivedCsrDates_(rows, cutoffMs);
  var first = '';
  rows.forEach(function (r) {
    if (String(r[1] || '').trim() !== 'CSR') return;
    var at = String(r[2] || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(at) && (!first || at < first)) first = at;
  });
  hpSay_('Dates a bulk archive wrote', hpBulkArchivedReport_(list, cutoffIso, first));
  return { dates: list.map(function (d) { return d.iso; }), cutoff: cutoffIso, ledgerRows: rows.length };
}

/**
 * HPR-2: CDR Tools -> Diagnostics -> "Placed-and-handed-over calls per held
 * tab" (also editor-runnable). Counts, per held Call_Legs tab, the calls an
 * employee placed and handed to a colleague (the build's own detector,
 * icPlacedHandOverRoots_). Read-only; stops at a time budget and says so.
 */
function countPlacedHandOvers() {
  var t0 = Date.now();
  var budget = 4 * 60 * 1000;
  var tabs = [];
  SpreadsheetApp.getActiveSpreadsheet().getSheets().forEach(function (sh) {
    var m = /^Call_Legs_(\d{4}-\d{2}-\d{2})$/i.exec(sh.getName());
    if (m) tabs.push({ iso: m[1], sheet: sh });
  });
  tabs.sort(function (a, b) { return a.iso < b.iso ? 1 : -1; });   // newest first
  var per = [], total = 0, notReached = 0;
  for (var i = 0; i < tabs.length; i++) {
    if (Date.now() - t0 > budget) { notReached = tabs.length - i; break; }
    var grid = tabs[i].sheet.getDataRange().getDisplayValues();
    var n = grid.length < 2 ? 0 : Object.keys(icPlacedHandOverRoots_(grid.slice(1))).length;
    per.push({ iso: tabs[i].iso, count: n });
    total += n;
  }
  var text = hpHandOverReport_(per, total, notReached);
  hpSay_('Placed-and-handed-over calls', text);
  return { perDate: per, total: total, notReached: notReached };
}

/** PURE. HPR-2's report. */
function hpHandOverReport_(per, total, notReached) {
  if (!per.length) return 'No Call_Legs tab is held, so nothing can be counted.';
  var lines = [total + ' placed-and-handed-over call(s) across ' + per.length + ' held tab(s):'];
  per.slice().sort(function (a, b) { return a.iso < b.iso ? -1 : 1; })
    .forEach(function (p) { lines.push('  ' + p.iso + ': ' + p.count); });
  if (notReached) lines.push(notReached + ' older tab(s) were not reached in the time budget -- run it again after those you need are the newest held.');
  lines.push('Each such call is the placer\'s OUTBOUND call under import rules v2 (CNH-3) and is marked internal on the '
    + 'inbound side under v3 (CNH-7). A date imported under an older rule keeps its old filing until re-imported (#56, #96).');
  return lines.join('\n');
}
