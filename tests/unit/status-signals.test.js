'use strict';

// Cycle 262 Batch 6 -- status signals that read fine when something was not
// (SIG-1..9; scan F44, F6, F48, F58, F59, F17, F18, F57, F47).
//
//   SIG-1  one Skip Date is a Date cell, and the dept was alerted that day
//   SIG-2  the backup scrub (neon-backup.test.js)
//   SIG-3  the outbound vetting check's false MISMATCH (+ outbound-report.test.js)
//   SIG-4  the smoke check passed a budget-stopped all-dept report
//   SIG-5  the silence watchdog's unread day (dqe-silence-watch.test.js)
//   SIG-6  a dept below threshold with nobody to email, under an `ok` run
//   SIG-7  an unassessed alert reason counted as checked
//   SIG-8  a per-call read that timed out: recorded, and captioned as what it was
//   SIG-9  the Health sheets row checks every setup() sheet

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid, dqeSheet } = require('../harness/fixtures');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const src = function (f) { return fs.readFileSync(path.join(DASH, f), 'utf8'); };
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

// ── SIG-1 (F44) ──────────────────────────────────────────────────────────

const al = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'DeptConfig.gs', 'Data.gs', 'Alerts.gs', 'Setup.gs', 'SystemHealth.gs'],
  capture: ['SHEETS', 'ALERT_CONFIG_HEADERS'],
});
function installAlerts(rows, tz) {
  al.state.userEmail = 'admin@x.com';
  al.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  al.state.spreadsheet = makeFakeSpreadsheet({ timeZone: tz || 'America/Mexico_City', sheets: {
    'DO NOT EDIT!': rosterGrid({ CSR: ['Ann, 1'], Sales: ['Sam, 2'] }), 'DQE Historical Data': dqeSheet([]),
    'Alert Config': [al.consts.ALERT_CONFIG_HEADERS.slice()].concat(rows),
  } });
  al.state.cache.clear();
}

test('SIG-1: a skip date Sheets turned into a Date still skips that day -- in the SPREADSHEET timezone', function () {
  // Midnight Dec 25 in Mexico City, as Sheets hands the cell back.
  installAlerts([['CSR', 90, '', 'TRUE', '', new Date('2026-12-25T06:00:00Z')],
                 ['Sales', 90, '', 'TRUE', '', '2026-12-24..2026-12-26, 2027-01-01']]);
  const cfg = J(al.call('readAlertConfig_'));
  assert.equal(cfg[0].skipDatesRaw, '2026-12-25', 'was "Fri Dec 25 2026 00:00:00 GMT-0600 ..."');
  assert.deepEqual(cfg[0].skipDates, [{ from: '2026-12-25', to: '2026-12-25' }]);
  assert.equal(al.call('isDateInSkipRanges_', '2026-12-25', cfg[0].skipDates), true);
  assert.equal(cfg[1].skipDatesRaw, '2026-12-24..2026-12-26, 2027-01-01', 'text is passed through as typed');
  // The spreadsheet's zone decides the day, not the script's (Chicago): midnight in Tokyo is the day before here.
  installAlerts([['CSR', 90, '', 'TRUE', '', new Date('2026-12-24T15:00:00Z')]], 'Asia/Tokyo');
  assert.equal(J(al.call('readAlertConfig_'))[0].skipDatesRaw, '2026-12-25');
  // A date typed by hand in another format is the same Date cell; a raw serial reads too.
  assert.equal(al.call('alertSkipDatesCell_', 46381, 'America/Mexico_City'), '2026-12-25');
  assert.equal(al.call('alertSkipDatesCell_', '', null), '');
});

