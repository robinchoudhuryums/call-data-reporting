'use strict';

// NC-1 (owner 2026-12-15): "Clear an empty date from Neon" (cdr-import,
// bulkNeonFinish.js::clearEmptyDqeDateFromNeon). The bulk end-pass leaves
// Neon alone for a date the sheet holds no rows for, so a closed day rebuilt
// to nothing kept its old dqe_history rows. This tool deletes them, and only
// them, on a person's confirmation. Pinned here: it refuses while the sheet
// holds any row for the date (the sheet is authoritative), refuses a bad date,
// a busy lock and an unreachable Neon; previews the exact rows and deletes
// nothing on No; on Yes deletes only that date, in one transaction, and rolls
// back if the delete removed a different number of rows than it showed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { queryTimeout } = require('../harness/fakeJdbc');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const h = loadGas({ project: 'cdr-import',
  files: ['neonWrite.js', 'directCallMetrics.js', 'NeonMirror.js', 'bulkNeonFinish.js'] });

function dqeRow(date, agent) {
  const r = new Array(37).fill('');
  r[0] = 'May 2026'; r[1] = date; r[2] = agent; r[3] = '1001';
  return r;
}

function install() {
  h.state.props = {};
  h.state.triggers.length = 0;
  h.state.lockBusy = false;
  h.ctx.getTargetSsId_ = function () { return 'fake'; };
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      // 5/25 has no rows (out of order on purpose: a later date sits before
      // an earlier one); 5/26 does.
      'DQE Historical Data': [new Array(37).fill('h'),
        dqeRow('05/22/2026', 'Anna'), dqeRow('05/26/2026', 'Anna'),
        dqeRow('05/22/2026', 'Bob'), dqeRow('05/26/2026', 'Bob')],
    },
  });
}

// Fake JDBC: Neon's dqe_history agent names per date, and every statement.
function fakeConn(cap) {
  return {
    prepareStatement: function (sql) {
      const binds = [];
      return {
        setString: function (i, v) { binds[i - 1] = v; },
        setQueryTimeout: queryTimeout(function (s) { cap.timeouts.push(s); }),
        executeQuery: function () {
          cap.log.push('select ' + binds[0]);
          const keys = cap.neon[binds[0]] || [];
          let i = -1;
          return { next: function () { i++; return i < keys.length; }, getString: function () { return keys[i]; }, close: function () {} };
        },
        executeUpdate: function () {
          if (cap.throwOnDelete) throw new Error('boom');
          cap.log.push(sql.replace(/\s+/g, ' ') + ' :: ' + binds[0]);
          const n = cap.deleteCount != null ? cap.deleteCount : (cap.neon[binds[0]] || []).length;
          return n;
        },
        close: function () {},
      };
    },
    setAutoCommit: function (v) { cap.autoCommit = v; },
    commit: function () { cap.commits++; },
    rollback: function () { cap.rollbacks++; },
    close: function () { cap.closes++; },
  };
}
function newCap() {
  return { log: [], timeouts: [], commits: 0, rollbacks: 0, closes: 0, autoCommit: true,
           neon: { '2026-05-25': ['Anna', 'Bob', 'Cal'], '2026-05-26': ['Anna', 'Bob'] } };
}
function wire(cap, unreachable) {
  h.ctx.getReachableNeonConn_ = function () { return unreachable ? null : fakeConn(cap); };
}

// A scripted UI: the prompt returns `date`, a YES_NO alert returns `answer`.
function withUi(date, answer, fn) {
  const alerts = [];
  const real = h.ctx.SpreadsheetApp.getUi;
  h.ctx.SpreadsheetApp.getUi = function () {
    return {
      prompt: function () {
        return { getSelectedButton: function () { return date == null ? 'CANCEL' : 'OK'; },
                 getResponseText: function () { return date; } };
      },
      alert: function (title, msg, buttons) { alerts.push({ msg: msg, buttons: buttons }); return buttons === 'YN' ? answer : 'OK'; },
      ButtonSet: { OK: 'OK', YES_NO: 'YN', OK_CANCEL: 'OC' },
      Button: { YES: 'Y', NO: 'N', OK: 'OK', CANCEL: 'CANCEL' },
    };
  };
  try { return { res: JSON.parse(JSON.stringify(fn())), alerts: alerts }; } finally { h.ctx.SpreadsheetApp.getUi = real; }
}

