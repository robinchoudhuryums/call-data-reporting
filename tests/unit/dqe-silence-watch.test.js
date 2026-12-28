'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadGas } = require('../harness/loadGas');

// The DQE-silence watchdog (DqeSilenceWatch.gs): alerts when a department's
// mapped queues show QCD volume while ZERO DQE rows match its roster -- the
// Field Ops Power failure shape (2026-06-17: the phone system dropped the
// A_Q_* token from the caller-ID column, per-agent data vanished silently for
// two months while queue totals kept flowing). These tests pin the pure
// decision core dqeSilenceAssess_; the sheet/DAL reads are thin adapters over
// readers pinned by their own suites.
const h = loadGas({ files: ['Config.gs', 'Util.gs', 'DqeSilenceWatch.gs'] });

const OPTS = { minDays: 2, minCalls: 5 };
// vm-context objects carry the OTHER realm's Object.prototype, which
// assert/strict's deepEqual rejects -- JSON-normalize before comparing.
const call = (perDept, prev, dateIso, opts) =>
  JSON.parse(JSON.stringify(
    h.call('dqeSilenceAssess_', perDept, prev, opts || OPTS, dateIso || '2026-08-14')));

test('a healthy dept (DQE rows present) never enters the streak map', function () {
  const r = call([{ dept: 'CSR', qcdCalls: 349, dqeRows: 16 }], {});
  assert.deepEqual(r.streaks, {});
  assert.deepEqual(r.alerts, []);
});

test('silence day 1 starts a streak but does NOT alert (one day can be legitimate)', function () {
  const r = call([{ dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 0 }], {});
  assert.deepEqual(r.streaks, {
    'Field Ops Power': { since: '2026-08-14', days: 1, calls: 25, alerted: false, lastIso: '2026-08-14' },
  });
  assert.deepEqual(r.alerts, []);
});

test('day 2 over both thresholds alerts ONCE, and the streak marks itself alerted', function () {
  const prev = { 'Field Ops Power': { since: '2026-08-13', days: 1, calls: 25, alerted: false } };
  const r = call([{ dept: 'Field Ops Power', qcdCalls: 20, dqeRows: 0 }], prev);
  assert.equal(r.alerts.length, 1);
  assert.deepEqual(r.alerts[0], { dept: 'Field Ops Power', since: '2026-08-13', days: 2, calls: 45 });
  assert.equal(r.streaks['Field Ops Power'].alerted, true);
  // Day 3: the episode keeps growing but never re-mails.
  const r3 = call([{ dept: 'Field Ops Power', qcdCalls: 30, dqeRows: 0 }], r.streaks, '2026-08-15');
  assert.deepEqual(r3.alerts, []);
  assert.equal(r3.streaks['Field Ops Power'].days, 3);
});

// O-8 (broad-scan 2026-09-17): a per-DATE claim. Re-assessing the SAME date
// (an editor re-run of the handler, a re-install inside the trigger hour)
// used to count the day twice -- one silent day read as days=2, crossing the
// default threshold and emailing a one-day episode the header says must not
// alert. The streak now carries `lastIso`; the same date carries it forward.
test('O-8: re-assessing the same date does not grow the streak or alert', function () {
  const d1 = call([{ dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 0 }], {}, '2026-08-14');
  assert.equal(d1.streaks['Field Ops Power'].days, 1);
  const again = call([{ dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 0 }], d1.streaks, '2026-08-14');
  assert.equal(again.streaks['Field Ops Power'].days, 1, 'same date: days unchanged');
  assert.equal(again.streaks['Field Ops Power'].calls, 25, 'same date: calls unchanged');
  assert.deepEqual(again.alerts, [], 'a one-day episode never alerts, however often it is re-run');
  // The next real day still advances and alerts.
  const d2 = call([{ dept: 'Field Ops Power', qcdCalls: 20, dqeRows: 0 }], again.streaks, '2026-08-15');
  assert.equal(d2.streaks['Field Ops Power'].days, 2);
  assert.equal(d2.alerts.length, 1);
  // Pre-O-8 streaks (no lastIso) still grow on the next assessment.
  const legacy = call([{ dept: 'Denials', qcdCalls: 3, dqeRows: 0 }],
    { 'Denials': { since: '2026-08-12', days: 2, calls: 4, alerted: false } }, '2026-08-14');
  assert.equal(legacy.streaks['Denials'].days, 3);
});