test('SIG-1: the run logs the skip, and the Neon backfill copies the ISO text', function () {
  installAlerts([['CSR', 90, '', 'TRUE', '', new Date('2026-12-25T06:00:00Z')]]);
  al.state.spreadsheet.insertSheet('Alert Log');
  const res = J(al.call('runAlertsCore_', '2026-12-25', false, 'daily-trigger'));
  assert.deepEqual([res[0].status, res[0].notes], ['skipped', 'Skip date match (2026-12-25) in Alert Config']);
  const saved = [];
  al.ctx.neonUpsertAlertConfigRow_ = function (r) { saved.push(J(r)); };
  assert.equal(al.call('backfillAlertConfigToNeon').upserted, 1);
  assert.equal(saved[0].skipDatesRaw, '2026-12-25');
});

test('SIG-1: saving pins the one cell to plain text BEFORE the value lands; no other row is reformatted', function () {
  installAlerts([['Sales', 90, '', 'TRUE', '', new Date('2026-12-25T06:00:00Z')]]);
  const sh = al.state.spreadsheet.getSheetByName('Alert Config');
  const order = [];
  const real = sh.getRange;
  sh.getRange = function (r, c, nr, nc) {
    const rg = real.apply(sh, arguments);
    const f = rg.setNumberFormat, v = rg.setValues;
    rg.setNumberFormat = function (x) { order.push(['fmt', r, c, nr, nc, x]); return f.call(rg, x); };
    rg.setValues = function (x) { order.push(['val', r]); return v.call(rg, x); };
    return rg;
  };
  al.call('saveAlertConfigRow', { department: 'CSR', threshold: 92, active: true, skipDates: '2026-12-25' });
  assert.deepEqual(order, [['fmt', 3, 6, 1, 1, '@'], ['val', 3]], 'a new row, written in place');
  assert.deepEqual(sh._data[2], ['CSR', '92', '', 'TRUE', '', '2026-12-25']);
  order.length = 0;
  al.call('saveAlertConfigRow', { department: 'Sales', threshold: 80, active: true, skipDates: '2027-01-01' });
  assert.deepEqual(order, [['fmt', 2, 6, 1, 1, '@'], ['val', 2]], 'an update');
  assert.equal(sh.getLastRow(), 3);
  // A full grid grows by the row it needs.
  installAlerts([['Sales', 90, '', 'TRUE', '', '']]);
  const full = al.state.spreadsheet.getSheetByName('Alert Config');
  const grown = [];
  full.getMaxRows = function () { return 2; };
  full.insertRowsAfter = function (at, n) { grown.push([at, n]); };
  al.call('saveAlertConfigRow', { department: 'CSR', threshold: 92, active: true, skipDates: '' });
  assert.deepEqual(grown, [[2, 1]], 'a getRange past the grid throws in Sheets');
  assert.equal(full.getLastRow(), 3);
  // setup() pins the column when it creates the sheet.
  assert.match(src('Setup.gs'), /\[SHEETS\.ALERT_CONFIG,\s+ALERT_CONFIG_HEADERS, \[6\]\]/);
});

// ── SIG-3 (F48) ──────────────────────────────────────────────────────────

