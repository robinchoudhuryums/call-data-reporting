'use strict';

// RLG-1 / RLG-2 (broad-scan cycle 262, Expansion H3 / G3, FO-262-16, FO-262-23):
// the `Run Ledger` tab -- one row per APPLY run of a one-time repair, written by
// cdr-import and cdr-report, read by the dashboard's Health page.
//
// What a defect here costs, in order:
//   1. a ledger write fails the repair it records          (the record is best-effort; the repair is not)
//   2. a caller's number or a hash lands in a shared tab   (an error message can quote the SQL that failed)
//   3. the two projects' writers drift apart               (the reader recognises one layout)
//   4. a PREVIEW is recorded as a run                      (Health then says a repair was done that was not)
//   5. Health reads a stalled or failed run as fine

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const SRC = function (rel) { return fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', rel), 'utf8'); };
const plain = function (v) { return JSON.parse(JSON.stringify(v)); };

const rep = loadGas({ project: 'cdr-report', files: ['neonWrite.js', 'buildDQEHistoricalData.js', 'sheetRepairs.js', 'runLedger.js'] });
const imp = loadGas({ project: 'cdr-import',
  files: ['buildDQEHistoricalData.js', 'autoImport.js', 'neonWrite.js', 'inboundCalls.js', 'directCallMetrics.js', 'runLedger.js'] });
const dash = loadGas({ files: ['Config.gs', 'Util.gs', 'SystemHealth.gs'] });

function ledgerRows(ss) {
  const sh = ss.getSheetByName('Run Ledger');
  if (!sh) return [];
  const grid = sh.getDataRange().getDisplayValues();
  return grid.slice(1).map(function (r) { return { at: r[0], project: r[1], tool: r[2], outcome: r[3], rows: r[4], notes: r[5], stamp: r[6] }; });
}
function reportWorld() {
  const ss = makeFakeSpreadsheet({ sheets: { Sheet1: [['']] } });
  rep.state.spreadsheet = ss;
  rep.state.props = {};
  return ss;
}
function importWorld() {
  const target = makeFakeSpreadsheet({ sheets: { Sheet1: [['']] } });
  imp.state.spreadsheet = makeFakeSpreadsheet({ sheets: { Sheet1: [['']] } });
  imp.state.spreadsheetsById = { TGT: target };
  imp.state.props = { TARGET_SS_ID: 'TGT' };
  imp.ctx.getTargetSsId_ = function () { return 'TGT'; };
  return target;
}

// ── the writer ──────────────────────────────────────────────────────────────

test('RLG-1: the writer is ONE file in two projects, byte for byte', function () {
  assert.equal(SRC('cdr-import/runLedger.js'), SRC('cdr-report/runLedger.js'),
    'edit both: the dashboard reads one layout, whichever project wrote the row');
});

test('RLG-1: a row is plain text in a tab created on first use and kept to its own columns', function () {
  const ss = reportWorld();
  assert.equal(rep.call('runLedgerRecord_', 'repairX', 'ok', 12, 'rows=12, changed=3'), true);
  const sh = ss.getSheetByName('Run Ledger');
  const grid = sh.getDataRange().getDisplayValues();
  assert.deepEqual(Array.from(grid[0]), Array.from(rep.ctx.RUN_LEDGER_HEADERS_));
  assert.equal(sh.getMaxColumns(), 7, 'no spare columns against the cell cap (#62)');
  const row = ledgerRows(ss)[0];
  assert.match(row.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'an ISO stamp kept as text, never coerced to a Date');
  assert.deepEqual([row.project, row.tool, row.outcome, row.rows, row.notes], ['cdr-report', 'repairX', 'ok', '12', 'rows=12, changed=3']);
  const fmts = (sh._numberFormats || []).filter(function (f) { return f.format === '@'; });
  assert.ok(fmts.some(function (f) { return f.startRow === 1; }), 'the header row is plain text');
  assert.ok(fmts.some(function (f) { return f.startRow === 2 && f.startCol === 1 && f.numCols === 7; }),
    'the DATA row is formatted plain text before it is written (an ISO stamp would otherwise coerce to a Date)');
  // A second row appends; an outcome outside the vocabulary is not invented into the tab.
  rep.call('runLedgerRecord_', 'repairY', 'weird', '', '');
  assert.deepEqual(ledgerRows(ss).map(function (r) { return [r.tool, r.outcome, r.rows]; }), [['repairX', 'ok', '12'], ['repairY', 'ok', '']]);
});

test('RLG-1: each project finds the workbook its own way and names itself', function () {
  const own = reportWorld();
  assert.equal(rep.call('runLedgerHome_').project, 'cdr-report');
  rep.call('runLedgerRecord_', 't', 'ok', '', '');
  assert.equal(ledgerRows(own)[0].project, 'cdr-report', 'the workbook it is bound to');
  const target = importWorld();
  assert.equal(imp.call('runLedgerHome_').project, 'cdr-import');
  imp.call('runLedgerRecord_', 't', 'ok', '', '');
  assert.equal(ledgerRows(target)[0].project, 'cdr-import', 'written to the CDR Report workbook, reached by id');
  assert.equal(ledgerRows(imp.state.spreadsheet).length, 0, 'never to the CDR Import workbook');
  // The shared file never names a function only one project has (lint:gas would refuse it, and so would the platform).
  assert.equal(SRC('cdr-import/runLedger.js').indexOf('getTargetSsId_'), -1);
  assert.match(SRC('cdr-import/autoImport.js'), /function runLedgerHome_\(\) \{\n  return \{ project: 'cdr-import', ss: SpreadsheetApp\.openById\(getTargetSsId_\(\)\) \};/);
  assert.match(SRC('cdr-report/sheetRepairs.js'), /function runLedgerHome_\(\) \{\n  return \{ project: 'cdr-report', ss: SpreadsheetApp\.getActiveSpreadsheet\(\) \};/);
});

test('RLG-1: a ledger write never throws -- no workbook, no tool name, a sheet that refuses', function () {
  assert.equal(rep.call('runLedgerAppend_', null, 'cdr-report', 't', 'ok', '', ''), false);
  const ss = reportWorld();
  assert.equal(rep.call('runLedgerAppend_', ss, 'cdr-report', '', 'ok', '', ''), false);
  ss.insertSheet = function () { throw new Error('This action would increase the number of cells beyond the limit'); };
  assert.equal(rep.call('runLedgerRecord_', 't', 'ok', '', ''), false);
  const target = importWorld();
  imp.ctx.getTargetSsId_ = function () { throw new Error('no id'); };
  assert.equal(imp.call('runLedgerRecord_', 't', 'ok', '', ''), false);
  assert.ok(target);
});

test('RLG-1: notes carry counts and dates only -- a number or a hash in an error message is blanked', function () {
  const safe = function (t) { return rep.call('runLedgerSafeText_', t); };
  assert.equal(safe('ERROR: duplicate key value "+15551234567" for 2026-12-23, 12 rows'),
    'ERROR: duplicate key value "<number>" for 2026-12-23, 12 rows');
  assert.equal(safe('(555) 123-4567 called'), '(<number> called', 'the digits go; a stray bracket is harmless');
  assert.equal(safe('call id 1796368764877 failed'), 'call id <number> failed');
  assert.equal(safe('hash ' + 'ab12'.repeat(16) + ' not found'), 'hash <hash> not found');
  assert.equal(safe('2026-12-01..2026-12-05 (5 date(s)) | 1,234 rows, 99.5%'), '2026-12-01..2026-12-05 (5 date(s)) | 1,234 rows, 99.5%',
    'dates, spans and counts pass');
  assert.equal(safe('a\n  b\tc'), 'a b c');
  assert.equal(safe(null), '');
  assert.equal(safe('x'.repeat(900)).length, 480);
  // ...and it is applied on the way into the tab, not left to the caller.
  const ss = reportWorld();
  rep.call('runLedgerRecord_', 't', 'FAILED', '', 'value "+15551234567" rejected');
  assert.equal(ledgerRows(ss)[0].notes, 'value "<number>" rejected');
});

test('RLG-1: a result is summarised by its numbers and booleans, never its names; its outcome follows from it', function () {
  const sum = function (o) { return rep.call('runLedgerSummary_', o); };
  assert.equal(sum({ apply: true, rows: 12, dates: ['2026-12-01', '2026-12-02'], agent: 'Anna Smith', nested: { caller: 'x' }, n: NaN }),
    'apply=true, rows=12, dates=2 item(s)');
  assert.equal(sum('OK: inbound_calls: 3 hand-over'), 'OK: inbound_calls: 3 hand-over');
  assert.equal(sum(null), '');
  assert.equal(sum(7), '7');
  const out = function (o) { return rep.call('runLedgerOutcomeOf_', o); };
  assert.deepEqual([out({ rows: 1 }), out(null), out(undefined), out({ stoppedAtBudget: true }), out({ partial: true }), out({ unreachable: true }), out('done')],
    ['ok', 'no-op', 'no-op', 'partial', 'partial', 'partial', 'ok']);
});

test('RLG-1: the wrapper records ok / partial / no-op, and a throw is recorded FAILED and still thrown', function () {
  const ss = reportWorld();
  assert.deepEqual(plain(rep.call('runLedgered_', 'a', function () { return { rows: 5, fixed: 2 }; })), { rows: 5, fixed: 2 });
  rep.call('runLedgered_', 'b', function () { return { stoppedAtBudget: true, done: 3 }; });
  rep.call('runLedgered_', 'c', function () { return null; });
  assert.throws(function () { rep.call('runLedgered_', 'd', function () { throw new Error('Neon unreachable'); }); }, /Neon unreachable/);
  assert.deepEqual(ledgerRows(ss).map(function (r) { return [r.tool, r.outcome, r.rows, r.notes]; }), [
    ['a', 'ok', '5', 'rows=5, fixed=2'], ['b', 'partial', '', 'stoppedAtBudget=true, done=3'],
    ['c', 'no-op', '', ''], ['d', 'FAILED', '', 'Neon unreachable'],
  ]);
});

test('RLG-1: the tab is kept bounded -- the oldest rows go once it passes its cap', function () {
  const ss = reportWorld();
  const cap = rep.ctx.RUN_LEDGER_MAX_ROWS_, trim = rep.ctx.RUN_LEDGER_TRIM_;
  const rows = [Array.from(rep.ctx.RUN_LEDGER_HEADERS_)];
  for (let i = 0; i < cap + trim; i++) rows.push(['2026-01-01T00:00:00.000Z', 'p', 'tool' + i, 'ok', '', '', '']);
  const full = makeFakeSpreadsheet({ sheets: { 'Run Ledger': rows } });
  rep.state.spreadsheet = full;
  rep.call('runLedgerRecord_', 'newest', 'ok', '', '');
  const after = ledgerRows(full);
  assert.equal(after.length, cap + 1);
  assert.equal(after[0].tool, 'tool' + trim, 'the oldest ' + trim + ' went');
  assert.equal(after[after.length - 1].tool, 'newest');
  assert.ok(ss);
});

// ── what records into it ────────────────────────────────────────────────────

test('RLG-1: every sheet-repair APPLY records its run; a preview records nothing', function () {
  const ss = reportWorld();
  const inner = { repairDqeSlotTimestamps_: 0, repairDqeAbandonedIds_: 0, repairDqeOldPstTimestampShift_: 0,
                  mergeDqeDuplicateRows_: 0, normalizeDqeDateColumn_: 0, repairQcdViolationFlags_: 0 };
  const saved = {};
  Object.keys(inner).forEach(function (k) {
    saved[k] = rep.ctx[k];
    rep.ctx[k] = function (dryRun) { inner[k]++; return { dryRun: !!dryRun, changed: 4 }; };
  });
  try {
    ['repairDqeSlotTimestamps', 'repairDqeAbandonedIds', 'repairDqeOldPstTimestampShift', 'repairDqeDuplicateMerge',
      'repairDqeDateNormalize', 'repairQcdViolationFlags'].forEach(function (fn) {
      assert.deepEqual(plain(rep.call(fn)), { dryRun: false, changed: 4 }, fn + ' returns what it returned before');
    });
    assert.deepEqual(ledgerRows(ss).map(function (r) { return r.tool + ':' + r.outcome; }), [
      'repairDqeSlotTimestamps:ok', 'repairDqeAbandonedIds:ok', 'repairDqeOldPstTimestampShift:ok',
      'repairDqeDuplicateMerge:ok', 'repairDqeDateNormalize:ok', 'repairQcdViolationFlags:ok']);
    assert.equal(ledgerRows(ss)[5].notes, 'dryRun=false, changed=4');
    ['previewDqeDuplicateMerge', 'previewQcdViolationFlags'].forEach(function (fn) { rep.call(fn); });
    assert.equal(ledgerRows(ss).length, 6, 'a dry run is not a run');
    rep.ctx.repairQcdViolationFlags_ = function () { throw new Error('QCD sheet missing'); };
    assert.throws(function () { rep.call('repairQcdViolationFlags'); }, /QCD sheet missing/);
    assert.deepEqual([ledgerRows(ss)[6].tool, ledgerRows(ss)[6].outcome], ['repairQcdViolationFlags', 'FAILED']);
  } finally {
    Object.keys(saved).forEach(function (k) { rep.ctx[k] = saved[k]; });
  }
  // The same entry points still work in a suite that loads sheetRepairs.js without the ledger.
  assert.match(SRC('cdr-report/sheetRepairs.js'), /return \(typeof runLedgered_ === 'function'\) \? runLedgered_\(tool, fn\) : fn\(\);/);
});

test('RLG-1: cdr-import -- the name rewrite, the held-date rebuild and the dial-in repair record their apply runs', function () {
  const target = importWorld();
  const saved = { a: imp.ctx.perCallAgentRewrite_, b: imp.ctx.rebuildDirectCallHeldDates_, c: imp.ctx.dcDialInHandOversRun_ };
  try {
    imp.ctx.perCallAgentRewrite_ = function (apply) { return { apply: !!apply, columns: [1, 2], journeys: [], stoppedAtBudget: false }; };
    imp.call('rewritePerCallAgentNames');
    imp.call('previewPerCallAgentNameRewrite');
    imp.ctx.rebuildDirectCallHeldDates_ = function () { return { rebuilt: ['2026-12-20'], held: 3, partial: true }; };
    assert.deepEqual(plain(imp.call('rebuildDirectCallHeldDates', '2026-12-01')), { rebuilt: ['2026-12-20'], held: 3, partial: true });
    imp.ctx.dcDialInHandOversRun_ = function (apply, clearUnproven) {
      return { tables: [{ table: 'inbound_calls', handOvers: 3, shortDialIns: 1, unproven: 2, unprovenCleared: 2 }],
               clearUnproven: !!clearUnproven, stoppedAtBudget: false };
    };
    imp.call('previewDialInHandOvers');
    imp.call('repairDialInHandOvers');
    imp.call('repairUnprovenDialIns');
    imp.ctx.dcDialInHandOversRun_ = function () { throw new Error('HMAC_SECRET is not set'); };
    assert.throws(function () { imp.call('repairDialInHandOvers'); }, /HMAC_SECRET/);
    const rows = ledgerRows(target);
    assert.deepEqual(rows.map(function (r) { return r.tool + ':' + r.outcome; }), [
      'rewritePerCallAgentNames:ok', 'rebuildDirectCallHeldDates:partial',
      'repairDialInHandOvers:ok', 'repairUnprovenDialIns:ok', 'repairDialInHandOvers:FAILED'],
      'no row for either preview');
    assert.equal(rows[1].notes, 'rebuilt=1 item(s), held=3, partial=true', 'a rebuild stopped at its budget says so');

    // The real rebuild: an empty held tab is skipped and is NOT "run it again"; a date that throws is.
    imp.ctx.rebuildDirectCallHeldDates_ = saved.b;
    const savedBuild = imp.ctx.buildDirectCallFromRaw_;
    imp.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Call_Legs_2026-12-20': [['hdr']], 'Call_Legs_2026-12-21': [['hdr'], ['x']] } });
    imp.state.spreadsheetsById = { TGT: makeFakeSpreadsheet({ sheets: { 'DO NOT EDIT!': [['h']] } }) };
    imp.ctx.buildDirectCallFromRaw_ = function () { return { wrote: 4, neon: { events: 9 } }; };
    let out = plain(imp.call('rebuildDirectCallHeldDates'));
    assert.deepEqual(out, { rebuilt: ['2026-12-21'], held: 2, failed: 0, stoppedAtBudget: false, partial: false });
    imp.ctx.buildDirectCallFromRaw_ = function () { throw new Error('roster unreadable'); };
    out = plain(imp.call('rebuildDirectCallHeldDates'));
    assert.deepEqual([out.failed, out.partial], [1, true]);
    imp.ctx.buildDirectCallFromRaw_ = savedBuild;
    const rb = ledgerRows(imp.state.spreadsheetsById.TGT).map(function (r) { return r.tool + ':' + r.outcome; });
    assert.deepEqual(rb, ['rebuildDirectCallHeldDates:ok', 'rebuildDirectCallHeldDates:partial']);
    imp.state.spreadsheetsById = { TGT: target };
    assert.equal(rows[2].notes, 'OK: inbound_calls: 3 hand-over, 1 extension-length, 2 unproven left');
    assert.equal(rows.every(function (r) { return r.project === 'cdr-import'; }), true);
    // FO-262-16: the property record the repair already kept is still written (#104's own tests read it).
    assert.match(imp.state.props.DIALIN_REPAIR_LAST_RESULT, /^FAILED: HMAC_SECRET/);
  } finally {
    imp.ctx.perCallAgentRewrite_ = saved.a; imp.ctx.rebuildDirectCallHeldDates_ = saved.b; imp.ctx.dcDialInHandOversRun_ = saved.c;
  }
});

// ── the dashboard's reading ─────────────────────────────────────────────────

const HEAD = ['Ran At', 'Project', 'Tool', 'Outcome', 'Rows', 'Notes', 'Build Stamp'];
const R = function (at, tool, outcome, notes, rows) { return [at, 'cdr-import', tool, outcome, rows || '', notes || '', '']; };
const parse = function (rows) { return dash.call('healthRunLedgerParse_', [HEAD].concat(rows)); };

test('RLG-1: the reader and the writers agree on the layout, the vocabulary and the tool names', function () {
  const headers = Array.from(rep.ctx.RUN_LEDGER_HEADERS_);
  assert.deepEqual(headers, HEAD);
  assert.equal(dash.ctx.HEALTH_RUN_LEDGER_SHEET_, rep.ctx.RUN_LEDGER_SHEET_);
  Array.from(dash.ctx.HEALTH_RUN_LEDGER_BAD_).forEach(function (o) {
    assert.ok(Array.from(rep.ctx.RUN_LEDGER_OUTCOMES_).indexOf(o) !== -1, o + ' is an outcome the writers can produce');
  });
  // Every watched repair is a function its project defines, under exactly that name.
  const where = { repairDialInHandOvers: 'cdr-import/directCallMetrics.js', rewritePerCallAgentNames: 'cdr-import/inboundCalls.js',
                  rebuildDirectCallHeldDates: 'cdr-import/directCallMetrics.js', repairQcdViolationFlags: 'cdr-report/sheetRepairs.js' };
  const watched = plain(dash.ctx.HEALTH_RUN_LEDGER_REPAIRS_);
  assert.deepEqual(watched.map(function (w) { return w.item; }).sort(), [104, 72, 73, 90].sort());
  watched.forEach(function (w) {
    assert.ok(where[w.tool], w.tool + ' has a known home');
    assert.match(SRC(where[w.tool]), new RegExp('\\nfunction ' + w.tool + '\\('), w.tool);
  });
  assert.match(SRC('cdr-import/finishOwed.js'), new RegExp("runLedgerRecord_\\('" + dash.ctx.HEALTH_FINISH_OWED_TOOL_ + "', 'started'"));
  assert.equal(dash.call('healthRunLedgerParse_', [['Date', 'Thing']]), null, 'a tab with other headers is not guessed at');
});

test('RLG-1: the repairs row -- nothing on record is muted, all four clean is ok, a failed or partial last run warns', function () {
  const verdict = function (rows) { return plain(dash.call('healthRunLedgerVerdict_', rows === null ? null : parse(rows))); };
  let v = verdict([]);
  assert.deepEqual([v.status, v.value], ['muted', 'no run on record yet']);
  assert.match(v.hint, /A repair run before that push is not on record, so this row cannot say whether it was done/);
  assert.match(v.hint, /#104 repairDialInHandOvers, #72 rewritePerCallAgentNames, #73 repairQcdViolationFlags, #90 rebuildDirectCallHeldDates/);

  v = verdict([R('2026-12-20T10:00:00.000Z', 'repairDialInHandOvers', 'ok', 'OK: inbound_calls: 3 hand-over'),
    R('2026-12-21T09:00:00.000Z', 'repairDqeDuplicateMerge', 'ok', 'merged=2')]);
  assert.deepEqual([v.status, v.value], ['muted', '1 of 4 watched repairs on record · 1 other tool(s)'], 'not a fault: the others may predate the ledger');
  assert.match(v.hint, /#104 repairDialInHandOvers: ok 2026-12-20 10:00 UTC — OK: inbound_calls: 3 hand-over/);
  assert.match(v.hint, /#72 rewritePerCallAgentNames \(stored per-call agent names\): no run on record since the ledger began 2026-12-20 10:00 UTC\./);
  assert.match(v.hint, /Also on record: repairDqeDuplicateMerge ok 2026-12-21 09:00 UTC\./);

  const all = [R('2026-12-20T10:00:00.000Z', 'repairDialInHandOvers', 'ok'), R('2026-12-20T11:00:00.000Z', 'rewritePerCallAgentNames', 'ok'),
    R('2026-12-20T12:00:00.000Z', 'repairQcdViolationFlags', 'ok'), R('2026-12-20T13:00:00.000Z', 'rebuildDirectCallHeldDates', 'ok')];
  v = verdict(all);
  assert.deepEqual([v.status, v.value], ['ok', '4 of 4 watched repairs on record']);

  // The LAST run decides: an earlier failure followed by a clean run is fine, the reverse is not.
  v = verdict(all.concat([R('2026-12-19T08:00:00.000Z', 'repairDialInHandOvers', 'FAILED', 'old')]));
  assert.equal(v.status, 'ok');
  v = verdict(all.concat([R('2026-12-22T08:00:00.000Z', 'rebuildDirectCallHeldDates', 'partial', 'rebuilt=4 item(s), held=14, partial=true'),
    R('2026-12-22T09:00:00.000Z', 'repairDialInHandOvers', 'FAILED', 'HMAC_SECRET is not set')]));
  assert.equal(v.status, 'warn');
  assert.match(v.value, /^#104, #90 did not finish · 4 of 4 watched repairs on record$/);
  assert.match(v.hint, /#104 repairDialInHandOvers: FAILED 2026-12-22 09:00 UTC — HMAC_SECRET is not set RUN IT AGAIN/);

  // A sheet repair that failed is flagged too, though it is not one of the four.
  v = verdict(all.concat([R('2026-12-22T09:00:00.000Z', 'repairDqeDuplicateMerge', 'FAILED', 'x')]));
  assert.deepEqual([v.status, v.value.split(' · ')[0]], ['warn', 'repairDqeDuplicateMerge did not finish']);
  assert.equal(verdict(null).status, 'warn', 'an unrecognised layout is said, not read as empty');
});

test('RLG-2 (FO-262-23): the finish row -- running, done, stopped by request, stopped needing a person, and STALLED', function () {
  const now = Date.parse('2026-12-23T12:00:00.000Z');
  const f = function (rows) { return plain(dash.call('healthFinishOwedVerdict_', parse(rows), now)); };
  assert.deepEqual([f([]).status, f([]).value], ['muted', 'no run on record']);
  let v = f([R('2026-12-23T09:00:00.000Z', 'finishWhatIsOwed', 'started', '4 step(s) planned (menu)')]);
  assert.deepEqual([v.status, v.value], ['ok', 'running — started 2026-12-23 09:00 UTC (3 h ago)']);
  v = f([R('2026-12-22T09:00:00.000Z', 'finishWhatIsOwed', 'started', '4 step(s) planned (menu)')]);
  assert.equal(v.status, 'warn', '27 hours with no end: a session ends itself at 24');
  assert.match(v.value, /^started 2026-12-22 09:00 UTC and no end on record \(27 h\) — stalled$/);
  assert.match(v.hint, /Stop finishing what is owed, then start it again/);
  v = f([R('2026-12-22T09:00:00.000Z', 'finishWhatIsOwed', 'started'), R('2026-12-22T11:00:00.000Z', 'finishWhatIsOwed', 'done', 'finished; 2 date(s) still need a person', '5')]);
  assert.deepEqual([v.status, v.value], ['ok', 'last run finished 2026-12-22 11:00 UTC']);
  assert.match(v.hint, /finished; 2 date\(s\) still need a person\. 5 run\(s\)\./);
  v = f([R('2026-12-22T11:00:00.000Z', 'finishWhatIsOwed', 'stopped', 'stopped by request')]);
  assert.deepEqual([v.status, v.value], ['ok', 'stopped by request 2026-12-22 11:00 UTC']);
  v = f([R('2026-12-22T11:00:00.000Z', 'finishWhatIsOwed', 'STOPPED', 'the bulk run stopped: 3 date(s) in a row failed')]);
  assert.equal(v.status, 'warn');
  assert.match(v.hint, /^the bulk run stopped: 3 date\(s\) in a row failed\. Fix the cause/);
  // A newer start supersedes an old STOPPED.
  v = f([R('2026-12-22T11:00:00.000Z', 'finishWhatIsOwed', 'STOPPED', 'x'), R('2026-12-23T11:00:00.000Z', 'finishWhatIsOwed', 'started')]);
  assert.equal(v.status, 'ok');
});

test('RLG-1: end to end -- rows two projects wrote are read by the Health page from the same tab', function () {
  const ss = reportWorld();
  rep.call('runLedgered_', 'repairQcdViolationFlags', function () { return { rows: 3, flagged: 3 }; });
  imp.state.spreadsheetsById = { TGT: ss };
  imp.state.props = { TARGET_SS_ID: 'TGT' };
  imp.ctx.getTargetSsId_ = function () { return 'TGT'; };
  imp.call('runLedgerRecord_', 'finishWhatIsOwed', 'started', '', '2 step(s) planned (menu)');
  dash.state.spreadsheet = ss;
  dash.state.props = { SPREADSHEET_ID: 'x' };
  const saved = dash.ctx.openSpreadsheet_;
  dash.ctx.openSpreadsheet_ = function () { return ss; };
  const rows = [];
  try {
    dash.call('healthRunLedgerRows_', function (section, key, label, status, value, hint) { rows.push({ section: section, key: key, status: status, value: value, hint: hint }); });
  } finally { dash.ctx.openSpreadsheet_ = saved; }
  assert.deepEqual(rows.map(function (r) { return [r.section, r.key, r.status]; }), [['pipeline', 'run-ledger', 'muted'], ['pipeline', 'finish-owed', 'ok']]);
  assert.match(rows[0].value, /^1 of 4 watched repairs on record$/);
  assert.match(rows[0].hint, /#73 repairQcdViolationFlags: ok /);
  assert.match(rows[1].value, /^running — started /);
  // No tab at all: both rows are muted, neither throws.
  const empty = makeFakeSpreadsheet({ sheets: { Sheet1: [['']] } });
  dash.ctx.openSpreadsheet_ = function () { return empty; };
  rows.length = 0;
  try {
    dash.call('healthRunLedgerRows_', function (section, key, label, status) { rows.push(key + ':' + status); });
  } finally { dash.ctx.openSpreadsheet_ = saved; }
  assert.deepEqual(rows, ['run-ledger:muted', 'finish-owed:muted']);
  assert.equal(empty.getSheetByName('Run Ledger'), null, 'the dashboard never creates or writes the tab (INV-01)');
});
