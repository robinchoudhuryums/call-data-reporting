'use strict';

// Transfer filter, Phase 0 (owner request 2026-10-05): the read-only shape
// probe in cdr-import/transferFilter.js, plus the concurrency helpers it shares
// with the inbound capture (icGroupLegsByRoot_ / icBusyIndexes_ /
// icConcurrentMatches_, extracted from buildInboundCallRecords_ so the probe
// links a transfer to its customer call by the capture's OWN rule).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadGas } = require('../harness/loadGas');

const h = loadGas({ project: 'cdr-import', files: ['buildDQEHistoricalData.js', 'inboundCalls.js', 'transferFilter.js'] });

// 44-wide Call_Legs row from named fields (indices per IC_COL) -- the
// inbound-calls.test.js builder.
function leg(o) {
  const r = new Array(44).fill('');
  r[0] = o.callId; r[1] = o.legId; r[2] = o.start; r[3] = o.connected || ''; r[4] = o.stop || '';
  r[5] = o.direction; r[6] = o.talk || '0:00:00'; r[7] = o.callTime || '0:00:00';
  r[8] = o.caller; r[9] = o.callerName || ''; r[10] = o.callee; r[11] = o.calleeName || '';
  r[14] = o.parent || 'N/A'; r[16] = o.dialIn || 'N/A';
  r[23] = o.missed || '-'; r[24] = o.abandoned || '-'; r[25] = o.answered || '-';
  r[36] = o.dept || 'N/A';
  return r;
}
const D = '06/04/2026 ';

// A customer call into A_Q_CSR (ext 103) answered by Raymond (ext 215),
// 10:00:05 - 10:05:00. The caller-ID name is customer data.
function customerAnsweredBy215(callId, phone) {
  return [
    leg({ callId, legId: 1, start: D + '09:59:50', stop: D + '10:00:05', direction: 'Incoming',
          caller: phone || '12145559999', callerName: 'WIRELESS CALLER', callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId, legId: 2, start: D + '10:00:05', connected: D + '10:00:05', stop: D + '10:05:00',
          direction: 'Incoming', talk: '0:04:55', caller: phone || '12145559999', callerName: 'WIRELESS CALLER',
          callee: '215', calleeName: 'Raymond (Ray) Mathews', answered: 'Answered', dept: 'CSR' }),
  ];
}

const ROSTER = h.call('tfRosterFromGrid_',
  ['CSR', 'Sales', 'FieldOps', '', 'Insurance block'],
  [
    ['Raymond (Ray) Mathews, 215', 'Sam Seller, 300', 'Marie (Muskaan) Jindal, 279', '', 'not a dept'],
    ['Dana Desk, 352',             'Pat (P) Lee, 301, 302', '', '', ''],
    ['',                           'Raymond (Ray) Mathews, 215', '', '', ''],
  ]);

function classify(rows, dept, queues) {
  return h.call('tfClassifyTransfers_', rows, { dept, queues, roster: ROSTER });
}

test('tfRosterFromGrid_: INV-03 cells, every extension, two rosters, stops at the first blank header', function () {
  assert.deepEqual(Array.from(ROSTER.depts), ['CSR', 'Sales', 'FieldOps']);
  assert.ok(ROSTER.byDept.Sales.exts['301'] && ROSTER.byDept.Sales.exts['302'], 'every digit-only token is an extension');
  assert.ok(ROSTER.byDept.Sales.names['Raymond (Ray) Mathews'] && ROSTER.byDept.CSR.names['Raymond (Ray) Mathews'],
    'an agent on two rosters is in both');
  assert.equal(ROSTER.nameOfExt['302'], 'Pat (P) Lee');
  assert.equal(ROSTER.byDept['Insurance block'], undefined, 'nothing past the blank header');
});

test('tfDeptQueuesFromConfig_: QCD Queues + both sides of each alias, that dept only', function () {
  const row = (d, q, a) => { const r = new Array(10).fill(''); r[0] = d; r[1] = q; r[5] = true; r[9] = a; return r; };
  const out = h.call('tfDeptQueuesFromConfig_', 'CSR', [
    row('CSR', 'A_Q_CustomerSuccess, A_Q_Intake', 'A_Q_CSR=A_Q_CustomerSuccess, Backup CSR, 103'),
    row('Sales', 'A_Q_Sales', ''),
  ]);
  assert.deepEqual(Array.from(out), ['A_Q_CustomerSuccess', 'A_Q_Intake', 'A_Q_CSR', 'Backup CSR'],
    'raw + canonical names, no extension, no duplicate, no other dept');
  assert.equal(h.call('tfDeptQueuesFromConfig_', 'Billing', []).length, 0);
});

test('icConcurrentMatches_: the +/-5 s slack is inclusive and the own group is excluded', function () {
  const busy = [{ root: 'A', ext: '215', startMs: 10000, endMs: 20000 }];
  assert.equal(h.call('icConcurrentMatches_', busy, '215', 5000, 'X').length, 1);
  assert.equal(h.call('icConcurrentMatches_', busy, '215', 25000, 'X').length, 1);
  assert.equal(h.call('icConcurrentMatches_', busy, '215', 4999, 'X').length, 0);
  assert.equal(h.call('icConcurrentMatches_', busy, '215', 15000, 'A').length, 0, 'never the event\'s own group');
  assert.equal(h.call('icConcurrentMatches_', busy, '216', 15000, 'X').length, 0);
});

test('QUEUE transfer: an employee on a customer call dials the dept queue -> linked to that call, answered', function () {
  const res = classify(customerAnsweredBy215('900001').concat([
    leg({ callId: '900100', legId: 1, start: D + '10:03:00', connected: D + '10:03:00', stop: D + '10:03:20',
          direction: 'Internal', caller: '215', callerName: 'Raymond Mathews', callee: '400', calleeName: 'A_Q_Sales' }),
    // The queue delivering it: caller = the queue ext. Not a direct transfer.
    leg({ callId: '900101', legId: 1, parent: '900100', start: D + '10:03:20', connected: D + '10:03:20',
          stop: D + '10:08:00', direction: 'Internal', talk: '0:04:40', caller: '400',
          callee: '300', calleeName: 'Sam Seller', answered: 'Answered' }),
  ]), 'Sales', ['A_Q_Sales']);
  assert.equal(res.queue.length, 1);
  const t = res.queue[0];
  assert.equal(t.root, '900100');
  assert.equal(t.caller.name, 'Raymond (Ray) Mathews', 'named from the roster by extension');
  assert.equal(t.caller.rostered, true);
  assert.equal(t.target, 'A_Q_Sales');
  assert.equal(t.link.kind, 'inbound');
  assert.equal(t.link.root, '900001');
  assert.equal(t.outcome.state, 'answered');
  assert.equal(t.outcome.by, 'Sam Seller');
  assert.equal(t.inWindow, true);
  assert.equal(res.direct.length, 0, 'the queue ringing Sam is the delivery, not a direct transfer');
});

