'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');
const { makeFakeSpreadsheet } = require('../harness/fakeSheet');
const { dqeRow, dqeSheet, rosterGrid } = require('../harness/fixtures');

// R31: the daily digest's freshness gate. The 8 AM trigger sent whatever the
// previous business day held at that minute; before the morning import
// landed that was blank KPI tiles beside a "What changed" callout (the two
// read different windows). Pinned here:
//   (1) the pure decision table (done / send / defer / send-stale);
//   (2) a deferred attempt records DEFERRED, schedules ONE one-shot retry,
//       and sends nothing; a fresh attempt sends and schedules nothing;
//   (3) past the cutoff it sends WITH the stale note; a failed schedule
//       falls through to a stale send rather than losing the day;
//   (4) an already-sent window is a no-op that clears pending retries;
//   (5) the retry handler deletes its own trigger; weekends still skip;
//   (6) end-to-end: the cutoff email carries the data-not-available callout
//       and the run record says so.

const h = loadGas({
  files: ['Config.gs', 'Util.gs', 'Auth.gs', 'CompanyOverview.gs', 'QCDReport.gs',
          'DeptConfig.gs', 'Data.gs', 'NeonRead.gs', 'InsightsReport.gs', 'Digest.gs', 'EmailKit.gs'],
});
const ROSTER = rosterGrid({ Alpha: ['Anna, 201', 'Ben, 202'] });
const REAL_SEND = h.ctx.sendDigestsForCadence_;
const REAL_ATTEMPT = h.ctx.digestGatedAttempt_;

function install(opts) {
  opts = opts || {};
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  h.state.sentEmails.length = 0;
  h.ctx.sendDigestsForCadence_ = REAL_SEND;   // earlier tests stub it
  h.ctx.digestGatedAttempt_ = REAL_ATTEMPT;
  const rows = [];
  (opts.dates || []).forEach(function (d) {
    rows.push(dqeRow({ date: d, agent: 'Anna', ext: '201', rung: 10, missed: 1, answered: 9, att: '0:03:00' }));
  });
  const sheets = { 'DO NOT EDIT!': ROSTER, 'DQE Historical Data': dqeSheet(rows) };
  if (opts.subscriber) {
    sheets['Digest Config'] = [['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format'],
                               ['m@x.com', 'Alpha', 'daily', 'TRUE', '', 'summary']];
  }
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: sheets });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null; h.ctx.DQE_DATE_BOUNDS_MEMO_ = null; h.ctx.DQE_SHEET_ROWS_MEMO_ = null; h.ctx.DQE_DATE_COL_MEMO_ = null; h.ctx.DQE_EXT_GRID_MEMO_ = null;
  h.ctx.COMPANY_HOLIDAYS_MEMO_ = null;
  h.state.cache.clear();
  // Fake ScriptApp: records one-shot triggers with their delay.
  const made = [];
  h.ctx.ScriptApp = {
    getProjectTriggers: function () { return made.slice(); },
    deleteTrigger: function (t) { const i = made.indexOf(t); if (i >= 0) made.splice(i, 1); },
    newTrigger: function (fn) {
      if (opts.scheduleThrows) throw new Error('trigger quota');
      const t = { getHandlerFunction: function () { return fn; } };
      const b = { timeBased: function () { return b; }, after: function (ms) { t.afterMs = ms; return b; },
                  everyDays: function () { return b; }, atHour: function () { return b; },
                  create: function () { made.push(t); return t; } };
      return b;
    },
  };
  return made;
}
function stubSend() {
  const calls = [];
  h.ctx.sendDigestsForCadence_ = function (cadence, runOpts) { calls.push({ cadence: cadence, runOpts: runOpts }); };
  return calls;
}
// 2026-09-03 is a Wednesday; hh:mm are Central (CDT = UTC-5).
function at(hhmm) { return new Date('2026-09-03T' + hhmm + ':00-05:00'); }

test('R31: the decision table', function () {
  const d = function (hour, fresh, sent) { return h.call('digestDailyDecision_', hour, fresh, sent); };
  assert.equal(d(8, true, true), 'done', 'already sent wins over everything');
  assert.equal(d(8, true, false), 'send');
  assert.equal(d(8, false, false), 'defer');
  assert.equal(d(11, false, false), 'defer', 'still before the cutoff');
  assert.equal(d(12, false, false), 'send-stale', 'the cutoff hour sends regardless');
  assert.equal(d(15, false, false), 'send-stale');
  assert.equal(h.call('digestDailyDecision_', 9, false, false, 9), 'send-stale', 'cutoff is a parameter');
});

test('R31: digestLatestDqeIso_ reads the sheet bounds without a signed-in user', function () {
  install({ dates: ['2026-09-01', '2026-09-02'] });
  h.state.userEmail = '';
  assert.equal(h.call('digestLatestDqeIso_'), '2026-09-02');
  install({ dates: [] });
  assert.equal(h.call('digestLatestDqeIso_'), '', 'empty sheet -> unknown -> not fresh');
});

