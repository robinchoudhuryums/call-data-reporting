'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
// Legacy (prototype-agnostic) deepEqual: arrays built inside the vm realm have a
// different Array.prototype than the test realm, so assert/strict's deepEqual
// (which checks prototypes) false-fails on them.
const { deepEqual } = require('node:assert');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

// Pipeline-failure watchdog (PipelineWatch.gs, testing-feedback #3): an hourly
// trigger scans the Pipeline Health sheet for `failure` rows newer than a
// watermark and emails the admins. The scan is a pure helper; the trigger is
// exercised end-to-end against a fake Pipeline Health sheet.
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'PipelineWatch.gs'] });
// The engines read the calendar (WKE-1, no-weekend-email.test.js); here every day is a working day.
h.ctx.isNonWorkingDay_ = function () { return false; };

const HDR = ['Timestamp', 'Step', 'Status', 'Rows', 'Duration (ms)', 'Notes'];

function phRow(ms, step, status, notes) {
  return [new Date(ms), step, status, null, null, notes || ''];
}

// Rebuild the Pipeline Health sheet (props persist across calls, so the
// watermark carries over between simulated trigger runs).
function setRows(rows) {
  h.state.props.SPREADSHEET_ID = 'fake';
  h.state.spreadsheet = makeFakeSpreadsheet({
    sheets: { 'Pipeline Health': [HDR].concat(rows) },
  });
}

function resetState() {
  h.state.props = { SPREADSHEET_ID: 'fake', PIPELINE_WATCH_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com' };
  h.state.sentEmails.length = 0;
}

// ── Pure scan helper ──────────────────────────────────────────────────

test('scan: baseline run (sinceMs=null) flags NO failures but still finds maxTsMs', function () {
  const rows = [
    { tsMs: 100, step: 'buildDQE', status: 'failure', notes: 'boom' },
    { tsMs: 200, step: 'autoImport', status: 'success', notes: '' },
  ];
  const r = h.call('pipelineWatchScan_', rows, null);
  assert.equal(r.newFailures.length, 0, 'no failures on the baseline run');
  assert.equal(r.maxTsMs, 200);
});

test('scan: returns failures newer than the watermark, ascending; ignores success + old', function () {
  const rows = [
    { tsMs: 300, step: 'C', status: 'failure', notes: 'new-2' },
    { tsMs: 150, step: 'A', status: 'failure', notes: 'old (<= watermark)' },
    { tsMs: 250, step: 'B', status: 'failure', notes: 'new-1' },
    { tsMs: 400, step: 'D', status: 'success', notes: 'newer but not a failure' },
  ];
  const r = h.call('pipelineWatchScan_', rows, 200);
  deepEqual(r.newFailures.map(function (f) { return f.step; }), ['B', 'C'], 'ascending, only >200 failures');
  assert.equal(r.maxTsMs, 400, 'maxTsMs spans success rows too');
});

test('scan: rows with no usable timestamp are skipped, do not break maxTsMs', function () {
  const rows = [
    { tsMs: null, step: 'X', status: 'failure', notes: 'no ts -> cannot dedup' },
    { tsMs: 500, step: 'Y', status: 'failure', notes: 'ok' },
  ];
  const r = h.call('pipelineWatchScan_', rows, 100);
  deepEqual(r.newFailures.map(function (f) { return f.step; }), ['Y']);
  assert.equal(r.maxTsMs, 500);
});

// ── Trigger end-to-end ────────────────────────────────────────────────

test('trigger: disabled -> no email, no state written', function () {
  resetState();
  h.state.props.PIPELINE_WATCH_ENABLED = 'false';
  setRows([phRow(1000, 'buildDQE', 'failure', 'x')]);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 0);
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, undefined, 'no watermark written while disabled');
});

