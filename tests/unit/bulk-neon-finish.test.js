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
  assert.ok(rm.indexOf('bulkNeonPendingDatesStrict_()') > 0 && rm.indexOf('bulkNeonPendingDatesStrict_()') < rm.indexOf('ss.deleteSheet'),
    'the guard runs before any tab is deleted');
  assert.ok(!/[^A-Za-z_]bulkNeonPendingDates_\(\)/.test(rm.slice(0, rm.indexOf('ss.deleteSheet'))),
    'BRS-10: never the lenient reader -- it answers {} for a queue it could not read');
  const menu = fs.readFileSync(path.join(DIR, 'CDR Tools.js'), 'utf8');
  assert.match(menu, /'Finish Neon copy for the last bulk run', 'finishBulkNeonMirror'/);
  assert.match(menu, /'Drop failed Neon-copy dates', 'dropFailedBulkNeonDates'/, 'FO-261-21');
});

// ---------------------------------------------------------------------------
// BRS-1 / BRS-5 / BRS-6 (broad-scan 2026-12-18). The queue used to live in ONE
// property; past about 60 dates its results outgrew the per-value cap, the
// save threw after the date was copied, and the run -- which had already
// deleted its own trigger -- ended with no email and no Health row.
// ---------------------------------------------------------------------------
function daysFrom(startIso, n) {
  const out = [];
  const d = new Date(startIso + 'T12:00:00Z');
  for (let i = 0; i < n; i++) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}
function fullState() { return h.call('bnStateRead_'); }
function stateKeys() { return Object.keys(h.state.props).filter(function (k) { return /^BULK_NEON_PENDING/.test(k); }).sort(); }
function healthRows() {
  const rows = [];
  h.ctx.logPipelineHealthWithFallback_ = function (ss, p) { rows.push({ ss: ss, step: p.step, status: p.status, rows: p.rows, notes: p.notes }); };
  return rows;
}
// Every date fails each step with a long error: the worst case for state size.
function wireAllFail(cap) {
  wire(cap, {
    inbound: function () { throw new Error('inbound refused ' + 'x'.repeat(600)); },
    dqe: function () { return { inserted: 0 }; },
  });
}

test('BRS-1: 365 queued dates copy to the end -- the state spans several properties and no date is lost', function () {
  install();
  const rows = healthRows();
  const dates = daysFrom('2025-01-01', 365);
  const lines = h.call('bulkNeonQueueDates_', dates);
  assert.match(lines[0], /365 date\(s\) are copied to Neon in the background/);
  assert.equal(fullState().dates.length, 365);
  const cap = newCap();
  wire(cap);
  let maxParts = 0, maxValue = 0, runs = 0, res;
  const seenState = h.ctx.bnStateSave_;
  h.ctx.bnStateSave_ = function (st) {
    const out = seenState(st);
    maxParts = Math.max(maxParts, stateKeys().length);
    stateKeys().forEach(function (k) { maxValue = Math.max(maxValue, h.state.props[k].length); });
    return out;
  };
  try {
    do { res = h.call('runBulkNeonFinish_'); runs++; } while (res.remaining && runs < 5);
  } finally { h.ctx.bnStateSave_ = seenState; }
  assert.deepEqual(plain(res), { copied: 365, done: 365, failed: 0 });
  assert.ok(maxParts >= 2, 'the state really was split (parts: ' + maxParts + ')');
  assert.ok(maxValue <= 9 * 1024, 'no part is over the per-value cap (largest ' + maxValue + ')');
  assert.deepEqual(stateKeys(), [], 'head and every overflow part are cleared at the end');
  assert.equal(cap.log.filter(function (l) { return /^inbound /.test(l); }).length, 365, 'each date copied exactly once');
  const subjects = h.state.sentEmails.map(function (m) { return m.subject; });
  assert.deepEqual(subjects, [
    '[CDR Import] Bulk Neon copy in progress: 150 more date(s)',
    '[CDR Import] Bulk Neon copy in progress: 150 more date(s)',
    '[CDR Import] Bulk Neon copy done: 365 date(s)',
  ]);
  assert.match(h.state.sentEmails[1].body, /150 were reported earlier\); 65 are left/);
  assert.match(h.state.sentEmails[2].body, /365 date\(s\) \(300 were reported in earlier emails; this one lists the last 65\)/);
  const listed = h.state.sentEmails.map(function (m) { return (m.body.match(/^20\d\d-\d\d-\d\d/gm) || []).length; });
  assert.deepEqual(listed, [150, 150, 65], 'every date has its own line in exactly one email');
  assert.deepEqual(plain(rows.map(function (r) { return [r.step, r.status, r.rows]; })), [['bulkNeonCopy', 'success', 365]]);
  assert.equal(rows[0].ss, null, 'logged through the open-by-id fallback (no bound workbook in a trigger run)');
});

