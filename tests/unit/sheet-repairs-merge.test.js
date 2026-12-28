'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

// T-1: the duplicate-row merge (mergeDqeDuplicateRows_, sheetRepairs.js) must
// preserve the F-2 AD/AE/AF positional-pairing contract: one merged,
// chronologically-sorted paired list + unpaired parent ids appended to AD
// only. The old per-row concatenation mispaired every AF timestamp after the
// first row's unpaired AD append -- the "↳ path" journey drill then opened a
// DIFFERENT caller's journey on merged rows.
// sheetRepairs.js needs parseDateForNeon (neonWrite.js, same project).
const h = loadGas({ project: 'cdr-report', files: ['neonWrite.js', 'sheetRepairs.js'] });

function dqeRow(date, agent, over) {
  // 34 cols: A month, B date, C agent, D exts, E-J numerics, K-AC slots (19),
  // AD/AE/AF (30-32 -> idx 29-31), AG/AH.
  const r = new Array(34).fill('');
  r[0] = 'June, 26'; r[1] = date; r[2] = agent; r[3] = '103';
  r[4] = '1'; r[5] = '2'; r[6] = '1'; r[7] = '1'; r[8] = '0:10:00'; r[9] = '0:05:00';
  r[32] = '0:01:00'; r[33] = '';
  return Object.assign(r, over || {});
}

test('T-1: merged AD/AE/AF stay positionally paired (sorted pairs + trailing unpaired ids)', function () {
  // Row 1: one paired leg (P1 @ 10:30) + one UNPAIRED parent (U1) appended to AD.
  // Row 2: one paired leg (P2 @ 9:15).
  // Old concatenation: AD = P1,U1,P2 / AF = 10:30:00,09:15:00 -> AF[1] (P2's
  // time) paired against U1. Correct merge: pairs sorted by time ->
  // AD = P2,P1,U1 / AE = M2,M1 / AF = 09:15:00,10:30:00.
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),   // header
        dqeRow('06/22/2026', 'Anna Smith', { 29: 'P1,U1', 30: 'M1', 31: '10:30:00' }),
        dqeRow('06/22/2026', 'Anna (Annie) Smith', {}),   // placeholder distinct agent
        dqeRow('06/22/2026', 'Anna Smith', { 29: 'P2', 30: 'M2', 31: '9:15:00' }),
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.merged, 1);
  assert.equal(res.deleted, 1);
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const last = sheet.getLastRow();
  const rows = sheet.getRange(2, 1, last - 1, 34).getDisplayValues();
  const merged = rows.filter(function (r) { return r[2] === 'Anna Smith'; })[0];
  assert.ok(merged, 'merged row exists');
  assert.equal(merged[29], 'P2,P1,U1', 'AD: time-sorted paired ids, then the unpaired parent');
  assert.equal(merged[30], 'M2,M1',    'AE: paired missed ids in the same order');
  assert.equal(merged[31], '9:15:00,10:30:00', 'AF: times sorted chronologically');
  // Lockstep: AF[i] pairs with AD[i]; AD may run longer (unpaired tail only).
  assert.equal(merged[31].split(',').length, merged[30].split(',').length);
  assert.ok(merged[29].split(',').length >= merged[31].split(',').length);
  // Headline sums survive the merge.
  assert.equal(String(merged[5]), '4', 'rung summed');
  assert.equal(String(merged[7]), '2', 'answered summed');
});

test('T-1: an all-#REBUILD group keeps the sentinel on all three columns', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),
        dqeRow('06/22/2026', 'Bob Jones', { 29: '#REBUILD', 30: '#REBUILD', 31: '#REBUILD' }),
        dqeRow('06/22/2026', 'Bob Jones', { 29: '#REBUILD', 30: '#REBUILD', 31: '#REBUILD' }),
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.merged, 1);
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 34).getDisplayValues();
  const merged = rows.filter(function (r) { return r[2] === 'Bob Jones'; })[0];
  assert.equal(merged[29], '#REBUILD');
  assert.equal(merged[30], '#REBUILD');
  assert.equal(merged[31], '#REBUILD');
});

