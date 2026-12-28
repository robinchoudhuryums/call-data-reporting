'use strict';

// ST3 (broad-scan cycle 261, owner option B): the per-date BUILD LEDGER and the
// Health page's "dates on an older import rule" register.
//
// Writer side (cdr-import + cdr-report, buildDQEHistoricalData.js -- INV-16):
// recordBuildLedger_ appends one plain-text row per REBUILT (date, output), and
// the four writers call it only when they actually rebuilt the date.
// Reader side (dashboard, SystemHealth.gs): healthRuleRegister_ takes the latest
// row per (date, output) and names the dates below each rule's version.
// The pin at the bottom keeps the build's version and the dashboard's rule list
// in step -- the one hand-kept seam of the design.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const ROOT = path.join(__dirname, '..', '..', 'apps-script');
const plain = (v) => JSON.parse(JSON.stringify(v));

// ── the writer ──────────────────────────────────────────────────────────────
const hb = loadGas({ project: 'cdr-import', files: ['buildDQEHistoricalData.js'] });
hb.ctx.writeDQERowsToNeon = function () { return { skipped: 0 }; };
hb.ctx.notifyNeonWriteFailure = function () {};

test('ST3 writer: first use creates the tab trimmed to six plain-text columns and appends the row', function () {
  const ss = makeFakeSpreadsheet({ sheets: {} });
  const ok = hb.call('recordBuildLedger_', ss, '2026-11-27', 'DQE', 42);
  assert.equal(ok, true);
  const sh = ss._sheet('Build Ledger');
  assert.ok(sh, 'the tab is created on first use');
  assert.equal(sh.getMaxColumns(), 6, 'trimmed to its six columns (#62: the allocated grid counts)');
  assert.deepEqual(plain(sh._data[0]), ['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp']);
  const r = sh._data[1];
  assert.equal(r[0], '2026-11-27');
  assert.equal(r[1], 'DQE');
  assert.match(r[2], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, 'built-at is an ISO instant');
  assert.equal(r[3], String(hb.ctx.BUILD_LEDGER_RULES_VERSION_));
  assert.equal(r[4], '42');
  const fmts = sh._numberFormats.filter(function (f) { return f.startRow === 2; });
  assert.ok(fmts.some(function (f) { return f.format === '@' && f.startCol === 1 && f.numCols === 6; }),
    'the data row is plain-texted BEFORE the write (an ISO date string would coerce to a Date, F-3)');
});

test('ST3 writer: an impossible date or an unknown output writes nothing', function () {
  const ss = makeFakeSpreadsheet({ sheets: {} });
  assert.equal(hb.call('recordBuildLedger_', ss, '11/27/2026', 'DQE', 1), false);
  assert.equal(hb.call('recordBuildLedger_', ss, '2026-11-27', 'QPath', 1), false);   // Q Path has no reader, so no ledger
  assert.equal(ss._sheet('Build Ledger'), null, 'no tab created for a refused row');
});

test('ST3 writer: a full tab grows before the write, and appends never overwrite', function () {
  const ss = makeFakeSpreadsheet({ sheets: {} });
  hb.call('recordBuildLedger_', ss, '2026-11-26', 'DQE', 1);
  const sh = ss._sheet('Build Ledger');
  sh._maxRows = 2;   // full: header + one row
  hb.call('recordBuildLedger_', ss, '2026-11-27', 'Direct', 3);
  assert.ok(sh.getMaxRows() > 2, 'rows inserted before writing past the grid');
  assert.deepEqual(plain(sh._data.slice(1).map(function (r) { return [r[0], r[1]]; })),
    [['2026-11-26', 'DQE'], ['2026-11-27', 'Direct']]);
});

test('ST3 writer: a failure is swallowed -- a ledger problem never fails a build', function () {
  const ss = { getSheetByName: function () { throw new Error('quota'); } };
  assert.equal(hb.call('recordBuildLedger_', ss, '2026-11-27', 'DQE', 1), false);
});

test('ST3 writer: with no spreadsheet it records nothing', function () {
  assert.equal(hb.call('recordBuildLedger_', null, '2026-11-27', 'Inbound', 9), false);
});