test('trigger: first run establishes a silent baseline (no email), later failures alert once', function () {
  resetState();
  // First run: an EXISTING failure is in history -> baseline, no email.
  setRows([
    phRow(1000, 'buildDQE', 'failure', 'pre-install failure'),
    phRow(2000, 'autoImport', 'success', ''),
  ]);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 0, 'baseline never blasts the backlog');
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /baseline/);
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, '2000', 'watermark = newest row');

  // Second run: a NEW failure lands after the baseline -> one email.
  setRows([
    phRow(1000, 'buildDQE', 'failure', 'pre-install failure'),
    phRow(2000, 'autoImport', 'success', ''),
    phRow(3000, 'processIntegratedHistory:QCD:neon', 'failure', 'mirror threw'),
  ]);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1, 'exactly one alert for the new failure');
  assert.match(h.state.sentEmails[0].subject, /Pipeline failure: 1 new/);
  assert.match(h.state.sentEmails[0].body, /processIntegratedHistory:QCD:neon/);
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, '3000', 'watermark advanced past the new failure');

  // Third run: nothing new -> no second email, healthy result.
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1, 'the same failure is not re-alerted');
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /no new failures/);
});

test('trigger: a failed send leaves the watermark un-advanced so it retries (OPS-1)', function () {
  resetState();
  // Baseline first.
  setRows([phRow(1000, 'autoImport', 'success', '')]);
  h.call('runPipelineWatch_');
  const baseTs = h.state.props.PIPELINE_WATCH_LAST_TS;

  // New failure, but the mail send throws (quota) -> notify returns false.
  setRows([
    phRow(1000, 'autoImport', 'success', ''),
    phRow(4000, 'buildDQE', 'failure', 'threw'),
  ]);
  const realMail = h.ctx.MailApp;
  h.ctx.MailApp = { sendEmail: function () { throw new Error('Service invoked too many times'); } };
  try {
    h.call('runPipelineWatch_');
  } finally { h.ctx.MailApp = realMail; }
  assert.equal(h.state.sentEmails.length, 0, 'send threw -> nothing captured');
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, baseTs, 'watermark NOT advanced on a failed send');
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /FAILED/);

  // Mail works again -> the retry actually sends and advances the watermark.
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1, 'retry delivers the previously-failed alert');
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, '4000');
});

// ── O-6: tail-clip widening predicate ────────────────────────────────────────
test('O-6: pipelineWatchTailClipped_ flags a clipped tail whose oldest row is past the watermark', function () {
  const f = h.fn('pipelineWatchTailClipped_');
  const rows = [{ tsMs: 5000 }, { tsMs: 6000 }, { tsMs: 7000 }];
  // Clipped (3 of 3 requested) + oldest (5000) > watermark (1000) -> widen.
  assert.equal(f(rows, 3, 1000), true);
  // Window already reaches the watermark -> no widen.
  assert.equal(f(rows, 3, 5000), false);
  // Not clipped (whole sheet fits in the request) -> no widen.
  assert.equal(f(rows, 300, 1000), false);
  // First-run baseline (null / 0 watermark) never widens.
  assert.equal(f(rows, 3, null), false);
  assert.equal(f(rows, 3, 0), false);
  // No usable oldest timestamp -> can't reason, no widen.
  assert.equal(f([{ tsMs: null }, { tsMs: 6000 }, { tsMs: 7000 }], 3, 1000), false);
});

// ── R7 (G-1): aux signals — NeonBackup failure + read-back streak ────────

test('aux: failed backup run alerts once per run timestamp, re-arms on ok', function () {
  // New failed run, no marker -> alert + marker set to the run timestamp.
  let d = h.ctx.pipelineWatchAuxDecide_({
    backupResult: 'FAILED: quota exceeded', backupAt: '2026-07-19T06:00:00Z',
    backupMark: null, readErrRaw: null, readMark: null, minStreak: 3,
  });
  assert.equal(d.alerts.length, 1);
  assert.match(d.alerts[0], /Neon backup/);
  assert.equal(d.backupMarkNext, '2026-07-19T06:00:00Z');

  // Same failed run already alerted -> silent, marker untouched.
  d = h.ctx.pipelineWatchAuxDecide_({
    backupResult: 'FAILED: quota exceeded', backupAt: '2026-07-19T06:00:00Z',
    backupMark: '2026-07-19T06:00:00Z', readErrRaw: null, readMark: null, minStreak: 3,
  });
  assert.equal(d.alerts.length, 0);
  assert.equal(d.backupMarkNext, undefined);

  // Healthy run -> marker clears (re-armed for the NEXT failed run).
  d = h.ctx.pipelineWatchAuxDecide_({
    backupResult: 'ok | escalations 120 rows', backupAt: '2026-07-26T06:00:00Z',
    backupMark: '2026-07-19T06:00:00Z', readErrRaw: null, readMark: null, minStreak: 3,
  });
  assert.equal(d.alerts.length, 0);
  assert.equal(d.backupMarkNext, '');

  // A 'skipped (Neon unreachable...)' run is NOT ok-prefixed -> alertable.
  d = h.ctx.pipelineWatchAuxDecide_({
    backupResult: 'skipped (Neon unreachable/unconfigured)', backupAt: '2026-08-02T06:00:00Z',
    backupMark: null, readErrRaw: null, readMark: null, minStreak: 3,
  });
  assert.equal(d.alerts.length, 1);
});

