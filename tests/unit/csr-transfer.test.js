'use strict';

// Pins the CSR-transfer dedup KEY (the fix for the fan-out over-count, where a
// single transfer to a queue that rings N agents was counted N times). The
// per-agent count now dedups by ROOT call id = parent-call id (col O / idx 14)
// when present, else call id (col A / idx 0). calcCsrReport itself is
// sheet-coupled (reads QCDR Output + the csr_team named range), so it's
// validated by the 06/22 re-run + repairCsrTransferForRawDataDate; this test
// pins the key logic that determines whether fan-out legs collapse.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

const h = loadGas({ project: 'cdr-import', files: ['autoImport.js'] });
const rootId = h.fn('csrRootCallId_');
const guard = h.fn('csrTransferGuardFindings_');

// Raw Data row: idx 0 = CALL_ID, idx 14 = PARENT_CALL.
function row(callId, parent) {
  const r = new Array(26).fill('');
  r[0] = callId; r[14] = parent;
  return r;
}

test('root id uses the parent-call id when present', function () {
  assert.equal(rootId(row('LEG1', 'CALL99')), 'CALL99');
  assert.equal(rootId(row('LEG2', 'CALL99')), 'CALL99');   // sibling leg -> same root
});

test('root id falls back to the call id when parent is N/A or blank', function () {
  assert.equal(rootId(row('CALL5', 'N/A')), 'CALL5');
  assert.equal(rootId(row('CALL6', '')), 'CALL6');
  assert.equal(rootId(row('CALL7', 'n/a')), 'CALL7');   // case-insensitive N/A
});

test('fan-out legs of one transfer collapse to a single root id', function () {
  // One call CALL99 that rang 3 queue agents -> 3 legs, all share the parent.
  const legs = [row('L1', 'CALL99'), row('L2', 'CALL99'), row('L3', 'CALL99')];
  const distinct = new Set(legs.map(rootId));
  assert.equal(distinct.size, 1, 'three fan-out legs => one counted transfer');
});

test('genuinely separate transfers keep distinct root ids', function () {
  const calls = [row('A1', 'N/A'), row('B1', 'N/A'), row('C1', 'CALLX')];
  assert.equal(new Set(calls.map(rootId)).size, 3);
});

// csrTransferGuardFindings_ is the standing tripwire (C): it flags a likely
// fan-out RE-inflation at write time (Transferred >> Total Calls), without
// failing the import. Batch row: [month, week, date, agent, transPct,
// totalCalls, transferred, ...11 queues] -> agent=3, totalCalls=5, transferred=6.
function csrRow(agent, totalCalls, transferred) {
  const r = new Array(18).fill(0);
  r[3] = agent; r[5] = totalCalls; r[6] = transferred;
  return r;
}

test('guard flags gross fan-out inflation (Transferred >> Total Calls)', function () {
  // 22 transfers vs 4 answered talk-calls -> the exact 06/22 Camila/Field Ops shape.
  const found = guard([csrRow('Camila', 4, 22)]);
  assert.equal(found.length, 1);
  assert.equal(found[0].agent, 'Camila');
  assert.equal(found[0].transferred, 22);
});

test('guard is quiet on a normal day (high but plausible Trans %)', function () {
  // Transferred can legitimately exceed Total Calls (different populations);
  // the guard only trips on GROSS inflation, so 9 vs 5 stays quiet.
  assert.equal(guard([csrRow('Ana', 5, 9)]).length, 0);
  // Below the absolute floor (10) never trips, even at a high ratio.
  assert.equal(guard([csrRow('Bob', 1, 7)]).length, 0);
  // Zero-transfer rows are quiet.
  assert.equal(guard([csrRow('Cy', 12, 0)]).length, 0);
});

test('guard returns every offending row and respects opts', function () {
  const batch = [csrRow('A', 2, 30), csrRow('B', 10, 12), csrRow('C', 1, 40)];
  // Default ratio 3 / floor 10: A (30>3*2) and C (40>3*1) trip; B (12 !> 30) doesn't.
  assert.equal(guard(batch).length, 2);
  // Tighter floor still excludes plausible B, includes the two gross rows.
  // join to a primitive -- the harness returns a vm-realm array whose
  // prototype differs from a host literal, which deepStrictEqual rejects.
  assert.equal(guard(batch, { ratio: 3, floor: 10 }).map(g => g.agent).sort().join(','), 'A,C');
});

// Data-loss guard convention (M2 generalized): a FORCE rebuild that produces 0
// rows AFTER the date was force-deleted must surface a Pipeline Health failure
// (caught by the System Health "Recent pipeline step failures" signal), not
// vanish silently. A non-force empty rebuild is a legitimate no-op.
test('guardForceRebuildLoss_: force + 0 rows logs a FAILURE row; non-force / >0 rows no-op', function () {
  const g = h.fn('guardForceRebuildLoss_');
  const appended = [];
  const fakeSS = {
    getSheetByName: function (n) {
      return n === 'Pipeline Health' ? { appendRow: function (r) { appended.push(r); } } : null;
    },
  };
  const d = new Date(2026, 6, 14);

  g(fakeSS, 'processIntegratedHistory:QCD', d, true, 0);   // force + empty rebuild -> surface
  assert.equal(appended.length, 1, 'force + 0 rows -> one failure row');
  assert.equal(appended[0][1], 'processIntegratedHistory:QCD', 'Step column');
  assert.equal(appended[0][2], 'failure', 'Status column');

  appended.length = 0;
  g(fakeSS, 'processIntegratedHistory:QCD', d, true, 5);    // rebuilt rows -> no-op
  g(fakeSS, 'processIntegratedHistory:QCD', d, false, 0);   // non-force empty -> legitimate no-op
  assert.equal(appended.length, 0, 'no false alarm when rows were written OR it was not a force build');
});

