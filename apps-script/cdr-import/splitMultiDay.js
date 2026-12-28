/**
 * SPL-1 (owner 2026-12-02): rebuild past dates from ONE sheet that holds
 * several days of the 8x8 call-legs export.
 *
 * The import, the bulk path and every check around them read one day from a
 * tab named `Call_Legs_<date>` (PIPE-3's tab-date check, CAP-3's layout check,
 * the stray-leg drop, the retention prune, Make a date whole). Rather than
 * teach all of that to read several days at once, this splits a multi-day
 * sheet INTO those daily tabs, and the unchanged bulk path does the rest.
 *
 *   CDR Tools > Bulk Export > "Split a multi-day sheet into daily tabs…"
 *     1. the sheet (another spreadsheet's link, or a tab in this one);
 *     2. CAP-3's layout check on the whole sheet -- refused if columns moved;
 *     3. each CALL goes to the date of its earliest leg (a call crossing
 *        midnight stays whole, as a daily export holds it);
 *     4. a day whose tab already exists is never overwritten -- it is
 *        COMPARED with the split instead, which is how a first run proves
 *        the split reproduces a normal upload;
 *     5. a weekday at either END of the sheet with under half a typical
 *        weekday's calls is flagged (a cut-short export) and written only if
 *        typed in -- Bulk Export force-rebuilds a date, so a partial day would
 *        replace complete history;
 *     6. new tabs are held from the nightly prune (SPLIT_HOLD_DAYS_) and
 *        recorded in SPLIT_TABS_CREATED; then Bulk Export can be queued.
 *
 *   SPL-2 (owner report 2026-12-04, a ten-day split that timed out on its
 *   second day): each tab is recorded and held the moment it is created,
 *   BEFORE its rows are written, so a write that dies part-way leaves no
 *   unrecorded, unheld tab; the rows go in blocks (writeCallLegsTab_); the
 *   run stops at the first failed write or at the bulk time budget
 *   (bulkTimeLimitMs_) and says which days were not attempted; and a re-run
 *   RESUMES -- a tab an earlier split run wrote completely is left alone and
 *   joins the Bulk Export offer, one it wrote only PART of (every leg it holds
 *   matches, some are missing) is rewritten. Bulk Export is offered only once
 *   every day is written.
 *
 *   "Remove split tabs already rebuilt" deletes a split tab once the build
 *   ledger (ST3, Operator State #96) shows a DQE rebuild after the split. The
 *   nightly prune applies the SAME rule once a split tab's hold ends
 *   (FO-261-14): it never runs its own per-call catch-up for a recorded split
 *   tab (owner 2026-12-02, option a). The menu item just does it sooner.
 *   That is about the PRUNE only: since BM-1 (2026-12-08) the bulk run's Neon
 *   copy writes the per-call records of every date it rebuilt, split dates
 *   included (bulkNeonFinish.js) -- kept on the owner's ruling of 2026-12-28
 *   (FO-262-58), so those days have no gap in the per-call reports.
 *
 * Cell values: a number cell is written as its number (a 13-digit call id
 * would otherwise come back as whatever the scratch sheet DISPLAYS, possibly
 * "1.76224E+12"); every other cell as its displayed text, so a date or a
 * duration is re-parsed exactly as a CSV upload is, whatever the scratch
 * sheet's time zone (the spreadsheet-TZ trap, CLAUDE.md).
 */
var SPLIT_TABS_PROP_ = 'SPLIT_TABS_CREATED';
var SPLIT_HOLD_DAYS_ = 30;
var SPLIT_SHORT_DAY_RATIO_ = 0.5;
var SPLIT_MAX_DAYS_ = 31;
var SPLIT_WEEKDAY_NAMES_ = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** One cell as the import should receive it (see the file header). PURE. */
function splitCellValue_(value, display) {
  if (typeof value === 'number' && isFinite(value)) return value;
  return display == null ? '' : String(display);
}