test('aux: read-back streak alerts once per streak at the threshold, re-arms on clear', function () {
  const err = function (count) {
    return JSON.stringify({ at: '2026-07-20 09:00', label: 'neonFetchDqeRows_',
      message: 'connection refused', count: count });
  };
  // Below threshold -> silent.
  let d = h.ctx.pipelineWatchAuxDecide_({ readErrRaw: err(2), readMark: null, minStreak: 3 });
  assert.equal(d.alerts.length, 0);
  assert.equal(d.readMarkNext, undefined);

  // At threshold, unalerted streak -> alert + mark.
  d = h.ctx.pipelineWatchAuxDecide_({ readErrRaw: err(3), readMark: null, minStreak: 3 });
  assert.equal(d.alerts.length, 1);
  assert.match(d.alerts[0], /read-back/);
  assert.equal(d.readMarkNext, 'alerted@3');

  // Streak keeps growing but already alerted -> silent.
  d = h.ctx.pipelineWatchAuxDecide_({ readErrRaw: err(9), readMark: 'alerted@3', minStreak: 3 });
  assert.equal(d.alerts.length, 0);

  // Property cleared (a DQE read succeeded) -> marker clears.
  d = h.ctx.pipelineWatchAuxDecide_({ readErrRaw: null, readMark: 'alerted@3', minStreak: 3 });
  assert.equal(d.readMarkNext, '');

  // Malformed JSON -> never throws, no alert.
  d = h.ctx.pipelineWatchAuxDecide_({ readErrRaw: '{oops', readMark: null, minStreak: 3 });
  assert.equal(d.alerts.length, 0);
});

// ---- R8-A6 (audit 2026-07-21): never persist a ZERO watermark ---------------
test('R8-A6: pipelineWatchRecord_ refuses watermark 0 (keeps the next run in baseline mode)', function () {
  const set = {};
  const props = { setProperty: function (k, v) { set[k] = v; } };
  // maxTsMs 0 = no scanned row had a parseable timestamp. Persisting '0'
  // would make the next run treat 0 as a REAL watermark and flag the whole
  // historical failure backlog as new (one email blast).
  h.fn('pipelineWatchRecord_')(props, 0, 'ok (baseline established)');
  assert.equal(set.PIPELINE_WATCH_LAST_TS, undefined, 'zero watermark NOT stored');
  assert.equal(set.PIPELINE_WATCH_LAST_RESULT, 'ok (baseline established)', 'outcome still recorded');
  h.fn('pipelineWatchRecord_')(props, 1234, 'ok (no new failures)');
  assert.equal(set.PIPELINE_WATCH_LAST_TS, '1234', 'real watermark stored');
});

// O-4 (broad-scan 2026-09-17): record the engine's own throw; the watermark is untouched.
test('O-4: a throw before scanning records FAILED and leaves the watermark alone', function () {
  resetState();
  h.state.props.PIPELINE_WATCH_ENABLED = 'true';
  h.state.props.PIPELINE_WATCH_LAST_TS = '2000';
  h.state.props.PIPELINE_WATCH_LAST_RESULT = 'ok (no new failures)';
  const real = h.ctx.pipelineWatchReadRows_;
  h.ctx.pipelineWatchReadRows_ = function () { throw new Error('openById failed'); };
  try { h.call('runPipelineWatch_'); } finally { h.ctx.pipelineWatchReadRows_ = real; }
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /^FAILED \(threw before scanning\): openById failed/);
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, '2000', 'watermark untouched');
});