test('QUEUE transfer with no customer call at that moment is listed, unlinked', function () {
  const res = classify([
    leg({ callId: '900200', legId: 1, start: D + '13:00:00', stop: D + '13:02:00', direction: 'Internal',
          caller: '279', callerName: 'Marie (Muskaan) Jindal', callee: '400', calleeName: 'A_Q_Sales',
          abandoned: 'Abandoned', missed: 'Missed' }),
  ], 'Sales', ['A_Q_Sales']);
  assert.equal(res.queue.length, 1);
  assert.equal(res.queue[0].link.kind, 'none');
  assert.equal(res.queue[0].outcome.state, 'abandoned');
});

test('a customer entering the queue, and a queue delivery carrying the CUSTOMER\'s name, are not transfers', function () {
  const res = classify(customerAnsweredBy215('900300').concat([
    leg({ callId: '900301', legId: 1, start: D + '11:00:00', stop: D + '11:00:30', direction: 'Incoming',
          caller: '19725550101', callerName: 'SMITH JOHN', callee: '400', calleeName: 'A_Q_Sales' }),
    // A_Q_CSR's ext (103, seen on the tab) delivering a call to a Sales-rostered
    // agent; CALLER NAME is the customer's caller ID.
    leg({ callId: '900302', legId: 1, parent: '900300', start: D + '10:00:04', direction: 'Internal',
          caller: '103', callerName: 'Rita Grant', callee: '215', calleeName: 'Raymond (Ray) Mathews', missed: 'Missed' }),
  ]), 'Sales', ['A_Q_Sales']);
  assert.equal(res.queue.length, 0);
  assert.equal(res.direct.length, 0);
});

test('DIRECT transfer: linked when placed during a customer call, unlinked for a colleague call', function () {
  const res = classify(customerAnsweredBy215('900400').concat([
    leg({ callId: '900401', legId: 1, start: D + '10:04:00', connected: D + '10:04:02', stop: D + '10:06:00',
          direction: 'Internal', talk: '0:01:58', caller: '215', callee: '301', calleeName: 'Pat Lee', answered: 'Answered' }),
    leg({ callId: '900402', legId: 1, start: D + '14:00:00', connected: D + '14:00:02', stop: D + '14:01:00',
          direction: 'Internal', talk: '0:00:58', caller: '279', callee: '302', calleeName: 'Pat (P) Lee', answered: 'Answered' }),
  ]), 'Sales', ['A_Q_Sales']);
  assert.equal(res.direct.length, 2);
  const byRoot = {};
  res.direct.forEach(t => { byRoot[t.root] = t; });
  assert.equal(byRoot['900401'].link.kind, 'inbound');
  assert.equal(byRoot['900401'].link.root, '900400');
  assert.equal(byRoot['900401'].target, 'Pat (P) Lee', 'the roster name, by extension');
  assert.equal(byRoot['900402'].link.kind, 'none', 'a colleague call -- what "allow unlinked" adds');
});

test('ambiguous: two concurrent customer calls -> not linked, never guessed', function () {
  const res = classify(customerAnsweredBy215('900500').concat(customerAnsweredBy215('900501', '12145550002')).concat([
    leg({ callId: '900502', legId: 1, start: D + '10:03:00', stop: D + '10:03:30', direction: 'Internal',
          caller: '215', callee: '400', calleeName: 'A_Q_Sales' }),
  ]), 'Sales', ['A_Q_Sales']);
  assert.equal(res.queue[0].link.kind, 'ambiguous');
  assert.equal(res.queue[0].link.n, 2);
});

test('one transfer per root call: re-rings of the same queue are one row', function () {
  const res = classify([
    leg({ callId: '900600', legId: 1, start: D + '12:00:00', stop: D + '12:00:30', direction: 'Internal',
          caller: '279', callee: '400', calleeName: 'A_Q_Sales' }),
    leg({ callId: '900601', legId: 1, parent: '900600', start: D + '12:00:31', stop: D + '12:01:00', direction: 'Internal',
          caller: '279', callee: '400', calleeName: 'A_Q_Sales' }),
  ], 'Sales', ['A_Q_Sales']);
  assert.equal(res.queue.length, 1);
});

test('work window: R49 early floor for the CSR family only; 3:00 PM PST end', function () {
  const at = (cid, t, q) => leg({ callId: cid, legId: 1, start: D + t, stop: D + t, direction: 'Internal',
                                   caller: '279', callee: '400', calleeName: q });
  const csr = classify([at('901', '06:10:00', 'A_Q_CSR'), at('902', '15:10:00', 'A_Q_CSR')], 'CSR', ['A_Q_CSR']);
  const w = {}; csr.queue.forEach(t => { w[t.root] = t.inWindow; });
  assert.equal(w['901'], true, '6:10 PST is inside the CSR family\'s 6:00 floor');
  assert.equal(w['902'], false, 'after 3:00 PM PST');
  const sales = classify([at('903', '06:10:00', 'A_Q_Sales')], 'Sales', ['A_Q_Sales']);
  assert.equal(sales.queue[0].inWindow, false, 'every other queue keeps the 6:30 floor');
});

test('POSSIBLE BLIND: the customer re-enters the dept queue after an answer; same-second fan-out rings are not', function () {
  const res = classify(customerAnsweredBy215('900700').concat([
    leg({ callId: '900700', legId: 3, start: D + '10:05:00', stop: D + '10:05:40', direction: 'Incoming',
          caller: '12145559999', callee: '400', calleeName: 'A_Q_Sales' }),
    // Rang Dana (CSR) in the same second Raymond was answered: a fan-out ring.
    leg({ callId: '900700', legId: 9, start: D + '10:00:05', direction: 'Incoming',
          caller: '12145559999', callee: '352', calleeName: 'Dana Desk', missed: 'Missed' }),
  ]), 'Sales', ['A_Q_Sales']);
  assert.equal(res.blindQueue.length, 1);
  assert.equal(res.blindQueue[0].answeredBy, 'Raymond (Ray) Mathews');
  assert.equal(res.blindQueue[0].target, 'A_Q_Sales');
  const csr = classify(customerAnsweredBy215('900700').concat([
    leg({ callId: '900700', legId: 9, start: D + '10:00:05', direction: 'Incoming',
          caller: '12145559999', callee: '352', calleeName: 'Dana Desk', missed: 'Missed' }),
  ]), 'CSR', ['A_Q_CSR']);
  assert.equal(csr.blindDirect.length, 0, 'a ring in the answer\'s own second is the fan-out');
  const later = classify(customerAnsweredBy215('900700').concat([
    leg({ callId: '900700', legId: 9, start: D + '10:05:01', direction: 'Incoming',
          caller: '12145559999', callee: '352', calleeName: 'Dana Desk', missed: 'Missed' }),
  ]), 'CSR', ['A_Q_CSR']);
  assert.equal(later.blindDirect.length, 1);
  assert.equal(later.blindDirect[0].target, 'Dana Desk');
});