// --- R8-B6 (audit 2026-07-21): interrupted-apply recovery ---------------------

test('R8-B6: a re-run after a crashed apply deletes leftover duplicates WITHOUT re-summing', function () {
  // Simulate the crash state: the first row already carries the MERGED
  // content (counts summed, slots + AD tokens concatenated) but the
  // duplicate source rows were never deleted. The old re-run grouped them
  // and summed AGAIN (rung 4 -> 6, slots duplicated); the detector must
  // recognize containment and only delete.
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),
        // Already-merged first row: rung 4 = 2+2, slots/AD = concat of both dups.
        dqeRow('06/22/2026', 'Anna Smith', {
          5: '4', 7: '2',
          10: '9:15:00,10:30:00', 29: 'P2,P1', 30: 'M2,M1', 31: '9:15:00,10:30:00',
        }),
        // The leftover duplicates (their tokens are subsets of the first row's).
        dqeRow('06/22/2026', 'Anna Smith', { 10: '10:30:00', 29: 'P1', 30: 'M1', 31: '10:30:00' }),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '9:15:00', 29: 'P2', 30: 'M2', 31: '9:15:00' }),
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.deleted, 2, 'both leftover duplicates deleted');
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 34).getDisplayValues()
    .filter(function (r) { return r[2] === 'Anna Smith'; });
  assert.equal(rows.length, 1, 'one row remains');
  assert.equal(String(rows[0][5]), '4', 'rung NOT re-summed (4, not 6)');
  assert.equal(rows[0][29], 'P2,P1', 'AD unchanged (no duplicated tokens)');
  assert.equal(rows[0][10], '9:15:00,10:30:00', 'slot cell unchanged');
});

// PIPE-9 (broad-scan 2026-10-12): the crashed apply died before the CRT-2
// Neon clear, so the delete-only recovery left dqe_history's pre-merge split.
test('PIPE-9: an already-merged group queues the Neon clear and re-blanks the row\'s AI..AK', function () {
  const batches = [];
  const fakeConn = {
    prepareStatement: function () {
      let cur = {};
      return { setQueryTimeout: queryTimeout(), setString: function (i, v) { cur[i] = v; },
               addBatch: function () { batches.push(cur); cur = {}; },
               executeBatch: function () { return batches.map(function () { return 1; }); }, close: function () {} };
    },
    close: function () {},
  };
  const orig = h.ctx.getReachableNeonConn_;
  h.ctx.getReachableNeonConn_ = function () { return fakeConn; };
  try {
    const wide = function (r, extra) { return r.concat(extra || ['', '', '']); };
    h.state.props.SPREADSHEET_ID = 'fake';
    h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
      'DQE Historical Data': [
        new Array(37).fill('h'),
        // The crash state: merged first row, killed before its AI..AK clear AND before the deletes.
        wide(dqeRow('2026-06-22', 'Anna Smith', { 5: '4', 7: '2', 10: '9:15:00,10:30:00', 29: 'P2,P1', 30: 'M2,M1', 31: '9:15:00,10:30:00' }),
             ['{"A_Q_CSR":{"a":1}}', 1, 240]),
        wide(dqeRow('2026-06-22', 'Anna Smith', { 10: '10:30:00', 29: 'P1', 30: 'M1', 31: '10:30:00' })),
        wide(dqeRow('2026-06-22', 'Anna Smith', { 10: '9:15:00', 29: 'P2', 30: 'M2', 31: '9:15:00' })),
      ],
    } });
    const res = h.call('repairDqeDuplicateMerge');
    assert.equal(res.deleted, 2);
    assert.equal(batches.length, 1, 'pre-fix the recovery cleared nothing in Neon');
    assert.equal(batches[0][2], 'Anna Smith');
    assert.equal(res.neonExtrasCleared.cleared, 1);
    const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
    const row = sheet.getRange(2, 1, 1, 37).getValues()[0];
    assert.deepEqual([row[34], row[35], row[36]], ['', '', ''], 'AI..AK blank on the surviving row');
    assert.equal(String(row[5]), '4', 'still not re-summed');
  } finally { h.ctx.getReachableNeonConn_ = orig; }
});

