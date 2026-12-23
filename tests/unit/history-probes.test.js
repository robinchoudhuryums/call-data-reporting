'use strict';

// HPR-1 / HPR-2 (broad-scan cycle 262, Expansion H3; FO-262-4, FO-262-18): two
// READ-ONLY answers a history correction needs before anyone re-imports.
//   HPR-1  which dates did a BULK archive last write CSR Transfer rows for?
//          (before BRS-7 such an archive could store a transfer count short)
//   HPR-2  how many placed-and-handed-over calls does each held tab hold?
//          (rules v2 / v3 are not retroactive)
// A defect here costs a wrong list -- dates re-imported for nothing, or dates
// that needed it left out -- so the rule is pinned case by case, and both
// tools are pinned to write nothing and to print dates and counts only.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import', files: ['buildDQEHistoricalData.js', 'neonWrite.js', 'inboundCalls.js', 'historyProbes.js'] });
const plain = function (v) { return JSON.parse(JSON.stringify(v)); };
const L = function (iso, output, at, stamp) { return [iso, output, at, '3', '10', stamp || '']; };

test('HPR-1: a date is listed when its LATEST CSR row was written in a batch of several dates', function () {
  const rows = [
    // A daily import: one date's CSR row on its own.
    L('2026-12-01', 'CSR', '2026-12-02T12:00:00.000Z'),
    // A bulk archive: three dates within seconds.
    L('2026-11-10', 'CSR', '2026-12-10T08:00:01.000Z', 'build-A'), L('2026-11-11', 'CSR', '2026-12-10T08:00:03.000Z', 'build-A'),
    L('2026-11-12', 'CSR', '2026-12-10T08:00:06.000Z', 'build-A'),
    // Other outputs written in that same archive are not CSR rows.
    L('2026-11-13', 'CDR', '2026-12-10T08:00:02.000Z'), L('2026-11-13', 'QCD', '2026-12-10T08:00:04.000Z'),
    // 11-11 was re-imported by itself later: its latest CSR row is a daily one.
    L('2026-11-11', 'CSR', '2026-12-15T09:00:00.000Z'),
    // Unreadable rows are skipped, not guessed.
    L('not a date', 'CSR', '2026-12-10T08:00:05.000Z'), L('2026-11-14', 'CSR', 'when?'),
  ];
  const list = plain(h.call('hpBulkArchivedCsrDates_', rows, 0));
  assert.deepEqual(list.map(function (d) { return d.iso; }), ['2026-11-10', '2026-11-12'],
    'not the daily date, not the date re-imported since');
  assert.deepEqual([list[0].batchDates, list[0].stamp, list[0].builtAt], [3, 'build-A', '2026-12-10T08:00:01.000Z']);
  // The cut-off: only archives written BEFORE it (the day BRS-7 was pushed).
  assert.deepEqual(plain(h.call('hpBulkArchivedCsrDates_', rows, Date.parse('2026-12-10T00:00:00Z'))), []);
  assert.equal(h.call('hpBulkArchivedCsrDates_', rows, Date.parse('2026-12-11T00:00:00Z')).length, 2);
  assert.deepEqual(plain(h.call('hpBulkArchivedCsrDates_', [], 0)), []);
});

test('HPR-1: a batch is a chain of rows close together -- a long archive is one batch, two archives are two', function () {
  const rows = [];
  // 40 dates, 30 s apart: 20 minutes end to end, every step inside the gap.
  for (let i = 0; i < 40; i++) {
    const iso = '2026-10-' + String(1 + (i % 28)).padStart(2, '0');
    rows.push(L(i < 28 ? iso : iso.replace('2026-10', '2026-09'), 'CSR', new Date(Date.parse('2026-12-10T08:00:00Z') + i * 30000).toISOString()));
  }
  const one = plain(h.call('hpBulkArchivedCsrDates_', rows, 0));
  assert.equal(one.length, 40);
  assert.equal(one[0].batchDates, 40);
  // Two single-date writes five minutes apart are two daily imports, not a batch.
  assert.deepEqual(plain(h.call('hpBulkArchivedCsrDates_', [L('2026-12-01', 'CSR', '2026-12-02T12:00:00.000Z'), L('2026-12-02', 'CSR', '2026-12-02T12:05:00.000Z')], 0)), []);
  // The same date twice in one burst is one date, so still not a batch.
  assert.deepEqual(plain(h.call('hpBulkArchivedCsrDates_', [L('2026-12-01', 'CSR', '2026-12-02T12:00:00.000Z'), L('2026-12-01', 'CSR', '2026-12-02T12:00:05.000Z')], 0)), []);
});