test('the report names employees and call ids but never a customer number or caller-ID name', function () {
  const rows = customerAnsweredBy215('900800').concat([
    leg({ callId: '900801', legId: 1, start: D + '10:03:00', stop: D + '10:03:20', direction: 'Internal',
          caller: '215', callee: '400', calleeName: 'A_Q_Sales' }),
    leg({ callId: '900800', legId: 3, start: D + '10:05:00', stop: D + '10:05:40', direction: 'Incoming',
          caller: '12145559999', callerName: 'WIRELESS CALLER', callee: '400', calleeName: 'A_Q_Sales' }),
  ]);
  const res = classify(rows, 'Sales', ['A_Q_Sales']);
  const lines = Array.from(h.call('tfReportLines_', res, { date: '2026-06-04', dept: 'Sales', queues: ['A_Q_Sales'] }));
  const text = lines.join('\n');
  assert.match(text, /Raymond \(Ray\) Mathews/);
  assert.match(text, /call 900801/);
  assert.match(text, /\(1\) QUEUE transfers into Sales's queues[^\n]*: 1 call/);
  assert.match(text, /\(3a\)[^\n]*: 1 call/);
  assert.doesNotMatch(text, /2145559999|WIRELESS CALLER/, 'no customer data');
  assert.match(text, /A_Q_Sales\* \(\d+\)/, 'counted queues are starred');
  assert.match(text, /A_Q_CSR \(\d+\)/, 'queues on the tab that are not counted are listed unstarred');
});

test('same-tree link: a transfer leg under the customer call\'s own root is linked as "tree"', function () {
  // The warm-transfer shape (owner's 2026-08-21 sample): the employee's
  // outbound customer leg and their queue leg share one root, so the
  // concurrency index (which excludes the event's own group) cannot link it.
  const res = classify([
    leg({ callId: '900900', legId: 1, start: D + '09:00:00', connected: D + '09:00:05', stop: D + '09:10:00',
          direction: 'Outgoing', talk: '0:09:55', caller: '279', callerName: 'Marie (Muskaan) Jindal',
          callee: '19725550188', answered: 'Answered' }),
    leg({ callId: '900901', legId: 1, parent: '900900', start: D + '09:04:00', stop: D + '09:05:00',
          direction: 'Internal', caller: '279', callerName: 'Marie (Muskaan) Jindal',
          callee: '400', calleeName: 'A_Q_Sales' }),
  ], 'Sales', ['A_Q_Sales']);
  assert.equal(res.queue.length, 1);
  assert.equal(res.queue[0].link.kind, 'tree');
  assert.equal(res.queue[0].link.root, '900900');
});

// ---- the one-page dialog (owner request 2026-10-05) --------------------------

// A busy little tab: a linked queue transfer, an unlinked one, a linked direct
// transfer, an unlinked colleague call and a possible blind transfer.
function dialogRows() {
  return customerAnsweredBy215('901000').concat([
    leg({ callId: '901001', legId: 1, start: D + '10:03:00', stop: D + '10:03:20', direction: 'Internal',
          caller: '215', callee: '400', calleeName: 'A_Q_Sales' }),
    leg({ callId: '901002', legId: 1, start: D + '13:00:00', stop: D + '13:01:00', direction: 'Internal',
          caller: '279', callee: '400', calleeName: 'A_Q_Sales', abandoned: 'Abandoned' }),
    leg({ callId: '901003', legId: 1, start: D + '10:04:00', connected: D + '10:04:02', stop: D + '10:06:00',
          direction: 'Internal', talk: '0:01:58', caller: '215', callee: '301', calleeName: 'Pat Lee', answered: 'Answered' }),
    leg({ callId: '901004', legId: 1, start: D + '16:00:00', connected: D + '16:00:02', stop: D + '16:01:00',
          direction: 'Internal', talk: '0:00:58', caller: '279', callee: '302', calleeName: 'Pat (P) Lee', answered: 'Answered' }),
    leg({ callId: '901000', legId: 3, start: D + '10:05:00', stop: D + '10:05:40', direction: 'Incoming',
          caller: '12145559999', callerName: 'WIRELESS CALLER', callee: '400', calleeName: 'A_Q_Sales' }),
  ]);
}

test('dialog: tfTabQueueCounts_ counts queue names only, from a column read', function () {
  const out = Array.from(h.call('tfTabQueueCounts_', [['A_Q_Sales'], ['A_Q_Sales'], ['Pat Lee'], [''], ['Backup CSR'], ['Introduction - New']]));
  assert.deepEqual(out.map(q => q.name + ':' + q.legs), ['A_Q_Sales:2', 'Backup CSR:1']);
});

test('dialog: the structured result carries the same counts as the classifier, and no customer data', function () {
  const res = classify(dialogRows(), 'Sales', ['A_Q_Sales']);
  const meta = { date: '2026-06-04', dept: 'Sales', queues: ['A_Q_Sales'], queueSource: 'chosen', rosterCount: 3, rosterExtCount: 4 };
  const p = h.call('tfDialogPayload_', res, meta);
  const [q, d] = Array.from(p.sections);
  assert.equal(q.total, res.queue.length);
  assert.equal(d.total, res.direct.length);
  assert.equal(q.total, 2);
  assert.equal(d.total, 2);
  [q, d].forEach(sec => {
    const sum = Object.keys(sec.links).reduce((n, k) => n + sec.links[k], 0);
    assert.equal(sum, sec.total, sec.key + ': the link breakdown accounts for every transfer');
  });
  assert.equal(q.links.inbound, 1);
  assert.equal(q.links.none, 1);
  const linked = Array.from(q.rows).filter(x => x.linkKind === 'inbound')[0];
  assert.equal(linked.root, '901001');
  assert.equal(linked.linkRoot, '901000');
  assert.equal(linked.from, 'Raymond (Ray) Mathews');
  assert.equal(linked.to, 'A_Q_Sales');
  const late = Array.from(d.rows).filter(x => x.root === '901004')[0];
  assert.equal(late.inWindow, false, '4:00 PM PST is outside the window');
  assert.equal(p.blind[0].total, 1);
  assert.equal(p.blind[0].rows[0].answeredBy, 'Raymond (Ray) Mathews');
  const tq = Array.from(p.header.tabQueues);
  assert.ok(tq.some(x => x.name === 'A_Q_Sales' && x.counted) && tq.some(x => x.name === 'A_Q_CSR' && !x.counted));
  assert.equal(p.text, Array.from(h.call('tfReportLines_', res, meta)).join('\n'), 'the copyable text is the editor report');
  assert.doesNotMatch(JSON.stringify(p), /2145559999|WIRELESS CALLER/, 'no customer number or caller-ID name anywhere');
});

test('dialog: every matching call is listed, not a sample (the plain-text summary keeps its samples)', function () {
  const item = (i, kind) => ({ time: '10:0' + i + ':00', root: '9' + i, legId: 1, caller: { name: 'Emp ' + i, ext: '2' + i, rostered: true },
                               target: 'A_Q_Sales', link: { kind: kind, root: kind === 'tree' ? null : '8' + i },
                               outcome: { state: 'abandoned', by: null }, inWindow: i % 2 === 0 });
  const queue = [0, 1, 2, 3, 4, 5, 6].map(i => item(i, 'none'));      // 7 of one link kind: past the 3-per-kind sample cap
  const blindQueue = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(i => ({ time: '11:0' + i + ':00', root: '7' + i, legId: 2,
                                                         answeredBy: 'Emp ' + i, target: 'A_Q_Sales', inWindow: true }));
  const res = { totals: { legs: 40, calls: 20, customerCalls: 9 }, queueTabCounts: { A_Q_Sales: 16 },
                queue: queue, direct: [], blindQueue: blindQueue, blindDirect: [] };
  const p = h.call('tfDialogPayload_', res, { date: '2026-06-04', dept: 'Sales', queues: ['A_Q_Sales'] });
  assert.equal(p.sections[0].rows.length, 7);
  assert.deepEqual(Array.from(p.sections[0].rows, r => r.root), queue.map(x => x.root), 'every call, in the classifier order');
  assert.equal(p.sections[1].rows.length, 0);
  assert.equal(p.blind[0].rows.length, 9);
  const text = p.text.split('\n');
  assert.equal(text.filter(l => /call 9\d \(leg/.test(l)).length, 3, 'the copyable summary still samples 3 per link kind');
});

test('dialog: the server functions run end to end against a tab and the roster (read-only)', function () {
  const rows = dialogRows();
  const header = new Array(44).fill('h');
  const tab = {
    getName: () => 'Call_Legs_2026-06-04',
    getLastRow: () => rows.length + 1,
    getDataRange: () => ({ getDisplayValues: () => [header].concat(rows.map(r => r.slice())) }),
    getRange: (r, c, n, w) => ({ getDisplayValues: () => rows.slice(r - 2, r - 2 + n).map(row => row.slice(c - 1, c - 1 + w)) }),
  };
  const other = { getName: () => 'Raw notes' };
  const rosterHeader = ['', '', '', '', '', 'CSR', 'Sales', 'FieldOps'];
  const rosterRows = [['', '', '', '', '', 'Raymond (Ray) Mathews, 215', 'Sam Seller, 300', 'Marie (Muskaan) Jindal, 279'],
                      ['', '', '', '', '', 'Dana Desk, 352', 'Pat (P) Lee, 301, 302', '']];
  const cfg = {
    getLastRow: () => 3, getLastColumn: () => 8,
    getRange: (r, c, n, w) => ({ getValues: () => (r === 1 ? [rosterHeader] : rosterRows).slice(0, n).map(row => row.slice(c - 1, c - 1 + w)) }),
  };
  const deptConfig = {
    getLastRow: () => 2,
    getRange: () => ({ getValues: () => [['Sales', 'A_Q_Sales', '', '', '', true, '', '', '', '']] }),
  };
  // The fakes expose READ methods only, so any write the dialog attempted would throw.
  const target = { getSheetByName: n => (n === 'DO NOT EDIT!' ? cfg : n === 'Dept Config' ? deptConfig : null) };
  const ss = { getSheets: () => [other, tab], getActiveSheet: () => other, getSheetByName: n => (n === tab.getName() ? tab : null) };
  const saved = { SpreadsheetApp: h.ctx.SpreadsheetApp, getTargetSsId_: h.ctx.getTargetSsId_, canon: h.ctx.icAgentCanonicalizer_ };
  h.ctx.SpreadsheetApp = { getActiveSpreadsheet: () => ss, openById: () => target };
  h.ctx.getTargetSsId_ = () => 'target';
  h.ctx.icAgentCanonicalizer_ = () => (n => n);
  try {
    const init = h.call('tfDialogInit');
    assert.deepEqual(Array.from(init.dates), ['2026-06-04']);
    assert.equal(init.defaultDate, '2026-06-04', 'the newest tab when the active sheet is not a Call_Legs tab');
    assert.deepEqual(Array.from(init.depts), ['CSR', 'Sales', 'FieldOps']);
    const qs = h.call('tfDialogQueues', '2026-06-04', 'Sales');
    assert.deepEqual(Array.from(qs.configured), ['A_Q_Sales'], 'the Dept Config queues are the pre-ticked ones');
    assert.ok(Array.from(qs.onTab).some(q => q.name === 'A_Q_CSR'));
    // A range of tabs sums the leg counts (the same tab twice = doubled counts).
    const one = Object.fromEntries(Array.from(qs.onTab, q => [q.name, q.legs]));
    const two = h.call('tfDialogQueues', ['2026-06-04', '2026-06-04'], 'Sales');
    Array.from(two.onTab).forEach(q => assert.equal(q.legs, 2 * one[q.name], q.name));
    assert.throws(() => h.call('tfDialogQueues', ['2026-06-04', '2026-01-01'], 'Sales'), /No Call_Legs sheet for 2026-01-01/);
    assert.throws(() => h.call('tfDialogQueues', new Array(32).fill('2026-06-04'), 'Sales'), /31 tabs or fewer/);
    assert.throws(() => h.call('tfDialogQueues', [], 'Sales'), /Choose a Call_Legs tab/);
    const p = h.call('tfDialogRun', { date: '2026-06-04', dept: 'Sales', queues: [] });
    assert.equal(p.header.queueSource, 'Dept Config', 'nothing ticked -> the Dept Config queues');
    assert.equal(p.sections[0].total, 2);
    const p2 = h.call('tfDialogRun', { date: '2026-06-04', dept: 'Sales', queues: ['A_Q_CSR'] });
    assert.equal(p2.header.queueSource, 'chosen');
    assert.equal(p2.sections[0].total, 0, 'a different queue choice changes what counts');
    assert.throws(() => h.call('tfDialogRun', { date: '2026-06-04', dept: 'Nope' }), /not a roster department/);
    assert.throws(() => h.call('tfDialogRun', { date: '2026-01-01', dept: 'Sales' }), /No Call_Legs sheet/);
  } finally {
    h.ctx.SpreadsheetApp = saved.SpreadsheetApp;
    h.ctx.getTargetSsId_ = saved.getTargetSsId_;
    h.ctx.icAgentCanonicalizer_ = saved.canon;
  }
});

test('dialog: the page calls only the dialog functions and never writes sheet text as HTML', function () {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'TransferShapesDialog.html'), 'utf8');
  const js = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const calls = Array.from(new Set(Array.from(js.matchAll(/\.(tf\w+)\(/g)).map(m => m[1]))).sort();
  assert.deepEqual(calls, ['tfDialogInit', 'tfDialogQueues', 'tfDialogRun']);
  calls.forEach(fn => assert.equal(typeof h.ctx[fn], 'function', fn));
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotThrow(() => new vm.Script(js), 'the inline script parses');
  const menu = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'CDR Tools.js'), 'utf8');
  assert.ok(menu.indexOf("'showTransferShapesDialog'") !== -1);
  assert.ok(menu.indexOf('previewTransferShapesForDate') === -1, 'the three-prompt wrapper is gone from the menu');
});

