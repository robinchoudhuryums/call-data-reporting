'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deepEqual } = require('node:assert'); // legacy: prototype-agnostic for cross-realm vm values
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

// System Health page (SystemHealth.gs) + the Neon-backup pure helpers
// (NeonBackup.gs). getSystemHealth is a read/assembly surface -- every
// sub-probe is stubbed here; the point is the admin gate, the row shape,
// and that a failing probe degrades to its own warn row.

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'DeptConfig.gs', 'SystemHealth.gs', 'NeonBackup.gs'],   // H2: DeptConfig for the standards probe
});

// -- NeonBackup pure helpers --------------------------------------------------

test('backup: nbNextMonth_ / nbMonthsBetween_ handle year rollover', function () {
  assert.equal(h.call('nbNextMonth_', '2026-12'), '2027-01');
  assert.equal(h.call('nbNextMonth_', '2026-01'), '2026-02');
  deepEqual(h.call('nbMonthsBetween_', '2026-11', '2027-02'),
    ['2026-11', '2026-12', '2027-01', '2027-02']);
  deepEqual(h.call('nbMonthsBetween_', '2026-05', '2026-05'), ['2026-05']);
  deepEqual(h.call('nbMonthsBetween_', 'junk', '2026-05'), []);
});

test('backup: nbSnapshotTrimList_ keeps the newest N snapshots, ignores other files', function () {
  const names = [
    'escalations-2026-06-06.jsonl', 'escalations-2026-06-13.jsonl',
    'escalations-2026-06-20.jsonl', 'escalations-2026-06-27.jsonl',
    'inbound_calls-2026-06.jsonl',            // different table: never trimmed
    'escalation_activity-2026-06.jsonl',
  ];
  deepEqual(h.call('nbSnapshotTrimList_', names, 2),
    ['escalations-2026-06-13.jsonl', 'escalations-2026-06-06.jsonl']);
  deepEqual(h.call('nbSnapshotTrimList_', names, 10), []);
});

// -- getSystemHealth ----------------------------------------------------------

function installHealth(opts) {
  opts = opts || {};
  h.state.userEmail = opts.email || 'admin@x.com';
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  if (opts.props) Object.keys(opts.props).forEach(function (k) { h.state.props[k] = opts.props[k]; });
  // Sub-probes stubbed to healthy defaults; individual tests override.
  h.ctx.computeOverviewPipelineFreshness_ = function () {
    return { latestTimestamp: '2026-07-09 07:10', hoursSinceFresh: 2.5, isStale: false };
  };
  h.ctx.getDqeReadSource_ = function () { return 'sheet'; };
  h.ctx.getConfigSource_ = function () { return 'sheet'; };
  h.ctx.computeNeonReadHealth_ = function () {
    return { configured: true, source: 'sheet', status: 'ok', count: 0 };
  };
  h.ctx.computeNeonMirrorHealth_ = function () {
    return { configured: true, status: 'ok', sheetMax: '2026-07-08', neonMax: '2026-07-08', gapDays: 0 };
  };
  h.ctx.getQcdReadSource_ = function () { return 'sheet'; };
  h.ctx.computeQcdMirrorHealth_ = function () {
    return { configured: true, status: 'ok', sheetMax: '2026-07-08', neonMax: '2026-07-08', gapDays: 0 };
  };
  const sheets = {};
  ['Access Control', 'Alert Config', 'Alert Log', 'Pipeline Health', 'Digest Config',
   'Agent Alias Overrides', 'Orphan Fix Log', 'Dept Config', 'Report Usage',
   'Queue Report Subscribers',   // O-5: the tenth setup() sheet
   'Company Holidays',           // H1: the eleventh
   'Dashboard Standards',         // H2: the twelfth
   'Exception Days', 'Partial Days', 'Callback Number Log']   // SIG-9: the other three setup() makes
    .forEach(function (n) { if (!(opts.missingSheets || []).length || (opts.missingSheets || []).indexOf(n) === -1) sheets[n] = [['h']]; });
  if (opts.holidayRows) sheets['Company Holidays'] = [['Dates', 'Label', 'Active', 'Notes']].concat(opts.holidayRows);
  // H2: with no roster in the fixture the live resolution is the lone `*`
  // global row (80/10 seeds); publish it so the default install reads CURRENT.
  if (sheets['Dashboard Standards'] && !opts.standardsRows && !opts.standardsEmpty) {
    sheets['Dashboard Standards'] = [['Department', 'Answer Target', 'Amber Band', 'Team Avg Excludes', 'Published At', 'Published By'],
      ['*', 80, 10, '', '2026-09-17T00:00:00', 'admin@x.com']];
  } else if (opts.standardsRows) {
    sheets['Dashboard Standards'] = [['Department', 'Answer Target', 'Amber Band', 'Team Avg Excludes', 'Published At', 'Published By']].concat(opts.standardsRows);
  }
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  // H1: the holiday list is memoized per execution (Util.gs); the suite shares
  // one vm, so reset it per install or a prior test's source leaks in.
  h.ctx.COMPANY_HOLIDAYS_MEMO_ = null;
  h.ctx.COMPANY_HOLIDAYS_SOURCE_ = '';
  // H2: the standards resolution is memoized per execution too.
  h.ctx.ANSWER_TARGETS_MEMO_ = null;
  h.ctx.DEPT_ANSWER_TARGETS_MEMO_ = null;
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null;
}

function rowByKey(data, key) {
  return data.rows.filter(function (r) { return r.key === key; })[0];
}

test('health: admin-gated at the server boundary', function () {
  installHealth({ email: 'stranger@x.com' });
  assert.throws(function () { h.call('getSystemHealth'); }, /admin/i);
});

test('health: healthy install -> ok/muted rows, required-trigger warns, warnCount consistent', function () {
  installHealth({ props: { NEON_HOST: 'h', DASHBOARD_URL: 'u', HMAC_SECRET: 's' } });
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'dqe-fresh').status, 'ok');
  assert.equal(rowByKey(data, 'neon-conf').status, 'ok');
  assert.equal(rowByKey(data, 'dqe-source').status, 'muted');
  assert.equal(rowByKey(data, 'qcd-source').status, 'muted');
  assert.equal(rowByKey(data, 'mirror-health').status, 'ok');
  assert.equal(rowByKey(data, 'qcd-mirror-health').status, 'ok');
  // Shimmed ScriptApp has NO triggers installed -> the two required
  // services warn (with remediation hints); optional ones stay muted.
  assert.equal(rowByKey(data, 'trg-alerts').status, 'warn');
  assert.ok(rowByKey(data, 'trg-alerts').hint.length > 0, 'warn rows carry a hint');
  assert.equal(rowByKey(data, 'trg-warm').status, 'muted');
  assert.equal(rowByKey(data, 'trg-backup').status, 'muted');
  // Optional property unset -> muted, required property set -> ok.
  assert.equal(rowByKey(data, 'prop-COMPANY_HOLIDAYS').status, 'muted');
  assert.equal(rowByKey(data, 'prop-DASHBOARD_URL').status, 'ok');
  assert.equal(rowByKey(data, 'setup-sheets').status, 'ok');
  const warns = data.rows.filter(function (r) { return r.status === 'warn'; }).length;
  assert.equal(data.warnCount, warns);
});

test('M1/OPS-8: a successful backup (leads with ok, detail says "skipped") is OK, a FAILED one warns', function () {
  // The backup outcome string now LEADS with a status token (ok/FAILED) so the
  // OPS-8 classifier -- healthy iff the result STARTS WITH `ok` -- is correct
  // even though every per-table detail contains the designed-normal word
  // "skipped". Before M1 the string started with a table name + always
  // contained "skipped", so the backup Health row was amber on every run,
  // masking a real outage of the no-sheet-fallback tables.
  installHealth({ props: {
    NEON_HOST: 'h',
    NEON_BACKUP_LAST: '2026-07-12T06:00:00Z',
    NEON_BACKUP_LAST_RESULT: 'ok | escalations ok (12KB) | escalation_activity ok '
      + '(1 month file(s) written, 4 closed skipped) | inbound_calls ok '
      + '(2 month file(s) written, 3 closed skipped) | 1234ms',
  }});
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-backup').status, 'ok',
    'a fully-successful backup is not amber');

  installHealth({ props: {
    NEON_HOST: 'h',
    NEON_BACKUP_LAST: '2026-07-12T06:00:00Z',
    NEON_BACKUP_LAST_RESULT: 'FAILED | escalations ok (12KB) | '
      + 'inbound_calls FAILED: connection timeout | 1234ms',
  }});
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-backup').status, 'warn',
    'a failed backup surfaces as warn');
});

test('ESC-D8: the backup-scrub row is ok when nothing waits and warns with the count, age and last error when ids are queued', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'backup-scrub').status, 'ok');
  installHealth({ props: { NEON_HOST: 'h', NEON_BACKUP_SCRUB_PENDING: JSON.stringify({
    ids: ['secret-id-1', 'secret-id-2'], since: '2026-10-02T12:00:00Z', lastError: 'Drive folder F: no permission', dropped: 1 }) } });
  const row = rowByKey(h.call('getSystemHealth'), 'backup-scrub');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /^2 deleted escalation\(s\) still in the backups since 2026-10-02T12:00:00Z; 1 more could not be queued/);
  assert.match(row.value, /no permission/);
  assert.match(row.hint, /runNeonBackupScrubNow/);
  assert.ok(JSON.stringify(row).indexOf('secret-id') === -1, 'the ids themselves never reach the payload');
});

test('health: stale pipeline / behind mirror / missing sheets surface as warn rows', function () {
  installHealth({ props: { NEON_HOST: 'h' }, missingSheets: ['Report Usage'] });
  h.ctx.computeOverviewPipelineFreshness_ = function () {
    return { latestTimestamp: '2026-07-05 07:10', hoursSinceFresh: 90, isStale: true };
  };
  h.ctx.OVERVIEW_PIPELINE_STALE_HOURS = 36;   // referenced by the stale branch's hint
  h.ctx.computeNeonMirrorHealth_ = function () {
    return { configured: true, status: 'behind', sheetMax: '2026-07-08', neonMax: '2026-07-05', gapDays: 3 };
  };
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'dqe-fresh').status, 'warn');
  assert.equal(rowByKey(data, 'mirror-health').status, 'warn');
  assert.ok(rowByKey(data, 'mirror-health').value.indexOf('3 day') !== -1);
  const sheetsRow = rowByKey(data, 'setup-sheets');
  assert.equal(sheetsRow.status, 'warn');
  assert.ok(sheetsRow.value.indexOf('Report Usage') !== -1);
});

test('health: a throwing probe degrades to its own warn row (page never fails whole)', function () {
  installHealth({});
  h.ctx.computeNeonReadHealth_ = function () { throw new Error('boom'); };
  const data = h.call('getSystemHealth');
  const row = rowByKey(data, 'read-health');
  assert.equal(row.status, 'warn');
  assert.ok(row.value.indexOf('probe failed') !== -1);
  assert.ok(data.rows.length > 10, 'other sections still render');
});

// readPipelineHealth_ lives in Alerts.gs (not loaded here) -- stub it the same
// way the other sub-probes are stubbed; the point is getSystemHealth's
// latest-outcome-per-step classification, not the sheet read. The stub returns
// NEWEST-first (readPipelineHealth_'s contract).
test('single-signal: pipe-failures flags a step whose LATEST outcome is failure, not a recovered one', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.readPipelineHealth_ = function () {
    return [   // newest-first
      { timestamp: '2026-07-14 07:06', step: 'neonMirror:Inbound', status: 'failure', notes: 'unreachable' },
      { timestamp: '2026-07-14 07:05', step: 'processIntegratedHistory:QCD:neon', status: 'success', notes: '' },
      { timestamp: '2026-07-14 07:01', step: 'processIntegratedHistory:QCD:neon', status: 'failure', notes: 'timeout' },
      { timestamp: '2026-07-14 07:00', step: 'processIntegratedHistory:CDR', status: 'success', notes: '' },
    ];
  };
  const row = rowByKey(h.call('getSystemHealth'), 'pipe-failures');
  assert.equal(row.status, 'warn', 'a currently-failing step warns');
  assert.match(row.value, /neonMirror:Inbound/, 'names the currently-failing step');
  assert.doesNotMatch(row.value, /QCD:neon/, 'a recovered step is NOT flagged (no wolf-crying)');
});

test('single-signal: pipe-failures is OK when every step recovered', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.readPipelineHealth_ = function () {
    return [   // newest-first: DQE recovered
      { timestamp: '2026-07-14 07:05', step: 'processIntegratedHistory:DQE', status: 'success', notes: '' },
      { timestamp: '2026-07-14 07:01', step: 'processIntegratedHistory:DQE', status: 'failure', notes: 'x' },
    ];
  };
  assert.equal(rowByKey(h.call('getSystemHealth'), 'pipe-failures').status, 'ok');
});

// Batch 4 / Phase 2: the nightly historical sort check's row, read from the
// latest historicalSort:<sheet> Pipeline Health row per sheet.
// F29: stamps are relative to NOW (the row warns STALE past two days), in the
// Pipeline Health sheet's 'YYYY-MM-DD HH:MM' local form.
function hsTs(hoursAgo) {
  const d = new Date(Date.now() - hoursAgo * 3600000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function hsRow(step, status, notes, ts) {
  return { timestamp: ts || hsTs(6), step: step, status: status, notes: notes };
}
test('Batch 4: historical-sort is muted with the install hint when no historicalSort rows exist', function () {
  installHealth();
  h.ctx.readPipelineHealth_ = function () { return [hsRow('processIntegratedHistory:DQE', 'success', '')]; };
  const row = rowByKey(h.call('getSystemHealth'), 'historical-sort');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /no historicalSort rows/);
  assert.match(row.hint, /HISTORICAL_SORT_ENABLED/);
  assert.match(row.hint, /Operator State #61/);
});

test('Batch 4: five clean latest rows -> ok, naming the sheets', function () {
  installHealth();
  h.ctx.readPipelineHealth_ = function () {
    return ['DQE', 'QCD', 'CDR', 'CSR', 'QPath'].map(function (l) {
      return hsRow('historicalSort:' + l, 'success', 'clean -- 31986 rows single-typed and in date order');
    }).concat([   // older: last night QCD needed sorting -- superseded by today's clean row
      hsRow('historicalSort:QCD', 'success', 'sorted -- 3 inversion(s); re-check CLEAN', hsTs(30)),
    ]);
  };
  const row = rowByKey(h.call('getSystemHealth'), 'historical-sort');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /5 sheet\(s\) checked, none needed sorting \(CDR, CSR, DQE, QCD, QPath\)/);
  assert.equal(rowByKey(h.call('getSystemHealth'), 'pipe-failures').status, 'ok', 'no failure flagged');
});

test('Batch 4: a sheet that needed sorting on the LATEST run warns and names it (a nightly repeat is a writer regressing)', function () {
  installHealth();
  h.ctx.readPipelineHealth_ = function () {
    return [
      hsRow('historicalSort:QCD', 'success', 'sorted -- 3 inversion(s) (first at row 31000: 2026-09-10 then 2026-09-08); re-check CLEAN. A sheet that needs this EVERY night is a writer appending out of order.'),
      hsRow('historicalSort:DQE', 'success', 'clean -- 31986 rows single-typed and in date order'),
    ];
  };
  const row = rowByKey(h.call('getSystemHealth'), 'historical-sort');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /1 sheet\(s\) needed sorting on the latest run: QCD \(sorted\)/);
  assert.match(row.hint, /EVERY night is a writer/);
});

test('Batch 4: a REFUSED or thrown check is a warn that says a repair, not a sort, is needed -- and pipe-failures still flags the step', function () {
  installHealth();
  h.ctx.readPipelineHealth_ = function () {
    return [
      hsRow('historicalSort:DQE', 'failure', 'MIXED-TYPE -- a sort cannot fix this column (...); run previewHistoricalDateColumns() and the matching repair (Operator State #61)'),
      hsRow('historicalSort:CSR', 'failure', 'bulk-path post-write sort threw: quota -- the sheet may be out of date order until the nightly sort check runs (Operator State #61)', hsTs(20)),
      hsRow('historicalSort:QCD', 'success', 'sorted -- 3 inversion(s); re-check CLEAN'),   // a sorted sheet does not mask the failures
    ];
  };
  const data = h.call('getSystemHealth');
  const row = rowByKey(data, 'historical-sort');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /2 sheet\(s\) the check could not fix: CSR \(bulk-path post-write sort threw: quota\); DQE \(MIXED-TYPE\)/);
  assert.match(row.hint, /needs its repair/);
  assert.match(rowByKey(data, 'pipe-failures').value, /historicalSort:DQE/, 'the single trustworthy signal still names it');
});