/** The cell grid to split: values for numbers, displayed text otherwise. PURE. */
function splitMergeGrid_(values, displays) {
  return (displays || []).map(function (row, i) {
    var vals = (values && values[i]) || [];
    return row.map(function (d, j) { return splitCellValue_(vals[j], d); });
  });
}

function splitIsoWeekday_(iso) {
  var p = String(iso).split('-').map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
}

/**
 * PURE. Groups a grid (header first; col A = CALL_ID, col C = START_TIME) into
 * days. A call goes to the date of its EARLIEST dated leg; a row with no call
 * id goes to its own date; a row with neither date nor a dated call is counted
 * as undated and left out; a wholly blank row is skipped.
 * Returns { header, days: [{ iso, rows, legs, calls }] (date order), undated }.
 */
function splitPlan_(grid) {
  var g = grid || [];
  var header = g[0] || [];
  var callDay = {};
  var i, r, id, iso;
  for (i = 1; i < g.length; i++) {
    r = g[i] || [];
    id = String(r[0] == null ? '' : r[0]).trim();
    iso = rawGridDayIso_(r[2]);
    if (id && iso && (!callDay[id] || iso < callDay[id])) callDay[id] = iso;
  }
  var byDay = {}, undated = 0;
  for (i = 1; i < g.length; i++) {
    r = g[i] || [];
    if (!r.some(function (c) { return String(c == null ? '' : c).trim() !== ''; })) continue;
    id = String(r[0] == null ? '' : r[0]).trim();
    iso = (id && callDay[id]) || rawGridDayIso_(r[2]);
    if (!iso) { undated++; continue; }
    var d = byDay[iso] || (byDay[iso] = { iso: iso, rows: [], legs: 0, callSet: {} });
    d.rows.push(r);
    d.legs++;
    if (id) d.callSet[id] = true;
  }
  var days = Object.keys(byDay).sort().map(function (k) {
    var d = byDay[k];
    return { iso: d.iso, rows: d.rows, legs: d.legs, calls: Object.keys(d.callSet).length };
  });
  return { header: header, days: days, undated: undated };
}

/**
 * PURE. The days to hold back as possibly cut short: a WEEKDAY at either end
 * of the sheet with fewer than SPLIT_SHORT_DAY_RATIO_ of the median weekday's
 * calls. Needs three weekdays to judge; weekends are never flagged (they are
 * small by nature). Returns { iso: 'why' }.
 */
function splitShortDays_(days) {
  var out = {};
  var wk = (days || []).filter(function (d) { var w = splitIsoWeekday_(d.iso); return w >= 1 && w <= 5; });
  if (wk.length < 3) return out;
  var counts = wk.map(function (d) { return d.calls; }).sort(function (a, b) { return a - b; });
  var mid = Math.floor(counts.length / 2);
  var median = counts.length % 2 ? counts[mid] : (counts[mid - 1] + counts[mid]) / 2;
  [days[0], days[days.length - 1]].forEach(function (d) {
    if (!d || out[d.iso]) return;
    var w = splitIsoWeekday_(d.iso);
    if (w >= 1 && w <= 5 && median > 0 && d.calls < SPLIT_SHORT_DAY_RATIO_ * median) {
      out[d.iso] = d.calls + ' calls against a typical weekday\'s ' + Math.round(median)
        + ' -- the export may have been cut short';
    }
  });
  return out;
}

/**
 * PURE. Compares a day's split rows with the tab that already holds that day
 * (header first), keyed on CALL_ID|LEG_ID, cell by cell as text. Returns
 * { splitLegs, tabLegs, missing, extra, differing, sample }.
 */
