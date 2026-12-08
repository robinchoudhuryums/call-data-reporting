'use strict';

// BM-1 (owner 2026-12-08): the bulk run copies its own dates to Neon.
// bulkNeonFinish.js takes the bulk run's dates at its close and, from a
// one-shot trigger, replaces each date in Neon: inbound, outbound, DQE
// (authoritative), Direct (the DBR-1 replace). Pinned here: the queue + its
// schedule, the hold switch, the per-date order and the before -> after /
// stale-removed figures, the time budget's reschedule, the unreachable retry
// and its give-up email, a failed date set aside and retried from the menu,
// the span read (INV-67), and the two callers (processBulkQueue's close,
// processBatchArchive closing a bulk run) plus the split-tab guard.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const DIR = path.join(__dirname, '..', '..', 'apps-script', 'cdr-import');
const h = loadGas({ project: 'cdr-import',
  files: ['neonWrite.js', 'directCallMetrics.js', 'NeonMirror.js', 'bulkNeonFinish.js'] });

const DIRECT_HEADERS = [
  'Month Year', 'Date', 'Department', 'Agent',
  'IB Int Answered', 'IB Int Missed (free)', 'IB Int Missed (busy)', 'IB Int Talk (s)',
  'IB Ext Answered', 'IB Ext Missed (free)', 'IB Ext Missed (busy)', 'IB Ext Talk (s)',
  'OB Int Total', 'OB Int Connected', 'OB Int Talk (s)',
  'OB Ext Total', 'OB Ext Connected', 'OB Ext Talk (s)',
];
function directRow(date, dept, agent) {
  return ['September 2026', date, dept, agent, 1, 0, 0, 60, 2, 0, 0, 120, 1, 1, 30, 3, 2, 90];
}
function dqeRow(date, agent) {
  const r = new Array(37).fill('');
  r[0] = 'September 2026'; r[1] = date; r[2] = agent; r[3] = '1001';
  r[4] = 5; r[5] = 6; r[6] = 1; r[7] = 5; r[8] = '0:10:00'; r[9] = '0:02:00';
  return r;
}

// An out-of-order DQE sheet (a later date in the middle) and a Direct sheet
// with a date outside the batch.
const DQE_ROWS = [
  dqeRow('09/07/2026', 'Old'),
  dqeRow('09/08/2026', 'Anna'),
  dqeRow('12/01/2026', 'Later'),
  dqeRow('09/08/2026', 'Bob'),
  dqeRow('09/09/2026', 'Anna'),
];
const DIRECT_ROWS = [
  directRow('09/08/2026', 'CSR', 'Anna'),
  directRow('09/08/2026', 'Power', 'Cal'),
  directRow('09/09/2026', 'CSR', 'Anna'),
  directRow('12/01/2026', 'CSR', 'Later'),
];

function install() {
  h.state.props = {};
  h.state.triggers.length = 0;
  h.state.sentEmails.length = 0;
  h.state.lockBusy = false;
  h.ctx.getTargetSsId_ = function () { return 'fake'; };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DQE Historical Data': [new Array(37).fill('h')].concat(DQE_ROWS),
      'Direct Call History': [DIRECT_HEADERS].concat(DIRECT_ROWS),
    },
  });
  h.ctx.NEON_WRITE_CONFIG = { alertEmail: 'ops@example.com' };
  h.ctx.BULK_NEON_BUDGET_MS_ = 270000;
}