test('Batch 4 / CRT-6: a sheet deferred for its resume pointer is muted and NAMED, even when the others were checked clean', function () {
  installHealth();
  h.ctx.readPipelineHealth_ = function () {
    return [hsRow('historicalSort:DQE', 'success', 'skipped -- backfill resume pointer(s) set: DQE_UPSERT_RESUME (a sort would reset them); re-checks once the backfill clears its pointer'),
            hsRow('historicalSort:QCD', 'success', 'clean -- 40 rows single-typed and in date order')];
  };
  const row = rowByKey(h.call('getSystemHealth'), 'historical-sort');
  assert.equal(row.status, 'muted', 'a part-checked run is not a green "none needed sorting"');
  assert.match(row.value, /^1 of 2 sheet\(s\) deferred on the latest run: DQE \(backfill resume pointer\(s\) set: DQE_UPSERT_RESUME/);
  // A stale pointer arrives as a failure row and warns.
  h.ctx.readPipelineHealth_ = function () {
    return [hsRow('historicalSort:DQE', 'failure', 'STALE-POINTER -- skipped for DQE_UPSERT_RESUME (9 days old): ...')];
  };
  const stale = rowByKey(h.call('getSystemHealth'), 'historical-sort');
  assert.equal(stale.status, 'warn');
  assert.match(stale.value, /DQE \(STALE-POINTER\)/);
});

test('O-5: queue-report trigger + MISSED outcome are covered by the Health page', function () {
  installHealth({ props: {
    NEON_HOST: 'h',
    QUEUE_REPORT_LAST_RESULT: 'MISSED 2026-07-09 — QCD data was not ready before the window closed (12:00).',
  } });
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'trg-queuereport').status, 'muted', 'optional trigger, not installed -> muted');
  assert.equal(rowByKey(data, 'out-queuereport').status, 'warn', 'a MISSED day paints the outcome row amber');
});

// -- Report Usage summary (Batch 10) ------------------------------------------

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

test('usage: computeReportUsageSummary_ aggregates runs/users/manager-runs/hit-rate per report, busiest-first, window-scoped', function () {
  installHealth({});
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Report Usage': [
    ['Timestamp', 'Report', 'Department', 'Role', 'Email', 'Cache Hit'],
    [daysAgo(2),  'insights', 'CSR',   'manager', 'm1@x.com', 'TRUE'],
    [daysAgo(1),  'insights', 'CSR',   'manager', 'm1@x.com', 'FALSE'],
    [daysAgo(1),  'insights', 'Sales', 'admin',   'a@x.com',  'TRUE'],
    [daysAgo(1),  'insights', 'CSR',   'manager', 'm2@x.com', 'TRUE'],
    [daysAgo(3),  'inbound',  '(all)', 'admin',   'a@x.com',  'FALSE'],
    [daysAgo(45), 'summary',  'CSR',   'manager', 'm1@x.com', 'FALSE'],  // outside the 30d window
  ] } });
  const ru = h.call('computeReportUsageSummary_');
  assert.equal(ru.available, true);
  assert.equal(ru.rowsInWindow, 5, 'the 45-day-old row is excluded');
  assert.equal(ru.clipped, false);
  assert.deepEqual(Array.from(ru.reports.map(function (r) { return r.report; })), ['insights', 'inbound'],
    'busiest-first; the out-of-window report does not appear');
  const ins = ru.reports[0];
  assert.equal(ins.runs, 4);
  assert.equal(ins.users, 3, 'unique emails');
  assert.equal(ins.managerRuns, 3, 'the un-gating signal');
  assert.equal(ins.cacheHitPct, 75);
  assert.match(String(ins.lastUsed), /^\d{4}-\d{2}-\d{2}$/);
  const inb = ru.reports[1];
  assert.equal(inb.managerRuns, 0, 'admin-only use shows zero manager runs');
});

test('usage: missing sheet -> available:false; getSystemHealth degrades to a muted unavailable row', function () {
  installHealth({ missingSheets: ['Report Usage'] });
  const ru = h.call('computeReportUsageSummary_');
  assert.equal(ru.available, false);
  assert.match(ru.reason, /setup/i);
  const row = rowByKey(h.call('getSystemHealth'), 'usage-none');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /unavailable/);
});

test('usage: getSystemHealth renders one muted row per report + never warns (evidence, not health)', function () {
  installHealth({});
  h.state.spreadsheet.getSheetByName('Report Usage').appendRow([daysAgo(1), 'summary', 'CSR', 'manager', 'm1@x.com', 'FALSE']);
  const data = h.call('getSystemHealth');
  const row = rowByKey(data, 'usage-summary');
  assert.ok(row, 'per-report usage row present');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /1 run\(s\) · 1 user\(s\) · 1 by managers · 0% cache hits · last \d{4}-\d{2}-\d{2}/);
  assert.ok(!rowByKey(data, 'usage-clipped'), 'no clip note when the scan covered the window');
});

test('usage: header-only sheet -> "no report opens recorded" muted row', function () {
  installHealth({});   // fixture sheets are header-only
  const row = rowByKey(h.call('getSystemHealth'), 'usage-none');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /no report opens/);
});

test('O-5/Batch-10: a smoke FAILED outcome paints the out-smoke row amber; ok stays green', function () {
  installHealth({ props: { SMOKE_LAST: '2026-07-16T12:00:00Z',
    SMOKE_LAST_RESULT: 'FAILED 1/7 | sheet-open ok | latest-dqe-date ok | dept-summary ok | missed-report ok | insights ok | qcd-alldept ok | neon FAIL' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-smoke').status, 'warn');
  installHealth({ props: { SMOKE_LAST: '2026-07-16T12:00:00Z',
    SMOKE_LAST_RESULT: 'ok 7/7 | sheet-open ok | latest-dqe-date ok | dept-summary ok | missed-report ok | insights ok | qcd-alldept ok | neon ok' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-smoke').status, 'ok');
});

test('O-5: a healthy "Sent ..." queue-report outcome stays green', function () {
  installHealth({ props: {
    NEON_HOST: 'h',
    QUEUE_REPORT_LAST_RESULT: 'Sent 2026-07-16 to 4 subscribers at Thu Jul 17 2026',
  } });
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'out-queuereport').status, 'ok');
});

// ── R7 (G-3): UI surface toggles (UI_FLAGS) ──────────────────────────────

test('uiflags: sanitize dedupes, lowercases, drops unknown keys (tolerant grammar)', function () {
  const out = h.ctx.uiFlagsSanitize_(
    ' dept-team-strip , NOPE, Ins-Heatmap, dept-team-strip ,, ov-user-table ');
  assert.deepEqual(Array.from(out), ['dept-team-strip', 'ins-heatmap', 'ov-user-table']);
  assert.deepEqual(Array.from(h.ctx.uiFlagsSanitize_(null)), []);
  assert.deepEqual(Array.from(h.ctx.uiFlagsSanitize_(['dept-qcd-side', 'garbage'])), ['dept-qcd-side']);
});

test('uiflags: save is admin-gated; writes the property, clears it when empty', function () {
  h.state.userEmail = 'stranger@x.com';
  h.state.props = { ADMIN_EMAILS: 'admin@x.com', SPREADSHEET_ID: 'fake' };
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DO NOT EDIT!': [['h']] } });
  assert.throws(function () { h.call('saveUiFlags', { flags: ['dept-team-strip'] }); }, /admin/i);

  h.state.userEmail = 'admin@x.com';
  const saved = h.call('saveUiFlags', { flags: ['dept-team-strip', 'bogus', 'ins-queue-health'] });
  assert.deepEqual(Array.from(saved.flags), ['dept-team-strip', 'ins-queue-health']);
  assert.equal(h.state.props.UI_FLAGS, 'dept-team-strip,ins-queue-health');

  const read = h.call('getUiFlags');
  assert.deepEqual(Array.from(read.flags), ['dept-team-strip', 'ins-queue-health']);
  assert.ok(read.registry && read.registry['dept-missed-section'], 'registry ships to the editor');

  const cleared = h.call('saveUiFlags', { flags: [] });
  assert.deepEqual(Array.from(cleared.flags), []);
  assert.equal(h.state.props.UI_FLAGS, undefined, 'empty set deletes the property');
});

// ── R19: per-user activity + the client-error beacon ─────────────────────

test('R19 usage: computeReportUsageSummary_ returns per-user rollup, busiest-first, with top-report digest + last-seen role', function () {
  installHealth({});
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Report Usage': [
    ['Timestamp', 'Report', 'Department', 'Role', 'Email', 'Cache Hit'],
    [daysAgo(3), 'summary',  'CSR', 'manager', 'm1@x.com', 'FALSE'],
    [daysAgo(2), 'summary',  'CSR', 'manager', 'm1@x.com', 'TRUE'],
    [daysAgo(1), 'insights', 'CSR', 'manager', 'm1@x.com', 'FALSE'],
    [daysAgo(1), 'overview', '(all)', 'admin', 'a@x.com',  'FALSE'],
    [daysAgo(45), 'summary', 'CSR', 'manager', 'ghost@x.com', 'FALSE'],  // outside window
  ] } });
  const ru = h.call('computeReportUsageSummary_');
  assert.equal(ru.users.length, 2, 'out-of-window user does not appear');
  const m1 = ru.users[0];
  assert.equal(m1.email, 'm1@x.com', 'busiest first');
  assert.equal(m1.runs, 3);
  assert.equal(m1.role, 'manager');
  assert.match(m1.top, /summary 2/);
  assert.match(m1.top, /insights 1/);
  assert.match(String(m1.lastUsed), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(ru.users[1].email, 'a@x.com');
});

test('R19 usage: getSystemHealth renders muted per-user rows under the users section', function () {
  installHealth({});
  h.state.spreadsheet.getSheetByName('Report Usage')
    .appendRow([daysAgo(1), 'overview', '(all)', 'manager', 'm9@x.com', 'FALSE']);
  const data = h.call('getSystemHealth');
  const row = rowByKey(data, 'user-m9@x.com');
  assert.ok(row, 'per-user row present');
  assert.equal(row.section, 'users');
  assert.equal(row.status, 'muted', 'usage evidence never warns');
  assert.match(row.value, /1 open\(s\) · manager · last \d{4}-\d{2}-\d{2} · overview 1/);
});

test('R19 beacon: first report emails the admins with user/route/message; repeat of the same signature is throttled', function () {
  installHealth({});
  h.state.sentEmails.length = 0;
  const out = h.call('reportClientIssue', {
    kind: 'uncaught', message: 'prLastRoster is not defined',
    stack: 'ReferenceError: prLastRoster is not defined\n  at initDeptSelector_',
    route: 'dept', ua: 'TestBrowser/1.0',
  });
  assert.equal(out.ok, true);
  assert.equal(out.emailed, true);
  assert.equal(h.state.sentEmails.length, 1);
  const mail = h.state.sentEmails[0];
  assert.equal(mail.to, 'admin@x.com');
  assert.match(mail.subject, /Client issue — uncaught \(admin@x\.com\)/);
  assert.match(mail.body, /prLastRoster is not defined/);
  assert.match(mail.body, /Page: {2}dept/);
  assert.match(mail.body, /TestBrowser/);

  // Same signature again -> throttled (no second email), still ok.
  const again = h.call('reportClientIssue', {
    kind: 'uncaught', message: 'prLastRoster is not defined', route: 'dept',
  });
  assert.equal(again.ok, true);
  assert.equal(again.emailed, false);
  assert.equal(h.state.sentEmails.length, 1);

  // A DIFFERENT signature still emails.
  const other = h.call('reportClientIssue', { kind: 'load-failure', message: 'Overview load failed: quota' });
  assert.equal(other.emailed, true);
  assert.equal(h.state.sentEmails.length, 2);
});

test('R19 beacon: window cap stops emails but keeps accepting reports; empty message rejected; role-none rejected', function () {
  installHealth({});
  h.state.sentEmails.length = 0;
  h.state.cache.set('cissue:start', String(Date.now() - 60000));   // ENG-5: a window opened a minute ago...
  h.state.cache.set('cissue:count', '15');                          // ...whose cap is reached
  const out = h.call('reportClientIssue', { kind: 'uncaught', message: 'some new error' });
  assert.equal(out.ok, true);
  assert.equal(out.emailed, false, 'cap reached -> the report itself is not emailed');
  // O-11: the cap closing is announced ONCE per window (the marker shares the
  // count's TTL); the report that hit it is still not emailed, and further
  // reports inside the window send nothing more.
  assert.equal(h.state.sentEmails.length, 1, 'exactly one cap-reached note');
  assert.match(h.state.sentEmails[0].subject, /beacon cap reached/i);
  assert.ok(h.state.cache.get('cissue:capat'), 'the cap marker is set');
  h.call('reportClientIssue', { kind: 'uncaught', message: 'another new error' });
  assert.equal(h.state.sentEmails.length, 1, 'no second note inside the window');
  // The Health page reads the same marker.
  assert.equal(rowByKey(h.call('getSystemHealth'), 'client-beacon').status, 'warn');
  assert.match(rowByKey(h.call('getSystemHealth'), 'client-beacon').value, /CAP REACHED/);

  assert.equal(h.call('reportClientIssue', { kind: 'uncaught', message: '' }).ok, false, 'empty message is a no-op');

  installHealth({ email: 'stranger@x.com' });
  assert.throws(function () { h.call('reportClientIssue', { kind: 'x', message: 'y' }); }, /authorized/i);
});

// F32 (broad-scan 2026-11-10): the caps were read, the email sent, and only
// then the counts written -- so parallel reports all read the same counts and
// all sent. The decision and the reservation now happen in one locked step,
// and the email goes out after it.
test('F32 beacon: the slot is reserved under the lock BEFORE the email is sent, and the lock is not held across the send', function () {
  installHealth({});
  h.state.cache = new Map();
  h.state.sentEmails.length = 0;
  h.state.lockHeld = false; h.state.lockBusy = false;
  const atSend = [];
  const realSend = h.ctx.sendAppEmail_;
  h.ctx.sendAppEmail_ = function (spec) {
    atSend.push({ count: h.state.cache.get('cissue:count'), lockHeld: h.state.lockHeld,
      users: Array.from(h.state.cache.keys()).filter(function (k) { return /^cissue:user:/.test(k); }).length });
    return realSend(spec);
  };
  try {
    const out = h.call('reportClientIssue', { kind: 'uncaught', message: 'first' });
    assert.equal(out.emailed, true);
    assert.deepEqual(atSend, [{ count: '1', lockHeld: false, users: 1 }],
      'when the email goes out the window count and the per-user count are already written, and the lock is free');

    // A send that FAILS has still used its slot: a loop of failing sends is bounded.
    h.ctx.sendAppEmail_ = function () { throw new Error('mail quota'); };
    const failed = h.call('reportClientIssue', { kind: 'uncaught', message: 'second' });
    assert.equal(failed.ok, true, 'the beacon never errors back into the client');
    assert.equal(failed.emailed, false);
    assert.equal(h.state.cache.get('cissue:count'), '2');
    assert.equal(h.state.lockHeld, false);
  } finally { h.ctx.sendAppEmail_ = realSend; }

  // The cap note is reserved the same way: its marker is set before its email.
  h.state.cache = new Map();
  h.state.cache.set('cissue:start', String(Date.now() - 60000));
  h.state.cache.set('cissue:count', '15');
  const capSeen = [];
  h.ctx.sendAppEmail_ = function (spec) { capSeen.push(!!h.state.cache.get('cissue:capat') && !h.state.lockHeld); return realSend(spec); };
  try { h.call('reportClientIssue', { kind: 'uncaught', message: 'over the cap' }); }
  finally { h.ctx.sendAppEmail_ = realSend; }
  assert.deepEqual(capSeen, [true]);
});

test('R19 beacon: oversized fields are capped, not rejected', function () {
  installHealth({});
  h.state.sentEmails.length = 0;
  h.state.cache = new Map();   // fresh throttle state
  const big = new Array(5000).join('x');
  const out = h.call('reportClientIssue', { kind: 'uncaught', message: big, stack: big, route: big, ua: big });
  assert.equal(out.emailed, true);
  const body = h.state.sentEmails[0].body;
  assert.ok(body.length < 6000, 'email body stays bounded (got ' + body.length + ')');
});

// ── R21: the fast/neon split ─────────────────────────────────────────────

test('R21 split: part=fast skips the live-Neon mirror block entirely (no connection opened)', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  let connCalls = 0;
  h.ctx.getDashboardNeonConn_ = function () { connCalls++; return { close: function () {} }; };
  const data = h.call('getSystemHealth', { part: 'fast' });
  assert.equal(connCalls, 0, 'fast part must never pay a Neon cold start');
  assert.ok(!rowByKey(data, 'mirror-health'), 'no DQE mirror row in the fast part');
  assert.ok(!rowByKey(data, 'qcd-mirror-health'), 'no QCD mirror row in the fast part');
  assert.ok(rowByKey(data, 'dqe-fresh'), 'pipeline rows present');
  assert.ok(rowByKey(data, 'neon-conf'), 'the property-read neon rows stay in the fast part');
  assert.ok(rowByKey(data, 'setup-sheets'), 'sheet rows present');
  assert.equal(data.part, 'fast');
});

