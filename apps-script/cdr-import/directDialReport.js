/**
 * directDialReport.js -- DDR-1 (owner 2026-12-09): calls to each employee's
 * direct line from OUTSIDE, one column per month, in the owner's own report
 * spreadsheet.
 *
 * The owner downloads the dashboard's Direct Calls report CSV for one month
 * (all departments), imports it into a scratch spreadsheet, and runs
 * CDR Tools -> Reports -> "Direct-line calls: add a month…". Per agent the
 * figure is the CSV's
 *
 *     IB ext on their direct line
 *
 * -- every outside call that came in on the agent's OWN number, answered or
 * not (DDR-2, owner 2026-12-16; the dashboard's DID-2 split). Calls that came
 * in on a main line (through its phone menu) or that a colleague handed over
 * are NOT counted -- DDR-1 counted every outside call that rang the
 * extension (cols L + P + R), which included both. Calls with no record of
 * how they arrived ("IB ext before the split": dates captured before the
 * split existed, or 8x8 recorded no dial-in) are not counted either, and the
 * import says how many there were before it writes. It goes into the report tab's column for that
 * month: names in col A from row 2, month headers in row 1 ("Jan 26",
 * "Jan 2026", "2026-01", or a date in that month). A missing month column is
 * added at the right-hand end.
 *
 * What it will not do silently:
 *   - the CSV's columns are found by HEADER NAME, never position, and a CSV
 *     missing one of the four is refused;
 *   - a report that spans two months is refused; one that covers part of a
 *     month, ends early ("Data runs through"), or names "Workdays with no
 *     data" is shown first and written only on a Yes -- those are the dates
 *     still to backfill;
 *   - an agent the CSV lists twice (two departments) is summed;
 *   - a cell holding a FORMULA, or a row named "Total…", is never written;
 *   - a listed agent the CSV does not have gets 0 only when the CSV is the
 *     ALL-departments report (no direct calls that month); from a
 *     one-department CSV their cell is left as it is;
 *   - an agent with calls who is NOT on the list is named, and added at the
 *     bottom only on a Yes.
 *
 * Reads the scratch spreadsheet, writes only the report tab. The report
 * spreadsheet and tab are remembered for next time (DIRECT_DIAL_REPORT_DEST).
 */