// ── P-8: history date-cell parsing (the F-3/F-10 coercion class) ────────────
test('P-8: parseHistoryDateCell_ parses ISO-shaped TEXT as a local day, not UTC midnight', function () {
  const f = h.fn('parseHistoryDateCell_');
  // ISO text: new Date("2026-05-19") is UTC midnight = the PREVIOUS Chicago
  // day; the helper constructs local noon instead.
  assert.equal(f('2026-05-19').toDateString(), new Date(2026, 4, 19, 12).toDateString());
  // Legacy M/D/YYYY strings keep their local parse.
  assert.equal(f('5/19/2026').toDateString(), new Date(2026, 4, 19).toDateString());
  // Garbage still yields an invalid date (callers already isNaN-guard).
  assert.ok(isNaN(f('garbage').getTime()));
});

// ── P8/P26 (broad-scan 2026-08-27): the BULK force path ─────────────────────
// The guards were daily-path-only (a bulk rebuild-to-zero of dashboard-read
// CSR slipped through silently) and keyed on the force FLAG alone (Manual
// Export always forces -> false alarms on never-imported dates). These pin
// the pieces the fix added: queueToPendingArchive's per-type counts, the
// bulk-branch guard wiring, and the forceDeleted gate.

test('P8: queueToPendingArchive returns per-type queued counts (zero CSR is visible)', function () {
  const rows = { appended: [] };
  const pending = {
    getLastRow: function () { return 1; },
    getRange: function () { return { clearFormat: function () { return this; }, setValues: function (v) { rows.appended = v; }, getValues: function () { return []; } }; },
    deleteRow: function () {},
  };
  const fakeSS = {
    getSheetByName: function (n) { return n === 'Pending Archive' ? pending : null; },
    getSpreadsheetTimeZone: function () { return 'America/Chicago'; },
  };
  const results = {
    qcdData: { output: [['5', '2', '1', '', ''], ['', '', '', '', '']],
               labels: [['A_Q_X', 'DeptX'], ['A_Q_Y', 'DeptY']] },
    csrData: { agents: [], totalCalls: [], queues: [] },   // rebuild-to-zero
  };
  const out = h.call('queueToPendingArchive', fakeSS, results, new Date(2026, 6, 14),
    true, true, false, false);   // skipCDR, skipQPath, !skipQCD, !skipCSR
  assert.equal(out.byType.QCD, 1, 'one non-empty QCD row queued');
  assert.equal(out.byType.CSR_TRANSFER, 0, 'the zero-row CSR rebuild is countable');
  assert.equal(out.queued, 1);
});