test('R21 split: part=neon returns ONLY the live-Neon rows, one shared connection', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  let connCalls = 0;
  h.ctx.getDashboardNeonConn_ = function () { connCalls++; return { close: function () {} }; };
  const data = h.call('getSystemHealth', { part: 'neon' });
  assert.equal(connCalls, 1, 'exactly one shared connection');
  // The two mirror rows + CNH-2's dial-in row (it rides the same connection;
  // the other neon rows need files this suite does not load).
  assert.equal(data.rows.map(function (r) { return r.key; }).sort().join(','), 'dialin-party,mirror-health,qcd-mirror-health');
});

// ── Live presence (the "Active now" section) ─────────────────────────────

test('presence: a heartbeat stores the user; the fast part renders the Active-now summary + per-user muted row', function () {
  installHealth({});
  h.state.cache = new Map();
  assert.equal(h.call('recordPresence', { page: 'dept' }).ok, true);
  const data = h.call('getSystemHealth', { part: 'fast' });
  const summary = rowByKey(data, 'presence-now');
  assert.ok(summary, 'summary row present');
  assert.equal(summary.section, 'presence');
  assert.equal(summary.status, 'muted', 'presence is information, not a health state');
  assert.match(summary.value, /1 user\(s\)/);
  const row = rowByKey(data, 'presence-admin@x.com');
  assert.ok(row, 'per-user row present');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /admin · dept · just now/);
});

test('presence: the beat returns the serving build stamp for the update notice ("" when absent)', function () {
  installHealth({});
  h.state.cache = new Map();
  // BuildStamp.gs is not loaded by this harness, mirroring a pre-E3
  // deployment: the guarded read must yield '' (the client suppresses the
  // notice on an empty side), never a throw.
  assert.equal(h.call('recordPresence', { page: 'dept' }).stamp, '');
  h.ctx.BUILD_STAMP_ = 'deploy.sh 2026-08-28T00:00:00Z | git abc1234 | main';
  try {
    assert.equal(h.call('recordPresence', { page: 'dept' }).stamp,
      'deploy.sh 2026-08-28T00:00:00Z | git abc1234 | main');
  } finally {
    delete h.ctx.BUILD_STAMP_;   // never a real vm global here, safe to remove
  }
});

// ── All Script Properties (inventory) ────────────────────────────────────

test('props inventory: classifies the live store, flags unrecognized keys, never ships values', function () {
  installHealth({});
  h.state.cache = new Map();
  // installHealth seeds SPREADSHEET_ID + ADMIN_EMAILS (both operator); add one
  // of each other group, two dynamic-family keys, a SECRET, and an orphan.
  Object.assign(h.state.props, {
    SMOKE_LAST: '2026-08-01T00:00:00Z',              // engine
    DQE_PARITY_FROM: '2026-08-01',                   // tool
    ESC_SNAPSHOT_META: '{"chunks":1}',               // engine (prefix family)
    DIGEST_RUN_MARKER_weekly: 'claimed',             // engine (prefix family)
    NEON_PASS: 's3cr3t-sentinel-value',              // operator + secret
    OLD_RETIRED_FEATURE_KEY: 'leftover',             // unrecognized
  });
  const data = h.call('getSystemHealth', { part: 'fast' });
  const summary = rowByKey(data, 'props-count');
  assert.ok(summary, 'summary row present');
  assert.equal(summary.section, 'props');
  assert.equal(summary.status, 'muted');
  assert.match(summary.value, /8 stored — 3 operator config · 3 engine state · 1 tool params · 1 unrecognized/);
  // Group rows list KEY NAMES (discovery past the settings page's 50-row cap).
  assert.match(rowByKey(data, 'props-operator').value, /ADMIN_EMAILS.*NEON_PASS.*SPREADSHEET_ID/);
  assert.match(rowByKey(data, 'props-engine').value, /DIGEST_RUN_MARKER_weekly.*ESC_SNAPSHOT_META.*SMOKE_LAST/);
  assert.match(rowByKey(data, 'props-tool').value, /DQE_PARITY_FROM/);
  // The orphan gets its own actionable warn row (length only, no value).
  const orphan = rowByKey(data, 'props-unknown-OLD_RETIRED_FEATURE_KEY');
  assert.ok(orphan, 'unrecognized key row present');
  assert.equal(orphan.status, 'warn');
  assert.match(orphan.value, /unrecognized \(8 chars stored\)/);
  assert.doesNotMatch(orphan.value, /leftover/);
  // SECRET pin: no property VALUE — the secret's above all — reaches the
  // payload anywhere (the store holds NEON_PASS / HMAC_SECRET, and this
  // payload is served to the client).
  assert.doesNotMatch(JSON.stringify(data), /s3cr3t-sentinel-value/);
});

test('presence: empty map renders the muted nobody-active row', function () {
  installHealth({});
  h.state.cache = new Map();
  const row = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'presence-now');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /nobody active/);
});

test('presence: role-none rejected; the agent role is accepted (the rollout-timing glance covers the agent app)', function () {
  installHealth({ email: 'stranger@x.com' });
  h.state.cache = new Map();
  assert.throws(function () { h.call('recordPresence', { page: 'dept' }); }, /authorized/i);
  const realResolve = h.ctx.resolveUser_;
  h.ctx.resolveUser_ = function () {
    return { email: 'ag@x.com', role: 'agent', department: null, departments: [],
             agentDept: 'CSR', agentName: 'Anna' };
  };
  try {
    assert.equal(h.call('recordPresence', { page: 'agent' }).ok, true);
    const live = h.call('readPresence_');
    assert.equal(live.length, 1);
    assert.equal(live[0].email, 'ag@x.com');
    assert.equal(live[0].role, 'agent');
  } finally {
    h.ctx.resolveUser_ = realResolve;
  }
});

test('presence: a beat prunes entries past PRESENCE_PRUNE_SEC_; active reads stop at PRESENCE_ACTIVE_SEC_', function () {
  installHealth({});
  h.state.cache = new Map();
  const now = Math.floor(Date.now() / 1000);
  h.state.cache.set('presence:v1', JSON.stringify({
    'old@x.com':  { t: now - 1000, role: 'manager', page: 'dept' },  // past the 900s prune
    'idle@x.com': { t: now - 600,  role: 'manager', page: 'dept' },  // stored, but not "active" (>360s)
  }));
  h.call('recordPresence', { page: 'overview' });
  const stored = JSON.parse(h.state.cache.get('presence:v1'));
  assert.ok(!stored['old@x.com'], 'stale entry pruned on write');
  assert.ok(stored['idle@x.com'], 'inside the prune window it stays stored');
  const live = h.call('readPresence_');
  assert.deepEqual(Array.from(live.map(function (u) { return u.email; })), ['admin@x.com'],
    'only the fresh beat counts as ACTIVE -- the idle entry waits out its prune silently');
});

test('presence: the user cap drops the stalest entry, never the fresh beat', function () {
  installHealth({});
  h.state.cache = new Map();
  const now = Math.floor(Date.now() / 1000);
  const big = {};
  for (let i = 0; i < 100; i++) big['u' + i + '@x.com'] = { t: now - i, role: 'manager', page: 'dept' };
  h.state.cache.set('presence:v1', JSON.stringify(big));
  h.call('recordPresence', { page: 'dept' });
  const stored = JSON.parse(h.state.cache.get('presence:v1'));
  assert.equal(Object.keys(stored).length, 100, 'bounded at PRESENCE_MAX_USERS_');
  assert.ok(stored['admin@x.com'], 'the fresh beat survives');
  assert.ok(!stored['u99@x.com'], 'the stalest entry is the one dropped');
});

test('presence: corrupt cache JSON self-heals (beat succeeds, map rebuilt)', function () {
  installHealth({});
  h.state.cache = new Map();
  h.state.cache.set('presence:v1', '{not json');
  assert.equal(h.call('recordPresence', { page: 'dept' }).ok, true);
  const stored = JSON.parse(h.state.cache.get('presence:v1'));
  assert.ok(stored['admin@x.com']);
});

test('R21 split: fast + neon together cover exactly the full default payload', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  const all = h.call('getSystemHealth').rows.map(function (r) { return r.key; }).sort();
  const split = h.call('getSystemHealth', { part: 'fast' }).rows
    .concat(h.call('getSystemHealth', { part: 'neon' }).rows)
    .map(function (r) { return r.key; }).sort();
  assert.deepEqual(JSON.parse(JSON.stringify(split)), JSON.parse(JSON.stringify(all)),
    'a row added to getSystemHealth must land in exactly one part -- this pin catches a third-bucket drift');
});

// broad-scan F12: the classifier can only see the rows it scans, and it was
// reading 80 while the Overview banner (post-LM1) reads 250. In deferred-mirror
// mode a retry storm writes ~5 rows per queued date per 15-min run, so 80 rows
// is about an hour of history -- a step that failed this morning scrolls out,
// vanishes from latestByStep, and the row renders a false ALL-CLEAR. Pin both
// the window and the honest wording.
test('F12: pipe-failures scans at least as wide as the Overview banner, and says so', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  let askedFor = null;
  h.ctx.readPipelineHealth_ = function (n) {
    askedFor = n;
    return [{ timestamp: '2026-08-19 07:05', step: 'processIntegratedHistory:DQE',
              status: 'success', notes: '' }];
  };
  const row = rowByKey(h.call('getSystemHealth'), 'pipe-failures');

  // The Overview banner's window is the floor -- this row must never be the
  // narrower of the two (it is the one CLAUDE.md calls the trustworthy signal).
  const ovSrc = require('fs').readFileSync(
    require('path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard',
                         'CompanyOverview.gs'), 'utf8');
  const ovM = /OVERVIEW_PIPELINE_FRESHNESS_SCAN_ROWS = (\d+)/.exec(ovSrc);
  assert.ok(ovM, 'OVERVIEW_PIPELINE_FRESHNESS_SCAN_ROWS not found -- update this suite');
  assert.ok(askedFor >= Number(ovM[1]),
    'pipe-failures scans ' + askedFor + ' rows but the Overview banner scans '
    + ovM[1] + ' -- the health page must not have the narrower window (F12/LM1)');

  assert.equal(row.status, 'ok');
  assert.match(row.value, /last \d+ entries/,
    'the OK text must disclose the scanned window, not claim an unqualified all-clear');
});

// ── F5: the Neon read-volume gauge ────────────────────────────────────────
//
// The owner exhausted Neon's monthly transfer allowance with managers live and
// the Neon-only surfaces (Escalations, Inbound, Direct, Caller Lookup) went to
// their "unavailable" states for the rest of the month. Every existing probe
// reported Neon as REACHABLE throughout -- because a Neon that has spent its
// allowance is reachable. This row measures consumption instead.

// The accumulator itself lives in NeonRead.gs (not loaded by the suite above,
// which is why the Health row typeof-guards the call).
const hNeon = loadGas({ files: ['Config.gs', 'NeonRead.gs'] });

test('F5: neonNoteEgress_ accumulates bytes + reads within a month', function () {
  hNeon.state.props = {};
  hNeon.call('neonNoteEgress_', 1000);
  hNeon.call('neonNoteEgress_', 2500);
  const out = hNeon.call('readNeonEgress_');
  assert.equal(out.bytes, 3500);
  assert.equal(out.reads, 2);
  assert.equal(out.budgetMb, 0, 'no budget declared -> informational only');
  assert.equal(out.pctOfBudget, null);
});

test('F5: a stale month reads as zero, not as last month\'s total', function () {
  hNeon.state.props = {
    NEON_EGRESS_MTD: JSON.stringify({ m: '1999-01', bytes: 999999, reads: 42 }),
  };
  const out = hNeon.call('readNeonEgress_');
  assert.equal(out.bytes, 0, 'a carried-over month must not report as this month');
  assert.equal(out.reads, 0);
  // ...and the next write starts the new month cleanly rather than adding to it.
  hNeon.call('neonNoteEgress_', 100);
  assert.equal(hNeon.call('readNeonEgress_').bytes, 100);
});

test('F5: a declared budget turns the gauge into a percentage', function () {
  hNeon.state.props = { NEON_EGRESS_BUDGET_MB: '10' };
  hNeon.call('neonNoteEgress_', 5 * 1024 * 1024);
  const out = hNeon.call('readNeonEgress_');
  assert.equal(out.budgetMb, 10);
  assert.equal(out.pctOfBudget, 50);
});

test('F5: zero/garbage byte counts are ignored, and the gauge never throws', function () {
  hNeon.state.props = {};
  hNeon.call('neonNoteEgress_', 0);
  hNeon.call('neonNoteEgress_', null);
  hNeon.call('neonNoteEgress_', 'junk');
  assert.equal(hNeon.call('readNeonEgress_').reads, 0,
    'a non-read must not inflate the read count');
  // Corrupt stored JSON self-heals rather than poisoning every later read.
  hNeon.state.props.NEON_EGRESS_MTD = '{not json';
  assert.equal(hNeon.call('readNeonEgress_').bytes, 0);
  hNeon.call('neonNoteEgress_', 50);
  assert.equal(hNeon.call('readNeonEgress_').bytes, 50);
});

test('F5: the Health row is muted without a budget, ok under it, warn near it', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.readNeonEgress_ = function () {
    return { month: '2026-08', bytes: 5 * 1024 * 1024, reads: 12, budgetMb: 0, pctOfBudget: null };
  };
  let row = rowByKey(h.call('getSystemHealth'), 'neon-egress');
  assert.equal(row.status, 'muted', 'no declared budget -> no invented threshold');
  assert.match(row.value, /5 MB in 12 read\(s\)/);
  assert.match(row.hint, /NEON_EGRESS_BUDGET_MB/, 'tells the operator how to arm it');
  assert.match(row.hint, /FLOOR/, 'is honest that under-budget is not proof of headroom');

  h.ctx.readNeonEgress_ = function () {
    return { month: '2026-08', bytes: 1024 * 1024, reads: 3, budgetMb: 100, pctOfBudget: 1 };
  };
  assert.equal(rowByKey(h.call('getSystemHealth'), 'neon-egress').status, 'ok');

  h.ctx.readNeonEgress_ = function () {
    return { month: '2026-08', bytes: 85 * 1024 * 1024, reads: 900, budgetMb: 100, pctOfBudget: 85 };
  };
  row = rowByKey(h.call('getSystemHealth'), 'neon-egress');
  assert.equal(row.status, 'warn', '85% of a declared budget must warn BEFORE the cliff');
  assert.match(row.value, /85% of the 100 MB budget/);
});

test('F5: the gauge degrades to an absent row when NeonRead.gs is unavailable', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.readNeonEgress_ = undefined;   // the suite's default load state
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'neon-egress'), undefined,
    'a missing accumulator drops the row; it must never throw the page');
  assert.ok(data.rows.length > 10, 'the rest of the page still renders');
});