function splitCompareDay_(splitRows, tabGrid) {
  var text = function (v) { return v == null ? '' : String(v).trim(); };
  var key = function (r) { return text(r[0]) + '|' + text(r[1]); };
  var tab = {}, tabLegs = 0;
  (tabGrid || []).slice(1).forEach(function (r) {
    if (!r.some(function (c) { return text(c) !== ''; })) return;
    tab[key(r)] = r;
    tabLegs++;
  });
  var seen = {}, missing = 0, differing = 0, sample = '';
  (splitRows || []).forEach(function (r) {
    var k = key(r);
    seen[k] = true;
    var t = tab[k];
    if (!t) { missing++; return; }
    var width = Math.max(r.length, t.length);
    for (var j = 0; j < width; j++) {
      if (text(r[j]) !== text(t[j])) {
        differing++;
        if (!sample) sample = 'call ' + k + ', column ' + (j + 1) + ': "' + text(t[j]) + '" in the tab, "' + text(r[j]) + '" in the split';
        break;
      }
    }
  });
  var extra = Object.keys(tab).filter(function (k) { return !seen[k]; }).length;
  return { splitLegs: (splitRows || []).length, tabLegs: tabLegs, missing: missing, extra: extra, differing: differing, sample: sample };
}

/**
 * PURE. Which recorded split tabs the build ledger shows rebuilt AFTER the
 * split wrote them: `created` = { tabName: createdAtMs }, `ledgerRows` = the
 * Build Ledger's rows (Date, Output, Built At, ...). Returns
 * { remove: [names], keep: [{ name, why }] }.
 */
function splitTabsRebuilt_(created, ledgerRows) {
  var lastDqe = {};
  (ledgerRows || []).forEach(function (r) {
    var iso = String(r[0] || '').trim(), out = String(r[1] || '').trim();
    var at = Date.parse(String(r[2] || '').trim());
    if (out === 'DQE' && /^\d{4}-\d{2}-\d{2}$/.test(iso) && !isNaN(at) && !(lastDqe[iso] >= at)) lastDqe[iso] = at;
  });
  var remove = [], keep = [];
  Object.keys(created || {}).sort().forEach(function (name) {
    var m = name.match(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/);
    if (!m) { keep.push({ name: name, why: 'not a Call_Legs tab name' }); return; }
    if (lastDqe[m[1]] && lastDqe[m[1]] > Number(created[name])) remove.push(name);
    else keep.push({ name: name, why: 'no DQE rebuild recorded after the split' });
  });
  return { remove: remove, keep: keep };
}

function splitCreatedRead_() {
  try {
    var v = JSON.parse(PropertiesService.getScriptProperties().getProperty(SPLIT_TABS_PROP_) || '{}');
    return (v && typeof v === 'object') ? v : {};
  } catch (e) { return {}; }
}
function splitCreatedWrite_(map) {
  PropertiesService.getScriptProperties().setProperty(SPLIT_TABS_PROP_, JSON.stringify(map || {}));
}
/** SPL-2: records + holds one tab the split is about to write (writeCallLegsTab_'s beforeWrite). */
function splitRecordTab_(name) {
  var map = splitCreatedRead_();
  map[name] = Date.now();
  splitCreatedWrite_(map);
  retentionHoldTabs_([name], SPLIT_HOLD_DAYS_);
}

/** Opens the source: a spreadsheet link or id, or '' for this workbook. */
function splitOpenSource_(ref) {
  var s = String(ref || '').trim();
  if (!s) return SpreadsheetApp.getActiveSpreadsheet();
  var m = s.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return SpreadsheetApp.openById(m ? m[1] : s);
}