test('P8/P26 wiring: the bulk branch guards QCD+CSR at queue time, gated on forceDeleted', function () {
  // The bulk branch lives mid-processNewImport (not separately callable), so
  // pin the wiring by source (the FO-1 pattern): both guard calls exist, use
  // the bulkBackfill step names, and carry the forceDeleted gate.
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  assert.match(src, /guardForceRebuildLoss_\(targetSS, 'bulkBackfill:QCD', dateObj,\s*\n?\s*force && forceDeleted\.qcd/,
    'bulk QCD guard present + forceDeleted-gated');
  assert.match(src, /guardForceRebuildLoss_\(targetSS, 'bulkBackfill:CSR', dateObj,\s*\n?\s*force && forceDeleted\.csr/,
    'bulk CSR guard present + forceDeleted-gated');
  // CR-9: CDR Historical has a live reader (the Custom Report Builder), so it
  // is guarded on BOTH paths; Q Path has none and stays unguarded.
  assert.match(src, /guardForceRebuildLoss_\(targetSS, 'bulkBackfill:CDR', dateObj,[^\n]*\n?\s*force && forceDeleted\.cdr/,
    'bulk CDR guard present + forceDeleted-gated');
  assert.match(src, /guardForceRebuildLoss_\(targetSS, 'processIntegratedHistory:CDR', dateObj, force && fdel\.cdr, cdrCount\)/,
    'daily CDR guard present + forceDeleted-gated');
  assert.match(src, /forceDeleted\.cdr = !!existsInCDR;/, 'the CDR delete is captured');
  assert.ok(!/QPath', dateObj/.test(src), 'Q Path has no reader, so no guard');
  assert.match(src, /force: !!\(force && forceDeleted\.dqe\)/,
    'bulk DQE build opts.force carries the forceDeleted gate');
  assert.match(src, /force: !!\(force && fdel\.dqe\)/,
    'daily DQE build opts.force carries the forceDeleted gate');
});

test('P26: processIntegratedHistory fires the QCD/CSR guards only when that sheet was actually deleted', function () {
  const appended = [];
  const mkHist = function () {
    return {
      getLastRow: function () { return 1; },
      getRange: function () { return { setValues: function () {} }; },
    };
  };
  const sheets = {
    'QCD Historical Data': mkHist(),
    'CSR Transfer Historical Data': mkHist(),
    'Pipeline Health': { appendRow: function (r) { appended.push(r); } },
  };
  const fakeSS = { getSheetByName: function (n) { return sheets[n] || null; } };
  const results = {
    qcdData: { output: [['', '', '', '', '']], labels: [['A_Q_X', 'DeptX']] },  // zero-row rebuild
    csrData: { agents: [], totalCalls: [], queues: [] },                         // zero-row rebuild
  };
  const run = function (forceDeleted) {
    appended.length = 0;
    // skipCDR/QPath/DQE=true so only the QCD + CSR blocks execute; no
    // outputSheet / rawDataSheet needed on those paths.
    h.call('processIntegratedHistory', fakeSS, null, results, new Date(2026, 6, 14),
      true, true, false, false, true, null, true, forceDeleted);
    return appended.filter(function (r) { return r[2] === 'failure'; })
                   .map(function (r) { return r[1]; });
  };
  assert.deepEqual(JSON.parse(JSON.stringify(run({ qcd: true, csr: true, dqe: false }))),
    ['processIntegratedHistory:QCD', 'processIntegratedHistory:CSR'],
    'force + actually-deleted + zero rebuild -> both guards fire');
  assert.deepEqual(JSON.parse(JSON.stringify(run({ qcd: false, csr: false, dqe: false }))), [],
    'force but nothing was deleted (first-time import) -> no false alarm');
});


test('I-6: processNewImport COMPUTES before the force-delete block (a compute throw can no longer destroy the date)', function () {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  const iCompute = src.indexOf('const results = calculateMetricsInMemory(cleanData, configSheet);');
  const iQcd = src.indexOf('results.qcdData = calcQcdReport(cleanData, targetSS);');
  const iCsr = src.indexOf('results.csrData = calcCsrReport(csrDay.rows, targetSS);');   // F64: the day's legs
  const iForce = src.indexOf('const forceDeleted = { qcd: false, csr: false, dqe: false, cdr: false };');   // CR-9 added cdr
  const iSource = src.indexOf('if (sourceData.length < 2) throw new Error("Source sheet empty.");');
  assert.ok(iCompute > 0 && iQcd > 0 && iCsr > 0 && iForce > 0 && iSource > 0, 'anchors present');
  assert.ok(iSource < iCompute, 'P-3: source validated first');
  assert.ok(iCompute < iForce && iQcd < iForce && iCsr < iForce,
    'all three compute stages run BEFORE the force-delete (I-6)');
});


// ---- Batch 5 (broad-scan 2026-09-17): P-1 / P-8 / P-12 / P-13 ---------------

test('P-1: the Raw Data rewrite + output-sheet writes run BEFORE the five-sheet force-delete', function () {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  const iRaw = src.indexOf('rawDataSheet.clearContents();');
  const iOut = src.indexOf('updateOutputSheet(outputSheet, results.Agents, dateObj);');
  const iQcdr = src.indexOf('updateQcdrOutputSheet(targetSS, results.qcdData, results.csrData);');
  const iDelete = src.indexOf('forceDeleted.qcd = !!existsInQCD;');
  const iHist = src.indexOf('historyReport = processIntegratedHistory(targetSS, outputSheet, results, dateObj,');
  assert.ok(iRaw > 0 && iOut > 0 && iQcdr > 0 && iDelete > 0 && iHist > 0, 'anchors present');
  assert.ok(iRaw < iDelete && iOut < iDelete && iQcdr < iDelete,
    'nothing those writes need depends on the delete, so a throw in them can no longer leave the date gone from five sheets');
  assert.ok(iDelete < iHist, 'the historical writes still follow the delete');
});

test('P-8: Raw Data staging coerces only numeric-LOOKING cells; whitespace is empty, never 0', function () {
  const f = h.fn('stageRawDataCell_');
  assert.equal(f('42'), 42);
  assert.equal(f(' 42 '), 42);
  assert.equal(f('-3.5'), -3.5);
  assert.equal(f('1762242202191'), 1762242202191, 'a 13-digit call id is still a number (unchanged)');
  assert.equal(f(''), '');
  assert.equal(f(null), '');
  assert.equal(f(' '), '', 'Number(" ") used to stage as 0 -- a phantom zero');
  assert.equal(f('\t'), '');
  assert.equal(f('0:03:01'), '0:03:01', 'durations stay text');
  assert.equal(f('1e3'), '1e3', 'only plain decimals coerce');
  assert.equal(f('N/A'), 'N/A');
  assert.equal(f(7), 7);
});

test('P-12: the history-date resolvers key the SPREADSHEET-TZ day from display values (one resolver, R46-safe)', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  // Fake default TZ is America/Mexico_City (UTC-6, no DST); the script is Chicago.
  const sheetMidnightAug20 = new Date(Date.UTC(2026, 7, 20, 6));    // 00:00 Mexico City -> displays 8/20/2026
  const scriptMidnightAug20 = new Date(2026, 7, 20);                // 00:00 Chicago (CDT) = 23:00 Aug 19 Mexico City (the R46 shape)
  const ss = makeFakeSpreadsheet({ sheets: {
    'CDR Historical Data': [['A', 'B', 'Date', 'D'],
      ['a', 'b', sheetMidnightAug20, 'd'], ['a', 'b', '8/20/2026', 'd'], ['a', 'b', '2026-08-21', 'd'],
      ['a', 'b', scriptMidnightAug20, 'd']],
  } });
  const tz = ss.getSpreadsheetTimeZone();
  assert.equal(h.call('historyDateKey_', new Date(2026, 7, 20, 12), tz), '2026-08-20', 'a noon importer date keys its own day in any zone');
  assert.equal(h.call('historyDateKey_', new Date(2026, 7, 21, 0, 30), tz), '2026-08-20',
    'the key is the SHEET-TZ day: 00:30 Chicago is still Aug 20 in Mexico City (a script-TZ key would say Aug 21)');
  assert.equal(h.call('historyCellIso_', '8/20/2026', tz), '2026-08-20');
  assert.equal(h.call('historyCellIso_', '2026-08-21', tz), '2026-08-21');
  assert.equal(h.call('historyCellIso_', '8/20/2026 23:00:00', tz), '2026-08-20', 'a trailing time part is tolerated');
  assert.equal(h.call('historyCellIso_', 'garbage', tz), null);
  assert.equal(h.call('checkHistoryForDate', ss, 'CDR Historical Data', new Date(2026, 7, 20, 12)), true);
  assert.equal(h.call('checkHistoryForDate', ss, 'CDR Historical Data', new Date(2026, 7, 22, 12)), false);
  const set = h.call('buildHistoryDateSet', ss, 'CDR Historical Data');
  assert.ok(set.has('2026-08-20') && set.has('2026-08-21'));
  // The R46 shape: a script-midnight Date DISPLAYS as the previous day in the
  // sheet, and that is the day every reader keys it under -- the delete and
  // the exists-check now agree with them instead of with the script clock.
  assert.ok(set.has('2026-08-19'), 'the TZ-split cell is keyed the way the sheet shows it (Aug 19), not the script way (Aug 20)');
  const removed = h.call('deleteHistoricalRowsForDate', ss.getSheetByName('CDR Historical Data'), new Date(2026, 7, 20, 12), 3);
  assert.equal(removed, 2, 'the sheet-midnight Date cell + the M/D/YYYY text cell; the TZ-split cell is NOT Aug 20');
});

test('P-13: pendingOnlyCopyDates_ names the queued dates whose history rows are already gone', function () {
  const meta = [['2026-08-10', 'CDR'], ['2026-08-10', 'QCD'], ['2026-08-11', 'CDR'], ['2026-08-12', 'CSR_TRANSFER'], ['junk', 'CDR']];
  const hist = { CDR: new Set(['2026-08-11']), QPATH: new Set(), QCD: new Set(['2026-08-10']), CSR_TRANSFER: new Set() };
  const r = h.call('pendingOnlyCopyDates_', meta, hist, 'America/Mexico_City');
  assert.equal(r.dates.join(','), '2026-08-10,2026-08-11,2026-08-12');
  assert.equal(r.onlyCopy.join(','), '2026-08-10,2026-08-12',
    'Aug 10: CDR rows gone (QCD present is not enough); Aug 12: CSR gone; Aug 11: CDR present');
});

test('P-13: clearPendingArchive REFUSES while a bulk run is paused (bulkIndex set)', function () {
  const alerts = [];
  const realUi = h.ctx.SpreadsheetApp.getUi;
  h.ctx.SpreadsheetApp.getUi = function () {
    return { alert: function (t, m) { alerts.push(String(t) + ' | ' + String(m)); return 'NO'; }, ButtonSet: { OK: 'OK', YES_NO: 'YES_NO' }, Button: { YES: 'YES' } };
  };
  try {
    h.state.props.bulkIndex = '3';
    h.call('clearPendingArchive');
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /Bulk run in progress/);
  } finally {
    delete h.state.props.bulkIndex;
    h.ctx.SpreadsheetApp.getUi = realUi;
  }
});

// ING-7 (broad-scan 2026-09-23; P-7's sibling): repairCsrTransferForRawDataDate
// took the date from the FIRST Raw Data row -- a D-1 carry-over leg -- and so
// overwrote D-1's CSR rows with day D's counts; it also rewrote the WHOLE
// sheet with no lock. Now: majority date, stray legs dropped, the script lock,
// and only the matched rows' recomputed cells are written.
test('ING-7: the CSR repair keys on the MAJORITY date, drops stray legs, and writes only matched rows', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'autoImport.js'] });
  hw.state.props.TARGET_SS_ID = 'fake';   // STH-1
  const raw = [['CALL ID', 'LEG', 'START'],
    ['0', '1', '03/08/2026 23:59:00'],                 // D-1 carry-over, sorts FIRST
    ['1', '1', '03/09/2026 10:00:00'], ['2', '1', '03/09/2026 11:00:00'], ['3', '1', '03/09/2026 12:00:00']];
  const hdr = ['Month', 'Week', 'Date', 'Agent', 'Trans %', 'Total Calls', 'Transferred',
    'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8', 'Q9', 'Q10', 'Q11'];
  function csrRow(date, agent, total) { return ['March 2026', 'W10', date, agent, 0.5, total, 9, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]; }
  hw.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Raw Data': raw,
    'CSR Transfer Historical Data': [hdr, csrRow('3/8/2026', 'Anna', 20), csrRow('3/9/2026', 'Anna', 30), csrRow('3/9/2026', 'Ben', 12)],
  } });
  let seenGrid = null;
  hw.ctx.calcCsrReport = function (grid) {
    seenGrid = grid;
    return { agents: [['Anna']], transPct: [[0.1]], totalCalls: [[30]], totalTransferred: [[3]],
             queues: [[3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] };
  };
  const locksBefore = hw.state.locks;
  const res = hw.call('repairCsrTransferForRawDataDate');
  assert.equal(res.date, '2026-03-09', 'the majority date, not the D-1 first row');
  assert.equal(res.strayLegsDropped, 1);
  assert.equal(res.updated, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(seenGrid.slice(1).map(function (r) { return r[0]; }))), ['1', '2', '3']);
  assert.ok(hw.state.locks > locksBefore, 'took the script lock');
  const rows = hw.state.spreadsheet.getSheetByName('CSR Transfer Historical Data')._data.slice(1);
  assert.equal(rows[0][6], 9, 'the D-1 row is untouched');
  assert.equal(rows[1][6], 3, "day D's Anna row is recomputed");
  assert.equal(rows[1][4], 0.1);
  assert.equal(rows[1][5], 30, 'Total Calls written back unchanged');
  assert.equal(rows[2][6], 9, 'Ben (missing from the recompute) is untouched');
  hw.state.lockBusy = true;
  try {
    assert.throws(function () { hw.call('repairCsrTransferForRawDataDate'); }, /script lock busy/);
  } finally { hw.state.lockBusy = false; }
});