// ── B4: the email-quota row ────────────────────────────────────────────────
//
// Alerts, digests, the Daily Call Queue Report, pipeline-failure notices,
// sign-in notifications and the client-error beacon all draw on ONE MailApp
// daily quota. Exhausting it is silent in exactly the way the Neon transfer
// cap was: sends stop, nothing surfaces, and the first sign is a manager
// asking why they stopped getting alerts.
test('B4: the mail-quota row is ok with headroom and WARNS when it runs low', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.state.mailQuota = 1400;
  let row = rowByKey(h.call('getSystemHealth'), 'mail-quota');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /1400 message\(s\)/);

  h.state.mailQuota = 12;
  row = rowByKey(h.call('getSystemHealth'), 'mail-quota');
  assert.equal(row.status, 'warn', 'below the floor the alert channel is at risk');
  assert.match(row.hint, /SILENTLY/, 'the hint names the failure mode, not just the number');
  h.state.mailQuota = undefined;
});

test('B4: the quota row degrades to absent rather than throwing the page', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  const realMail = h.ctx.MailApp;
  h.ctx.MailApp = { sendEmail: function () {} };   // no getRemainingDailyQuota
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'mail-quota'), undefined);
  assert.ok(data.rows.length > 10, 'the rest of the page still renders');
  h.ctx.MailApp = realMail;
});

// ── E3: the deployed-build stamp row ──────────────────────────────────────
//
// deploy.sh stamps BuildStamp.gs at push time; a bare `clasp push -f` ships
// the committed placeholder. Either way the row is MUTED — a manual push is
// legitimate; the hint, not the color, carries the meaning.
test('E3: a real stamp renders with the compare-against-git hint', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.BUILD_STAMP_ = 'deploy.sh 2026-08-20T16:00:00Z | git abc1234 | main';
  const row = rowByKey(h.call('getSystemHealth'), 'build-stamp');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /git abc1234/);
  assert.match(row.hint, /Operator State #2/);
  h.ctx.BUILD_STAMP_ = undefined;
});

test('E3: the placeholder (bypassed deploy.sh) and a pre-E3 deployment both say so', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.BUILD_STAMP_ = 'unstamped — last push bypassed scripts/deploy.sh';
  let row = rowByKey(h.call('getSystemHealth'), 'build-stamp');
  assert.equal(row.status, 'muted', 'a manual push is legitimate — never warn');
  assert.match(row.hint, /OUTSIDE scripts\/deploy\.sh/,
    'the hint must say what "unstamped" means: no CI gate ran on exactly what went live');

  h.ctx.BUILD_STAMP_ = undefined;   // BuildStamp.gs not in the deployment at all
  row = rowByKey(h.call('getSystemHealth'), 'build-stamp');
  assert.match(row.value, /pre-E3 push/);
  assert.match(row.hint, /OUTSIDE scripts\/deploy\.sh/);
});

// ── E1: the retention-horizon rows ─────────────────────────────────────────
//
// The fast half (legs-horizon) reads only the workbook, so it renders even
// mid-outage — exactly when the deadline matters. The neon half
// (retention-risk) rides the shared connection and cross-references which
// surviving dates the per-call tables are missing. Helpers live in
// NeonCoverage.gs (not loaded by this suite), so both rows are typeof-gated:
// stub them to drive the branches.
test('E1: legs-horizon renders the surviving span in the FAST part, sheet-only', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.ncCallLegsHorizon_ = function () { return { state: 'ok', dates: ['2026-08-10', '2026-08-19'], error: '' }; };
  let connCalls = 0;
  h.ctx.getDashboardNeonConn_ = function () { connCalls++; return { close: function () {} }; };
  const data = h.call('getSystemHealth', { part: 'fast' });
  const row = rowByKey(data, 'legs-horizon');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /2 day-sheet\(s\) alive: 2026-08-10 … 2026-08-19/);
  assert.match(row.hint, /#40/, 'names the queue-split deadline that shares the window');
  assert.equal(connCalls, 0, 'the fast half must stay sheet-only (R21)');
  h.ctx.ncCallLegsHorizon_ = undefined;
});

test('E1: retention-risk warns with the outage playbook when Neon is unreachable', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.ncCallLegsHorizon_ = function () { return { state: 'ok', dates: ['2026-08-10', '2026-08-19'], error: '' }; };
  h.ctx.ncRetentionRisk_ = function () { throw new Error('must not be called with no conn'); };
  h.ctx.getDashboardNeonConn_ = function () { return null; };   // unreachable
  const row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'retention-risk');
  assert.equal(row.status, 'warn');
  assert.match(row.hint, /backfillInboundCalls \+ backfillOutboundCalls/);
  assert.match(row.hint, /2026-08-10/, 'names the oldest surviving sheet — the first date to die');
  h.ctx.ncCallLegsHorizon_ = undefined; h.ctx.ncRetentionRisk_ = undefined;
});

test('E1: retention-risk lists unmirrored surviving dates with their deadlines, ok when clean', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.ncCallLegsHorizon_ = function () { return { state: 'ok', dates: ['2026-08-10', '2026-08-11'], error: '' }; };
  h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  h.ctx.ncRetentionRisk_ = function () {
    return { tables: [
      { table: 'inbound_calls', atRisk: [{ date: '2026-08-11', lastDay: '2026-08-25' }] },
      { table: 'outbound_calls', atRisk: [], missingTable: true },
    ] };
  };
  let row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'retention-risk');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /inbound_calls 2026-08-11 \(until ~2026-08-25\)/);
  assert.match(row.hint, /BEFORE the listed last day/);
  assert.match(row.hint, /outbound_calls: table not created yet/);

  h.ctx.ncRetentionRisk_ = function () {
    return { tables: [
      { table: 'inbound_calls', atRisk: [] },
      { table: 'outbound_calls', atRisk: [] },
    ] };
  };
  row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'retention-risk');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /every surviving Call_Legs date is mirrored/);
  h.ctx.ncCallLegsHorizon_ = undefined; h.ctx.ncRetentionRisk_ = undefined;
});

// BRS-8 (scan F64): the tabs live in the CDR Import workbook. Both rows read
// the dashboard's own workbook, found none, and said "no sheets" in a muted
// row -- for a check that had looked at nothing.
test('BRS-8: a Call_Legs workbook that was not read says so on both rows -- never "no sheets found"', function () {
  [['unset', /CDR_IMPORT_SS_ID is not set/, /Operator State #95/],
   ['unopened', /could not be opened/, /did not open: no access/]].forEach(function (c) {
    installHealth({ props: { NEON_HOST: 'h' } });
    h.ctx.ncCallLegsHorizon_ = function () { return { state: c[0], dates: [], error: c[0] === 'unopened' ? 'no access' : '' }; };
    h.ctx.ncRetentionRisk_ = function () { throw new Error('must not be asked about dates nobody read'); };
    h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
    const data = h.call('getSystemHealth');
    const hz = rowByKey(data, 'legs-horizon');
    assert.equal(hz.status, 'warn', c[0]);
    assert.match(hz.value, /^not checked/);
    assert.match(hz.value, c[1]);
    assert.match(hz.hint, c[2]);
    assert.doesNotMatch(hz.value, /no Call_Legs/);
    const rr = rowByKey(data, 'retention-risk');
    assert.equal(rr.status, 'warn', 'a check that could not run is not muted');
    assert.match(rr.value, /^not checked/);
    assert.match(rr.hint, /Call_Legs retention horizon/, 'points at the row that says why');
  });
  // A workbook that WAS read and holds no tabs keeps the old wording.
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.ncCallLegsHorizon_ = function () { return { state: 'ok', dates: [], error: '' }; };
  h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'legs-horizon').status, 'muted');
  assert.match(rowByKey(data, 'legs-horizon').value, /no Call_Legs_\* sheets found/);
  assert.match(rowByKey(data, 'retention-risk').value, /no surviving Call_Legs sheets to check/);
  h.ctx.ncCallLegsHorizon_ = undefined; h.ctx.ncRetentionRisk_ = undefined;
});

test('E1: with the helpers absent (suite default) both rows degrade to absent, and the R21 pins hold', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'legs-horizon'), undefined);
  assert.equal(rowByKey(data, 'retention-risk'), undefined);
});

// ── R47: workbook cell usage (the 10M cap) ──────────────────────────────────
// Sheet-only by design, so it renders in the FAST half during a Neon outage.
// The fake spreadsheet's sheets report a 1000-row / 26-col default grid.
test('R47: workbook-cells totals the ALLOCATED grid in the FAST half and warns at 80%', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  let opened = 0;
  h.ctx.getDashboardNeonConn_ = function () { opened++; return { close: function () {} }; };
  const row = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'workbook-cells');
  assert.equal(row.section, 'sheets');
  assert.equal(row.status, 'ok', 'ten small fixture tabs are nowhere near the cap');
  assert.match(row.value, /of 10000000 cells \(\d+%\)/);
  assert.match(row.hint, /ALLOCATED grid, not cells with data/);
  assert.match(row.hint, /Operator State #62/);
  assert.equal(opened, 0, 'sheet-only: it must not open Neon (renders mid-outage)');

  // A tab whose GRID dwarfs its content drives both the total and the callout.
  const big = makeFakeSpreadsheet({ sheets: { 'QCDR Output': [['h']] } });
  big.getSheets()[0]._maxRows = 12607;
  big.getSheets()[0]._maxColumns = 291;
  h.state.spreadsheet = big;
  const r2 = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'workbook-cells');
  assert.match(r2.value, /most reclaimable: QCDR Output/);
  assert.match(r2.value, /^3668637 of 10000000/, 'counts grid, not the one used cell');
});

test('R47: past 80% the row warns and leads with what breaks at 100%', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  const full = makeFakeSpreadsheet({ sheets: { 'Huge': [['h']] } });
  full.getSheets()[0]._maxRows = 9983599;
  full.getSheets()[0]._maxColumns = 1;
  h.state.spreadsheet = full;
  const row = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'workbook-cells');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /\(100%\)/);
  assert.match(row.hint, /^Near the cap: at 100% every WRITE to this workbook fails/);
});

// ── OFB-2 (broad-scan 2026-11-09, Batch 7): the Neon-outage copies ───────────
// The Inbound / Outbound Calls tabs are what every per-call surface serves
// while Neon is down, and nothing watched them: a stale copy, a tab left out
// of date order, or an export that was never installed was found DURING the
// outage. Sheet-only, so the rows render in the fast half.
function installFallbackTabs(inboundDates, outboundDates, phRows) {
  installHealth({ props: { NEON_HOST: 'h' } });
  const sheets = {};
  h.state.spreadsheet.getSheets().forEach(function (sh) { sheets[sh.getName()] = [['h']]; });
  if (inboundDates) sheets['Inbound Calls'] = [['Call Date', 'Call ID']].concat(inboundDates.map(function (d, i) { return [d, 'i' + i]; }));
  if (outboundDates) sheets['Outbound Calls'] = [['Call Date', 'Call ID']].concat(outboundDates.map(function (d, i) { return [d, 'o' + i]; }));
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.ctx.getLatestDataDate = function () { return '2026-11-06'; };   // a Friday
  h.ctx.readPipelineHealth_ = function () { return phRows || []; };  // newest first
}
function clearFallbackStubs() { h.ctx.getLatestDataDate = undefined; h.ctx.readPipelineHealth_ = undefined; }

test('OFB-2: a current, ordered copy reads ok, in the FAST half, with its size against the cell cap', function () {
  installFallbackTabs(['2026-11-05', '2026-11-06', '2026-11-06'], ['2026-11-05'], [
    { step: 'inboundExport', status: 'success', timestamp: '2026-11-07 09:01', notes: '2 replaced, 0 pruned' },
    { step: 'outboundExport', status: 'success', timestamp: '2026-11-07 09:02', notes: '' },
  ]);
  let opened = 0;
  h.ctx.getDashboardNeonConn_ = function () { opened++; return { close: function () {} }; };
  try {
    const data = h.call('getSystemHealth', { part: 'fast' });
    const ib = rowByKey(data, 'fallback-inbound'), ob = rowByKey(data, 'fallback-outbound');
    assert.equal(ib.section, 'sheets');
    assert.equal(ib.status, 'ok');
    assert.match(ib.value, /^through 2026-11-06 · 3 rows · \d+ cells \([\d.]+% of the 10M cap\)/);
    assert.match(ib.hint, /Last inboundExport run: success @ 2026-11-07 09:01/);
    assert.match(ib.hint, /INBOUND_EXPORT_KEEP_DAYS/);
    assert.equal(ob.status, 'ok', 'one workday behind is the routine morning gap, and it is said');
    assert.match(ob.value, /^through 2026-11-05 \(1 workday behind 2026-11-06\)/);
    assert.equal(opened, 0, 'sheet-only: it must render mid-outage');
  } finally { clearFallbackStubs(); }
});

test('OFB-2: a copy two workdays behind warns and says whether the export ran; a weekend is not a workday', function () {
  // Latest daily data Fri 11-06; inbound copy stops Wed 11-04 (2 workdays), outbound Thu 10-29.
  installFallbackTabs(['2026-11-03', '2026-11-04'], ['2026-10-29'], [
    { step: 'inboundExport', status: 'failure', timestamp: '2026-11-07 09:01', notes: 'Neon unreachable (expected; copy kept): timeout' },
  ]);
  try {
    const data = h.call('getSystemHealth', { part: 'fast' });
    const ib = rowByKey(data, 'fallback-inbound'), ob = rowByKey(data, 'fallback-outbound');
    assert.equal(ib.status, 'warn');
    assert.match(ib.value, /through 2026-11-04 · 2 workdays behind the daily data \(2026-11-06\)/);
    assert.match(ib.hint, /Last inboundExport run: failure @ 2026-11-07 09:01 — Neon unreachable/);
    assert.equal(ob.status, 'warn');
    assert.match(ob.value, /6 workdays behind/, 'Oct 30, Nov 2-6: the weekend is not counted');
    assert.match(ob.hint, /No outboundExport run in the last \d+ Pipeline Health entries — the daily export is probably not installed/);
    assert.match(ob.hint, /Operator State #50/);
    // A Monday anchor: Friday's copy is zero workdays behind on a weekend-only gap.
    assert.equal(h.call('healthWorkdaysAfter_', '2026-11-06', '2026-11-08'), 0);
    assert.equal(h.call('healthWorkdaysAfter_', '2026-11-06', '2026-11-09'), 1);
  } finally { clearFallbackStubs(); }
});

test('OFB-2: rows out of date order warn (the outage readers stop early); a missing tab warns only when Neon is in use', function () {
  installFallbackTabs(['2026-11-05', '2026-11-06', '2026-10-20'], null, []);
  try {
    const data = h.call('getSystemHealth', { part: 'fast' });
    const ib = rowByKey(data, 'fallback-inbound'), ob = rowByKey(data, 'fallback-outbound');
    assert.equal(ib.status, 'warn');
    assert.match(ib.value, /through 2026-11-06 · rows OUT OF DATE ORDER/);
    assert.match(ib.hint, /Refresh now re-sorts it before it connects/);
    assert.equal(ob.status, 'warn');
    assert.equal(ob.value, 'tab not found');
    // No Neon at all: nothing for a copy to stand in for.
    installHealth({});
    const quiet = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'fallback-outbound');
    assert.equal(quiet.status, 'muted');
  } finally { clearFallbackStubs(); }
});

test('OFB-2 / OFB-5: empty columns right of the data are named as cap cost', function () {
  const v = h.call('healthFallbackTabVerdict_', { sheet: 'Outbound Calls', item: '#50', menu: 'Outbound Calls Tab',
    step: 'outboundExport', neonConfigured: true, exists: true, rows: 1000, latestIso: '2026-11-06', outOfOrder: false,
    anchorIso: '2026-11-06', lag: 0, lastRun: null, scanRows: 250, cells: 26026, capPct: 0.3, spareCols: 14 });
  assert.equal(v.status, 'ok');
  assert.match(v.hint, /14 empty column\(s\) right of the data count against the cell cap/);
});