// The dialog combines a range client-side (one server call per tab). The
// combining code is a marked, self-contained block of the page; run it here.
function loadMergeDays() {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-import', 'TransferShapesDialog.html'), 'utf8');
  const start = html.indexOf('// ---- combining days'), end = html.indexOf('// ---- end combining days ----');
  assert.ok(start > 0 && end > start, 'the combining block is marked in the page');
  const sandbox = {};
  vm.runInNewContext(html.slice(start, end) + '\nthis.tfMergeDays = tfMergeDays;', sandbox);
  return sandbox.tfMergeDays;
}

test('dialog: a range of tabs combines into one result -- sums, every row dated, one summary row per tab', function () {
  const merge = loadMergeDays();
  const res = classify(dialogRows(), 'Sales', ['A_Q_Sales']);
  const meta = d => ({ date: d, dept: 'Sales', queues: ['A_Q_Sales'], queueSource: 'Dept Config', rosterCount: 3, rosterExtCount: 4 });
  const p3 = JSON.parse(JSON.stringify(h.call('tfDialogPayload_', res, meta('2026-06-03'))));
  const p4 = JSON.parse(JSON.stringify(h.call('tfDialogPayload_', res, meta('2026-06-04'))));
  // JSON round-trip: the page code runs in its own vm realm, whose arrays fail strict deepEqual.
  const m = JSON.parse(JSON.stringify(merge([{ date: '2026-06-03', payload: p3 }, { date: '2026-06-04', payload: p4 }])));

  assert.equal(m.header.date, '2026-06-03 to 2026-06-04');
  assert.equal(m.header.legs, 2 * p4.header.legs);
  assert.equal(m.header.customerCalls, 2 * p4.header.customerCalls);
  p4.header.tabQueues.forEach(q => {
    const mq = m.header.tabQueues.filter(x => x.name === q.name)[0];
    assert.equal(mq.legs, 2 * q.legs, q.name);
    assert.equal(mq.counted, q.counted, q.name);
  });
  [0, 1].forEach(i => {
    const s = p4.sections[i], ms = m.sections[i];
    assert.equal(ms.total, 2 * s.total, s.key);
    assert.equal(ms.inWindow, 2 * s.inWindow, s.key);
    Object.keys(s.links).forEach(k => assert.equal(ms.links[k], 2 * s.links[k], s.key + ' ' + k));
    assert.equal(ms.rows.length, ms.total, s.key + ': every call is listed');
    assert.deepEqual(ms.rows.map(r => r.date), s.rows.map(() => '2026-06-03').concat(s.rows.map(() => '2026-06-04')),
      s.key + ': rows are dated, oldest tab first');
    const { date: _d, ...rest } = ms.rows[0];
    assert.deepEqual(rest, s.rows[0],
      s.key + ': a row keeps every field it had');
    assert.equal(p4.sections[i].rows[0].date, undefined, 'the per-tab payload is not modified');
  });
  [0, 1].forEach(i => assert.equal(m.blind[i].total, 2 * p4.blind[i].total));
  assert.equal(m.blind[0].rows[0].date, '2026-06-03');

  assert.equal(m.days.length, 2);
  const d = m.days[1];
  assert.equal(d.date, '2026-06-04');
  assert.equal(d.queue, p4.sections[0].total);
  assert.equal(d.direct, p4.sections[1].total);
  assert.equal(d.blind, p4.blind[0].total + p4.blind[1].total);
  assert.equal(d.transfers, d.queue + d.direct);
  assert.equal(d.linked, [0, 1].reduce((n, i) => n + p4.sections[i].links.tree + p4.sections[i].links.inbound + p4.sections[i].links.outbound, 0));
  assert.ok(m.text.indexOf('=== 2026-06-03 ===\n' + p3.text) !== -1 && m.text.indexOf('=== 2026-06-04 ===\n' + p4.text) !== -1,
    'the plain-text summary carries each tab\'s own summary');
  assert.doesNotMatch(JSON.stringify(m), /2145559999|WIRELESS CALLER/, 'still no customer number or caller-ID name');

  // One tab through the combiner keeps its own totals (the page renders a
  // single tab's payload directly, so this is the same numbers either way).
  const one = merge([{ date: '2026-06-04', payload: p4 }]);
  [0, 1].forEach(i => assert.equal(one.sections[i].total, p4.sections[i].total));
  assert.equal(one.header.legs, p4.header.legs);
});

