'use strict';

// G5 (cycle 262, E2a) / WWP-2 (owner 2026-12-29): My Department states the
// SELECTED department's own work window -- in the ⓘ beside the agent table's
// title since WWP-2; it was a pill across the top of the page before. The R49 floor is per QUEUE (the CSR family starts at
// 8:00 CST, everyone else at 8:30), so the server classifies each department
// the viewer can open from its mapped queues -- standard, early, or both --
// and the client re-reads it on every paint of the table. Rendered half:
// tools/ui-harness/drive-subqueue.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid, dqeSheet } = require('../harness/fixtures');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const src = function (f) { return fs.readFileSync(path.join(DASH, f), 'utf8'); };
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'CompanyOverview.gs', 'QCDReport.gs', 'DeptConfig.gs', 'Data.gs',
          'NeonRead.gs', 'InboundReport.gs', 'ExceptionDays.gs'],
  capture: ['SHEETS', 'DEPT_CONFIG_HEADERS'],
});

/** cfg: { dept: { queues, aliases, parent } } -- one Active Dept Config row each. */
function install(cfg) {
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  h.state.userEmail = 'admin@x.com';
  const H = J(h.consts.DEPT_CONFIG_HEADERS);
  const at = function (re) { const i = H.findIndex(function (x) { return re.test(x); }); assert.notEqual(i, -1, String(re)); return i; };
  const rows = Object.keys(cfg || {}).map(function (d) {
    const r = H.map(function () { return ''; });
    r[at(/^Department/)] = d; r[at(/^Active/i)] = 'TRUE';
    r[at(/^QCD Queues/i)] = cfg[d].queues || ''; r[at(/^Inbound/i)] = cfg[d].aliases || ''; r[at(/Parent/i)] = cfg[d].parent || '';
    return r;
  });
  const sheets = {
    'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101'], Spanish: ['Iris, 102'], Sales: ['Sam, 201'], Mixed: ['Mia, 301'], Nothing: ['Ned, 401'] }),
    'DQE Historical Data': dqeSheet([]),
  };
  sheets[h.consts.SHEETS.DEPT_CONFIG] = [H].concat(rows);
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.state.cache.clear();
}
const kind = function (d) { return J(h.call('deptWorkWindowKind_', d)); };

test('G5: CSR reads the early window however its main queue is bridged to the raw name', function () {
  install({ CSR: { aliases: 'A_Q_CSR=A_Q_CustomerSuccess' } });
  assert.deepEqual(kind('CSR'), { kind: 'early' }, 'a raw=canonical pair');
  install({ CSR: { aliases: 'A_Q_CSR' } });
  assert.deepEqual(kind('CSR'), { kind: 'early' }, 'a plain raw alias stands for the one canonical name nothing else explains');
  assert.deepEqual(kind('Spanish'), { kind: 'early' });
});

test('G5: a standard department and one with no mapped queues keep the standard window', function () {
  install({});
  assert.deepEqual(kind('Sales'), { kind: 'standard' });
  assert.deepEqual(kind('Nothing'), { kind: 'standard' });
});

test('G5: a view that mixes the two names its early queues -- in one department, or through a sub-queue', function () {
  install({ Mixed: { queues: 'A_Q_Sales2, A_Q_Intake' } });
  assert.deepEqual(kind('Mixed'), { kind: 'both', earlyQueues: ['A_Q_Intake'] });
  install({ Mixed: { queues: 'A_Q_Mixed', aliases: 'A_Q_MixedRaw, A_Q_CSR' } });
  assert.equal(kind('Mixed').kind, 'both', 'a standard raw alias beside the early one: nothing says which is which');
  // A parent page shows the combined table, so its sub-queue's window is part of it.
  install({ Spanish: { parent: 'Sales' } });
  assert.deepEqual(kind('Sales'), { kind: 'both', earlyQueues: ['A_Q_Spanish'] });
});