test('BRS-1: the worst case -- every date failing with long errors -- still saves, and the summary names every failed date', function () {
  install();
  const rows = healthRows();
  const dates = daysFrom('2025-03-01', 120);
  h.call('bulkNeonQueueDates_', dates);
  const cap = newCap();
  wireAllFail(cap);
  const res = h.call('runBulkNeonFinish_');
  assert.deepEqual(plain(res), { copied: 120, done: 120, failed: 120 });
  const st = fullState();
  assert.equal(Object.keys(st.failed).length, 120, 'every failed date is kept for the retry');
  assert.ok(stateKeys().length >= 2, 'the failed map alone needs more than one property');
  Object.keys(st.failed).forEach(function (d) { assert.ok(st.failed[d].length < 1500, 'error text is capped per step'); });
  assert.match(h.state.sentEmails[0].subject, /finished with failures: 120 date\(s\)/);
  assert.ok(h.state.sentEmails[0].body.indexOf(dates[119]) > 0 && h.state.sentEmails[0].body.indexOf(dates[0]) > 0);
  assert.equal(rows[rows.length - 1].status, 'failure');
  assert.match(rows[rows.length - 1].notes, /120 of 120 date\(s\) were not fully copied/);

  // Dropping them by hand clears the red row and every part.
  const dropped = h.call('dropFailedBulkNeonDates');
  assert.equal(dropped.dropped.length, 120);
  assert.deepEqual(stateKeys(), []);
  assert.equal(rows[rows.length - 1].status, 'success');
});

test('BRS-1: a small state is still ONE plain-JSON property (the format before the split)', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  assert.deepEqual(stateKeys(), ['BULK_NEON_PENDING']);
  assert.deepEqual(JSON.parse(h.state.props.BULK_NEON_PENDING).dates, ['2026-09-08', '2026-09-09']);
  // ...and a state written by the old code reads back.
  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: ['2026-09-08'], failed: { '2026-09-07': 'x' }, results: [] });
  assert.deepEqual(plain(Object.keys(h.call('bulkNeonPendingDatesStrict_')).sort()), ['2026-09-07', '2026-09-08']);
});

test('BRS-1: a shrinking state deletes the parts it no longer uses', function () {
  install();
  h.call('bulkNeonQueueDates_', daysFrom('2024-01-01', 900));
  const parts = stateKeys().length;
  assert.ok(parts >= 2);
  const st = fullState();
  st.dates = st.dates.slice(0, 700);
  h.call('bnStateWrite_', st);
  assert.ok(stateKeys().length < parts || parts === 2, 'fewer parts after shrinking');
  assert.equal(fullState().dates.length, 700);
  st.dates = st.dates.slice(0, 3);
  h.call('bnStateWrite_', st);
  assert.deepEqual(stateKeys(), ['BULK_NEON_PENDING'], 'back to one plain property');
  assert.equal(h.state.props.BULK_NEON_PENDING.charAt(0), '{');
});