// Fake JDBC: the "before" keys per table + date, the Direct DELETE's count,
// and every statement in order.
function fakeConn(cap) {
  function stmt(sql) {
    const binds = [];
    return {
      setString: function (i, v) { binds[i - 1] = v; },
      setInt: function (i, v) { binds[i - 1] = v; },
      executeQuery: function () {
        cap.log.push((/dqe_history/.test(sql) ? 'before-dqe ' : 'before-direct ') + binds[0]);
        const keys = ((/dqe_history/.test(sql) ? cap.dqeBefore : cap.directBefore)[binds[0]]) || [];
        let i = -1;
        return { next: function () { i++; return i < keys.length; }, getString: function () { return keys[i]; }, close: function () {} };
      },
      executeUpdate: function () { cap.log.push('delete-direct ' + binds[0]); return ((cap.directBefore[binds[0]]) || []).length; },
      execute: function () { cap.log.push('bound ' + sql.slice(0, 30)); return true; },
      close: function () {},
    };
  }
  return {
    setAutoCommit: function (v) { cap.autoCommit = v; },
    createStatement: function () {
      return {
        execute: function (s) {
          if (/^INSERT INTO direct_calls/.test(s)) cap.log.push('insert-direct-calls ' + (s.match(/\$nq\$(\d{4}-\d{2}-\d{2})\$nq\$/) || [])[1]);
          else if (/^INSERT/.test(s)) cap.log.push('upsert-direct ' + (s.match(/\$nq\$(\d{4}-\d{2}-\d{2})\$nq\$/) || [])[1]);
          else if (/^(CREATE|ALTER)/.test(s)) cap.ddl.push(s.slice(0, 40));
          return true;
        },
        close: function () {},
      };
    },
    prepareStatement: stmt,
    commit: function () { cap.commits++; if (cap.logCommits) cap.log.push('commit'); },
    rollback: function () { cap.rollbacks++; },
    close: function () { cap.closes++; },
  };
}

function wire(cap, over) {
  over = over || {};
  h.ctx.getReachableNeonConn_ = over.conn || function () { return fakeConn(cap); };
  h.ctx.mirrorInboundForDate_ = function (iso) { cap.log.push('inbound ' + iso); return over.inbound ? over.inbound(iso) : { rows: 40 }; };
  h.ctx.mirrorOutboundForDate_ = function (iso) { cap.log.push('outbound ' + iso); return { rows: 25 }; };
  h.ctx.writeDQERowsToNeon = function (rows, opts) {
    cap.log.push('dqe ' + rows.map(function (r) { return r.agentName; }).join(','));
    cap.dqeOpts.push(opts);
    if (over.dqe) return over.dqe(rows);
    return { inserted: rows.length };
  };
}
function newCap() {
  return { log: [], ddl: [], dqeOpts: [], commits: 0, rollbacks: 0, closes: 0,
           dqeBefore: { '2026-09-08': ['Anna', 'Bob', 'Gone'], '2026-09-09': ['Anna'] },
           directBefore: { '2026-09-08': ['CSR\u0001Anna', 'CSR\u0001Gone', 'Sales\u0001Gone2'], '2026-09-09': ['CSR\u0001Anna'] } };
}
function stateOf() { return JSON.parse(h.state.props.BULK_NEON_PENDING || 'null'); }
function plain(x) { return JSON.parse(JSON.stringify(x)); }
function handlers() { return h.state.triggers.map(function (t) { return t.getHandlerFunction(); }); }

test('BM-1: the bulk close queues its dates and schedules the pass a minute out', function () {
  install();
  const lines = h.call('bulkNeonQueueDates_', ['2026-09-09', '2026-09-08', 'not a date']);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /2 date\(s\) are copied to Neon in the background/);
  assert.deepEqual(stateOf().dates, ['2026-09-08', '2026-09-09']);
  assert.deepEqual(handlers(), ['runBulkNeonFinish_']);
  assert.equal(h.state.triggers[0]._spec.after, 60000);

  // A second close merges (sorted, de-duplicated) and keeps ONE trigger.
  h.call('bulkNeonQueueDates_', ['2026-09-09', '2026-09-10']);
  assert.deepEqual(stateOf().dates, ['2026-09-08', '2026-09-09', '2026-09-10']);
  assert.deepEqual(handlers(), ['runBulkNeonFinish_']);
});

test('BM-1: BULK_HOLD_NEON queues the dates without scheduling anything', function () {
  install();
  h.state.props.BULK_HOLD_NEON = 'TRUE';
  const lines = h.call('bulkNeonQueueDates_', ['2026-09-08']);
  assert.match(lines[0], /BULK_HOLD_NEON is on/);
  assert.match(lines[0], /Finish Neon copy for the last bulk run/);
  assert.deepEqual(stateOf().dates, ['2026-09-08']);
  assert.deepEqual(handlers(), [], 'held: no trigger');
  assert.deepEqual(plain(h.call('bulkNeonPendingDates_')), { '2026-09-08': true }, 'the split-tab guard sees it');
});