test('R31: not fresh before the cutoff -> DEFERRED, one retry scheduled, nothing sent', function () {
  const made = install({ dates: ['2026-09-01'] });      // window day 09-02 not landed
  const calls = stubSend();
  const r = h.call('digestDailyAttempt_', at('08:15'), 'trigger');
  assert.equal(r.decision, 'defer');
  assert.equal(calls.length, 0, 'no send');
  assert.equal(made.length, 1, 'exactly one retry trigger');
  assert.equal(made[0].getHandlerFunction(), 'runDailyDigestRetry_');
  assert.equal(made[0].afterMs, 60 * 60 * 1000);
  assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /^DEFERRED 2026-09-02: DQE data is through 2026-09-01 at 08:15/);
  // A second deferral replaces, never stacks, the pending retry.
  h.call('digestDailyAttempt_', at('09:20'), 'retry');
  assert.equal(made.length, 1);
});

test('R31: fresh -> sends with no stale note and schedules nothing', function () {
  const made = install({ dates: ['2026-09-01', '2026-09-02'] });
  const calls = stubSend();
  const r = h.call('digestDailyAttempt_', at('08:15'), 'trigger');
  assert.equal(r.decision, 'send');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cadence, 'daily');
  assert.equal(calls[0].runOpts.window.toIso, '2026-09-02', 'the send gets the window the gate checked');
  assert.equal(calls[0].runOpts.staleLatest, undefined, 'no stale note on a fresh send');
  assert.equal(made.length, 0);
});

test('R31: past the cutoff -> sends with the stale note; a pending retry is cleared', function () {
  const made = install({ dates: ['2026-09-01'] });
  const calls = stubSend();
  h.call('digestDailyAttempt_', at('10:30'), 'trigger');   // leaves a retry pending
  assert.equal(made.length, 1);
  const r = h.call('digestDailyAttempt_', at('12:05'), 'retry');
  assert.equal(r.decision, 'send-stale');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runOpts.staleLatest, '2026-09-01');
  assert.equal(calls[0].runOpts.window.toIso, '2026-09-02');
  assert.equal(made.length, 0, 'no retry left behind after a send');
});

test('R31: a retry that cannot be scheduled falls through to a stale send (never loses the day)', function () {
  install({ dates: ['2026-09-01'], scheduleThrows: true });
  const calls = stubSend();
  const r = h.call('digestDailyAttempt_', at('08:40'), 'trigger');
  assert.equal(r.decision, 'send-stale');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runOpts.staleLatest, '2026-09-01');
});

test('R31: an already-sent window is done: no send, pending retries cleared', function () {
  const made = install({ dates: ['2026-09-01'] });
  const calls = stubSend();
  h.call('digestDailyAttempt_', at('08:15'), 'trigger');
  assert.equal(made.length, 1);
  h.state.props.DIGEST_RUN_MARKER_daily = '2026-09-02';
  const r = h.call('digestDailyAttempt_', at('09:15'), 'retry');
  assert.equal(r.decision, 'done');
  assert.equal(calls.length, 0);
  assert.equal(made.length, 0);
});

test('R31: the retry handler deletes its own trigger before attempting; weekends still skip', function () {
  const made = install({ dates: ['2026-09-01', '2026-09-02'] });
  const calls = stubSend();
  h.call('digestScheduleRetry_');
  assert.equal(made.length, 1);
  let pendingWhenAttempted = -1;
  h.ctx.digestGatedAttempt_ = function (cadence, now, source) {
    pendingWhenAttempted = made.length;
    return { decision: 'stubbed', cadence: cadence, source: source };
  };
  h.call('runDailyDigestRetry_');
  assert.equal(pendingWhenAttempted, 0, 'its own one-shot is removed BEFORE the attempt runs');
  h.ctx.digestGatedAttempt_ = REAL_ATTEMPT;
  // Saturday 2026-09-05 08:15 Central.
  const r = h.call('digestDailyAttempt_', new Date('2026-09-05T08:15:00-05:00'), 'trigger');
  assert.equal(r.decision, 'skip-weekend');
  assert.equal(calls.length, 0, 'nothing sent on a weekend');
});

test('R31 end-to-end: the cutoff send carries the data-not-available callout and the record says so', function () {
  install({ dates: ['2026-09-01'], subscriber: true });
  h.state.userEmail = '';
  const r = h.call('digestDailyAttempt_', at('12:10'), 'retry');
  assert.equal(r.decision, 'send-stale');
  const real1 = h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); });
  assert.equal(real1.length, 1, 'one subscriber (plus the EML-2 admin copy)');
  const m = real1[0];
  assert.equal(m.to, 'm@x.com');
  assert.match(m.htmlBody, /Data not yet available for 2026-09-02/);
  assert.match(m.htmlBody, /data is through 2026-09-01/);
  assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /^ok 2026-09-02: sent 1 of 1 -- sent at the 12:00 cutoff WITHOUT 2026-09-02 data \(DQE through 2026-09-01\)/);
  assert.equal(h.state.props.DIGEST_RUN_MARKER_daily, '2026-09-02', 'the window is claimed; the next attempt is done');
  // A fresh send has no callout.
  install({ dates: ['2026-09-01', '2026-09-02'], subscriber: true });
  h.call('digestDailyAttempt_', at('08:30'), 'trigger');
  assert.equal(h.state.sentEmails.filter(function (m) { return !/^\[Copy\] /.test(m.subject || ''); }).length, 1);
  assert.ok(!/Data not yet available/.test(h.state.sentEmails[0].htmlBody));
  assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /^ok 2026-09-02: sent 1 of 1 at /);
});

