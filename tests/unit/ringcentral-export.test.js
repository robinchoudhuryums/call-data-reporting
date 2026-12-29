'use strict';

// RingCentral cutover, batch R1 (.cycle/blocks/262-cutover-plan.md):
//   G1a  a RingCentral call id is TEXT that can hold "e4"; the abandoned-id
//        readers must not take it for a coerced number
//   G1b  the raw export is filed per day as RC_Calls_<date>, as plain text,
//        and is never taken for a Call_Legs day (import, prune)
//   G1c  the export can be described without printing a caller's number, name
//        or call id
//   G1m  the API probe: same promise, no write, and no credential in its text

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const FILES = ['neonWrite.js', 'buildDQEHistoricalData.js', 'inboundCalls.js', 'transferFilter.js', 'NeonMirror.js',
  'autoImport.js', 'importBulkCSVsFromDrive.js', 'DeleteOldSheets.js', 'historyProbes.js',
  'ringCentralAdapter.js', 'ringCentralExport.js', 'ringCentralApi.js'];
const h = loadGas({ project: 'cdr-import', files: FILES });
h.ctx.console = { log: function () {}, warn: function () {}, error: function () {} };
const plain = (v) => JSON.parse(JSON.stringify(v));

const RC_ID = 's-a7860201b44e4z1a1a84e2e54zd186a930000';
const HEADER = ['From Name', 'From Number', 'To Name', 'To Number', 'Date-Time', 'Length', 'Direction',
  'Call Type', 'Call Response', 'Result', 'Ringing', 'IVR Prompt', 'Live Talk', 'Hold', 'Park', 'Transfer',
  'VM Greeting', 'VoiceMail', 'Setup', 'Forwarding', 'Origin', 'Call Id', 'Hop Id'];
const row = (o) => HEADER.map((k) => Object.assign({ 'Length': '00:00:00', 'Direction': 'Inbound', 'Origin': 'External', 'Hop Id': '0' }, o)[k] || '');
// A queue call: rung to one agent who misses it, answered by the second. Shape invented.
const queueCall = (id, at, caller, num) => [
  row({ 'From Name': caller, 'From Number': num, 'To Name': 'A_Q_CSR', 'To Number': '+1 (888) 5550100', 'Date-Time': at + ':00 AM',
    'Length': '00:01:30', 'Call Type': 'Inbound Queue', 'Call Response': 'Answered', 'Result': 'Completed', 'IVR Prompt': '00:00:10', 'Ringing': '00:00:20', 'Live Talk': '00:01:00', 'Call Id': id }),
  row({ 'From Name': caller, 'From Number': num, 'To Name': 'Ann Agent', 'To Number': '101', 'Date-Time': at + ':10 AM',
    'Length': '00:00:20', 'Call Response': 'Not Answered', 'Result': 'Answered Elsewhere', 'Ringing': '00:00:20', 'Call Id': id, 'Hop Id': '1' }),
];
const LOOK = {
  rosterRead: true, roster: { names: { 'Ann Agent': true, 'Old Timer': true, 'Bea (Bee) Bell': true }, extsOfName: { 'Ann Agent': ['101'], 'Bea (Bee) Bell': ['102'] } },
  canonical: (n) => (n === 'Bea Bell' ? 'Bea (Bee) Bell' : n),
  isQueue: (n) => /^A_Q_|^Backup CSR$/.test(n),
  onRoster: (n) => ['Ann Agent', 'Bea (Bee) Bell'].indexOf(n) !== -1,
};

// ---- G1a --------------------------------------------------------------------