// ── Storage by table: the THIRD capacity row (roadmap parallel track) ────────
// Rides the shared connection like retention-risk; helpers live in
// NeonRetention.gs (not loaded here) so the row is typeof-gated and both are
// stubbed -- the verdict's own pins are in neon-retention.test.js.
function installStorage(reading) {
  installHealth({ props: { NEON_HOST: 'h' } });
  const calls = { byTable: [], verdict: [] };
  h.ctx.neonStorageByTable_ = function (conn) {
    calls.byTable.push(conn);
    if (reading instanceof Error) throw reading;
    return reading;
  };
  h.ctx.neonStorageVerdict_ = function (r, cap) {
    calls.verdict.push({ reading: r, cap: cap });
    return { status: cap > 0 ? 'ok' : 'muted', value: 'V(' + r.dbBytes + ',' + cap + ')', hint: 'H' };
  };
  return calls;
}
function uninstallStorage() { h.ctx.neonStorageByTable_ = undefined; h.ctx.neonStorageVerdict_ = undefined; }

test('storage: the row reads ONCE on the shared connection and passes NEON_STORAGE_CAP_MB to the verdict', function () {
  const calls = installStorage({ dbBytes: 7, tables: [] });
  const conn = { close: function () {} };
  let opened = 0;
  h.ctx.getDashboardNeonConn_ = function () { opened++; return conn; };
  h.state.props.NEON_STORAGE_CAP_MB = '512';
  const row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'neon-storage');
  assert.equal(row.section, 'neon');
  assert.equal(row.status, 'ok');
  assert.equal(row.value, 'V(7,512)');
  assert.equal(row.hint, 'H');
  assert.equal(calls.byTable.length, 1, 'one storage read per load');
  assert.equal(calls.byTable[0], conn, 'the SHARED connection (R21), not a second handshake');
  assert.equal(opened, 1, 'still one connection for the whole neon part');
  assert.equal(calls.verdict[0].cap, 512);
  // Unset cap -> 0 -> the verdict's informational branch.
  delete h.state.props.NEON_STORAGE_CAP_MB;
  const row2 = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'neon-storage');
  assert.equal(row2.status, 'muted');
  assert.equal(calls.verdict[1].cap, 0);
  uninstallStorage();
});

test('storage: unreachable Neon renders MUTED without calling the reader (the outage already warns above)', function () {
  const calls = installStorage({ dbBytes: 7, tables: [] });
  h.ctx.getDashboardNeonConn_ = function () { return null; };
  const row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'neon-storage');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /unreachable/);
  assert.equal(calls.byTable.length, 0);
  uninstallStorage();
});

test('storage: a throwing reader degrades to its own warn row; the fast part and an absent helper render no row', function () {
  installStorage(new Error('permission denied for pg_class'));
  h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  const row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'neon-storage');
  assert.equal(row.status, 'warn');
  assert.equal(row.value, 'probe failed');
  assert.match(row.hint, /permission denied/);
  assert.equal(rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'neon-storage'), undefined, 'sheet-only half (R21)');
  uninstallStorage();
  assert.equal(rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'neon-storage'), undefined);
  // Unconfigured Neon: no row either (nothing to measure).
  installStorage({ dbBytes: 1, tables: [] });
  installHealth({});
  h.ctx.neonStorageByTable_ = function () { throw new Error('must not be called when NEON_HOST is unset'); };
  assert.equal(rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'neon-storage'), undefined);
  uninstallStorage();
});

// ── EA-1: per-surface egress attribution ─────────────────────────────────────
// The single monthly total left egress reduction blind: the biggest lever
// depends on WHICH reader is spending. Every neonNoteEgress_ callsite now
// passes a short surface label; the gauge stores a per-label sub-count and
// the Health row renders the top consumers.

test('EA-1: neonNoteEgress_ attributes bytes per surface; readNeonEgress_ ranks top consumers', function () {
  hNeon.state.props = {};
  hNeon.call('neonNoteEgress_', 1000, 'dqe');
  hNeon.call('neonNoteEgress_', 4000, 'inbound');
  hNeon.call('neonNoteEgress_', 500, 'dqe');
  const out = hNeon.call('readNeonEgress_');
  assert.equal(out.bytes, 5500, 'the total still accumulates unchanged');
  assert.equal(out.reads, 3);
  const top = JSON.parse(JSON.stringify(out.top));
  assert.deepEqual(top, [
    { surface: 'inbound', bytes: 4000, reads: 1 },
    { surface: 'dqe', bytes: 1500, reads: 2 },
  ]);
});

test('EA-1: unlabeled reads land in "other"; label overflow folds into "other"', function () {
  hNeon.state.props = {};
  hNeon.call('neonNoteEgress_', 100);   // legacy no-label call
  for (let i = 0; i < 30; i++) hNeon.call('neonNoteEgress_', 10, 'surface-' + i);
  const out = hNeon.call('readNeonEgress_');
  const stored = JSON.parse(hNeon.state.props.NEON_EGRESS_MTD);
  const labels = Object.keys(stored.by);
  assert.ok(labels.length <= 24, 'distinct labels capped so the property stays small (got ' + labels.length + ')');
  assert.ok(stored.by.other, 'the unlabeled read and the overflow both land in other');
  assert.equal(out.bytes, 100 + 300, 'totals never lose overflow bytes');
});

test('EA-1: a pre-attribution stored value upgrades in place (earlier reads stay unattributed)', function () {
  const mk = hNeon.call('neonEgressMonthKey_');
  hNeon.state.props = {
    NEON_EGRESS_MTD: JSON.stringify({ m: mk, bytes: 7000, reads: 4 }),
  };
  hNeon.call('neonNoteEgress_', 1000, 'qcd');
  const out = hNeon.call('readNeonEgress_');
  assert.equal(out.bytes, 8000);
  assert.equal(out.reads, 5);
  assert.deepEqual(JSON.parse(JSON.stringify(out.top)),
    [{ surface: 'qcd', bytes: 1000, reads: 1 }]);
});

test('EA-1: the Health row appends the top-consumer ranking when attribution exists', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.readNeonEgress_ = function () {
    return { month: '2026-08', bytes: 6 * 1024 * 1024, reads: 20, budgetMb: 0, pctOfBudget: null,
             top: [{ surface: 'dqe', bytes: 4 * 1024 * 1024, reads: 12 },
                   { surface: 'heatmap', bytes: 2 * 1024 * 1024, reads: 8 }] };
  };
  const row = rowByKey(h.call('getSystemHealth'), 'neon-egress');
  assert.match(row.value, /top: dqe 4 MB, heatmap 2 MB/);
  // ...and a pre-attribution payload (no top) renders exactly as before.
  h.ctx.readNeonEgress_ = function () {
    return { month: '2026-08', bytes: 5 * 1024 * 1024, reads: 12, budgetMb: 0, pctOfBudget: null };
  };
  const row2 = rowByKey(h.call('getSystemHealth'), 'neon-egress');
  assert.ok(row2.value.indexOf('top:') === -1);
});


// ── Batch 2 (2026-09-03 broad scan): the Health page's false-green / sticky-red cluster ──