// ── R32: the gate covers weekly + monthly too, and quiet days explain themselves ──
test('R32: a Monday weekly run before Friday\'s build defers with its OWN retry handler', function () {
  // Mon 2026-09-07 08:20 Central; window = Mon 08-31 .. Fri 09-04; data through Thu 09-03.
  // (A holiday Monday HOLDS the weekly run -- WKE-1, no-weekend-email.test.js.)
  const made = install({ dates: ['2026-09-03'] });
  const calls = stubSend();
  const r = h.call('digestGatedAttempt_', 'weekly', new Date('2026-09-07T08:20:00-05:00'), 'trigger');
  assert.equal(r.decision, 'defer');
  assert.equal(calls.length, 0);
  assert.equal(made.length, 1);
  assert.equal(made[0].getHandlerFunction(), 'runWeeklyDigestRetry_');
  assert.match(h.state.props.DIGEST_LAST_RESULT_weekly, /^DEFERRED 2026-09-04: DQE data is through 2026-09-03/);
  // The daily attempt on a holiday Monday skips outright (F-6/S5).
  h.state.props.COMPANY_HOLIDAYS = '2026-09-07';
  h.ctx.COMPANY_HOLIDAYS_MEMO_ = null;             // the holiday list is memoized per execution
  const d = h.call('digestGatedAttempt_', 'daily', new Date('2026-09-07T08:20:00-05:00'), 'trigger');
  assert.equal(d.decision, 'skip-holiday');
  // Friday lands -> the weekly retry sends with the checked window, no note.
  install({ dates: ['2026-09-03', '2026-09-04'] });
  const calls2 = stubSend();
  const r2 = h.call('digestGatedAttempt_', 'weekly', new Date('2026-09-07T09:25:00-05:00'), 'retry');
  assert.equal(r2.decision, 'send');
  assert.equal(calls2[0].cadence, 'weekly');
  assert.equal(calls2[0].runOpts.window.fromIso, '2026-08-31');
  assert.equal(calls2[0].runOpts.window.toIso, '2026-09-04');
  assert.equal(calls2[0].runOpts.staleLatest, undefined);
});

test('R32: a monthly run on the 1st before the month-end build defers, then sends stale at the cutoff', function () {
  // Tue 2026-09-01 08:05 Central; window = Aug 1..31; data through Aug 28.
  const made = install({ dates: ['2026-08-28'] });
  const calls = stubSend();
  let r = h.call('digestGatedAttempt_', 'monthly', new Date('2026-09-01T08:05:00-05:00'), 'trigger');
  assert.equal(r.decision, 'defer');
  assert.equal(made[0].getHandlerFunction(), 'runMonthlyDigestRetry_');
  r = h.call('digestGatedAttempt_', 'monthly', new Date('2026-09-01T12:03:00-05:00'), 'retry');
  assert.equal(r.decision, 'send-stale');
  assert.equal(calls[0].cadence, 'monthly');
  assert.equal(calls[0].runOpts.staleLatest, '2026-08-28');
  assert.equal(calls[0].runOpts.window.toIso, '2026-08-31');
  assert.equal(made.length, 0, 'the monthly retry is cleared after the send');
  // Clearing without a cadence removes every pending retry.
  h.call('digestScheduleRetry_', 'daily'); h.call('digestScheduleRetry_', 'weekly');
  assert.equal(made.length, 2);
  h.call('digestClearRetryTriggers_');
  assert.equal(made.length, 0);
});