test('G1a: a text call id holding "e4" is kept, alone and in a list, by all three copies', function () {
  const dash = loadGas({ files: ['Config.gs', 'Util.gs'] });
  const rep = loadGas({ project: 'cdr-report', files: ['neonbackfill.js'] });
  const copies = {
    'Util.gs': (v) => { const r = dash.call('classifyAbandonedCell_', v); return r.lost ? 'LOST' : r.value; },
    'NeonMirror.js': (v) => h.call('sanitizeAbandonedCellForNeon_', v),
    'neonbackfill.js': (v) => rep.call('sanitizeAbandonedCellForNeon_', v),
  };
  Object.keys(copies).forEach(function (name) {
    const f = copies[name], lost = name === 'Util.gs' ? 'LOST' : '#REBUILD';
    [RC_ID, RC_ID + ',' + RC_ID.replace('a786', 'b7e9'), 's-1.2e5', '1762242202191,' + RC_ID].forEach(function (v) {
      assert.equal(f(v), v, name + ' keeps ' + v);
    });
    // The 8x8 coercions it exists for are still caught.
    ['1.7622421978948E+24', '1.76224E24', '17,622,419,789,481.5', '1762242202191.5', '-1.2e+5', '17622419789481700000000000'].forEach(function (v) {
      assert.equal(f(v), lost, name + ' still reads ' + v + ' as lost');
    });
    assert.equal(f('1,762,242,202,191'), '1762242202191', name + ' still recovers a single id');
  });
});

// ---- G1b --------------------------------------------------------------------

const at = (s) => h.call('rcParseWallMs_', s);

test('G1b: an export is split by the day each call STARTED, rows unchanged, summary rows out', function () {
  const late = [
    row({ 'Date-Time': '12/28/2026 11:59:50 PM', 'Call Id': 'late', 'Hop Id': '0' }),
    row({ 'Date-Time': '12/29/2026 12:00:20 AM', 'Call Id': 'late', 'Hop Id': '1' }),
  ];
  const next = row({ 'Date-Time': '12/29/2026 9:00:00 AM', 'Call Id': 'next' });
  const grid = [['Call Records'], HEADER].concat(late, [next, row({ 'Call Id': 'Sum', 'Length': '01:00:00' }), []]);
  const p = plain(h.call('rcExportDays_', grid, at('12/30/2026 8:00:00 AM')));
  assert.deepEqual(p.days.map((d) => [d.iso, d.calls, d.rows.length]), [['2026-12-28', 1, 2], ['2026-12-29', 1, 1]],
    'a call past midnight stays whole, on its first day');
  assert.deepEqual(p.days[0].rows, late, 'no cell is altered');
  assert.equal(p.skipped, 1);
});

test('G1b: refuses an undatable row, a wrong time zone, a missing column, and a tab that is no export', function () {
  const ok = row({ 'Date-Time': '12/28/2026 9:00:00 AM', 'Call Id': 'a' });
  const now = at('12/28/2026 10:00:00 AM');
  assert.throws(() => h.call('rcExportDays_', [HEADER, ok, row({ 'Date-Time': '46384.5', 'Call Id': 'b' })], now), /1 row\(s\) have a Date-Time, duration or Hop Id that cannot be read \(sheet row 3\)/);
  // A duration Sheets turned into a clock time cannot be converted later.
  assert.throws(() => h.call('rcExportDays_', [HEADER, row({ 'Date-Time': '12/28/2026 9:00:00 AM', 'Call Id': 'd', 'Ringing': '12:00:20 AM' })], now), /cannot be read \(sheet row 2\)/);
  // Exported in Eastern: the newest call reads an hour ahead of Central.
  assert.throws(() => h.call('rcExportDays_', [HEADER, row({ 'Date-Time': '12/28/2026 10:58:00 AM', 'Call Id': 'c' })], now), /in the FUTURE by Central time/);
  assert.equal(h.call('rcExportDays_', [HEADER, ok], now).days.length, 1);
  assert.throws(() => h.call('rcExportDays_', [HEADER.filter((x) => x !== 'Origin'), ok], now), /missing column\(s\).*Origin/);
  assert.throws(() => h.call('rcExportDays_', [['Call ID', 'Leg ID', 'Start Time'], ['1', '1', 'x']], now), /not a RingCentral Call Records export/);
  assert.throws(() => h.call('rcExportDays_', [HEADER], now), /no calls/);
});