const ob = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'DeptConfig.gs', 'CompanyOverview.gs', 'Data.gs', 'NeonRead.gs', 'NeonCoverage.gs',
          'QCDReport.gs', 'InboundReport.gs', 'OutboundReport.gs', 'DirectCallReport.gs', 'CallerLookup.gs', 'SystemHealth.gs'],
});
const pad = function (r, n) { const o = r.slice(); while (o.length < n) o.push(''); return o; };
function installCalls(opts) {
  opts = opts || {};
  ob.state.userEmail = 'admin@x.com';
  ob.state.props = Object.assign({ SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com', NEON_HOST: 'h', HMAC_SECRET: 's' }, opts.props || {});
  ob.state.spreadsheet = makeFakeSpreadsheet({ sheets: Object.assign({
    'DO NOT EDIT!': rosterGrid({ CSR: ['Ann, 1'] }), 'DQE Historical Data': dqeSheet([]),
    'Exception Days': [['Date', 'Departments', 'Reason', 'Active', 'Added By', 'Added At']].concat(opts.exc || []),
    'Inbound Calls': [pad(['h'], 24), pad(['2026-08-19', 'i1', '', 'hash', '', 'abandoned', 'queue', 'FALSE', '0', '30', 'A_Q_CSR'], 24)],
    'Outbound Calls': [pad(['h'], 12), pad(['2026-08-19', 'o1'], 12)],
  }, opts.sheets || {}) });
  ob.state.cache.clear();
}

test('SIG-3: both sides of the vetting parity leave out the same exception days', function () {
  installCalls({ exc: [['2026-08-12', '', '8x8 outage', 'TRUE', '', ''], ['2026-08-13', 'CSR', 'CSR phones', 'TRUE', '', '']] });
  const both = function (dept) {
    const scope = { from: '2026-08-06', to: '2026-08-19', dept: dept, companyView: !dept };
    const cb = ob.call('obCallbackEventsSql_', scope, dept ? ['a_q_csr'] : [], '2026-07-23', scope.from, scope.to, '2026-08-05').fields;
    const ib = ob.call('inboundExcSql_', scope.from, scope.to, dept || null);
    return ['2026-08-12', '2026-08-13'].map(function (d) { return [cb.indexOf("'" + d + "'") !== -1, ib.indexOf("'" + d + "'") !== -1]; });
  };
  assert.deepEqual(both(''), [[true, true], [false, false]], 'company view: the all-department day, on both');
  assert.deepEqual(both('CSR'), [[true, true], [true, true]], 'a department: its own day too, on both');
  const run = src('OutboundReport.gs');
  const body = run.slice(run.indexOf('function outboundVettingCheckRun_('), run.indexOf('// ── Leg B: per-sample'));
  assert.ok(!/EXCEPTION_INCLUDE_MEMO_/.test(body), 'the Inbound side is not switched to a different population');
});

// ── SIG-4 (F58) ──────────────────────────────────────────────────────────

test('SIG-4: a budget-stopped all-departments report FAILS the smoke check, with how far it got', function () {
  const sm = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'SmokeCheck.gs'] });
  sm.state.userEmail = 'admin@x.com';
  sm.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  sm.state.spreadsheet = makeFakeSpreadsheet({ sheets: {} });
  sm.ctx.getLatestDataDates = function () { return { qcd: '2026-12-22' }; };
  const check = function (payload) {
    sm.ctx.computeQcdAllDepartments_ = function () { return payload; };
    return J(sm.call('liveSmokeChecks_')).filter(function (c) { return c.name === 'qcd-alldept'; })[0];
  };
  const cut = check({ depts: [{}], grandTotals: { totalCalls: 9 }, meta: { partial: true, partialDeptsMapped: 13, partialBudgetMs: 90000 } });
  assert.equal(cut.ok, false, 'was PASS, and SMOKE_LAST_RESULT read ok 7/7');
  assert.match(cut.note, /^PARTIAL: the all-departments report for 2026-12-22 stopped at its time budget \(90 s\) after 1 of 13 department/);
  assert.match(check({ depts: [], meta: { partial: true } }).note, /^PARTIAL: /, 'never blamed on queue mappings');
  assert.equal(check({ depts: [{}, {}], grandTotals: { totalCalls: 9 }, meta: {} }).ok, true);
});

// ── SIG-6 / SIG-7 (F17, F18) ─────────────────────────────────────────────

