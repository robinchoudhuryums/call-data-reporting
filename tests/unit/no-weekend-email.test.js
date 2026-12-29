'use strict';

// WKE-1 (owner 2026-12-29): "Automated emails are firing on weekends/holidays."
// The daily alerts, the daily digest, the queue report and two watchdogs
// already skipped those days; the weekly / monthly digests, the coaching
// delivery, the sheet-coverage check, the retention notice, the hourly
// pipeline watch and cdr-import's 15-minute mirror drain did not. Pinned here:
//   (1) what counts as a day nobody works, and the next one that is worked;
//   (2) a run with no later run that week / month is HELD (one-shot trigger on
//       the next working day), never dropped -- and runs NOW if it cannot be booked;
//   (3) the hourly watch looks at nothing on such a day and moves no watermark,
//       so the next working day's first run reports it all;
//   (4) the sweep: a dashboard file with a recurring trigger that also emails
//       must consult the calendar.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');

const DASH = path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard');
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'NeonCoverage.gs', 'SheetCoverage.gs',
  'NeonRetention.gs', 'PipelineWatch.gs', 'Coaching.gs', 'NeonRead.gs', 'Digest.gs'] });
const REAL_NON = h.ctx.isNonWorkingDay_;

// Friday 2026-12-25 and Friday 2027-01-01 are holidays; so is Monday 2027-01-18.
const HOLIDAYS = [['Dates', 'Label', 'Active'], ['2026-12-25', 'x', ''], ['2027-01-01', 'x', ''], ['2027-01-18', 'x', '']];
const at = function (iso, hhmm) { return new Date(iso + 'T' + (hhmm || '08:15') + ':00-06:00'); };   // Central (CST)

function install(o) {
  o = o || {};
  h.ctx.isNonWorkingDay_ = REAL_NON;
  h.state.userEmail = 'admin@x.com';
  h.state.props = Object.assign({ SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' }, o.props || {});
  h.state.sentEmails.length = 0;
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: Object.assign({ 'Company Holidays': HOLIDAYS }, o.sheets || {}) });
  h.ctx.COMPANY_HOLIDAYS_MEMO_ = null;
  const made = [];
  h.ctx.ScriptApp = {
    getProjectTriggers: function () { return made.slice(); },
    deleteTrigger: function (t) { const i = made.indexOf(t); if (i >= 0) made.splice(i, 1); },
    newTrigger: function (fn) {
      if (o.bookThrows) throw new Error('trigger quota');
      const t = { getHandlerFunction: function () { return fn; } };
      const b = { timeBased: function () { return b; }, at: function (d) { t.at = d; return b; }, after: function () { return b; },
        create: function () { made.push(t); return t; } };
      return b;
    },
  };
  return made;
}
const dayOff = function () { h.ctx.isNonWorkingDay_ = function () { return true; }; };
const booked = function (made) { return made.map(function (t) { return t.getHandlerFunction() + ' ' + t.at.getFullYear() + '-' + (t.at.getMonth() + 1) + '-' + t.at.getDate() + ' ' + t.at.getHours(); }); };

test('WKE-1: a weekend or a listed company holiday is a day nobody works', function () {
  install();
  const off = function (iso, t) { return h.call('isNonWorkingDay_', at(iso, t)); };
  assert.deepEqual(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28'].map(function (d) { return off(d); }),
    [false, true, true, true, false]);
  assert.equal(off('2026-12-24', '23:30'), false, 'judged in Central time: late Thursday is not Friday yet');
  assert.equal(off('2026-12-28', '00:10'), false, 'and just past midnight on Monday is Monday');
  assert.equal(h.call('nextWorkingDayIso_', at('2026-12-31')), '2027-01-04', 'over New Year\'s Day and the weekend');
  assert.equal(h.call('nextWorkingDayIso_', at('2027-01-18')), '2027-01-19');
  assert.equal(h.call('nextWorkingDayIso_', at('2026-12-28')), '2026-12-29');
});

