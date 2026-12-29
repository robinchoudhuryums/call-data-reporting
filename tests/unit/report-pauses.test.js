'use strict';

// RP-1 (owner 2026-12-11, Operator State #99): an admin can PAUSE outbound or
// direct call reporting for managers while the reports are reworked (the
// RingCentral move). Paused means: the server refuses the data to every
// non-admin, the Overview strips the tiles' outbound row, the agent panel
// leaves the calls out -- and every place a manager would have seen the data
// shows an "under construction" note. Admins keep the real figures. Default
// (nothing set) is nothing paused, so the deploy changes nothing.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { rosterGrid } = require('../harness/fixtures');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const src = function (f) { return fs.readFileSync(path.join(DASH, f), 'utf8'); };
const J = function (x) { return JSON.parse(JSON.stringify(x)); };

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'Data.gs', 'NeonRead.gs', 'DeptConfig.gs',
    'OutboundReport.gs', 'DirectCallReport.gs', 'CompanyOverview.gs', 'SystemHealth.gs'],
});

function install(props) {
  h.state.userEmail = 'admin@x.com';
  h.state.props = Object.assign({ ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake' }, props || {});
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: {
      'DO NOT EDIT!': rosterGrid({ CSR: ['Anna, 101', 'Bob, 102'], Sales: ['Carl, 201'] }),
      'Access Control': [['Email', 'Department', 'Notes'], ['manager@x.com', 'CSR', '']],
    },
  });
  if (h.state.cache && h.state.cache.clear) h.state.cache.clear();
}
const MANAGER = { role: 'manager', department: 'CSR', departments: ['CSR'] };
const ADMIN = { role: 'admin', department: null, departments: ['CSR', 'Sales'] };
const REQ = { from: '2026-06-01', to: '2026-06-07' };

// ── the stored setting ──────────────────────────────────────────────────────
test('RP-1: the paused list keeps only known keys, once each; the note is one capped line', function () {
  install();
  assert.deepEqual(J(h.call('reportPausesSanitize_', ' Outbound, nope,direct,outbound ')), ['outbound', 'direct']);
  assert.deepEqual(J(h.call('reportPausesSanitize_', ['direct', '', null])), ['direct']);
  assert.deepEqual(J(h.call('reportPausesSanitize_', null)), []);
  assert.equal(h.call('reportPauseNoteSanitize_', '  Moving to\n the new   phone system. '), 'Moving to the new phone system.');
  assert.equal(h.call('reportPauseNoteSanitize_', 'x'.repeat(500)).length, 200);
});

test('RP-1: nothing set = nothing paused; a pause applies to managers only, never to an admin', function () {
  install();
  assert.equal(h.call('reportPausedFor_', 'outbound', MANAGER), false, 'the deploy changes nothing');
  install({ REPORTS_PAUSED: 'outbound' });
  assert.equal(h.call('reportPausedFor_', 'outbound', MANAGER), true);
  assert.equal(h.call('reportPausedFor_', 'direct', MANAGER), false);
  assert.equal(h.call('reportPausedFor_', 'outbound', ADMIN), false, 'admins keep the data');
  assert.equal(h.call('reportPausedFor_', 'outbound', { role: 'agent' }), true, 'any non-admin role');
  assert.equal(h.call('reportPausedFor_', 'outbound', null), false);
  assert.equal(h.call('reportPausedMessage_', 'outbound'), 'Outbound call reporting is under construction. It will be back soon.');
  install({ REPORTS_PAUSED: 'outbound', REPORTS_PAUSED_NOTE: 'Moving to RingCentral.' });
  assert.equal(h.call('reportPausedMessage_', 'outbound'), 'Outbound call reporting is under construction. Moving to RingCentral.');
});

// ── the server refuses the data ────────────────────────────────────────────
test('RP-1: paused, every outbound read refuses a manager with the note; an admin passes', function () {
  install({ REPORTS_PAUSED: 'outbound' });
  h.state.userEmail = 'manager@x.com';
  assert.throws(function () { h.call('getDeptOutboundSummary', REQ); }, /^Error: Outbound call reporting is under construction/);
  assert.throws(function () { h.call('getOutboundReport', REQ); }, /under construction/);
  h.state.userEmail = 'admin@x.com';
  const scope = J(h.call('outboundResolveRequest_', Object.assign({ department: 'CSR' }, REQ)));
  assert.equal(scope.dept || scope.department, 'CSR', 'the admin resolves as before');
  install();
  h.state.userEmail = 'manager@x.com';
  const mine = J(h.call('outboundResolveRequest_', REQ));
  assert.equal(mine.dept || mine.department, 'CSR', 'unpaused, the manager resolves as before');
});

