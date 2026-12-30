/**
 * Company holiday editor (HOL-1, owner 2026-12-30; Operator State #27).
 *
 * The `Company Holidays` sheet stays the list -- its reader is Util.gs's
 * getCompanyHolidayRanges_, and team-tools reads the same tab (#68) -- so this
 * file only edits it: one row per holiday, the date grammar written for the
 * admin (a hand-typed 1/1/2027 is ignored without a word). It shares a window
 * with Exception days, in a tab of its own: a company holiday is a day the
 * company is CLOSED (no scheduled email, not a working day, calls still
 * counted); an exception day was open, and its calls leave the figures.
 *
 * The four public calls are the INV-01 admin config carve-out: each starts
 * with assertAdmin_(), validates, serializes on the script lock, neutralizes
 * formula text (sheetSafeCell_), drops the per-execution list, and leaves a
 * usage row. A write names the row AND the dates it expects there, so an edit
 * made meanwhile in the sheet is refused, never overwritten.
 */

var HOLIDAY_LABEL_MAX_ = 100;
var HOLIDAY_ADD_MAX_ = 40;      // one request; the suggestions are at most 14
var HOLIDAY_SPAN_MAX_ = 31;     // days in one row -- a longer one is a mistyped year

/** PURE. 'YYYY-MM-DD' plus n days. */
function holidayAddDays_(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** PURE. 0 = Sunday .. 6 = Saturday. */
function holidayDow_(iso) { return new Date(iso + 'T12:00:00Z').getUTCDay(); }

/** PURE. The nth (1-based) `dow` of a month; n = -1 is the last one. */
function holidayNthDow_(year, month, dow, n) {
  const mm = (month < 10 ? '0' : '') + month;
  if (n > 0) {
    const first = year + '-' + mm + '-01';
    return holidayAddDays_(first, (dow - holidayDow_(first) + 7) % 7 + 7 * (n - 1));
  }
  const next = month === 12 ? (year + 1) + '-01-01' : year + '-' + (month < 9 ? '0' : '') + (month + 1) + '-01';
  const last = holidayAddDays_(next, -1);
  return holidayAddDays_(last, -((holidayDow_(last) - dow + 7) % 7));
}

/**
 * PURE. The holidays the editor can suggest for a year. `usual` = the owner
 * named it as a day the company is normally closed (2026-12-30); the others
 * are offered unticked until the list shows the company has taken them before.
 * A fixed date that falls on a weekend moves to the FOLLOWING Monday (the
 * owner's rule -- not the federal one, which gives a Saturday the Friday).
 */
function holidaySuggestionsForYear_(year) {
  const fixed = function (id, label, md, usual) {
    const actual = year + '-' + md;
    const dow = holidayDow_(actual);
    const date = dow === 6 ? holidayAddDays_(actual, 2) : (dow === 0 ? holidayAddDays_(actual, 1) : actual);
    return { id: id, label: label, date: date, actual: actual, usual: usual };
  };
  const floating = function (id, label, date, usual) {
    return { id: id, label: label, date: date, actual: date, usual: usual };
  };
  const thanks = holidayNthDow_(year, 11, 4, 4);
  return [
    fixed('new-year', "New Year's Day", '01-01', true),
    floating('memorial', 'Memorial Day', holidayNthDow_(year, 5, 1, -1), false),
    fixed('july4', 'Independence Day', '07-04', true),
    floating('labor', 'Labor Day', holidayNthDow_(year, 9, 1, 1), false),
    floating('thanksgiving', 'Thanksgiving Day', thanks, true),
    floating('day-after', 'Employee Appreciation Day', holidayAddDays_(thanks, 1), true),
    fixed('christmas', 'Christmas Day', '12-25', false),
  ];
}

/** PURE. The weekdays a suggestion could already be listed under: its own date, or the Friday before a Saturday holiday. */
function holidayListedDates_(s) {
  return holidayDow_(s.actual) === 6 ? [s.date, holidayAddDays_(s.actual, -1)] : [s.date];
}

/**
 * PURE. What to offer: from `todayIso` to the end of NEXT year. `rows` are the
 * editor's rows; `inForce` the ranges the app uses now (the older property
 * list, while the sheet has no active row). `listed` = 'active' | 'off' (a row already holds the day);
 * `preselect` = not listed, and either usual or on the list in another year.
 */
function suggestCompanyHolidays_(todayIso, rows, inForce) {
  const year = Number(String(todayIso).slice(0, 4));
  const covering = function (s) {
    const dates = holidayListedDates_(s);
    let hit = null;
    (rows || []).forEach(function (r) {
      if (hit && hit.active) return;
      if (dates.some(function (d) { return isDateInSkipRanges_(d, r.ranges); })) hit = r;
    });
    return hit;
  };
  let first = year, last = year + 1;
  const known = (inForce || []).slice();
  (rows || []).forEach(function (r) { if (r.active) Array.prototype.push.apply(known, r.ranges); });
  known.forEach(function (g) { first = Math.min(first, Number(g.from.slice(0, 4))); });
  first = Math.max(first, year - 10);
  const taken = {};
  for (let y = first; y <= last; y++) {
    holidaySuggestionsForYear_(y).forEach(function (s) {
      if (holidayListedDates_(s).some(function (d) { return isDateInSkipRanges_(d, known); })) taken[s.id] = true;
    });
  }
  const out = [];
  [year, year + 1].forEach(function (y) {
    holidaySuggestionsForYear_(y).forEach(function (s) {
      if (s.date < todayIso) return;
      const hit = covering(s);
      out.push({ date: s.date, label: s.label, actual: s.actual,
        listed: hit ? (hit.active ? 'active' : 'off') : '',
        preselect: !hit && (s.usual || !!taken[s.id]) });
    });
  });
  return out;
}

/** PURE. A Dates cell as text, a coerced Date formatted in the SPREADSHEET's zone (INV-02's twin). */
function holidayCellText_(cell, tz) {
  if (cell instanceof Date) {
    return isNaN(cell.getTime()) ? '' : Utilities.formatDate(cell, tz || Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(cell == null ? '' : cell).trim();
}

/** Every row of the sheet the editor can show; `unreadable` collects the date text no reader can use. */
function readCompanyHolidayRows_(ss, unreadable) {
  const sheet = ss.getSheetByName(SHEETS.COMPANY_HOLIDAYS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  let tz = null;
  try { tz = ss.getSpreadsheetTimeZone(); } catch (e) { tz = null; }
  const width = Math.min(Math.max(sheet.getMaxColumns(), 1), COMPANY_HOLIDAYS_HEADERS.length);
  const out = [];
  sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues().forEach(function (r, i) {
    const spec = holidayCellText_(r[0], tz);
    if (!spec) return;
    const ranges = [];
    spec.split(',').forEach(function (tok) {
      if (!tok.trim()) return;
      const g = parseSkipDateRanges_(tok)[0];
      if (g && isCalendarIsoDate_(g.from) && isCalendarIsoDate_(g.to)) ranges.push({ from: g.from, to: g.to });
      else if (unreadable) unreadable.push({ row: i + 2, value: tok.trim().slice(0, 40) });
    });
    if (!ranges.length) return;
    out.push({ row: i + 2, dates: spec, ranges: ranges,
      label: String(r[1] == null ? '' : r[1]).trim(),
      // The reader's own test (sheetReadCompanyHolidayRanges_): only FALSE parks a row.
      active: !(r[2] === false || String(r[2] == null ? '' : r[2]).trim().toLowerCase() === 'false'),
      notes: String(r[3] == null ? '' : r[3]).trim() });
  });
  return out;
}

function getCompanyHolidaysInit() {
  assertAdmin_();
  const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  const unreadable = [];
  const rows = readCompanyHolidayRows_(openSpreadsheet_(), unreadable);
  const inForce = getCompanyHolidayRanges_() || [];
  const out = { today: today, holidays: rows, inForce: inForce,
    suggestions: suggestCompanyHolidays_(today, rows, inForce) };
  if (unreadable.length) out.unreadable = unreadable;
  // The older Script Property list is in force only while the sheet has no
  // active row; the first row added here replaces ALL of it (H1: never merged).
  if (companyHolidaySource_().indexOf('property') === 0 && inForce.length) out.fromProperty = true;
  return out;
}

/** Validates one { from, to, label } -> the row's Dates text, label and span; throws in the admin's words. */
function holidayClean_(d, thisYear) {
  const from = String((d && d.from) || '').trim();
  const to = String((d && d.to) || '').trim() || from;
  if (!isCalendarIsoDate_(from)) throw new Error('Choose a date.');
  if (!isCalendarIsoDate_(to)) throw new Error('The end date is not a real date.');
  if (to < from) throw new Error('The end date is before the first date.');
  if (to > holidayAddDays_(from, HOLIDAY_SPAN_MAX_ - 1)) throw new Error('That is more than ' + HOLIDAY_SPAN_MAX_ + ' days -- check the year of the end date.');
  const y = Number(from.slice(0, 4));
  if (y < thisYear - 5 || y > thisYear + 5) throw new Error('Check the year: ' + from + ' is more than five years away.');
  const label = String((d && d.label) || '').trim();
  if (!label) throw new Error('Give the holiday a name (for example "Memorial Day").');
  if (label.length > HOLIDAY_LABEL_MAX_) throw new Error('Keep the name to ' + HOLIDAY_LABEL_MAX_ + ' characters.');
  return { from: from, to: to, label: label, dates: from === to ? from : from + '..' + to };
}

/** Throws when a listed row (switched off included) already holds one of these days. */
function holidayRefuseOverlap_(c, rows, exceptRow) {
  rows.forEach(function (r) {
    if (r.row === exceptRow) return;
    if (r.ranges.some(function (g) { return g.from <= c.to && g.to >= c.from; })) {
      throw new Error(c.dates + ' is already on the list: ' + (r.label || r.dates) + (r.active ? '.' : ' (switched off).'));
    }
  });
}

/** Runs one write under the script lock, then returns the editor's fresh init. */
function holidayWrite_(kind, detail, fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) throw new Error('Busy — please retry.');
  try {
    fn(openSpreadsheet_());
    COMPANY_HOLIDAYS_MEMO_ = null;   // the list in force is re-read below
  } finally {
    lock.releaseLock();
  }
  const user = resolveUser_(Session.getActiveUser().getEmail());
  Logger.log('Company holidays %s by %s: %s', kind, user && user.email, detail);
  try { logReportUsage_('companyHolidays:' + kind, detail, user, false); } catch (eU) {}
  return getCompanyHolidaysInit();
}

/** The named row, only while it still holds the dates the editor showed. */
function holidayRowFor_(ss, req) {
  const row = Number(req && req.row);
  const was = String((req && req.was) || '');
  const hit = readCompanyHolidayRows_(ss).filter(function (r) { return r.row === row && r.dates === was; })[0];
  if (!hit) throw new Error('The list has changed since you opened it -- close this window and open it again.');
  return hit;
}

/** Add holidays: { holidays: [{ from, to, label }] } (one from the form, or the ticked suggestions). All or none. */
function addCompanyHolidays(req) {
  assertAdmin_();
  const list = (req && req.holidays) || [];
  if (!Array.isArray(list) || !list.length) throw new Error('Choose at least one holiday.');
  if (list.length > HOLIDAY_ADD_MAX_) throw new Error('Add at most ' + HOLIDAY_ADD_MAX_ + ' holidays at a time.');
  const thisYear = Number(Utilities.formatDate(new Date(), TZ, 'yyyy'));
  const clean = list.map(function (d) { return holidayClean_(d, thisYear); });
  clean.sort(function (a, b) { return a.from < b.from ? -1 : (a.from > b.from ? 1 : 0); });
  for (let i = 1; i < clean.length; i++) {
    if (clean[i].from <= clean[i - 1].to) throw new Error(clean[i].dates + ' is in the list twice.');
  }
  return holidayWrite_('add', clean.map(function (c) { return c.dates; }).join(', '), function (ss) {
    let sheet = ss.getSheetByName(SHEETS.COMPANY_HOLIDAYS);
    if (!sheet) {
      sheet = ss.insertSheet(SHEETS.COMPANY_HOLIDAYS);
      sheet.appendRow(COMPANY_HOLIDAYS_HEADERS.slice());
      sheet.setFrozenRows(1);
    }
    const rows = readCompanyHolidayRows_(ss);
    clean.forEach(function (c) { holidayRefuseOverlap_(c, rows, -1); });
    const at = sheet.getLastRow() + 1;
    const need = at + clean.length - 1 - sheet.getMaxRows();
    if (need > 0) sheet.insertRowsAfter(sheet.getMaxRows(), need);
    // Dates as TEXT on the exact rows written: a lone date is otherwise
    // coerced to a Date, and a row past setup()'s pinned range is not pinned.
    sheet.getRange(at, 1, clean.length, 1).setNumberFormat('@');
    sheet.getRange(at, 1, clean.length, 4).setValues(clean.map(function (c) {
      return [c.dates, sheetSafeCell_(c.label), 'TRUE', ''];
    }));
  });
}

/**
 * Change one row: { row, was, active } switches it on or off;
 * { row, was, from, to, label } rewrites its dates and name. Notes are kept.
 */
function updateCompanyHoliday(req) {
  assertAdmin_();
  const toggling = !!req && !req.from && typeof req.active === 'boolean';
  const c = toggling ? null : holidayClean_(req, Number(Utilities.formatDate(new Date(), TZ, 'yyyy')));
  return holidayWrite_(toggling ? (req.active ? 'on' : 'off') : 'edit', c ? c.dates : String(req.was || ''), function (ss) {
    const hit = holidayRowFor_(ss, req);
    const sheet = ss.getSheetByName(SHEETS.COMPANY_HOLIDAYS);
    if (toggling) { sheet.getRange(hit.row, 3, 1, 1).setValues([[req.active ? 'TRUE' : 'FALSE']]); return; }
    holidayRefuseOverlap_(c, readCompanyHolidayRows_(ss), hit.row);
    sheet.getRange(hit.row, 1, 1, 1).setNumberFormat('@');
    sheet.getRange(hit.row, 1, 1, 2).setValues([[c.dates, sheetSafeCell_(c.label)]]);
  });
}

/** Remove one row: { row, was }. The day is an ordinary working day again. */
function removeCompanyHoliday(req) {
  assertAdmin_();
  return holidayWrite_('remove', String((req && req.was) || ''), function (ss) {
    ss.getSheetByName(SHEETS.COMPANY_HOLIDAYS).deleteRow(holidayRowFor_(ss, req).row);
  });
}