test('WKE-1: a weekly or monthly digest due on a day off is held to the next working day, for the same window', function () {
  let made = install();
  const sent = [];
  const realSend = h.ctx.sendDigestsForCadence_, realLanded = h.ctx.digestDayLanded_, realLatest = h.ctx.digestLatestDqeIso_;
  h.ctx.sendDigestsForCadence_ = function (c, o) { sent.push(c + ' ' + o.window.fromIso + '..' + o.window.toIso); return { outcome: 'ok' }; };
  h.ctx.digestLatestDqeIso_ = function () { return '2027-01-15'; };
  h.ctx.digestDayLanded_ = function () { return true; };
  try {
    // The 1st is New Year's Day, a Friday.
    let r = h.call('digestGatedAttempt_', 'monthly', at('2027-01-01'), 'trigger');
    assert.equal(r.decision, 'held');
    assert.deepEqual(sent, []);
    assert.deepEqual(booked(made), ['runMonthlyDigestRetry_ 2027-1-4 8']);
    assert.match(h.state.props.DIGEST_LAST_RESULT_monthly, /^HELD 2026-12-31: a weekend or company holiday -- sends on 2027-01-04\./);
    h.call('digestGatedAttempt_', 'monthly', at('2027-01-04'), 'retry');
    assert.deepEqual(sent, ['monthly 2026-12-01..2026-12-31'], 'the held run sends the month it was due for');

    // A holiday Monday: Tuesday sends the same week.
    made = install();
    r = h.call('digestGatedAttempt_', 'weekly', at('2027-01-18'), 'trigger');
    assert.equal(r.decision, 'held');
    assert.deepEqual(booked(made), ['runWeeklyDigestRetry_ 2027-1-19 8']);
    h.call('digestGatedAttempt_', 'weekly', at('2027-01-19'), 'retry');
    assert.equal(sent[1], 'weekly 2027-01-11..2027-01-15');

    // It cannot be booked: an email on a day off beats one that never goes.
    install({ bookThrows: true });
    r = h.call('digestGatedAttempt_', 'weekly', at('2027-01-18'), 'trigger');
    assert.equal(r.decision, 'send');
    assert.equal(sent.length, 3);

    // Already sent by hand: nothing is booked.
    made = install({ props: { DIGEST_RUN_MARKER_weekly: '2027-01-15' } });
    assert.equal(h.call('digestGatedAttempt_', 'weekly', at('2027-01-18'), 'trigger').decision, 'done');
    assert.deepEqual(made, []);
  } finally {
    h.ctx.sendDigestsForCadence_ = realSend; h.ctx.digestDayLanded_ = realLanded; h.ctx.digestLatestDqeIso_ = realLatest;
  }
});

test('WKE-1: the coaching delivery and the sheet-coverage check are held, and their one-shot removes only itself', function () {
  [['runCoachingDelivery_', 'runCoachingDeliveryHeld_', 'COACHING_DELIVERY', 'coachingDeliveryRun_', { result: 'ok 0 new' }],
   ['runSheetCoverageWeekly_', 'runSheetCoverageHeld_', 'SHEET_COVERAGE', 'runSheetCoverageCheck', { findings: 0 }],
  ].forEach(function (c) {
    const props = {}; props[c[2] + '_ENABLED'] = 'true';
    const made = install({ props: props });
    let ran = 0;
    const real = h.ctx[c[3]];
    h.ctx[c[3]] = function () { ran++; return c[4]; };
    try {
      dayOff();
      h.call(c[0]);
      assert.equal(ran, 0, c[0] + ' does not run on a day off');
      assert.deepEqual(made.map(function (t) { return t.getHandlerFunction(); }), [c[1]]);
      assert.match(h.state.props[c[2] + '_LAST_RESULT'], /^HELD: .* on \d{4}-\d{2}-\d{2}$/);
      made.push({ getHandlerFunction: function () { return c[0]; } });   // the recurring trigger
      h.ctx.isNonWorkingDay_ = function () { return false; };
      h.call(c[1]);
      assert.equal(ran, 1, 'the held run does the work');
      assert.deepEqual(made.map(function (t) { return t.getHandlerFunction(); }), [c[0]], 'the recurring trigger survives');
      // Off is still off: a disabled engine books nothing.
      install(); dayOff();
      h.call(c[0]);
      assert.equal(h.state.props[c[2] + '_LAST_RESULT'], undefined);
      // Not bookable: it runs.
      install({ props: props, bookThrows: true }); dayOff();
      h.call(c[0]);
      assert.equal(ran, 2);
    } finally { h.ctx[c[3]] = real; }
  });
});