test('RP-1: direct -- the release switch speaks first; released and paused, a manager gets the note', function () {
  install({ REPORTS_PAUSED: 'direct' });
  h.state.userEmail = 'manager@x.com';
  // Released (DRL-1, #98) and paused: the note.
  assert.throws(function () { h.call('getDirectCallReport', REQ); }, /Direct call reporting is under construction/);
  try {
    h.ctx.DIRECT_VETTING_GATE_ = true;   // held again, the switch speaks first
    assert.throws(function () { h.call('getDirectCallReport', REQ); }, /admin-only while it is being vetted/);
  } finally {
    h.ctx.DIRECT_VETTING_GATE_ = false;
  }
});

test('RP-1: the Overview tiles lose their outbound row for a manager while paused, never for an admin', function () {
  install({ REPORTS_PAUSED: 'outbound' });
  const blob = { outboundCoverageStart: '2026-09-01', outboundPriorWindows: { d1: {} },
    depts: [{ name: 'CSR', outbound: { d1: { placed: 4 } } }] };
  const mgr = J(h.call('personalizeOverview_', blob, MANAGER));
  assert.equal(mgr.depts[0].outbound, undefined);
  assert.equal(mgr.outboundCoverageStart, undefined);
  const adm = J(h.call('personalizeOverview_', blob, ADMIN));
  assert.deepEqual(adm.depts[0].outbound, { d1: { placed: 4 } });
  install();
  assert.deepEqual(J(h.call('personalizeOverview_', blob, MANAGER)).depts[0].outbound, { d1: { placed: 4 } },
    'unpaused, the released row reaches the manager');
});