test('R8-B6: genuinely-distinct duplicate rows still MERGE (detector must not false-positive)', function () {
  // Normal un-merged state: the first row does NOT contain the second row's
  // tokens -- the detector must decline and the ordinary sum must run.
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '10:30:00', 29: 'P1', 30: 'M1', 31: '10:30:00' }),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '9:15:00', 29: 'P2', 30: 'M2', 31: '9:15:00' }),
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.deleted, 1);
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 34).getDisplayValues()
    .filter(function (r) { return r[2] === 'Anna Smith'; });
  assert.equal(String(rows[0][5]), '4', 'rung summed 2+2');
  assert.equal(rows[0][29], 'P2,P1', 'AD merged, time-sorted');
});

test('R8-B6: IDENTICAL duplicate rows (double-append) are deduped, not doubled', function () {
  // Two byte-identical rows = a double-append of the same build output. The
  // detector's multiset containment holds (first row's tokens exactly cover
  // the dup's), so one copy is kept AS-IS -- the old behavior summed the
  // copies, doubling the real values.
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '10:30:00', 29: 'P1', 30: 'M1', 31: '10:30:00' }),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '10:30:00', 29: 'P1', 30: 'M1', 31: '10:30:00' }),
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.deleted, 1);
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 34).getDisplayValues()
    .filter(function (r) { return r[2] === 'Anna Smith'; });
  assert.equal(String(rows[0][5]), '2', 'rung kept at 2, not doubled to 4');
  assert.equal(rows[0][29], 'P1', 'AD kept, not duplicated');
});

test('Batch 3: a merged row has AI, AJ and AK CLEARED (blank = never captured; a rebuild re-captures)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(37).fill('h'),   // header, 37 wide (post-Batch-3 sheet)
        dqeRow('06/22/2026', 'Anna Smith', { 29: 'P1', 30: 'M1', 31: '10:30:00', 34: '{"A_Q_CSR":{"a":1}}', 35: 1, 36: 240 }),
        dqeRow('06/22/2026', 'Anna Smith', { 29: 'P2', 30: 'M2', 31: '9:15:00',  34: '{"A_Q_CSR":{"a":1}}', 35: 2, 36: 300 }),
        dqeRow('06/22/2026', 'Ben Jones',  { 35: 3, 36: 400 }),   // not a duplicate: untouched
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.merged, 1);
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 37).getDisplayValues();
  const merged = rows.filter(function (r) { return r[2] === 'Anna Smith'; })[0];
  assert.equal(merged[34], '', 'AI cleared');
  assert.equal(merged[35], '', 'AJ cleared -- not summed, not the first row\'s');
  assert.equal(merged[36], '', 'AK cleared');
  const ben = rows.filter(function (r) { return r[2] === 'Ben Jones'; })[0];
  assert.equal(String(ben[35]), '3', 'a non-duplicate row keeps its pair');
  assert.equal(String(ben[36]), '400');
});