test('WKE-1: a failed Sunday prune is emailed on the next working day, unless a later run has succeeded', function () {
  const realPlan = h.ctx.getDashboardNeonConn_;
  let mails = 0;
  const realNotify = h.ctx.neonRetentionNotify_;
  h.ctx.neonRetentionNotify_ = function () { mails++; };
  try {
    install({ props: { NEON_RETENTION_LAST_RESULT: 'FAILED 1 step(s) threw :: boom' } });
    h.call('runNeonRetentionNotice_');
    assert.equal(mails, 1);
    h.state.props.NEON_RETENTION_LAST_RESULT = 'ok pruned 4 row(s)';
    h.call('runNeonRetentionNotice_');
    assert.equal(mails, 1, 'nothing to say any more');
  } finally { h.ctx.neonRetentionNotify_ = realNotify; h.ctx.getDashboardNeonConn_ = realPlan; }
  const src = fs.readFileSync(path.join(DASH, 'NeonRetention.gs'), 'utf8');
  assert.match(src, /if \(res\.errors\.length && !\(isNonWorkingDay_\(\) && holdRunUntilWorkingDay_\('runNeonRetentionNotice_', 8\)\)\)/);
});

test('WKE-1: the hourly pipeline watch waits out a day off and then reports everything since', function () {
  const T = Date.parse('2026-12-24T15:00:00Z');
  const rows = [['Timestamp', 'Step', 'Status', 'Rows', 'Duration (ms)', 'Notes'],
    [new Date(T), 'autoImport', 'success', 1, 1, ''],
    [new Date(T + 40 * 3600e3), 'neonMirror:DQE', 'failure', null, 1, 'fell over on Saturday']];
  install({ props: { PIPELINE_WATCH_ENABLED: 'true', PIPELINE_WATCH_LAST_TS: String(T), PIPELINE_WATCH_SEEN: '{}' },
    sheets: { 'Pipeline Health': rows } });
  dayOff();
  h.call('runPipelineWatch_');
  assert.equal(h.state.sentEmails.length, 0);
  assert.equal(h.state.props.PIPELINE_WATCH_LAST_TS, String(T), 'no watermark moved');
  h.ctx.isNonWorkingDay_ = function () { return false; };
  h.call('runPipelineWatch_');
  assert.ok(h.state.sentEmails.some(function (m) { return /neonMirror:DQE/.test(m.body); }), 'Monday\'s first run says it');
});

test('WKE-1 sweep: a dashboard engine with a recurring trigger that emails consults the calendar', function () {
  const found = [];
  fs.readdirSync(DASH).filter(function (f) { return /\.gs$/.test(f); }).forEach(function (f) {
    const src = fs.readFileSync(path.join(DASH, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    if (!/\.(everyDays|everyWeeks|onWeekDay|onMonthDay|everyHours|everyMinutes)\(/.test(src) || !/sendAppEmail_\(/.test(src)) return;
    found.push(f);
    assert.match(src, /isNonWorkingDay_\(|isCompanyHoliday_\(/, f + ' sends scheduled email without checking for a weekend or holiday');
  });
  assert.ok(found.length >= 8, 'the sweep still sees the engines: ' + found.join(', '));
});

test('WKE-1: cdr-import\'s mirror drain is quiet on a day off, from the trigger only', function () {
  const m = loadGas({ project: 'cdr-import', files: ['neonWrite.js', 'NeonMirror.js'] });
  const mails = [];
  m.ctx.notifyNeonWriteFailure = function (c) { mails.push(c); };
  const ss = makeFakeSpreadsheet({ sheets: { 'Company Holidays': [['Dates', 'Label', 'Active'],
    ['2026-12-25', 'x', ''], ['2027-07-05..2027-07-06, 2027-09-06', 'x', 'TRUE'], ['2027-03-03', 'x', 'FALSE']] } });
  const quiet = function (iso) { return m.call('nmQuietDay_', ss, at(iso, '09:00')); };
  assert.deepEqual(['2026-12-25', '2026-12-26', '2026-12-28', '2027-07-06', '2027-09-06', '2027-03-03'].map(quiet),
    [true, true, false, true, true, false]);
  assert.equal(m.call('nmQuietDay_', makeFakeSpreadsheet({ sheets: {} }), at('2026-12-25', '09:00')), false, 'no tab: only the weekend rule');
  m.call('nmNotify_', 'a person\'s own drain', 'x');
  assert.equal(mails.length, 1);
  m.ctx.NM_QUIET_DAY_ = true;
  m.call('nmNotify_', 'the trigger on Christmas', 'x');
  assert.equal(mails.length, 1);
  const src = fs.readFileSync(path.join(DASH, '..', 'cdr-import', 'NeonMirror.js'), 'utf8');
  assert.equal((src.match(/notifyNeonWriteFailure\(/g) || []).length, 1, 'every drain email goes through nmNotify_');
});