/** Menu: split a multi-day sheet into daily Call_Legs tabs, then offer Bulk Export. */
function splitMultiDaySheet() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var t0 = Date.now();
  var a = ui.prompt('Split a multi-day sheet (1 of 2)',
    'Paste the link (or id) of the spreadsheet holding the multi-day 8x8 export.\nLeave blank if the tab is in THIS workbook.',
    ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return;
  var src;
  try { src = splitOpenSource_(a.getResponseText()); }
  catch (e) { ui.alert('Could not open that spreadsheet', String(e && e.message || e), ui.ButtonSet.OK); return; }
  var b = ui.prompt('Split a multi-day sheet (2 of 2)', 'Name of the tab holding the export:', ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return;
  var tabName = String(b.getResponseText() || '').trim();
  var sh = src.getSheetByName(tabName);
  if (!sh) { ui.alert('No tab named "' + tabName + '" in ' + src.getName() + '.'); return; }
  if (src.getId() === ss.getId() && /^Call_Legs_\d{4}-\d{2}-\d{2}$/.test(tabName)) {
    ui.alert('That is already a daily tab -- pick the multi-day sheet.'); return;
  }

  var range = sh.getDataRange();
  var displays = range.getDisplayValues();
  var grid = splitMergeGrid_(range.getValues(), displays);
  var layout = sourceLayoutProblem_(displays);
  if (layout) {
    ui.alert('Not split: the columns do not look like the 8x8 call-legs export',
      layout + '. Nothing was written (CAP-3 -- the same check every import runs).', ui.ButtonSet.OK);
    return;
  }
  var plan = splitPlan_(grid);
  if (!plan.days.length) { ui.alert('No dated rows found -- nothing to split.'); return; }
  if (plan.days.length > SPLIT_MAX_DAYS_) {
    ui.alert('Too many days', 'This sheet holds ' + plan.days.length + ' days (' + plan.days[0].iso + ' to '
      + plan.days[plan.days.length - 1].iso + '). Split at most ' + SPLIT_MAX_DAYS_ + ' at a time -- a week is the '
      + 'recommended size (workbook cell space, Operator State #62).', ui.ButtonSet.OK);
    return;
  }
  var short = splitShortDays_(plan.days);
  var recorded = splitCreatedRead_();
  var lines = [], toWrite = [], flagged = [], earlier = [], redo = {};
  plan.days.forEach(function (d) {
    var name = 'Call_Legs_' + d.iso;
    var label = SPLIT_WEEKDAY_NAMES_[splitIsoWeekday_(d.iso)] + ' ' + d.iso + ': ' + d.legs + ' legs, ' + d.calls + ' calls -- ';
    var existing = ss.getSheetByName(name);
    if (existing && existing.getLastRow() > 0) {
      var er = existing.getDataRange();
      var c = splitCompareDay_(d.rows, splitMergeGrid_(er.getValues(), er.getDisplayValues()));
      var same = !c.missing && !c.extra && !c.differing;
      if (recorded[name] && same) {
        earlier.push(name);
        lines.push(label + 'written by an earlier split run, complete');
      } else if (recorded[name] && c.missing && !c.extra && !c.differing) {
        // SPL-2: the signature of a write that died part-way -- every leg the
        // tab holds matches, some are missing. It is the split's own tab.
        redo[name] = true;
        toWrite.push(d);
        lines.push(label + 'written only PART-WAY by an earlier split run (' + c.tabLegs + ' of ' + c.splitLegs
          + ' legs) -- rewrite');
      } else {
        lines.push(label + 'tab exists, not written; compared: ' + (same ? 'IDENTICAL'
          : (c.missing + ' legs missing from the tab, ' + c.extra + ' only in the tab, ' + c.differing + ' differ'
            + (c.sample ? ' (e.g. ' + c.sample + ')' : ''))));
      }
    } else if (short[d.iso]) {
      flagged.push(d.iso);
      lines.push(label + 'HELD BACK: ' + short[d.iso]);
    } else {
      toWrite.push(d);
      lines.push(label + 'write');
    }
  });
  if (plan.undated) lines.push(plan.undated + ' row(s) had no date and no dated call -- left out.');

  var ask = ui.prompt('Split: ' + plan.days.length + ' day(s) found', lines.join('\n')
    + '\n\nOK writes the days marked "write". To ALSO write a held-back day, type its date(s), comma-separated.',
    ui.ButtonSet.OK_CANCEL);
  if (ask.getSelectedButton() !== ui.Button.OK) return;
  var extra = String(ask.getResponseText() || '').split(/[\s,]+/).filter(function (x) { return flagged.indexOf(x) !== -1; });
  plan.days.forEach(function (d) { if (extra.indexOf(d.iso) !== -1) toWrite.push(d); });
  toWrite.sort(function (x, y) { return x.iso < y.iso ? -1 : 1; });
  if (!toWrite.length) { ui.alert('Nothing to write.'); return; }

  // SPL-2: one day at a time; stop at the first failed write (a timeout
  // means the spreadsheet service is struggling -- piling on makes it worse)
  // or once the bulk time budget is spent, and say what was not attempted.
  var budget = bulkTimeLimitMs_();
  var created = [], failed = [], notTried = [], stopped = '';
  toWrite.forEach(function (d, k) {
    var name = 'Call_Legs_' + d.iso;
    if (!stopped && k > 0 && Date.now() - t0 > budget) stopped = 'the time budget was reached';
    if (stopped) { notTried.push(d.iso); return; }
    if (redo[name]) {
      try { ss.deleteSheet(ss.getSheetByName(name)); }
      catch (e) {
        failed.push(name + ': could not remove the part-written tab (' + ((e && e.message) ? e.message : e) + ')');
        stopped = 'a failed write';
        return;
      }
    }
    var outcome = writeCallLegsTab_(ss, name, [plan.header].concat(d.rows), { beforeWrite: splitRecordTab_ });
    if (outcome === 'imported') created.push(name);
    else {
      failed.push(name + ': ' + outcome);
      if (outcome.indexOf('failed') === 0) stopped = 'a failed write';
    }
  });
  var msg = 'Wrote ' + created.length + ' daily tab(s)' + (failed.length ? '; ' + failed.length + ' failed: ' + failed.join('; ') : '') + '.'
    + (created.length ? ' They are held from the nightly prune for ' + SPLIT_HOLD_DAYS_ + ' days -- after the rebuild, use '
      + '"Remove split tabs already rebuilt" -- or the nightly prune removes each one after the hold, once it is rebuilt.' : '');
  if (stopped) {
    ui.alert('Split stopped early', msg + '\n\nStopped because ' + stopped
      + (notTried.length ? '; ' + notTried.length + ' day(s) not attempted: ' + notTried.join(', ') : '') + '.'
      + '\n\nRun the split again on the same sheet: it leaves the tabs already written complete alone, rewrites one '
      + 'written only part-way, and writes the rest. Bulk Export is offered once every day is written.', ui.ButtonSet.OK);
    return;
  }
  var ready = created.concat(earlier).sort();
  if (!created.length) { ui.alert('Split', msg, ui.ButtonSet.OK); return; }

  var props = PropertiesService.getScriptProperties();
  var q = JSON.parse(props.getProperty('bulkQueue') || '[]');
  var qi = parseInt(props.getProperty('bulkIndex') || '0', 10);
  if (q.length && qi < q.length) {
    ui.alert('Split', msg + '\n\nA Bulk Export queue is still in progress (' + qi + ' of ' + q.length
      + ' done), so these dates were NOT queued. Finish it with "Resume Bulk Processing", then run Bulk Export for '
      + ready[0].slice(10) + ' to ' + ready[ready.length - 1].slice(10) + '.', ui.ButtonSet.OK);
    return;
  }
  var go = ui.alert('Split', msg + '\n\nQueue Bulk Export for these ' + ready.length + ' date(s) now?'
    + (earlier.length ? ' (' + earlier.length + ' of them written by an earlier split run.)' : '') + ' It force-rebuilds '
    + 'each date (all five history sheets + Direct) from its tab.', ui.ButtonSet.YES_NO);
  if (go !== ui.Button.YES) return;
  var dates = ready.map(function (n) { return n.slice(10); });
  props.setProperty('bulkQueue', JSON.stringify(dates));
  props.setProperty('bulkIndex', '0');
  props.setProperty('bulkReport', JSON.stringify([]));
  processBulkQueue();
}

/** Menu: delete the split tabs the build ledger shows rebuilt since the split. */
function removeRebuiltSplitTabs() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var map = splitCreatedRead_();
  Object.keys(map).forEach(function (n) { if (!ss.getSheetByName(n)) delete map[n]; });
  if (!Object.keys(map).length) { splitCreatedWrite_(map); ui.alert('No split tabs are waiting to be removed.'); return; }
  var ledger = SpreadsheetApp.openById(getTargetSsId_()).getSheetByName(BUILD_LEDGER_SHEET_);
  if (!ledger) {
    ui.alert('No build ledger yet', 'The "' + BUILD_LEDGER_SHEET_ + '" tab does not exist in the CDR Report workbook, '
      + 'so nothing can show a rebuild. Deploy cdr-import with the build ledger (ST3, Operator State #96), rebuild, then retry.',
      ui.ButtonSet.OK);
    return;
  }
  var last = ledger.getLastRow();
  var rows = last > 1 ? ledger.getRange(2, 1, last - 1, 3).getDisplayValues() : [];
  var res = splitTabsRebuilt_(map, rows);
  // BM-1: a tab whose date is still waiting for the bulk run's Neon copy stays
  // -- the inbound / outbound copy reads it, and neither table can be rebuilt
  // without it.
  // BRS-10 (FO-262-1): read the queue STRICTLY. The lenient reader answers {}
  // when the queue cannot be read, which here meant "nothing is waiting" and
  // the tabs were deleted anyway -- the only source the inbound / outbound
  // copy has. The prune refuses on the same fault (BRS-2); so does this.
  var neonPending = {};
  if (typeof bulkNeonPendingDatesStrict_ === 'function') {
    try { neonPending = bulkNeonPendingDatesStrict_(); }
    catch (eQ) {
      ui.alert('Not removed', 'The bulk run\'s Neon copy queue could not be read (' + (eQ && eQ.message ? eQ.message : eQ)
        + '), so nothing can show which of these tabs it still needs. No tab was removed. Run CDR Tools → '
        + '"Finish Neon copy for the last bulk run" (or fix the queue it reports), then retry.', ui.ButtonSet.OK);
      return;
    }
  }
  res.remove = res.remove.filter(function (n) {
    var m = String(n).match(/(\d{4}-\d{2}-\d{2})$/);
    if (m && neonPending[m[1]]) {
      res.keep.push({ name: n, why: 'waiting for the bulk run\'s Neon copy (it reads this tab)' });
      return false;
    }
    return true;
  });
  if (!res.remove.length) {
    ui.alert('Nothing rebuilt yet', res.keep.map(function (k) { return k.name + ': ' + k.why; }).join('\n'), ui.ButtonSet.OK);
    return;
  }
  var ok = ui.alert('Remove ' + res.remove.length + ' split tab(s)?', 'Rebuilt, will be removed:\n' + res.remove.join('\n')
    + (res.keep.length ? '\n\nKept:\n' + res.keep.map(function (k) { return k.name + ': ' + k.why; }).join('\n') : ''),
    ui.ButtonSet.YES_NO);
  if (ok !== ui.Button.YES) return;
  var holds = retentionHoldRead_(), removed = 0;
  res.remove.forEach(function (n) {
    var sh = ss.getSheetByName(n);
    if (sh) { ss.deleteSheet(sh); removed++; }
    delete map[n];
    delete holds[n];
  });
  splitCreatedWrite_(map);
  retentionHoldWrite_(holds);
  ui.alert('Removed ' + removed + ' split tab(s).' + (res.keep.length ? ' ' + res.keep.length + ' kept until rebuilt.' : ''));
}