test('SIG-6: a department below its threshold with nobody to email makes the run WARN, by name', function () {
  const out = function (rows, opts) { return al.call('alertsOutcomeString_', '2026-12-22', rows, opts); };
  const none = { department: 'PAK', status: 'no-recipients' }, sent = { department: 'CSR', status: 'sent' };
  const r = out([sent, none, { department: 'Denials', status: 'no-recipients' }]);
  assert.match(r, /^WARN 2026-12-22: 2 dept\(s\) below the threshold had NO ONE to email \(PAK, Denials\)/);
  assert.match(r, /3 dept\(s\) assessed, 1 fired \(2 no-recipients, 1 sent\)/);
  assert.equal(al.call('healthOutcomeIsBad_', r), true, 'the Health out-alerts row was green');
  assert.match(out([sent, none], { configFellBack: true }), /^WARN .*NO ONE to email \(PAK\).*rules were read from the Alert Config SHEET/);
  // What already led still leads, and the RUN-4 interim record keeps its own words.
  assert.match(out([none, { department: 'X', status: 'error' }]), /^FAILED-PARTIAL /);
  assert.match(out([none], { lateLatest: '2026-12-18' }), /^LATE /);
  assert.match(out([sent, none], { reasonsPending: true }), /^INCONCLUSIVE .*had not finished/);
  assert.match(out([sent, { department: 'Y', status: 'above-threshold' }]), /^ok /);
});

test('SIG-7: a reason that logged no-data is not counted as checked, and does not turn the run amber', function () {
  const dept = { department: 'CSR', status: 'above-threshold' };
  const nd = { department: 'CSR', reason: 'agent-low', status: 'no-data' };
  const quiet = { department: 'Sales', reason: 'agent-low', status: 'quiet' };
  const r = al.call('alertsOutcomeString_', '2026-12-22', [dept, nd, quiet]);
  assert.match(r, /^ok 2026-12-22: .*; reasons: 1 checked, 0 fired, 1 not assessed \(no agent data on a day in the window\)\. At /);
  assert.match(al.call('alertsOutcomeString_', '2026-12-22', [dept, quiet]), /; reasons: 1 checked, 0 fired\. At /);
  assert.match(al.call('alertsOutcomeString_', '2026-12-22', [dept, nd, { department: 'A', reason: 'callbacks', status: 'skipped', unevaluated: true }]),
    /^INCONCLUSIVE .*reasons: 0 checked, 0 fired, 1 not checked, 1 not assessed/);
});

// ── SIG-8 (F57) ──────────────────────────────────────────────────────────

const TIMEOUT = 'ERROR: canceling statement due to user request';
function badConn(msg) {
  const boom = function () { throw new Error(msg); };
  const st = { setQueryTimeout: queryTimeout(), setString: function () {}, executeQuery: boom, close: function () {} };
  return { createStatement: function () { return st; }, prepareStatement: function () { return st; }, close: function () {} };
}
const fails = function () { return JSON.parse(ob.state.props.NEON_PERCALL_READ_FAILS || '{}'); };

test('SIG-8: the failure kind -- a stopped statement is a timeout, anything else an error', function () {
  const k = function (m) { return ob.call('neonReadFailKind_', m); };
  [TIMEOUT, 'canceling statement due to statement timeout', 'Statement cancelled due to timeout or client request', 'Read timed out',
    'SQLSTATE 57014'].forEach(function (m) { assert.equal(k(new Error(m)), 'timeout', m); });
  ['relation "outbound_calls" does not exist', 'connection reset', ''].forEach(function (m) { assert.equal(k(new Error(m)), 'error', m); });
  assert.equal(k(null), 'error');
});