test('the call-volume floor is CUMULATIVE, so a 1-2-call dept (Denials) still alerts eventually', function () {
  // Days pass the day threshold long before calls pass the volume one --
  // a per-day floor would mean Denials never alerts at all.
  let streaks = {};
  let alerts = [];
  const days = ['2026-08-11', '2026-08-12', '2026-08-13', '2026-08-14'];
  for (const d of days) {
    const r = call([{ dept: 'Denials', qcdCalls: 2, dqeRows: 0 }], streaks, d);
    streaks = r.streaks;
    alerts = alerts.concat(r.alerts);
  }
  // 2+2+2 = 6 calls crosses minCalls=5 on day 3.
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].days, 3);
  assert.equal(alerts[0].calls, 6);
  assert.equal(alerts[0].since, '2026-08-11');
});

test('recovery deletes the streak, and a NEW episode re-arms the alert', function () {
  const prev = { 'Field Ops Power': { since: '2026-08-10', days: 4, calls: 90, alerted: true } };
  const healthy = call([{ dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 5 }], prev);
  assert.deepEqual(healthy.streaks, {});
  // Fresh silence after recovery is a new episode: counts from 1, alerts again
  // once it crosses the thresholds.
  const d1 = call([{ dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 0 }], healthy.streaks, '2026-08-18');
  assert.equal(d1.streaks['Field Ops Power'].days, 1);
  const d2 = call([{ dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 0 }], d1.streaks, '2026-08-19');
  assert.equal(d2.alerts.length, 1);
});

test('a zero-QCD day is NO SIGNAL: streak neither grows nor resets', function () {
  const prev = { 'Denials': { since: '2026-08-12', days: 2, calls: 4, alerted: false } };
  const r = call([{ dept: 'Denials', qcdCalls: 0, dqeRows: 0 }], prev);
  assert.deepEqual(r.streaks, prev, 'a quiet queue proves nothing either way');
  assert.deepEqual(r.alerts, []);
});

test('a dept missing from the read carries its streak forward untouched', function () {
  const prev = { 'Ghost Dept': { since: '2026-08-12', days: 2, calls: 9, alerted: false } };
  const r = call([{ dept: 'CSR', qcdCalls: 300, dqeRows: 12 }], prev);
  assert.deepEqual(r.streaks['Ghost Dept'], prev['Ghost Dept']);
});

test('independent depts track independent episodes in one pass', function () {
  const prev = { 'Field Ops Power': { since: '2026-08-13', days: 1, calls: 25, alerted: false } };
  const r = call([
    { dept: 'Field Ops Power', qcdCalls: 25, dqeRows: 0 },   // crosses -> alert
    { dept: 'Denials',         qcdCalls: 2,  dqeRows: 0 },   // day 1 -> watch
    { dept: 'CSR',             qcdCalls: 349, dqeRows: 16 }, // healthy
  ], prev);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].dept, 'Field Ops Power');
  assert.equal(r.streaks['Denials'].days, 1);
  assert.ok(!r.streaks['CSR']);
});