function isoDaysAgo_(n) { return new Date(Date.now() - n * 86400000).toISOString(); }
function phStampDaysAgo_(n) {
  // The Pipeline Health reader's 'yyyy-MM-dd HH:mm' shape (script-TZ wall clock).
  const d = new Date(Date.now() - n * 86400000);
  const p = function (x) { return String(x).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function withTriggers_(fns, fn) {
  const orig = h.ctx.ScriptApp;
  h.ctx.ScriptApp = Object.assign({}, orig, {
    getProjectTriggers: function () {
      return fns.map(function (f) { return { getHandlerFunction: function () { return f; } }; });
    },
  });
  try { return fn(); } finally { h.ctx.ScriptApp = orig; }
}

test('O-2: a LATE queue-report outcome paints the row amber (it used to read green)', function () {
  installHealth({ props: {
    NEON_HOST: 'h',
    QUEUE_REPORT_LAST_RESULT: 'LATE 2026-07-09 — QCD data did not land before the window closed; the poller keeps retrying.',
  } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-queuereport').status, 'warn');
  // A late SEND leads with "Sent" and stays green.
  installHealth({ props: { NEON_HOST: 'h',
    QUEUE_REPORT_LAST_RESULT: 'Sent 2026-07-09 to 3 subscribers (LATE — QCD data landed after the morning window) at X' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-queuereport').status, 'ok');
});

test('O-14 -> ENG-5: QUEUE_REPORT_LAST is now WRITTEN beside every outcome, and a row without it still renders', function () {
  // O-14 dropped the key because nothing wrote it; ENG-5 writes it through
  // queueReportRecordResult_, so the Health row reads it again.
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'QueueReportEmail.gs'), 'utf8');
  assert.match(src, /function queueReportRecordResult_[\s\S]{0,200}QUEUE_REPORT_LAST_PROP, new Date\(\)\.toISOString\(\)/);
  assert.doesNotMatch(src.replace(/function queueReportRecordResult_[\s\S]*?\n}\n/, ''),
    /setProperty\(QUEUE_REPORT_LAST_RESULT_PROP/, 'every outcome write goes through the recorder');
  // A pre-ENG-5 install (result string only) still renders from the result alone.
  installHealth({ props: { NEON_HOST: 'h', QUEUE_REPORT_LAST_RESULT: 'Sent 2026-07-16 to 4 subscribers at X' } });
  const row = rowByKey(h.call('getSystemHealth'), 'out-queuereport');
  assert.equal(row.status, 'ok');
  assert.doesNotMatch(row.value, / @ /, 'no phantom timestamp suffix');
});

test('ENG-6: a malformed EMAIL_BCC entry is named on the Health page; a clean or unset one adds no row', function () {
  installHealth({ props: { NEON_HOST: 'h', EMAIL_BCC: 'audit@x.com;robin@x' } });
  const row = rowByKey(h.call('getSystemHealth'), 'email-bcc');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /1 malformed address\(es\) ignored: robin@x/);
  assert.match(row.hint, /Still copying: audit@x\.com/);
  installHealth({ props: { NEON_HOST: 'h', EMAIL_BCC: 'audit@x.com' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'email-bcc'), undefined);
  installHealth({ props: { NEON_HOST: 'h' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'email-bcc'), undefined);
});

test('ENG-6: a digest cadence with no subscribers (IDLE) renders muted, not amber; the queue report\'s NO-SUBSCRIBERS stays amber', function () {
  installHealth({ props: { NEON_HOST: 'h',
    DIGEST_LAST_monthly: isoDaysAgo_(1), DIGEST_LAST_RESULT_monthly: 'IDLE 2026-09-30: no active monthly subscriber rows matched -- nothing to send' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-digest-monthly').status, 'muted');
  assert.equal(h.call('healthOutcomeIsBad_', 'IDLE 2026-09-30: no active monthly subscriber rows matched'), false);
  assert.equal(h.call('healthOutcomeIsBad_', 'NO-SUBSCRIBERS 2026-07-10 — the data was ready'), true, 'O-9 untouched');
});

test('ENG-5: a digest / queue-report send that STARTED after its last outcome and never finished reads INTERRUPTED', function () {
  const hoursAgo = function (n) { return new Date(Date.now() - n * 3600000).toISOString(); };
  // Killed mid-send: started 2h ago, last outcome (yesterday's ok) 1 day ago.
  installHealth({ props: { NEON_HOST: 'h',
    DIGEST_LAST_daily: isoDaysAgo_(1), DIGEST_LAST_RESULT_daily: 'ok 2026-09-21: sent 5 of 5 at X',
    DIGEST_STARTED_daily: hoursAgo(2) } });
  let row = rowByKey(h.call('getSystemHealth'), 'out-digest-daily');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /INTERRUPTED: a send started/);
  // Finished: the outcome is later than the start -> ok.
  installHealth({ props: { NEON_HOST: 'h',
    DIGEST_LAST_daily: hoursAgo(1.9), DIGEST_LAST_RESULT_daily: 'ok 2026-09-22: sent 5 of 5 at X',
    DIGEST_STARTED_daily: hoursAgo(2) } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-digest-daily').status, 'ok');
  // In flight right now (started 5 min ago) is not flagged.
  installHealth({ props: { NEON_HOST: 'h',
    DIGEST_LAST_daily: isoDaysAgo_(1), DIGEST_LAST_RESULT_daily: 'ok 2026-09-21: sent 5 of 5 at X',
    DIGEST_STARTED_daily: hoursAgo(0.08) } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-digest-daily').status, 'ok');
  // Queue report: same shape.
  installHealth({ props: { NEON_HOST: 'h',
    QUEUE_REPORT_LAST: isoDaysAgo_(1), QUEUE_REPORT_LAST_RESULT: 'Sent 2026-09-21 to 4 subscribers at X',
    QUEUE_REPORT_STARTED: hoursAgo(3) } });
  row = rowByKey(h.call('getSystemHealth'), 'out-queuereport');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /INTERRUPTED/);
});

test('ENG-5: an armed digest cadence silent past its allowance goes STALE (daily 4d / weekly 9d / monthly 35d)', function () {
  installHealth({ props: { NEON_HOST: 'h',
    DIGEST_LAST_daily: isoDaysAgo_(6), DIGEST_LAST_RESULT_daily: 'ok 2026-09-15: sent 5 of 5 at X',
    DIGEST_LAST_weekly: isoDaysAgo_(6), DIGEST_LAST_RESULT_weekly: 'ok 2026-09-14: sent 2 of 2 at X',
    DIGEST_LAST_monthly: isoDaysAgo_(30), DIGEST_LAST_RESULT_monthly: 'ok 2026-08-31: sent 1 of 1 at X' } });
  const data = withTriggers_(['runDailyDigests_', 'runWeeklyDigests_', 'runMonthlyDigests_'],
    function () { return h.call('getSystemHealth'); });
  assert.equal(rowByKey(data, 'out-digest-daily').status, 'warn');
  assert.match(rowByKey(data, 'out-digest-daily').value, /STALE/);
  assert.equal(rowByKey(data, 'out-digest-weekly').status, 'ok', '6 days is inside the weekly allowance');
  assert.equal(rowByKey(data, 'out-digest-monthly').status, 'ok', '30 days is inside the monthly allowance');
});

test('O-7: an INCONCLUSIVE watchdog outcome warns, and the ingest watchdog has an outcome row', function () {
  installHealth({ props: { NEON_HOST: 'h',
    DQE_SILENCE_WATCH_LAST: '2026-07-16 07:00',
    DQE_SILENCE_WATCH_LAST_RESULT: 'INCONCLUSIVE — QCD read failed; state untouched, the next run re-checks',
    INGEST_WATCHDOG_LAST: isoDaysAgo_(0.1),
    INGEST_WATCHDOG_LAST_RESULT: 'INCONCLUSIVE — Pipeline Health unreadable (missing/empty sheet or parse error); state untouched, the next run re-checks',
  } });
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'out-dqesilence').status, 'warn', 'a check that could not check is not green');
  const iw = rowByKey(data, 'out-ingestwatch');
  assert.ok(iw, 'the ingest watchdog was the one flag-gated engine with no outcome row');
  assert.equal(iw.status, 'warn');
  installHealth({ props: { NEON_HOST: 'h', INGEST_WATCHDOG_LAST: isoDaysAgo_(0.1), INGEST_WATCHDOG_LAST_RESULT: 'fresh' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-ingestwatch').status, 'ok');
});

test('O-3 / C2-5: a failure-only step name ages out of pipe-failures; a recurring one and a normal step do not', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  // 1. buildDQE:neon failed 10 days ago and (by construction) never logs
  //    success -> not flagged, but named in the hint.
  h.ctx.readPipelineHealth_ = function () {
    return [{ timestamp: phStampDaysAgo_(10), step: 'buildDQE:neon', status: 'failure', notes: 'unreachable' },
            { timestamp: phStampDaysAgo_(0.5), step: 'processIntegratedHistory:DQE', status: 'success', notes: '' }];
  };
  let row = rowByKey(h.call('getSystemHealth'), 'pipe-failures');
  assert.equal(row.status, 'ok', 'a 10-day-old failure-only row is not a live failure');
  assert.match(row.hint, /buildDQE:neon/, 'but it is disclosed');
  assert.match(row.hint, /never log a success row/);
  // 2. The same step failed YESTERDAY -> flagged.
  h.ctx.readPipelineHealth_ = function () {
    return [{ timestamp: phStampDaysAgo_(1), step: 'buildDQE:neon', status: 'failure', notes: 'unreachable' }];
  };
  row = rowByKey(h.call('getSystemHealth'), 'pipe-failures');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /buildDQE:neon/);
  // 3. A step that DOES log successes keeps the M1 rule regardless of age:
  //    its latest row is failure, so it is failing.
  h.ctx.readPipelineHealth_ = function () {
    return [{ timestamp: phStampDaysAgo_(10), step: 'processIntegratedHistory:DQE', status: 'failure', notes: 'x' }];
  };
  row = rowByKey(h.call('getSystemHealth'), 'pipe-failures');
  assert.equal(row.status, 'warn');
  // 4. The list and INV-44 agree on the failure-only names.
  const names = h.ctx.HEALTH_FAILURE_ONLY_STEPS_;
  ['processIntegratedHistory:CDR:neon', 'processIntegratedHistory:QCD:neon', 'processIntegratedHistory:Direct:neon',
   'buildDQE:neon', 'processIntegratedHistory:CSR-guard', 'neonMirror:gave-up', 'bulkBackfill:QCD', 'bulkBackfill:CSR',
   'bulkBackfill:CDR', 'processBatchArchive:CDR:neon', 'processBatchArchive:QCD:neon']
    .forEach(function (n) { assert.ok(names.indexOf(n) !== -1, n + ' is failure-only'); });
  const inv = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'docs', 'invariants.md'), 'utf8');
  names.forEach(function (n) { assert.ok(inv.indexOf(n) !== -1, 'INV-44 names ' + n); });
  delete h.ctx.readPipelineHealth_;
});

test('O-4: an armed engine whose last RECORDED outcome is older than its allowance warns STALE', function () {
  // Cache warm: daily trigger, 4-day allowance. 10 days old + installed -> stale.
  installHealth({ props: { NEON_HOST: 'h', CACHE_WARM_LAST: isoDaysAgo_(10), CACHE_WARM_LAST_RESULT: 'ok (12 warmed, 900ms)' } });
  let row = withTriggers_(['warmReportCaches_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-warm'); });
  assert.equal(row.status, 'warn');
  assert.match(row.value, /STALE: last recorded outcome is 10(\.\d)? day\(s\) old/);
  assert.match(row.value, /6-minute kill/);
  // Same age, trigger NOT installed -> just an old ok (the svc row says "not installed").
  row = rowByKey(h.call('getSystemHealth'), 'out-warm');
  assert.equal(row.status, 'ok');
  // Fresh outcome + installed -> ok.
  installHealth({ props: { NEON_HOST: 'h', CACHE_WARM_LAST: isoDaysAgo_(1), CACHE_WARM_LAST_RESULT: 'ok (12 warmed, 900ms)' } });
  row = withTriggers_(['warmReportCaches_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-warm'); });
  assert.equal(row.status, 'ok');
  // A flag-gated engine with the flag OFF is never aged (its svc row already
  // says "installed but DISABLED"); with the flag ON it is.
  installHealth({ props: { NEON_HOST: 'h', DQE_SILENCE_WATCH_LAST: '2026-01-05 07:00', DQE_SILENCE_WATCH_LAST_RESULT: 'ok 0 silent' } });
  row = withTriggers_(['runDqeSilenceWatch_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-dqesilence'); });
  assert.equal(row.status, 'ok', 'flag off -> not aged');
  installHealth({ props: { NEON_HOST: 'h', DQE_SILENCE_WATCH_ENABLED: 'true', DQE_SILENCE_WATCH_LAST: '2026-01-05 07:00', DQE_SILENCE_WATCH_LAST_RESULT: 'ok 0 silent' } });
  row = withTriggers_(['runDqeSilenceWatch_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-dqesilence'); });
  assert.equal(row.status, 'warn', 'flag on + armed + months old -> stale');
  // Window-gated keep-warm carries no allowance: an old ping is not stale.
  installHealth({ props: { NEON_HOST: 'h', NEON_KEEPWARM_ENABLED: 'true', NEON_KEEPWARM_LAST: isoDaysAgo_(30), NEON_KEEPWARM_LAST_RESULT: 'ok 12ms' } });
  row = withTriggers_(['keepNeonWarm_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-keepwarm'); });
  assert.equal(row.status, 'ok');
});

test('O-4: healthAgeMs_ reads both stamp shapes and rejects junk', function () {
  const f = h.ctx.healthAgeMs_;
  const now = Date.now();
  assert.ok(Math.abs(f(new Date(now - 3600000).toISOString(), now) - 3600000) < 1000, 'ISO instant');
  assert.ok(f(phStampDaysAgo_(2), now) > 1.9 * 86400000 && f(phStampDaysAgo_(2), now) < 2.1 * 86400000, 'reader wall-clock stamp');
  assert.equal(f('', now), null);
  assert.equal(f('not a date', now), null);
});

test('R43: a PARTIAL queue-report outcome paints the row amber (the classifier is a prefix ALLOWLIST)', function () {
  // The bad-word regex matches fail|error|unreachable|skipped -- none of which
  // appear in "PARTIAL". Every prefix in that list (MISSED, GAPS,
  // NO-SUBSCRIBERS, SILENT, EMPTY, LATE, INCONCLUSIVE) had to be added by hand
  // after a run that had NOT gone out rendered green; this is the same hole.
  installHealth({ props: {
    NEON_HOST: 'h',
    QUEUE_REPORT_LAST_RESULT: 'PARTIAL 2026-07-09 - the report computed only 6 of 14 mapped '
      + 'departments before its 240s compute budget ran out; NOT sent, marker not claimed.',
  } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-queuereport').status, 'warn',
    'a refused partial must never read as a successful send');
});

// -- H1: the company-holidays SOURCE row ---------------------------------------

test('health H1: company-holidays row names the live source -- none / sheet / a shadowed property', function () {
  installHealth();
  let data = h.call('getSystemHealth');
  let row = rowByKey(data, 'company-holidays');
  assert.equal(row.status, 'warn', 'WKE-1: nothing configured -> scheduled emails go out on holidays');
  assert.ok(/0 ranges from none/.test(row.value), row.value);
  assert.ok(/Holidays & exception days/.test(row.hint), row.hint);

  installHealth({ holidayRows: [['2099-12-25', 'Christmas', '', '']] });
  data = h.call('getSystemHealth');
  row = rowByKey(data, 'company-holidays');
  assert.equal(row.status, 'ok');
  assert.equal(row.value, '1 range from sheet');
  assert.equal(row.hint, '');

  // Property still set beside a populated sheet: IGNORED, and the row says so
  // (a silently-shadowed list is how a date hides from the external reader).
  installHealth({ holidayRows: [['2099-12-25', 'Christmas', '', '']], props: { COMPANY_HOLIDAYS: '2026-07-03' } });
  data = h.call('getSystemHealth');
  row = rowByKey(data, 'company-holidays');
  assert.equal(row.status, 'warn');
  assert.ok(/IGNORED/.test(row.hint) && /clear the property/.test(row.hint), row.hint);
  assert.equal(rowByKey(data, 'prop-COMPANY_HOLIDAYS').status, 'ok', 'the presence row is unchanged');

  // Property only (a pre-H1 install that has not moved its dates yet): ok, from property.
  installHealth({ props: { COMPANY_HOLIDAYS: '2026-07-03, 2099-12-25' } });
  data = h.call('getSystemHealth');
  row = rowByKey(data, 'company-holidays');
  assert.equal(row.status, 'ok');
  assert.equal(row.value, '2 ranges from property');

  // WKE-1: every listed day is past -- the next holiday would be a working day.
  installHealth({ holidayRows: [['2020-12-25', 'Christmas', '', '']] });
  row = rowByKey(h.call('getSystemHealth'), 'company-holidays');
  assert.equal(row.status, 'warn');
  assert.match(row.hint, /in the past, so scheduled emails WILL go out on the next one/);
});

// -- H2: the published-standards row ------------------------------------------

test('health H2: dashboard-standards row -- current / empty / stale / not published', function () {
  installHealth();
  let row = rowByKey(h.call('getSystemHealth'), 'dashboard-standards');
  assert.equal(row.status, 'ok', 'the fixture publishes exactly the live resolution');
  assert.equal(row.value, '1 row -- current');

  installHealth({ standardsEmpty: true });
  row = rowByKey(h.call('getSystemHealth'), 'dashboard-standards');
  assert.equal(row.status, 'warn');
  assert.equal(row.value, 'sheet is empty');

  // A property edited by hand (bypassing the Alerts modal) leaves the sheet
  // saying 80/10 while the dashboard now tints against 85/5 -- STALE.
  installHealth({ props: { ANSWER_TARGETS: 'global=85, band=5' } });
  h.ctx.ANSWER_TARGETS_MEMO_ = null;
  row = rowByKey(h.call('getSystemHealth'), 'dashboard-standards');
  assert.equal(row.status, 'warn');
  assert.ok(/STALE/.test(row.value) && /team-tools reads the SHEET/.test(row.hint), row.hint);
  h.ctx.ANSWER_TARGETS_MEMO_ = null;

  installHealth({ missingSheets: ['Dashboard Standards'] });
  const data = h.call('getSystemHealth');
  row = rowByKey(data, 'dashboard-standards');
  assert.equal(row.status, 'muted');
  assert.equal(row.value, 'not published');
  assert.equal(rowByKey(data, 'setup-sheets').status, 'warn', 'the twelfth sheet is a setup() sheet');
  assert.ok(/Dashboard Standards/.test(rowByKey(data, 'setup-sheets').value));
});

// H3: the trigger-quota row (ported from team-tools' pre-flight). 20 is the
// platform cap; the row warns at 17 so an operator has three installs of
// headroom before the 21st throws at install time.
test('H3: the trg-quota row counts installed triggers against the 20 cap and warns at 17', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  const few = ['a_', 'b_', 'c_'];
  let row = withTriggers_(few, function () { return rowByKey(h.call('getSystemHealth'), 'trg-quota'); });
  assert.equal(row.status, 'ok');
  assert.equal(row.value, '3 of 20 installed');
  assert.equal(row.hint, '');
  const many = []; for (let i = 0; i < 17; i++) many.push('fn' + i + '_');
  row = withTriggers_(many, function () { return rowByKey(h.call('getSystemHealth'), 'trg-quota'); });
  assert.equal(row.status, 'warn');
  assert.equal(row.value, '17 of 20 installed');
  assert.ok(/21st trigger/.test(row.hint) && /dispatcher/.test(row.hint), row.hint);
  // The empty inventory (the shim default) is a clean 0 -- no false warn on a fresh install.
  assert.equal(rowByKey(h.call('getSystemHealth'), 'trg-quota').value, '0 of 20 installed');
});

// ── O-9 (broad-scan 2026-09-17): the outcome classifier is ONE table-driven contract ──

test('O-9: healthOutcomeIsBad_ -- ok prefix is healthy; failure words and every engine prefix are bad', function () {
  const bad = [
    'FAILED-ALL (0 warmed, 16 failed, 900ms)',          // O-1: CacheWarm all-failed
    'FAILED (threw before assessing): boom',           // O-4: a watchdog's own throw
    'stale (alert sent)', 'stale (already alerted)',   // O-9: the ingest watchdog's own verdict
    'UNPARSEABLE 2 failure row(s) have no readable Timestamp',   // OD-7
    'SKIPPED-LOCK: daily digests skipped',             // O-5
    'FAILED-PARTIAL 2026-09-16: 1 dept error(s)',      // O-5 alerts
    'FAILED-PROBE 1 table probe error(s) over x',      // OD-1
    'MISSED 2026-07-09 ...', 'LATE 2026-07-09 ...', 'EMPTY 2026-07-09 ...', 'PARTIAL 2026-07-09 ...',
    'NO-SUBSCRIBERS 2026-07-09 ...', 'GAPS 3 finding(s)', 'SILENT 1 dept(s)', 'INCONCLUSIVE — source unreadable',
    'skipped (no latest date)', 'ERROR: x', '3 failure(s) -- email send FAILED', 'unreachable',
    'NOTIFY-FAILED 2 new, 0 continuing, 0 recovered-open (x..y) — EMAIL NOT SENT (send failed)',   // ENG-7
    'WARN | store sheets | WARNING backup workbook at 85% of the 10M-cell cap',   // BU-2
    'PARTIAL | store drive | inbound_calls partial (3 month file(s) written)',      // BU-3
  ];
  bad.forEach(function (r) { assert.equal(h.call('healthOutcomeIsBad_', r), true, 'bad: ' + r); });
  const good = [
    'ok (12 warmed, 3 insights skipped on budget)',   // designed-normal partial work
    'ok (no new failures)', 'ok clean over 2026-01-01..2026-09-01', 'OK 2026-09-16: sent 3 of 3',
    'fresh', 'Sent 2026-07-09 to 4',
  ];
  good.forEach(function (r) { assert.equal(h.call('healthOutcomeIsBad_', r), false, 'good: ' + r); });
  assert.equal(h.call('healthOutcomeIsBad_', ''), false);
});

test('O-9: the ingest watchdog\'s own stale verdict paints its outcome row amber', function () {
  installHealth({ props: { INGEST_WATCHDOG_LAST: new Date().toISOString(),
                           INGEST_WATCHDOG_LAST_RESULT: 'stale (alert sent)' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-ingestwatch').status, 'warn');
});

// ── O-5: the two REQUIRED engines have outcome rows ──────────────────────

test('O-5: daily alerts + the three digest cadences render outcome rows, amber on a bad prefix', function () {
  installHealth({ props: {
    ALERTS_LAST: new Date().toISOString(), ALERTS_LAST_RESULT: 'ok 2026-09-16: 14 dept(s) assessed, 2 fired',
    DIGEST_LAST_RESULT_daily: 'ok 2026-09-16: sent 3 of 3',
    DIGEST_LAST_RESULT_weekly: 'FAILED-ALL 2026-09-12: 0 of 2 digests sent',
    DIGEST_LAST_RESULT_monthly: 'SKIPPED-LOCK: monthly digests skipped -- another run held the script lock',
  } });
  const data = h.call('getSystemHealth');
  assert.equal(rowByKey(data, 'out-alerts').status, 'ok');
  assert.equal(rowByKey(data, 'out-digest-daily').status, 'ok');
  assert.equal(rowByKey(data, 'out-digest-weekly').status, 'warn');
  assert.equal(rowByKey(data, 'out-digest-monthly').status, 'warn');
  installHealth({ props: { ALERTS_LAST: new Date().toISOString(),
                           ALERTS_LAST_RESULT: 'FAILED-PARTIAL 2026-09-16: 1 dept error(s); 14 dept(s) assessed' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-alerts').status, 'warn');
  installHealth({});
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-alerts').value, 'never run');
});

// ── OD-2: retention-risk never reads ok on a probe error ─────────────────

test('OD-2: a retention probe error is a warn, not "every surviving date is mirrored"', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  h.ctx.ncCallLegsHorizon_ = function () { return { state: 'ok', dates: ['2026-08-10', '2026-08-11'], error: '' }; };
  h.ctx.getDashboardNeonConn_ = function () { return { close: function () {} }; };
  h.ctx.ncRetentionRisk_ = function () {
    return { tables: [
      { table: 'inbound_calls', atRisk: [], error: 'canceling statement due to statement timeout' },
      { table: 'outbound_calls', atRisk: [] },
    ] };
  };
  const row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'retention-risk');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /could not check 1 table\(s\): inbound_calls: canceling statement/);
  assert.doesNotMatch(row.value, /every surviving/);
});

// ── O-11: the beacon row is ok while the cap is not reached ──────────────

test('O-11: client-beacon row reads the window count and is ok below the cap', function () {
  installHealth({});
  h.state.cache.set('cissue:count', '3');
  const row = rowByKey(h.call('getSystemHealth'), 'client-beacon');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /^3 of 15 emails used/);
});

test('O-9: a company holiday inside the gap extends a daily engine\'s STALE allowance by a day', function () {
  // 4.5 days old = Fri 10:00 -> Wed 22:00: past the 4-day allowance. With a
  // Monday holiday in the gap the engine legitimately did not run that day.
  const at = new Date(Date.now() - 4.5 * 86400000).toISOString();
  const holidayIso = Utilities_fmt_(new Date(Date.now() - 2.5 * 86400000));
  installHealth({ props: { NEON_HOST: 'h', INGEST_WATCHDOG_ENABLED: 'true',
                           INGEST_WATCHDOG_LAST: at, INGEST_WATCHDOG_LAST_RESULT: 'fresh' } });
  delete h.ctx.isCompanyHoliday_;
  let row = withTriggers_(['runIngestWatchdog_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-ingestwatch'); });
  assert.equal(row.status, 'warn', 'no holiday: 4.5 d > 4 d allowance -> STALE');
  h.ctx.isCompanyHoliday_ = function (iso) { return iso === holidayIso; };
  try {
    row = withTriggers_(['runIngestWatchdog_'], function () { return rowByKey(h.call('getSystemHealth'), 'out-ingestwatch'); });
    assert.equal(row.status, 'ok', 'one holiday in the gap: 4.5 d <= 5 d allowance');
  } finally { delete h.ctx.isCompanyHoliday_; }
});
function Utilities_fmt_(d) {
  return h.ctx.Utilities.formatDate(d, h.ctx.TZ, 'yyyy-MM-dd');
}

// B2/ENG-1 (broad-scan 2026-10-12): DEFERRED promises a retry within the hour.
// A DEFERRED older than that means the retry chain was lost -- it used to read
// green until the 4-day STALE check, and that day's sends never happened.
test('B2/ENG-1: a DEFERRED alerts / digest outcome older than the retry window reads RETRY LOST', function () {
  const hoursAgo = function (n) { return new Date(Date.now() - n * 3600000).toISOString(); };
  installHealth({ props: { NEON_HOST: 'h', ALERTS_LAST: hoursAgo(0.5),
    ALERTS_LAST_RESULT: 'DEFERRED 2026-09-21: DQE data is through 2026-09-18 at 08:05 -- retrying in 60 min' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-alerts').status, 'ok', 'a fresh deferral is the designed state');
  installHealth({ props: { NEON_HOST: 'h', ALERTS_LAST: hoursAgo(4),
    ALERTS_LAST_RESULT: 'DEFERRED 2026-09-21: DQE data is through 2026-09-18 at 08:05 -- retrying in 60 min' } });
  const row = rowByKey(h.call('getSystemHealth'), 'out-alerts');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /RETRY LOST/);
  installHealth({ props: { NEON_HOST: 'h', DIGEST_LAST_daily: hoursAgo(5),
    DIGEST_LAST_RESULT_daily: 'DEFERRED 2026-09-21: DQE data is through 2026-09-18' } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-digest-daily').status, 'warn', 'the digest cadences too');
});

test('WKE-1: a digest or coaching run HELD over a day off is fine until its day has passed', function () {
  const day = function (n) { return Utilities_fmt_(new Date(Date.now() + n * 86400000)); };
  const row = function (key, props) { installHealth({ props: Object.assign({ NEON_HOST: 'h' }, props) }); return rowByKey(h.call('getSystemHealth'), key); };
  const held = function (n) { return { DIGEST_LAST_weekly: isoDaysAgo_(1), DIGEST_LAST_RESULT_weekly: 'HELD 2026-09-04: a weekend or company holiday -- sends on ' + day(n) + '. At x' }; };
  assert.equal(row('out-digest-weekly', held(1)).status, 'ok');
  assert.equal(row('out-digest-weekly', held(0)).status, 'ok', 'due today');
  const lost = row('out-digest-weekly', held(-1));
  assert.equal(lost.status, 'warn');
  assert.match(lost.value, /HELD RUN LOST: it was due /);
  assert.equal(row('out-coaching', { COACHING_DELIVERY_LAST: isoDaysAgo_(2), COACHING_DELIVERY_LAST_RESULT: 'HELD: a weekend or company holiday -- sends on ' + day(-1) }).status, 'warn');
});

test('Batch 4 follow-on: a daily-alerts run that STARTED after its last outcome and never finished reads INTERRUPTED', function () {
  const hoursAgo = function (n) { return new Date(Date.now() - n * 3600000).toISOString(); };
  installHealth({ props: { NEON_HOST: 'h',
    ALERTS_LAST: isoDaysAgo_(1), ALERTS_LAST_RESULT: 'ok 2026-09-21: 14 dept(s) assessed, 2 fired',
    ALERTS_STARTED: hoursAgo(2) } });
  const row = rowByKey(h.call('getSystemHealth'), 'out-alerts');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /INTERRUPTED/);
  installHealth({ props: { NEON_HOST: 'h',
    ALERTS_LAST: hoursAgo(1.9), ALERTS_LAST_RESULT: 'ok 2026-09-22: 14 dept(s) assessed, 2 fired',
    ALERTS_STARTED: hoursAgo(2) } });
  assert.equal(rowByKey(h.call('getSystemHealth'), 'out-alerts').status, 'ok');
});

// ── PROPS-1 (reflect 207-211): the Script Properties store's 500 KB quota ────
// One quota for every key; a full store makes every setProperty throw. The
// row names the largest key FAMILY (numbered chunks folded) and never a value.
test('PROPS-1: propsUtf8Bytes_ counts UTF-8 bytes, not UTF-16 units', function () {
  const f = h.fn('propsUtf8Bytes_');
  assert.equal(f('abc'), 3);
  assert.equal(f('é'), 2);
  assert.equal(f('—'), 3);          // em dash
  assert.equal(f('😀'), 4);         // a surrogate pair is ONE 4-byte code point
  assert.equal(f(null), 0);
});

test('PROPS-1: propsStoreUsage_ folds numbered chunks into one family and ranks the top three', function () {
  const props = { ESC_SNAPSHOT_1: 'x'.repeat(8000), ESC_SNAPSHOT_2: 'x'.repeat(8000), ESC_SNAPSHOT_META: '{}',
                  ESC_SNAPSHOT_ACT_1: 'y'.repeat(5000), NEON_PASS: 'secret', ADMIN_EMAILS: 'a@x.com' };
  const u = JSON.parse(JSON.stringify(h.call('propsStoreUsage_', props)));
  assert.equal(u.top[0].name, 'ESC_SNAPSHOT_*');
  assert.equal(u.top[0].bytes, 2 * (14 + 8000));
  assert.equal(u.top[1].name, 'ESC_SNAPSHOT_ACT_*');
  assert.equal(u.top.length, 3);
  assert.ok(JSON.stringify(u).indexOf('secret') === -1, 'sizes only -- a value never leaves the helper');
  assert.equal(u.pct, Math.round(u.bytes / (500 * 1024) * 100));
});

test('PROPS-1: the props-store row sits in the visible CONFIG section and warns at 80%, value-free', function () {
  installHealth({ props: { NEON_HOST: 'h', NEON_PASS: 'hunter2-secret' } });
  const row = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'props-store');
  assert.equal(row.section, 'config', 'not the folded inventory -- a full store is an outage');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /^\d+ KB of 500 KB \(\d+%\) · largest: /);
  assert.ok((row.value + row.hint).indexOf('hunter2-secret') === -1);
  // ~410 KB in snapshot chunks -> past 80% -> warn, naming the family.
  const big = { NEON_HOST: 'h' };
  for (let i = 1; i <= 52; i++) big['ESC_SNAPSHOT_' + i] = 'z'.repeat(8000);
  installHealth({ props: big });
  const w = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'props-store');
  assert.equal(w.status, 'warn');
  assert.match(w.value, /largest: ESC_SNAPSHOT_\* \d+ KB/);
  assert.match(w.hint, /^Near the cap: at 100% EVERY property write in this project fails/);
});

// ── ESC-DDL (reflect 207-211): did the escalations linked-copy migration land?
test('ESC-DDL: the esc-schema row reads ONCE on the shared connection; unreachable is muted, a throw warns', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  const conn = { close: function () {} };
  let opened = 0, reads = [];
  h.ctx.getDashboardNeonConn_ = function () { opened++; return conn; };
  h.ctx.escSchemaRead_ = function (c) { reads.push(c); return { columns: ['x'], indexes: [] }; };
  h.ctx.escSchemaVerdict_ = function (r) { return { status: 'warn', value: 'V' + r.columns.length, hint: 'H' }; };
  try {
    const row = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'esc-schema');
    assert.equal(row.section, 'neon');
    assert.equal(row.status, 'warn');
    assert.equal(row.value, 'V1');
    assert.equal(reads.length, 1);
    assert.equal(reads[0], conn, 'the SHARED connection (R21)');
    assert.equal(opened, 1);
    h.ctx.getDashboardNeonConn_ = function () { return null; };
    assert.equal(rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'esc-schema').status, 'muted');
    h.ctx.getDashboardNeonConn_ = function () { return conn; };
    h.ctx.escSchemaRead_ = function () { throw new Error('denied'); };
    const t = rowByKey(h.call('getSystemHealth', { part: 'neon' }), 'esc-schema');
    assert.equal(t.status, 'warn');
    assert.equal(t.value, 'probe failed');
  } finally { h.ctx.escSchemaRead_ = undefined; h.ctx.escSchemaVerdict_ = undefined; }
});

// ENG-5 (broad-scan 2026-10-12): the 6 h window is FIXED. Each put used to
// re-arm a full 6 h TTL, so a trickle of errors never let it close.
test('ENG-5: counters expire WITH their window (TTL = time left), and an elapsed window starts everyone at zero', function () {
  installHealth({ props: { ADMIN_EMAILS: 'admin@x.com' } });
  h.state.cache = new Map();
  h.state.sentEmails.length = 0;
  const realCS = h.ctx.CacheService;
  const ttls = [];
  h.ctx.CacheService = { getScriptCache: function () {
    const c = realCS.getScriptCache();
    return { get: c.get, remove: c.remove, put: function (k, v, t) { ttls.push({ k: k, t: t }); return c.put(k, v, t); } };
  } };
  try {
    const opened = Date.now() - 5 * 3600 * 1000;   // a window that opened 5 h ago
    h.state.cache.set('cissue:start', String(opened));
    h.state.cache.set('cissue:count', '3');
    assert.equal(h.call('reportClientIssue', { kind: 'uncaught', message: 'late in the window' }).emailed, true);
    const countPut = ttls.filter(function (x) { return x.k === 'cissue:count'; })[0];
    assert.ok(countPut.t <= 3600 && countPut.t > 3500, 'TTL is what is LEFT of the window (~1 h), not a fresh 6 h: ' + countPut.t);
    assert.equal(h.state.cache.get('cissue:count'), '4');
    assert.equal(h.state.cache.get('cissue:start'), String(opened), 'an email inside the window does not move its start');

    // The window has elapsed (a cache that kept the keys): a fresh window, counts at zero.
    h.state.cache.set('cissue:start', String(Date.now() - 7 * 3600 * 1000));
    h.state.cache.set('cissue:count', '15');
    h.state.cache.set('cissue:capat', 'old');
    assert.equal(h.call('reportClientIssue', { kind: 'uncaught', message: 'new window' }).emailed, true, 'an old cap does not carry over');
    assert.equal(h.state.cache.get('cissue:count'), '1');
    assert.ok(!h.state.cache.get('cissue:capat'), 'the old cap marker is gone');
  } finally { h.ctx.CacheService = realCS; }
});

// AC-6 (broad-scan 2026-10-01): one signed-in user could spend the whole
// 15-email window with crafted messages, silencing everyone else's errors.
test('AC-6: one user gets at most CLIENT_ISSUE_USER_CAP_ emails per window; the rest of the window stays for others', function () {
  installHealth({ props: { ADMIN_EMAILS: 'admin@x.com,admin2@x.com' } });
  h.state.cache = new Map();
  h.state.sentEmails.length = 0;
  const cap = h.ctx.CLIENT_ISSUE_USER_CAP_;
  assert.ok(cap < h.ctx.CLIENT_ISSUE_WINDOW_CAP_, 'a sub-cap, below the shared window');
  const results = [];
  for (let i = 0; i < cap + 3; i++) results.push(h.call('reportClientIssue', { kind: 'uncaught', message: 'flood ' + i }).emailed);
  assert.equal(results.filter(Boolean).length, cap, 'pre-AC-6 all ' + (cap + 3) + ' were emailed');
  assert.equal(h.state.cache.get('cissue:count'), String(cap), 'capped reports do not spend the shared window');
  assert.ok(!h.state.cache.get('cissue:capat'), 'and never trip the window cap-reached note');
  h.state.userEmail = 'admin2@x.com';
  assert.equal(h.call('reportClientIssue', { kind: 'uncaught', message: 'a real error elsewhere' }).emailed, true,
    'another user\'s error still reaches the admins');
});

// EN-1 (broad-scan 2026-10-01): four engines are installed from the EDITOR,
// so a second admin running one owns that trigger -- invisible to this page
// (which runs as the deployer) and unremovable by the deployer's uninstall.
test('EN-1: a trigger recorded as installed by ANOTHER account is named, not reported as missing', function () {
  installHealth({ props: {
    PIPELINE_WATCH_ENABLED: 'true', DQE_SILENCE_WATCH_ENABLED: 'true',
    TRIGGER_INSTALLERS: JSON.stringify({ runPipelineWatch_: 'second.admin@x.com', runDqeSilenceWatch_: 'admin@x.com' }),
  } });
  const out = h.call('getSystemHealth');
  const pw = rowByKey(out, 'trg-pipewatch');
  assert.equal(pw.status, 'warn');
  assert.match(pw.value, /installed by second\.admin@x\.com -- another account/,
    'pre-EN-1: "NO trigger installed but PIPELINE_WATCH_ENABLED=true -- it never runs"');
  assert.match(pw.hint, /reinstall as admin@x\.com/);
  // Installed by the deployer itself (this page's identity): the ordinary rules apply.
  assert.match(rowByKey(out, 'trg-dqesilence').value, /NO trigger installed/);
});

test('EN-1: the five editor-run installers record (and clear) who installed them', function () {
  const fs = require('fs'), path = require('path');
  const dash = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
  [['PipelineWatch.gs', 'runPipelineWatch_'], ['DqeSilenceWatch.gs', 'runDqeSilenceWatch_'],
   ['SheetCoverage.gs', 'runSheetCoverageWeekly_'], ['NeonRetention.gs', 'runNeonRetentionWeekly_'],
   ['IngestWatchdog.gs', 'runIngestWatchdog_']].forEach(function (x) {   // F17: EN-1 missed this one
    const src = fs.readFileSync(path.join(dash, x[0]), 'utf8');
    assert.ok(src.indexOf("recordTriggerInstaller_('" + x[1] + "', true)") !== -1, x[0] + ' install records');
    assert.ok(src.indexOf("recordTriggerInstaller_('" + x[1] + "', false)") !== -1, x[0] + ' uninstall clears');
  });
  installHealth({});
  h.call('recordTriggerInstaller_', 'runPipelineWatch_', true);
  assert.deepEqual(JSON.parse(h.state.props.TRIGGER_INSTALLERS), { runPipelineWatch_: 'admin@x.com' });
  h.call('recordTriggerInstaller_', 'runPipelineWatch_', false);
  assert.deepEqual(JSON.parse(h.state.props.TRIGGER_INSTALLERS), {});
});

// F40 (broad-scan 2026-10-14): the two projects that share the INV-16 pair
// each report a hash of the copy they run (deploy.sh's stamp token), and the
// inv16-skew row warns when they differ -- a one-sided deploy after an INV-16
// edit used to leave the other project's DQE build on the old rules unseen.
test('F40: inv16-skew reads the newest hash per project and warns only when the two differ', function () {
  const imp = function (hash, ts) {
    return hsRow('autoImport', 'success', 'Call_Legs_2026-10-13 | build: deploy.sh 2026-10-13T06:00:00Z | git abc1234 | main | cdr-import inv16 ' + hash, ts);
  };
  const rep = function (hash, ts) {
    return hsRow('buildDQE', 'success', 'callDate=10/13/2026 | build: deploy.sh 2026-10-13T06:00:00Z | git abc1234 | main | cdr-report inv16 ' + hash, ts);
  };
  installHealth();
  h.ctx.readPipelineHealth_ = function () { return [imp('1a2b3c4d')]; };
  let row = rowByKey(h.call('getSystemHealth'), 'inv16-skew');
  assert.equal(row.status, 'muted');
  assert.match(row.value, /not reported yet by cdr-report/);

  // Newest first: today's cdr-import hash moved; cdr-report still runs the old copy.
  h.ctx.readPipelineHealth_ = function () {
    return [imp('9f9f9f9f', '2026-10-14 06:00'), rep('1a2b3c4d', '2026-10-14 05:00'), imp('1a2b3c4d', '2026-10-13 06:00')];
  };
  row = rowByKey(h.call('getSystemHealth'), 'inv16-skew');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /cdr-import runs 9f9f9f9f, cdr-report runs 1a2b3c4d/);
  assert.match(row.hint, /Deploy the other with scripts\/deploy\.sh/);

  h.ctx.readPipelineHealth_ = function () { return [imp('9f9f9f9f'), rep('9f9f9f9f')]; };
  row = rowByKey(h.call('getSystemHealth'), 'inv16-skew');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /both run 9f9f9f9f/);
  // A bare push (no token) reports nothing, rather than a false match.
  assert.deepEqual(JSON.parse(JSON.stringify(h.call('healthInv16Latest_', [hsRow('autoImport', 'success', 'build: unstamped')]))), {});
});