test('BRS-1: a queue that cannot be read is REPORTED and left alone -- never read as "nothing queued"', function () {
  install();
  const rows = healthRows();
  h.call('bulkNeonQueueDates_', daysFrom('2024-01-01', 900));
  const before = stateKeys();
  delete h.state.props.BULK_NEON_PENDING_2;   // a part lost
  assert.throws(function () { h.call('bulkNeonPendingDatesStrict_'); }, /could not be read: part of it is missing/);
  assert.deepEqual(plain(h.call('bulkNeonPendingDates_')), {}, 'the split-tab guard (a person\'s click) reads it as empty');
  const cap = newCap();
  wire(cap);
  const res = h.call('runBulkNeonFinish_');
  assert.equal(res.stopped, true);
  assert.match(res.why, /could not be read/);
  assert.equal(cap.log.length, 0, 'nothing was copied');
  assert.deepEqual(stateKeys(), before.filter(function (k) { return k !== 'BULK_NEON_PENDING_2'; }), 'the stored parts are left for a person to look at');
  assert.equal(h.state.sentEmails.length, 1);
  assert.match(h.state.sentEmails[0].subject, /Bulk Neon copy stopped/);
  assert.deepEqual(plain(rows.map(function (r) { return [r.step, r.status]; })), [['bulkNeonCopy', 'failure']]);
  assert.deepEqual(handlers(), [], 'no retry loop on a queue it cannot read');
  // Queueing more dates onto it is refused too (the caller prints the hand-run reminders).
  assert.equal(h.call('bulkNeonQueueDates_', ['2026-09-08']), null);

  // Not JSON at all.
  install();
  h.state.props.BULK_NEON_PENDING = '{"dates":["2026-09-08"';
  assert.throws(function () { h.call('bnStateRead_'); }, /could not be read/);
  assert.equal(h.state.props.BULK_NEON_PENDING, '{"dates":["2026-09-08"', 'untouched');
});

test('BRS-1: progress that cannot be saved stops the pass with an email and a failure row, and does not reschedule', function () {
  install();
  const rows = healthRows();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  const cap = newCap();
  wire(cap);
  let saves = 0, res;
  const realSave = h.ctx.bnStateSave_;
  h.ctx.bnStateSave_ = function () { saves++; return 'Argument too large: value'; };
  try { res = h.call('runBulkNeonFinish_'); } finally { h.ctx.bnStateSave_ = realSave; }
  assert.equal(res.stopped, true);
  assert.equal(res.copied, 1);
  assert.equal(saves, 1, 'stops at the first date it cannot record');
  assert.deepEqual(cap.log.filter(function (l) { return /^inbound /.test(l); }), ['inbound 2026-09-08'], 'the second date is not started');
  assert.deepEqual(stateOf().dates, ['2026-09-08', '2026-09-09'], 'the stored queue still names both dates');
  assert.deepEqual(handlers(), [], 'no trigger: a loop that cannot save would redo the same date forever');
  assert.match(h.state.sentEmails[0].body, /progress could not be saved \(Argument too large: value\) after copying 2026-09-08/);
  assert.match(h.state.sentEmails[0].body, /Copying a date again is safe/);
  assert.deepEqual(plain(rows.map(function (r) { return [r.step, r.status, r.rows]; })), [['bulkNeonCopy', 'failure', 1]]);
  assert.match(h.call('bnResultText_', res), /stopped/i);
});

test('BRS-1: bnStateSave_ retries once and returns the error text instead of throwing', function () {
  install();
  const real = h.ctx.bnStateWrite_;
  let calls = 0;
  try {
    h.ctx.bnStateWrite_ = function (st) { calls++; if (calls === 1) throw new Error('transient'); return real(st); };
    assert.equal(h.call('bnStateSave_', { dates: ['2026-09-08'], failed: {}, results: [], unreachableRuns: 0, queuedAt: null, emailed: 0 }), null);
    assert.equal(calls, 2);
    h.ctx.bnStateWrite_ = function () { throw new Error('still down'); };
    assert.equal(h.call('bnStateSave_', { dates: ['2026-09-08'], failed: {}, results: [] }), 'still down');
  } finally { h.ctx.bnStateWrite_ = real; }
});