// ── XB-0 (owner 2026-10-28): transfers that came back ────────────────────
const XB_ROSTER = h.call('tfRosterFromGrid_', ['Sales', 'CSR'], [
  ['Peter (Praneeth) Gummadi, 231', 'Daniel (Dishant) Sahani, 352'],
  ['Adrian (Ankit) Sharma, 233', 'Camila (Cheshta) Bhutani, 240'],
  ['Una Both, 250', 'Una Both, 250'],
]);
const XB_CFG = [['Sales', 'A_Q_Sales', '', '', '', true, '', '', '', ''], ['CSR', 'A_Q_CustomerSuccess', '', '', '', true, '', '', '', 'A_Q_CSR=A_Q_CustomerSuccess']];
const XB = h.call('tfBounceLookups_', XB_ROSTER, XB_CFG, null);
const xbOf = (j) => JSON.parse(JSON.stringify(h.call('tfBounceOfJourney_', j, XB.deptsOfQueue, XB.deptsOfAgent)));
const q = (t, name) => ({ t, name, kind: 'queue' });
const ans = (t, name, talk, x) => Object.assign({ t, name, kind: 'answer', talk: talk || 60 }, x || {});
const ring = (t, name) => ({ t, name, kind: 'leg', missed: true });

test('XB-0: the owner\'s 10/22 call -- Sales -> CSR -> Sales, sent out by the Sales rep, sent back by CSR', function () {
  const b = xbOf([q('12:45:39', 'A_Q_Sales'), ring('12:45:39', 'Diana Johnson'), ans('12:46:26', 'Peter (Praneeth) Gummadi', 85),
    q('12:47:51', 'A_Q_CSR'), ans('12:48:13', 'Daniel (Dishant) Sahani', 150), ans('12:49:56', 'Adrian (Ankit) Sharma', 48),
    ans('12:50:44', 'Adrian (Ankit) Sharma', 311)]);
  assert.deepEqual(b.bounce, { from: 'Sales', to: 'CSR', sender: 'Peter (Praneeth) Gummadi', returner: 'Daniel (Dishant) Sahani', kind: 'sentBack' });
  assert.equal(b.interDept, true);
  assert.equal(b.skipped.unknownAgent, 0, 'a missed ring is not a step');
});

test('XB-0: a plain transfer that stayed is no bounce; nor is a consult that ended with the first agent', function () {
  assert.equal(xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), q('3', 'A_Q_CSR'), ans('4', 'Camila (Cheshta) Bhutani')]).bounce, null);
  const consult = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'),
    { t: '3', name: 'Daniel (Dishant) Sahani', kind: 'leg', missed: true, transfer: true },
    ans('4', 'Daniel (Dishant) Sahani', 40, { transfer: true, consult: true })]);
  assert.equal(consult.bounce, null);
  assert.equal(consult.interDept, false, 'the caller never moved');
});

test('XB-0: back before anyone in the other department answered -- returnedUnanswered', function () {
  const b = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), q('3', 'A_Q_CSR'), q('4', 'A_Q_Sales'), ans('5', 'Adrian (Ankit) Sharma')]);
  assert.equal(b.bounce.kind, 'returnedUnanswered');
  assert.equal(b.bounce.returner, null);
  assert.equal(b.bounce.sender, 'Peter (Praneeth) Gummadi');
});