test('SIG-8: each outbound reader names a timeout on its payload and counts it; an unreachable Neon does neither', function () {
  const scope = { from: '2026-08-06', to: '2026-08-19', dept: 'CSR', companyView: false, scopeDepts: ['CSR'], user: { role: 'admin' } };
  const real = ob.ctx.getDashboardNeonConn_;
  try {
    installCalls();
    ob.ctx.getDashboardNeonConn_ = function () { return badConn(TIMEOUT); };
    const r1 = J(ob.call('computeOutboundReport_', scope)).meta, r2 = J(ob.call('computeDeptOutbound_', scope)).meta;
    const r3 = ob.call('obDirectSource_', scope, 0);
    [r1, r2, r3].forEach(function (m) { assert.deepEqual([m.fallbackSource, m.fallbackReason], ['sheet', 'timeout']); });
    let f = fails();
    assert.deepEqual(Object.keys(f).sort(), ['dept-outbound', 'direct-lines', 'outbound']);
    assert.deepEqual([f.outbound.timeouts, f.outbound.errors], [1, 0]);
    ob.call('computeOutboundReport_', scope);
    assert.equal(fails().outbound.timeouts, 2);
    assert.equal(ob.state.props.NEON_READ_LAST_ERROR, undefined, 'the DQE read-back signal stays DQE-only (NEO-3)');
    // No error text is stored: a database message can quote a statement that carries a caller hash.
    assert.ok(!/cancel/i.test(ob.state.props.NEON_PERCALL_READ_FAILS));

    installCalls();
    ob.ctx.getDashboardNeonConn_ = function () { return null; };
    const d = J(ob.call('computeOutboundReport_', scope)).meta;
    assert.deepEqual([d.fallbackSource, 'fallbackReason' in d], ['sheet', false]);
    assert.equal(ob.state.props.NEON_PERCALL_READ_FAILS, undefined, 'Health already reports a down connection');
  } finally { ob.ctx.getDashboardNeonConn_ = real; }
});

test('SIG-8: the heatmap, Direct report, Caller Lookup and both call-path arms do the same', function () {
  const real = ob.ctx.getDashboardNeonConn_;
  try {
    installCalls();
    ob.ctx.getDashboardNeonConn_ = function () { return badConn(TIMEOUT); };
    ob.call('getCallJourney', { callId: 'i1', date: '2026-08-19', department: 'CSR' });
    ob.call('getCallJourney', { callId: 'o1', date: '2026-08-19', department: 'CSR', kind: 'outbound' });
    ob.call('getInboundHeatmap', { department: 'CSR', from: '2026-08-06', to: '2026-08-19' });
    ob.call('getDirectCallReport', { department: 'CSR', from: '2026-08-06', to: '2026-08-19' });
    const cl = J(ob.call('getCallerLookup', { phone: '5551234567', from: '2026-08-06', to: '2026-08-19' }));
    assert.equal(cl.meta.fallbackReason, 'timeout');
    const f = fails();
    assert.deepEqual(Object.keys(f).sort(), ['caller-lookup', 'direct', 'heatmap', 'journey']);
    assert.equal(f.journey.timeouts, 2, 'inbound and outbound');
    // Every surface a reader records has a label on the Health page.
    const used = {};
    fs.readdirSync(DASH).filter(function (n) { return /\.gs$/.test(n); }).forEach(function (n) {
      (src(n).match(/perCallReadFailed_\('([a-z-]+)'/g) || []).forEach(function (m) { used[/'([a-z-]+)'/.exec(m)[1]] = true; });
    });
    assert.deepEqual(Object.keys(used).sort(), Object.keys(J(ob.ctx.PERCALL_READ_LABELS_)).sort());
  } finally { ob.ctx.getDashboardNeonConn_ = real; }
});

test('SIG-8: the Health verdict names the surfaces, and ages out after a day', function () {
  const now = Date.UTC(2026, 11, 28, 18), H = 3600 * 1000;
  const v = function (o) { return J(ob.call('perCallReadVerdict_', typeof o === 'string' ? o : JSON.stringify(o), now)); };
  assert.deepEqual([v('').status, v('{bad').status, v({}).value], ['ok', 'ok', 'no failed read on record in the last day']);
  const r = v({ outbound: { at: now - H, timeouts: 5, errors: 0 }, heatmap: { at: now - 2 * H, timeouts: 0, errors: 1 },
    journey: { at: now - 25 * H, timeouts: 9, errors: 0 } });
  assert.equal(r.status, 'warn');
  assert.equal(r.value, 'Outbound report / callbacks: 5 timed out (last Dec 28 11:00) · Abandon heatmap: 1 failed (last Dec 28 10:00)');
  assert.match(r.hint, /past the 30-second limit/);
  assert.ok(!/30-second/.test(v({ heatmap: { at: now - H, timeouts: 0, errors: 1 } }).hint), 'no timeout advice for a plain error');
  assert.match(src('SystemHealth.gs'), /perCallReadVerdict_\(props\.getProperty\(PERCALL_READ_FAILS_PROP_\), Date\.now\(\)\)/);
  // A new failure drops what has aged out and never throws on a broken store.
  installCalls({ props: { NEON_PERCALL_READ_FAILS: JSON.stringify({ journey: { at: 1, timeouts: 9, errors: 0 } }) } });
  ob.call('perCallReadFailed_', 'outbound', new Error('x'));
  assert.deepEqual(Object.keys(fails()), ['outbound']);
  ob.state.props.NEON_PERCALL_READ_FAILS = 'not json';
  assert.equal(ob.call('perCallReadFailed_', 'outbound', new Error('Read timed out')), 'timeout');
});

function clientFn(file, name) {
  const text = src(file), start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing');
  let depth = 0, i = text.indexOf('{', start);
  for (; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) break; }
  // eslint-disable-next-line no-new-func
  return new Function('return (' + text.slice(start, i + 1) + ');')();
}