// PCC-3 (broad-scan 2026-11-24, scan F37): the repair writes BY ROW POSITION,
// and cdr-report's nightly sort (another project) re-sorts this sheet. It now
// sets the CR-5 marker the sort defers on, and re-verifies its rows right
// before the first write -- a moved row aborts with NOTHING written.
test('PCC-3: the CSR repair sets the CR-5 marker and aborts, writing nothing, when its rows moved', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'autoImport.js'] });
  hw.state.props.TARGET_SS_ID = 'fake';   // STH-1
  const raw = [['CALL ID', 'LEG', 'START'], ['1', '1', '03/09/2026 10:00:00'], ['2', '1', '03/09/2026 11:00:00']];
  const hdr = ['Month', 'Week', 'Date', 'Agent', 'Trans %', 'Total Calls', 'Transferred',
    'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8', 'Q9', 'Q10', 'Q11'];
  function csrRow(date, agent) { return ['March 2026', 'W10', date, agent, 0.5, 30, 9, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]; }
  const ss = makeFakeSpreadsheet({ sheets: {
    'Raw Data': raw,
    'CSR Transfer Historical Data': [hdr, csrRow('3/9/2026', 'Anna'), csrRow('3/9/2026', 'Ben')],
  } });
  hw.state.spreadsheet = ss;
  const marks = [];
  hw.ctx.bulkMarkerSet_ = function () { marks.push('set'); };
  hw.ctx.bulkMarkerClear_ = function () { marks.push('clear'); };
  const csr = ss.getSheetByName('CSR Transfer Historical Data');
  hw.ctx.calcCsrReport = function () {
    // A sort lands while the repair computes: Ben and Anna swap places.
    const d = csr._data; const t = d[1]; d[1] = d[2]; d[2] = t;
    return { agents: [['Anna']], transPct: [[0.1]], totalCalls: [[30]], totalTransferred: [[3]],
             queues: [[3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] };
  };
  // The repair reads the sheet AFTER the recompute, so swap again right before
  // the re-verify read: wrap getLastRow, which the re-verify calls first.
  let reads = 0;
  const realLast = csr.getLastRow.bind(csr);
  csr.getLastRow = function () {
    reads++;
    if (reads === 2) { const d = csr._data; const t = d[1]; d[1] = d[2]; d[2] = t; }
    return realLast();
  };
  assert.throws(function () { hw.call('repairCsrTransferForRawDataDate'); }, /changed while the repair ran[\s\S]*NOTHING was written/);
  assert.deepEqual(marks, ['set', 'clear'], 'the CR-5 marker is set for the repair and cleared after it, even on abort');
  csr._data.slice(1).forEach(function (r) { assert.equal(r[6], 9, 'no row was written'); });
});