// CRT-2 (broad-scan 2026-09-23, Batch 11): blank AI..AK mirrors as NULL, and
// every dqe_history upsert COALESCEs those columns, so the follow-up
// backfillDQEHistoryUpsert() used to KEEP Neon's pre-merge split beside the
// re-summed rollup. The merge now NULLs the Neon twin for exactly its keys.
test('CRT-2: a merge NULLs dqe_history\'s queue_split + after-hours pair for the merged keys only', function () {
  const sql = [], batches = [];
  let closed = false;
  const fakeConn = {
    prepareStatement: function (q) {
      sql.push(q);
      let cur = {};
      return {
        setQueryTimeout: queryTimeout(),
        setString: function (i, v) { cur[i] = v; },
        addBatch: function () { batches.push(cur); cur = {}; },
        executeBatch: function () { return batches.map(function () { return 1; }); },
        close: function () {},
      };
    },
    close: function () { closed = true; },
  };
  const orig = h.ctx.getReachableNeonConn_;
  h.ctx.getReachableNeonConn_ = function () { return fakeConn; };
  try {
    h.state.props.SPREADSHEET_ID = 'fake';
    h.state.spreadsheet = makeFakeSpreadsheet({
      sheets: {
        'DQE Historical Data': [
          new Array(37).fill('h'),
          dqeRow('2026-06-22', 'Anna Smith', { 29: 'P1', 30: 'M1', 31: '10:30:00', 34: '{"A_Q_CSR":{"a":1}}', 35: 1, 36: 240 }),
          dqeRow('2026-06-22', 'Anna Smith', { 29: 'P2', 30: 'M2', 31: '9:15:00',  34: '{"A_Q_CSR":{"a":1}}', 35: 2, 36: 300 }),
          dqeRow('2026-06-22', 'Ben Jones',  { 35: 3, 36: 400 }),
        ],
      },
    });
    const res = h.call('repairDqeDuplicateMerge');
    assert.equal(res.merged, 1);
    assert.equal(sql.length, 1);
    assert.match(sql[0], /UPDATE dqe_history SET queue_split = NULL, after_hours_answered = NULL, after_hours_ttt = NULL/);
    assert.equal(batches.length, 1, 'Ben (not a duplicate) is left alone');
    assert.equal(batches[0][1], '2026-06-22');
    assert.equal(batches[0][2], 'Anna Smith');
    assert.equal(res.neonExtrasCleared.status, 'ok');
    assert.equal(res.neonExtrasCleared.cleared, 1);
    assert.ok(closed, 'the connection is closed');

    // Unreachable Neon: the sheet merge still stands, the result says so.
    h.ctx.getReachableNeonConn_ = function () { return null; };
    const r2 = h.call('scClearNeonMergeExtras_', [{ date: '2026-06-22', agent: 'Anna Smith' }]);
    assert.equal(r2.status, 'unreachable');
  } finally {
    h.ctx.getReachableNeonConn_ = orig;
  }
});

// CRT-3 (broad-scan 2026-09-23): a COUNTS-ONLY (no slot / AD token) double
// append fell through the R8-B6 detector (nothing to verify) and was re-summed.
test('CRT-3: identical counts-only duplicates are deduped, not summed', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),
        dqeRow('06/22/2026', 'Cara Diaz', {}),
        dqeRow('06/22/2026', 'Cara Diaz', {}),
        dqeRow('06/22/2026', 'Cara Diaz', {}),
      ],
    },
  });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.deleted, 2);
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 34).getDisplayValues()
    .filter(function (r) { return r[2] === 'Cara Diaz'; });
  assert.equal(rows.length, 1);
  assert.equal(String(rows[0][5]), '2', 'rung kept at 2, not tripled to 6');
  assert.equal(rows[0][8], '0:10:00', 'TTT kept, not summed');
});

// CRT-7 (broad-scan 2026-09-23): the apply writes by row number, unlocked, while
// the daily build (another project) can append + re-sort. It now re-checks the
// row identity before its first write and aborts with nothing written.
test('CRT-7: a sheet that changes between the read and the write aborts the merge with nothing written', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [
        new Array(34).fill('h'),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '10:30:00', 29: 'P1', 30: 'M1', 31: '10:30:00' }),
        dqeRow('06/22/2026', 'Anna Smith', { 10: '9:15:00', 29: 'P2', 30: 'M2', 31: '9:15:00' }),
      ],
    },
  });
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const real = h.ctx.scMergeAlreadyApplied_;
  // The concurrent build lands mid-apply (after the read, before the write).
  h.ctx.scMergeAlreadyApplied_ = function (a, b) {
    sheet.appendRow(dqeRow('06/23/2026', 'Zed New', {}));
    return real(a, b);
  };
  try {
    assert.throws(function () { h.call('repairDqeDuplicateMerge'); },
      /repairDqeDuplicateMerge ABORTED before writing: the sheet changed since it was read -- row count changed \(3 -> 4\)/);
  } finally { h.ctx.scMergeAlreadyApplied_ = real; }
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 34).getDisplayValues()
    .filter(function (r) { return r[2] === 'Anna Smith'; });
  assert.equal(rows.length, 2, 'no duplicate deleted');
  assert.equal(String(rows[0][5]), '2', 'no row rewritten');
  // Every DQE bulk apply re-verifies before it writes (source pin).
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-report', 'sheetRepairs.js'), 'utf8');
  ['repairDqeSlotTimestamps', 'repairDqeAbandonedIds', 'repairDqeOldPstTimestampShift', 'repairDqeDuplicateMerge', 'repairDqeDateNormalize']
    .forEach(function (n) { assert.ok(src.indexOf("hrReverifyRows_(sheet, rowSnap, '" + n + "')") !== -1, n + ' re-verifies'); });
});