// P2 (broad-scan 2026-08-27, the OPS-1 discipline): dqeSilenceSendAlert_ must
// return true ONLY on a confirmed send -- the trigger wrapper marks episodes
// `alerted` off this boolean, so an empty recipient list or a MailApp throw
// (the quota-exhausted morning) returning anything truthy would permanently
// silence the episode with zero emails sent.
test('OPS-1: send confirms true on success, false on empty recipients, false on MailApp throw', function () {
  const alerts = [{ dept: 'Field Ops Power', since: '2026-08-12', days: 2, calls: 45 }];

  h.ctx.getAdminEmails_ = function () { return ['admin@x.com']; };
  h.state.sentEmails.length = 0;
  assert.equal(h.call('dqeSilenceSendAlert_', alerts, '2026-08-13'), true, 'confirmed send -> true');
  assert.equal(h.state.sentEmails.length, 1, 'one email actually sent');

  h.ctx.getAdminEmails_ = function () { return []; };
  assert.equal(h.call('dqeSilenceSendAlert_', alerts, '2026-08-13'), false, 'no recipients -> false');

  h.ctx.getAdminEmails_ = function () { return ['admin@x.com']; };
  const realMail = h.ctx.MailApp;
  h.ctx.MailApp = { sendEmail: function () { throw new Error('Service invoked too many times'); } };
  try {
    assert.equal(h.call('dqeSilenceSendAlert_', alerts, '2026-08-13'), false, 'MailApp throw -> false, not a crash');
  } finally { h.ctx.MailApp = realMail; }
});