// ── hook: the DQE build ─────────────────────────────────────────────────────
function rawRow(o) {
  const r = new Array(26).fill('');
  r[0] = o.callId; r[1] = String(o.legId); r[2] = o.start; r[6] = o.talk || '';
  r[8] = o.caller || ''; r[11] = o.calleeName || ''; r[14] = o.parentCall || '';
  r[22] = o.callerId || ''; r[25] = o.answered ? 'Answered' : '';
  return r;
}
const IN = '07/15/2026 7:00:00';
function dqeFixture() {
  return makeFakeSpreadsheet({
    sheets: {
      'Raw Data': [new Array(26).fill('')].concat([
        rawRow({ callId: 'P1', legId: 0, start: IN, talk: '0:03:00', calleeName: 'Anna', parentCall: 'N/A' }),
        rawRow({ callId: 'Q1', legId: 0, start: IN, caller: 'CallQueue(103)', calleeName: 'Anna', parentCall: 'P1', callerId: 'A_Q_CSR', answered: true }),
      ]),
      'DQE Historical Data': [new Array(37).fill('')],
      'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 103'] }),
    },
  });
}

test('ST3 hook: a DQE build that writes rows records its date once; a dup-guard re-run records nothing', function () {
  const ss = dqeFixture();
  const build = hb.fn('buildDQEHistoricalData');
  build(ss._sheet('Raw Data'), ss._sheet('DQE Historical Data'), { skipNeon: true });
  const sh = ss._sheet('Build Ledger');
  assert.ok(sh, 'the build recorded the date');
  assert.equal(sh._data.length, 2);
  assert.equal(sh._data[1][0], '2026-07-15');
  assert.equal(sh._data[1][1], 'DQE');
  assert.ok(Number(sh._data[1][4]) >= 1, 'the rows written');
  build(ss._sheet('Raw Data'), ss._sheet('DQE Historical Data'), { skipNeon: true });
  assert.equal(sh._data.length, 2, 'the date was already built: no rebuild, so no ledger row');
});

// ── hook: the Direct build ──────────────────────────────────────────────────
const hd = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });
function withDirectStubs(written, fn) {
  const saved = {};
  ['dcBuildExtMaps_', 'dcWriteSheet_', 'recordBuildLedger_'].forEach(function (k) { saved[k] = hd.ctx[k]; });
  const calls = [];
  hd.ctx.dcBuildExtMaps_ = function () {
    return { extToAgent: { '201': { name: 'Anna', dept: 'CSR' } }, queueExtSet: new Set(), exclusions: new Set() };
  };
  hd.ctx.dcWriteSheet_ = function () { return { written: written, deleted: 0 }; };
  hd.ctx.recordBuildLedger_ = function (ss, iso, out, rows) { calls.push([iso, out, rows]); return true; };
  try { return fn(calls); } finally { Object.keys(saved).forEach(function (k) { hd.ctx[k] = saved[k]; }); }
}
const DIRECT_RAW = [['CALL ID', 'LEG', 'START'], ['1', '1', '03/09/2026 10:00:00']];

test('ST3 hook: a Direct build records its date only when it wrote rows', function () {
  withDirectStubs(3, function (calls) {
    hd.fn('buildDirectCallFromRaw_')(null, DIRECT_RAW, null, { expectedDate: new Date(2026, 2, 9, 12), skipNeon: true });
    assert.deepEqual(plain(calls), [['2026-03-09', 'Direct', 3]]);
  });
  withDirectStubs(0, function (calls) {
    hd.fn('buildDirectCallFromRaw_')(null, DIRECT_RAW, null, { expectedDate: new Date(2026, 2, 9, 12), skipNeon: true });
    assert.equal(calls.length, 0, 'nothing written, nothing recorded');
  });
});