// ING-2 (broad-scan 2026-09-23): on a force re-import the five history sheets
// are already cleared for the date when processIntegratedHistory runs; the
// inline QCD Neon mirror used to run BEFORE the CSR (and DQE) sheet writes, so
// a hanging connect killed at the ceiling lost those sheets' rows silently.
// The mirror now runs after every sheet write -- and still runs when a later
// sheet write throws.
test('ING-2: the inline QCD Neon mirror runs only AFTER the CSR sheet write (and still runs if it throws)', function () {
  const events = [];
  const mkHist = function (name, throwOnWrite) {
    return {
      getLastRow: function () { return 1; },
      getRange: function () { return { setValues: function () {
        if (throwOnWrite) throw new Error('Service Spreadsheets timed out');
        events.push('sheet:' + name);
      } }; },
    };
  };
  const results = {
    qcdData: { output: [[10, 9, 1, '0:01:00', '0:00:20']], labels: [['A_Q_X', 'DeptX']] },
    csrData: { agents: [['Anna']], totalCalls: [[5]], queues: [[1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] },
  };
  const saved = { qcd: h.ctx.writeQCDRowsToNeon, mode: h.ctx.getNeonMirrorMode_ };
  h.ctx.writeQCDRowsToNeon = function () { events.push('neon:QCD'); return { inserted: 1 }; };
  h.ctx.getNeonMirrorMode_ = function () { return 'inline'; };
  const run = function (csrThrows) {
    events.length = 0;
    const sheets = {
      'QCD Historical Data': mkHist('QCD'), 'CSR Transfer Historical Data': mkHist('CSR', csrThrows),
      'Pipeline Health': { appendRow: function () {} },
    };
    const fakeSS = { getSheetByName: function (n) { return sheets[n] || null; } };
    h.call('processIntegratedHistory', fakeSS, null, results, new Date(2026, 6, 14),
      true, true, false, false, true, null, true, { qcd: true, csr: true, dqe: false });
  };
  try {
    run(false);
    assert.deepEqual(events.slice(), ['sheet:QCD', 'sheet:CSR', 'neon:QCD'],
      'every sheet write lands before any Neon mirror');
    assert.throws(function () { run(true); }, /timed out/);
    assert.deepEqual(events.slice(), ['sheet:QCD', 'neon:QCD'],
      'a throwing CSR write still mirrors the QCD rows that were written');
  } finally {
    h.ctx.writeQCDRowsToNeon = saved.qcd;
    h.ctx.getNeonMirrorMode_ = saved.mode;
  }
});

// ING-3 (broad-scan 2026-09-23): the bulk archive's CDR/QCD Neon mirror gap
// was console-only; it is now a failure-only Pipeline Health row.
test('ING-3: a skipped bulk-archive mirror logs a processBatchArchive:<type>:neon failure row naming the date span', function () {
  const logged = [];
  const orig = h.ctx.logPipelineHealthWithFallback_;
  h.ctx.logPipelineHealthWithFallback_ = function (ss, row) { logged.push(row); };
  try {
    h.state.props = { NEON_HOST: 'h' };
    h.call('bulkArchiveMirrorGap_', null, 'QCD', ['2026-09-03', '2026-09-01', '2026-09-03'], 'Neon unreachable (40 rows skipped)');
    assert.equal(logged.length, 1);
    assert.equal(logged[0].step, 'processBatchArchive:QCD:neon');
    assert.equal(logged[0].status, 'failure');
    assert.match(logged[0].notes, /^2026-09-01\.\.2026-09-03 \(2 date\(s\)\) \| bulk QCD Neon mirror: Neon unreachable/);
    // No Neon configured -> nothing to mirror to, stays silent (R8-A2 rule).
    h.state.props = {};
    h.call('bulkArchiveMirrorGap_', null, 'CDR', ['2026-09-01'], 'x');
    assert.equal(logged.length, 1);
  } finally { h.ctx.logPipelineHealthWithFallback_ = orig; }
  // Wired on BOTH the skip and the throw path of BOTH mirrors.
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  const body = src.slice(src.indexOf('function processBatchArchive('), src.indexOf('function processBatchArchive(') + 14000);
  assert.equal((body.match(/bulkArchiveMirrorGap_\(targetSS, 'CDR'/g) || []).length, 2);
  assert.equal((body.match(/bulkArchiveMirrorGap_\(targetSS, 'QCD'/g) || []).length, 2);
});

// PIPE-3 (broad-scan 2026-10-01): every sheet append precedes every Neon
// connect in the bulk archive, so a hung connect killed at the execution
// ceiling cannot leave force-deleted QCD / CSR history unwritten.
test('PIPE-3: processBatchArchive appends all four history sheets BEFORE either Neon mirror', function () {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  const start = src.indexOf('function processBatchArchive(');
  const body = src.slice(start, src.indexOf('\nfunction ', start + 10));
  const firstMirror = Math.min(body.indexOf('writeCDRRowsToNeon('), body.indexOf('writeQCDRowsToNeon('));
  assert.ok(firstMirror > 0, 'both mirrors are still wired');
  ['obcHD.getRange(', 'salesHD.getRange(', 'qcdHD.getRange(', 'csrHD.getRange('].forEach(function (append) {
    const at = body.indexOf(append);
    assert.ok(at > 0 && at < firstMirror, append + ' must run before the first Neon mirror');
  });
});

// Follow-on to ING-3: the DAILY inline mirror's Neon-unreachable SKIP now logs
// the same failure-only :QCD:neon / :CDR:neon row its throw already did (L7).
test('ING-3 follow-on: a skipped DAILY QCD mirror logs processIntegratedHistory:QCD:neon; silent with no NEON_HOST', function () {
  const rows = [];
  const hist = { getLastRow: function () { return 1; }, getRange: function () { return { setValues: function () {} }; } };
  const results = { qcdData: { output: [[10, 9, 1, '0:01:00', '0:00:20']], labels: [['A_Q_X', 'DeptX']] } };
  const saved = { qcd: h.ctx.writeQCDRowsToNeon, mode: h.ctx.getNeonMirrorMode_, log: h.ctx.logPipelineHealthWithFallback_ };
  h.ctx.writeQCDRowsToNeon = function () { return { inserted: 0, skipped: 1 }; };
  h.ctx.getNeonMirrorMode_ = function () { return 'inline'; };
  h.ctx.logPipelineHealthWithFallback_ = function (ss, row) { rows.push(row); };
  const run = function () {
    const fakeSS = { getSheetByName: function (n) { return n === 'QCD Historical Data' ? hist : null; } };
    h.call('processIntegratedHistory', fakeSS, null, results, new Date(2026, 6, 14),
      true, true, false, false, true, null, true, { qcd: true, csr: false, dqe: false });
  };
  try {
    h.state.props = { NEON_HOST: 'h' };
    run();
    const mirror = rows.filter(function (r) { return r.step === 'processIntegratedHistory:QCD:neon'; });
    assert.equal(mirror.length, 1);
    assert.equal(mirror[0].status, 'failure');
    assert.match(mirror[0].notes, /Tue Jul 14 2026 \| inline Neon mirror SKIPPED -- Neon unreachable \(1 rows\)/);
    rows.length = 0;
    h.state.props = {};
    run();
    assert.equal(rows.filter(function (r) { return /:neon$/.test(r.step); }).length, 0, 'no Neon configured -> silent');
  } finally {
    h.ctx.writeQCDRowsToNeon = saved.qcd;
    h.ctx.getNeonMirrorMode_ = saved.mode;
    h.ctx.logPipelineHealthWithFallback_ = saved.log;
  }
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  assert.match(src, /Neon CDR write skipped[^\n]*\n\s*dailyMirrorSkipRow_\(targetSS, 'processIntegratedHistory:CDR:neon'/);
});

// PC-10 (broad-scan 2026-10-01): a per-call capture written WITHOUT phone
// hashes is a degraded capture; its Pipeline Health row must say so and name the fix.
test('PC-10: the hashless note names the missing HMAC_SECRET; a hashed write adds nothing', function () {
  assert.equal(h.call('perCallHashlessNote_', { inserted: 5 }), '');
  assert.equal(h.call('perCallHashlessNote_', null), '');
  const note = h.call('perCallHashlessNote_', { inserted: 5, hashless: true });
  assert.match(note, /HMAC_SECRET is not set in cdr-import/);
  assert.match(note, /Operator State #17/);
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  assert.match(src, /status: inboundRes\.hashless \? 'failure' : 'success'/);
  assert.match(src, /status: outboundRes\.hashless \? 'failure' : 'success'/);
});

// PIPE-1 (broad-scan 2026-10-12): the bulk archive's CDR + QCD Neon mirrors
// are AUTHORITATIVE per date. dedupeAlreadyArchived_ drops WHOLE dates, so
// each date left in the payload is complete, and an upsert-only mirror kept
// the rows a shrinking bulk force-rebuild had removed.
test('PIPE-1: processBatchArchive mirrors CDR + QCD authoritatively, and only for dates the dedup kept', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const pend = function (date, type, fill) {
    const r = new Array(34).fill('');
    r[0] = date; r[1] = type; r[2] = 'Dept'; r[3] = 'Sep-2026'; r[4] = 'W1';
    Object.keys(fill || {}).forEach(function (k) { r[+k] = fill[k]; });
    return r;
  };
  const header = function (n) { return [new Array(n).fill('h')]; };
  const qcdOld = ['Sep-2026', 'W1', '9/1/2026', 'A_Q_X', 'Total Calls', 5, 5, 0, '0:00:10', '0:00:05', 0, ''];
  h.state.props = { TARGET_SS_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Pending Archive': [new Array(34).fill('h'),
      pend('2026-09-01', 'QCD', { 5: 'Total Calls', 6: 9, 7: 8, 8: 1 }),          // already archived -> dropped
      pend('2026-09-02', 'QCD', { 5: 'Total Calls', 6: 7, 7: 7, 8: 0 }),
      pend('2026-09-02', 'CDR', { 5: 'Ann', 6: 3 })],
    'CDR Historical Data': header(26),
    'Q Path Historical Data': header(11),
    'QCD Historical Data': header(12).concat([qcdOld]),
    'CSR Transfer Historical Data': header(18),
  } });
  const calls = [];
  const saved = { cdr: h.ctx.writeCDRRowsToNeon, qcd: h.ctx.writeQCDRowsToNeon, audit: h.ctx.appendToAuditLog };
  h.ctx.writeCDRRowsToNeon = function (rows, opts) { calls.push({ t: 'CDR', dates: rows.map(function (r) { return r.callDate; }), opts: opts }); return { inserted: rows.length }; };
  h.ctx.writeQCDRowsToNeon = function (rows, opts) { calls.push({ t: 'QCD', n: rows.length, opts: opts }); return { inserted: rows.length }; };
  h.ctx.appendToAuditLog = function () {};
  const hadUi = h.ctx.SpreadsheetApp.getUi;
  h.ctx.SpreadsheetApp.getUi = function () { return { alert: function () {}, ButtonSet: { OK: 1 } }; };
  try {
    const res = h.call('processBatchArchive', true, true);
    assert.equal(res.qcdCount, 1, 'the already-archived 09-01 QCD row was dropped by the date-level dedup');
    const cdr = calls.filter(function (c) { return c.t === 'CDR'; })[0];
    const qcd = calls.filter(function (c) { return c.t === 'QCD'; })[0];
    assert.ok(cdr && cdr.opts && cdr.opts.authoritative === true, 'CDR mirror is authoritative');
    assert.ok(qcd && qcd.opts && qcd.opts.authoritative === true, 'QCD mirror is authoritative');
    assert.equal(qcd.n, 1, 'so its per-date replace names ONLY 09-02, never the date the sheet already held');
    assert.deepEqual(Array.from(cdr.dates), ['2026-09-02']);
  } finally {
    h.ctx.writeCDRRowsToNeon = saved.cdr; h.ctx.writeQCDRowsToNeon = saved.qcd; h.ctx.appendToAuditLog = saved.audit;
    h.ctx.SpreadsheetApp.getUi = hadUi;
  }
  // The bulk report names the DQE prune step after the upsert.
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  assert.match(src, /THEN run previewNeonExtraRows\(\) and, if it lists rows, "\s*\+ "pruneNeonExtraRows\(\)/);
});

// PIPE-3 (broad-scan 2026-10-12): CDR / Q Path / QCD / CSR stamp the TAB's
// date on their rows; a mislabeled tab now refuses before anything is
// deleted or written (DQE's F2 and Direct's P-4 already did).
test('PIPE-3: a tab whose calls are mostly on another day refuses; carry-over legs from the day before do not', function () {
  const grid = function (dates) {
    return [['id', 'leg', 'start']].concat(dates.map(function (d, i) { return [String(i), '1', d]; }));
  };
  const tab = new Date(2026, 8, 2, 12);   // 2026-09-02, as processNewImport builds it
  // A real 09-02 file with two 09-01 carry-over legs: accepted.
  h.call('assertSourceDateMatchesTab_', grid(['9/1/2026 23:58:01', '9/1/2026 23:59:40',
    '9/2/2026 8:30:00 AM', '9/2/2026 9:01:12', '9/2/2026 14:00:00']), tab, 'Call_Legs_2026-09-02');
  // The 09-03 file saved under the 09-02 name: refused, naming both days.
  assert.throws(function () {
    h.call('assertSourceDateMatchesTab_', grid(['9/2/2026 23:59:00', '9/3/2026 8:30:00',
      '9/3/2026 9:00:00', '2026-09-03 10:00:00']), tab, 'Call_Legs_2026-09-02');
  }, /Source date mismatch: Call_Legs_2026-09-02 is dated 2026-09-02 but 3 of its 4 calls are on 2026-09-03 .*Nothing was deleted or written/);
  // No parseable start time: left to the empty-source handling, not refused here.
  h.call('assertSourceDateMatchesTab_', grid(['', 'garbage']), tab, 'x');
  const c = h.call('sourceCallDateCounts_', grid(['9/3/26 1:00', '2026-09-03', '9/2/2026 x']));
  assert.deepEqual(JSON.parse(JSON.stringify(c.days)), ['2026-09-03', '2026-09-02']);

  // Wired ahead of the Raw Data rewrite and the force-delete.
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  const iCheck = src.indexOf('assertSourceDateMatchesTab_(cleanData, dateObj, latestName);');
  assert.ok(iCheck > 0);
  assert.ok(iCheck < src.indexOf('rawDataSheet.clearContents();'));
  assert.ok(iCheck < src.indexOf('forceDeleted.qcd = !!existsInQCD;'));
  assert.ok(iCheck < src.indexOf('const results = calculateMetricsInMemory(cleanData, configSheet);'));
});

// F63 (broad-scan 2026-10-14): the per-queue counts are computed in QCDR Output
// N1:X1 order and written positionally into the history sheet's H..R, whose
// own header labels them on the dashboard. A reorder on either side filed
// every count under the wrong queue silently. The check fires only on a
// PROVABLE reorder -- a name found at another position -- since the history
// row may legitimately carry friendlier labels.
test('F63: a reordered CSR history header is detected; differently-spelled labels are not a reorder', function () {
  const src = ['Field Ops', 'Billing', 'Intake'].concat(new Array(8).fill(''));
  assert.equal(h.call('csrQueueHeaderReorder_', src, ['field ops', 'billing', 'intake']), '', 'same order (case-insensitive)');
  assert.equal(h.call('csrQueueHeaderReorder_', src, ['Field Operations', 'Billing Dept', 'New patients']), '',
    'friendlier labels in the history row are not a reorder');
  const bad = h.call('csrQueueHeaderReorder_', src, ['Billing', 'Field Ops', 'Intake']);
  assert.match(bad, /"Field Ops" is column 1 in QCDR Output N1:X1 but column 2 in the history header/);
  assert.match(bad, /"Billing" is column 2 .* but column 1/);
});

test('F63: the daily write REFUSES a reordered header and logs why; the repair throws', function () {
  const appended = [], written = [];
  const histHeader = ['m', 'w', 'd', 'a', 'p', 't', 'x', 'Billing', 'Field Ops'].concat(new Array(9).fill(''));
  const csrHD = {
    getMaxColumns: function () { return 18; },
    getLastRow: function () { return 1; },
    getRange: function (r, c, nr, nc) {
      return { getDisplayValues: function () { return [histHeader.slice(c - 1, c - 1 + nc)]; },
               setValues: function (v) { written.push(v); } };
    },
  };
  const sheets = { 'CSR Transfer Historical Data': csrHD,
                   'Pipeline Health': { appendRow: function (r) { appended.push(r); } } };
  const fakeSS = { getSheetByName: function (n) { return sheets[n] || null; } };
  const results = { csrData: { agents: [['Ann']], totalCalls: [[10]], queues: [[3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
                               headers: ['Field Ops', 'Billing'].concat(new Array(9).fill('')) } };
  h.call('processIntegratedHistory', fakeSS, null, results, new Date(2026, 6, 14),
    true, true, true, false, true, null, false, {});
  assert.equal(written.length, 0, 'nothing is written under the wrong labels');
  const fail = appended.filter(function (r) { return r[1] === 'processIntegratedHistory:CSR' && r[2] === 'failure'; });
  assert.equal(fail.length, 1, 'a failure row names it (the watchdog emails it)');
  assert.match(String(fail[0].join(' ')), /out of order -- "Field Ops" is column 1/);
  // In order, it writes as before.
  histHeader[7] = 'Field Ops'; histHeader[8] = 'Billing';
  h.call('processIntegratedHistory', fakeSS, null, results, new Date(2026, 6, 14),
    true, true, true, false, true, null, false, {});
  assert.equal(written.length, 1);
  // The repair writes positionally too.
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  assert.match(src, /var csrData = calcCsrReport\(rawDisp, ss\);\s*\/\/ F63[^\n]*\n\s*var headerProblem = csrHistoryHeaderProblem_\(csrHD, csrData\.headers\);\s*if \(headerProblem\) throw/);
  assert.match(src, /const csrBulkHeaderProblem = \(!skipCSR && results\.csrData\)\s*\? csrHistoryHeaderProblem_\(/,
    'and so does the bulk path, at queue time');
});

// F64 (broad-scan 2026-10-14): the daily CSR engine and repairCsrTransfer now
// read the SAME day-only grid, so a repair of a clean import reproduces it.
test('F64: the daily CSR compute drops other-day legs exactly as the repair does', function () {
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'autoImport.js'] });
  const grid = [['CALL ID', 'LEG', 'START'],
    ['s', '1', '03/08/2026 10:00:00'],                                   // another day, in working hours
    ['1', '1', '03/09/2026 10:00:00'], ['2', '1', '03/09/2026 11:00:00']];
  const day = hw.call('csrRepairDayRows_', grid);
  assert.equal(day.dateIso, '2026-03-09');
  assert.equal(day.strays, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(day.rows.map(function (r) { return r[0]; }))), ['CALL ID', '1', '2'],
    'header kept, the stray dropped');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'autoImport.js'), 'utf8');
  assert.match(src, /const csrDay = csrRepairDayRows_\(cleanData\);\s*results\.csrData = calcCsrReport\(csrDay\.rows, targetSS\);/,
    'the daily path feeds the engine that grid');
  assert.match(src, /function csrRepairApply_[\s\S]{0,200}calcCsrReport\(rawDisp, ss\)/, 'as the repair does (rawDisp = split.rows)');
});