test('XB-0: an unmapped queue is skipped and counted, never guessed; a two-roster agent with nothing to place them is too', function () {
  const b = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), ans('3', 'Una Both'), q('4', 'A_Q_Mystery'), ans('5', 'Adrian (Ankit) Sharma')]);
  assert.equal(b.bounce, null, 'Sales all along once the unknowns are skipped');
  assert.equal(b.skipped.twoRosterAgent, 0, 'XB-0b: Una stays in Sales, the department the call is already in');
  assert.deepEqual(b.resolved, { byQueue: 0, byStint: 1 });
  const first = xbOf([ans('1', 'Una Both'), q('2', 'A_Q_Mystery')]);
  assert.equal(first.skipped.twoRosterAgent, 1, 'no queue rang them and no stint yet -- skipped');
  assert.equal(b.skipped.unmappedQueue, 1);
  assert.deepEqual(b.unmappedQueues, ['A_Q_Mystery']);
  // A colleague's hand-over (IXT-1) IS a step: the caller moved to them.
  const h2 = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'),
    ans('3', 'Daniel (Dishant) Sahani', 60, { transfer: true, handover: true }), q('4', 'A_Q_Sales'), ans('5', 'Adrian (Ankit) Sharma')]);
  assert.equal(h2.bounce.kind, 'sentBack');
});

test('XB-0b: a two-roster agent goes to the department of the queue that rang them -- a bounce through them is seen', function () {
  // Sales -> A_Q_CSR -> Una (on both rosters) -> back to Sales: XB-0 skipped Una
  // and saw Sales -> CSR(queue) -> Sales as a return before anyone answered.
  const b = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), q('3', 'A_Q_CSR'), ans('4', 'Una Both', 90),
    q('5', 'A_Q_Sales'), ans('6', 'Daniel (Dishant) Sahani')]);
  assert.deepEqual(b.bounce, { from: 'Sales', to: 'CSR', sender: 'Peter (Praneeth) Gummadi', returner: 'Una Both', kind: 'sentBack' });
  assert.deepEqual(b.resolved, { byQueue: 1, byStint: 0 });
  // The ring is consumed by the answer: a later direct hand-over to Una is
  // placed by the stint she joins, never by the old queue.
  const h3 = xbOf([q('1', 'A_Q_CSR'), ans('2', 'Camila (Cheshta) Bhutani'), ans('3', 'Una Both', 60, { transfer: true, handover: true })]);
  assert.deepEqual(h3.resolved, { byQueue: 0, byStint: 1 });
  assert.equal(h3.interDept, false);
});

test('XB-0b: answerers on no roster are listed by name, a number never', function () {
  const b = xbOf([q('1', 'A_Q_Sales'), ans('2', 'New Hire'), ans('3', '12145550123'), ans('4', '+1 (214) 555-0199')]);
  // CLN-5: a number is an outside party, not a person missing from a roster --
  // ignored and counted, so only the real name is a skipped step.
  assert.equal(b.skipped.unknownAgent, 1);
  assert.deepEqual(b.unknownAgents, ['New Hire']);
  assert.equal(b.outsideParty, 2);
  let st = h.call('tfBounceFold_', {}, h.call('tfBounceOfJourney_', [q('1', 'A_Q_Sales'), ans('2', 'New Hire')], XB.deptsOfQueue, XB.deptsOfAgent), 'C1');
  st = h.call('tfBounceFold_', st, h.call('tfBounceOfJourney_', [q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi')], XB.deptsOfQueue, XB.deptsOfAgent), 'C2');
  st = JSON.parse(JSON.stringify(st));
  assert.deepEqual(st.unknownAgents, { 'New Hire': 1 });
  assert.equal(st.callsWithSkip, 1, 'one of the two calls had a step skipped');
  st.captured = 2;
  const line = h.call('tfBounceLine_', st);
  assert.match(line, /\(calls with any step skipped 1\); two-roster answerers placed -- by the queue that rang them 0, in the department the call was already in 0/);
  assert.ok(!/555/.test(line));
});

test('XB-0c: a sub-queue folds into its Overview Parent -- Sales <-> PAP is no move, a Sales + PAP agent is one department', function () {
  const roster = h.call('tfRosterFromGrid_', ['Sales', 'PAP', 'CSR'], [
    ['Peter (Praneeth) Gummadi, 231', 'Pam Pap, 260', 'Adrian (Ankit) Sharma, 233'],
    ['Daniel (Dishant) Sahani, 352', 'Daniel (Dishant) Sahani, 352', ''],
  ]);
  const cfg = XB_CFG.concat([['PAP', 'A_Q_PAP', 'Sales', '', '', true, '', '', '', ''],
                             ['Sales', 'A_Q_Sales', '', '', '', true, '', '', '', 'A_Q_Sales_MWC']]);
  const lk = h.call('tfBounceLookups_', roster, cfg, null);
  const of = (j) => JSON.parse(JSON.stringify(h.call('tfBounceOfJourney_', j, lk.deptsOfQueue, lk.deptsOfAgent)));
  assert.deepEqual(JSON.parse(JSON.stringify(lk.parentOf)), { PAP: 'Sales', 'PAP Q': 'Sales', Spanish: 'CSR', PAK: 'Power' },
    'F13: the seed edges, with the PAP row agreeing');
  assert.deepEqual(JSON.parse(JSON.stringify(lk.deptsOfQueue('A_Q_PAP'))), ['Sales']);
  assert.deepEqual(JSON.parse(JSON.stringify(lk.deptsOfAgent('Daniel (Dishant) Sahani'))), ['Sales'], 'on two rosters, one department');
  assert.deepEqual(JSON.parse(JSON.stringify(lk.deptsOfQueue('a_q_sales_mwc'))), ['Sales'], 'an alias on the Sales row places MWC');
  const stay = of([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), q('3', 'A_Q_PAP'), ans('4', 'Pam Pap')]);
  assert.equal(stay.interDept, false, 'Sales -> PAP stays in Sales');
  const back = of([q('1', 'A_Q_PAP'), ans('2', 'Pam Pap'), q('3', 'A_Q_CSR'), ans('4', 'Adrian (Ankit) Sharma'), q('5', 'A_Q_Sales'), ans('6', 'Peter (Praneeth) Gummadi')]);
  assert.deepEqual(back.bounce, { from: 'Sales', to: 'CSR', sender: 'Pam Pap', returner: 'Adrian (Ankit) Sharma', kind: 'sentBack' },
    'PAP -> CSR -> Sales is a bounce back to Sales');
  // F13 (cycle 261): without a PAP row the SEED edge still folds it, as the
  // dashboard's getOverviewParentMap_ does; a row with an empty parent keeps
  // the seed; the FIRST row per department decides (CFG-1); a row can move it.
  const bare = h.call('tfBounceLookups_', roster, XB_CFG, null);
  assert.equal(bare.parentOf.PAP, 'Sales');
  const empty = h.call('tfBounceLookups_', roster, XB_CFG.concat([['PAP', 'A_Q_PAP', '', '', '', true, '', '', '', '']]), null);
  assert.equal(empty.parentOf.PAP, 'Sales', 'an empty Overview Parent falls back to the seed');
  const first = h.call('tfBounceLookups_', roster, XB_CFG.concat([['PAK', 'A_Q_PAK', 'Sales', '', '', true, '', '', '', ''],
                                                                ['PAK', 'A_Q_PAK', 'CSR', '', '', true, '', '', '', '']]), null);
  assert.equal(first.parentOf.PAK, 'Sales', 'the first row overrides the seed; a later duplicate does not');
});

test('CLN-5: "(external number)" / "(caller)" answers are an outside party -- ignored and counted, never "not on the roster"', function () {
  const b = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), ans('3', '(external number)'), ans('4', '(caller)')]);
  assert.equal(b.skipped.unknownAgent, 0, 'not a skipped step');
  assert.deepEqual(b.unknownAgents, []);
  assert.equal(b.outsideParty, 2);
  // A name merely CONTAINING parentheses is a person (the roster's nickname shape).
  const p = xbOf([q('1', 'A_Q_Sales'), ans('2', 'Roman (Robin) Paulose')]);
  assert.equal(p.outsideParty, 0);
  assert.equal(p.skipped.unknownAgent, 1, 'an unrostered nickname-shaped name is still a person');
  let st = h.call('tfBounceFold_', {}, h.call('tfBounceOfJourney_', [q('1', 'A_Q_Sales'), ans('2', '(external number)')], XB.deptsOfQueue, XB.deptsOfAgent), 'C1');
  st = JSON.parse(JSON.stringify(st));
  st.captured = 1;
  assert.equal(st.callsWithSkip || 0, 0);
  assert.match(h.call('tfBounceLine_', st), /answered by an outside party, not a person \(ignored\) 1$/);
});