// ── hook: the per-call writers ──────────────────────────────────────────────
const hp = loadGas({ project: 'cdr-import', files: ['inboundCalls.js', 'outboundCalls.js'] });
function leg(o) {
  const r = new Array(44).fill('');
  r[0] = o.callId; r[1] = o.legId; r[2] = o.start; r[3] = o.connected || ''; r[4] = o.stop || '';
  r[5] = o.direction; r[6] = o.talk || '0:00:00'; r[7] = '0:00:00';
  r[8] = o.caller; r[9] = o.callerName || ''; r[10] = o.callee; r[11] = o.calleeName || '';
  r[14] = 'N/A'; r[15] = 'N/A'; r[16] = o.dialIn || 'N/A';
  r[23] = o.missed || '-'; r[24] = o.abandoned || '-'; r[25] = o.answered || '-';
  r[32] = '0:00:00'; r[33] = 'N/A'; r[34] = 'N/A'; r[36] = o.dept || 'N/A';
  return r;
}
function fakeConn() {
  function stmt() { return { execute: function () { return true; }, close: function () {} }; }
  return { setAutoCommit: function () {}, createStatement: stmt, commit: function () {}, rollback: function () {}, close: function () {} };
}
const OB_ROWS = [leg({ callId: '900001', legId: 1, start: '07/22/2026 09:00:00', connected: '07/22/2026 09:00:12',
  stop: '07/22/2026 09:03:24', direction: 'Outgoing', talk: '0:03:12', caller: '214', callerName: 'Maria G',
  callee: '12145550123', answered: 'Answered', dept: 'CSR' })];
const IB_ROWS = [
  leg({ callId: '668970', legId: 1, start: '06/04/2026 10:36:07', stop: '06/04/2026 10:36:25', direction: 'Incoming', caller: '12159998888', callee: '999', calleeName: 'Introduction - New', dialIn: '19722281820' }),
  leg({ callId: '668970', legId: 3, start: '06/04/2026 10:37:06', stop: '06/04/2026 10:38:24', direction: 'Incoming', caller: '12159998888', callee: '108', calleeName: 'A_Q_Intake', dialIn: '19722281820', missed: 'Missed', abandoned: 'Abandoned' }),
];
function withPerCall(conn, fn) {
  const calls = [];
  hp.ctx.getReachableNeonConn_ = function () { return conn; };
  hp.ctx.recordBuildLedger_ = function (ss, iso, out, rows) { calls.push([ss, iso, out, rows]); return true; };
  delete hp.state.props.HMAC_SECRET;
  try { return fn(calls); } finally { delete hp.ctx.recordBuildLedger_; }
}

test('ST3 hook: the outbound writer records the authoritative date it rebuilt', function () {
  withPerCall(fakeConn(), function (calls) {
    hp.call('writeOutboundCallsToNeon', OB_ROWS, { authoritative: true, expectedDateIso: '2026-07-22' });
    assert.deepEqual(plain(calls.map(function (c) { return c.slice(1); })), [['2026-07-22', 'Outbound', 1]]);
  });
});

test('ST3 hook: the inbound writer records its one date even without an expected date', function () {
  withPerCall(fakeConn(), function (calls) {
    hp.call('writeInboundCallsToNeon', IB_ROWS, { authoritative: true });
    assert.equal(calls.length, 1);
    assert.deepEqual(plain(calls[0].slice(1, 3)), ['2026-06-04', 'Inbound']);
  });
});

test('ST3 hook: the per-call writers open the target workbook once per run (they hold no spreadsheet)', function () {
  const ss = makeFakeSpreadsheet({ sheets: {} });
  hp.state.spreadsheet = ss;
  const ids = [];
  hp.ctx.getTargetSsId_ = function () { ids.push('t'); return 'fake'; };   // STH-1: the fake workbook's own id
  try {
    hp.inExecution(function () {
      assert.equal(hp.fn('buildLedgerTargetSs_')(), ss);
      assert.equal(hp.fn('buildLedgerTargetSs_')(), ss);
    });
    assert.equal(ids.length, 1, 'opened once, then memoized');
  } finally { delete hp.ctx.getTargetSsId_; }
});

test('ST3 hook: a per-call write that never reached Neon records nothing', function () {
  withPerCall(null, function (calls) {
    hp.call('writeOutboundCallsToNeon', OB_ROWS, { authoritative: true, expectedDateIso: '2026-07-22' });
    hp.call('writeInboundCallsToNeon', IB_ROWS, { authoritative: true });
    assert.equal(calls.length, 0);
  });
});

// ── the Health register ─────────────────────────────────────────────────────
const hs = loadGas({ files: ['SystemHealth.gs'] });
const register = hs.fn('healthRuleRegister_');
const RULES_V2 = [
  { version: 1, id: 'baseline', outputs: ['DQE', 'Direct', 'Inbound', 'Outbound'], rule: 'the start' },
  { version: 2, id: 'XX-1', outputs: ['DQE'], rule: 'a DQE change' },
];