var DDR_DEST_PROP_ = 'DIRECT_DIAL_REPORT_DEST';
var DDR_COLS_ = Object.freeze({
  agent: 'Agent', dept: 'Dept',
  answered: 'IB ext answered', missedFree: 'IB ext missed (free)', missedBusy: 'IB ext missed (busy)',
  line: 'IB ext on their direct line', unsplit: 'IB ext before the split',
});
var DDR_MONTHS_ = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** PURE. Name key for matching: trimmed, single-spaced, case-folded, no leading apostrophe. */
function ddrNameKey_(s) {
  return String(s == null ? '' : s).replace(/^'/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** PURE. "Jan 26" -> "Jan 26" label for a 'YYYY-MM' key. */
function ddrMonthLabel_(key) {
  var p = String(key).split('-');
  var m = DDR_MONTHS_[Number(p[1]) - 1];
  return m.charAt(0).toUpperCase() + m.slice(1) + ' ' + p[0].slice(2);
}

/** PURE. Days in a 'YYYY-MM' month. */
function ddrDaysIn_(key) {
  var p = String(key).split('-');
  return new Date(Date.UTC(Number(p[0]), Number(p[1]), 0)).getUTCDate();
}

/**
 * PURE. A header cell's DISPLAY text -> 'YYYY-MM', or null. Accepts "Jan 26",
 * "Jan-26", "January 2026", "2026-01", "1/2026", and a date shown as
 * M/D/YYYY or YYYY-MM-DD (its month). A typed "Jan 26" that Sheets turned
 * into the date 1/26/2026 still reads as January 2026.
 */
function ddrMonthOfHeader_(s) {
  var t = String(s == null ? '' : s).trim();
  if (!t) return null;
  var y, mo, m;
  if ((m = t.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/))) { y = Number(m[1]); mo = Number(m[2]); }
  else if ((m = t.match(/^(\d{1,2})\/(\d{4})$/))) { mo = Number(m[1]); y = Number(m[2]); }
  else if ((m = t.match(/^(\d{1,2})\/\d{1,2}\/(\d{2}|\d{4})$/))) { mo = Number(m[1]); y = Number(m[2]); }
  else if ((m = t.match(/^([A-Za-z]{3,9})\.?[\s\-'’]*(\d{2}|\d{4})$/))) {
    var i = DDR_MONTHS_.indexOf(m[1].slice(0, 3).toLowerCase());
    if (i < 0) return null;
    mo = i + 1; y = Number(m[2]);
  } else return null;
  if (y < 100) y += 2000;
  if (!(mo >= 1 && mo <= 12) || y < 2000 || y > 2100) return null;
  return y + '-' + (mo < 10 ? '0' : '') + mo;
}

/**
 * PURE. The CSV, as imported into a sheet (getValues grid) -> { agents, month,
 * from, to, scope, allDepts, warnings[], error, outside, unsplit }. agents:
 * [{ name, key, total, depts[], blank }] with a name listed twice summed into
 * one entry; total = "IB ext on their direct line" (DDR-2). outside = every
 * outside call that rang an extension (L + P + R), unsplit = the calls with no
 * record of how they arrived -- both for the confirmation, never written.
 * month: 'YYYY-MM' from the report's period line, or null when the CSV has no
 * period line (the header pasted alone) -- the caller asks.
 */
function ddrParseReport_(grid) {
  var out = { agents: [], month: null, from: null, to: null, scope: null, allDepts: false, warnings: [], error: null,
    outside: 0, unsplit: 0 };
  var rows = grid || [];
  var hdr = -1;
  for (var r = 0; r < rows.length && r < 40; r++) {
    var a = String(rows[r][0] == null ? '' : rows[r][0]).trim();
    var b = String(rows[r][1] == null ? '' : rows[r][1]).trim();
    if (a === 'Direct Calls report') {
      var pm = b.match(/(\d{4}-\d{2}-\d{2})\s*to\s*(\d{4}-\d{2}-\d{2})/);
      if (pm) { out.from = pm[1]; out.to = pm[2]; }
    } else if (a === 'Scope') {
      out.scope = b; out.allDepts = /^all departments$/i.test(b);
    } else if (a === 'Data runs through') {
      out.warnings.push('The report stops at ' + b + ' (you asked through ' + String(rows[r][3] || '') + ') -- later days had no data yet.');
    } else if (a === 'Workdays with no data') {
      out.warnings.push('Workdays with no data in this report: ' + b + '. Backfill them and download the month again for a full count.');
    } else if (a === DDR_COLS_.agent) { hdr = r; break; }
  }
  if (hdr < 0) { out.error = 'No header row starting with "Agent" -- is this the Direct Calls report CSV?'; return out; }

  var col = {};
  rows[hdr].forEach(function (h, i) { var k = String(h == null ? '' : h).trim(); if (k && col[k] == null) col[k] = i; });
  var need = [DDR_COLS_.agent, DDR_COLS_.line, DDR_COLS_.unsplit];
  var missing = need.filter(function (k) { return col[k] == null; });
  if (missing.length) {
    out.error = 'The CSV has no column ' + missing.map(function (k) { return '"' + k + '"'; }).join(', ') + '.'
      + (col[DDR_COLS_.agent] != null ? ' Download the month again from the dashboard\'s Direct Calls report -- older downloads do not say how each call arrived.' : '');
    return out;
  }

  if (out.from && out.to) {
    if (out.from.slice(0, 7) !== out.to.slice(0, 7)) {
      out.error = 'This report covers ' + out.from + ' to ' + out.to + ' -- more than one month. Download one month at a time.';
      return out;
    }
    out.month = out.from.slice(0, 7);
    var last = out.month + '-' + ddrDaysIn_(out.month);
    if (out.from !== out.month + '-01' || out.to !== last) {
      out.warnings.unshift('The report covers ' + out.from + ' to ' + out.to + ', not the whole month (' + out.month + '-01 to ' + last + ').');
    }
  }

  var num = function (v) { var n = Number(v); return (v === '' || v == null || !isFinite(n)) ? 0 : n; };
  var byKey = {}, blanks = 0, rowsSeen = 0;
  for (var i = hdr + 1; i < rows.length; i++) {
    var row = rows[i];
    var name = String(row[col[DDR_COLS_.agent]] == null ? '' : row[col[DDR_COLS_.agent]]).replace(/^'/, '').trim();
    if (!name) continue;
    rowsSeen++;
    var lineCell = row[col[DDR_COLS_.line]];
    var blank = lineCell === '' || lineCell == null;
    var total = num(lineCell);
    var outside = [DDR_COLS_.answered, DDR_COLS_.missedFree, DDR_COLS_.missedBusy]
      .reduce(function (s, k) { return s + (col[k] != null ? num(row[col[k]]) : 0); }, 0);
    out.outside += outside;
    out.unsplit += blank ? outside : num(row[col[DDR_COLS_.unsplit]]);
    if (blank) blanks++;
    var key = ddrNameKey_(name);
    var e = byKey[key];
    if (!e) { e = byKey[key] = { name: name, key: key, total: 0, depts: [], blank: false }; out.agents.push(e); }
    e.total += total;
    e.blank = e.blank || blank;
    var d = col[DDR_COLS_.dept] != null ? String(row[col[DDR_COLS_.dept]] || '').trim() : '';
    if (d && e.depts.indexOf(d) < 0) e.depts.push(d);
  }
  if (!out.agents.length) { out.error = 'The CSV lists no agents under its header row.'; return out; }
  if (blanks === rowsSeen) {
    out.error = 'The "' + DDR_COLS_.line + '" column is blank on every row: the report could not read how calls arrived '
      + 'when it was downloaded. Download the month again.';
    return out;
  }
  if (blanks) out.warnings.push(blanks + ' agent row(s) have a blank "' + DDR_COLS_.line + '" figure -- they count as 0.');
  if (out.unsplit > 0) {
    out.warnings.push(out.unsplit + ' of ' + out.outside + ' outside call(s) this month have no record of how they arrived '
      + '(dates captured before the split existed, or no dial-in number recorded) and are NOT counted. Re-importing those '
      + 'dates (Operator State #56) fills them in; then download the month again.');
  }
  return out;
}

/**
 * PURE. What to write. names: col A display values from row 2 down;
 * formulas: the month column's formulas for the same rows ('' = none, or []
 * when the column is new); headers: row 1 display values. Returns
 * { monthCol (1-based), newColumn, writes: [{ row, value }], zeroed,
 * notListed: [{ name, total, depts }], skippedFormula: [names], listed }.
 */
function ddrPlan_(parsed, month, names, formulas, headers) {
  var monthCol = -1;
  for (var c = 1; c < headers.length; c++) {   // col A holds the names
    if (ddrMonthOfHeader_(headers[c]) === month) { monthCol = c + 1; break; }
  }
  var newColumn = monthCol < 0;
  if (newColumn) {
    var lastUsed = 0;
    headers.forEach(function (h, i) { if (String(h == null ? '' : h).trim()) lastUsed = i + 1; });
    monthCol = Math.max(lastUsed, 1) + 1;
  }
  var byKey = {};
  parsed.agents.forEach(function (a) { byKey[a.key] = a; });
  var seen = {}, writes = [], skippedFormula = [], zeroed = 0, listed = 0;
  names.forEach(function (n, i) {
    var key = ddrNameKey_(n);
    if (!key || /^total\b/.test(key)) return;
    listed++;
    var a = byKey[key];
    if (a) seen[key] = true;
    if (!a && !parsed.allDepts) return;   // one-department CSV: leave other depts' agents as they are
    if (formulas[i]) { skippedFormula.push(String(n).trim()); return; }
    if (!a) zeroed++;
    writes.push({ row: i + 2, value: a ? a.total : 0 });
  });
  var notListed = parsed.agents.filter(function (a) { return !seen[a.key] && a.total > 0; })
    .map(function (a) { return { name: a.name, total: a.total, depts: a.depts }; })
    .sort(function (x, y) { return y.total - x.total || (x.name < y.name ? -1 : 1); });
  return { monthCol: monthCol, newColumn: newColumn, writes: writes, zeroed: zeroed,
    notListed: notListed, skippedFormula: skippedFormula, listed: listed };
}

/** Opens a spreadsheet from a link or id. */
function ddrOpen_(ref) {
  var s = String(ref || '').trim();
  var m = s.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  return SpreadsheetApp.openById(m ? m[1] : s);
}

function ddrDestRead_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(DDR_DEST_PROP_) || 'null'); }
  catch (e) { return null; }
}

/** Menu: add one month of direct-line calls to the report spreadsheet. */
function buildDirectDialMonth() {
  var ui = SpreadsheetApp.getUi();
  var here = SpreadsheetApp.getActiveSpreadsheet();
  var T = 'Direct-line calls by month';

  // 1. The scratch spreadsheet holding the month's CSV.
  var a = ui.prompt(T + ' (1 of 3)',
    'Paste the link (or id) of the scratch spreadsheet holding ONE month\'s Direct Calls report CSV '
    + '(download it with All departments). Leave blank if it is a tab of THIS workbook.', ui.ButtonSet.OK_CANCEL);
  if (a.getSelectedButton() !== ui.Button.OK) return;
  var src;
  try { src = String(a.getResponseText() || '').trim() ? ddrOpen_(a.getResponseText()) : here; }
  catch (e) { ui.alert('Could not open that spreadsheet', String(e && e.message || e), ui.ButtonSet.OK); return; }
  var b = ui.prompt(T + ' (2 of 3)', 'Name of the tab holding the CSV'
    + (src === here ? ':' : ' (blank = its first tab):'), ui.ButtonSet.OK_CANCEL);
  if (b.getSelectedButton() !== ui.Button.OK) return;
  var tabName = String(b.getResponseText() || '').trim();
  var sh = tabName ? src.getSheetByName(tabName) : (src === here ? null : src.getSheets()[0]);
  if (!sh) { ui.alert(tabName ? 'No tab named "' + tabName + '" in ' + src.getName() + '.' : 'Type the tab\'s name.'); return; }

  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) { ui.alert('That tab is empty.'); return; }
  var parsed = ddrParseReport_(sh.getRange(1, 1, lastRow, lastCol).getValues());
  if (parsed.error) { ui.alert('Cannot use this CSV', parsed.error, ui.ButtonSet.OK); return; }

  var month = parsed.month;
  if (!month) {
    var mq = ui.prompt(T, 'This CSV does not say which month it covers. Which month is it? (e.g. Jan 2026 or 2026-01)', ui.ButtonSet.OK_CANCEL);
    if (mq.getSelectedButton() !== ui.Button.OK) return;
    month = ddrMonthOfHeader_(mq.getResponseText());
    if (!month) { ui.alert('"' + mq.getResponseText() + '" is not a month I can read. Try "Jan 2026".'); return; }
    parsed.warnings.unshift('The month (' + ddrMonthLabel_(month) + ') is as you typed it -- the CSV has no period line.');
  }

  // 2. The report spreadsheet + tab (remembered).
  var prev = ddrDestRead_();
  var c = ui.prompt(T + ' (3 of 3)', 'Link (or id) of YOUR report spreadsheet'
    + (prev ? ' -- blank = ' + prev.name + ' / ' + prev.tab : '')
    + '.\nAdd " | tab name" after the link to pick the tab (blank = its first tab).\n'
    + 'Agent names are read from column A (row 2 down); month headers from row 1.', ui.ButtonSet.OK_CANCEL);
  if (c.getSelectedButton() !== ui.Button.OK) return;
  var resp = String(c.getResponseText() || '').trim();
  var destRef, destTab;
  if (!resp && prev) { destRef = prev.id; destTab = prev.tab; }
  else {
    var bar = resp.split('|');
    destRef = bar[0].trim(); destTab = (bar[1] || '').trim();
  }
  if (!destRef) { ui.alert('Paste the report spreadsheet\'s link.'); return; }
  var dest, dsh;
  try { dest = ddrOpen_(destRef); }
  catch (e2) { ui.alert('Could not open the report spreadsheet', String(e2 && e2.message || e2), ui.ButtonSet.OK); return; }
  dsh = destTab ? dest.getSheetByName(destTab) : dest.getSheets()[0];
  if (!dsh) { ui.alert('No tab named "' + destTab + '" in ' + dest.getName() + '.'); return; }
  if (dest.getId() === src.getId() && dsh.getName() === sh.getName()) { ui.alert('The report tab and the CSV tab are the same tab.'); return; }

  var dLastRow = Math.max(dsh.getLastRow(), 1), dLastCol = Math.max(dsh.getLastColumn(), 1);
  var headers = dsh.getRange(1, 1, 1, dLastCol).getDisplayValues()[0];
  var names = dLastRow >= 2 ? dsh.getRange(2, 1, dLastRow - 1, 1).getDisplayValues().map(function (r) { return r[0]; }) : [];
  var plan0 = ddrPlan_(parsed, month, names, [], headers);
  var formulas = (!plan0.newColumn && names.length)
    ? dsh.getRange(2, plan0.monthCol, names.length, 1).getFormulas().map(function (r) { return r[0]; }) : [];
  var plan = ddrPlan_(parsed, month, names, formulas, headers);
  if (!plan.listed) { ui.alert('No agent names in column A of ' + dsh.getName() + ' (row 2 down).'); return; }

  // 3. Confirm when the month is not whole, or the CSV is one department's.
  var label = ddrMonthLabel_(month);
  var warn = parsed.warnings.slice();
  if (!parsed.allDepts) warn.push('This CSV is ' + (parsed.scope ? 'scoped to ' + parsed.scope : 'not marked All departments')
    + ' -- only the agents it lists are written; everyone else\'s ' + label + ' cell is left as it is.');
  if (warn.length) {
    var go = ui.alert(T + ': check ' + label + ' first', warn.map(function (w) { return '• ' + w; }).join('\n')
      + '\n\nWrite ' + label + ' anyway?', ui.ButtonSet.YES_NO);
    if (go !== ui.Button.YES) return;
  }

  // 4. Write.
  if (plan.newColumn) {
    if (plan.monthCol > dsh.getMaxColumns()) dsh.insertColumnsAfter(dsh.getMaxColumns(), plan.monthCol - dsh.getMaxColumns());
    var hc = dsh.getRange(1, plan.monthCol);
    hc.setNumberFormat('@');   // "Jan 26" typed into a cell becomes the date 1/26 -- keep it text
    hc.setValue(label);
  }
  plan.writes.forEach(function (w) { dsh.getRange(w.row, plan.monthCol).setValue(w.value); });
  var total = plan.writes.reduce(function (s, w) { return s + w.value; }, 0);

  var added = 0;
  if (plan.notListed.length) {
    var list = plan.notListed.slice(0, 25).map(function (n) {
      return '• ' + n.name + (n.depts.length ? ' (' + n.depts.join(', ') + ')' : '') + ': ' + n.total;
    }).join('\n') + (plan.notListed.length > 25 ? '\n… and ' + (plan.notListed.length - 25) + ' more' : '');
    var add = ui.alert(T + ': not on your list', plan.notListed.length + ' agent(s) had outside calls to their line in '
      + label + ' but are not in column A:\n' + list + '\n\nAdd them at the bottom of the list?', ui.ButtonSet.YES_NO);
    if (add === ui.Button.YES) {
      var at = names.length + 2;
      for (var k = names.length - 1; k >= 0; k--) { if (String(names[k] || '').trim()) { at = k + 3; break; } }
      if (!names.some(function (n) { return String(n || '').trim(); })) at = 2;
      plan.notListed.forEach(function (n, i) {
        dsh.getRange(at + i, 1).setValue(n.name);
        dsh.getRange(at + i, plan.monthCol).setValue(n.total);
        total += n.total;
      });
      added = plan.notListed.length;
    }
  }

  try {
    PropertiesService.getScriptProperties().setProperty(DDR_DEST_PROP_,
      JSON.stringify({ id: dest.getId(), name: dest.getName(), tab: dsh.getName() }));
  } catch (e3) { /* remembering the destination is a convenience only */ }

  var lines = [
    label + ' written to ' + dest.getName() + ' / ' + dsh.getName() + (plan.newColumn ? ' (new column at the end)' : '') + '.',
    (plan.writes.length - plan.zeroed) + ' listed agent(s) from the CSV'
      + (plan.zeroed ? ', ' + plan.zeroed + ' listed agent(s) not in it set to 0' : '')
      + (added ? ', ' + added + ' added at the bottom' : '') + '.',
    'Outside calls to their direct lines: ' + total + '.',
  ];
  if (plan.skippedFormula.length) lines.push('Left alone (the cell holds a formula): ' + plan.skippedFormula.join(', ') + '.');
  if (plan.notListed.length && !added) lines.push(plan.notListed.length + ' agent(s) with calls are not on your list -- not written.');
  Logger.log('[DDR-1] ' + lines.join(' '));
  ui.alert(T, lines.join('\n'), ui.ButtonSet.OK);
}
