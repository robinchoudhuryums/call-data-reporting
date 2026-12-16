'use strict';

// DDR-1 (owner 2026-12-09): one month of the dashboard's Direct Calls report
// CSV, dumped into a scratch spreadsheet, becomes one column of the owner's
// "outside calls to each employee's direct line" report. DDR-2 (owner
// 2026-12-16): the figure is "IB ext on their direct line" -- calls on the
// person's OWN number, not every outside call that rang the extension.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import', files: ['directDialReport.js'] });
const plain = (v) => JSON.parse(JSON.stringify(v));

// The CSV header exactly as directCallDownloadCsv_ (script-9) writes it.
const HEADER = ['Agent', 'Dept', 'IB answered', 'IB missed (free)', 'IB missed (busy)',
  'Answer %', 'IB ATT sec', 'OB calls to colleagues', 'OB connected (colleagues)', 'OB ATT sec (colleagues)',
  'IB int answered', 'IB ext answered', 'OB int calls', 'OB ext calls',
  'IB int missed (free)', 'IB ext missed (free)', 'IB int missed (busy)', 'IB ext missed (busy)',
  'OB int connected', 'OB ext connected', 'OB ATT sec (outside numbers)',
  'IB ext on their direct line', 'IB ext from a main line', 'IB ext via a colleague', 'IB ext before the split'];
// The owner's sample row: L=10, P=5, R=1 -> 16 outside calls, 8 of them on their direct line.
const HEM = ['Hem Raval', 'Power', 200, 51, 15, 79.7, 187, 78, 59, 253, 190, 10, 78, 138, 46, 5, 14, 1, 59, 135, 116, 8, 8, 0, 0];
// line = "IB ext on their direct line" (col V); unsplit = "before the split" (col Y);
// the outside total (L) defaults to line + unsplit.
function agent(name, dept, line, unsplit, outside) {
  const row = new Array(25).fill(0); row[0] = name; row[1] = dept; row[21] = line; row[24] = unsplit || 0;
  row[11] = outside != null ? outside : (Number(line) || 0) + (unsplit || 0); return row;
}
function csv(from, to, scope, rows, extra) {
  const pad = (a) => a.concat(new Array(25 - a.length).fill(''));
  return [pad(['Direct Calls report', from + ' to ' + to]), pad(['Scope', scope]), pad([])]
    .concat((extra || []).map(pad), [HEADER], rows);
}

// ── the pure pieces ─────────────────────────────────────────────────────────
test('DDR-2 parse: finds the header by name, takes "IB ext on their direct line", reads the month from the period line', function () {
  const p = plain(h.fn('ddrParseReport_')(csv('2026-01-01', '2026-01-31', 'All departments', [HEM, agent('Ana Ruiz', 'CSR', 5, 0, 9)])));
  assert.equal(p.error, null);
  assert.equal(p.month, '2026-01');
  assert.equal(p.allDepts, true);
  assert.deepEqual(p.agents.map((a) => [a.name, a.total]), [['Hem Raval', 8], ['Ana Ruiz', 5]],
    'their own number only -- not the main-line or colleague calls that also rang the extension');
  assert.equal(p.outside, 25);
  assert.deepEqual(p.warnings, []);
});