test('R32: a quiet window with FRESH data explains its zero tiles; a stale send does not double up', function () {
  // Data exists for the window day, but Alpha's roster took no calls: the
  // sheet holds only a non-roster agent's row on that date.
  h.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com' };
  h.state.sentEmails.length = 0;
  h.ctx.sendDigestsForCadence_ = REAL_SEND;
  const rows = [dqeRow({ date: '2026-09-02', agent: 'Zed Other', ext: '999', rung: 5, missed: 1, answered: 4, att: '0:01:00' })];
  h.state.spreadsheet = makeFakeSpreadsheet({ sheets: {
    'DO NOT EDIT!': ROSTER, 'DQE Historical Data': dqeSheet(rows),
    'Digest Config': [['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format'],
                      ['m@x.com', 'Alpha', 'daily', 'TRUE', '', 'summary']] } });
  h.ctx.DEPT_CONFIG_ROWS_MEMO_ = null; h.ctx.DQE_DATE_BOUNDS_MEMO_ = null; h.ctx.DQE_SHEET_ROWS_MEMO_ = null; h.ctx.DQE_DATE_COL_MEMO_ = null; h.ctx.DQE_EXT_GRID_MEMO_ = null; h.state.cache.clear();
  h.ctx.ScriptApp = { getProjectTriggers: function () { return []; }, deleteTrigger: function () {}, newTrigger: function () { throw new Error('unused'); } };
  const r = h.call('digestGatedAttempt_', 'daily', at('08:30'), 'trigger');
  assert.equal(r.decision, 'send', 'the day exists on the source, so it is fresh');
  const m = h.state.sentEmails[0];
  assert.match(m.htmlBody, /No calls recorded/);
  assert.match(m.htmlBody, /Alpha's roster on 2026-09-02/);
  assert.ok(!/Data not yet available/.test(m.htmlBody));
  // Stale path: the data-not-available callout only.
  const html = h.call('digestSummaryHtml_', 'Alpha', '2026-09-03', '2026-09-03', { stale: true });
  assert.ok(!/No calls recorded/.test(html), 'the stale callout (added by the sender) already explains the zeros');
});

// O-5 (broad-scan 2026-09-17): the lock-contention skip emailed the admins but
// recorded nothing, so the previous day's "ok" stood in DIGEST_LAST_RESULT_<c>
// (the modal's "Last runs" line and the Health page's outcome row).
test('O-5: a lock-contention skip records SKIPPED-LOCK for the cadence', function () {
  h.ctx.sendDigestsForCadence_ = REAL_SEND;
  h.state.props.DIGEST_LAST_RESULT_daily = 'ok 2026-09-15: sent 3 of 3';
  const realLock = h.ctx.LockService;
  const realNotify = h.ctx.notifyDigestFailure_;
  h.ctx.LockService = { getScriptLock: function () {
    return { tryLock: function () { return false; }, releaseLock: function () {} };
  } };
  h.ctx.notifyDigestFailure_ = function () {};
  try { h.call('sendDigestsForCadence_', 'daily'); }
  finally { h.ctx.LockService = realLock; h.ctx.notifyDigestFailure_ = realNotify; }
  assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /^SKIPPED-LOCK: daily digests skipped/);
});

// O-2 (broad-scan 2026-09-17): the freshness gate compares against the last
// BUSINESS day of the window, never its calendar end. A zero-activity day
// writes no DQE rows, so a month ending on a Saturday (Oct 31 2026) or a week
// ending on a Friday holiday (Christmas 2026) is complete once Friday's /
// Thursday's data landed -- the old gate deferred all morning and then sent a
// "data not yet available" stale copy of a complete window.
test('O-2: lastBusinessDayOnOrBeforeIso_ walks back over weekends and company holidays', function () {
  delete h.ctx.isCompanyHoliday_;
  assert.equal(h.call('lastBusinessDayOnOrBeforeIso_', '2026-10-31'), '2026-10-30', 'Sat -> Fri');
  assert.equal(h.call('lastBusinessDayOnOrBeforeIso_', '2026-11-01'), '2026-10-30', 'Sun -> Fri');
  assert.equal(h.call('lastBusinessDayOnOrBeforeIso_', '2026-10-30'), '2026-10-30', 'a weekday is itself');
  h.ctx.isCompanyHoliday_ = function (iso) { return iso === '2026-12-25'; };
  try {
    assert.equal(h.call('lastBusinessDayOnOrBeforeIso_', '2026-12-25'), '2026-12-24', 'Friday holiday -> Thursday');
  } finally { delete h.ctx.isCompanyHoliday_; }
});

test('O-2: the monthly digest for a month ending on a Saturday SENDS once Friday landed (no false stale)', function () {
  // Mon 2026-11-02 08:05 Central; window = Oct 1..31 (Sat); data through Fri Oct 30.
  install({ dates: ['2026-10-29', '2026-10-30'] });
  const calls = stubSend();
  const r = h.call('digestGatedAttempt_', 'monthly', new Date('2026-11-02T08:05:00-06:00'), 'trigger');
  assert.equal(r.decision, 'send', 'Oct 30 is the last business day of October');
  assert.equal(calls[0].cadence, 'monthly');
  assert.equal(calls[0].runOpts.window.toIso, '2026-10-31');
  assert.equal(calls[0].runOpts.staleLatest, undefined, 'no stale note on a complete window');
  // Still defers when the last business day itself is missing.
  install({ dates: ['2026-10-29'] });
  const calls2 = stubSend();
  const r2 = h.call('digestGatedAttempt_', 'monthly', new Date('2026-11-02T08:05:00-06:00'), 'trigger');
  assert.equal(r2.decision, 'defer');
  assert.equal(calls2.length, 0);
});

test('O-2: the weekly digest after a Friday holiday sends on Thursday\'s data', function () {
  // Mon 2026-12-28 08:05 Central; window = Dec 21..25 (Christmas, a Friday).
  install({ dates: ['2026-12-23', '2026-12-24'] });
  h.ctx.isCompanyHoliday_ = function (iso) { return iso === '2026-12-25'; };
  try {
    const calls = stubSend();
    const r = h.call('digestGatedAttempt_', 'weekly', new Date('2026-12-28T08:05:00-06:00'), 'trigger');
    assert.equal(r.decision, 'send');
    assert.equal(calls[0].runOpts.window.toIso, '2026-12-25');
    assert.equal(calls[0].runOpts.staleLatest, undefined);
  } finally { delete h.ctx.isCompanyHoliday_; }
});