test('XB-0c: an entry queue (sister-brand main lines, after hours) is ignored and counted, never "not placed"', function () {
  const b = xbOf([q('1', 'UDC_A_Q_Main'), q('2', 'A_Q_Sales'), ans('3', 'Peter (Praneeth) Gummadi'), q('4', 'a_q_afterhours')]);
  assert.equal(b.entryQueues, 2);
  assert.equal(b.skipped.unmappedQueue, 0);
  assert.deepEqual(b.unmappedQueues, []);
  let st = h.call('tfBounceFold_', {}, h.call('tfBounceOfJourney_', [q('1', 'UUC_A_Q_Main'), ans('2', 'Peter (Praneeth) Gummadi')], XB.deptsOfQueue, XB.deptsOfAgent), 'C1');
  st = JSON.parse(JSON.stringify(st));
  st.captured = 1;
  assert.equal(st.callsWithSkip || 0, 0, 'an entry queue is not a skipped step');
  assert.match(h.call('tfBounceLine_', st), /steps through an entry queue \(ignored\) 1;/);
});

test('XB-0: the canonicalizer places an agent whose journey name is a feed variant', function () {
  const lk = h.call('tfBounceLookups_', XB_ROSTER, XB_CFG, (n) => (n === 'Peter Gummadi' ? 'Peter (Praneeth) Gummadi' : n));
  assert.deepEqual(JSON.parse(JSON.stringify(lk.deptsOfAgent('Peter Gummadi'))), ['Sales']);
  assert.deepEqual(JSON.parse(JSON.stringify(lk.deptsOfQueue('A_Q_Csr'))), ['CSR'], 'queues match case-insensitively, the raw alias side too');
});

test('XB-0: the fold counts pairs and senders, keeps samples, and the line carries no number', function () {
  let st = {};
  const j = [q('1', 'A_Q_Sales'), ans('2', 'Peter (Praneeth) Gummadi'), q('3', 'A_Q_CSR'), ans('4', 'Daniel (Dishant) Sahani'), ans('5', 'Adrian (Ankit) Sharma')];
  st = h.call('tfBounceFold_', st, h.call('tfBounceOfJourney_', j, XB.deptsOfQueue, XB.deptsOfAgent), 'C1');
  st = h.call('tfBounceFold_', st, h.call('tfBounceOfJourney_', j.slice(0, 2), XB.deptsOfQueue, XB.deptsOfAgent), 'C2');
  st = JSON.parse(JSON.stringify(st));
  st.captured = 2;
  assert.equal(st.sentBack, 1);
  assert.deepEqual(st.pairs, { 'Sales -> CSR -> Sales': 1 });
  assert.deepEqual(st.senders, { 'Peter (Praneeth) Gummadi (Sales)': 1 });
  assert.equal(st.samples[0], 'C1 Sales -> CSR -> Sales, sent back by Daniel (Dishant) Sahani');
  assert.match(h.call('tfBounceLine_', st), /CAME BACK to the first department 1 \(sent back by the other department 1/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('tfTopCounts_', { a: 1, b: 3, c: 3 }, 2))), ['b: 3', 'c: 3']);
});

test('XB-0: over a grid it reads the capture\'s own journeys (outside calls only)', function () {
  const D2 = '10/22/2026 ';
  const id = 'X1';
  const rows = [
    leg({ callId: id, legId: 1, start: D2 + '12:45:39', stop: D2 + '12:46:26', direction: 'Incoming', caller: '12145550123', callee: '300', calleeName: 'A_Q_Sales' }),
    leg({ callId: id, legId: 2, start: D2 + '12:46:26', connected: D2 + '12:46:26', stop: D2 + '12:47:52', direction: 'Incoming', talk: '0:01:25', caller: '12145550123', callee: '231', calleeName: 'Peter (Praneeth) Gummadi', answered: 'Answered' }),
    leg({ callId: id, legId: 3, start: D2 + '12:47:51', stop: D2 + '12:48:13', direction: 'Incoming', caller: '12145550123', callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: id, legId: 4, start: D2 + '12:48:13', connected: D2 + '12:48:13', stop: D2 + '12:50:43', direction: 'Incoming', talk: '0:02:30', caller: '12145550123', callee: '352', calleeName: 'Daniel (Dishant) Sahani', answered: 'Answered' }),
    leg({ callId: id, legId: 5, start: D2 + '12:50:44', connected: D2 + '12:50:44', stop: D2 + '12:55:55', direction: 'Incoming', talk: '0:05:11', caller: '12145550123', callee: '233', calleeName: 'Adrian (Ankit) Sharma', answered: 'Answered' }),
  ];
  const st = JSON.parse(JSON.stringify(h.call('tfBouncesForGrid_', rows, XB)));
  assert.equal(st.captured, 1);
  assert.equal(st.sentBack, 1);
  assert.deepEqual(st.pairs, { 'Sales -> CSR -> Sales': 1 });
});

// ── TR-0 (owner 2026-11-02): a transfer RETRIED in the same department ─────
const TR_ROSTER = h.call('tfRosterFromGrid_', ['CSR', 'Power', 'PowerSub'], [
  ['Daniel (Dishant) Sahani, 352', 'Rhea Power, 401', 'Sub Rep, 403'],
  ['Camila (Cheshta) Bhutani, 240', 'Omar Power, 402', ''],
]);
const TR_CFG = [['PowerSub', 'A_Q_PowerSub', 'Power', '', '', true, '', '', '', '']];
const TR = h.call('tfBounceLookups_', TR_ROSTER, TR_CFG, null);
const trOf = (j, s0) => JSON.parse(JSON.stringify(h.call('tfRetriesOfJourney_', j, TR.deptsOfAgent, s0 || null)));
const attempt = (t, name, x) => Object.assign({ t, name, kind: 'leg', missed: true, transfer: true }, x || {});
const consult = (t, name) => ({ t, name, kind: 'answer', talk: 40, transfer: true, consult: true });