test('NC-1: Yes deletes only that date from dqe_history, in one committed transaction', function () {
  install();
  const cap = newCap();
  wire(cap);
  const out = withUi('2026-05-25', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { cleared: 3, iso: '2026-05-25' });
  assert.deepEqual(cap.log, ['select 2026-05-25',
    'DELETE FROM dqe_history WHERE call_date = ?::date :: 2026-05-25']);
  assert.equal(cap.autoCommit, false, 'the delete runs inside a transaction');
  assert.equal(cap.commits, 1);
  assert.equal(cap.rollbacks, 0);
  assert.equal(cap.closes, 1, 'the connection is closed');
  assert.deepEqual(cap.timeouts, [30], 'the delete is bounded by setQueryTimeout (INV-56), never a URL property');
  assert.match(out.alerts[0].msg, /3 DQE row\(s\)[\s\S]*Anna, Bob, Cal/, 'the confirmation names the exact rows');
  assert.equal(out.alerts[0].buttons, 'YN');
  assert.match(out.alerts[1].msg, /Company Holidays/, 'the done message points at the holiday tab');
  assert.equal(h.state.lockHeld, false, 'lock released');
});

test('NC-1: an M/D/YYYY date resolves to the same ISO date', function () {
  install();
  const cap = newCap();
  wire(cap);
  const out = withUi('5/25/2026', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { cleared: 3, iso: '2026-05-25' });
});

test('NC-1: refuses while DQE Historical Data holds any row for the date -- the sheet is authoritative', function () {
  install();
  const cap = newCap();
  wire(cap);
  const out = withUi('2026-05-26', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { refused: 'sheet-has-rows', iso: '2026-05-26', sheetRows: 2 });
  assert.deepEqual(cap.log, [], 'Neon is never read, let alone written');
  assert.match(out.alerts[0].msg, /re-import the date/);
  assert.equal(h.state.lockHeld, false);
});

test('NC-1: No at the confirmation deletes nothing', function () {
  install();
  const cap = newCap();
  wire(cap);
  const out = withUi('2026-05-25', 'N', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { cancelled: true, iso: '2026-05-25', neonRows: 3 });
  assert.deepEqual(cap.log, ['select 2026-05-25']);
  assert.equal(cap.commits, 0);
  assert.equal(cap.closes, 1);
});

test('NC-1: a delete that matches a different count than the preview rolls back', function () {
  install();
  const cap = newCap();
  cap.deleteCount = 4;
  wire(cap);
  const out = withUi('2026-05-25', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { rolledBack: true, iso: '2026-05-25', deleted: 4, previewed: 3 });
  assert.equal(cap.commits, 0);
  assert.equal(cap.rollbacks, 1);
  assert.match(out.alerts[1].msg, /Nothing was cleared/);
});

test('NC-1: a failing delete rolls back and says nothing was cleared', function () {
  install();
  const cap = newCap();
  cap.throwOnDelete = true;
  wire(cap);
  const out = withUi('2026-05-25', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { error: 'boom', iso: '2026-05-25' });
  assert.equal(cap.commits, 0);
  assert.equal(cap.rollbacks, 1);
  assert.equal(cap.closes, 1);
  assert.equal(h.state.lockHeld, false);
});

test('NC-1: nothing in Neon for the date -- nothing to clear', function () {
  install();
  const cap = newCap();
  wire(cap);
  const out = withUi('2026-05-24', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); });
  assert.deepEqual(out.res, { nothing: true, iso: '2026-05-24' });
  assert.equal(out.alerts.length, 1, 'no confirmation is asked');
  assert.equal(cap.commits, 0);
});

test('NC-1: a bad date, a cancelled prompt, a busy lock, an unreachable Neon, and an editor run all clear nothing', function () {
  install();
  const cap = newCap();
  wire(cap);
  assert.deepEqual(withUi('May 25', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); }).res, { badDate: 'May 25' });
  assert.deepEqual(withUi('45726', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); }).res, { badDate: '45726' });
  assert.deepEqual(withUi(null, 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); }).res, { cancelled: true });

  h.state.lockBusy = true;
  assert.deepEqual(withUi('2026-05-25', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); }).res, { busy: true });
  h.state.lockBusy = false;

  wire(cap, true);
  assert.deepEqual(withUi('2026-05-25', 'Y', function () { return h.call('clearEmptyDqeDateFromNeon'); }).res,
    { unreachable: true, iso: '2026-05-25' });
  assert.equal(h.state.lockHeld, false);

  // No UI (an editor run): the tool needs the prompt and the confirmation.
  const real = h.ctx.SpreadsheetApp.getUi;
  h.ctx.SpreadsheetApp.getUi = function () { throw new Error('no ui'); };
  try { assert.deepEqual(JSON.parse(JSON.stringify(h.call('clearEmptyDqeDateFromNeon'))), { needsUi: true }); }
  finally { h.ctx.SpreadsheetApp.getUi = real; }
  assert.deepEqual(cap.log, [], 'none of these reached Neon');
  assert.equal(cap.commits, 0);
});

test('NC-1: the tool is on CDR Tools -> Bulk Export', function () {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..',
    'apps-script', 'cdr-import', 'CDR Tools.js'), 'utf8');
  assert.match(src, /addItem\('Clear an empty date from Neon…', 'clearEmptyDqeDateFromNeon'\)/);
});