// S2A-5 (broad-scan 2026-09-23, Batch 8): (1) the stale callout said "the
// tiles below are empty" on weekly / monthly digests, whose tiles already hold
// every day but the last; (2) a preview ran no freshness check, so a preview
// sent before the import showed empty tiles plus the R32 note blaming the
// roster / queue mapping.
test('S2A-5: a multi-day stale digest says the figures are PARTIAL, a one-day one says the tiles are empty', function () {
  install({ dates: ['2026-09-01'] });
  h.call('sendDigestEmail_', { to: 'm@x.com', dept: 'Alpha', cadence: 'weekly', format: 'summary',
    fromIso: '2026-08-31', toIso: '2026-09-04', isPreview: false, staleLatest: '2026-09-03' });
  const weekly = h.state.sentEmails[0].htmlBody;
  assert.match(weekly, /Latest day not yet available/);
  assert.match(weekly, /cover only the days that had landed/);
  assert.ok(!/tiles below are empty/.test(weekly), 'a weekly digest is not empty');
  h.state.sentEmails.length = 0;
  h.call('sendDigestEmail_', { to: 'm@x.com', dept: 'Alpha', cadence: 'daily', format: 'summary',
    fromIso: '2026-09-04', toIso: '2026-09-04', isPreview: false, staleLatest: '2026-09-03' });
  assert.match(h.state.sentEmails[0].htmlBody, /tiles below are empty for that reason/);
});

test('S2A-5: a preview sent before the import lands carries the stale callout, not the roster blame', function () {
  install({ dates: [] });   // no DQE rows at all: nothing has landed
  h.state.userEmail = 'admin@x.com';
  h.call('sendPreviewDigest', { department: 'Alpha', cadence: 'daily', format: 'summary', email: 'm@x.com' });
  const html = h.state.sentEmails[0].htmlBody;
  assert.match(html, /not yet available/);
  assert.match(html, /when this digest was previewed/);
  assert.ok(!/No calls recorded/.test(html), 'the missing import is not blamed on the roster');
});

// EN-4 (broad-scan 2026-10-01): a thrown run recorded NOTHING (the previous
// "ok" stayed green on the Health page) and the email promised a retry that
// never happens -- the next scheduled run assesses the NEXT window.
test('EN-4: a thrown digest run records FAILED (threw) and the email says how to re-send this window', function () {
  install({ dates: ['2026-09-03', '2026-09-04'] });
  h.state.props.DIGEST_LAST_RESULT_weekly = 'ok 2026-08-28: sent 3';
  h.ctx.sendDigestsForCadence_ = function () { throw new Error('Digest Config read timed out'); };
  const r = h.call('digestGatedAttempt_', 'weekly', new Date('2026-09-07T09:25:00-05:00'), 'trigger');
  assert.equal(r.decision, 'error');
  assert.match(h.state.props.DIGEST_LAST_RESULT_weekly, /^FAILED \(threw\): Digest Config read timed out/,
    'pre-fix the stale "ok" stayed in place');
  const mail = JSON.stringify(h.state.sentEmails);
  assert.match(mail, /does NOT retry this window/);
  assert.doesNotMatch(mail, /so the next scheduled run retries/);
  h.ctx.sendDigestsForCadence_ = REAL_SEND;
});

// ── SF-1 (broad-scan 2026-11-24, scan F5): a lost window is retried or re-sendable ──
test('SF-1: a run that loses the script lock retries its window twice, then emails the admins naming the re-send', function () {
  const made = install({ dates: ['2026-09-02'], subscriber: true });
  h.state.lockBusy = true;
  try {
    const r1 = JSON.parse(JSON.stringify(h.call('digestGatedAttempt_', 'daily', at('08:30'), 'trigger')));
    assert.equal(r1.decision, 'retry-lock');
    assert.equal(made.length, 1, 'one one-shot retry is pending');
    assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /^SKIPPED-LOCK 2026-09-02: .*retrying in 60 min \(retry 1 of 2\)/);
    assert.equal(h.state.sentEmails.length, 0, 'no admin email while a retry is pending');
    assert.equal(h.call('digestGatedAttempt_', 'daily', at('09:30'), 'retry').decision, 'retry-lock');
    assert.equal(h.state.props.DIGEST_LOCK_RETRY_daily, '2026-09-02|2');
    const r3 = h.call('digestGatedAttempt_', 'daily', at('10:30'), 'retry');
    assert.equal(r3.decision, 'skipped-lock', 'retries run out');
    assert.equal(made.length, 0, 'no retry left pending');
    assert.equal(h.state.props.DIGEST_LOCK_RETRY_daily, undefined);
    assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /NO daily digests went out for this window; run resendDailyDigests\(\) from the editor/);
    const mail = h.state.sentEmails.filter(function (m) { return /digest run failed/.test(m.subject); });
    assert.equal(mail.length, 1, 'the admins hear once, when the retries run out');
    assert.match(mail[0].htmlBody || mail[0].body, /resendDailyDigests/);
    assert.ok(!/sendDigestsForCadence_|Run runDailyDigests_/.test(mail[0].htmlBody || ''), 'never a function the Run menu hides');
  } finally { h.state.lockBusy = false; }
  // The lock frees: the next retry sends and clears the counter.
  h.state.props.DIGEST_LOCK_RETRY_daily = '2026-09-02|1';
  assert.equal(h.call('digestGatedAttempt_', 'daily', at('11:00'), 'retry').decision, 'send');
  assert.equal(h.state.props.DIGEST_LOCK_RETRY_daily, undefined);
});