test('BRS-1: an unexpected error inside the pass is reported, not lost with the deleted trigger', function () {
  install();
  const rows = healthRows();
  h.call('bulkNeonQueueDates_', ['2026-09-08']);
  const cap = newCap();
  wire(cap);
  const realDdl = h.ctx.dcEnsureNeonTable_;
  h.ctx.dcEnsureNeonTable_ = function () { throw new Error('DDL refused'); };
  let res;
  try { res = h.call('runBulkNeonFinish_'); } finally { h.ctx.dcEnsureNeonTable_ = realDdl; }
  assert.equal(res.stopped, true);
  assert.match(h.state.sentEmails[0].body, /DDL refused/);
  assert.equal(rows[0].status, 'failure');
  assert.deepEqual(stateOf().dates, ['2026-09-08'], 'still queued for the menu item');
});

test('BRS-1: giving up on an unreachable Neon logs a failure row; a retrying run does not', function () {
  install();
  const rows = healthRows();
  h.call('bulkNeonQueueDates_', ['2026-09-08']);
  const cap = newCap();
  wire(cap, { conn: function () { return null; } });
  h.call('runBulkNeonFinish_');
  assert.equal(rows.length, 0, 'still retrying: nothing to flag yet');
  const st = stateOf(); st.unreachableRuns = 7; h.state.props.BULK_NEON_PENDING = JSON.stringify(st);
  h.call('runBulkNeonFinish_');
  assert.deepEqual(plain(rows.map(function (r) { return [r.step, r.status]; })), [['bulkNeonCopy', 'failure']]);
  assert.match(rows[0].notes, /Neon unreachable 8 runs in a row; 1 date\(s\) still queued/);
});

test('BRS-1: the overflow parts are registered engine state, and the Health step ages like any step with a success row', function () {
  const reg = loadGas({ project: 'cdr-import', files: ['propRegistry.js'] });
  assert.equal(reg.call('cdrImportPropRegistryGroup_', 'BULK_NEON_PENDING'), 'engine');
  assert.equal(reg.call('cdrImportPropRegistryGroup_', 'BULK_NEON_PENDING_2'), 'engine');
  assert.equal(reg.call('cdrImportPropRegistryGroup_', 'BULK_NEON_PENDING_17'), 'engine');
  assert.equal(reg.call('cdrImportPropRegistryGroup_', 'BULK_NEON_PENDING_x'), null, 'only numbered parts');
  const health = fs.readFileSync(path.join(DIR, '..', 'department-dashboard', 'SystemHealth.gs'), 'utf8');
  const list = health.slice(health.indexOf('var HEALTH_FAILURE_ONLY_STEPS_ = ['), health.indexOf('function healthFailureOnlyStep_'));
  assert.doesNotMatch(list, /bulkNeonCopy/, 'it logs success rows, so it is NOT failure-only: a failed copy stays red until retried or dropped');
});

test('BRS-5: the menu run reads the queue UNDER the lock, so it cannot overwrite a background run\'s progress', function () {
  install();
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  const cap = newCap();
  wire(cap);
  // The background run finishes 09-08 while the menu click waits for the lock.
  const lockSvc = h.ctx.LockService;
  const realGet = lockSvc.getScriptLock;
  lockSvc.getScriptLock = function () {
    const lock = realGet.call(lockSvc);
    const tryLock = lock.tryLock;
    lock.tryLock = function (ms) {
      const st = stateOf(); st.dates = ['2026-09-09']; st.results = [{ iso: '2026-09-08', errors: [] }];
      h.state.props.BULK_NEON_PENDING = JSON.stringify(st);
      return tryLock.call(lock, ms);
    };
    return lock;
  };
  try {
    const res = h.call('finishBulkNeonMirror');
    assert.equal(res.copied, 1, 'only the date still queued');
    assert.deepEqual(cap.log.filter(function (l) { return /^inbound /.test(l); }), ['inbound 2026-09-09'], '09-08 is not copied a second time');
  } finally {
    lockSvc.getScriptLock = realGet;
  }
  const src = fs.readFileSync(path.join(DIR, 'bulkNeonFinish.js'), 'utf8');
  const fn = src.slice(src.indexOf('function finishBulkNeonMirror'), src.indexOf('function dropFailedBulkNeonDates'));
  assert.ok(fn.indexOf('tryLock(') > 0 && fn.indexOf('tryLock(') < fn.indexOf('bnStateRead_()'), 'source order: lock, then read');
});