// OD-7 (broad-scan 2026-09-17): a failure row with no readable Timestamp can be
// neither deduped nor emailed; it used to vanish behind "ok (no new failures)".
test('OD-7: unparseable-timestamp failure rows are counted and lead the outcome', function () {
  const r = h.call('pipelineWatchScan_', [
    { tsMs: 3000, status: 'success', step: 'a' },
    { tsMs: NaN, status: 'failure', step: 'b' },
    { tsMs: undefined, status: 'failure', step: 'c' },
    { tsMs: undefined, status: 'success', step: 'd' },
  ], 2000);
  assert.equal(r.unparseableFailures, 2);
  assert.equal(r.newFailures.length, 0);
  assert.equal(h.call('pipelineWatchScan_', [{ tsMs: NaN, status: 'failure' }], null).unparseableFailures, 0,
    'a baseline run never flags');

  resetState();
  h.state.props.PIPELINE_WATCH_ENABLED = 'true';
  h.state.props.PIPELINE_WATCH_LAST_TS = '2000';
  setRows([
    phRow(3000, 'autoImport', 'success', ''),
    ['pasted last week', 'buildDQE', 'failure', null, null, 'a Timestamp cell that is not a date'],
  ]);
  h.call('runPipelineWatch_');
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /^UNPARSEABLE 1 failure row\(s\)/);
  assert.equal(h.state.sentEmails.length, 0, 'nothing to email -- it cannot be deduped');
});

// EN-6 (broad-scan 2026-10-01): Pipeline Health has several writers, so a
// failure row can land after a newer row with an OLDER timestamp. Each run
// re-examines PIPELINE_WATCH_LOOKBACK_MS_ behind the watermark and skips keys
// it already emailed.
const H_ = 3600 * 1000;
const T0_ = 1_790_000_000_000;   // a realistic epoch-ms baseline

test('EN-6: a failure appended OUT OF ORDER (older timestamp, behind the watermark) is emailed once', function () {
  resetState();
  setRows([phRow(T0_, 'autoImport', 'success', '')]);
  h.call('runPipelineWatch_');                                   // baseline at T0
  setRows([phRow(T0_, 'autoImport', 'success', ''), phRow(T0_ + 2 * H_, 'buildDQE', 'success', '')]);
  h.call('runPipelineWatch_');                                   // watermark -> T0+2h
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, String(T0_ + 2 * H_));
  // cdr-report's row lands now, stamped 30 min BEFORE the watermark.
  setRows([phRow(T0_, 'autoImport', 'success', ''), phRow(T0_ + 2 * H_, 'buildDQE', 'success', ''),
           phRow(T0_ + 90 * 60000, 'inboundExport', 'failure', 'late writer')]);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1, 'pre-EN-6 this row sat behind the watermark forever');
  assert.match(h.state.sentEmails[0].body, /inboundExport/);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1, 'the seen-key store stops a re-send');
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /no new failures/);
  // Beyond the lookback it is out of reach (the documented bound).
  setRows([phRow(T0_ + 2 * H_, 'buildDQE', 'success', ''), phRow(T0_ - 3 * H_, 'oldStep', 'failure', 'too late')]);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1);
});

test('EN-6: the first run after deploy (no key store yet) seeds it -- never re-sends what the old version emailed', function () {
  resetState();
  h.state.props.PIPELINE_WATCH_ENABLED = 'true';
  h.state.props.PIPELINE_WATCH_LAST_TS = String(T0_);   // the pre-EN-6 watermark
  setRows([phRow(T0_ - 30 * 60000, 'buildDQE', 'failure', 'emailed last hour by the old version'),
           phRow(T0_, 'autoImport', 'success', '')]);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 0, 'no overlap on the seeding run');
  assert.ok(h.state.props.PIPELINE_WATCH_SEEN, 'the key store now exists');
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 0, 'and the seeded row stays handled once the overlap is on');
});