function twoSubscribers() {
  h.state.spreadsheet.insertSheet('Digest Config');
  const dc = h.state.spreadsheet.getSheetByName('Digest Config');
  dc._data.length = 0;
  [['Email', 'Department', 'Cadence', 'Active', 'Notes', 'Format'],
   ['m@x.com', 'Alpha', 'daily', 'TRUE', '', 'summary'],
   ['bad@x.com', 'Alpha', 'daily', 'TRUE', '', 'summary']].forEach(function (r) { dc._data.push(r); });
}

test('SF-1: a partly failed run records who missed out; the re-send reaches only them, and is refused once whole', function () {
  install({ dates: ['2026-09-02'] });
  twoSubscribers();
  h.state.userEmail = 'admin@x.com';
  const realSend = h.ctx.sendDigestEmail_;
  let fail = true;
  const to = [];
  h.ctx.sendDigestEmail_ = function (o) {
    if (fail && o.to === 'bad@x.com') throw new Error('Service invoked too many times');
    to.push(o.to);
  };
  try {
    h.call('sendDigestsForCadence_', 'daily', { window: { fromIso: '2026-09-02', toIso: '2026-09-02' } });
    assert.deepEqual(to, ['m@x.com']);
    assert.deepEqual(JSON.parse(h.state.props.DIGEST_FAILED_daily), { toIso: '2026-09-02', emails: ['bad@x.com'] });
    assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /resendDailyDigests\(\) re-sends to them only/);
    fail = false; to.length = 0;
    const r = JSON.parse(JSON.stringify(h.call('resendDigests', { cadence: 'daily', fromIso: '2026-09-02', toIso: '2026-09-02' })));
    assert.deepEqual(to, ['bad@x.com'], 'only the recipient that failed');
    assert.match(r.mode, /recorded as failed/);
    assert.equal(h.state.props.DIGEST_RUN_MARKER_daily, '2026-09-02', 'the run-claim marker is untouched');
    assert.equal(h.state.props.DIGEST_FAILED_daily, undefined, 'nobody left to re-send to');
    to.length = 0;
    const refused = h.call('resendDigests', { cadence: 'daily', fromIso: '2026-09-02', toIso: '2026-09-02' });
    assert.equal(refused.sent, 0);
    assert.match(refused.message, /already sent and no recipient is recorded as failed/);
    assert.equal(to.length, 0);
    h.call('resendDigests', { cadence: 'daily', fromIso: '2026-09-02', toIso: '2026-09-02', force: true });
    assert.deepEqual(to.sort(), ['bad@x.com', 'm@x.com'], 'force sends everyone a copy again');
  } finally { h.ctx.sendDigestEmail_ = realSend; }
});

test('SF-1: a window nobody received goes out whole; the re-send is admin-only', function () {
  install({ dates: ['2026-09-02'], subscriber: true });
  h.state.userEmail = 'admin@x.com';
  const realSend = h.ctx.sendDigestEmail_;
  const to = [];
  h.ctx.sendDigestEmail_ = function (o) { to.push(o.to); };
  try {
    const r = h.call('resendDigests', { cadence: 'daily', fromIso: '2026-09-02', toIso: '2026-09-02' });
    assert.equal(r.mode, 'whole window');
    assert.deepEqual(to, ['m@x.com']);
    assert.equal(h.state.props.DIGEST_RUN_MARKER_daily, '2026-09-02', 'a whole-window send claims the marker as a trigger run does');
    h.state.userEmail = 'manager@x.com';
    assert.throws(function () { h.call('resendDigests', { cadence: 'daily' }); }, /admin/i);
    assert.throws(function () { h.call('resendDailyDigests'); }, /admin/i);
  } finally { h.ctx.sendDigestEmail_ = realSend; }
});

test('SF-2: a digest whose window holds an exception day names it, whatever its tiles show', function () {
  install({ dates: ['2026-09-02'], subscriber: true });
  const real = h.ctx.exceptionDaysNoteFor_;
  h.ctx.exceptionDaysNoteFor_ = function (f, t, dept) { return [{ date: '2026-09-02', reason: 'Outage' }]; };
  try {
    h.call('sendDigestEmail_', { to: 'm@x.com', dept: 'Alpha', cadence: 'daily', format: 'summary',
      fromIso: '2026-09-02', toIso: '2026-09-02', isPreview: false });
    const mail = h.state.sentEmails.filter(function (m) { return m.to === 'm@x.com'; })[0];
    assert.ok(mail, 'the digest was sent');
    assert.match(mail.htmlBody, /1 exception day left out/);
    assert.match(mail.htmlBody, /Outage/);
  } finally { h.ctx.exceptionDaysNoteFor_ = real; }
});