test('BRS-6: clearing an "empty" date refuses when DQE Historical Data is missing or empty -- nothing proves the date is empty', function () {
  install();
  const cap = newCap();
  wire(cap);
  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: [], failed: { '2026-09-08': 'dqe: nothing in the sheet' }, results: [] });
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Direct Call History': [DIRECT_HEADERS].concat(DIRECT_ROWS) } });
  let alerts = [];
  const ui = { ButtonSet: { OK: 'OK', YES_NO: 'YES_NO' }, Button: { OK: 'OK', YES: 'YES', NO: 'NO' },
    prompt: function () { return { getSelectedButton: function () { return 'OK'; }, getResponseText: function () { return '2026-09-08'; } }; },
    alert: function (t, m) { alerts.push(m); return 'YES'; } };
  const realUi = h.ctx.SpreadsheetApp.getUi;
  h.ctx.SpreadsheetApp.getUi = function () { return ui; };
  try {
    const res = h.call('clearEmptyDqeDateFromNeon');
    assert.deepEqual(plain(res), { refused: 'no-dqe-sheet', iso: '2026-09-08' });
    assert.match(alerts[alerts.length - 1], /was not found[\s\S]*Nothing was cleared/);
    assert.equal(cap.log.length, 0, 'Neon was never asked');

    alerts = [];
    h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': [new Array(37).fill('h')] } });
    const res2 = h.call('clearEmptyDqeDateFromNeon');
    assert.equal(res2.refused, 'no-dqe-sheet');
    assert.match(alerts[alerts.length - 1], /holds no rows at all/);
  } finally {
    h.ctx.SpreadsheetApp.getUi = realUi;
  }
});

// ── NCK-1 (cycle 262, Expansion H3 / G7): the post-rebuild checks ───────────
// "Answered calls with 0:00:00 talk" is the signature of a rebuild from a
// source without talk fields (Aug 5-13 2026), and a duplicate (date, agent)
// row is collapsed by Neon's key. Both used to be editor-run from memory; the
// copy now runs them on the rows it is about to copy and says so in its
// summary. They warn; they never block the copy.

test('NCK-1: the checks -- zero talk needs answered calls, a blank or 0:00 talk counts, and a duplicate is counted once per agent', function () {
  const row = function (agent, answered, ttt) { const r = dqeRow('09/08/2026', agent); r[7] = answered; r[8] = ttt; return r; };
  const c = plain(h.call('bnDqeChecks_', [
    row('Anna', 5, '0:10:00'), row('Bob', 4, '0:00:00'), row('Cal', 0, '0:00:00'), row('Dee', 2, ''), row('Eve', 1, '00:00'),
    row('Fay', 3, '0:00:01'), row('Bob', 1, '0:01:00'), row('Bob', 1, '0:01:00'), row('A_Q_CSR', 0, '0:00:00'), row('', 9, '0:00:00'),
  ]));
  assert.deepEqual([c.zeroTalk, c.zeroTalkNames], [3, ['Bob', 'Dee', 'Eve']], 'Cal answered nothing; Fay talked for a second');
  assert.deepEqual([c.duplicates, c.duplicateNames], [1, ['Bob']], 'three rows for one agent are ONE duplicate');
  assert.deepEqual(plain(h.call('bnDqeChecks_', [])), { zeroTalk: 0, zeroTalkNames: [], duplicates: 0, duplicateNames: [] });

  const warn = function (ch) { return plain(h.call('bnDqeWarnings_', ch)); };
  assert.deepEqual(warn({ zeroTalk: 2, zeroTalkNames: ['a', 'b'], duplicates: 0, duplicateNames: [] }), [],
    'one or two such rows a date is the normal shape');
  const w = warn({ zeroTalk: 9, zeroTalkNames: ['a', 'b', 'c'], duplicates: 2, duplicateNames: ['x', 'y'] });
  assert.equal(w.length, 2);
  assert.match(w[0], /^9 agent rows answered calls with 0:00:00 talk \(a, b, c, …\)/);
  assert.match(w[1], /^2 agent\(s\) have more than one row for the date \(x, y\) -- Neon keeps one; run previewDqeDuplicateMerge/);
});

