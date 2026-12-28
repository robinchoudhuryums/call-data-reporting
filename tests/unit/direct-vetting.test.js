'use strict';

// DRL-1 (owner 2026-12-10): the Direct Calls release prep -- the release
// switch (DIRECT_VETTING_GATE_) and the vetting instrument
// (runDirectVettingCheck, DirectCallReport.gs). The verdict is a pure function
// of what the run read, so most of this suite drives dcVettingVerdict_
// directly; one test runs the editor entry end to end with the readers faked.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'NeonRead.gs', 'DirectCallReport.gs'],
});
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

const FIELDS = ['ibIntAnswered', 'ibIntMissedFree', 'ibIntMissedBusy', 'ibIntTalkSec',
  'ibExtAnswered', 'ibExtMissedFree', 'ibExtMissedBusy', 'ibExtTalkSec',
  'obIntTotal', 'obIntConnected', 'obIntTalkSec', 'obExtTotal', 'obExtConnected', 'obExtTalkSec'];
function row(date, agent, over) {
  const r = { date: date, dept: 'CSR', agent: agent };
  FIELDS.forEach(function (f) { r[f] = 0; });
  Object.assign(r, { ibIntAnswered: 2, ibIntTalkSec: 120, ibExtAnswered: 3, ibExtMissedFree: 1,
    ibExtMissedBusy: 1, ibExtTalkSec: 300, obIntTotal: 1, obIntConnected: 1, obIntTalkSec: 60,
    obExtTotal: 2, obExtConnected: 1, obExtTalkSec: 90 }, over || {});
  return r;
}
const ROWS = [row('2026-12-01', 'Anna'), row('2026-12-02', 'Anna'), row('2026-12-02', 'Bob', { ibExtAnswered: 5 })];

// The report payload the stored rows above should produce (sums of ROWS).
function reportFor(rows, over) {
  const s = function (f) { return rows.reduce(function (a, r) { return a + (Number(r[f]) || 0); }, 0); };
  const k = {
    ibAnswered: s('ibIntAnswered') + s('ibExtAnswered'),
    ibMissedFree: s('ibIntMissedFree') + s('ibExtMissedFree'),
    ibMissedBusy: s('ibIntMissedBusy') + s('ibExtMissedBusy'),
    ibTalkSec: s('ibIntTalkSec') + s('ibExtTalkSec'),
    split: {
      ibAnswered: { int: s('ibIntAnswered'), ext: s('ibExtAnswered') },
      ibMissedFree: { int: s('ibIntMissedFree'), ext: s('ibExtMissedFree') },
      ibMissedBusy: { int: s('ibIntMissedBusy'), ext: s('ibExtMissedBusy') },
      obTotal: { int: s('obIntTotal'), ext: s('obExtTotal') },
      obConnected: { int: s('obIntConnected'), ext: s('obExtConnected') },
    },
    via: {
      line: { answered: s('ibExtAnswered') - 1, missedFree: s('ibExtMissedFree'), missedBusy: 0 },
      main: { answered: 1, missedFree: 0, missedBusy: s('ibExtMissedBusy') },
      colleague: { answered: 0, missedFree: 0, missedBusy: 0 },
      unsplit: { answered: 0, missedFree: 0, missedBusy: 0 },
    },
  };
  return { kpis: Object.assign(k, over || {}), to: '2026-12-02' };
}
function input(over) {
  return Object.assign({
    label: '2026-12-01..2026-12-02 (all departments)',
    sheetRows: J(ROWS), neonRows: J(ROWS), recountRows: J(ROWS),
    perCallDates: { '2026-12-01': true, '2026-12-02': true },
    report: reportFor(ROWS), freeWithBusy: 0, busyNoWith: 0,
  }, over || {});
}
function verdict(over) { return J(h.call('dcVettingVerdict_', input(over))); }

test('DRL-1: every source agrees -> ok parity, with the totals in the line', function () {
  const v = verdict();
  assert.match(v.result, /^ok parity: 3 agent-days, sheet = Neon = per-call recount = report; answered 17, missed while free 3, missed while busy 3/);
  assert.deepEqual(v.legs, { sheetNeon: [], neonRecount: [], report: [], via: [] });
});

test('DRL-1: the sheet and Neon disagreeing on one figure is a MISMATCH that names the row and the figure', function () {
  const sheet = J(ROWS); sheet[1].ibExtMissedBusy = 2;
  const v = verdict({ sheetRows: sheet });
  assert.match(v.result, /^MISMATCH sheet vs Neon 1 .*do NOT release/);
  assert.deepEqual(v.legs.sheetNeon, ['2026-12-02 / CSR / Anna: ibExtMissedBusy sheet=2 neon=1']);
});

test('DRL-1: a row on one side only counts as zeros on the other', function () {
  const v = verdict({ sheetRows: J(ROWS).slice(0, 2) });
  assert.match(v.result, /^MISMATCH sheet vs Neon/);
  assert.ok(v.legs.sheetNeon.some(function (l) { return l.indexOf('2026-12-02 / CSR / Bob: ibExtAnswered sheet=0 neon=5') === 0; }));
});