test('G5: the payload covers only departments this viewer can open, and a failed config read leaves the standard text', function () {
  install({ CSR: { aliases: 'A_Q_CSR=A_Q_CustomerSuccess' } });
  const admin = J(h.call('workWindowPayload_', { role: 'admin', departments: ['CSR', 'Spanish', 'Sales'] }));
  assert.deepEqual(admin.byDept, { CSR: { kind: 'early' }, Spanish: { kind: 'early' } });
  assert.equal(admin.cst, '8:30 AM – 5:00 PM CST');
  assert.equal(admin.earlyCst, '8:00 AM – 5:00 PM CST');
  assert.deepEqual(J(h.call('workWindowPayload_', { role: 'manager', department: 'Sales', departments: ['Sales'] })).byDept, {});
  assert.deepEqual(J(h.call('workWindowPayload_', { role: 'manager', department: 'CSR' })).byDept, { CSR: { kind: 'early' } });
  assert.deepEqual(J(h.call('workWindowPayload_', null)).byDept, {});
  const real = h.ctx.queuesForDept_;
  h.ctx.queuesForDept_ = function () { throw new Error('sheet unavailable'); };
  try {
    const p = J(h.call('workWindowPayload_', { role: 'admin', departments: ['CSR'] }));
    assert.deepEqual(p.byDept, {});
    assert.equal(p.cst, '8:30 AM – 5:00 PM CST', 'the page still opens, with the standard window');
  } finally { h.ctx.queuesForDept_ = real; }
});

// ── the client ──────────────────────────────────────────────────────────────
function extractFn(text, name) {
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' is missing');
  let depth = 0, i = text.indexOf('{', start);
  for (; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) break; }
  return text.slice(start, i + 1);
}
function windowText(ww, dept) {
  // eslint-disable-next-line no-new-func
  return new Function('window', 'getRequestedDept', extractFn(src('script-1-core.html'), 'workWindowText_') + '\nreturn workWindowText_();')(
    { __WORK_WINDOW__: ww }, function () { return dept; });
}

test('G5: the text reads the selected department -- early, standard, or both starts', function () {
  install({ CSR: { aliases: 'A_Q_CSR' }, Mixed: { queues: 'A_Q_Sales2, A_Q_Intake' } });
  const ww = J(h.call('workWindowPayload_', { role: 'admin', departments: ['CSR', 'Sales', 'Mixed'] }));
  assert.match(windowText(ww, 'CSR'), /^Queue calls are counted from 8:00 AM – 5:00 PM CST \(6:00 AM – 3:00 PM PST\)\. /);
  assert.match(windowText(ww, 'Sales'), /^Queue calls are counted from 8:30 AM – 5:00 PM CST \(6:30 AM – 3:00 PM PST\)\. /);
  assert.match(windowText(ww, 'Mixed'), /^Queue calls are counted from 8:30 AM – 5:00 PM CST \(6:30 AM – 3:00 PM PST\); calls on A_Q_Intake from 8:00 AM CST\. /);
  assert.equal(windowText(ww, ''), windowText(ww, 'Sales'), 'no department yet: the standard window');
  assert.equal(windowText({ pst: ww.pst, cst: ww.cst }, 'CSR'), windowText(ww, 'Sales'), 'an older payload still renders');
  assert.equal(windowText(undefined, 'CSR'), '', 'nothing injected: no text, so no empty tooltip');
});

test('WWP-2: the pill is gone from the page; the ⓘ leads with the window where queue figures show, never in the Direct view', function () {
  assert.match(src('Code.gs'), /tmpl\.workWindowJson = JSON\.stringify\(workWindowPayload_\(user\)\)\.replace\(\/<\/g, '\\\\u003c'\);/);
  ['dashboard.html', 'styles.html', 'script-1-core.html', 'script-2-chrome.html', 'script-5-dept.html'].forEach(function (f) {
    assert.ok(!/work-window-pill|initWorkWindowPill_/.test(src(f)), f);
  });
  const info = function (dir) {
    const el = { attrs: {}, style: {}, setAttribute: function (k, v) { this.attrs[k] = v; } };
    // eslint-disable-next-line no-new-func
    new Function('$', 'workWindowText_', 'OB_INFO_CONNECTED_', 'OB_INFO_EXPORT_', extractFn(src('script-5-dept.html'), 'obInfoSync_') + '\nobInfoSync_(' + JSON.stringify(dir) + ', "");')(
      function () { return el; }, function () { return 'WINDOW.'; }, 'CONNECTED.', 'EXPORT.');
    return { text: el.attrs.title, shown: el.style.display !== 'none' };
  };
  assert.deepEqual(info('in'), { text: 'WINDOW.', shown: true }, 'Inbound had no ⓘ before');
  assert.match(info('both').text, /^WINDOW\. CONNECTED\./);
  assert.match(info('out').text, /^CONNECTED\./, 'no queue figure in the Outbound view');
  assert.ok(!/WINDOW/.test(info('direct').text), 'direct calls keep their own fixed window');
});