test('NCK-1: a date that trips a check is still copied, and its warning is in the summary, the subject and the Health note', function () {
  install();
  const zero = function (agent) { const r = dqeRow('09/08/2026', agent); r[8] = '0:00:00'; return r; };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'DQE Historical Data': [new Array(37).fill('h'), zero('Anna'), zero('Bob'), zero('Cal'), dqeRow('09/08/2026', 'Anna'), dqeRow('09/09/2026', 'Anna')],
    'Direct Call History': [DIRECT_HEADERS].concat(DIRECT_ROWS),
  } });
  const health = [];
  h.ctx.logPipelineHealthWithFallback_ = function (ss, ev) { health.push(ev); };
  h.call('bulkNeonQueueDates_', ['2026-09-08', '2026-09-09']);
  const cap = newCap();
  wire(cap);
  let res;
  try { res = plain(h.call('runBulkNeonFinish_')); } finally { delete h.ctx.logPipelineHealthWithFallback_; }
  assert.deepEqual(res, { copied: 2, done: 2, failed: 0 }, 'a warning is not a failure');
  assert.ok(cap.log.indexOf('dqe Anna,Bob,Cal,Anna') !== -1, 'the date was copied all the same');
  const mail = h.state.sentEmails[0];
  assert.match(mail.subject, /Bulk Neon copy done: 2 date\(s\) — 1 with warnings/);
  assert.match(mail.body, /2026-09-08  DQE [^\n]*\n {4}WARNING: 3 agent rows answered calls with 0:00:00 talk \(Anna, Bob, Cal\)[^\n]*\n {4}WARNING: 1 agent\(s\) have more than one row for the date \(Anna\)/);
  assert.match(mail.body, /1 date\(s\) above carry a WARNING from the post-rebuild checks\. They were copied all the same/);
  assert.doesNotMatch(mail.body.split('2026-09-09  DQE')[1].split('\n')[0], /WARNING/, 'the sound date carries none');
  const row = health.filter(function (e) { return e.step === 'bulkNeonCopy'; }).pop();
  assert.equal(row.status, 'success');
  assert.match(row.notes, /2 date\(s\) copied to Neon; 1 with a post-rebuild WARNING/);
  assert.equal(h.state.props.BULK_NEON_PENDING, undefined);
});

test('NCK-1: the warned count survives a budget pause, and a clean pass says nothing', function () {
  install();
  const st = plain(h.call('bnStateRead_'));
  assert.equal(st.warned, 0);
  h.state.props.BULK_NEON_PENDING = JSON.stringify({ dates: ['2026-09-09'], failed: {}, results: [], emailed: 0, warned: 2 });
  assert.equal(plain(h.call('bnStateRead_')).warned, 2);
  const health = [];
  h.ctx.logPipelineHealthWithFallback_ = function (ss, ev) { health.push(ev); };
  const cap = newCap();
  wire(cap);
  try { h.call('runBulkNeonFinish_'); } finally { delete h.ctx.logPipelineHealthWithFallback_; }
  assert.match(health.pop().notes, /; 2 with a post-rebuild WARNING/, 'dates warned before the pause are still counted');
  assert.doesNotMatch(h.state.sentEmails[0].subject, /warnings/, 'this part of the summary has none of its own');

  install();
  h.call('bulkNeonQueueDates_', ['2026-09-09']);
  wire(newCap());
  h.ctx.logPipelineHealthWithFallback_ = function (ss, ev) { health.push(ev); };
  try { h.call('runBulkNeonFinish_'); } finally { delete h.ctx.logPipelineHealthWithFallback_; }
  assert.equal(health.pop().notes, '1 date(s) copied to Neon');
  assert.doesNotMatch(h.state.sentEmails[0].body, /WARNING/);
});