test('F40: deploy.sh stamps the sibling projects with their INV-16 hash and warns on a one-sided deploy', { skip: process.platform === 'win32' }, function () {
  const fs = require('fs'), path = require('path'), os = require('os');
  const { spawnSync } = require('child_process');
  const sh = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'deploy.sh'), 'utf8');
  assert.match(sh, /STAMP="\$\{STAMP\} \| \$\{DIR#apps-script\/\} inv16 \$\{INV16_HASH\}"/, 'the token the Health row parses');
  assert.match(sh, /warn: \$OTHER_DIR was last deployed \(from this checkout\) at/);
  // The hash function: same pair -> same hash, either project; missing file -> ''.
  const fnStart = sh.indexOf('inv16_hash_() {');
  const fn = sh.slice(fnStart, sh.indexOf('\n}\n', fnStart) + 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv16-'));
  try {
    ['a', 'b'].forEach(function (d) {
      fs.mkdirSync(path.join(dir, d));
      fs.writeFileSync(path.join(dir, d, 'neonWrite.js'), 'var x = 1;\n');
      fs.writeFileSync(path.join(dir, d, 'buildDQEHistoricalData.js'), 'var y = 2;\n');
    });
    const hash = function (d) { return spawnSync('bash', ['-c', fn + '\ninv16_hash_ "$1"', '_', path.join(dir, d)], { encoding: 'utf8' }).stdout; };
    assert.match(hash('a'), /^[0-9a-f]{8}$/);
    assert.equal(hash('a'), hash('b'), 'byte-identical pairs hash alike across projects');
    fs.writeFileSync(path.join(dir, 'b', 'neonWrite.js'), 'var x = 3;\n');
    assert.notEqual(hash('a'), hash('b'), 'an INV-16 edit moves the hash');
    fs.rmSync(path.join(dir, 'b', 'neonWrite.js'));
    assert.equal(hash('b'), '', 'an unreadable pair reports nothing');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// G4 (broad-scan 259, E3): every deploy.sh stamp carries all three projects'
// code hashes (`trees d=.. i=.. r=..`) as that checkout held them. The newest
// deploy stands in for HEAD; a project whose own deployed hash differs from
// that record is running older code. An untouched project hashes the same,
// so it never reads as behind for a change it did not need.
test('G4: deploy-currency parses each project\'s stamp and warns only for a project behind the newest deploy', function () {
  const J = function (x) { return JSON.parse(JSON.stringify(x)); };
  const stamp = function (ts, git, d, i, r, proj) {
    return 'deploy.sh ' + ts + ' | git ' + git + ' | main' + (proj ? ' | ' + proj + ' inv16 aaaaaaaa' : '')
      + ' | trees d=' + d + ' i=' + i + ' r=' + r;
  };
  assert.equal(h.call('healthParseDeployStamp_', 'unstamped — last push bypassed scripts/deploy.sh'), null);
  assert.equal(h.call('healthParseDeployStamp_', 'deploy.sh 2026-10-13T06:00:00Z | git abc | main'), null, 'a pre-G4 stamp has no trees');
  assert.deepEqual(J(h.call('healthParseDeployStamp_', stamp('2026-10-13T06:00:00Z', 'abc1234', '11111111', '22222222', '33333333'))),
    { ts: '2026-10-13T06:00:00Z', git: 'abc1234', trees: { d: '11111111', i: '22222222', r: '33333333' } });

  const D = '11111111', I = '22222222', R = '33333333', I2 = '44444444';
  const rows = [
    { notes: 'Call_Legs_2026-10-14 | build: ' + stamp('2026-10-14T06:00:00Z', 'bbb', D, I, R, 'cdr-import') },
    { notes: 'Call_Legs_2026-10-13 | build: ' + stamp('2026-10-10T06:00:00Z', 'old', D, I2, R, 'cdr-import') },
    { notes: 'DQE | build: ' + stamp('2026-10-12T06:00:00Z', 'ccc', D, I2, R, 'cdr-report') },
  ];
  const stamps = J(h.call('healthDeployStamps_', rows, stamp('2026-10-11T06:00:00Z', 'aaa', D, I2, R)));
  assert.equal(stamps['cdr-import'].git, 'bbb', 'the NEWEST row per project wins');
  assert.equal(stamps['cdr-report'].git, 'ccc');
  assert.equal(stamps.dashboard.git, 'aaa');

  // Newest deploy = cdr-import (10-14), which saw cdr-import at I. Everyone's
  // own hash matches what it saw: d=D (dashboard ran D), r=R (report ran R).
  const ok = J(h.call('healthDeployCurrency_', stamps));
  assert.equal(ok.status, 'ok', JSON.stringify(ok));
  assert.match(ok.value, /cdr-import deployed 2026-10-14T06:00:00Z from git bbb/);

  // Now cdr-report's deployed code (r) is older than what the newest deploy saw.
  stamps['cdr-report'].trees.r = '99999999';
  const warn = J(h.call('healthDeployCurrency_', stamps));
  assert.equal(warn.status, 'warn');
  assert.match(warn.value, /^cdr-report behind the newest deploy/);
  assert.doesNotMatch(warn.value, /dashboard/, 'an untouched project is not behind');

  const muted = J(h.call('healthDeployCurrency_', { dashboard: stamps.dashboard }));
  assert.equal(muted.status, 'muted');
  assert.match(muted.value, /not reported yet by cdr-import, cdr-report/);
});

test('G4: deploy.sh stamps every project\'s tree hash, and the hash skips the stamp file and moves on any code edit', { skip: process.platform === 'win32' }, function () {
  const fs = require('fs'), path = require('path'), os = require('os');
  const { spawnSync } = require('child_process');
  const sh = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'deploy.sh'), 'utf8');
  assert.match(sh, /STAMP="\$\{STAMP\} \| trees d=\$\{TREES_D\} i=\$\{TREES_I\} r=\$\{TREES_R\}"/, 'the token the Health row parses');
  const start = sh.indexOf('project_tree_hash_() {');
  const fn = sh.slice(start, sh.indexOf('\n}\n', start) + 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-'));
  try {
    const hash = function () { return spawnSync('bash', ['-c', fn + '\nproject_tree_hash_ "$1"', '_', dir], { encoding: 'utf8' }).stdout.trim(); };
    fs.writeFileSync(path.join(dir, 'Code.gs'), 'function a() {}\n');
    fs.writeFileSync(path.join(dir, 'page.html'), '<p>x</p>\n');
    fs.writeFileSync(path.join(dir, 'BuildStamp.gs'), "var BUILD_STAMP_ = 'one';\n");
    const h1 = hash();
    assert.match(h1, /^[0-9a-f]{8}$/);
    fs.writeFileSync(path.join(dir, 'BuildStamp.gs'), "var BUILD_STAMP_ = 'two';\n");
    fs.writeFileSync(path.join(dir, 'notes.md'), 'not pushed code\n');
    assert.equal(hash(), h1, 'the stamp file and non-code files do not move the hash');
    fs.writeFileSync(path.join(dir, 'page.html'), '<p>y</p>\n');
    assert.notEqual(hash(), h1, 'a code edit moves it');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(spawnSync('bash', ['-c', fn + '\nproject_tree_hash_ /no/such/dir'], { encoding: 'utf8' }).stdout, '');
});

// RUN-10 (broad-scan 2026-11-09, Batch 5 follow-on): under CONFIG_SOURCE=neon
// the config sheets are no longer written, so a Neon outage quietly served
// the sheet's older mappings.
test('RUN-10: the config-source row warns when this request read Dept Config from the sheet under CONFIG_SOURCE=neon', function () {
  installHealth();
  h.ctx.getConfigSource_ = function () { return 'neon'; };
  h.ctx.readDeptConfigRows_ = function () { return []; };
  h.ctx.deptConfigFellBack_ = function () { return true; };
  let row = rowByKey(h.call('getSystemHealth'), 'config-source');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /reading the SHEET \(Neon unreachable\)/);
  assert.match(row.hint, /may be out of date until Neon is back/);
  // Neon answered: the plain row.
  h.ctx.deptConfigFellBack_ = function () { return false; };
  row = rowByKey(h.call('getSystemHealth'), 'config-source');
  assert.equal(row.status, 'muted');
  assert.equal(row.value, 'neon');
  // CONFIG_SOURCE=sheet never asks.
  installHealth();
  h.ctx.readDeptConfigRows_ = function () { throw new Error('must not be read for this row'); };
  h.ctx.deptConfigFellBack_ = function () { return true; };
  row = rowByKey(h.call('getSystemHealth'), 'config-source');
  assert.equal(row.status, 'muted');
  assert.equal(row.value, 'sheet');
  delete h.ctx.readDeptConfigRows_; delete h.ctx.deptConfigFellBack_;
});

test('F29: a historical-sort row whose latest run is over two days old warns STALE, whatever it last said', function () {
  installHealth();
  h.ctx.readPipelineHealth_ = function () {
    return ['DQE', 'QCD'].map(function (l) {
      return hsRow('historicalSort:' + l, 'success', 'clean -- 40 rows single-typed and in date order', hsTs(60));
    });
  };
  const row = rowByKey(h.call('getSystemHealth'), 'historical-sort');
  assert.equal(row.status, 'warn', 'a stopped nightly check must not keep reading "ok"');
  assert.match(row.value, /^stale: no run recorded for 2 days/);
  assert.match(row.hint, /every night/);
  assert.match(row.hint, /no failures/);
  assert.match(row.hint, /Operator State #61/);
  // A run from last night is not stale.
  h.ctx.readPipelineHealth_ = function () {
    return [hsRow('historicalSort:DQE', 'success', 'clean -- 40 rows single-typed and in date order', hsTs(30))];
  };
  assert.equal(rowByKey(h.call('getSystemHealth'), 'historical-sort').status, 'ok');
});

// ── F30 (cycle 261): the repair-backup workbook, forecast from DQE's grid ────
// cdr-report keeps the newest HR_BACKUP_KEEP_ whole-grid snapshots per sheet in
// its own workbook (Operator State #59); the dashboard cannot open it, but a
// full set of DQE snapshots is KEEP x DQE's allocated grid.
test('F30: repair-backup-cells forecasts KEEP x the DQE grid against the 10M cap, and warns before it is full', function () {
  installHealth({ props: { NEON_HOST: 'h' } });
  const mk = (rows, cols) => {
    const ss = makeFakeSpreadsheet({ sheets: { 'DQE Historical Data': [['h']] } });
    ss.getSheets()[0]._maxRows = rows;
    ss.getSheets()[0]._maxColumns = cols;
    return ss;
  };
  h.state.spreadsheet = mk(10000, 37);   // 370,000 cells a copy
  let row = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'repair-backup-cells');
  assert.equal(row.section, 'sheets');
  assert.equal(row.status, 'ok');
  assert.match(row.value, /^6 DQE snapshots = 2220000 cells \(22% of its 10M cap\)/);
  assert.match(row.hint, /Operator State #59/);
  assert.match(row.hint, /not read/, 'it says it is a forecast');
  h.state.spreadsheet = mk(45100, 37);   // ~1.67M a copy -- the scan's measured size
  row = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'repair-backup-cells');
  assert.equal(row.status, 'warn');
  assert.match(row.value, /\(100% of its 10M cap\)/);
  assert.match(row.hint, /^Over the cap: the next bulk repair/);
  // No DQE sheet: no forecast row (nothing to measure).
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'Other': [['h']] } });
  assert.equal(rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'repair-backup-cells'), undefined);
});