test('BM-1: each date is replaced inbound -> outbound -> DQE -> Direct, with before -> after and stale counts', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  const cap = newCap();
  wire(cap);
  const res = h.call('runBulkNeonFinish_');
  assert.deepEqual(plain(res), { copied: 2, done: 2, failed: 0 });
  assert.deepEqual(cap.log, [
    'inbound 2026-09-08', 'outbound 2026-09-08',
    'before-dqe 2026-09-08', 'dqe Anna,Bob',
    'before-direct 2026-09-08', 'delete-direct 2026-09-08', 'upsert-direct 2026-09-08',
    'inbound 2026-09-09', 'outbound 2026-09-09',
    'before-dqe 2026-09-09', 'dqe Anna',
    'before-direct 2026-09-09', 'delete-direct 2026-09-09', 'upsert-direct 2026-09-09',
  ], 'only the batch dates, never 09/07 or 12/01; the sheet rows of each date only');
  assert.ok(cap.dqeOpts.every(function (o) { return o && o.authoritative === true; }), 'DQE is an authoritative per-date replace');
  assert.equal(cap.autoCommit, false);
  assert.equal(cap.closes, 1, 'one connection for the pass');
  assert.equal(h.state.props.BULK_NEON_PENDING, undefined, 'state cleared when done');
  assert.deepEqual(handlers(), [], 'the one-shot trigger deleted itself and nothing is rescheduled');
  assert.equal(h.state.lockHeld, false, 'lock released');

  assert.equal(h.state.sentEmails.length, 1);
  const mail = h.state.sentEmails[0];
  assert.equal(mail.to, 'ops@example.com');
  assert.match(mail.subject, /Bulk Neon copy done: 2 date\(s\)/);
  assert.match(mail.body, /2026-09-08  DQE Neon 3 -> 2 rows \(1 stale removed\) \| Direct Neon 3 -> 2 rows \(2 stale removed\) \| direct calls list kept as it was \(no Call_Legs tab\) \| inbound 40 \| outbound 25/);
  assert.match(mail.body, /2026-09-09  DQE Neon 1 -> 1 rows \(0 stale removed\) \| Direct Neon 1 -> 1 rows \(0 stale removed\)/);
  assert.match(mail.body, /Totals: DQE 4 -> 3 \(1 stale removed\); Direct 4 -> 3 \(2 stale removed\)/);
});

test('BM-1: a date with no sheet rows leaves that table in Neon as it is', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-12']);
  const cap = newCap();
  wire(cap);
  h.call('runBulkNeonFinish_');
  assert.deepEqual(cap.log, ['inbound 2026-09-12', 'outbound 2026-09-12'], 'no DQE or Direct write, no delete');
  assert.match(h.state.sentEmails[0].body, /DQE no sheet rows \(Neon left as is\) \| Direct no sheet rows \(Neon left as is\)/);
});

test('BM-1: the time budget stops after a date and reschedules the rest', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  h.ctx.BULK_NEON_BUDGET_MS_ = -1;
  const cap = newCap();
  wire(cap);
  const res = h.call('runBulkNeonFinish_');
  assert.deepEqual(plain(res), { copied: 1, remaining: 1 }, 'always at least one date per run');
  assert.deepEqual(stateOf().dates, ['2026-09-09']);
  assert.equal(stateOf().results.length, 1, 'the copied date waits for the summary');
  assert.deepEqual(handlers(), ['runBulkNeonFinish_']);
  assert.equal(h.state.triggers[0]._spec.after, 60000);
  assert.equal(h.state.sentEmails.length, 0, 'no summary until the last date');

  h.ctx.BULK_NEON_BUDGET_MS_ = 270000;
  h.call('runBulkNeonFinish_');
  assert.equal(h.state.sentEmails.length, 1);
  assert.match(h.state.sentEmails[0].subject, /2 date\(s\)/, 'the summary covers both runs');
});

