'use strict';

// HOL-1 (owner 2026-12-30, Operator State #27): the company-holiday editor --
// the date rules behind "Suggest holidays", and the INV-01 write path over the
// `Company Holidays` sheet the readers (and team-tools) already use.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const J = (x) => JSON.parse(JSON.stringify(x));
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'CompanyHolidays.gs'], capture: ['SHEETS', 'COMPANY_HOLIDAYS_HEADERS'] });
const YEAR = new Date().getFullYear() + 1;   // the editor's year check is relative to today
const usage = [];
h.ctx.logReportUsage_ = function (kind, detail, user) { usage.push([kind, detail, user && user.email]); };

function install(rows, opts) {
  opts = opts || {};
  usage.length = 0;
  h.state.props = Object.assign({ SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' }, opts.props || {});
  h.state.userEmail = opts.user || 'admin@x.com';
  const sheets = { 'DO NOT EDIT!': rosterGrid({ Alpha: ['Anna, 201'] }) };
  if (rows !== null) sheets['Company Holidays'] = [h.consts.COMPANY_HOLIDAYS_HEADERS.slice()].concat(rows || []);
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.state.cache.clear();
}
const sheet = () => h.state.spreadsheet.getSheetByName('Company Holidays');
const grid = () => J(sheet().getRange(1, 1, sheet().getLastRow(), 4).getValues()).slice(1);
const day = (md) => YEAR + '-' + md;

test('suggested dates: a weekend New Year\'s Day / July 4 / Christmas moves to the FOLLOWING Monday; Thanksgiving is a pair', function () {
  const of = (y) => { const m = {}; J(h.call('holidaySuggestionsForYear_', y)).forEach((s) => { m[s.id] = s.date; }); return m; };
  assert.deepEqual(of(2027), { 'new-year': '2027-01-01', memorial: '2027-05-31', july4: '2027-07-05', labor: '2027-09-06',
    thanksgiving: '2027-11-25', 'day-after': '2027-11-26', christmas: '2027-12-27' });
  // 2026: July 4 is a Saturday (Monday the 6th, not the federal Friday). 2028: January 1 is a Saturday.
  assert.equal(of(2026).july4, '2026-07-06');
  assert.equal(of(2028)['new-year'], '2028-01-03');
  assert.equal(of(2023)['new-year'], '2023-01-02', 'a Sunday moves one day');
  // Every year for 30: the floating days are the weekday they claim to be, and no suggestion is a weekend.
  for (let y = 2026; y < 2056; y++) {
    const s = J(h.call('holidaySuggestionsForYear_', y));
    s.forEach((x) => assert.ok([1, 2, 3, 4, 5].includes(new Date(x.date + 'T12:00:00Z').getUTCDay()), x.id + ' ' + x.date));
    const d = of(y);
    assert.equal(new Date(d.thanksgiving + 'T12:00:00Z').getUTCDay(), 4);
    assert.ok(Number(d.thanksgiving.slice(8)) >= 22 && Number(d.thanksgiving.slice(8)) <= 28, 'the FOURTH Thursday');
    assert.ok(Number(d.memorial.slice(8)) >= 25 && new Date(d.memorial + 'T12:00:00Z').getUTCDay() === 1, 'the LAST Monday of May');
    assert.ok(Number(d.labor.slice(8)) <= 7 && new Date(d.labor + 'T12:00:00Z').getUTCDay() === 1);
  }
});

test('what is offered: from today to the end of next year; usual days ticked, the others only once the company has taken them', function () {
  const row = (dates, active) => ({ row: 2, dates: dates, ranges: [{ from: dates, to: dates }], label: 'x', active: active !== false });
  const sug = (today, rows, inForce) => J(h.call('suggestCompanyHolidays_', today, rows, inForce));
  const none = sug('2026-12-30', [], []);
  assert.equal(none.length, 7, 'all of 2027, nothing of 2026 left');
  assert.deepEqual(none.filter((s) => s.preselect).map((s) => s.date), ['2027-01-01', '2027-07-05', '2027-11-25', '2027-11-26']);
  // Christmas 2025 on the list -> Christmas 2027 comes ticked; Memorial Day does not.
  const learned = sug('2026-12-30', [row('2025-12-25')], [{ from: '2025-12-25', to: '2025-12-25' }]);
  assert.equal(learned.find((s) => s.label === 'Christmas Day').preselect, true);
  assert.equal(learned.find((s) => s.label === 'Memorial Day').preselect, false);
  // The same from the older property list, which is all an unmigrated install has.
  assert.equal(sug('2026-12-30', [], [{ from: '2026-05-25', to: '2026-05-25' }]).find((s) => s.label === 'Memorial Day').preselect, true);
  // A listed day is never offered again: on its row, switched off, or on the Friday before a Saturday holiday.
  const listed = sug('2026-12-30', [row('2027-11-25'), row('2027-07-05', false), row('2027-12-24')], []);
  assert.deepEqual(listed.filter((s) => s.listed).map((s) => [s.date, s.listed, s.preselect]),
    [['2027-07-05', 'off', false], ['2027-11-25', 'active', false], ['2027-12-27', 'active', false]]);
  assert.ok(sug('2026-06-01', [], []).some((s) => s.date === '2026-07-06') && !sug('2026-06-01', [], []).some((s) => s.date < '2026-06-01'));
});

test('admin-only: every public call refuses a manager before touching the sheet', function () {
  install([[day('01-01'), 'New Year', 'TRUE', '']], { user: 'manager@x.com' });
  const before = grid();
  ['getCompanyHolidaysInit', 'addCompanyHolidays', 'updateCompanyHoliday', 'removeCompanyHoliday'].forEach(function (fn) {
    assert.throws(() => h.call(fn, { row: 2, was: day('01-01'), active: false, holidays: [{ from: day('05-31'), label: 'x' }] }), /admin/i, fn);
  });
  assert.deepEqual(grid(), before);
});

test('add: writes the readers\' grammar as TEXT, in date order, and the list in force follows at once', function () {
  install([]);
  const out = J(h.call('addCompanyHolidays', { holidays: [
    { from: day('11-25'), to: day('11-26'), label: '=Thanks' }, { from: day('05-31'), label: 'Memorial Day' }] }));
  assert.deepEqual(grid(), [[day('05-31'), 'Memorial Day', 'TRUE', ''], [day('11-25') + '..' + day('11-26'), "'=Thanks", 'TRUE', '']]);
  assert.deepEqual(out.inForce, [{ from: day('05-31'), to: day('05-31') }, { from: day('11-25'), to: day('11-26') }]);
  assert.equal(h.call('isCompanyHoliday_', day('11-26')), true, 'the shared reader sees it');
  assert.ok(sheet()._numberFormats.some((f) => f.format === '@' && f.startRow === 2 && f.startCol === 1 && f.numRows === 2), 'the Dates cells are pinned to text');
  assert.deepEqual(usage, [['companyHolidays:add', day('05-31') + ', ' + day('11-25') + '..' + day('11-26'), 'admin@x.com']]);
});

test('a write drops the list this execution already read, so its reply is never the old one', function () {
  install([]);
  const inForce = h.inExecution(function () {
    h.call('getCompanyHolidaysInit');
    return J(h.call('addCompanyHolidays', { holidays: [{ from: day('05-31'), label: 'Memorial Day' }] }).inForce);
  });
  assert.deepEqual(inForce, [{ from: day('05-31'), to: day('05-31') }]);
});

test('add: a bad request writes NOTHING, the good days in it included', function () {
  install([[day('07-05'), 'Independence Day', 'FALSE', '']]);
  const before = grid();
  const add = (list) => () => h.call('addCompanyHolidays', { holidays: list });
  const ok = { from: day('05-31'), label: 'Memorial Day' };
  assert.throws(add([]), /at least one/);
  assert.throws(add([ok, { from: '1/1/2027', label: 'x' }]), /Choose a date/);
  assert.throws(add([ok, { from: day('02-30'), label: 'x' }]), /Choose a date/);
  assert.throws(add([ok, { from: day('11-26'), to: day('11-25'), label: 'x' }]), /before the first/);
  assert.throws(add([ok, { from: day('11-25'), to: (YEAR + 1) + '-11-26', label: 'x' }]), /check the year/);
  assert.throws(add([ok, { from: '2207-01-01', label: 'x' }]), /Check the year/);
  assert.throws(add([ok, { from: day('12-24'), label: ' ' }]), /name/);
  assert.throws(add([ok, ok]), /twice/);
  assert.throws(add([ok, { from: day('07-01'), to: day('07-09'), label: 'Shutdown' }]), /already on the list: Independence Day \(switched off\)/);
  assert.deepEqual(grid(), before);
  assert.deepEqual(usage, []);
});

test('edit keeps Notes and the row; switch off keeps the row and stops counting it; remove deletes that row only', function () {
  install([[day('01-01'), 'New Year', 'TRUE', 'office closed'], [day('05-31'), 'Memorial Day', '', '']]);
  h.call('updateCompanyHoliday', { row: 2, was: day('01-01'), from: day('01-01'), to: day('01-02'), label: "New Year's" });
  assert.deepEqual(grid()[0], [day('01-01') + '..' + day('01-02'), "New Year's", 'TRUE', 'office closed'], 'overlapping ITSELF is fine');
  assert.throws(() => h.call('updateCompanyHoliday', { row: 2, was: day('01-01') + '..' + day('01-02'), from: day('05-31'), label: 'x' }), /already on the list/);
  const off = J(h.call('updateCompanyHoliday', { row: 3, was: day('05-31'), active: false }));
  assert.equal(grid()[1][2], 'FALSE');
  assert.equal(off.holidays[1].active, false);
  assert.equal(h.call('isCompanyHoliday_', day('05-31')), false);
  h.call('removeCompanyHoliday', { row: 2, was: day('01-01') + '..' + day('01-02') });
  assert.deepEqual(grid().map((r) => r[0]), [day('05-31')]);
});

test('a sheet edited meanwhile: the write names the row AND its dates, so the wrong row is never changed', function () {
  install([[day('01-01'), 'New Year', 'TRUE', ''], [day('05-31'), 'Memorial Day', 'TRUE', '']]);
  const before = grid();
  ['updateCompanyHoliday', 'removeCompanyHoliday'].forEach(function (fn) {
    assert.throws(() => h.call(fn, { row: 2, was: day('05-31'), active: false }), /has changed since/, fn);
    assert.throws(() => h.call(fn, { row: 9, was: day('05-31'), active: false }), /has changed since/, fn);
  });
  assert.deepEqual(grid(), before);
});

test('the init says which rows no reader can use, and that an older property list is still in force', function () {
  install([['1/1/2027', 'typed by hand', 'TRUE', ''], [day('02-30'), 'no such day', 'TRUE', ''], [day('05-31') + ', soon', 'half good', 'TRUE', '']],
    { props: { COMPANY_HOLIDAYS: '2026-12-25' } });
  const d = J(h.call('getCompanyHolidaysInit'));
  assert.deepEqual(d.unreadable, [{ row: 2, value: '1/1/2027' }, { row: 3, value: day('02-30') }, { row: 4, value: 'soon' }]);
  assert.deepEqual(d.holidays.map((r) => r.row), [4]);
  assert.equal(d.fromProperty, undefined, 'the sheet holds one active date, so it is the source');
  install([], { props: { COMPANY_HOLIDAYS: '2026-12-25' } });
  const p = J(h.call('getCompanyHolidaysInit'));
  assert.equal(p.fromProperty, true);
  assert.deepEqual(p.inForce, [{ from: '2026-12-25', to: '2026-12-25' }]);
});

test('no sheet yet: the first add creates it with its headers', function () {
  install(null);
  h.call('addCompanyHolidays', { holidays: [{ from: day('05-31'), label: 'Memorial Day' }] });
  assert.deepEqual(J(sheet().getRange(1, 1, 2, 4).getValues()), [['Dates', 'Label', 'Active', 'Notes'], [day('05-31'), 'Memorial Day', 'TRUE', '']]);
});