test('RP-1: the agent panel drops outbound BEFORE anything counts it, and Direct stays out while paused', function () {
  const ad = src('AgentDay.gs');
  assert.match(ad, /var obPaused = typeof reportPausedFor_ === 'function' && reportPausedFor_\('outbound', scope\.user\);\n\s*if \(obPaused\) \{ cap\.outbound = \[\]; cap\.callbackMatches = \[\]; \}/);
  assert.ok(ad.indexOf('if (obPaused) { cap.outbound = []') < ad.indexOf('var outbound = cap.outbound.map('), 'cleared before the list is shaped');
  assert.match(ad, /if \(obPaused\) \{ out\.meta\.outboundCaptured = false; out\.meta\.outboundPaused = true; \}/);
  assert.match(ad, /ok: \(\(!!user && user\.role === 'admin'\) \|\| released\) && !paused/);
  assert.match(ad, /var dir = access\.ok\s*\? agentDayFetchDirectByDay_\(/, 'DDS-1: nor does the Direct view\'s strip');
  // The day strip does not read outbound at all while paused.
  assert.match(ad, /var ob = obPaused \? \{ available: false, rows: \[\] \}\n\s*: agentDayFetchOutboundByDay_\(/);
  // The callback path on the called-back list stops too.
  assert.match(src('InboundReport.gs'), /&& !\(typeof reportPausedFor_ === 'function' && reportPausedFor_\('outbound', user\)\)\) \{\n\s*entitled = outboundJourneyCallbackEntitled_/);
});

// ── the admin editor ───────────────────────────────────────────────────────
test('RP-1: the editor is admin-only, stores a clean set, and an empty set deletes the property', function () {
  install();
  h.state.userEmail = 'manager@x.com';
  assert.throws(function () { h.call('saveReportPauses', { keys: ['outbound'] }); }, /admin/i);
  assert.throws(function () { h.call('getReportPauses'); }, /admin/i);
  assert.equal(h.state.props.REPORTS_PAUSED, undefined);
  h.state.userEmail = 'admin@x.com';
  const saved = J(h.call('saveReportPauses', { keys: ['direct', 'bogus', 'outbound'], note: ' Back after the RingCentral move. ' }));
  assert.deepEqual(saved, { keys: ['direct', 'outbound'], note: 'Back after the RingCentral move.' });
  assert.equal(h.state.props.REPORTS_PAUSED, 'direct,outbound');
  assert.equal(h.state.props.REPORTS_PAUSED_NOTE, 'Back after the RingCentral move.');
  const got = J(h.call('getReportPauses'));
  assert.deepEqual(got.keys, ['direct', 'outbound']);
  assert.equal(got.note, 'Back after the RingCentral move.');
  assert.deepEqual(Object.keys(got.registry), ['outbound', 'direct']);
  h.call('saveReportPauses', { keys: [], note: '' });
  assert.equal(h.state.props.REPORTS_PAUSED, undefined);
  assert.equal(h.state.props.REPORTS_PAUSED_NOTE, undefined);
});

test('RP-1: both properties are registered operator config', function () {
  const cfg = src('Config.gs');
  assert.match(cfg, /REPORTS_PAUSED: 'operator', REPORTS_PAUSED_NOTE: 'operator',/);
});

// ── the page ────────────────────────────────────────────────────────────────
test('RP-1: the page receives the setting; paused applies to a manager AND to an admin previewing one', function () {
  assert.match(src('Code.gs'), /tmpl\.reportPausesJson = JSON\.stringify\(reportPauses\)\.replace\(\/<\/g, '\\\\u003c'\);/);
  assert.match(src('dashboard.html'), /window\.__REPORTS_PAUSED__ = <\?!= reportPausesJson \?>;/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'ui-harness', 'build-harness.js'), 'utf8'),
    /html\.replace\('<\?!= reportPausesJson \?>'/, 'the UI harness fills the placeholder');
  const s2 = src('script-2-chrome.html');
  const admin = s2.slice(s2.indexOf('function isAdminView_('), s2.indexOf('\n  }\n', s2.indexOf('function isAdminView_(')) + 4);
  const paused = s2.slice(s2.indexOf('function reportPaused_('), s2.indexOf('\n  }\n', s2.indexOf('function reportPaused_(')) + 4);
  const make = function (user, viewAs, keys) {
    return new Function('USER', 'viewAsDept_', 'window', admin + paused + 'return reportPaused_;')(   // eslint-disable-line no-new-func
      user, viewAs, { __REPORTS_PAUSED__: { keys: keys } });
  };
  assert.equal(make({ role: 'manager' }, null, ['outbound'])('outbound'), true);
  assert.equal(make({ role: 'manager' }, null, ['outbound'])('direct'), false);
  assert.equal(make({ role: 'admin' }, null, ['outbound'])('outbound'), false, 'the admin keeps the data');
  assert.equal(make({ role: 'admin' }, 'CSR', ['outbound'])('outbound'), true, 'a View-as preview shows the manager page');
  assert.equal(make({ role: 'manager' }, null, [])('outbound'), false);
  // View-as enter / exit re-stamps it.
  assert.match(src('script-3-overview.html'), /if \(typeof reportPausesApply_ === 'function'\) reportPausesApply_\(\);/);
});

test('RP-1: each manager surface shows the note instead of fetching', function () {
  const css = src('styles.html');
  assert.match(css, /body\[data-reports-paused~="outbound"\] #dept-dir-switch \[data-dir-pick="out"\],\n\s*body\[data-reports-paused~="outbound"\] #dept-dir-switch \[data-dir-pick="both"\],/);
  assert.match(css, /body\[data-reports-paused~="direct"\] #dept-team-direct > :not\(\.dept-qcd-header\):not\(\.report-paused-note\) \{ display: none !important; \}/);
  const s5 = src('script-5-dept.html');
  assert.match(s5, /if \(\(d === 'out' \|\| d === 'both'\) && obPausedView_\(\)\) d = 'in';/, 'the table falls back to inbound');
  assert.match(s5, /&& !\(typeof reportPaused_ === 'function' && reportPaused_\('direct'\)\);\n  \}/, 'the Team Direct card does not fetch');
  const s8 = src('script-8-insights.html');
  assert.match(s8, /function insObPaused_\(\) \{[\s\S]*?kp\.innerHTML = reportPausedNoteHtml_\('outbound'\);/);
  assert.match(s8, /if \(typeof reportPaused_ === 'function' && reportPaused_\('outbound'\)\) \{\n\s*clearTimeout\(INS_CB_PREFETCH_T_\);[\s\S]*?insCbState_\(reportPausedText_\('outbound'\)\);/);
  assert.match(src('script-3-overview.html'), /<span class="ov-dir-pill">Outbound<\/span><span class="ov-dept-ob-none">under construction<\/span>/);
  const s10 = src('script-10-escalations.html');
  assert.match(s10, /if \(tab === 'out'\) list = obPaused \? reportPausedNoteHtml_\('outbound'\)/);
  assert.match(s10, /else if \(tab === 'direct'\) list = dirPaused \? reportPausedNoteHtml_\('direct'\)/);
  assert.match(src('script-9-inbound-direct.html'), /function obDlSync_\([\s\S]{0,200}?if \(typeof reportPaused_ === 'function' && reportPaused_\('outbound'\)\) return;/);
  // The note text is escaped (the admin types it).
  assert.match(src('script-2-chrome.html'), /\+ escapeHtml\(reportPausedText_\(key\)\) \+ '<\/div>';/);
});