test('BM-1: Neon unreachable keeps the dates, retries in 15 minutes, then gives up with one email', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08']);
  const cap = newCap();
  wire(cap, { conn: function () { return null; } });
  const res = h.call('runBulkNeonFinish_');
  assert.equal(res.unreachable, true);
  assert.equal(res.retrying, true);
  assert.deepEqual(stateOf().dates, ['2026-09-08']);
  assert.equal(stateOf().unreachableRuns, 1);
  assert.equal(h.state.triggers[0]._spec.after, 900000);
  assert.equal(h.state.sentEmails.length, 0);

  const st = stateOf(); st.unreachableRuns = 7; h.state.props.BULK_NEON_PENDING = JSON.stringify(st);
  const res2 = h.call('runBulkNeonFinish_');
  assert.equal(res2.retrying, false);
  assert.deepEqual(handlers(), [], 'stops retrying at the cap');
  assert.equal(h.state.sentEmails.length, 1);
  assert.match(h.state.sentEmails[0].body, /Still queued: 2026-09-08/);
});

test('BM-1: Neon going away mid-date keeps that date queued', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  const cap = newCap();
  wire(cap, { dqe: function (rows) { return { inserted: 0, skipped: rows.length }; } });
  const res = h.call('runBulkNeonFinish_');
  assert.equal(res.unreachable, true);
  assert.deepEqual(stateOf().dates, ['2026-09-08', '2026-09-09'], 'nothing dropped');
});

test('BM-1: a failed date is set aside, the pass goes on, and the menu item retries it', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  const cap = newCap();
  wire(cap, { dqe: function (rows) { if (rows[0].agentName === 'Anna' && rows.length === 2) throw new Error('boom'); return { inserted: rows.length }; } });
  const res = h.call('runBulkNeonFinish_');
  assert.deepEqual(plain(res), { copied: 2, done: 2, failed: 1 });
  assert.ok(cap.log.indexOf('delete-direct 2026-09-08') >= 0, 'Direct still ran for the failed date');
  assert.ok(cap.log.indexOf('dqe Anna') >= 0, 'the next date still ran');
  const mail = h.state.sentEmails[0];
  assert.match(mail.subject, /finished with failures/);
  assert.match(mail.body, /2026-09-08 .*FAILED: DQE: boom/);
  assert.match(mail.body, /FAILED, Neon not fully updated for: 2026-09-08/);
  assert.deepEqual(stateOf().failed, { '2026-09-08': 'DQE: boom' });
  assert.deepEqual(plain(h.call('bulkNeonPendingDates_')), { '2026-09-08': true }, 'its split tab is kept');

  const cap2 = newCap();
  wire(cap2);
  const res2 = h.call('finishBulkNeonMirror');
  assert.deepEqual(plain(res2), { copied: 1, done: 1, failed: 0 });
  assert.equal(h.state.props.BULK_NEON_PENDING, undefined);
});

test('FO-261-19: the per-call Direct list is rebuilt from the Call_Legs tab in the Direct transaction', function () {
  install();
  h.state.spreadsheet.insertSheet('Call_Legs_2026-09-08');
  h.state.spreadsheet.getSheetByName('Call_Legs_2026-09-08').getRange(1, 1, 2, 3).setValues([['h', 'h', 'h'], ['a', 'b', '9/8/2026']]);
  h.state.spreadsheet.insertSheet('DO NOT EDIT!');
  h.call('bulkNeonQueueDates_', ['2026-09-08']);
  const cap = newCap();
  cap.logCommits = true;
  wire(cap);
  const seen = [];
  const real = h.ctx.dcComputeDayFromRaw_;
  h.ctx.dcComputeDayFromRaw_ = function (grid, cfg, opts) {
    seen.push({ rows: grid.length, cfg: cfg && cfg.getName(), day: opts.expectedDate.getDate(), hour: opts.expectedDate.getHours() });
    return { result: { events: [
      { callId: 'C1', agent: 'Anna', dept: 'CSR', direction: 'in', side: 'ext', callStart: '10:00:00', ringSec: 5, talkSec: 60, outcome: 'answered', inWindow: true },
      { callId: 'C2', agent: 'Anna', dept: 'CSR', direction: 'out', side: 'int', callStart: '11:00:00', ringSec: 0, talkSec: 30, outcome: 'connected', inWindow: true },
    ] } };
  };
  try { h.call('runBulkNeonFinish_'); } finally { h.ctx.dcComputeDayFromRaw_ = real; }
  assert.deepEqual(seen, [{ rows: 2, cfg: 'DO NOT EDIT!', day: 8, hour: 12 }], 'the tab, the roster, the date pinned (P-4)');
  const i = cap.log.indexOf('delete-direct 2026-09-08');
  assert.deepEqual(cap.log.slice(i), ['delete-direct 2026-09-08', 'upsert-direct 2026-09-08',
    'bound DELETE FROM direct_calls WHERE', 'insert-direct-calls 2026-09-08', 'commit'],
    'counts and the per-call list replaced, then ONE commit');
  assert.ok(cap.ddl.some(function (d) { return /^CREATE TABLE IF NOT EXISTS direct_calls/.test(d); }), 'the list table DDL runs first (autocommit)');
  assert.match(h.state.sentEmails[0].body, /Direct Neon 3 -> 2 rows \(2 stale removed\) \| direct calls listed 2 \|/);
});