function withUi(ss, answers, fn) {
  const said = [], SA = h.ctx.SpreadsheetApp;
  const ui = {
    ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL' }, Button: { OK: 'OK', CANCEL: 'CANCEL' },
    alert: function () { said.push(Array.prototype.slice.call(arguments).join('\n')); return answers.length ? answers.shift() : 'OK'; },
  };
  h.ctx.SpreadsheetApp = Object.assign({}, SA, { getUi: () => ui, getActiveSpreadsheet: () => ss, flush: function () {} });
  const now = h.ctx.rcNowWallMs_;
  h.ctx.rcNowWallMs_ = () => at('12/29/2026 10:00:00 AM');
  try { fn(said); } finally { h.ctx.SpreadsheetApp = SA; h.ctx.rcNowWallMs_ = now; }
}

test('G1b: keeping an export writes plain-text RC_Calls tabs, leaves today out, never overwrites, never touches the source', function () {
  const grid = [HEADER].concat(queueCall('q1', '12/28/2026 9:00', 'Pat Caller', '+1 (770) 5550101'),
    [row({ 'Date-Time': '12/29/2026 9:00:00 AM', 'Call Id': 'today' })]);
  const ss = makeFakeSpreadsheet({ sheets: { 'export.csv': grid } });
  ss.getActiveSheet = () => ss.getSheetByName('export.csv');
  withUi(ss, ['CANCEL'], function (said) {
    assert.equal(h.call('keepRingCentralExport'), null);
    assert.match(said[0], /2026-12-28: 1 calls \(2 rows\), 09:00 to 09:00/);
    assert.match(said[0], /Today is left out/);
    assert.equal(ss.getSheetByName('RC_Calls_2026-12-28'), null, 'Cancel writes nothing');
  });
  withUi(ss, ['OK'], function () {
    const out = plain(h.call('keepRingCentralExport'));
    assert.deepEqual(out.map((d) => [d.iso, d.outcome]), [['2026-12-28', 'imported']]);
    const sh = ss.getSheetByName('RC_Calls_2026-12-28');
    assert.deepEqual(plain(sh._data.slice(0, 3)), plain(grid.slice(0, 3)));
    assert.ok(sh._numberFormats.some((f) => f.format === '@' || f.fmt === '@' || JSON.stringify(f).indexOf('"@"') !== -1), 'plain text');
    assert.equal(ss.getSheetByName('RC_Calls_2026-12-29'), null, 'an unfinished day is not kept');
    assert.equal(ss.getSheetByName('export.csv')._data.length, grid.length);
    assert.match(h.call('keepRingCentralExport')[0].outcome, /already exists with data/);
  });
});

test('G1b: a raw export is never taken for a Call_Legs day -- by name, by content, or by the prune', function () {
  assert.equal(/^Call_Legs_(\d{4}-\d{2}-\d{2})$/i.test(h.ctx.RC_RAW_TAB_PREFIX_ + '2026-12-28'), false);
  const ss = makeFakeSpreadsheet({ sheets: { 'RC_Calls_2020-01-02': [HEADER], 'Raw Data': [['x']] } });
  assert.equal(h.call('getLatestValidSheet', ss), null);
  // Imported by hand under a Call_Legs name: refused, even below the row floor.
  assert.throws(() => h.call('assertSourceLayout_', [HEADER].concat(queueCall('q1', '12/28/2026 9:00', 'Pat', '7705550101')), 'Call_Legs_2026-12-28'),
    /raw RingCentral export.*Nothing was deleted or written/);
  const SA = h.ctx.SpreadsheetApp;
  h.ctx.SpreadsheetApp = Object.assign({}, SA, { getActiveSpreadsheet: () => ss });
  try { h.call('deleteOldCDRSheets'); } finally { h.ctx.SpreadsheetApp = SA; }
  assert.ok(ss.getSheetByName('RC_Calls_2020-01-02'), 'an unconverted export never ages out');
});

// ---- G1c --------------------------------------------------------------------