// CRT-5 (broad-scan 2026-09-23): a no-op slot repair snapshotted the whole
// sheet first, rotating a useful backup out of the keep window.
test('CRT-5: a slot repair with nothing coerced takes no snapshot and rewrites no value', function () {
  h.state.props = { SPREADSHEET_ID: 'fake' };
  h.state.createdSpreadsheets = [];
  const grid = [new Array(34).fill('h')];
  for (let i = 0; i < 30; i++) grid.push(dqeRow('06/22/2026', 'Agent ' + i, { 10: '10:30:00,10:45:00', 31: '9:15:00' }));
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': grid } });
  const res = h.call('repairDqeSlotTimestamps');
  assert.equal(res.noop, true);
  assert.equal(res.fixed, 0);
  assert.equal(h.state.createdSpreadsheets.length, 0, 'no backup workbook touched (30 rows x 20 cols is over the threshold)');
  assert.equal(h.state.props.HR_BACKUP_SS_ID, undefined);
});

// PIPE-11 (broad-scan 2026-10-12): the abandoned-id repair takes the CRT-5
// no-op short-circuit too -- a clean AD..AE is never snapshotted or rewritten.
test('PIPE-11: an abandoned-id repair with nothing coerced takes no snapshot and rewrites no value', function () {
  h.state.props = { SPREADSHEET_ID: 'fake' };
  h.state.createdSpreadsheets = [];
  const grid = [new Array(34).fill('h')];
  for (let i = 0; i < 300; i++) grid.push(dqeRow('06/22/2026', 'Agent ' + i, { 29: '1762242202191,1762242165529', 30: 'M1' }));
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': grid } });
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  let valueWrites = 0;
  const realGetRange = sheet.getRange.bind(sheet);
  sheet.getRange = function () { const r = realGetRange.apply(null, arguments); const sv = r.setValues.bind(r); r.setValues = function (v) { valueWrites++; return sv(v); }; return r; };
  const res = h.call('repairDqeAbandonedIds');
  assert.equal(res.noop, true);
  assert.equal(valueWrites, 0, 'no value rewritten');
  assert.equal(h.state.createdSpreadsheets.length, 0, 'no backup workbook touched (300 rows x 2 cols is over the threshold)');
  assert.equal(h.state.props.HR_BACKUP_SS_ID, undefined);
});

// ---- broad-scan 2026-10-01 Batch 9: CR-2 / CR-3 ------------------------------

// CR-2: row count + date/agent could not see a SAME-POSITION rebuild (a force
// re-import that lands the date's rows back on the same rows with new values).
test('CR-2: a same-position rewrite of the columns the merge rewrites aborts it, nothing written', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': [
    new Array(34).fill('h'),
    dqeRow('06/22/2026', 'Anna Smith', { 29: 'P1', 30: 'M1', 31: '10:30:00' }),
    dqeRow('06/22/2026', 'Anna Smith', { 29: 'P2', 30: 'M2', 31: '9:15:00' }),
  ] } });
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const real = h.ctx.scMergeAlreadyApplied_;
  h.ctx.scMergeAlreadyApplied_ = function (a, b) {
    sheet._data[1][5] = '9';   // same rows, same date + agent, a rebuilt value in col F
    return real(a, b);
  };
  try {
    assert.throws(function () { h.call('repairDqeDuplicateMerge'); },
      /repairDqeDuplicateMerge ABORTED before writing: .*the values in the columns it rewrites changed/);
  } finally { h.ctx.scMergeAlreadyApplied_ = real; }
  assert.equal(sheet.getLastRow(), 3, 'no row deleted');
});