test('FO-261-19: a per-call compute refusal fails the date but still replaces its counts', function () {
  install();
  h.state.spreadsheet.insertSheet('Call_Legs_2026-09-08');
  h.state.spreadsheet.getSheetByName('Call_Legs_2026-09-08').getRange(1, 1, 2, 3).setValues([['h', 'h', 'h'], ['a', 'b', '9/7/2026']]);
  h.state.spreadsheet.insertSheet('DO NOT EDIT!');
  h.call('bulkNeonQueueDates_', ['2026-09-08']);
  const cap = newCap();
  wire(cap);
  const real = h.ctx.dcComputeDayFromRaw_;
  h.ctx.dcComputeDayFromRaw_ = function () { throw new Error('Raw Data derives date 2026-09-07'); };
  let res;
  try { res = h.call('runBulkNeonFinish_'); } finally { h.ctx.dcComputeDayFromRaw_ = real; }
  assert.equal(res.failed, 1);
  assert.ok(cap.log.indexOf('upsert-direct 2026-09-08') >= 0, 'the counts still replaced');
  assert.equal(cap.log.indexOf('bound DELETE FROM direct_calls WHERE'), -1, 'the old per-call list is left alone');
  assert.match(stateOf().failed['2026-09-08'], /^Direct calls list: Raw Data derives date 2026-09-07/);
});

function seedFailed() {
  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: ['2026-09-10'], failed: { '2026-09-08': 'Direct calls list: Raw Data derives date 2026-09-07', '2026-09-09': 'DQE: boom' }, results: [], unreachableRuns: 0 });
}
function withUi(answer, fn) {
  const alerts = [];
  const real = h.ctx.SpreadsheetApp.getUi;
  h.ctx.SpreadsheetApp.getUi = function () {
    return { alert: function (title, msg, buttons) { alerts.push({ title: title, msg: msg, buttons: buttons }); return buttons === 'YN' ? answer : 'OK'; },
             ButtonSet: { OK: 'OK', YES_NO: 'YN' }, Button: { YES: 'Y', NO: 'N' } };
  };
  try { return { res: fn(), alerts: alerts }; } finally { h.ctx.SpreadsheetApp.getUi = real; }
}

test('FO-261-21: "Drop failed Neon-copy dates" gives up on the failed dates only and releases their split tabs', function () {
  install();
  seedFailed();
  const res = plain(h.call('dropFailedBulkNeonDates'));
  assert.deepEqual(res, { dropped: ['2026-09-08', '2026-09-09'] }, 'an editor run (no UI) proceeds');
  assert.deepEqual(stateOf().dates, ['2026-09-10'], 'a queued date that has not failed is untouched');
  assert.deepEqual(stateOf().failed, {});
  assert.deepEqual(plain(h.call('bulkNeonPendingDates_')), { '2026-09-10': true }, 'the dropped dates no longer hold their tabs');
  assert.equal(h.state.lockHeld, false, 'lock released');
  assert.deepEqual(handlers(), [], 'nothing scheduled, nothing written to Neon');

  install();
  assert.deepEqual(plain(h.call('dropFailedBulkNeonDates')), { dropped: [] }, 'nothing failed: nothing to drop');
});