// T-8 (broad-scan 2026-09-17): the trigger body reads the weekday from
// `new Date()`, and this test used to SKIP on real weekends. The clock is
// pinned to a weekday instead (the ingest-watchdog suite's shape).
function atWeekday(fn) {
  const RealDate = h.ctx.Date;
  const fixed = new RealDate('2026-06-03T15:00:00Z');   // Wednesday, 10:00 Chicago
  function FakeDate() {
    if (arguments.length === 0) return new RealDate(fixed.getTime());
    return new RealDate(...arguments);
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.UTC = RealDate.UTC; FakeDate.parse = RealDate.parse;
  FakeDate.now = function () { return fixed.getTime(); };
  h.ctx.Date = FakeDate;
  try { return fn(); } finally { h.ctx.Date = RealDate; }
}

test('O-7: an inconclusive read records a prefix-coded INCONCLUSIVE outcome, not "ok (inconclusive)"', function () {
  h.state.props = { DQE_SILENCE_WATCH_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com', DQE_SILENCE_STREAKS: '{"CSR":{"days":1}}' };
  h.ctx.prevBusinessDayIso_ = function () { return '2026-08-31'; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  h.ctx.dqeSilenceReadDay_ = function () { return { inconclusive: true, reason: 'QCD read failed' }; };
  try {
    atWeekday(function () { h.call('runDqeSilenceWatch_'); });
  } finally {
    delete h.ctx.prevBusinessDayIso_; delete h.ctx.isCompanyHoliday_; delete h.ctx.dqeSilenceReadDay_;
  }
  assert.match(h.state.props.DQE_SILENCE_WATCH_LAST_RESULT, /^INCONCLUSIVE — nothing assessed, state untouched; 2026-08-31 could not be read \(QCD read failed\) and will be re-checked on the next run$/);
  assert.equal(h.state.props.DQE_SILENCE_RECHECK, '2026-08-31', 'SIG-5: and the day is kept');
  assert.doesNotMatch(h.state.props.DQE_SILENCE_WATCH_LAST_RESULT, /^ok/i, 'the Health classifier keys on the prefix');
  assert.equal(h.state.props.DQE_SILENCE_STREAKS, '{"CSR":{"days":1}}', 'state untouched');
});

// B2/ENG-2 (broad-scan 2026-10-12): the day AFTER the alert, a still-dark dept
// kept the outcome `ok` -- green on the Health page while per-agent data kept
// disappearing. An open alerted episode now stays prefix-coded SILENT.
function runWatchWith(streaks, perDept) {
  h.state.props = { DQE_SILENCE_WATCH_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com',
                    DQE_SILENCE_STREAKS: JSON.stringify(streaks) };
  h.state.sentEmails.length = 0;
  h.ctx.prevBusinessDayIso_ = function () { return '2026-09-02'; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  h.ctx.dqeSilenceReadDay_ = function () { return { date: '2026-09-02', perDept: perDept }; };
  try { atWeekday(function () { h.call('runDqeSilenceWatch_'); }); }
  finally { delete h.ctx.prevBusinessDayIso_; delete h.ctx.isCompanyHoliday_; delete h.ctx.dqeSilenceReadDay_; }
  return h.state.props.DQE_SILENCE_WATCH_LAST_RESULT;
}

test('B2/ENG-2: an alerted dept still dark the next day keeps the outcome SILENT, never ok', function () {
  const r = runWatchWith(
    { 'Field Ops Power': { since: '2026-08-31', days: 2, calls: 45, alerted: true, lastIso: '2026-09-01' },
      CSR: { since: '2026-09-01', days: 1, calls: 3, alerted: false, lastIso: '2026-09-01' } },
    [{ dept: 'Field Ops Power', qcdCalls: 20, dqeRows: 0 }, { dept: 'CSR', qcdCalls: 1, dqeRows: 0 }]);
  assert.match(r, /^SILENT \(already alerted\) 1 dept\(s\) still dark as of 2026-09-02/);
  assert.match(r, /Field Ops Power \(3d since 2026-08-31, 65 queue calls\)/);
  assert.match(r, /1 under-threshold streak\(s\) watched/, 'only the un-alerted streak is "under-threshold"');
  assert.equal(h.state.sentEmails.filter(function (m) { return /silence|dark/i.test(m.subject || ''); }).length, 0,
    'no second email for the same episode');
  assert.doesNotMatch(r, /^ok\b/i, 'SILENT is a HEALTH_BAD_PREFIXES_ entry: the Health row stays red');
});

test('B2/ENG-2: once the dept recovers the outcome returns to ok', function () {
  const r = runWatchWith(
    { 'Field Ops Power': { since: '2026-08-31', days: 2, calls: 45, alerted: true, lastIso: '2026-09-01' } },
    [{ dept: 'Field Ops Power', qcdCalls: 20, dqeRows: 14 }]);
  assert.match(r, /^ok 2026-09-02 \(1 depts checked\)$/);
});

// F18 (broad-scan 2026-10-14): a day whose DQE build has not landed (or a
// reachable-but-empty Neon read) has queue volume and ZERO agent rows -- read
// as data it marked EVERY mapped dept dark. It is INCONCLUSIVE.
test('F18: zero agent rows for the whole day is INCONCLUSIVE, not every dept silent', function () {
  // A fresh load: earlier tests DELETE dqeSilenceReadDay_ from `h`'s context.
  const f = loadGas({ files: ['Config.gs', 'Util.gs', 'DqeSilenceWatch.gs'], capture: ['QCD_HISTORICAL_COLS'] });
  const QC = f.consts.QCD_HISTORICAL_COLS;
  const qrow = function (queue, calls) {
    const r = [];
    r[QC.DATE - 1] = '2026-09-02'; r[QC.CALL_QUEUE - 1] = queue;
    r[QC.CALL_SOURCE - 1] = 'Total Calls'; r[QC.TOTAL_CALLS - 1] = calls;
    return r;
  };
  const stub = function (k, v) { f.ctx[k] = v; };
  let dqe = [];
  stub('readQcdGrid_', function () { return { values: [qrow('A_Q_CSR', 40), qrow('A_Q_Sales', 30)] }; });
  stub('rowDateIso_', function (v) { return String(v); });
  stub('getDqeReadSource_', function () { return 'sheet'; });
  stub('sheetFetchDqeRows_', function () { return dqe; });
  stub('getAllDepartments_', function () { return ['CSR', 'Sales']; });
  stub('getDeptQcdQueues_', function (d) { return d === 'CSR' ? ['A_Q_CSR'] : ['A_Q_Sales']; });
  stub('getRosterForDepartment_', function (d) { return { names: d === 'CSR' ? ['Ann'] : ['Bo'] }; });
  // Only a queue SENTINEL row (INV-23) -- still no agent data for the day.
  dqe = [{ agent: 'A_Q_CSR' }];
  const none = f.call('dqeSilenceReadDay_', '2026-09-02');
  assert.equal(none.inconclusive, true);
  assert.match(none.reason, /no DQE agent rows at all for 2026-09-02/);
  // One agent present: a real per-dept read -- Sales is genuinely dark.
  dqe = [{ agent: 'Ann' }, { agent: 'A_Q_CSR' }];
  const real = JSON.parse(JSON.stringify(f.call('dqeSilenceReadDay_', '2026-09-02')));
  assert.equal(real.inconclusive, undefined);
  assert.deepEqual(real.perDept, [{ dept: 'CSR', qcdCalls: 40, dqeRows: 1 }, { dept: 'Sales', qcdCalls: 30, dqeRows: 0 }]);
});

// ── SIG-5 (cycle 262, scan F59): an unreadable day is read again ───────────
// The run looked at the previous business day only, so a day that read
// INCONCLUSIVE was skipped for good while its message promised a re-check --
// and a two-day dark spell with one unreadable day never alerted.
const DARK = { perDept: [{ dept: 'Field Ops Power', qcdCalls: 20, dqeRows: 0 }, { dept: 'CSR', qcdCalls: 300, dqeRows: 12 }] };
const FINE = { perDept: [{ dept: 'Field Ops Power', qcdCalls: 20, dqeRows: 4 }, { dept: 'CSR', qcdCalls: 300, dqeRows: 12 }] };
const BAD = { inconclusive: true, reason: 'QCD read failed: timeout' };
/** One trigger run whose target is `target`; `reads` answers per day. */
function watchDay_(target, reads) {
  const asked = [];
  h.ctx.prevBusinessDayIso_ = function () { return target; };
  h.ctx.isCompanyHoliday_ = function () { return false; };
  h.ctx.getAdminEmails_ = function () { return ['admin@x.com']; };
  h.ctx.dqeSilenceReadDay_ = function (iso) { asked.push(iso); return reads[iso]; };
  try { atWeekday(function () { h.call('runDqeSilenceWatch_'); }); }
  finally { delete h.ctx.prevBusinessDayIso_; delete h.ctx.isCompanyHoliday_; delete h.ctx.dqeSilenceReadDay_; }
  return { asked: asked, result: h.state.props.DQE_SILENCE_WATCH_LAST_RESULT, recheck: h.state.props.DQE_SILENCE_RECHECK,
           streaks: JSON.parse(h.state.props.DQE_SILENCE_STREAKS || '{}') };
}
function freshWatch_(streaks) {
  h.state.props = { DQE_SILENCE_WATCH_ENABLED: 'true', ADMIN_EMAILS: 'admin@x.com', DQE_SILENCE_STREAKS: JSON.stringify(streaks || {}) };
  h.state.sentEmails.length = 0;
}

test('SIG-5: the next run reads the unreadable day first, and a two-day dark spell alerts', function () {
  freshWatch_();
  let r = watchDay_('2026-06-01', { '2026-06-01': BAD });
  assert.equal(r.recheck, '2026-06-01');
  r = watchDay_('2026-06-02', { '2026-06-01': DARK, '2026-06-02': DARK });
  assert.deepEqual(r.asked, ['2026-06-01', '2026-06-02'], 'in date order');
  assert.match(r.result, /^SILENT 1 dept\(s\) as of 2026-06-02 — Field Ops Power \(2d, 40 queue calls\) — alert emailed$/);
  assert.equal(h.state.sentEmails.length, 1, 'was: day two counted as day one, no alert');
  assert.equal(r.streaks['Field Ops Power'].since, '2026-06-01');
  assert.equal(r.recheck, undefined, 'nothing is waiting any more');
});

test('SIG-5: consecutive unreadable days all wait; a later readable day gives up on what is still unreadable, by name', function () {
  freshWatch_({ 'Field Ops Power': { since: '2026-05-29', days: 1, calls: 20, alerted: false, lastIso: '2026-05-29' } });
  watchDay_('2026-06-01', { '2026-06-01': BAD });
  let r = watchDay_('2026-06-02', { '2026-06-01': BAD, '2026-06-02': BAD });
  assert.equal(r.recheck, '2026-06-01,2026-06-02');
  assert.match(r.result, /^INCONCLUSIVE — .*2026-06-01, 2026-06-02 could not be read/);
  assert.equal(r.streaks['Field Ops Power'].days, 1, 'state untouched');
  r = watchDay_('2026-06-03', { '2026-06-01': BAD, '2026-06-02': FINE, '2026-06-03': FINE });
  assert.equal(r.recheck, undefined);
  assert.match(r.result, /^WARN — 2026-06-02, 2026-06-03 \(2 depts checked\); 2026-06-01 could not be read on the re-check either and is NOT assessed/);
  assert.deepEqual(r.streaks, {}, 'the readable days ended the episode');
});

test('SIG-5: an earlier day settled while today is unreadable is assessed now; today waits', function () {
  freshWatch_();
  watchDay_('2026-06-01', { '2026-06-01': BAD });
  const r = watchDay_('2026-06-02', { '2026-06-01': DARK, '2026-06-02': BAD });
  assert.equal(r.recheck, '2026-06-02');
  assert.match(r.result, /^INCONCLUSIVE — 2026-06-01 \(2 depts checked, 1 under-threshold streak\(s\) watched\); 2026-06-02 could not be read/);
  assert.equal(r.streaks['Field Ops Power'].days, 1);
});

test('SIG-5: a clean run is still a plain ok; the waiting list is bounded and ignores junk', function () {
  freshWatch_();
  const r = watchDay_('2026-06-02', { '2026-06-02': FINE });
  assert.equal(r.result, 'ok 2026-06-02 (2 depts checked)');
  const d = function (raw, t) { return Array.from(h.call('dqeSilenceDays_', raw, t)); };
  assert.deepEqual(d('', '2026-06-02'), ['2026-06-02']);
  assert.deepEqual(d('x, 2026-06-01,2026-06-01, 2026-06-02,2026-06-09,2026-05-18,2026-05-19', '2026-06-02'), ['2026-05-19', '2026-06-01', '2026-06-02'],
    'no junk, no repeat, nothing on or after the target, nothing older than 14 days');
  assert.deepEqual(d('2026-05-25,2026-05-26,2026-05-27,2026-05-28,2026-05-29,2026-06-01', '2026-06-02'),
    ['2026-05-26', '2026-05-27', '2026-05-28', '2026-05-29', '2026-06-01', '2026-06-02'], 'the newest five waiting');
});

test('SIG-5: a department that went dark and came back within the days read is not an alert', function () {
  const days = function (list) { return list.map(function (x) { return { iso: x[0], read: x[1] }; }); };
  const run = function (list, prev) { return JSON.parse(JSON.stringify(h.call('dqeSilenceAssessDays_', days(list), prev || {}, OPTS))); };
  assert.deepEqual(run([['2026-06-01', DARK], ['2026-06-02', DARK], ['2026-06-03', FINE]]).alerts, []);
  assert.deepEqual(run([['2026-06-01', DARK], ['2026-06-02', DARK], ['2026-06-03', DARK]]).alerts,
    [{ dept: 'Field Ops Power', since: '2026-06-01', days: 3, calls: 60 }], 'once, with the final figures');
  const open = { 'Field Ops Power': { since: '2026-05-20', days: 5, calls: 99, alerted: true, lastIso: '2026-05-29' } };
  assert.deepEqual(run([['2026-06-01', DARK], ['2026-06-02', DARK]], open).alerts, [], 'an already-alerted episode does not re-mail');
});