// ── G2 (cycle 261 E3): the re-send console ───────────────────────────────────
test('G2: a re-send to CHOSEN subscribers reaches only them, refuses a stranger, and leaves the marker alone', function () {
  install({ dates: ['2026-09-02'] });
  twoSubscribers();
  h.state.userEmail = 'admin@x.com';
  const realSend = h.ctx.sendDigestEmail_;
  const to = [];
  h.ctx.sendDigestEmail_ = function (o) { to.push(o.to); };
  try {
    const W = { cadence: 'daily', fromIso: '2026-09-02', toIso: '2026-09-02' };
    const r = JSON.parse(JSON.stringify(h.call('resendDigests', Object.assign({ emails: [' BAD@x.com '] }, W))));
    assert.deepEqual(to, ['bad@x.com'], 'only the chosen subscriber (matched case- and space-insensitively)');
    assert.equal(r.mode, '1 chosen recipient(s)');
    assert.equal(h.state.props.DIGEST_RUN_MARKER_daily, undefined, 'a chosen send is manual: the window stays unclaimed');
    to.length = 0;
    assert.throws(function () { h.call('resendDigests', Object.assign({ emails: ['stranger@x.com'] }, W)); },
      /Not an active daily digest subscriber: stranger@x\.com/);
    assert.equal(to.length, 0, 'nobody is emailed when one address is refused');
  } finally { h.ctx.sendDigestEmail_ = realSend; }
});

test('G2: getSendRecoveryInit reports each engine\'s last outcome and what a re-send would do (admin-only, read-only)', function () {
  const ha = loadGas({ files: ['Config.gs', 'Util.gs', 'Auth.gs', 'DeptConfig.gs', 'Data.gs', 'Digest.gs', 'Alerts.gs'] });
  ha.state.props = { SPREADSHEET_ID: 'fake', ADMIN_EMAILS: 'admin@x.com',
    DIGEST_LAST_RESULT_daily: 'ok daily', DIGEST_LAST_daily: '2026-11-27T13:00:00Z',
    ALERTS_LAST_RESULT: 'ok 2026-11-26: 2 sent', ALERTS_RUN_MARKER: '2026-11-26',
    QUEUE_REPORT_LAST_RESULT: 'SENT 2026-11-26', QUEUE_REPORT_LAST_SENT: '2026-11-26' };
  ha.state.userEmail = 'admin@x.com';
  ha.state.spreadsheet = makeFakeSpreadsheet({ sheets: { 'DO NOT EDIT!': ROSTER } });
  ha.ctx.readDigestConfig_ = function () {
    return [{ email: 'M@x.com', department: 'Alpha', cadence: 'daily', active: true },
            { email: 'off@x.com', department: 'Alpha', cadence: 'daily', active: false },
            { email: 'w@x.com', department: 'Alpha', cadence: 'weekly', active: true }];
  };
  ha.ctx.digestWindowFor_ = function (c) { return { fromIso: '2026-11-27', toIso: '2026-11-27' }; };
  ha.state.props.DIGEST_RUN_MARKER_daily = '2026-11-27';
  ha.state.props.DIGEST_FAILED_daily = JSON.stringify({ toIso: '2026-11-27', emails: ['m@x.com'] });
  const before = JSON.stringify(ha.state.props);
  const d = JSON.parse(JSON.stringify(ha.call('getSendRecoveryInit')));
  const daily = d.digests.filter(function (x) { return x.cadence === 'daily'; })[0];
  assert.deepEqual(daily.subscribers, ['m@x.com'], 'active subscribers only, lowercased');
  assert.equal(daily.claimed, true);
  assert.deepEqual(daily.failedEmails, ['m@x.com']);
  assert.equal(daily.lastResult, 'ok daily');
  assert.equal(d.digests.filter(function (x) { return x.cadence === 'weekly'; })[0].claimed, false);
  assert.equal(d.alerts.assessedThrough, '2026-11-26');
  assert.equal(d.queueReport.lastSent, '2026-11-26');
  assert.equal(JSON.stringify(ha.state.props), before, 'read-only: no property written');
  ha.state.userEmail = 'manager@x.com';
  assert.throws(function () { ha.call('getSendRecoveryInit'); }, /admin/i);
});