test('EN-6: unparseable failure rows ride the email and the outcome when there ARE new failures', function () {
  resetState();
  setRows([phRow(T0_, 'autoImport', 'success', '')]);
  h.call('runPipelineWatch_');
  const rows = [phRow(T0_, 'autoImport', 'success', ''), phRow(T0_ + H_, 'buildDQE', 'failure', 'boom')];
  rows.push(['not a date', 'mystery', 'failure', '', '', 'no ts']);
  setRows(rows);
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 1);
  assert.match(h.state.sentEmails[0].body, /1 failure row\(s\) have no readable Timestamp/);
  assert.match(h.state.props.PIPELINE_WATCH_LAST_RESULT, /plus 1 UNPARSEABLE failure row/);
});

// TOOL-2 (owner 2026-10-12) + PIPE-2 (broad-scan Batch 4): two kinds of
// failure row are shown on the Health page but NOT emailed -- an export
// failure that is just Neon being unreachable (the capture rows already
// report the outage), and a paused / stopped bulk run's gap row (the operator
// is at the alert). Every other failure, export ones included, still emails.
test('TOOL-2 / PIPE-2: the scan skips tagged Neon-down export rows and bulk gap rows, nothing else', function () {
  const tag = h.ctx.PIPELINE_WATCH_QUIET_TAG_;
  const rows = [
    { tsMs: 300, step: 'inboundExport', status: 'failure', notes: tag + 'The database connection failed' },
    { tsMs: 310, step: 'outboundExport', status: 'failure', notes: tag + 'Failed to establish a database connection' },
    { tsMs: 320, step: 'inboundExport', status: 'failure', notes: 'This action would increase the number of cells beyond the limit' },
    { tsMs: 330, step: 'outboundExport', status: 'failure', notes: 'ERROR: column "x" does not exist' },
    { tsMs: 340, step: 'autoImport', status: 'failure', notes: tag + 'tag on a non-export step is not a pass' },
    { tsMs: 350, step: 'bulkBackfill:paused', status: 'failure', notes: 'paused (time limit): 3 processed date(s) ...' },
  ];
  const r = h.call('pipelineWatchScan_', rows, 200);
  deepEqual(r.newFailures.map(function (f) { return f.tsMs; }), [320, 330, 340],
    'the cell-cap and SQL export failures and the untagged step still email');
});

test('TOOL-2: the quiet tag is the SAME literal cdr-report writes', function () {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'cdr-report', 'inboundCallsExport.js'), 'utf8');
  const m = src.match(/var EXPORT_NEON_UNREACHABLE_TAG_ = '([^']*)';/);
  assert.ok(m, 'cdr-report declares EXPORT_NEON_UNREACHABLE_TAG_');
  assert.equal(m[1], h.ctx.PIPELINE_WATCH_QUIET_TAG_, 'a drift here would start emailing every Neon outage again');
});

// ENG-3 (broad-scan 2026-10-12): the seen-key store is bounded in BYTES too.
test('ENG-3: a 200-row failure burst stores under the per-value limit, newest keys kept', function () {
  h.state.props = {};
  const base = Date.parse('2026-10-12T15:00:00Z');
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push({ tsMs: base + i * 1000, step: 'processIntegratedHistory:QCD:neon' });
  h.call('pipelineWatchSeenWrite_', h.ctx.PropertiesService.getScriptProperties(), {}, rows, base + 200000);
  const raw = h.state.props.PIPELINE_WATCH_SEEN;
  assert.ok(raw, 'stored -- the write no longer throws over the limit');
  assert.ok(Buffer.byteLength(raw, 'utf8') <= 8000, 'under the byte cap: ' + Buffer.byteLength(raw, 'utf8'));
  const kept = Object.keys(JSON.parse(raw));
  assert.ok(kept.length < 200, 'oldest dropped to fit');
  assert.ok(kept.indexOf(String(base + 199000) + '|processIntegratedHistory:QCD:neon') !== -1, 'the newest row survives');
  assert.ok(kept.indexOf(String(base) + '|processIntegratedHistory:QCD:neon') === -1, 'the oldest went first');
});