test('ST3 register: the latest row per (date, output) decides; only that rule\'s outputs are listed', function () {
  const res = plain(register([
    ['2026-11-20', 'DQE', '2026-11-21T08:00:00Z', '1', '40', ''],
    ['2026-11-20', 'DQE', '2026-11-29T08:00:00Z', '2', '40', ''],   // re-imported after the rule: current
    ['2026-11-24', 'DQE', '2026-11-25T08:00:00Z', '1', '41', ''],   // still on v1
    ['2026-11-25', 'DQE', '2026-11-26T08:00:00Z', '1', '41', ''],   // still on v1
    ['2026-11-24', 'Direct', '2026-11-25T08:00:00Z', '1', '9', ''], // XX-1 does not touch Direct
    ['bad', 'DQE', 'x', 'y', '', ''],
  ], RULES_V2));
  assert.equal(res.first, '2026-11-20');
  assert.equal(res.recordedDates, 3);
  assert.equal(res.current, 2);
  assert.equal(res.unreadable, 1);
  assert.equal(res.behind.length, 1);
  assert.equal(res.behind[0].change.id, 'XX-1');
  assert.deepEqual(res.behind[0].dates, [
    { iso: '2026-11-25', outputs: ['DQE'] }, { iso: '2026-11-24', outputs: ['DQE'] }]);
});

test('ST3 register: the baseline never lists a date', function () {
  const res = register([['2026-11-24', 'DQE', '2026-11-25T08:00:00Z', '1', '41', '']], RULES_V2.slice(0, 1));
  assert.equal(res.behind.length, 0);
});

function healthRows(ss, rules) {
  const rows = [];
  const savedRules = hs.ctx.IMPORT_RULE_CHANGES_;
  hs.ctx.openSpreadsheet_ = function () { return ss; };
  if (rules) hs.ctx.IMPORT_RULE_CHANGES_ = rules;
  try {
    hs.fn('healthRuleRegisterRow_')(function (section, key, label, status, value, hint) {
      rows.push({ section: section, key: key, status: status, value: value, hint: hint || '' });
    });
  } finally { hs.ctx.IMPORT_RULE_CHANGES_ = savedRules; }
  return rows;
}
const LEDGER_HEAD = ['Date', 'Output', 'Built At', 'Rules Version', 'Rows', 'Build Stamp'];