test('DDR-2 parse: calls with no record of how they arrived are named before writing, never counted', function () {
  const p = plain(h.fn('ddrParseReport_')(csv('2026-09-01', '2026-09-30', 'All departments',
    [agent('Hem Raval', 'Power', 2, 12), agent('Ana Ruiz', 'CSR', 0, 4)])));
  assert.deepEqual(p.agents.map((a) => a.total), [2, 0]);
  assert.equal(p.unsplit, 16);
  assert.match(p.warnings[0], /16 of 18 outside call\(s\) this month have no record of how they arrived[\s\S]*NOT counted[\s\S]*#56/);
  // A report that could not read the split at all (every line cell blank) is refused, never written as zeros.
  const none = plain(h.fn('ddrParseReport_')(csv('2026-09-01', '2026-09-30', 'All departments',
    [agent('Hem Raval', 'Power', '', 0, 7), agent('Ana Ruiz', 'CSR', '', 0, 3)])));
  assert.match(none.error, /blank on every row[\s\S]*Download the month again/);
  // One blank row among filled ones: counted 0, its outside calls named as unsplit.
  const one = plain(h.fn('ddrParseReport_')([HEADER, HEM, agent('Bo Lee', 'CSR', '', 0, 3)]));
  assert.equal(one.error, null);
  assert.match(one.warnings[0], /1 agent row\(s\) have a blank "IB ext on their direct line" figure/);
  assert.match(one.warnings[1], /3 of 19 outside call/);
});

test('DDR-1 parse: columns found by HEADER, not position -- a moved column still reads right; a missing one is refused', function () {
  const moved = HEADER.slice(); const row = HEM.slice();
  // swap "IB ext answered" (L) with "Answer %" (F)
  [moved[5], moved[11]] = [moved[11], moved[5]]; [row[5], row[11]] = [row[11], row[5]];
  const g = [moved, row];
  assert.equal(plain(h.fn('ddrParseReport_')(g)).agents[0].total, 8);
  const moved2 = HEADER.slice(); const row2 = HEM.slice();
  [moved2[21], moved2[23]] = [moved2[23], moved2[21]]; [row2[21], row2[23]] = [row2[23], row2[21]];
  assert.equal(plain(h.fn('ddrParseReport_')([moved2, row2])).agents[0].total, 8, 'the direct-line column is found by name');
  const cut = HEADER.slice(); cut[21] = 'Something else';
  assert.match(plain(h.fn('ddrParseReport_')([cut, HEM])).error, /no column "IB ext on their direct line"[\s\S]*Download the month again/);
  assert.match(plain(h.fn('ddrParseReport_')([['Name', 'x'], ['a', 1]])).error, /No header row starting with "Agent"/);
});

test('DDR-1 parse: an agent listed twice (two departments) is summed; the header pasted alone leaves the month to ask', function () {
  const p = plain(h.fn('ddrParseReport_')([HEADER, agent('Ana Ruiz', 'Spanish', 2), agent(' ana  ruiz', 'CSR', 2)]));
  assert.equal(p.month, null);
  assert.equal(p.allDepts, false);
  assert.deepEqual(p.agents.map((a) => [a.name, a.total, a.depts]), [['Ana Ruiz', 4, ['Spanish', 'CSR']]]);
});

test('DDR-1 parse: two months refused; part of a month, a clamped end and missing workdays become warnings', function () {
  assert.match(plain(h.fn('ddrParseReport_')(csv('2026-01-15', '2026-02-10', 'All departments', [HEM]))).error, /more than one month/);
  const p = plain(h.fn('ddrParseReport_')(csv('2026-02-01', '2026-02-20', 'All departments', [HEM],
    [['Data runs through', '2026-02-20', 'asked end', '2026-02-28'], ['Workdays with no data', '2026-02-09 2026-02-10']])));
  assert.equal(p.month, '2026-02');
  assert.equal(p.warnings.length, 3);
  assert.match(p.warnings[0], /2026-02-01 to 2026-02-20, not the whole month \(2026-02-01 to 2026-02-28\)/);
  assert.match(p.warnings[1], /stops at 2026-02-20 \(you asked through 2026-02-28\)/);
  assert.match(p.warnings[2], /2026-02-09 2026-02-10/);
});

test('DDR-1 month headers: the shapes a report row 1 holds, incl. a typed "Jan 26" that Sheets made a date', function () {
  const f = h.fn('ddrMonthOfHeader_');
  assert.equal(f('Jan 26'), '2026-01');
  assert.equal(f('Nov-26'), '2026-11');
  assert.equal(f('September 2026'), '2026-09');
  assert.equal(f('2026-03'), '2026-03');
  assert.equal(f('3/2026'), '2026-03');
  assert.equal(f('1/26/2026'), '2026-01', '"Jan 26" typed into a cell becomes Jan 26th -- still January');
  assert.equal(f('2026-04-01'), '2026-04');
  assert.equal(f('Agent'), null);
  assert.equal(f('Total'), null);
  assert.equal(f(''), null);
  assert.equal(h.fn('ddrMonthLabel_')('2026-07'), 'Jul 26');
});

test('DDR-1 plan: matches names loosely, finds the month column, never writes a formula or a Total row, 0 only for an all-dept CSV', function () {
  const parsed = h.fn('ddrParseReport_')(csv('2026-02-01', '2026-02-28', 'All departments',
    [HEM, agent('ana ruiz', 'CSR', 3), agent('New Hire', 'Sales', 4), agent('Zero Guy', 'Sales', 0)]));
  const headers = ['Agent', 'Jan 26', 'Feb 26', 'Mar 26'];
  const names = ['Hem Raval', 'Ana Ruiz', 'Gone Person', 'Formula Kid', 'Total'];
  const formulas = ['', '', '', '=1+1', '=SUM(C2:C5)'];
  const p = plain(h.fn('ddrPlan_')(parsed, '2026-02', names, formulas, headers));
  assert.equal(p.monthCol, 3);
  assert.equal(p.newColumn, false);
  assert.deepEqual(p.writes, [{ row: 2, value: 8 }, { row: 3, value: 3 }, { row: 4, value: 0 }]);
  assert.equal(p.zeroed, 1);
  assert.deepEqual(p.skippedFormula, ['Formula Kid']);
  assert.deepEqual(p.notListed, [{ name: 'New Hire', total: 4, depts: ['Sales'] }], 'a zero-call agent off the list is not news');
  assert.equal(p.listed, 4);

  const one = h.fn('ddrParseReport_')(csv('2026-02-01', '2026-02-28', 'Power', [HEM]));
  const p1 = plain(h.fn('ddrPlan_')(one, '2026-04', ['Hem Raval', 'Ana Ruiz'], [], headers));
  assert.deepEqual(p1.writes, [{ row: 2, value: 8 }], 'a one-department CSV leaves other agents alone');
  assert.equal(p1.newColumn, true);
  assert.equal(p1.monthCol, 5, 'a missing month goes after the last header');
});

// ── the menu flow ───────────────────────────────────────────────────────────
function scriptedUi(answers) {
  const seen = [];
  const ui = {
    ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO' }, Button: { OK: 'OK', YES: 'YES', NO: 'NO' },
    prompt: function (title, msg) {
      seen.push({ kind: 'prompt', title: title, msg: msg || '' });
      const a = answers.shift();
      return { getSelectedButton: () => (a === null ? 'CANCEL' : 'OK'), getResponseText: () => (a || '') };
    },
    alert: function (title, msg, buttons) {
      seen.push({ kind: 'alert', title: title, msg: msg || '' });
      return buttons === 'YES_NO' ? (answers.shift() || 'NO') : 'OK';
    },
  };
  return { ui: ui, seen: seen };
}
function run(here, others, answers) {
  const u = scriptedUi(answers);
  const saved = h.ctx.SpreadsheetApp;
  h.ctx.SpreadsheetApp = Object.assign({}, saved, {
    getUi: () => u.ui, getActiveSpreadsheet: () => here,
    openById: (id) => { if (others[id]) return others[id]; throw new Error('no such spreadsheet ' + id); },
  });
  try { h.call('buildDirectDialMonth'); } finally { h.ctx.SpreadsheetApp = saved; }
  return { seen: u.seen, last: u.seen[u.seen.length - 1] };
}
function cell(ss, tab, r, c) { return ss.getSheetByName(tab).getRange(r, c).getValues()[0][0]; }
const LINK = (id) => 'https://docs.google.com/spreadsheets/d/' + id + '/edit#gid=0';

test('DDR-1 flow: writes the month column, keeps a formula, offers the off-list agent, remembers the report sheet', function () {
  const here = makeFakeSpreadsheet({ id: 'cdrImportSs00000000000000', name: 'CDR Import' });
  const scratch = makeFakeSpreadsheet({ id: 'scratchSsAAAAAAAAAAAAAAAA', name: 'Scratch',
    sheets: { 'direct-calls_2026-03-01_2026-03-31': csv('2026-03-01', '2026-03-31', 'All departments',
      [HEM, agent('Ana Ruiz', 'CSR', 3), agent('New Hire', 'Sales', 4)]) } });
  const report = makeFakeSpreadsheet({ id: 'reportSsBBBBBBBBBBBBBBBBBB', name: 'Direct dial report',
    sheets: { Counts: [['Agent', 'Jan 26', 'Feb 26'], ['Hem Raval', 9, 7], ['Ana Ruiz', 1, 2], ['Total', '=SUM(B2:B3)', '=SUM(C2:C3)']] } });
  const others = { scratchSsAAAAAAAAAAAAAAAA: scratch, reportSsBBBBBBBBBBBBBBBBBB: report };
  h.state.props = {};
  const r = run(here, others, [LINK('scratchSsAAAAAAAAAAAAAAAA'), '', LINK('reportSsBBBBBBBBBBBBBBBBBB') + ' | Counts', 'YES']);
  assert.equal(cell(report, 'Counts', 1, 4), 'Mar 26');
  assert.deepEqual(plain(report.getSheetByName('Counts')._numberFormats),
    [{ startRow: 1, startCol: 4, numRows: 1, numCols: 1, format: '@' }], 'the new header is plain text, so "Mar 26" stays a label');
  assert.equal(cell(report, 'Counts', 2, 4), 8);
  assert.equal(cell(report, 'Counts', 3, 4), 3);
  assert.equal(cell(report, 'Counts', 4, 4), '', 'the Total row is never written');
  assert.equal(cell(report, 'Counts', 4, 2), '=SUM(B2:B3)', 'earlier months untouched');
  assert.equal(cell(report, 'Counts', 5, 1), 'New Hire', 'added below the list on Yes');
  assert.equal(cell(report, 'Counts', 5, 4), 4);
  assert.match(r.last.msg, /Mar 26 written to Direct dial report \/ Counts \(new column at the end\)/);
  assert.match(r.last.msg, /Outside calls to their direct lines: 15\./);
  assert.deepEqual(JSON.parse(h.state.props.DIRECT_DIAL_REPORT_DEST), { id: 'reportSsBBBBBBBBBBBBBBBBBB', name: 'Direct dial report', tab: 'Counts' });

  // Next month: blank = the remembered report; the existing column is overwritten in place.
  const scratch2 = makeFakeSpreadsheet({ id: 'scratchSsAAAAAAAAAAAAAAAA', name: 'Scratch',
    sheets: { Sheet1: csv('2026-03-01', '2026-03-31', 'All departments', [agent('Hem Raval', 'Power', 3)]) } });
  others.scratchSsAAAAAAAAAAAAAAAA = scratch2;
  const r2 = run(here, others, [LINK('scratchSsAAAAAAAAAAAAAAAA'), '', '']);
  assert.match(r2.seen.filter((s) => s.kind === 'prompt')[2].msg, /blank = Direct dial report \/ Counts/);
  assert.equal(cell(report, 'Counts', 2, 4), 3);
  assert.equal(cell(report, 'Counts', 3, 4), 0, 'listed but not in an all-departments CSV: 0');
  assert.equal(cell(report, 'Counts', 5, 4), 0, 'the agent added last month is on the list now, so 0 too');
  assert.match(r2.last.msg, /2 listed agent\(s\) not in it set to 0/);
});

test('DDR-1 flow: a month with missing workdays asks first, and No writes nothing; a header-only CSV asks for the month', function () {
  const here = makeFakeSpreadsheet({ id: 'cdrImportSs00000000000000', name: 'CDR Import' });
  const scratch = makeFakeSpreadsheet({ id: 'scratchSsAAAAAAAAAAAAAAAA', name: 'Scratch',
    sheets: { CSV: csv('2026-05-01', '2026-05-31', 'All departments', [HEM], [['Workdays with no data', '2026-05-12']]) } });
  const report = makeFakeSpreadsheet({ id: 'reportSsBBBBBBBBBBBBBBBBBB', name: 'R', sheets: { Counts: [['Agent', 'May 26'], ['Hem Raval', 5]] } });
  const others = { scratchSsAAAAAAAAAAAAAAAA: scratch, reportSsBBBBBBBBBBBBBBBBBB: report };
  h.state.props = {};
  const r = run(here, others, [LINK('scratchSsAAAAAAAAAAAAAAAA'), 'CSV', LINK('reportSsBBBBBBBBBBBBBBBBBB'), 'NO']);
  assert.match(r.last.msg, /Workdays with no data in this report: 2026-05-12[\s\S]*Write May 26 anyway\?/);
  assert.equal(cell(report, 'Counts', 2, 2), 5, 'No: nothing written');

  const bare = makeFakeSpreadsheet({ id: 'scratchSsAAAAAAAAAAAAAAAA', name: 'Scratch', sheets: { CSV: [HEADER, HEM] } });
  others.scratchSsAAAAAAAAAAAAAAAA = bare;
  const r2 = run(here, others, [LINK('scratchSsAAAAAAAAAAAAAAAA'), 'CSV', 'may 2026', LINK('reportSsBBBBBBBBBBBBBBBBBB'), 'YES']);
  assert.match(r2.seen.find((s) => s.kind === 'alert' && /check May 26/.test(s.title)).msg,
    /as you typed it[\s\S]*not marked All departments/);
  assert.equal(cell(report, 'Counts', 2, 2), 8);
});

test('DDR-1 flow: a CSV that spans two months is refused before anything is asked about the report', function () {
  const here = makeFakeSpreadsheet({ id: 'cdrImportSs00000000000000', name: 'CDR Import',
    sheets: { CSV: csv('2026-06-20', '2026-07-05', 'All departments', [HEM]) } });
  h.state.props = {};
  const r = run(here, {}, ['', 'CSV']);
  assert.equal(r.last.title, 'Cannot use this CSV');
  assert.match(r.last.msg, /more than one month/);
});

// Fit check (2026-12-15): DDR-1 lives in cdr-import but reads a CSV the
// DASHBOARD writes (script-9-inbound-direct.html, directCallDownloadCsv_).
// Nothing else ties the two projects together, so a renamed column or period
// line there would only surface as a refused import here.
test('DDR-1: every line and column it reads is still written by the dashboard\'s Direct Calls CSV', function () {
  const src = fs.readFileSync(path.join(__dirname, '../../apps-script/department-dashboard/script-9-inbound-direct.html'), 'utf8');
  const i = src.indexOf("lines.push(row(['Direct Calls report'");
  assert.ok(i >= 0, 'the Direct Calls CSV writer');
  const csv = src.slice(i, src.indexOf("(d.agents || []).forEach", i));
  const C = JSON.parse(JSON.stringify(h.ctx.DDR_COLS_));
  for (const label of [C.agent, C.dept, C.answered, C.missedFree, C.missedBusy, C.line, C.unsplit]) {
    assert.ok(csv.includes("'" + label + "'"), 'the CSV header carries "' + label + '"');
  }
  for (const line of ["'Scope'", "'All departments'", "'Data runs through'", "'Workdays with no data'", "meta.from + ' to ' + meta.to"]) {
    assert.ok(csv.includes(line), 'the CSV still writes ' + line);
  }
});