test('G1c: shapes are grouped and counted, names checked, and nothing private is printed', function () {
  const grid = [HEADER].concat(
    queueCall(RC_ID, '12/28/2026 9:00', 'Pat Caller', '+1 (770) 5550101'),
    queueCall('q2', '12/28/2026 9:05', 'Sam Caller', '+1 (770) 5550102'),
    [row({ 'From Name': 'Ann Agent', 'From Number': '101', 'To Name': 'Lee Outside', 'To Number': '+1 (404) 5550103', 'Direction': 'Outbound',
      'Date-Time': '12/28/2026 9:09:00 AM', 'Length': '00:00:30', 'Call Response': 'Connected', 'Result': 'Completed', 'Live Talk': '00:00:20', 'Call Id': 'o1' }),
    row({ 'From Name': 'Pat Caller', 'From Number': '7705550101', 'To Name': 'Main Queue', 'To Number': '8885550100', 'Date-Time': '12/28/2026 9:20:00 AM', 'Call Id': 'x1' })]);
  const r = plain(h.call('rcDescribeExport_', grid, LOOK));
  assert.equal(r.calls, 4);
  assert.equal(r.shapes, 3, 'the two queue calls are one shape');
  assert.deepEqual(r.unknownNames, ['Main Queue']);
  assert.match(r.text, /#1 -- 2 call\(s\)\n {2}hop 0 Inbound\/External "Inbound Queue" from \[other name, full number\] to \[QUEUE, full number\] -> Answered \/ Completed/);
  assert.match(r.text, /hop 1 .*to \[STAFF, extension\] -> Not Answered \/ Answered Elsewhere \{Ringing\}/);
  assert.match(r.text, /example: hop 0 \+0s length 90s \(IVR Prompt 10, Ringing 20, Live Talk 60\) \| hop 1 \+10s length 20s/);
  assert.match(r.text, /Length = sum of its segments on 5 row\(s\), not on 1\./);
  assert.match(r.text, /QUEUE names recognized: A_Q_CSR/);
  ['Pat Caller', 'Sam Caller', 'Lee Outside', '5550101', '5550103', '5550100', RC_ID, 'q2'].forEach(function (s) {
    assert.equal(r.text.indexOf(s), -1, 'the report must not print ' + s);
  });
});

test('G1c: a roster that could not be read is said, and unreadable rows are counted, not dropped quietly', function () {
  const grid = [HEADER].concat(queueCall('q1', '12/28/2026 9:00', 'Pat', '7705550101'), [row({ 'Date-Time': 'junk', 'Call Id': 'z' })]);
  const r = h.call('rcDescribeExport_', grid, Object.assign({}, LOOK, { rosterRead: false, onRoster: () => false }));
  assert.match(r.text, /roster could not be read/);
  assert.match(r.text, /WARNING: 1 row\(s\) could not be read/);
});

test('rcSafeText_ masks phone numbers and long digit runs in provider text', function () {
  ['+1 (770) 555-0101', '7705550101', 'call 770.555.0101 now', 'ref 1762242202191'].forEach(function (s) {
    assert.doesNotMatch(h.call('rcSafeText_', s, 200), /\d{3}/, s);
  });
  assert.equal(h.call('rcSafeText_', 'Answered Elsewhere'), 'Answered Elsewhere');
});

// ---- G1m --------------------------------------------------------------------

const EXTS = [
  { id: 1, type: 'Department', status: 'Enabled', name: 'A_Q_CSR', extensionNumber: '900' },
  { id: 2, type: 'Department', status: 'Enabled', name: 'CSR Queue', extensionNumber: '901' },
  { id: 3, type: 'User', status: 'Enabled', name: 'Ann Agent', extensionNumber: '555' },
  { id: 4, type: 'User', status: 'Enabled', name: 'Bea Bell', extensionNumber: '102' },
  { id: 5, type: 'User', status: 'Enabled', name: 'New Person', extensionNumber: '103' },
  { id: 6, type: 'User', status: 'Disabled', name: 'Gone Person' },
  { id: 7, type: 'IvrMenu', status: 'Enabled', name: 'Main Menu' },
];
const OUTSIDE = { phoneNumber: '+17705550101', name: 'Pat Caller' };
const CALLS = [
  { id: 'c1', startTime: '2026-12-28T15:00:00.000Z', duration: 90, direction: 'Inbound', action: 'Phone Call', result: 'Accepted', telephonySessionId: RC_ID,
    from: OUTSIDE, to: { extensionId: '1', name: 'A_Q_CSR' }, legs: [
      { startTime: '2026-12-28T15:00:00.000Z', duration: 90, direction: 'Inbound', action: 'Phone Call', legType: 'Accept', result: 'Accepted', master: true, from: OUTSIDE, to: { extensionId: '1' } },
      { startTime: '2026-12-28T15:00:10.000Z', duration: 80, direction: 'Inbound', action: 'Phone Call', legType: 'Accept', result: 'Accepted', delegationType: 'QueueForwarding', from: OUTSIDE, to: { extensionId: '3' } }] },
  { id: 'c2', startTime: '2026-12-28T15:10:00.000Z', duration: 12, direction: 'Inbound', action: 'Phone Call', result: 'Abandoned', from: OUTSIDE, to: { extensionId: '1' },
    legs: [{ startTime: '2026-12-28T15:10:00.000Z', duration: 12, direction: 'Inbound', action: 'Phone Call', legType: 'Accept', result: 'Abandoned', master: true, from: OUTSIDE, to: { extensionId: '1' } }] },
];

test('G1m: names report -- queues, users, missing roster names and changed extensions', function () {
  const r = plain(h.call('rcApiNameReport_', EXTS, LOOK));
  assert.deepEqual(r.unknownQueues, ['CSR Queue']);
  assert.deepEqual(r.unknownUsers, ['New Person'], 'a disabled user and a paren variant are not flagged');
  assert.deepEqual(r.missingRoster, ['Old Timer']);
  assert.deepEqual(r.extDiffers, ['Ann Agent (now 555)']);
  assert.match(r.text, /3 users, 2 queues, 1 MENU/);
});

test('G1m: the call report answers the queue hang-up question and prints no caller', function () {
  const byId = {}; EXTS.forEach((x) => { byId[x.id] = x; });
  const r = h.call('rcApiCallReport_', CALLS, byId);
  assert.equal(r.queueCalls, 2);
  assert.equal(r.queueNoUser, 1);
  assert.match(r.text, /missed with NO user on any leg.*: 1 -- Abandoned 1/);
  assert.match(r.text, /leg Accept Inbound Phone Call from \[full number\] to \[USER\] -> Accepted QueueForwarding/);
  assert.match(r.text, /example: call 90s \| leg \+0s 90s \| leg \+10s 80s/);
  assert.doesNotMatch(r.text, /Pat Caller|5550101|s-a786/);
});

function withApi(routes, fn) {
  const seen = [], said = [], keep = { f: h.ctx.UrlFetchApp, s: h.ctx.hpSay_, l: h.ctx.rcLiveLookups_ };
  h.ctx.UrlFetchApp = { fetch: function (url, opts) {
    seen.push({ url: url, opts: opts });
    const key = Object.keys(routes).filter((k) => url.indexOf(k) !== -1)[0];
    let r = routes[key]; if (typeof r === 'function') r = r(url, seen);
    if (r instanceof Error) throw r;
    return { getResponseCode: () => r[0], getContentText: () => JSON.stringify(r[1]), getHeaders: () => r[2] || {} };
  } };
  h.ctx.hpSay_ = (t, x) => said.push(x);
  h.ctx.rcLiveLookups_ = () => LOOK;
  Object.assign(h.state.props, { RC_CLIENT_ID: 'cid', RC_CLIENT_SECRET: 'TOPSECRET', RC_JWT: ' JWTVALUE\n' });
  const before = JSON.stringify(h.state.props);
  try { fn(seen, said); assert.equal(JSON.stringify(h.state.props), before, 'the probe writes no property'); }
  finally {
    h.ctx.UrlFetchApp = keep.f; h.ctx.hpSay_ = keep.s; h.ctx.rcLiveLookups_ = keep.l;
    ['RC_CLIENT_ID', 'RC_CLIENT_SECRET', 'RC_JWT'].forEach((k) => { delete h.state.props[k]; });
  }
}
const OK = {
  '/oauth/token': [200, { access_token: 'TOKENVALUE', scope: 'ReadCallLog ReadAccounts' }], '/oauth/revoke': [200, {}],
  '/extension?': [200, { records: EXTS, paging: { totalPages: 1, totalElements: 7 } }],
  '/call-log?': (url) => (/&page=1$/.test(url) ? [200, { records: CALLS, paging: { page: 1, perPage: 2 } }] : [200, { records: [], paging: { page: 2, perPage: 2 } }]),
  '/aggregation/fetch': [403, { errorCode: 'CMN-401', message: 'needs [Analytics] for TOPSECRET' }],
};

test('G1m: a full run signs in with the JWT, reads a Central day, reports a refused permission, and signs out', function () {
  withApi(OK, function (seen, said) {
    const out = plain(h.call('probeRingCentralApi', '2026-12-28'));
    assert.deepEqual([out.signIn, out.extensions, out.callLog, out.analytics, out.queueNoUser], [true, true, true, false, 1]);
    assert.equal(seen[0].opts.payload.assertion, 'JWTVALUE', 'pasted whitespace is trimmed');
    assert.equal(seen[0].opts.headers.Authorization, 'Basic ' + Buffer.from('cid:TOPSECRET').toString('base64'));
    const log = seen.filter((c) => c.url.indexOf('/call-log?') !== -1);
    assert.equal(log.length, 2, 'pages until a short page');
    assert.match(log[0].url, /view=Detailed&type=Voice/);
    const span = Date.parse(decodeURIComponent(/dateTo=([^&]+)/.exec(log[0].url)[1])) - Date.parse(decodeURIComponent(/dateFrom=([^&]+)/.exec(log[0].url)[1]));
    assert.equal(span, 86400000);
    assert.match(seen[seen.length - 1].url, /oauth\/revoke$/);
    // Every request is a read: GETs, plus the token calls and the totals query.
    seen.filter((c) => c.opts.method !== 'get').forEach((c) => assert.match(c.url, /oauth\/(token|revoke)$|aggregation\/fetch/));
    assert.match(said[0], /TOTALS \(Analytics\): not readable -- HTTP 403 CMN-401/);
    assert.match(said[0], /VERDICT: names yes, call log yes, totals NO/);
    assert.doesNotMatch(said[0], /TOPSECRET|JWTVALUE|TOKENVALUE|Pat Caller|5550101/);
  });
});

test('G1m: missing credentials, a refused sign-in, a throttle and a dropped connection are each said plainly', function () {
  withApi(OK, function (seen, said) {
    delete h.state.props.RC_JWT;
    assert.equal(h.call('probeRingCentralApi', '2026-12-28'), null);
    assert.match(said[0], /RC_JWT/); assert.equal(seen.length, 0);
    h.state.props.RC_JWT = ' JWTVALUE\n';
  });
  withApi(Object.assign({}, OK, { '/oauth/token': [400, { error: 'invalid_grant', error_description: 'bad JWTVALUE' }] }), function (seen, said) {
    assert.equal(h.call('probeRingCentralApi', '2026-12-28').signIn, false);
    assert.match(said[0], /SIGN-IN FAILED: HTTP 400 invalid_grant: bad \[secret\]/);
  });
  let hits = 0;
  withApi(Object.assign({}, OK, { '/call-log?': function () { hits++; return hits === 1 ? [429, {}, { 'Retry-After': '5' }] : [200, { records: CALLS.slice(0, 1), paging: { totalPages: 1 } }]; },
    '/extension?': new Error('Address unavailable TOKENVALUE') }), function (seen, said) {
    const out = h.call('probeRingCentralApi', '2026-12-28');
    assert.equal(hits, 2, 'waits once, then retries');
    assert.equal(out.callLog, true);
    assert.match(said[0], /NAMES: not readable -- Address unavailable \[secret\]/);
    assert.match(said[0], /kinds are unknown below/);
  });
  // A log longer than the page cap says it was read in part.
  withApi(Object.assign({}, OK, { '/call-log?': [200, { records: CALLS, paging: { totalPages: 9, totalElements: 18 } }] }), function (seen, said) {
    h.call('probeRingCentralApi', '2026-12-28');
    assert.match(said[0], /ONLY PART OF THE DAY was read \(of 18 calls\)/);
  });
});

// ---- Sister company, fax calls, users not switched on, and the test-call finder ----

const XT = [
  { id: 1, type: 'Department', status: 'Enabled', name: 'A_Q_CSR' }, { id: 3, type: 'User', status: 'Enabled', name: 'Ann Agent' },
  { id: 4, type: 'User', status: 'NotActivated', name: 'Bea Bell' }, { id: 7, type: 'IvrMenu', status: 'Enabled', name: 'Main Menu' },
  { id: 8, type: 'Department', status: 'Enabled', name: 'UDC_A_Q_Main' }, { id: 9, type: 'User', status: 'NotActivated', name: 'Typo Persn' },
];
const XBY = {}; XT.forEach((x) => { XBY[x.id] = x; });
const T0 = '2026-12-22T16:05:00.000Z';   // 10:05 Central
const US = { phoneNumber: '+18885550100' };
const lg = (legType, ext, result, o) => Object.assign({ startTime: T0, duration: 5, direction: 'Outbound', action: 'VoIP Call', legType: legType, result: result, extension: { id: ext }, from: { extensionId: String(ext) } }, o);
const inb = (result, legs, o) => Object.assign({ startTime: T0, duration: 30, direction: 'Inbound', action: 'Phone Call', result: result, from: OUTSIDE, to: US,
  legs: [{ startTime: T0, duration: 30, direction: 'Inbound', action: 'Phone Call', legType: 'Accept', result: result, master: true, from: OUTSIDE, to: US }].concat(legs || []) }, o);
const q = (ext, result) => ({ startTime: T0, duration: 9, direction: 'Inbound', action: 'Phone Call', legType: 'Accept', result: result, extension: { id: ext }, from: OUTSIDE, to: { extensionId: String(ext) } });
const facts = (c) => plain(h.call('rcApiCallFacts_', c, XBY));
const found = (calls) => { const r = h.call('rcApiScenarioReport_', calls, XBY, () => '2026-12-22 10:05'); return { r: r, on: r.text.split('\n').filter((x) => /^FOUND/.test(x)).map((x) => x.slice(9).split(':')[0]) }; };

test('G1m: users not switched on yet are counted and their names checked; a disabled one is only counted', function () {
  const r = plain(h.call('rcApiNameReport_', XT.concat([{ id: 10, type: 'User', status: 'Disabled', name: 'Gone Person' }]), LOOK));
  assert.deepEqual(r.userStatus, { Enabled: 1, NotActivated: 2, Disabled: 1 });
  assert.deepEqual(r.unknownUsers, ['Typo Persn']);
  assert.deepEqual(r.missingRoster, ['Old Timer'], 'a user waiting to be switched on is not "missing"');
  assert.match(r.text, /Users by status: Disabled 1, Enabled 1, NotActivated 2/);
});

test('G1m: a sister-company call is left out by RingCentral\'s own name, never by the caller\'s', function () {
  const sister = inb('Missed', [q(8, 'Missed')]);
  const named = inb('Missed', [q(1, 'Missed')], { from: { phoneNumber: '+17705550101', name: 'UDC Clinic' } });
  assert.equal(facts(sister).sister, true); assert.equal(facts(named).sister, false);
  const r = h.call('rcApiCallReport_', [sister, named], XBY);
  assert.equal(r.calls, 1);
  assert.match(r.text, /Sister-company calls left out.*: 1\./);
  assert.doesNotMatch(r.text, /UDC Clinic|5550/);
});

test('G1m: fax calls are counted by caller without a number, and are not queue hang-ups; nor is a call that ended in the menu', function () {
  const f = (n) => inb('Fax Receipt Error', [q(1, 'Accepted')], { from: { phoneNumber: n } });
  const r = h.call('rcApiCallReport_', [f('+17705550101'), f('+17705550101'), f('+17705550102'), inb('Accepted', [q(1, 'Missed'), q(7, 'Accepted')]), inb('Missed', [q(1, 'Missed')])], XBY);
  assert.match(r.text, /Fax calls: 3, from 2 different caller\(s\) \(the busiest made 2\), to 1 different number\(s\) \(the busiest got 3\)/);
  assert.equal(r.queueNoUser, 1);
  assert.doesNotMatch(r.text, /5550/);
});

test('G1m: each staged call is found, and only by the call that shows it', function () {
  const off = lg('PstnToSip', 3, 'IP Phone Offline');
  const cases = [
    [inb('Accepted', [q(1, 'Accepted'), lg('PstnToSip', 4, 'No Answer'), lg('PstnToSip', 3, 'Call connected')]), ['One person\'s phone rang, another person answered', 'Answered on a RingCentral phone or app (not forwarded)']],
    [inb('Accepted', [q(1, 'Accepted'), off, lg('FindMe', 3, 'Call connected')]), ['Answered on a forwarded outside number']],
    [inb('Missed', [q(1, 'Missed'), lg('PstnToSip', 3, 'Stopped'), off]), ['Hung up in a queue while a phone rang']],
    [inb('Missed', [q(1, 'Missed')]), ['Hung up in a queue before any phone rang']],
    [inb('Missed', [q(1, 'Missed'), off]), []],                      // no ring, but a person was tried: neither
    [inb('Missed'), []],
    [inb('Accepted', [], { transferTarget: { telephonySessionId: RC_ID } }), ['Warm transfer']],
    [inb('Accepted', [{ legType: 'TransferCall', startTime: T0, result: 'Accepted' }]), ['Blind transfer']],
    [{ startTime: T0, direction: 'Outbound', result: 'Call connected', from: { extensionId: '3' }, to: OUTSIDE }, ['Outgoing call, answered']],
    [{ startTime: T0, direction: 'Outbound', result: 'No Answer', from: { extensionId: '3' }, to: OUTSIDE }, ['Outgoing call, not answered']],
    [{ startTime: T0, direction: 'Outbound', result: 'Call connected', from: { extensionId: '3' }, to: { extensionId: '4' } }, ['One user called another user']],
    [inb('Voicemail'), ['Direct call that went to voicemail']],
    [inb('Accepted', [q(7, 'Accepted')]), ['Phone menu used']],
    [inb('Fax Receipt Error', [q(7, 'Accepted')]), []],
    [inb('Missed', [q(8, 'Missed')]), []],
  ];
  cases.forEach((c, i) => assert.deepEqual(found([c[0]]).on, c[1], 'case ' + i));
  const all = found(cases.map((c) => c[0])).r;
  assert.deepEqual(plain(all.missing), []);
  assert.deepEqual([all.sister, all.fax, all.calls], [1, 1, 13]);
  assert.match(all.text, /FOUND    Warm transfer: 2026-12-22 \(1, first at 10:05\)/);
  assert.doesNotMatch(all.text, /5550|Pat Caller|s-a786|Ann Agent/);
});

test('G1m: the finder reads the whole range, says when it could not, signs out, and refuses without the extension list', function () {
  const exts = { '/extension?': [200, { records: XT, paging: { totalPages: 1 } }] };
  withApi(Object.assign({}, OK, exts, { '/call-log?': [200, { records: [inb('Missed', [q(1, 'Missed')])], paging: { totalPages: 1 } }] }), function (seen, said) {
    const r = h.call('findRingCentralTestCalls', 30);
    assert.equal(r.calls, 1);
    const log = seen.filter((c) => c.url.indexOf('/call-log?') !== -1)[0].url;
    const ms = (k) => Date.parse(decodeURIComponent(new RegExp(k + '=([^&]+)').exec(log)[1]));
    assert.equal(Math.round((ms('dateTo') - ms('dateFrom')) / 86400000), 31, 'today included');
    assert.match(said[0], /2026-12-22 \(1, first at 10:05\)/, 'dates and times are Central');
    assert.doesNotMatch(said[0], /ONLY PART/);
    assert.match(seen[seen.length - 1].url, /oauth\/revoke$/);
  });
  withApi(Object.assign({}, OK, exts, { '/call-log?': [200, { records: [], paging: { totalPages: 99 } }] }), function (seen, said) {
    h.call('findRingCentralTestCalls', 30);
    assert.match(said[0], /ONLY PART OF THIS RANGE was read, so MISSING may be wrong/);
  });
  withApi(Object.assign({}, OK, { '/extension?': [403, { errorCode: 'X', message: 'needs [ReadAccounts]' }] }), function (seen, said) {
    assert.equal(h.call('findRingCentralTestCalls', 30), null);
    assert.match(said[0], /extension list is not readable/);
    assert.match(seen[seen.length - 1].url, /oauth\/revoke$/);
    assert.equal(h.call('findRingCentralTestCalls', 90), null);
  });
});