test('ST3 row: no ledger tab yet reads muted with the operator item, never a warning', function () {
  const rows = healthRows(makeFakeSpreadsheet({ sheets: {} }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 'rule-register');
  assert.equal(rows[0].status, 'muted');
  assert.match(rows[0].hint, /#96/);
});

// The version the build stamps today (v2 since CNH-3): a fixture row that means
// "built on the current rules" carries it, not a literal.
const CUR = String(hb.ctx.BUILD_LEDGER_RULES_VERSION_);

test('ST3 row: an empty ledger is muted; one on the current rules is ok and names the ledger\'s start', function () {
  assert.equal(healthRows(makeFakeSpreadsheet({ sheets: { 'Build Ledger': [LEDGER_HEAD] } }))[0].status, 'muted');
  const ok = healthRows(makeFakeSpreadsheet({ sheets: { 'Build Ledger': [LEDGER_HEAD,
    ['2026-11-27', 'DQE', '2026-11-28T08:00:00Z', CUR, '40', '']] } }))[0];
  assert.equal(ok.status, 'ok');
  assert.match(ok.value, new RegExp('1 date\\(s\\) recorded since 2026-11-27, all on the current rules \\(v' + CUR + '\\)'));
  assert.match(ok.hint, /Dates before 2026-11-27 were built before the ledger began/);
});

test('ST3 row: a date below a newer rule warns, naming the rule, the date and how to bring it up to date', function () {
  const row = healthRows(makeFakeSpreadsheet({ sheets: { 'Build Ledger': [LEDGER_HEAD,
    ['2026-11-27', 'DQE', '2026-11-28T08:00:00Z', '1', '40', '']] } }), RULES_V2)[0];
  assert.equal(row.status, 'warn');
  assert.match(row.value, /XX-1: 1 date\(s\) -- 2026-11-27 \(DQE\)/);
  assert.match(row.hint, /XX-1 \(v2\): a DQE change/);
  assert.match(row.hint, /Make a date whole/);
  assert.match(row.hint, /#56/);
});

// ── BRS-9 (scan F34, FO-261-11): DQE dates the ledger never recorded ────────
// A ledger write is best-effort and a failure is only logged, so a date built
// since the ledger began but missing from it read like pre-ledger history.
test('BRS-9 register: a DQE date after the ledger began with no DQE row is named; older and recorded dates are not', function () {
  const ledger = [
    ['2026-09-01', 'DQE', '2026-12-02T15:00:00.000Z', '1', '40', ''],   // an OLD date re-imported after the ledger began
    ['2026-12-01', 'DQE', '2026-12-02T08:00:00.000Z', '1', '40', ''],   // the ledger's first write
    ['2026-12-03', 'DQE', '2026-12-04T08:00:00.000Z', '1', '40', ''],
    ['2026-12-04', 'Inbound', '2026-12-05T08:00:00.000Z', '1', '9', ''], // 12-04: another output landed, DQE's did not
  ];
  const dqe = ['2026-09-01', '2026-09-02', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-03',
    '2026-12-04', '2026-12-07', '', 'junk'];
  const res = plain(register(ledger, RULES_V2.slice(0, 1), dqe));
  assert.equal(res.first, '2026-09-01', 'the earliest call DATE recorded');
  assert.equal(res.began, '2026-12-02', 'the earliest WRITE -- not the same thing');
  assert.equal(res.unrecordedChecked, true);
  assert.deepEqual(res.unrecorded, ['2026-12-07', '2026-12-04'],
    'newest first; 09-02 and 11-30 predate the ledger, 12-02 is its own first day (a same-day build could precede the first write)');
  // No DQE dates supplied (the sheet could not be read here): nothing is claimed.
  const blind = plain(register(ledger, RULES_V2.slice(0, 1)));
  assert.deepEqual(blind.unrecorded, []);
  assert.equal(blind.unrecordedChecked, false);
  // A ledger whose Built At cells are not timestamps has no known start.
  assert.equal(plain(register([['2026-12-01', 'DQE', 'x', '1', '', '']], RULES_V2.slice(0, 1), dqe)).unrecordedChecked, false);
});

test('BRS-9 row: unrecorded dates turn an otherwise-ok register to a warning that names them and says why', function () {
  const hd = loadGas({ files: ['Config.gs', 'Util.gs', 'Data.gs', 'SystemHealth.gs'] });
  const dqeHead = new Array(37).fill('h');
  const dqeRow = function (m, d) { const r = new Array(37).fill(''); r[1] = new Date(2026, m - 1, d, 12); r[2] = 'Anna'; return r; };
  function rowsFor(ledgerRows, dqeRows, rules) {
    const ss = makeFakeSpreadsheet({ sheets: { 'Build Ledger': [LEDGER_HEAD].concat(ledgerRows),
      'DQE Historical Data': [dqeHead].concat(dqeRows) } });
    const out = [];
    const saved = hd.ctx.IMPORT_RULE_CHANGES_;
    hd.state.spreadsheet = ss;
    hd.ctx.openSpreadsheet_ = function () { return ss; };
    if (rules) hd.ctx.IMPORT_RULE_CHANGES_ = rules;
    try {
      hd.inExecution(function () {
        hd.ctx.healthRuleRegisterRow_(function (section, key, label, status, value, hint) {
          out.push({ key: key, status: status, value: value, hint: hint || '' });
        });
      });
    } finally { hd.ctx.IMPORT_RULE_CHANGES_ = saved; }
    return out[0];
  }
  const ledger = [['2026-12-01', 'DQE', '2026-12-02T08:00:00.000Z', CUR, '40', ''],
    ['2026-12-03', 'DQE', '2026-12-04T08:00:00.000Z', CUR, '40', '']];
  const clean = rowsFor(ledger, [dqeRow(11, 30), dqeRow(12, 1), dqeRow(12, 3)]);
  assert.equal(clean.status, 'ok', 'every DQE date since the ledger began is recorded');
  assert.doesNotMatch(clean.value, /no ledger row/);

  const gap = rowsFor(ledger, [dqeRow(11, 30), dqeRow(12, 1), dqeRow(12, 3), dqeRow(12, 4), dqeRow(12, 4)]);
  assert.equal(gap.status, 'warn');
  assert.match(gap.value, new RegExp('all on the current rules \\(v' + CUR + '\\); 1 DQE date\\(s\\) with no ledger row -- 2026-12-04$'));
  assert.match(gap.hint, /after the ledger began \(2026-12-02\)/);
  assert.match(gap.hint, /re-import each to record it \(#56\)/);

  // Beside dates on an older rule, both are listed.
  const onV1 = ledger.map(function (r) { const c = r.slice(); c[3] = '1'; return c; });   // built before XX-1
  const both = rowsFor(onV1, [dqeRow(12, 1), dqeRow(12, 3), dqeRow(12, 4)], RULES_V2);
  assert.equal(both.status, 'warn');
  assert.match(both.value, /XX-1: 2 date\(s\)/);
  assert.match(both.value, /1 DQE date\(s\) with no ledger row -- 2026-12-04/);

  // Without the DQE reader in scope (this file's selective load) the row says nothing either way.
  const noReader = healthRows(makeFakeSpreadsheet({ sheets: { 'Build Ledger': [LEDGER_HEAD].concat(ledger),
    'DQE Historical Data': [dqeHead, dqeRow(12, 4)] } }))[0];
  assert.equal(noReader.status, 'ok');
});

// ── the pin: one version, one list ─────────────────────────────────────────
test('ST3 pin: the build\'s rules version equals the newest rule the dashboard lists; the list is contiguous from 1', function () {
  const src = fs.readFileSync(path.join(ROOT, 'cdr-import', 'buildDQEHistoricalData.js'), 'utf8');
  const ver = Number((src.match(/var BUILD_LEDGER_RULES_VERSION_ = (\d+);/) || [])[1]);
  assert.ok(ver >= 1, 'BUILD_LEDGER_RULES_VERSION_ found');
  const rules = plain(hs.ctx.IMPORT_RULE_CHANGES_);
  assert.deepEqual(rules.map(function (r) { return r.version; }),
    rules.map(function (r, i) { return i + 1; }), 'versions run 1, 2, 3 ... in order');
  assert.equal(rules[rules.length - 1].version, ver,
    'a new non-retroactive rule bumps BUILD_LEDGER_RULES_VERSION_ AND adds an IMPORT_RULE_CHANGES_ entry');
  const outputs = plain(hb.ctx.BUILD_LEDGER_OUTPUTS_);
  rules.forEach(function (r) {
    assert.ok(r.outputs.length && r.outputs.every(function (o) { return outputs.indexOf(o) !== -1; }),
      r.id + ' names only outputs the ledger records');
  });
  assert.equal(hs.ctx.HEALTH_BUILD_LEDGER_SHEET_, hb.ctx.BUILD_LEDGER_SHEET_, 'one tab name on both sides');
});


// ── FO-261-12: the ledger also covers CDR / QCD / CSR and the per-call Direct list ──
const hi = loadGas({ project: 'cdr-import', files: ['autoImport.js', 'buildDQEHistoricalData.js'] });
function withLedgerSpy(ctx, fn) {
  const calls = [];
  const saved = ctx.recordBuildLedger_;
  ctx.recordBuildLedger_ = function (ss, iso, out, rows) { calls.push([iso, out, rows]); return true; };
  try { fn(); } finally { ctx.recordBuildLedger_ = saved; }
  return plain(calls);
}

test('FO-261-12 daily path: a QCD write records the date, an empty CSR rebuild records nothing', function () {
  const mkHist = function () { return { getLastRow: () => 1, getRange: () => ({ setValues() {} }) }; };
  const sheets = { 'QCD Historical Data': mkHist(), 'CSR Transfer Historical Data': mkHist(), 'Pipeline Health': { appendRow() {} } };
  const fakeSS = { getSheetByName: (n) => sheets[n] || null };
  const results = {
    qcdData: { output: [[5, 4, 1, '0:00:10', '0:00:05']], labels: [['A_Q_X', 'DeptX']] },
    csrData: { agents: [], totalCalls: [], queues: [] },
  };
  const savedNeon = { w: hi.ctx.writeQCDRowsToNeon, n: hi.ctx.notifyNeonWriteFailure };
  hi.ctx.writeQCDRowsToNeon = (rows) => ({ inserted: rows.length });   // the mirror is not under test
  hi.ctx.notifyNeonWriteFailure = function () {};
  let calls;
  try {
    calls = withLedgerSpy(hi.ctx, function () {
      hi.call('processIntegratedHistory', fakeSS, null, results, new Date(2026, 6, 14), true, true, false, false, true, null, false, {});
    });
  } finally { hi.ctx.writeQCDRowsToNeon = savedNeon.w; hi.ctx.notifyNeonWriteFailure = savedNeon.n; }
  assert.deepEqual(calls, [['2026-07-14', 'QCD', 1]]);
});

test('FO-261-12 bulk batch archive: one ledger row per date per sheet it actually wrote (never a deduped date)', function () {
  const pend = function (date, type, fill) {
    const r = new Array(34).fill('');
    r[0] = date; r[1] = type; r[2] = 'Dept'; r[3] = 'Sep-2026'; r[4] = 'W1';
    Object.keys(fill || {}).forEach(function (k) { r[+k] = fill[k]; });
    return r;
  };
  const header = (n) => [new Array(n).fill('h')];
  hi.state.props = { TARGET_SS_ID: 'fake' };
  hi.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'Pending Archive': [new Array(34).fill('h'),
      pend('2026-09-01', 'QCD', { 5: 'Total Calls', 6: 9, 7: 8, 8: 1 }),   // already archived -> dropped
      pend('2026-09-02', 'QCD', { 5: 'Total Calls', 6: 7, 7: 7, 8: 0 }),
      pend('2026-09-02', 'CDR', { 5: 'Ann', 6: 3 }),
      pend('2026-09-02', 'CDR', { 5: 'Cy', 6: 1 }),
      pend('2026-09-03', 'CDR', { 5: 'Bo', 6: 2 })],
    'CDR Historical Data': header(26),
    'Q Path Historical Data': header(11),
    'QCD Historical Data': header(12).concat([['Sep-2026', 'W1', '9/1/2026', 'A_Q_X', 'Total Calls', 5, 5, 0, '0:00:10', '0:00:05', 0, '']]),
    'CSR Transfer Historical Data': header(18),
  } });
  const saved = { cdr: hi.ctx.writeCDRRowsToNeon, qcd: hi.ctx.writeQCDRowsToNeon, audit: hi.ctx.appendToAuditLog, ui: hi.ctx.SpreadsheetApp.getUi };
  hi.ctx.writeCDRRowsToNeon = (rows) => ({ inserted: rows.length });
  hi.ctx.writeQCDRowsToNeon = (rows) => ({ inserted: rows.length });
  hi.ctx.appendToAuditLog = function () {};
  hi.ctx.SpreadsheetApp.getUi = () => ({ alert() {}, ButtonSet: { OK: 1 } });
  let calls;
  try {
    calls = withLedgerSpy(hi.ctx, function () { hi.call('processBatchArchive', true, true); });
  } finally {
    hi.ctx.writeCDRRowsToNeon = saved.cdr; hi.ctx.writeQCDRowsToNeon = saved.qcd; hi.ctx.appendToAuditLog = saved.audit;
    hi.ctx.SpreadsheetApp.getUi = saved.ui;
  }
  assert.deepEqual(calls, [['2026-09-02', 'CDR', 2], ['2026-09-03', 'CDR', 1], ['2026-09-02', 'QCD', 1]]);
});

test('FO-261-12 direct_calls: a committed per-call rebuild records DirectCalls for its date, a quiet day included', function () {
  const hw = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'directCallMetrics.js'] });
  const conn = { setAutoCommit() {}, commit() {}, rollback() {}, close() {},
    createStatement: () => ({ execute() { return true; }, close() {} }),
    prepareStatement: () => ({ setString() {}, execute() { return true; }, close() {}, addBatch() {}, executeBatch() { return []; } }) };
  hw.ctx.getReachableNeonConn_ = () => conn;
  hw.ctx.buildLedgerTargetSs_ = () => null;
  const calls = withLedgerSpy(hw.ctx, function () { hw.call('writeDirectCallRowsToNeon_', [], 'March 2026', '2026-03-09', []); });
  assert.deepEqual(calls, [['2026-03-09', 'DirectCalls', 0]]);
  const none = withLedgerSpy(hw.ctx, function () { hw.call('writeDirectCallRowsToNeon_', [], 'March 2026', '2026-03-09'); });
  assert.deepEqual(none, [], 'an older caller that does not pass events rebuilt no per-call list');
});