test('FO-261-21: from the menu it asks first, names each date and why, and No keeps them', function () {
  install();
  seedFailed();
  const no = withUi('N', function () { return plain(h.call('dropFailedBulkNeonDates')); });
  assert.equal(no.res.cancelled, true);
  assert.match(no.alerts[0].msg, /2026-09-08: Direct calls list: Raw Data derives date 2026-09-07/);
  assert.match(no.alerts[0].msg, /Neon keeps whatever it holds/);
  assert.deepEqual(Object.keys(stateOf().failed).sort(), ['2026-09-08', '2026-09-09'], 'No keeps them');
  const yes = withUi('Y', function () { return plain(h.call('dropFailedBulkNeonDates')); });
  assert.deepEqual(yes.res.dropped, ['2026-09-08', '2026-09-09']);
  assert.match(yes.alerts[1].msg, /Dropped 2 date\(s\)/);

  install();
  seedFailed();
  h.state.lockBusy = true;
  assert.equal(plain(h.call('dropFailedBulkNeonDates')).busy, true, 'another import holds the lock: nothing changes');
  assert.equal(Object.keys(stateOf().failed).length, 2);
});

test('FO-261-22: the end-pass hands Logger one finished string, so no count prints as "1.0"', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  h.ctx.BULK_NEON_BUDGET_MS_ = -1;
  const cap = newCap();
  wire(cap);
  const calls = [];
  const real = h.ctx.Logger;
  h.ctx.Logger = { log: function () { calls.push(Array.prototype.slice.call(arguments)); } };
  try { h.call('runBulkNeonFinish_'); } finally { h.ctx.Logger = real; }
  const mine = calls.filter(function (c) { return /^\[bulk-neon\]/.test(String(c[0])); });
  assert.ok(mine.length >= 2);
  assert.ok(mine.every(function (c) { return c.length === 1; }), 'one finished string per call');
  assert.ok(mine.some(function (c) { return /1 date\(s\) copied this run; 1 left/.test(c[0]); }), mine.map(String).join('\n'));
});

test('BM-1: the span read keeps the per-row date filter on an out-of-order sheet (INV-67)', function () {
  install();
  const ss = h.state.spreadsheet;
  const got = h.call('bnRowsForDates_', ss.getSheetByName('DQE Historical Data'), 2, 37, { '2026-09-08': true, '2026-09-09': true });
  assert.deepEqual(plain(Object.keys(got).sort()), ['2026-09-08', '2026-09-09']);
  assert.deepEqual(plain(got['2026-09-08'].map(function (r) { return r[2]; })), ['Anna', 'Bob'], '12/01 inside the span is filtered out');
  assert.deepEqual(plain(h.call('bnRowsForDates_', ss.getSheetByName('DQE Historical Data'), 2, 37, { '2025-01-01': true })), {},
    'no matching date: nothing read past the date column');
});

test('BM-1: the callers -- the bulk close, the archive that closes a bulk run, the split-tab guard, the menu', function () {
  const auto = fs.readFileSync(path.join(DIR, 'autoImport.js'), 'utf8');
  const close = auto.slice(auto.indexOf('BM-1: the bulk path rebuilds DQE and Direct'), auto.indexOf('BA-2: close the run BEFORE the sort'));
  assert.match(close, /bulkNeonQueueDates_\(queue\)/);
  assert.match(close, /if \(neonLines\) \{[\s\S]*\} else \{[\s\S]*backfillDQEHistoryUpsert\(\)/, 'the hand-run reminders are only the fallback');
  const arch = auto.slice(auto.indexOf('function processBatchArchive'));
  assert.match(arch.slice(0, arch.indexOf('BA-2: the bulk queue sorts AFTER')), /deleteProperty\("bulkQueue"\)[\s\S]*bulkNeonQueueDates_\(bQueue\)/);
  const split = fs.readFileSync(path.join(DIR, 'splitMultiDay.js'), 'utf8');
  const rm = split.slice(split.indexOf('function removeRebuiltSplitTabs'));
  assert.ok(rm.indexOf('bulkNeonPendingDates_()') > 0 && rm.indexOf('bulkNeonPendingDates_()') < rm.indexOf('ss.deleteSheet'),
    'the guard runs before any tab is deleted');
  const menu = fs.readFileSync(path.join(DIR, 'CDR Tools.js'), 'utf8');
  assert.match(menu, /'Finish Neon copy for the last bulk run', 'finishBulkNeonMirror'/);
  assert.match(menu, /'Drop failed Neon-copy dates', 'dropFailedBulkNeonDates'/, 'FO-261-21');
});