test('TR-0: CSR tries Power rep #1 (quick decline), then Power rep #2 on the same call -- one case', function () {
  const r = trOf([q('10:00:00', 'A_Q_CSR'), ans('10:00:05', 'Daniel (Dishant) Sahani', 300),
    attempt('10:02:00', 'Rhea Power', { secs: 3 }), consult('10:02:20', 'Omar Power')]);
  assert.equal(r.attempts, 2);
  assert.equal(r.cases.length, 1);
  const c = r.cases[0];
  assert.equal(c.senderName, 'Daniel (Dishant) Sahani');
  assert.equal(c.senderDept, 'CSR');
  assert.equal(c.dept, 'Power');
  assert.deepEqual([c.first.name, c.first.outcome, c.second.name, c.second.outcome, c.gapSecs],
    ['Rhea Power', 'quickDecline', 'Omar Power', 'answered', 20]);
});

test('TR-0 / TR-2: the outcome classes -- ring time beats voicemail (a quick send-to-voicemail is a decline); the line is inclusive', function () {
  assert.equal(h.call('tfRetryOutcome_', { missed: true, secs: 3, voicemail: true }), 'quickDecline');
  assert.equal(h.call('tfRetryOutcome_', { missed: true, secs: 15, voicemail: true }), 'voicemail');
  assert.equal(h.call('tfRetryOutcome_', { missed: true, voicemail: true }), 'voicemail');
  assert.equal(h.call('tfRetryOutcome_', { missed: true, secs: 8 }), 'quickDecline');
  assert.equal(h.call('tfRetryOutcome_', { missed: true, secs: 9 }), 'rangOut');
  assert.equal(h.call('tfRetryOutcome_', { missed: true }), 'unknown');
  assert.equal(h.call('tfRetryOutcome_', { consult: true }), 'answered');
  assert.equal(h.call('tfRetryRingBucket_', 8), '4-8s');
  assert.equal(h.call('tfRetryRingBucket_', 40), '26s+');
  assert.equal(h.call('tfRetryRingBucket_', null), '?');
});

test('TR-0: not a retry -- the same person twice, an own-dept colleague, a first attempt that was answered', function () {
  const a = ans('10:00:05', 'Daniel (Dishant) Sahani', 300);
  assert.equal(trOf([a, attempt('10:02:00', 'Rhea Power', { secs: 20 }), attempt('10:03:00', 'Rhea Power', { secs: 20 })]).cases.length, 0);
  assert.equal(trOf([a, attempt('10:02:00', 'Camila (Cheshta) Bhutani', { secs: 3 }), attempt('10:03:00', 'Daniel (Dishant) Sahani', { secs: 3 })]).cases.length, 0);
  assert.equal(trOf([a, consult('10:02:00', 'Rhea Power'), consult('10:05:00', 'Omar Power')]).cases.length, 0);
});

test('TR-0: a sub-queue folds into its parent (Power rep -> PowerSub rep is the same department)', function () {
  const r = trOf([ans('10:00:05', 'Daniel (Dishant) Sahani', 300), attempt('10:02:00', 'Rhea Power', { secs: 25, voicemail: true }),
    attempt('10:02:40', 'Sub Rep', { secs: 30 }), attempt('10:03:30', 'Omar Power', { secs: 4 })]);
  assert.equal(r.cases.length, 1, 'one case per call per department');
  assert.equal(r.cases[0].second.name, 'Sub Rep');
  assert.equal(r.cases[0].first.outcome, 'voicemail');
  assert.equal(r.cases[0].moreInDept, 1);
});

test('TR-0: outbound sender is the dialling agent; unknown names are skipped and counted, never guessed', function () {
  const r = trOf([attempt('11:00:00', 'Rhea Power', { secs: 2 }), attempt('11:00:30', 'Omar Power', { secs: 12 })], 'Camila (Cheshta) Bhutani');
  assert.equal(r.cases.length, 1);
  assert.equal(r.cases[0].senderDept, 'CSR');
  assert.equal(r.cases[0].second.outcome, 'rangOut');
  const u = trOf([attempt('11:00:00', 'Rhea Power', { secs: 2 }), attempt('11:00:30', 'ext 999', { secs: 2 })], 'Camila (Cheshta) Bhutani');
  assert.equal(u.cases.length, 0);
  assert.equal(u.skipped.targetUnknown, 1);
  const s = trOf([attempt('11:00:00', 'Rhea Power', { secs: 2 })], null);
  assert.equal(s.skipped.senderUnknown, 1);
});

test('TR-0: over a grid -- the capture\'s own journeys, the Cause / Last Leg Disposition census, no number anywhere', function () {
  const D3 = '11/02/2026 ';
  const id = 'TR1', cust = '12145550177';
  const rows = [
    leg({ callId: id, legId: 1, start: D3 + '10:00:00', stop: D3 + '10:00:05', direction: 'Incoming', caller: cust, callee: '103', calleeName: 'A_Q_CSR' }),
    leg({ callId: id, legId: 2, start: D3 + '10:00:05', connected: D3 + '10:00:05', stop: D3 + '10:06:00', direction: 'Incoming', talk: '0:05:55', caller: cust, callee: '352', calleeName: 'Daniel (Dishant) Sahani', answered: 'Answered' }),
    leg({ callId: 'I1', legId: 1, start: D3 + '10:02:00', stop: D3 + '10:02:03', direction: 'Internal', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: '401', calleeName: 'Rhea Power', missed: 'Missed' }),
    leg({ callId: 'I2', legId: 1, start: D3 + '10:02:20', connected: D3 + '10:02:22', stop: D3 + '10:03:00', direction: 'Internal', talk: '0:00:38', caller: '352', callerName: 'Daniel (Dishant) Sahani', callee: '402', calleeName: 'Omar Power', answered: 'Answered' }),
  ];
  rows[2][26] = 'Rejected'; rows[2][41] = 'Busy';
  const st = JSON.parse(JSON.stringify(h.call('tfRetriesForGrid_', rows, TR)));
  assert.equal(st.inboundCaptured, 1);
  assert.equal(st.cases, 1);
  assert.deepEqual(st.firstOutcome, { quickDecline: 1 });
  assert.deepEqual(st.census, { 'quick decline / Cause Rejected / Last Leg Disposition Busy': 1 });
  assert.deepEqual(st.firstCallees, { 'Rhea Power (Power)': 1 });
  assert.match(st.samples[0], /^TR1 \(inbound\) Daniel \(Dishant\) Sahani \(CSR\) -> Rhea Power: quick decline after 3s \[Cause Rejected, Busy\]; 22s later -> Omar Power: answered \(Power\)$/);
  assert.ok(!JSON.stringify(st).includes('2145550177'), 'no caller number in the stats');
  assert.match(h.call('tfRetryLine_', st), /RETRIED in the same department 1 \(inbound 1, outbound 0\); first attempt ended -- quick decline incl. sent to voicemail \(<=8s\) 1/);
});