// ── PNA-1 (cycle 262, scan F49): calcCsrReport keys people by ROSTER name ───
// The csr_team list holds roster spellings; the feed often does not. Matched
// raw, "Roman Robin Paulose" (roster: "Roman (Robin) Paulose") had NO row in
// CSR Transfer Historical Data at all.
test('PNA-1: calcCsrReport credits an agent 8x8 spells differently, under their roster name', function () {
  const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
  const hc = loadGas({ project: 'cdr-import', files: ['buildDQEHistoricalData.js', 'autoImport.js'] });
  const roster = makeFakeSpreadsheet({ sheets: { 'DO NOT EDIT!': [
    ['Queue', 'Ext', '', '', '', 'CSR'],
    ['A_Q_CSR', '900', '', '', '', 'Roman (Robin) Paulose, 301'],
    ['', '', '', '', '', 'Cara, 401'],
  ] } });
  const ss = {
    getSheetByName: function (name) {
      if (name === 'QCDR Output') return { getRange: function () { return { getValues: function () {
        return [['A_Q_Sales', 'A_Q_Billing', '', '', '', '', '', '', '', '', '']]; } }; } };
      return name === 'DO NOT EDIT!' ? roster.getSheetByName(name) : null;
    },
    getRangeByName: function (name) {
      return name === 'csr_team' ? { getValues: function () { return [['Roman (Robin) Paulose, 301'], ['Cara, 401']]; } } : null;
    },
  };
  const leg = function (id, caller, callee, talk) {
    const r = new Array(28).fill('');
    r[0] = id; r[14] = 'N/A'; r[2] = '12/30/2024 10:00:00 AM'; r[4] = '12/30/2024 10:05:00 AM';
    r[6] = talk || ''; r[9] = caller; r[11] = callee;
    return r;
  };
  const data = [new Array(28).fill('h'),
    leg('c1', 'Outside', 'Roman Robin Paulose', '0:02:00'),     // answered, the nickname un-parenthesized
    leg('c2', 'Outside', 'Roman Paulose', '0:01:00'),           // answered, the nickname left out
    leg('c3', 'Outside', 'Roman (Robin) Paulose', '0:01:00'),   // answered, the roster spelling
    leg('c4', 'Roman Robin Paulose', 'A_Q_Sales', ''),          // a transfer he made
    leg('c5', 'Outside', 'Cara', '0:03:00'),
  ];
  const out = JSON.parse(JSON.stringify(hc.fn('calcCsrReport')(data, ss)));
  assert.deepEqual(out.agents, [['Roman (Robin) Paulose'], ['Cara']], 'one row each, under the roster name');
  assert.deepEqual(out.totalCalls, [[3], [1]], 'his three answered calls are one agent\'s');
  assert.deepEqual(out.totalTransferred, [[1], [0]]);
  assert.deepEqual(out.queues[0].slice(0, 2), [1, 0], 'the queue he sent the call to still matches its header');
  // A csr_team list that spells him as 8x8 does: still one row, named as the list names him.
  const ss2 = { getSheetByName: ss.getSheetByName, getRangeByName: function (name) {
    return name === 'csr_team' ? { getValues: function () { return [['Roman Paulose, 301'], ['Cara, 401']]; } } : null; } };
  const out2 = JSON.parse(JSON.stringify(hc.fn('calcCsrReport')(data, ss2)));
  assert.deepEqual([out2.agents, out2.totalCalls, out2.totalTransferred], [[['Roman Paulose'], ['Cara']], [[3], [1]], [[1], [0]]]);
  // The raw match (no roster rule in reach) is what the sheet held before: only the exactly-spelled call.
  const before = JSON.parse(JSON.stringify(h.fn('calcCsrReport')(data, ss)));
  assert.deepEqual(before.totalCalls, [[1], [1]]);
  assert.deepEqual(before.totalTransferred, [[0], [0]]);
});