// ── G5 (cycle 261 E1): a feed queue mapped to no department ─────────────────
test('G5: healthUnmappedSplitQueues_ totals the split queues no department claims, busiest first', function () {
  const row = (date, agent, split) => ({ dateIso: date, agent: agent, queueSplit: JSON.stringify(split) });
  const rows = [
    row('2026-11-24', 'Anna', { A_Q_CSR: { r: 10, a: 9 }, A_Q_NewLine: { r: 4, a: 3 } }),
    row('2026-11-25', 'Ben', { 'a_q_csr ': { r: 2, a: 2 }, A_Q_NewLine: { r: 6, a: 6 }, A_Q_Other: { r: 1, a: 0 } }),
    row('2026-11-25', 'Cara', { A_Q_Quiet: { r: 0, a: 0 } }),          // no rings: not listed
    { dateIso: '2026-11-25', agent: 'A_Q_Sentinel', queueSplit: JSON.stringify({ A_Q_Lost: { r: 9 } }) },   // INV-23
    { dateIso: '2026-11-25', agent: 'Dan', queueSplit: '' },           // no split
    { dateIso: '2026-11-25', agent: 'Eve', queueSplit: '{bad' },
  ];
  const res = JSON.parse(JSON.stringify(h.call('healthUnmappedSplitQueues_', rows, { a_q_csr: true })));
  assert.equal(res.splitRows, 3);
  assert.deepEqual(res.queues, [
    { queue: 'A_Q_NewLine', rung: 10, answered: 9, days: 2, agents: 2 },
    { queue: 'A_Q_Other', rung: 1, answered: 0, days: 1, agents: 1 },
  ], 'matched case- and space-insensitively, as the narrowing matches; sentinels and ringless queues left out');
});

test('G5: the Health row warns with the queues and what the scope makes them mean; ok when every queue maps', function () {
  installHealth();
  const split = (q) => [{ dateIso: '2026-11-25', agent: 'Anna', queueSplit: JSON.stringify(q) }];
  let rows = split({ A_Q_CSR: { r: 5, a: 5 }, A_Q_NewLine: { r: 3, a: 2 } });
  let from = null;
  h.ctx.getDqeReadSource_ = function () { return 'sheet'; };
  h.ctx.getLatestDataDate = function () { return '2026-11-27'; };
  h.ctx.sheetFetchDqeRows_ = function (f, t) { from = f + '..' + t; return rows; };
  h.ctx.getAllDepartments_ = function () { return ['CSR']; };
  h.ctx.inboundQueuesForDept_ = function () { return ['A_Q_CSR']; };
  h.ctx.getQueueSplitScope_ = function () { return 'dept'; };
  try {
    let r = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'queue-unmapped');
    assert.equal(from, '2026-11-14..2026-11-27', 'the 14-day split window ending at the latest DQE date');
    assert.equal(r.section, 'config');
    assert.equal(r.status, 'warn');
    assert.equal(r.value, '1 queue(s) mapped to no department: A_Q_NewLine (3 rings over 1 day)');
    assert.match(r.hint, /QUEUE_SPLIT_SCOPE=dept: these calls are left out of EVERY department/);
    assert.match(r.hint, /Inbound queue aliases/);
    h.ctx.getQueueSplitScope_ = function () { return 'off'; };
    r = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'queue-unmapped');
    assert.match(r.hint, /QUEUE_SPLIT_SCOPE is off, so per-agent figures still count them/);
    rows = split({ A_Q_CSR: { r: 5, a: 5 } });
    r = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'queue-unmapped');
    assert.equal(r.status, 'ok');
    rows = [{ dateIso: '2026-11-25', agent: 'Anna', queueSplit: '' }];
    r = rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'queue-unmapped');
    assert.equal(r.status, 'muted');
    assert.match(r.value, /no per-queue split/);
    // A NEON read source: the fast half leaves it to the Neon half (R21).
    h.ctx.getDqeReadSource_ = function () { return 'neon'; };
    assert.equal(rowByKey(h.call('getSystemHealth', { part: 'fast' }), 'queue-unmapped'), undefined);
  } finally {
    ['getLatestDataDate', 'sheetFetchDqeRows_', 'getAllDepartments_', 'inboundQueuesForDept_', 'getQueueSplitScope_'].forEach(function (k) { delete h.ctx[k]; });
  }
});