test('CR-2: an UNCHANGED sheet still passes the checksum (no false abort)', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': [
    new Array(34).fill('h'),
    dqeRow('06/22/2026', 'Anna Smith', { 29: 'P1', 30: 'M1', 31: '10:30:00' }),
    dqeRow('06/22/2026', 'Anna Smith', { 29: 'P2', 30: 'M2', 31: '9:15:00' }),
  ] } });
  const res = h.call('repairDqeDuplicateMerge');
  assert.equal(res.merged, 1);
});

// CR-3: an abort inside the slot repair used to leave the group in the numeric
// lens, and after the first group its "Nothing was written" was false.
test('CR-3: a slot-repair abort restores the group\'s formats and names what was already written', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  const coerced = Object.assign(new Array(34).fill(''), { 0: 'June, 26', 1: '06/22/2026', 2: 'Anna Smith', 10: 0.4375, 31: 0.5 });
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': [
    new Array(34).fill('h'), coerced, dqeRow('06/23/2026', 'Bob Jones', {}),
  ] } });
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  // The build lands during the SECOND group (AF): the third re-verify call is
  // group 2's run-level check.
  const real = h.ctx.hrReverifyRows_;
  let calls = 0;
  h.ctx.hrReverifyRows_ = function (sh, snap, label) {
    calls++;
    if (calls === 3) sheet.appendRow(dqeRow('06/24/2026', 'Zed New', {}));
    return real(sh, snap, label);
  };
  const realBackup = h.ctx.hrBackupBeforeApply_;
  h.ctx.hrBackupBeforeApply_ = function () { return null; };
  let err = null;
  try { h.call('repairDqeSlotTimestamps'); } catch (e) { err = e; }
  finally { h.ctx.hrReverifyRows_ = real; h.ctx.hrBackupBeforeApply_ = realBackup; }
  assert.ok(err, 'aborted');
  assert.match(err.message, /Already written before the abort .*: K-AC\. NOT written: AF/);
  assert.ok(!/Nothing was written/.test(err.message), 'no longer claims nothing was written');
  const restore = (sheet._numberFormats || []).filter(function (f) { return f.format === '(per-cell)' && f.startCol === 32; });
  assert.equal(restore.length, 1, 'AF got its ORIGINAL per-cell formats back, not left in the numeric lens');
  assert.equal(sheet.getRange(2, 11).getValue(), '10:30:00', 'the K-AC group that passed its re-check was written');
});

// PIPE-10 (broad-scan 2026-10-12): a PST shift killed between a row's slot
// write and its AF write left CST slots beside a PST AF, and the re-run
// classified the row "already CST" and skipped it forever.
test('PIPE-10: the PST shift heals an AF that lags its already-shifted slots; a correct CST row is untouched', function () {
  h.state.props.SPREADSHEET_ID = 'fake';
  const row = function (agent, slot0, af) { return dqeRow('3/2/2026', agent, { 10: slot0, 29: af ? 'P1' : '', 30: af ? 'M1' : '', 31: af }); };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': [
    new Array(34).fill('h'),
    row('Interrupted', '8:10:00', '6:10:00'),   // slots shifted, AF not
    row('Fresh PST', '6:15:00', '6:15:00'),     // never shifted: both move
    row('Done CST', '8:20:00', '8:20:00'),      // fully shifted: untouched
  ] } });
  const prev = h.call('previewDqeOldPstTimestampShift');
  assert.equal(prev.stats.afHealedRows, 1);
  h.call('repairDqeOldPstTimestampShift');
  const sheet = h.state.spreadsheet.getSheetByName('DQE Historical Data');
  const got = {};
  sheet.getRange(2, 1, 3, 34).getDisplayValues().forEach(function (r) { got[r[2]] = [r[10], r[31]]; });
  assert.deepEqual(got.Interrupted, ['8:10:00', '8:10:00'], 'AF healed; slots not shifted twice');
  assert.deepEqual(got['Fresh PST'], ['8:15:00', '8:15:00']);
  assert.deepEqual(got['Done CST'], ['8:20:00', '8:20:00']);
  // A second run finds nothing left to do.
  assert.equal(h.call('previewDqeOldPstTimestampShift').stats.afHealedRows, 0);
});