test('G2: the console states each digest re-send plainly, and is wired to the existing verbs', function () {
  const fs = require('fs');
  const path = require('path');
  const s7 = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'script-7-admin.html'), 'utf8');
  const at = s7.indexOf('function alResendDigestPlan_(');
  const end = s7.indexOf('\n  }\n', at) + 4;
  // eslint-disable-next-line no-new-func
  const plan = new Function('return (' + s7.slice(at, end) + ');')();
  const W = { fromIso: '2026-11-27', toIso: '2026-11-27' };
  assert.equal(plan({ window: W, subscribers: [] }).action, '');
  assert.equal(plan({ window: W, subscribers: ['a'], claimed: false }).action, 'whole');
  assert.equal(plan({ window: W, subscribers: ['a'], claimed: true, failedEmails: ['a'] }).action, 'failed');
  const force = plan({ window: W, subscribers: ['a'], claimed: true, failedEmails: [] });
  assert.equal(force.action, 'force');
  assert.match(force.text, /already sent -- a re-send sends everyone a second copy/);
  assert.match(s7, /\.resendDigests\(req\);/);
  assert.match(s7, /\.sendQcdAllDeptToSubscribers\(\{ date: date, force: true \}\);/);
  assert.match(s7, /\.getSendRecoveryInit\(\);/);
  assert.match(s7, /tone: plan\.action === 'force' \? 'danger' : undefined/, 'a second copy to everyone asks in the danger tone');
});

// ── EGC-3 (cycle 262, scan F16): a LATER date is not proof the day landed ────
test('EGC-3: a missing day with later days on file defers, then sends naming the hole -- never zeros under an ok', function () {
  const made = install({ dates: ['2026-09-01', '2026-09-03'], subscriber: true });   // 09-02's import failed
  let calls = stubSend();
  let r = h.call('digestDailyAttempt_', at('08:15'), 'trigger');
  assert.equal(r.decision, 'defer', 'was: send, with zeros and a note blaming the roster');
  assert.equal(calls.length, 0);
  assert.equal(made.length, 1);
  assert.match(h.state.props.DIGEST_LAST_RESULT_daily,
    /^DEFERRED 2026-09-02: there is no DQE data for 2026-09-02, although later days have landed \(through 2026-09-03\) at 08:15 -- re-import that day; retrying in 60 min/);
  // Past the cutoff it goes out, and the email says which day is missing and why.
  h.ctx.sendDigestsForCadence_ = REAL_SEND;
  r = h.call('digestDailyAttempt_', at('12:05'), 'retry');
  assert.equal(r.decision, 'send-stale');
  const mail = h.state.sentEmails.filter(function (m) { return m.to === 'm@x.com'; })[0];
  assert.match(mail.htmlBody, /No data on file for 2026-09-02/);
  assert.match(mail.htmlBody, /later days have been imported \(data is through 2026-09-03\)/);
  assert.doesNotMatch(mail.htmlBody, /The morning import had not landed/);
  assert.match(h.state.props.DIGEST_LAST_RESULT_daily, /WITHOUT 2026-09-02 data/);
});

test('EGC-3: the day is looked up only when a later one exists, on the source the digest reads', function () {
  install({ dates: ['2026-09-01', '2026-09-02', '2026-09-03'] });
  const landed = function (d, l) { return h.call('digestDayLanded_', d, l); };
  const real = { sheet: h.ctx.sheetFetchDqeRows_, neon: h.ctx.neonFetchDqeRows_, src: h.ctx.getDqeReadSource_ };
  const asked = [];
  try {
    h.ctx.sheetFetchDqeRows_ = function (a, b) { asked.push('sheet ' + a + '..' + b); return real.sheet.apply(null, arguments); };
    assert.equal(landed('2026-09-02', '2026-09-02'), true);
    assert.equal(landed('2026-09-02', '2026-09-01'), false);
    assert.equal(landed('2026-09-02', ''), false);
    assert.deepEqual(asked, [], 'the usual cases read nothing more');
    assert.equal(landed('2026-09-02', '2026-09-03'), true);
    assert.deepEqual(asked, ['sheet 2026-09-02..2026-09-02']);
    // Neon first; an empty Neon answer is checked against the sheet (the LM2 rule).
    h.ctx.getDqeReadSource_ = function () { return 'neon'; };
    h.ctx.neonFetchDqeRows_ = function () { asked.push('neon'); return [{ agent: 'Anna' }]; };
    asked.length = 0;
    assert.equal(landed('2026-09-02', '2026-09-03'), true);
    assert.deepEqual(asked, ['neon']);
    h.ctx.neonFetchDqeRows_ = function () { return []; };
    assert.equal(landed('2026-08-28', '2026-09-03'), false, 'neither has it');
    assert.equal(landed('2026-09-02', '2026-09-03'), true, 'Neon answered empty but the sheet has the day');
    // A lookup that throws never holds a digest back.
    h.ctx.neonFetchDqeRows_ = function () { throw new Error('boom'); };
    assert.equal(landed('2026-08-28', '2026-09-03'), true);
  } finally { h.ctx.sheetFetchDqeRows_ = real.sheet; h.ctx.neonFetchDqeRows_ = real.neon; h.ctx.getDqeReadSource_ = real.src; }
  // The preview asks the same question.
  const fs = require('node:fs'), path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'apps-script', 'department-dashboard', 'Digest.gs'), 'utf8');
  assert.match(src, /if \(!digestDayLanded_\(lastBusinessDayOnOrBeforeIso_\(window\.toIso\), latest\)\) staleLatest = latest \|\| '';/);
});