test('DRL-1: the per-call recount must add up to the stored totals; a per-call rounding of talk is not a mismatch', function () {
  const re = J(ROWS); re[0].ibExtMissedFree = 0;
  assert.match(verdict({ recountRows: re }).result, /^MISMATCH Neon vs per-call recount 1/);
  const talk = J(ROWS); talk[0].ibExtTalkSec = 301;   // 3 answered calls: half a second each is allowed
  assert.match(verdict({ recountRows: talk }).result, /^ok parity/);
  const far = J(ROWS); far[0].ibExtTalkSec = 330;
  assert.match(verdict({ recountRows: far }).result, /^MISMATCH Neon vs per-call recount/);
});

test('DRL-1: a date with calls but no per-call rows is INCONCLUSIVE, never a pass', function () {
  const v = verdict({ perCallDates: { '2026-12-01': true }, recountRows: J(ROWS).slice(0, 1) });
  assert.match(v.result, /^INCONCLUSIVE \(no per-call rows for 1 date\(s\) with calls: 2026-12-02/);
  assert.deepEqual(v.missingPerCall, ['2026-12-02']);
});

test('DRL-1: no calls at all is INCONCLUSIVE', function () {
  assert.match(verdict({ sheetRows: [], neonRows: [], recountRows: [], report: reportFor([]) }).result,
    /^INCONCLUSIVE \(no direct calls in range/);
});

test('DRL-1: the report path must equal the stored rows over the window it covered', function () {
  const bad = reportFor(ROWS); bad.kpis.ibMissedBusy += 1;
  assert.match(verdict({ report: bad }).result, /^MISMATCH report vs stored 1/);
  // A report clamped to the last date with data is compared over that window only.
  const clamped = reportFor(ROWS.slice(0, 1)); clamped.to = '2026-12-01';
  assert.match(verdict({ report: clamped }).result, /^ok parity/);
});

test('DRL-1: the their-line / main-line split must add up to the outside calls; an unreadable split is INCONCLUSIVE', function () {
  const bad = reportFor(ROWS); bad.kpis.via.unsplit.answered = 1;
  const v = verdict({ report: bad });
  assert.match(v.result, /^MISMATCH split vs outside calls 1/);
  assert.match(v.legs.via[0], /^split answered 12 vs outside answered 11$/);
  const none = reportFor(ROWS); none.kpis.via = null;
  assert.match(verdict({ report: none }).result, /^INCONCLUSIVE \(the their-line \/ main-line split could not be read/);
});

test('DRL-1: a ring counted missed while FREE that names a busy call is a MISMATCH; a busy ring with no name is only a note', function () {
  assert.match(verdict({ freeWithBusy: 2 }).result, /^MISMATCH Neon vs per-call recount 1/);
  assert.match(verdict({ busyNoWith: 4 }).result, /^ok parity/);
});

// ── the editor entry, end to end with the readers faked ──────────────────────
function installAdmin() {
  h.state.userEmail = 'admin@x.com';
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101', 'Bob, 102'], Sales: ['Carl, 201'] }),
      'Access Control': [['Email', 'Department', 'Notes'], ['manager@x.com', 'CSR', '']],
    },
  });
  if (h.state.cache && h.state.cache.clear) h.state.cache.clear();
}
function perCallConn(perCall, samples) {
  const conn = {
    sql: [],
    createStatement: function () {
      return {
        setQueryTimeout: queryTimeout(),
        executeQuery: function (sql) {
          conn.sql.push(sql);
          const body = sql.indexOf("'busy', (SELECT") !== -1 ? samples : perCall;
          let done = false;
          return { next: function () { if (done) return false; done = true; return true; },
                   getString: function () { return JSON.stringify(body); }, close: function () {} };
        },
        close: function () {},
      };
    },
    close: function () {},
  };
  return conn;
}
function snake(r) {
  const o = { date: r.date, dept: r.dept, agent: r.agent };
  FIELDS.forEach(function (f) { o[f.replace(/([A-Z])/g, '_$1').toLowerCase()] = r[f]; });
  return o;
}