test('SIG-8: the captions say what happened -- "unreachable" only when it was', function () {
  const why = clientFn('script-1-core.html', 'neonWhy_');
  assert.deepEqual([why({}), why({}, true), why(null)], ['Neon is unreachable', 'Neon was unreachable', 'Neon is unreachable']);
  assert.deepEqual([why({ fallbackReason: 'timeout' }), why({ fallbackReason: 'timeout' }, true)],
    ['Neon is taking too long to answer', 'Neon took too long to answer']);
  assert.equal(why({ fallbackReason: 'error' }, true), 'Neon could not complete the read');
  // The server's own sentence (the emailed report) agrees.
  [{}, { fallbackReason: 'timeout' }, { fallbackReason: 'error' }].forEach(function (m) {
    assert.equal(ob.call('perCallFallbackWhy_', m), why(m, true));
  });
  assert.match(J(ob.call('obEmailCaveats_', { meta: { fallbackSource: 'sheet', fallbackReason: 'timeout' } }))[0], /^Neon took too long to answer: these figures/);
  // No caption beside a fallbackSource states a reason of its own.
  ['script-3-overview.html', 'script-5-dept.html', 'script-8-insights.html', 'script-9-inbound-direct.html'].forEach(function (f) {
    const code = src(f).split('\n').filter(function (l) { return !/^\s*(\/\/|\*)/.test(l); }).join('\n');
    assert.ok(!/Neon (is|was) unreachable/.test(code), f);
  });
});

// ── SIG-9 (F47) ──────────────────────────────────────────────────────────

test('SIG-9: the Health row checks exactly the sheets setup() manages', function () {
  const specs = (src('Setup.gs').match(/^    \[SHEETS\.([A-Z_]+),/gm) || []).map(function (l) { return al.consts.SHEETS[/SHEETS\.([A-Z_]+)/.exec(l)[1]]; });
  assert.equal(specs.length, 15);
  const row = function (names) {
    const sheets = {};
    names.forEach(function (n) { sheets[n] = [['h']]; });
    al.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
    al.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
    const got = [];
    al.call('healthSetupSheetsRow_', function (s, key, label, status, value) { got.push([key, status, value]); });
    return got[0];
  };
  assert.deepEqual(row(specs), ['setup-sheets', 'ok', '15 present']);
  specs.forEach(function (n) {
    assert.deepEqual(row(specs.filter(function (x) { return x !== n; })), ['setup-sheets', 'warn', 'missing: ' + n]);
  });
});