test('HPR-1: the report names what it cannot see, and the tool reads the ledger without writing anything', function () {
  const text = h.call('hpBulkArchivedReport_', [], '2026-12-19', '2026-11-30');
  assert.match(text, /^No date's latest CSR Transfer rows came from a bulk archive written before 2026-12-19\./);
  assert.match(text, /Not covered: dates archived before the ledger recorded CSR rows \(its first CSR row is from 2026-11-30\), and a bulk run of a single date/);

  const target = makeFakeSpreadsheet({ sheets: { 'Build Ledger': [
    ['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp'],
    L('2026-11-10', 'CSR', '2026-12-10T08:00:01.000Z', 'stamp-1'), L('2026-11-11', 'CSR', '2026-12-10T08:00:03.000Z', 'stamp-1'),
    L('2026-12-01', 'CSR', '2026-12-02T12:00:00.000Z'),
  ] } });
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { Sheet1: [['']] } });
  h.state.spreadsheetsById = { TGT: target };
  h.state.props = { TARGET_SS_ID: 'TGT' };
  h.ctx.getTargetSsId_ = function () { return 'TGT'; };
  const logs = [];
  const realLog = h.ctx.console.log;
  h.ctx.console.log = function () { logs.push(Array.prototype.join.call(arguments, ' ')); };
  let res;
  const before = JSON.stringify(target.getSheetByName('Build Ledger').getDataRange().getValues());
  try { res = plain(h.call('listBulkArchivedCsrDates', '2026-12-19')); } finally { h.ctx.console.log = realLog; }
  assert.deepEqual(res, { dates: ['2026-11-10', '2026-11-11'], cutoff: '2026-12-19', ledgerRows: 3 });
  const out = logs.join('\n');
  assert.match(out, /2 date\(s\) have CSR Transfer rows last written by a bulk archive before 2026-12-19:/);
  assert.match(out, /written 2026-12-10 08:00 UTC \(2 dates in that archive; build stamp-1\): 2026-11-10, 2026-11-11/);
  assert.match(out, /re-import them \(Operator State #56\)/);
  assert.equal(JSON.stringify(target.getSheetByName('Build Ledger').getDataRange().getValues()), before, 'read-only');
  assert.deepEqual(Object.keys(h.state.props), ['TARGET_SS_ID'], 'no property written');

  // No ledger: said, not thrown.
  h.state.spreadsheetsById = { TGT: makeFakeSpreadsheet({ sheets: { Sheet1: [['']] } }) };
  assert.deepEqual(plain(h.call('listBulkArchivedCsrDates', '2026-12-19')), { dates: [], cutoff: '2026-12-19', ledgerRows: 0 });
});

test('HPR-2: the count uses the build\'s own detector, per held tab, and prints dates and counts only', function () {
  const seen = [];
  const real = h.ctx.icPlacedHandOverRoots_;
  h.ctx.icPlacedHandOverRoots_ = function (rows) {
    seen.push(rows.length);
    const out = {};
    rows.forEach(function (r) { if (r[0] === 'HO') out['root' + Object.keys(out).length] = 1; });
    return out;
  };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Call_Legs_2026-12-20': [['hdr'], ['HO'], ['x'], ['HO']],
    'Call_Legs_2026-12-21': [['hdr'], ['x']],
    'Call_Legs_2026-12-22': [['hdr']],
    'Notes': [['HO']],
  } });
  const logs = [];
  const realLog = h.ctx.console.log;
  h.ctx.console.log = function () { logs.push(Array.prototype.join.call(arguments, ' ')); };
  let res;
  try { res = plain(h.call('countPlacedHandOvers')); }
  finally { h.ctx.console.log = realLog; h.ctx.icPlacedHandOverRoots_ = real; }
  assert.deepEqual(res.perDate, [{ iso: '2026-12-22', count: 0 }, { iso: '2026-12-21', count: 0 }, { iso: '2026-12-20', count: 2 }]);
  assert.deepEqual([res.total, res.notReached], [2, 0]);
  assert.deepEqual(seen, [1, 3], 'the header row is not handed to the detector; an empty tab is not read at all');
  const out = logs.join('\n');
  assert.match(out, /2 placed-and-handed-over call\(s\) across 3 held tab\(s\):\n {2}2026-12-20: 2\n {2}2026-12-21: 0\n {2}2026-12-22: 0/);
  assert.doesNotMatch(out, /root\d|HO/, 'no call id and no cell content in the output');
  assert.equal(h.call('hpHandOverReport_', [], 0, 0), 'No Call_Legs tab is held, so nothing can be counted.');
  assert.match(h.call('hpHandOverReport_', [{ iso: '2026-12-20', count: 1 }], 1, 4), /4 older tab\(s\) were not reached in the time budget/);
});

test('HPR-1 / HPR-2: both are on the Diagnostics menu and neither can write', function () {
  const menu = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'CDR Tools.js'), 'utf8');
  assert.match(menu, /'listBulkArchivedCsrDates'/);
  assert.match(menu, /'countPlacedHandOvers'/);
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'historyProbes.js'), 'utf8');
  ['setValue', 'setValues', 'appendRow', 'deleteRow', 'insertSheet', 'setProperty', 'deleteProperty', 'clearContent',
    'executeUpdate', 'getReachableNeonConn_', 'MailApp'].forEach(function (w) {
    assert.equal(src.indexOf(w), -1, 'historyProbes.js never calls ' + w);
  });
});