test('DRL-1: runDirectVettingCheck end to end -- ok parity is recorded for Release readiness and the window props clear', function () {
  installAdmin();
  h.state.props.DIRECT_VETTING_FROM = '2026-12-01';
  h.state.props.DIRECT_VETTING_TO = '2026-12-02';
  const saved = { s: h.ctx.directCallSheetRows_, n: h.ctx.dcNeonHistoryRows_, r: h.ctx.computeDirectCallReport_, c: h.ctx.getDashboardNeonConn_ };
  const conn = perCallConn(
    { rows: ROWS.map(snake), dates: ['2026-12-01', '2026-12-02'], freeWithBusy: 0, busyNoWith: 1 },
    { busy: [{ date: '2026-12-02', id: 'C1', agent: 'Anna', dept: 'CSR', side: 'ext', start: '09:00:00', ring: 12, talk: 0, busy_with: 'Bob' }],
      free: [], answered: [] });
  let reportScope = null;
  try {
    h.ctx.directCallSheetRows_ = function () { return { rows: J(ROWS), coverageStart: '2026-11-01', maxDate: '2026-12-02', present: {} }; };
    h.ctx.dcNeonHistoryRows_ = function () { return J(ROWS); };
    h.ctx.computeDirectCallReport_ = function (scope) {
      reportScope = scope;
      const r = reportFor(ROWS);
      return { meta: { available: true, to: '2026-12-02' }, kpis: r.kpis };
    };
    h.ctx.getDashboardNeonConn_ = function () { return conn; };
    const out = J(h.call('runDirectVettingCheck'));
    assert.match(out.result, /^ok parity/);
    assert.equal(reportScope.companyView, true);
    assert.match(h.state.props.DIRECT_VETTING_LAST_RESULT, /^ok parity/);
    assert.ok(h.state.props.DIRECT_VETTING_LAST);
    assert.equal(h.state.props.DIRECT_VETTING_FROM, undefined, 'a clean run clears its window');
    // The per-call read never selects a caller's number or hash.
    conn.sql.forEach(function (s) { assert.ok(!/other_hash|caller_hash/.test(s), s); });
  } finally {
    h.ctx.directCallSheetRows_ = saved.s; h.ctx.dcNeonHistoryRows_ = saved.n;
    h.ctx.computeDirectCallReport_ = saved.r; h.ctx.getDashboardNeonConn_ = saved.c;
  }
});

test('DRL-1: a report served from the sheet copy FAILS the run and keeps the window', function () {
  installAdmin();
  h.state.props.DIRECT_VETTING_FROM = '2026-12-01';
  h.state.props.DIRECT_VETTING_TO = '2026-12-02';
  const saved = { s: h.ctx.directCallSheetRows_, n: h.ctx.dcNeonHistoryRows_, r: h.ctx.computeDirectCallReport_ };
  try {
    h.ctx.directCallSheetRows_ = function () { return { rows: J(ROWS) }; };
    h.ctx.dcNeonHistoryRows_ = function () { return J(ROWS); };
    h.ctx.computeDirectCallReport_ = function () { return { meta: { available: true, fallbackSource: 'sheet' }, kpis: {} }; };
    const out = J(h.call('runDirectVettingCheck'));
    assert.match(out.result, /^FAILED \(the report was served from the sheet copy/);
    assert.match(h.state.props.DIRECT_VETTING_LAST_RESULT, /^FAILED/);
    assert.equal(h.state.props.DIRECT_VETTING_FROM, '2026-12-01');
  } finally {
    h.ctx.directCallSheetRows_ = saved.s; h.ctx.dcNeonHistoryRows_ = saved.n; h.ctx.computeDirectCallReport_ = saved.r;
  }
});

test('DRL-1: the check is admin-only and records nothing for a refused caller', function () {
  installAdmin();
  h.state.userEmail = 'manager@x.com';
  assert.throws(function () { h.call('runDirectVettingCheck'); }, /admin/i);
  assert.equal(h.state.props.DIRECT_VETTING_LAST, undefined);
  const src = fs.readFileSync(path.join(__dirname, '../../apps-script/department-dashboard/DirectCallReport.gs'), 'utf8');
  const body = src.slice(src.indexOf('function directVettingCheckRun_('), src.indexOf('function directVettingCheckRun_(') + 9000);
  assert.ok(!/setValue|appendRow|\.put\(|sendAppEmail_|INSERT|UPDATE |DELETE /.test(body), 'read-only');
});

// ── the release switch ──────────────────────────────────────────────────────
test('DRL-1: the switch is RELEASED -- a manager is pinned to their own department; held again, refused', function () {
  installAdmin();
  h.state.userEmail = 'manager@x.com';
  const REQ = { from: '2026-06-01', to: '2026-06-07', department: 'Sales' };
  assert.equal(h.ctx.DIRECT_VETTING_GATE_, false, 'released 2026-12-14 on a clean ok parity (Operator State #98)');
  try {
    assert.throws(function () { h.call('getDirectCallReport', REQ); }, /Not authorized for this department/);
    h.ctx.getDashboardNeonConn_ = function () { return null; };   // unavailable is fine: the gate is what is tested
    const out = J(h.call('getDirectCallReport', { from: '2026-06-01', to: '2026-06-07' }));
    assert.equal(out.meta.department, 'CSR');
    // The switch still works if the data has to be pulled back.
    h.ctx.DIRECT_VETTING_GATE_ = true;
    assert.throws(function () { h.call('getDirectCallReport', REQ); }, /admin-only while it is being vetted/);
  } finally {
    h.ctx.DIRECT_VETTING_GATE_ = false;
    delete h.ctx.getDashboardNeonConn_;
  }
});
